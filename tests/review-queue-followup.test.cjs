'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Database} = require('../desktop/repositories/database.cjs');
const {TaskRepository, SnapshotStore} = require('../desktop/repositories/task-repo.cjs');
const {QueueService} = require('../desktop/services/queue-service.cjs');
const {Mutex} = require('../desktop/core/locks.cjs');
const {ComfyHttpClient} = require('../desktop/adapters/comfy-http.cjs');
const {planBatch} = require('../shared/batch-plan.cjs');

const snapshot = text => ({apiPrompt: {1: {class_type: 'CLIPTextEncode', inputs: {text}}}});
const completed = () => ({outputs: {2: {images: [{filename: 'done.png', subfolder: '', type: 'output'}]}}, status: {status_str: 'success', completed: true, messages: [['execution_success', {}]]}});
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-queue-followup-'));
  const db = Database.open(path.join(dir, 'tasks.sqlite'));
  const snapshots = new SnapshotStore(path.join(dir, 'task-snapshots'));
  const tasks = new TaskRepository(db, snapshots);
  const history = {}, submissions = [], pending = [];
  const client = {
    queue: async () => ({queue_running: [], queue_pending: pending.map(id => [0, id, {}, {}, []])}),
    history: async id => id ? history[id] ? {[id]: history[id]} : {} : history,
    submit: async ({promptId}) => { submissions.push(promptId); history[promptId] = completed(); return {prompt_id: promptId}; },
    deleteQueued: async ids => { for (const id of ids) pending.splice(pending.indexOf(id), 1); },
  };
  const queue = new QueueService({tasks, client: () => client, gpuLock: new Mutex('GPU'), clientId: 'test', sleep: () => new Promise(r => setImmediate(r))});
  t.after(() => { queue.stop(); db.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  const settle = async () => { for (let i = 0; i < 1000 && queue.pumping; i++) await new Promise(r => setImmediate(r)); };
  return {dir, db, tasks, snapshots, client, history, submissions, pending, queue, settle};
}

test('batch bounds are checked before allocating count-sized seed arrays', () => {
  let result;
  assert.doesNotThrow(() => { result = planBatch({count: Number.MAX_SAFE_INTEGER}, {}, {max: 100}); });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => /超过上限/.test(e.message)));
});

test('missing or corrupt queued snapshot fails that task and allows the next task to run', async t => {
  const s = setup(t); s.queue.pause();
  const bad = s.queue.enqueue({workflowId: 'w', snapshot: snapshot('bad')});
  const good = s.queue.enqueue({workflowId: 'w', snapshot: snapshot('good')});
  const file = path.join(s.dir, ...bad.snapshotRef.split('/'));
  fs.writeFileSync(file, '{broken');
  s.queue.resume(); await s.settle();
  assert.equal(s.tasks.get(bad.id).state, 'failed');
  assert.ok(s.tasks.get(bad.id).error.message);
  assert.equal(s.tasks.get(good.id).state, 'succeeded');
  assert.deepEqual(s.submissions, [good.requestId]);
});

test('startup pause and resume cover every queued task beyond a repository page', async t => {
  const s = setup(t); s.queue.stop();
  for (let i = 0; i < 1003; i++) s.tasks.create({workflowId: 'w', snapshot: snapshot('same'), clientId: 'test'});
  await s.queue.recoverOnStartup();
  assert.equal(s.db.get("SELECT count(*) n FROM tasks WHERE state = 'queued'").n, 0);
  assert.equal(s.db.get("SELECT count(*) n FROM tasks WHERE state = 'paused'").n, 1003);
  s.queue.resume();
  assert.equal(s.db.get("SELECT count(*) n FROM tasks WHERE state = 'paused'").n, 0);
  assert.equal(s.db.get("SELECT count(*) n FROM tasks WHERE state = 'queued'").n, 1003);
});

test('pending cancellation preserves a completed history result when execution wins the delete race', async t => {
  const s = setup(t); s.queue.stop();
  const task = s.tasks.create({workflowId: 'w', snapshot: snapshot('race'), clientId: 'test'});
  s.tasks.transition(task.id, 'preparing'); s.tasks.transition(task.id, 'submitting');
  s.tasks.transition(task.id, 'submitted', {patch: {comfyPromptId: task.requestId}});
  s.pending.push(task.requestId);
  s.client.deleteQueued = async () => { s.pending.length = 0; s.history[task.requestId] = completed(); };
  const result = await s.queue.cancel(task.id);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.outputs[0].filename, 'done.png');
});

