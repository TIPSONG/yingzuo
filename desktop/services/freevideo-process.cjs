'use strict';
// 本会话只持有直接启动的控制进程。发现文件用于定位 Agent，不能据此接管外部进程。
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {AppError, CODES} = require('../core/errors.cjs');
const {validateSegment} = require('../core/paths.cjs');
const {createFreeVideoClient} = require('../adapters/freevideo.cjs');
const {run, killTree, isAlive} = require('./process-utils.cjs');

const invalid = () => new AppError(CODES.INVALID_ARGUMENT, '请在设置中选择已完成安装的本机 FreeVideo 根目录。');
const foreign = () => new AppError(CODES.NOT_OWNED, '无法确认当前 FreeVideo 由映作启动，未停止任何服务。');
const failed = () => new AppError(CODES.SERVICE_UNAVAILABLE, 'FreeVideo 启动失败，请检查本机安装和 Agent 设置。');
const pidOK = n => Number.isSafeInteger(n) && n > 0 && n <= 0xffffffff;

// Windows venv 和 FreeVideo 都可能有转发进程。用监听者逐层回查到本次启动器，并保存创建时间以防 PID 复用。
// 所有插入查询的内容都是经验证的整数。不会返回进程命令行或其他程序的信息。
async function windowsTree(launcher, {pid, port}) {
  if (process.platform !== 'win32' || !pidOK(launcher) || !pidOK(pid) || pid === launcher ||
      !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const script = `$ErrorActionPreference = 'Stop'
    $socket = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort ${port} -State Listen -OwningProcess ${pid}
    if (-not $socket) { exit 1 }
    $current = ${pid}
    $births = @()
    for ($i = 0; $i -lt 12; $i++) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$current"
      if (-not $p -or -not $p.CreationDate) { exit 1 }
      $births += "$current/" + $p.CreationDate.ToUniversalTime().Ticks
      if ($current -eq ${launcher}) { Write-Output ($births -join ','); exit 0 }
      $current = $p.ParentProcessId
    }
    exit 1`;
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {timeoutMs: 15000});
  return result.code === 0 && result.stdout.trim() || null;
}

