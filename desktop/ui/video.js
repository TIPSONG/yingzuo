'use strict';
(() => {
const yz = window.yingzuo, S = window.yzShell;
if (!yz?.video || !S) return;
const {esc, call, modal, swallow, toast, showPage} = S;
const q = sel => document.querySelector(sel);
const form = q('#clip-form'), prompt = q('#clip-prompt'), fields = q('#clip-inputs');
const runButton = q('#clip-run'), planButton = q('#clip-plan'), note = q('#clip-note');
const labels = {disabled: '未配置', offline: '未启动', starting: '启动中', ready: '就绪', busy: '运行中', error: '连接异常'};
const taskLabels = {queued: '已排队', paused: '已暂停', preparing: '准备中', submitting: '提交中', submitted: '已提交', running: '生成中',
  reconciling: '核对中', unknown: '待核对', failed: '失败', cancelled: '已取消', succeeded: '已完成'};
const controls = ['#home-video', '#detail-video', '#clip-service'];
const media = {first: null, last: null, refs: []};
let state, mode = 't2v', operating = false, submitting = false, canStart = false;
let statusSeq = 0, recentSeq = 0, recentTimer, statusTimer, pickBusy = false;
const enabledPages = new Set(['home', 'services', 'video']);
function hint(text = '预检会计算实际尺寸、时长和帧数，不会生成视频。', error = false) {
  note.textContent = text;
  note.dataset.error = String(error);
}
function buttons() {
  const configured = state?.configured && state.outputConfigured && Number.isSafeInteger(state.revision);
  const offline = state?.state === 'offline';
  const launch = offline && canStart;
  const auto = state?.autoStart && (offline || state?.state === 'starting');
  runButton.disabled = !!(operating || submitting || !configured || !(state?.ready || launch || auto));
  planButton.disabled = !!(operating || submitting || !configured || !(state?.ready || launch));
  runButton.textContent = submitting ? '处理中…' : launch && !auto ? '启动并生成' : '加入队列';
  fields.disabled = submitting;
  for (const b of form.querySelectorAll('[data-clip-mode]')) b.disabled = submitting;
}
function displayStatus(s) {
  state = s;
  const owned = s.ready && s.owned;
  const kind = s.ready ? 'ok' : s.state === 'error' ? 'bad' : 'warn';
  let detail = s.message;
  if (s.ready) detail = s.owned ? '由映作启动，退出时会尝试停止空闲服务。' : '由外部启动，映作将复用此服务。';
  if (s.state === 'offline') detail = s.autoStart ? '视频排到队首时自动启动，首次加载需要一些时间。'
    : canStart ? '可在这里启动，或在设置中开启按需启动。' : '请先在桌面上启动本机 FreeVideo。';
  if (s.configured && !s.outputConfigured) detail = '请先在设置中指定 ComfyUI 输出目录。';
  for (const sel of controls) {
    const el = q(sel), isPage = sel === '#clip-service';
    el.hidden = !isPage && !s.configured;
    if (el.hidden) continue;
    const html = `<h3>FreeVideo <span class="badge ${kind}">${esc(labels[s.state] ?? '未确认')}</span></h3>
      <p class="clip-help">${esc(detail)}</p><div class="clip-service-actions">
      ${!isPage ? '<button data-vop="create">视频创作</button>' : ''}
      ${s.state === 'offline' && canStart ? '<button data-vop="start">启动 FreeVideo</button>' : ''}
      ${owned && canStart ? `<button data-vop="stop" ${s.busy ? 'disabled' : ''}>停止服务</button>` : ''}
      ${isPage || !s.ready ? '<button data-vop="settings">视频设置</button>' : ''}</div>`;
    if (el.innerHTML !== html) el.innerHTML = html;
    if (operating) for (const b of el.querySelectorAll('[data-vop="start"],[data-vop="stop"]')) b.disabled = true;
  }
  buttons();
}
async function refresh() {
  const seq = ++statusSeq;
  try {
    canStart = typeof yz.supports !== 'function' || await yz.supports('video.start');
    const result = await yz.video.status();
    if (seq !== statusSeq || operating) return;
    if (result?.ok && result.data?.state) displayStatus(result.data);
    else if (S.page === 'video') displayStatus({state: 'error', message: result?.error?.message ?? '视频服务不可用。'});
  } catch (e) { if (S.page === 'video' && seq === statusSeq) swallow(e); }
}
async function operate(op) {
  if (operating) return;
  if (op === 'stop') {
    const yes = await modal('<h3>停止 FreeVideo？</h3><p>仅停止映作启动的空闲服务。下次可以重新启动。</p><div class="actions"><button data-no>返回</button><button data-yes class="primary">停止服务</button></div>',
      (dialog, done) => { dialog.querySelector('[data-yes]').onclick = () => done(true); dialog.querySelector('[data-no]').onclick = () => done(false); });
    if (!yes || operating) return;
  }
  operating = true;
  ++statusSeq;
  if (op === 'start') displayStatus({...state, ready: false, state: 'starting', message: '正在后台启动 FreeVideo，请稍候…'});
  else displayStatus({...state, ready: false, state: 'busy', message: '正在核对任务和服务归属…'});
  try { await call(op === 'start' ? yz.video.start() : yz.video.stop(), op === 'start' ? 'FreeVideo 已就绪。' : 'FreeVideo 已停止。'); }
  finally { operating = false; await refresh(); }
}
function scheduleRefresh() {
  clearTimeout(statusTimer);
  if (enabledPages.has(S.page)) statusTimer = setTimeout(refresh, 200);
}
const empty = '<div class="clip-empty"><svg viewBox="0 0 40 32" width="40" height="32" fill="none" stroke="currentColor" aria-hidden="true"><rect x="2" y="2" width="36" height="28" rx="5"/><path d="M16 10l10 6-10 6z" fill="currentColor"/><path d="M7 2v28M33 2v28" stroke-dasharray="3 4"/></svg>还没有视频<br>提交后可以在这里查看进度和成片。</div>';
function recent(delay = 100) {
  clearTimeout(recentTimer);
  if (S.page !== 'video') return;
  const seq = ++recentSeq;
  recentTimer = setTimeout(async () => {
    try {
      const tasks = await call(yz.video.recent());
      if (S.page !== 'video' || seq !== recentSeq || !Array.isArray(tasks)) return;
      const rows = tasks.map(t => {
        const percent = t.state === 'running' && t.progress?.max > 0 ? Math.min(100, Math.max(0, Math.round(t.progress.value * 100 / t.progress.max))) : null;
        const details = [taskLabels[t.state], percent == null ? '' : percent + '%', t.width && t.height ? `${t.width}×${t.height}` : '', t.seconds ? `${Number(t.seconds.toFixed(2))} 秒` : ''].filter(Boolean);
        return `<div class="clip-item"><div><strong>#${esc(t.seq)} · ${esc(t.title?.replace(/^FreeVideo · /, '') || '视频')}</strong><small>${esc(details.join(' · '))}</small>
          ${percent !== null ? `<progress max="100" value="${percent}" aria-label="生成进度"></progress>` : ''}
          ${t.error ? `<small class="err">${esc(t.error)}</small>` : ''}</div>
          ${t.assetId ? `<button data-clip-result="${esc(t.assetId)}">查看成片</button>` : '<button data-vop="queue">查看队列</button>'}</div>`;
      }).join('') || empty;
      const list = q('#clip-list');
      if (rows !== list.innerHTML) {
        const focused = list.contains(document.activeElement) && document.activeElement.dataset.clipResult;
        list.innerHTML = rows;
        if (focused) [...list.querySelectorAll('[data-clip-result]')].find(b => b.dataset.clipResult === focused)?.focus({preventScroll: true});
      }
      if (tasks.some(t => ['queued','submitting','preparing','submitted','running','reconciling'].includes(t.state) ||
          (t.state === 'succeeded' && !t.assetId && Date.now() - Date.parse(t.finishedAt) < 60000))) recent(2500);
    } catch (e) { if (seq === recentSeq) swallow(e); }
  }, delay);
}
async function picture(el, id) {
  const r = await (id.startsWith('ref:') ? yz.video.referenceThumbnail(id) : yz.assets.thumbnail(id, {size: 256}));
  if (el.isConnected && r?.ok && r.data?.dataUrl) {
    const img = document.createElement('img'); img.src = r.data.dataUrl; img.alt = ''; el.replaceChildren(img);
  }
}
function slot(key, title, asset) {
  const label = asset ? '更换' + title + ' · ' + asset.name : '选择' + title;
  return `<div class="clip-slot"><button type="button" class="clip-add" data-pick-clip="${key}" title="${esc(label)}" aria-label="${esc(label)}">
    ${asset ? `<span data-clip-thumb="${esc(asset.id)}">${esc(title)}</span><span class="clip-chip">${esc(title)}</span>` : `<b>＋</b>${esc(title)}`}</button>
    ${asset ? `<button class="clip-remove" type="button" data-remove-clip="${key}" aria-label="移除${esc(title)}">×</button>` : ''}</div>`;
}
function renderMedia() {
  q('#clip-frames').innerHTML = slot('first', '首帧', media.first) + slot('last', '尾帧', media.last);
  q('#clip-refs').innerHTML = media.refs.map((a, i) => slot(i, '参考 ' + (i + 1), a)).join('') +
    (media.refs.length < 32 ? `<button type="button" data-pick-clip="refs">＋ 参考图（${media.refs.length}/32）</button>` : '');
  for (const el of form.querySelectorAll('[data-clip-thumb]')) picture(el, el.dataset.clipThumb).catch(swallow);
}
function setMode(value) {
  mode = value;
  for (const b of form.querySelectorAll('[data-clip-mode]')) b.setAttribute('aria-pressed', String(b.dataset.clipMode === value));
  q('#clip-media').hidden = mode !== 'i2v';
  if (mode === 'i2v') renderMedia();
  hint();
}
async function pickImage() {
  const picked = await modal(`<div class="clip-choice"><h3>选择图片</h3><div class="actions"><button data-local class="primary">从本机选择…</button>
    <small>或从已生成的作品中选择</small></div><input type="search" placeholder="搜索图片名称或提示词" aria-label="搜索图片">
    <div class="clip-grid"></div><div class="actions"><button data-prev>上一页</button><button data-next>下一页</button><button data-close>取消</button></div></div>`,
    (back, done) => {
      const el = s => back.querySelector(s), search = el('input'), grid = el('.clip-grid');
      let offset = 0, request = 0, timer;
      const load = async start => {
        if (!back.isConnected) return;
        const seq = ++request;
        try {
          const result = await call(yz.assets.list({kind: 'image', rootId: 'output', generatedOnly: true, limit: 8, offset: start, query: search.value}));
          if (!back.isConnected || seq !== request) return;
          offset = start;
          grid.innerHTML = result.items.map((a, i) => `<button data-slot="${i}" title="${esc(a.name)}"><span></span><small>${esc(a.name)}</small></button>`).join('') || '<p class="muted">没有符合条件的图片。</p>';
          for (const b of grid.querySelectorAll('button')) {
            const a = result.items[b.dataset.slot];
            picture(b.querySelector('span'), a.id).catch(swallow); b.onclick = () => done(a);
          }
          el('[data-prev]').disabled = !offset; el('[data-next]').disabled = result.nextOffset == null;
          el('[data-next]').onclick = () => load(result.nextOffset);
        } catch (e) { swallow(e); }
      };
      search.oninput = () => { ++request; clearTimeout(timer); timer = setTimeout(() => load(0), 220); };
      el('[data-prev]').onclick = () => load(Math.max(0, offset - 8));
      el('[data-close]').onclick = () => done(null);
      el('[data-local]').onclick = () => done('local');
      back.onkeydown = e => { if (e.key === 'Escape') done(null); };
      search.focus(); load(0);
    });
  if (picked !== 'local') return picked;
  const file = await call(yz.tasks.pickReference());
  return file.cancelled ? null : {id: 'ref:' + file.id, name: file.name};
}
function updateFields() {
  const manual = q('#clip-aspect').value === 'custom';
  for (const el of [q('#clip-width'), q('#clip-height')]) { el.disabled = !manual; el.parentElement.hidden = !manual; }
  q('#clip-count').textContent = prompt.value.length.toLocaleString() + ' / 20,000';
  hint();
}
form.addEventListener('input', updateFields);
form.addEventListener('change', updateFields);
form.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || submitting || pickBusy) return;
  if (b.dataset.clipMode) return setMode(b.dataset.clipMode);
  const key = b.dataset.pickClip ?? b.dataset.removeClip;
  if (!key) return;
  pickBusy = true;
  try {
    const item = b.dataset.pickClip ? await pickImage() : null;
    if (b.dataset.pickClip && !item) return;
    if (key === 'first' || key === 'last') media[key] = item;
    else if (key === 'refs') media.refs.push(item);
    else if (item) media.refs[Number(key)] = item;
    else media.refs.splice(Number(key), 1);
    renderMedia(); hint();
  } catch (error) { swallow(error); }
  finally { pickBusy = false; }
});
function request() {
  const values = {prompt: prompt.value.trim(), seconds: q('#clip-seconds').valueAsNumber, quality: q('#clip-quality').value};
  if (!values.prompt) throw new Error('请填写画面描述。');
  if (q('#clip-seed').value) values.seed = q('#clip-seed').valueAsNumber;
  if (q('#clip-aspect').value === 'custom') {
    values.width = q('#clip-width').valueAsNumber; values.height = q('#clip-height').valueAsNumber;
  } else values.aspect = q('#clip-aspect').value;
  if (mode === 'i2v') {
    if (media.first) values.firstAssetId = media.first.id;
    if (media.last) values.lastAssetId = media.last.id;
    if (media.refs.length) values.referenceAssetIds = media.refs.map(a => a.id);
    if (!media.first && !media.last && !media.refs.length) {
      const first = q('[data-pick-clip="first"]');
      first.focus({preventScroll: true});
      first.scrollIntoView({block: 'center'});
      throw new Error('请选择首帧、尾帧或参考图。');
    }
  }
  return {tabId: 'freevideo:' + mode, expectedRevision: state.revision, values};
}
async function submit(preview) {
  if (submitting || operating || pickBusy || (preview ? planButton : runButton).disabled || !form.reportValidity()) return;
  try {
    const req = request();
    submitting = true; buttons();
    if (!state.ready && (preview || !state.autoStart)) {
      hint('正在启动 FreeVideo，首次加载可能需要几分钟…');
      await operate('start');
    }
    if (preview) {
      hint('正在核对尺寸、时长和素材…');
      const p = await call(yz.video.plan(req));
      hint(`${p.width} × ${p.height} · ${p.frames} 帧 · ${p.fps} fps · 实际约 ${Number(p.seconds.toFixed(3))} 秒${p.steps ? ' · ' + p.steps + ' 步' : ''}`);
    } else {
      const task = await call(yz.video.run(req));
      hint(`任务 #${task.seq} 已加入队列。可继续编辑下一条视频。`);
      recent(0);
    }
  } catch (e) { hint(e.message, true); swallow(e); }
  finally { submitting = false; buttons(); scheduleRefresh(); }
}
form.addEventListener('submit', e => { e.preventDefault(); submit(false); });
planButton.addEventListener('click', () => submit(true));
S.openVideo = a => {
  if (submitting || pickBusy) return toast('当前视频操作尚未完成，请稍后再试。', true);
  if (a) { media.first = {id: a.id, name: a.name}; setMode('i2v'); }
  showPage('video');
  prompt.focus({preventScroll: true});
};
document.addEventListener('click', async e => {
  const result = e.target.closest('[data-clip-result]');
  const op = e.target.closest('[data-vop]')?.dataset.vop;
  try {
    if (result) return await S.openVideoResult(result.dataset.clipResult, result);
    if (op === 'create') return S.openVideo();
    if (op === 'assets' || op === 'queue') return showPage(op);
    if (op === 'settings') {
      showPage('settings');
      q('[data-key="freevideo.root"]')?.scrollIntoView({block: 'center'});
      return;
    }
    if (op === 'start' || op === 'stop') return await operate(op);
    if (op === 'refresh' || e.target.closest('#home-refresh, #logs-refresh')) { recent(0); await refresh(); }
  } catch (error) { swallow(error); }
});
document.addEventListener('yingzuo-page', () => {
  if (enabledPages.has(S.page)) refresh();
  if (S.page === 'video') recent(0);
});
yz.events.subscribe(event => {
  if (event.type === 'services.video' || event.type === 'settings.changed') scheduleRefresh();
  if (event.type === 'tasks.changed') { recent(); scheduleRefresh(); }
  if (event.type === 'tasks.progress' && S.page === 'video') recent(150);
});
updateFields();
refresh();
})();
