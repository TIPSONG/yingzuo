'use strict';
// Exercise the production main process with its own developer profile and data.
// Windows dialogs are operated by HWND and process ID; this test sends no global input.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');
const repo = path.resolve(__dirname, '..');

async function until(check, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error('Timed out: ' + label);
}

function childExit(executable, args, options, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {stdio: 'inherit', windowsHide: true, ...options});
    const timer = setTimeout(() => { child.kill(); reject(new Error('Timed out: ' + path.basename(executable))); }, timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(path.basename(executable) + ' exited with ' + code));
    });
  });
}

async function checkDesktopLauncher(appRoot, test, env) {
  const {ensureLayout} = require('../desktop/repositories/data-root.cjs');
  const {createAppBackup, scheduleAppRestore} = require('../desktop/maintenance/app-backup.cjs');
  const layout = ensureLayout(path.join(test, 'launcher data'));
  const draft = path.join(layout.drafts, '样例.json');
  fs.writeFileSync(draft, '"backed up"');
  const backup = await createAppBackup({layout});
  fs.writeFileSync(draft, '"changed"');
  await scheduleAppRestore(layout, backup.dir);

  fs.copyFileSync(path.join(repo, 'Start-Desktop.cmd'), path.join(appRoot, 'Start-Desktop.cmd'));
  const report = path.join(test, 'launcher init.json');
  // Start-Desktop detaches Electron. On Windows -Wait includes the launcher's descendants.
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const run = "$p = Start-Process -FilePath $env:ComSpec -ArgumentList '/d /c Start-Desktop.cmd' -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode";
  await childExit(powershell, ['-NoProfile', '-NonInteractive', '-Command', run], {
    cwd: appRoot,
    env: {...env, YINGZUO_DATA_ROOT: layout.root, YZ_INIT_CHECK: report, YZ_INIT_EXPECT_DATA_ROOT: layout.root},
  }, 60000);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).ok, true);
  assert.equal(fs.readFileSync(draft, 'utf8'), '"backed up"', 'desktop launcher must restore before opening the database');
  assert(!fs.existsSync(path.join(layout.root, 'pending-app-restore.json')));
  console.log('PASS Windows desktop launcher restored the registered backup');
}

async function launch() {
  if (process.platform !== 'win32') throw new Error('Requires Windows.');
  const temp = fs.realpathSync.native(process.env.RUNNER_TEMP || os.tmpdir());
  const test = fs.mkdtempSync(path.join(temp, 'yingzuo-shell-'));
  const appRoot = path.join(test, 'app');
  const launcherRoot = path.join(test, '映作 app');
  try {
    // The developer entry derives its singleton profile from its source directory.
    // Keep even that profile separate from a normal desktop checkout.
    fs.mkdirSync(appRoot);
    for (const name of ['desktop', 'shared', 'assets']) fs.cpSync(path.join(repo, name), path.join(appRoot, name), {recursive: true});
    for (const name of fs.readdirSync(repo)) {
      if (name === 'package.json' || name.endsWith('.js')) fs.copyFileSync(path.join(repo, name), path.join(appRoot, name));
    }
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(appRoot, 'node_modules'), 'junction');
    const entry = fs.realpathSync.native(path.join(appRoot, 'desktop', 'entry.cjs'));
    const env = {...process.env, YZ_SHELL_TEST_ROOT: test, YZ_SHELL_TEST_ENTRY: entry, YINGZUO_DATA_ROOT: path.join(test, 'data')};
    delete env.ELECTRON_RUN_AS_NODE;
    await childExit(require('electron'), [__filename], {env}, 150000);
    const checks = JSON.parse(fs.readFileSync(path.join(test, 'result.json'), 'utf8'));
    assert.deepEqual(checks, ['dialog-cancel', 'dialog-select', 'hide', 'show', 'quit']);
    console.log('Windows shell checks passed: ' + checks.join(', '));
    // Exercise the actual command launched from a Unicode path with a space.
    fs.symlinkSync(appRoot, launcherRoot, 'junction');
    await checkDesktopLauncher(launcherRoot, test, env);
  } finally {
    // Remove the junction itself before any recursive cleanup.
    if (fs.existsSync(launcherRoot)) fs.unlinkSync(launcherRoot);
    const modules = path.join(appRoot, 'node_modules');
    if (fs.existsSync(modules)) fs.unlinkSync(modules);
    fs.rmSync(test, {recursive: true, force: true, maxRetries: 6, retryDelay: 200});
  }
}

