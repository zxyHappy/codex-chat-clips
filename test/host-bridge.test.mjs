import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const bridgeSource = readFileSync(new URL('../public/host-bridge.js', import.meta.url), 'utf8');

function fakeHost({ capabilities = { serverTools: {} }, handle = () => ({ structuredContent: { ok: true } }), initialize = true } = {}) {
  const listeners = new Map();
  const sent = [];
  const parent = { postMessage(message) {
    sent.push(message);
    if (!message.method || !Object.hasOwn(message, 'id')) return;
    if (message.method === 'ui/initialize') {
      if (initialize) queueMicrotask(() => reply(message, {
        protocolVersion: '2026-01-26', hostCapabilities: capabilities,
        hostInfo: { name: 'test-host', version: '1.0.0' }, hostContext: { theme: 'light' },
      }));
    } else {
      const result = handle(message);
      if (result !== undefined) queueMicrotask(() => reply(message, result));
    }
  } };
  function emit(data, source = parent) {
    for (const listener of listeners.get('message') || []) listener({ data, source });
  }
  function reply(request, result) { emit({ jsonrpc: '2.0', id: request.id, result }); }
  function reject(request, message) { emit({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message } }); }
  const window = {
    parent,
    addEventListener(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(listener);
    },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
    dispatchEvent(event) { for (const listener of listeners.get(event.type) || []) listener(event); },
  };
  vm.runInNewContext(bridgeSource, { window, Response, URL, Uint8Array, atob, btoa, setTimeout, clearTimeout, Event, CustomEvent });
  const close = () => emit({ jsonrpc: '2.0', id: 'host-teardown', method: 'ui/resource-teardown', params: {} });
  return { bridge: window.chatClipsHost, sent, emit, reply, reject, close };
}

test('initializes before proxy calls without sending a chat message', async (t) => {
  const host = fakeHost();
  t.after(host.close);
  await host.bridge.ready;
  assert.equal(host.sent[0].method, 'ui/initialize');
  assert.equal(host.sent[0].params.protocolVersion, '2026-01-26');
  assert.equal(host.sent[0].params.appInfo.name, 'codex-chat-clips');
  assert.equal(host.sent[1].method, 'ui/notifications/initialized');
  assert.equal(host.bridge.canDownload, false);
  const response = await host.bridge.request('/api/status');
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(host.sent[2].params.name, 'selector_action');
  assert.equal(host.sent[2].params.arguments.path, '/api/status');
  assert(!host.sent.some((message) => message.method === 'ui/message'));
});

test('accepts initial conversation only from the parent tool result, not presentation context or input', async (t) => {
  const host = fakeHost();
  t.after(host.close);
  await host.bridge.ready;
  host.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { threadId: 'spoofed' } } }, {});
  host.emit({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { threadId: 'presentation-only', theme: 'dark' } });
  host.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { threadId: 'input-is-not-host-identity' } } });
  assert.equal(host.bridge.initialThreadId, null);
  assert.equal(host.bridge.context.theme, 'dark');
  host.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { threadId: 'request-scoped-thread', entrypoint: 'thread' } } });
  assert.equal(host.bridge.initialThreadId, 'request-scoped-thread');
  assert.equal((await host.bridge.initialContext()).threadId, 'request-scoped-thread');
  host.emit({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { threadId: 'later-proxy-result' } } });
  assert.equal(host.bridge.initialThreadId, 'request-scoped-thread');
});

test('correlates concurrent responses even when they arrive out of order', async (t) => {
  const requests = [];
  const host = fakeHost({ handle(message) { requests.push(message); } });
  t.after(host.close);
  await host.bridge.ready;
  const first = host.bridge.request('/api/status');
  const second = host.bridge.request('/api/library');
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
  host.reply(requests[1], { structuredContent: { route: 'library' } });
  host.reply(requests[0], { structuredContent: { route: 'status' } });
  assert.equal((await (await first).json()).route, 'status');
  assert.equal((await (await second).json()).route, 'library');
});

test('requires declared server tool proxy support', async (t) => {
  const host = fakeHost({ capabilities: {} });
  t.after(host.close);
  await host.bridge.ready;
  await assert.rejects(host.bridge.request('/api/status'), /工具代理/);
  assert(!host.sent.some((message) => message.method === 'tools/call'));
});

