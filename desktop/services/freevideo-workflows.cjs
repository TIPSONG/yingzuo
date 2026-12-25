'use strict';
// FreeVideo 的 ComfyUI 有独立的节点、模型和端口。这里只对接其本机 Agent API，
// 由映作队列负责提交顺序、暂停、取消、重启恢复，成品统一交给作品索引。
const fs = require('node:fs');
const path = require('node:path');
const {sha256} = require('../core/fs-atomic.cjs');
const {resolveInside} = require('../core/paths.cjs');
const {AppError, CODES} = require('../core/errors.cjs');
const {isPlaceholder} = require('../../shared/secret-fields.cjs');
const {createFreeVideoClient, libraryIdOf, isJobId} = require('../adapters/freevideo.cjs');

const titles = new Map([['freevideo:t2v', 'FreeVideo · 文生视频'], ['freevideo:i2v', 'FreeVideo · 图生视频']]);
const common = ['prompt', 'seconds', 'quality', 'aspect', 'width', 'height', 'seed'];
const mediaFields = ['firstAssetId', 'lastAssetId', 'referenceAssetIds'];
const qualities = ['light', 'medium', 'high', 'max'];
const assetId = /^[a-f0-9]{20}$/;
const imported = /^ref:[a-f0-9]{64}\.(?:png|jpe?g|webp)$/;
const videoParameters = {
  seconds: {type: 'number', minimum: 1.625, maximum: 60},
  quality: {type: 'string', enum: qualities, maxLength: 6},
  aspect: {type: 'string', pattern: '^[1-9][0-9]{0,2}:[1-9][0-9]{0,2}$', maxLength: 7},
  firstAssetId: {type: 'string', pattern: assetId.source, maxLength: 20, description: 'First frame image assetId from get_task.'},
  lastAssetId: {type: 'string', pattern: assetId.source, maxLength: 20, description: 'Optional last frame image assetId from get_task.'},
  referenceAssetIds: {type: 'array', maxItems: 32, items: {type: 'string', pattern: assetId.source, maxLength: 20},
    description: 'Reference image assetIds from get_task, in prompt order.'},
};
const parameters = id => id === 'freevideo:i2v' ? [...common, ...mediaFields] : [...common];
// 仅固定的参数提示可以原样返回给 MCP，后端异常和本地路径仍走通用脱敏。
class VideoInputError extends AppError {}
const invalid = message => { throw new VideoInputError(CODES.INVALID_ARGUMENT, message); };
const unavailable = () => new VideoInputError(CODES.SERVICE_UNAVAILABLE, '请先启动本机 FreeVideo，并核对映作设置中的安装目录及作品输出目录。');

function validateVideo(id, v, local = false) {
  if (!titles.has(id) || !v || Object.keys(v).some(k => !parameters(id).includes(k))) invalid('该视频工作流不支持这些参数，请查看 get_workflow。');
  if (typeof v.prompt !== 'string' || !v.prompt.trim() || v.prompt.length > 20000 || isPlaceholder(v.prompt)) invalid('视频提示词必须为 1–20000 字符的普通文本。');
  if (v.seconds !== undefined && (!Number.isFinite(v.seconds) || v.seconds < 1.625 || v.seconds > 60)) invalid('视频时长范围为 1.625–60 秒。');
  if (v.seed !== undefined && (!Number.isSafeInteger(v.seed) || v.seed < 0)) invalid('视频种子应为非负安全整数。');
  if (v.quality !== undefined && !qualities.includes(v.quality)) invalid('不支持该视频质量档位。');
  if (v.aspect !== undefined && (typeof v.aspect !== 'string' || !new RegExp(videoParameters.aspect.pattern).test(v.aspect))) invalid('画幅请使用 16:9 等比例。');
  if (v.width !== undefined || v.height !== undefined) {
    if (v.aspect !== undefined || ![v.width, v.height].every(n => Number.isInteger(n) && n >= 256 && n <= 4096 && n % 32 === 0)) {
      invalid('宽高须同时提供，范围 256–4096，均为 32 的倍数，不能同时传 aspect。');
    }
  }
  if (v.referenceAssetIds !== undefined && (!Array.isArray(v.referenceAssetIds) || v.referenceAssetIds.length > 32)) invalid('参考图最多 32 张。');
  if (id === 'freevideo:i2v' && !v.firstAssetId && !v.lastAssetId && !v.referenceAssetIds?.length) invalid('图生视频需要首帧、尾帧或参考图的 assetId。');
  const ids = [v.firstAssetId, v.lastAssetId, ...(v.referenceAssetIds ?? [])].filter(x => x !== undefined);
  if (ids.some(x => typeof x !== 'string' || !(assetId.test(x) || (local && imported.test(x))))) invalid('请使用已登记的图片。');
  return [...new Set(ids)];
}

