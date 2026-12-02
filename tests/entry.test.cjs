'use strict';
// R21：第二个实例在加载 main.cjs（迁移、写工作区）之前退出。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
function load(lock) {
  const calls = []; const app = {isPackaged: false, setPath: (k, v) => calls.push(['setPath', k, v]), requestSingleInstanceLock: () => { calls.push(['lock']); return lock; }, quit: () => calls.push(['quit'])};
  const orig = Module._load;
  Module._load = function (req, parent, ...rest) {
    if (req === 'electron') return {app, protocol: {registerSchemesAsPrivileged: () => calls.push(['scheme'])}};
    if (req === './main.cjs') { calls.push(['main']); return {}; }
    return orig.call(this, req, parent, ...rest);
  };
  try { delete require.cache[require.resolve('../desktop/entry.cjs')]; require('../desktop/entry.cjs'); } finally { Module._load = orig; }
  return calls.map(c => c[0]);
}
test('第一实例：先设 userData、取锁、登记协议，再加载主进程', () => assert.deepEqual(load(true), ['setPath', 'lock', 'scheme', 'main']));
test('第二实例：取锁失败直接退出，不加载主进程', () => assert.deepEqual(load(false), ['setPath', 'lock', 'quit']));

/* C04：恢复失败时进入独立恢复模式，不加载 main.cjs */
test('C04：应用数据恢复失败→加载恢复模式而不是主进程；成功→主进程', async () => {
  const fs = require('node:fs'), os = require('node:os');
  for (const [res, expect] of [[{status: 'failed', recovery: true, error: 'x'}, 'recovery'], [{status: 'restored'}, 'main'], [null, 'recovery']]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-entry-')); fs.writeFileSync(path.join(root, 'pending-app-restore.json'), '{}');
    const calls = []; const app = {isPackaged: false, setPath() {}, requestSingleInstanceLock: () => true, quit() {}};
    const orig = Module._load;
    Module._load = function (req, parent, ...rest) {
      if (req === 'electron') return {app, protocol: {registerSchemesAsPrivileged: () => calls.push('scheme')}};
      if (req === './main.cjs') { calls.push('main'); return {}; }
      if (req === './recovery.cjs') return {startRecovery: () => calls.push('recovery')};
      if (req === './repositories/data-root.cjs') return {resolveDataRoot: () => ({root}), ensureLayout: r => ({root: r}), describeLayout: r => ({root: r})};
      if (req === './maintenance/app-backup.cjs') return {applyPendingAppRestore: async () => { if (!res) throw new Error('标记损坏'); return res; }};
      return orig.call(this, req, parent, ...rest);
    };
    try { delete require.cache[require.resolve('../desktop/entry.cjs')]; require('../desktop/entry.cjs'); await new Promise(r => setTimeout(r, 20)); } finally { Module._load = orig; }
    assert.deepEqual(calls, ['scheme', expect]);
  }
});
test('C04：恢复模式处理函数只读恢复记录，不创建数据库；选择后重启', () => {
  const fs = require('node:fs'), os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-rec-'));
  const layout = {root, migrations: path.join(root, 'migrations'), logs: path.join(root, 'logs'), database: path.join(root, 'app.db')};
  fs.writeFileSync(path.join(root, 'pending-app-restore.json'), JSON.stringify({dir: '/b', action: null, journalId: 'rs-1', error: 'swap 失败'}));
  const calls = []; const app = {relaunch: () => calls.push('relaunch'), exit: c => calls.push(`exit${c}`)};
  const {createRecoveryHandlers} = require('../desktop/recovery.cjs');
  const h = createRecoveryHandlers({layout, result: {status: 'failed', error: 'swap 失败', journalId: 'rs-1'}, app, shell: {openPath: async () => ''}});
  assert.equal(h.state().error, 'swap 失败');
  h.choose('rollback');
  assert.deepEqual(calls, ['relaunch', 'exit0']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'pending-app-restore.json'), 'utf8')).action, 'rollback');
  assert.ok(!fs.existsSync(layout.database), '恢复模式不打开/创建数据库');
  fs.writeFileSync(path.join(root, 'pending-app-restore.json'), '{broken');
  assert.throws(() => h.choose('bogus'));
  h.choose('rollback'); // 标记损坏且无 journal：取消登记
  assert.ok(!fs.existsSync(path.join(root, 'pending-app-restore.json')));
});

test('恢复模式只向当前 Windows 便携外壳重启，保留参数和指定的用户目录', t => {
  const fs = require('node:fs'), os = require('node:os');
  const {createRecoveryHandlers} = require('../desktop/recovery.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yz-relaunch-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const wrapperDir = path.join(root, '便携 软件');
  const wrapper = path.join(wrapperDir, '自定义名称.exe');
  const temp = path.join(root, 'TEMP');
  const payload = path.join(temp, 'nsA123.tmp', 'app');
  const execPath = path.join(payload, '映作.exe');
  const args = ['--user-data-dir=' + path.join(root, '用户 配置'), '--disable-gpu'];
  for (const dir of [wrapperDir, payload]) fs.mkdirSync(dir, {recursive: true});
  for (const exe of [wrapper, execPath]) fs.writeFileSync(exe, '');
  const marker = path.join(root, 'pending-app-restore.json');
  const env = {TEMP: temp, PORTABLE_EXECUTABLE_DIR: wrapperDir, PORTABLE_EXECUTABLE_FILE: wrapper, PORTABLE_EXECUTABLE_APP_FILENAME: 'yingzuo'};
  const runtime = {platform: 'win32', execPath, argv: [execPath, ...args], env};
  const calls = [];
  function choose(action, context = runtime, isPackaged = true) {
    calls.length = 0;
    fs.writeFileSync(marker, JSON.stringify({action: null, journalId: 'rs-example'}));
    const app = {isPackaged, relaunch: (...options) => calls.push(options), exit: code => calls.push(code)};
    return createRecoveryHandlers({layout: {root}, app, runtime: context}).choose(action);
  }
  for (const action of ['resume', 'rollback']) {
    choose(action);
    assert.deepEqual(calls, [[{execPath: wrapper, args}], 0]);
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).action, action);
  }
  for (const [context, isPackaged] of [
    [runtime, false],
    [{...runtime, platform: 'linux'}, true],
    [{...runtime, execPath: path.join(root, 'Programs', '映作', '映作.exe')}, true],
    [{...runtime, env: {}}, true],
  ]) {
    choose('resume', context, isPackaged);
    assert.deepEqual(calls, [[], 0], '普通启动应使用 Electron 原来的重启方式');
  }
  for (const changes of [
    {PORTABLE_EXECUTABLE_FILE: 'relative.exe'},
    {PORTABLE_EXECUTABLE_FILE: path.join(wrapperDir, 'missing.exe')},
    {PORTABLE_EXECUTABLE_DIR: root},
    {PORTABLE_EXECUTABLE_APP_FILENAME: 'another-product'},
    {PORTABLE_EXECUTABLE_FILE: execPath, PORTABLE_EXECUTABLE_DIR: payload},
  ]) {
    assert.throws(() => choose('resume', {...runtime, env: {...env, ...changes}}), /便携版/);
    assert.deepEqual(calls, [], '无效目标不能触发重启或退出');
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).action, null);
  }
});
