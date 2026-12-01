'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {createAcceptanceCanvas, CANVAS_WIDTH, CANVAS_HEIGHT} = require('../desktop/services/acceptance-canvas.cjs');

function fixture(options) {
  const dbg = new EventEmitter(), commands = [], tab = {id: 'one', mode: 'graph'};
  let attached = false;
  Object.assign(dbg, {
    attach() { assert.equal(attached, false); attached = true; },
    detach() { attached = false; this.emit('detach'); },
    isAttached() { return attached; },
    async sendCommand(method, params) {
      commands.push({method, params});
      return method === 'Page.captureScreenshot' ? {data: '/9j/test'} : {};
    },
  });
  const wc = {debugger: dbg, getURL: () => 'http://127.0.0.1:8188/graph', isDestroyed: () => false};
  const ctx = {view: {webContents: wc}};
  const editor = {connected: true, active: () => tab, state: () => ({comfyUrl: 'http://127.0.0.1:8188/'})};
  const canvas = createAcceptanceCanvas({getView: () => ctx.view, editor, ...options});
  return {commands, dbg, wc, tab, editor, ctx, canvas};
}
const down = {tabId: 'one', type: 'mouseDown', x: 5, y: 9, button: 'left'};

test('preview uses only the hidden target, configures a pixel-matched viewport and suppresses native dialogs', async () => {
  const {canvas, dbg, commands, tab} = fixture();
  const results = await Promise.all([canvas.preview('one'), canvas.preview('one')]);
  assert.deepEqual(results[0], {dataUrl: 'data:image/jpeg;base64,/9j/test', width: 1100, height: 650});
  assert.equal(commands.filter(c => c.method === 'Page.enable').length, 1);
  assert.deepEqual(commands.find(c => c.method === 'Emulation.setDeviceMetricsOverride').params, {width: CANVAS_WIDTH, height: CANVAS_HEIGHT, deviceScaleFactor: 1, mobile: false});
  assert.deepEqual(commands.find(c => c.method === 'Page.setInterceptFileChooserDialog').params, {enabled: true, cancel: true});
  dbg.emit('message', {}, 'Page.javascriptDialogOpening', {type: 'prompt'});
  assert.deepEqual(commands.at(-1), {method: 'Page.handleJavaScriptDialog', params: {accept: false}});
  dbg.detach();
  assert.equal(dbg.listenerCount('message'), 0);
  tab.mode = 'app';
  await canvas.preview('one');
  assert.equal(commands.filter(c => c.method === 'Page.enable').length, 2);
});

test('an unresponsive hidden renderer releases the editor command queue and can reconnect', async () => {
  for (const method of ['Page.enable', 'Page.captureScreenshot', 'Input.dispatchMouseEvent']) {
    const f = fixture({timeoutMs: 40});
    const send = f.dbg.sendCommand.bind(f.dbg);
    f.dbg.sendCommand = (name, params) => name === method ? new Promise(() => {}) : send(name, params);
    const pending = method.startsWith('Input.') ? f.canvas.input(down) : f.canvas.preview('one');
    await assert.rejects(pending, e => e.code === 'TIMEOUT');
    assert.equal(f.dbg.isAttached(), false);
    f.dbg.sendCommand = send;
    assert.equal((await f.canvas.preview('one')).width, CANVAS_WIDTH);
  }
});

