'use strict';
// FreeVideo Agent v1 运行在独立的 ComfyUI 中。请求只走本机已登记的固定路由。
const fs = require('node:fs');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const {AppError, CODES} = require('../core/errors.cjs');
const {fileIdentity, identityFromStat, openOwnedTemp, publishNewFile, sameIdentity} = require('../core/publish-new-file.cjs');
const {validateSegment} = require('../core/paths.cjs');

const PREFIX = '/freevideo/agent/v1';
const MAX_VIDEO = 2 * 1024 ** 3, MAX_JSON = 8 * 1024 ** 2;
const isJobId = id => typeof id === 'string' && /^j[0-9a-f]{12}$/.test(id);
const isLibraryId = id => typeof id === 'string' && /^\d{4}-\d{2}-\d{2}\/[0-9a-f]{32}$/.test(id);
const invalid = message => new AppError(CODES.INVALID_ARGUMENT, message);
const protocolError = () => new AppError(CODES.SERVICE_IDENTITY, 'FreeVideo 响应不符合本机 Agent v1 接口。');

function libraryIdOf(job) {
  const id = job?.result?.library_id, url = job?.result?.video?.url;
  if (isLibraryId(id)) return id;
  const found = typeof url === 'string' && /^\/freevideo\/agent\/v1\/library\/(\d{4}-\d{2}-\d{2}\/[0-9a-f]{32})\/file$/.exec(url);
  return found?.[1] ?? null;
}

function installation(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) {
    throw invalid('请配置本机 FreeVideo 安装目录。');
  }
  const agent = path.join(root, 'agent');
  function read(name, max) {
    const file = path.join(agent, name), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > max) throw protocolError();
    return fs.readFileSync(file, 'utf8').trim();
  }
  let endpoint;
  try {
    if (!fs.lstatSync(agent).isDirectory()) throw protocolError();
    endpoint = JSON.parse(read('endpoint.json', 4096));
  } catch { throw new AppError(CODES.SERVICE_UNAVAILABLE, '未找到 FreeVideo 服务信息，请启动 FreeVideo 并启用 Agent。'); }
  // 禁止路径、userinfo、别名主机及非本机地址。localhost 固定解析到回环地址。
  if (typeof endpoint?.url !== 'string' || !/^https?:\/\/(127\.0\.0\.1|\[::1\]|localhost):\d{1,5}\/?$/.test(endpoint.url) ||
      (endpoint.api != null && endpoint.api !== PREFIX)) throw protocolError();
  let url;
  try { url = new URL(endpoint.url); } catch { throw protocolError(); }
  if (url.port === '0') throw protocolError();
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  let token;
  try { token = read('token', 256); } catch { /* 缺少凭据与格式无效同样处理 */ }
  if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new AppError(CODES.CREDENTIAL_UNAVAILABLE, 'FreeVideo 本机凭据不可用，请重启 FreeVideo 并检查 Agent 设置。');
  }
  return {origin: url.origin, token};
}

async function readJson(response) {
  try {
    let size = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_JSON) throw protocolError();
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* 解析失败时异常原文可能含路径、提示词或认证信息。 */ }
  throw protocolError();
}

function projectStatus(info) {
  const {queue, limits} = info;
  if (info.api_version !== 1 || typeof info.ready !== 'boolean' || !info.kinds?.generate ||
      ![queue?.running, queue?.pending, queue?.agent_active].every(n => Number.isSafeInteger(n) && n >= 0)) throw protocolError();
  const bounded = {};
  for (const key of ['width', 'height', 'seconds']) {
    const range = limits?.[key];
    if (Array.isArray(range) && range.length === (key === 'seconds' ? 2 : 3) && range.every(Number.isFinite)) bounded[key] = range;
  }
  for (const key of ['fps', 'references', 'upload_bytes']) if (Number.isSafeInteger(limits?.[key])) bounded[key] = limits[key];
  return {
    ready: info.ready, version: typeof info.freevideo_version === 'string' ? info.freevideo_version : null,
    qualities: ['light', 'medium', 'high', 'max'].filter(name => Object.hasOwn(info.quality ?? {}, name)),
    limits: bounded, queue: {running: queue.running, pending: queue.pending, agent_active: queue.agent_active},
  };
}

function jobOf(data, expected) {
  const job = data.job ?? data;
  if (!isJobId(job.id) || (expected && job.id !== expected) || (job.kind && job.kind !== 'generate') ||
      !['waiting', 'queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted'].includes(job.status)) throw protocolError();
  return job;
}

