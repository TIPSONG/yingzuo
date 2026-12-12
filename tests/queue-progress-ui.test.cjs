'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {skip, browserFixture} = require('./browser-helpers.cjs');

test('队列进度只更新运行行，慢查询不会回退进度或覆盖暂停状态', {skip}, async t => {
  const {page} = await browserFixture(t);
  await page.evaluateOnNewDocument(() => {
    const listeners = [], api = window.yingzuo;
    const rows = Array.from({length: 200}, (_, i) => ({
      id: String(i), seq: 200 - i, workflowId: 'demo', state: i ? 'queued' : 'running',
      timestamps: {createdAt: '2026-12-01T00:00:00Z'},
    }));
    window.emit = (type, data, resourceId = '0') => listeners.forEach(fn => fn({type, data, resourceId}));
    window.requests = 0;
    const list = async () => {
      window.requests++;
      const snapshot = structuredClone({ok: true, data: {tasks: rows, queue: {paused: false}}});
      if (window.hold) await new Promise(resolve => { window.release = resolve; });
      return snapshot;
    };
    window.yingzuo = new Proxy(api, {get(base, group) {
      if (group === 'events') return {subscribe: fn => listeners.push(fn)};
      if (group === 'tasks') return new Proxy(base.tasks, {get: (tasks, method) => method === 'list' ? list : tasks[method]});
      return base[group];
    }});
  });
  await page.reload();
  await page.click('#nav [data-page="queue"]');
  await page.waitForSelector('#queue-list [data-cancel="199"]', {visible: true});
  const stats = await page.evaluate(async () => {
    const list = document.querySelector('#queue-list'), first = list.firstElementChild;
    const button = list.querySelector('[data-cancel="99"]');
    button.focus();
    const scroller = list.closest('.page'), start = button.getBoundingClientRect().top;
    let replacements = 0;
    const observer = new MutationObserver(changes => { replacements += changes.length; });
    observer.observe(list, {childList: true});
    const before = requests;
    for (let i = 0; i < 4; i++) {
      emit('queue.state', {waiting: i % 2 ? null : 'backend'});
      for (let j = 1; j <= 25; j++) emit('tasks.progress', {progress: {node: '<b>7</b>', value: i * 25 + j, max: 120}});
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    emit('tasks.progress', {progress: {cachedNodes: ['7']}});
    observer.disconnect();
    return {requests: requests - before, replacements, sameRow: first === list.firstElementChild,
      focused: document.activeElement === button, scrolled: scroller.scrollTop > 0 && Math.abs(button.getBoundingClientRect().top - start) < 1,
      value: list.querySelector('progress')?.value, escaped: list.firstElementChild.textContent.includes('<b>7</b>')};
  });
  assert.deepEqual(stats, {requests: 0, replacements: 0, sameRow: true, focused: true, scrolled: true, value: 100, escaped: true});

  // 手动刷新拿到旧快照，返回前已有新的进度及队列事件。
  await page.evaluate(() => { window.hold = true; });
  await page.click('#queue-refresh');
  await page.waitForFunction(() => typeof window.release === 'function');
  const state = await page.evaluate(async () => {
    emit('tasks.progress', {progress: {node: '8', value: 5, max: 16}});
    emit('queue.state', {paused: true});
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    const progress = document.querySelector('#queue-list progress');
    const result = {value: progress?.value, max: progress?.max, paused: document.querySelector('#queue-state').textContent.includes('已暂停')};
    emit('tasks.progress', {progress: {node: '9', value: null, max: null}});
    return {...result, hidden: !document.querySelector('#queue-list progress')?.getClientRects().length};
  });
  assert.deepEqual(state, {value: 5, max: 16, paused: true, hidden: true});
  await page.evaluate(() => emit('tasks.progress', {progress: {value: 9, max: 20}}));
  assert.equal(await page.$eval('.task-progress span', el => el.textContent), '45% · 9 / 20');
  assert.deepEqual(page.captureErrors, []);
});