function createVideoWorkflows({configRepo, layout, db, fetchImpl, createClient = createFreeVideoClient}) {
  const root = () => configRepo.config.freevideo?.root;
  const output = () => configRepo.derived(layout).output;
  let startService;
  const autoStart = () => Boolean(startService && root() && configRepo.config.freevideo?.autoStart === true);
  // 固定目标环境，换目录后旧参数及旧任务不能投往另一台服务。
  function revision() {
    if (!root() || !path.isAbsolute(root())) throw unavailable();
    const dir = output();
    return parseInt(sha256(JSON.stringify([1, path.resolve(root()), dir && path.isAbsolute(dir) ? path.resolve(dir) : null])).slice(0, 12), 16);
  }
  function current(expected) {
    if (revision() !== expected) throw new AppError(CODES.REVISION_MISMATCH, '视频环境已改变，请重新获取工作流。');
  }
  const client = () => createClient({root: root(), fetchImpl});
  async function status() {
    try { return await client().status(); } catch { throw unavailable(); }
  }
  function list() {
    if (!root() || !path.isAbsolute(root())) return [];
    return Array.from(titles, ([tabId, title]) => ({tabId, title, engine: 'freevideo', revision: revision(), templateId: null}));
  }
  async function describe(tabId) {
    const workflow = list().find(w => w.tabId === tabId);
    if (!workflow) throw unavailable();
    const state = await status().catch(() => null);
    current(workflow.revision);
    const ready = state?.ready === true && path.isAbsolute(output() || '');
    const onDemand = autoStart() && path.isAbsolute(output() || '');
    return {...workflow, ready, autoStart: onDemand, preflightErrors: ready || onDemand ? 0 : 1, parameters: parameters(tabId), required: ['prompt'],
      constraints: {seconds: state?.limits?.seconds ?? [1.625, 60], quality: state?.qualities?.length ? state.qualities : qualities,
        size: 'aspect (e.g. 16:9) OR width and height (multiples of 32, 256–4096)',
        ...(tabId === 'freevideo:i2v' ? {images: 'Use firstAssetId, lastAssetId or referenceAssetIds from generated image outputs in get_task.'} : {})},
      ...(!ready ? {message: onDemand ? '可直接提交，排到队首时将启动 FreeVideo。' : unavailable().message} : {})};
  }

  // 只接受本应用任务关联的输出图。入队固定来源与版本，真正读取前再次核实。
  function source(id, pin) {
    // 本机选择的图片使用映作现有的内容寻址参考图仓库。MCP 不开放这种 ID。
    if (imported.test(id)) {
      const name = id.slice(4);
      const file = resolveInside(layout.references, path.join(name.slice(0, 2), name), {realpath: true});
      const stat = fs.lstatSync(file, {throwIfNoEntry: false});
      if (!stat?.isFile() || !stat.size || stat.size > 50 * 1024 * 1024 || (pin && pin.size !== stat.size))
        invalid('本地参考图丢失或已更改，请重新选择。');
      return {file, identity: {id, size: stat.size}};
    }
    const row = db.get(`SELECT a.canonical_path, a.file_size, a.mtime, a.task_id FROM assets a JOIN tasks t ON a.task_id = t.id
      WHERE a.id = ? AND a.kind = 'image' AND a.root_id = 'output' AND a.missing = 0 AND t.state = 'succeeded'`, id);
    if (!row || !/\.(png|jpe?g|webp)$/i.test(row.canonical_path) || row.file_size > 50 * 1024 * 1024) {
      invalid('请使用已完成任务的 PNG、JPEG 或 WebP 输出图片，每张不超过 50 MB。');
    }
    const file = resolveInside(output(), path.relative(output(), row.canonical_path), {realpath: true});
    const stat = fs.statSync(file, {throwIfNoEntry: false});
    if (!stat?.isFile() || stat.size !== row.file_size || stat.mtimeMs !== row.mtime ||
        (pin && (pin.size !== stat.size || pin.mtime !== stat.mtimeMs || pin.taskId !== row.task_id))) {
      throw new AppError(CODES.CONFLICT, '视频参考图已更改或丢失，请重新选择。');
    }
    return {file, identity: {id, taskId: row.task_id, size: stat.size, mtime: stat.mtimeMs}};
  }

  function checkLimits(values, state) {
    if (state.qualities?.length && values.quality && !state.qualities.includes(values.quality)) invalid('当前设备不支持该档位，请查看 get_workflow。');
    const [min, max] = state.limits?.seconds ?? [];
    if (values.seconds < min || values.seconds > max) invalid('时长超过当前设备支持范围，请查看 get_workflow。');
  }
  async function build(tabId, expected, values, {local = false, requireReady = false} = {}) {
    current(expected);
    const ids = validateVideo(tabId, values, local);
    if (!path.isAbsolute(output() || '')) throw unavailable();
    const state = await status().catch(e => { if (requireReady || !autoStart()) throw e; return null; });
    current(expected);
    if (!state?.ready && (requireReady || !autoStart())) throw unavailable();
    if (state) checkLimits(values, state);
    const pins = ids.map(id => source(id).identity);
    return {kind: 'freevideo', workflowId: tabId, inputRevision: expected,
      snapshot: {title: titles.get(tabId), freevideo: {values, pins}}};
  }

  async function prepare(task, snapshot, token) {
    current(task.inputRevision);
    const {values, pins} = snapshot.freevideo;
    const ids = validateVideo(task.workflowId, values, true);
    const api = client(), uploaded = new Map();
    for (const id of ids) {
      token.throwIfCancelled();
      const pin = pins.find(p => p.id === id);
      if (!pin) invalid('参考图版本缺失。');
      const {file} = source(id, pin);
      const bytes = await fs.promises.readFile(file);
      source(id, pin);
      if (imported.test(id) && sha256(bytes) !== id.slice(4, 68)) invalid('本地参考图内容变化，请重新选择。');
      token.throwIfCancelled();
      const name = imported.test(id) ? id.slice(4) : id + path.extname(file).toLowerCase();
      uploaded.set(id, {file: await api.upload({name, bytes})});
    }
    const {firstAssetId, lastAssetId, referenceAssetIds, ...args} = values;
    const spec = {kind: 'generate', ...args, release_gpu_after: true};
    if (ids.length) {
      spec.media = {};
      if (firstAssetId) spec.media.first = uploaded.get(firstAssetId);
      if (lastAssetId) spec.media.last = uploaded.get(lastAssetId);
      if (referenceAssetIds?.length) spec.media.references = referenceAssetIds.map(id => uploaded.get(id));
    }
    token.throwIfCancelled();
    const planned = await api.plan(spec);
    current(task.inputRevision);
    return {api, spec, planned};
  }
  async function plan(tabId, expected, values, assertActive, {local = false} = {}) {
    assertActive?.();
    const task = await build(tabId, expected, values, {local, requireReady: true});
    assertActive?.();
    const {planned} = await prepare(task, task.snapshot, {throwIfCancelled: () => assertActive?.()});
    assertActive?.();
    const g = planned?.geometry, positive = n => Number.isFinite(n) && n > 0;
    if (!g || ![g.width, g.height, g.frames, g.seconds, g.fps].every(positive))
      throw new AppError(CODES.SERVICE_IDENTITY, 'FreeVideo 没有返回有效的画面尺寸与帧数。');
    // 不回传原始预检对象，其中包含提示词、素材定位信息和完整后端参数。
    return {width: g.width, height: g.height, frames: g.frames, seconds: g.seconds, fps: g.fps,
      steps: positive(planned.sampling?.total_steps) ? planned.sampling.total_steps : null};
  }
  function jobId(task) {
    current(task.inputRevision);
    const prefix = 'freevideo:', id = task.comfyPromptId?.startsWith(prefix) && task.comfyPromptId.slice(prefix.length);
    if (!id || !isJobId(id)) throw new AppError(CODES.INVALID_STATE, '无法确认 FreeVideo 任务编号。');
    return id;
  }
  async function check(task) {
    const id = jobId(task), api = client(), job = await api.job(id);
    if (job.id !== id) return {state: 'unknown'};
    if (job.status === 'succeeded') {
      const key = libraryIdOf(job);
      if (!key || !/^[0-9a-f-]{36}$/.test(task.id)) return {state: 'unknown'};
      current(task.inputRevision);
      const subfolder = 'FreeVideo', filename = task.id + '.mp4';
      const dir = resolveInside(output(), subfolder, {realpath: true});
      await fs.promises.mkdir(dir, {recursive: true});
      resolveInside(output(), subfolder, {realpath: true});
      const dest = path.join(dir, filename);
      // 崩溃可能发生在文件发布后、任务终态写入前。仅认领内容完全相同的成品。
      const saved = await api.download(key, dest, {recoverExisting: true});
      const st = await fs.promises.lstat(dest, {bigint: true});
      if (!st.isFile() || Number(st.size) !== saved.bytes) throw new AppError(CODES.CONFLICT, '视频文件已变化。');
      // 后端会按采样步长对时长取整，只返回真实输出几何数据，不复制原始 job。
      const geometry = {};
      for (const field of ['width', 'height', 'frames', 'seconds']) {
        const n = job.result?.[field];
        if (Number.isFinite(n) && n > 0 && (field === 'seconds' || Number.isSafeInteger(n))) geometry[field] = n;
      }
      // 轮询可能从 99% 直接跳到终态，文件校验完成后明确写入最终进度。
      return {state: 'succeeded', progress: {value: 100, max: 100, node: 'FreeVideo'},
        outputs: [{kind: 'video', nodeId: 'FreeVideo', type: 'output', subfolder, filename,
        ...geometry, fileVersion: videoFileVersion(st)}]};
    }
    if (job.status === 'cancelled') return {state: 'cancelled'};
    if (job.status === 'failed' || job.status === 'interrupted') {
      return {state: 'failed', error: {code: 'FREEVIDEO_FAILED', message: 'FreeVideo 生成失败或中断，请在本机 FreeVideo 中查看任务。'}};
    }
    if (['queued', 'waiting'].includes(job.status)) return {state: 'submitted'};
    if (!['running', 'cancelling'].includes(job.status)) return {state: 'unknown'};
    const fraction = job.progress?.fraction, step = job.progress?.step;
    const progress = Number.isFinite(fraction) ? {value: Math.round(100 * Math.min(1, Math.max(0, fraction))), max: 100} :
      Number.isFinite(step?.done) && Number.isFinite(step?.total) && step.total > 0 ? {value: step.done, max: step.total} : null;
    return {state: 'running', ...(progress && {progress: {...progress, node: 'FreeVideo'}})};
  }
  return {
    list, describe, build, prepare, check, plan, autoStart,
    setStarter(fn) { startService = fn; },
    referencePath(id) {
      if (typeof id !== 'string' || !imported.test(id)) invalid('参考图编号无效。');
      return source(id).file;
    },
    async busy(task) {
      if (task) current(task.inputRevision);
      let state = await status().catch(() => null);
      if (task && !state?.ready && autoStart()) {
        current(task.inputRevision);
        await startService(task);
        state = await status();
      }
      const {ready, queue} = state ?? {};
      if (!ready) throw unavailable();
      if (task) current(task.inputRevision);
      return !!(queue.running || queue.pending || queue.agent_active);
    },
    async submit(task, {api, spec}) {
      const job = await api.submit(spec, task.requestId);
      return {prompt_id: isJobId(job?.id) ? 'freevideo:' + job.id : null};
    },
    cancel(task) { const id = jobId(task); return client().cancel(id); },
  };
}

const videoFileVersion = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
module.exports = {createVideoWorkflows, videoParameters, VideoInputError, videoFileVersion, isVideoWorkflow: id => titles.has(id)};
