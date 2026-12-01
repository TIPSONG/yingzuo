'use strict';
const {TrashStore} = require('../maintenance/trash-store.cjs');
const {restoreFavorite} = require('./favorites.cjs');
const {sharedPool} = require('../core/worker-pool.cjs');
const appBackup = require('../maintenance/app-backup.cjs');
const {migrateStoredGraphs} = require('../maintenance/secret-migration.cjs');
// 接入 maint 分支模块：maintenance.*（U01–U07）与 resources.*（R01–R08）。
// 所有改动环境的操作都走 MaintenanceTransaction（环境锁 createLocks().environment、暂停队列并等待空闲、
// 只停止本应用拥有的服务、备份、staging、apply、检查，失败自动恢复），结果写入 env_transactions 表（U07）。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {AppError, CODES} = require('../core/errors.cjs');
const {sha256File} = require('../core/fs-atomic.cjs');
const {MaintenanceTransaction} = require('../maintenance/transaction.cjs');
const {createBackup, readBackup, verifyBackup} = require('../maintenance/backup.cjs');
const {RestoreEngine} = require('../maintenance/restore.cjs');
const {collectManifest} = require('../maintenance/env-manifest.cjs');
const ops = require('../maintenance/plugin-ops.cjs');
const {buildFolderMap, scanModels, physicalModelId} = require('../resources/model-scan.cjs');
const {describeResource, ResourceNotes} = require('../resources/resource-details.cjs');
const {ReferenceIndex} = require('../resources/reference-index.cjs');
const {planQuickUse, applyPlan} = require('../resources/quick-use.cjs');
const {listPlugins, disablePlugin, enablePlugin, installedPlugin, DISABLED_DIR} = require('../resources/plugin-inventory.cjs');
const {detectManager} = require('./online/dependency-plan.cjs');

function dirSize(dir) { let n = 0; try { for (const e of fs.readdirSync(dir, {withFileTypes: true})) { const p = path.join(dir, e.name); n += e.isDirectory() ? dirSize(p) : e.isFile() ? fs.statSync(p).size : 0; } } catch { /* 忽略 */ } return n; }

function nodeTypesOf(graph) {
  if (Array.isArray(graph?.nodes)) return [...graph.nodes, ...(graph.definitions?.subgraphs ?? []).flatMap(g => g.nodes ?? [])].map(n => n.type);
  return Object.values(graph ?? {}).map(n => n?.class_type);
}

