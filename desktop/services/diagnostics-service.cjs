'use strict';
const {createGraphStoragePolicy, assertSafeExport} = require('../../shared/graph-storage-policy.cjs');
// T05–T07：实时诊断清单、替代建议、单字段修复与撤销。
// 清单来源：ComfyUI object_info（节点类型与所属插件模块）、/models/<目录>（模型文件）、LM Studio /v1/models。
// 每个来源单独记录采集时间；离线时使用上次缓存并标注“缓存”。替代建议沿用 compatibility.js 的保守规则。
const fs = require('node:fs');
const path = require('node:path');
const {AppError, CODES} = require('../core/errors.cjs');
const {writeJsonAtomic} = require('../core/fs-atomic.cjs');
const {comfyEnvironment} = require('./comfy-environment.cjs');
const Compat = require('../../compatibility.js');

const FOLDER_ROLE = {diffusion_models: 'diffusion', unet: 'diffusion', unet_gguf: 'diffusion', text_encoders: 'encoder', clip: 'encoder', clip_gguf: 'encoder', vae: 'vae', loras: 'lora', checkpoints: 'checkpoint'};
const ext = name => (String(name).split('.').pop() || '').toLowerCase();

function catalogEnvironment(comfyUrl, comfyRoot, lmUrl) {
  return {...comfyEnvironment(comfyUrl, comfyRoot), lmUrl: String(lmUrl ?? '').replace(/\/+$/, '')};
}
async function collectCatalog({client, fetchImpl, lmUrl, cacheFile, environment = catalogEnvironment(client.base, '', lmUrl), assertCurrent = () => {}, now = () => new Date().toISOString()}) {
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch { /* 没有缓存 */ }
  const sameComfy = cache?.environment?.comfyUrl === environment.comfyUrl && cache.environment.comfyRoot === environment.comfyRoot;
  const sameLm = cache?.environment?.lmUrl === environment.lmUrl;
  function unavailable(source, error, sameEnvironment) {
    const collectedAt = sameEnvironment ? cache.sources?.[source]?.collectedAt ?? null : null;
    return {ok: false, error: error.message, cached: !!collectedAt, collectedAt};
  }
  const sources = {};
  const out = {nodeTypes: [], plugins: [], models: []};
  // 1. object_info
  try {
    const info = await client.objectInfo();
    out.nodeTypes = Object.keys(info);
    const plugins = new Map();
    for (const [type, def] of Object.entries(info)) { const mod = String(def.python_module ?? 'nodes'); const name = mod.startsWith('custom_nodes.') ? mod.slice(13).split('.')[0] : mod.startsWith('comfy_extras') || mod === 'nodes' || mod.startsWith('comfy_api') ? '(内置)' : mod; if (!plugins.has(name)) plugins.set(name, []); plugins.get(name).push(type); }
    out.plugins = [...plugins].map(([name, types]) => ({name, nodeCount: types.length, version: null}));
    sources.objectInfo = {ok: true, collectedAt: now(), count: out.nodeTypes.length};
  } catch (e) {
    sources.objectInfo = unavailable('objectInfo', e, sameComfy);
    if (sources.objectInfo.cached) { out.nodeTypes = cache.nodeTypes ?? []; out.plugins = cache.plugins ?? []; }
  }
  // 2. 模型目录
  try {
    const folders = await client.models();
    const models = new Map();
    for (const folder of folders.filter(f => Object.hasOwn(FOLDER_ROLE, f))) {
      const role = FOLDER_ROLE[folder];
      for (const name of await client.models(folder)) {
        const key = role + '/' + name;
        if (!models.has(key)) models.set(key, {id: `${folder}/${name}`, value: name, role, format: ext(name), folder, evidence: `ComfyUI /models/${folder} 实时清单`});
      }
    }
    out.models.push(...models.values());
    sources.models = {ok: true, collectedAt: now(), count: models.size};
  } catch (e) {
    sources.models = unavailable('models', e, sameComfy);
    if (sources.models.cached) out.models.push(...(cache.models ?? []).filter(m => m.role !== 'language').map(m => ({...m, evidence: 'ComfyUI /models 缓存清单'})));
  }
  // 3. LM Studio
  try {
    const r = await fetchImpl(new URL('models', lmUrl.endsWith('/') ? lmUrl : `${lmUrl}/`), {signal: AbortSignal.timeout(5000)});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const list = (await r.json()).data ?? [];
    const lm = list.filter(m => !/embed/i.test(m.id)).map(m => ({id: `lmstudio:${m.id}`, value: m.id, role: 'language', format: 'gguf', folder: 'LM Studio', evidence: 'LM Studio /v1/models 实时清单'}));
    out.models.push(...lm);
    sources.lmstudio = {ok: true, collectedAt: now(), count: lm.length};
  } catch (e) {
    sources.lmstudio = unavailable('lmstudio', e, sameLm);
    if (sources.lmstudio.cached) out.models.push(...(cache.models ?? []).filter(m => m.role === 'language').map(m => ({...m, evidence: 'LM Studio /v1/models 缓存清单'})));
  }
  const catalog = {...out, environment, sources, checkedAt: now(), runtimeChecked: Object.values(sources).some(s => s.ok)};
  assertCurrent();
  if (catalog.runtimeChecked) writeJsonAtomic(cacheFile, catalog);
  return catalog;
}

