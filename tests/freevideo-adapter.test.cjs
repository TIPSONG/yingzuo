'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {AppError, toIpcError} = require('../desktop/core/errors.cjs');
const {createFreeVideoClient, isJobId, libraryIdOf} = require('../desktop/adapters/freevideo.cjs');

const origin = 'http://127.0.0.1:8190', prefix = '/freevideo/agent/v1', launcher = '/freevideo/launcher';
const token = 'mock_token_without_secrets'.repeat(2);
const id = 'j123456789abc', libraryId = '2026-09-30/' + 'a'.repeat(32);
const spec = {kind: 'generate', prompt: 'private test prompt', seconds: 4, quality: 'light', aspect: '16:9'};
const info = {
  ready: true, api_version: 1, freevideo_version: '0.4.0', kinds: {generate: 'Video'},
  quality: {light: {}, medium: {}, high: {}, max: {}}, device: 'GPU', inbox: ['private data'],
  queue: {running: 1, pending: 2, agent_active: 1}, limits: {seconds: [1.625, 60], fps: 24, width: [256, 4096, 32]},
};
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32000000086d6f6f76000000086d646174', 'hex');
const video = (body, headers = {}) => new Response(body, {headers: {'Content-Type': 'video/mp4', ...headers}});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yingzuo-fv-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true, maxRetries: 3}));
  const agent = path.join(root, 'agent'), endpoint = path.join(agent, 'endpoint.json');
  fs.mkdirSync(agent);
  fs.writeFileSync(endpoint, JSON.stringify({url: origin, api: prefix}));
  fs.writeFileSync(path.join(agent, 'token'), token + '\n');
  const state = {
    root, endpoint, calls: [], destination: path.join(root, 'output', '生成.mp4'),
    identity: {protocol: 1, engine_root: root, comfy_root: path.join(root, 'ComfyUI')},
    reply: () => Response.json(info),
    client(options) {
      return createFreeVideoClient({root, ...options, fetchImpl: async (url, init) => {
        state.calls.push({url, ...init});
        if (url === origin + launcher) return Response.json(state.identity);
        return state.reply(url, init);
      }});
    },
  };
  return state;
}

test('FreeVideo v1: 同一客户端固定地址，共用一次无凭据的实例核验，能力与队列只输出必要字段', async t => {
  const f = fixture(t), client = f.client();
  fs.writeFileSync(f.endpoint, JSON.stringify({url: 'http://127.0.0.1:8191'}));
  const plan = {spec, geometry: {width: 512}, chain_plan: []};
  f.reply = url => Response.json(url.endsWith('/plan') ? plan : info);
  const [status, actual] = await Promise.all([client.status(), client.plan(spec)]);
  assert.deepEqual(status, {
    ready: true, version: '0.4.0', qualities: ['light', 'medium', 'high', 'max'], limits: info.limits, queue: info.queue,
  });
  assert.deepEqual(actual, plan);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[0].url, origin + launcher);
  assert.deepEqual(f.calls[0].headers, {});
  for (const call of f.calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.ok(call.signal instanceof AbortSignal);
    if (call === f.calls[0]) continue;
    assert.equal(call.headers.Authorization, 'Bearer ' + token);
    assert.equal(call.headers['X-FreeVideo-Client'], 'yingzuo');
  }
  assert.equal(f.calls.find(c => c.url === origin + prefix).method, 'GET');
  assert.deepEqual(JSON.parse(f.calls.find(c => c.url === origin + prefix + '/plan').body), spec);
  f.reply = () => Response.json({...info, queue: {running: 0}});
  await assert.rejects(client.status(), {code: 'SERVICE_IDENTITY'});
});

test('FreeVideo v1: 服务未启、缺少凭据或非回环地址均不会向其他服务发送请求', async t => {
  const f = fixture(t);
  fs.unlinkSync(f.endpoint);
  await assert.rejects(f.client().status(), {code: 'SERVICE_UNAVAILABLE'});
  for (const url of ['https://example.com:8190', origin + '/api', origin + '@example.com', 'http://127.0.0.1:65536']) {
    fs.writeFileSync(f.endpoint, JSON.stringify({url}));
    await assert.rejects(f.client().status(), {code: 'SERVICE_IDENTITY'});
  }
  fs.writeFileSync(f.endpoint, JSON.stringify({url: origin}));
  fs.unlinkSync(path.join(f.root, 'agent', 'token'));
  await assert.rejects(f.client().status(), {code: 'CREDENTIAL_UNAVAILABLE'});
  assert.equal(f.calls.length, 0);
});

