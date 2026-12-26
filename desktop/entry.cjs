'use strict';
// 应用入口：`--yz-smoke=<结果文件>` 时只做打包自检（B03，不触碰用户数据），否则启动正式主进程。
// R21：单实例锁先于数据迁移和业务初始化；第二个实例不写工作区、不启动恢复，只通知已有窗口后退出。
const path = require('node:path');
const {smokeTarget, runSmoke} = require('./smoke.cjs');
const target = smokeTarget(process.argv);
if (target) {
  const {app} = require('electron');
  const fs = require('node:fs');
  const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'yz-smoke-profile-'));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  const finish = code => {
    try { fs.rmSync(profile, {recursive: true, force: true}); } catch { /* Chromium may hold profile files until exit on Windows. */ }
    app.exit(code);
  };
  app.whenReady().then(() => runSmoke(target, {app, safeStorage: require('electron').safeStorage})).then(ok => finish(ok ? 0 : 1), () => finish(1));
} else {
  const {app, protocol} = require('electron');
  const webui = process.argv.includes('--webui');
  const stop = webui && process.argv.includes('--webui-stop');
  // 与 main.cjs 一致的开发期 userData（锁按 userData 计算）
  if (webui) {
    try {
      const {invite} = require('./services/acceptance-host.cjs').prepareAcceptance(app);
      if (!stop) console.log(`映作 WebUI 配对入口：${invite}`);
    } catch (error) { console.error(error.message); app.exit(1); return; }
  } else if (!app.isPackaged) app.setPath('userData', path.join(path.resolve(__dirname, '..'), '.local', 'electron-profile'));
  if (!app.requestSingleInstanceLock({webuiAction: stop ? 'stop' : 'pair'}) || stop) { app.quit(); return; }
  // Electron requires scheme privileges before ready, including during an asynchronous backup restore.
  protocol.registerSchemesAsPrivileged([{scheme: 'yingzuo', privileges: {standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true}}]);
  if (webui) {
    try { require('./main.cjs'); } catch (error) { console.error(error.message); app.exit(1); }
  }
  else {
    // R13：已登记的应用数据恢复在打开数据库之前执行（没有登记时同步继续）
    // RV05：恢复前不调用 ensureLayout（不重建受恢复目录）；恢复成功后 main.cjs 再创建布局
    const {resolveDataRoot} = require('./repositories/data-root.cjs');
    const {hasPending, runStartupRestore} = require('./startup-restore.cjs');
    let root = null;
    try { root = resolveDataRoot({isPackaged: !!app.isPackaged, exePath: app.isPackaged ? process.execPath : null, userData: app.isPackaged ? app.getPath('userData') : null, devRoot: path.resolve(__dirname, '..')}).root; }
    catch { /* 数据根本身不可用：由 main.cjs 正常报告 */ }
    // C04：先决定 normal / recovery。恢复失败、标记损坏或未完成时进入独立恢复模式，不加载 main（不打开/迁移数据库、不组装写服务）
    if (!root || !hasPending(root)) require('./main.cjs');
    else runStartupRestore(root).then(({mode, layout, result}) => { globalThis.__yzAppRestore = result; if (mode === 'recovery') require('./recovery.cjs').startRecovery({layout, result}); else require('./main.cjs'); });
  }
}