function createDiagnosticsService({editor, client, fetchImpl, configRepo, layout, dialog, getWindow}) {
  const cacheFile = path.join(layout.root, 'diagnostics-cache.json');
  const undo = new Map(); // tabId → [{before, revisionAfter, change}]
  let lastCatalog = null, pending = null;
  const currentEnvironment = () => catalogEnvironment(configRepo.config.comfy?.url, configRepo.config.comfy?.root, configRepo.config.lmstudio.url);
  const keyOf = environment => JSON.stringify(environment);
  function assertEnvironment(key) {
    if (keyOf(currentEnvironment()) !== key) throw new AppError(CODES.CONFLICT, '诊断环境已切换，请重新诊断后再修复。');
  }
  // Keep graph and revision in the same editor turn. Network catalog collection
  // may finish after the user has edited the tab again.
  const tabGraph = tabId => editor.enqueue(async () => {
    const t = await editor.commands.tabGraph(tabId);
    return {...t, revision: editor.workspace?.tabs?.find(x => x.id === t.tabId)?.revision ?? null};
  });
  async function catalog(refresh = false) {
    const environment = currentEnvironment(), key = keyOf(environment);
    if (pending?.key === key) return pending.result;
    if (!refresh && lastCatalog && keyOf(lastCatalog.environment) === key && !pending) return lastCatalog;
    const request = {key};
    pending = request;
    try {
      request.result = collectCatalog({client: client(), fetchImpl, lmUrl: environment.lmUrl, cacheFile, environment, assertCurrent() {
        assertEnvironment(key);
        if (pending !== request) throw new AppError(CODES.CONFLICT, '诊断环境已切换，请重新采集清单。');
      }});
      const collected = await request.result;
      assertEnvironment(key);
      if (pending === request) lastCatalog = collected;
      return collected;
    } finally { if (pending === request) pending = null; }
  }
  async function analyse(tabId, refresh) {
    const [t, cat] = [await tabGraph(tabId), await catalog(refresh)];
    const result = Compat.analyse(t.graph, cat);
    return {tabId: t.tabId, revision: t.revision, ...result, catalog: {sources: cat.sources, checkedAt: cat.checkedAt, nodeTypes: cat.nodeTypes.length, models: cat.models.length, plugins: cat.plugins}};
  }
  const methods = {
    'templates.diagnose': (tabId, {refresh = false} = {}) => analyse(tabId, refresh),
    'templates.catalog': async ({refresh = false} = {}) => { const c = await catalog(refresh); return {sources: c.sources, checkedAt: c.checkedAt, plugins: c.plugins, models: c.models}; },
    /** T07：应用单个候选（单字段），记录撤销信息并自动复查。 */
    'templates.applyFix': async (tabId, issueKey, candidateId, expectedRevision) => {
      const t = await tabGraph(tabId);
      if (expectedRevision !== undefined && expectedRevision !== t.revision) throw new AppError(CODES.CONFLICT, '标签版本不一致，请重新诊断后再修复。');
      const cat = await catalog();
      let plan, next;
      try { plan = Compat.plan(t.graph, cat, issueKey, candidateId); next = Compat.patch(t.graph, plan.path, plan.before, plan.after); }
      catch (e) { throw new AppError(CODES.CONFLICT, e.message); }
      const r = await editor.enqueue(() => {
        assertEnvironment(keyOf(cat.environment));
        return editor.commands.replaceGraph(t.tabId, next, t.revision);
      });
      const prior = undo.get(t.tabId) ?? [];
      // A user edit between fixes is a history boundary: undoing through it
      // would restore an older whole graph and discard that edit.
      const stack = prior.at(-1)?.revisionAfter === t.revision ? prior : [];
      stack.push({before: t.graph, revisionBefore: t.revision, revisionAfter: r.revision, change: plan}); undo.set(t.tabId, stack.slice(-20));
      return {applied: plan, recheck: await analyse(t.tabId, false), canUndo: true};
    },
    'templates.undoFix': async tabId => {
      const id = tabId ?? editor.workspace?.activeId;
      const stack = undo.get(id) ?? [];
      const last = stack.at(-1);
      if (!last) throw new AppError(CODES.NOT_FOUND, '没有可撤销的修复。');
      let restored;
      try { restored = await editor.enqueue(() => editor.commands.replaceGraph(id, last.before, last.revisionAfter)); }
      catch (e) { throw new AppError(CODES.CONFLICT, `修复后标签又被修改过，不能直接撤销：${e.message}`); }
      stack.pop();
      if (stack.length) {
        if (stack.at(-1).revisionAfter === last.revisionBefore) stack.at(-1).revisionAfter = restored.revision;
        else stack.length = 0;
      }
      return {undone: last.change, recheck: await analyse(id, false), canUndo: stack.length > 0};
    },
    'templates.exportFixed': async tabId => {
      const t = await tabGraph(tabId);
      const r = await dialog.showSaveDialog(getWindow(), {title: '导出修复副本', defaultPath: `${t.title}-修复.json`, filters: [{name: 'ComfyUI 工作流', extensions: ['json']}]});
      if (r.canceled || !r.filePath) return {cancelled: true};
      const ex = assertSafeExport(editor?.exportCopy ? editor.exportCopy(t.graph) : createGraphStoragePolicy().stripForExport(t.graph));
      fs.writeFileSync(r.filePath, JSON.stringify(ex.graph, null, 2));
      return {path: r.filePath, refill: ex.refill};
    },
  };
  return {methods, collectCatalog: catalog};
}
module.exports = {createDiagnosticsService, collectCatalog};
