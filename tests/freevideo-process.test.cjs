'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {createFreeVideoProcess} = require('../desktop/services/freevideo-process.cjs');
const {toIpcError} = require('../desktop/core/errors.cjs');

const token = 'unpublished_token_for_freevideo_tests';
function fixture(t, extra = {}) {
  // Windows 的 TEMP 可能带有短路径或目录别名。正常安装用真实目录，链接拒绝用例另行构造。
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), '映作 视频测试 & '));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const write = (name, content = '') => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  };
  const entries = ['envs/unified/Scripts/python.exe', '.freevideo/launch.py', 'ComfyUI/main.py', 'freevideo_engine/__init__.py'];
  for (const file of entries) write(file);
  write('machine.json', {root, ready: true});
  write('agent/token', token);
  const config = {freevideo: {root}};
  const endpoint = (args = {}) => write('agent/endpoint.json', {pid: 108, url: 'http://127.0.0.1:8190', started_at: 10, ...args});
  const f = {config, root, endpoint, write, entries, log: [], calls: [], starts: [], kills: [], checks: [], child: null,
    now: 0, signature: '108/1234,104/1231,101/1228', listening: false, pending: 0, running: 0, active: 0};
  const launch = () => {
    f.child = Object.assign(new EventEmitter(), {pid: 101, exitCode: null, signalCode: null});
    f.listening = true;
    endpoint();
    return f.child;
  };
  f.exit = () => { f.child.exitCode = 0; f.child.emit('exit', 0); f.listening = false; };
  f.service = createFreeVideoProcess({
    configRepo: {config}, logger: {warn: (...args) => f.log.push(args)}, now: () => f.now,
    sleep: async ms => { f.now += ms; await f.onSleep?.(); },
    fetchImpl: async (url, init) => {
      f.calls.push({url, init});
      if (f.networkError) throw f.networkError;
      if (!f.listening) throw new TypeError('network failure', {cause: {code: 'ECONNREFUSED'}});
      if (url.endsWith('/freevideo/launcher')) {
        assert.equal(init.headers.Authorization, undefined);
        return Response.json({protocol: 1, engine_root: f.wrongRoot ?? root, comfy_root: path.join(root, 'ComfyUI')});
      }
      assert.ok(url.endsWith('/freevideo/agent/v1'));
      assert.equal(init.headers.Authorization, 'Bearer ' + token);
      f.onStatus?.();
      return Response.json({api_version: 1, ready: true, kinds: {generate: 'video'},
        queue: {running: f.running, pending: f.pending, agent_active: f.active}});
    },
    spawnImpl: (...args) => { f.starts.push(args); return f.spawn ? f.spawn(launch) : launch(); },
    treeImpl: async (pid, {pid: worker, port}) => {
      f.checks.push({pid, worker, port});
      f.onTree?.();
      return f.signature;
    },
    killImpl: async (pid, options) => {
      f.kills.push({pid, options});
      if (f.refuseKill) return false;
      if (!f.noExit) f.exit();
      return true;
    },
    aliveImpl: () => f.listening, startTimeoutMs: 3000, stopTimeoutMs: 500, ...extra,
  });
  return f;
}

test('FreeVideo 管理使用安装自带的固定入口，并发请求只启动或停止一次', async t => {
  const f = fixture(t), {service, root} = f;
  assert.equal((await service.status()).state, 'offline');
  const a = service.start(), b = service.start();
  assert.equal(a, b);
  assert.equal((await service.status()).state, 'starting');
  await assert.rejects(service.stop(), {code: 'LOCKED'});
  const ready = await a;
  assert.equal(ready.state, 'ready');
  assert.ok(ready.owned && ready.ready && service.owned());
  assert.deepEqual(Object.keys(ready).sort(), ['busy', 'configured', 'message', 'owned', 'ready', 'state']);
  assert.ok(!JSON.stringify(ready).includes(root));
  assert.equal(f.starts.length, 1);
  const [exe, args, opts] = f.starts[0];
  assert.equal(exe, path.join(root, 'envs/unified/Scripts/python.exe'));
  assert.deepEqual(args, ['-B', '-X', 'utf8', path.join(root, '.freevideo/launch.py'), '--no-browser']);
  assert.deepEqual([opts.cwd, opts.shell, opts.windowsHide], [root, false, true]);
  assert.equal(opts.env.PYTHONPATH, undefined);
  assert.deepEqual(await service.start(), ready);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.checks, [{pid: 101, worker: 108, port: 8190}]);
  const stop = service.stop();
  assert.equal(stop, service.stop());
  assert.equal((await stop).state, 'offline');
  assert.equal(service.owned(), false);
  assert.equal(f.checks.length, 2);
  assert.deepEqual(f.kills, [{pid: 101, options: {force: true}}]);
});

test('已有外部服务可复用，退出后更新端口再启动，不继承旧 PID 的所有权', async t => {
  const f = fixture(t), {service} = f;
  f.endpoint({url: 'http://127.0.0.1:8193'});
  f.listening = true;
  f.active = 1;
  const before = await service.start();
  assert.ok(before.ready && before.busy && !before.owned && !service.owned());
  assert.equal(f.starts.length, 0);
  await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  f.listening = false;
  f.active = 0;
  assert.ok((await service.start()).owned);
  assert.deepEqual(f.checks[0], {pid: 101, worker: 108, port: 8190});
  f.exit();
  f.listening = true;
  assert.equal((await service.status()).owned, false);
  await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  assert.deepEqual(f.kills, []);
});

