import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createArchiveStore, extractLinks } from '../src/archive.mjs';

const run = promisify(execFile);
const timestamp = '2026-12-07T03:00:00.000Z';
function thread(messages, cwd = null) {
  return { id: 'thread-test', title: '测试会话', cwd, archived: false, messages: messages.map((message, index) => ({ id: `m${index}`, role: index % 2 ? 'assistant' : 'user', timestamp, channel: null, sourceOrder: index, partial: false, attachments: [], ...message })) };
}
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-clips-archive-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'library');
  return { directory, root, store: createArchiveStore({ root }) };
}

test('selected text is exact, source order and gaps survive, unselected content is never exported', async t => {
  const { store, root } = await fixture(t);
  const original = '不要导出前文\n保留😀文字\n不要导出后文';
  const start = original.indexOf('保留');
  const selectedText = '保留😀文字';
  const source = thread([{ text: original, timestamp: null }, { text: '不应导出的中间消息' }, { text: '```js\nconst x = "原文";\n```\n\n|列|值|\n|-|-|\n|A|1|', partial: true }]);
  const request = { title: '段落摘录', selections: [{ messageId: 'm2' }, { messageId: 'm0', ranges: [{ start, end: start + selectedText.length }] }] };
  const preview = await store.preview(source, request);
  await assert.rejects(fs.access(root));
  assert.equal(preview.messageCount, 2);
  assert.ok(preview.markdown.startsWith('以下为用户和codex的对话信息\n'));
  assert.ok(preview.markdown.includes('时间未知'));
  assert.ok(preview.markdown.includes('中间有未选入的消息'));
  const saved = await store.save(source, request);
  const loaded = await store.read(saved.id);
  assert.deepEqual(loaded.record.messages.map(message => message.id), ['m0', 'm2']);
  assert.equal(loaded.record.messages[0].segments[0].text, selectedText);
  assert.equal(loaded.record.messages[0].text, selectedText);
  assert.equal(loaded.record.messages[1].text, source.messages[2].text);
  assert.match(loaded.record.messages[0].sourceTextSha256, /^[a-f0-9]{64}$/);
  assert.equal(loaded.record.messages[0].timestamp, null);
  assert.ok(loaded.markdown.includes('未完成快照'));
  assert.ok(!JSON.stringify(loaded.record).includes('不要导出'));
  assert.ok(!loaded.markdown.includes('不应导出的中间消息'));
  assert.ok(loaded.record.createdAt);
  assert.equal(loaded.record.preamble, '以下为用户和codex的对话信息');
  assert.equal((await store.list())[0].id, saved.id);
});

test('local attachments support Unicode, spaces, file URLs, line suffixes, dedup and portable links', async t => {
  const { store, directory } = await fixture(t);
  const a = path.join(directory, '图片 空格.png');
  const b = path.join(directory, '重复.png');
  const c = path.join(directory, '报告.md');
  await fs.writeFile(a, Buffer.from([1, 2, 3, 4]));
  await fs.copyFile(a, b);
  await fs.writeFile(c, '# 报告');
  const fileUrl = pathToFileURL(b).href;
  const original = `![图片](<${a}>)\n\n![重复](${fileUrl})\n\n[报告](<${c}:12>)\n\n![远程](https://example.com/image.png)`;
  const source = thread([{ text: original }], directory);
  const saved = await store.save(source, { selections: [{ messageId: 'm0' }], copyAssets: true, downloadRemote: false });
  const { record, markdown } = await store.read(saved.id);
  assert.equal(record.messages[0].text, original);
  assert.equal(record.assets.length, 4);
  assert.deepEqual(record.assets.map(asset => asset.status), ['copied', 'copied', 'copied', 'link-only']);
  assert.equal(record.assets[0].relativePath, record.assets[1].relativePath);
  assert.equal(record.assets[0].originalUrl, a);
  assert.ok(record.assets[2].relativePath.endsWith('.md'));
  assert.deepEqual(await fs.readFile(path.join(saved.directory, record.assets[0].relativePath)), Buffer.from([1, 2, 3, 4]));
  assert.ok(markdown.includes(`![图片](<${record.assets[0].relativePath}>)`));
  assert.ok(markdown.includes('https://example.com/image.png'));
  assert.ok(!markdown.includes(a));
  assert.equal((await fs.readdir(path.join(saved.directory, 'assets'))).length, 2);
});

test('link scanner and partial selection preserve code and do not copy code-example paths', async t => {
  const { store, directory } = await fixture(t);
  const file = path.join(directory, 'sample.txt');
  await fs.writeFile(file, 'sample');
  const codeLink = `[代码](${file})`;
  const text = `\`[内联](${file})\`\n\n\`\`\`md\n${codeLink}\n\`\`\`\n\n[实际](${file})`;
  assert.equal(extractLinks(text).length, 1);
  const start = text.indexOf(codeLink);
  const source = thread([{ text, attachments: [{ kind: 'file', url: file, origin: 'text' }] }, { text: `[实际](${file})` }]);
  const saved = await store.save(source, { selections: [{ messageId: 'm0', ranges: [{ start, end: start + codeLink.length }] }, { messageId: 'm1' }], copyAssets: true });
  const { record, markdown } = await store.read(saved.id);
  assert.equal(record.messages[0].attachmentIds.length, 0);
  assert.equal(record.assets.length, 1);
  assert.ok(markdown.includes(codeLink));
  assert.ok(markdown.includes(`[实际](${record.assets[0].relativePath})`));
});

