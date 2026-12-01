'use strict';
// 只接收浏览器画布内的事件。每次调用都携带发起标签，宿主再次核对。
window.createAcceptanceCanvas = function createAcceptanceCanvas(editor) {
  const panel = document.createElement('section');
  panel.id = 'web-canvas';
  panel.hidden = true;
  panel.innerHTML = '<div class="web-canvas-bar"><span>节点画布</span><small id="web-canvas-status" role="status"></small><button type="button" id="web-canvas-refresh">刷新画布</button></div><div class="web-canvas-stage" tabindex="0" role="application" aria-label="ComfyUI 节点画布，可点击、拖动、滚动或使用键盘"><img alt="当前工作流的 ComfyUI 节点画布" draggable="false" hidden></div>';
  document.querySelector('#editor-portal').prepend(panel);
  const stage = panel.querySelector('.web-canvas-stage'), image = panel.querySelector('img');
  const status = panel.querySelector('#web-canvas-status');
  const buttons = ['left', 'middle', 'right'];
  let tabId = null, visibleTab = null, width = 0, height = 0, timer, nextFrameAt = Infinity, painting = false, sending = false;
  let gesture = null, lastClick = null, version = 0;
  const pending = [];
  const pressedKeys = new Set();
  function schedulePreview(delay = 0) {
    const due = performance.now() + delay;
    if (tabId && !document.hidden && nextFrameAt <= due) return;
    clearTimeout(timer);
    nextFrameAt = Infinity;
    if (tabId && !document.hidden) {
      nextFrameAt = due;
      timer = setTimeout(() => { nextFrameAt = Infinity; capture(); }, delay);
    }
  }
  async function capture() {
    if (!tabId || painting || document.hidden) return;
    const target = tabId, epoch = version;
    painting = true;
    try {
      const data = await editor('canvasPreview', [target]);
      if (epoch !== version || document.hidden) return;
      if (!data.ok) throw new Error(data.error);
      if (!(data.width > 0 && data.height > 0 && /^data:image\/(jpeg|png|webp);base64,/.test(data.dataUrl))) throw new Error('没有收到有效画面。');
      width = data.width; height = data.height;
      image.src = data.dataUrl; image.hidden = false;
      status.textContent = '';
    } catch (error) {
      if (epoch === version) { status.textContent = error.message; image.hidden = true; width = height = 0; }
    } finally {
      painting = false;
      schedulePreview(epoch !== version ? 0 : gesture ? 150 : 1000);
    }
  }
  async function sendPending() {
    if (sending) return;
    sending = true;
    try {
      while (pending.length) {
        const input = pending.shift();
        if (input.tabId !== tabId && input.type !== 'mouseUp' && input.type !== 'keyUp') continue;
        const result = await editor('canvasInput', [input]);
        if (!result.ok && input.tabId === tabId) {
          status.textContent = result.error;
          pending.length = 0;
          break;
        }
      }
    } finally {
      sending = false;
      schedulePreview(45);
    }
  }
  function send(type, attrs) {
    if (!tabId) return;
    const input = {type, tabId, ...attrs}, tail = pending.at(-1);
    if (type === 'mouseMove' && tail?.type === type && tail.tabId === tabId) pending[pending.length - 1] = input;
    else if (type === 'mouseWheel' && tail?.type === type && tail.tabId === tabId && tail.x === input.x && tail.y === input.y && tail.modifiers.join() === input.modifiers.join()) {
      tail.deltaX = Math.max(-32768, Math.min(32768, tail.deltaX + input.deltaX));
      tail.deltaY = Math.max(-32768, Math.min(32768, tail.deltaY + input.deltaY));
    }
    else pending.push(input);
    void sendPending();
  }
  function modifiers(e) {
    const out = [];
    if (e.shiftKey) out.push('shift');
    if (e.ctrlKey) out.push('control');
    if (e.altKey) out.push('alt');
    if (e.metaKey) out.push('meta');
    if (e.buttons & 1) out.push('leftButtonDown');
    if (e.buttons & 2) out.push('rightButtonDown');
    if (e.buttons & 4) out.push('middleButtonDown');
    return out;
  }
  function coords(e, clamp = false) {
    if (!width || !height || image.hidden) return null;
    const rect = image.getBoundingClientRect(), scale = Math.min(rect.width / width, rect.height / height);
    if (!scale) return null;
    const x = (e.clientX - rect.left - (rect.width - width * scale) / 2) / scale;
    const y = (e.clientY - rect.top - (rect.height - height * scale) / 2) / scale;
    if (!clamp && (x < 0 || y < 0 || x >= width || y >= height)) return null;
    return {x: Math.min(width - 1, Math.max(0, Math.floor(x))), y: Math.min(height - 1, Math.max(0, Math.floor(y)))};
  }
  stage.addEventListener('contextmenu', e => e.preventDefault());
  stage.addEventListener('pointerdown', e => {
    const pos = coords(e), button = buttons[e.button];
    if (gesture || !pos || !button) return;
    e.preventDefault();
    stage.focus({preventScroll: true});
    stage.setPointerCapture(e.pointerId);
    const now = performance.now();
    const double = lastClick?.button === button && now - lastClick.time < 500 &&
      Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 5;
    const clickCount = double ? 2 : 1;
    lastClick = double ? null : {time: now, x: e.clientX, y: e.clientY, button};
    gesture = {pointerId: e.pointerId, button, clickCount, pos};
    send('mouseDown', {...pos, button, clickCount, modifiers: modifiers(e)});
  });
  stage.addEventListener('pointermove', e => {
    if (!gesture || e.pointerId !== gesture.pointerId) return;
    gesture.pos = coords(e, true) ?? gesture.pos;
    send('mouseMove', {...gesture.pos, button: gesture.button, modifiers: modifiers(e)});
  });
  function release(e) {
    if (!gesture || (e && e.pointerId !== gesture.pointerId)) return;
    const {pointerId, pos, button, clickCount} = gesture;
    gesture = null;
    send('mouseUp', {...(e && coords(e, true) || pos), button, clickCount, modifiers: e ? modifiers(e) : []});
    if (stage.hasPointerCapture(pointerId)) stage.releasePointerCapture(pointerId);
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) stage.addEventListener(name, release);
  stage.addEventListener('wheel', e => {
    const pos = coords(e);
    if (!pos) return;
    e.preventDefault();
    const units = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? height : 1;
    send('mouseWheel', {...pos, deltaX: Math.round(-e.deltaX * units), deltaY: Math.round(-e.deltaY * units), modifiers: modifiers(e)});
  }, {passive: false});
  for (const [event, type] of [['keydown', 'keyDown'], ['keyup', 'keyUp']]) {
    stage.addEventListener(event, e => {
      if (e.isComposing || /^(Tab|Shift|Control|Meta|Alt)$/.test(e.key)) return;
      if ((e.ctrlKey || e.metaKey) && /^(s|enter)$/i.test(e.key)) return; // 保留工作台快捷键。
      if (!/^(?:Arrow(?:Up|Down|Left|Right)|Escape|Delete|Backspace|Enter|Home|End|[ -~])$/.test(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      if (type === 'keyDown') pressedKeys.add(e.key); else pressedKeys.delete(e.key);
      send(type, {keyCode: e.key, modifiers: modifiers(e)});
    });
  }
  function releaseInputs() {
    release();
    for (const keyCode of pressedKeys) send('keyUp', {keyCode, modifiers: []});
    pressedKeys.clear();
  }
  function sync() {
    const next = document.hidden ? null : visibleTab;
    if (next === tabId) return;
    releaseInputs(); tabId = next; version++; lastClick = null;
    width = height = 0;
    image.hidden = true; image.removeAttribute('src');
    panel.hidden = !tabId;
    if (tabId) status.textContent = '正在读取节点画布…';
    schedulePreview();
  }
  panel.querySelector('button').addEventListener('click', () => schedulePreview());
  document.addEventListener('visibilitychange', sync);
  stage.addEventListener('blur', releaseInputs);
  return id => { visibleTab = id; sync(); };
};
