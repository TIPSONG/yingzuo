'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {Client, StreamableHTTPClientTransport} = require('@modelcontextprotocol/client');
const {createMcpServer} = require('../desktop/services/mcp-server.cjs');
const {createMcpTools} = require('../desktop/services/mcp-tools.cjs');
const {createVideoWorkflows} = require('../desktop/services/freevideo-workflows.cjs');
const {Database} = require('../desktop/repositories/database.cjs');
const {TaskRepository} = require('../desktop/repositories/task-repo.cjs');
const {setup} = require('./review-helpers.cjs');

const body = result => JSON.parse(result.content[0].text);
const image = {tabId: 'tab1', expectedRevision: 3, prompt: 'private prompt'};
const video = {tabId: 'freevideo:t2v', expectedRevision: 7, prompt: 'private video', seconds: 4};
function fixture(t) {
  const f = setup(t);
  f.svc.queue.pause();
  f.editor.connected = true;
  f.editor.state = () => ({connected: true, activeId: 'tab1', tabs: f.editor.workspace.tabs});
  const compile = f.editor.commands.compileTab;
  f.editor.commands.compileTab = async tabId => ({...await compile(tabId), title: 'D:/private/title', uiGraph: {nodes: [], mcpSubmission: true}});
  f.svc.freevideo.build = async (tabId, expectedRevision, values) => ({kind: 'freevideo', workflowId: tabId, inputRevision: expectedRevision,
    snapshot: {title: 'private title', freevideo: {values, pins: []}}});
  const api = createMcpTools({editor: f.editor, taskService: f.svc});
  const call = async (name, args, opts) => body(await api.call(name, args, opts));
  return {...f, api, call};
}
async function serve(t, tools) {
  const token = 'local-test-token';
  const server = createMcpServer({tools, token});
  const url = await server.start(), clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    await server.stop();
  });
  return async () => {
    const client = new Client({name: 'reconnect-test', version: '1'}, {versionNegotiation: {mode: 'auto'}});
    await client.connect(new StreamableHTTPClientTransport(new URL(url), {requestInit: {headers: {authorization: 'Bearer ' + token}}}));
    clients.push(client);
    return {client, call: async (name, args = {}) => {
      const r = await client.callTool({name, arguments: args});
      assert.ok(!r.isError, JSON.stringify(r));
      return body(r);
    }};
  };
}
function existing(svc, kind, state, backendId) {
  const task = svc.tasks.create({workflowId: 'private workflow', clientId: 'test', kind, state,
    snapshot: {title: 'private title', mcpSubmission: true}});
  if (backendId) svc.tasks.setPromptId(task.id, backendId);
  return task.id;
}