test('partial selections omit unselected links and structured attachments', async t => {
  const { store, directory } = await fixture(t);
  const secret = path.join(directory, 'unselected.txt');
  await fs.writeFile(secret, 'should not be copied');
  const text = `所选段落\n[未选附件](${secret})`;
  const source = thread([{ text, attachments: [{ kind: 'image', url: secret, origin: 'structured' }, { kind: 'file', url: secret, origin: 'text' }] }]);
  const saved = await store.save(source, { selections: [{ messageId: 'm0', ranges: [{ start: 0, end: '所选段落'.length }] }] });
  const { record } = await store.read(saved.id);
  assert.equal(record.assets.length, 0);
  assert.ok(!JSON.stringify(record).includes(secret));
  await assert.rejects(fs.access(path.join(saved.directory, 'assets')));
});

test('missing files, directories and blocked remote addresses are explicit without losing the record', async t => {
  const { store, directory } = await fixture(t);
  const source = thread([{ text: `[缺失](${directory}/missing.pdf)\n[目录](${directory})\n![内网](http://127.0.0.1/image.png)` }]);
  const saved = await store.save(source, { selections: [{ messageId: 'm0' }], downloadRemote: true });
  const loaded = await store.read(saved.id);
  assert.deepEqual(loaded.record.assets.map(asset => asset.status), ['missing', 'unavailable', 'blocked']);
  assert.equal(loaded.warnings.length, 3);
  assert.ok(loaded.markdown.includes('原文件不存在'));
  assert.equal((await store.list()).length, 1);
});

test('structured images are attached to whole messages and retain original URL', async t => {
  const { store, directory } = await fixture(t);
  const image = path.join(directory, 'image.png');
  await fs.writeFile(image, 'image');
  const source = thread([{ text: '请看这张图片。', attachments: [{ kind: 'image', url: image, name: '图片', origin: 'structured' }] }]);
  const saved = await store.save(source, { selections: [{ messageId: 'm0' }] });
  const { record, markdown } = await store.read(saved.id);
  assert.equal(record.assets[0].originalUrl, image);
  assert.ok(markdown.includes(`![图片](<${record.assets[0].relativePath}>)`));
});

test('ZIP moves with attachments and contains readable Markdown and valid JSON', async t => {
  const { store, directory } = await fixture(t);
  const file = path.join(directory, 'image.png');
  await fs.writeFile(file, 'image-content');
  const saved = await store.save(thread([{ text: `![图](${file})` }]), { selections: [{ messageId: 'm0' }] });
  const { zipPath } = await store.exportZip(saved.id);
  const relocated = path.join(directory, 'moved');
  await fs.mkdir(relocated);
  await run('/usr/bin/unzip', ['-q', zipPath, '-d', relocated]);
  const record = JSON.parse(await fs.readFile(path.join(relocated, saved.id, 'conversation.json'), 'utf8'));
  const markdown = await fs.readFile(path.join(relocated, saved.id, 'conversation.md'), 'utf8');
  assert.ok(markdown.startsWith('以下为用户和codex的对话信息\n'));
  assert.equal(await fs.readFile(path.join(relocated, saved.id, record.assets[0].relativePath), 'utf8'), 'image-content');
  assert.equal((await store.exportZip(saved.id)).zipPath, zipPath);
});

test('invalid IDs and ranges fail before creating records', async t => {
  const { store, root } = await fixture(t);
  const source = thread([{ text: 'a😀b' }]);
  await assert.rejects(store.save(source, { selections: [] }), /至少/);
  await assert.rejects(store.save(source, { selections: [{ messageId: 'unknown' }] }), /快照/);
  await assert.rejects(store.save(source, { selections: [{ messageId: 'm0', ranges: [{ start: 1, end: 2 }] }] }), /Unicode/);
  await assert.rejects(store.save(source, { selections: [{ messageId: 'm0', ranges: [{ start: 0, end: 20 }] }] }), /范围/);
  await assert.rejects(store.read('../../secret'), /ID/);
  await assert.rejects(store.exportZip('../invalid'), /ID/);
  await assert.rejects(fs.access(root));
});

test('multiple ranges remain exact, overlapping ranges merge, and preview does not download', async t => {
  const { store } = await fixture(t);
  const text = '第一段。不要选。第三段。';
  const preview = await store.preview(thread([{ text }]), { selections: [{ messageId: 'm0', ranges: [{ start: 0, end: 2 }, { start: 1, end: 4 }, { start: 8, end: 12 }] }], downloadRemote: true });
  assert.ok(preview.markdown.includes('第一段。'));
  assert.ok(!preview.markdown.includes('不要选'));
  assert.ok(preview.markdown.includes('本消息中间内容未选入'));
});

