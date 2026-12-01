'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {skip, browserFixture} = require('./browser-helpers.cjs');

test('switching template sources cannot import a stale card or retain a source-specific category', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await page.evaluateOnNewDocument(() => {
    const original = window.yingzuo;
    const ok = data => ({ok: true, data});
    const sources = [{id: 'a', name: 'Source A'}, {id: 'b', name: 'Source B'}];
    const imports = window.testImports = [];
    const handlers = {
      onlineSources: async () => ok(sources),
      browseOnline: async (id, {category, query}) => {
        if (id === 'b') {
          const failed = await new Promise(resolve => { window.releaseIndex = resolve; });
          if (failed) return {ok: false, error: {message: 'Source B unavailable'}};
        }
        const source = sources.find(s => s.id === id);
        const item = {name: 'shared', title: source.name + ' workflow', category: id, tags: [], models: [], openSource: true};
        const items = (!category || category === id) && item.title.includes(query) ? [item] : [];
        return ok({source, items, total: items.length, categories: [id], limit: 24, offset: 0, nextOffset: null, cachedAt: 0});
      },
      onlineThumbnail: async () => ok({dataUrl: null}),
      importFromSource: async (id, name) => { imports.push([id, name]); return ok({template: {name}, notes: []}); },
    };
    window.yingzuo = new Proxy(original, {get: (obj, key) => key === 'templates'
      ? new Proxy(obj.templates, {get: (api, method) => handlers[method] ?? api[method]}) : obj[key]});
  });
  await page.reload();
  await page.click('#nav [data-page="templates"]');
  await page.click('#tpl-browse');
  const card = '#ob-list [data-oimport]';
  await page.waitForSelector(card);
  await page.select('#ob-cat', 'a');
  await page.waitForFunction(() => document.querySelector('#ob-info').textContent.includes('Source A'));
  await page.select('#ob-src', 'b');
  await page.waitForFunction(() => typeof window.releaseIndex === 'function');
  if (await page.$(card + ':enabled')) await page.click(card + ':enabled');
  assert.deepEqual(await page.evaluate(() => window.testImports), [], 'a previous source card must not import from the new source');

  await page.evaluate(() => window.releaseIndex());
  await page.waitForFunction(() => document.querySelector('#ob-info').textContent.includes('Source B'));
  assert.equal(await page.$eval('#ob-cat', el => el.value), '');
  assert.match(await page.$eval('#ob-list', el => el.textContent), /Source B workflow/);
  await page.click(card);
  assert.deepEqual(await page.evaluate(() => window.testImports), [['b', 'shared']]);

  await page.select('#ob-src', 'a');
  await page.waitForSelector(card);
  await page.select('#ob-src', 'b');
  await page.select('#ob-src', 'a');
  await page.waitForSelector(card);
  await page.evaluate(() => window.releaseIndex(true));
  assert.match(await page.$eval('#ob-info', el => el.textContent), /Source A/);
  await page.type('#ob-q', 'absent');
  await page.waitForSelector('#ob-list .empty-state');
  assert.match(await page.$eval('#ob-info', el => el.textContent), /共 0 个\s*·/);
  assert.equal(await page.$$eval('#ob-prev:disabled, #ob-next:disabled', els => els.length), 2);
  await page.select('#ob-src', 'b');
  await page.click('.modal [data-x="close"]');
  await page.evaluate(() => window.releaseIndex(true));
  assert.equal(await page.$('#ob-info'), null);
  await shots.assertNoErrors(page);
});
