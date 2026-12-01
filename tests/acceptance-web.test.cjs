'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {startAcceptanceWeb} = require('../desktop/services/acceptance-web.cjs');
const {startAcceptanceHost} = require('../desktop/services/acceptance-host.cjs');
const {createEditorSession} = require('../desktop/services/editor-session.cjs');
const Store = require('../desktop/workspace-store.cjs');
const {ReferenceStore} = require('../desktop/services/task-service.cjs');

async function setup(t, overrides = {}) {
  const calls = [];
  const web = await startAcceptanceWeb({
    invokeEditor: async (method, args) => { calls.push([method, args]); return {ok: true, state: {activeId: 'work'}}; },
    invokeApi: async command => { calls.push(command); return {ok: true, data: {tasks: []}}; },
    ...overrides,
  });
  t.after(() => web.close());
  function post(route, data, headers = {}) {
    return fetch(web.origin + route, {method: 'POST', headers: {origin: web.origin, 'content-type': 'application/json', ...headers}, body: JSON.stringify(data)});
  }
  const tokenOf = link => new URL(link).hash.slice(1);
  const pair = (link = web.url) => post('/api/pair', {token: tokenOf(link)});
  return {web, calls, post, pair};
}
const cookieOf = response => response.headers.get('set-cookie').split(';')[0];

test('acceptance pairing is single-use and issuing a fresh link preserves existing browser sessions', async t => {
  const {web, pair, post} = await setup(t);
  assert.equal(new URL(web.url).hostname, '127.0.0.1');
  assert.equal((await fetch(web.origin + '/')).status, 401);
  assert.equal((await fetch(web.origin + '/api/capabilities')).status, 401);
  const login = await fetch(web.url);
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('referrer-policy'), 'no-referrer');
  assert.ok(!(await login.text()).includes(new URL(web.url).hash.slice(1)));
  const newer = web.issueLink();
  assert.equal((await pair()).status, 403);
  const token = new URL(newer).hash.slice(1);
  assert.equal((await post('/api/pair', {token}, {origin: 'null'})).status, 403);
  const paired = await pair(newer);
  assert.equal(paired.status, 200);
  assert.match(paired.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await pair(newer)).status, 403);
  const cookie = cookieOf(paired);
  const {proof} = await paired.json();
  assert.equal((await pair(web.issueLink())).status, 200);
  const get = route => fetch(web.origin + route, {headers: {cookie, 'x-yingzuo-session': proof}});
  assert.equal((await get('/api/capabilities')).status, 200);
  const workbench = await get('/');
  assert.equal(workbench.status, 200);
  const html = await workbench.text();
  for (const selector of ['page-create', 'page-templates', 'page-queue', 'page-assets']) assert.ok(html.includes(selector));
  assert.ok(html.indexOf('src="/ui/acceptance-canvas.js"') < html.indexOf('src="/ui/acceptance-bridge.js"'));
  assert.ok(html.indexOf('src="/ui/acceptance-bridge.js"') < html.indexOf('src="workbench.js"'));
  assert.match(workbench.headers.get('content-security-policy'), /connect-src 'self'/);
  const script = await get('/workbench.js');
  assert.match(script.headers.get('content-type'), /javascript/);
  assert.match(await script.text(), /window\.yingzuoDesktop/);
  assert.equal((await get('/assets/mark.svg')).status, 200);
  assert.equal((await get('/main.cjs')).status, 404);
  await web.close();
  assert.throws(() => web.issueLink(), /已.*关闭/);
  await assert.rejects(get('/api/capabilities'));
});

