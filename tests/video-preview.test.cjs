'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {skip, browserFixture} = require('./browser-helpers.cjs');
const {withVideoPreview, openVideoOutput} = require('../desktop/services/video-preview.cjs');
const {videoFileVersion} = require('../desktop/services/freevideo-workflows.cjs');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-video-preview-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const id = 'b'.repeat(20), taskId = randomUUID(), filename = taskId + '.mp4';
  const bytes = Buffer.concat([Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex'), Buffer.alloc(200000, 42)]);
  fs.mkdirSync(path.join(root, 'FreeVideo'));
  const file = path.join(root, 'FreeVideo', filename);
  fs.writeFileSync(file, bytes);
  const fileVersion = videoFileVersion(fs.statSync(file, {bigint: true}));
  const asset = {id, kind: 'video', format: 'mp4', rootId: 'output', path: file, size: bytes.length, taskId};
  const task = {id: taskId, kind: 'freevideo', state: 'succeeded', outputs: [{kind: 'video', type: 'output', subfolder: 'FreeVideo', filename, fileVersion}]};
  const route = withVideoPreview(() => new Response('static'), {
    getAsset: key => { if (key !== id) throw new Error('private ' + file); return asset; },
    getTask: () => task, getOutputRoot: () => root,
  });
  const request = (headers, method = 'GET', target = id) => route(new Request('yingzuo://app/video/' + target, {method, headers}));
  return {id, root, route, request, task, asset, file, bytes};
}

test('桌面作品视频按单一范围读取，支持后缀、拖动、HEAD 与流取消，静态资源仍交给原处理器', async t => {
  const f = setup(t);
  assert.equal(await (await f.route(new Request('yingzuo://app/desktop/workbench.js'))).text(), 'static');
  const head = await f.request({}, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal(head.headers.get('content-type'), 'video/mp4');
  assert.equal(head.headers.get('cache-control'), 'no-store');
  assert.equal(head.headers.get('content-length'), String(f.bytes.length));
  assert.equal(head.body, null);
  for (const [range, start, end] of [['bytes=0-0', 0, 0], ['bytes=3-101', 3, 101], ['bytes=-34', f.bytes.length - 34, f.bytes.length - 1],
    ['bytes=150000-', 150000, f.bytes.length - 1], ['bytes=170000-9999999', 170000, f.bytes.length - 1]]) {
    const response = await f.request({range});
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${f.bytes.length}`);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), f.bytes.subarray(start, end + 1));
  }
  const reader = (await f.request()).body.getReader();
  assert.ok((await reader.read()).value.byteLength < f.bytes.length);
  await reader.cancel();
  assert.deepEqual(Buffer.from(await (await f.request()).arrayBuffer()), f.bytes);
});

test('视频入口只接受当前任务的作品 ID，不接受越界、跨源、错绑、目录变更与多段请求', async t => {
  const f = setup(t);
  for (const range of ['bytes=4-3', 'bytes=-', 'bytes=-0', 'bytes=1-2,4-6', 'bytes=99999999-', 'x=0-12', 'bytes=0-999999999999999999']) {
    const denied = await f.request({range});
    assert.equal(denied.status, 416);
    assert.equal(denied.headers.get('content-range'), 'bytes */' + f.bytes.length);
  }
  for (const id of ['b'.repeat(19), 'a'.repeat(20), f.id + '?path=demo.mp4', 'dir/file.mp4', '%2e%2e%2fvideo.mp4']) {
    const denied = await f.request({}, 'GET', id);
    assert.equal(denied.status, 404);
    assert.equal(await denied.text(), '');
  }
  assert.equal((await f.request({origin: 'https://invalid.example'})).status, 403);
  assert.equal((await f.request({'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await f.request({}, 'POST')).status, 405);
  for (const [record, values] of [[f.asset, {rootId: 'input', taskId: randomUUID(), missing: true, path: path.join(f.root, 'other.mp4'), kind: 'image'}],
    [f.task, {kind: 'generate', state: 'running'}], [f.task.outputs[0], {subfolder: 'other', filename: 'unrelated.mp4', fileVersion: null}]]) {
    for (const [key, value] of Object.entries(values)) {
      const original = record[key]; record[key] = value;
      assert.equal((await f.request()).status, 404, key);
      record[key] = original;
    }
  }
  fs.appendFileSync(f.file, 'changed');
  assert.equal((await f.request()).status, 409);
});

test('已经打开的作品文件二次检查仍能检测到内容变更，文件删除后不再返回旧内容', async t => {
  const f = setup(t);
  const {handle, check} = await openVideoOutput({asset: f.asset, task: f.task, outputRoot: f.root});
  try {
    fs.appendFileSync(f.file, 'changed');
    await assert.rejects(check(), {code: 'CONFLICT'});
  } finally { await handle.close(); }
  fs.unlinkSync(f.file);
  assert.equal((await f.request()).status, 404);
});

test('视频结果从其他页面打开时恢复触发按钮焦点，离开再返回不唤起迟到的弹窗', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await page.evaluateOnNewDocument(() => {
    const base = window.yingzuo;
    window.yingzuo = new Proxy(base, {get(api, group) {
      if (group === 'supports') return () => false;
      return group === 'assets' ? new Proxy(api.assets, {get(a, key) { return key === 'get' ? async id => {
        if (id === 'delayed') await new Promise(resolve => { window.resolveVideo = resolve; });
        return {ok: true, data: {id, kind: 'video', name: '作品.mp4', format: 'mp4', size: 1024, path: 'output/作品.mp4'}};
      } : a[key]; }}) : api[group];
    }});
  });
  await page.reload();
  await shots.prepareScenario(page, 'home');
  await page.evaluate(() => { void window.yzShell.openVideoResult('ready', document.querySelector('#home-refresh')); });
  await page.waitForSelector('[data-v="close"]');
  assert.equal(await page.$('video, [data-v="open"], [data-v="reveal"]'), null);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.id === 'home-refresh');
  await page.evaluate(async () => {
    const open = window.yzShell.openVideoResult('delayed', document.querySelector('#home-refresh'));
    window.yzShell.showPage('assets');
    window.yzShell.showPage('home');
    window.resolveVideo();
    await open;
  });
  assert.equal(await page.$('.modal-back'), null);
  await shots.assertNoErrors(page);
});

test('作品详情可传递成功的输出图片给图生视频，非输出和未完成任务不提供入口', {skip}, async t => {
  const {page, shots} = await browserFixture(t);
  await shots.prepareScenario(page, 'assets');
  await page.evaluate(() => { window.yzShell.openVideo = () => {}; });
  await page.click('[data-asset="asset-1"]');
  await page.waitForSelector('[data-v="close"]');
  assert.equal(await page.$('[data-v="first"]'), null);
  await page.keyboard.press('Escape');
  await page.evaluateOnNewDocument(() => {
    const base = window.yingzuo;
    window.yingzuo = new Proxy(base, {get(api, group) {
      return group === 'assets' ? new Proxy(api.assets, {get(a, key) { return key === 'get' ? async id => {
        const result = await a.get(id);
        result.data.rootId = 'output';
        result.data.task.state = window.pendingFrame ? 'submitted' : 'succeeded';
        return result;
      } : a[key]; }}) : api[group];
    }});
  });
  await page.reload();
  await shots.prepareScenario(page, 'assets');
  await page.evaluate(() => {
    window.yzShell.openVideo = a => { window.frame = {id: a.id, closed: !document.querySelector('.modal-back')}; };
  });
  await page.click('[data-asset="asset-1"]');
  await page.waitForSelector('[data-v="first"]');
  await page.click('[data-v="first"]');
  assert.deepEqual(await page.evaluate(() => window.frame), {id: 'asset-1', closed: true});
  await page.evaluate(() => { window.pendingFrame = true; });
  await page.click('[data-asset="asset-1"]');
  await page.waitForSelector('[data-v="close"]');
  assert.equal(await page.$('[data-v="first"]'), null);
  await shots.assertNoErrors(page);
});
