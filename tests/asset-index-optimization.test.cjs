'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Database} = require('../desktop/repositories/database.cjs');
const {AssetIndex, idFor} = require('../desktop/services/asset-index.cjs');

// Seed a real SQLite catalogue whose original output files have been moved away.
function setup(t, count, batch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-index-'));
  const output = path.join(dir, 'output');
  const db = Database.open(':memory:');
  t.after(() => { db.close(); fs.rmSync(dir, {recursive: true, force: true}); });
  const index = new AssetIndex({db, roots: [{id: 'out', path: output}], batch, sharp: null});
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const file = path.join(output, i + '.png');
      db.run("INSERT INTO assets(id, canonical_path, root_id, kind, format, file_size, mtime, source, indexed_at) VALUES(?, ?, 'out', 'image', 'png', 8, ?, 'scan', '2026-01-01')",
        idFor(file), file, Math.floor(i / 3));
    }
  });
  return {db, output, index};
}

test('移走大量作品后分批标记缺失，重复扫描不再写入', async t => {
  const {db, output, index} = setup(t, 385, 1024);
  fs.mkdirSync(output);
  const writes = t.mock.method(db, 'run');
  assert.equal((await index.scan()).missing, 385);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM assets WHERE missing = 1').n, 385);
  assert.equal(writes.mock.callCount(), 4, '每批最多处理 128 条');
  assert.equal((await index.scan()).missing, 0);
  assert.equal(writes.mock.callCount(), 4);
});

test('目录消失时扫描仍可取消，下一次扫描继续核对剩余作品', async t => {
  const {index} = setup(t, 15, 2);
  const controller = new AbortController();
  const scan = index.scan({signal: controller.signal});
  controller.abort();
  await assert.rejects(scan, {code: 'CANCELLED'});
  const remaining = index.list().total;
  assert.ok(remaining >= 13);
  assert.equal((await index.scan()).missing, remaining);
});

test('批次间恢复的文件及改归其他目录的记录不被误标记', async t => {
  const {index, db, output} = setup(t, 8, 2);
  const scan = index.scan();
  const [restored, moved] = index.list().items;
  assert.ok(restored && moved, '缺失核对分批让出主线程');
  fs.mkdirSync(output);
  fs.writeFileSync(restored.path, 'restored');
  db.run("UPDATE assets SET root_id = 'other' WHERE id = ?", moved.id);
  assert.equal((await scan).missing, 6);
  assert.deepEqual(index.list().items.map(row => row.id), [restored.id, moved.id]);
});

test('首页最近作品只查一页，保留图库排序、缺失过滤及条数限制', t => {
  const {db, index} = setup(t, 224);
  db.run('UPDATE assets SET missing = 1 WHERE mtime = (SELECT MAX(mtime) FROM assets)');
  const limits = [undefined, 3, -1, 0, 999];
  const expected = limits.map(limit => index.list({limit: limit ?? 24}).items);
  const get = t.mock.method(db, 'get'), all = t.mock.method(db, 'all');
  assert.deepEqual(limits.map(limit => index.recent(limit)), expected);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(all.mock.callCount(), limits.length);
  for (const {arguments: [sql]} of all.mock.calls) assert.doesNotMatch(sql, /\bcount\s*\(/i);
});
