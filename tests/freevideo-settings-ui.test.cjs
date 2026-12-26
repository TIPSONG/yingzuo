'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {ConfigRepository, defaults} = require('../desktop/repositories/config-repo.cjs');
const {skip, browserFixture} = require('./browser-helpers.cjs');

test('FreeVideo 默认停用，旧配置升级保留路径，拒绝非本机绝对目录', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-video-settings-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'config.json'), old = defaults();
  delete old.freevideo;
  fs.writeFileSync(file, JSON.stringify(old));
  const repo = new ConfigRepository(file);
  assert.deepEqual(repo.load().config.freevideo, {root: '', autoStart: false});
  const root = path.join(dir, '视频 FreeVideo');
  repo.update({freevideo: {root}});
  repo.update({mcp: {enabled: true}});
  for (const invalid of ['relative', 'D:freevideo', '\\\\server\\share', '//server/share', 'https://host', root + '\0x', null]) {
    assert.throws(() => repo.update({freevideo: {root: invalid}}), e => e.code === 'INVALID_ARGUMENT');
  }
  assert.equal(new ConfigRepository(file).load().config.freevideo.root, root);
  assert.equal(repo.update({freevideo: {root: ''}}).config.freevideo.root, '');
  assert.equal(repo.config.mcp.enabled, true);
});

test('设置页共用 MCP，留空、手输和选择 FreeVideo 目录均不覆盖其他设置', {skip}, async t => {
  const {page, shots} = await browserFixture(t, {skin: 'nasa-punk', theme: 'light'});
  await page.setViewport({width: 1050, height: 700});
  await shots.prepareScenario(page, 'settings');
  const input = '[data-key="freevideo.root"]';
  assert.equal(await page.$eval(input, el => el.value), '');
  await page.click('[data-key="mcp.enabled"]');
  await page.click('#settings-save');
  await page.waitForFunction(() => window.__yzFixture.savedSettings.config.mcp.enabled);
  assert.equal(await page.evaluate(() => 'freevideo' in window.__yzCalls.find(([m]) => m === 'settings.update')[1][0]), false);
  const root = 'D:\\视频项目\\FreeVideo';
  await page.locator(input).fill(root);
  await page.click('#settings-save');
  await page.waitForFunction(root => window.__yzFixture.savedSettings.config.freevideo?.root === root, {}, root);
  await page.$eval(input, el => el.scrollIntoView({block: 'center'}));
  const field = await page.$eval(input, el => {
    const group = el.closest('fieldset');
    return {mcp: !!group.querySelector('[data-mcp-state]'), hint: el.closest('label').textContent,
      fits: group.scrollWidth <= group.clientWidth && group.getBoundingClientRect().right <= innerWidth};
  });
  assert.equal(field.mcp && field.fits, true);
  assert.match(field.hint, /共用同一接口/);
  await page.click('[data-pick="freevideo.root"]');
  await page.waitForFunction(() => document.querySelector('[data-key="freevideo.root"]').value === 'D:\\picked\\root');
  assert.deepEqual(await page.evaluate(() => window.__yzCalls.find(([m]) => m === 'settings.pickPath')[1]), ['freevideo.root']);
  await page.click(input);
  await page.keyboard.down('Control');
  await page.keyboard.press('a');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  assert.equal(await page.$eval(input, el => el.value), '');
  await page.click('#settings-save');
  await page.waitForFunction(() => window.__yzFixture.savedSettings.config.freevideo?.root === '');
  assert.equal(await page.evaluate(() => window.__yzFixture.savedSettings.config.mcp.enabled), true);
  await shots.assertNoErrors(page);
});

test('视频作品显示队列数量，桌面只用作品 ID 打开或定位，浏览器不展示系统操作', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await page.evaluateOnNewDocument(() => {
    const original = window.yingzuo, ok = data => ({ok: true, data});
    const video = {id: 'video-1', kind: 'video', name: '短片.mp4', path: 'D:\\output\\短片.mp4', format: 'mp4', taskId: 't-1', size: 10485760};
    window.videoOps = [];
    const assets = {
      list: async () => ok({items: [video], total: 1, nextOffset: null}),
      get: async () => ok(video),
      openFile: async (...args) => ok(window.videoOps.push(['open', ...args])),
      revealFile: async (...args) => ok(window.videoOps.push(['reveal', ...args])),
    };
    const tasks = {list: async opts => {
      const result = await original.tasks.list(opts);
      result.data.tasks.at(-1).outputs = [{kind: 'image'}, {kind: 'video'}, {kind: 'video'}];
      if (!window.lostJobs) return result;
      const unknown = {...result.data.tasks[0], kind: 'freevideo', state: 'unknown', outputs: [], workflowTitle: 'FreeVideo · 文生视频'};
      result.data.tasks.push({...unknown, id: 'video-lost', comfyPromptId: null}, {...unknown, id: 'video-check', comfyPromptId: 'freevideo:job1'});
      return result;
    }};
    window.yingzuo = new Proxy(original, {get(base, key) {
      if (key === 'supports') return async () => !window.webMode;
      const override = key === 'tasks' ? tasks : key === 'assets' ? assets : null;
      return override ? new Proxy(base[key], {get: (api, name) => override[name] ?? api[name]}) : base[key];
    }});
  });
  await page.reload();
  await shots.prepareScenario(page, 'queue');
  assert.match(await page.$eval('#queue-list', el => el.textContent), /1 张图 · 2 个视频/);
  await page.evaluate(() => { window.lostJobs = true; });
  await page.click('#queue-refresh');
  await page.waitForSelector('[data-recheck="video-check"]');
  assert.match(await page.$eval('#queue-list', el => el.textContent), /请先在 FreeVideo 中查看生成记录/);
  assert.equal(await page.$('[data-recheck="video-lost"]'), null);
  await page.click('[data-retry="video-lost"]');
  await page.waitForSelector('[data-x="no"]');
  assert.match(await page.$eval('.modal', el => el.textContent), /可能重复生成/);
  await page.click('[data-x="no"]');
  await page.evaluate(() => { window.lostJobs = false; });
  await page.click('#queue-refresh');
  await page.waitForSelector('[data-recheck="video-check"]', {hidden: true});
  await shots.prepareScenario(page, 'assets');
  const card = '[data-asset="video-1"]';
  assert.match(await page.$eval(card, el => el.textContent), /视频 · MP4/);
  assert.match(await page.$eval('#as-count', el => el.textContent), /1 件作品/);
  await page.click(card);
  await page.waitForSelector('[data-v="open"]');
  assert.equal(await page.$('[data-v="fav"], [data-v="share"]'), null);
  await page.click('[data-v="open"]');
  await page.click('[data-v="reveal"]');
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => window.videoOps), [['open', 'video-1'], ['reveal', 'video-1']]);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.asset), 'video-1');
  await page.evaluate(() => { window.webMode = true; });
  await page.click(card);
  await page.waitForSelector('[data-v="close"]');
  assert.equal(await page.$('[data-v="open"], [data-v="reveal"]'), null);
  assert.match(await page.$eval('.modal', el => el.textContent), /桌面版/);
  await shots.assertNoErrors(page);
});
