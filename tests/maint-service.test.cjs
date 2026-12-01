'use strict';
// 接线后的 maintenance.* / resources.* 与插件 Git 操作（只在临时目录中）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {Database} = require('../desktop/repositories/database.cjs');
const {createLocks} = require('../desktop/core/locks.cjs');
const {createMaintenanceService, nodeTypesOf} = require('../desktop/services/maintenance-service.cjs');
const ops = require('../desktop/maintenance/plugin-ops.cjs');

const ENV = {...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t'};
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], {stdio: 'pipe', env: ENV}).toString().trim();
const dirs = [], dbs = [];
test.after(() => { for (const d of dbs) { try { d.close(); } catch { /* 已关闭 */ } } for (const d of dirs) fs.rmSync(d, {recursive: true, force: true}); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-ms-')); dirs.push(d); return d; };

function setup(opt = {}) {
  const base = tmp(), root = path.join(base, 'ComfyUI');
  fs.mkdirSync(path.join(root, 'custom_nodes', 'node-a'), {recursive: true});
  fs.writeFileSync(path.join(root, 'custom_nodes', 'node-a', '__init__.py'), 'X=1\n');
  fs.mkdirSync(path.join(root, 'models', 'loras'), {recursive: true});
  fs.writeFileSync(path.join(root, 'models', 'loras', 'style.safetensors'), Buffer.alloc(64, 1));
  const ext = path.join(base, 'ext');
  fs.mkdirSync(path.join(ext, 'loras'), {recursive: true});
  fs.writeFileSync(path.join(root, 'extra_model_paths.yaml'), `other:\n  base_path: ${ext}\n  loras: loras\n`);
  const layout = {root: path.join(base, 'data'), trash: path.join(base, 'data', 'trash'), database: path.join(base, 'data', 'app.db')};
  fs.mkdirSync(layout.trash, {recursive: true});
  const db = Database.open(layout.database); dbs.push(db);
  const config = {comfy: {root, url: 'http://127.0.0.1:1/', python: ''}, maintenance: {keepBackups: 2}};
  const configRepo = {config, derived: () => ({backups: path.join(base, 'backups')})};
  const calls = [];
  const comfy = {verifyOwned: opt.verifyOwned ?? (async () => false), stop: async () => calls.push('stop'), ensureRunning: async () => calls.push('start'), record: opt.record ?? null, aliveImpl: opt.alive ?? (() => false)};
  const paused = [];
  const taskService = {hooks: {pauseSubmissions: () => { paused.push('p'); return () => paused.push('r'); }, waitForIdle: async () => {}, activeTasks: () => opt.active ?? []}, tasks: {list: () => [{id: 't1', seq: 1}], snapshotOf: () => ({apiPrompt: {1: {class_type: 'LoraLoader', inputs: {lora_name: 'style.safetensors'}}}})}};
  const editor = {workspace: {tabs: [{id: 'd1', title: '草稿一', graph: {nodes: [{id: 1, type: 'NodeA', widgets_values: ['style.safetensors']}]}}]}};
  const events = {emit: () => {}};
  const locks = createLocks();
  const mk = () => createMaintenanceService({portCheck: opt.portCheck ?? (async () => ({reachable: false, code: 'ECONNREFUSED'})), db, layout, configRepo, locks, events, comfy, taskService, editor, linkImpl: opt.linkImpl, pool: opt.pool, fetchImpl: opt.fetchImpl ?? (async () => { throw new Error('offline'); })});
  const svc = mk();
  const reopen = mk;
  return {base, root, ext, svc, db, calls, paused, layout, locks, reopen, taskService, configRepo};
}

test('resources.scan/detail/references：引用来自草稿和任务快照', async () => {
  const {svc} = setup();
  const s = await svc.methods['resources.scan']();
  const lora = s.items.find(i => i.name === 'style.safetensors');
  assert.ok(lora);
  const d = await svc.methods['resources.detail'](lora.id);
  const kinds = [...d.references.exact, ...d.references.possible].map(r => r.kind).sort();
  assert.deepEqual([...new Set(kinds)], ['draft', 'task']);
  const imp = await svc.methods['resources.impact'](lora.id);
  assert.ok(imp);
});

test('same Comfy name in two model roots selects the physical copy for detail, notes, hashing and moves', async () => {
  const {root, ext, reopen, layout} = setup();
  const name = 'style.safetensors';
  const legacy = `loras:${name}`;
  const original = path.join(root, 'models', 'loras', name);
  const other = path.join(ext, 'loras', name);
  const third = path.join(ext, 'third');
  fs.mkdirSync(third);
  fs.appendFileSync(path.join(root, 'extra_model_paths.yaml'), `third:\n  loras: ${third}\n`);
  fs.writeFileSync(path.join(layout.root, 'resource-notes.json'), JSON.stringify({version: 1, notes: {[legacy]: {description: 'old note'}}}));
  const api = reopen().methods;
  const initial = (await api['resources.scan']()).items[0];
  assert.equal((await api['resources.detail'](legacy)).description, 'old note');
  fs.writeFileSync(other, 'second copy');
  const copies = (await api['resources.scan']()).items;
  assert.equal(new Set(copies.map(it => it.id)).size, 2);
  assert.equal(copies[0].id, initial.id);
  await assert.rejects(api['resources.moveModel'](legacy, third), {code: 'CONFLICT'});
  const second = copies.find(it => it.id !== initial.id);
  const detail = await api['resources.detail'](second.id);
  assert.equal(detail.path, other);
  assert.equal(detail.description, null);
  assert.equal(detail.references.exact.length, 0);
  assert.ok(detail.references.possible.length);
  assert.equal(second.root, path.dirname(other));
  assert.equal((await api['resources.detail'](initial.id)).description, 'old note');
  await api['resources.setNote'](second.id, {description: 'second note'});
  assert.equal((await api['resources.hash'](second.id)).sha256, require('node:crypto').createHash('sha256').update('second copy').digest('hex'));
  assert.equal((await api['resources.quickUse'](second.id, 'tab')).available, false);
  assert.equal((await api['resources.moveModel'](second.id, third)).moved, path.join(third, name));
  assert.equal(fs.existsSync(other), false);
  assert.ok(fs.readFileSync(original).equals(Buffer.alloc(64, 1)));
  const moved = (await api['resources.scan']()).items.find(it => it.id !== initial.id);
  assert.equal((await api['resources.detail'](moved.id)).description, 'second note');
  assert.equal((await api['resources.detail'](initial.id)).description, 'old note');
  await assert.rejects(api['resources.detail'](second.id), {code: 'NOT_FOUND'});
});

test('an ambiguous legacy note is retained without assigning it to the surviving model on a later scan', async () => {
  const {ext, layout, reopen} = setup();
  const legacy = 'loras:style.safetensors';
  const file = path.join(layout.root, 'resource-notes.json');
  fs.writeFileSync(file, JSON.stringify({version: 1, notes: {[legacy]: {description: 'unknown owner'}}}));
  const other = path.join(ext, 'loras', 'style.safetensors');
  fs.writeFileSync(other, 'second copy');
  const scan = async () => {
    const api = reopen().methods;
    const {items} = await api['resources.scan']();
    for (const item of items) assert.equal((await api['resources.detail'](item.id)).description, null);
    return items.length;
  };
  assert.equal(await scan(), 2);
  fs.unlinkSync(other);
  assert.equal(await scan(), 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).unassigned[legacy].description, 'unknown owner');
});

test('禁用/启用插件走事务：拿环境锁、暂停队列、备份并记录 env_transactions', async () => {
  const {svc, root, db, paused} = setup();
  const r = await svc.methods['resources.disablePlugin']('node-a', '测试');
  assert.equal(r.status, 'done', JSON.stringify(r.error));
  assert.ok(!fs.existsSync(path.join(root, 'custom_nodes', 'node-a')));
  assert.ok(fs.existsSync(r.backupDir));
  assert.deepEqual(paused, ['p', 'r']);
  const rows = db.all('SELECT * FROM env_transactions');
  assert.equal(rows.length, 1); assert.equal(rows[0].phase, 'done'); assert.equal(rows[0].scope, 'plugin-disable');
  const r2 = await svc.methods['resources.enablePlugin']('node-a');
  assert.equal(r2.status, 'done');
  assert.ok(fs.existsSync(path.join(root, 'custom_nodes', 'node-a', '__init__.py')));
  const t = await svc.methods['maintenance.transactions']();
  assert.equal(t.length, 2);
});

test('环境锁被占用时事务被阻止，不改动任何文件', async () => {
  const base = setup();
  // 通过内部锁：先占用
  const locks = createLocks(); const release = locks.environment.tryAcquire('other');
  const svc = createMaintenanceService({portCheck: async () => ({reachable: false, code: 'ECONNREFUSED'}), db: base.db, layout: base.layout, configRepo: {config: {comfy: {root: base.root, url: 'http://127.0.0.1:1/'}}, derived: () => ({backups: path.join(base.base, 'b2')})}, locks, events: {emit() {}}, comfy: {verifyOwned: async () => false}, fetchImpl: async () => { throw new Error('x'); }});
  const r = await svc.methods['resources.disablePlugin']('node-a');
  assert.equal(r.status, 'blocked');
  assert.ok(fs.existsSync(path.join(base.root, 'custom_nodes', 'node-a')));
  release();
});

test('apply 失败自动从备份恢复', async () => {
  const {svc, root} = setup();
  const r = await svc.runTransaction({title: '坏操作', kind: 'test', roots: [path.join(root, 'custom_nodes')], requiredBytes: 0, apply: async () => { fs.rmSync(path.join(root, 'custom_nodes', 'node-a'), {recursive: true}); throw new Error('boom'); }});
  assert.equal(r.status, 'restored');
  assert.ok(fs.existsSync(path.join(root, 'custom_nodes', 'node-a', '__init__.py')));
});

test('R07 安装（本地仓库模拟）→ 移除进入回收区；移除前返回使用者清单', async () => {
  const {svc, root, base, layout} = setup();
  const src = path.join(base, 'src', 'cool-nodes'); fs.mkdirSync(src, {recursive: true});
  fs.writeFileSync(path.join(src, '__init__.py'), 'NODE_CLASS_MAPPINGS={}\n'); git(src, 'init', '-q'); git(src, 'add', '-A'); git(src, 'commit', '-qm', 'v1');
  assert.throws(() => ops.installPlan({comfyRoot: root, url: 'git@github.com:a/b.git', stagingRoot: base}), /https|无效/);
  assert.throws(() => ops.installPlan({comfyRoot: root, url: 'https://u:p@github.com/a/b', stagingRoot: base}), /https/);
  const plan = ops.installPlan({comfyRoot: root, url: src, allowLocal: true, stagingRoot: path.join(base, 'staging')});
  const r = await svc.runTransaction(plan);
  assert.equal(r.status, 'done', JSON.stringify(r.error));
  assert.ok(fs.existsSync(path.join(root, 'custom_nodes', 'cool-nodes', '__init__.py')));
  const pre = await svc.methods['resources.removePlugin']('cool-nodes');
  assert.equal(pre.needsConfirm, true);
  const rm = await svc.methods['resources.removePlugin']('cool-nodes', {confirm: true});
  assert.equal(rm.status, 'done');
  assert.ok(!fs.existsSync(path.join(root, 'custom_nodes', 'cool-nodes')));
  // R14：进入登记的回收区，可列出并恢复
  const list = await svc.methods['trash.list']();
  const item = list.items.find(e => e.kind === 'plugin' && e.origin.endsWith('cool-nodes'));
  assert.ok(item && fs.existsSync(item.stored));
  await assert.rejects(svc.methods['trash.purge']({ids: [item.id]}), e => e.code === 'CONFIRM_REQUIRED');
  await svc.methods['trash.restore'](item.id);
  assert.ok(fs.existsSync(path.join(root, 'custom_nodes', 'cool-nodes')));
});

test('U06 更新：本地补丁可重放则保留；冲突则列入待处理且补丁文件仍在', async () => {
  const {svc, base} = setup();
  const repo = path.join(base, 'repo'); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'a.py'), 'line1\nline2\nline3\n'); fs.writeFileSync(path.join(repo, 'b.py'), 'b\n');
  git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'v1');
  fs.writeFileSync(path.join(repo, 'b.py'), 'b changed upstream\n'); git(repo, 'commit', '-qam', 'v2'); git(repo, 'tag', 'v2');
  fs.writeFileSync(path.join(repo, 'a.py'), 'line1\nCONFLICT upstream\nline3\n'); git(repo, 'commit', '-qam', 'v3'); git(repo, 'tag', 'v3');
  git(repo, 'checkout', '-q', 'HEAD~2');
  fs.writeFileSync(path.join(repo, 'a.py'), 'line1\nline2 LOCAL PATCH\nline3\n');
  const patches = path.join(base, 'patches');
  const r = await svc.runTransaction(ops.updatePlan({repoDir: repo, revision: 'v2', patchesDir: patches, updateDeps: false, fetch: false}));
  assert.equal(r.status, 'done', JSON.stringify(r.error));
  assert.equal(r.result.pending, null);
  assert.match(fs.readFileSync(path.join(repo, 'a.py'), 'utf8'), /LOCAL PATCH/);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'v2'));
  // R03/D07：补丁冲突不能记为成功；预检阻止，环境与本地改动不变
  const r2 = await svc.runTransaction(ops.updatePlan({repoDir: repo, revision: 'v3', patchesDir: patches, updateDeps: false, fetch: false}));
  assert.equal(r2.status, 'blocked');
  assert.equal(r2.error.code, 'CONFLICT');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'v2'));
  assert.match(fs.readFileSync(path.join(repo, 'a.py'), 'utf8'), /LOCAL PATCH/);
  assert.ok(fs.readdirSync(patches).some(f => fs.readFileSync(path.join(patches, f), 'utf8').includes('LOCAL PATCH')));
});

