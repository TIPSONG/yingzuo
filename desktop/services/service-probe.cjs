'use strict';
// S02：分别检测 ComfyUI 端口可达、身份正确、WebSocket；LM Studio API、模型清单、已加载实例。
const net = require('node:net');
const {AppError, CODES} = require('../core/errors.cjs');

function checkPort(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const socket = net.connect({host: host.replace(/^\[|\]$/g, ''), port});
    const done = (ok, error, code = null) => { socket.destroy(); resolve({reachable: ok, error: error || null, code}); };
    socket.setTimeout(timeoutMs, () => done(false, '连接超时', 'TIMEOUT'));
    socket.once('connect', () => done(true));
    socket.once('error', e => done(false, e.code === 'ECONNREFUSED' ? '端口未监听（服务未运行）' : e.message, e.code ?? 'ERROR'));
  });
}
async function getJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {...options, signal: AbortSignal.timeout(4000)});
  const text = await response.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return {status: response.status, ok: response.ok, json, text: text.slice(0, 500)};
}
function checkWebSocket(WebSocketImpl, url, timeoutMs = 4000) {
  if (!WebSocketImpl) return Promise.resolve({ok: false, error: '运行环境没有 WebSocket 实现'});
  return new Promise(resolve => {
    let ws; const timer = setTimeout(() => { try { ws?.close(); } catch { /* 忽略 */ } resolve({ok: false, error: '握手超时'}); }, timeoutMs);
    try { ws = new WebSocketImpl(url); } catch (e) { clearTimeout(timer); resolve({ok: false, error: e.message}); return; }
    ws.onopen = () => { clearTimeout(timer); try { ws.close(); } catch { /* 忽略 */ } resolve({ok: true}); };
    ws.onerror = e => { clearTimeout(timer); resolve({ok: false, error: e?.message || 'WebSocket 握手失败'}); };
  });
}
/** 是否像 ComfyUI 的 /system_stats 响应。 */
function looksLikeComfy(stats) { return !!stats && typeof stats === 'object' && stats.system && typeof stats.system === 'object' && Array.isArray(stats.devices); }

async function probeComfy(baseUrl, {fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket, portCheck = checkPort, editorReady = null} = {}) {
  const url = new URL(baseUrl);
  const result = {url: url.href, checkedAt: new Date().toISOString(), port: null, identity: null, editor: editorReady, websocket: null, summary: 'offline'};
  const port = Number(url.port || 80);
  result.port = await portCheck(url.hostname, port);
  if (!result.port.reachable) {
    result.summary = result.port.code === 'ECONNREFUSED' ? 'offline' : 'unknown';
    return result;
  }
  try {
    const r = await getJson(fetchImpl, new URL('system_stats', url));
    if (r.ok && looksLikeComfy(r.json)) {
      const sys = r.json.system;
      result.identity = {ok: true, comfyuiVersion: sys.comfyui_version ?? null, pythonVersion: sys.python_version ?? null, pytorchVersion: sys.pytorch_version ?? null, embeddedPython: sys.embedded_python ?? null, argv: Array.isArray(sys.argv) ? sys.argv.slice(0, 40) : null, devices: r.json.devices.map(d => ({name: d.name, type: d.type, vramTotal: d.vram_total, vramFree: d.vram_free}))};
    } else if (r.ok || r.status === 404 || r.status === 405) {
      result.identity = {ok: false, error: `端口 ${port} 已被其他程序占用（/system_stats 返回 HTTP ${r.status}，不是 ComfyUI）。`};
      result.summary = 'port-occupied';
      return result;
    } else {
      result.identity = {ok: false, error: `无法确认 ComfyUI 身份：/system_stats 返回 HTTP ${r.status}。`};
      result.summary = 'unknown';
      return result;
    }
  } catch (e) {
    // A successful TCP probe can precede shutdown by only a few milliseconds.
    result.port = await portCheck(url.hostname, port);
    if (!result.port.reachable && result.port.code === 'ECONNREFUSED') return result;
    result.summary = 'unknown';
    result.identity = {ok: false, error: result.port.reachable
      ? `端口可连接，ComfyUI 未响应：${e.message}`
      : `无法确认 ComfyUI 身份：${result.port.error || e.message}`};
    return result;
  }
  const wsUrl = new URL('ws', url); wsUrl.protocol = 'ws:'; wsUrl.searchParams.set('clientId', 'yingzuo-probe');
  result.websocket = await checkWebSocket(WebSocketImpl, wsUrl.href);
  result.summary = result.websocket.ok ? 'ready' : 'degraded';
  return result;
}

// 只查询已在监听的配置地址。lms ps 可自动启动本机守护进程，也无法指定目标端口。
async function loadedLmInstances(url, fetchImpl) {
  try {
    const r = await getJson(fetchImpl, new URL('../api/v1/models', url), {redirect: 'error'});
    if (!r.ok) return {error: `无法读取 LM Studio 实例（HTTP ${r.status}）。`};
    const models = r.json?.models;
    if (!Array.isArray(models)) return {error: '此端点未提供 LM Studio 实例清单。'};
    const complete = models.every(m => typeof m?.key === 'string' && Array.isArray(m.loaded_instances) && m.loaded_instances.every(i => typeof i?.id === 'string'));
    if (!complete) return {error: '部分模型未返回完整实例信息。'};
    return models.flatMap(m => m.loaded_instances.map(i => ({identifier: i.id, modelKey: m.key, contextLength: i.config?.context_length ?? null, owned: false})));
  } catch (e) { return {error: e.message}; }
}
async function probeLmStudio(baseUrl, {fetchImpl = fetch, portCheck = checkPort, cli = null, includeLoaded = false} = {}) {
  const url = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const result = {url: url.href, checkedAt: new Date().toISOString(), app: null, api: null, models: null, loaded: null, summary: 'offline'};
  if (cli) {
    result.app = cli.available ? {ok: true, cliPath: cli.path, version: cli.version ?? null} : {ok: false, error: cli.error ?? '未找到 lms CLI'};
  } else result.app = {ok: false, error: '未配置 lms CLI 路径，无法检测应用状态。'};
  const port = await portCheck(url.hostname, Number(url.port || 80));
  if (!port.reachable) { result.api = {ok: false, error: `API 服务未运行（${port.error}）`}; result.summary = result.app.ok ? 'app-only' : 'offline'; }
  else {
    try {
      const r = await getJson(fetchImpl, new URL('models', url), {redirect: 'error'});
      if (r.ok && Array.isArray(r.json?.data)) {
        result.api = {ok: true};
        result.models = r.json.data.map(m => ({id: m.id, object: m.object ?? null}));
      } else result.api = {ok: false, error: `端口被占用或不是 LM Studio API（HTTP ${r.status}）。`};
    } catch (e) { result.api = {ok: false, error: e.message}; }
  }
  if (result.api?.ok) {
    result.summary = 'api-ready';
    if (includeLoaded) result.loaded = await loadedLmInstances(url, fetchImpl);
  }
  return result;
}
/** 在给定模型清单中核对 Gemma 模型标识（动态核对，不硬编码“就绪”）。 */
function findModel(models, expectedIds) {
  if (!Array.isArray(models)) return {found: false, reason: 'API 未运行，无法核对模型。'};
  const hit = models.find(m => typeof m?.id === 'string' && expectedIds.some(id => m.id.toLowerCase().includes(id.toLowerCase())));
  return hit ? {found: true, id: hit.id} : {found: false, reason: `API 模型清单中没有 ${expectedIds.join(' / ')}。`};
}
module.exports = {checkPort, probeComfy, probeLmStudio, looksLikeComfy, findModel, checkWebSocket};