test('MCP reconnect finds both submission types, pages consistently during inserts and hides desktop tasks, retries and all sensitive fields', async t => {
  const f = fixture(t);
  const connect = await serve(t, f.api);
  const first = await connect();
  const a = await first.call('run_workflow', image);
  const b = await first.call('run_workflow', video);
  assert.ok(f.svc.tasks.snapshotOf(f.svc.tasks.get(a.taskId)).mcpSubmission);
  assert.ok(f.svc.tasks.snapshotOf(f.svc.tasks.get(b.taskId)).mcpSubmission);
  await first.client.close();
  const manual = await f.svc.methods['tasks.run']('tab1', {expectedRevision: 3, meta: {mcpSubmission: true}, values: {prompt: 'private desktop'}});
  const manualVideo = f.svc.submissions.enqueue(await f.svc.freevideo.build(video.tabId, 7, {prompt: 'private desktop'}));
  f.svc.tasks.setProgress(b.taskId, {value: 1, max: 9, node: 'private credential'});
  const {call} = await connect();
  const top = await call('list_tasks', {limit: 1});
  assert.equal(top.tasks[0].taskId, b.taskId);
  assert.deepEqual(top.tasks[0].progress, {value: 1, max: 9});
  assert.ok(top.nextBefore > 0);
  await call('run_workflow', image);
  const next = await call('list_tasks', {limit: 1, before: top.nextBefore});
  assert.deepEqual(next.tasks.map(x => x.taskId), [a.taskId]);
  assert.equal(next.nextBefore, null);
  assert.equal((await call('list_tasks', {kind: 'image', state: 'queued'})).tasks.length, 2);
  assert.equal((await call('cancel_task', {taskId: b.taskId})).state, 'cancelled');
  assert.equal((await call('cancel_task', {taskId: b.taskId})).cancelRequested, false);
  const retry = f.svc.queue.retry(b.taskId);
  for (const item of [manual, manualVideo, retry]) {
    assert.equal((await f.call('cancel_task', {taskId: item.id})).code, 'NOT_FOUND');
    assert.equal(f.svc.tasks.get(item.id).state, 'queued');
  }
  const read = Database.open(f.db.file, {readonly: true});
  try {
    const tasks = new TaskRepository(read, {get() { throw new Error('must not open snapshots'); }});
    const restarted = createMcpTools({taskService: {tasks}});
    const list = body(await restarted.call('list_tasks'));
    assert.equal(list.tasks.length, 3);
    assert.ok(!JSON.stringify([list, top, next]).includes('private'));
    assert.deepEqual(body(await restarted.call('list_tasks', {kind: 'video', state: 'cancelled'})).tasks.map(x => x.taskId), [b.taskId]);
    assert.equal(tasks.isMcpSubmission(retry.id), false);
  } finally { read.close(); }
});

test('MCP task discovery uses a bounded source index and carries a cursor even for a sparse filter', async t => {
  const {svc, db, call} = fixture(t);
  const oldest = existing(svc, 'freevideo', 'succeeded');
  db.transaction(() => {
    for (let i = 0; i < 257; i++) existing(svc, 'generate', 'queued');
  });
  const all = db.all.bind(db);
  let plan;
  db.all = (sql, ...params) => {
    plan = all('EXPLAIN QUERY PLAN ' + sql, ...params).map(r => r.detail).join('\n');
    return all(sql, ...params);
  };
  const first = await call('list_tasks', {kind: 'video'});
  assert.match(plan, /task_events_origin/);
  assert.deepEqual(first.tasks, []);
  assert.ok(first.nextBefore > 0);
  const next = await call('list_tasks', {kind: 'video', before: first.nextBefore});
  assert.deepEqual(next.tasks.map(x => x.taskId), [oldest]);
  assert.equal(next.nextBefore, null);
  for (const args of [{limit: 0}, {limit: 101}, {state: 'invalid'}, {kind: 'unknown'}, {before: -1}, {before: 0.5}, {source: 'desktop'}]) {
    assert.equal((await call('list_tasks', args)).code, 'INVALID_ARGUMENT');
  }
});

test('MCP refuses unknown submissions and global interrupts, handles revocation and backend races without leaking details', async t => {
  const {svc, call} = fixture(t);
  let interrupted = 0;
  const taskId = existing(svc, 'generate', 'running', 'own');
  const running = {queue_running: [[0, 'own']], queue_pending: []};
  svc.queue.client = () => ({queue: async () => running, interrupt: async () => { interrupted++; }});
  assert.equal((await call('cancel_task', {taskId, globalInterrupt: true})).code, 'INVALID_ARGUMENT');
  assert.equal((await call('cancel_task', {taskId})).code, 'UNSUPPORTED');
  assert.equal(interrupted, 0);
  for (const state of ['unknown', 'reconciling', 'submitting']) {
    const id = existing(svc, 'generate', state);
    assert.equal((await call('cancel_task', {taskId: id})).code, 'INVALID_STATE');
    assert.equal(svc.tasks.get(id).state, state);
  }
  const queued = existing(svc, 'freevideo', 'queued');
  let count = 0;
  const err = await call('cancel_task', {taskId: queued}, {assertActive() {
    if (++count > 1) throw Object.assign(new Error('private'), {code: 'FORBIDDEN'});
  }});
  assert.equal(err.code, 'FORBIDDEN');
  assert.equal(svc.tasks.get(queued).state, 'queued');
  const active = existing(svc, 'freevideo', 'running', 'freevideo:j123456789abc');
  const sent = [];
  svc.freevideo.cancel = async task => { sent.push(task.comfyPromptId); };
  const requested = await call('cancel_task', {taskId: active});
  assert.deepEqual(sent, ['freevideo:j123456789abc']);
  assert.equal(requested.state, 'running');
  assert.equal(requested.cancelRequested, true);
  svc.freevideo.cancel = async () => { throw new Error('private token'); };
  const failure = await call('cancel_task', {taskId: active});
  assert.equal(failure.code, 'CONFLICT');
  assert.ok(!JSON.stringify(failure).includes('private'));
  svc.freevideo.cancel = async task => { svc.tasks.transition(task.id, 'succeeded'); };
  const raced = await call('cancel_task', {taskId: active});
  assert.equal(raced.state, 'succeeded');
  assert.equal(raced.cancelRequested, false);
});

