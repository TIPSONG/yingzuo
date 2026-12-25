'use strict';
(() => {
const yz = window.yingzuo, S = window.yzShell;
if (!yz?.video || !S) return;
const {esc, call, modal, swallow, toast, showPage} = S;
const q = sel => document.querySelector(sel);
const form = q('#clip-form'), prompt = q('#clip-prompt'), fields = q('#clip-inputs');
const runButton = q('#clip-run'), planButton = q('#clip-plan'), note = q('#clip-note');
const aspect = q('#clip-aspect'), presets = [...form.querySelectorAll('[data-ratio]')];
const icon = name => `<svg class="ui-icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const labels = {disabled: '未配置', offline: '未启动', starting: '启动中', ready: '就绪', busy: '运行中', error: '连接异常'};
const taskLabels = {queued: '已排队', paused: '已暂停', preparing: '准备中', submitting: '提交中', submitted: '已提交', running: '生成中',
  reconciling: '核对中', unknown: '待核对', failed: '失败', cancelled: '已取消', succeeded: '已完成'};
const controls = ['#home-video', '#detail-video', '#clip-service'];
const media = {first: null, last: null, refs: []};
let state, mode = 't2v', operating = false, submitting = false, canStart = false;
let statusSeq = 0, recentSeq = 0, recentTimer, statusTimer, pickBusy = false, renderedRows;
const enabledPages = new Set(['home', 'services', 'video']);
function hint(text = '预检可查看实际尺寸、时长和帧数，不生成视频。', error = false) {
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
  runButton.querySelector('span').textContent = submitting ? '处理中…' : launch && !auto ? '启动并生成' : '加入队列';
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
    const home = sel === '#home-video';
    if (home) el.title = detail || '';
    const title = isPage ? `<span class="clip-engine">${icon('video')}FreeVideo</span>` : home ? icon('video') + 'FreeVideo' : 'FreeVideo';
    const html = `<h3>${title} <span class="badge ${kind}">${esc(labels[s.state] ?? '未确认')}</span></h3>
      ${home ? '' : `<p class="clip-help">${esc(detail)}</p>`}<div class="${home ? 'actions' : 'clip-service-actions'}">
      ${!isPage ? `<button data-vop="create">${home ? '创作' : '视频创作'}</button>` : ''}
      ${s.state === 'offline' && canStart ? `<button data-vop="start">${isPage ? icon('play') : ''}${home ? '启动' : '启动 FreeVideo'}</button>` : ''}
      ${owned && canStart ? `<button data-vop="stop" ${s.busy ? 'disabled' : ''}>${home ? '停止' : '停止服务'}</button>` : ''}
      ${home || isPage || !s.ready ? `<button data-vop="settings">${isPage ? icon('settings') : ''}${home ? '设置' : '视频设置'}</button>` : ''}</div>`;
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
const empty = `<div class="clip-empty">
  <svg viewBox="0 0 164 86" width="164" height="86" fill="none" stroke="currentColor" aria-hidden="true">
    <g stroke-linejoin="round"><rect x="32" y="18" width="94" height="58" rx="7" transform="rotate(-9 79 47)" opacity=".32"/>
    <rect x="36" y="13" width="94" height="58" rx="7" fill="var(--panel2)"/>
    <path d="M36 22h94M36 62h94" opacity=".5"/><path d="M43 18h80M43 66h80" stroke-width="3" stroke-dasharray="5 4" opacity=".6"/>
    <circle cx="83" cy="42" r="13" fill="var(--panel)"/><path d="M80 36l9 6-9 6z" fill="var(--accent)" stroke="none"/>
    <path d="M14 32h11m-5-6v12m117 29h10m-5-5v10M134 7h6m-3-3v6" stroke="var(--accent)" opacity=".7"/></g>
  </svg><strong>还没有视频</strong><span>提交后，在这里查看进度和成片。</span></div>`;

// 只在桌面为最近一条已登记的成片加载封面。进度刷新时不重建播放器，离开页面即释放。
function showCover(tasks) {
  const host = q('.clip-recent'), previous = host.querySelector('.clip-cover');
  const task = location.protocol === 'yingzuo:' && location.host === 'app'
    ? tasks.find(t => t.state === 'succeeded' && /^[a-f0-9]{20}$/.test(t.assetId)) : null;
  if (previous && task?.assetId === previous.dataset.clipResult) return;
  if (previous) {
    const video = previous.querySelector('video');
    previous.remove();
    video.removeAttribute('src');
    video.load();
  }
  if (!task) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.hidden = true;
  button.className = 'clip-cover';
  button.dataset.clipResult = task.assetId;
  button.setAttribute('aria-label', `查看成片 #${task.seq}`);
  button.innerHTML = `<video preload="metadata" muted playsinline aria-hidden="true"></video>${icon('play')}<span>#${esc(task.seq)}</span>`;
  q('#clip-list').before(button);
  const video = button.querySelector('video');
  video.addEventListener('loadeddata', () => { button.hidden = false; }, {once: true});
  video.addEventListener('error', () => { button.hidden = true; }, {once: true});
  video.src = '/video/' + task.assetId;
}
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
        return `<div class="clip-item" data-task-state="${esc(t.state)}" data-clip-seq="${esc(t.seq)}">
          <div><strong>${esc(t.title?.replace(/^FreeVideo · /, '') || '视频')} <span>#${esc(t.seq)}</span></strong>
            <small>${esc(details.join(' · '))}</small></div>
          ${t.assetId ? `<button data-clip-result="${esc(t.assetId)}">${icon('play')}查看成片</button>` : '<button data-vop="queue">查看队列</button>'}
          ${percent !== null ? `<progress max="100" value="${percent}" aria-label="生成进度"></progress>` : ''}
          ${t.error ? `<small class="err">${esc(t.error)}</small>` : ''}</div>`;
      }).join('') || empty;
      showCover(tasks);
      const list = q('#clip-list');
      if (rows !== renderedRows) {
        const focused = list.contains(document.activeElement) && document.activeElement.closest('.clip-item')?.dataset.clipSeq;
        list.innerHTML = rows;
        renderedRows = rows;
        if (focused) [...list.children].find(row => row.dataset.clipSeq === focused)?.querySelector('button')?.focus({preventScroll: true});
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
    ${asset ? `<span data-clip-thumb="${esc(asset.id)}">${esc(title)}</span><span class="clip-chip">${esc(title)}</span>` : `${icon('image')}添加${esc(title)}`}</button>
    ${asset ? `<button class="clip-remove" type="button" data-remove-clip="${key}" aria-label="移除${esc(title)}">×</button>` : ''}</div>`;
}
function renderMedia() {
  q('#clip-frames').innerHTML = slot('first', '首帧', media.first) + slot('last', '尾帧', media.last) +
    `<button type="button" data-swap-frames title="交换首帧和尾帧" aria-label="交换首帧和尾帧" ${media.first || media.last ? '' : 'disabled'}>
      <svg class="ui-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M4 8h16l-4-4M20 16H4l4 4"/></svg></button>`;
  q('#clip-refs').innerHTML = media.refs.map((a, i) => slot(i, '参考 ' + (i + 1), a)).join('');
  q('#clip-ref-count').textContent = media.refs.length + ' / 32';
  q('[data-pick-clip="refs"]').hidden = media.refs.length >= 32;
  for (const el of form.querySelectorAll('[data-clip-thumb]')) picture(el, el.dataset.clipThumb).catch(swallow);
}
function setMode(value) {
  mode = value;
  for (const b of form.querySelectorAll('[data-clip-mode]')) b.setAttribute('aria-pressed', String(b.dataset.clipMode === value));
  q('#clip-media').hidden = mode !== 'i2v';
  fields.scrollTop = 0;
  if (mode === 'i2v') renderMedia();
  hint();
}
async function pickImage() {
  const picked = await modal(`<div class="clip-choice"><h3>选择图片</h3><div class="actions"><button data-local class="primary">${icon('upload')}从本机选择</button>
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
  const manual = aspect.value === 'custom';
  const preset = presets.some(button => button.dataset.ratio === aspect.value);
  for (const b of presets) b.setAttribute('aria-pressed', String(b.dataset.ratio === aspect.value));
  q('#clip-aspect-label').textContent = preset ? '更多' : manual ? '自定义' : aspect.value;
  aspect.parentElement.classList.toggle('selected', !preset);
  for (const el of [q('#clip-width'), q('#clip-height')]) { el.disabled = !manual; el.parentElement.hidden = !manual; }
  q('#clip-count').textContent = prompt.value.length.toLocaleString() + ' / 20,000';
  hint();
}
form.addEventListener('input', updateFields);
form.addEventListener('change', e => {
  updateFields();
  if (e.target === aspect && aspect.value === 'custom') q('.clip-options').scrollIntoView({block: 'nearest'});
});
form.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || submitting || pickBusy) return;
  if (b.dataset.clipMode) return setMode(b.dataset.clipMode);
  if (b.dataset.ratio) {
    aspect.value = b.dataset.ratio;
    return updateFields();
  }
  if (b.hasAttribute('data-swap-frames')) {
    [media.first, media.last] = [media.last, media.first];
    renderMedia(); hint();
    q('[data-swap-frames]').focus({preventScroll: true});
    return;
  }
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
  if (aspect.value === 'custom') {
    values.width = q('#clip-width').valueAsNumber; values.height = q('#clip-height').valueAsNumber;
  } else values.aspect = aspect.value;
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
    if (op === 'settings') return showPage('settings', {settingsSection:'video'});
    if (op === 'start' || op === 'stop') return await operate(op);
    if (op === 'refresh' || e.target.closest('#home-refresh, #logs-refresh')) { recent(0); await refresh(); }
  } catch (error) { swallow(error); }
});
document.addEventListener('yingzuo-page', () => {
  if (enabledPages.has(S.page)) refresh();
  if (S.page === 'video') recent(0);
  else { clearTimeout(recentTimer); showCover([]); }
});
yz.events.subscribe(event => {
  if (event.type === 'services.video' || event.type === 'settings.changed') scheduleRefresh();
  if (event.type === 'tasks.changed') { recent(); scheduleRefresh(); }
  if (event.type === 'tasks.progress' && S.page === 'video') recent(150);
});
updateFields();
refresh();
})();
