import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PANEL_URI, PANEL_MIME, panelToolMeta, panelResource, resolveThreadId } from '../src/panel.mjs';

test('thread entrypoint advertises the MCP App resource without a global sidebar claim', () => {
  assert.equal(PANEL_URI, 'ui://codex-chat-clips/selector-v0.3.1.html');
  assert.equal(PANEL_MIME, 'text/html;profile=mcp-app');
  assert.deepEqual(panelToolMeta, { ui: { resourceUri: PANEL_URI }, 'openai/ui': { entrypoints: [{ type: 'thread' }] } });
});

test('explicit thread takes priority over per-call metadata', () => {
  assert.equal(resolveThreadId({ threadId: 'thread-explicit' }, { threadId: 'thread-meta' }), 'thread-explicit');
  assert.equal(resolveThreadId({}, { threadId: 'thread-current', 'openai/threadId': 'thread-other' }), 'thread-current');
});

test('successive calls use their own thread metadata instead of cached or startup state', () => {
  const options = { envThreadId: 'startup-thread' };
  assert.equal(resolveThreadId({}, { 'openai/threadId': 'thread-A' }, options), 'thread-A');
  assert.equal(resolveThreadId({}, { 'openai/threadId': 'thread-B' }, options), 'thread-B');
  assert.equal(resolveThreadId({}, {}, options), null);
  assert.equal(resolveThreadId(undefined, undefined), null);
  assert.equal(resolveThreadId({}, {}, { allowEnv: true, envThreadId: 'startup-thread' }), 'startup-thread');
});

test('supports bundled per-call metadata spellings and serialized turn metadata', () => {
  for (const key of ['openai/thread_id', 'codexThreadId', 'codex_thread_id', 'thread_id']) {
    assert.equal(resolveThreadId({}, { [key]: 'thread-valid' }), 'thread-valid');
  }
  assert.equal(resolveThreadId({}, { 'x-codex-turn-metadata': { thread_id: 'turn-object' } }), 'turn-object');
  assert.equal(resolveThreadId({}, { 'x-codex-turn-metadata': '{"thread_id":"turn-string","turn_id":"t1"}' }), 'turn-string');
  assert.equal(resolveThreadId({}, { thread: { id: 'nested-thread' } }), 'nested-thread');
  assert.equal(resolveThreadId({}, { 'x-codex-turn-metadata': 'not json' }), null);
  assert.equal(resolveThreadId({}, { 'x-codex-turn-metadata': ['not a metadata object'] }), null);
});

test('unsafe IDs cannot change context through arguments, metadata, or environment fallback', () => {
  for (const id of ['../private', '', ' thread-a', 'thread/a', 'a'.repeat(201), 123, null]) {
    assert.throws(() => resolveThreadId({ threadId: id }, { threadId: 'valid' }), /ID/);
  }
  assert.throws(() => resolveThreadId({}, { 'openai/threadId': '../private' }), /ID/);
  assert.throws(() => resolveThreadId({}, { 'x-codex-turn-metadata': '{"thread_id":"../private"}' }), /ID/);
  assert.throws(() => resolveThreadId({}, {}, { allowEnv: true, envThreadId: '../private' }), /ID/);
  assert.equal(resolveThreadId({}, { unrelatedId: 'thread-a' }), null);
});

test('panel bundles the existing layout, bridge, and app with no external script/style dependency', async () => {
  const resource = await panelResource();
  assert.equal(resource.uri, PANEL_URI);
  assert.equal(resource.mimeType, PANEL_MIME);
  assert.deepEqual(resource._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  assert.equal(resource._meta.ui.prefersBorder, false);
  assert.match(resource.text, /window\.__CHAT_CLIPS_PANEL__ = true/);
  assert.match(resource.text, /ui\/initialize|ui\/notifications\/initialized/);
  assert.match(resource.text, /tools\/call/);
  assert.doesNotMatch(resource.text, /<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=/i);
  assert.doesNotMatch(resource.text, /http:\/\/(?:127\.0\.0\.1|localhost):\d+\/|#token=[a-f\d]{32,}/i);
  assert.equal((resource.text.match(/<script\b/gi) || []).length, 1);
  assert.equal((resource.text.match(/<\/script\s*>/gi) || []).length, 1);
  const template = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const match of template.matchAll(/\bid="([^"]+)"/g)) assert.ok(resource.text.includes(`id="${match[1]}"`), match[1]);
});