function createMaintenanceService({db, layout, configRepo, locks, events, logger, comfy, taskService, templateRepo, editor, fetchImpl, onlineService, linkImpl = fs.linkSync, pool: injectedPool = null, credentials = null, portCheck = null}) {
  const backupsDir = () => configRepo.derived(layout).backups;
  const restore = new RestoreEngine({journalDir: path.join(layout.root, 'restore-journal')});
  const notes = new ResourceNotes(path.join(layout.root, 'resource-notes.json'));
  const comfyRoot = () => { const r = configRepo.config.comfy.root; if (!r || !fs.existsSync(r)) throw new AppError(CODES.NOT_FOUND, '请先在设置中配置 ComfyUI 目录。'); return r; };
  const now = () => new Date().toISOString();
  let lastScan = null;

  /* ---------- U07：事务记录 ---------- */
  function record(id, patch) {
    const exists = db.get('SELECT id FROM env_transactions WHERE id = ?', id);
    const cols = {scope: patch.scope, backup_ref: patch.backupRef, phase: patch.phase, journal: patch.journal && JSON.stringify(patch.journal), error: patch.error && JSON.stringify(patch.error), target_manifest: patch.target && JSON.stringify(patch.target), before_manifest: patch.before};
    if (!exists) db.run('INSERT INTO env_transactions (id, scope, phase, journal, created_at, updated_at) VALUES (?,?,?,?,?,?)', id, patch.scope ?? 'maintenance', patch.phase ?? 'plan', '[]', now(), now());
    const set = Object.entries(cols).filter(([, v]) => v !== undefined);
    if (set.length) db.run(`UPDATE env_transactions SET ${set.map(([k]) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...set.map(([, v]) => v), now(), id);
  }
  const listTransactions = () => db.all('SELECT * FROM env_transactions ORDER BY created_at DESC LIMIT 100').map(r => ({id: r.id, scope: r.scope, phase: r.phase, backupRef: r.backup_ref, target: r.target_manifest ? JSON.parse(r.target_manifest) : null, journal: JSON.parse(r.journal || '[]'), error: r.error ? JSON.parse(r.error) : null, createdAt: r.created_at, updatedAt: r.updated_at}));

  /* ---------- U04：事务执行 ---------- */
  // RV04：服务状态分三类——confirmed-stopped（端口拒绝连接且没有存活的登记进程）、running、unknown。
  // HTTP 超时/错误/非成功响应不等于“未运行”。unknown 一律视为 running && !owned（阻止维护/移动/恢复）；
  // 只有核实为本应用启动的进程（HTTP 不通也算）才可按既有流程停止并等待真实退出后继续。
  async function probeState() {
    const base = new URL(configRepo.config.comfy.url);
    let http = 'fail';
    try { const r = await fetchImpl(new URL('system_stats', base), {signal: AbortSignal.timeout(3000)}); http = r.ok ? 'ok' : 'error'; } catch { http = 'fail'; }
    let owned = false; try { owned = !!(await comfy.verifyOwned(configRepo.config.comfy)); } catch { owned = false; }
    if (http === 'ok') return {state: 'running', owned, http};
    if (owned) return {state: 'unknown', owned: true, http, reason: '本应用启动的进程仍存活，但 HTTP 不可用'};
    let recordAlive = false; try { const rec = comfy.record; recordAlive = !!(rec?.pid && (comfy.aliveImpl ? comfy.aliveImpl(rec.pid) : false)); } catch { recordAlive = false; }
    if (recordAlive) return {state: 'unknown', owned: false, http, reason: '登记的进程仍存活但身份无法核实'};
    if (http === 'error') return {state: 'unknown', owned: false, http, reason: '端口上有服务应答但不是正常的 ComfyUI 响应'};
    const portNumber = Number(base.port) || (base.protocol === 'https:' ? 443 : 80);
    const check = portCheck ?? (() => require('./service-probe.cjs').checkPort(base.hostname, portNumber, 3000));
    let port; try { port = await check(base.hostname, portNumber); } catch (e) { port = {reachable: false, code: 'ERROR', error: e.message}; }
    if (!port.reachable && port.code === 'ECONNREFUSED') return {state: 'confirmed-stopped', owned: false, http};
    return {state: 'unknown', owned: false, http, reason: port.reachable ? '端口可连接但服务身份未知' : `无法确认端口状态：${port.error ?? port.code}`};
  }
  async function services() {
    const st = await probeState();
    if (st.state === 'confirmed-stopped') return [{id: 'comfy', state: st.state, running: false, owned: false, foreignJobs: 0}];
    let owned = st.owned, foreign = 0;
    if (st.state === 'running' && owned) {
      // S02：本应用启动的后端里也可能有原生画布/其他客户端的任务；核对失败按“不能确认”处理
      try {
        const q = await fetchImpl(new URL('queue', configRepo.config.comfy.url), {signal: AbortSignal.timeout(3000)}).then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))));
        if (!Array.isArray(q?.queue_running) || !Array.isArray(q?.queue_pending)) throw new Error('无法识别后端队列结构');
        const rows = [...q.queue_running, ...q.queue_pending];
        if (rows.some(i => !Array.isArray(i) || typeof i[1] !== 'string' || !i[1])) throw new Error('无法识别后端任务身份');
        const ids = rows.map(i => i[1]);
        foreign = ids.filter(id => !taskService?.tasks?.byPromptId?.(id)).length;
      } catch { foreign = -1; }
      if (foreign) owned = false;
    }
    return [{id: 'comfy', state: st.state, reason: st.reason ?? null, running: true, owned, foreignJobs: foreign, roots: st.state === 'unknown' ? undefined : (configRepo.config.comfy.root ? [configRepo.config.comfy.root] : undefined)}];
  }
  /* ---------- D05/D06/PR11-R01/R02：恢复失败后保持暂停；所有恢复走同一受保护路径 ---------- */
  // S02：阻断持久化到 maintenance-holds.json；启动时在任何提交/服务操作前重建并重新取得暂停租约。
  // 每条阻断绑定事务、备份与受影响目录；只有恢复了同一备份才解除对应阻断。
  const holdsFile = path.join(layout.root, 'maintenance-holds.json');
  const holds = [];
  const persistHolds = () => { fs.mkdirSync(path.dirname(holdsFile), {recursive: true}); const tmp = `${holdsFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify(holds.filter(h => !h.derived).map(({lease, ...h}) => h), null, 2)); fs.renameSync(tmp, holdsFile); };
  (function loadHolds() {
    let saved = [];
    try { if (fs.existsSync(holdsFile)) saved = JSON.parse(fs.readFileSync(holdsFile, 'utf8')); }
    catch (e) { saved = [{id: 'unreadable', reason: `阻断记录损坏：${e.message}`, backupDir: null, roots: [], at: new Date().toISOString()}]; } // 读不出来也按阻断处理
    if (!Array.isArray(saved)) saved = [{id: 'unreadable', reason: '阻断记录格式无效（不是清单），按阻断处理', backupDir: null, roots: [], at: new Date().toISOString()}]; // C02：不能当成空清单
    for (const h of saved) holds.push({...h, lease: taskService?.hooks.pauseSubmissions(`hold:${h.id}`) ?? null});
    if (holds.length) logger?.warn('上次维护恢复未完成：保持任务暂停、不自动启动服务', {holds: holds.map(h => h.id)});
  })();
  /** C02：从事务记录重建阻断。apply/healthcheck/restore 未到终态 → 环境可能已改，保守阻断；plan/backup/staging → 尚未修改环境，取消登记。不自动重放。 */
  (function deriveFromTransactions() {
    let rows = []; try { rows = db.all("SELECT * FROM env_transactions WHERE phase IN ('plan','backup','staging','apply','healthcheck','restore')"); } catch { return; }
    let added = 0;
    for (const r of rows) {
      if (['plan', 'backup', 'staging'].includes(r.phase)) { record(r.id, {phase: 'cancelled', error: {message: '应用退出时维护尚未修改环境，已取消登记'}}); continue; }
      if (holds.some(h => h.id === r.id)) continue;
      let roots = []; try { roots = JSON.parse(r.target_manifest || '{}').roots ?? []; } catch { /* 忽略 */ }
      holds.push({id: r.id, reason: `维护在“${r.phase}”阶段中断，环境可能已被修改，请恢复对应备份或确认检查`, backupDir: r.backup_ref ?? null, roots, at: r.updated_at, interrupted: true, lease: taskService?.hooks.pauseSubmissions(`hold:${r.id}`) ?? null});
      added++;
    }
    if (added) { persistHolds(); logger?.warn('检测到中断的维护事务：保持任务暂停、不自动启动服务', {holds: holds.map(h => h.id)}); }
  })();
  function holdAfterFailure(h) { holds.push({at: new Date().toISOString(), roots: [], backupDir: null, ...h}); persistHolds(); logger?.error('维护恢复失败：保持任务暂停、不启动服务', {id: h.id}); events.emit('maintenance.hold', h.id, {stopped: h.stopped}); }
  /** 只解除与已恢复备份对应的阻断；backupDir 为空（未知来源）不解除任何阻断。 */
  function releaseHoldsFor(backupDir) {
    if (!backupDir) return 0;
    const key = path.resolve(backupDir); let n = 0;
    for (let i = holds.length - 1; i >= 0; i--) if (holds[i].backupDir && path.resolve(holds[i].backupDir) === key) { const [h] = holds.splice(i, 1); if (typeof h.lease === 'function') h.lease(); try { if (db.get('SELECT id FROM env_transactions WHERE id = ?', h.id)) record(h.id, {phase: 'restored'}); } catch { /* 忽略 */ } n++; }
    persistHolds(); return n;
  }
  const appRec = appBackup.appRecoveryState?.(layout);
  if (appRec) holds.push({id: 'app-restore', reason: `应用数据恢复未完成：${appRec.error ?? ''}`, backupDir: null, roots: [], at: appRec.failedAt, derived: true, lease: taskService?.hooks.pauseSubmissions('app-restore') ?? null});
  const gate = () => (holds.length ? new AppError(CODES.INVALID_STATE, '上一次维护恢复失败，环境处于不确定状态。请先在“维护”页完成恢复。', {details: {holds: holds.map(h => h.id)}}) : null);
  // C03：锁 → 暂停 → 等待 active/starting 结束 → 再查后端 → 停止；C02：恢复写前登记阻断，完成并校验后才解除
  async function guardedRestore(run, {backupDir = null} = {}) {
    const release = locks.environment.tryAcquire('restore'); if (!release) throw new AppError(CODES.LOCKED, '环境维护锁正被占用。');
    let lease = null, ok = false, hid = null;
    try {
      lease = taskService?.hooks.pauseSubmissions('restore') ?? null;
      await taskService?.hooks.waitForIdle({timeoutMs: 600000});
      if ((await services()).some(s => s.running && !s.owned)) throw new AppError(CODES.NOT_OWNED, '外部启动的 ComfyUI 仍在运行，或本应用启动的 ComfyUI 正在执行其他程序的任务（或无法确认），请先结束后再恢复。');
      if (await comfy.verifyOwned(configRepo.config.comfy)) await comfy.stop(configRepo.config.comfy);
      hid = `restore-${Date.now().toString(36)}`;
      holds.push({id: hid, reason: '恢复进行中；若被中断，请在“维护”页继续恢复', backupDir, roots: [], at: new Date().toISOString(), inProgress: true}); persistHolds();
      const r = await run();
      ok = true; releaseHoldsFor(backupDir);
      const i = holds.findIndex(h => h.id === hid); if (i >= 0) { holds.splice(i, 1); persistHolds(); }
      return r;
    } finally {
      if (ok || !hid) lease?.();
      else { const h = holds.find(x => x.id === hid); if (h) { h.lease = lease; h.inProgress = false; h.reason = '恢复未完成，环境处于不确定状态'; persistHolds(); } logger?.error('维护恢复失败：保持任务暂停、不启动服务', {id: hid}); events.emit('maintenance.hold', hid, {stopped: []}); }
      release();
    }
  }
  /** S06：环境备份按登记的模型/输入/输出目录排除，而不是按目录名或扩展名（Python 包内的 models/、data.bin 必须可回滚）。 */
  function envBackupScope() {
    const root = comfyRoot(), cfg = configRepo.config.comfy ?? {};
    let modelRoots = []; try { modelRoots = Object.values(folderMap()).flat(); } catch { /* 无法解析时只排除默认目录 */ }
    const excludePaths = [...modelRoots, cfg.outputDir || (root && path.join(root, 'output')), cfg.inputDir || (root && path.join(root, 'input')), root && path.join(root, 'temp'), root && path.join(root, 'models')].filter(Boolean);
    return {excludeDirs: new Set(['__pycache__']), excludeExt: [], excludePaths, protectedPaths: [layout.trash, path.join(layout.root, 'staging'), path.join(layout.root, 'migrations'), layout.root]};
  }
  async function runTransaction(plan) {
    if (gate()) throw gate();
    let txBackupDir = null;
    const id = `mt-${crypto.randomBytes(5).toString('hex')}`;
    record(id, {scope: plan.kind ?? 'maintenance', phase: 'plan', target: {title: plan.title, target: plan.target, roots: plan.roots ?? []}});
    const journal = [];
    const tx = new MaintenanceTransaction({
      locks, services, gate,
      stopService: async () => { await comfy.stop(configRepo.config.comfy); },
      startService: async () => { await comfy.ensureRunning(configRepo.config); },
      queue: taskService ? {pauseSubmissions: r => taskService.hooks.pauseSubmissions(r), waitForIdle: o => taskService.hooks.waitForIdle(o)} : null,
      onHold: h => holdAfterFailure({...h, backupDir: txBackupDir, roots: plan.roots ?? []}),
      backup: async p => {
        const sources = p.roots.filter(fs.existsSync).map((root, i) => ({id: `r${i}`, path: root}));
        const r = await createBackup({...envBackupScope(), backupRoot: backupsDir(), manifest: await collectManifest({comfyRoot: configRepo.config.comfy.root, python: configRepo.config.comfy.python}).catch(() => null), sources, id: `bk-${id}`, hashImpl: hashFile, copyImpl: (src, dst) => pool.run('copyFile', {src, dest: dst, excl: false})});
        txBackupDir = r.dir; return {dir: r.dir};
      },
      restore: async dir => { const j = await restore.prepare(dir); return restore.run(j.id); },
      onEvent: e => { journal.push(e); record(id, {backupRef: e.phase === 'backup' && e.dir ? e.dir : undefined, phase: ['plan', 'disk', 'services', 'lock', 'pause', 'stop'].includes(e.phase) ? 'plan' : e.phase === 'backup' ? 'backup' : e.phase === 'staging' ? 'staging' : e.phase === 'apply' ? 'apply' : e.phase === 'check' ? 'healthcheck' : e.phase === 'done' ? 'done' : e.phase === 'restore' ? 'restore' : e.phase === 'failed' && txBackupDir && journal.some(x => x.phase === 'apply') ? 'restore' : e.phase === 'restore-check' ? (e.state === 'done' ? 'restored' : 'failed') : 'failed', journal}); events.emit('maintenance.progress', id, e); },
    });
    const ctxLog = [];
    const wrapped = {...plan, id, stage: plan.stage && (c => { c.log = ctxLog; return plan.stage(c); }), apply: c => { c.log = ctxLog; return plan.apply(c); }};
    let result;
    try { result = await tx.execute(wrapped); }
    finally { try { plan.cleanup?.(); } catch { /* 忽略 */ } }
    record(id, {backupRef: result.backupDir ?? null, phase: result.status === 'done' ? 'done' : result.status === 'restored' ? 'restored' : 'failed', error: result.error ?? null, journal: [...journal, {log: ctxLog}]});
    logger?.info('maintenance transaction', {id, status: result.status, title: plan.title});
    return {...result, log: ctxLog, result: result.status === 'done' ? plan.result?.() ?? null : null};
  }

  /* ---------- R03：引用索引（草稿 + 模板 + 最近任务快照） ---------- */
  function sources() {
    const out = [];
    for (const t of editor?.workspace?.tabs ?? []) out.push({kind: 'draft', id: t.id, title: `草稿：${t.title}`, graph: t.graph});
    if (templateRepo) for (const t of templateRepo.list()) { try { out.push({kind: 'template', id: t.id, title: `模板：${t.name}`, graph: templateRepo.current(t.id).graph}); } catch { /* 损坏的版本跳过 */ } }
    if (taskService) for (const t of taskService.tasks.list({limit: 200})) { try { out.push({kind: 'task', id: t.id, title: `任务 #${t.seq ?? t.id}`, graph: taskService.tasks.snapshotOf(t).apiPrompt}); } catch { /* 快照缺失 */ } }
    return out;
  }
  function buildIndex() { const idx = new ReferenceIndex(); for (const s of sources()) idx.add(s); return idx; }
  function folderMap() {
    return buildFolderMap({comfyRoot: comfyRoot()});
  }
  function findItem(id) {
    const it = lastScan?.items.find(i => i.id === id);
    if (it) return it;
    const legacy = lastScan?.items.find(i => `${i.folder}:${i.name}` === id);
    if (legacy?.ambiguousName) throw new AppError(CODES.CONFLICT, '多个模型目录内存在同名文件，请重新扫描并选择具体文件。');
    if (!legacy) throw new AppError(CODES.NOT_FOUND, '资源不存在，请重新扫描。');
    return legacy;
  }
  function moveNotes(folder, src, dest) {
    if (folder) notes.move(physicalModelId(folder, src), physicalModelId(folder, fs.realpathSync(dest)));
  }
  async function objectInfo() { try { const r = await fetchImpl(new URL('object_info', configRepo.config.comfy.url), {signal: AbortSignal.timeout(10000)}); return r.ok ? r.json() : null; } catch { return null; } }

  const trash = new TrashStore({trashDir: layout.trash});
  /* ---------- R06：跨盘移动中断后的启动核对 ---------- */
  const movesDir = path.join(layout.root, 'model-moves');
  /**
   * S04：启动核对。原则：任何唯一副本或后来变化的内容都不删除。
   * - journal 路径必须位于已登记模型根内、tmp 必须是 dest 的固定临时名，否则只报告不动文件；
   * - 删除源前重新计算源 hash，必须等于 journal 记录的被移动文件；源变了就两份保留、标冲突；
   * - 唯一副本只有 tmp（源和目标都不在）且 hash 正确时，把 tmp 改名为目标；
   * - 取得与维护相同的环境锁和暂停租约；有任务运行时推迟，journal 保留到下次。
   */
  function journalValid(j) {
    const roots = Object.values(folderMap()).flat().map(r => path.resolve(r));
    const inRoot = p => typeof p === 'string' && path.isAbsolute(p) && roots.some(r => { const rel = path.relative(r, path.resolve(p)); return rel && !rel.startsWith('..') && !path.isAbsolute(rel); });
    return j && typeof j.sha256 === 'string' && /^[0-9a-f]{64}$/.test(j.sha256) && inRoot(j.src) && inRoot(j.dest) && j.tmp === `${j.dest}.yz-moving`;
  }
  async function recoverModelMoves() {
    if (!fs.existsSync(movesDir)) return [];
    const files = fs.readdirSync(movesDir).filter(n => n.endsWith('.json'));
    if (!files.length) return [];
    if (gate()) return files.map(f => ({file: f, action: 'deferred', reason: '维护恢复未完成'}));
    const release = locks.environment.tryAcquire('model-move-recover');
    if (!release) return files.map(f => ({file: f, action: 'deferred', reason: '环境锁被占用'}));
    const lease = taskService?.hooks.pauseSubmissions('model-move-recover') ?? null;
    const out = [];
    try {
      // C05：与维护同一 guard——暂停后等待本应用 active/starting 结束，再核对后端是否有其他来源任务；任何不确定都推迟并保留 journal
      const defer = reason => files.map(f => ({file: f, action: 'deferred', reason}));
      if (taskService?.hooks.activeTasks().length) return defer('有任务运行中，可能正在加载模型');
      try { await taskService?.hooks.waitForIdle({timeoutMs: 5000}); } catch { return defer('有任务正在启动，可能正在加载模型'); }
      let svc; try { svc = await services(); } catch { return defer('无法确认 ComfyUI 状态'); }
      if (svc.some(s => s.running && !s.owned)) return defer('ComfyUI 中有其他来源的任务或外部启动的服务（或无法确认），可能正在使用模型');
      // RV04：本应用启动但 HTTP 不通的实例：先按既有流程停止并等待真实退出，再处理文件
      if (svc.some(s => s.state === 'unknown' && s.owned)) { try { await comfy.stop(configRepo.config.comfy); } catch (e) { return defer(`无法停止本应用启动的 ComfyUI：${e.message}`); } }
      for (const f of files) {
        const file = path.join(movesDir, f);
        const keep = (action, extra = {}) => { out.push({file: f, action, ...extra}); };
        const drop = (action, extra = {}) => { fs.rmSync(file, {force: true}); out.push({file: f, action, ...extra}); };
        try {
          const j = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (j.conflict) { keep('conflict', {src: j.src, dest: j.dest, reason: j.conflict}); continue; }
          if (!journalValid(j)) { keep('needs-attention', {reason: '移动记录的路径不在已登记模型目录内，未处理任何文件'}); continue; }
          const has = p => fs.existsSync(p);
          const ok = async p => has(p) && await hashFile(p) === j.sha256;
          const destOk = await ok(j.dest), tmpOk = await ok(j.tmp);
          const srcHas = has(j.src), srcSame = srcHas && await hashFile(j.src) === j.sha256;
          // 只有 hash 证明是被移动内容的 tmp 才可丢弃；大小不足不能证明它是本次移动的半成品。
          const dropTmp = () => { if (has(j.tmp) && tmpOk) fs.rmSync(j.tmp, {force: true}); };
          if (srcHas && !srcSame) {
            // 源路径出现了新内容：两份都保留
            if (destOk) dropTmp();
            const reason = '源路径的文件已变化（不是当初移动的文件），两份都已保留，请手动决定。';
            fs.writeFileSync(file, JSON.stringify({...j, conflict: reason}));
            keep('conflict', {src: j.src, dest: j.dest, reason}); continue;
          }
          if (has(j.tmp) && !tmpOk) { keep('needs-attention', {reason: '临时文件内容与移动记录不符，无法确认是中断副本还是其他程序的文件，已保留现场。', tmp: j.tmp}); continue; }
          if (srcSame && destOk) { dropTmp(); fs.rmSync(j.src); moveNotes(j.folder, j.src, j.dest); drop('completed', {dest: j.dest}); continue; }
          if (srcSame && !has(j.dest)) { if (has(j.tmp)) fs.rmSync(j.tmp, {force: true}); drop('rolled-back', {src: j.src}); continue; }
          if (srcSame) { keep('conflict', {src: j.src, dest: j.dest, reason: '目标路径有不同内容，两份都已保留。'}); continue; }
          // 源不存在
          if (destOk) { dropTmp(); moveNotes(j.folder, j.src, j.dest); drop('already-done', {dest: j.dest}); continue; }
          if (!has(j.dest) && tmpOk) { fs.renameSync(j.tmp, j.dest); moveNotes(j.folder, j.src, j.dest); drop('completed-from-temp', {dest: j.dest}); continue; }
          keep('needs-attention', {reason: '源已不存在且目标/临时文件不完整，已保留现场。', src: j.src, dest: j.dest});
        } catch (e) { logger?.warn('模型移动核对失败', {file, error: e.message}); keep('needs-attention', {error: e.message}); }
      }
      return out;
    } finally { lease?.(); release(); }
  }
  // R17：大文件 sha256 在 worker 中计算，不阻塞主进程
  const pool = injectedPool ?? sharedPool();
  const hashFile = async p => (await pool.run('sha256', {file: p})).sha256;
  const trashProtected = e => (restore.pending().some(j => path.resolve(j.backupDir) === path.resolve(e.stored)) ? '未完成的恢复正在使用' : null);
  /* ---------- U07：备份保留 ---------- */
  function listBackups() {
    const dir = backupsDir(); if (!fs.existsSync(dir)) return [];
    const inUse = new Set([...restore.pending().map(j => path.resolve(j.backupDir)), ...listTransactions().filter(t => !['done', 'restored', 'failed', 'cancelled'].includes(t.phase)).map(t => t.backupRef && path.resolve(t.backupRef)), ...holds.map(h => h.backupDir && path.resolve(h.backupDir))].filter(Boolean));
    return fs.readdirSync(dir).filter(n => !n.endsWith('.partial')).map(n => path.join(dir, n)).filter(p => fs.existsSync(path.join(p, 'backup.json'))).map(p => { const r = readBackup(p); return {dir: p, id: r.id, createdAt: r.createdAt, sources: r.sources.map(s => s.originalPath), sizeBytes: dirSize(p), inUse: inUse.has(path.resolve(p)), complete: fs.existsSync(path.join(p, 'COMPLETE'))}; }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  /** 保留最近 keep 份；每个来源至少保留最近一份完整备份（最近已知可恢复基线）；使用中的不删。 */
  function planPrune(keep = 5) {
    const list = listBackups(); const keepSet = new Set(list.slice(0, keep).map(b => b.dir));
    const seen = new Set(); for (const b of list) { if (!b.complete) continue; for (const s of b.sources) if (!seen.has(s)) { seen.add(s); keepSet.add(b.dir); } }
    return list.filter(b => !keepSet.has(b.dir) && !b.inUse);
  }

  const methods = {
    // ----- U01–U04、U07 -----
    'maintenance.manifest': async () => collectManifest({comfyRoot: comfyRoot(), python: configRepo.config.comfy.python}),
    'maintenance.backups': async () => ({backups: listBackups(), prunable: planPrune(configRepo.config.maintenance?.keepBackups ?? 5).map(b => b.dir)}),
    'maintenance.createBackup': async () => runTransaction({title: '手动备份 ComfyUI', kind: 'backup', roots: [comfyRoot()], requiredBytes: 0, apply: async () => {}}),
    'maintenance.verifyBackup': async dir => { const b = listBackups().find(x => x.dir === dir); if (!b) throw new AppError(CODES.NOT_FOUND, '备份不存在。'); return verifyBackup(dir); },
    'maintenance.restoreBackup': async dir => {
      const b = listBackups().find(x => x.dir === dir); if (!b) throw new AppError(CODES.NOT_FOUND, '备份不存在。');
      return guardedRestore(async () => { const j = await restore.prepare(dir); return restore.run(j.id); }, {backupDir: dir});
    },
    'maintenance.pendingRestores': async () => restore.pending(),
    // ----- R13：应用数据备份（与环境备份分开；恢复在下次启动、打开数据库之前执行） -----
    'maintenance.appRecovery': async () => appBackup.appRecoveryState(layout),
    'maintenance.chooseAppRecovery': async action => appBackup.chooseAppRecovery(layout, action),
    'maintenance.appBackup': async () => {
      if (gate()) throw gate();
      // C01：备份前对内部图执行同一保存政策；仍有明文且无法加密时阻止，不把已知原始密钥复制进新备份
      const policy = editor?.graphPolicy?.();
      if (policy) {
        const rep = await (editor?.enqueue ? editor.enqueue(async () => migrateStoredGraphs({db, layout, repo: templateRepo, policy, credentials: credentials ?? null, persistDrafts: () => editor.persist()})) : migrateStoredGraphs({db, layout, repo: templateRepo, policy, credentials: credentials ?? null}));
        if (rep.pending.length) throw new AppError(CODES.CREDENTIAL_UNAVAILABLE, `有 ${rep.pending.length} 处数据尚未完成敏感字段检查或安全迁移；为避免将未检查的内容写入备份，已停止。请处理待办记录后重试。`, {details: {pending: rep.pending}});
      }
      const r = await appBackup.createAppBackup({layout, hashImpl: hashFile, barrier: async f => { const lease = taskService?.hooks.pauseSubmissions('app-backup'); try { return editor?.enqueue ? await editor.enqueue(f) : await f(); } finally { lease?.(); } }}); return {dir: r.dir, sources: r.record.sources.map(s => s.id), databases: r.record.databases.map(d => d.id)}; },
    'maintenance.appBackups': async () => ({backups: appBackup.listAppBackups(layout), lastRestore: globalThis.__yzAppRestore ?? null}),
    'maintenance.scheduleAppRestore': async dir => appBackup.scheduleAppRestore(layout, dir),
    'maintenance.resumeRestore': async id => guardedRestore(() => restore.resume(id), {backupDir: restore.pending().find(j => j.id === id)?.backupDir ?? null}),
    'maintenance.holds': async () => holds.map(h => ({id: h.id, stopped: h.stopped, backupDir: h.backupDir ?? null, roots: h.roots ?? [], at: h.at ?? null, reason: h.reason ?? null})),
    /** S02：来源不明（无对应备份）的阻断只能由用户明确确认后解除。 */
    'maintenance.clearHold': async (id, {confirm = false} = {}) => {
      const i = holds.findIndex(h => h.id === id); if (i < 0) throw new AppError(CODES.NOT_FOUND, '阻断不存在。');
      if (holds[i].derived) throw new AppError(CODES.INVALID_STATE, '应用数据恢复未完成，请选择“继续恢复”或“回退”后重启。');
      if (holds[i].backupDir && confirm !== 'force') throw new AppError(CODES.INVALID_STATE, '该阻断有对应备份，请通过“恢复”或“继续恢复”解除。', {details: {backupDir: holds[i].backupDir}});
      if (!confirm) throw new AppError(CODES.INVALID_STATE, '需要确认：已手动检查环境可用。', {details: {needsConfirm: true}});
      const [h] = holds.splice(i, 1); if (typeof h.lease === 'function') h.lease(); persistHolds();
      logger?.warn('用户确认解除维护阻断', {id}); return {released: id};
    },
    'maintenance.transactions': async () => listTransactions(),
    'maintenance.pruneBackups': async () => { const list = planPrune(configRepo.config.maintenance?.keepBackups ?? 5); const moved = list.map(b => trash.move(b.dir, {kind: 'backup', note: b.createdAt})); return {moved: list.map(b => b.dir), to: trash.dir, items: moved.map(e => e.id)}; },
    // ----- R14：回收区（只管理本应用登记条目；永久清理需确认并逐项再核对） -----
    'trash.list': async () => { const items = trash.list(); return {items, bytes: items.reduce((n, e) => n + e.bytes, 0)}; },
    'trash.restore': async id => {
      const entry = trash.restorable(id);
      if (entry.kind === 'favorite') return restoreFavorite({db, trash, entry, hashFile});
      if (entry.kind !== 'plugin') return trash.restore(id);
      // 恢复插件同样会修改 ComfyUI 环境，必须复用安装/移除的锁、队列和服务保护。
      const nodes = path.join(comfyRoot(), 'custom_nodes');
      const parent = path.resolve(path.dirname(entry.origin));
      if (![nodes, path.join(nodes, DISABLED_DIR)].some(p => path.resolve(p) === parent)) {
        throw new AppError(CODES.INVALID_PATH, '该插件不属于当前配置的 ComfyUI，请切换到原环境后再恢复。');
      }
      let restored;
      const r = await runTransaction({title: `恢复插件 ${path.basename(entry.origin)}`, kind: 'plugin-restore', roots: [nodes], requiredBytes: 0,
        apply: async () => { restored = trash.restore(id); },
        check: async () => fs.existsSync(entry.origin) && !fs.existsSync(entry.stored)});
      if (r.status !== 'done') throw new AppError(r.error?.code ?? CODES.INVALID_STATE, r.error?.message ?? '恢复插件未完成。', {details: {transactionId: r.id, status: r.status}});
      return restored;
    },
    'trash.planPurge': async (opts = {}) => trash.planPurge({olderThanMs: opts.olderThanDays != null ? opts.olderThanDays * 86400000 : null, ids: opts.ids ?? null, isProtected: trashProtected}),
    'trash.purge': async (opts = {}) => { const plan = trash.planPurge({olderThanMs: opts.olderThanDays != null ? opts.olderThanDays * 86400000 : null, ids: opts.ids ?? null, isProtected: trashProtected}); return trash.purge(plan, {confirm: opts.confirm === true, isProtected: trashProtected}); },
    // ----- U06：执行更新 -----
    'maintenance.updateComfy': async ({revision, updateDeps = true} = {}) => { if (!revision) throw new AppError(CODES.INVALID_ARGUMENT, '请指定目标版本（提交或标签）。'); return runTransaction(ops.updatePlan({repoDir: comfyRoot(), revision, python: configRepo.config.comfy.python, patchesDir: path.join(layout.root, 'patches'), title: `更新 ComfyUI 到 ${revision}`, kind: 'comfy-update', updateDeps})); },
    'maintenance.updatePlugin': async (name, {revision, updateDeps = true} = {}) => { if (!revision) throw new AppError(CODES.INVALID_ARGUMENT, '请指定目标版本。'); const repoDir = installedPlugin(path.join(comfyRoot(), 'custom_nodes'), name); return runTransaction(ops.updatePlan({repoDir, revision, python: configRepo.config.comfy.python, patchesDir: path.join(layout.root, 'patches'), title: `更新插件 ${name} 到 ${revision}`, kind: 'plugin-update', updateDeps})); },
    // ----- R01–R05 -----
    'resources.scan': async () => {
      lastScan = scanModels({folderMap: folderMap()});
      const {items, duplicates, folders} = lastScan;
      notes.migrateLegacy(items);
      return {count: items.length, duplicates, folders, items: items.map(i => ({id: i.id, folder: i.folder, name: i.name, size: i.size, format: i.format, symlink: i.symlink, ...(i.ambiguousName ? {root: i.root} : {})}))};
    },
    'resources.detail': async id => { const it = findItem(id); const d = describeResource(it, notes.get(it.id)); const idx = buildIndex(); return {...d, references: idx.referencesTo(it)}; },
    'resources.setNote': async (id, patch) => notes.set(findItem(id).id, patch ?? {}),
    'resources.hash': async id => { const it = findItem(id); it.sha256 = await hashFile(it.path); return {id: it.id, sha256: it.sha256}; },
    'resources.references': async () => { const idx = buildIndex(); return lastScan ? idx.diagnose(lastScan.items) : {missing: [], relocated: [], ok: true, note: '请先扫描资源。'}; },
    'resources.impact': async (id, action = 'remove') => buildIndex().impact(findItem(id), action),
    'resources.quickUse': async (id, tabId, opts = {}) => {
      if (!taskService) throw new AppError(CODES.SERVICE_UNAVAILABLE, '任务服务不可用。');
      const it = findItem(id);
      if (it.ambiguousName) return {available: false, reason: '多个模型目录中存在相同的工作流名称，ComfyUI 无法按目录指定此副本。请先为模型使用不同的相对名称。'};
      const res = describeResource(it, notes.get(it.id));
      // RV08：确认时固定 tabId/revision；运行必须带回确认过的 revision，期间图变化则拒绝（不串图）
      if (opts.run && !Number.isInteger(opts.expectedRevision)) throw new AppError(CODES.INVALID_ARGUMENT, '缺少确认时的标签版本，请重新确认。');
      const c = await taskService.compile(tabId, opts.run ? {expectedRevision: opts.expectedRevision} : {});
      const plan = {...planQuickUse(c.apiPrompt, res, opts), tabId: c.tabId, revision: c.revision};
      if (!plan.available || !opts.run) return plan;
      // RV08：不传 references，由统一提交入口按该标签当前参考图关系解析（含缺失检查与上传）
      return {plan, task: taskService.submissions.enqueueCompiled(c, applyPlan(c.apiPrompt, plan), {params: {quickUse: it.name}})}; // S05：经统一提交入口（脱敏、身份、前缀）
    },
    'resources.plugins': async () => ({plugins: await listPlugins({comfyRoot: comfyRoot(), objectInfo: await objectInfo()}), manager: detectManager(path.join(comfyRoot(), 'custom_nodes'))}),
    'resources.disablePlugin': async (name, reason) => runTransaction({title: `禁用插件 ${name}`, kind: 'plugin-disable', target: name, roots: [path.join(comfyRoot(), 'custom_nodes')], requiredBytes: 0, apply: async c => { c.log.push(disablePlugin({comfyRoot: comfyRoot(), name, reason}).message); }}),
    'resources.enablePlugin': async name => runTransaction({title: `启用插件 ${name}`, kind: 'plugin-enable', target: name, roots: [path.join(comfyRoot(), 'custom_nodes')], requiredBytes: 0, apply: async c => { c.log.push(enablePlugin({comfyRoot: comfyRoot(), name}).message); }}),
    // ----- R06/R07 -----
    'resources.installPlugin': async ({url, revision = null, installDeps = false}) => runTransaction(ops.installPlan({comfyRoot: comfyRoot(), url, revision, python: configRepo.config.comfy.python, installDeps})),
    /** 移除前做引用检查：仍被草稿/模板/任务引用的节点类型会先返回影响清单，需 confirm=true 才执行。 */
    'resources.removePlugin': async (name, {confirm = false} = {}) => {
      const info = await objectInfo();
      const types = info ? Object.entries(info).filter(([, d]) => String(d.python_module ?? '').split('.')[1] === name).map(([t]) => t) : null;
      const users = types ? sources().filter(s => nodeTypesOf(s.graph).some(t => types.includes(t))).map(s => s.title) : null;
      if (!confirm) return {needsConfirm: true, nodeTypes: types, usedBy: users, note: types ? '' : 'ComfyUI 未运行，无法确认该插件提供的节点类型；移除后可从回收区恢复。'};
      return runTransaction(ops.removePlan({comfyRoot: comfyRoot(), name, trashDir: layout.trash, trash}));
    },
    // ----- R08：模型位置 -----
    'resources.modelRoots': async () => { const m = folderMap(); return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.map(d => ({dir: d, exists: fs.existsSync(d)}))])); },
    /** 在同一用途的已登记根目录之间移动（Comfy 相对名不变，引用不需要改写）。跨盘：复制 → 校验 hash → 切换 → 删除源。 */
    'resources.moveModel': async (id, targetRoot) => {
      const it = findItem(id); const roots = folderMap()[it.folder] ?? [];
      if (!roots.some(r => path.resolve(r) === path.resolve(targetRoot))) throw new AppError(CODES.INVALID_ARGUMENT, '目标必须是该用途已登记的模型目录（可在 extra_model_paths.yaml 中添加）。');
      if (it.symlink) throw new AppError(CODES.UNSUPPORTED, '这是链接文件，请移动其实际文件。');
      const dest = path.join(targetRoot, ...it.name.split('/'));
      if (path.resolve(dest) === path.resolve(it.path)) throw new AppError(CODES.INVALID_ARGUMENT, '已在目标目录。');
      const free = (() => { try { const s = fs.statfsSync(targetRoot); return s.bavail * s.bsize; } catch { return null; } })();
      if (free !== null && free < it.size + 1024 ** 3) throw new AppError(CODES.DISK_SPACE, '目标磁盘空间不足。');
      // D12/PR11-R06：与维护/恢复共用环境锁；暂停提交后再核对任务，复制期间不会有新任务开始
      if (gate()) throw gate();
      const release = locks.environment.tryAcquire('model-move'); if (!release) throw new AppError(CODES.LOCKED, '环境维护锁正被占用，请等维护完成后再移动。');
      const lease = taskService?.hooks.pauseSubmissions('model-move') ?? null;
      try {
        if (taskService?.hooks.activeTasks().length) throw new AppError(CODES.INVALID_STATE, '有任务运行中，模型可能正被使用，请稍后再移动。');
        // C03/C05：等待 starting 结束后再以后端状态为准
        try { await taskService?.hooks.waitForIdle({timeoutMs: 5000}); } catch { throw new AppError(CODES.INVALID_STATE, '有任务正在启动，请稍后再移动。'); }
        const svcNow = await services();
        if (svcNow.some(s => s.running && !s.owned)) throw new AppError(CODES.NOT_OWNED, 'ComfyUI 是外部启动的、正在执行其他来源的任务或无法确认状态，可能正在使用该模型；请先结束后再移动。');
        if (svcNow.some(s => s.state === 'unknown' && s.owned)) await comfy.stop(configRepo.config.comfy); // RV04：HTTP 不通的本应用实例先停止并等待退出
        if (fs.existsSync(dest)) throw new AppError(CODES.CONFLICT, `目标已有同名文件：${dest}`);
        fs.mkdirSync(path.dirname(dest), {recursive: true});
        const tmp = `${dest}.yz-moving`;
        if (fs.existsSync(tmp)) throw new AppError(CODES.CONFLICT, `目标目录有未处理的临时文件：${tmp}，可能是上次中断的移动，请先在启动核对中处理。`);
        // 同盘：link 到目标后核对两条路径仍指向同一普通文件，才删除源。
        // 仅 link 失败可转复制；unlink 失败不能误入复制分支或覆盖已发布目标。
        let linked = false;
        try { linkImpl(it.path, dest); linked = true; }
        catch (e) { if (e.code === 'EEXIST') throw new AppError(CODES.CONFLICT, `目标已有同名文件：${dest}`); }
        if (linked) {
          let reason;
          try {
            const source = fs.lstatSync(it.path, {bigint: true}), target = fs.lstatSync(dest, {bigint: true});
            if (!source.isFile() || !target.isFile() || source.ino === 0n || source.ino !== target.ino || source.dev !== target.dev) {
              reason = '建立目标后源路径已变化或无法确认文件身份，已保留源和目标，请手动决定。';
            } else fs.rmSync(it.path);
          } catch (e) { reason = `目标已建立，但无法安全删除源文件，已保留现场：${e.message}`; }
          lastScan = null;
          if (!reason) { moveNotes(it.folder, it.realPath, dest); return {moved: dest, method: 'rename', referencesChanged: false}; }
          fs.mkdirSync(movesDir, {recursive: true});
          fs.writeFileSync(path.join(movesDir, `${crypto.randomBytes(6).toString('hex')}.json`), JSON.stringify({src: it.path, dest, tmp, conflict: reason, at: now()}));
          return {moved: dest, method: 'rename', status: 'conflict', reason, sourceKept: fs.existsSync(it.path), referencesChanged: false};
        }
        fs.mkdirSync(movesDir, {recursive: true}); const journal = path.join(movesDir, `${crypto.randomBytes(6).toString('hex')}.json`);
        const srcStat = fs.statSync(it.path); const srcHash = await hashFile(it.path);
        const jrec = {src: it.path, dest, tmp, folder: it.folder, sha256: srcHash, size: srcStat.size, at: new Date().toISOString()};
        fs.writeFileSync(journal, JSON.stringify(jrec));
        let created = false;
        try {
          created = true; await pool.run('copyFile', {src: it.path, dest: tmp, excl: true}); // S09：大文件复制在 worker 中流式进行（excl：不覆盖已有 tmp）
          if (await hashFile(tmp) !== srcHash) throw new AppError(CODES.CORRUPT_DATA, '复制后校验不一致，已放弃移动，原文件未动。');
          // 提交目标：拒绝覆盖。优先硬链接（EEXIST 原子失败）；文件系统不支持时再做一次独占复制并校验
          try { linkImpl(tmp, dest); }
          catch (e) {
            if (e.code === 'EEXIST') throw Object.assign(new AppError(CODES.CONFLICT, `提交前目标出现了同名文件，已保留源文件和临时副本：${dest}`), {keepTmp: true});
            await pool.run('copyFile', {src: tmp, dest, excl: true});
            if (await hashFile(dest) !== srcHash) { fs.rmSync(dest, {force: true}); throw new AppError(CODES.CORRUPT_DATA, '提交目标后校验不一致，已放弃移动。'); }
          }
          fs.rmSync(tmp, {force: true});
        } catch (e) {
          if (e.code === 'EEXIST' || e.keepTmp) { fs.writeFileSync(journal, JSON.stringify({...jrec, conflict: e.message})); throw e; } // 不是本事务创建或目标冲突：保留现场
          if (created) fs.rmSync(tmp, {force: true}); fs.rmSync(journal, {force: true}); throw e;
        }
        // C05：删除源之前重新核对源的身份与内容；变化则两份保留并记录冲突
        let same = false; try { const st = fs.statSync(it.path); same = st.size === srcStat.size && st.mtimeMs === srcStat.mtimeMs && await hashFile(it.path) === srcHash; } catch { same = false; }
        if (!same) { const reason = '复制期间源文件被修改或替换；已保留新的源文件和移动后的副本，请手动决定。'; fs.writeFileSync(journal, JSON.stringify({...jrec, conflict: reason})); lastScan = null; return {moved: dest, method: 'copy-verify', status: 'conflict', reason, sourceKept: true, referencesChanged: false}; }
        fs.rmSync(it.path); lastScan = null; moveNotes(it.folder, it.realPath, dest); fs.rmSync(journal, {force: true});
        return {moved: dest, method: 'copy-verify', sha256: srcHash, referencesChanged: false};
      } finally { lease?.(); release(); }
    },
    // ----- O08 插件部分：依赖计划中的插件按 Git 地址安装 -----
    'templates.installMissingPlugins': async items => {
      if (!Array.isArray(items) || !items.length) throw new AppError(CODES.INVALID_ARGUMENT, '请先选择要安装的插件并填写仓库地址。');
      const results = [];
      for (const it of items) { const r = await methods['resources.installPlugin']({url: it.url, revision: it.revision ?? null, installDeps: !!it.installDeps}).catch(e => ({status: 'blocked', error: {message: e.message}})); results.push({url: it.url, status: r.status, error: r.error ?? null, log: r.log ?? []}); }
      return {results, note: '插件安装后需重启 ComfyUI，再重新诊断。'};
    },
  };
  return {methods, gate, runTransaction, buildIndex, listBackups, planPrune, restore, recoverModelMoves};
}
module.exports = {createMaintenanceService, nodeTypesOf};