test('FreeVideo v1: 端口已被其他 ComfyUI 使用，核验失败前后都不发送凭据', async t => {
  const f = fixture(t), identity = f.identity;
  const client = f.client();
  for (const override of [{protocol: 2}, {engine_root: path.dirname(f.root)}, {comfy_root: f.root}]) {
    f.identity = {...identity, ...override};
    await assert.rejects(client.status(), {code: 'SERVICE_IDENTITY'});
  }
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every(c => c.url === origin + launcher && !c.headers.Authorization));
  const offline = createFreeVideoClient({root: f.root, fetchImpl: () => { throw new Error(f.root); }});
  await assert.rejects(offline.status(), {code: 'NETWORK'});
});

test('FreeVideo v1: 图生视频上传参考素材、幂等提交、查询和取消', async t => {
  const f = fixture(t), client = f.client(), file = 'freevideo/agent/assets/' + 'f'.repeat(64) + '.png';
  const job = {id, status: 'waiting', kind: 'generate'};
  const responses = [{file}, {job, jobs: [job]}, {job: {...job, status: 'running'}}, {...job, status: 'cancelled'}];
  f.reply = () => Response.json(responses.shift());
  const media = {name: '测试图.png', bytes: Buffer.from('image')};
  const uploaded = await client.upload(media);
  assert.equal(uploaded, file);
  const payload = {...spec, media: {first: {file: uploaded}}};
  assert.deepEqual(await client.submit(payload, 'yz-123'), job);
  assert.equal((await client.job(id)).status, 'running');
  assert.equal((await client.cancel(id)).status, 'cancelled');
  assert.deepEqual(f.calls.slice(1).map(c => [c.method, c.url.slice((origin + prefix).length)]), [
    ['POST', '/media'], ['POST', '/jobs'], ['GET', '/jobs/' + id], ['POST', '/jobs/' + id + '/cancel'],
  ]);
  assert.deepEqual(JSON.parse(f.calls[1].body), {name: media.name, data_base64: media.bytes.toString('base64')});
  assert.deepEqual(JSON.parse(f.calls[2].body), payload);
  assert.equal(f.calls[2].headers['Idempotency-Key'], 'yz-123');
  assert.ok(f.calls.filter(c => c.headers['Idempotency-Key']).length === 1);
  f.reply = () => Response.json({job: {...job, id: 'j000000000000'}});
  await assert.rejects(client.job(id), {code: 'SERVICE_IDENTITY'});
  f.reply = () => Response.json({file: '../elsewhere.png'});
  await assert.rejects(client.upload(media), {code: 'SERVICE_IDENTITY'});
});

