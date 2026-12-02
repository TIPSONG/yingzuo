'use strict';
// Exercise the distributed NSIS wrapper, including repeated extraction into the same Windows TEMP.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {spawn, execFileSync} = require('node:child_process');
const {setTimeout: sleep} = require('node:timers/promises');

async function until(read, message, seconds = 90) {
  const limit = Date.now() + seconds * 1000;
  do {
    const value = read();
    if (value) return value;
    await sleep(150);
  } while (Date.now() < limit);
  throw new Error(message);
}

async function unusedLoopbackPort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

function findPayload(dir) {
  if (fs.existsSync(path.join(dir, 'resources', 'app.asar'))) return dir;
  for (const item of fs.readdirSync(dir, {withFileTypes: true})) {
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    const found = findPayload(path.join(dir, item.name));
    if (found) return found;
  }
}

async function check(portable) {
  assert.equal(process.platform, 'win32', 'This check requires Windows.');
  assert.ok(portable && fs.statSync(portable).isFile(), 'Pass the portable release executable.');
  const root = path.resolve(process.env.LOCALAPPDATA || os.tmpdir(), 'Yingzuo-QA');
  fs.mkdirSync(root, {recursive: true});
  const scope = fs.mkdtempSync(path.join(root, 'portable-webui-'));
  const temp = path.join(scope, 'temp'), home = path.join(scope, 'webui'), data = path.join(home, 'data');
  const copied = path.join(scope, '映作 便携', path.basename(portable));
  const invite = path.join(home, 'Open-WebUI.html');
  const children = [];
  try {
    for (const dir of [temp, data, path.dirname(copied)]) fs.mkdirSync(dir, {recursive: true});
    fs.copyFileSync(portable, copied, fs.constants.COPYFILE_EXCL);
    const url = 'http://127.0.0.1:' + await unusedLoopbackPort() + '/';
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({version: 1, comfy: {root: scope, url}, lmstudio: {url: url + 'v1', cli: ''}, network: {onlineSources: false}}));
    const env = {...process.env, TEMP: temp, TMP: temp, YINGZUO_WEBUI_HOME: home, YINGZUO_WEBUI_COMFY_URL: url};
    delete env.ELECTRON_RUN_AS_NODE;
    function start(...args) {
      const child = spawn(copied, ['--webui', ...args], {cwd: scope, env, windowsHide: true, stdio: 'ignore'});
      children.push(child);
      return child;
    }
    function readInvite() {
      if (!fs.existsSync(invite)) return null;
      const link = fs.readFileSync(invite, 'utf8').match(/href="([^"]+)"/)?.[1];
      if (!link) return null;
      const url = new URL(link);
      assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/login' && url.hash.length > 1, 'Expected local pairing invitation.');
      return url;
    }
    const waitExit = (child, label) => until(() => child.exitCode !== null || child.signalCode !== null, label + ' did not exit.');
    const request = (url, options = {}) => fetch(url, {...options, redirect: 'error', signal: AbortSignal.timeout(5000)});
    async function pair(link) {
      const result = await request(link.origin + '/api/pair', {method: 'POST', headers: {origin: link.origin, 'content-type': 'application/json'}, body: JSON.stringify({token: link.hash.slice(1)})});
      assert.equal(result.status, 200, 'WebUI pairing failed.');
      return {cookie: result.headers.get('set-cookie').split(';')[0], 'x-yingzuo-session': (await result.json()).proof};
    }
    const host = start();
    const first = await until(() => {
      assert.equal(host.exitCode, null, 'First portable exited before it issued an invitation.');
      return readInvite();
    }, 'First portable invitation was not issued.');
    const session = await pair(first);
    const payload = findPayload(temp);
    assert.ok(payload, 'Could not locate the active extracted payload within this check’s TEMP.');
    const resources = ['resources/app.asar', 'resources.pak', 'icudtl.dat', 'locales/en-US.pak'];
    const present = () => resources.filter(name => fs.existsSync(path.join(payload, name)));
    assert.deepEqual(present(), resources, 'Initial portable payload is incomplete.');
    const marker = path.join(payload, '.yingzuo-portable-check');
    fs.writeFileSync(marker, 'belongs to the first running instance', {flag: 'wx'});

    const second = start();
    let files;
    let firstExtractionPreserved;
    try {
      await waitExit(second, 'Second portable');
    } finally {
      files = present();
      firstExtractionPreserved = fs.existsSync(marker);
      console.log('After second launch:', JSON.stringify({secondExitCode: second.exitCode, activePackageFiles: files, firstExtractionPreserved}));
    }
    assert.equal(second.exitCode, 0);
    const next = await until(() => {
      const link = readInvite();
      return link && link.hash !== first.hash && link;
    }, 'Second launch did not refresh the invitation.', 10);
    assert.equal(next.origin, first.origin, 'Second launch did not reuse the WebUI host.');
    const secondSession = await pair(next);
    for (const headers of [session, secondSession]) {
      const result = await request(first.origin + '/api/capabilities', {headers});
      assert.equal(result.status, 200);
      assert.ok((await result.json()).api.includes('services.status'));
    }
    const stopper = start('--webui-stop');
    await Promise.all([waitExit(stopper, 'Portable stop command'), waitExit(host, 'First portable')]);
    assert.equal(host.exitCode, 0); assert.equal(stopper.exitCode, 0);
    assert.equal(fs.existsSync(invite), false);
    await assert.rejects(request(first.origin + '/'), error => error.cause?.code === 'ECONNREFUSED');
    console.log('Both authenticated sessions answered; portable stop exited cleanly and closed the listener.');
    assert.deepEqual(files, resources, 'Second launcher removed package resources from the running WebUI.');
    assert.ok(firstExtractionPreserved, 'Second launcher removed files from the active first extraction.');
    console.log('PASS portable WebUI: second pairing preserved active files and both sessions; shutdown removed the invitation and listener.');
  } finally {
    for (const child of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        // Only terminate trees started by this check, including their unpacked child.
        try { execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'}); } catch { /* The child may have already exited. */ }
      }
    }
    assert.equal(path.dirname(scope), root);
    await fs.promises.rm(scope, {recursive: true, force: true, maxRetries: 12, retryDelay: 200});
  }
}

check(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