function createFreeVideoClient({root, fetchImpl = fetch, maxVideoBytes = MAX_VIDEO}) {
  // 一个客户端在整个任务期间绑定同一安装实例，不能因中途修改配置而重定向。
  let config, setupError, checking, checkedUntil = 0;
  try { config = installation(root); } catch (e) { setupError = e; }
  async function request(route, {body, key, timeout = 30000} = {}) {
    const launcher = route === '/freevideo/launcher';
    if (setupError) throw setupError;
    if (!launcher) await verify();
    const headers = launcher ? {} : {Authorization: 'Bearer ' + config.token, 'X-FreeVideo-Client': 'yingzuo'};
    if (key) headers['Idempotency-Key'] = key;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(config.origin + (launcher ? '' : PREFIX) + route, {
        method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout), redirect: 'error', credentials: 'omit',
      });
    } catch {
      checkedUntil = 0;
      throw new AppError(CODES.NETWORK, '无法连接 FreeVideo 或请求超时，请确认服务状态。');
    }
    if (response.ok && !response.redirected) return response;
    checkedUntil = 0;
    await response.body?.cancel().catch(() => {});
    if (launcher || response.redirected || (response.status >= 300 && response.status < 400)) throw protocolError();
    const status = response.status;
    if (status === 404 && /^\/(jobs|library)\//.test(route)) throw new AppError(CODES.NOT_FOUND, 'FreeVideo 找不到指定任务或视频。');
    if (status >= 400 && status < 500) {
      if (status === 401 || status === 403) {
        throw new AppError(route === '/jobs' ? CODES.INVALID_ARGUMENT : CODES.CREDENTIAL_UNAVAILABLE, 'FreeVideo 拒绝访问，请检查 Agent 设置和本机凭据。');
      }
      throw invalid('FreeVideo 拒绝请求（HTTP ' + status + '），请检查参数或参考素材。');
    }
    // 5xx/传输中断无法证明后端未接收任务；上层应保留未知状态，不能重新生成任务。
    throw new AppError(CODES.HTTP, 'FreeVideo 服务异常（HTTP ' + status + '）。');
  }
  async function verify() {
    if (Date.now() < checkedUntil) return;
    checking ??= request('/freevideo/launcher', {timeout: 5000}).then(readJson).then(info => {
      const matches = (reported, local) => typeof reported === 'string' && path.isAbsolute(reported) && path.relative(local, reported) === '';
      if (info.protocol !== 1 || !matches(info.engine_root, root) || !matches(info.comfy_root, path.join(root, 'ComfyUI'))) throw protocolError();
      checkedUntil = Date.now() + 5000;
    }).finally(() => { checking = null; });
    return checking;
  }
  const json = (route, options) => request(route, options).then(readJson);
  return {
    status: () => json('', {timeout: 10000}).then(projectStatus),
    plan: spec => json('/plan', {body: spec, timeout: 60000}),
    async upload({name, bytes}) {
      if (typeof name !== 'string' || /[\\/]/.test(name) || validateSegment(name) || !Buffer.isBuffer(bytes) || !bytes.length ||
          Math.ceil(bytes.length / 3) * 4 + 4096 > 96 * 1024 ** 2) throw invalid('FreeVideo 参考素材无效或超出上传限制。');
      const {file} = await json('/media', {body: {name, data_base64: bytes.toString('base64')}, timeout: 120000});
      if (typeof file !== 'string' || !/^freevideo\/agent\/assets\/[a-f0-9]{64}\.[a-z0-9]{2,5}$/.test(file)) throw protocolError();
      return file;
    },
    async submit(spec, requestId) {
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) throw invalid('FreeVideo 请求标识无效。');
      return jobOf(await json('/jobs', {body: spec, key: requestId, timeout: 60000}));
    },
    async job(id) {
      if (!isJobId(id)) throw invalid('FreeVideo 任务标识无效。');
      return jobOf(await json('/jobs/' + id), id);
    },
    async cancel(id) {
      if (!isJobId(id)) throw invalid('FreeVideo 任务标识无效。');
      return jobOf(await json('/jobs/' + id + '/cancel', {body: {}}), id);
    },
    async download(id, destination, {recoverExisting = false} = {}) {
      if (!isLibraryId(id) || typeof destination !== 'string' || !path.isAbsolute(destination) || /^[\\/]{2}/.test(destination) ||
          path.extname(destination).toLowerCase() !== '.mp4' || validateSegment(path.basename(destination))) throw invalid('FreeVideo 视频标识或输出路径无效。');
      const response = await request('/library/' + id + '/file', {timeout: 600000});
      return saveVideo(response, destination, Math.min(MAX_VIDEO, maxVideoBytes), recoverExisting === true);
    },
  };
}

