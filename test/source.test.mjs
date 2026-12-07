import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSource } from '../src/source.mjs';

const stamp = '2026-12-07T01:00:00.000Z';
const ms = Date.parse(stamp);
const event = (item, extra = {}) => ({ timestamp: stamp, type: 'event_msg', payload: {
  type: 'item_completed', turn_id: 'turn-1', item, started_at_ms: ms, completed_at_ms: ms + 50, ...extra } });
const response = (role, id, text, extra = {}) => ({ timestamp: stamp, type: 'response_item', payload: {
  type: 'message', role, id, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
  internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' }, ...extra } });

async function fixture(t, records = [], { database = true, tail = '' } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'chat-clips-source-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sessions = path.join(home, 'sessions', '2026', '12', '07');
  await mkdir(sessions, { recursive: true });
  const id = '00000000-0000-4000-8000-000000000001';
  const file = path.join(sessions, `rollout-2026-12-07T10-00-00-${id}.jsonl`);
  await writeFile(file, records.map(row => JSON.stringify(row)).join('\n') + (records.length ? '\n' : '') + tail);
  const statePath = path.join(home, 'state_5.sqlite');
  if (database) {
    const db = new DatabaseSync(statePath);
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,rollout_path TEXT,title TEXT,name TEXT,cwd TEXT,archived INTEGER,updated_at INTEGER,updated_at_ms INTEGER)');
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)').run(id, file, '原始标题', '我的会话', '/workspace', 0, ms / 1000, ms);
    db.close();
  }
  return { home, file, statePath, id, source: createSource({ codexHome: home }) };
}

test('native items replace response copies without exposing harness or hidden reasoning', async t => {
  const text = '原文 😀\n\n```js\nconst x = "保留";\n```';
  const { source, id } = await fixture(t, [
    response('user', 'harness', '<environment_context>private</environment_context>', {
      internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type: 'harness' } }] } }),
    response('user', 'response-user', '问题'),
    event({ type: 'UserMessage', id: 'native-user', content: [{ type: 'text', text: '问题' }] }),
    response('assistant', 'hidden', 'hidden', { channel: 'analysis' }),
    response('developer', 'dev', 'secret'),
    response('assistant', 'assistant-1', text, { phase: 'final_answer' }),
    event({ type: 'AgentMessage', id: 'assistant-1', phase: 'final_answer', content: [{ type: 'Text', text }] }),
  ]);
  const result = await source.readThread(id);
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages.map(m => [m.id, m.role]), [['native-user', 'user'], ['assistant-1', 'assistant']]);
  assert.equal(result.messages[1].text, text);
  assert.equal(result.messages[0].timestamp, stamp);
  assert.equal(result.title, '我的会话');
  assert.deepEqual(result.messages.map(m => m.sourceOrder), [0, 1]);
});

test('preserves structured images and real Markdown links while ignoring code example links', async t => {
  const body = '![图](<https://example.com/a b.png>)\n[报告](/tmp/report.pdf)\n`![假图](/tmp/fake.png)`\n```md\n[假文件](/tmp/fake.pdf)\n```\n[网页](https://example.com/about)';
  const { source, id } = await fixture(t, [event({ type: 'UserMessage', id: 'u1', content: [
    { type: 'text', text: body }, { type: 'input_image', image_url: 'file:///tmp/structured.png' },
  ] })]);
  const message = (await source.readThread(id)).messages[0];
  assert.equal(message.text, body);
  assert.deepEqual(message.attachments.map(a => [a.url, a.origin]), [
    ['file:///tmp/structured.png', 'structured'], ['https://example.com/a b.png', 'text'], ['/tmp/report.pdf', 'text'],
  ]);
});

test('missing message time stays null and identical text in different turns stays separate', async t => {
  const one = response('user', 'one', '重复');
  delete one.timestamp;
  const two = response('user', 'two', '重复', { internal_chat_message_metadata_passthrough: { turn_id: 'turn-2' } });
  const { source, id } = await fixture(t, [one, two]);
  const messages = (await source.readThread(id)).messages;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].timestamp, null);
  assert.equal(messages[1].timestamp, stamp);
});

test('legacy event copies deduplicate, with exact response retained and no size truncation', async t => {
  const text = '长原文'.repeat(30000);
  const { source, id } = await fixture(t, [
    { timestamp: stamp, type: 'event_msg', payload: { type: 'user_message', message: text, turn_id: 'turn-1' } },
    response('user', 'u-long', text),
    { timestamp: stamp, type: 'event_msg', payload: { type: 'agent_message', message: '答复', turn_id: 'turn-1' } },
    response('assistant', 'a-short', '答复'),
  ]);
  const messages = (await source.readThread(id)).messages;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].text, text);
  assert.equal(messages[0].id, 'u-long');
});

test('unfinished final JSONL record is ignored with a warning, but interior corruption errors', async t => {
  const { source, id, file } = await fixture(t, [response('user', 'u1', '完整')], { tail: '{"type":' });
  const result = await source.readThread(id);
  assert.equal(result.messages.length, 1);
  assert.equal(result.warnings.length, 1);
  await writeFile(file, '{"type":\n' + JSON.stringify(response('user', 'u1', '完整')) + '\n');
  await assert.rejects(source.readThread(id), /损坏/);
});

