'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {browserFixture, skip} = require('./browser-helpers.cjs');

async function palette(page) {
  await page.keyboard.down('Control');
  await page.keyboard.press('k');
  await page.keyboard.up('Control');
  await page.waitForSelector('#studio-query', {visible:true});
}

test('Studio: keyboard navigation, dismiss and search from another page', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await page.focus('#studio-search');
  await palette(page);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.$eval('[data-choice][aria-selected=true]', e => e.dataset.choice), '1');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.id === 'studio-search');
  await page.click('#studio-search');
  await page.type('#studio-query', 'FreeVideo');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#page-video', {visible:true});
  assert.equal(await page.$eval('#nav [aria-current=page]', e => e.dataset.page), 'video');
  await palette(page);
  await page.keyboard.press('Enter');
  await page.waitForSelector('#start', {visible:true});
  await page.click('#start-close');
  await page.waitForSelector('#start', {hidden:true});
  await shots.assertNoErrors(page);
});

test('Studio: recent art viewer restores focus, hidden previews stay private across reloads', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await page.click('#recent-art [data-recent-id]');
  await page.waitForSelector('.viewer img');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement.dataset.recentId);
  await page.click('#art-privacy');
  await page.reload({waitUntil:'load'});
  await shots.waitReady(page, 'home');
  assert.equal(await page.$eval('#art-privacy', e => e.getAttribute('aria-pressed')), 'true');
  assert.equal(await page.$('#recent-art img'), null);
  assert.equal(await page.evaluate(() => window.__yzCalls.some(([op]) => ['assets.recent','assets.thumbnail'].includes(op))), false);
  await page.click('#art-privacy');
  await page.waitForSelector('#recent-art img');
  await page.click('#nav [data-page=assets]');
  await shots.waitReady(page, 'assets');
  assert.equal(await page.$('#recent-art img'), null);
  await shots.assertNoErrors(page);
});

test('Studio: compact title bar and collapsed navigation keep working in narrow NASA light window', {skip}, async t => {
  const {page, shots} = await browserFixture(t, {theme:'light',skin:'nasa-punk'});
  await page.setViewport({width:1050, height:700});
  assert.equal(await page.evaluate(() => {
    const box = sel => document.querySelector(sel).getBoundingClientRect();
    return box('.titlebar-title').right < box('#rail-toggle').left &&
      box('#templates button:nth-child(3)').bottom <= box('#templates').bottom + 1 &&
      box('.side-bottom').bottom <= innerHeight &&
      document.querySelector('#page-home').scrollWidth <= document.querySelector('#page-home').clientWidth;
  }), true);
  await page.click('#rail-toggle');
  assert.equal(await page.$eval('#rail-toggle', el => el.getAttribute('aria-expanded')), 'false');
  await page.click('#nav [data-page=queue]');
  await shots.waitReady(page, 'queue');
  await page.click('#rail-toggle');
  await page.click('#shortcut-toggle');
  assert.equal(await page.$eval('#templates', el => el.hidden), true);
  await page.click('#shortcut-toggle');
  await page.waitForSelector('#templates button', {visible:true});
  await shots.assertNoErrors(page);
});

test('Studio: video settings jump waits for first load and section links retain edits', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await page.click('[data-entry=video]');
  const target = '#page-video [data-vop=settings]';
  await page.waitForSelector(target, {visible:true});
  await page.click(target);
  await shots.waitReady(page, 'settings');
  await page.waitForFunction(() => document.querySelector('#settings-index [aria-current]')?.textContent === 'FreeVideo');
  const field = '[data-key="freevideo.root"]';
  const value = 'D:\\video-test';
  await page.locator(field).fill(value);
  await page.click('#settings-index button:first-child');
  assert.equal(await page.$eval('#settings-index [aria-current]', el => el.textContent), '外观');
  assert.equal(await page.$eval(field, el => el.value), value);
  assert.equal(await page.evaluate(() => window.__yzCalls.some(([op]) => op === 'settings.update')), false);
  await shots.assertNoErrors(page);
});