test('R03：未跟踪文件与目标版本同名时阻止更新，文件不被覆盖', async () => {
  const {svc, base} = setup();
  const repo = path.join(base, 'repo2'); fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'a.py'), 'a\n'); git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'v1');
  fs.writeFileSync(path.join(repo, 'new.py'), 'upstream\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'v2'); git(repo, 'tag', 'v2');
  git(repo, 'checkout', '-q', 'HEAD~1'); fs.writeFileSync(path.join(repo, 'new.py'), 'mine\n');
  const r = await svc.runTransaction(ops.updatePlan({repoDir: repo, revision: 'v2', patchesDir: path.join(base, 'p2'), updateDeps: false, fetch: false}));
  assert.equal(r.status, 'blocked'); assert.match(r.error.message, /未跟踪/);
  assert.equal(fs.readFileSync(path.join(repo, 'new.py'), 'utf8'), 'mine\n');
});

test('更新禁用插件保留暂存区、工作区和末尾空格，启用后可移除', async () => {
  const {svc, base, root} = setup();
  const source = path.join(base, '源'), nodes = path.join(root, 'custom_nodes'), name = '示例 插件';
  fs.mkdirSync(source);
  git(source, 'init', '-q'); git(source, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(source, 'note.py'), 'base\n');
  fs.writeFileSync(path.join(source, 'legacy.txt'), Buffer.from([0xb2, 0xe2, 0xca, 0xd4, 10]));
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'v1'); git(source, 'tag', 'v1');
  fs.writeFileSync(path.join(source, 'upstream.py'), 'new\n');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'v2'); git(source, 'tag', 'v2');
  const repo = path.join(nodes, name + '.disabled');
  git(base, 'clone', '-q', '--config', 'core.autocrlf=false', source, repo); git(repo, 'checkout', '-q', 'v1');
  fs.writeFileSync(path.join(repo, 'note.py'), 'index  \n'); git(repo, 'add', 'note.py');
  fs.writeFileSync(path.join(repo, 'note.py'), 'worktree  \n');
  const legacyText = Buffer.from([0xd0, 0xde, 0xb8, 0xc4, 10]);
  fs.writeFileSync(path.join(repo, 'legacy.txt'), legacyText);
  const result = await svc.methods['maintenance.updatePlugin'](name, {revision: 'v2', updateDeps: false});
  assert.equal(result.status, 'done', JSON.stringify(result.error));
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(source, 'rev-parse', 'v2'));
  assert.equal(execFileSync('git', ['-C', repo, 'show', ':note.py'], {encoding: 'utf8'}), 'index  \n');
  assert.equal(fs.readFileSync(path.join(repo, 'note.py'), 'utf8'), 'worktree  \n');
  assert.deepEqual(fs.readFileSync(path.join(repo, 'legacy.txt')), legacyText);
  const enabled = await svc.methods['resources.enablePlugin'](name);
  assert.equal(enabled.status, 'done', JSON.stringify(enabled.error));
  fs.renameSync(path.join(nodes, name), repo);
  const removed = await svc.methods['resources.removePlugin'](name, {confirm:true});
  assert.equal(removed.status, 'done', JSON.stringify(removed.error));
  assert.equal(fs.existsSync(repo), false);
});

