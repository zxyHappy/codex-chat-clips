import test from 'node:test';
import assert from 'node:assert/strict';
import { panelAction, validatePanelAction } from '../src/panel-actions.mjs';

test('panel bridge restricts methods and routes to existing local selector operations', () => {
  for (const request of [
    { method: 'GET', path: '/api/threads?q=test' },
    { method: 'GET', path: '/api/threads/thread-a' },
    { method: 'GET', path: '/api/library/clip-123/download?format=zip' },
    { method: 'GET', path: '/api/asset?threadId=a&messageId=b&attachmentIndex=0' },
    { method: 'POST', path: '/api/save', body: { snapshotId: 's' } },
    { method: 'POST', path: '/api/library/clip-123/copy', body: {} },
  ]) assert.ok(validatePanelAction(request));
  for (const request of [
    { method: 'GET', path: 'https://example.com/api/status' },
    { method: 'GET', path: '//example.com/api/status' },
    { method: 'GET', path: '/api/../src/source.mjs' },
    { method: 'GET', path: '/api/status#hidden' },
    { method: 'DELETE', path: '/api/library/clip-123' },
    { method: 'POST', path: '/api/threads' },
    { method: 'GET', path: '/api/status', body: {} },
  ]) assert.throws(() => validatePanelAction(request));
});

test('each panel status gets invoking thread context; startup state never substitutes for it', async () => {
  const request = async () => Response.json({ version: '0.2.0' });
  const a = await panelAction({}, { method: 'GET', path: '/api/status' }, { threadId: 'thread-A' }, { request });
  const b = await panelAction({}, { method: 'GET', path: '/api/status' }, { threadId: 'thread-B' }, { request });
  const unknown = await panelAction({}, { method: 'GET', path: '/api/status' }, {}, { request });
  assert.equal(a.structuredContent.threadId, 'thread-A');
  assert.equal(b.structuredContent.threadId, 'thread-B');
  assert.equal(unknown.structuredContent.threadId, null);
});

test('binary attachments use metadata without putting their data in model-visible text', async () => {
  const payload = Buffer.from([1, 2, 3, 4]);
  const result = await panelAction({}, { method: 'GET', path: '/api/asset?threadId=a&url=pic.png' }, {}, {
    request: async () => new Response(payload, { headers: { 'Content-Type': 'image/png', 'Content-Length': '4' } }),
  });
  assert.deepEqual(result.content, []);
  assert.equal(result.structuredContent.mimeType, 'image/png');
  assert.equal(result.structuredContent.kind, 'binary');
  assert.deepEqual(Buffer.from(result._meta.base64, 'base64'), payload);
  assert.ok(!JSON.stringify(result.structuredContent).includes('AQIDBA'));
});

test('failed API calls and excessive binary sizes remain errors for the panel', async () => {
  await assert.rejects(panelAction({}, { method: 'GET', path: '/api/status' }, {}, {
    request: async () => Response.json({ error: '访问已过期' }, { status: 401 }),
  }), /访问已过期/);
  await assert.rejects(panelAction({}, { method: 'GET', path: '/api/asset?threadId=a&url=x' }, {}, {
    request: async () => new Response('large', { headers: { 'Content-Type': 'image/png', 'Content-Length': String(60 * 1024 * 1024) } }),
  }), /附件较大/);
});
