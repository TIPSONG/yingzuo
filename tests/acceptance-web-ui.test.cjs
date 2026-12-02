'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const sharp = require('sharp');
const {defaults} = require('../desktop/repositories/config-repo.cjs');
const {ReferenceStore} = require('../desktop/services/task-service.cjs');
const {startAcceptanceWeb} = require('../desktop/services/acceptance-web.cjs');
const {skip, chrome} = require('./browser-helpers.cjs');
const Store = require('../desktop/workspace-store.cjs');
const {createEditorSession} = require('../desktop/services/editor-session.cjs');

function shellData(config, root) {
  return {
    'maintenance.info': {sequence: 0, disk: [], dataRoot: {mode: 'test', root}},
    'settings.get': {config, locations: {}, issues: [], credentials: {available: false}},
    'maintenance.eventsSince': {sequence: 0, events: []},
    'tasks.list': {tasks: [], queue: {}}, 'mcp.status': {enabled: false}, 'downloads.list': [],
  };
}

test('paired browser renders the workbench, targets the isolated canvas, and stops capture outside graph mode', {skip}, async t => {
  const puppeteer = await import('puppeteer-core');
  const canvasPng = await sharp({create: {width: 1100, height: 650, channels: 3, background: '#234'}}).png().toBuffer();
  const graph = {version: 0.4, nodes: [], links: []};
  const tab = {id: 'web-tab', title: '独立工作流', mode: 'graph', revision: 1};
  const state = {tabs: [tab], activeId: tab.id, connected: true, transportConnected: true, currentView: 'editor'};
  let captures = 0, serviceStopped = false;
  const inputs = [], imports = [], methods = [];
  const snapshot = {graph, nodes: []}, config = defaults();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-browser-workbench-'));
  t.after(() => fs.promises.rm(dir, {force: true, recursive: true}));
  const refStore = new ReferenceStore(path.join(dir, 'references'));
  let refs = [];
  const server = await startAcceptanceWeb({
    importReference: (bytes, id) => refStore.importBuffer(bytes, id),
    async invokeEditor(method, args) {
      methods.push(method);
      if (method === 'boot') return {ok: true, state, templates: []};
      if (method === 'canvasPreview') {
        assert.deepEqual(args, [tab.id]); captures++;
        return {ok: true, dataUrl: 'data:image/png;base64,' + canvasPng.toString('base64'), width: 1100, height: 650};
      }
      if (method === 'canvasInput') { inputs.push(args[0]); return {ok: true}; }
      if (method === 'setMode') tab.mode = args[0];
      if (method === 'importText') imports.push(args);
      if (method === 'exportJson') return {ok: true, fileName: 'graph.json', graph};
      return {ok: true, state, snapshot};
    },
    async invokeApi({method, args}) {
      if (method === 'tasks.setRefs') {
        assert.equal(args[0], tab.id);
        refs = args[1];
        return {ok: true, data: refs};
      }
      const data = {
        ...shellData(config, 'webui-test-data'),
        'maintenance.eventsSince': {sequence: serviceStopped ? 1 : 0, events: serviceStopped && args[0] === 0
          ? [{sequence: 1, type: 'services.comfy', data: {phase: 'stopped'}}] : []},
        'services.status': {comfy: {summary: 'ready', url: 'http://127.0.0.1:8188/'}, lmstudio: {summary: 'offline'}},
        'tasks.preview': {bindings: {references: [{nodeId: '42', value: 'initial.png'}]}}, 'tasks.refs': refs,
        'trash.list': {bytes: 30, items: [{id: 'test-id', kind: 'favorite', origin: '/saved/image.png', bytes: 30, exists: true}]},
      };
      return Object.hasOwn(data, method) ? {ok: true, data: data[method]} : {ok: false, error: {message: method}};
    },
  });
  t.after(() => server.close());
  const browser = await puppeteer.launch({executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-gpu']});
  t.after(() => browser.close());
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setViewport({width: 1360, height: 850});
  await page.goto(server.url);
  await page.waitForFunction(() => document.querySelector('#data-info')?.textContent.includes('webui-test-data'));
  assert.equal(captures, 0);
  await page.click('#editor-home');
  await page.waitForFunction(() => (document.querySelector('.web-canvas-stage img')?.naturalWidth ?? 0) === 1100);
  const rect = await page.$eval('.web-canvas-stage img', img => { const {x,y,width,height} = img.getBoundingClientRect(); return {x,y,width,height}; });
  const mid = {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
  await page.mouse.move(mid.x, mid.y);
  await page.mouse.down(); await page.mouse.move(mid.x + 20, mid.y + 10); await page.mouse.up();
  await page.mouse.wheel({deltaY: 90}); await page.keyboard.press('Delete');
  await page.waitForFunction(() => document.activeElement?.classList.contains('web-canvas-stage'));
  for (let i = 0; i < 100 && !inputs.some(v => v.type === 'keyUp'); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(inputs.map(i => i.type), ['mouseDown', 'mouseMove', 'mouseUp', 'mouseWheel', 'keyDown', 'keyUp']);
  assert.ok(inputs.every(i => i.tabId === tab.id));
  assert.ok(Math.abs(inputs[0].x - 550) <= 2 && Math.abs(inputs[0].y - 325) <= 2);
  assert.equal(inputs[3].deltaY, -90); assert.equal(inputs[5].keyCode, 'Delete');

  await page.click('[data-mode="parameters"]');
  await page.waitForSelector('#parameters', {visible: true});
  const stoppedAt = captures;
  await new Promise(resolve => setTimeout(resolve, 1250));
  assert.equal(captures, stoppedAt);
  await page.click('#import');
  const file = await page.waitForSelector('input[aria-label="工作流 JSON 文件"]');
  // Browser File API exercises selection without opening any operating system file chooser.
  await file.evaluate(input => {
    const files = new DataTransfer();
    files.items.add(new File(['{"nodes":[],"links":[]}'], 'selected.json', {type: 'application/json'}));
    input.files = files.files; input.dispatchEvent(new Event('change', {bubbles: true}));
  });
  await page.click('[data-import]');
  await page.waitForFunction(() => !document.querySelector('#import').disabled);
  assert.deepEqual(imports, [['{"nodes":[],"links":[]}', 'selected.json']]);
  const download = path.join(dir, 'downloads');
  fs.mkdirSync(download);
  const cdp = await page.createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: download});
  await page.click('#export');
  const output = path.join(download, 'graph.json');
  for (let i = 0; i < 100 && !fs.existsSync(output); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), graph);
  assert.ok(methods.includes('exportJson'));

  await page.click('#run-refs');
  for (const [name, bytes] of [
    ['人物.png', canvasPng], ['衣服.webp', await sharp(canvasPng).webp().toBuffer()],
  ]) {
    const selected = path.join(dir, name);
    fs.writeFileSync(selected, bytes);
    await page.click('#r-list [data-pick="42"]');
    const selector = await page.waitForSelector('input[aria-label="参考图文件"]');
    await selector.uploadFile(selected);
    await page.click('[data-import]');
    await page.waitForFunction(name => document.querySelector('#r-list').textContent.includes(name), {}, name);
    const refId = createHash('sha256').update(bytes).digest('hex') + path.extname(name);
    assert.deepEqual(refs, [{nodeId: '42', input: 'image', refId, name}]);
    assert.deepEqual(fs.readFileSync(refStore.pathOf(refId)), bytes);
  }
  await page.click('#r-list [data-clear="42"]');
  await page.waitForFunction(() => document.querySelector('#r-list').textContent.includes('initial.png'));
  assert.deepEqual(refs, []);
  await page.click('[data-x="done"]');
  await page.click('#nav [data-page="resources"]');
  await page.click('#rs-trash');
  await page.waitForFunction(() => document.querySelector('#rs-maint')?.textContent.includes('/saved/image.png'));
  assert.match(await page.$eval('#rs-maint', el => el.textContent), /请在桌面版恢复或清理/);
  assert.equal(await page.$('#rs-maint [data-t]'), null);
  await page.click('#nav [data-page="create"]');
  await page.click('[data-mode="graph"]');
  await page.waitForFunction(() => document.querySelector('.web-canvas-stage img')?.naturalWidth === 1100);
  state.connected = false;
  state.transportConnected = false;
  serviceStopped = true;
  await page.waitForFunction(() => document.querySelector('#connection').textContent === 'ComfyUI 未连接');
  assert.equal(await page.$eval('#empty', el => el.hidden), false);
  assert.ok((await page.$eval('#tabs', el => el.textContent)).includes(tab.title));
  assert.deepEqual(errors, []);
});

test('offline browser creates, imports and saves real drafts; only API conversion attempts to connect', {skip}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-offline-drafts-'));
  t.after(() => fs.promises.rm(dir, {recursive: true, force: true}));
  const paths = {root: dir, workspace: path.join(dir, 'workspace.json')};
  let attempts = 0;
  const editor = createEditorSession({
    electron: {}, Store, paths, acceptance: true, timers: {setTimeout, clearTimeout}, AbortSignal,
    templates: () => [], comfyUrlProvider: () => new URL('http://127.0.0.1:8188/'),
    fetch: async () => { attempts++; throw new Error('ComfyUI is offline'); },
  });
  const data = {...shellData(defaults(), dir), 'services.status': {comfy: {summary: 'offline'}, lmstudio: {summary: 'offline'}}};
  const server = await startAcceptanceWeb({
    invokeEditor: (method, args) => editor.enqueue(async () => {
      try { return {ok: true, ...await editor.commands[method](...args)}; }
      catch (error) { return {ok: false, error: error.message, state: editor.state()}; }
    }),
    invokeApi: async ({method}) => Object.hasOwn(data, method) ? {ok: true, data: data[method]} : {ok: false, error: {message: method}},
  });
  t.after(() => server.close());
  const puppeteer = await import('puppeteer-core');
  const browser = await puppeteer.launch({executablePath: chrome, headless: true, args: ['--no-sandbox', '--disable-gpu']});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({width: 1360, height: 850});
  await page.goto(server.url);
  await page.waitForSelector('#data-info [data-open-loc]');
  await page.click('#editor-home');
  await page.click('#new-tab');
  await page.click('#start-blank');
  await page.waitForFunction(() => document.querySelector('#empty').textContent.includes('已打开离线草稿'));
  await page.click('#save');
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('已保存'));
  assert.equal(Store.readWorkspace(paths.workspace).tabs.length, 1);
  assert.equal(await page.$eval('#run-task', el => el.disabled), true);
  assert.equal(await page.$eval('[data-mode="parameters"]', el => el.disabled), true);
  const g = {version: 0.4, nodes: [{id: 1, type: 'EmptyImage', widgets_values: [64,64,1,0]}], links: []};
  async function paste(doc) {
    await page.click('#new-tab');
    await page.$eval('#paste', (el, json) => { el.value = json; }, JSON.stringify(doc));
    await page.click('#paste-import');
  }
  await paste(g);
  await page.waitForFunction(() => document.querySelectorAll('#tabs [role="tab"]').length === 2);
  const src = path.join(dir, 'local-workflow.json');
  fs.writeFileSync(src, JSON.stringify({workflow: g, prompt: {}}));
  await page.click('#import');
  const input = await page.waitForSelector('input[aria-label="工作流 JSON 文件"]');
  await input.uploadFile(src);
  await page.click('[data-import]');
  await page.waitForFunction(() => document.querySelectorAll('#tabs [role="tab"]').length === 3);
  assert.equal(attempts, 0);
  assert.deepEqual(Store.readWorkspace(paths.workspace).tabs[2].graph.nodes, g.nodes);
  await paste({1: {class_type: 'EmptyImage', inputs: {width: 128}}});
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('API 格式工作流'));
  assert.match(await page.$eval('#status', el => el.textContent), /原文件已保存.*连接失败/);
  assert.equal(attempts, 1);
  assert.equal(Store.readWorkspace(paths.workspace).tabs.length, 3);
  assert.equal(fs.readdirSync(path.join(dir, 'imports')).length, 1);
});