test('插件备份不包含外部 Git 工作树的索引时在切换前停止', async () => {
  const {svc, base} = setup();
  const repo = path.join(base, 'src'), checkout = path.join(base, 'linked');
  fs.mkdirSync(repo); git(repo, 'init', '-q'); git(repo, 'commit', '--allow-empty', '-qm', 'v1');
  git(repo, 'worktree', 'add', '--detach', checkout, 'HEAD');
  const original = git(checkout, 'rev-parse', 'HEAD');
  git(repo, 'commit', '--allow-empty', '-qm', 'v2');
  const result = await svc.runTransaction(ops.updatePlan({repoDir:checkout, revision:git(repo, 'rev-parse','HEAD'), fetch:false}));
  assert.equal(result.status, 'blocked'); assert.equal(result.error.code, 'UNSUPPORTED');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), original);
});

test('更新 ComfyUI 备份内置 venv 只遍历一次，外置环境单独备份', () => {
  const {root, base} = setup();
  fs.mkdirSync(path.join(root, '.git'));
  for (const envDir of [path.join(root, '.venv'), path.join(base, 'other-venv')]) {
    fs.mkdirSync(envDir);
    const plan = ops.updatePlan({repoDir:root, revision:'v1', python:path.join(envDir,'Scripts','python.exe')});
    assert.deepEqual(plan.roots, envDir === path.join(root, '.venv') ? [root] : [root, fs.realpathSync.native(envDir)]);
  }
});

test('R08 只能移动到同用途已登记目录；跨目录移动后原文件不在', async () => {
  const {svc, ext, root, locks, paused} = setup();
  const s = await svc.methods['resources.scan']();
  const lora = s.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras');
  await assert.rejects(svc.methods['resources.moveModel'](lora.id, os.tmpdir()), /已登记/);
  const hold = locks.environment.tryAcquire('维护');
  await assert.rejects(svc.methods['resources.moveModel'](lora.id, path.join(ext, 'loras')), e => e.code === 'LOCKED');
  assert.ok(fs.existsSync(path.join(root, 'models', 'loras', 'style.safetensors')), 'D12：维护持锁时不移动');
  hold();
  const r = await svc.methods['resources.moveModel'](lora.id, path.join(ext, 'loras'));
  assert.ok(fs.existsSync(r.moved));
  assert.deepEqual(paused.slice(-2), ['p', 'r'], '移动期间暂停提交，结束后释放');
  assert.equal(locks.environment.locked, false);
  assert.ok(!fs.existsSync(path.join(root, 'models', 'loras', 'style.safetensors')));
});