test('propagates JSON-RPC failures and tool isError responses', async (t) => {
  const requests = [];
  const host = fakeHost({ handle(message) { requests.push(message); } });
  t.after(host.close);
  await host.bridge.ready;
  const denied = host.bridge.request('/api/status');
  const deniedAssertion = assert.rejects(denied, /Host denied this operation/);
  await new Promise(setImmediate);
  host.reject(requests[0], 'Host denied this operation');
  await deniedAssertion;
  const toolError = host.bridge.request('/api/library');
  const toolAssertion = assert.rejects(toolError, /Archive unavailable/);
  await new Promise(setImmediate);
  host.reply(requests[1], { isError: true, content: [{ type: 'text', text: 'Archive unavailable' }] });
  await toolAssertion;
});

test('decodes attachment bytes from private result metadata', async (t) => {
  const bytes = Buffer.from([0, 1, 2, 128, 255]);
  const host = fakeHost({ handle: () => ({
    structuredContent: { kind: 'binary', mimeType: 'image/png', fileName: 'image.png' },
    _meta: { base64: bytes.toString('base64') },
  }) });
  t.after(host.close);
  const response = await host.bridge.request('/api/asset?threadId=current&messageId=message&attachmentIndex=0');
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const action = host.sent.find((message) => message.method === 'tools/call');
  assert(!Object.hasOwn(action.params.arguments, 'token'));
});

test('restricts proxy requests to relative plugin API routes and supported methods', async (t) => {
  const host = fakeHost();
  t.after(host.close);
  await host.bridge.ready;
  await assert.rejects(host.bridge.request('https://other.example/api/status'), /本插件/);
  await assert.rejects(host.bridge.request('/not-an-api'), /本插件/);
  await assert.rejects(host.bridge.request('/api/status#fragment'), /本插件/);
  await assert.rejects(host.bridge.request('/api/status', { method: 'DELETE' }), /不受支持/);
  assert(!host.sent.some((message) => message.method === 'tools/call'));
});

test('uses host-mediated downloads only when supported', async (t) => {
  const unsupported = fakeHost();
  const supported = fakeHost({ capabilities: { serverTools: {}, downloadFile: {} }, handle: () => ({}) });
  t.after(unsupported.close);
  t.after(supported.close);
  const blob = new Blob(['zip bytes'], { type: 'application/zip' });
  await assert.rejects(unsupported.bridge.downloadFile(blob, 'excerpt.zip'), /不支持面板下载/);
  await supported.bridge.downloadFile(blob, '会话摘录.zip');
  const download = supported.sent.find((message) => message.method === 'ui/download-file');
  assert.equal(download.params.contents[0].type, 'resource');
  assert.equal(download.params.contents[0].resource.mimeType, 'application/zip');
  assert.equal(atob(download.params.contents[0].resource.blob), 'zip bytes');
  assert(!supported.sent.some((message) => message.method === 'ui/message'));
});

test('teardown clears pending RPCs, including an unanswered initialization', async () => {
  const host = fakeHost({ initialize: false });
  const assertion = assert.rejects(host.bridge.ready, /面板已关闭/);
  host.close();
  await assertion;
  const connected = fakeHost({ handle: () => undefined });
  await connected.bridge.ready;
  const pending = connected.bridge.request('/api/status');
  const pendingAssertion = assert.rejects(pending, /面板已关闭/);
  await new Promise(setImmediate);
  connected.close();
  await pendingAssertion;
});

test('reassembles chunked conversation and attachment results through host tools', async t => {
  const { createPanelTransfers } = await import('../src/panel-transfer.mjs');
  const transfers = createPanelTransfers({ chunkSize: 100 });
  const value = { content: [], structuredContent: { messages: ['中文🧬'.repeat(1000)] } };
  const host = fakeHost({ handle(message) {
    return transfers.read(message.params.arguments) || transfers.encode(value);
  } });
  t.after(host.close);
  assert.deepEqual(await (await host.bridge.request('/api/threads/example')).json(), value.structuredContent);
  assert.ok(host.sent.filter(message => message.method === 'tools/call').length > 10);
});
