'use strict';
// O05/O06：通用下载器。流式写入 .part、Range 续传（If-Range 校验源未变）、受控并发、取消、退避重试、
// 大小与 sha256 校验、原子改名完成。任务记录只保存 provider 引用（urlRef），每次开始前重新解析下载地址，
// 不把签名 URL 或账号令牌写进数据库。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {finished, pipeline} = require('node:stream/promises');
const {Readable, Transform} = require('node:stream');
const {AppError, CODES} = require('../../core/errors.cjs');
const {CancelToken} = require('../../core/locks.cjs');
const {publishNewFile, fileIdentity, sameIdentity} = require('../../core/publish-new-file.cjs');

const row = r => r && {id: r.id, source: r.source, fileId: r.file_id, urlRef: JSON.parse(r.url_ref), destination: r.destination, tempPath: r.temp_path, etag: r.etag, lastModified: r.last_modified, expectedHash: r.expected_hash, hashKind: r.hash_kind, totalBytes: r.total_bytes, receivedBytes: r.received_bytes, state: r.state, error: r.error ? JSON.parse(r.error) : null, verification: r.verification ? JSON.parse(r.verification) : null, createdAt: r.created_at, updatedAt: r.updated_at};
const ACTIVE = ['queued', 'downloading', 'verifying'];

async function hashFile(file, bytes, signal) {
  const h = crypto.createHash('sha256');
  if (bytes === 0) return h;
  const input = fs.createReadStream(file, {signal, end: bytes == null ? undefined : bytes - 1});
  input.on('data', chunk => h.update(chunk));
  await finished(input, {cleanup: true});
  return h;
}

const isWeak = e => typeof e === 'string' && /^W\//i.test(e.trim());
const sameEtag = (a, b) => !!a && !!b && !isWeak(a) && !isWeak(b) && a.trim() === b.trim();
/** R15：续传依据。强 ETag 优先，其次 Last-Modified；都没有返回 null（不可续传）。 */
function resumeValidator(d) {
  if (d.etag && !isWeak(d.etag)) return d.etag;
  if (d.lastModified) return d.lastModified;
  return null;
}