test('代码复核：同盘硬链接后源路径被替换，保留新源与已移动内容并报告冲突', async () => {
  const original = Buffer.alloc(64, 1), replacement = Buffer.alloc(64, 2);
  const {svc, root, ext, layout} = setup({linkImpl: (src, dest) => {
    fs.linkSync(src, dest);
    fs.renameSync(src, src + '.old');
    fs.writeFileSync(src, replacement);
  }});
  const scan = await svc.methods['resources.scan']();
  const lora = scan.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras');
  const r = await svc.methods['resources.moveModel'](lora.id, path.join(ext, 'loras'));
  assert.equal(r.status, 'conflict'); assert.equal(r.sourceKept, true);
  assert.deepEqual(fs.readFileSync(path.join(root, 'models', 'loras', 'style.safetensors')), replacement);
  assert.deepEqual(fs.readFileSync(r.moved), original);
  assert.equal(fs.readdirSync(path.join(layout.root, 'model-moves')).length, 1);
});

test('代码复核：恢复回收区插件也必须取得环境锁并拒绝外部 ComfyUI', async () => {
  const ctx = setup();
  const entry = new (require('../desktop/maintenance/trash-store.cjs').TrashStore)({trashDir: ctx.layout.trash})
    .move(path.join(ctx.root, 'custom_nodes', 'node-a'), {kind: 'plugin'});
  const held = ctx.locks.environment.tryAcquire('another-maintenance');
  try {
    await assert.rejects(ctx.svc.methods['trash.restore'](entry.id), e => e.code === 'LOCKED');
    assert.ok(fs.existsSync(entry.stored)); assert.ok(!fs.existsSync(entry.origin));
  } finally { held(); }
  const external = createMaintenanceService({db: ctx.db, layout: ctx.layout, locks: ctx.locks, events: {emit() {}},
    configRepo: {config: {comfy: {root: ctx.root, url: 'http://127.0.0.1:1/', python: ''}}, derived: () => ({backups: path.join(ctx.base, 'backups')})},
    comfy: {verifyOwned: async () => false}, taskService: ctx.taskService, fetchImpl: async () => new Response('{}')});
  await assert.rejects(external.methods['trash.restore'](entry.id), e => e.code === 'NOT_OWNED');
  assert.ok(fs.existsSync(entry.stored)); assert.ok(!fs.existsSync(entry.origin));
  const restored = await ctx.svc.methods['trash.restore'](entry.id);
  assert.equal(restored.id, entry.id); assert.ok(fs.existsSync(entry.origin));
  assert.equal(ctx.locks.environment.locked, false);
  assert.equal((await ctx.svc.methods['maintenance.transactions']()).find(t => t.scope === 'plugin-restore').phase, 'done');
});

test('U07 备份列表与保留：使用中/每个来源最近一份不清理', async () => {
  const {svc} = setup();
  for (let i = 0; i < 3; i++) assert.equal((await svc.methods['maintenance.createBackup']()).status, 'done');
  const b = await svc.methods['maintenance.backups']();
  assert.equal(b.backups.length, 3);
  assert.equal(b.prunable.length, 1);
  const p = await svc.methods['maintenance.pruneBackups']();
  assert.equal(p.moved.length, 1);
  assert.equal((await svc.methods['maintenance.backups']()).backups.length, 2);
});

test('nodeTypesOf 支持 UI 与 API 图', () => {
  assert.deepEqual(nodeTypesOf({nodes: [{type: 'A'}], definitions: {subgraphs: [{nodes: [{type: 'B'}]}]}}), ['A', 'B']);
  assert.deepEqual(nodeTypesOf({1: {class_type: 'C'}}), ['C']);
});

test('D06/PR11-R02：继续恢复与恢复备份走同一保护——外部服务运行时拒绝；失败后保持暂停并拒绝新维护', async () => {
  const ext = setup({fetchImpl: async () => new Response('{}', {status: 200})});
  await assert.rejects(ext.svc.methods['maintenance.resumeRestore']('no-such'), e => e.code === 'NOT_OWNED');
  assert.deepEqual(ext.paused, ['p', 'r'], 'C03：先暂停并等待空闲，再以后端状态为准；被拒绝时释放租约、不登记阻断');
  assert.equal((await ext.svc.methods['maintenance.holds']()).length, 0);
  const {svc, paused} = setup();
  await assert.rejects(svc.methods['maintenance.resumeRestore']('no-such'));
  assert.deepEqual(paused, ['p'], '失败后租约未释放');
  assert.equal((await svc.methods['maintenance.holds']()).length, 1);
  await assert.rejects(svc.methods['maintenance.createBackup'](), e => e.code === 'INVALID_STATE');
});

function moveFixture(opt = {}) {
  const ctx = setup(opt); const crypto = require('node:crypto');
  const r1 = path.join(ctx.base, 'ComfyUI', 'models', 'checkpoints'); fs.mkdirSync(r1, {recursive: true});
  const moves = path.join(ctx.layout.root, 'model-moves'); fs.mkdirSync(moves, {recursive: true});
  const h = b => crypto.createHash('sha256').update(b).digest('hex');
  const mk = (name, body) => { const p = path.join(r1, name); fs.writeFileSync(p, body); return p; };
  const journal = (name, j) => fs.writeFileSync(path.join(moves, `${name}.json`), JSON.stringify(j));
  return {...ctx, r1, moves, h, mk, journal};
}

