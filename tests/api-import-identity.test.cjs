'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const bridge = require('../desktop/comfy-bridge-source.cjs');

async function fixture(afterConvert) {
  const root = {id: 'initial', nodes: [], serialize() { return {id: this.id, nodes: this.nodes}; }};
  const store = {openWorkflows: [], createNewTemporary(key) { return {key, path: 'workflows/' + key}; }};
  const app = {
    rootGraph: root, canvas: {}, extensionManager: {workflow: store},
    async loadGraphData(graph, clean, restore, workflow) {
      root.id = graph.id; workflow.activeState = {id: root.id};
      store.activeWorkflow = workflow;
      if (!store.openWorkflows.includes(workflow)) store.openWorkflows.push(workflow);
      return true;
    },
    async loadApiJson(prompt, key) {
      const owner = store.activeWorkflow;
      const workflow = owner.key === key ? owner : store.createNewTemporary(key);
      root.id = 'converted';
      root.nodes = Object.entries(prompt).map(([id, n]) => ({id, type: n.class_type}));
      workflow.activeState = {id: root.id};
      store.activeWorkflow = workflow;
      await afterConvert?.({app, root, owner, store});
    },
    async graphToPrompt() { return {workflow: root.serialize(), output: prompt}; },
  };
  const ctx = vm.createContext({app, comfyAPI: {app: {app}}});
  const run = async src => JSON.parse(JSON.stringify(await vm.runInContext(src.replace("import('/scripts/app.js')", 'Promise.resolve({app:globalThis.app})'), ctx)));
  const name = 'yingzuo-123', prompt = {1: {class_type: 'EmptyImage', inputs: {width: 128, height: 128}}};
  const initial = await run(bridge.loadGraphSource({name, graph: {id: 'blank', nodes: []}}));
  assert.equal(initial.ok, true, JSON.stringify(initial.error));
  const convert = () => run(bridge.convertApiSource({expectedName: name, prompt, fileName: 'uploaded.json'}));
  const read = () => run(bridge.snapshotSource({expectedName: name}));
  return {run, read, name, prompt, convert, initial};
}

test('official API import keeps the host workflow when ComfyUI resets its document ID', async () => {
  const f = await fixture();
  const loaded = await f.convert();
  assert.equal(loaded.ok, true, JSON.stringify(loaded.error));
  assert.equal(loaded.workflow.path, f.initial.workflow.path);
  assert.equal(loaded.workflow.documentId, 'converted');
  assert.equal((await f.read()).workflow.hostName, f.name);
  assert.equal((await f.run(bridge.setModeSource('graph', f.name))).ok, true);
  assert.deepEqual((await f.run(bridge.compileSource({expectedName: f.name}))).prompt, f.prompt);
});

for (const [label, change] of [
  ['another native load restores the same owner', async ({app, root, owner}) => app.loadGraphData(root.serialize(), true, true, owner)],
  ['another native workflow claims the same path and ID', ({store, owner}) => { store.activeWorkflow = {...owner}; }],
  ['the root and tracked document disagree', ({root}) => { root.id = 'foreign'; }],
]) {
  test('official API import stays unbound when ' + label, async () => {
    const f = await fixture(change);
    assert.equal((await f.convert()).error?.code, 'WORKFLOW_CHANGED');
    assert.equal((await f.read()).error?.code, 'WORKFLOW_CHANGED');
    assert.equal((await f.run(bridge.compileSource({expectedName: f.name}))).error?.code, 'WORKFLOW_CHANGED');
  });
}
