'use strict';
// O05/O06：下载器——使用本机 HTTP 服务（支持 Range/If-Range/ETag）测试续传、源变化、校验、取消、恢复。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {Database} = require('../desktop/repositories/database.cjs');
const {DownloadManager} = require('../desktop/services/online/downloader.cjs');

test('重启核对已发布的下载；相同大小的冲突文件和独立临时文件均保留', async t => {
  const {m, db, d, resolveCalls} = setup(t, null, {concurrency: 0});
  const bytes = Buffer.from('verified content'), digest = sha(bytes);
  function interrupted(name) {
    const task = m.add({source:'test', fileId:name, urlRef:{name}, destination:path.join(d,name)});
    db.run("UPDATE downloads SET state='verifying', received_bytes=?, verification=? WHERE id=?",
      bytes.length, JSON.stringify({sha256:digest,bytes:bytes.length}), task.id);
    fs.writeFileSync(task.tempPath, bytes);
    return task;
  }
  const published = interrupted('complete'), collision = interrupted('collision'), cancelled = interrupted('cancelled');
  fs.linkSync(published.tempPath, published.destination);
  const foreign = Buffer.alloc(bytes.length, 7);
  fs.writeFileSync(collision.destination, foreign);
  fs.writeFileSync(cancelled.destination, bytes);
  m.concurrency = 1;
  m.recoverOnStartup();
  const activeAtStartup = m.running.size;
  m.cancel(cancelled.id);
  const success = await until(m, published.id, ['completed']);
  assert.equal(success.verification.sha256, digest);
  assert.equal(success.verification.matchedExpected, false);
  assert.equal(fs.existsSync(published.tempPath), false);
  assert.deepEqual(fs.readFileSync(published.destination), bytes);
  assert.equal((await until(m, collision.id, ['failed'])).error.code, 'CONFLICT');
  assert.deepEqual(fs.readFileSync(collision.destination), foreign);
  assert.deepEqual(fs.readFileSync(collision.tempPath), bytes);
  await until(m, cancelled.id, ['cancelled']);
  assert.deepEqual(fs.readFileSync(cancelled.destination), bytes);
  assert.deepEqual(fs.readFileSync(cancelled.tempPath), bytes);
  assert.deepEqual(resolveCalls, []);
  assert.equal(activeAtStartup, 1, '已发布文件的后台校验也应遵守下载并发上限');
});

test('取消进行中的重启校验会中止磁盘读取，并保留已经发布的文件', async t => {
  const {m, db, d} = setup(t, null, {concurrency: 0});
  const bytes = Buffer.alloc(1024 * 1024, 7);
  const task = m.add({source: 'test', fileId: 'large', urlRef: {}, destination: path.join(d, 'large.bin'), expectedHash: sha(bytes)});
  db.run("UPDATE downloads SET state='verifying', received_bytes=? WHERE id=?", bytes.length, task.id);
  fs.writeFileSync(task.destination, bytes);
  let input;
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (file, options) => {
    const stream = createReadStream(file, options);
    if (file === task.destination) {
      input = stream;
      stream.once('data', () => m.cancel(task.id));
    }
    return stream;
  });
  m.concurrency = 1;
  m.recoverOnStartup();
  await until(m, task.id, ['cancelled']);
  assert.ok(input.bytesRead < bytes.length, '用户取消之后应停止读取剩余内容');
  assert.deepEqual(fs.readFileSync(task.destination), bytes);
});

function server(t, state) {
  const srv = http.createServer((req, res) => {
    state.requests.push({range: req.headers.range, ifRange: req.headers['if-range'], auth: req.headers.authorization});
    if (state.status) { res.writeHead(state.status); return res.end(); }
    const body = state.body, etag = `"${crypto.createHash('md5').update(body).digest('hex')}"`;
    const m = /bytes=(\d+)-/.exec(req.headers.range ?? '');
    const throttle = state.slow;
    const send = (buf, headers, code) => { res.writeHead(code, {etag, 'accept-ranges': 'bytes', 'content-length': buf.length, ...headers}); if (!throttle) return res.end(buf); let i = 0; const tick = () => { if (i >= buf.length || res.destroyed) return res.end(); res.write(buf.subarray(i, i + 1024)); i += 1024; setTimeout(tick, 5); }; tick(); };
    if (m && (!req.headers['if-range'] || req.headers['if-range'] === etag)) { const start = Number(m[1]); return send(body.subarray(start), {'content-range': `bytes ${start}-${body.length - 1}/${body.length}`}, 206); }
    send(body, {}, 200);
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => { t.after(() => srv.close()); r(`http://127.0.0.1:${srv.address().port}/f.bin`); }));
}
function setup(t, url, extra = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-dl-')); t.after(() => { try { db.close(); } catch { /* 已关闭 */ } fs.rmSync(d, {recursive: true, force: true}); }); // Windows：先关库再删目录
  const db = Database.open(path.join(d, 'y.sqlite'));
  const resolveCalls = [];
  const m = new DownloadManager({db, resolve: async ref => { resolveCalls.push(ref); return {url, headers: {authorization: 'Bearer secret-token'}}; }, sleep: async () => {}, ...extra});
  return {d, db, m, resolveCalls};
}
const until = async (m, id, states) => { for (let i = 0; i < 2000; i++) { const s = m.get(id).state; if (states.includes(s) && !m.running.has(id)) return m.get(id); await new Promise(r => setTimeout(r, 5)); } throw new Error(`超时：${m.get(id).state}`); };
const body = n => crypto.randomBytes(n);
const sha = b => crypto.createHash('sha256').update(b).digest('hex');

