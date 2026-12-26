'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {setup} = require('./review-helpers.cjs');
const {browserFixture, skip} = require('./browser-helpers.cjs');
const {EventBus} = require('../desktop/core/events.cjs');
const {createLocks} = require('../desktop/core/locks.cjs');
const {createApi} = require('../desktop/services/api.cjs');
const {createVideoWorkflows} = require('../desktop/services/freevideo-workflows.cjs');

const geometry = {width: 384, height: 256, fps: 24, frames: 39, seconds: 1.625};
function workspace(t, {acceptance = false, autoStart = true} = {}) {
  const f = setup(t), {db, svc, layout, editor, configRepo, dir} = f;
  const output = path.join(dir, 'output');
  fs.mkdirSync(output);
  configRepo.config.freevideo = {root: dir, autoStart};
  configRepo.derived = () => ({output});
  configRepo.update = p => Object.assign(configRepo.config.freevideo, p.freevideo);
  const calls = [], media = [];
  let online = false;
  const status = async () => ({ready: online, owned: online, configured: true, state: online ? 'ready' : 'offline', queue: {}});
  const videoProcess = {
    status, owned: () => online,
    async start() { online = true; calls.push('start'); return status(); },
    async stop() { online = false; calls.push('stop'); return status(); },
  };
  const backend = {
    status,
    async plan(spec) { calls.push('plan'); return {geometry, sampling: {total_steps: 11}, spec, privatePath: dir}; },
    async upload(file) { media.push(file); return file.name; },
    async submit() { calls.push('submit'); return {id: 'j123456789abc'}; },
    async job(id) { return {id, status: 'succeeded', result: {library_id: '2026-12-01/' + 'a'.repeat(32), ...geometry}}; },
    async download(key, dest) { fs.writeFileSync(dest, 'clip'); return {bytes: 4}; },
  };
  Object.assign(svc.freevideo, createVideoWorkflows({configRepo, layout, db, createClient: () => backend}));
  const api = createApi({taskService: svc, editor, db, layout, configRepo, acceptance, videoProcess,
    locks: createLocks(), events: new EventBus(), electron: {shell: {}}, logger: {info() {}, warn() {}}});
  const {tabId, revision} = svc.freevideo.list()[0];
  const req = {tabId, expectedRevision: revision, values: {prompt: '山泉', seconds: 1.625, width: 384, height: 256}};
  return {...f, api: api.methods, dispatch: api.dispatch, calls, req, media};
}

test('桌面 IPC 可读取视频状态并提交，未公开的视频命令仍被拒绝', async t => {
  const {dispatch, svc, req} = workspace(t);
  svc.queue.pause();
  const ipc = (method, ...args) => dispatch({requestId: 'test-video', method, args});
  const status = await ipc('video.status');
  assert.equal(status.ok, true, status.error?.message);
  assert.equal(status.data.revision, req.expectedRevision);
  const run = await ipc('video.run', req);
  assert.equal(run.ok, true, run.error?.message);
  assert.equal((await ipc('video.recent')).data[0].id, run.data.taskId);
  assert.equal((await ipc('video.exec')).error.code, 'FORBIDDEN');
});

test('桌面视频与 MCP 共用队列，查看及暂停不启动，恢复后按需启动并关联成片', async t => {
  const {api, svc, calls, req, settle} = workspace(t);
  assert.equal((await api['video.status']()).autoStart, true);
  const info = await svc.freevideo.describe(req.tabId);
  assert.equal(info.ready, false);
  assert.equal(info.autoStart, true);
  await assert.rejects(api['video.plan'](req), {code: 'SERVICE_UNAVAILABLE'});
  svc.queue.pause();
  const {taskId} = await api['video.run'](req);
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(svc.tasks.get(taskId).state, 'queued');
  await assert.rejects(api['settings.update']({freevideo: {autoStart: false}}), {code: 'INVALID_STATE'});
  svc.queue.resume();
  await settle();
  const task = svc.tasks.get(taskId);
  assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
  assert.deepEqual(calls, ['start', 'plan', 'submit']);
  await api['assets.linkTask'](taskId);
  const [row] = api['video.recent']();
  assert.equal(row.seq, task.seq);
  assert.ok(row.finishedAt && row.assetId);
  assert.equal(row.seconds, geometry.seconds);
  assert.equal(row.progress.value, 100);
  assert.equal(svc.tasks.isMcpSubmission(taskId), false);
  await assert.rejects(api['settings.update']({freevideo: {root: path.resolve('assets')}}), {code: 'INVALID_STATE'});
  await api['video.stop']();
  assert.equal(calls.at(-1), 'stop');
  assert.equal((await api['settings.update']({freevideo: {root: path.resolve('assets')}})).autoStart, false);
  await assert.rejects(api['video.run'](req), {code: 'REVISION_MISMATCH'});
});