test('acknowledged targeted removal of a pending job is cancelled even without a history entry', async t => {
  const s = setup(t);
  const task = s.tasks.create({workflowId: 'w', snapshot: snapshot('pending'), clientId: 'test'});
  s.tasks.transition(task.id, 'preparing'); s.tasks.transition(task.id, 'submitting');
  s.tasks.transition(task.id, 'submitted', {patch: {comfyPromptId: task.requestId}});
  s.pending.push(task.requestId, 'other-client');
  const cancelled = [];
  s.client.cancelJob = async id => {
    cancelled.push(id);
    s.pending.splice(s.pending.indexOf(id), 1);
    return {cancelled: true};
  };
  assert.equal((await s.queue.cancel(task.id)).state, 'cancelled');
  assert.equal((await s.queue.cancel(task.id)).state, 'cancelled');
  assert.deepEqual(cancelled, [task.requestId]);
  assert.deepEqual(s.pending, ['other-client']);
});

test('a delayed recheck respects a cancellation confirmed while its queue response was in flight', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('recheck'), clientId: 'test', state: 'unknown'});
  s.tasks.setPromptId(job.id, job.requestId);
  const firstQueue = Promise.withResolvers();
  const readQueue = s.client.queue;
  s.client.queue = () => { s.client.queue = readQueue; return firstQueue.promise; };
  s.client.cancelJob = async () => ({cancelled: true});
  const checking = s.queue.recheck(job.id);
  assert.equal((await s.queue.cancel(job.id)).state, 'cancelled');
  firstQueue.resolve({queue_running: [], queue_pending: [[0, job.requestId]]});
  assert.equal((await checking).state, 'cancelled');
  assert.deepEqual(s.submissions, []);
});

test('enqueue during a manual recheck shares the outstanding lookup and then runs the next task', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('recheck'), clientId: 'test', state: 'unknown'});
  s.history[job.requestId] = completed();
  const readQueue = s.client.queue;
  const gate = Promise.withResolvers();
  let lookups = 0;
  s.client.queue = async () => { lookups++; await gate.promise; return readQueue(); };
  const checking = s.queue.recheck(job.id);
  const next = s.queue.enqueue({workflowId: 'w', snapshot: snapshot('next')});
  await new Promise(resolve => setImmediate(resolve));
  s.client.queue = readQueue;
  gate.resolve();
  assert.equal((await checking).state, 'succeeded');
  await s.settle();
  assert.equal(lookups, 1);
  assert.equal(s.tasks.get(next.id).state, 'succeeded');
  assert.deepEqual(s.submissions, [next.requestId]);
});

test('history obtained by cancellation completes a job after polling independently marked it unknown', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('late history'), clientId: 'test', state: 'submitted'});
  s.tasks.setPromptId(job.id, job.requestId);
  s.client.cancelJob = async () => ({cancelled: true});
  const requested = Promise.withResolvers(), reply = Promise.withResolvers();
  const readHistory = s.client.history;
  s.client.history = () => { s.client.history = readHistory; requested.resolve(); return reply.promise; };
  const cancelling = s.queue.cancel(job.id);
  await requested.promise;
  assert.equal((await s.queue.follow(job.id)).state, 'unknown');
  reply.resolve({[job.requestId]: completed()});
  const result = await cancelling;
  assert.equal(result.state, 'succeeded');
  assert.equal(result.outputs[0].filename, 'done.png');
});

test('a late running snapshot cannot trigger global interruption after history confirms completion', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('finished'), clientId: 'test', state: 'running'});
  s.tasks.setPromptId(job.id, job.requestId);
  const requested = Promise.withResolvers(), reply = Promise.withResolvers();
  s.client.queue = () => { requested.resolve(); return reply.promise; };
  let interrupts = 0;
  s.client.interrupt = async () => { interrupts++; };
  const cancelling = s.queue.cancel(job.id, {globalInterrupt: true});
  await requested.promise;
  s.history[job.requestId] = completed();
  assert.equal((await s.queue.follow(job.id)).state, 'succeeded');
  reply.resolve({queue_running: [[0, job.requestId]], queue_pending: []});
  assert.equal((await cancelling).state, 'succeeded');
  assert.equal(interrupts, 0);
});

