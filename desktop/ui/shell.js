'use strict';
// E02/E04/S08：正式界面外壳——首页、起始页、服务与日志、设置。与 workbench.js 共享全局 run/accept/current。
(() => {
const desk = window.yingzuoDesktop, yz = window.yingzuo;
const q = s => document.querySelector(s), qa = s => [...document.querySelectorAll(s)];
const icon = name => `<svg class="ui-icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
let page = 'home', startOpen = false, modalCount = 0, settings = null, lastSequence = null, statusRequest = null;
function toast(message, error = false) { const t = q('#toast'); t.textContent = message; t.classList.toggle('error', error); t.hidden = false; clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, error ? 9000 : 4000); }
async function call(promise, okMessage) {
  const r = await promise;
  if (!r?.ok) { const message = r?.error?.message || '操作未完成。'; toast(message, true); throw Object.assign(new Error(message), {handled: true, code: r?.error?.code ?? null, details: r?.error?.details ?? null}); }
  if (okMessage) toast(typeof okMessage === 'function' ? okMessage(r.data) : okMessage);
  return r.data;
}
const swallow = e => { if (!e?.handled) toast(e.message, true); };

/* ---------- 无边框窗口控制 ---------- */
function syncMaxButton(maximized) {
  const btn = q('#win-max'); if (!btn) return;
  const on = !!maximized;
  btn.dataset.state = on ? 'maximized' : 'restored';
  btn.setAttribute('aria-label', on ? '还原' : '最大化');
  btn.title = on ? '还原' : '最大化';
  const icon = btn.querySelector('.win-max-icon');
  if (icon) icon.textContent = on ? '❐' : '▢';
}
q('#win-min')?.addEventListener('click', () => { desk.windowMinimize?.().catch?.(swallow); });
q('#win-max')?.addEventListener('click', async () => {
  try {
    const r = await desk.windowMaximize?.();
    if (r && typeof r.maximized === 'boolean') syncMaxButton(r.maximized);
    else if (r?.ok && typeof r.maximized === 'boolean') syncMaxButton(r.maximized);
  } catch (e) { swallow(e); }
});
q('#win-close')?.addEventListener('click', () => { desk.windowClose?.().catch?.(swallow); });
try {
  desk.windowIsMaximized?.().then(r => { if (r?.ok) syncMaxButton(r.maximized); }).catch(() => {});
  desk.onWindowState?.(state => syncMaxButton(state?.maximized));
} catch { /* 预加载不可用时忽略（静态预览） */ }

// 原生 ComfyUI 视图是窗口层级之上的视图：离开创作页或打开弹窗时必须隐藏（E10）。
function createOverlayOpen() { return page !== 'create' || startOpen || modalCount > 0; }
function syncOverlay() { desk.setOverlay(createOverlayOpen()); if (typeof reportBounds === 'function') reportBounds(); }
function showPage(next, {settingsSection} = {}) {
  page = next;
  for (const p of qa('.page')) p.hidden = p.id !== `page-${next}`;
  for (const b of qa('#nav .nav')) {
    const selected = b.dataset.page === next;
    b.classList.toggle('active', selected);
    if (selected) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  syncOverlay();
  document.dispatchEvent(new Event('yingzuo-page'));
  if (next === 'home') refreshHome();
  if (next === 'services') refreshServices();
  if (next === 'settings') {
    loadSettings().then(() => {
      if (page === 'settings' && settingsSection === 'video') q('[data-video-settings]')?.scrollIntoView({block: 'start'});
    });
  }
}
q('#nav').addEventListener('click', e => { const b = e.target.closest('[data-page]'); if (b) showPage(b.dataset.page); });
q('#preview').addEventListener('click', () => { closeStart(); showPage('create'); });
q('#templates').addEventListener('click', e => { if (e.target.closest('[data-template]')) { closeStart(); showPage('create'); } });

/* ---------- 服务卡片 ---------- */
// 只替换内容变化的区域，保留相邻卡片的焦点、选区和操作状态。
const rendered = new WeakMap(), busyServices = new Set();
let lastStatus = null, statusSequence = 0, infoRequest = null;
function renderHtml(selector, html) {
  const el = q(selector);
  if (rendered.get(el) === html) return;
  rendered.set(el, html);
  el.hidden = !html;
  el.innerHTML = html;
  if (busyServices.size) for (const b of el.querySelectorAll('[data-svc]')) b.disabled = busyServices.has(b.dataset.svc);
}
function setServiceBusy(op, busy) {
  if (busy) busyServices.add(op); else busyServices.delete(op);
  for (const b of qa('[data-svc]')) if (b.dataset.svc === op) b.disabled = busy;
}
const badge = (text, kind) => `<span class="badge ${kind}">${esc(text)}</span>`;
function comfyCard(c, detailed) {
  if (!c) return '';
  const kind = c.summary === 'ready' ? 'ok' : ['degraded', 'port-occupied', 'unknown'].includes(c.summary) ? 'warn' : 'bad';
  const label = {ready: '已就绪', degraded: 'WebSocket 异常', offline: '未运行', unknown: '状态未确认', 'port-occupied': '端口被占用', 'config-error': '配置错误'}[c.summary] || c.summary;
  const rows = [
    ['地址', c.url], ['端口', c.port ? (c.port.reachable ? '可连接' : c.port.error) : '—'],
    ['身份', c.identity ? (c.identity.ok ? `ComfyUI ${c.identity.comfyuiVersion ?? '版本未知'}` : c.identity.error) : '—'],
    ['WebSocket', c.websocket ? (c.websocket.ok ? '握手成功' : c.websocket.error) : '—'],
    ['编辑器', current.connected ? '已载入' : '未载入'],
    ['归属', c.ownership === 'owned' ? '本应用启动（退出时停止）' : c.ownership === 'external' ? '外部服务（退出时保持运行）' : '—'],
  ];
  if (detailed && c.identity?.devices) rows.push(['设备', c.identity.devices.map(d => `${d.name}`).join('；')]);
  if (c.error) rows.push(['错误', c.error]);
  const running = c.summary === 'ready' || c.summary === 'degraded';
  if (!detailed) return `<h3>${icon('workflow')}ComfyUI 服务 ${badge(label, kind)}</h3><div class="actions">
    ${c.summary === 'offline' ? '<button data-svc="startComfy">启动 ComfyUI</button>' : ''}
    ${running ? '<button data-svc="connect">连接编辑器</button><button data-svc="freeComfyMemory">释放显存</button>' : ''}
    ${c.ownership === 'owned' ? '<button data-svc="stopComfy" title="停止映作启动的 ComfyUI">停止</button>' : ''}
    ${!running && c.summary !== 'offline' ? '<button data-jump="services">查看详情</button>' : ''}</div>`;
  return `<h3>ComfyUI ${badge(label, kind)}</h3><dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl><div class="actions">
    ${c.summary === 'offline' ? '<button data-svc="startComfy">启动 ComfyUI</button>' : ''}
    ${running ? '<button data-svc="connect">连接编辑器</button>' : ''}
    ${running ? '<button data-svc="freeComfyMemory">释放显存</button>' : ''}
    ${c.ownership === 'owned' ? '<button data-svc="stopComfy">停止（本应用启动的实例）</button>' : ''}</div>`;
}
function lmCard(l, detailed = false) {
  if (!l) return '';
  const kind = l.summary === 'api-ready' ? 'ok' : l.summary === 'app-only' ? 'warn' : 'bad';
  const label = {'api-ready': 'API 已就绪', 'app-only': '已安装，API 未启动', offline: '未运行', 'config-error': '配置错误'}[l.summary] || l.summary;
  if (!detailed) return `<h3>${icon('sparkles')}LM Studio ${badge(label, kind)}</h3><div class="actions">
    ${!l.api?.ok && l.app?.ok ? '<button data-svc="startLmServer">启动 API</button>' : ''}
    ${l.serverOwnership === 'owned' ? '<button data-svc="stopLmServer">停止 API</button>' : ''}
    ${!l.app?.ok ? '<button data-jump="settings">设置</button>' : ''}</div>`;
  const loaded = Array.isArray(l.loaded) ? (l.loaded.length ? l.loaded.map(m => `${m.identifier}${m.owned ? '（本应用）' : ''}`).join('；') : '无') : l.loaded?.error ?? 'API 未就绪';
  const cliLabel = l.app?.version ? `已找到（${l.app.version}）` : '已找到';
  const rows = [['应用 / CLI', l.app?.ok ? cliLabel : l.app?.error], ['API', l.api?.ok ? `${l.url} 可用` : l.api?.error], ['可用模型', l.models ? `${l.models.length} 个` : '—'], ['Gemma', l.gemma?.found ? l.gemma.id : l.gemma?.reason], ['已加载实例', loaded], ['服务归属', l.serverOwnership === 'owned' ? '本应用启动' : l.serverOwnership === 'external' ? '外部' : '—']];
  return `<h3>LM Studio ${badge(label, kind)}</h3><dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl><div class="actions">
    ${!l.api?.ok && l.app?.ok ? '<button data-svc="startLmServer">启动 API 服务</button>' : ''}
    ${!l.app?.ok ? '<span class="muted">未找到 lms CLI：请手动打开 LM Studio 并在 Developer 页面启动 Server，或在设置中填写 CLI 路径。</span>' : ''}
    ${l.serverOwnership === 'owned' ? '<button data-svc="stopLmServer">停止 API 服务</button>' : ''}</div><p class="muted">显存由润色节点的 release_vram 选项释放，只影响本次调用加载的实例；映作不会卸载你的其他聊天模型。</p>`;
}
function renderServices(s, sequence = s.sequence) {
  // WebUI 轮询的事件可能晚于更新的请求结果。
  if (sequence != null && sequence < statusSequence) return lastStatus;
  statusSequence = sequence ?? statusSequence;
  lastStatus = s;
  const lm = lmCard(s.lmstudio);
  renderHtml('#home-comfy', comfyCard(s.comfy));
  renderHtml('#home-lm', lm);
  if (page === 'services') {
    renderHtml('#detail-comfy', comfyCard(s.comfy, true));
    renderHtml('#detail-lm', lmCard(s.lmstudio, true));
  }
  return s;
}
function refreshStatus() {
  if (!statusRequest) statusRequest = call(yz.services.status()).then(renderServices).catch(swallow).finally(() => { statusRequest = null; });
  return statusRequest;
}
async function refreshAfterStop() {
  if (statusRequest) await statusRequest;
  const status = await refreshStatus();
  if (status?.comfy?.summary === 'unknown') setTimeout(refreshStatus, 1000);
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-svc]'); if (!b) return;
  const op = b.dataset.svc;
  if (busyServices.has(op)) return;
  setServiceBusy(op, true);
  let stopped = false;
  try {
    if (op === 'connect') { await run(() => desk.connect(), '真实 ComfyUI 已连接。'); showPage('create'); return; }
    if (op === 'stopComfy' && !(await confirmModal('停止 ComfyUI', '只会停止由映作启动且已重新核实的实例。未保存的画布会先保存。'))) return;
    const label = {startComfy: '正在启动 ComfyUI，等待真实就绪…', freeComfyMemory: '正在释放显存…', startLmServer: '正在启动 LM Studio API…'}[op];
    if (label) toast(label);
    if (op === 'freeComfyMemory') {
      // RV06：外部实例需明确确认（会卸载其他程序加载的模型）
      const r = await yz.services.freeComfyMemory();
      if (r?.ok) { toast('已请求释放显存。'); return; }
      if (!r?.error?.details?.needsConfirm) { toast(r?.error?.message || '操作未完成。', true); return; }
      if (!(await confirmModal('释放外部 ComfyUI 的显存', '这是外部启动的 ComfyUI。释放显存会卸载它为其他程序加载的模型。后端没有任务时才会执行。确定继续？'))) return;
      await call(yz.services.freeComfyMemory({confirmExternal: true}), '已请求释放显存。'); return;
    }
    await call(yz.services[op](), {startComfy: d => d.started ? 'ComfyUI 已启动并就绪。' : '已有 ComfyUI 服务在运行，直接使用。', stopComfy: '已停止本应用启动的 ComfyUI。', freeComfyMemory: '已请求释放显存。', startLmServer: d => d.started ? 'LM Studio API 已启动。' : 'LM Studio API 原本就在运行。', stopLmServer: '已停止 LM Studio API。'}[op]);
    stopped = op === 'stopComfy';
  } catch (err) { swallow(err); }
  finally { setServiceBusy(op, false); if (stopped) refreshAfterStop(); else refreshStatus(); }
});

/* ---------- 首页 ---------- */
new MutationObserver(() => { if (page === 'home') renderRecentTabs(); }).observe(q('#templates'), {childList: true});
function renderRecentTabs() {
  const tabs = current.tabs || [];
  const quick = [...q('#templates').querySelectorAll('[data-template]:not(:disabled)')].slice(0, 3);
  q('#draft-heading').textContent = tabs.length ? '最近工作流' : '从模板开始';
  const rows = tabs.length ? tabs.map(t => {
    const mode = t.mode === 'parameters' ? '表单' : t.mode === 'app' ? 'App Mode' : '节点';
    return `<button data-open-tab="${esc(t.id)}" title="${esc(t.title)}">${icon('workflow')}<span>${esc(t.title)}</span><small>${mode} · 版本 ${esc(t.revision ?? 0)}</small>${icon('chevron')}</button>`;
  }) : quick.map(t => `<button data-open-preset="${esc(t.dataset.template)}">${icon('templates')}<span>${esc(t.textContent)}</span><small>内置模板</small>${icon('chevron')}</button>`);
  renderHtml('#recent-tabs', rows.join('') || '<button data-jump="templates">浏览模板库</button>');
}
document.addEventListener('yingzuo-editor-state', () => {
  q('#connection').dataset.live = String(!!current.connected && current.transportConnected !== false);
  q('#connection').title = '这里显示节点编辑器的连接状态。绘图服务的运行状态可在工作台查看。';
  if (page === 'home') renderRecentTabs();
  if (lastStatus && (page === 'home' || page === 'services')) renderServices(lastStatus);
});
async function refreshHome() {
  refreshStatus();
  renderRecentTabs();
  if (infoRequest) return;
  try {
    infoRequest = call(yz.maintenance.info());
    const info = await infoRequest;
    lastSequence ??= info.sequence;
    const disk = info.disk.map(d => `<div class="disk-space"><span title="${esc(d.path)}">${esc(d.path)}</span><small>${esc(d.freeBytes != null ? '可用 ' + (d.freeBytes / 2 ** 30).toFixed(1) + ' GB' : d.error)}</small></div>`).join('');
    const mig = info.migration ? {imported: '已从旧 .local 导入（源文件保留）', 'already-imported': '旧数据此前已导入', 'nothing-to-import': '无旧数据', failed: `旧数据导入失败：${info.migration.error}`}[info.migration.status] : '—';
    renderHtml('#data-info', `<div class="row">${icon('drive')}<div><strong>数据目录</strong><small title="${esc(info.dataRoot.root)}">${esc(info.dataRoot.root)}</small></div><button class="icon-only" data-open-loc="data" title="打开数据目录" aria-label="打开数据目录">${icon('folder')}</button></div>
      <details><summary>磁盘与迁移信息 ${icon('down')}</summary>${disk}<p>${esc(info.dataRoot.mode)} · ${esc(mig)}</p></details>`);
  } catch (e) { swallow(e); } finally { infoRequest = null; }
}
q('#home-refresh').addEventListener('click', refreshHome);
document.addEventListener('click', e => {
  const jump = e.target.closest('[data-jump]');
  if (jump) { q(`#nav [data-page="${jump.dataset.jump}"]`)?.click(); return; }
  const preset = e.target.closest('[data-open-preset]');
  if (preset) { q(`#templates [data-template="${CSS.escape(preset.dataset.openPreset)}"]`)?.click(); return; }
  const t = e.target.closest('[data-open-tab]'); if (t) { closeStart(); showPage('create'); run(() => desk.activateTab(t.dataset.openTab), '工作副本已切换。'); }
  const l = e.target.closest('[data-open-loc]'); if (l) call(yz.maintenance.openLocation(l.dataset.openLoc)).catch(swallow);
});
q('.entry-row').addEventListener('click', async e => {
  const b = e.target.closest('[data-entry]'); if (!b) return;
  if (['video', 'templates'].includes(b.dataset.entry)) return showPage(b.dataset.entry);
  closeStart();
  showPage('create');
  if (b.dataset.entry === 'start') { openStart(); return; }
  if (b.dataset.entry === 'import') { q('#import').click(); return; }
  const mode = b.dataset.entry;
  const templateId = settings?.config?.defaults?.templateId || 'text';
  const tab = current.tabs.find(t => t.id === current.activeId);
  await run(async () => { await requireConnection(); if (!tab) await accept(await desk.openTemplate(templateId)); return desk.setMode(mode); }, mode === 'graph' ? '已切到节点画布。' : '已切到参数表单。');
});