test('HTTP origin, host and per-method checks run before any workbench handler', async t => {
  const {web, calls, post, pair} = await setup(t);
  const paired = await pair();
  const cookie = cookieOf(paired);
  const headers = {cookie, 'x-yingzuo-session': (await paired.json()).proof};
  const dashboard = {method: 'tasks.list', args: [{limit: 5}]};
  assert.equal((await post('/api/call', dashboard)).status, 401);
  assert.equal((await post('/api/call', dashboard, {cookie})).status, 401);
  assert.equal((await post('/api/call', dashboard, {...headers, origin: 'http://example.invalid'})).status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    http.get(web.origin, {headers: {host: 'example.invalid', cookie}}, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await post('/api/call', dashboard, {...headers, 'content-type': 'text/plain'})).status, 415);
  assert.equal((await post('/api/editor', {method: 'snapshot', args: 'invalid'}, headers)).status, 400);
  assert.equal((await post('/api/editor', {method: 'exportWorkflow', args: []}, headers)).status, 403);
  assert.equal((await post('/api/call', {method: 'services.stopComfy', args: []}, headers)).status, 403);
  assert.equal((await post('/api/call', {method: 'tasks.cancel', args: ['id', {globalInterrupt: true}]}, headers)).status, 403);
  assert.equal((await post('/api/call', {method: 'settings.update', args: [{ui: {theme: 'light'}, mcp: {enabled: true}}]}, headers)).status, 403);
  assert.deepEqual(calls, []);
  const status = await fetch(web.origin + '/api/capabilities', {headers});
  const capabilities = await status.json();
  for (const method of ['importText', 'exportJson', 'canvasPreview', 'canvasInput']) assert.ok(capabilities.editor.includes(method));
  for (const method of ['templates.list', 'templates.diagnose', 'templates.applyFix', 'templates.undoFix', 'assets.list', 'tasks.preview', 'tasks.run', 'tasks.cancel', 'settings.get']) assert.ok(capabilities.api.includes(method));
  for (const method of ['maintenance.openLocation', 'mcp.rotateToken', 'tasks.pickReference']) assert.ok(!capabilities.api.includes(method));
  assert.deepEqual(await (await post('/api/call', dashboard, headers)).json(), {ok: true, data: {tasks: []}});
  assert.equal((await post('/api/editor', {method: 'renameTab', args: ['a', '新草稿']}, headers)).status, 200);
  assert.equal((await post('/api/call', {method: 'settings.update', args: [{ui: {theme: 'light'}}]}, headers)).status, 200);
  assert.equal(calls.length, 3);
  assert.match(calls[0].requestId, /^[\w-]+$/);
  assert.deepEqual(calls[0].args, dashboard.args);
  assert.deepEqual(calls[1], ['renameTab', ['a', '新草稿']]);
});

test('invalid or oversized pairing JSON receives an error and leaves the link redeemable', async t => {
  const {web, pair, post} = await setup(t);
  const invalid = await fetch(web.origin + '/api/pair', {method: 'POST', headers: {origin: web.origin, 'content-type': 'application/json'}, body: '{'});
  assert.equal(invalid.status, 400);
  assert.equal((await post('/api/pair', {token: 'x'.repeat(2000)})).status, 413);
  assert.equal((await pair()).status, 200);
});

