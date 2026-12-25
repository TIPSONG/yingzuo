'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {Client, StreamableHTTPClientTransport} = require('@modelcontextprotocol/client');
const {setup} = require('./review-helpers.cjs');
const {createAssetsMethods} = require('../desktop/services/assets-api.cjs');
const {createVideoWorkflows} = require('../desktop/services/freevideo-workflows.cjs');
const {createMcpTools} = require('../desktop/services/mcp-tools.cjs');
const {createMcpServer} = require('../desktop/services/mcp-server.cjs');

const job = 'ja123456789ab', key = '2026-10-01/' + 'a'.repeat(32), file = 'freevideo/agent/assets/' + 'b'.repeat(64) + '.png';
const video = Buffer.concat([Buffer.from('000000146674797069736f6d0000020069736f6d', 'hex'), Buffer.alloc(180000, 7)]);
const body = r => JSON.parse(r.content[0].text);
const t2v = 'freevideo:t2v', i2v = 'freevideo:i2v';
function fixture(t) {
  const f = setup(t);
  const {dir, db, configRepo, layout, editor, svc} = f;
  const output = path.join(dir, 'output'), root = path.join(dir, 'FreeVideo');
  fs.mkdirSync(output);
  const agent = path.join(root, 'agent');
  fs.mkdirSync(agent, {recursive: true});
  fs.writeFileSync(path.join(agent, 'endpoint.json'), JSON.stringify({url: 'http://127.0.0.1:8190'}));
  fs.writeFileSync(path.join(agent, 'token'), 'x'.repeat(48));
  configRepo.derived = () => ({output});
  configRepo.config.freevideo = {root};
  editor.connected = false;
  editor.state = () => ({connected: editor.connected, activeId: 'tab1', tabs: editor.workspace.tabs});
  const plans = [], jobs = [], media = [];
  const backend = {offline: false, reportedSeconds: [1.625, 60], polls: 0};
  // Use the production adapter, simulating only its outbound HTTP boundary.
  const fetchImpl = async (url, init) => {
    if (backend.offline) throw new Error('backend-secret ' + root);
    const route = new URL(url).pathname.replace('/freevideo/agent/v1', '');
    const payload = init.body && JSON.parse(init.body);
    if (route === '/freevideo/launcher') return Response.json({protocol: 1, engine_root: root, comfy_root: path.join(root, 'ComfyUI')});
    if (route === '') return Response.json({api_version: 1, ready: true, kinds: {generate: 'video'}, limits: {seconds: backend.reportedSeconds},
      quality: {light: {}}, queue: {running: 0, pending: 0, agent_active: 0}});
    if (route === '/media') { media.push(payload); return Response.json({file}); }
    if (route === '/plan') { plans.push(payload); return Response.json({geometry: {fps: 24}}); }
    if (route === '/jobs') { jobs.push(payload); return Response.json({job: {id: job, status: 'queued'}}); }
    if (route === '/jobs/' + job) return Response.json(backend.polls++ === 0 ? {id: job, status: 'running', progress: {fraction: .99}} :
      {id: job, status: 'succeeded', result: {library_id: key, width: 1344, height: 768, frames: 107, seconds: 107 / 24, note: 'private-result'}});
    if (route === '/library/' + key + '/file') return new Response(video, {headers: {'content-type': 'video/mp4'}});
    throw new Error('unexpected route ' + route);
  };
  Object.assign(svc.freevideo, createVideoWorkflows({configRepo, layout, db, fetchImpl}));
  const assetsMethods = createAssetsMethods({db, layout, configRepo, electron: {shell: {}}});
  const api = createMcpTools({editor, taskService: svc, assetsMethods, getOutputRoot: () => output});
  const link = async taskId => {
    await f.settle();
    const task = svc.tasks.get(taskId);
    assert.equal(task.state, 'succeeded', JSON.stringify(task.error));
    await assetsMethods['assets.linkTask'](taskId);
    return body(await api.call('get_task', {taskId})).outputs[0].assetId;
  };
  return {...f, api, root, output, media, plans, jobs, backend, link, assetsMethods};
}
async function client(t, tools) {
  const token = 'test-token';
  const server = createMcpServer({tools, token});
  const sdk = new Client({name: 'workflow-test', version: '1'}, {versionNegotiation: {mode: 'auto'}});
  t.after(async () => { await sdk.close(); await server.stop(); });
  await sdk.connect(new StreamableHTTPClientTransport(new URL(await server.start()), {requestInit: {headers: {authorization: 'Bearer ' + token}}}));
  return async (name, args = {}) => {
    const r = await sdk.callTool({name, arguments: args});
    assert.ok(!r.isError, JSON.stringify(r));
    return body(r);
  };
}
async function image(f, call) {
  f.editor.connected = true;
  const {taskId} = await call('run_workflow', {tabId: 'tab1', expectedRevision: 3, prompt: 'a tree'});
  fs.copyFileSync(path.join(__dirname, '..', 'assets', 'icon-256.png'), path.join(f.output, 'a.png'));
  const id = await f.link(taskId);
  f.editor.connected = false;
  return {id, taskId};
}