/* ---------- 起始页（E04） ---------- */
function openStart() { startOpen = true; q('#start').hidden = false; q('#start-templates').innerHTML = q('#templates').innerHTML; syncOverlay(); }
function closeStart() { startOpen = false; q('#start').hidden = true; syncOverlay(); }
q('#new-tab').addEventListener('click', openStart);
q('#start-close').addEventListener('click', closeStart);
const afterImport = r => { if (r?.importInfo?.notes?.length) toast(r.importInfo.notes.join(' ')); return r; };
async function importText(text, name) { closeStart(); const r = await run(() => openDraft(() => desk.importText(text, name)).then(afterImport), '已导入工作流。'); if (!r) openStart(); }
q('#start-file').addEventListener('click', async () => { closeStart(); const r = await run(() => openDraft(() => desk.importWorkflow()).then(afterImport), '已导入工作流。'); if (!r || r.cancelled) openStart(); });
q('#start-blank').addEventListener('click', () => { closeStart(); run(() => openDraft(() => desk.newBlank()), '已创建空白画布。'); });
q('#paste-import').addEventListener('click', () => { const text = q('#paste').value; if (!text.trim()) { toast('请先粘贴 JSON。', true); return; } importText(text, '粘贴的工作流'); });
q('#start-templates').addEventListener('click', e => { const b = e.target.closest('[data-template]'); if (b) { closeStart(); run(() => openDraft(() => desk.openTemplate(b.dataset.template)), '已打开模板工作副本。'); } });
const dz = q('#dropzone');
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', async e => {
  e.preventDefault(); dz.classList.remove('over');
  const file = e.dataTransfer?.files?.[0]; if (!file) return;
  if (file.size > 8 * 1024 * 1024) { toast('工作流超过 8 MB。', true); return; }
  importText(await file.text(), file.name);
});
// 窗口其他位置的拖放不导航页面
window.addEventListener('dragover', e => e.preventDefault()); window.addEventListener('drop', e => e.preventDefault());

