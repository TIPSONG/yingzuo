'use strict';
const {findModel} = require('./service-probe.cjs');

const labels = {
  ready: '已就绪', degraded: '已连接（WebSocket 异常）', offline: '未运行', unknown: '状态未确认',
  'port-occupied': '端口被占用', 'config-error': '配置错误', 'api-ready': 'API 已就绪', 'app-only': '已安装，API 未启动',
};

// 仅供展示。启动、停止及维护仍须在环境锁内独立核实归属与后端队列。
function createServiceStatus({configRepo, editor, taskService, events, fetchImpl, comfy, lmFor, probeComfy, probeLmStudio}) {
  let pending = null, last = null;

  async function inspectComfy(config) {
    try {
      const state = await probeComfy(config.url, {fetchImpl, editorReady: {ready: editor.connected}});
      if (state.summary !== 'ready' && state.summary !== 'degraded') return state;
      const owned = await comfy.verifyOwned(config);
      return {...state, ownership: owned ? 'owned' : 'external'};
    } catch (e) { return {summary: 'config-error', error: e.message}; }
  }

  async function inspectLm({url}) {
    let state;
    try {
      const lm = lmFor();
      const cli = await lm.detect();
      state = {...await probeLmStudio(url, {fetchImpl, cli, includeLoaded: true})};
      const owned = state.api?.ok && lm.isServerOwned({port: Number(new URL(url).port || 80)});
      if (owned && Array.isArray(state.loaded)) {
        const instances = new Set(lm.registry().ownedInstances ?? []);
        state.loaded = state.loaded.map(item => ({...item, owned: instances.has(item.identifier)}));
      }
      state.serverOwnership = state.api?.ok ? (owned ? 'owned' : 'external') : null;
    } catch (e) { state = {summary: 'config-error', error: e.message, serverOwnership: null}; }
    state.gemma = findModel(state.models, ['gemma-4', 'gemma']);
    return state;
  }

  function read() {
    if (pending) return pending;
    const config = configRepo.config;
    const drawing = inspectComfy(config.comfy).then(state => {
      // RV02：首次保存即需要节点定义，预热不应等待可选的 LM Studio CLI。
      if (pending === request && state.summary === 'ready') taskService?.warmObjectInfo?.()?.catch(() => {});
      return state;
    });
    const request = Promise.all([drawing, inspectLm(config.lmstudio)]).then(([comfy, lmstudio]) => {
      // 配置变更或服务操作已使这轮探测过期，旧调用方也应读到最新结果。
      if (pending !== request) return pending ?? last ?? read();
      const summary = {comfy: labels[comfy.summary] ?? comfy.summary, lmstudio: labels[lmstudio.summary] ?? lmstudio.summary};
      const status = {comfy, lmstudio, summary};
      const event = events.emit('services.status', null, status);
      last = {...status, sequence: event?.sequence};
      return last;
    }).finally(() => { if (pending === request) pending = null; });
    pending = request;
    return request;
  }
  function invalidate() { pending = last = null; }
  function refresh() { invalidate(); return read(); }
  return {read, invalidate, refresh, get last() { return last; }};
}
module.exports = {createServiceStatus};
