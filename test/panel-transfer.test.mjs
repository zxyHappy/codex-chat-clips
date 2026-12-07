import test from 'node:test';
import assert from 'node:assert/strict';
import { createPanelTransfers } from '../src/panel-transfer.mjs';

test('large Unicode and binary responses round-trip in bounded MCP frames', () => {
  const transfers = createPanelTransfers();
  const value = { content: [], structuredContent: { messages: ['蛋白质🧬'.repeat(1000000)] }, _meta: { base64: 'a'.repeat(8000000) } };
  let part = transfers.encode(value);
  const parts = [];
  let finalPath;
  while (true) {
    assert.ok(Buffer.byteLength(JSON.stringify(part)) < 512 * 1024);
    parts.push(part._meta.part);
    const chunk = part.structuredContent;
    finalPath = `/api/transport/${chunk.id}?offset=${chunk.nextOffset}`;
    if (chunk.nextOffset === chunk.total) break;
    part = transfers.read({ method: 'GET', path: finalPath });
  }
  assert.deepEqual(JSON.parse(parts.join('')), value);
  assert.throws(() => transfers.read({ method: 'GET', path: finalPath }), /过期/);
});
test('transfers reject missing handles, wrong offsets, expiration and capacity overflow', () => {
  let time = 0;
  const transfers = createPanelTransfers({ chunkSize: 10, maxBytes: 300, ttl: 10, now: () => time });
  assert.deepEqual(transfers.encode({ ok: 1 }), { ok: 1 });
  const first = transfers.encode({ text: 'x'.repeat(100) }).structuredContent;
  const route = `/api/transport/${first.id}`;
  assert.throws(() => transfers.read({ method: 'GET', path: `${route}?offset=0` }), /顺序/);
  assert.throws(() => transfers.read({ method: 'POST', path: `${route}?offset=10` }), /无效/);
  assert.throws(() => transfers.encode({ text: 'x'.repeat(300) }), /过大/);
  assert.equal(transfers.read({ method: 'GET', path: '/api/status' }), null);
  time = 11;
  assert.throws(() => transfers.read({ method: 'GET', path: `${route}?offset=10` }), /过期/);
  assert.throws(() => createPanelTransfers().read({ method: 'GET', path: `${route}?offset=10` }), /过期/);
});
