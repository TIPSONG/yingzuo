'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomBytes, randomUUID, timingSafeEqual} = require('node:crypto');
const {MAX_GRAPH_BYTES} = require('../workspace-store.cjs');
const {detectFormat} = require('../core/image-meta.cjs');
const referenceFormats = new Map([['.png', 'png'], ['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.webp', 'webp']]);

// Expose only operations intended for an isolated acceptance instance. In particular,
// OS dialogs, clipboard access, credentials, and environment maintenance
// must not become remotely invocable just because they exist in the desktop preload.
const editorMethods = new Set([
  'boot', 'connect', 'openTemplate', 'activateTab', 'duplicateTab', 'closeTab', 'renameTab',
  'importText', 'newBlank', 'snapshot', 'applyParameters', 'setMode', 'save', 'exportJson',
  'showEditor', 'canvasPreview', 'canvasInput',
]);
const groups = {
  services: ['status', 'logs'],
  video: ['status', 'run', 'plan', 'recent', 'referenceThumbnail'],
  settings: ['get', 'update'],
  tasks: ['preview', 'form', 'applyFormField', 'run', 'previewBatch', 'runBatch', 'enhance', 'enhanceResult',
    'list', 'get', 'pause', 'resume', 'cancel', 'retry', 'recheck', 'refs', 'setRefs', 'copyRefs', 'closedList', 'reopenClosed'],
  templates: ['list', 'get', 'update', 'importBuiltins', 'open', 'saveFromTab', 'restore', 'formDraft', 'saveForm', 'checkMapping', 'rebind', 'diagnose', 'applyFix', 'undoFix', 'thumbnail'],
  assets: ['scan', 'list', 'recent', 'get', 'thumbnail', 'shareSupport', 'favorite', 'unfavorite', 'favorites', 'favoriteLayout'],
  resources: ['scan', 'detail', 'references', 'impact', 'plugins', 'modelRoots'],
  downloads: ['list'],
  maintenance: ['info', 'eventsSince', 'lastUpdateCheck', 'backups', 'appBackups', 'pendingRestores', 'holds', 'transactions'],
  trash: ['list'],
  mcp: ['status'],
};
const apiMethods = new Set(Object.entries(groups).flatMap(([group, methods]) => methods.map(method => group + '.' + method)));
const desktopRoot = path.resolve(__dirname, '..');
const staticFiles = new Map([
  ...['workbench.js', 'workbench.css', 'ui/shell.css', 'ui/acceptance.css', 'ui/acceptance-canvas.js', 'ui/acceptance-bridge.js',
    'ui/studio.css', 'ui/studio.js', 'ui/editor.css', 'ui/library.css',
    'ui/shell.js', 'ui/tasks.js', 'ui/templates.js', 'ui/online.js', 'ui/updates.js', 'ui/assets.js', 'ui/resources.js', 'ui/video.js', 'ui/video.css',
  ].map(file => ['/' + file, path.join(desktopRoot, file)]),
  ['/assets/mark.svg', path.join(desktopRoot, '..', 'assets', 'mark.svg')],
  ['/assets/studio-night.png', path.join(desktopRoot, '..', 'assets', 'studio-night.png')],
]);
const mime = {'.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png'};
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
const headers = {'Content-Security-Policy': csp, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer'};
const loginHtml = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>映作 · 浏览器验收</title><main><h1>映作浏览器验收</h1><p id="message">请使用验收启动器提供的配对链接。</p></main><script src="/pair.js"></script></html>';
const loginScript = `(async () => {
  const token = location.hash.slice(1);
  history.replaceState(null, '', '/login');
  if (!token) return;
  try {
    const result = await fetch('/api/pair', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({token})});
    if (result.ok) {
      const {proof} = await result.json();
      sessionStorage.setItem('yingzuo.acceptance.proof', proof);
      location.replace('/'); return;
    }
    document.getElementById('message').textContent = '配对链接已失效，请重新运行验收启动器获取链接。';
  } catch {
    document.getElementById('message').textContent = '无法连接验收服务，请检查启动器。';
  }
})();`;

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, {...headers, 'Content-Type': type + '; charset=utf-8', ...extra});
  res.end(body);
}
function json(res, status, value, extra) { send(res, status, 'application/json', JSON.stringify(value), extra); }
function problem(status, message) { return Object.assign(new Error(message), {status}); }
function matchesSecret(value, expected) {
  if (!expected || typeof value !== 'string') return false;
  const bytes = Buffer.from(value);
  return bytes.length === expected.length && timingSafeEqual(bytes, Buffer.from(expected));
}
const contentType = req => req.headers['content-type']?.split(';')[0].trim().toLowerCase();
async function readBytes(req, limit) {
  const tooLarge = () => { req.resume(); return problem(413, '请求超过大小上限。'); };
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function readJson(req, limit) {
  if (contentType(req) !== 'application/json') throw problem(415, '接口只接受 JSON。');
  const bytes = await readBytes(req, limit);
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { throw problem(400, '请求不是有效的 JSON。'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw problem(400, '需要 JSON 对象。');
  return data;
}
async function receiveReference(req, importReference) {
  let name;
  try { name = decodeURIComponent(req.headers['x-yingzuo-filename'] ?? ''); }
  catch { throw problem(400, '参考图文件名无效。'); }
  if (!name || name.length > 255 || /[\\/<>:"|?*\x00-\x1f\x7f]/.test(name)) throw problem(400, '请只提供参考图文件名。');
  const ext = path.extname(name).toLowerCase(), format = referenceFormats.get(ext);
  if (!format || !['application/octet-stream', 'image/' + format].includes(contentType(req))) throw problem(415, '参考图只支持 PNG、JPEG、WebP。');
  const bytes = await readBytes(req, 50 * 1024 * 1024);
  if (detectFormat(bytes) !== format) throw problem(415, '参考图内容与文件类型不匹配。');
  // Read only the image headers. A filename or a few signature bytes do not establish a usable image.
  const info = await require('sharp')(bytes).metadata().catch(() => null);
  if (info?.format !== format || !info.width || !info.height) throw problem(400, '无法读取参考图尺寸或格式。');
  const hash = createHash('sha256').update(bytes).digest('hex'), id = hash + ext;
  await importReference(bytes, id);
  return {ok: true, data: {id, hash, ext, name, size: bytes.length}};
}
function validateCall(data, allowed) {
  if (typeof data.method !== 'string' || !Array.isArray(data.args) || data.args.length > 8) throw problem(400, '无效的调用参数。');
  if (!allowed.has(data.method)) throw problem(403, '浏览器验收未开放此操作。');
  if (data.method === 'tasks.cancel' && data.args[1]?.globalInterrupt === true) throw problem(403, '浏览器验收只允许取消指定任务。');
  if (data.method === 'settings.update') {
    const [patch] = data.args;
    if (data.args.length !== 1 || !patch || Object.keys(patch).length !== 1 || !patch.ui || typeof patch.ui !== 'object' ||
        Array.isArray(patch.ui) || !Object.entries(patch.ui).every(([key, value]) => ['theme', 'skin'].includes(key) && typeof value === 'string')) {
      throw problem(403, '浏览器验收只支持修改主题和皮肤。');
    }
  }
}
async function workbenchHtml() {
  const html = await fs.readFile(path.join(desktopRoot, 'workbench.html'), 'utf8');
  return html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
    .replace('</head>', '  <link rel="stylesheet" href="/ui/acceptance.css">\n</head>')
    .replace('<script src="workbench.js">', '<script src="/ui/acceptance-canvas.js"></script>\n  <script src="/ui/acceptance-bridge.js"></script>\n  <script src="workbench.js">');
}

async function startAcceptanceWeb({port = 0, invokeEditor, invokeApi, importReference}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('验收端口无效。');
  if (typeof invokeEditor !== 'function' || typeof invokeApi !== 'function') throw new TypeError('验收服务需要工作区和业务接口。');
  const newSecret = () => randomBytes(32).toString('base64url');
  let origin, cookie, pairing, session = newSecret(), proof = newSecret();
  async function handle(req, res) {
    if (req.headers.host !== origin.slice('http://'.length)) throw problem(403, '请求地址不匹配。');
    if ((req.method === 'POST' || req.headers.origin !== undefined) && req.headers.origin !== origin) throw problem(403, '请求来源不匹配。');
    const route = req.url;
    if (route === '/login' && req.method === 'GET') return send(res, 200, 'text/html', loginHtml);
    if (route === '/pair.js' && req.method === 'GET') return send(res, 200, 'text/javascript', loginScript);
    if (route === '/api/pair' && req.method === 'POST') {
      const {token} = await readJson(req, 1024);
      if (!matchesSecret(token, pairing)) throw problem(403, '配对链接无效或已经使用。');
      pairing = null;
      return json(res, 200, {ok: true, proof}, {'Set-Cookie': cookie + '=' + session + '; Path=/; HttpOnly; SameSite=Strict'});
    }
    const authenticated = (req.headers.cookie ?? '').split(';').some(item => {
      const value = item.trim();
      return value.startsWith(cookie + '=') && matchesSecret(value.slice(cookie.length + 1), session);
    });
    if (!authenticated) {
      if (req.method === 'GET' && route === '/') return send(res, 401, 'text/html', loginHtml);
      throw problem(401, '请使用验收启动器提供的链接配对。');
    }
    // Cookies cover all loopback ports. The second credential lives in this tab's origin-bound
    // storage and never accompanies ordinary requests to another local web application.
    if (route.startsWith('/api/') && !matchesSecret(req.headers['x-yingzuo-session'], proof)) throw problem(401, '请使用验收启动器提供的链接为当前标签配对。');
    if (req.method === 'GET') {
      if (route === '/') return send(res, 200, 'text/html', await workbenchHtml());
      if (route === '/api/capabilities') return json(res, 200, {editor: [...editorMethods], api: [...apiMethods], referenceUpload: typeof importReference === 'function'});
      const file = staticFiles.get(route);
      if (file) return send(res, 200, mime[path.extname(file)], await fs.readFile(file));
    }
    if (route === '/api/reference' && req.method === 'POST' && typeof importReference === 'function') return json(res, 200, await receiveReference(req, importReference));
    if (req.method === 'POST' && ['/api/editor', '/api/call'].includes(route)) {
      // A valid workflow can double in size when serialized as the importText JSON string.
      const data = await readJson(req, MAX_GRAPH_BYTES * 2 + 65536);
      if (!session) throw problem(503, '验收服务正在关闭。');
      const isEditor = route === '/api/editor';
      validateCall(data, isEditor ? editorMethods : apiMethods);
      const {method, args} = data;
      const reply = isEditor ? await invokeEditor(method, args) : await invokeApi({requestId: randomUUID(), method, args});
      return json(res, 200, reply);
    }
    throw problem(404, '验收服务没有这个入口。');
  }
  const outstanding = new Set();
  const server = http.createServer((req, res) => {
    const request = handle(req, res).catch(error => {
      if (res.destroyed || res.headersSent) return;
      const status = error.status ?? 500;
      const message = status === 500 ? '验收服务处理请求失败。' : error.message;
      json(res, status, {ok: false, error: {message}});
    });
    outstanding.add(request);
    request.finally(() => outstanding.delete(request));
  });
  server.requestTimeout = 30_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const boundPort = server.address().port;
  origin = 'http://127.0.0.1:' + boundPort;
  cookie = 'yz_accept_' + boundPort;
  function issueLink() {
    if (!session) throw new Error('验收服务已经关闭。');
    pairing = newSecret();
    return origin + '/login#' + pairing;
  }
  let closing;
  function close() {
    if (closing) return closing;
    pairing = session = proof = null;
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    // A disconnected socket can still have a pending editor command or database operation.
    closing = Promise.all([stopped, ...outstanding]).then(() => {});
    return closing;
  }
  return {origin, url: issueLink(), issueLink, close};
}
module.exports = {startAcceptanceWeb};