test('closing the listener waits for an already admitted edit before disposing its host', async t => {
  let admitted, finish;
  const started = new Promise(resolve => { admitted = resolve; });
  const editing = new Promise(resolve => { finish = resolve; });
  const {web, pair, post} = await setup(t, {invokeEditor: async () => { admitted(); await editing; return {ok: true}; }});
  const paired = await pair();
  const headers = {cookie: cookieOf(paired), 'x-yingzuo-session': (await paired.json()).proof};
  const request = post('/api/editor', {method: 'save', args: []}, headers).catch(() => null);
  await started;
  let closed = false;
  const stopping = web.close().then(() => { closed = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
  } finally { finish(); }
  await Promise.all([stopping, request]);
  assert.equal(closed, true);
});

test('browser reference bytes use the isolated content-addressed store; filenames never select a path', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-web-reference-'));
  const refs = new ReferenceStore(dir);
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const {web, pair} = await setup(t, {importReference: (bytes, id) => refs.importBuffer(bytes, id)});
  const paired = await pair();
  const headers = {origin: web.origin, cookie: cookieOf(paired), 'x-yingzuo-session': (await paired.json()).proof};
  const capabilities = await fetch(web.origin + '/api/capabilities', {headers});
  assert.equal((await capabilities.json()).referenceUpload, true);
  function upload(name, body, mime = 'application/octet-stream') {
    return fetch(web.origin + '/api/reference', {method: 'POST', body, headers: {...headers, 'x-yingzuo-filename': encodeURIComponent(name), 'content-type': mime}});
  }
  const sharp = require('sharp');
  let png;
  for (const [format, ext] of [['png', '.png'], ['jpeg', '.jpg'], ['webp', '.webp']]) {
    const bytes = await sharp({create: {width: 8, height: 10, channels: 3, background: '#efe'}}).toFormat(format).toBuffer();
    const name = '素材' + ext;
    const response = await upload(name, bytes, 'image/' + format);
    assert.equal(response.status, 200);
    const {data} = await response.json();
    assert.equal(data.name, name);
    assert.equal(data.size, bytes.length);
    assert.equal(data.ext, ext);
    assert.equal(data.id, data.hash + ext);
    assert.deepEqual(await fs.readFile(refs.pathOf(data.id)), bytes);
    if (format === 'png') png = bytes;
  }
  assert.equal((await upload('folder/picture.png', png)).status, 400);
  assert.equal((await upload('picture.jpg', png)).status, 415);
  assert.equal((await upload('picture.png', png.subarray(0, 8))).status, 400);
  assert.equal((await upload('picture.png', png, 'text/html')).status, 415);
  const oversized = await new Promise((resolve, reject) => {
    const req = http.request(web.origin + '/api/reference', {method: 'POST', headers: {...headers,
      'x-yingzuo-filename': 'large.png', 'content-type': 'image/png', 'content-length': 50 * 1024 * 1024 + 1,
    }}, response => { response.resume(); resolve(response.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(oversized, 413);
});

test('paired HTTP workspace imports, renames, exports and reopens its saved workflow using the production editor', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-web-host-'));
  const workspace = path.join(dir, 'workspace.json');
  const invite = path.join(dir, 'Open-WebUI.html');
  const openEditor = () => createEditorSession({
    electron: {}, Store, paths: {workspace}, timers: {setTimeout, clearTimeout}, log() {},
    templates: () => [], comfyUrlProvider: () => new URL('http://127.0.0.1:8188/'),
  });
  const launchNotice = t.mock.method(console, 'log', () => {});
  const host = await startAcceptanceHost({editor: openEditor(), paths: {invite}, getView: () => null, api: {}});
  t.after(async () => { await host.close(); await fs.rm(dir, {recursive: true, force: true}); });
  const login = new URL((await fs.readFile(invite, 'utf8')).match(/href="([^"]+)"/)[1]);
  const [notice] = launchNotice.mock.calls[0].arguments;
  assert.ok(notice.includes(invite));
  assert.ok(!notice.includes(login.hash.slice(1)), 'the launcher prints the entry file and keeps its one-time token private');
  const headers = {origin: login.origin, 'content-type': 'application/json'};
  const post = (route, body) => fetch(login.origin + route, {method: 'POST', headers, body: JSON.stringify(body)});
  const paired = await post('/api/pair', {token: login.hash.slice(1)});
  headers.cookie = cookieOf(paired);
  headers['x-yingzuo-session'] = (await paired.json()).proof;
  async function edit(method, ...args) {
    const response = await post('/api/editor', {method, args});
    const value = await response.json();
    assert.equal(response.status, 200);
    assert.equal(value.ok, true, JSON.stringify(value.error));
    return value;
  }
  const graph = {version: 0.4, nodes: [{id: 1, type: 'Note', widgets_values: ['browser draft']}], links: []};
  const {state} = await edit('importText', JSON.stringify(graph), 'initial.json');
  await edit('renameTab', state.activeId, '浏览器草稿');
  await edit('save');
  const exported = await edit('exportJson');
  assert.equal(exported.fileName, '浏览器草稿.json');
  assert.deepEqual(exported.graph, graph);
  const reopened = openEditor();
  assert.equal(reopened.active().id, state.activeId);
  assert.equal(reopened.active().title, '浏览器草稿');
  assert.deepEqual(reopened.active().graph, graph);
});