for (const wasRunning of [true, false]) {
  test(`late ${wasRunning ? 'running' : 'empty'} poll after cancellation produces no connection error or further requests`, async t => {
    const s = setup(t);
    const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('old poll'), clientId: 'test', state: 'submitted'});
    s.tasks.setPromptId(job.id, job.requestId);
    const requested = Promise.withResolvers(), reply = Promise.withResolvers();
    const events = [];
    let queueCalls = 0, historyCalls = 0, sleeps = 0;
    s.queue.events = {emit: (name, id, payload) => events.push(payload)};
    s.queue.sleep = async () => { sleeps++; };
    s.client.queue = async () => {
      if (++queueCalls === 1) { requested.resolve(); return reply.promise; }
      return {queue_running: [], queue_pending: []};
    };
    s.client.history = async () => { historyCalls++; return {}; };
    s.client.cancelJob = async () => ({cancelled: true});
    const tracking = s.queue.follow(job.id);
    await requested.promise;
    assert.equal((await s.queue.cancel(job.id)).state, 'cancelled');
    const callsAfterCancel = [queueCalls, historyCalls];
    reply.resolve({queue_running: wasRunning ? [[0, job.requestId]] : [], queue_pending: []});
    assert.equal((await tracking).state, 'cancelled');
    assert.ok(!events.some(payload => payload.progress?.connection === 'lost'));
    assert.deepEqual([queueCalls, historyCalls], callsAfterCancel);
    assert.equal(sleeps, 0);
  });
}

test('cancellation during the missing-job delay avoids the second history and queue lookup', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('missing'), clientId: 'test', state: 'submitted'});
  s.tasks.setPromptId(job.id, job.requestId);
  const sleeping = Promise.withResolvers(), wake = Promise.withResolvers();
  s.queue.sleep = () => { sleeping.resolve(); return wake.promise; };
  const calls = [];
  s.client.history = async () => { calls.push('history'); return {}; };
  s.client.queue = async () => { calls.push('queue'); return {queue_running: [], queue_pending: []}; };
  s.client.cancelJob = async () => ({cancelled: true});
  const tracking = s.queue.follow(job.id);
  await sleeping.promise;
  assert.equal((await s.queue.cancel(job.id)).state, 'cancelled');
  const callsAfterCancel = [...calls];
  wake.resolve();
  assert.equal((await tracking).state, 'cancelled');
  assert.deepEqual(calls, callsAfterCancel);
});

test('unchanged pending and running polls each read the local task only once', async t => {
  const s = setup(t);
  const readTask = s.tasks.get.bind(s.tasks);
  for (const state of ['submitted', 'running']) {
    const job = s.tasks.create({workflowId: 'w', snapshot: snapshot(state), clientId: 'test', state});
    s.tasks.setPromptId(job.id, job.requestId);
    const row = [0, job.requestId];
    s.client.queue = async () => ({queue_running: state === 'running' ? [row] : [], queue_pending: state === 'submitted' ? [row] : []});
    let reads = 0, readsAtSleep;
    s.tasks.get = id => { reads++; return readTask(id); };
    s.queue.sleep = async () => { readsAtSleep = reads; s.history[job.requestId] = completed(); };
    assert.equal((await s.queue.follow(job.id)).state, 'succeeded');
    assert.equal(readsAtSleep, 1);
    s.tasks.get = readTask;
  }
});

test('the actual targeted cancel route determines support; ambiguous failures never authorize legacy interruption', async () => {
  const responses = [
    new Response('', {status: 404}), new Response('', {status: 405}), Response.json({cancelled: false}),
    Response.json({cancelled: true}), new Response('{}'), new Response('', {status: 503}),
  ];
  const client = new ComfyHttpClient('http://127.0.0.1/', {fetchImpl: async (url, init) => {
    assert.equal(url.pathname, '/api/jobs/target/cancel');
    assert.equal(init.method, 'POST');
    return responses.shift();
  }});
  assert.equal(await client.cancelJob('target'), null);
  assert.equal(await client.cancelJob('target'), null);
  assert.deepEqual(await client.cancelJob('target'), {cancelled: false});
  assert.deepEqual(await client.cancelJob('target'), {cancelled: true});
  await assert.rejects(client.cancelJob('target'), e => e.code === 'CORRUPT_DATA');
  await assert.rejects(client.cancelJob('target'), e => e.code === 'HTTP' && e.details.status === 503);
});

