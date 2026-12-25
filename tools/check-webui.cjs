'use strict';
// Runs the real Electron host and Chrome in separate, temporary profiles. With --generate
// the caller supplies a running test ComfyUI; only a small built-in image workflow is submitted.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');
const {pathToFileURL} = require('node:url');
const puppeteer = require('puppeteer-core');
const {chrome} = require('../tests/browser-helpers.cjs');

async function check() {
  if (!chrome) throw new Error('设置 CHROME_PATH 指向本机 Chrome。');
  const generate = process.argv.includes('--generate');
  if (generate && !process.env.YINGZUO_WEBUI_COMFY_URL) throw new Error('--generate 需要显式设置 YINGZUO_WEBUI_COMFY_URL 指向验收用 ComfyUI。');
  const root = path.join(__dirname, '..');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'yingzuo-webui-check-'));
  const invite = path.join(home, 'Open-WebUI.html');
  const liveData = path.join(home, 'desktop-sentinel');
  const env = {...process.env, YINGZUO_WEBUI_HOME: home, YINGZUO_DATA_ROOT: liveData};
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = env.YINGZUO_WEBUI_EXE || require('electron');
  const args = env.YINGZUO_WEBUI_EXE ? ['--webui'] : ['.', '--webui'];
  const launch = (extra = []) => spawn(executable, [...args, ...extra], {env, cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']});
  if (generate && env.YINGZUO_WEBUI_TEST_OUTPUT) {
    await fs.mkdir(path.join(home, 'data'));
    await fs.writeFile(path.join(home, 'data', 'config.json'), JSON.stringify({version: 1, comfy: {outputDir: env.YINGZUO_WEBUI_TEST_OUTPUT}}));
  }
  const host = launch();
  let errors = '', browser, stopped = false, ready = false, failure;
  host.stderr.on('data', chunk => { errors = (errors + chunk).slice(-3500); });
  const exited = new Promise((resolve, reject) => { host.on('error', reject); host.on('exit', code => { stopped = true; resolve(code); }); });
  try {
    for (let step = 0; ; step++) {
      if (stopped || step >= 300) throw new Error(`验收宿主未能启动（exit=${host.exitCode}）。${errors}`);
      if (await fs.access(invite).then(() => true, () => false)) break;
      await sleep(100);
    }
    ready = true;
    browser = await puppeteer.launch({executablePath: chrome, headless: true, args: ['--disable-gpu', '--no-sandbox']});
    const page = await browser.newPage();
    page.setDefaultTimeout(45000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.setViewport({width:1500, height:980});
    await page.goto(pathToFileURL(invite).href);
    await page.waitForSelector('#nav');
    // These reads use the same adapters as the visible pages, without fixture data.
    await page.click('#nav [data-page="video"]');
    await page.waitForSelector('#clip-list .clip-empty', {visible: true});
    await page.waitForSelector('#clip-service .badge', {visible: true});
    assert.deepEqual(await page.evaluate(async () => {
      const api = window.yingzuo;
      const result = await api.video.status();
      return [result.ok, result.data?.configured, result.data?.autoStart,
        await api.supports('video.start'), await api.supports('video.stop'),
        document.querySelector('#clip-run').disabled, document.querySelector('#clip-plan').disabled];
    }), [true, false, false, false, false, true, true]);
    for (const name of ['settings', 'queue', 'assets', 'create']) await page.click(`#nav [data-page="${name}"]`);
    const workflow = {version: 0.4, last_node_id: 0, last_link_id: 0, nodes: [], links: [], groups: [], config: {}, extra: {}};
    const jsonFile = path.join(home, 'WebUI 验收.json');
    await fs.writeFile(jsonFile, JSON.stringify(workflow));
    await page.click('#new-tab');
    await page.click('#start-file');
    const input = await page.waitForSelector('input[type=file][accept*="json"]', {visible:true});
    await input.uploadFile(jsonFile);
    await page.click('button[data-import]');
    await page.waitForFunction(() => document.querySelector('#tabs')?.textContent.includes('WebUI 验收'));
    await page.click('#save');
    await page.waitForFunction(() => !document.querySelector('#save').disabled);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#tabs')?.textContent.includes('WebUI 验收'));
    const result = await page.evaluate(async () => {
      const settings = await window.yingzuo.settings.get();
      const queue = await window.yingzuo.tasks.list();
      const library = await window.yingzuo.assets.list();
      return [settings.ok, queue.ok, library.ok, queue.data.tasks.length];
    });
    assert.deepEqual(result, [true, true, true, 0]);
    console.log('PASS 独立 Electron 和 Chrome：配对、切页、真实图库和队列、工作流保存与刷新恢复');
    if (generate) {
      try { await checkGeneration(page, env.YINGZUO_WEBUI_TEST_OUTPUT); }
      catch (error) {
        const status = await page.evaluate(() => ['#status', '#web-canvas-status', '#queue-state', '#queue-list', '#toast'].map(id => document.querySelector(id)?.textContent?.trim().slice(0, 250)).filter(Boolean));
        throw new Error(error.message + ' · ' + status.join(' · '));
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.equal(await fs.access(liveData).then(() => true, () => false), false);
  } catch (error) { failure = error; }
  finally {
    await browser?.close();
    if (!stopped && ready) {
      const stopper = launch(['--webui-stop']); stopper.stderr.resume();
      const timer = setTimeout(() => host.kill(), 8000); timer.unref();
      try { if (await exited !== 0) failure ??= new Error('验收实例退出超时或异常。'); }
      finally { clearTimeout(timer); if (stopper.exitCode === null) stopper.kill(); }
    } else if (!stopped) { host.kill(); await exited; }
    await fs.rm(home, {recursive: true, force: true, maxRetries: 5, retryDelay: 150});
  }
  if (failure) throw failure;
}

async function checkGeneration(page, outputDir) {
  const node = {size:[270,140], flags:{}, mode:0, properties:{}};
  const graph = {
    version:0.4, last_node_id:2, last_link_id:1, groups:[], config:{}, extra:{},
    nodes:[
      {...node,id:1,type:'EmptyImage',order:0,pos:[40,100],inputs:[],outputs:[{name:'IMAGE',type:'IMAGE',links:[1]}],widgets_values:[64,64,1,0x267b86]},
      {...node,id:2,type:'SaveImage',order:1,pos:[450,100],inputs:[{name:'images',type:'IMAGE',link:1}],outputs:[],widgets_values:['WebUI-acceptance']},
    ],
    links:[[1,1,0,2,0,'IMAGE']],
  };
  await page.click('#nav [data-page="create"]');
  await page.click('#connect');
  await page.waitForFunction(() => document.querySelector('#connection').textContent.includes('已连接'), {timeout: 70000});
  await page.click('#new-tab');
  await page.$eval('#start textarea', (el, value) => { el.value = value; el.dispatchEvent(new Event('input', {bubbles:true})); }, JSON.stringify(graph));
  await page.click('#paste-import');
  await page.waitForFunction(() => document.querySelectorAll('#tabs [role=tab]').length === 2 && !document.querySelector('#save').disabled);
  console.log('PASS 真实 ComfyUI 已连接并导入工作流');
  await page.click('[data-mode="graph"]');
  await page.waitForFunction(() => !!document.querySelector('.web-canvas-stage img')?.naturalWidth);
  const before = await page.$eval('.web-canvas-stage img', image => image.src);
  const image = await page.$('.web-canvas-stage img');
  await image.hover(); await page.mouse.wheel({deltaY: -160});
  await page.waitForFunction(previous => document.querySelector('.web-canvas-stage img')?.src !== previous, {}, before);
  await page.waitForSelector('#run-task:enabled', {visible:true});
  const [submitted] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === '/api/call' && res.request().postData()?.includes('"method":"tasks.run"')),
    page.click('#run-task'),
  ]);
  const submission = await submitted.json();
  assert.ok(submission.ok, JSON.stringify(submission.error));
  await page.click('#nav [data-page="queue"]');
  await page.waitForFunction(() => document.querySelector('#queue-list')?.textContent.includes('已完成'));
  const outputs = await page.evaluate(async () => (await window.yingzuo.tasks.list()).data.tasks[0].outputs);
  const imageFile = outputs.find(output => /^WebUI-acceptance[\w-]*\.png$/i.test(output.filename));
  assert.ok(imageFile);
  if (outputDir) {
    const file = path.resolve(outputDir, imageFile.subfolder || '.', imageFile.filename);
    const relative = path.relative(path.resolve(outputDir), file);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    const {data, info} = await require('sharp')(file).removeAlpha().raw().toBuffer({resolveWithObject:true});
    assert.deepEqual([info.width, info.height, ...data.subarray(0, 3)], [64, 64, 0x26, 0x7b, 0x86]);
    await page.click('#nav [data-page="assets"]');
    await page.waitForFunction(async () => (await window.yingzuo.assets.list()).data.items.some(item => item.task_id || item.taskId));
  }
  console.log('PASS 真实 ComfyUI：导入、画布截图与缩放、串行出图' + (outputDir ? '、PNG 尺寸和像素、图库关联' : ''));
  await page.click('#nav [data-page="create"]');
  await page.click('#new-tab');
  const apiGraph = {
    1:{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0x267b86}},
    2:{class_type:'PreviewImage',inputs:{images:['1',0]}},
  };
  await page.$eval('#paste', (el, text) => { el.value = text; }, JSON.stringify(apiGraph));
  await page.click('#paste-import');
  await page.waitForFunction(() => document.querySelectorAll('#tabs [role=tab]').length === 3 && !document.querySelector('#save').disabled);
  await page.click('[data-mode="parameters"]');
  await page.waitForSelector('#fields [data-field]', {visible:true});
  const preview = await page.evaluate(async () => {
    const boot = await window.yingzuoDesktop.boot();
    return window.yingzuo.tasks.preview(boot.state.activeId);
  });
  assert.ok(preview.ok, JSON.stringify(preview.error));
  assert.equal(preview.data.nodeCount, 2);
  console.log('PASS API JSON 转换后切换表单并编译双节点工作流');
}

check().catch(error => { console.error(error.message); process.exitCode = 1; });