test('canvas checks mode, connection, target ownership and configured loopback origin before attachment', async () => {
  for (const change of [
    f => { f.tab.id = 'other'; }, f => { f.tab.mode = 'parameters'; },
    f => { f.editor.connected = false; }, f => { f.ctx.view = null; },
    f => { f.wc.isDestroyed = () => true; }, f => { f.wc.getURL = () => 'http://localhost:8188/'; },
    f => { f.editor.state = () => ({comfyUrl: 'http://example.org/'}); f.wc.getURL = () => 'http://example.org/'; },
    f => { f.editor.state = () => ({comfyUrl: 'https://localhost/'}); f.wc.getURL = () => 'https://localhost/'; },
    f => { f.wc.getURL = () => 'http://name@127.0.0.1:8188/'; },
    f => { f.dbg.attach(); },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(f.canvas.preview('one'));
    await assert.rejects(f.canvas.input(down));
    assert.equal(f.commands.length, 0);
  }
});

test('pending input is dropped on a tab change, and screenshots cannot leak from a replaced view', async () => {
  const f = fixture();
  const original = f.dbg.sendCommand.bind(f.dbg);
  let pending = Promise.withResolvers();
  f.dbg.sendCommand = async (method, params) => {
    if (method === 'Page.enable') await pending.promise;
    return original(method, params);
  };
  const first = f.canvas.input(down);
  f.tab.id = 'other'; pending.resolve();
  await assert.rejects(first, e => e.code === 'CONFLICT');
  assert.equal(f.commands.some(c => c.method.startsWith('Input.')), false);
  pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.dbg.sendCommand = async (method, params) => { started.resolve(); await pending.promise; return original(method, params); };
  const preview = f.canvas.preview('other');
  await started.promise;
  f.ctx.view = {webContents: {...f.wc}};
  pending.resolve();
  await assert.rejects(preview, e => e.code === 'CONFLICT');
});

test('fixed native input mapping preserves drag buttons, wheel direction and printable keyboard input', async () => {
  const {canvas, commands} = fixture();
  await canvas.input({...down, clickCount: 2});
  assert.deepEqual(commands.at(-1).params, {type: 'mousePressed', x: 5, y: 9, button: 'left', buttons: 1, modifiers: 0, clickCount: 2});
  await canvas.input({...down, type: 'mouseMove', modifiers: ['leftButtonDown', 'shift']});
  assert.deepEqual(commands.at(-1).params, {type: 'mouseMoved', x: 5, y: 9, button: 'left', buttons: 1, modifiers: 8});
  await canvas.input({...down, type: 'mouseUp', modifiers: ['leftButtonDown']});
  assert.equal(commands.at(-1).params.buttons, 0);
  await canvas.input({tabId: 'one', type: 'mouseWheel', x: 1, y: 1, deltaX: -32, deltaY: 80});
  assert.deepEqual(commands.at(-1).params, {type: 'mouseWheel', x: 1, y: 1, deltaX: 32, deltaY: -80, modifiers: 0, buttons: 0});
  for (const [key, code, vk] of [['A', 'KeyA', 65], ['!', 'Digit1', 49], ['?', 'Slash', 191], [' ', 'Space', 32], ['"', 'Quote', 222]]) {
    await canvas.input({tabId: 'one', type: 'keyDown', keyCode: key});
    assert.deepEqual(commands.at(-1), {method: 'Input.dispatchKeyEvent', params: {type: 'keyDown', key, code, windowsVirtualKeyCode: vk, modifiers: 0, text: key}});
    await canvas.input({tabId: 'one', type: 'keyUp', keyCode: key});
    assert.equal(commands.at(-1).params.text, undefined);
  }
  await canvas.input({tabId: 'one', type: 'keyDown', keyCode: 'ArrowLeft'});
  assert.equal(commands.at(-1).params.windowsVirtualKeyCode, 37);
  await canvas.input({tabId: 'one', type: 'keyDown', keyCode: 'z', modifiers: ['control', 'shift']});
  assert.equal(commands.at(-1).params.text, undefined);
});

test('invalid coordinates, unknown input types and system or clipboard shortcuts never reach the target', async () => {
  const {canvas, commands} = fixture();
  for (const input of [
    {...down, type: 'Runtime.evaluate'}, {...down, x: CANVAS_WIDTH}, {...down, y: -1}, {...down, x: NaN},
    {...down, button: 'back'}, {...down, clickCount: 9}, {...down, modifiers: ['unknown']},
    {...down, type: 'mouseWheel', deltaX: 0, deltaY: 100000},
    ...[['v', ['control']], ['Insert', ['shift']], ['Delete', ['shift']], ['F4', ['alt']], ['x', ['meta']], ['Enter', ['control']], ['Escape', ['control', 'shift']], ['s', ['control']]].map(([keyCode, modifiers]) => ({tabId: 'one', type: 'keyDown', keyCode, modifiers})),
  ]) await assert.rejects(canvas.input(input), e => e.code === 'INVALID_ARGUMENT');
  assert.deepEqual(commands, []);
});

test('headless Chromium captures the real viewport and edits a focused widget through the fixed input API', {skip: require('./browser-helpers.cjs').skip}, async t => {
  const {page} = await require('./browser-helpers.cjs').browserFixture(t);
  await page.setContent('<textarea style="position:fixed;left:10px;top:10px"></textarea><input type="file" style="position:fixed;left:10px;top:80px">');
  await page.$eval('input', el => el.addEventListener('cancel', () => { el.dataset.cancelled = 'yes'; }));
  const client = await page.createCDPSession();
  const f = fixture();
  f.wc.getURL = () => page.url();
  f.editor.state = () => ({comfyUrl: new URL('/', page.url()).href});
  f.dbg.sendCommand = (method, params) => client.send(method, params);
  client.on('Page.javascriptDialogOpening', data => f.dbg.emit('message', {}, 'Page.javascriptDialogOpening', data));
  const {dataUrl} = await f.canvas.preview('one');
  const jpeg = Buffer.from(dataUrl.split(',')[1], 'base64');
  const meta = await require('sharp')(jpeg).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', CANVAS_WIDTH, CANVAS_HEIGHT]);
  for (const type of ['mouseDown', 'mouseUp']) await f.canvas.input({...down, type, x: 30, y: 30});
  for (const keyCode of ['A', 'Enter', '!', 'Backspace', 'B']) {
    for (const type of ['keyDown', 'keyUp']) await f.canvas.input({tabId: 'one', type, keyCode});
  }
  assert.equal(await page.$eval('textarea', el => el.value), 'A\nB');
  const pos = await page.$eval('input', el => { const {left, top, height} = el.getBoundingClientRect(); return {x: left + 8, y: top + height / 2}; });
  const opened = new Promise(resolve => client.once('Page.fileChooserOpened', resolve));
  for (const type of ['mouseDown', 'mouseUp']) await f.canvas.input({...down, type, ...pos});
  // Chromium can report interception through CDP, through the DOM cancel event, or both.
  await Promise.race([opened, page.waitForSelector('input[data-cancelled="yes"]', {timeout: 3000})]);
  assert.equal(await page.$eval('input', el => el.files.length), 0);
});
