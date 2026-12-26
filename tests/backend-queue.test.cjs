'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventBus} = require('../desktop/core/events.cjs');
const {Database} = require('../desktop/repositories/database.cjs');
const {TaskRepository, SnapshotStore} = require('../desktop/repositories/task-repo.cjs');
const {QueueService} = require('../desktop/services/queue-service.cjs');
const {createVideoApi} = require('../desktop/services/video-api.cjs');
const {AssetIndex} = require('../desktop/services/asset-index.cjs');

const spec = workflowId => ({workflowId, snapshot: {title: workflowId, apiPrompt: {1: {inputs: {}}}}});
function fixture(t) {
  const db = Database.open(':memory:');
  const events = new EventBus();
  const store = {put: () => ({ref: 'ref', hash: 'hash'})};
  const tasks = new TaskRepository(db, store, {events});
  const q = new QueueService({tasks, events, clientId: 'test'});
  q.stop(); // 只检查队列持久化与事件，不访问实际生成服务。
  t.after(() => db.close());
  return {db, events, tasks, q, store};
}

test('批次在第二项失败时回滚，订阅者与事件重放均看不到未提交任务', t => {
  const {q, db, events, tasks} = fixture(t);
  const received = [];
  events.subscribe(e => received.push(e));
  db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON tasks WHEN NEW.seq = 2 BEGIN SELECT RAISE(ABORT, 'second task'); END");
  assert.throws(() => q.enqueueGroup([spec('a'), spec('b')]), /second task/);
  assert.deepEqual(tasks.list(), []);
  assert.equal(db.get('SELECT count(*) AS n FROM task_events').n, 0);
  assert.deepEqual(received, []);
  assert.deepEqual(events.since(0), []);
});