test('发现文件被改写、端口切换、进程创建时间或根目录改变均拒绝停止', async t => {
  const f = fixture(t), {service} = f;
  await service.start();
  for (const change of [{url: 'http://127.0.0.1:8192'}, {pid: 109}, {started_at: 11}]) {
    f.endpoint(change);
    assert.equal((await service.status()).owned, false);
    await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  }
  f.endpoint();
  const saved = f.signature;
  for (const replacement of [null, '108/2222,101/1228']) {
    f.signature = replacement;
    await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  }
  f.signature = saved;
  f.config.freevideo.root = path.join(f.root, 'ComfyUI');
  await assert.rejects(service.stop(), {code: 'CONFLICT'});
  f.config.freevideo.root = f.root;
  f.onStatus = () => f.endpoint({pid: 103});
  await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  assert.deepEqual(f.kills, []);
});

test('停止前核对实时任务，图像队列、Agent、断线或身份查询期间新提交的任务都有保护', async t => {
  const f = fixture(t), {service} = f;
  await service.start();
  for (const field of ['running', 'pending', 'active']) {
    f[field] = 1;
    assert.equal((await service.status()).state, 'busy');
    await assert.rejects(service.stop(), {code: 'INVALID_STATE'});
    f[field] = 0;
  }
  f.listening = false;
  await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  f.listening = true;
  f.onTree = () => { f.active = 1; };
  await assert.rejects(service.stop(), {code: 'INVALID_STATE'});
  assert.deepEqual(f.kills, []);
});

test('空目录、网络路径、伪安装、未完成安装及链接入口均不可执行', async t => {
  const f = fixture(t), {service, root} = f;
  for (const bad of ['', '.', '../video', '\\\\server\\share\\fake', '//share/app', '\\\\?\\C:\\app', root + '/..', root + '\0']) {
    f.config.freevideo.root = bad;
    assert.equal((await service.status()).state, bad ? 'error' : 'disabled');
    await assert.rejects(service.start(), {code: 'INVALID_ARGUMENT'});
  }
  f.config.freevideo.root = root;
  for (const machine of [{ready: false}, {root: path.join(root, 'ComfyUI'), ready: true}, {python: 'outside.exe', ready: true}]) {
    f.write('machine.json', machine);
    await assert.rejects(service.start(), {code: 'INVALID_ARGUMENT'});
  }
  f.write('machine.json', {ready: true});
  for (const file of f.entries) {
    fs.unlinkSync(path.join(root, file));
    await assert.rejects(service.start(), {code: 'INVALID_ARGUMENT'});
    f.write(file);
  }
  fs.renameSync(path.join(root, '.freevideo'), path.join(root, 'other'));
  fs.symlinkSync(path.join(root, 'other'), path.join(root, '.freevideo'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(service.start(), {code: 'INVALID_ARGUMENT'});
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.calls, []);
});

test('服务身份不匹配、超时或损坏端点不会泄漏密钥或重复启动', async t => {
  const f = fixture(t), {service} = f;
  f.listening = true;
  f.endpoint();
  f.wrongRoot = path.join(f.root, 'other');
  assert.equal((await service.status()).state, 'error');
  await assert.rejects(service.start(), {code: 'SERVICE_UNAVAILABLE'});
  assert.ok(f.calls.every(c => !c.init.headers.Authorization));
  f.networkError = new Error(f.root + token);
  await assert.rejects(service.start(), {code: 'SERVICE_UNAVAILABLE'});
  f.write('agent/endpoint.json', 'incomplete');
  await assert.rejects(service.start(), err => {
    const result = JSON.stringify(toIpcError(err));
    return !result.includes(token) && !result.includes(path.basename(f.root));
  });
  assert.ok(!JSON.stringify(f.log).includes(token));
  assert.deepEqual(f.starts, []);
});

test('启动器报错、Agent 首次写入不完整及启动时被外部实例抢先均可恢复', async t => {
  const f = fixture(t), {service} = f;
  f.spawn = launch => {
    const child = launch();
    f.listening = false;
    queueMicrotask(() => child.emit('error', new Error(f.root + token)));
    return child;
  };
  await assert.rejects(service.start(), {code: 'SERVICE_UNAVAILABLE'});
  assert.equal(service.owned(), false);
  f.spawn = launch => { const child = launch(); f.write('agent/endpoint.json', '{'); return child; };
  let count = 0;
  f.onSleep = () => { if (++count === 2) f.endpoint(); };
  assert.ok((await service.start()).owned);
  f.exit();
  f.spawn = launch => { const child = launch(); f.exit(); f.listening = true; return child; };
  assert.equal((await service.start()).owned, false);
  await assert.rejects(service.stop(), {code: 'NOT_OWNED'});
  assert.deepEqual(f.kills, []);
});

test('启动超时后保留活进程，恢复时重新核对，停止失败不会宣称成功', async t => {
  const f = fixture(t), {service} = f;
  f.spawn = launch => { const child = launch(); f.listening = false; return child; };
  await assert.rejects(service.start(), {code: 'TIMEOUT'});
  await assert.rejects(service.start(), {code: 'SERVICE_UNAVAILABLE'});
  assert.equal(f.starts.length, 1);
  f.listening = true;
  assert.equal((await service.status()).owned, true);
  f.refuseKill = true;
  await assert.rejects(service.stop(), {code: 'SERVICE_UNAVAILABLE'});
  f.refuseKill = false;
  f.noExit = true;
  await assert.rejects(service.stop(), {code: 'SERVICE_UNAVAILABLE'});
  assert.ok(service.owned());
});
