'use strict';
// 这里的快捷操作只转发到现有按钮，页面切换和原生画布遮挡仍由 shell 管理。
(() => {
const yz = window.yingzuo, S = window.yzShell;
const {esc, modal, swallow} = S;
const q = selector => document.querySelector(selector);
const icon = name => `<svg class="ui-icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const rail = q('#rail-toggle'), shortcuts = q('#shortcut-toggle');
rail.addEventListener('click', () => {
  const folded = document.body.classList.toggle('rail-folded');
  rail.setAttribute('aria-expanded', String(!folded));
  rail.title = folded ? '展开侧栏' : '折叠侧栏';
  rail.setAttribute('aria-label', rail.title);
  for (const button of document.querySelectorAll('#nav .nav')) button.setAttribute('aria-label', button.title);
  // ResizeObserver in workbench.js forwards the final portal bounds to Electron.
});
shortcuts.onclick = () => {
  const list = q('#templates');
  list.hidden = !list.hidden;
  shortcuts.setAttribute('aria-expanded', String(!list.hidden));
};

// 搜索仅使用当前进程已加载的导航、标签及模板，无需连接模型，不写搜索历史。
const search = q('#studio-search');
async function openPalette() {
  if (q('.modal-back')) return;
  const previous = document.activeElement;
  const options = [];
  const add = (el, label, group, symbol, keywords = '') => {
    if (!el || el.disabled || el.closest('[inert]')) return;
    options.push({el, label, group, symbol, match: [label, group, keywords].join(' ').toLowerCase()});
  };
  add(q('[data-entry=start]'), '新建工作流', '操作', 'plus', '新建标签 空白画布');
  add(q('[data-entry=import]'), '导入 JSON', '操作', 'upload', '导入工作流');
  for (const el of document.querySelectorAll('#nav .nav')) {
    const tags = {home:'首页', create:'创作工作区 图像 节点 画布 表单', assets:'画廊 图库 输出目录', resources:'模型 插件 LoRA 备份', services:'ComfyUI LM Studio 更新 日志', video:'FreeVideo 图生视频', settings:'主题 皮肤 MCP'};
    add(el, el.title, '页面', el.querySelector('use').getAttribute('href').slice(3), tags[el.dataset.page]);
  }
  for (const el of document.querySelectorAll('#tabs [data-tab]')) add(el, el.textContent.trim(), '已打开', 'workflow');
  for (const el of document.querySelectorAll('#templates [data-template]')) add(el, el.textContent.trim(), '内置模板', 'templates');
  const choice = await modal(`<div class="finder">
    <div class="finder-search">${icon('search')}<input id="studio-query" autocomplete="off" role="combobox" aria-expanded="true" aria-controls="studio-options" aria-label="搜索页面、工作流和模板" placeholder="搜索页面、工作流和模板">
    <button class="icon-only" data-leave aria-label="关闭搜索">${icon('close')}</button></div>
    <div id="studio-options" role="listbox" aria-label="匹配结果"></div>
    <div class="finder-help"><kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Enter</kbd> 打开 <kbd>Esc</kbd> 关闭</div>
  </div>`, (back, done) => {
    const input = back.querySelector('input'), list = back.querySelector('[role=listbox]'), leave = back.querySelector('[data-leave]');
    back.querySelector('[role=dialog]').setAttribute('aria-label', '快速切换');
    let matches = [], active = 0;
    function highlight(index) {
      active = index;
      for (const [i, el] of [...list.querySelectorAll('[role=option]')].entries()) el.setAttribute('aria-selected', String(i === index));
      if (!matches.length) return input.removeAttribute('aria-activedescendant');
      input.setAttribute('aria-activedescendant', list.children[index].id);
      list.children[index].scrollIntoView({block: 'nearest'});
    }
    function render() {
      const words = input.value.toLowerCase().trim().split(/\s+/);
      matches = options.filter(item => words.every(word => item.match.includes(word)));
      list.innerHTML = matches.map((item, i) => `<div role="option" id="match-${i}" data-choice="${i}">${icon(item.symbol)}<span>${esc(item.label)}</span><small>${item.group}</small></div>`).join('') || '<p class="muted">没有找到匹配项</p>';
      highlight(0);
    }
    back.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') done(null);
      else if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === leave ? input : leave).focus(); }
      else if (e.target === input && matches.length && ['ArrowDown','ArrowUp','Enter'].includes(e.key)) {
        e.preventDefault();
        if (e.key === 'Enter') done(matches[active]);
        else highlight((active + matches.length + (e.key === 'ArrowDown' ? 1 : -1)) % matches.length);
      }
    });
    input.oninput = render;
    back.onclick = event => {
      const item = event.target.closest('[data-choice]');
      if (item) done(matches[Number(item.dataset.choice)]);
      if (event.target === back || event.target.closest('[data-leave]')) done(null);
    };
    render(); input.focus();
  });
  if (!choice) return previous?.focus({preventScroll:true});
  if (!choice.el.isConnected || choice.el.disabled || choice.el.closest('[inert]')) return S.toast('目标已变化，请重新选择。', true);
  if (choice.group === '已打开') {
    q('#start-close').click();
    S.showPage('create');
  }
  choice.el.click();
}
search.onclick = () => openPalette().catch(swallow);
// 原生画布焦点在独立 WebContentsView，按键由主进程转发。
window.yingzuoDesktop?.onStatus?.(event => {
  if (event?.shortcut === 'search' && !S.createOverlayOpen) search.click();
});
document.addEventListener('keydown', e => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k' || e.isComposing || e.repeat || q('.modal-back')) return;
  e.preventDefault();
  openPalette().catch(swallow);
});

// 最近作品只读取索引，按需加载最多三张小图。离开首页或关掉预览时停止后续请求。
const gallery = q('#recent-art'), privacy = q('#art-privacy');
let hidden = false, epoch = 0, refreshTimer, pendingRefresh = false;
try { hidden = localStorage.getItem('studio.hideRecent') === 'true'; } catch { /* 临时会话 */ }
function empty(label, glyph) {
  gallery.innerHTML = `<button class="art-placeholder" data-jump="assets">${icon(glyph)}<span>${label}</span></button>`;
}
async function showRecent() {
  const request = ++epoch;
  if (S.page !== 'home') return;
  if (q('.modal-back') && !hidden) { pendingRefresh = true; return; }
  pendingRefresh = false;
  privacy.setAttribute('aria-pressed', String(hidden));
  privacy.title = hidden ? '显示作品预览' : '隐藏作品预览';
  privacy.setAttribute('aria-label', privacy.title);
  if (hidden) return empty('已隐藏预览，前往作品库查看', 'hide');
  const active = () => request === epoch && S.page === 'home' && !hidden;
  try {
    const result = await yz.assets.recent(3);
    if (!active()) return;
    if (!result?.ok) return empty('暂时无法读取最近作品', 'image');
    if (q('.modal-back')) { pendingRefresh = true; return; }
    const items = result.data.filter(a => a.kind === 'image' || a.kind === 'video');
    if (!items.length) return empty('生成后的图片和视频会出现在这里', 'image');
    gallery.dataset.items = items.length;
    const focused = document.activeElement?.dataset.recentId;
    gallery.innerHTML = items.map(a => {
      const format = a.format?.toUpperCase() || (a.kind === 'video' ? '视频' : '图片');
      const info = a.width && a.height ? `${a.width} × ${a.height}` : format;
      return `<button class="art-item" data-recent-id="${esc(a.id)}" title="${esc(a.name)}">
        <span class="art-poster">${icon(a.kind === 'video' ? 'play' : 'image')}</span>
        <span class="art-meta"><strong>${esc(a.name)}</strong><small>${esc(info)}</small></span>
      </button>`;
    }).join('');
    const cards = [...gallery.querySelectorAll('.art-item')];
    if (focused) cards.find(el => el.dataset.recentId === focused)?.focus({preventScroll:true});
    for (const [index, item] of items.entries()) {
      if (!active()) return;
      if (item.kind !== 'image') continue;
      const thumb = await yz.assets.thumbnail(item.id, {size: 512}).catch(() => null);
      if (!active() || !thumb?.ok || !thumb.data?.dataUrl) continue;
      const img = document.createElement('img');
      img.alt = ''; img.src = thumb.data.dataUrl;
      cards[index].querySelector('.art-poster').replaceChildren(img);
    }
  } catch { if (active()) empty('暂时无法读取最近作品', 'image'); }
}
gallery.onclick = e => {
  const el = e.target.closest('[data-recent-id]');
  if (el) S.openRecentAsset(el.dataset.recentId, el).catch(swallow);
};
privacy.onclick = () => {
  hidden = !hidden;
  try { localStorage.setItem('studio.hideRecent', String(hidden)); } catch { /* 仅本次生效 */ }
  showRecent();
};
document.addEventListener('yingzuo-page', () => {
  clearTimeout(refreshTimer);
  if (S.page === 'home') showRecent();
  else { ++epoch; gallery.replaceChildren(); }
});
yz.events.subscribe(e => {
  if (S.page === 'home' && e.type === 'tasks.changed' && e.data?.state === 'succeeded') {
    clearTimeout(refreshTimer); refreshTimer = setTimeout(showRecent, 800);
  }
});
new MutationObserver(() => {
  if (pendingRefresh && !q('.modal-back')) showRecent();
}).observe(document.body, {childList:true});
q('#home-refresh').addEventListener('click', showRecent);
showRecent();
})();
