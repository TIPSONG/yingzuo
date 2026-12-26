'use strict';
// 真实 SQLite 与队列，两个后端均为替身，不调用本机 GPU。
const test = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate: tick} = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Database} = require('../desktop/repositories/database.cjs');
const {TaskRepository, SnapshotStore} = require('../desktop/repositories/task-repo.cjs');
const {QueueService} = require('../desktop/services/queue-service.cjs');
const {Mutex} = require('../desktop/core/locks.cjs');
const {AppError} = require('../desktop/core/errors.cjs');
const {TASK_KINDS} = require('../shared/schema.cjs');

const video = () => ({kind: 'freevideo', workflowId: 'video:test', inputRevision: 8, snapshot: {freevideo: {prompt: '海浪', seed: 31}}});
const image = () => ({workflowId: 'photo', snapshot: {apiPrompt: {1: {class_type: 'Test', inputs: {}}}}});
const output = [{kind: 'video', filename: 'sea.mp4'}];
const progress = {value: 1, max: 4, node: 'sample'};
async function until(fn) {
  for (let i = 0; i < 100 && !fn(); i++) await tick();
  assert.ok(fn(), '等待队列状态变更超时');
}
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-fv-q-'));
  const db = Database.open(path.join(dir, 'q.sqlite'));
  const tasks = new TaskRepository(db, new SnapshotStore(path.join(dir, 'task-snapshots')));
  const submitted = [], finished = [], cancelled = [];
  const gpuLock = new Mutex('GPU');
  const client = {
    async queue() { return {queue_pending: [], queue_running: []}; },
    async submit({promptId}) { submitted.push('image'); return {prompt_id: promptId}; },
    async history(id) { return {[id]: {status: {status_str: 'success', completed: true}, outputs: {}}}; },
  };
  const fv = {
    async busy() { return false; },
    async prepare(_task, snapshot, token) { token.throwIfCancelled(); return snapshot.freevideo; },
    async submit(_task, spec) { submitted.push(spec); return {prompt_id: 'freevideo:j' + submitted.length}; },
    async check() { return {state: 'succeeded', outputs: output}; },
    async cancel(task) { cancelled.push(task.comfyPromptId); },
  };
  const q = new QueueService({tasks, client: () => client, gpuLock, clientId: 'test', freevideo: fv, sleep: tick, onTerminal: task => finished.push(task.id)});
  t.after(() => { q.stop(); db.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  return {tasks, q, client, fv, gpuLock, submitted, finished, cancelled, settle: () => until(() => !q.pumping && !q.followers.size)};
}

test('图像与视频共用 FIFO、GPU 锁与批量校验，视频只接收独立后端进度', async t => {
  const {tasks, q, fv, gpuLock, submitted, finished, settle} = setup(t);
  assert.ok(TASK_KINDS.includes('freevideo'));
  assert.throws(() => q.enqueue({snapshot: video().snapshot}), {code: 'INVALID_ARGUMENT'});
  assert.throws(() => q.enqueueGroup([image(), {...video(), snapshot: image().snapshot}]), {code: 'INVALID_ARGUMENT'});
  assert.equal(tasks.list().length, 0);
  const pending = Promise.withResolvers();
  let checks = 0;
  fv.check = async () => ++checks === 1 ? {state: 'running', progress} : pending.promise;
  const [a, b, c] = q.enqueueGroup([image(), video(), image()]);
  await until(() => checks === 2);
  assert.equal(gpuLock.holder, 'task:' + b.id);
  assert.deepEqual(submitted, ['image', video().snapshot.freevideo]);
  const pid = tasks.get(b.id).comfyPromptId;
  assert.equal(pid, 'freevideo:j2');
  q.handleSocketEvent({type: 'progress', data: {prompt_id: pid, value: 999}});
  assert.deepEqual(tasks.get(b.id).progress, progress);
  pending.resolve({state: 'succeeded', outputs: output});
  await settle();
  assert.deepEqual(finished, [a.id, b.id, c.id]);
  assert.deepEqual(tasks.get(b.id).outputs, output);
  assert.equal(gpuLock.locked, false);
});

test('图像服务离线不阻塞视频，两个后端有外部任务时均等待', async t => {
  const {tasks, q, fv, client, submitted, settle} = setup(t);
  let v = 0, i = 0;
  fv.busy = async () => ++v === 1;
  client.queue = async () => {
    if (++i === 1) return {queue_running: [[1, 'other']], queue_pending: []};
    throw new Error('图像端离线');
  };
  const a = q.enqueue(video());
  await settle();
  assert.equal(v, 3);
  assert.equal(i, 2);
  assert.equal(tasks.get(a.id).state, 'succeeded');
  q.client = () => { throw new Error('未配置图像服务'); };
  const b = q.enqueue(video());
  await settle();
  assert.equal(tasks.get(b.id).state, 'succeeded');
  assert.equal(submitted.length, 2);
});

test('切换后端时先确认另一端失联的任务不再占用显卡，正常图片任务不探测视频端', async t => {
  const {tasks, q, fv, client, submitted, settle} = setup(t);
  let busy = true, checks = 0;
  fv.busy = async () => {
    if (++checks === 1) throw new Error('后端离线');
    return busy;
  };
  q.enqueue(image());
  await settle();
  assert.equal(checks, 0);
  tasks.create({...video(), state: 'unknown', clientId: 'previous'});
  const pic = q.enqueue(image());
  await until(() => q.state().waiting === 'video-unknown');
  await until(() => q.state().waiting === 'external');
  assert.equal(tasks.get(pic.id).state, 'queued');
  busy = false;
  await settle();
  assert.equal(tasks.get(pic.id).state, 'succeeded');
  const prev = tasks.create({...image(), state: 'unknown', clientId: 'previous'});
  client.queue = async () => { throw new Error('图片后端离线'); };
  const clip = q.enqueue(video());
  await until(() => q.state().waiting === 'service');
  assert.equal(tasks.get(clip.id).state, 'queued');
  await q.cancel(prev.id);
  await settle();
  assert.equal(tasks.get(clip.id).state, 'succeeded');
  assert.equal(submitted.length, 3);
});

test('视频预检在途时维护租约与用户暂停仍生效，等待 GPU 时可取消', async t => {
  const {tasks, q, fv, gpuLock, submitted, settle} = setup(t);
  const pending = Promise.withResolvers();
  fv.busy = () => pending.promise;
  const a = q.enqueue(video());
  await until(() => q.starting);
  const release = q.acquirePause('维护');
  q.pause();
  let idle = false;
  const wait = q.waitForIdle().then(() => { idle = true; });
  await tick();
  assert.equal(idle, false);
  pending.resolve(false);
  await wait;
  release();
  await settle();
  assert.equal(tasks.get(a.id).state, 'queued');
  const unlock = await gpuLock.acquire();
  q.resume();
  await until(() => gpuLock.waiters.length);
  await q.cancel(a.id);
  unlock();
  await settle();
  assert.equal(tasks.get(a.id).state, 'cancelled');
  assert.deepEqual(submitted, []);
});

test('视频未启用、预检失败和明确拒绝只影响该任务，后续图片继续', async t => {
  const {tasks, q, fv, submitted, settle} = setup(t);
  for (const adapter of [null, {...fv, busy: async () => { throw new Error('离线'); }},
    {...fv, prepare: async () => { throw new AppError('FORBIDDEN', '未授权'); }},
    {...fv, submit: async () => { throw new AppError('INVALID_ARGUMENT', '参数无效'); }}]) {
    q.freevideo = adapter;
    const [a, b] = q.enqueueGroup([video(), image()]);
    await settle();
    assert.equal(tasks.get(a.id).state, 'failed');
    assert.ok(tasks.get(a.id).error.message);
    assert.equal(tasks.get(b.id).state, 'succeeded');
  }
  assert.deepEqual(submitted, Array(4).fill('image'));
});

test('准备中取消会通知 token，提交在途取消会等后端编号并定向取消，终态以轮询为准', async t => {
  const {tasks, q, fv, submitted, cancelled, settle} = setup(t);
  const prepare = fv.prepare;
  fv.prepare = (_task, _snapshot, token) => new Promise(resolve => token.onCancel(resolve));
  const a = q.enqueue(video());
  await until(() => tasks.get(a.id).state === 'preparing');
  await q.cancel(a.id);
  await settle();
  assert.equal(tasks.get(a.id).state, 'cancelled');
  assert.deepEqual(submitted, []);
  fv.prepare = prepare;
  const post = Promise.withResolvers(), poll = Promise.withResolvers();
  fv.submit = () => post.promise;
  fv.check = () => poll.promise;
  const b = q.enqueue(video());
  await until(() => tasks.get(b.id).state === 'submitting');
  await q.cancel(b.id, {globalInterrupt: true});
  assert.deepEqual(cancelled, []);
  post.resolve({prompt_id: 'freevideo:j3'});
  await until(() => cancelled.length);
  assert.deepEqual(cancelled, ['freevideo:j3']);
  assert.equal(tasks.get(b.id).state, 'submitted');
  poll.resolve({state: 'cancelled'});
  await settle();
  assert.equal(tasks.get(b.id).state, 'cancelled');
});

test('运行中取消与完成竞态时保留后端成功结果，不中断图像服务', async t => {
  const {tasks, q, fv, client, cancelled, settle} = setup(t);
  let interrupts = 0;
  client.interrupt = async () => { interrupts++; };
  const poll = Promise.withResolvers();
  fv.check = async task => task.state === 'submitted' ? {state: 'running'} : poll.promise;
  const a = q.enqueue(video());
  await until(() => tasks.get(a.id).state === 'running');
  await q.cancel(a.id, {globalInterrupt: true});
  assert.deepEqual(cancelled, ['freevideo:j1']);
  assert.equal(tasks.get(a.id).state, 'running');
  poll.resolve({state: 'succeeded', outputs: output});
  await settle();
  assert.equal(tasks.get(a.id).state, 'succeeded');
  assert.deepEqual(tasks.get(a.id).outputs, output);
  assert.equal(interrupts, 0);
});

test('提交响应丢失或缺编号只进 unknown，核对不重发，手动重试沿用不可变视频快照', async t => {
  const {tasks, q, fv, submitted, settle} = setup(t);
  const submit = fv.submit;
  let posts = 0, checks = 0;
  const check = fv.check;
  fv.check = async () => { checks++; return check(); };
  for (const response of [{}, {prompt_id: 'image-id'}, {prompt_id: 'freevideo:'}, null]) {
    fv.submit = async () => { posts++; if (response) return response; throw new Error('断线'); };
    const spec = video();
    const a = q.enqueue(spec);
    spec.snapshot.freevideo.prompt = '编辑后的新表单';
    await settle();
    assert.equal(tasks.get(a.id).state, 'unknown');
    assert.equal((await q.recheck(a.id)).state, 'unknown');
    await settle();
    assert.equal(checks, submitted.length);
    fv.submit = submit;
    const retry = q.retry(a.id);
    await settle();
    assert.equal(retry.retryOf, a.id);
    assert.equal(retry.kind, 'freevideo');
    assert.notEqual(retry.requestId, a.requestId);
    assert.equal(retry.inputRevision, a.inputRevision);
    assert.deepEqual(submitted.at(-1), video().snapshot.freevideo);
    assert.equal(tasks.get(retry.id).state, 'succeeded');
  }
  assert.equal(posts, 4);
  assert.equal(submitted.length, 4);
});

test('轮询断线或明确 unknown 保留后端编号，手动核对可恢复跟踪并清除断线错误', async t => {
  const {tasks, q, fv, submitted, finished, settle} = setup(t);
  let checks = 0;
  fv.check = async () => {
    checks++;
    if (checks === 1) throw new Error('视频断线');
    if (checks === 2) return {state: 'unknown', error: '仍在核对'};
    if (checks === 3) return {state: 'running', progress};
    return {state: 'succeeded', outputs: output};
  };
  const a = q.enqueue(video());
  await settle();
  assert.equal(tasks.get(a.id).state, 'unknown');
  assert.equal(tasks.get(a.id).comfyPromptId, 'freevideo:j1');
  assert.match(tasks.get(a.id).error.message, /视频断线/);
  assert.equal((await q.recheck(a.id)).state, 'unknown');
  await settle();
  assert.equal((await q.recheck(a.id)).state, 'running');
  await settle();
  assert.equal(tasks.get(a.id).state, 'succeeded');
  assert.equal(tasks.get(a.id).error, null);
  assert.deepEqual(finished, [a.id]);
  assert.equal(submitted.length, 1);
});

test('等待 GPU 时手动核对恢复了视频任务，后续图像继续等到视频结束', async t => {
  const {tasks, q, fv, gpuLock, submitted, finished, settle} = setup(t);
  const a = tasks.create({...video(), state: 'unknown', clientId: 'previous'});
  tasks.setPromptId(a.id, 'freevideo:jPending');
  const poll = Promise.withResolvers();
  fv.check = async task => task.state === 'reconciling' ? {state: 'running'} : poll.promise;
  const unlock = await gpuLock.acquire();
  const b = q.enqueue(image());
  await until(() => gpuLock.waiters.length);
  await q.recheck(a.id);
  unlock();
  await tick();
  const blockedState = tasks.get(b.id).state;
  poll.resolve({state: 'succeeded', outputs: output});
  await settle();
  assert.equal(blockedState, 'queued');
  assert.deepEqual(finished, [a.id, b.id]);
  assert.deepEqual(submitted, ['image']);
});

test('重启按视频编号恢复并阻塞后续任务，缺编号标为 unknown，未提交任务暂停', async t => {
  const {tasks, q, fv, submitted, finished, settle} = setup(t);
  const restore = state => tasks.create({...video(), state, clientId: 'previous'});
  const a = restore('running'), b = restore('submitting'), c = restore('queued');
  tasks.setPromptId(a.id, 'freevideo:jPrevious');
  const poll = Promise.withResolvers();
  const ids = [];
  fv.check = async task => {
    ids.push(task.comfyPromptId);
    if (task.id !== a.id) return {state: 'succeeded'};
    return task.state === 'reconciling' ? {state: 'running'} : poll.promise;
  };
  await q.recoverOnStartup();
  assert.equal(tasks.get(a.id).state, 'running');
  assert.equal(tasks.get(b.id).state, 'unknown');
  assert.equal(tasks.get(c.id).state, 'paused');
  q.resume();
  await tick();
  assert.deepEqual(submitted, []);
  assert.deepEqual(ids, ['freevideo:jPrevious', 'freevideo:jPrevious']);
  poll.resolve({state: 'failed', error: '视频渲染失败'});
  await settle();
  assert.equal(tasks.get(a.id).state, 'failed');
  assert.equal(tasks.get(a.id).error.message, '视频渲染失败');
  assert.deepEqual(finished, [a.id, c.id]);
  assert.equal(submitted.length, 1);
});