function ownedMaintenanceFixture({mismatch, offline = false} = {}) {
  const ctx = moveFixture(), {ComfyProcessManager} = require('../desktop/services/comfy-process.cjs');
  const cfg = ctx.configRepo.config.comfy; cfg.python = path.join(ctx.root, 'python.exe');
  const registered = {...cfg}, calls = []; let alive = true;
  const comfy = new ComfyProcessManager({registryFile: path.join(ctx.layout.root, 'services.json'), logsDir: ctx.layout.root,
    aliveImpl: () => alive, identityImpl: async () => ({executable: registered.python, startTime: 'fixture-start'}),
    killImpl: async () => { calls.push('kill'); alive = false; return true; }});
  comfy.writeRegistry({services: {comfy: {pid: 98765, executable: registered.python, configuredExecutable: registered.python,
    startTime: 'fixture-start', cwd: registered.root, url: registered.url}}});
  if (mismatch === 'url') cfg.url = 'http://127.0.0.1:2/';
  if (mismatch === 'root') { cfg.root = path.join(ctx.base, 'other-ComfyUI'); fs.mkdirSync(cfg.root); }
  if (mismatch === 'python') cfg.python = path.join(ctx.root, 'other-python.exe');
  const verify = comfy.verifyOwned.bind(comfy), stop = comfy.stop.bind(comfy);
  comfy.verifyOwned = async expected => { calls.push({verify: expected && {...expected}}); return verify(expected); };
  comfy.stop = async expected => { calls.push({stop: expected && {...expected}}); return stop(expected); };
  comfy.ensureRunning = async () => { calls.push('start'); };
  const svc = createMaintenanceService({db: ctx.db, layout: ctx.layout, configRepo: ctx.configRepo, locks: ctx.locks,
    events: {emit() {}}, comfy, taskService: ctx.taskService,
    portCheck: async () => ({reachable: false, code: 'ECONNREFUSED'}),
    fetchImpl: async u => { if (offline) throw new Error('offline'); return new Response(JSON.stringify(String(u).endsWith('/queue') ? {queue_running: [], queue_pending: []} : {})); }});
  const src = ctx.mk('original.safetensors', 'COPY'), dest = ctx.mk('moved.safetensors', 'COPY');
  ctx.journal('move', {src, dest, tmp: dest + '.yz-moving', sha256: ctx.h('COPY')});
  return {...ctx, svc, comfy, calls, src, cfg};
}

test('集成复核：维护、恢复和模型移动核对绑定当前配置，不停止旧配置的进程', async () => {
  for (const mismatch of ['url', 'root', 'python']) {
    const ctx = ownedMaintenanceFixture({mismatch});
    const result = await ctx.svc.methods['maintenance.createBackup']();
    assert.equal(result.status, 'blocked', mismatch); assert.equal(result.error.code, 'NOT_OWNED');
    await assert.rejects(ctx.svc.methods['maintenance.resumeRestore']('missing'), e => e.code === 'NOT_OWNED');
    assert.equal((await ctx.svc.recoverModelMoves())[0].action, 'deferred');
    assert.ok(fs.existsSync(ctx.src)); assert.equal(ctx.comfy.record.pid, 98765);
    assert.ok(!ctx.calls.includes('kill')); assert.ok(!ctx.calls.includes('start'));
    assert.equal(ctx.locks.environment.locked, false);
  }
});

test('集成复核：正确 owned 配置的维护、恢复及离线移动停止传递当前配置', async () => {
  for (const operation of ['backup', 'restore', 'moves', 'move-new']) {
    const ctx = ownedMaintenanceFixture({offline: operation.startsWith('move')});
    if (operation === 'backup') assert.equal((await ctx.svc.methods['maintenance.createBackup']()).status, 'done');
    if (operation === 'restore') await assert.rejects(ctx.svc.methods['maintenance.resumeRestore']('missing'), e => e.code === 'NOT_FOUND');
    if (operation === 'moves') assert.equal((await ctx.svc.recoverModelMoves())[0].action, 'completed');
    if (operation === 'move-new') {
      const scan = await ctx.svc.methods['resources.scan']();
      const model = scan.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras');
      assert.ok(fs.existsSync((await ctx.svc.methods['resources.moveModel'](model.id, path.join(ctx.ext, 'loras'))).moved));
    }
    const stops = ctx.calls.filter(c => c && typeof c === 'object' && Object.hasOwn(c, 'stop'));
    assert.equal(stops.length, 1, operation); assert.deepEqual(stops[0].stop, ctx.cfg, operation);
    assert.ok(ctx.calls.includes('kill')); assert.equal(ctx.locks.environment.locked, false);
  }
});
test('R06：跨盘移动中断后启动核对——目标完整则删源，未证实身份的半成品保留待处理', async () => {
  const {svc, r1, moves, h, mk, journal} = moveFixture();
  const s1 = mk('s1.safetensors', 'AAA'), d1 = mk('d1.safetensors', 'AAA');
  journal('a', {src: s1, dest: d1, tmp: d1 + '.yz-moving', sha256: h('AAA')});
  const s2 = mk('s2.safetensors', 'BBB'), d2 = path.join(r1, 'd2.safetensors'), t2 = mk('d2.safetensors.yz-moving', 'BB');
  journal('b', {src: s2, dest: d2, tmp: t2, sha256: h('BBB')});
  const r = await svc.recoverModelMoves();
  assert.deepEqual(r.map(x => x.action).sort(), ['completed', 'needs-attention']);
  assert.ok(!fs.existsSync(s1) && fs.existsSync(d1));
  assert.ok(fs.existsSync(s2) && fs.existsSync(t2));
  assert.deepEqual(fs.readdirSync(moves), ['b.json']);
});
test('S04：源路径出现新内容（含同大小）——不删除、两份保留、标冲突且下次仍保留', async () => {
  const {svc, moves, h, mk, journal} = moveFixture();
  const src = mk('m.safetensors', 'NEW'), dest = mk('m2.safetensors', 'OLD'); // 同大小、内容不同
  journal('a', {src, dest, tmp: dest + '.yz-moving', sha256: h('OLD')});
  const r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'conflict');
  assert.equal(fs.readFileSync(src, 'utf8'), 'NEW', 'sourcePreserved');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'OLD');
  assert.equal((await svc.recoverModelMoves())[0].action, 'conflict'); assert.equal(fs.readdirSync(moves).length, 1);
});
test('S04：源缺失＋目标损坏保留现场；源缺失＋只有完整临时副本则补完；非法 journal 不动文件', async () => {
  const {svc, base, moves, h, mk, journal} = moveFixture();
  const d1 = mk('x.safetensors', 'BAD'), t1 = mk('x.safetensors.yz-moving', 'GOOD');
  journal('a', {src: path.join(path.dirname(d1), 'gone.safetensors'), dest: d1, tmp: t1, sha256: h('GOOD')});
  let r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'needs-attention'); assert.ok(fs.existsSync(t1) && fs.existsSync(d1)); fs.rmSync(path.join(moves, 'a.json'));
  const d2 = path.join(path.dirname(d1), 'y.safetensors'), t2 = mk('y.safetensors.yz-moving', 'ONLY');
  journal('b', {src: path.join(path.dirname(d1), 'gone2.safetensors'), dest: d2, tmp: t2, sha256: h('ONLY')});
  r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'completed-from-temp'); assert.equal(fs.readFileSync(d2, 'utf8'), 'ONLY');
  const outside = path.join(base, 'outside.txt'); fs.writeFileSync(outside, 'keep');
  const d3 = mk('z.safetensors', 'keep');
  journal('c', {src: outside, dest: d3, tmp: d3 + '.yz-moving', sha256: h('keep')});
  r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'needs-attention'); assert.ok(fs.existsSync(outside));
});
test('S04：有任务运行时推迟核对，不动文件、journal 保留', async () => {
  const {svc, h, mk, journal, moves} = moveFixture({active: [{id: 't'}]});
  const s = mk('a.safetensors', 'A'), d = mk('b.safetensors', 'A');
  journal('a', {src: s, dest: d, tmp: d + '.yz-moving', sha256: h('A')});
  const r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'deferred'); assert.ok(fs.existsSync(s)); assert.equal(fs.readdirSync(moves).length, 1);
});