test('one authorized MCP endpoint runs image → video through immutable snapshots and serves only the bound MP4', async t => {
  const f = fixture(t), call = await client(t, f.api);
  const initial = await call('list_workflows');
  assert.equal(initial.connected, false);
  assert.deepEqual(initial.workflows.map(w => w.tabId), ['tab1', 'tab2', t2v, i2v]);
  const first = await image(f, call);
  const wf = await call('get_workflow', {tabId: i2v});
  assert.ok(wf.ready && wf.parameters.includes('firstAssetId'));
  const {taskId} = await call('run_workflow', {tabId: i2v, expectedRevision: wf.revision, prompt: 'wind in the leaves', seconds: 4, quality: 'light',
    firstAssetId: first.id, referenceAssetIds: [first.id], lastAssetId: first.id});
  const assetId = await f.link(taskId);
  assert.equal(f.media.length, 1);
  assert.deepEqual(Buffer.from(f.media[0].data_base64, 'base64'), fs.readFileSync(path.join(f.output, 'a.png')));
  assert.deepEqual(f.jobs, [{kind: 'generate', release_gpu_after: true, prompt: 'wind in the leaves', seconds: 4, quality: 'light',
    media: {first: {file}, last: {file}, references: [{file}]}}]);
  assert.deepEqual(f.plans, f.jobs);
  assert.equal(f.submitted.length, 1);
  const status = await call('get_task', {taskId});
  assert.equal(status.expectedVideos, 1);
  assert.deepEqual(status.progress, {value: 100, max: 100});
  assert.equal(status.outputs[0].kind, 'video');
  assert.equal(status.outputs[0].size, video.length);
  assert.equal(status.outputs[0].frames, 107);
  assert.equal(status.outputs[0].seconds, 107 / 24);
  assert.ok(!JSON.stringify(status).includes('private-result'));
  assert.ok(!JSON.stringify([wf, status, f.svc.tasks.snapshotOf(f.svc.tasks.get(taskId))]).includes('xxxxx'));
  assert.ok(!JSON.stringify([wf, status]).includes(path.basename(f.dir)));
  const a = await call('get_result_video', {taskId, assetId});
  const b = await call('get_result_video', {taskId, assetId, offset: a.nextOffset});
  assert.equal(b.nextOffset, null);
  assert.deepEqual(Buffer.concat([a, b].map(chunk => Buffer.from(chunk.dataBase64, 'base64'))), video);
  for (const args of [{taskId, assetId: first.id}, {taskId: first.taskId, assetId}, {taskId, assetId, offset: video.length},
    {taskId, assetId, maxBytes: 196609}, {taskId, assetId, path: 'a.png'}]) assert.ok((await f.api.call('get_result_video', args)).isError);
  assert.ok((await f.api.call('get_result_preview', {taskId, assetId})).isError);
  fs.appendFileSync(path.join(f.output, 'FreeVideo', taskId + '.mp4'), 'replacement');
  await f.assetsMethods['assets.linkTask'](taskId);
  assert.equal(body(await f.api.call('get_result_video', {taskId, assetId})).code, 'CONFLICT');
});

test('text-to-video needs no image editor and respects service readiness and local folder changes', async t => {
  const f = fixture(t), call = (name, args) => f.api.call(name, args).then(body);
  const wf = await call('get_workflow', {tabId: t2v});
  const args = {tabId: t2v, expectedRevision: wf.revision, prompt: 'forest', aspect: '16:9', seed: 0};
  f.backend.offline = true;
  const offline = await call('get_workflow', {tabId: t2v});
  assert.equal(offline.ready, false);
  assert.ok(!JSON.stringify(offline).includes('backend-secret'));
  assert.equal((await call('run_workflow', args)).code, 'SERVICE_UNAVAILABLE');
  f.backend.offline = false;
  f.configRepo.config.freevideo.root = path.join(f.root, 'other');
  assert.equal((await call('run_workflow', args)).code, 'REVISION_MISMATCH');
  f.configRepo.config.freevideo.root = f.root;
  const {taskId} = await call('run_workflow', args);
  await f.link(taskId);
  assert.deepEqual(f.jobs, [{kind: 'generate', prompt: 'forest', aspect: '16:9', seed: 0, release_gpu_after: true}]);
  assert.equal(f.submitted.length, 0);
  f.configRepo.derived = () => ({output: ''});
  assert.equal((await call('get_workflow', {tabId: t2v})).ready, false);
  f.configRepo.config.freevideo.root = '';
  assert.equal((await call('list_workflows')).workflows.length, 2);
});
test('invalid video overrides, stale access, wrong assets and changed queued sources cannot submit a job', async t => {
  const f = fixture(t), call = (name, args) => f.api.call(name, args).then(body);
  const {revision: expectedRevision} = await call('get_workflow', {tabId: i2v});
  f.backend.reportedSeconds = [1.625, 10];
  const args = {tabId: t2v, expectedRevision, prompt: 'snow'};
  for (const v of [{width: 256}, {width: 300, height: 512}, {width: 512, height: 512, aspect: '1:1'}, {seed: -1}, {quality: 'max'}, {quality: 'bad'},
    {aspect: '0:0'}, {seconds: 14}, {prompt: ' '}, {negative: 'text'}, {referenceAssetIds: []}, {tabId: i2v}, {tabId: i2v, firstAssetId: 'a'.repeat(20)},
    {tabId: i2v, referenceAssetIds: ['C:/private.jpg']}, {tabId: i2v, referenceAssetIds: Array(33).fill('b'.repeat(20))}]) {
    assert.equal((await call('run_workflow', {...args, ...v})).code, 'INVALID_ARGUMENT', JSON.stringify(v));
  }
  let auth = 0;
  assert.ok((await f.api.call('run_workflow', args, {assertActive() { if (++auth > 1) throw new Error('access revoked'); }})).isError);
  assert.deepEqual(f.svc.tasks.list(), []);
  const {id} = await image(f, call);
  f.svc.queue.pause();
  const {taskId} = await call('run_workflow', {...args, tabId: i2v, firstAssetId: id});
  fs.appendFileSync(path.join(f.output, 'a.png'), 'changed');
  f.svc.queue.resume();
  await f.settle();
  assert.equal(f.svc.tasks.get(taskId).state, 'failed');
  assert.deepEqual(f.media, []);
  assert.deepEqual(f.jobs, []);
});