/* ---------- 弹窗（重命名、确认） ---------- */
function modal(html, onReady) {
  return new Promise(resolve => {
    modalCount++; syncOverlay();
    const back = document.createElement('div'); back.className = 'modal-back'; back.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
    document.body.append(back);
    const done = v => { if (!back.isConnected) return; back.remove(); modalCount--; syncOverlay(); resolve(v); };
    onReady(back, done);
  });
}
const confirmModal = (title, text) => modal(`<h3>${esc(title)}</h3><p>${esc(text)}</p><div class="actions"><button data-x="no">返回</button><button data-x="yes" class="primary">继续</button></div>`, (b, done) => b.addEventListener('click', e => { const x = e.target.closest('[data-x]'); if (x) done(x.dataset.x === 'yes'); }));
q('#rename').addEventListener('click', async () => {
  const tab = current.tabs.find(t => t.id === current.activeId); if (!tab) return;
  const title = await modal(`<h3>重命名工作副本</h3><input id="rename-input" maxlength="80" value="${esc(tab.title)}"><div class="actions"><button data-x="no">取消</button><button data-x="yes" class="primary">保存</button></div>`, (b, done) => {
    const input = b.querySelector('input'); input.focus(); input.select();
    input.addEventListener('keydown', e => { if (e.key === 'Enter') done(input.value); if (e.key === 'Escape') done(null); });
    b.addEventListener('click', e => { const x = e.target.closest('[data-x]'); if (x) done(x.dataset.x === 'yes' ? input.value : null); });
  });
  if (title && title.trim()) run(() => desk.renameTab(tab.id, title.trim()), '已重命名。', false);
});

