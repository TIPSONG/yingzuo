'use strict';
// A01 输出索引、A02 任务输出关联、A04 缩略图与查看器数据。
// 历史图片不移动；扫描分批让出事件循环；文件消失只标记 missing；外部位置无法确认时返回限制而不是猜路径。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {AppError, CODES} = require('../core/errors.cjs');
const {isInside, validateSegment} = require('../core/paths.cjs');
const {detectFormat, readGenerationInfo} = require('../core/image-meta.cjs');
const {fileIdentity, sameIdentity, openOwnedTemp} = require('../core/publish-new-file.cjs');

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VIDEO_EXT = new Set(['.mp4', '.webm']);
const kindOf = ext => IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : null;
const canonical = (p, platform = process.platform) => { const r = path.resolve(p); return platform === 'win32' ? r.toLowerCase() : r; };
const idFor = p => crypto.createHash('sha1').update(canonical(p)).digest('hex').slice(0, 20);
const tick = () => new Promise(r => setImmediate(r));
const isGone = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';
const matchesStat = (row, st) => row.file_size === st.size && row.mtime === st.mtimeMs;
const pageLimit = value => Math.max(1, Math.min(200, Number(value) || 50));
const MAX_SCAN_BATCH = 128;

class AssetIndex {
  /** roots: () => [{id, path}]；sharp 可注入（测试或缺少原生模块时为 null，缩略图返回 UNSUPPORTED）。 */
  constructor({db, roots, thumbsDir, now = () => new Date().toISOString(), sharp, batch = 100, platform = process.platform, pool = null, maxReadBytes = 200 << 20}) {
    this.pool = pool; this.maxReadBytes = maxReadBytes; this.thumbJobs = new Map();
    this.db = db; this.rootsFn = typeof roots === 'function' ? roots : () => roots; this.thumbsDir = thumbsDir;
    this.now = now; this.batch = batch; this.platform = platform; this.watchers = new Map(); this.scanning = null;
    if (sharp === undefined) { try { this.sharp = require('sharp'); } catch { this.sharp = null; } } else this.sharp = sharp;
  }
  roots() { return this.rootsFn().filter(r => r && r.path && path.isAbsolute(r.path)); }
  rootFor(file) { return this.roots().find(r => isInside(r.path, file, this.platform)) ?? null; }

