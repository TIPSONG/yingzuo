'use strict';
// Browser transport for the desktop renderer. Its server exposes an explicit subset of the preload.
(() => {
  const q = selector => document.querySelector(selector);
  const unavailable = '此操作需要在桌面版完成。';
  function failure(message, code = 'UNAVAILABLE') { return {ok: false, error: {code, message}}; }
  async function fetchJson(url, options = {}) {
    try {
      const headers = {...options.headers, 'X-Yingzuo-Session': sessionStorage.getItem('yingzuo.acceptance.proof') ?? ''};
      const response = await fetch(url, {...options, credentials: 'same-origin', cache: 'no-store', headers});
      if (response.status === 401) return failure('验收会话已失效，请重新使用启动器提供的配对链接。', 'UNPAIRED');
      const data = await response.json();
      return response.ok || data?.error ? data : failure('验收服务返回 HTTP ' + response.status);
    } catch (error) { return failure('无法连接浏览器验收服务：' + error.message); }
  }
  const capabilities = fetchJson('/api/capabilities');
  capabilities.then(result => { if (result.error?.code === 'UNPAIRED') location.replace('/login'); });
  async function invoke(group, method, args) {
    const supported = await capabilities;
    if (supported.error) return supported;
    if (!supported[group]?.includes(method)) return failure(unavailable, 'UNSUPPORTED');
    return fetchJson(group === 'editor' ? '/api/editor' : '/api/call', {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({method, args}),
    });
  }

  let state, overlay = true;
  const listeners = new Set(), statusListeners = new Set();
  const emptyHeading = q('#empty h2'), emptyBody = q('#empty p'), emptyHelp = q('#empty p:last-child');
  const initialHeading = emptyHeading.textContent, initialBody = emptyBody.textContent;
  function updateCanvas() {
    const tab = state?.tabs?.find(t => t.id === state.activeId);
    const offline = tab && !state.connected;
    emptyHeading.textContent = offline ? tab.title : initialHeading;
    emptyBody.textContent = offline ? '已打开离线草稿，可以保存或导出 JSON。连接 ComfyUI 后可编辑节点、修改参数和运行。' : initialBody;
    emptyHelp.hidden = !!offline;
    const visible = !overlay && state?.connected && state.currentView === 'editor' && tab && tab.mode !== 'parameters';
    showCanvas(visible ? tab.id : null);
  }
  async function editor(method, args = []) {
    const result = await invoke('editor', method, args);
    if (result.state) { state = result.state; updateCanvas(); }
    if (!result.ok) return {...result, ok: false, error: result.error?.message || result.error || '编辑器操作失败。'};
    return result;
  }
  const showCanvas = window.createAcceptanceCanvas(editor);
  async function readWorkspace() {
    const result = await editor('boot');
    if (result.ok && result.state?.connected && result.state.activeId) {
      const live = await editor('snapshot');
      if (live.ok) return {...result, ...live};
    }
    return result;
  }
  function selectFile(title, label, accept) {
    const esc = window.yzShell.esc;
    return window.yzShell.modal(`<h3>${esc(title)}</h3><input type="file" accept="${esc(accept)}" aria-label="${esc(label)}"><div class="actions"><button data-cancel>取消</button><button class="primary" data-import disabled>导入</button></div>`, (dialog, done) => {
      const input = dialog.querySelector('input');
      const confirm = dialog.querySelector('[data-import]');
      input.addEventListener('change', () => { confirm.disabled = !input.files.length; });
      confirm.addEventListener('click', () => done(input.files[0]));
      dialog.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    });
  }
  async function importWorkflow() {
    const file = await selectFile('导入工作流 JSON', '工作流 JSON 文件', '.json,application/json');
    if (!file) return {ok: true, cancelled: true};
    if (file.size > 8 * 1024 * 1024) return {ok: false, error: '工作流超过 8 MB。'};
    return editor('importText', [await file.text(), file.name]);
  }
  async function pickReference() {
    if (!(await capabilities).referenceUpload) return failure(unavailable, 'UNSUPPORTED');
    const file = await selectFile('选择参考图', '参考图文件', 'image/png,image/jpeg,image/webp');
    if (!file) return {ok: true, data: {cancelled: true}};
    if (!file.size || file.size > 50 * 1024 * 1024) return failure('参考图须为非空文件，最大 50 MB。', 'INVALID_ARGUMENT');
    return fetchJson('/api/reference', {method: 'POST', body: file, headers: {
      'Content-Type': 'application/octet-stream', 'X-Yingzuo-Filename': encodeURIComponent(file.name),
    }});
  }
  async function exportWorkflow() {
    const result = await editor('exportJson');
    if (!result.ok) return result;
    const url = URL.createObjectURL(new Blob([JSON.stringify(result.graph, null, 2)], {type: 'application/json'}));
    const link = document.createElement('a');
    link.href = url; link.download = result.fileName || 'workflow.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    let message = '已交给浏览器下载：' + link.download;
    if (result.refill?.length) message += '。已移除 ' + result.refill.length + ' 个敏感字段。';
    if (result.uncertain?.length) message += '。部分节点的敏感字段无法确认，请在分享前检查。';
    return {ok: true, message};
  }
  const desktop = {
    boot: readWorkspace, offlineDrafts: true, importWorkflow, exportWorkflow,
    setBounds() {}, // 浏览器通过 CSS 缩放固定尺寸的验收画布。
    setOverlay(open) { overlay = open; updateCanvas(); },
    onStatus(listener) { statusListeners.add(listener); return () => statusListeners.delete(listener); },
  };
  for (const name of ['connect', 'openTemplate', 'activateTab', 'duplicateTab', 'closeTab', 'renameTab', 'importText', 'newBlank', 'snapshot', 'applyParameters', 'setMode', 'save', 'showEditor', 'showPreview']) {
    desktop[name] = (...args) => editor(name, args);
  }
  window.yingzuoDesktop = Object.freeze(desktop);

  const changesWorkspace = new Set(['templates.open', 'templates.saveFromTab', 'templates.saveForm', 'templates.applyFix', 'templates.undoFix', 'tasks.reopenClosed']);
  async function notifyWorkspace() {
    const refreshed = await readWorkspace();
    if (refreshed.ok) for (const listener of statusListeners) listener({...refreshed.state, snapshot: refreshed.snapshot ?? null});
  }
  let sequence = null, pollTimer, initialInfo;
  async function business(method, args) {
    if (method === 'tasks.pickReference') return pickReference();
    // 首页和首次事件轮询共用同一个初始快照，不复用手动刷新后的旧游标。
    if (method === 'maintenance.info' && sequence === null) {
      initialInfo ??= invoke('api', method, args).then(result => {
        if (result.ok) sequence = result.data.sequence;
        return result;
      }).finally(() => { initialInfo = null; });
      return initialInfo;
    }
    const result = await invoke('api', method, args);
    if (result.ok && changesWorkspace.has(method)) await notifyWorkspace();
    return result;
  }
  async function pollEvents() {
    try {
      if (!listeners.size) return;
      if (sequence === null) {
        const info = await business('maintenance.info', []);
        if (!info.ok) return;
      }
      const result = await business('maintenance.eventsSince', [sequence]);
      if (!result.ok) return;
      if (result.data.resync) {
        await notifyWorkspace();
        q('#queue-refresh').click();
        if (window.yzShell?.page === 'home') q('#home-refresh').click();
      } else {
        if (result.data.events.some(event => event.type === 'services.comfy' && event.data.phase === 'stopped')) await notifyWorkspace();
        for (const event of result.data.events) for (const listener of listeners) listener(event);
      }
      sequence = result.data.sequence;
    } finally {
      if (listeners.size) pollTimer = setTimeout(pollEvents, document.hidden ? 4000 : 1000);
    }
  }
  const grouped = {events: {subscribe(listener) {
    listeners.add(listener);
    if (listeners.size === 1) pollTimer = setTimeout(pollEvents);
    return () => { listeners.delete(listener); if (!listeners.size) clearTimeout(pollTimer); };
  }}};
  for (const group of ['services', 'video', 'mcp', 'settings', 'tasks', 'templates', 'assets', 'resources', 'downloads', 'maintenance', 'trash']) {
    grouped[group] = new Proxy(Object.create(null), {get: (_, name) => (...args) => business(group + '.' + name, args)});
  }
  grouped.supports = async method => (await capabilities).api?.includes(method) === true;
  window.yingzuo = Object.freeze(grouped);

  document.title = '映作 · 浏览器验收';
  q('.titlebar-sub').textContent = '浏览器验收';
  q('.studio-brand').title = '浏览器验收 · 独立工作区';
  // 浏览器只开放已登记的验收动作；所有限制也由服务端校验。
  const controls = {
    'tasks.run': '#run-task', 'tasks.runBatch': '#run-batch', 'tasks.enhance': '#run-enhance',
    'tasks.pause': '#queue-pause', 'tasks.resume': '#queue-resume',
    'templates.diagnose': '#diag', 'templates.dependencyPlan': '#deps',
    'templates.browseOnline': '#tpl-browse', 'templates.importOnline': '#tpl-online',
    'downloads.search': '#on-search, #on-q, #on-provider, #on-link',
    'maintenance.pruneBackups': '#rs-prune', 'maintenance.createBackup': '#rs-backup',
    'maintenance.updateComfy': '#rs-update-comfy', 'resources.installPlugin': '#rs-install',
    'maintenance.checkUpdates': '#up-check, #up-fetch', 'maintenance.checkAppRelease': '#up-app',
  };
  capabilities.then(caps => {
    for (const [method, selectors] of Object.entries(controls)) {
      if (!caps.api?.includes(method)) document.querySelectorAll(selectors).forEach(el => { el.hidden = true; });
    }
  });
  const form = q('#settings-form');
  new MutationObserver(() => {
    form.querySelectorAll('input[data-key], select[data-key]').forEach(el => { el.disabled = true; });
  }).observe(form, {childList: true});
})();