/* ---------- 服务与日志 ---------- */
async function refreshServices() {
  if (lastStatus) renderServices(lastStatus);
  refreshStatus();
  try {
    const logs = await call(yz.services.logs());
    q('#comfy-log').textContent = logs.comfy.map(f => `# ${f.file}\n${f.lines.join('\n') || '（空）'}`).join('\n\n');
    q('#app-log').textContent = logs.app.join('\n') || '（空）';
  } catch (e) { swallow(e); }
}
q('#logs-refresh').addEventListener('click', refreshServices);
q('#open-logs').addEventListener('click', () => call(yz.maintenance.openLocation('logs')).catch(swallow));
q('#export-diag').addEventListener('click', () => call(yz.maintenance.exportDiagnostics(), d => d.cancelled ? '已取消。' : `诊断信息已导出：${d.path}`).catch(swallow));

/* ---------- 设置（S01/S08） ---------- */
const FIELDS = [
  ['外观', [['ui.theme', '界面主题', 'theme', '选择「跟随系统」时，明暗模式随系统自动切换。'], ['ui.skin', '界面皮肤', 'skin', '两种皮肤都支持深色和浅色。']]],
  ['ComfyUI', [['comfy.root', '安装目录', 'path'], ['comfy.python', 'Python', 'file', '按需启动用；通常是 .venv\\Scripts\\python.exe'], ['comfy.url', '地址', 'text', '仅本机 http 地址'], ['comfy.extraArgs', '附加启动参数', 'list', '每项以空格分隔；--listen/--port 由地址决定'], ['comfy.startTimeoutSec', '启动超时（秒）', 'int'], ['comfy.workflowsDir', '工作流目录', 'path', '留空 = <安装目录>\\user\\default\\workflows'], ['comfy.outputDir', '输出目录', 'path', '留空 = <安装目录>\\output'], ['comfy.inputDir', '输入目录', 'path', '留空 = <安装目录>\\input']]],
  ['LM Studio / Gemma', [['lmstudio.url', 'API 地址', 'text'], ['lmstudio.cli', 'lms CLI', 'file'], ['gemma.patchFile', 'Gemma 本地补丁', 'file', '仅登记位置，更新插件时据此保留补丁']]],
  ['本地 AI 接口（MCP）', [
    ['mcp.enabled', '允许本机 AI 调用映作', 'bool', '保存设置后生效。连接的 AI 可以查看工作流、提交任务并查询结果。'],
    ['mcp.port', '服务端口', 'port'],
    [null, null, 'mcpStatus'],
    [null, 'FreeVideo', 'subheading'],
    ['freevideo.root', 'FreeVideo 安装目录', 'path', '选择包含 agent 文件夹的可信安装根目录，留空关闭视频接入。启用 MCP 后，图片和视频共用同一接口。'],
    ['freevideo.autoStart', '按需启动 FreeVideo', 'bool', '在桌面提交视频或 AI 视频任务排到队首时，允许映作在后台启动所选目录中的 FreeVideo。只查看工作流不会启动。'],
  ]],
  ['目录', [['paths.templates', '模板', 'fixed', '模板固定保存在数据目录的 templates 下（仓库、缩略图、导入导出与备份都使用此位置）；暂不支持改到其他目录'], ['paths.favorites', '收藏', 'path'], ['paths.downloads', '下载', 'path'], ['paths.backups', '备份', 'path']]],
  ['行为', [['tray.closeToTray', '关闭窗口时缩到托盘', 'bool'], ['downloads.concurrency', '下载并发', 'int'], ['queue.maxBatch', '批量上限', 'int'], ['defaults.templateId', '默认模板', 'select:text,edit,gemma-text,gemma-edit,prompt'], ['updates.checkFrequency', '更新检查', 'select:manual,daily,weekly'], ['updates.channel', '更新渠道', 'select:stable,beta']]],
];
const getPath = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);

