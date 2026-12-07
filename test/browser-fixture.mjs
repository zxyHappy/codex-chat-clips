// Disposable browser fixture. Clipboard writes stay in this test directory.
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { startServer } from '../src/server.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'chat-clips-browser-'));
const image = path.join(root, '示例图片.png');
await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1kAAAAASUVORK5CYII=', 'base64'));
const thread = {
  id: 'browser-fixture', title: '示例会话 · 功能验收', cwd: root, archived: false,
  warnings: ['示例提示：最后一条未完成记录未载入。'],
  messages: [
    { id: 'fixture-m1', role: 'user', timestamp: '2026-12-07T01:00:00Z', channel: null, text: '请保留这句话。\n这一段不需要分享。\n也保留最后这句话。', attachments: [], sourceOrder: 0 },
    { id: 'fixture-m2', role: 'assistant', timestamp: '2026-12-07T01:00:02Z', channel: 'final', text: `可以保存为 Markdown，代码保持原样：\n\n\`\`\`js\nconst greeting = '你好🙂';\n\`\`\`\n\n![示例图片](<${image}>)`, attachments: [{ kind: 'image', url: image, name: '示例图片', origin: 'text' }], sourceOrder: 1 },
    { id: 'fixture-m3', role: 'user', timestamp: null, channel: null, text: '这是中间没有选入的消息。', attachments: [], sourceOrder: 2 },
    { id: 'fixture-m4', role: 'assistant', timestamp: '2026-12-07T01:00:05Z', channel: 'final', text: '附件也可以随 ZIP 一起转交。\n[网络文件](https://example.com/report.pdf)', attachments: [{ kind: 'file', url: 'https://example.com/report.pdf', name: '网络文件', origin: 'text' }], sourceOrder: 3 },
  ],
};
const instance = await startServer({
  paths: { codexHome: root, dataRoot: root, archiveRoot: path.join(root, 'archives') },
  source: { listThreads: async () => ({ threads: [{ id: thread.id, title: thread.title, cwd: root, archived: false, updatedAt: '2026-12-07T01:00:00Z' }], nextCursor: null }), readThread: async () => thread },
  copy: async text => { await writeFile(path.join(root, 'clipboard.txt'), text); return { ok: true, text }; },
});
console.log(JSON.stringify({ root, url: `${instance.url}&thread=browser-fixture` }));
process.on('SIGTERM', async () => { await instance.close(); process.exit(0); });
