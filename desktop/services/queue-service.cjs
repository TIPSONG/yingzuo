'use strict';
// Q03–Q07、Q10：单一串行调度器。只允许一个本应用任务处于 submitting/submitted/running；
// FIFO；Gemma 阶段与绘图共用 GPU 锁；外部任务存在时等待；响应丢失时先核对 queue/history，
// 不能证明时置 unknown，绝不自动重发。完成以 history 终态为准。
const {AppError, CODES} = require('../core/errors.cjs');
const {CancelToken} = require('../core/locks.cjs');
const {parseQueue, parseHistoryEntry, nodeErrorList} = require('../adapters/comfy-http.cjs');
const {planBatch} = require('../../shared/batch-plan.cjs');
const {TERMINAL_STATES} = require('../../shared/schema.cjs');
const ACTIVE = ['preparing', 'submitting', 'submitted', 'running', 'reconciling'];
const SOCKET_EVENTS = new Set(['execution_start', 'progress', 'executing', 'execution_cached']);
const isVideoId = id => typeof id === 'string' && id.length <= 120 && /^freevideo:[A-Za-z0-9_-]+$/.test(id);
function assertSnapshot(kind, snapshot) {
  if (kind === 'freevideo') {
    if (!snapshot?.freevideo) throw new AppError(CODES.INVALID_ARGUMENT, '缺少 FreeVideo 工作流快照。');
  } else if (!snapshot?.apiPrompt || typeof snapshot.apiPrompt !== 'object' || !Object.keys(snapshot.apiPrompt).length) {
    throw new AppError(CODES.INVALID_ARGUMENT, '空图不能运行：没有可提交的节点。');
  }
}