// 目录从实际分组读取，跳转不会重建表单或丢掉尚未保存的值。
const settingsIndex = q('#settings-index');
const settingsPage = q('#page-settings');
let sections = [], activeSection = -1;
function syncSection() {
  if (page !== 'settings' || !sections.length) return;
  const threshold = settingsPage.querySelector('.page-head').getBoundingClientRect().bottom + 34;
  let next = 0;
  for (let i = 1; i < sections.length; i++) {
    if (sections[i].getBoundingClientRect().top > threshold) break;
    next = i;
  }
  if (settingsPage.scrollTop + settingsPage.clientHeight >= settingsPage.scrollHeight - 1) {
    const focused = sections.findIndex(section => section.contains(document.activeElement));
    next = focused >= next ? focused : sections.length - 1;
  }
  if (activeSection === next) return;
  settingsIndex.children[activeSection]?.removeAttribute('aria-current');
  settingsIndex.children[next].setAttribute('aria-current', 'location');
  activeSection = next;
}
function indexSettings() {
  sections = qa('#settings-form fieldset, #settings-form .settings-subheading, #credential-title, #migration-title');
  const labels = sections.map(el => (el.querySelector('legend') || el).textContent);
  settingsIndex.innerHTML = labels.map((name, i) => `<button data-section="${i}">${esc(name)}</button>`).join('');
  activeSection = -1;
  syncSection();
}
settingsIndex.addEventListener('click', e => {
  const section = sections[e.target.closest('[data-section]')?.dataset.section];
  if (!section) return;
  section.tabIndex = -1;
  section.focus({preventScroll:true});
  section.scrollIntoView({block:'start'});
  syncSection();
});
settingsPage.addEventListener('scroll', syncSection, {passive:true});