test('image-only content and tool-produced visible assets remain available', async t => {
  const { source, id } = await fixture(t, [
    event({ type: 'UserMessage', id: 'u1', content: [{ type: 'local_image', path: '/tmp/input.png' }] }),
    { timestamp: stamp, type: 'response_item', payload: { type: 'function_call_output', output: [
      { type: 'image', mimeType: 'image/png', data: 'YWJj' },
      { type: 'resource_link', uri: 'https://example.com/report.pdf', name: '报告' },
    ], internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } } },
    response('assistant', 'a1', '已生成', { phase: 'final_answer' }),
  ]);
  const messages = (await source.readThread(id)).messages;
  assert.equal(messages.length, 2);
  assert.equal(messages[0].text, '');
  assert.equal(messages[0].attachments[0].url, '/tmp/input.png');
  assert.equal(messages[1].attachments.length, 2);
  assert.equal(messages[1].attachments[0].url, 'data:image/png;base64,YWJj');
  assert.equal(messages[1].attachments[1].tool, true);
});

test('thread listing paginates, searches literal strings, includes archives on request, and keeps database unchanged', async t => {
  const { source, id, file, statePath } = await fixture(t);
  const db = new DatabaseSync(statePath);
  const insert = db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)');
  insert.run('second', file, '第二会话', null, '/work', 0, ms / 1000 + 1, ms + 1000);
  insert.run('third', file, '已归档', null, '/work', 1, ms / 1000 + 2, ms + 2000);
  db.close();
  const before = await readFile(statePath);
  const first = await source.listThreads({ limit: 1 });
  assert.equal(first.threads[0].id, 'second');
  const second = await source.listThreads({ limit: 1, cursor: first.nextCursor });
  assert.equal(second.threads[0].id, id);
  assert.equal(second.nextCursor, null);
  assert.equal((await source.listThreads({ includeArchived: true })).threads.length, 3);
  assert.equal((await source.listThreads({ query: '%' })).threads.length, 0);
  assert.equal((await source.listThreads({ query: '第二' })).threads[0].id, 'second');
  await assert.rejects(source.listThreads({ query: 'changed', cursor: first.nextCursor }), /游标/);
  assert.deepEqual(await readFile(statePath), before);
});

test('rollout file is restricted to session roots and thread ID cannot traverse paths', async t => {
  const { source, id, file, home } = await fixture(t);
  await assert.rejects(source.readThread('../../private'), /ID/);
  const outside = path.join(home, 'private.jsonl');
  await writeFile(outside, JSON.stringify(response('user', 'private', 'private')));
  await rm(file);
  await symlink(outside, file);
  await assert.rejects(source.readThread(id), /以外/);
});

test('rollout fallback works without SQLite and obtains cwd from session metadata', async t => {
  const { source, id, home } = await fixture(t, [
    { type: 'session_meta', payload: { id: 'meta', cwd: '/fallback-work' } }, response('user', 'u1', 'fallback'),
  ], { database: false });
  await writeFile(path.join(home, 'session_index.jsonl'), JSON.stringify({ id, thread_name: '后备会话' }) + '\n');
  const result = await source.readThread(id);
  assert.equal(result.title, '后备会话');
  assert.equal(result.cwd, '/fallback-work');
  assert.equal(result.messages[0].text, 'fallback');
});

test('latest revision replaces an earlier message with the same id', async t => {
  const { source, id } = await fixture(t, [response('user', 'edit', '旧版本'), response('user', 'edit', '新版本')]);
  const messages = (await source.readThread(id)).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '新版本');
});

test('mixed user/harness content only exports user blocks, including native messages', async t => {
  const mixed = { type: 'message', role: 'user', id: 'mixed', content: [
    { type: 'input_text', text: '我的问题' }, { type: 'input_text', text: 'hidden harness' },
    { type: 'input_image', image_url: '/tmp/user-image.png' },
  ], internal_chat_message_metadata_passthrough: { content_item_metadata: [
    { provenance: { type: 'user' } }, { provenance: { type: 'harness' } }, { provenance: { type: 'user' } },
  ] } };
  const native = { ...mixed, type: 'UserMessage', id: 'mixed-native' };
  const { source, id } = await fixture(t, [
    { type: 'response_item', timestamp: stamp, payload: mixed },
    event(native),
    event({ type: 'UserMessage', id: 'native-environment', content: [{ type: 'text', text: '<environment_context>hidden</environment_context>' }] }),
  ]);
  const messages = (await source.readThread(id)).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '我的问题');
  assert.equal(messages[0].attachments[0].url, '/tmp/user-image.png');
});

test('old database schemas can list history without updated_at or title columns', async t => {
  const { source, id, file, statePath } = await fixture(t, [response('user', 'u1', '原文')]);
  const db = new DatabaseSync(statePath);
  db.exec('DROP TABLE threads; CREATE TABLE threads (id TEXT PRIMARY KEY,rollout_path TEXT,created_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES (?,?,?)').run(id, file, ms / 1000);
  db.close();
  const result = await source.listThreads();
  assert.equal(result.threads.length, 1);
  assert.equal(result.threads[0].title, '未命名会话');
  assert.equal(result.threads[0].updatedAt, stamp);
  assert.equal((await source.readThread(id)).messages[0].text, '原文');
});

test('non-array tool content cannot break history loading', async t => {
  const { source, id } = await fixture(t, [
    { type: 'response_item', payload: { type: 'function_call_output', output: '{"content":"plain text"}' } },
    response('assistant', 'a1', '完成'),
  ]);
  assert.equal((await source.readThread(id)).messages[0].text, '完成');
});
