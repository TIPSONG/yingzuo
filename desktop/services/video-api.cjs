'use strict';
const {AppError, CODES} = require('../core/errors.cjs');
const {createFreeVideoProcess} = require('./freevideo-process.cjs');

// 桌面与 MCP 都使用 taskService.freevideo 校验、生成快照和入队。
// 进程管理只接受桌面保存的安装目录，不能由调用者指定启动命令、端口或路径。
function createVideoApi(ctx, {withEnvironmentGuard, gate}) {
  const {taskService, configRepo, locks, events, editor, acceptance, layout, logger} = ctx;
  const service = ctx.videoProcess ?? createFreeVideoProcess({configRepo, layout, fetchImpl: ctx.fetch, logger});
  const flows = taskService?.freevideo;
  function requireFlows() {
    if (!flows) throw new AppError(CODES.SERVICE_UNAVAILABLE, '请检查映作任务数据库。');
    return flows;
  }
  function desktopOnly() {
    if (acceptance) throw new AppError(CODES.FORBIDDEN, '请通过映作桌面版管理 FreeVideo。');
  }
  let starting = null;
  function start(queued) {
    desktopOnly();
    if (starting) return starting;
    const startRoot = configRepo.config.freevideo?.root;
    starting = locks.environment.run(async () => {
      if (editor.quitting || !startRoot || startRoot !== configRepo.config.freevideo?.root)
        throw new AppError(CODES.INVALID_STATE, '正在退出或 FreeVideo 配置有变化，请刷新状态。');
      if (queued && (!flows.autoStart() || taskService.tasks.get(queued.id)?.state !== 'queued'))
        throw new AppError(CODES.CANCELLED, '视频任务已撤回或已关闭按需启动。');
      const held = gate(); if (held) throw held;
      events.emit('services.video', null, {phase: 'starting'});
      try { return await service.start(); }
      finally { events.emit('services.video', null, {phase: 'refresh'}); }
    }, {owner: 'start-freevideo', timeoutMs: 1000}).finally(() => { starting = null; });
    return starting;
  }
  if (!acceptance) flows?.setStarter(start);
  function ensureRunningApp() {
    if (editor.quitting) throw new AppError(CODES.INVALID_STATE, '映作正在退出。');
  }
  const methods = {
    'video.status': async () => {
      const version = flows?.list()[0]?.revision;
      const state = await service.status();
      if (version !== flows?.list()[0]?.revision) throw new AppError(CODES.CONFLICT, '环境已更改，请刷新状态。');
      return {...state, revision: version, autoStart: flows?.autoStart() ?? false,
        outputConfigured: !!configRepo.derived(layout).output};
    },
    'video.start': () => start(),
    'video.stop': async () => {
      desktopOnly();
      return withEnvironmentGuard('stop-freevideo', async () => {
        const result = await service.stop();
        events.emit('services.video', null, {phase: 'refresh'});
        return result;
      });
    },
    'video.plan': ({tabId, expectedRevision, values} = {}) =>
      requireFlows().plan(tabId, expectedRevision, values, ensureRunningApp, {local: true}),
    'video.run': async ({tabId, expectedRevision, values} = {}) => {
      const spec = await requireFlows().build(tabId, expectedRevision, values, {local: true});
      ensureRunningApp();
      const t = taskService.submissions.enqueue(spec);
      return {taskId: t.id, state: t.state, seq: t.seq};
    },
    'video.recent': () => {
      requireFlows();
      const tasks = taskService.tasks.list({kind: 'freevideo', limit: 8});
      const outputs = new Map();
      if (tasks.length) {
        const rows = ctx.db.all(`SELECT id,task_id FROM assets WHERE task_id IN (${tasks.map(() => '?').join(',')})
          AND kind = 'video' AND root_id = 'output' AND missing = 0`, ...tasks.map(t => t.id));
        for (const row of rows) outputs.set(row.task_id, row.id);
      }
      return tasks.map(t => {
        const video = t.outputs?.find(o => o.kind === 'video');
        return {id: t.id, seq: t.seq, state: t.state, title: t.workflowTitle, progress: t.progress,
          createdAt: t.timestamps.createdAt, finishedAt: t.timestamps.finishedAt, error: t.error?.message, assetId: outputs.get(t.id) ?? null,
          width: video?.width, height: video?.height, seconds: video?.seconds};
      });
    },
  };
  return {methods, owned: service.owned, stop: service.stop};
}
module.exports = {createVideoApi};