let themeMedia = null;
function resolvedTheme(theme) {
  if (theme === 'light') return 'light';
  if (theme === 'system') {
    try { return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }
    catch { return 'dark'; }
  }
  return 'dark';
}
function applyTheme(theme) {
  const mode = theme === 'light' || theme === 'system' || theme === 'dark' ? theme : 'dark';
  document.documentElement.dataset.theme = resolvedTheme(mode);
  if (themeMedia) { try { themeMedia.removeEventListener('change', onSystemTheme); } catch { /* 旧引擎 */ try { themeMedia.removeListener(onSystemTheme); } catch { /* ignore */ } } themeMedia = null; }
  if (mode === 'system') {
    try {
      themeMedia = matchMedia('(prefers-color-scheme: dark)');
      if (themeMedia.addEventListener) themeMedia.addEventListener('change', onSystemTheme);
      else if (themeMedia.addListener) themeMedia.addListener(onSystemTheme);
    } catch { /* ignore */ }
  }
}
function onSystemTheme() {
  const pref = displaySettingsConfig()?.ui?.theme;
  if (pref === 'system') document.documentElement.dataset.theme = resolvedTheme('system');
}
function applySkin(skin) {
  const s = skin === 'nasa-punk' ? 'nasa-punk' : 'default';
  if (s === 'default') delete document.documentElement.dataset.skin;
  else document.documentElement.dataset.skin = s;
}
function applyAppearance(cfg) {
  applyTheme(cfg?.ui?.theme);
  applySkin(cfg?.ui?.skin);
}
async function loadSettings() {
  try { await queueSettingsOperation(async () => { settings = await call(yz.settings.get()); applyAppearance(displaySettingsConfig()); renderSettings(); }); } catch (e) { swallow(e); }
}
function renderSettings() {
  // A late read/save can replace the visible form while the user is typing.
  // Draft values alone do not preserve focus or a pending selection replacement.
  const active = document.activeElement;
  const focusedField = page === 'settings' && !modalCount && active?.matches('#settings-form [data-key]')
    ? {key: active.dataset.key, start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection, scrollLeft: active.scrollLeft}
    : null;
  const c = displaySettingsConfig();
  q('#settings-issues').innerHTML = (settings.loadError ? `<div class="issue error">配置文件读取失败，已用默认值启动（原文件已另存）：${esc(settings.loadError)}</div>` : '') + settings.issues.map(i => `<div class="issue ${i.severity}">${esc(i.field)}：${esc(i.message)}</div>`).join('');
  q('#settings-form').innerHTML = FIELDS.map(([legend, items]) => `<fieldset><legend>${esc(legend)}</legend>${items.map(([key, label, type, hint]) => {
    if (type === 'subheading') return `<h3 class="settings-subheading" data-video-settings>${esc(label)}</h3>`;
    if (type === 'mcpStatus') return '<div id="mcp-connection"><p role="status" class="muted" data-mcp-state>正在读取服务状态…</p><div class="actions"><button type="button" data-mcp-copy disabled>复制客户端配置</button><button type="button" data-mcp-rotate disabled>更换连接密钥…</button></div></div>';
    const v = getPath(c, key); let input;
    if (type === 'theme') {
      const cur = v === 'light' || v === 'system' ? v : 'dark';
      const card = (id, cls, labelText) => `<button type="button" class="theme-option ${cls} ${cur === id ? 'active' : ''}" data-theme-set="${id}" aria-pressed="${cur === id}"><span class="theme-swatch" aria-hidden="true"><span></span><span></span><span></span></span><small>${labelText}</small></button>`;
      input = `<div class="theme-options" role="radiogroup" aria-label="${esc(label)}">${card('dark', '', '深色')}${card('light', 'theme-option-light', '浅色')}${card('system', 'theme-option-system', '跟随系统')}</div><input type="hidden" data-key="${key}" data-type="text" value="${cur}">`;
      return `<div class="setting setting-theme"><span>${esc(label)}</span>${input}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
    }
    if (type === 'skin') {
      const cur = v === 'nasa-punk' ? 'nasa-punk' : 'default';
      const card = (id, cls, labelText) => `<button type="button" class="theme-option ${cls} ${cur === id ? 'active' : ''}" data-skin-set="${id}" aria-pressed="${cur === id}"><span class="theme-swatch" aria-hidden="true"><span></span><span></span><span></span></span><small>${labelText}</small></button>`;
      input = `<div class="theme-options" role="radiogroup" aria-label="${esc(label)}">${card('default', 'skin-option-default', '默认')}${card('nasa-punk', 'skin-option-nasa', 'NASA朋克')}</div><input type="hidden" data-key="${key}" data-type="text" value="${cur}">`;
      return `<div class="setting setting-theme setting-skin"><span>${esc(label)}</span>${input}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
    }
    if (type === 'fixed') { // RV09：模板目录固定，不提供输入框，避免保存一个实际不生效的目录
      const loc = settings.locations?.templates ?? '';
      return `<div class="setting"><span>${esc(label)}</span><span class="muted">${esc(loc || '数据目录\\templates')}</span>${loc ? '<button type="button" data-open-loc="templates">打开</button>' : '<span></span>'}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
    }
    if (type === 'bool') input = `<input type="checkbox" data-key="${key}" data-type="bool" ${v ? 'checked' : ''}>`;
    else if (type === 'port') input = `<input type="number" data-key="${key}" data-type="port" min="1" max="65535" step="1" required value="${esc(v)}">`;
    else if (type === 'int') input = `<input type="number" data-key="${key}" data-type="int" value="${esc(v)}">`;
    else if (type === 'list') input = `<input type="text" data-key="${key}" data-type="list" value="${esc((v || []).join(' '))}">`;
    else if (type.startsWith('select:')) input = `<select data-key="${key}" data-type="text">${type.slice(7).split(',').map(o => `<option ${o === v ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
    else input = `<input type="text" data-key="${key}" data-type="text" value="${esc(v)}">`;
    const pick = type === 'path' || type === 'file' ? `<button type="button" data-pick="${key}">选择…</button>` : '<span></span>';
    return `<label class="setting"><span>${esc(label)}</span>${input}${pick}${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</label>`;
  }).join('')}</fieldset>`).join('') + `<fieldset><legend>数据位置</legend>${Object.entries(settings.locations).map(([k, v]) => `<div class="setting"><span>${esc(k)}</span><span class="muted">${esc(v || '未配置')}</span>${v ? `<button type="button" data-open-loc="${k}">打开</button>` : '<span></span>'}</div>`).join('')}</fieldset>`;
  restoreDraft();
  renderCredentials();
  indexSettings();
  if (page === 'settings') refreshMcpStatus();
  // Only restore focus lost by this synchronous replacement. A late response
  // must never take focus from another page, dialog, or explicitly focused UI.
  if (focusedField && page === 'settings' && !modalCount && document.activeElement === document.body) {
    const replacement = qa('#settings-form [data-key]').find(el => el.dataset.key === focusedField.key);
    replacement?.focus({preventScroll: true});
    if (replacement && focusedField.start != null && focusedField.end != null) {
      replacement.setSelectionRange(focusedField.start, focusedField.end, focusedField.direction);
      replacement.scrollLeft = focusedField.scrollLeft;
    }
  }
}
/** RV13：凭据区单独渲染，不重建设置表单。 */
function renderCredentials() {
  const cred = settings.credentials;
  q('#credentials').innerHTML = cred.available ? ['huggingface', 'civitai'].map(n => `<div class="row"><span>${n === 'huggingface' ? 'Hugging Face 令牌' : 'Civitai API Key'}：${cred.configured[n] ? '已保存（系统加密）' : '未设置'}</span><span><input type="password" data-cred="${n}" placeholder="粘贴后保存" class="w220"> <button data-cred-save="${n}">保存</button> ${cred.configured[n] ? `<button data-cred-remove="${n}">删除</button>` : ''}</span></div>`).join('') : '<div class="issue error">系统加密存储不可用，为避免明文保存，映作不会保存在线来源凭据。公开资源仍可下载。</div>';
}
function showMcpStatus(panel, state) {
  const line = panel.querySelector('[data-mcp-state]');
  line.className = state.error ? 'err' : 'muted';
  line.textContent = state.error || (state.running ? `运行中 · ${state.url}` : state.enabled ? '服务尚未启动。' : '服务已关闭。');
  for (const button of panel.querySelectorAll('button')) button.disabled = !state.running;
}
async function refreshMcpStatus() {
  const panel = q('#mcp-connection');
  try {
    const result = await yz.mcp.status();
    if (panel.isConnected) showMcpStatus(panel, result?.ok ? result.data : {error: result?.error?.message || '读取 MCP 服务状态失败。'});
  } catch (e) {
    if (panel.isConnected) showMcpStatus(panel, {error: e.message});
  }
}
/* RR07：每次编辑有独立版本。响应只能确认其提交的版本，不清除等待期间产生的新输入。
 * 设置写入和读取串行执行，避免连续保存、外观与目录选择的完整配置响应乱序覆盖。 */
const settingsDraft = new Map();
let settingsEditRevision = 0, settingsOperationTail = Promise.resolve();
function queueSettingsOperation(operation) {
  const result = settingsOperationTail.then(operation);
  settingsOperationTail = result.catch(() => {});
  return result;
}
function setSettingsDraft(key, value) {
  const entry = {value, revision: ++settingsEditRevision};
  settingsDraft.set(key, entry);
  return entry;
}
function acknowledgeDraft(submitted) {
  for (const [key, entry] of submitted) {
    if (settingsDraft.get(key)?.revision === entry?.revision) settingsDraft.delete(key);
  }
}
function displaySettingsConfig() {
  const config = settings?.config;
  if (!config) return config;
  const ui = {...config.ui};
  for (const key of ['theme', 'skin']) {
    if (settingsDraft.has(`ui.${key}`)) ui[key] = settingsDraft.get(`ui.${key}`).value;
  }
  return {...config, ui};
}
const draftValue = el => (el.dataset.type === 'bool' ? el.checked : el.value);
function restoreDraft() {
  for (const el of qa('#settings-form [data-key]')) {
    if (!settingsDraft.has(el.dataset.key)) continue;
    const v = settingsDraft.get(el.dataset.key).value;
    if (el.dataset.type === 'bool') el.checked = !!v; else el.value = v;
    el.classList.add('dirty');
  }
}
q('#settings-form').addEventListener('input', e => { const el = e.target.closest('[data-key]'); if (el && el.type !== 'hidden') { setSettingsDraft(el.dataset.key, draftValue(el)); el.classList.add('dirty'); } });
q('#settings-form').addEventListener('change', e => { const el = e.target.closest('[data-key]'); if (el && el.type !== 'hidden') { setSettingsDraft(el.dataset.key, draftValue(el)); el.classList.add('dirty'); } });
/** RV13：外观选择只更新选中卡，不重建表单。 */
function syncAppearanceCards(cfg) {
  const theme = cfg?.ui?.theme === 'light' || cfg?.ui?.theme === 'system' ? cfg.ui.theme : 'dark';
  const skin = cfg?.ui?.skin === 'nasa-punk' ? 'nasa-punk' : 'default';
  for (const b of qa('#settings-form [data-theme-set]')) { const on = b.dataset.themeSet === theme; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); }
  for (const b of qa('#settings-form [data-skin-set]')) { const on = b.dataset.skinSet === skin; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); }
  const th = q('#settings-form [data-key="ui.theme"]'); if (th) th.value = theme;
  const sk = q('#settings-form [data-key="ui.skin"]'); if (sk) sk.value = skin;
}
/** 外观即时预览；保存失败只撤销该次外观操作，较新的外观选择和普通字段草稿继续保留。 */
async function saveAppearance(patch, msg) {
  const submitted = new Map(Object.entries(patch).map(([key, value]) => [`ui.${key}`, setSettingsDraft(`ui.${key}`, value)]));
  applyAppearance(displaySettingsConfig()); syncAppearanceCards(displaySettingsConfig());
  try {
    await queueSettingsOperation(async () => {
      try {
        const r = await call(yz.settings.update({ui: patch}), msg);
        settings = {...settings, ...r};
      } finally {
        acknowledgeDraft(submitted);
        applyAppearance(displaySettingsConfig()); syncAppearanceCards(displaySettingsConfig());
      }
    });
  } catch (err) {
    swallow(err);
  }
}
function collectPatch() {
  const patch = {};
  for (const el of qa('#settings-form [data-key]')) {
    // 旧快照可能缺少视频设置，未编辑时不要把空输入写回。
    if (el.dataset.key.startsWith('freevideo.') && !settingsDraft.has(el.dataset.key)) continue;
    const [g, k] = el.dataset.key.split('.'); const t = el.dataset.type;
    const value = t === 'bool' ? el.checked : t === 'port' ? el.valueAsNumber : t === 'int' ? Number.parseInt(el.value, 10) : t === 'list' ? el.value.split(/\s+/).filter(Boolean) : el.value.trim();
    (patch[g] ??= {})[k] = value;
  }
  return patch;
}
q('#settings-save').addEventListener('click', async () => {
  const patch = collectPatch(), submitted = new Map(settingsDraft);
  try {
    await queueSettingsOperation(async () => {
      const r = await call(yz.settings.update(patch), '设置已保存。');
      settings = {...settings, ...r}; acknowledgeDraft(submitted);
      applyAppearance(displaySettingsConfig()); renderSettings(); refreshStatus();
    });
  } catch (e) { swallow(e); }
});
q('#settings-reload').addEventListener('click', () => { settingsDraft.clear(); loadSettings(); }); // RV13：显式重新加载才丢弃草稿
q('#settings-form').addEventListener('click', async e => {
  const mcpAction = e.target.closest('[data-mcp-copy], [data-mcp-rotate]');
  if (mcpAction) {
    const rotate = mcpAction.hasAttribute('data-mcp-rotate');
    if (rotate && !await confirmModal('更换 MCP 连接密钥？', '旧配置会立即失效。更换后请重新复制配置到已连接的 AI 客户端。')) return;
    const panel = mcpAction.closest('#mcp-connection');
    for (const button of panel.querySelectorAll('button')) button.disabled = true;
    try {
      await queueSettingsOperation(async () => {
        if (rotate) {
          const status = await call(yz.mcp.rotateToken());
          if (status.running) toast('连接密钥已更换，请复制新配置。');
          else toast(status.error || 'MCP 服务尚未启动，请检查设置。', true);
        } else await call(yz.mcp.copyConfig(), '已复制含连接密钥的配置，可粘贴到客户端的 mcp.json。');
      });
    } catch (err) { swallow(err); }
    finally { if (panel.isConnected) await refreshMcpStatus(); }
    return;
  }
  const themeBtn = e.target.closest('[data-theme-set]');
  if (themeBtn) {
    const raw = themeBtn.dataset.themeSet;
    const theme = raw === 'light' || raw === 'system' ? raw : 'dark';
    return saveAppearance({theme}, theme === 'light' ? '已切换为浅色主题。' : theme === 'system' ? '已跟随系统外观。' : '已切换为深色主题。');
  }
  const skinBtn = e.target.closest('[data-skin-set]');
  if (skinBtn) {
    const skin = skinBtn.dataset.skinSet === 'nasa-punk' ? 'nasa-punk' : 'default';
    return saveAppearance({skin}, skin === 'nasa-punk' ? '已套用 NASA 朋克皮肤。' : '已恢复默认皮肤。');
  }
  const b = e.target.closest('[data-pick]'); if (!b) return;
  const key = b.dataset.pick, submitted = new Map([[key, settingsDraft.get(key)]]);
  try {
    await queueSettingsOperation(async () => {
      const r = await call(yz.settings.pickPath(key));
      if (!r.cancelled) { acknowledgeDraft(submitted); settings = {...settings, ...r}; applyAppearance(displaySettingsConfig()); renderSettings(); }
    });
  } catch (err) { swallow(err); }
});
q('#credentials').addEventListener('click', async e => {
  const s = e.target.closest('[data-cred-save]'), r = e.target.closest('[data-cred-remove]');
  try {
    if (s) { const input = q(`[data-cred="${s.dataset.credSave}"]`); settings.credentials = await call(yz.settings.setCredential(s.dataset.credSave, input.value), '凭据已加密保存。'); input.value = ''; renderCredentials(); }
    if (r) { settings.credentials = await call(yz.settings.removeCredential(r.dataset.credRemove), '凭据已删除。'); renderCredentials(); }
  } catch (err) { swallow(err); }
});
q('#import-alpha').addEventListener('click', () => call(yz.maintenance.importAlphaDrafts(), d => d.cancelled ? '已取消。' : `已导入 ${d.tabs} 个 A 测标签草稿${d.needReselect.length ? `；${d.needReselect.length} 个标签的参考图需要重新选择` : ''}。`).catch(swallow));

/* ---------- 事件：订阅后用首页快照补齐初始序号，防止迟到的快照回退游标 ---------- */
yz.events.subscribe(event => {
  if (event.sequence != null) {
    if (lastSequence != null && event.sequence <= lastSequence) return;
    if (lastSequence != null && event.sequence !== lastSequence + 1 && event.type !== 'services.status') refreshStatus();
    lastSequence = event.sequence;
  }
  if (event.type === 'services.status') renderServices(event.data, event.sequence);
  if (event.type === 'services.comfy' && event.data.phase === 'failed') toast(`ComfyUI 启动失败：${event.data.error}`, true);
});
window.yzShell = {toast, call, swallow, modal, esc, showPage, get page() { return page; }, get createOverlayOpen() { return createOverlayOpen(); }};
loadSettings();
showPage('home');
})();