test('later local submissions wait for rediscovered jobs, including jobs known only by their request marker', async t => {
  const s = setup(t);
  const createUnknown = () => s.tasks.create({workflowId: 'w', snapshot: snapshot('earlier'), clientId: 'test', state: 'unknown'});
  const known = createUnknown(), lostResponse = createUnknown();
  s.tasks.setPromptId(known.id, 'known-by-prompt');
  const running = [0, 'known-by-prompt', {}, {}, []];
  const pending = [1, 'assigned-by-server', {}, {yingzuo: {requestId: lostResponse.requestId}}, []];
  const other = [2, 'other-client', {}, {}, []];
  let polls = 0, admittedAt;
  const backend = [
    {queue_running: [running], queue_pending: [pending, other]},
    {queue_running: [], queue_pending: [pending]},
    {queue_running: [], queue_pending: []},
  ];
  s.client.queue = async () => {
    return backend[polls++] ?? backend[2];
  };
  const statuses = [];
  s.queue.events = {emit(type, id, state) {
    if (type === 'queue.state' && state.waiting) {
      statuses.push({waiting: state.waiting, external: state.external, refreshed: s.queue.state().waiting});
    }
  }};
  const submit = s.client.submit;
  s.client.submit = args => { admittedAt = polls; return submit(args); };
  const job = s.queue.enqueue({workflowId: 'w', snapshot: snapshot('next')});
  await s.settle();
  assert.equal(admittedAt, 3, 'the next submission must wait until both running and pending are empty');
  assert.deepEqual(statuses, [
    {waiting: 'external', external: [{promptId: 'other-client', running: false}], refreshed: 'external'},
    {waiting: 'backend', external: [], refreshed: 'backend'},
  ], 'rediscovered local jobs stay out of the external-job list');
  assert.equal(s.queue.state().waiting, null);
  assert.deepEqual(s.submissions, [job.requestId]);
  assert.equal(s.tasks.get(job.id).state, 'succeeded');
  assert.equal(s.tasks.get(lostResponse.id).state, 'unknown');
});

test('malformed HTTP 200 queue replies keep the task queued until ComfyUI confirms an empty queue', async t => {
  const s = setup(t);
  const invalid = [
    null, {}, {queue_running: []}, {queue_pending: []}, {queue_running: [], queue_pending: {}},
    {queue_running: [{}], queue_pending: []}, {queue_running: [], queue_pending: [[0, null]]},
    {queue_running: [[0, 12]], queue_pending: []}, {queue_running: [], queue_pending: [[0, '']]},
    {queue_running: [[0, '  ']], queue_pending: []},
  ];
  let polls = 0;
  const http = new ComfyHttpClient('http://127.0.0.1:8188/', {fetchImpl: async () => {
    const data = polls < invalid.length ? invalid[polls] : {queue_running: [], queue_pending: []};
    polls++;
    return Response.json(data);
  }});
  s.client.queue = () => http.queue();
  const waits = [];
  s.queue.sleep = async () => { waits.push({reason: s.queue.state().waiting, submissions: s.submissions.length}); };
  const job = s.queue.enqueue({workflowId: 'w', snapshot: snapshot('next')});
  await s.settle();
  assert.equal(polls, invalid.length + 1);
  assert.deepEqual(waits, invalid.map(() => ({reason: 'service', submissions: 0})));
  assert.deepEqual(s.submissions, [job.requestId]);
  assert.equal(s.tasks.get(job.id).state, 'succeeded');
});

test('a malformed queue cannot confirm deletion or override completed history during recheck', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('deleted'), clientId: 'test'});
  s.tasks.transition(job.id, 'preparing'); s.tasks.transition(job.id, 'submitting');
  s.tasks.transition(job.id, 'submitted', {patch: {comfyPromptId: job.requestId}});
  s.pending.push(job.requestId);
  s.client.deleteQueued = async () => { s.client.queue = async () => ({}); };
  await assert.rejects(s.queue.cancel(job.id), {code: 'CORRUPT_DATA'});
  assert.equal(s.tasks.get(job.id).state, 'submitted');
  s.history[job.requestId] = completed();
  assert.equal((await s.queue.reconcile(job.id)).state, 'succeeded');
  assert.deepEqual(s.submissions, []);
});

test('a submitted task keeps polling through repeated malformed queue replies until history confirms its result', async t => {
  const s = setup(t);
  const job = s.tasks.create({workflowId: 'w', snapshot: snapshot('running'), clientId: 'test'});
  s.tasks.transition(job.id, 'preparing'); s.tasks.transition(job.id, 'submitting');
  s.tasks.transition(job.id, 'submitted', {patch: {comfyPromptId: job.requestId}});
  let polls = 0;
  s.client.queue = async () => { polls++; return {}; };
  s.client.history = async () => polls < 2 ? {} : {[job.requestId]: completed()};
  const task = await s.queue.follow(job.id);
  assert.equal(task.state, 'succeeded');
  assert.deepEqual(s.submissions, []);
});