async function exercise() {
  const {app, BrowserWindow, Tray, dialog} = require('electron');
  const test = process.env.YZ_SHELL_TEST_ROOT;
  const results = [], answers = [];
  let tray, menu;
  const assignMenu = Tray.prototype.setContextMenu;
  Tray.prototype.setContextMenu = function (next) {
    const result = assignMenu.call(this, next);
    tray = this; menu = next;
    return result;
  };
  const showDialog = dialog.showOpenDialog;
  dialog.showOpenDialog = async function (...args) {
    const answer = await showDialog.apply(this, args);
    answers.push(answer);
    return answer;
  };
  require(fs.realpathSync.native(process.env.YZ_SHELL_TEST_ENTRY));
  await app.whenReady();
  const win = await until(() => BrowserWindow.getAllWindows().find(w => w.isVisible() && !w.webContents.isLoading() && w.webContents.getURL().startsWith('yingzuo://')), 'visible workbench');
  const ui = source => win.webContents.executeJavaScript(source);
  const click = selector => ui('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const hwnd = win.getNativeWindowHandle().readBigUInt64LE().toString();
  const fixture = path.join(test, '选择测试.txt');
  fs.writeFileSync(fixture, 'Yingzuo shell acceptance');
  await click('#nav [data-page="settings"]');
  const pick = '[data-pick="comfy.python"]', value = 'document.querySelector(\'[data-key="comfy.python"]\')?.value';
  await until(() => ui('!!document.querySelector(' + JSON.stringify(pick) + ')'), 'settings file button');
  const original = await ui(value);
  for (const action of ['cancel', 'select']) {
    const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const operate = childExit(ps, ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'windows-shell-dialog.ps1'), '-AppProcess', String(process.pid), '-OwnerWindow', hwnd,
      '-Action', action, '-Fixture', fixture], {}, 42000);
    await Promise.all([operate, click(pick)]);
    const answer = await until(() => answers.shift(), 'native dialog result');
    if (action === 'cancel') { assert.equal(answer.canceled, true); assert.equal(await ui(value), original); }
    else {
      assert.equal(answer.canceled, false); assert.equal(answer.filePaths.length, 1);
      const selected = answer.filePaths[0];
      assert.equal(fs.realpathSync.native(selected), fs.realpathSync.native(fixture));
      await until(async () => await ui(value) === selected, 'selected path in settings');
      assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.YINGZUO_DATA_ROOT, 'config.json'), 'utf8')).comfy.python, selected);
    }
    results.push('dialog-' + action);
    console.log('PASS native file dialog ' + action);
  }
  assert(tray && !tray.isDestroyed(), 'production native tray exists');
  const entry = label => { const item = menu.items.find(i => i.label === label); assert(item && item.enabled, label); return item; };
  await click('#win-close');
  await until(() => !win.isVisible(), 'close to tray');
  assert(!win.isDestroyed()); results.push('hide');
  entry('显示映作').click();
  await until(() => win.isVisible(), 'tray show action');
  results.push('show');
  await click('#win-close');
  await until(() => !win.isVisible(), 'second close to tray');
  app.once('will-quit', () => {
    assert(win.isDestroyed() && tray.isDestroyed(), 'native window and tray destroyed before exit');
    fs.writeFileSync(path.join(test, 'result.json'), JSON.stringify([...results, 'quit']));
  });
  entry('退出映作').click();
}

(process.versions.electron ? exercise() : launch()).catch(error => {
  console.error(error);
  if (process.versions.electron) require('electron').app.exit(1);
  else process.exitCode = 1;
});
