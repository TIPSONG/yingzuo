'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventBus} = require('../desktop/core/events.cjs');
const {createApi} = require('../desktop/services/api.cjs');
const {createLocks} = require('../desktop/core/locks.cjs');
const {defaults} = require('../desktop/repositories/config-repo.cjs');

function fixture() {
  const config = defaults(), events = new EventBus(), calls = [], warmed = [];
  const probes = [];
  const lm = {
    detect: async () => { calls.push('detect'); return {available: true}; },
    isServerOwned: ({port}) => port === 1234,
    registry: () => ({ownedInstances: ['ours']}),
    stopServer: async () => ({stopped: true}),
  };
  const api = createApi({
    electron: {shell: {}}, layout: {}, configRepo: {config, update: patch => Object.assign(config, patch)}, credentials: {},
    logger: {info() {}, warn() {}}, locks: createLocks(), events, editor: {connected: true},
    comfy: {verifyOwned: async () => true, ensureRunning: async () => ({ownership: 'owned'})},
    lmFactory: () => lm, taskService: {warmObjectInfo: async () => warmed.push(config.comfy.url)},
    probeComfy(url) {
      const probe = Promise.withResolvers();
      probes.push({...probe, url});
      return probe.promise;
    },
    async probeLmStudio(url) {
      calls.push(url);
      return {summary: 'api-ready', api: {ok: true}, models: [{id: 'gemma-4'}],
        loaded: [{identifier: 'ours'}, {identifier: 'chat'}]};
    },
  });
  return {api, config, calls, probes, warmed, events, lm};
}

test('startup and dashboard share only an in-flight probe, and LM starts without waiting for Comfy', async () => {
  const {api, config, calls, probes, warmed, events} = fixture();
  api.start();
  const first = api.serviceStatus(), second = api.methods['services.status']();
  await Promise.resolve();
  assert.equal(probes.length, 1);
  assert.deepEqual(calls, ['detect', config.lmstudio.url]);
  probes[0].resolve({summary: 'ready'});
  const state = await first;
  assert.deepEqual(await second, state);
  assert.equal(state.comfy.ownership, 'owned');
  assert.deepEqual(state.lmstudio.loaded.map(m => m.owned), [true, false]);
  assert.equal(state.lmstudio.gemma.id, 'gemma-4');
  assert.equal(state.sequence, 1);
  assert.equal(events.sequence, 1);
  assert.deepEqual(warmed, [config.comfy.url]);
  const next = api.serviceStatus();
  probes[1].resolve({summary: 'offline'});
  assert.equal((await next).comfy.summary, 'offline');
  assert.equal(events.sequence, 2);
});

test('a slow LM CLI does not delay warming the node definitions used by the first save', async () => {
  const {api, config, lm, probes, warmed} = fixture();
  const slow = Promise.withResolvers();
  lm.detect = () => slow.promise;
  const status = api.serviceStatus();
  probes[0].resolve({summary: 'ready'});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warmed, [config.comfy.url]);
  slow.resolve({available: true});
  await status;
  assert.equal(warmed.length, 1);
});

test('a settings change supersedes an older probe even when the new probe completes first', async () => {
  const {api, config, probes, warmed, events} = fixture();
  const old = api.serviceStatus();
  await api.methods['settings.update']({comfy: {...config.comfy, url: 'http://127.0.0.1:8199/'}});
  const current = api.serviceStatus();
  assert.notEqual(probes[1].url, probes[0].url);
  probes[1].resolve({summary: 'offline'});
  const state = await current;
  probes[0].resolve({summary: 'ready'});
  assert.deepEqual(await old, state);
  assert.equal(api.lastServiceSummary().comfy, '未运行');
  assert.deepEqual(warmed, []);
  assert.equal(probes.length, 2);
  assert.deepEqual(events.since(0).map(e => e.type), ['settings.changed', 'services.status']);
});

test('a service start takes a fresh snapshot and an old pending read follows it', async () => {
  const {api, probes, events} = fixture();
  const old = api.serviceStatus();
  const started = api.methods['services.startComfy']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes.length, 2);
  probes[0].resolve({summary: 'offline'});
  probes[1].resolve({summary: 'ready'});
  await started;
  assert.equal((await old).comfy.summary, 'ready');
  assert.equal(events.since(0).filter(e => e.type === 'services.status').length, 1);
});

test('LM detection failures leave Comfy status available and the next read can recover', async () => {
  const {api, probes, lm} = fixture();
  const detect = lm.detect;
  lm.detect = async () => { throw new Error('CLI failed'); };
  const first = api.serviceStatus();
  probes[0].resolve({summary: 'ready'});
  const state = await first;
  assert.equal(state.comfy.summary, 'ready');
  assert.equal(state.lmstudio.summary, 'config-error');
  lm.detect = detect;
  const next = api.serviceStatus();
  probes[1].resolve({summary: 'ready'});
  assert.equal((await next).lmstudio.summary, 'api-ready');
});