// 重启恢复只允许认领同一份已落盘视频。摘要来自本次下载的数据流，不能由本地临时路径替代。
async function matchesExisting(file, size, expected) {
  let handle;
  try {
    const before = fs.lstatSync(file, {bigint: true}), identity = identityFromStat(before);
    const unchanged = st => sameIdentity(identity, identityFromStat(st)) && st.nlink === 1n &&
      st.size === before.size && st.mtimeNs === before.mtimeNs && st.ctimeNs === before.ctimeNs;
    if (!identity || before.nlink !== 1n || before.size !== BigInt(size)) return false;
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    if (!unchanged(await handle.stat({bigint: true}))) return false;
    const hash = createHash('sha256');
    let read = 0;
    for await (const chunk of handle.createReadStream({autoClose: false})) {
      read += chunk.length;
      if (read > size) return false;
      hash.update(chunk);
    }
    return read === size && hash.digest().equals(expected) && unchanged(await handle.stat({bigint: true})) &&
      unchanged(fs.lstatSync(file, {bigint: true}));
  } catch { return false; }
  finally { if (handle) await handle.close().catch(() => {}); }
}

async function saveVideo(response, destination, limit, recoverExisting) {
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const expected = response.headers.get('content-length');
  const badVideo = () => new AppError(CODES.INTEGRITY, 'FreeVideo 视频格式或长度无效，未保存输出。');
  if (response.status !== 200 || !response.body || !['video/mp4', 'application/octet-stream'].includes(mime) ||
      !Number.isSafeInteger(limit) || (expected !== null && (!/^\d+$/.test(expected) || Number(expected) > limit))) {
    await response.body?.cancel().catch(() => {});
    throw badVideo();
  }
  const dir = path.dirname(destination), temp = path.join(dir, '.freevideo-' + randomUUID() + '.tmp');
  let owned, recovered, digest, size = 0;
  try {
    fs.mkdirSync(dir, {recursive: true});
    owned = openOwnedTemp(temp);
    const output = fs.createWriteStream(temp, {fd: owned.fd, autoClose: true});
    const hash = recoverExisting ? createHash('sha256') : null;
    await pipeline(response.body, async function* (source) {
      const header = Buffer.alloc(12);
      for await (const chunk of source) {
        if (size < header.length) {
          header.set(chunk.subarray(0, header.length - size), size);
          if (size + chunk.length >= header.length && (header.toString('latin1', 4, 8) !== 'ftyp' ||
              !/^(?:isom|iso[2-9]|mp4[12]|avc1|dash|M4V )$/.test(header.toString('latin1', 8, 12)))) throw badVideo();
        }
        size += chunk.length;
        if (size > limit) throw badVideo();
        hash?.update(chunk);
        yield chunk;
      }
      const boxSize = header.readUInt32BE(0);
      if (boxSize < 16 || boxSize >= size ||
          (expected !== null && size !== Number(expected))) throw badVideo();
    }, output);
    if (!sameIdentity(owned.identity, fileIdentity(temp))) throw badVideo();
    digest = hash?.digest();
    return await publishNewFile(temp, destination);
  } catch (error) {
    if (!response.body.locked) await response.body.cancel().catch(() => {});
    if (error.code === 'EEXIST' && digest && await matchesExisting(destination, size, digest)) {
      recovered = {bytes: size, tempRetained: false, recovered: true};
      return recovered;
    }
    if (error.code === 'EEXIST') throw new AppError(CODES.CONFLICT, '视频输出已存在，未覆盖。');
    if (error.code === 'ENOSPC') throw new AppError(CODES.DISK_SPACE, '保存 FreeVideo 视频时磁盘空间不足。');
    throw badVideo();
  } finally {
    try { if (owned && sameIdentity(owned.identity, fileIdentity(temp))) fs.unlinkSync(temp); }
    catch { if (recovered) recovered.tempRetained = true; }
  }
}
module.exports = {createFreeVideoClient, isJobId, libraryIdOf};
