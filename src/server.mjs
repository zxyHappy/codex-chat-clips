import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createSource } from './source.mjs';
import { createArchiveStore } from './archive.mjs';
import { clipboardText, copyToClipboard } from './clipboard.mjs';
import { resolvePaths, VERSION } from './paths.mjs';

const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.pdf': 'application/pdf', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.zip': 'application/zip' };

function fail(status, message) { const e = new Error(message); e.status = status; throw e; }
function json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); }
async function body(req) {
  if (!(req.headers['content-type'] || '').startsWith('application/json')) fail(415, '请求需要使用 JSON');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) fail(413, '请求内容过大');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { fail(400, 'JSON 格式错误'); }
}
function secureEqual(a, b) {
  if (typeof a !== 'string') return false;
  const aa = Buffer.from(a); const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function localReference(url, cwd) {
  if (typeof url !== 'string' || /^(https?:|data:|blob:)/i.test(url)) return null;
  let value = url;
  try { value = value.startsWith('file:') ? fileURLToPath(value) : decodeURIComponent(value); } catch { return null; }
  if (value.startsWith('~/')) value = path.join(os.homedir(), value.slice(2));
  value = value.replace(/#L\d+(?:C\d+)?$/, '').replace(/:\d+(?::\d+)?$/, '');
  if (!path.isAbsolute(value) && !cwd) return null;
  return path.resolve(cwd || '.', value);
}

export async function startServer(options = {}) {
  const paths = { ...resolvePaths(), ...options.paths };
  const source = options.source || createSource({ codexHome: paths.codexHome });
  const store = options.store || createArchiveStore({ root: paths.archiveRoot });
  const copy = options.copy || copyToClipboard;
  const token = options.token || randomBytes(32).toString('hex');
  const snapshots = new Map();
  const loadedThreads = new Map();
  const zips = new Map();
  let origin;

  async function snapshot(id) {
    const thread = await source.readThread(id);
    const snapshotId = randomUUID();
    if (snapshots.size >= 32) snapshots.delete(snapshots.keys().next().value);
    snapshots.set(snapshotId, { thread, expires: Date.now() + 60 * 60 * 1000 });
    loadedThreads.set(id, thread);
    if (loadedThreads.size > 32) loadedThreads.delete(loadedThreads.keys().next().value);
    return { thread, snapshotId };
  }
  function resolveSnapshot(request) {
    const value = snapshots.get(request.snapshotId);
    if (!value || value.expires < Date.now()) fail(409, '预览已过期，请重新打开会话后选择。');
    return value.thread;
  }
  async function copyExcerpt(meta, format) {
    return copy(clipboardText(meta, format || 'path'));
  }
  async function sendFile(res, file, { download = false } = {}) {
    const info = await stat(file);
    if (!info.isFile()) fail(404, '文件不存在');
    if (info.size > 1024 * 1024 * 1024) fail(413, '文件超过下载大小限制');
    const type = mime[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Content-Length': info.size };
    if (download) headers['Content-Disposition'] = `attachment; filename="download${path.extname(file)}"; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
    const { createReadStream } = await import('node:fs');
    res.writeHead(200, headers);
    await new Promise((resolve, reject) => {
      const stream = createReadStream(file);
      stream.on('error', reject); res.on('finish', resolve); res.on('close', resolve); stream.pipe(res);
    });
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'");
    try {
      if (req.headers.host !== new URL(origin).host) fail(403, '请求来源不受支持');
      const url = new URL(req.url, origin);
      if (url.pathname === '/health' && req.method === 'GET') return json(res, 200, { service: 'codex-chat-clips', version: VERSION });
      if (url.pathname.startsWith('/api/')) {
        if (req.headers.origin && req.headers.origin !== origin) fail(403, '请求来源不受支持');
        if (!secureEqual(req.headers['x-chat-clips-token'], token)) fail(401, '访问已过期，请通过插件重新打开面板。');
        if (url.pathname === '/api/status' && req.method === 'GET') return json(res, 200, { version: VERSION, pid: process.pid, ...paths, clipboardAvailable: process.platform === 'darwin' || process.platform === 'win32' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) });
        if (url.pathname === '/api/threads' && req.method === 'GET') return json(res, 200, await source.listThreads({ query: url.searchParams.get('q') || '', limit: Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50)), cursor: url.searchParams.get('cursor') || null, includeArchived: url.searchParams.get('archived') === '1' }));
        const threadMatch = url.pathname.match(/^\/api\/threads\/([^/]+)$/);
        if (threadMatch && req.method === 'GET') return json(res, 200, await snapshot(decodeURIComponent(threadMatch[1])));
        if (url.pathname === '/api/preview' && req.method === 'POST') {
          const request = await body(req);
          return json(res, 200, await store.preview(resolveSnapshot(request), request));
        }
        if (url.pathname === '/api/save' && req.method === 'POST') {
          const request = await body(req);
          if (!['path', 'markdown', undefined].includes(request.clipboardFormat)) fail(400, '不支持的剪贴板格式');
          const meta = await store.save(resolveSnapshot(request), request);
          return json(res, 201, { ...meta, clipboard: await copyExcerpt(meta, request.clipboardFormat) });
        }
        if (url.pathname === '/api/library' && req.method === 'GET') return json(res, 200, { excerpts: await store.list() });
        const itemMatch = url.pathname.match(/^\/api\/library\/([^/]+)(?:\/(copy|zip|download))?$/);
        if (itemMatch) {
          const id = decodeURIComponent(itemMatch[1]); const action = itemMatch[2];
          if (!action && req.method === 'GET') return json(res, 200, await store.read(id));
          if (action === 'copy' && req.method === 'POST') {
            const request = await body(req);
            return json(res, 200, await copyExcerpt(await store.read(id), request.format));
          }
          if (action === 'zip' && req.method === 'POST') {
            await body(req);
            const result = await store.exportZip(id); zips.set(id, result.zipPath);
            return json(res, 200, { ...result, downloadUrl: `/api/library/${encodeURIComponent(id)}/download?format=zip` });
          }
          if (action === 'download' && req.method === 'GET') {
            const format = url.searchParams.get('format') || 'markdown';
            const meta = await store.read(id);
            let file;
            if (format === 'markdown') file = meta.markdownPath;
            else if (format === 'json') file = meta.jsonPath;
            else if (format === 'zip') file = zips.get(id) || (await store.exportZip(id)).zipPath;
            else fail(400, '不支持的下载格式');
            return await sendFile(res, file, { download: true });
          }
        }
        if (url.pathname === '/api/asset' && req.method === 'GET') {
          const thread = loadedThreads.get(url.searchParams.get('threadId'));
          const messageId = url.searchParams.get('messageId');
          const attachmentIndex = Number(url.searchParams.get('attachmentIndex'));
          const selectedMessage = messageId && thread?.messages.find(message => message.id === messageId);
          const ref = selectedMessage && Number.isInteger(attachmentIndex) && attachmentIndex >= 0
            ? selectedMessage.attachments?.[attachmentIndex]?.url : url.searchParams.get('url');
          if (!thread || !thread.messages.some(message => message.attachments?.some(asset => asset.url === ref))) fail(403, '附件不属于已打开的会话。');
          if (/^data:image\//i.test(ref)) {
            const embedded = /^data:(image\/(?:png|jpeg|gif|webp|avif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(ref);
            if (!embedded || embedded[2].length > 35 * 1024 * 1024) fail(400, '内嵌图片格式或大小不受支持。');
            const bytes = Buffer.from(embedded[2], 'base64');
            if (bytes.length > 25 * 1024 * 1024) fail(413, '内嵌图片超过 25 MB');
            res.writeHead(200, { 'Content-Type': embedded[1], 'Content-Length': bytes.length });
            return res.end(bytes);
          }
          const file = localReference(ref, thread.cwd);
          if (!file) fail(400, '网络附件保留原链接，面板不会自动下载。');
          const resolved = await realpath(file);
          const info = await stat(resolved);
          if (!info.isFile() || info.size > 50 * 1024 * 1024) fail(413, '附件无法预览或超过 50 MB');
          const raster = /\.(png|jpe?g|gif|webp|avif)$/i.test(resolved);
          return await sendFile(res, resolved, { download: !raster });
        }
        fail(404, '接口不存在');
      }
      const assets = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
      if (req.method !== 'GET' || !assets[url.pathname]) fail(404, '页面不存在');
      return await sendFile(res, path.join(publicRoot, assets[url.pathname]));
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const status = error.status || (error.code === 'ENOENT' ? 404 : 400);
      json(res, status, { error: error.message || '操作失败，请重试' });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.port || 0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, token, paths, url: `${origin}/#token=${token}`, close: () => new Promise(resolve => server.close(resolve)) };
}