test('S02：恢复阻断持久化——重启后仍暂停、拒绝维护/移动；无关备份恢复不解除；无备份阻断需确认解除', async () => {
  const {svc, paused, reopen, layout} = setup();
  await assert.rejects(svc.methods['maintenance.resumeRestore']('no-such'));
  assert.ok(fs.existsSync(path.join(layout.root, 'maintenance-holds.json')));
  paused.length = 0;
  const svc2 = reopen();
  assert.deepEqual(paused, ['p'], '重启时重新取得暂停租约');
  assert.equal((await svc2.methods['maintenance.holds']()).length, 1);
  assert.ok(svc2.gate());
  await assert.rejects(svc2.methods['maintenance.createBackup'](), e => e.code === 'INVALID_STATE');
  // 无关备份恢复（失败或成功）都不解除来源不明的阻断
  await assert.rejects(svc2.methods['maintenance.restoreBackup']('/nope'), e => e.code === 'NOT_FOUND');
  assert.ok(svc2.gate());
  const h = (await svc2.methods['maintenance.holds']())[0];
  await assert.rejects(svc2.methods['maintenance.clearHold'](h.id), e => e.details?.needsConfirm);
  await svc2.methods['maintenance.clearHold'](h.id, {confirm: true});
  assert.equal(svc2.gate(), null); assert.equal(paused.at(-1), 'r', '租约释放');
  assert.equal((await reopen().methods['maintenance.holds']()).length, 0);
});
test('S02：本应用启动的 ComfyUI 中有其他客户端任务——视为不可停止，阻止维护', async () => {
  const json = v => new Response(JSON.stringify(v), {status: 200});
  const {svc} = setup({verifyOwned: async () => true, fetchImpl: async url => (String(url).endsWith('/queue') ? json({queue_running: [[1, 'p-native', {}, {}, []]], queue_pending: []}) : json({}))});
  const r = await svc.methods['maintenance.createBackup']();
  assert.equal(r.status, 'blocked'); assert.match(r.error.message, /外部服务/);
});

test('代码复核：后端队列应答缺字段或含无法识别的任务时不能当成空队列', async () => {
  for (const queue of [{}, {queue_running: [], queue_pending: null}, {queue_running: [[0]], queue_pending: []}, {queue_running: [], queue_pending: [{prompt_id: 'foreign'}]}]) {
    const {svc, root, calls} = setup({verifyOwned: async () => true, fetchImpl: async u => new Response(JSON.stringify(String(u).endsWith('queue') ? queue : {}))});
    const r = await svc.methods['resources.disablePlugin']('node-a');
    assert.equal(r.status, 'blocked'); assert.equal(r.error.code, 'NOT_OWNED');
    assert.deepEqual(calls, []); assert.ok(fs.existsSync(path.join(root, 'custom_nodes', 'node-a')));
  }
});

test('代码复核：HTTPS 服务未显式配置端口时以443核对占用', async () => {
  const ctx = setup(); let checkedPort;
  const svc = createMaintenanceService({db: ctx.db, layout: ctx.layout, locks: ctx.locks, events: {emit() {}},
    configRepo: {config: {comfy: {root: ctx.root, url: 'https://localhost/', python: ''}}, derived: () => ({backups: path.join(ctx.base, 'backups')})},
    comfy: {verifyOwned: async () => false}, taskService: ctx.taskService,
    portCheck: async (_host, port) => { checkedPort = port; return port === 443 ? {reachable: true} : {reachable: false, code: 'ECONNREFUSED'}; },
    fetchImpl: async () => { throw new Error('TLS unavailable'); }});
  const r = await svc.methods['resources.disablePlugin']('node-a');
  assert.equal(checkedPort, 443); assert.equal(r.status, 'blocked'); assert.equal(r.error.code, 'NOT_OWNED');
  assert.ok(fs.existsSync(path.join(ctx.root, 'custom_nodes', 'node-a')));
});

