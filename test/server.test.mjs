import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startServer } from '../src/server.mjs';
import { clipboardText, copyToClipboard } from '../src/clipboard.mjs';

async function fixture(t, { clipboardOk = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-clips-http-'));
  await writeFile(path.join(root, 'picture.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const thread = { id: 'thread-fixture', title: '测试会话', cwd: root, messages: [
    { id: 'm1', role: 'user', timestamp: '2026-12-07T01:00:00Z', channel: null, text: '开头 不分享的内容 结尾', attachments: [], sourceOrder: 0 },
    { id: 'm2', role: 'assistant', timestamp: null, channel: 'final', text: `回答\n![图片](${path.join(root, 'picture.png')})`, attachments: [{ kind: 'image', url: path.join(root, 'picture.png'), origin: 'text' }], sourceOrder: 1 },
  ] };
  const copied = [];
  const instance = await startServer({
    paths: { codexHome: root, dataRoot: root, archiveRoot: path.join(root, 'archives') },
    source: { listThreads: async () => ({ threads: [{ id: thread.id, title: thread.title }], nextCursor: null }), readThread: async id => { if (id !== thread.id) throw new Error('找不到'); return structuredClone(thread); } },
    copy: async text => { copied.push(text); return { ok: clipboardOk, text, ...(clipboardOk ? {} : { error: '测试复制失败' }) }; },
  });
  t.after(async () => { await instance.close(); await rm(root, { recursive: true, force: true }); });
  async function request(route, body, headers = {}) {
    const response = await fetch(instance.origin + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Chat-Clips-Token': instance.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { response, json: () => response.json() };
  }
  return { root, thread, instance, copied, request };
}

test('API refuses unauthenticated, foreign-origin, wrong-host and arbitrary file requests', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(f.instance.origin + '/api/threads')).status, 401);
  assert.equal((await f.request('/api/threads', undefined, { Origin: 'https://example.org' })).response.status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    http.get(f.instance.origin + '/api/status', { headers: { Host: 'attacker.test', 'X-Chat-Clips-Token': f.instance.token } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await f.request('/api/asset?threadId=thread-fixture&url=/etc/passwd')).response.status, 403);
  assert.equal((await fetch(f.instance.origin + '/src/server.mjs')).status, 404);
});

test('selection preview, confirmation save, clipboard, read and ZIP use the exact same snapshot', async t => {
  const f = await fixture(t);
  const { snapshotId } = await (await f.request('/api/threads/thread-fixture')).json();
  const selection = { snapshotId, title: '给另一个会话', selections: [{ messageId: 'm1', ranges: [{ start: 0, end: 2 }] }, { messageId: 'm2' }], copyAssets: true, downloadRemote: false, clipboardFormat: 'path' };
  const preview = await (await f.request('/api/preview', selection)).json();
  assert.equal(preview.messageCount, 2);
  assert.ok(!preview.markdown.includes('不分享的内容'));
  assert.equal((await (await f.request('/api/library')).json()).excerpts.length, 0);
  f.thread.messages[0].text = '源会话后来改变了';
  const save = await f.request('/api/save', selection);
  assert.equal(save.response.status, 201);
  const saved = await save.json();
  assert.equal(saved.clipboard.ok, true);
  assert.equal(f.copied[0], saved.markdownPath);
  assert.equal((await readFile(saved.markdownPath, 'utf8')).split('\n')[0], '以下为用户和codex的对话信息');
  const read = await (await f.request(`/api/library/${saved.id}`)).json();
  assert.equal(read.record.messages[0].text, '开头');
  assert.ok(!JSON.stringify(read.record).includes('不分享的内容'));
  assert.ok(read.markdown.includes('时间未知'));
  assert.ok(read.record.assets[0].relativePath.startsWith('assets/'));
  await f.request(`/api/library/${saved.id}/copy`, { format: 'markdown' });
  assert.ok(f.copied[1].startsWith('[给另一个会话]('));
  const zip = await (await f.request(`/api/library/${saved.id}/zip`, {})).json();
  const download = await f.request(zip.downloadUrl);
  assert.equal(download.response.headers.get('content-type'), 'application/zip');
  const bytes = Buffer.from(await download.response.arrayBuffer());
  assert.equal(bytes.readUInt32LE(), 0x04034b50);
});

test('failed clipboard does not lose saved archive; invalid snapshots and formats cannot save', async t => {
  const f = await fixture(t, { clipboardOk: false });
  const { snapshotId } = await (await f.request('/api/threads/thread-fixture')).json();
  const selection = { snapshotId, selections: [{ messageId: 'm1' }] };
  const saved = await (await f.request('/api/save', selection)).json();
  assert.equal(saved.clipboard.ok, false);
  assert.ok(await readFile(saved.jsonPath));
  assert.equal((await f.request('/api/save', { ...selection, snapshotId: 'expired' })).response.status, 409);
  assert.equal((await f.request('/api/save', { ...selection, clipboardFormat: 'invalid' })).response.status, 400);
  assert.equal((await (await f.request('/api/library')).json()).excerpts.length, 1);
});

test('local asset endpoint serves referenced raster only after the thread is loaded', async t => {
  const f = await fixture(t);
  const route = `/api/asset?threadId=thread-fixture&url=${encodeURIComponent(path.join(f.root, 'picture.png'))}`;
  assert.equal((await f.request(route)).response.status, 403);
  await f.request('/api/threads/thread-fixture');
  const asset = await f.request(route);
  assert.equal(asset.response.status, 200);
  assert.equal(asset.response.headers.get('content-type'), 'image/png');
});

test('clipboard passes literal Unicode and shell syntax to stdin without shell evaluation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-clips-clipboard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'received.txt');
  const text = '/Users/用户/会话 $(touch DO_NOT_CREATE) `literal`\n下一行🙂';
  const command = [process.execPath, ['--input-type=module', '-e', 'import fs from "node:fs"; let s=""; for await (const c of process.stdin) s+=c; fs.writeFileSync(process.argv[1],s);', file]];
  assert.equal((await copyToClipboard(text, { command })).ok, true);
  assert.equal(await readFile(file, 'utf8'), text);
  assert.equal((await copyToClipboard(text, { command: ['chat-clips-command-that-does-not-exist', []] })).ok, false);
  assert.equal(clipboardText({ title: 'a[b]', markdownPath: '/a b/(x).md' }, 'markdown'), '[a b ](/a%20b/%28x%29.md)');
});
