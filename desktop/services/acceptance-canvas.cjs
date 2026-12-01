'use strict';
const {AppError, CODES} = require('../core/errors.cjs');
const {checkLocalUrl} = require('../repositories/config-repo.cjs');

const CANVAS_WIDTH = 1100;
const CANVAS_HEIGHT = 650;
const mouseTypes = new Map([['mouseDown', 'mousePressed'], ['mouseUp', 'mouseReleased'], ['mouseMove', 'mouseMoved'], ['mouseWheel', 'mouseWheel']]);
const buttonBits = new Map([['left', 1], ['right', 2], ['middle', 4]]);
const modifierBits = new Map([['alt', 1], ['control', 2], ['meta', 4], ['shift', 8]]);
const heldButtons = new Map([['leftButtonDown', 1], ['rightButtonDown', 2], ['middleButtonDown', 4]]);
const namedKeys = new Map(Object.entries({ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Backspace: 8, Enter: 13, Escape: 27, Delete: 46, Home: 36, End: 35}));
const punctuation = [
  ['`~', 'Backquote', 192], ['-_', 'Minus', 189], ['=+', 'Equal', 187], ['[{', 'BracketLeft', 219],
  [']}', 'BracketRight', 221], ['\\|', 'Backslash', 220], [';:', 'Semicolon', 186], ["'\"", 'Quote', 222],
  [',<', 'Comma', 188], ['.>', 'Period', 190], ['/?', 'Slash', 191],
];
const invalid = message => new AppError(CODES.INVALID_ARGUMENT, message);

function decodeModifiers(list = []) {
  if (!Array.isArray(list) || list.length > 7) throw invalid('画布输入修饰键无效。');
  let modifiers = 0, buttons = 0;
  for (const name of list) {
    if (modifierBits.has(name)) modifiers |= modifierBits.get(name);
    else if (heldButtons.has(name)) buttons |= heldButtons.get(name);
    else throw invalid('画布输入修饰键无效。');
  }
  return {modifiers, buttons};
}

function keyEvent({type, keyCode: key}, modifiers) {
  if (typeof key !== 'string' || !(namedKeys.has(key) || /^[ -~]$/.test(key))) throw invalid('该按键不适用于验收画布。');
  // 只开放编辑区的全选、撤销和重做；剪贴板、运行、窗口和操作系统快捷键不转发。
  if ((modifiers & 5) || ((modifiers & 8) && key === 'Delete') || ((modifiers & 2) && !((modifiers & 8) ? /^z$/i : /^[azy]$/i).test(key))) {
    throw invalid('该组合键不适用于验收画布。');
  }
  let code = key, virtualKey = namedKeys.get(key);
  if (key === ' ') { code = 'Space'; virtualKey = 32; }
  else if (/^[a-z]$/i.test(key)) { code = 'Key' + key.toUpperCase(); virtualKey = key.toUpperCase().charCodeAt(0); }
  else if (key.length === 1) {
    const shiftedDigit = ')!@#$%^&*('.indexOf(key);
    if (/^[0-9]$/.test(key) || shiftedDigit !== -1) {
      const digit = shiftedDigit < 0 ? Number(key) : shiftedDigit;
      code = 'Digit' + digit; virtualKey = 48 + digit;
    } else {
      const pair = punctuation.find(([chars]) => chars.includes(key));
      if (!pair) throw invalid('该按键不适用于验收画布。');
      [, code, virtualKey] = pair;
    }
  }
  const params = {type, key, code, windowsVirtualKeyCode: virtualKey, modifiers};
  if (type === 'keyDown' && !(modifiers & 2)) {
    if (key.length === 1) params.text = key;
    if (key === 'Enter') params.text = '\r';
  }
  return {method: 'Input.dispatchKeyEvent', params};
}

function inputCommand(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw invalid('画布输入无效。');
  const {type, x, y} = event;
  const {modifiers, buttons} = decodeModifiers(event.modifiers);
  if (type === 'keyDown' || type === 'keyUp') return keyEvent(event, modifiers);
  if (!mouseTypes.has(type)) throw invalid('不支持该画布输入类型。');
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= CANVAS_WIDTH || y >= CANVAS_HEIGHT) throw invalid('画布输入坐标越界。');
  const params = {type: mouseTypes.get(type), x, y, modifiers, buttons};
  if (type === 'mouseWheel') {
    if (![event.deltaX, event.deltaY].every(n => Number.isFinite(n) && Math.abs(n) <= 32768)) throw invalid('画布滚动幅度无效。');
    params.deltaX = -event.deltaX; params.deltaY = -event.deltaY;
  } else {
    if (event.button !== undefined || type !== 'mouseMove') {
      if (!buttonBits.has(event.button)) throw invalid('画布鼠标按键无效。');
      params.button = event.button;
    }
    if (type !== 'mouseMove') {
      const count = event.clickCount ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > 3) throw invalid('画布点击次数无效。');
      params.clickCount = count;
      const bit = buttonBits.get(event.button);
      params.buttons = type === 'mouseDown' ? buttons | bit : buttons & ~bit;
    }
  }
  return {method: 'Input.dispatchMouseEvent', params};
}