  /** 读取单个文件并写入索引（大小与 mtime 未变时跳过）。返回记录或 null。同步版本只用于单个文件（任务输出关联）。 */
  indexFile(file, opts = {}) {
    const pre = this._pre(file, opts); if (!pre || pre.done) return pre?.row ?? null;
    return this._store(pre, opts, pre.kind === 'image' ? this._metaSync(file) : {format: pre.format, metadata: {}});
  }
  /** S09：扫描/监视用的异步版本——有 WorkerPool 时元数据在 worker 中读取。 */
  async indexFileAsync(file, opts = {}) {
    const pre = this._pre(file, opts); if (!pre || pre.done) return pre?.row ?? null;
    return this._storeAsync(pre, opts);
  }
  async _storeAsync(pre, opts) {
    const {file} = pre;
    let meta = {format: pre.format, metadata: {}};
    if (pre.kind === 'image') {
      if (this.pool) { try { meta = await this.pool.run('imageMeta', {file, maxBytes: this.maxReadBytes}, {signal: opts.signal}); } catch (e) { if (e.code === 'CANCELLED') throw e; meta = {format: pre.format, metadata: {readError: e.message}}; } }
      else meta = this._metaSync(file);
      // 读取期间文件变化：以最新 stat 为准，下次扫描再读
      try { const st = fs.statSync(file); if (st.size !== pre.st.size || st.mtimeMs !== pre.st.mtimeMs) return null; } catch (e) { if (isGone(e)) this.markMissing(file); return null; }
    }
    return this._store(pre, opts, meta);
  }
  _pre(file, {taskId = null, extra = null, force = false} = {}) {
    const ext = path.extname(file).toLowerCase(), kind = kindOf(ext);
    if (!kind) return null;
    let st;
    try { st = fs.statSync(file); } catch (e) { if (isGone(e)) this.markMissing(file); return null; }
    if (!st.isFile()) return null;
    const id = idFor(file);
    const existing = this.db.get('SELECT * FROM assets WHERE id = ?', id);
    if (existing && !force && matchesStat(existing, st) && !existing.missing && !taskId && !extra) return {done: true, row: existing};
    return {file, ext, kind, st, id, format: ext.slice(1).replace('jpg', 'jpeg')};
  }
  _metaSync(file) {
    try {
      const size = fs.statSync(file).size;
      if (size > this.maxReadBytes) return {format: null, metadata: {readError: `图片 ${size} 字节，超过读取上限。`}};
      const buf = fs.readFileSync(file);
      return {format: detectFormat(buf), metadata: {generation: readGenerationInfo(buf), dimensions: imageSize(buf)}};
    } catch (e) { return {format: null, metadata: {readError: e.message}}; }
  }
  _store({file, st, id, kind, format: fallback}, {rootId, taskId = null, source = 'scan', extra = null} = {}, meta) {
    const key = canonical(file, this.platform);
    const format = meta.format ?? fallback, metadata = {...meta.metadata, ...extra};
    // 元数据读取可能早于任务登记。扫描只更新文件信息，任务关联按写入时的数据库记录合并。
    this.db.run(`INSERT INTO assets (id, canonical_path, root_id, kind, format, file_size, mtime, source, metadata, missing, task_id, indexed_at, content_hash)
      VALUES (?,?,?,?,?,?,?,?,?,0,?,?,NULL) ON CONFLICT(id) DO UPDATE SET root_id=excluded.root_id, kind=excluded.kind, format=excluded.format, file_size=excluded.file_size,
      mtime=excluded.mtime, source=CASE WHEN excluded.source='scan' THEN assets.source ELSE excluded.source END,
      metadata=CASE WHEN json_type(excluded.metadata,'$.task') IS NULL AND json_type(assets.metadata,'$.task') IS NOT NULL
        THEN json_set(excluded.metadata,'$.task',json_extract(assets.metadata,'$.task')) ELSE excluded.metadata END,
      missing=0, task_id=COALESCE(excluded.task_id,assets.task_id), indexed_at=excluded.indexed_at`,
      id, key, rootId ?? this.rootFor(file)?.id ?? null, kind, format, st.size, st.mtimeMs, source, JSON.stringify(metadata), taskId, this.now());
    return this.db.get('SELECT * FROM assets WHERE id = ?', id);
  }
  markMissing(file) { this.db.run('UPDATE assets SET missing = 1 WHERE id = ?', idFor(file)); }

  async _scanBatch(files, opts) {
    const ids = files.map(item => item.id);
    const rows = this.db.all(`SELECT id, file_size, mtime FROM assets WHERE missing = 0 AND id IN (${ids.map(() => '?').join(',')})`, ...ids);
    const signatures = new Map(rows.map(row => [row.id, row]));
    // 在同一轮事件循环完成此批签名比较；等待 worker 期间，任务或目录监视器仍可改写索引。
    const changed = files.filter(({file, id}) => {
      const row = signatures.get(id);
      if (!row) return true;
      try { const st = fs.statSync(file); return !st.isFile() || !matchesStat(row, st); }
      catch { return true; }
    });
    let indexed = 0;
    for (const {file} of changed) {
      if (opts.signal?.aborted) throw new AppError(CODES.CANCELLED, '扫描已取消。');
      const pre = this._pre(file, opts);
      if (pre && !pre.done && await this._storeAsync(pre, opts)) indexed++;
    }
    return indexed;
  }