test('发现大小不符后保留原下载计划，点击重试继续验证，来源恢复后可下载', async t => {
  const st = {body: Buffer.from('wrong size'), requests: []};
  const url = await server(t, st);
  const {d, m} = setup(t, url);
  const destination = path.join(d, 'planned.bin');
  const {id} = m.add({source: 'url', fileId: 'planned', urlRef: {url}, destination, totalBytes: 2});
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) m.resume(id);
    const done = await until(m, id, ['completed', 'failed']);
    assert.equal(done.state, 'failed');
    assert.equal(done.totalBytes, 2);
    assert.ok(!fs.existsSync(destination));
  }
  st.body = Buffer.from('ok');
  m.resume(id);
  assert.equal((await until(m, id, ['completed', 'failed'])).state, 'completed');
  assert.deepEqual(fs.readFileSync(destination), st.body);
});

test('O05：流式下载、sha256 校验、原子完成；令牌不写入数据库', async t => {
  const st = {body: body(300000), requests: []}; const url = await server(t, st);
  const {d, db, m} = setup(t, url);
  const dest = path.join(d, 'models', 'a.gguf');
  const dl = m.add({source: 'url', fileId: 'a', urlRef: {provider: 'url', url}, destination: dest, expectedHash: sha(st.body)});
  const done = await until(m, dl.id, ['completed', 'failed']);
  assert.equal(done.state, 'completed', JSON.stringify(done.error)); assert.equal(sha(fs.readFileSync(dest)), sha(st.body));
  assert.ok(!fs.existsSync(dl.tempPath));
  assert.ok(!JSON.stringify(db.all('SELECT * FROM downloads')).includes('secret-token'));
  assert.throws(() => m.add({source: 'url', fileId: 'a', urlRef: {}, destination: dest}), /已存在/);
});
test('O05/O06：暂停后续传（Range + If-Range），哈希覆盖整个文件', async t => {
  const st = {body: body(400000), requests: [], slow: true}; const url = await server(t, st);
  const {d, m} = setup(t, url);
  const dest = path.join(d, 'b.bin');
  const dl = m.add({source: 'url', fileId: 'b', urlRef: {url}, destination: dest, expectedHash: sha(st.body)});
  for (let i = 0; i < 400 && !(fs.existsSync(dl.tempPath) && fs.statSync(dl.tempPath).size > 20000); i++) await new Promise(r => setTimeout(r, 5));
  m.pause(dl.id);
  const p = await until(m, dl.id, ['paused']);
  assert.ok(p.receivedBytes > 0 && p.receivedBytes < st.body.length);
  st.slow = false;
  m.resume(dl.id);
  const done = await until(m, dl.id, ['completed', 'failed']);
  assert.equal(done.state, 'completed', JSON.stringify(done.error));
  const last = st.requests.at(-1); assert.match(last.range, /^bytes=\d+-$/); assert.ok(last.ifRange);
  assert.equal(sha(fs.readFileSync(dest)), sha(st.body));
});
test('O06：源文件变化（ETag 不同）时从头下载；重启恢复为暂停并按 .part 大小续传', async t => {
  const st = {body: body(50000), requests: []}; const url = await server(t, st);
  const {d, db, m} = setup(t, url);
  const dest = path.join(d, 'c.bin');
  fs.writeFileSync(`${dest}.part`, st.body.subarray(0, 1000));
  const id = 'dl_x';
  db.run(`INSERT INTO downloads (id, source, file_id, url_ref, destination, temp_path, etag, received_bytes, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, id, 'url', 'c', JSON.stringify({url}), dest, `${dest}.part`, '"old-etag"', 0, 'downloading', 'x', 'x');
  const rec = m.recoverOnStartup();
  assert.equal(rec[0].state, 'paused'); assert.equal(rec[0].receivedBytes, 1000);
  st.body = body(60000); // 源已更新
  m.resume(id);
  const done = await until(m, id, ['completed', 'failed']);
  assert.equal(done.state, 'completed'); assert.equal(st.requests.at(-1).ifRange, '"old-etag"');
  assert.equal(sha(fs.readFileSync(dest)), sha(st.body), '没有把旧片段拼到新文件上');
});
test('O05：hash 不符失败并删除临时文件；403 不重试；取消删除临时文件；并发受限', async t => {
  const st = {body: body(20000), requests: []}; const url = await server(t, st);
  const {d, m} = setup(t, url, {concurrency: 1});
  const bad = m.add({source: 'url', fileId: 'x', urlRef: {url}, destination: path.join(d, 'x.bin'), expectedHash: 'a'.repeat(64)});
  const second = m.add({source: 'url', fileId: 'y', urlRef: {url}, destination: path.join(d, 'y.bin')});
  assert.equal(m.running.size, 1, '并发 1');
  const f = await until(m, bad.id, ['failed']);
  assert.match(f.error.message, /sha256/); assert.ok(!fs.existsSync(bad.tempPath));
  assert.equal((await until(m, second.id, ['completed'])).verification.matchedExpected, false);
  st.status = 403; const before = st.requests.length;
  const forb = m.add({source: 'url', fileId: 'z', urlRef: {url}, destination: path.join(d, 'z.bin')});
  const ff = await until(m, forb.id, ['failed']);
  assert.match(ff.error.message, /凭据|许可/); assert.equal(st.requests.length - before, 1, '授权错误不重试');
  st.status = null; st.slow = true;
  const c = m.add({source: 'url', fileId: 'w', urlRef: {url}, destination: path.join(d, 'w.bin')});
  await new Promise(r => setTimeout(r, 30)); m.cancel(c.id);
  assert.equal((await until(m, c.id, ['cancelled'])).state, 'cancelled'); assert.ok(!fs.existsSync(c.tempPath));
});