function localRoot(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /^[\\/]{2}/.test(value) ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(value))) throw invalid();
  const base = path.parse(value).root;
  if (value.slice(base.length).split(/[\\/]+/).filter(Boolean).some(s => validateSegment(s))) throw invalid();
  const root = path.resolve(value);
  if (root === base || path.relative(root, fs.realpathSync.native(root)) || !fs.lstatSync(root).isDirectory()) throw invalid();
  return root;
}
function fileIn(root, relative) {
  const parts = relative.split('/');
  let location = root;
  for (const [index, part] of parts.entries()) {
    location = path.join(location, part);
    const stat = fs.lstatSync(location);
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw invalid();
  }
  return location;
}
function readSmall(root, relative, limit) {
  const file = fileIn(root, relative);
  if (fs.statSync(file).size > limit) throw invalid();
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function command(root) {
  try {
    const python = fileIn(root, 'envs/unified/Scripts/python.exe');
    const script = fileIn(root, '.freevideo/launch.py');
    fileIn(root, 'ComfyUI/main.py');
    fileIn(root, 'freevideo_engine/__init__.py');
    const machine = readSmall(root, 'machine.json', 1024 * 1024);
    if (machine.ready !== true || (machine.root && path.relative(root, machine.root)) ||
        (machine.python && path.relative(python, machine.python))) throw invalid();
    return {python, args: ['-B', '-X', 'utf8', script, '--no-browser']};
  } catch { throw invalid(); }
}
function endpoint(root) {
  let value;
  try { value = readSmall(root, 'agent/endpoint.json', 4096); }
  catch (e) { if (e.code === 'ENOENT') return null; throw invalid(); }
  // 已运行的实例由适配器检查协议和根目录。仅官方本地监听方式可登记为本会话拥有。
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(value.url);
  return {pid: value.pid, port: match ? Number(match[1]) : null, key: JSON.stringify([value.url, value.pid, value.started_at])};
}
const messages = {
  disabled: '在设置中选择 FreeVideo 安装目录以启用视频生成。',
  starting: '正在启动 FreeVideo…',
  offline: 'FreeVideo 未运行。',
  ready: 'FreeVideo 已就绪。',
  busy: 'FreeVideo 正在处理任务。',
  error: '无法确认 FreeVideo 状态，请检查安装目录和 Agent 设置。',
};
function summary(state, owned = false, message = messages[state]) {
  const ready = state === 'ready' || state === 'busy';
  return {configured: state !== 'disabled', ready, owned, busy: ready ? state === 'busy' : null, state, message};
}

function createFreeVideoProcess({configRepo, fetchImpl = fetch, logger, spawnImpl = spawn, treeImpl = windowsTree,
  killImpl = killTree, aliveImpl = isAlive, sleep = ms => new Promise(r => setTimeout(r, ms)),
  now = () => Date.now(), startTimeoutMs = 195000, stopTimeoutMs = 10000} = {}) {
  let launch = null, pending = null;
  const configured = () => configRepo.config.freevideo?.root || '';
  const current = root => {
    if (!configured() || path.resolve(configured()) !== root) throw new AppError(CODES.CONFLICT, 'FreeVideo 安装目录已更改，请刷新后再操作。');
  };
  const live = record => !!record && launch === record && record.child.exitCode == null && record.child.signalCode == null;
  async function probe(root) {
    const ep = endpoint(root);
    if (!ep) return {state: 'offline'};
    // 仅明确拒绝连接视作离线；超时或不可信响应不能触发重复启动。
    let refused = false;
    const client = createFreeVideoClient({root, fetchImpl: async (url, init) => {
      try { return await fetchImpl(url, init); }
      catch (e) { refused = (e.cause?.code ?? e.code) === 'ECONNREFUSED'; throw e; }
    }});
    let response;
    try { response = await client.status(); }
    catch { return {state: refused ? 'offline' : 'error'}; }
    if (!response.ready || endpoint(root)?.key !== ep.key) return {state: 'error'};
    const {running, pending, agent_active} = response.queue;
    return {state: running || pending || agent_active ? 'busy' : 'ready', ep};
  }
  async function proof(record, ep) {
    if (!live(record) || !pidOK(ep?.pid) || !ep.port) return null;
    try {
      const signature = await treeImpl(record.child.pid, ep);
      if (signature && live(record) && endpoint(record.root)?.key === ep.key) return signature;
    } catch { /* 身份查询失败不取得停止权限 */ }
    return null;
  }
  async function inspect(root) {
    const {state, ep} = await probe(root);
    const record = launch;
    if (!ep) return summary(state);
    if (live(record) && record.root === root && !record.bound) {
      const signature = await proof(record, ep);
      if (signature && !record.bound) record.bound = {key: ep.key, signature};
    }
    current(root);
    return summary(state, live(record) && record.root === root && record.bound?.key === ep.key);
  }
  async function status() {
    if (!configured()) return summary('disabled');
    if (pending?.kind === 'start') return summary('starting');
    try {
      const root = localRoot(configured());
      const result = await inspect(root);
      if (result.state !== 'offline') return result;
      if (live(launch)) return summary('error', false, '启动器仍在运行，暂时无法连接 FreeVideo。');
      command(root);
      return result;
    } catch { return summary('error'); }
  }
  async function start() {
    let root;
    try { root = localRoot(configured()); } catch { throw invalid(); }
    const before = await inspect(root);
    current(root);
    if (before.ready) return before;
    if (before.state !== 'offline' || live(launch)) throw failed();
    const {python, args} = command(root);
    const env = {...process.env};
    delete env.PYTHONHOME;
    delete env.PYTHONPATH;
    const child = spawnImpl(python, args, {cwd: root, shell: false, windowsHide: true, stdio: 'ignore', env});
    const record = {root, child, bound: null};
    launch = record;
    const onExit = () => { if (launch === record) launch = null; };
    child.once('exit', onExit);
    child.once('error', onExit);
    child.unref?.();
    if (!pidOK(child.pid)) { onExit(); throw failed(); }
    const deadline = now() + startTimeoutMs;
    do {
      await sleep(1000);
      current(root);
      let result;
      try { result = await inspect(root); }
      catch (e) {
        // Agent 就绪前会重写发现文件，短暂缺失或不完整时继续检查。
        if (e.code === CODES.CONFLICT) throw e;
      }
      if (result?.ready) return result;
      if (!live(record)) throw failed();
    } while (now() < deadline);
    throw new AppError(CODES.TIMEOUT, '等待 FreeVideo 启动超时，请刷新服务状态。');
  }
  async function stop() {
    const record = launch;
    if (!live(record) || !record.bound) throw foreign();
    const {root, child, bound} = record;
    current(root);
    localRoot(root);
    const ep = endpoint(root);
    if (ep?.key !== bound.key || await proof(record, ep) !== bound.signature) throw foreign();
    // 进程查询可能花几秒，结束前再查队列和身份。永远不会向发现文件中的 PID 发停止命令。
    const result = await probe(root);
    current(root);
    if (!live(record) || result.ep?.key !== bound.key || endpoint(root)?.key !== bound.key) throw foreign();
    if (result.state !== 'ready') throw new AppError(CODES.INVALID_STATE, 'FreeVideo 队列仍有任务，请等待完成或取消后再停止。');
    const sent = await killImpl(child.pid, {force: true});
    const deadline = now() + stopTimeoutMs;
    while (sent && (live(record) || aliveImpl(ep.pid)) && now() < deadline) await sleep(200);
    if (!sent || live(record) || aliveImpl(ep.pid)) throw new AppError(CODES.SERVICE_UNAVAILABLE, '未能确认 FreeVideo 已停止，请检查服务状态。');
    return summary('offline');
  }
  function perform(kind, action) {
    if (pending) return pending.kind === kind ? pending.promise :
      Promise.reject(new AppError(CODES.LOCKED, 'FreeVideo 正在启动或停止，请稍后再试。'));
    const promise = action().catch(e => {
      logger?.warn('FreeVideo 服务操作失败', {kind, code: e instanceof AppError ? e.code : CODES.SERVICE_UNAVAILABLE});
      if (e instanceof AppError) throw e;
      throw kind === 'start' ? failed() : foreign();
    }).finally(() => { pending = null; });
    pending = {kind, promise};
    return promise;
  }
  return {status, owned: () => live(launch), start: () => perform('start', start), stop: () => perform('stop', stop)};
}

module.exports = {createFreeVideoProcess};
