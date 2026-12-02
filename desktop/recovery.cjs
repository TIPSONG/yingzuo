'use strict';
// C04：独立的应用数据恢复模式。应用数据恢复失败、恢复标记损坏或仍有未完成 journal 时，entry 加载本模块而不是 main.cjs：
// 只读取恢复记录、显示错误、提供“继续恢复 / 回退 / 退出 / 打开日志目录”；不打开或迁移业务数据库、不组装普通写服务、
// 不自动保存、不恢复下载或更新任务。用户选择后写同一个恢复标记并重启，由下次启动在打开数据库之前执行。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const appBackup = require('./maintenance/app-backup.cjs');

function relaunchOptions(app, {platform, env, execPath, argv}) {
  if (!app.isPackaged || platform !== 'win32') return;
  // The NSIS portable target extracts to $PLUGINSDIR\app and deletes it when this process exits.
  // An installed app launched by a portable process may inherit the same environment variables.
  const payload = path.dirname(execPath), pluginDir = path.dirname(payload);
  if (path.basename(payload).toLowerCase() !== 'app' || !/^ns[a-z0-9]+\.tmp$/i.test(path.basename(pluginDir))) return;
  const temp = path.dirname(pluginDir);
  if (![env.TMP, env.TEMP, os.tmpdir()].some(dir => dir && path.relative(dir, temp) === '')) return;
  const wrapper = env.PORTABLE_EXECUTABLE_FILE, wrapperDir = env.PORTABLE_EXECUTABLE_DIR;
  if (!env.PORTABLE_EXECUTABLE_APP_FILENAME && !wrapper && !wrapperDir) return;
  if (env.PORTABLE_EXECUTABLE_APP_FILENAME !== require('../package.json').name ||
      !wrapper || !path.isAbsolute(wrapper) || path.extname(wrapper).toLowerCase() !== '.exe' ||
      !wrapperDir || !path.isAbsolute(wrapperDir) || path.relative(wrapperDir, path.dirname(wrapper)) !== '' ||
      !fs.statSync(wrapper, {throwIfNoEntry: false})?.isFile()) {
    throw new Error('找不到启动当前映作的便携版程序，请恢复原来的 EXE 后重试。');
  }
  const relative = path.relative(pluginDir, wrapper);
  if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('便携版重启目标位于即将清理的临时目录。');
  }
  return {execPath: wrapper, args: argv.slice(1)};
}

function readJournal(layout, id) {
  if (!id) return null;
  try { const j = JSON.parse(fs.readFileSync(path.join(layout.migrations, 'app-restore', `${id}.json`), 'utf8')); return {id: j.id, status: j.status, lastError: j.lastError ?? null, items: j.items.map(i => ({id: i.id, type: i.type, steps: i.steps}))}; } catch { return null; }
}
/** 纯处理函数（便于测试）：不触碰数据库。 */
function createRecoveryHandlers({layout, result, app, shell, runtime = process}) {
  return {
    state: () => ({status: result?.status ?? 'failed', error: result?.error ?? null, dir: result?.dir ?? null, journal: readJournal(layout, result?.journalId ?? appBackup.appRecoveryState(layout)?.journalId), pending: appBackup.appRecoveryState(layout), logs: layout.logs ?? layout.root}),
    choose: action => {
      const options = relaunchOptions(app, runtime);
      const r = appBackup.chooseAppRecovery(layout, action);
      if (options) app.relaunch(options);
      else app.relaunch();
      app.exit(0);
      return r;
    },
    quit: () => { app.exit(0); return {quit: true}; },
    openLogs: () => shell.openPath(layout.logs ?? layout.root),
  };
}
const OPS = new Set(['state', 'choose', 'quit', 'openLogs']);
function startRecovery({layout, result}) {
  const {app, BrowserWindow, ipcMain, shell} = require('electron');
  const h = createRecoveryHandlers({layout, result, app, shell});
  ipcMain.handle('yz-recovery', async (_e, {op, arg} = {}) => { if (!OPS.has(op)) throw new Error('未知操作'); return h[op](arg); });
  const open = () => {
    const w = new BrowserWindow({width: 720, height: 560, title: '映作 — 应用数据恢复', webPreferences: {preload: path.join(__dirname, 'recovery-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false}});
    w.loadFile(path.join(__dirname, 'recovery.html'));
  };
  app.whenReady().then(open);
  app.on('window-all-closed', () => app.exit(0));
  return h;
}
module.exports = {createRecoveryHandlers, startRecovery, readJournal};