  /** 全量／增量扫描。分批让出事件循环；未见到的同根记录标记 missing（不删除）。 */
  async scan({rootId = null, signal = null, onProgress = null} = {}) {
    if (this.scanning) return this.scanning;
    const run = async () => {
      const stats = {roots: 0, seen: 0, indexed: 0, missing: 0, errors: []};
      for (const root of this.roots().filter(r => !rootId || r.id === rootId)) {
        stats.roots++;
        // 只核对枚举开始前已登记的作品。后台任务、watch 都可能在扫描途中登记新文件。
        const existing = this.db.all('SELECT id, canonical_path FROM assets WHERE root_id = ? AND missing = 0', root.id);
        const unseen = new Map(existing.map(row => [row.id, row.canonical_path]));
        if (!fs.existsSync(root.path)) { stats.errors.push({root: root.id, path: root.path, reason: '目录不存在'}); }
        else {
          const stack = [root.path];
          let n = 0;
          let pending = [];
          while (stack.length) {
            if (signal?.aborted) throw new AppError(CODES.CANCELLED, '扫描已取消。');
            const dir = stack.pop();
            let entries;
            try { entries = await fs.promises.readdir(dir, {withFileTypes: true}); } catch (e) { stats.errors.push({path: dir, reason: e.message}); continue; }
            for (const ent of entries) {
              const full = path.join(dir, ent.name);
              if (ent.isDirectory()) { stack.push(full); continue; }
              if (!ent.isFile() || !kindOf(path.extname(ent.name).toLowerCase())) continue;
              const id = idFor(full);
              unseen.delete(id); stats.seen++;
              pending.push({file: full, id});
              const reportProgress = ++n % this.batch === 0;
              if (pending.length >= MAX_SCAN_BATCH || reportProgress) {
                stats.indexed += await this._scanBatch(pending, {rootId: root.id, signal});
                pending = [];
              }
              if (reportProgress) { onProgress?.({...stats}); await tick(); }
            }
          }
          if (pending.length) stats.indexed += await this._scanBatch(pending, {rootId: root.id, signal});
        }
        // 目录被清空时，缺失核对也要分批让出主线程。每批在同一轮内复查文件并写入，
        // 避免覆盖批次之间由任务或监视器重新登记的作品。
        const missing = [];
        const flushMissing = () => {
          if (!missing.length) return;
          const updated = this.db.run(`UPDATE assets SET missing = 1 WHERE root_id = ? AND missing = 0 AND id IN (${missing.map(() => '?').join(',')})`, root.id, ...missing);
          stats.missing += Number(updated.changes);
          missing.length = 0;
        };
        const batchSize = Math.min(this.batch || MAX_SCAN_BATCH, MAX_SCAN_BATCH);
        let checked = 0;
        for (const [id, file] of unseen) {
          if (checked >= batchSize) {
            flushMissing();
            checked = 0;
            await tick();
          }
          if (signal?.aborted) throw new AppError(CODES.CANCELLED, '扫描已取消。');
          checked++;
          try {
            if (isInside(root.path, file, this.platform) && fs.lstatSync(file, {throwIfNoEntry: false})?.isFile()) {
              // 文件可能刚刚恢复。只保留扫描可达的普通文件，目录链接仍遵循上面的遍历规则。
              const expected = path.join(fs.realpathSync.native(root.path), path.relative(root.path, file));
              if (canonical(fs.realpathSync.native(file), this.platform) === canonical(expected, this.platform)) continue;
            }
          } catch (e) {
            if (!isGone(e)) { stats.errors.push({path: file, reason: e.message}); continue; }
          }
          missing.push(id);
        }
        flushMissing();
      }
      return stats;
    };
    this.scanning = run().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  /** 监视根目录：变化合并后按文件增量更新。Windows/macOS 支持 recursive；其他平台退化为顶层监视 + 手动重扫。 */
  watch({debounceMs = 400, onChange = null} = {}) {
    this.unwatch();
    for (const root of this.roots()) {
      if (!fs.existsSync(root.path)) continue;
      const pending = new Set();
      let timer = null;
      const flush = async () => { timer = null; const files = [...pending]; pending.clear(); for (const f of files) { try { await this.indexFileAsync(f, {rootId: root.id}); } catch { /* 下次扫描再处理 */ } } onChange?.({root: root.id, files}); };
      try {
        const w = fs.watch(root.path, {recursive: true}, (_event, name) => { if (!name) return; pending.add(path.join(root.path, String(name))); timer ??= setTimeout(flush, debounceMs); });
        w.on('error', () => {});
        this.watchers.set(root.id, w);
      } catch { /* 不支持监视：依靠手动/定时重扫 */ }
    }
    return [...this.watchers.keys()];
  }
  unwatch() { for (const w of this.watchers.values()) try { w.close(); } catch { /* 已关闭 */ } this.watchers.clear(); }

  /** 分页查询：搜索路径与生成信息；可按格式、根、任务、是否包含缺失筛选。 */
  list({offset = 0, limit = 50, query = '', format = null, rootId = null, taskId = null, kind = null, includeMissing = false, favoritesOnly = false, generatedOnly = false} = {}) {
    limit = pageLimit(limit); offset = Math.max(0, Number(offset) || 0);
    const where = [], params = [];
    if (!includeMissing) where.push('missing = 0');
    if (format) { where.push('format = ?'); params.push(format); }
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (rootId) { where.push('root_id = ?'); params.push(rootId); }
    if (taskId) { where.push('task_id = ?'); params.push(taskId); }
    if (generatedOnly) where.push("task_id IN (SELECT id FROM tasks WHERE state = 'succeeded')");
    if (favoritesOnly) where.push('id IN (SELECT asset_id FROM favorites WHERE asset_id IS NOT NULL)');
    for (const term of String(query).trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
      where.push("(canonical_path LIKE ? ESCAPE '\\' OR metadata LIKE ? ESCAPE '\\')");
      const like = `%${term.replace(/[\\%_]/g, m => '\\' + m)}%`; params.push(like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this.db.get(`SELECT COUNT(*) AS n FROM assets ${clause}`, ...params).n;
    const items = this.db.all(`SELECT * FROM assets ${clause} ORDER BY mtime DESC, id LIMIT ? OFFSET ?`, ...params, limit, offset).map(r => this.summary(r));
    return {total, offset, limit, items, nextOffset: offset + items.length < total ? offset + items.length : null};
  }
  recent(limit = 24) {
    // 首页不需要分页总数，大图库也只读取可见的前几条。
    return this.db.all('SELECT * FROM assets WHERE missing = 0 ORDER BY mtime DESC, id LIMIT ?', pageLimit(limit)).map(r => this.summary(r));
  }
  summary(r) {
    const m = JSON.parse(r.metadata || '{}');
    return {id: r.id, path: r.canonical_path, name: path.basename(r.canonical_path), rootId: r.root_id, kind: r.kind, format: r.format, size: r.file_size, mtime: r.mtime, missing: !!r.missing, taskId: r.task_id, source: r.source, width: m.dimensions?.width ?? null, height: m.dimensions?.height ?? null, seed: m.generation?.seed ?? null};
  }
  /** 查看器详情：任务、提示词、seed、参数、工作流；缺失项在 missing 中标注。 */
  get(id) {
    const r = this.db.get('SELECT * FROM assets WHERE id = ?', id);
    if (!r) throw new AppError(CODES.NOT_FOUND, '作品不在索引中。');
    const m = JSON.parse(r.metadata || '{}'), g = m.generation ?? {missing: ['prompts', 'seed', 'parameters', 'workflow']};
    let task = null;
    if (r.task_id) { const t = this.db.get('SELECT id, kind, state, workflow_id, created_at, finished_at FROM tasks WHERE id = ?', r.task_id); task = t ?? {id: r.task_id, missingRecord: true}; }
    const missing = [...(g.missing ?? [])]; if (!task) missing.push('task');
    if (r.missing) missing.push('file');
    return {...this.summary(r), task, taskOutput: m.task ?? null, generation: {source: g.source ?? null, prompts: g.prompts ?? [], seed: g.seed ?? null, samplers: g.samplers ?? [], parameters: g.parameters ?? null, checkpoints: g.checkpoints ?? [], hasWorkflow: !!g.hasWorkflow}, missingFields: missing, readError: m.readError ?? null};
  }
  /** 缩略图缓存：键 = 路径 + mtime + 大小 + 尺寸；源文件变化后自动失效。
   *  S09：有 WorkerPool 时在 worker 中由 sharp 生成；同一键并发请求去重；临时文件写完再原子改名；可用 signal 取消。 */
  async thumbnail(id, {size = 256, signal = null} = {}) {
    const r = this.db.get('SELECT * FROM assets WHERE id = ?', id);
    if (!r) throw new AppError(CODES.NOT_FOUND, '作品不在索引中。');
    return this._thumbnailRecord(r, {size, signal});
  }
  /** 已由服务层核对登记关系的收藏副本，不插入普通作品索引。 */
  async thumbnailFile(file, opts = {}) {
    let st; try { st = fs.statSync(file); } catch { throw new AppError(CODES.NOT_FOUND, `收藏副本已不存在：${file}`); }
    if (!st.isFile()) throw new AppError(CODES.INVALID_PATH, '收藏副本不是文件。');
    return this._thumbnailRecord({canonical_path: file, kind: kindOf(path.extname(file).toLowerCase()), mtime: st.mtimeMs, file_size: st.size}, opts);
  }
  async _thumbnailRecord(r, {size = 256, signal = null} = {}) {
    size = [128, 256, 512, 1024].includes(size) ? size : 256;
    if (r.kind !== 'image') throw new AppError(CODES.UNSUPPORTED, '该类型没有缩略图。');
    if (!this.pool && !this.sharp) throw new AppError(CODES.UNSUPPORTED, '缩略图组件不可用（sharp 未加载）。');
    const key = crypto.createHash('sha1').update(`${r.canonical_path}|${r.mtime}|${r.file_size}|${size}`).digest('hex');
    const target = path.join(this.thumbsDir, key.slice(0, 2), `${key}.webp`);
    if (fs.existsSync(target)) return {path: target, cached: true};
    if (this.thumbJobs.has(key)) return this.thumbJobs.get(key);
    const job = (async () => {
      if (!fs.existsSync(r.canonical_path)) { if (r.id) this.db.run('UPDATE assets SET missing = 1 WHERE id = ?', r.id); throw new AppError(CODES.NOT_FOUND, `原图已不存在：${r.canonical_path}`); }
      fs.mkdirSync(path.dirname(target), {recursive: true});
      const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      const workerArgs = {src: r.canonical_path, tmp, size};
      let workerOutput;
      try {
        if (this.pool) workerOutput = await this.pool.run('thumbnail', workerArgs, {signal});
        else {
          const {fd, identity} = openOwnedTemp(tmp);
          workerArgs.tmpIdentity = identity;
          try {
            const buffer = await this.sharp(r.canonical_path, {limitInputPixels: 268402689, animated: false}).rotate().resize(size, size, {fit: 'inside', withoutEnlargement: true}).webp({quality: 80}).toBuffer();
            fs.writeFileSync(fd, buffer);
          } finally { fs.closeSync(fd); }
        }
        // 源在生成期间变化：丢弃结果（键含 mtime/大小，下次按新键生成）
        const st = fs.statSync(r.canonical_path);
        if (st.size !== r.file_size || st.mtimeMs !== r.mtime) throw new AppError(CODES.CONFLICT, '原图在生成缩略图期间已改变，请重试。');
        if (!sameIdentity(workerArgs.tmpIdentity, fileIdentity(tmp))) throw Object.assign(new Error('缩略图临时位置已被替换，未提交。'), {code: 'SOURCE_CHANGED'});
        fs.renameSync(tmp, target);
        return {path: target, cached: false};
      } catch (e) { if (e.code === 'UNSUPPORTED') throw new AppError(CODES.UNSUPPORTED, e.message); throw e; }
      finally {
        if (workerOutput) workerOutput.release();
        else if (!this.pool && sameIdentity(workerArgs.tmpIdentity, fileIdentity(tmp))) fs.rmSync(tmp, {force: true});
      }
    })().finally(() => this.thumbJobs.delete(key));
    this.thumbJobs.set(key, job);
    return job;
  }

  /** C08：异步版本——图片元数据在 worker 中读取（主进程只写数据库）；读取期间文件变化则不写入，下次扫描再处理。 */
  async linkTaskOutputsAsync(task, {outputRoots, isCurrent = () => true}) {
    const results = [];
    for (const out of task.outputs ?? []) {
      if (out.kind !== 'image' && out.kind !== 'video') continue;
      const r = resolveComfyOutput(out, outputRoots, this.platform);
      if (r.status !== 'resolved') { results.push({...r, output: out}); continue; }
      if (!fs.existsSync(r.path)) { results.push({status: 'missing', reason: '文件已不在记录的位置（可能被移动或删除）', path: r.path, output: out}); continue; }
      const rec = await this.indexFileAsync(r.path, {taskId: task.id, source: 'task', extra: {task: {taskId: task.id, nodeId: out.nodeId, type: out.type, subfolder: out.subfolder, filename: out.filename}}});
      if (!isCurrent()) { results.push({status: 'deferred', reason: '应用正在维护/恢复，结果未写入', path: r.path, output: out}); continue; }
      results.push({status: 'linked', path: r.path, assetId: rec?.id ?? null, output: out});
    }
    return results;
  }
  /** A02：把任务 history 输出解析为真实文件并关联。不能确认合法根目录时返回 unresolved 及原因。 */
  linkTaskOutputs(task, {outputRoots}) {
    const results = [];
    for (const out of task.outputs ?? []) {
      if (out.kind !== 'image' && out.kind !== 'video') continue;
      const r = resolveComfyOutput(out, outputRoots, this.platform);
      if (r.status !== 'resolved') { results.push({...r, output: out}); continue; }
      if (!fs.existsSync(r.path)) { results.push({status: 'missing', reason: '文件已不在记录的位置（可能被移动或删除）', path: r.path, output: out}); continue; }
      const rec = this.indexFile(r.path, {taskId: task.id, source: 'task', extra: {task: {taskId: task.id, nodeId: out.nodeId, type: out.type, subfolder: out.subfolder, filename: out.filename}}});
      results.push({status: 'linked', path: r.path, assetId: rec?.id ?? null, output: out});
    }
    return results;
  }
}

/** ComfyUI {filename, subfolder, type} → 根目录内的真实路径。不做任何猜测。 */
function resolveComfyOutput(out, outputRoots = {}, platform = process.platform) {
  const type = out.type ?? 'output';
  const root = outputRoots[type];
  if (!root) return {status: 'unresolved', reason: `未配置 ComfyUI 的 ${type} 目录（外部 ComfyUI 时位置无法确认），未猜测路径。`};
  const name = String(out.filename ?? '');
  if (!name || /[\\/]/.test(name) || validateSegment(name)) return {status: 'rejected', reason: `文件名不合法：${name}`};
  const segs = String(out.subfolder ?? '').split(/[\\/]+/).filter(Boolean);
  for (const s of segs) if (validateSegment(s)) return {status: 'rejected', reason: `子目录不合法：${out.subfolder}`};
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const full = lib.join(lib.resolve(root), ...segs, name);
  if (!isInside(root, full, platform)) return {status: 'rejected', reason: '路径超出 ComfyUI 输出目录。'};
  return {status: 'resolved', path: full};
}

/** 只读取头部获取尺寸（PNG/JPEG/WebP/GIF）。 */
function imageSize(buf) {
  const f = detectFormat(buf);
  try {
    if (f === 'png') return {width: buf.readUInt32BE(16), height: buf.readUInt32BE(20)};
    if (f === 'gif') return {width: buf.readUInt16LE(6), height: buf.readUInt16LE(8)};
    if (f === 'webp') {
      const t = buf.toString('latin1', 12, 16);
      if (t === 'VP8X') return {width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3)};
      if (t === 'VP8L') { const b = buf.readUInt32LE(21); return {width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff)}; }
      if (t === 'VP8 ') return {width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff};
    }
    if (f === 'jpeg') {
      let off = 2;
      while (off < buf.length) {
        if (buf[off] !== 0xff) return null;
        const m = buf[off + 1], len = buf.readUInt16BE(off + 2);
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return {width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5)};
        off += 2 + len;
      }
    }
  } catch { /* 头部损坏 */ }
  return null;
}
module.exports = {AssetIndex, resolveComfyOutput, imageSize, idFor, canonical, IMAGE_EXT};