test('本机首尾帧和参考图复用同一份素材，预检仅返回几何与步数，篡改后拒绝上传', async t => {
  const {api, req, svc, calls, media} = workspace(t, {autoStart: false});
  await assert.rejects(api['video.run'](req), {code: 'SERVICE_UNAVAILABLE'});
  await api['video.start']();
  const ref = svc.refs.importFile(path.resolve(__dirname, '../assets/icon-256.png'));
  const first = 'ref:' + ref.id;
  const values = {...req.values, firstAssetId: first, lastAssetId: first, referenceAssetIds: [first]};
  const tabId = 'freevideo:i2v', input = {...req, tabId, values};
  await assert.rejects(svc.freevideo.build(tabId, req.expectedRevision, values), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(api['video.referenceThumbnail']('ref:../abc.png'), {code: 'INVALID_ARGUMENT'});
  assert.deepEqual(await api['video.plan'](input), {...geometry, steps: 11});
  assert.deepEqual(calls, ['start', 'plan']);
  assert.equal(media.length, 1);
  assert.equal(media[0].name, ref.id);
  const file = svc.freevideo.referencePath(first);
  fs.writeFileSync(file, Buffer.alloc(media[0].bytes.length));
  await assert.rejects(api['video.plan'](input), {code: 'INVALID_ARGUMENT'});
  assert.equal(media.length, 1);
  assert.deepEqual(api['video.recent'](), []);
});

test('WebUI 不允许更改视频服务配置、启动进程或通过队列间接拉起服务', async t => {
  const {api, req, calls} = workspace(t, {acceptance: true});
  assert.equal((await api['video.status']()).autoStart, false);
  assert.throws(() => api['video.start'](), {code: 'FORBIDDEN'});
  await assert.rejects(api['video.stop'](), {code: 'FORBIDDEN'});
  await assert.rejects(api['settings.update']({freevideo: {autoStart: true}}), {code: 'FORBIDDEN'});
  await assert.rejects(api['video.run'](req), {code: 'SERVICE_UNAVAILABLE'});
  assert.deepEqual(calls, []);
});

test('视频页窄窗口操作，选作品、预检、切页保留草稿、文生视频不带隐含首帧', {skip}, async t => {
  const {page, shots} = await browserFixture(t, {videoStatus: {
    configured: true, ready: false, state: 'offline', autoStart: true, outputConfigured: true, revision: 518,
  }});
  await page.setViewport({width: 1050, height: 700});
  await page.click('[data-page=video]');
  await page.waitForSelector('#clip-run:enabled');
  await page.type('#clip-prompt', '山谷薄雾');
  await page.click('[data-clip-mode=i2v]');
  await page.click('#clip-run');
  await page.waitForFunction(() => document.querySelector('#clip-note').dataset.error === 'true');
  await page.click('[data-pick-clip=first]');
  await page.waitForSelector('[data-slot="0"]');
  await page.click('[data-slot="0"]');
  await page.waitForSelector('[data-clip-thumb] img');
  await page.select('#clip-aspect', 'custom');
  await page.click('#clip-plan');
  await page.waitForFunction(() => document.querySelector('#clip-note').textContent.includes('107 帧'));
  await page.click('[data-page=home]');
  await page.click('[data-page=video]');
  assert.equal(await page.$eval('#clip-prompt', el => el.value), '山谷薄雾');
  await page.click('[data-clip-mode=t2v]');
  await page.click('#clip-run');
  await page.waitForFunction(() => document.querySelector('#clip-note').textContent.includes('#18'));
  const calls = await page.evaluate(() => window.__yzCalls.filter(([key]) => ['video.run','video.plan','video.start'].includes(key)));
  assert.deepEqual(calls.map(c => c[0]), ['video.start','video.plan','video.run']);
  const plan = calls[1][1][0], run = calls[2][1][0];
  assert.equal(plan.tabId, 'freevideo:i2v');
  assert.ok(plan.values.firstAssetId);
  assert.equal(run.expectedRevision, 518);
  assert.equal(run.tabId, 'freevideo:t2v');
  assert.deepEqual(run.values, {prompt: '山谷薄雾', width: 1344, height: 768, seconds: 4, quality: 'light'});
  assert.equal(await page.$eval('#clip-form', el => el.scrollWidth <= el.clientWidth + 1), true);
  await shots.assertNoErrors(page);
});
