'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {safeName} = require('../workspace-store.cjs');
const {checkLocalUrl} = require('../repositories/config-repo.cjs');

function acceptancePaths(app, env = process.env) {
  const home = path.resolve(env.YINGZUO_WEBUI_HOME || (app.isPackaged
    ? path.join(app.getPath('appData'), 'Yingzuo-WebUI')
    : path.join(__dirname, '..', '..', '.local', 'webui')));
  return {home, profile: path.join(home, 'browser-profile'), data: path.join(home, 'data'), invite: path.join(home, 'Open-WebUI.html')};
}

function prepareAcceptance(app) {
  const paths = acceptancePaths(app);
  fs.mkdirSync(paths.profile, {recursive: true, mode: 0o700});
  app.setPath('userData', paths.profile);
  app.setPath('sessionData', paths.profile);
  return paths;
}

function writeInvite(file, url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !/^#[a-zA-Z0-9_-]+$/.test(parsed.hash) || parsed.pathname !== '/login') throw new Error('无效的本机配对链接');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>映作 WebUI</title><a href="${parsed.href}">打开映作验收工作台</a><script>location.replace(document.querySelector("a").href)</script>`, {mode: 0o600});
  fs.renameSync(tmp, file);
}

function configureAcceptance(configRepo, env = process.env) {
  if (!env.YINGZUO_WEBUI_COMFY_URL) return;
  const url = env.YINGZUO_WEBUI_COMFY_URL;
  const issue = checkLocalUrl(url, {pathname: '/'});
  if (issue) throw new Error(`验收 ComfyUI 地址无效：${issue}`);
  // 启动参数仅应用于验收实例。
  configRepo.config.comfy.url = url;
}

async function startAcceptanceHost({editor, api, paths, getView, importReference}) {
  const {startAcceptanceWeb} = require('./acceptance-web.cjs');
  const {createAcceptanceCanvas} = require('./acceptance-canvas.cjs');
  const canvas = createAcceptanceCanvas({editor, getView});
  const server = await startAcceptanceWeb({
    importReference,
    invokeApi: message => api.dispatch(message),
    invokeEditor: (method, args) => editor.enqueue(async () => {
      try {
        let result;
        if (method === 'exportJson') {
          await editor.capture();
          const tab = editor.active();
          if (!tab) throw new Error('请先打开工作流。');
          result = {...editor.exportCopy(tab.graph), fileName: safeName(tab.title) + '.json'};
        } else if (method === 'canvasPreview') result = await canvas.preview(args[0]);
        else if (method === 'canvasInput') { await canvas.input(args[0]); result = {}; }
        else result = await editor.commands[method](...args);
        return {ok: true, ...result};
      } catch (error) { return {ok: false, error: error.message, state: editor.state(), snapshot: editor.currentSnapshot()}; }
    }),
  });
  function publish(url) { writeInvite(paths.invite, url); console.log(`映作 WebUI：${server.origin}/  配对入口：${paths.invite}`); }
  try { publish(server.url); } catch (error) { await server.close(); throw error; }
  return {
    pair: () => publish(server.issueLink()),
    async close() { await server.close(); fs.rmSync(paths.invite, {force: true}); },
  };
}

module.exports = {acceptancePaths, prepareAcceptance, configureAcceptance, startAcceptanceHost};
