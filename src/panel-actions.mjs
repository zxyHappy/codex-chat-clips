import { serviceResponse } from './service.mjs';
import { resolveThreadId } from './panel.mjs';

const readRoutes = [
  /^\/api\/(status|threads|library)$/,
  /^\/api\/threads\/[A-Za-z0-9_.:%-]+$/,
  /^\/api\/library\/[A-Za-z0-9-]+(?:\/download)?$/,
  /^\/api\/asset$/,
];
const writeRoutes = [
  /^\/api\/(preview|save)$/,
  /^\/api\/library\/[A-Za-z0-9-]+\/(copy|zip)$/,
];

export function validatePanelAction(args) {
  if (!args || !['GET', 'POST'].includes(args.method) || typeof args.path !== 'string') throw new Error('面板请求格式无效。');
  if (!args.path.startsWith('/api/') || args.path.includes('\\') || /[\r\n]/.test(args.path)) throw new Error('面板只能访问摘录接口。');
  const url = new URL(args.path, 'http://chat-clips.local');
  if (url.origin !== 'http://chat-clips.local' || url.hash || url.pathname.includes('..')) throw new Error('面板地址无效。');
  const routes = args.method === 'GET' ? readRoutes : writeRoutes;
  if (!routes.some(pattern => pattern.test(url.pathname))) throw new Error('不支持此面板操作。');
  if (args.method === 'GET' && args.body !== undefined) throw new Error('读取请求不能包含正文。');
  return url;
}

export async function panelAction(runtime, args, meta, { request = serviceResponse } = {}) {
  const url = validatePanelAction(args);
  const response = await request(runtime, url.pathname + url.search, args.method === 'POST' ? args.body || {} : undefined);
  if (!response.ok) {
    let message = `面板请求失败（${response.status}）`;
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  if (contentType.startsWith('application/json')) {
    const result = await response.json();
    if (url.pathname === '/api/status') result.threadId = resolveThreadId({}, meta);
    return { content: [], structuredContent: result };
  }
  const maximum = 50 * 1024 * 1024;
  if (Number(response.headers.get('content-length')) > maximum) throw new Error('附件较大，请在本地面板中读取。');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximum) throw new Error('附件较大，请在本地面板中读取。');
    chunks.push(chunk);
  }
  const disposition = response.headers.get('content-disposition') || '';
  let fileName = '附件';
  const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (match) { try { fileName = decodeURIComponent(match[1]); } catch {} }
  return {
    content: [],
    structuredContent: { kind: 'binary', mimeType: contentType, fileName },
    _meta: { base64: Buffer.concat(chunks).toString('base64') },
  };
}