/* ---------- 第三轮 C02/C05 ---------- */
const exdev = () => { throw Object.assign(new Error('cross-device'), {code: 'EXDEV'}); };
test('C05：正常跨盘移动——复制期间源被替换则两份保留并记录冲突，不删除新源', async () => {
  const {WorkerPool} = require('../desktop/core/worker-pool.cjs'); const pool = new WorkerPool({size: 1}); const orig = pool.run.bind(pool);
  const ctx = setup({pool, linkImpl: (a, b) => (a.endsWith('.yz-moving') ? fs.linkSync(a, b) : exdev())});
  const s = await ctx.svc.methods['resources.scan']();
  const lora = {...s.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras'), path: path.join(ctx.root, 'models', 'loras', 'style.safetensors')};
  pool.run = async (k, a) => { const r = await orig(k, a); if (k === 'copyFile' && a.src === lora.path) fs.writeFileSync(lora.path, Buffer.alloc(64, 2)); return r; };
  try {
    const r = await ctx.svc.methods['resources.moveModel'](lora.id, path.join(ctx.ext, 'loras'));
    assert.equal(r.status, 'conflict', JSON.stringify(r)); assert.ok(r.sourceKept);
    assert.deepEqual(fs.readFileSync(lora.path), Buffer.alloc(64, 2), '新源保留');
    assert.deepEqual(fs.readFileSync(r.moved), Buffer.alloc(64, 1), '复制结果保留');
    const moves = path.join(ctx.layout.root, 'model-moves');
    assert.equal(fs.readdirSync(moves).length, 1); assert.ok(JSON.parse(fs.readFileSync(path.join(moves, fs.readdirSync(moves)[0]), 'utf8')).conflict);
  } finally { await pool.close(); }
});
test('C05：提交前目标出现——拒绝覆盖，保留源与临时副本；已有不同 tmp 时不移动也不删除', async () => {
  const ctx = setup({linkImpl: exdev});
  const s = await ctx.svc.methods['resources.scan']();
  const lora = {...s.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras'), path: path.join(ctx.root, 'models', 'loras', 'style.safetensors')};
  const dest = path.join(ctx.ext, 'loras', 'style.safetensors'), tmpf = dest + '.yz-moving';
  fs.writeFileSync(tmpf, 'OTHER');
  await assert.rejects(ctx.svc.methods['resources.moveModel'](lora.id, path.join(ctx.ext, 'loras')), e => e.code === 'CONFLICT');
  assert.equal(fs.readFileSync(tmpf, 'utf8'), 'OTHER'); assert.ok(fs.existsSync(lora.path)); fs.rmSync(tmpf);
  const {WorkerPool} = require('../desktop/core/worker-pool.cjs'); const pool = new WorkerPool({size: 1}); const orig = pool.run.bind(pool);
  pool.run = async (k, a) => { const r = await orig(k, a); if (k === 'copyFile' && a.dest === tmpf) fs.writeFileSync(dest, 'RACE'); return r; };
  const ctx2 = {...ctx};
  try {
    // 目标在复制后出现：硬链接 EEXIST，独占复制也失败
    const svc = createMaintenanceService({portCheck: async () => ({reachable: false, code: 'ECONNREFUSED'}), db: ctx.db, layout: ctx.layout, configRepo: {config: {comfy: {root: ctx.root, url: 'http://127.0.0.1:1/', python: ''}}, derived: () => ({backups: path.join(ctx.base, 'backups')})}, locks: ctx.locks, events: {emit() {}}, comfy: {verifyOwned: async () => false}, taskService: ctx.taskService, pool, linkImpl: (a, b) => (a.endsWith('.yz-moving') ? fs.linkSync(a, b) : exdev()), fetchImpl: async () => { throw new Error('offline'); }});
    const s2 = await svc.methods['resources.scan']();
    const l2 = s2.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras');
    await assert.rejects(svc.methods['resources.moveModel'](l2.id, path.join(ctx2.ext, 'loras')), e => e.code === 'CONFLICT');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'RACE', '不覆盖目标'); assert.ok(fs.existsSync(lora.path), '源保留'); assert.ok(fs.existsSync(tmpf), '临时副本保留');
  } finally { await pool.close(); }
});
test('C05：启动核对——后端有其他来源任务（或无法确认）时推迟，journal 与文件不动', async () => {
  const fetchImpl = async u => (String(u).endsWith('queue') ? new Response(JSON.stringify({queue_running: [[0, 'foreign']], queue_pending: []})) : new Response('{}'));
  const {svc, h, mk, journal, moves} = moveFixture({fetchImpl, verifyOwned: async () => true});
  svc; const s = mk('a.safetensors', 'A'), d = mk('b.safetensors', 'A');
  journal('a', {src: s, dest: d, tmp: d + '.yz-moving', sha256: h('A')});
  const r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'deferred'); assert.ok(fs.existsSync(s) && fs.existsSync(d)); assert.equal(fs.readdirSync(moves).length, 1);
});
test('C05：启动核对——目标完整但 tmp 被替换为不同内容时保留 tmp、不删源', async () => {
  const {svc, h, mk, journal} = moveFixture();
  const s = mk('a.safetensors', 'AAAA'), d = mk('b.safetensors', 'AAAA'), t = mk('b.safetensors.yz-moving', 'XXXXXXXX');
  journal('a', {src: s, dest: d, tmp: t, sha256: h('AAAA')});
  const r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'needs-attention'); assert.ok(fs.existsSync(t) && fs.existsSync(s));
});

test('代码复核：短于源的未知临时文件也不能仅凭大小删除', async () => {
  const {svc, h, mk, journal, moves} = moveFixture();
  const src = mk('short-src.safetensors', 'AAAA'), dest = path.join(path.dirname(src), 'short-dest.safetensors');
  const temp = mk('short-dest.safetensors.yz-moving', 'NEW');
  journal('short', {src, dest, tmp: temp, sha256: h('AAAA')});
  const r = await svc.recoverModelMoves();
  assert.equal(r[0].action, 'needs-attention');
  assert.equal(fs.readFileSync(temp, 'utf8'), 'NEW'); assert.equal(fs.readFileSync(src, 'utf8'), 'AAAA');
  assert.equal(fs.readdirSync(moves).length, 1);
});
test('C02：apply 中途进程被结束——重启后从事务记录重建阻断、保留备份；未修改环境的事务取消登记', async () => {
  const {svc, db, reopen, paused, root} = setup();
  const r = await svc.methods['maintenance.createBackup']();
  db.run("INSERT INTO env_transactions (id, scope, phase, backup_ref, target_manifest, journal, created_at, updated_at) VALUES ('mt-killed','plugin-update','apply',?,?, '[]', 'x', 'x')", r.backupDir, JSON.stringify({roots: [root]}));
  db.run("INSERT INTO env_transactions (id, scope, phase, journal, created_at, updated_at) VALUES ('mt-early','plugin-update','backup','[]','x','x')");
  paused.length = 0;
  const svc2 = reopen();
  const holds = await svc2.methods['maintenance.holds']();
  assert.deepEqual(holds.map(h => h.id), ['mt-killed']); assert.equal(holds[0].backupDir, r.backupDir); assert.deepEqual(holds[0].roots, [root]);
  assert.deepEqual(paused, ['p']);
  assert.equal(db.get("SELECT phase FROM env_transactions WHERE id='mt-early'").phase, 'cancelled');
  assert.ok((await svc2.methods['maintenance.backups']()).backups.find(b => b.dir === r.backupDir).inUse, '阻断使用的备份不可清理');
  await assert.rejects(svc2.methods['maintenance.createBackup'](), e => e.code === 'INVALID_STATE');
  // 第三次启动仍阻断（已写入 holds 文件）；恢复对应备份后解除并标记事务
  const svc3 = reopen();
  assert.equal((await svc3.methods['maintenance.holds']()).length, 1);
  await svc3.methods['maintenance.restoreBackup'](r.backupDir);
  assert.equal((await svc3.methods['maintenance.holds']()).length, 0);
  assert.equal(db.get("SELECT phase FROM env_transactions WHERE id='mt-killed'").phase, 'restored');
});
test('C02：持久化 phase 在 apply 之前写入 apply、备份完成即登记 backupRef', async () => {
  const {svc, db, root} = setup(); let seen = null;
  await svc.runTransaction({title: 't', kind: 'x', roots: [path.join(root, 'custom_nodes')], requiredBytes: 0, apply: async () => { seen = db.get('SELECT phase, backup_ref FROM env_transactions'); }});
  assert.equal(seen.phase, 'apply'); assert.ok(seen.backup_ref);
});
test('C02：holds 文件不是数组时按阻断处理', async () => {
  const {layout, reopen} = setup();
  fs.writeFileSync(path.join(layout.root, 'maintenance-holds.json'), '{"a":1}');
  assert.ok(reopen().gate());
});