test('Base64 raster images materialize as portable assets with real MIME and compact Markdown', async t => {
  const { store, root } = await fixture(t);
  const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u8AAAAASUVORK5CYII=';
  const url = `data:image/png;base64,${base64}`;
  const source = thread([{ text: '请检查图片。', attachments: [{ kind: 'image', url, origin: 'structured' }] }]);
  const request = { selections: [{ messageId: 'm0' }] };
  const preview = await store.preview(source, request);
  await assert.rejects(fs.access(root));
  assert.ok(preview.markdown.includes('内嵌图片.png'));
  assert.ok(!preview.markdown.includes(base64));
  const saved = await store.save(source, request);
  const { record, markdown } = await store.read(saved.id);
  const asset = record.assets[0];
  assert.equal(asset.status, 'copied');
  assert.equal(asset.mimeType, 'image/png');
  assert.equal(asset.originalUrl, url);
  assert.equal(asset.name, '内嵌图片.png');
  assert.ok(asset.relativePath.endsWith('.png'));
  assert.deepEqual(await fs.readFile(path.join(saved.directory, asset.relativePath)), Buffer.from(base64, 'base64'));
  assert.ok(markdown.includes(asset.relativePath));
  assert.ok(!markdown.includes('data:image'));
  assert.ok(!markdown.includes(base64));
  const inlineSaved = await store.save(thread([{ text: `![内嵌图](${url})` }]), request);
  const inline = await store.read(inlineSaved.id);
  assert.equal(inline.record.assets[0].status, 'copied');
  assert.ok(!inline.markdown.includes(base64));
  assert.equal(inline.record.messages[0].text, `![内嵌图](${url})`);
});

test('invalid, mismatched, executable and oversized data images are explicit and do not spill Base64 into labels', async t => {
  const { store } = await fixture(t);
  const source = thread([{ text: '', attachments: [
    { kind: 'image', url: 'data:image/png;base64,!!!invalid!!!', origin: 'structured' },
    { kind: 'image', url: `data:image/png;base64,${Buffer.from('not a PNG').toString('base64')}`, origin: 'structured' },
    { kind: 'image', url: `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"></svg>').toString('base64')}`, origin: 'structured' },
  ] }]);
  const saved = await store.save(source, { selections: [{ messageId: 'm0' }] });
  const loaded = await store.read(saved.id);
  assert.deepEqual(loaded.record.assets.map(asset => asset.status), ['unavailable', 'unavailable', 'unavailable']);
  assert.equal(loaded.warnings.length, 3);
  assert.ok(!loaded.markdown.includes('data:image'));
  assert.ok(!loaded.markdown.includes('!!!invalid!!!'));
  const huge = `data:image/png;base64,${'A'.repeat(Math.ceil(25 * 1024 * 1024 / 3) * 4 + 1025)}`;
  const preview = await store.preview(thread([{ text: '', attachments: [{ kind: 'image', url: huge, origin: 'structured' }] }]), { selections: [{ messageId: 'm0' }] });
  assert.ok(preview.warnings[0].includes('超过 25 MiB'));
  assert.ok(preview.markdown.length < 2000);
});

test('home-relative file links expand without depending on source working directory', async t => {
  const { store } = await fixture(t);
  const homeDirectory = await fs.mkdtemp(path.join(os.homedir(), '.chat-clips-home-test-'));
  t.after(() => fs.rm(homeDirectory, { recursive: true, force: true }));
  const file = path.join(homeDirectory, '文件 空格.txt');
  await fs.writeFile(file, 'home-relative-content');
  const url = `~/${path.relative(os.homedir(), file)}`;
  const saved = await store.save(thread([{ text: `[文件](<${url}>)` }], '/no/such/cwd'), { selections: [{ messageId: 'm0' }] });
  const { record } = await store.read(saved.id);
  assert.equal(record.assets[0].status, 'copied');
  assert.equal(record.assets[0].sourcePath, file);
  assert.equal(record.assets[0].originalUrl, url);
  assert.equal(await fs.readFile(path.join(saved.directory, record.assets[0].relativePath), 'utf8'), 'home-relative-content');
});

test('source-reader warnings survive preview and archive', async t => {
  const { store } = await fixture(t);
  const source = { ...thread([{ text: '已完整读取的消息。' }]), warnings: ['末尾记录尚未写完，未纳入本次快照。', '末尾记录尚未写完，未纳入本次快照。'] };
  const request = { selections: [{ messageId: 'm0' }] };
  assert.deepEqual((await store.preview(source, request)).warnings, ['末尾记录尚未写完，未纳入本次快照。']);
  const saved = await store.save(source, request);
  const { record, markdown } = await store.read(saved.id);
  assert.deepEqual(record.warnings, ['末尾记录尚未写完，未纳入本次快照。']);
  assert.ok(markdown.includes(record.warnings[0]));
});