function createAcceptanceCanvas({getView, editor, timeoutMs = 5000}) {
  const channels = new WeakMap();
  async function bounded(work, label) {
    let timer;
    try {
      return await Promise.race([work, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new AppError(CODES.TIMEOUT, `验收画布${label}超时，请刷新后重试。`)), timeoutMs);
      })]);
    } finally { clearTimeout(timer); }
  }
  function target(tabId) {
    const tab = editor.active();
    if (!tabId || !tab || tab.id !== tabId || !editor.connected || !['graph', 'app'].includes(tab.mode)) throw new AppError(CODES.CONFLICT, '画布标签或编辑模式已改变。');
    const wc = getView()?.webContents;
    if (!wc || wc.isDestroyed()) throw new AppError(CODES.SERVICE_UNAVAILABLE, '验收画布尚未就绪。');
    const url = wc.getURL(), expected = editor.state().comfyUrl;
    if (checkLocalUrl(url) || checkLocalUrl(expected) || new URL(url).origin !== new URL(expected).origin) throw new AppError(CODES.FORBIDDEN, '画布不属于当前配置的本机 ComfyUI。');
    return wc;
  }
  function connect(wc) {
    if (channels.has(wc)) return channels.get(wc);
    const dbg = wc.debugger;
    if (dbg.isAttached()) throw new AppError(CODES.LOCKED, '该验收画布正在被其他调试会话使用。');
    dbg.attach('1.3');
    const dismiss = (_event, method) => {
      if (method === 'Page.javascriptDialogOpening') dbg.sendCommand('Page.handleJavaScriptDialog', {accept: false}).catch(() => {});
    };
    dbg.on('message', dismiss);
    dbg.once('detach', () => { dbg.removeListener('message', dismiss); channels.delete(wc); });
    const session = {dbg};
    channels.set(wc, session);
    session.ready = (async () => {
      try {
        await bounded(dbg.sendCommand('Page.enable'), '连接');
        await bounded(dbg.sendCommand('Page.setInterceptFileChooserDialog', {enabled: true, cancel: true}), '设置文件选择器');
        await bounded(dbg.sendCommand('Emulation.setDeviceMetricsOverride', {width: CANVAS_WIDTH, height: CANVAS_HEIGHT, deviceScaleFactor: 1, mobile: false}), '设置分辨率');
      } catch (error) {
        if (channels.get(wc) === session && dbg.isAttached()) dbg.detach();
        throw error;
      }
    })();
    return session;
  }
  async function dispatch(tabId, method, params) {
    const wc = target(tabId), channel = connect(wc);
    const verify = () => {
      if (target(tabId) !== wc || channels.get(wc) !== channel) throw new AppError(CODES.CONFLICT, '验收画布已切换，请重新操作。');
    };
    await channel.ready;
    verify();
    try {
      const result = await bounded(channel.dbg.sendCommand(method, params), method === 'Page.captureScreenshot' ? '截图' : '输入');
      verify();
      return result;
    } catch (error) {
      if (error.code === CODES.TIMEOUT && channels.get(wc) === channel && channel.dbg.isAttached()) channel.dbg.detach();
      throw error;
    }
  }
  return {
    async preview(tabId) {
      const {data} = await dispatch(tabId, 'Page.captureScreenshot', {format: 'jpeg', quality: 80, fromSurface: true, captureBeyondViewport: false});
      if (typeof data !== 'string' || !data.length) throw new AppError(CODES.SERVICE_UNAVAILABLE, '验收画布尚未生成画面。');
      return {dataUrl: 'data:image/jpeg;base64,' + data, width: CANVAS_WIDTH, height: CANVAS_HEIGHT};
    },
    async input(event) {
      const {method, params} = inputCommand(event);
      await dispatch(event.tabId, method, params);
    },
  };
}
module.exports = {CANVAS_WIDTH, CANVAS_HEIGHT, createAcceptanceCanvas};
