import { mkdirSync, appendFileSync, statSync, renameSync } from 'node:fs';
import path from 'node:path';
import { resolvePaths } from './paths.mjs';

// Only routing metadata: never arguments, results, tokens or conversation text.
export function diagnostic(event) {
  if (process.env.CHAT_CLIPS_DIAGNOSTICS !== '1') return;
  try {
    const directory = resolvePaths().dataRoot;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'mcp-diagnostics.jsonl');
    try { if (statSync(file).size > 1024 * 1024) renameSync(file, `${file}.previous`); } catch {}
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event }) + '\n', { mode: 0o600 });
  } catch { /* Diagnostics must not prevent startup. */ }
}

export function observingTransport(transport) {
  const methods = new Map();
  return {
    async start() {
      transport.onmessage = (message, extra) => {
        if (message.method) {
          if (message.id !== undefined) methods.set(message.id, message.method);
          diagnostic({ event: 'request', method: message.method, ...(message.method === 'initialize' ? { requestedVersion: String(message.params?.protocolVersion || '').slice(0, 32) } : {}) });
        }
        this.onmessage?.(message, extra);
      };
      transport.onerror = error => this.onerror?.(error);
      transport.onclose = () => { diagnostic({ event: 'closed' }); this.onclose?.(); };
      return transport.start();
    },
    async send(message, options) {
      const method = methods.get(message.id);
      if (method) {
        methods.delete(message.id);
        diagnostic({ event: message.error ? 'rpc-error' : 'response', method, ...(message.result?.protocolVersion ? { selectedVersion: message.result.protocolVersion } : {}), ...(message.error ? { code: message.error.code } : {}) });
      }
      return transport.send(message, options);
    },
    close() { return transport.close(); },
  };
}