test('MCP plan_video exposes the video-only schema and calls the workflow planner without enqueuing', async t => {
  const {api, svc, call} = fixture(t);
  const calls = [];
  svc.freevideo.plan = async (id, revision, values) => {
    calls.push({id, revision, values});
    return {frames: 107, seconds: 107 / 24};
  };
  const connect = await serve(t, api);
  const sdk = await connect();
  const {tools} = await sdk.client.listTools();
  assert.equal(tools.find(tool => tool.name === 'plan_video').annotations.readOnlyHint, false);
  assert.equal(tools.find(tool => tool.name === 'cancel_task').annotations.destructiveHint, true);
  assert.match(tools.find(tool => tool.name === 'get_workflow').description, /autoStart/);
  const args = {...video, tabId: 'freevideo:i2v', firstAssetId: 'a'.repeat(20), quality: 'light', aspect: '16:9'};
  const plan = await sdk.call('plan_video', args);
  assert.equal(plan.frames, 107);
  const {tabId, expectedRevision, ...values} = args;
  assert.deepEqual(calls, [{id: tabId, revision: expectedRevision, values}]);
  for (const bad of [image, {...args, width: 0}, {...args, steps: 20}, {...args, prompt: ''}, {...args, firstAssetId: 'D:/private.png'}]) {
    assert.equal((await call('plan_video', bad)).code, 'INVALID_ARGUMENT');
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(svc.tasks.list(), []);
});

test('MCP video planning checks access after asynchronous preflight and projects only safe geometry', async t => {
  const {call, svc, configRepo, dir, layout, db} = fixture(t);
  const geometry = {width: 1344, height: 768, frames: 107, fps: 24, seconds: 107 / 24};
  let requests = 0, ready = true;
  configRepo.derived = () => ({output: dir});
  configRepo.config.freevideo = {root: dir};
  const createClient = () => ({
    status: async () => ({ready}),
    plan: async spec => {
      requests++;
      return {geometry: {...geometry, prompt: spec.prompt}, sampling: {total_steps: 11}, path: dir, secret: 'private'};
    },
  });
  Object.assign(svc.freevideo, createVideoWorkflows({configRepo, dir, layout, db, createClient}));
  const wf = await call('get_workflow', {tabId: video.tabId});
  const args = {...video, expectedRevision: wf.revision};
  assert.deepEqual(await call('plan_video', args), {...geometry, steps: 11});
  let checks = 0;
  const err = await call('plan_video', args, {assertActive() {
    if (++checks >= 3) throw Object.assign(new Error('hidden'), {code: 'FORBIDDEN'});
  }});
  assert.equal(err.code, 'FORBIDDEN');
  assert.equal((await call('plan_video', {...args, expectedRevision: wf.revision + 1})).code, 'REVISION_MISMATCH');
  ready = false;
  assert.equal((await call('plan_video', args)).code, 'SERVICE_UNAVAILABLE');
  assert.equal(requests, 1);
  assert.deepEqual(svc.tasks.list(), []);
});
