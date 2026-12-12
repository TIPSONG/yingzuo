'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {browserFixture, skip} = require('./browser-helpers.cjs');

test('dashboard shares its startup snapshot, handles late drafts and keeps controls stable across status events', {skip}, async t => {
  const {page} = await browserFixture(t);
  await page.evaluateOnNewDocument(() => {
    const api = window.yingzuo, desk = window.yingzuoDesktop;
    const listeners = [];
    window.publish = event => listeners.forEach(fn => fn(event));
    window.yingzuo = new Proxy(api, {get(target, key) {
      if (key === 'events') return {subscribe: fn => listeners.push(fn)};
      if (key === 'maintenance') return {async info() {
        const response = await target.maintenance.info();
        response.data.sequence = 0;
        response.data.disk = [{path: '<em>cache</em>', error: '<b>error</b>'}];
        return response;
      }};
      return target[key];
    }});
    const boot = desk.boot;
    desk.boot = async () => {
      const result = await boot();
      await new Promise(resolve => { window.finishBoot = resolve; });
      result.state.tabs = [{id: 'late', title: '迟到的草稿', mode: 'graph'}];
      return result;
    };
  });
  await page.reload();
  await page.waitForFunction(() => window.finishBoot && document.querySelector('#data-info button'));
  assert.equal(await page.evaluate(() => window.__yzFixture.calls.filter(([m]) => m === 'maintenance.info').length), 1);
  assert.equal(await page.$('#data-info em, #data-info b'), null);
  await page.evaluate(() => window.finishBoot());
  await page.waitForSelector('#recent-tabs [data-open-tab="late"]');
  const state = await page.evaluate(async () => {
    const {data} = await window.yingzuo.services.status();
    const button = document.querySelector('#service-cards [data-svc="stopComfy"]');
    const tab = document.querySelector('#tabs [data-tab="late"]');
    button.focus();
    window.publish({sequence: 1, type: 'services.status', data});
    window.publish({sequence: 3, type: 'services.status', data: {...data, lmstudio: {summary: 'offline'}}});
    window.publish({sequence: 2, type: 'services.status', data: {...data, comfy: {summary: 'offline'}}});
    renderState();
    return {focus: button === document.activeElement, tab: tab.isConnected,
      badges: [...document.querySelectorAll('#service-cards .badge')].map(b => b.textContent)};
  });
  assert.deepEqual(state, {focus: true, tab: true, badges: ['已就绪', '未运行']});
});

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
