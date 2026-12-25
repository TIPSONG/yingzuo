'use strict';
// F02/E03/E06：编辑器会话。原 P0 主进程中的视图、工作副本、身份核对与串行操作逻辑，
// 以依赖注入方式拆出（计时器、fetch、Electron 对象均由 main.cjs 传入，便于测试）。
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const ImportPipeline = require('../../shared/import-pipeline.cjs');
function shortcutFor(input) {
  if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return null;
  if (!input.shift && !input.isComposing && (input.key === 'k' || input.key === 'K')) return 'search';
  if (input.key === 'Enter') return 'run';
  if (input.key === '=' || input.key === '+') return 'in';
  if (input.key === '-') return 'out';
  if (input.key === '0') return 'reset';
  return null;
}
function createEditorSession(env) {
const {electron:{WebContentsView, dialog, session}, Store, Bridge, paths, log, getWindow, serveResource, timers:{setTimeout, clearTimeout}, fetch, AbortSignal, templates, comfyUrlProvider, partition = 'persist:yingzuo-p0-comfy'} = env;
let window = null;
let comfyUrl = null;
const currentComfyUrl = () => { try { return comfyUrlProvider(); } catch { return null; } };
let workspace, startupError = null;
try { workspace = Store.readWorkspace(paths.workspace); }
catch (error) { startupError = error.message; workspace = Store.emptyWorkspace(); }
let comfyView, previewView, bounds, currentView = 'editor', loadedId = null, connected = false;
let overlay = false, compilingBackground = false, stoppingComfy = false;
let connecting = null, lastSnapshot = null, capabilities = null, autosaveQueued = false, quitting = false;
let editorGeneration = 0, editorCrashed = false, recoveryPending = false, pendingForeignGraph = null, foreignRecoveryPath = null;
let persistedWorkspace = JSON.stringify(workspace);
let commandTail = Promise.resolve();
const enqueue = operation => { const task = commandTail.then(operation); commandTail = task.catch(()=>{}); return task; };
const active = () => workspace.tabs.find(tab => tab.id === workspace.activeId);
const expectedName = (tab = active()) => tab ? `yingzuo-${tab.id}` : undefined;
const currentSnapshot = () => connected && loadedId === workspace.activeId ? lastSnapshot : null;
const state = () => ({tabs:workspace.tabs.map(({id,title,templateId,templateVersionId,mode,revision})=>({id,title,templateId,templateVersionId:templateVersionId??null,mode,revision})), activeId:workspace.activeId, connected, transportConnected:connected && (currentSnapshot()?.connected??capabilities?.connected??false), currentView, capabilities, recoveryPending, startupError, savedPath:paths.workspace, comfyUrl:currentComfyUrl()?.href ?? null});
const notify = data => { if (window && !window.isDestroyed()) window.webContents.send('yingzuo:p0-status', {...state(),snapshot:currentSnapshot(),...data}); };
// C01：统一图保存政策。内部文件只存凭据引用；载入时在内存中还原；导出时移除。
let graphPolicy=null;
const fallbackPolicy=require('../../shared/graph-storage-policy.cjs').createGraphStoragePolicy({credentials:null});
const secureDisk=g=>graphPolicy?graphPolicy.secureForStorage(g):g;
const resolveMem=g=>graphPolicy?graphPolicy.resolveInMemory(g).graph:g;
const exportCopy=g=>(graphPolicy??fallbackPolicy).stripForExport(g);
function setGraphPolicy(p){
  graphPolicy=p;
  // RV01：旧版本按脱敏前内存图记录哈希；有了政策后用凭据核实旧关系，核实成功才接受（原文件保留，下次保存改写索引）。
  if(startupError&&/草稿校验不一致/.test(startupError)){try{workspace=Store.readWorkspace(paths.workspace,{resolveGraph:resolveMem});startupError=null;}catch(error){startupError=error.message;}}
  for(const t of workspace.tabs)t.graph=resolveMem(t.graph);persistedWorkspace=JSON.stringify(workspace);
}
function persist() { if (startupError) throw new Error('旧工作区读取失败，已保留原文件。请先检查后再保存新草稿。'); Store.writeWorkspace(paths.workspace,workspace,{secureGraph:secureDisk});persistedWorkspace=JSON.stringify(workspace); }
function layout() {
  if (!window || !bounds) return;
  const rect = Store.validateBounds(bounds,window.getContentSize());
  const hasArea = rect.width > 0 && rect.height > 0;
  comfyView?.setBounds(rect); previewView?.setBounds(rect);
  comfyView?.setVisible(hasArea && !overlay && !compilingBackground && !stoppingComfy && currentView === 'editor' && (recoveryPending || connected && !!active() && active().mode !== 'parameters'));
  previewView?.setVisible(hasArea && !overlay && currentView === 'preview');
}
function disconnectEditor() {
  editorGeneration++; connected=false;loadedId=null;lastSnapshot=null;capabilities=null;layout();
}
function protectView(view, allowed, onFailure) {
  view.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  view.webContents.on('will-navigate',(event,url)=>{if(!allowed(event.url??url))event.preventDefault();});
  view.webContents.on('will-redirect',(event,url)=>{if(!allowed(event.url??url))event.preventDefault();});
  view.webContents.on('render-process-gone',onFailure);
}
function isComfyPage(url) { try { return new URL(url).origin === comfyUrl.origin; } catch {return false;} }
function configureDownloads(ses) {
  ses.on('will-download',(_event,item)=>{
    try {
      const folder = paths.exports; fs.mkdirSync(folder,{recursive:true});
      const filename = Store.safeName(path.basename(item.getFilename()));
      const target = path.join(folder,`${Date.now()}-${randomUUID()}-${filename}`);
      item.setSavePath(target);
      item.once('done',(_event,status)=>notify(status === 'completed' ? {message:`文件已保存：${target}`,download:{path:target,status}} : {error:`下载未完成：${status}`}));
    } catch (error) {
      item.cancel();
      notify({error:`下载无法保存：${error.message}`});
    }
  });
}
async function execute(source) {
  if (!comfyView || comfyView.webContents.isDestroyed() || !isComfyPage(comfyView.webContents.getURL())) throw new Error('ComfyUI 视图尚未连接。');
  const contents = comfyView.webContents;
  const generation = editorGeneration;
  let timer;
  let result;
  try {
    result = await Promise.race([contents.executeJavaScript(source), new Promise((_,reject)=>{timer=setTimeout(()=>{
      disconnectEditor();contents.forcefullyCrashRenderer();
      reject(new Error('编辑器响应超时；已停止该视图以避免迟到的修改。请重新连接。'));
    },30000);})]);
  } catch (error) {
    disconnectEditor();
    throw error;
  } finally {clearTimeout(timer);}
  if (generation !== editorGeneration || contents.isDestroyed()) throw new Error('编辑器连接已改变，已忽略过期结果。请重新连接。');
  if (!result?.ok) {const error=new Error(result?.error?.message || 'ComfyUI 桥接未返回有效结果。');error.code=result?.error?.code;error.needsSnapshot=result?.needsSnapshot;throw error;}
  return result;
}
function keepSnapshot(result, tab) {
  Store.setGraph(tab, result.graph);
  const viewport = Store.validViewport(result.viewport);
  if (viewport) tab.viewport = viewport;
  tab.workflowPath = result.workflow?.path;
  tab.documentId = result.workflow?.documentId;
  lastSnapshot = result;
}
async function recoverForeignGraph() {
  if (!recoveryPending) return;
  try {
    const archive=graph=>{
      const folder=paths.closed;fs.mkdirSync(folder,{recursive:true});
      const file=path.join(folder,`native-${Date.now()}-${randomUUID()}.json`);
      // Native workflow switches are internal recovery copies too. Refuse an
      // unsafe write while keeping pendingForeignGraph available for retry.
      fs.writeFileSync(file,JSON.stringify(secureDisk(graph),null,2),{flag:'wx'});
      foreignRecoveryPath=file;
    };
    // First make any earlier capture durable, even if the renderer has since
    // crashed. Then refresh a still-live canvas so edits made during a disk
    // failure are also backed up before any destructive reconnect.
    const earlier=pendingForeignGraph;
    if(earlier){archive(earlier);pendingForeignGraph=null;}
    if(!editorCrashed) {
      const foreign=await execute(Bridge.snapshotSource());
      pendingForeignGraph=structuredClone(Store.validateGraph(foreign.graph));
      if(!earlier || JSON.stringify(earlier)!==JSON.stringify(pendingForeignGraph))archive(pendingForeignGraph);
      pendingForeignGraph=null;
    }
    if(!foreignRecoveryPath)throw new Error('编辑器已退出，无法取得恢复快照');
    recoveryPending=false;disconnectEditor();
    return foreignRecoveryPath;
  } catch (error) {
    throw new Error(`恢复副本尚未保存：${error.message}。已暂停重新连接与退出，避免覆盖该图；请修复保存位置后重试，也可在原生画布中手动导出。`);
  }
}
async function capture(tab = active()) {
  if(recoveryPending){await recoverForeignGraph();return null;}
  if (!tab || !connected || loadedId !== tab.id) return null;
  let snapshot;
  try { snapshot = await execute(Bridge.snapshotSource({expectedName:expectedName(tab)})); }
  catch(error) {
    if(error.code==='WORKFLOW_CHANGED') {
      // An unarchived native graph must survive failed disk writes. Keep its
      // snapshot in memory and prohibit reload/exit until the archive is durable.
      recoveryPending=true;foreignRecoveryPath=null;
      try {
        const file=await recoverForeignGraph();
        error.message=`ComfyUI 内部切换的图已另存为 ${file}，未覆盖桌面标签。请重新连接。`;
      } catch (recoveryError) { error.message=recoveryError.message; }
      finally { disconnectEditor(); }
      notify({error:error.message});
    }
    throw error;
  }
  keepSnapshot(snapshot,tab);
  return snapshot;
}
async function saveCurrent() { await capture(); persist(); return {state:state(),snapshot:currentSnapshot()}; }
function stopComfy(stopService) {
  return enqueue(async () => {
    if (!connected && !recoveryPending) return stopService();
    // Keep native edits out of the interval between saving the graph and stopping the process.
    stoppingComfy = true;
    try {
      layout();
      await saveCurrent();
      const result = await stopService();
      disconnectEditor();
      notify({message: 'ComfyUI 已停止，工作流草稿已保存。'});
      return result;
    } finally {
      stoppingComfy = false;
      layout();
    }
  });
}
async function connect() {
  if(recoveryPending)await recoverForeignGraph();
  if (connected) return {state:state(),snapshot:currentSnapshot()};
  if (connecting) return connecting;
  const before = structuredClone(workspace);
  connecting = (async()=>{
    comfyUrl = comfyUrlProvider();
    const response = await fetch(new URL('system_stats',comfyUrl),{signal:AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error(`ComfyUI 状态检查失败：HTTP ${response.status}`);
    const stats = await response.json();
    if (!stats.system || !Array.isArray(stats.devices)) throw new Error('该端口未返回 ComfyUI 状态。');
    if (!comfyView) {
      const ses = session.fromPartition('persist:yingzuo-p0-comfy');
      ses.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
      ses.setPermissionCheckHandler(()=>false);
      configureDownloads(ses);
      comfyView = new WebContentsView({webPreferences:{session:ses,nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,backgroundThrottling:false,...(env.acceptance ? {disableDialogs:true,disableBlinkFeatures:'FileSystemAccessLocal',offscreen:true} : {})}});
      window.contentView.addChildView(comfyView); comfyView.setVisible(false);
      protectView(comfyView,isComfyPage,()=>{editorCrashed=true;disconnectEditor();notify({error:'编辑器进程已退出，已保存的草稿保留。请重新连接。'});});
      // E10：原生视图获得焦点时快捷键不经过工作台页面，这里统一拦截。
      // Ctrl+Enter 交给映作队列（避免 ComfyUI 自己绕过队列提交）；Ctrl +/-/0 调整界面缩放。
      comfyView.webContents.on('before-input-event',(event,input)=>{
        const r=shortcutFor(input); if(!r)return;
        event.preventDefault();
        if(r==='run'||r==='search'){if(!input.isAutoRepeat&&!input.isComposing&&!overlay)notify({shortcut:r});return;}
        const wc=comfyView.webContents; const z=r==='reset'?1:Math.min(2,Math.max(0.5,Math.round((wc.getZoomFactor()+(r==='in'?0.1:-0.1))*10)/10));
        wc.setZoomFactor(z); notify({message:`编辑器缩放 ${Math.round(z*100)}%`});
      });
      comfyView.webContents.on('did-start-navigation',(event,_url,isInPlace,isMainFrame)=>{
        if ((event.isMainFrame??isMainFrame) && !(event.isSameDocument??isInPlace)) {disconnectEditor();notify({message:'编辑器页面正在重新载入，请等待连接完成。'});}
      });
    }
    if(bounds)comfyView.setBounds(Store.validateBounds(bounds,window.getContentSize()));
    comfyView.setVisible(true);
    await comfyView.webContents.loadURL(comfyUrl.href);
    editorCrashed=false;
    let readinessError;
    for (let attempt=0;attempt<60;attempt++) {
      try { capabilities = await execute(Bridge.getCapabilitiesSource()); readinessError=null; break; }
      catch (error) { readinessError=error;if(error.code!=='NOT_READY')break;await new Promise(resolve=>setTimeout(resolve,500)); }
    }
    if (readinessError) throw readinessError;
    connected = true; loadedId = null;
    if (active()) {await loadTab(active());persist();}
    layout(); notify({message:'真实 ComfyUI 已连接。'});
    return {state:state(),snapshot:currentSnapshot()};
  })();
  try { return await connecting; }
  catch (error) { workspace=before;disconnectEditor();throw new Error(`连接未完成：${error.message}。P0 不自动启动服务，可使用现有启动脚本。`); }
  finally { connecting=null; }
}
async function loadTab(tab) {
  loadedId=null;lastSnapshot=null;
  if (!tab) {layout();return;}
  const result = await execute(Bridge.loadGraphSource({graph:tab.graph,name:`yingzuo-${tab.id}`,workflowPath:tab.workflowPath,documentId:tab.documentId,viewport:tab.viewport??undefined}));
  if (tab.mode === 'app') {
    try {await execute(Bridge.setModeSource('app',expectedName(tab)));}
    catch (error) {
      if (error.code !== 'APP_NOT_CONFIGURED') throw error;
      await execute(Bridge.setModeSource('graph',expectedName(tab)));
      tab.mode='parameters';
    }
  } else await execute(Bridge.setModeSource('graph',expectedName(tab)));
  keepSnapshot(result,tab);loadedId=tab.id;
  layout();
}
// Save the old draft before changing selection or membership. If a new native
// graph was touched, rollback the host workspace and require an explicit reconnect.
async function changeWorkspace(change, showEditor=false) {
  await capture();persist();
  const before=structuredClone(workspace), previousSnapshot=lastSnapshot, previousLoadedId=loadedId, previousView=currentView;
  let changedEditor=false;
  try {
    await change();
    if(showEditor)currentView='editor';
    if(workspace.activeId!==before.activeId) {
      lastSnapshot=null;loadedId=null;
      if(connected){changedEditor=true;await loadTab(active());}
    }
    persist();layout();
  } catch(error) {
    workspace=before;currentView=previousView;
    if(changedEditor)disconnectEditor();
    else if(connected){lastSnapshot=previousSnapshot;loadedId=previousLoadedId;}
    layout();throw error;
  }
  return {state:state(),snapshot:currentSnapshot()};
}
async function activate(id) {
  const target = workspace.tabs.find(tab=>tab.id===id);
  if (!target) throw new Error('找不到该工作副本。');
  if (workspace.activeId === id) {
    const snapshot = await capture(), previousView = currentView;
    currentView='editor';layout();
    if (previousView !== currentView) notify({});
    return {state:state(),snapshot};
  }
  const result=await changeWorkspace(()=>{workspace.activeId=id;},true);
  notify({message:`已切换：${target.title}`});
  return result;
}
async function newTab(title,graph,templateId=null,templateVersionId=null) {
  graph=resolveMem(graph);
  return changeWorkspace(()=>{workspace.activeId=Store.addTab(workspace,title,graph,templateId,templateVersionId).id;},true);
}
function secureApiForStorage(prompt) {
  // API inputs already carry their field names. Reuse the same node policy
  // without guessing widget positions or leaving an unprotected import archive.
  const nodes=Object.entries(prompt).map(([id,node])=>({id,type:node.class_type,widgets_values:node.inputs}));
  const safe=(graphPolicy??fallbackPolicy).secureWithValues({nodes});
  const out=structuredClone(prompt);
  for(const node of safe.graph.nodes)out[node.id].inputs=node.widgets_values;
  return require('../../shared/secret-fields.cjs').redactValues(out,safe.values);
}
// E05：统一导入。UI 图直接成为新标签；API 图先保存原文件，再在新空白标签中用官方 loadApiJson 重建。
async function importText(text,name){
  const info=ImportPipeline.analyze(text,{name});
  if(info.format==='ui')return {...await newTab(info.name,Store.validateGraph(info.graph)),importInfo:{format:'ui',nodeCount:info.nodeCount,notes:info.notes}};
  info.apiPrompt=resolveMem(info.apiPrompt);
  const archived=secureApiForStorage(info.apiPrompt);
  const folder=path.join(paths.root,'imports');fs.mkdirSync(folder,{recursive:true});
  const original=path.join(folder,`${Date.now()}-${randomUUID()}-${Store.safeName(info.name)}.api.json`);
  fs.writeFileSync(original,JSON.stringify(archived,null,2),{flag:'wx'});
  if(!connected){
    const message=`这是 API 格式工作流，需要连接 ComfyUI 才能用官方转换重建可视图。原文件已保存：${original}`;
    if(!env.acceptance)throw new Error(message);
    try { await connect(); } catch(error) { throw new Error(`${message}。连接失败：${error.message}`); }
  }
  await newTab(`${info.name}（API 转换）`,{last_node_id:0,last_link_id:0,nodes:[],links:[],groups:[],config:{},extra:{},version:0.4});
  const tab=active();
  let converted;
  try{converted=await execute(Bridge.convertApiSource({expectedName:expectedName(tab),prompt:info.apiPrompt}));}
  catch(error){throw new Error(`API 转换失败：${error.message}。已保留空白标签和原文件 ${original}，没有伪造连线。`);}
  keepSnapshot(converted,tab);persist();
  const check=ImportPipeline.compareConversion(info.apiPrompt,converted.nodes);
  return {state:state(),snapshot:currentSnapshot(),importInfo:{format:'api',original,nodeCount:info.nodeCount,complete:check.complete,missingTypes:check.missingTypes,notes:info.notes},message:check.complete?`已用官方转换重建 ${check.total} 个节点；原文件：${original}`:`已转换，但以下节点类型未能重建：${check.missingTypes.join('、')}。原文件：${original}`};
}
const commands = {
  boot: async()=>({state:state(),templates:templates().map(t=>({id:t.id,name:t.name,available:fs.existsSync(t.path)}))}),
  connect,
  openTemplate: async id=>{
    const template=templates().find(t=>t.id===id);
    if (!template) throw new Error('未知模板。');
    const existing=workspace.tabs.find(t=>t.templateId===id);
    if (existing) return activate(existing.id);
    const graph=JSON.parse(fs.readFileSync(template.path,'utf8').replace(/^\uFEFF/,''));
    return newTab(template.name,Store.validateGraph(graph),id);
  },
  activateTab: activate,
  duplicateTab: async()=>{await capture();const tab=active();if(!tab)throw new Error('请先打开工作流。');return newTab(`${tab.title} · 副本`,structuredClone(tab.graph),tab.templateId??null,tab.templateVersionId??null);}, /* C06：独立副本保留同一固定模板版本的表单绑定，不用最新版代替 */
  closeTab: async id=>{
    const index=workspace.tabs.findIndex(t=>t.id===id);if(index<0)return {state:state(),snapshot:currentSnapshot()};
    return changeWorkspace(()=>{
      // Keep the latest copy on disk before removing its tab. Failed loads or
      // workspace writes restore membership and selection, leaving this backup.
      const archive=paths.closed;fs.mkdirSync(archive,{recursive:true});
      const closing=workspace.tabs[index];fs.writeFileSync(path.join(archive,`${id}.json`),JSON.stringify(secureDisk(closing.graph),null,2));fs.writeFileSync(path.join(archive,`${id}.meta.json`),JSON.stringify({title:closing.title,templateId:closing.templateId??null,templateVersionId:closing.templateVersionId??null,closedAt:new Date().toISOString()}));/* S08：归档记录标题与模板版本；参考关系按原标签编号保留在 reference-relations.json */
      workspace.tabs.splice(index,1);
      if(workspace.activeId===id)workspace.activeId=workspace.tabs[Math.min(index,workspace.tabs.length-1)]?.id||null;
    });
  },
  importWorkflow: async()=>{
    const result=await dialog.showOpenDialog(window,{title:'导入 ComfyUI 工作流',properties:['openFile'],filters:[{name:'ComfyUI 工作流',extensions:['json']}]});
    if(result.canceled||!result.filePaths?.length)return {cancelled:true};
    const file=result.filePaths[0];if(fs.statSync(file).size>Store.MAX_GRAPH_BYTES)throw new Error('工作流文件过大。');
    return importText(fs.readFileSync(file,'utf8'),path.basename(file));
  },
  importText: async(text,name)=>importText(text,typeof name==='string'?name:'粘贴的工作流'),
  newBlank: async()=>newTab('空白节点画布',{last_node_id:0,last_link_id:0,nodes:[],links:[],groups:[],config:{},extra:{},version:0.4}),
  snapshot: async()=>({state:state(),snapshot:await capture()}),
  applyParameters: async (updates,tabId,expectedRevision)=>{
    if(tabId!==workspace.activeId)throw new Error('该参数来自另一个标签，请重新读取当前表单。');
    if(expectedRevision!==undefined&&expectedRevision!==active()?.revision)throw new Error('该标签已被修改（版本不一致），已拒绝写入，请刷新表单后重试。');
    if(!connected||!active()||loadedId!==workspace.activeId)throw new Error('请先重新连接并打开该工作副本。');
    if(!Array.isArray(updates)||updates.length>100)throw new Error('一次最多修改 100 个参数。');
    let result;
    try {result=await execute(Bridge.applyParametersSource({updates,expectedName:expectedName()}));}
    catch(error){if(error.needsSnapshot||error.code==='WORKFLOW_CHANGED'){await capture();persist();}throw error;}
    keepSnapshot(result,active());persist();
    return {state:state(),snapshot:result};
  },
  setMode: async mode=>{
    if(!['graph','parameters','app'].includes(mode)||!active())throw new Error('请先打开工作流。');
    await capture();
    if(connected)await execute(Bridge.setModeSource(mode==='parameters'?'graph':mode,expectedName()));
    active().mode=mode;currentView='editor';persist();layout();
    return {state:state(),snapshot:currentSnapshot()};
  },
  save: saveCurrent,
  exportWorkflow: async()=>{
    await capture();const tab=active();if(!tab)throw new Error('请先打开工作流。');
    const folder=paths.exports;fs.mkdirSync(folder,{recursive:true});
    const result=await dialog.showSaveDialog(window,{title:'导出工作流副本',defaultPath:path.join(folder,`${Store.safeName(tab.title)}.json`),filters:[{name:'ComfyUI 工作流',extensions:['json']}]});
    if(result.canceled||!result.filePath)return {cancelled:true};
    const ex=exportCopy(tab.graph);fs.writeFileSync(result.filePath,JSON.stringify(ex.graph,null,2),'utf8');
    const unsure=ex.uncertain??[];
    return {state:state(),path:result.filePath,refill:ex.refill,uncertain:unsure,message:`工作流已保存：${result.filePath}${ex.refill.length?`（${ex.refill.length} 个敏感字段已移除，导入后需重新填写）`:''}${unsure.length?`。注意：${unsure.length} 个节点的敏感字段位置无法确认（${unsure.map(u=>`${u.type}.${u.field}`).join('、')}），未自动清除，请分享前手工检查`:''}`};
  },
  showPreview: async()=>{
    await capture();persist();currentView='preview';
    if(!previewView){
      const ses=session.fromPartition('persist:yingzuo-alpha-preview');
      if(!ses.protocol.isProtocolHandled('yingzuo'))ses.protocol.handle('yingzuo',serveResource);
      ses.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));ses.setPermissionCheckHandler(()=>false);
      previewView=new WebContentsView({webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true,webSecurity:true,session:ses}});
      window.contentView.addChildView(previewView);
      const view=previewView;
      const discard=()=>{if(previewView===view){window.contentView.removeChildView(view);previewView=null;currentView='editor';layout();}};
      protectView(view,url=>url.startsWith('yingzuo://app/'),()=>{discard();view.webContents.close();notify({error:'A 测预览进程已退出，可重新打开预览。'});});
      try {await view.webContents.loadURL('yingzuo://app/index.html');}
      catch(error){discard();view.webContents.close();throw error;}
    }
    layout();return {state:state()};
  },
  renameTab: async (id,title)=>{
    const tab=workspace.tabs.find(t=>t.id===id);if(!tab)throw new Error('找不到该工作副本。');
    if(typeof title!=='string'||!title.trim())throw new Error('名称不能为空。');
    await capture();tab.title=Store.safeName(title);persist();notify({});
    return {state:state(),snapshot:currentSnapshot()};
  },
  // 后台编译借用原生画布，但工作台的活动标签、预览和落盘选择始终属于用户。
  compileTab: async tabId=>{
    const id=tabId??workspace.activeId;const tab=workspace.tabs.find(t=>t.id===id);
    if(!tab)throw new Error('请先打开工作流。');
    if(!connected)throw new Error('ComfyUI 编辑器未连接，无法编译。');
    const previous = active();
    const background = previous?.id !== id;
    if (background) {
      await capture();
      persist();
      compilingBackground = true;
      layout();
    }
    let compiled;
    try{
      if (background) {
        try { await loadTab(tab); }
        catch (error) { disconnectEditor(); throw error; }
      }
      await capture(tab);
      const result=await execute(Bridge.compileSource({expectedName:expectedName(tab)}));
      if(!result?.ok)throw Object.assign(new Error(result?.error?.message??result?.message??'编译失败。'),{code:result?.error?.code??result?.code});
      compiled = {tabId:id,title:tab.title,templateId:tab.templateId??null,templateVersionId:tab.templateVersionId??null,revision:tab.revision??0,uiGraph:result.workflow,apiPrompt:result.prompt};
    } finally {
      if (background) {
        try {
          if (connected) {
            // 先核对借用画布的身份，意外的 ComfyUI 内部切图仍走正常的恢复路径。
            await capture(tab);
            if (!connected) throw new Error('ComfyUI 编辑器已断开，无法恢复原画布。');
            await loadTab(previous);
            persist();
          }
        } catch (error) {
          disconnectEditor();
          throw error;
        } finally {
          compilingBackground = false;
          layout();
          if (!connected) notify({error:'后台编译后无法确认原画布，草稿已保留。请重新连接 ComfyUI。'});
        }
      }
    }
    if (!connected || loadedId !== workspace.activeId) throw new Error('ComfyUI 编辑器连接已改变，请重新连接后再提交。');
    return compiled;
  },
  // T01：从模板仓库打开（模板 ID 与工作副本 ID 分离；已打开同一模板时切换过去）。
  // S07：标签固定模板版本；打开同一模板的其他版本时另开标签，旧图不会配上新表单。
  openGraph: async (title,graph,templateId,versionId=null)=>{
    const existing=templateId?workspace.tabs.find(t=>t.templateId===templateId&&(!versionId||(t.templateVersionId??null)===versionId)):null;
    if(existing)return activate(existing.id);
    const result = await newTab(title,Store.validateGraph(graph),templateId??null,versionId);
    notify({});
    return result;
  },
  /** S08：从关闭归档或图包打开为新标签（不与已打开的同模板标签合并）。 */
  reopenArchived: async (title,graph,templateId=null,versionId=null)=>newTab(title,Store.validateGraph(graph),templateId,versionId),
  /** S07：标签内容另存为模板新版本后，改为固定到该版本。 */
  setTemplateVersion: async (tabId,templateId,versionId)=>{const tab=workspace.tabs.find(t=>t.id===tabId);if(!tab)return null;tab.templateId=templateId;tab.templateVersionId=versionId;persist();notify({});return {state:state()};},
  /** T02：读取指定标签当前图（先从编辑器抓取最新快照）。 */
  tabGraph: async tabId=>{await capture();const tab=workspace.tabs.find(t=>t.id===(tabId??workspace.activeId));if(!tab)throw new Error('请先打开工作流。');return {tabId:tab.id,title:tab.title,templateId:tab.templateId??null,templateVersionId:tab.templateVersionId??null,graph:structuredClone(tab.graph)};},
  /** T07：用修复后的图替换标签内容（版本号校验；当前标签会重新载入编辑器）。 */
  replaceGraph: async (tabId,graph,expectedRevision)=>{
    await capture();
    const tab=workspace.tabs.find(t=>t.id===tabId);if(!tab)throw new Error('找不到该工作副本。');
    if(expectedRevision!==undefined&&expectedRevision!==(tab.revision??0))throw new Error('该标签已被修改（版本不一致），已拒绝写入，请重新检查。');
    const before=structuredClone(tab.graph),beforeRev=tab.revision;
    Store.setGraph(tab,structuredClone(graph));
    let changedEditor=false;
    try{persist();if(tab.id===workspace.activeId&&connected){changedEditor=true;lastSnapshot=null;loadedId=null;await loadTab(tab);}layout();}
    catch(error){tab.graph=before;tab.revision=beforeRev;if(changedEditor)disconnectEditor();try{persist();}catch{}layout();throw error;}
    notify({});return {state:state(),revision:tab.revision};
  },
  showEditor: async()=>{currentView='editor';layout();return {state:state(),snapshot:currentSnapshot()};},
};
return {
  commands,
  state, notify, enqueue, capture, saveCurrent, persist, layout, active, currentSnapshot, connect, disconnectEditor, stopComfy,
  attachWindow(w) { window = w; },
  setGraphPolicy, exportCopy, secureDisk,
  acceptanceView: () => env.acceptance ? comfyView : null,
  graphPolicy: () => graphPolicy,
  setBounds(value) { bounds = Store.validateBounds(value, window.getContentSize()); layout(); },
  get workspace() { return workspace; },
  get startupError() { return startupError; },
  get connected() { return connected; },
  get autosaveQueued() { return autosaveQueued; }, set autosaveQueued(v) { autosaveQueued = v; },
  get quitting() { return quitting; }, set quitting(v) { quitting = v; },
  get persistedWorkspace() { return persistedWorkspace; },
  get lastSnapshot() { return lastSnapshot; },
  closeViews() { comfyView?.webContents.close(); previewView?.webContents.close(); },
  /** 弹窗遮罩期间隐藏原生视图（E10），避免盖住按钮。 */
  setOverlay(value) { overlay = !!value; layout(); },
};
}
module.exports = {shortcutFor, createEditorSession};
