'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {browserFixture, skip} = require('./browser-helpers.cjs');

test('after stopping, the service card replaces an older probe and retries an unconfirmed endpoint', {skip}, async t => {
  const {page} = await browserFixture(t);
  await page.evaluateOnNewDocument(() => {
    const api = window.yingzuo;
    window.probeTest = {stopped: false, afterStop: 0};
    const state = window.probeTest;
    const response = comfy => ({ok: true, data: {comfy, lmstudio: {summary: 'offline'}}});
    const ready = response({summary: 'ready', ownership: 'owned'});
    const services = {
      async status() {
        if (state.hold) {
          state.hold = false;
          return new Promise(resolve => { state.finishOld = () => resolve(ready); });
        }
        if (!state.stopped) return ready;
        return response({summary: ++state.afterStop === 1 ? 'unknown' : 'offline'});
      },
      async stopComfy() { state.stopped = true; return {ok: true, data: {stopped: true}}; },
    };
    window.yingzuo = new Proxy(api, {get: (target, key) => key === 'services' ? services : target[key]});
  });
  await page.reload();
  await page.waitForSelector('#service-cards [data-svc="stopComfy"]');
  await page.evaluate(() => { window.probeTest.hold = true; });
  await page.click('#home-refresh');
  await page.waitForFunction(() => !!window.probeTest.finishOld);
  await page.click('#service-cards [data-svc="stopComfy"]');
  await page.click('[data-x="yes"]');
  await page.waitForFunction(() => window.probeTest.stopped);
  await page.evaluate(() => window.probeTest.finishOld());
  await page.waitForFunction(() => document.querySelector('#service-cards .badge').textContent === '状态未确认');
  assert.equal(await page.$('#service-cards [data-svc="startComfy"]'), null);
  await page.waitForSelector('#service-cards [data-svc="startComfy"]');
  assert.equal(await page.$eval('#service-cards .badge', el => el.textContent), '未运行');
  assert.equal(await page.evaluate(() => window.probeTest.afterStop), 2);
});