class DownloadManager {
  /**
   * resolve(urlRef) → {url, headers}：由 provider 解析（可带临时授权头，不持久化）。
   */
  constructor({db, resolve, events, logger, fetchImpl = fetch, concurrency = 2, maxRetries = 3, sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => new Date().toISOString(), platform = process.platform}) {
    Object.assign(this, {db, resolve, events, logger, fetchImpl, concurrency, maxRetries, sleep, now, platform});
    this.tokens = new Map(); this.running = new Map();
  }
  get(id) { return row(this.db.get('SELECT * FROM downloads WHERE id = ?', id)); }
  list() { return this.db.all('SELECT * FROM downloads ORDER BY created_at DESC LIMIT 500').map(row); }
  _pathKey(file) { const value = path.resolve(file); return this.platform === 'win32' ? value.toLowerCase() : value; }
  _claim(destination, exceptId = null) {
    if (fs.existsSync(destination)) throw new AppError(CODES.CONFLICT, `目标文件已存在：${destination}`);
    const key = this._pathKey(destination);
    const dup = this.db.all(`SELECT id, destination FROM downloads WHERE state IN ('queued','downloading','verifying','paused')`)
      .find(d => d.id !== exceptId && this._pathKey(d.destination) === key);
    if (dup) throw new AppError(CODES.CONFLICT, '同一目标已有进行中的下载。', {details: {id: dup.id}});
  }
  _update(id, patch) {
    const cols = {state: 'state', receivedBytes: 'received_bytes', totalBytes: 'total_bytes', etag: 'etag', lastModified: 'last_modified', error: 'error', verification: 'verification'};
    const sets = [], vals = [];
    for (const [k, v] of Object.entries(patch)) { sets.push(`${cols[k]} = ?`); vals.push(['error', 'verification'].includes(k) ? (v == null ? null : JSON.stringify(v)) : v); }
    this.db.run(`UPDATE downloads SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, ...vals, this.now(), id);
    const d = this.get(id); this.events?.emit('downloads.changed', id, d); return d;
  }
  /** 加入下载。destination 必须是已规划（O04）好的绝对路径。 */
  add({source, fileId, urlRef, destination, expectedHash = null, totalBytes = null}) {
    if (!path.isAbsolute(destination)) throw new AppError(CODES.INVALID_PATH, '下载目标必须是绝对路径。');
    destination = path.resolve(destination);
    this._claim(destination);
    const id = `dl_${crypto.randomUUID()}`, at = this.now();
    this.db.run('INSERT INTO downloads (id, source, file_id, url_ref, destination, temp_path, expected_hash, hash_kind, total_bytes, received_bytes, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?)',
      id, source, String(fileId), JSON.stringify(urlRef), destination, `${destination}.${id}.part`, expectedHash ? expectedHash.toLowerCase() : null, expectedHash ? 'sha256' : null, totalBytes, 'queued', at, at);
    this.pump();
    return this.get(id);
  }
  pump() {
    if (this.running.size >= this.concurrency) return;
    for (const d of this.db.all(`SELECT id, state FROM downloads WHERE state IN ('queued', 'verifying') ORDER BY created_at, rowid`)) {
      if (this.running.size >= this.concurrency) break;
      if (this.running.has(d.id)) continue;
      const recovery = d.state === 'verifying' ? new AbortController() : null;
      this.running.set(d.id, recovery);
      const work = recovery ? this._recoverPublished(this.get(d.id), recovery.signal) : this._run(d.id);
      work.catch(error => {
        if (d.state === 'verifying') {
          if (this.get(d.id)?.state === 'verifying') this._update(d.id, {state: 'failed', error: {code: error.code ?? CODES.CONFLICT, message: error.message}});
        } else this.logger?.error('download crashed', {id: d.id, error: error.message});
      }).finally(() => { this.running.delete(d.id); this.tokens.delete(d.id); this.pump(); });
    }
  }
  pause(id) { const d = this.get(id); if (!d) throw new AppError(CODES.NOT_FOUND, '下载不存在。'); if (d.state === 'queued') return this._update(id, {state: 'paused'}); this.tokens.get(id)?.cancel('pause'); return d; }
  resume(id) { const d = this.get(id); if (!['paused', 'failed'].includes(d?.state)) throw new AppError(CODES.INVALID_STATE, '只有暂停或失败的下载可以继续。'); this._claim(d.destination, id); this._update(id, {state: 'queued', error: null}); this.pump(); return this.get(id); }
  cancel(id) {
    const d = this.get(id); if (!d) throw new AppError(CODES.NOT_FOUND, '下载不存在。');
    if (['completed', 'cancelled'].includes(d.state)) return d;
    const token = this.tokens.get(id);
    if (token) { token.cancel('cancel'); return d; }
    // A published download may be waiting for a verification slot; keep both files.
    if (d.state === 'verifying') {
      this.running.get(id)?.abort();
      return this._update(id, {state: 'cancelled'});
    }
    try { fs.rmSync(d.tempPath, {force: true}); } catch { /* 忽略 */ }
    return this._update(id, {state: 'cancelled'});
  }
  /** O06：启动时把中断的下载置为暂停，核对 .part 实际大小。 */
  recoverOnStartup() {
    for (const d of this.db.all(`SELECT * FROM downloads WHERE state IN ('downloading','verifying','queued')`).map(row)) {
      if (this.running.has(d.id)) continue;
      if (d.state === 'verifying' && (d.verification?.sha256 || d.expectedHash) && fs.existsSync(d.destination)) continue;
      const size = fs.existsSync(d.tempPath) ? fs.statSync(d.tempPath).size : 0;
      this.db.run('UPDATE downloads SET state = ?, received_bytes = ?, updated_at = ? WHERE id = ?', 'paused', size, this.now(), d.id);
    }
    this.pump();
    return this.db.all(`SELECT * FROM downloads WHERE state = 'paused'`).map(row);
  }
  async _recoverPublished(d, signal) {
    // Publication and the SQLite commit are separate. Recheck the actual file without replacing it.
    const expected = d.verification?.sha256 ?? d.expectedHash;
    const before = fs.lstatSync(d.destination), identity = fileIdentity(d.destination);
    if (!identity || before.size !== d.receivedBytes || (await hashFile(d.destination, null, signal)).digest('hex') !== expected ||
        !sameIdentity(identity, fileIdentity(d.destination)) || fs.lstatSync(d.destination).mtimeMs !== before.mtimeMs) {
      throw new AppError(CODES.CONFLICT, '目标文件与下载校验记录不一致，已保留目标和临时文件。');
    }
    if (this.get(d.id)?.state !== 'verifying') return;
    // The hard-link publication can leave one extra name after a crash. Other files are retained.
    if (sameIdentity(identity, fileIdentity(d.tempPath))) {
      try { fs.unlinkSync(d.tempPath); } catch { /* 报告仍保留的临时文件 */ }
    }
    this._update(d.id, {state: 'completed', error: null, verification: {sha256: expected,
      matchedExpected: !!d.expectedHash, bytes: before.size, tempRetained: fs.existsSync(d.tempPath)}});
  }
  async _run(id) {
    const token = new CancelToken(); this.tokens.set(id, token);
    let attempt = 0;
    for (;;) {
      try { await this._attempt(id, token); return; }
      catch (error) {
        const reason = token.cancelled ? token.reason : null;
        if (reason === 'pause') { const size = fs.existsSync(this.get(id).tempPath) ? fs.statSync(this.get(id).tempPath).size : 0; this._update(id, {state: 'paused', receivedBytes: size}); return; }
        if (reason === 'cancel') { try { fs.rmSync(this.get(id).tempPath, {force: true}); } catch { /* 忽略 */ } this._update(id, {state: 'cancelled'}); return; }
        const retryable = error.retryable !== false && attempt < this.maxRetries;
        this.logger?.warn('download attempt failed', {id, attempt, error: error.message});
        if (!retryable) { this._update(id, {state: 'failed', error: {code: error.code ?? 'DOWNLOAD_FAILED', message: error.message}}); return; }
        attempt++;
        await this.sleep(Math.min(30000, 1000 * 2 ** attempt));
        if (token.cancelled) continue; // 下一轮进入 catch 分支处理
      }
    }
  }
  async _attempt(id, token) {
    if (token.cancelled) throw new Error(token.reason);
    let d = this.get(id);
    d = this._update(id, {state: 'downloading', verification: null, error: null});
    const {url, headers = {}} = await this.resolve(d.urlRef); // O06：每次重新解析（签名 URL 可能过期）
    let have = fs.existsSync(d.tempPath) ? fs.statSync(d.tempPath).size : 0;
    const req = {'accept-encoding': 'identity', ...headers};
    // R15：只有存在可靠来源身份（强 ETag 或 Last-Modified）时才续传；弱 ETag 不能用于 If-Range；否则从零重下。
    const validator = resumeValidator(d);
    if (have > 0 && !validator) { this.logger?.info('download restart: no reliable validator', {id}); fs.rmSync(d.tempPath, {force: true}); have = 0; }
    if (have > 0) { req.range = `bytes=${have}-`; req['if-range'] = validator; }
    const controller = new AbortController();
    const off = token.onCancel ? token.onCancel(() => controller.abort()) : null;
    const timer = setInterval(() => { if (token.cancelled) controller.abort(); }, 200);
    try {
      const res = await this.fetchImpl(url, {headers: req, signal: controller.signal, redirect: 'follow'});
      if (res.status === 401 || res.status === 403) throw Object.assign(new AppError(CODES.FORBIDDEN, `来源拒绝访问（HTTP ${res.status}）：可能需要登录凭据或先在网站上同意许可。`), {retryable: false});
      if (res.status === 404) throw Object.assign(new AppError(CODES.NOT_FOUND, '来源文件不存在（HTTP 404）。'), {retryable: false});
      if (res.status === 416) { have = 0; fs.rmSync(d.tempPath, {force: true}); throw new AppError(CODES.CONFLICT, '续传位置无效，已清除临时文件重新下载。', {retryable: true}); }
      if (!res.ok) throw new AppError(CODES.SERVICE_UNAVAILABLE, `下载失败：HTTP ${res.status}`);
      const etag = res.headers.get('etag'), lastModified = res.headers.get('last-modified');
      let append = false, responseTotal = null;
      if (res.status === 206) {
        const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec((res.headers.get('content-range') ?? '').trim());
        const restart = msg => { fs.rmSync(d.tempPath, {force: true}); return new AppError(CODES.CONFLICT, `${msg}已清除临时文件，将从头重新下载。`, {retryable: true}); };
        if (have === 0 || !m || Number(m[1]) !== have) throw restart('服务器返回的续传范围不一致，');
        const end = Number(m[2]), total = m[3] === '*' ? null : Number(m[3]);
        const knownSize = total ?? d.totalBytes;
        if (knownSize == null && !d.expectedHash) throw restart('无法确认续传范围覆盖完整文件，');
        if (end < have || (knownSize != null && end !== knownSize - 1) || (total != null && d.totalBytes != null && total !== d.totalBytes)) throw restart('续传范围与文件总大小不符，');
        if (d.etag && !isWeak(d.etag)) { if (!sameEtag(d.etag, etag)) throw restart('来源 ETag 已变化，'); }
        else if (d.lastModified && lastModified !== d.lastModified) throw restart('来源修改时间无法确认一致，');
        append = true;
        responseTotal = total;
      } else {
        // 200：源已变化（If-Range 不匹配）或不支持 Range → 从头下载
        if (have > 0) this.logger?.info('download restart from 0', {id, reason: d.etag && etag && d.etag !== etag ? 'etag changed' : 'no range'});
        have = 0;
        const len = res.headers.get('content-length');
        const encoding = res.headers.get('content-encoding');
        if ((!encoding || encoding === 'identity') && len !== null && /^\d+$/.test(len) && Number.isSafeInteger(Number(len))) responseTotal = Number(len);
      }
      if (d.totalBytes != null && responseTotal != null && d.totalBytes !== responseTotal) throw Object.assign(new AppError(CODES.CONFLICT, '来源文件大小与计划不一致，已停止。'), {retryable: false});
      const total = d.totalBytes ?? responseTotal;
      this._update(id, {etag, lastModified, receivedBytes: have, totalBytes: total});
      const hash = await hashFile(d.tempPath, append ? have : 0, controller.signal);
      let received = have, lastEmit = 0;
      const meter = new Transform({transform: (chunk, _e, cb) => {
        hash.update(chunk); received += chunk.length;
        const t = Date.now(); if (t - lastEmit > 500) { lastEmit = t; this.db.run('UPDATE downloads SET received_bytes = ? WHERE id = ?', received, id); this.events?.emit('downloads.progress', id, {receivedBytes: received, totalBytes: this.get(id).totalBytes}); }
        cb(null, chunk);
      }});
      fs.mkdirSync(path.dirname(d.tempPath), {recursive: true});
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(d.tempPath, {flags: append ? 'a' : 'w'}), {signal: controller.signal});
      if (total != null && received !== total) throw new AppError(CODES.CONFLICT, `下载大小不符：收到 ${received}，应为 ${total}。`);
      const digest = hash.digest('hex');
      if (d.expectedHash && digest !== d.expectedHash) { fs.rmSync(d.tempPath, {force: true}); throw Object.assign(new AppError(CODES.CORRUPT_DATA, 'sha256 校验失败，文件已删除。'), {retryable: false}); }
      if (fs.existsSync(d.destination)) throw Object.assign(new AppError(CODES.CONFLICT, '目标位置在下载期间出现了同名文件，未覆盖。临时文件已保留。'), {retryable: false});
      this._update(id, {state: 'verifying', receivedBytes: received, verification: {sha256: digest, matchedExpected: !!d.expectedHash, bytes: received}});
      token.throwIfCancelled();
      let published;
      try { published = await publishNewFile(d.tempPath, d.destination); }
      catch (error) { if (error.code === 'EEXIST') throw Object.assign(new AppError(CODES.CONFLICT, '目标位置在下载期间出现了同名文件，未覆盖。临时文件已保留。'), {retryable: false}); if (error.code === 'SOURCE_CHANGED') error.retryable = false; throw error; }
      this._update(id, {state: 'completed', verification: {sha256: digest, matchedExpected: !!d.expectedHash, bytes: received, tempRetained: published.tempRetained}});
    } finally { controller.abort(); clearInterval(timer); off?.(); }
  }
}
module.exports = {DownloadManager, ACTIVE, resumeValidator, sameEtag};
