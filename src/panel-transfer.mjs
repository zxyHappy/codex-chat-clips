import { randomBytes } from 'node:crypto';

// Bound every MCP stdout frame; image-heavy chats can exceed the host's frame limit.
export function createPanelTransfers({ chunkSize = 64 * 1024, maxBytes = 96 * 1024 * 1024, ttl = 120000, now = Date.now } = {}) {
  const pending = new Map();
  function prune() {
    for (const [id, entry] of pending) if (entry.expires <= now()) pending.delete(id);
  }
  function take(id, offset) {
    prune();
    const entry = pending.get(id);
    if (!entry || !Number.isSafeInteger(offset) || offset !== entry.offset) throw new Error('分块读取已过期或顺序无效，请重新打开面板。');
    const text = entry.text.slice(offset, offset + chunkSize);
    entry.offset += text.length;
    entry.expires = now() + ttl;
    const data = { kind: 'transport-chunk', id, offset, total: entry.text.length, nextOffset: entry.offset };
    if (entry.offset === entry.text.length) pending.delete(id);
    return { content: [], structuredContent: data, _meta: { part: text } };
  }
  return {
    read(args) {
      const url = new URL(args.path, 'http://chat-clips.local');
      if (!url.pathname.startsWith('/api/transport/')) return null;
      if (args.method !== 'GET' || args.body !== undefined || !/^\/api\/transport\/[a-f0-9]{48}$/.test(url.pathname) || !/^\d+$/.test(url.searchParams.get('offset') || '')) throw new Error('分块请求无效。');
      return take(url.pathname.split('/').pop(), Number(url.searchParams.get('offset')));
    },
    encode(result) {
      const text = JSON.stringify(result);
      if (text.length <= chunkSize) return result;
      prune();
      const bytes = Buffer.byteLength(text);
      if (bytes > maxBytes || bytes + [...pending.values()].reduce((sum, entry) => sum + entry.bytes, 0) > maxBytes) throw new Error('会话数据过大或正在读取其他大文件，请稍后重试或使用本地面板。');
      const id = randomBytes(24).toString('hex');
      pending.set(id, { text, bytes, offset: 0, expires: now() + ttl });
      return take(id, 0);
    },
  };
}
