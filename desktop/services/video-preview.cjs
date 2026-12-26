'use strict';
// 桌面内联播放与 MCP 读取共享同一项作品和已完成任务的绑定。
const fs = require('node:fs');
const path = require('node:path');
const {Readable} = require('node:stream');
const {resolveInside} = require('../core/paths.cjs');
const {AppError, CODES} = require('../core/errors.cjs');
const {videoFileVersion} = require('./freevideo-workflows.cjs');

async function openVideoOutput({asset, task, outputRoot}) {
  const missing = () => new AppError(CODES.NOT_FOUND, '未找到该任务对应的视频作品。');
  if (task?.kind !== 'freevideo' || task.state !== 'succeeded' || !/^[0-9a-f-]{36}$/.test(task.id) ||
      !asset || asset.taskId !== task.id || asset.kind !== 'video' || asset.rootId !== 'output' || asset.missing ||
      !path.isAbsolute(outputRoot || '') || !path.isAbsolute(asset.path || '')) throw missing();
  const out = task.outputs?.find(o => o.kind === 'video' && o.type === 'output' &&
    o.subfolder === 'FreeVideo' && o.filename === task.id + '.mp4');
  if (!out?.fileVersion) throw missing();
  let handle;
  try {
    const file = resolveInside(outputRoot, path.join(out.subfolder, out.filename), {realpath: true});
    if (path.relative(file, asset.path) || !fs.lstatSync(file).isFile()) throw missing();
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const check = async () => {
      const stat = await handle.stat({bigint: true});
      if (!stat.isFile() || videoFileVersion(stat) !== out.fileVersion || Number(stat.size) !== asset.size || !asset.size) {
        throw new AppError(CODES.CONFLICT, '视频已更改，无法读取原任务输出。');
      }
    };
    await check();
    return {handle, check};
  } catch (e) {
    await handle?.close().catch(() => {});
    if (e.code === CODES.CONFLICT) throw e;
    throw missing();
  }
}

function byteRange(value, size) {
  if (value === null) return {start: 0, end: size - 1};
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const a = Number(parts[1]), b = Number(parts[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return null;
  const start = parts[1] ? a : Math.max(0, size - b);
  const end = parts[1] && parts[2] ? Math.min(size - 1, b) : size - 1;
  return start <= end ? {start, end} : null;
}

// 仅挂载到受信任的桌面 session。编辑器、原型预览和浏览器验收不使用此处理器。
function withVideoPreview(serveResource, {getAsset, getTask, getOutputRoot}) {
  const prefix = 'yingzuo://app/video/';
  return async request => {
    if (!request.url.startsWith(prefix)) return serveResource(request);
    const id = request.url.slice(prefix.length);
    const headers = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin'};
    const empty = status => new Response(null, {status, headers});
    if (!/^[0-9a-f]{20}$/.test(id)) return empty(404);
    if (!['GET', 'HEAD'].includes(request.method)) return empty(405);
    const origin = request.headers.get('origin'), site = request.headers.get('sec-fetch-site');
    if ((origin && origin !== 'yingzuo://app') || (site && site !== 'same-origin')) return empty(403);
    let handle;
    try {
      const asset = await getAsset(id);
      if (asset?.id !== id || !asset.taskId) return empty(404);
      const task = await getTask(asset.taskId);
      ({handle} = await openVideoOutput({asset, task, outputRoot: getOutputRoot()}));
      const range = request.headers.get('range');
      const bounds = byteRange(range, asset.size);
      headers['Accept-Ranges'] = 'bytes';
      if (!bounds) {
        headers['Content-Range'] = 'bytes */' + asset.size;
        return empty(416);
      }
      const {start, end} = bounds;
      const status = range === null ? 200 : 206;
      headers['Content-Type'] = 'video/mp4';
      headers['Content-Length'] = String(end - start + 1);
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${asset.size}`;
      if (request.method === 'HEAD') return empty(status);
      // 高水位按块计数。拖动进度条、关闭弹窗时由流接管句柄并在取消时释放。
      const stream = handle.createReadStream({start, end, signal: request.signal});
      const response = new Response(Readable.toWeb(stream, {strategy: {highWaterMark: 1}}), {status, headers});
      handle = null;
      return response;
    } catch (e) {
      return empty(e.code === CODES.CONFLICT ? 409 : 404);
    } finally {
      await handle?.close().catch(() => {});
    }
  };
}

module.exports = {openVideoOutput, withVideoPreview};