class QueueService {
  /**
   * @param o.tasks TaskRepository  o.client() → ComfyHttpClient  o.gpuLock Mutex  o.events EventBus
   *   o.prepare(task, snapshot, client, token) → 返回实际提交的 API prompt（上传参考图等）
   *   o.freevideo 可选的独立视频后端，与普通工作流共用同一条队列和 GPU 锁
   *   o.onTerminal(task) 终态回调（作品关联）
   */
  constructor({tasks, client, freevideo = null, gpuLock, events, logger, clientId, prepare = async (_t, s) => s.apiPrompt, onTerminal = () => {}, pollMs = 1500, externalWaitMs = 3000, sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now()}) {
    Object.assign(this, {tasks, client, freevideo, gpuLock, events, logger, clientId, prepare, onTerminal, pollMs, externalWaitMs, sleep, now});
    this.paused = false; this.running = null; this.tokens = new Map(); this.external = new Map(); this.pumping = false; this.stopped = false; this.idleWaiters = []; this.leases = new Map(); this.leaseSeq = 0; this.ready = Promise.resolve(); this.followers = new Map(); this.starting = 0;
    this.terminalNotified = new Set();
    this.waiting = null;
  }
  /* ---------- 入队 ---------- */
  enqueue({kind = 'generate', workflowId, snapshot, inputRevision, groupId = null}) {
    assertSnapshot(kind, snapshot);
    const task = this.tasks.create({kind, workflowId, snapshot, inputRevision, clientId: this.clientId, groupId});
    this.kick();
    return task;
  }
  /** R19：整组在同一数据库事务中登记；任一项失败整组不登记。 */
  enqueueGroup(specs) {
    for (const sp of specs) assertSnapshot(sp.kind, sp.snapshot);
    const created = this.tasks.createGroup(specs.map(({kind, workflowId, snapshot, inputRevision, groupId}) =>
      ({kind, workflowId, snapshot, inputRevision, clientId: this.clientId, groupId})));
    this.kick();
    return created;
  }
  activeTasks() { return this.tasks.list({states: ACTIVE, limit: 50}); }
  isIdle() { return !this.activeTasks().length && !this.tasks.nextQueued(); }
  /** 等待本应用任务全部结束；timeoutMs 到期抛 TIMEOUT（不当作空闲）。 */
  waitForIdle({timeoutMs} = {}) {
    if (!this.activeTasks().length && !this.starting) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = null;
      const done = () => { clearTimeout(timer); resolve(); };
      this.idleWaiters.push(done);
      if (timeoutMs) timer = setTimeout(() => { this.idleWaiters = this.idleWaiters.filter(w => w !== done); reject(new AppError(CODES.TIMEOUT, `等待任务结束超时（${Math.round(timeoutMs / 1000)} 秒）。`)); }, timeoutMs);
    });
  }
  /** PR11-R01：暂停租约。系统暂停（维护/退出）与用户暂停分开；释放租约不会把用户暂停的任务改回排队。 */
  acquirePause(reason) {
    const id = ++this.leaseSeq; this.leases.set(id, reason);
    this.events?.emit('queue.state', null, this.state());
    let released = false;
    const release = () => { if (released) return; released = true; this.leases.delete(id); this.events?.emit('queue.state', null, this.state()); this.kick(); };
    release.reason = reason;
    return release;
  }
  releasePauses(reason) { for (const [id, r] of [...this.leases]) if (r === reason) this.leases.delete(id); this.events?.emit('queue.state', null, this.state()); this.kick(); }
  pause() { this.paused = true; this.events?.emit('queue.state', null, this.state()); }
  resume() {
    this.tasks.setPendingPaused(false, '继续');
    this.paused = false;
    this.events?.emit('queue.state', null, this.state()); this.kick();
  }
  state() { return {paused: this.paused, holds: [...this.leases.values()], runningTaskId: this.running, external: [...this.external.values()], waiting: this.waiting}; }
  setWaiting(reason, error) {
    if (!reason && !this.waiting) return;
    this.waiting = reason;
    if (reason !== 'external') this.external.clear();
    this.events?.emit('queue.state', null, {...this.state(), ...(error && {error})});
  }
  /** S01：提交屏障——任何 await 之后都要重检；被阻止时任务保持 queued。 */
  blocked(taskId) {
    // 预检或等 GPU 时，用户可能刚为状态未知的旧任务启动了核对与跟踪。
    return this.paused || this.leases.size > 0 || this.stopped || this.followers.size > 0 ||
      (taskId != null && this.tasks.get(taskId)?.state !== 'queued');
  }
  settleIdle() { if (!this.activeTasks().length && !this.starting) { const w = this.idleWaiters.splice(0); w.forEach(r => r()); } }
  kick() { if (!this.pumping && !this.stopped) this.pump().catch(e => this.logger?.error('queue pump failed', {error: e.message})); }
  stop() { this.stopped = true; }
  /* ---------- 主循环 ---------- */
  async pump() {
    this.pumping = true;
    try {
      await this.ready; // R12：启动恢复完成前不提交
      while (!this.paused && !this.leases.size && !this.stopped) {
        if (this.followers.size) { await Promise.race(this.followers.values()); continue; } // 存量后端任务结束前不提交新任务
        if (!this.running && this.activeTasks().length) { await this.resumeActive(); continue; }
        const next = this.tasks.nextQueued();
        if (!next) break;
        const video = next.kind === 'freevideo';
        let client;
        try { client = this.client(); }
        catch (e) {
          if (!video) { this.logger?.warn('queue: no client', {error: e.message}); break; }
        }
        // S01：从查询后端队列起即计入 in-flight，waitForIdle 不会在此期间返回
        this.starting++;
        let held = true; const drop = () => { if (held) { held = false; this.starting--; } };
        try {
          // 未确认的任务可能仍在占用显卡。仅在出现过视频失联时才让图像任务检查另一端。
          if (video || (this.freevideo && this.tasks.hasUnknownBackend(true))) {
            let busy;
            try {
              if (!this.freevideo) throw new AppError(CODES.SERVICE_UNAVAILABLE, 'FreeVideo 未启用。');
              busy = await this.freevideo.busy(video ? next : null);
            } catch (e) {
              if (this.blocked(next.id)) continue;
              if (!video) {
                this.setWaiting('video-unknown');
                await this.sleep(this.externalWaitMs);
                continue;
              }
              // 新视频尚未提交，可以明确失败。
              this.tasks.transition(next.id, 'preparing', {reason: '检查 FreeVideo 服务'});
              this.notifyTerminal(this.tasks.transition(next.id, 'failed', {reason: 'FreeVideo 不可用', patch: {error: {message: e.message, code: e.code ?? null}}}));
              continue;
            }
            if (this.blocked(next.id)) continue;
            if (busy) {
              this.external.clear();
              this.setWaiting('external');
              await this.sleep(this.externalWaitMs);
              continue;
            }
          }
          // 图像服务在线时尊重它的外部队列，离线时独立视频后端仍可运行。
          let q = {running: [], pending: []};
          if (!client && this.tasks.hasUnknownBackend(false)) {
            this.setWaiting('service'); await this.sleep(this.externalWaitMs); continue;
          }
          try { if (client) q = parseQueue(await client.queue()); }
          catch (e) {
            if (!video || this.tasks.hasUnknownBackend(false)) {
              this.setWaiting('service', e.message); await this.sleep(this.externalWaitMs); continue;
            }
          }
          if (this.blocked(next.id)) continue; // 等待期间取得了暂停租约 / 任务被取消
          this.external.clear();
          const jobs = [...q.running, ...q.pending];
          if (jobs.length) {
            // 后端仍有作业时一律等待，包括早先响应丢失、之后才出现在后端的本机作业。
            const owned = this.tasks.knownBackendPromptIds(jobs);
            const running = new Set(q.running.map(job => job.promptId));
            for (const {promptId} of jobs) {
              if (!owned.has(promptId)) this.external.set(promptId, {promptId, running: running.has(promptId)});
            }
            this.setWaiting(this.external.size ? 'external' : 'backend');
            await this.sleep(this.externalWaitMs);
            continue;
          }
          this.setWaiting(null);
          await this.runTask(next, client, drop);
        } finally { drop(); }
      }
    } finally {
      this.setWaiting(null);
      this.pumping = false;
      this.settleIdle();
    }
  }
  async runTask(task, client, admitted = () => {}) {
    const token = new CancelToken(); this.tokens.set(task.id, token); this.running = task.id;
    const release = await this.gpuLock.acquire({owner: `task:${task.id}`});
    try {
      // S01：取得 GPU 锁后最终重检；通过后同步进入 preparing（之间无 await），再交出 in-flight 计数
      if (this.blocked(task.id)) return;
      task = this.tasks.transition(task.id, 'preparing', {reason: '开始准备'});
      admitted();
      let prompt;
      try {
        const snapshot = this.tasks.snapshotOf(task);
        prompt = task.kind === 'freevideo'
          ? await this.freevideo.prepare(task, snapshot, token)
          : await this.prepare(task, snapshot, client, token);
      }
      catch (e) {
        if (token.cancelled) { this.tasks.transition(task.id, 'cancelled', {reason: '准备阶段取消'}); return; }
        this.tasks.transition(task.id, 'failed', {reason: '准备失败', patch: {error: {message: e.message, code: e.code ?? null}}}); return;
      }
      if (token.cancelled) { this.tasks.transition(task.id, 'cancelled', {reason: '提交前取消'}); return; }
      // 先持久化 submitting，再发请求。
      task = this.tasks.transition(task.id, 'submitting', {reason: '提交'});
      if (task.kind === 'freevideo') {
        await this.submitFreeVideo(task, prompt, token);
        return;
      }
      let response;
      try { response = await client.submit({prompt, clientId: task.clientId, requestId: task.requestId, promptId: task.requestId}); }
      catch (e) {
        if (e.code === 'INVALID_ARGUMENT') { this.tasks.transition(task.id, 'failed', {reason: '工作流校验失败', patch: {error: {message: e.message, nodeErrors: nodeErrorList(e.details?.nodeErrors)}}}); return; }
        // 响应丢失：不能重发，先核对。
        this.tasks.transition(task.id, 'reconciling', {reason: `提交响应丢失：${e.message}`});
        await this.reconcile(task.id);
        await this.follow(task.id, token);
        return;
      }
      const promptId = response?.prompt_id;
      if (!promptId) { this.tasks.transition(task.id, 'reconciling', {reason: '提交返回缺少 prompt_id'}); await this.reconcile(task.id); await this.follow(task.id, token); return; }
      if (response.node_errors && Object.keys(response.node_errors).length) this.logger?.warn('prompt accepted with node_errors', {taskId: task.id});
      this.tasks.transition(task.id, 'submitted', {reason: promptId === task.requestId ? '已提交（服务端采纳客户端 prompt_id）' : '已提交', patch: {comfyPromptId: promptId}});
      await this.follow(task.id, token);
    } finally {
      release(); this.tokens.delete(task.id); this.running = null;
    }
  }
  /** FreeVideo 不支持按客户端 requestId 查找，缺少服务端编号时不得猜测或重发。 */
  unknownVideo(task, error) {
    const message = (error?.message || (typeof error === 'string' && error) || '无法确认 FreeVideo 任务状态') + '，未自动重发。';
    return this.tasks.transition(task.id, 'unknown', {reason: message, patch: {error: {message, code: error?.code ?? null}}});
  }
  async submitFreeVideo(task, spec, token) {
    let response;
    try { response = await this.freevideo.submit(task, spec); }
    catch (e) {
      if ([CODES.INVALID_ARGUMENT, CODES.FORBIDDEN, CODES.UNSUPPORTED].includes(e.code)) {
        this.notifyTerminal(this.tasks.transition(task.id, 'failed', {reason: 'FreeVideo 拒绝提交', patch: {error: {message: e.message, code: e.code}}}));
      } else this.unknownVideo(task, e);
      return;
    }
    if (!isVideoId(response?.prompt_id)) return this.unknownVideo(task, 'FreeVideo 未返回有效的任务编号');
    this.tasks.transition(task.id, 'submitted', {reason: 'FreeVideo 已接收', patch: {comfyPromptId: response.prompt_id}});
    // 用户在 POST 期间取消：先保存真实编号，再定向取消。取消请求失败仍须跟踪后端。
    if (token.cancelled) {
      try { await this.cancel(task.id); }
      catch (e) {
        this.logger?.warn('FreeVideo 取消请求失败', {id: task.id, error: e.message});
        this.events?.emit('tasks.progress', task.id, {progress: {cancelRequested: false, error: e.message}});
      }
    }
    await this.follow(task.id, token);
  }
  async checkFreeVideo(task) {
    if (!isVideoId(task.comfyPromptId)) return this.unknownVideo(task, '缺少 FreeVideo 任务编号，无法核对');
    if (!this.freevideo) return this.unknownVideo(task, 'FreeVideo 未启用，无法核对');
    let result;
    try { result = await this.freevideo.check(task); }
    catch (error) { result = {state: 'unknown', error}; }
    const current = this.tasks.get(task.id);
    if (current.state !== task.state || current.comfyPromptId !== task.comfyPromptId) return current;
    const {state, progress, outputs, error} = result ?? {};
    if (TERMINAL_STATES.includes(state)) {
      const finished = this.tasks.transition(task.id, state, {reason: 'FreeVideo 确认终态', patch: {
        outputs: outputs ?? [], progress: progress ?? current.progress, error: typeof error === 'string' ? {message: error} : error ?? null,
      }});
      this.notifyTerminal(finished);
      this.settleIdle();
      return finished;
    }
    if (state !== 'submitted' && state !== 'running') return this.unknownVideo(current, error);
    // 已运行任务不因较旧的响应退回 submitted。
    if (current.state === 'reconciling' || (current.state === 'submitted' && state === 'running')) {
      return this.tasks.transition(task.id, state, {reason: 'FreeVideo 确认任务状态', patch: {error: null, progress: progress ?? current.progress}});
    }
    if (progress && JSON.stringify(progress) !== JSON.stringify(current.progress)) return this.tasks.setProgress(task.id, progress);
    return current;
  }
  /** 跟踪直到终态：WS 事件加速，history 为准；轮询兜底。 */
  async follow(taskId, token) {
    for (;;) {
      let task = this.tasks.get(taskId);
      if (['succeeded', 'failed', 'cancelled', 'unknown'].includes(task.state)) { this.notifyTerminal(task); return task; }
      if (task.state === 'reconciling') { await this.reconcile(taskId); continue; }
      if (task.kind === 'freevideo') {
        const current = await this.checkFreeVideo(task);
        if (current.state === 'running' || current.state === 'submitted') await this.sleep(this.pollMs);
        continue;
      }
      let client; try { client = this.client(); } catch { await this.sleep(this.pollMs); continue; }
      try {
        const h = await client.history(task.comfyPromptId);
        const entry = parseHistoryEntry(h?.[task.comfyPromptId]);
        if (entry?.state) { this.finish(task, entry); continue; }
        const q = parseQueue(await client.queue());
        const isRunning = q.running.some(i => i.promptId === task.comfyPromptId), isPending = q.pending.some(i => i.promptId === task.comfyPromptId);
        if (isRunning && task.state === 'submitted') {
          const current = this.tasks.get(taskId);
          if (current.comfyPromptId !== task.comfyPromptId) continue;
          if (current.state === 'submitted') this.tasks.transition(taskId, 'running', {reason: '后端开始执行'});
          else if (current.state !== 'running') continue;
        }
        if (!isRunning && !isPending && !entry) {
          // 既不在队列也不在 history：再确认一次，仍没有则 unknown，不重发。
          const stillTracking = () => {
            const current = this.tasks.get(taskId);
            return (current.state === 'submitted' || current.state === 'running') && current.comfyPromptId === task.comfyPromptId;
          };
          if (!stillTracking()) continue;
          await this.sleep(this.pollMs);
          if (!stillTracking()) continue;
          const again = parseHistoryEntry((await client.history(task.comfyPromptId))?.[task.comfyPromptId]);
          if (again?.state) { this.finish(task, again); continue; }
          if (!stillTracking()) continue;
          const q2 = parseQueue(await client.queue());
          if (!stillTracking()) continue;
          if (![...q2.running, ...q2.pending].some(i => i.promptId === task.comfyPromptId)) { this.tasks.transition(taskId, 'unknown', {reason: '后端队列与历史都找不到该任务（可能被清空或服务重启）'}); continue; }
        }
      } catch (e) {
        this.events?.emit('tasks.progress', taskId, {progress: {connection: 'lost', error: e.message}});
      }
      await this.sleep(this.pollMs);
    }
  }
  /** Reconciliation and ordinary polling share completion effects; concurrent observers notify once per session. */
  notifyTerminal(task) {
    if (!TERMINAL_STATES.includes(task.state) || this.terminalNotified.has(task.id)) return;
    this.terminalNotified.add(task.id);
    try { Promise.resolve(this.onTerminal(task)).catch(e => this.logger?.warn('任务终态处理失败', {id: task.id, error: e.message})); }
    catch (e) { this.logger?.warn('任务终态处理失败', {id: task.id, error: e.message}); }
  }
  finish(task, entry) {
    const current = this.tasks.get(task.id);
    if (TERMINAL_STATES.includes(current.state)) { this.notifyTerminal(current); return; }
    if (current.state === 'unknown') this.tasks.transition(task.id, 'reconciling', {reason: '收到此前状态未知任务的后端历史'});
    if (current.state === 'submitted' && entry.state !== 'cancelled') this.tasks.transition(task.id, 'running', {reason: '历史记录显示已执行'});
    const finished = this.tasks.transition(task.id, entry.state, {reason: '以 history 终态确认', patch: {outputs: entry.outputs, error: entry.error, progress: {cachedNodes: entry.cachedNodes}}});
    this.notifyTerminal(finished);
    this.settleIdle();
  }
  /** 第 5.4 节：核对后端 queue/history 再决定状态；无法证明则 unknown。 */
  async reconcile(taskId) {
    let task = this.tasks.get(taskId);
    if (task.state !== 'reconciling') task = this.tasks.transition(taskId, 'reconciling', {reason: '核对后端状态'});
    if (task.kind === 'freevideo') return this.checkFreeVideo(task);
    let match, reason = '队列与历史都没有该请求；无法证明是否已执行，未自动重发';
    try { match = await this.findBackendTask(task); }
    catch (e) { reason = `核对失败：${e.message}`; }
    // 后端响应到达前，用户可能已取消任务，或其他观察者已确认终态。
    const current = this.tasks.get(taskId);
    if (current.state !== 'reconciling') return current;
    if (!match) return this.tasks.transition(taskId, 'unknown', {reason});
    const matched = this.tasks.transition(taskId, match.state, {reason: match.reason, patch: {comfyPromptId: match.promptId}});
    if (!match.entry) return matched;
    this.finish(matched, match.entry);
    return this.tasks.get(taskId);
  }
  async findBackendTask(task) {
    const client = this.client();
    const candidates = new Set([task.comfyPromptId, task.requestId].filter(Boolean));
    const response = await client.queue();
    let q, queueError;
    // 格式错误不能证明任务已消失；仍可由独立的 history 确认终态。
    try { q = parseQueue(response); } catch (error) { queueError = error; }
    const inQueue = q && [...q.running, ...q.pending].find(i => candidates.has(i.promptId) || i.requestId === task.requestId);
    if (inQueue) {
      const running = q.running.some(i => i.promptId === inQueue.promptId);
      return {state: running ? 'running' : 'submitted', promptId: inQueue.promptId, reason: '在后端队列中找到'};
    }
    for (const promptId of candidates) {
      const entry = parseHistoryEntry((await client.history(promptId))?.[promptId]);
      if (entry?.state) return {state: 'running', promptId, entry, reason: '在历史中找到'};
    }
    const all = await client.history();
    for (const [promptId, raw] of Object.entries(all ?? {})) {
      const entry = parseHistoryEntry(raw);
      if (entry?.requestId === task.requestId && entry.state) return {state: 'running', promptId, entry, reason: '按 extra_data 标记在历史中找到'};
    }
    if (queueError) throw queueError;
    return null;
  }
  /** 启动恢复（Q10）：未提交 → paused；提交中/已提交 → 核对。 */
  /** R12/D08：返回的 Promise 即 ready；恢复期间 pump 等待。存量后端任务独立跟踪到终态，不依赖新任务或“继续”。 */
  recoverOnStartup() {
    if (this.tasks.db?.readonly) { this.paused = true; return this.ready; }
    // 同步阶段：只暂停此刻已存在的未提交任务（恢复期间新建的任务保持排队，等 ready 后提交）
    try { this.tasks.setPendingPaused(true, '应用重启：未提交任务暂停，等待继续'); }
    catch (error) { this.paused = true; throw error; }
    const stale = this.tasks.list({states: ['submitting', 'submitted', 'running', 'reconciling'], limit: 100});
    if (this.tasks.list({states: ['paused'], limit: 1}).length) this.paused = true;
    this.ready = (async () => {
      for (const t of stale) {
        if (this.tasks.get(t.id).state !== 'reconciling') this.tasks.transition(t.id, 'reconciling', {reason: '应用重启，核对后端状态'});
        try { await this.reconcile(t.id); } catch (e) { this.logger?.warn('启动核对失败', {id: t.id, error: e.message}); }
        const now = this.tasks.get(t.id);
        if (['submitted', 'running', 'reconciling'].includes(now.state)) this.startFollower(now.id);
      }
    })();
    return this.ready;
  }
  startFollower(id, initialCheck) {
    if (this.followers.has(id)) return this.followers.get(id);
    const follow = () => this.follow(id, new CancelToken());
    const p = (initialCheck ? initialCheck.then(follow) : follow()).catch(e => this.logger?.warn('跟踪失败', {id, error: e.message})).finally(() => { this.followers.delete(id); this.settleIdle(); this.kick(); });
    this.followers.set(id, p); return p;
  }
  /** 重启或断连后，继续跟踪仍在后端的任务 */
  async resumeActive() {
    for (const t of this.activeTasks()) {
      if (t.state === 'preparing') { this.tasks.transition(t.id, 'paused', {reason: '准备中断，暂停'}); continue; }
      const release = await this.gpuLock.acquire({owner: `follow:${t.id}`});
      this.running = t.id;
      try { await this.follow(t.id, new CancelToken()); } finally { release(); this.running = null; }
    }
  }
  /* ---------- 取消与重试（Q07） ---------- */
  async cancel(taskId, opts = {}) {
    const task = this.tasks.get(taskId);
    if (!task) throw new AppError(CODES.NOT_FOUND, '任务不存在。');
    if (TERMINAL_STATES.includes(task.state)) return task;
    if (['draft', 'queued', 'paused'].includes(task.state)) return this.tasks.transition(taskId, 'cancelled', {reason: '未提交前取消'});
    if (task.state === 'preparing') { this.tokens.get(taskId)?.cancel('用户取消'); return this.tasks.get(taskId); }
    if (task.state === 'unknown') return this.tasks.transition(taskId, 'cancelled', {reason: '用户确认放弃状态未知的任务（未向后端发送取消）'});
    if (task.kind === 'freevideo') {
      if (task.state === 'submitting' && this.tokens.has(taskId)) {
        this.tokens.get(taskId).cancel('提交期间取消');
        return task;
      }
      if (!isVideoId(task.comfyPromptId) || !this.freevideo) throw new AppError(CODES.INVALID_STATE, 'FreeVideo 不可用或缺少任务编号，无法定向取消。');
      await this.freevideo.cancel(task);
      const current = this.tasks.get(taskId);
      if (ACTIVE.includes(current.state)) this.events?.emit('tasks.progress', taskId, {progress: {cancelRequested: true, mode: 'freevideo'}});
      return current;
    }
    if (!task.comfyPromptId) throw new AppError(CODES.INVALID_STATE, '任务正在提交，尚无后端编号；请等待核对完成后再取消。');
    const client = this.client();
    const targeted = await client.cancelJob?.(task.comfyPromptId);
    if (targeted && !targeted.cancelled) return this.tasks.get(taskId);
    const response = await client.queue();
    const current = this.tasks.get(taskId);
    if (TERMINAL_STATES.includes(current.state)) return current;
    const q = parseQueue(response);
    if (targeted || q.pending.some(i => i.promptId === task.comfyPromptId)) {
      if (targeted) {
        this.events?.emit('tasks.progress', taskId, {progress: {cancelRequested: true, mode: 'job'}});
        if ([...q.pending, ...q.running].some(i => i.promptId === task.comfyPromptId)) return this.tasks.get(taskId);
      } else {
        await client.deleteQueued([task.comfyPromptId]);
        const after = parseQueue(await client.queue());
        if ([...after.pending, ...after.running].some(i => i.promptId === task.comfyPromptId)) throw new AppError(CODES.CONFLICT, '后端没有移除该排队任务，请稍后重试。');
      }
      // Dequeued jobs have no Comfy history; if execution won the race, preserve its terminal result.
      const entry = parseHistoryEntry((await client.history(task.comfyPromptId))?.[task.comfyPromptId]);
      const latest = this.tasks.get(taskId);
      if (TERMINAL_STATES.includes(latest.state)) return latest;
      if (entry?.state) { this.finish(latest, entry); return this.tasks.get(taskId); }
      return this.tasks.transition(taskId, 'cancelled', {reason: '从后端队列移除'});
    }
    if (q.running.some(i => i.promptId === task.comfyPromptId)) {
      // S03：旧后端没有原子的按任务取消。/interrupt 可能被解释为全局中断，查询与发送之间无法排除切换到其他任务，
      // 所以默认不发送；只有用户明确选择“中断后端当前执行（可能影响其他任务）”时才发送全局中断。
      if (!opts.globalInterrupt) throw new AppError(CODES.UNSUPPORTED, '当前 ComfyUI 不支持按任务取消运行中的任务。可等待其结束，或明确选择“中断后端当前执行”（会中断此刻正在执行的任何任务）。', {details: {needsGlobalInterrupt: true}});
      await client.interrupt();
      this.logger?.warn('用户确认的全局中断', {taskId});
      this.events?.emit('tasks.progress', taskId, {progress: {cancelRequested: true, mode: 'global-interrupt'}});
      return this.tasks.get(taskId); // 终态以 history 为准
    }
    throw new AppError(CODES.INVALID_STATE, '后端当前运行的不是这个任务，为避免误中断其他任务，已禁用取消。', {details: {running: q.running.map(i => i.promptId)}});
  }
  retry(taskId) { const t = this.tasks.retry(taskId); this.kick(); return t; }
  /** unknown 任务：用户要求重新核对 */
  async recheck(taskId) {
    const t = this.tasks.get(taskId);
    if (t?.state !== 'unknown') throw new AppError(CODES.INVALID_STATE, '只有状态未知的任务需要核对。');
    this.tasks.transition(taskId, 'reconciling', {reason: '用户要求重新核对'});
    const checking = this.reconcile(taskId);
    this.startFollower(taskId, checking); // 新任务从核对开始就等待此观察者，避免重复请求和状态转移。
    const result = await checking;
    this.notifyTerminal(result);
    this.settleIdle();
    return result;
  }
  /* ---------- WebSocket 事件（Q05） ---------- */
  handleSocketEvent(message) {
    const d = message?.data ?? {}, pid = d.prompt_id;
    if (!pid || !SOCKET_EVENTS.has(message.type)) return;
    const task = this.tasks.byPromptId(pid);
    if (task?.kind === 'freevideo') return; // 默认图像后端的 WS 不能改变独立视频任务。
    if (!task) { if (['execution_start', 'executing'].includes(message.type)) this.events?.emit('queue.external', pid, {type: message.type}); return; }
    // history 可能先于最后一条 WS 消息到达。迟到的进度不能覆盖终态或干扰失联核对。
    if (task.state !== 'submitted' && task.state !== 'running') return;
    if (message.type === 'execution_start' && task.state === 'submitted') this.tasks.transition(task.id, 'running', {reason: 'WebSocket: execution_start'});
    else if (message.type === 'execution_cached') this.events?.emit('tasks.progress', task.id, {progress: {cachedNodes: d.nodes ?? []}});
    else if (message.type === 'progress' || (message.type === 'executing' && d.node)) {
      const progress = message.type === 'progress'
        ? {node: d.node ?? null, value: d.value, max: d.max}
        : {node: d.node, value: null, max: null};
      const last = task.progress;
      if (last && last.node === progress.node && last.value === progress.value && last.max === progress.max) return;
      this.tasks.setProgress(task.id, progress);
    }
    // 成功/错误/中断事件只作为“去查 history”的提示；终态由 follow() 依据 history 写入。
  }
}
/* ---------- Q10：批量展开 ---------- */
function expandBatch({prompts = [null], seeds = null, count = 1, seedStart = null, params = [{}]} = {}, {max = 100} = {}) {
  const plan = planBatch({prompts: prompts.length ? prompts : [null], seeds, count, seedStart}, {}, {max});
  if (!plan.ok) throw new AppError(CODES.INVALID_ARGUMENT, plan.errors[0].message, {details: {errors: plan.errors}});
  if (!Array.isArray(params) || !params.length) throw new AppError(CODES.INVALID_ARGUMENT, '批量参数列表为空或无效。');
  const total = plan.total * params.length;
  if (total > max) throw new AppError(CODES.INVALID_ARGUMENT, `批量共 ${total} 个任务，超过上限 ${max}。`, {details: {total, max}});
  const out = [];
  for (const {prompt, seed} of plan.items) for (const p of params) out.push({prompt, seed, params: p});
  return out;
}
module.exports = {QueueService, expandBatch, ACTIVE};
