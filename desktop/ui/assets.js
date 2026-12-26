'use strict';
// A04 作品浏览与查看器、A08 收藏板。只通过 assets.* 接口按 ID 操作，不传任意路径。
(() => {
const yz = window.yingzuo, S = window.yzShell;
const q = s => document.querySelector(s);
const {esc, toast, call, swallow, modal} = S;
const size = b => b == null ? '' : b > 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`;
const icon = name => `<svg class="ui-icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
// 两个库各自保留视图，切换只改变排版，不清空搜索、缩略图或已加载的分页。
for (const group of document.querySelectorAll('.library-layout')) {
  group.addEventListener('click', e => {
    const next = e.target.closest('[data-layout]');
    if (!next) return;
    for (const b of group.querySelectorAll('[data-layout]')) b.setAttribute('aria-pressed', String(b === next));
    group.closest('.page').dataset.layout = next.dataset.layout;
  });
}
const PAGE_SIZE = 60;
// 后端文件池有两个 worker。旧页面的在途请求也占用名额，避免快速切页时堆积任务。
const THUMB_CONCURRENCY = 2;
let tab = 'all', revision = 0, nextOffset = null, boardOffset = 0, viewerRequest = 0;
let searchTimer, resizeTimer, thumbObserver, thumbsInFlight = 0, boardWidth = 0;
const pendingThumbs = new Set(), boardThumbs = new Map();
async function thumb(id, px) {
  try {
    const r = await yz.assets.thumbnail(id, {size: px});
    return r?.ok ? r.data.dataUrl : null;
  } catch { return null; }
}
// 只有收藏板会在调整窗口大小时重建同一页，普通卡片已持有图片，查看器大图随关闭释放。
async function boardThumb(id) {
  if (!boardThumbs.has(id)) boardThumbs.set(id, thumb(id, 512));
  const loading = boardThumbs.get(id), url = await loading;
  if (!url && boardThumbs.get(id) === loading) boardThumbs.delete(id);
  return url;
}
async function fillThumb(el, request) {
  const url = await (el.dataset.thumb ? thumb(el.dataset.thumb, el.clientWidth > 256 ? 512 : 256) : boardThumb(el.dataset.favThumb));
  if (request !== revision || S.page !== 'assets' || !el.isConnected) return;
  if (!url) { el.textContent = '无缩略图'; return; }
  const image = new Image();
  image.alt = '';
  image.src = url;
  el.replaceChildren(image);
}
function pumpThumbs() {
  while (pendingThumbs.size && thumbsInFlight < THUMB_CONCURRENCY && S.page === 'assets') {
    const [el] = pendingThumbs;
    pendingThumbs.delete(el);
    thumbObserver.unobserve(el);
    thumbsInFlight++;
    fillThumb(el, revision).finally(() => { thumbsInFlight--; pumpThumbs(); });
  }
}
function resetListing(refresh = true) {
  thumbObserver?.disconnect();
  thumbObserver = null;
  pendingThumbs.clear();
  if (refresh) boardThumbs.clear();
  return ++revision;
}
function beginListing(refresh = true) {
  const request = resetListing(refresh);
  thumbObserver = new IntersectionObserver(entries => {
    if (request !== revision) return;
    for (const {target, isIntersecting} of entries) {
      if (isIntersecting) pendingThumbs.add(target);
      else pendingThumbs.delete(target);
    }
    pumpThumbs();
  }, {root: q('#page-assets'), rootMargin: '200px 0px'});
  return request;
}
function assetCard(a) {
  const format = esc(a.format?.toUpperCase()), video = a.kind === 'video';
  const details = [a.width && a.height ? `${a.width} × ${a.height}` : '', size(a.size)].filter(Boolean).join(' · ');
  return `<button class="asset-card" data-asset="${esc(a.id)}" data-kind="${esc(a.kind)}" title="${esc(a.path)}">
    <span class="thumb" ${a.kind === 'image' ? `data-thumb="${esc(a.id)}"` : ''}>${icon(video ? 'play' : 'image')}</span>
    <span class="cap"><span class="asset-name">${esc(a.name)}</span>
      <small class="muted">${esc(details)}${a.taskId ? `<span class="asset-linked" title="来自任务 ${esc(a.taskId)}" aria-label="来自生成任务">${icon('workflow')}</span>` : ''}</small>
      <span class="asset-format">${video ? '视频 · ' : ''}${format}</span>
    </span>${icon('arrow-up-right')}</button>`;
}
function startSearch(delayed = false) {
  clearTimeout(searchTimer);
  const request = beginListing();
  nextOffset = null;
  q('#as-grid').replaceChildren();
  q('#as-grid').setAttribute('aria-busy', 'true');
  q('#as-count').textContent = '正在读取作品…';
  q('#as-more').hidden = true;
  if (delayed) searchTimer = setTimeout(() => loadAll(request), 200);
  else return loadAll(request);
}
async function loadAll(request, offset = 0) {
  const query = q('#as-q').value.trim(), more = q('#as-more'), grid = q('#as-grid');
  more.disabled = true;
  grid.setAttribute('aria-busy', 'true');
  try {
    const response = await yz.assets.list({offset, limit: PAGE_SIZE, query});
    if (request !== revision) return;
    const r = await call(response);
    if (request !== revision) return;
    nextOffset = r.nextOffset;
    const hasVideo = r.items.some(a => a.kind === 'video') || (offset && grid.querySelector('[data-kind="video"]'));
    q('#as-count').textContent = `${query ? '找到' : '共'} ${r.total} ${hasVideo ? '件作品' : '张'}`;
    if (grid.lastElementChild?.matches('.err')) grid.lastElementChild.remove();
    const start = grid.childElementCount;
    grid.insertAdjacentHTML('beforeend', r.items.map(assetCard).join(''));
    for (let i = start; i < grid.childElementCount; i++) {
      const el = grid.children[i].querySelector('[data-thumb]');
      if (el) thumbObserver.observe(el);
    }
    if (!grid.childElementCount) grid.innerHTML = query
      ? `<div class="empty-state">${icon('search')}<h3>没有匹配的作品</h3><button data-clear-search>清除搜索</button></div>`
      : `<div class="empty-state">${icon('image')}<h3>还没有作品</h3><p>生成的图片和视频会显示在这里。已有作品可以从输出目录添加。</p><button data-scan-gallery>扫描输出目录</button></div>`;
    more.hidden = nextOffset == null;
  } catch (e) {
    if (request === revision) {
      grid.querySelector('.err')?.remove();
      grid.insertAdjacentHTML('beforeend', `<p class="err">${esc(e.message)}</p>`);
      q('#as-count').textContent = '作品读取失败';
    }
  } finally {
    if (request === revision) { more.disabled = false; grid.removeAttribute('aria-busy'); }
  }
}
async function loadBoard(offset = boardOffset, refresh = true) {
  const request = beginListing(refresh), board = q('#as-board');
  boardOffset = offset;
  const prev = q('#as-fav-prev'), next = q('#as-fav-next');
  board.setAttribute('aria-busy', 'true');
  prev.disabled = next.disabled = true;
  try {
    const width = boardWidth = Math.max(1, board.clientWidth || q('#page-assets .page-body').clientWidth - 20);
    const response = await yz.assets.favorites({offset, limit: PAGE_SIZE, layout: {width, rowHeight: 220, gap: 8}});
    if (request !== revision) return;
    const r = await call(response);
    if (request !== revision) return;
    if (offset > 0 && !r.items.length) return loadBoard(Math.max(0, Math.ceil(r.total / PAGE_SIZE) - 1) * PAGE_SIZE);
    const broken = r.items.filter(i => i.broken);
    const range = r.total > PAGE_SIZE ? ` · 显示 ${offset + 1}–${offset + r.items.length}` : '';
    q('#as-count').textContent = `收藏 ${r.total} 张${range}${broken.length ? `（本页 ${broken.length} 张收藏文件丢失）` : ''}`;
    prev.hidden = next.hidden = r.total <= PAGE_SIZE;
    prev.disabled = offset === 0;
    next.disabled = offset + r.items.length >= r.total;
    const lay = r.layout;
    const byId = new Map(r.items.map(i => [i.id, i]));
    const cells = [...lay.cells, ...broken.map((f, i) => ({id: f.id, x: 0, y: lay.height + 8 + i * 104, width, height: 96}))];
    board.style.height = `${broken.length ? lay.height + 8 + broken.length * 104 : lay.height}px`;
    board.innerHTML = cells.map(c => {
      const f = byId.get(c.id), path = f.sourcePath || f.storedPath, name = path.split(/[\\/]/).pop();
      const preview = f.broken ? '<p class="muted">收藏副本已丢失；原图仍在时，可重新收藏以恢复。</p>' : `<button class="fill" data-fav-thumb="${esc(`favorite:${f.id}`)}" aria-label="查看 ${esc(name)}"></button>`;
      const action = f.broken ? '移除失效记录' : '取消收藏';
      return `<div class="cell" data-cell="${esc(f.id)}" title="${esc(f.storedPath)}${f.sourceMissing ? '（原图已删除）' : ''}">${preview}<button data-unfav="${esc(f.id)}" aria-label="${action} · ${esc(name)}" title="${action}">${f.broken ? action : icon('star')}</button></div>`;
    }).join('') || `<div class="empty-state">${icon('star')}<h3>还没有收藏</h3><p>打开一张图片，点「收藏」把它加入收藏板。</p><button data-show-gallery>浏览全部作品</button></div>`;
    for (const [i, el] of [...board.children].entries()) {
      const c = cells[i];
      if (c) Object.assign(el.style, {left: `${c.x}px`, top: `${c.y}px`, width: `${c.width}px`, height: `${c.height}px`});
      const preview = el.querySelector('[data-fav-thumb]');
      if (preview) thumbObserver.observe(preview);
    }
  } catch (e) {
    if (request === revision) {
      board.innerHTML = `<p class="err">${esc(e.message)}</p>`;
      q('#as-count').textContent = '收藏读取失败';
    }
  } finally {
    if (request === revision) board.removeAttribute('aria-busy');
  }
}
function show(which) {
  clearTimeout(searchTimer);
  clearTimeout(resizeTimer);
  if (tab !== which) q(tab === 'all' ? '#as-grid' : '#as-board').replaceChildren();
  tab = which;
  for (const id of ['all', 'fav']) {
    const button = q(`#as-tab-${id}`);
    button.setAttribute('aria-pressed', String(which === id));
  }
  q('#as-grid').hidden = which !== 'all';
  q('#as-board').hidden = which !== 'fav';
  q('#as-q').hidden = q('#page-assets .library-search').hidden = q('#page-assets .library-layout').hidden = which !== 'all';
  q('#as-more').hidden = q('#as-fav-prev').hidden = q('#as-fav-next').hidden = true;
  q('#as-count').textContent = which === 'fav' ? '正在读取收藏…' : '';
  return which === 'all' ? startSearch() : loadBoard();
}
async function videoDetails(a) {
  // WebUI 不开放系统文件操作。目录仅供显示，桌面按钮也只向后端传作品 ID。
  const can = name => typeof yz.supports !== 'function' || yz.supports(name);
  const [open, reveal] = await Promise.all([can('assets.openFile'), can('assets.revealFile')]);
  const info = `<h3>视频作品</h3><dl class="kv">
    <dt>文件名</dt><dd>${esc(a.name)}</dd><dt>格式与大小</dt><dd>${esc(a.format?.toUpperCase())} · ${size(a.size)}</dd>
    ${a.taskId ? `<dt>来源任务</dt><dd>${esc(a.taskId)}</dd>` : ''}
    <dt>保存位置</dt><dd>${esc(a.path)}</dd></dl>
    ${open || reveal ? '' : '<p class="muted">请在映作桌面版中播放视频或打开所在文件夹。</p>'}
    <div class="actions">
      ${open ? '<button data-v="open" class="primary">用系统播放器打开</button>' : ''}
      ${reveal ? '<button data-v="reveal">在文件夹中显示</button>' : ''}
      <button data-v="close">关闭</button>
    </div>`;
  if (location.protocol !== 'yingzuo:' || location.host !== 'app' || a.task?.kind !== 'freevideo' ||
      a.task.state !== 'succeeded' || a.rootId !== 'output' || a.missing || !/^[0-9a-f]{20}$/.test(a.id)) return info;
  return `<div class="viewer"><div class="stage video-stage">
    <video controls playsinline preload="metadata" aria-label="${esc(a.name)}"></video>
    <p class="muted" role="status" hidden>此视频暂时无法预览，请检查文件或用系统播放器打开。</p>
  </div><div class="meta video-meta">${info}</div></div>`;
}
async function openViewer(id, trigger, source = 'assets') {
  const originPage = S.page;
  const videoOnly = source === 'video';
  const visible = () => videoOnly || (originPage === source && trigger?.getClientRects().length);
  if (!visible()) return;
  const request = ++viewerRequest;
  const a = await call(yz.assets.get(id));
  if (request !== viewerRequest || S.page !== originPage) return;
  if (videoOnly && a.kind !== 'video') return toast('该作品不是视频。');
  const canUseFrame = typeof S.openVideo === 'function' && a.kind === 'image' && a.rootId === 'output' &&
    a.taskId && a.task?.state === 'succeeded' && !a.favoriteId && !a.missing &&
    a.size <= 50 * 1024 ** 2 && ['png', 'jpg', 'jpeg', 'webp'].includes(a.format);
  const url = a.kind === 'image' ? await thumb(id, 1024) : null;
  const g = a.generation;
  const video = a.kind === 'video' ? await videoDetails(a) : null;
  const share = video ? null : await yz.assets.shareSupport(id).then(r => r?.ok ? r.data : {supported: false, reason: r?.error?.message}, () => ({supported: false}));
  if (request !== viewerRequest || S.page !== originPage || !visible() || q('.modal-back')) return;
  const meta = video ? null : `<div class="image-title"><h3 title="${esc(a.name)}">${esc(a.name)}</h3>
    <span class="muted">${a.width ? `${esc(a.width)} × ${esc(a.height)} · ` : ''}${size(a.size)} · ${esc(a.format?.toUpperCase())}</span></div>
    <div class="image-properties">
      <dl>
        ${g.prompts.length ? `<dt>提示词</dt><dd class="image-prompt">${g.prompts.map(p => esc(typeof p === 'string' ? p : p.text ?? JSON.stringify(p))).join('<br>')}</dd>` : ''}
        ${g.seed != null ? `<dt>种子</dt><dd>${esc(g.seed)}</dd>` : ''}
        ${g.checkpoints.length ? `<dt>模型</dt><dd>${g.checkpoints.map(esc).join('、')}</dd>` : ''}
        ${a.task ? `<dt>来源任务</dt><dd>${esc(a.task.id)}（${a.task.state === 'succeeded' ? '已完成' : esc(a.task.state ?? '记录缺失')}）</dd>` : ''}
        <dt>保存位置</dt><dd>${esc(a.path)}</dd>
      </dl>
      ${a.missingFields.length ? `<p class="muted">未记录 ${a.missingFields.map(esc).join('、')}</p>` : ''}${a.readError ? `<p class="err">${esc(a.readError)}</p>` : ''}
      <p class="image-shortcuts">滚轮缩放 · 拖动平移 · 0 适应 · 1 原始比例 · Esc 关闭</p>
    </div>
    <div class="actions">
      <button data-v="fav" class="primary" ${a.favoriteId ? 'disabled' : ''}>${icon('star')}${a.favoriteId ? '已收藏' : '收藏'}</button>
      ${canUseFrame ? '<button data-v="first">用作视频首帧</button>' : ''}
      <button data-v="open">用系统程序打开</button><button data-v="reveal">在文件夹中显示</button>
      <button data-v="export">导出原图</button><button data-v="share" ${share.supported ? '' : `disabled title="${esc(share.reason ?? '')}"`}>导出分享副本</button>
      <button data-v="close" title="关闭 (Esc)" aria-label="关闭">${icon('close')}</button>
    </div>`;
  const action = await modal(video ?? `<div class="viewer"><div class="stage">${url ? `<img alt="" src="${url}" draggable="false">` : '<span class="muted">无法预览</span>'}</div><div class="meta">${meta}</div></div>`, (back, done) => {
    const img = back.querySelector('.stage img'), stage = img?.closest('.stage');
    const player = back.querySelector('.video-stage video');
    if (player) {
      player.addEventListener('error', () => {
        player.hidden = true;
        back.querySelector('.video-stage [role="status"]').hidden = false;
      }, {once: true});
      player.src = '/video/' + a.id;
    }
    const close = value => {
      if (player) {
        player.pause();
        player.removeAttribute('src');
        player.load();
      }
      done(value);
    };
    const dialog = back.querySelector('[role="dialog"]');
    dialog.setAttribute('aria-label', a.name);
    dialog.tabIndex = -1; // Keep keyboard input inside the viewer when a click or drag lands on the image.
    back.querySelector('[data-v="close"]').focus();
    let z = 1, x = 0, y = 0, drag = null;
    const apply = () => { if (img) img.style.transform = `translate(${x}px,${y}px) scale(${z})`; };
    const fit = () => { if (!img?.naturalWidth) return; z = Math.min(stage.clientWidth / img.naturalWidth, stage.clientHeight / img.naturalHeight, 1); x = y = 0; apply(); };
    img?.addEventListener('load', fit);
    fit();
    const zoom = factor => { z = Math.max(0.05, Math.min(16, z * factor)); apply(); };
    stage?.addEventListener('wheel', e => { e.preventDefault(); zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15); }, {passive: false});
    stage?.addEventListener('pointerdown', e => { drag = {sx: e.clientX - x, sy: e.clientY - y}; stage.setPointerCapture(e.pointerId); });
    stage?.addEventListener('pointermove', e => { if (drag) { x = e.clientX - drag.sx; y = e.clientY - drag.sy; apply(); } });
    stage?.addEventListener('lostpointercapture', () => { drag = null; });
    back.addEventListener('keydown', e => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === 'Tab') {
        const buttons = [...back.querySelectorAll('video[controls], button:enabled')].filter(button => button.getClientRects().length);
        const first = buttons[0], last = buttons.at(-1);
        if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog)) { e.preventDefault(); last.focus(); }
        if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      } else if (e.key === '0') fit();
      else if (e.key === '1') { z = 1; x = y = 0; apply(); }
      else if (e.key === 'Escape' && !document.fullscreenElement) close(null);
      else if (e.key === '+' || e.key === '=') zoom(1.15);
      else if (e.key === '-') zoom(1 / 1.15);
    });
    const run = async (fn, msg) => { try { const r = await call(fn()); if (msg) toast(typeof msg === 'function' ? msg(r) : msg); } catch (e) { swallow(e); } };
    back.addEventListener('click', e => {
      const b = e.target.closest('[data-v]'); if (!b) return;
      const v = b.dataset.v;
      if (v === 'close') close(null);
      else if (v === 'first' && canUseFrame) close('first');
      else if (v === 'fav') {
        if (document.activeElement === b) back.querySelector('[data-v="close"]').focus();
        b.disabled = true;
        call(yz.assets.favorite(id)).then(r => {
          b.textContent = '已收藏';
          toast(r.duplicate ? '已在收藏中。' : '已收藏（副本保存在收藏目录）。');
        }).catch(e => { b.disabled = false; swallow(e); });
      }
      else if (v === 'open') run(() => yz.assets.openFile(id));
      else if (v === 'reveal') run(() => yz.assets.revealFile(id));
      else if (v === 'export') run(() => yz.assets.exportOriginal(id), r => `已导出：${r.exported}`);
      else if (v === 'share') run(() => yz.assets.exportShare(id), r => `已导出分享副本：${r.exported}${r.removed?.length ? `（已移除 ${r.removed.join('、')}）` : ''}`);
    });
  });
  if (action === 'first') return S.openVideo(a);
  if (trigger?.isConnected) trigger.focus({preventScroll: true});
}
S.openVideoResult = (id, trigger = document.activeElement) => openViewer(id, trigger, 'video');
S.openRecentAsset = (id, trigger) => openViewer(id, trigger, 'home');
q('#as-tab-all').addEventListener('click', () => show('all').catch(swallow));
q('#as-tab-fav').addEventListener('click', () => show('fav').catch(swallow));
q('#as-q').addEventListener('input', e => { if (!e.isComposing) startSearch(true); });
q('#as-q').addEventListener('compositionend', () => startSearch(true));
q('#as-q').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) startSearch(); });
q('#as-more').addEventListener('click', () => { if (nextOffset != null) loadAll(revision, nextOffset); });
function goToBoardPage(offset) {
  q('#page-assets').scrollTop = 0;
  q('#as-tab-fav').focus({preventScroll: true});
  loadBoard(offset);
}
q('#as-fav-prev').addEventListener('click', () => goToBoardPage(Math.max(0, boardOffset - PAGE_SIZE)));
q('#as-fav-next').addEventListener('click', () => goToBoardPage(boardOffset + PAGE_SIZE));
q('#as-grid').addEventListener('click', e => {
  if (e.target.closest('[data-scan-gallery]')) return q('#as-scan').click();
  if (e.target.closest('[data-clear-search]')) {
    const input = q('#as-q'); input.value = ''; input.focus(); startSearch();
    return;
  }
  const c = e.target.closest('[data-asset]'); if (c) openViewer(c.dataset.asset, c).catch(swallow);
});
q('#as-board').addEventListener('click', async e => {
  if (e.target.closest('[data-show-gallery]')) return q('#as-tab-all').click();
  const b = e.target.closest('[data-unfav]');
  if (b) {
    b.disabled = true;
    try {
      const r = await call(yz.assets.unfavorite(b.dataset.unfav));
      toast(r.trashed ? '已取消收藏（文件移到回收区）。' : '已移除收藏记录。');
      if (S.page === 'assets' && tab === 'fav') loadBoard();
    } catch (er) { b.disabled = false; swallow(er); }
    return;
  }
  const c = e.target.closest('[data-fav-thumb]'); if (c) openViewer(c.dataset.favThumb, c).catch(swallow);
});
q('#as-scan').addEventListener('click', async e => {
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const r = await call(yz.assets.scan());
    toast(`扫描完成：索引 ${r.indexed}，标记丢失 ${r.missing}${r.errors?.length ? `，${r.errors.length} 个文件读取失败` : ''}。`);
    yz.assets.watch().catch(() => {});
    if (S.page === 'assets') show(tab);
  } catch (err) { swallow(err); } finally { button.disabled = false; }
});
q('#as-open-output').addEventListener('click', () => call(yz.assets.openLocation('output')).catch(swallow));
q('#as-open-fav').addEventListener('click', () => call(yz.assets.openLocation('favorites')).catch(swallow));
document.addEventListener('yingzuo-page', () => {
  viewerRequest++;
  if (S.page === 'assets') return show(tab).catch(swallow);
  if (!thumbObserver) return;
  // 再次进入时会重读列表。保留搜索词和收藏页码，释放隐藏的卡片及图片。
  clearTimeout(searchTimer);
  clearTimeout(resizeTimer);
  resetListing();
  q('#as-grid').replaceChildren();
  q('#as-board').replaceChildren();
});
// 侧栏收起、展开时窗口尺寸不变，按收藏板的实际宽度重新排版。
new ResizeObserver(() => {
  const width = q('#as-board').clientWidth;
  if (!width || width === boardWidth) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (S.page === 'assets' && tab === 'fav' && q('#as-board').clientWidth !== boardWidth) loadBoard(boardOffset, false);
  }, 120);
}).observe(q('#as-board'));
})();
