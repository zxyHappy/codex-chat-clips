// Disposable MCP Apps browser fixture. It never reads real conversations or changes the system clipboard.
import http from 'node:http';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { startServer } from '../src/server.mjs';
import { panelResource } from '../src/panel.mjs';
import { panelAction } from '../src/panel-actions.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'chat-clips-panel-browser-'));
const image = path.join(root, '协议验收图片.png');
const document = path.join(root, '协议验收附件.txt');
await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1kAAAAASUVORK5CYII=', 'base64'));
await writeFile(document, '这是会话面板协议验收的示例附件，不包含真实会话。\n');

const thread = {
  id: 'thread-panel-fixture', title: '会话面板协议验收 · 示例会话', cwd: root, archived: false,
  messages: [
    { id: 'panel-m1', role: 'user', timestamp: '2026-12-07T01:00:00Z', channel: null,
      text: '请保留第一句话。\n这一段不需要分享。\n也保留最后一句话。', attachments: [], sourceOrder: 0 },
    { id: 'panel-m2', role: 'assistant', timestamp: '2026-12-07T01:00:02Z', channel: 'final',
      text: `可以保存为 Markdown，代码保持原样：\n\n\`\`\`js\nconst greeting = '你好🙂';\n\`\`\`\n\n![协议验收图片](<${image}>)`,
      attachments: [{ kind: 'image', url: image, name: '协议验收图片.png', origin: 'text' }], sourceOrder: 1 },
    { id: 'panel-m3', role: 'user', timestamp: null, channel: null,
      text: '这是中间没有选入的消息。', attachments: [], sourceOrder: 2 },
    { id: 'panel-m4', role: 'assistant', timestamp: '2026-12-07T01:00:05Z', channel: 'final',
      text: `附件也可以随 ZIP 一起转交。\n[协议验收附件](<${document}>)`,
      attachments: [{ kind: 'file', url: document, name: '协议验收附件.txt', origin: 'text' }], sourceOrder: 3 },
  ],
};

const sourceInstance = await startServer({
  paths: { codexHome: root, dataRoot: root, archiveRoot: path.join(root, 'archives'), runtimePath: path.join(root, 'runtime.json') },
  source: {
    listThreads: async ({ query = '' } = {}) => ({ threads: thread.title.includes(query)
      ? [{ id: thread.id, title: thread.title, cwd: root, archived: false, updatedAt: '2026-12-07T01:00:00Z' }] : [], nextCursor: null }),
    readThread: async id => { if (id !== thread.id) throw new Error('找不到验收示例会话'); return thread; },
  },
  copy: async text => { await writeFile(path.join(root, 'clipboard.txt'), text); return { ok: true, text }; },
});

const hostHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>会话面板协议验收（模拟宿主）</title>
<style>
body{margin:0;background:#f5f7f7;color:#192d26;font:14px system-ui,sans-serif}header{display:flex;align-items:center;gap:18px;padding:14px 20px;border-bottom:1px solid #d6e1db;background:white}h1{font-size:16px;margin:0}header p{margin:4px 0 0;color:#60716a;font-size:12px}button{padding:10px 16px;border:0;border-radius:8px;background:#17855c;color:white;font:inherit;cursor:pointer}#status{margin-left:auto;color:#60716a;font-size:12px}iframe{display:block;width:100%;height:calc(100vh - 78px);min-height:680px;border:0;background:white}#placeholder{padding:80px 24px;text-align:center;color:#60716a}
</style></head><body>
<header><div><h1>会话面板协议验收（模拟宿主）</h1><p>只使用示例会话；剪贴板写入临时测试文件。</p></div><button id="open-panel" type="button">打开会话摘录</button><span id="status" role="status">尚未打开</span></header>
<main id="panel-container"><div id="placeholder">点击按钮，通过 MCP Apps 握手打开完整会话面板。</div></main>
<script>
let frame = null;
const status = document.getElementById('status');
document.getElementById('open-panel').addEventListener('click', () => {
  frame = document.createElement('iframe');
  frame.title = '会话摘录 · 模拟宿主面板';
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-downloads allow-modals');
  frame.src = '/panel';
  document.getElementById('panel-container').replaceChildren(frame);
  status.textContent = '正在初始化面板…';
});
window.addEventListener('message', async event => {
  if (!frame || event.source !== frame.contentWindow || event.origin !== location.origin) return;
  const message = event.data;
  if (!message || message.jsonrpc !== '2.0' || typeof message !== 'object') return;
  const target = event.source;
  const send = value => target.postMessage({ jsonrpc: '2.0', ...value }, location.origin);
  if (message.method === 'ui/initialize') {
    send({ id: message.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'Chat Clips Test Host', version: '1' }, hostCapabilities: { serverTools: {} }, hostContext: { displayMode: 'inline' } } });
    return;
  }
  if (message.method === 'ui/notifications/initialized') {
    send({ method: 'ui/notifications/tool-result', params: { structuredContent: { threadId: 'thread-panel-fixture' } } });
    status.textContent = '协议已连接 · 当前示例会话';
    return;
  }
  if (message.method === 'ui/notifications/size-changed') return;
  if (message.method === 'tools/call') {
    try {
      const response = await fetch('/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message) });
      const reply = await response.json();
      target.postMessage(reply, location.origin);
    } catch (error) { send({ id: message.id, error: { code: -32603, message: error.message } }); }
    return;
  }
  if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'Mock host method not supported' } });
});
</script></body></html>`;

function json(res, status, result) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(result));
}

const host = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(hostHtml); return;
    }
    if (req.method === 'GET' && req.url === '/panel') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end((await panelResource()).text); return;
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) { json(res, 413, { error: '示例请求超过限制' }); return; }
        chunks.push(chunk);
      }
      const message = JSON.parse(Buffer.concat(chunks).toString());
      if (message.jsonrpc !== '2.0' || message.method !== 'tools/call' || message.params?.name !== 'selector_action') {
        json(res, 400, { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32601, message: 'Only selector_action is supported by this fixture' } }); return;
      }
      try {
        const result = await panelAction(sourceInstance, message.params.arguments, { threadId: thread.id });
        json(res, 200, { jsonrpc: '2.0', id: message.id, result });
      } catch (error) {
        json(res, 200, { jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text: error.message }] } });
      }
      return;
    }
    json(res, 404, { error: 'Fixture path not found' });
  } catch (error) { json(res, 400, { error: error.message }); }
});
await new Promise((resolve, reject) => { host.once('error', reject); host.listen(0, '127.0.0.1', resolve); });
console.log(JSON.stringify({ root, url: `http://127.0.0.1:${host.address().port}/`, sourceOrigin: sourceInstance.origin }));
async function stop() {
  await Promise.all([sourceInstance.close(), new Promise(resolve => host.close(resolve))]);
  process.exit(0);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