test('整组失败只清理本次新建且未被引用的快照，复用和补回的文件均保留', t => {
  const {q, db, tasks} = fixture(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-snapshots-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  tasks.snapshots = new SnapshotStore(path.join(dir, 'task-snapshots'));
  const initial = q.enqueue(spec('a'));
  const reused = tasks.snapshots.put(spec('b').snapshot);
  fs.unlinkSync(path.join(dir, initial.snapshotRef));
  const files = () => fs.readdirSync(dir, {recursive: true}).filter(f => f.endsWith('.json')).length;
  db.exec("CREATE TRIGGER fail_last BEFORE INSERT ON tasks WHEN NEW.seq = 4 BEGIN SELECT RAISE(ABORT,'failed insert'); END");
  assert.throws(() => q.enqueueGroup([spec('a'), spec('b'), spec('c')]), /failed insert/);
  assert.deepEqual(tasks.snapshotOf(initial), spec('a').snapshot);
  assert.deepEqual(tasks.snapshots.get(reused.ref, reused.hash), spec('b').snapshot);
  assert.equal(files(), 2);
  const broken = spec('bad');
  broken.snapshot.circular = broken.snapshot;
  assert.throws(() => q.enqueueGroup([spec('d'), broken]), /circular/i);
  assert.equal(files(), 2);
});

test('批量脱敏在落盘前完成，快照写入不占用 SQLite 写锁，通知能查到完整批次', t => {
  const {q, db, events, tasks, store} = fixture(t);
  const writes = [], seen = [];
  store.put = snapshot => { writes.push([snapshot.title, db.depth]); return {ref: 'ref', hash: 'hash'}; };
  tasks.secure = snapshot => {
    if (snapshot.title === 'bad') throw new Error('bad snapshot');
    return {...snapshot, title: 'safe-' + snapshot.title};
  };
  assert.throws(() => q.enqueueGroup([spec('a'), spec('bad')]), /bad snapshot/);
  assert.deepEqual(writes, []);
  events.subscribe(e => seen.push([e.data.seq, db.depth, tasks.list().length]));
  const exec = t.mock.method(db, 'exec');
  const group = q.enqueueGroup([spec('a'), spec('b'), spec('c')]);
  assert.equal(exec.mock.calls.filter(c => c.arguments[0].startsWith('SAVEPOINT')).length, 0);
  assert.deepEqual(writes, [['safe-a', 0], ['safe-b', 0], ['safe-c', 0]]);
  assert.deepEqual(seen, [[1, 0, 3], [2, 0, 3], [3, 0, 3]]);
  assert.deepEqual(events.since(0).map(e => e.data), group);
  assert.equal(tasks.nextQueued().id, group[0].id);
});

test('重启暂停和恢复按页提交，保留逐项历史和 FIFO，重复操作不生成新事件', async t => {
  const {q, db, tasks} = fixture(t);
  const group = q.enqueueGroup(Array.from({length: 1101}, (_, i) => spec(String(i))));
  tasks.transition(group[0].id, 'preparing');
  tasks.transition(group[1].id, 'cancelled');
  const exec = t.mock.method(db, 'exec');
  await q.recoverOnStartup();
  assert.equal(q.state().paused, true);
  assert.equal(db.get("SELECT count(*) AS n FROM tasks WHERE state = 'paused'").n, 1100);
  q.resume();
  assert.equal(q.state().paused, false);
  assert.equal(tasks.nextQueued().id, group[0].id);
  assert.equal(tasks.get(group[1].id).state, 'cancelled');
  assert.equal(db.get("SELECT count(*) AS n FROM tasks WHERE state = 'queued'").n, 1100);
  assert.deepEqual(tasks.events_(group[0].id).map(e => e.to_state), ['queued','preparing','paused','queued']);
  const count = () => db.get('SELECT count(*) AS n FROM task_events').n;
  const total = count();
  assert.equal(total, 1101 + 2 + 2200);
  q.resume();
  assert.equal(count(), total);
  assert.equal(exec.mock.calls.filter(c => c.arguments[0] === 'COMMIT').length, 6);
});

test('只读恢复不尝试写入，不能继续队列或创建新快照', async t => {
  const {db, q, tasks, store} = fixture(t);
  const saved = q.enqueue(spec('a'));
  db.readonly = true;
  const exec = t.mock.method(db, 'exec'), put = t.mock.method(store, 'put');
  await q.recoverOnStartup();
  assert.equal(q.state().paused, true);
  assert.throws(() => q.resume(), {code: 'READ_ONLY'});
  assert.throws(() => q.enqueue(spec('b')), {code: 'READ_ONLY'});
  assert.equal(q.state().paused, true);
  assert.deepEqual(tasks.get(saved.id), saved);
  assert.equal(put.mock.callCount(), 0);
  assert.equal(exec.mock.callCount(), 0);
});

test('启动暂停或继续时写入失败，队列保持暂停，重试没有重复历史或虚假通知', async t => {
  const {db, q, tasks, events} = fixture(t);
  const {id} = q.enqueue(spec('a'));
  const block = () => db.exec("CREATE TRIGGER block_state BEFORE UPDATE OF state ON tasks BEGIN SELECT RAISE(ABORT,'blocked'); END");
  const unblock = () => db.exec('DROP TRIGGER block_state');
  block();
  const before = events.sequence;
  assert.throws(() => q.recoverOnStartup(), /blocked/);
  assert.equal(q.state().paused, true);
  assert.deepEqual(events.since(before), []);
  unblock();
  await q.recoverOnStartup();
  const paused = events.sequence;
  block();
  assert.throws(() => q.resume(), /blocked/);
  assert.equal(q.state().paused, true);
  assert.equal(tasks.get(id).state, 'paused');
  assert.deepEqual(events.since(paused), []);
  unblock();
  q.resume();
  assert.equal(q.state().paused, false);
  assert.deepEqual(tasks.events_(id).map(e => e.to_state), ['queued','paused','queued']);
});

test('进度事件只更新对应的活跃任务，重复消息省去写盘，终态对迟到消息保持不变', t => {
  const {q, tasks, events, db} = fixture(t);
  const {id} = q.enqueue(spec('a'));
  for (const state of ['preparing','submitting']) tasks.transition(id, state);
  tasks.transition(id, 'submitted', {patch: {comfyPromptId: 'p'}});
  const send = type => q.handleSocketEvent({type, data: {prompt_id: 'p', value: 3, max: 5, node: '2'}});
  send('execution_start');
  send('progress');
  assert.equal(tasks.get(id).progress.value, 3);
  const updates = t.mock.method(db, 'run');
  send('progress');
  assert.equal(updates.mock.callCount(), 0);
  send('executing');
  assert.equal(tasks.get(id).progress.value, null);
  const completed = tasks.transition(id, 'succeeded', {patch: {progress: {cachedNodes: ['1']}}});
  const position = events.sequence;
  for (const type of ['progress','execution_start','executing','execution_cached']) send(type);
  assert.deepEqual(tasks.get(id), completed);
  assert.deepEqual(events.since(position), []);
  const reads = t.mock.method(db, 'get');
  send('unrelated');
  assert.equal(reads.mock.callCount(), 0);
  q.handleSocketEvent({type:'execution_start', data:{prompt_id:'other'}});
  assert.equal(events.since(position)[0].type, 'queue.external');
});

test('最近视频与作品使用有序索引，跳过缺失作品，不读取无关任务快照', t => {
  const {tasks, db} = fixture(t);
  const {methods} = createVideoApi({taskService:{tasks,freevideo:{}},db,acceptance:true,videoProcess:{}}, {});
  const index = new AssetIndex({db, roots:[], sharp:null});
  db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<2000)
    INSERT INTO tasks(id,kind,state,workflow_id,snapshot_ref,request_id,client_id,seq,created_at,updated_at)
    SELECT 't'||n, CASE WHEN n<=9 THEN 'freevideo' ELSE 'generate' END,'succeeded','w','ref','r'||n,'test',n,'now','now' FROM ids;
    INSERT INTO assets(id,canonical_path,root_id,kind,format,file_size,mtime,source,task_id,indexed_at,missing)
    SELECT 'a'||seq,'/out/'||seq,'output',CASE WHEN seq<=9 THEN 'video' ELSE 'image' END,'media',4096,seq/10,'generated',id,'now',seq=9 FROM tasks`);
  const plans = [], all = db.all.bind(db);
  db.all = (sql, ...args) => {
    plans.push(all('EXPLAIN QUERY PLAN ' + sql, ...args).map(row => row.detail).join('\n'));
    return all(sql, ...args);
  };
  const rows = methods['video.recent']();
  assert.deepEqual(rows.map(row => row.seq), [9,8,7,6,5,4,3,2]);
  assert.deepEqual(rows.map(row => row.assetId), [null,'a8','a7','a6','a5','a4','a3','a2']);
  assert.deepEqual(index.recent(3).map(row => row.id), ['a2000','a1990','a1991']);
  assert.match(plans[0], /SEARCH tasks USING INDEX tasks_kind_seq/);
  assert.match(plans[1], /SEARCH assets USING (?:COVERING )?INDEX assets_video_task/);
  assert.match(plans[2], /assets_visible_recent/);
  assert.doesNotMatch(plans.join('\n'), /TEMP B-TREE/);
});