test('FreeVideo v1: 仅接受预期 ID 和素材名，兼容解析库地址，不跟随服务返回的 URL', async t => {
  const f = fixture(t), client = f.client(), url = prefix + '/library/' + libraryId + '/file';
  assert.equal(libraryIdOf({result: {library_id: libraryId}}), libraryId);
  assert.equal(libraryIdOf({result: {video: {url}}}), libraryId);
  assert.equal(libraryIdOf({result: {video: {url: origin + url}}}), null);
  assert.equal(libraryIdOf({result: {library_id: '../bad'}}), null);
  assert.ok(isJobId(id));
  await assert.rejects(client.job('../' + id), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(client.cancel(id + '?s'), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(client.submit(spec, 'invalid\nkey'), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(client.download(libraryId + '/../', f.destination), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(client.download(libraryId, f.destination + '.exe'), {code: 'INVALID_ARGUMENT'});
  await assert.rejects(client.upload({name: '../input.png', bytes: Buffer.from('x')}), {code: 'INVALID_ARGUMENT'});
  assert.equal(f.calls.length, 0);
});

test('FreeVideo v1: 已拒绝和未确认的提交错误可区分，错误不返回凭据、路径或提示词', async t => {
  const f = fixture(t), client = f.client(), privateText = [token, spec.prompt, f.root].join(' ');
  for (const [code, reply] of [
    ['INVALID_ARGUMENT', () => new Response(privateText, {status: 422})],
    ['INVALID_ARGUMENT', () => new Response(privateText, {status: 401})],
    ['HTTP', () => new Response(privateText, {status: 503})],
    ['NETWORK', () => { throw new Error(privateText); }],
    ['SERVICE_IDENTITY', () => new Response(privateText)],
    ['SERVICE_IDENTITY', () => Response.redirect('https://example.com')],
  ]) {
    f.reply = reply;
    await assert.rejects(client.submit(spec, 'yz-123'), error => {
      assert.ok(error instanceof AppError);
      assert.equal(error.code, code);
      for (const sensitive of [token, spec.prompt, f.root]) assert.ok(!toIpcError(error).message.includes(sensitive));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  f.reply = () => new Response(privateText, {status: 404});
  await assert.rejects(client.job(id), {code: 'NOT_FOUND'});
  assert.equal(f.calls.filter(c => c.url.endsWith('/jobs')).length, 6);
});

test('FreeVideo v1: 流式保存 MP4 的分片签名，不覆盖已有目标并清理临时文件', async t => {
  const f = fixture(t), client = f.client();
  f.reply = () => video(new ReadableStream({start(controller) {
    controller.enqueue(mp4.subarray(0, 5));
    controller.enqueue(mp4.subarray(5));
    controller.close();
  }}), {'Content-Length': String(mp4.length)});
  assert.deepEqual(await client.download(libraryId, f.destination), {bytes: mp4.length, tempRetained: false});
  assert.equal(f.calls[1].url, origin + prefix + '/library/' + libraryId + '/file');
  assert.deepEqual(fs.readFileSync(f.destination), mp4);
  fs.writeFileSync(f.destination, 'original');
  await assert.rejects(client.download(libraryId, f.destination), {code: 'CONFLICT'});
  assert.equal(fs.readFileSync(f.destination, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(path.dirname(f.destination)), [path.basename(f.destination)]);
});

test('FreeVideo v1: 视频签名、长度、上限及传输错误均不留下半成品', async t => {
  const f = fixture(t), client = f.client({maxVideoBytes: mp4.length});
  for (const reply of [
    () => video(mp4, {'Content-Type': 'text/html'}),
    () => video(mp4, {'Content-Length': '1000'}),
    () => video(mp4, {'Content-Length': '17'}),
    () => video(Buffer.concat([mp4, Buffer.alloc(1)])),
    () => video(Buffer.from('invalid mp4')),
    () => video(Buffer.concat([mp4.subarray(0, 8), Buffer.from('avif'), mp4.subarray(12)])),
    () => video(new ReadableStream({pull(controller) { controller.error(new Error('stream interrupted')); }})),
  ]) {
    f.reply = reply;
    await assert.rejects(client.download(libraryId, f.destination), {code: 'INTEGRITY'});
    const dir = path.dirname(f.destination);
    if (fs.existsSync(dir)) assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('FreeVideo v1: 仅显式恢复时接受内容相同的普通文件，保留原有文件身份', async t => {
  const f = fixture(t), client = f.client(), dir = path.dirname(f.destination);
  const large = Buffer.concat([mp4, Buffer.alloc(256 * 1024, 0x42)]);
  f.reply = () => video(large);
  await client.download(libraryId, f.destination);
  const before = fs.statSync(f.destination, {bigint: true});
  await assert.rejects(client.download(libraryId, f.destination), {code: 'CONFLICT'});
  const result = await client.download(libraryId, f.destination, {recoverExisting: true});
  assert.deepEqual(result, {bytes: large.length, tempRetained: false, recovered: true});
  const after = fs.statSync(f.destination, {bigint: true});
  assert.equal(before.ino, after.ino);
  assert.equal(before.mtimeNs, after.mtimeNs);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(f.destination)]);
});

test('FreeVideo v1: 恢复时拒绝同长度不同内容、长度不符和多重硬链接，保留冲突文件', async t => {
  const f = fixture(t), client = f.client(), dir = path.dirname(f.destination);
  const conflict = () => assert.rejects(client.download(libraryId, f.destination, {recoverExisting: true}), {code: 'CONFLICT'});
  f.reply = () => video(mp4);
  fs.mkdirSync(dir);
  const changed = Buffer.from(mp4);
  changed[changed.length - 1] ^= 1;
  for (const existing of [changed, mp4.subarray(0, 20)]) {
    fs.writeFileSync(f.destination, existing);
    await conflict();
    assert.deepEqual(fs.readFileSync(f.destination), existing);
  }
  fs.writeFileSync(f.destination, mp4);
  fs.linkSync(f.destination, path.join(f.root, 'another.mp4'));
  await conflict();
  assert.deepEqual(fs.readFileSync(f.destination), mp4);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(f.destination)]);
});

test('FreeVideo v1: 恢复校验期间出现同内容的文件替换也拒绝认领', async t => {
  const f = fixture(t), client = f.client(), dir = path.dirname(f.destination);
  f.reply = () => video(mp4);
  await client.download(libraryId, f.destination);
  const open = fs.promises.open, original = path.join(f.root, 'original.mp4');
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === f.destination) {
      fs.renameSync(file, original);
      fs.writeFileSync(file, mp4);
    }
    return open(file, ...args);
  });
  await assert.rejects(client.download(libraryId, f.destination, {recoverExisting: true}), {code: 'CONFLICT'});
  assert.deepEqual(fs.readFileSync(original), mp4);
  assert.deepEqual(fs.readFileSync(f.destination), mp4);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(f.destination)]);
});