/* ---------- RV04：探测失败 ≠ 确认停止 ---------- */
const timeoutFetch = async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), {name: 'TimeoutError'}); };
const portTimeout = async () => ({reachable: false, code: 'TIMEOUT', error: '连接超时'});
for (const [name, opt] of [
  ['system_stats 超时 + 端口超时', {fetchImpl: timeoutFetch, portCheck: portTimeout}],
  ['system_stats 返回 500', {fetchImpl: async () => new Response('err', {status: 500})}],
  ['端口可连接但身份未知', {fetchImpl: timeoutFetch, portCheck: async () => ({reachable: true})}],
  ['登记 PID 活着但 HTTP 不通（身份无法核实）', {fetchImpl: timeoutFetch, record: {pid: 4242}, alive: () => true}],
]) {
  test(`RV04：${name}——unknown，不移动/不恢复/不进入 apply，文件不动`, async () => {
    const {svc, h, mk, journal, moves, calls, root} = moveFixture(opt);
    const s = mk('a.safetensors', 'A'), d = mk('b.safetensors', 'A');
    journal('a', {src: s, dest: d, tmp: d + '.yz-moving', sha256: h('A')});
    const r = await svc.recoverModelMoves();
    assert.equal(r[0].action, 'deferred'); assert.ok(fs.existsSync(s) && fs.existsSync(d)); assert.equal(fs.readdirSync(moves).length, 1);
    const scan = await svc.methods['resources.scan']();
    const lora = scan.items.find(i => i.name === 'style.safetensors' && i.folder === 'loras');
    await assert.rejects(svc.methods['resources.moveModel'](lora.id, path.join(root, '..', 'ext', 'loras')), e => e.code === 'NOT_OWNED');
    assert.ok(fs.existsSync(path.join(root, 'models', 'loras', 'style.safetensors')));
    const t = await svc.methods['resources.disablePlugin']('node-a', 'x');
    assert.notEqual(t.status, 'done'); assert.ok(fs.existsSync(path.join(root, 'custom_nodes', 'node-a')), '未进入 apply');
    assert.deepEqual(calls.filter(c => c === 'stop'), []);
  });
}
test('RV04：本应用启动的进程存活但 HTTP 不通——先停止并等待退出，再继续核对', async () => {
  const {svc, h, mk, journal, calls} = moveFixture({fetchImpl: timeoutFetch, portCheck: portTimeout, verifyOwned: async () => true});
  const s = mk('a.safetensors', 'A'), d = mk('b.safetensors', 'A');
  journal('a', {src: s, dest: d, tmp: d + '.yz-moving', sha256: h('A')});
  const r = await svc.recoverModelMoves();
  assert.deepEqual(calls.filter(c => c === 'stop'), ['stop']);
  assert.equal(r[0].action, 'completed');
});
test('RV04：真正已退出（端口拒绝连接、无存活登记进程）——仍可正常操作', async () => {
  const {svc, h, mk, journal} = moveFixture({fetchImpl: timeoutFetch});
  const s = mk('a.safetensors', 'A'), d = mk('b.safetensors', 'A');
  journal('a', {src: s, dest: d, tmp: d + '.yz-moving', sha256: h('A')});
  assert.equal((await svc.recoverModelMoves())[0].action, 'completed');
});

test('RV08：快捷使用不再传空 references（交由统一入口按标签当前参考图关系解析）；确认后固定 tabId/revision，期间改图拒绝', async () => {
  const ctx = setup();
  let revision = 4; const enq = [];
  const g = () => ({1: {class_type: 'CheckpointLoaderSimple', inputs: {ckpt_name: 'a.safetensors'}}, 2: {class_type: 'KSampler', inputs: {model: ['1', 0]}}, 3: {class_type: 'LoadImage', inputs: {image: 'old-backend.png'}}});
  ctx.taskService.compile = async (tabId, {expectedRevision = null} = {}) => {
    if (expectedRevision !== null && expectedRevision !== revision) { const e = new Error('版本已变'); e.code = 'REVISION_MISMATCH'; throw e; }
    return {tabId, revision, apiPrompt: g()};
  };
  ctx.taskService.submissions = {enqueueCompiled: (c, prompt, opts) => { enq.push({tabId: c.tabId, opts}); return {id: 'task'}; }};
  const svc = ctx.reopen();
  await svc.methods['resources.scan']();
  const lora = (await svc.methods['resources.scan']()).items.find(i => i.name === 'style.safetensors');
  await svc.methods['resources.setNote'](lora.id, {architecture: 'sdxl'});
  const plan = await svc.methods['resources.quickUse'](lora.id, 'tabA', {});
  assert.equal(plan.tabId, 'tabA'); assert.equal(plan.revision, 4);
  await assert.rejects(svc.methods['resources.quickUse'](lora.id, 'tabA', {run: true}), /确认时的标签版本/);
  revision = 5; // 确认期间图被修改
  await assert.rejects(svc.methods['resources.quickUse'](lora.id, plan.tabId, {run: true, expectedRevision: plan.revision}), e => e.code === 'REVISION_MISMATCH');
  assert.equal(enq.length, 0);
  revision = 4;
  if (plan.available) {
    await svc.methods['resources.quickUse'](lora.id, plan.tabId, {run: true, expectedRevision: plan.revision});
    assert.equal(enq.length, 1); assert.equal(enq[0].tabId, 'tabA');
    assert.equal(Object.hasOwn(enq[0].opts, 'references'), false, '不传 references，由 refsForRun 按标签关系解析并做缺失检查');
  }
  assert.ok(plan.available, plan.reason);
});
