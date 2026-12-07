/* Injected only into the MCP App resource. The ordinary localhost page uses HTTP. */
(() => {
  'use strict';
  const PROTOCOL_VERSION = '2026-01-26';
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  let hostCapabilities = {};
  let hostContext = {};
  let initialThreadId = null;
  let initialResultSeen = false;
  let toolInput = {};
  let resolveInitialResult;
  const initialResult = new Promise((resolve) => { resolveInitialResult = resolve; });

  function post(message) {
    if (closed) throw new Error('会话面板连接已关闭，请重新打开面板');
    window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  }
  function requestRpc(method, params, timeoutMs = 120000) {
    if (closed) return Promise.reject(new Error('会话面板连接已关闭，请重新打开面板'));
    const id = `chat-clips-${++nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(method === 'ui/initialize' ? '宿主未响应面板初始化，请重新打开会话面板' : '宿主请求超时，请稍后重试'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { post({ id, method, params }); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  }
  function close() {
    closed = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('会话面板已关闭'));
    }
    pending.clear();
    resolveInitialResult({ threadId: initialThreadId });
    window.removeEventListener('message', receive);
  }
  function receive(event) {
    if (event.source !== window.parent || closed) return;
    const message = event.data;
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') return;
    if (Object.hasOwn(message, 'id') && !message.method) {
      const request = pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message || '宿主拒绝了请求'));
      else if (Object.hasOwn(message, 'result')) request.resolve(message.result);
      else request.reject(new Error('宿主返回了无效响应'));
      return;
    }
    if (Object.hasOwn(message, 'id') && message.method) {
      if (message.method === 'ping') post({ id: message.id, result: {} });
      else if (message.method === 'ui/resource-teardown') {
        post({ id: message.id, result: {} });
        window.dispatchEvent(new Event('chat-clips-host-teardown'));
        close();
      } else post({ id: message.id, error: { code: -32601, message: 'Method not supported by Chat Clips' } });
      return;
    }
    const params = message.params || {};
    if (message.method === 'ui/notifications/tool-input') toolInput = params.arguments || {};
    else if (message.method === 'ui/notifications/tool-result') {
      if (!initialResultSeen) {
        initialResultSeen = true;
        const scopedId = params.structuredContent?.threadId;
        initialThreadId = typeof scopedId === 'string' && scopedId.trim() ? scopedId : null;
        resolveInitialResult({ threadId: initialThreadId, isError: Boolean(params.isError) });
      }
    } else if (message.method === 'ui/notifications/host-context-changed') {
      hostContext = { ...hostContext, ...params };
      // Host context describes presentation. It is not a source of conversation IDs.
      window.dispatchEvent(new CustomEvent('chat-clips-host-context', { detail: hostContext }));
    }
  }
  window.addEventListener('message', receive);

  const ready = requestRpc('ui/initialize', {
    protocolVersion: PROTOCOL_VERSION,
    appInfo: { name: 'codex-chat-clips', version: '0.3.1' },
    appCapabilities: {},
  }, 20000).then((result) => {
    if (!result || result.protocolVersion !== PROTOCOL_VERSION || !result.hostCapabilities) throw new Error('宿主没有返回受支持的 MCP Apps 初始化信息');
    hostCapabilities = result.hostCapabilities;
    hostContext = result.hostContext || {};
    post({ method: 'ui/notifications/initialized' });
    return { hostCapabilities, hostContext };
  });
  // app.js handles this rejection after the document has been parsed.
  ready.catch(() => {});

  function toolError(result) {
    const text = (result?.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    return new Error(text || result?.structuredContent?.error || '插件工具请求失败');
  }
  function binaryResponse(result, data) {
    const base64 = result._meta?.base64 ?? data.base64;
    if (typeof base64 !== 'string') throw new Error('附件响应缺少文件内容');
    const decoded = atob(base64);
    const bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index);
    const headers = { 'Content-Type': data.mimeType || 'application/octet-stream' };
    return new Response(bytes, { status: 200, headers });
  }
  async function request(path, options = {}) {
    await ready;
    if (!hostCapabilities.serverTools) throw new Error('当前宿主未提供会话面板的工具代理能力');
    const parsed = new URL(path, 'https://chat-clips.invalid');
    if (parsed.origin !== 'https://chat-clips.invalid' || !parsed.pathname.startsWith('/api/') || parsed.hash) throw new Error('面板只能访问本插件的 API');
    const method = (options.method || 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(method)) throw new Error('此操作不受支持');
    const args = { method, path: parsed.pathname + parsed.search };
    if (options.body !== undefined) args.body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
    let result = await requestRpc('tools/call', { name: 'selector_action', arguments: args });
    if (result?.structuredContent?.kind === 'transport-chunk') {
      const first = result.structuredContent;
      const parts = [];
      let offset = 0;
      while (true) {
        if (result?.isError) throw toolError(result);
        const chunk = result?.structuredContent;
        const part = result?._meta?.part;
        if (chunk?.kind !== 'transport-chunk' || chunk.id !== first.id || chunk.total !== first.total || chunk.offset !== offset || typeof part !== 'string' || !part.length || chunk.nextOffset !== offset + part.length || chunk.nextOffset > first.total) throw new Error('分块数据不完整，请重新打开面板');
        parts.push(part);
        offset = chunk.nextOffset;
        if (offset === first.total) break;
        result = await requestRpc('tools/call', { name: 'selector_action', arguments: {
          method: 'GET', path: `/api/transport/${first.id}?offset=${offset}`,
        } });
      }
      result = JSON.parse(parts.join(''));
    }
    if (result?.isError) throw toolError(result);
    const data = result?.structuredContent;
    if (!data || typeof data !== 'object') throw new Error('插件没有返回结构化响应');
    if (data.kind === 'binary' || Object.hasOwn(data, 'base64')) return binaryResponse(result, data);
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }
  async function downloadFile(blob, fileName) {
    await ready;
    if (!hostCapabilities.downloadFile) throw new Error('当前宿主不支持面板下载，请使用已保存的本地文件');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 16384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
    const result = await requestRpc('ui/download-file', { contents: [{ type: 'resource', resource: {
      uri: `file:///${encodeURIComponent(fileName || '会话摘录.zip')}`,
      mimeType: blob.type || 'application/octet-stream',
      blob: btoa(binary),
    } }] });
    if (result?.isError) throw new Error('宿主未完成文件下载，文件仍保存在本地');
  }
  async function openLink(url) {
    await ready;
    if (!hostCapabilities.openLinks) throw new Error('当前宿主不支持从面板打开外部链接');
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('仅支持打开网页链接');
    const result = await requestRpc('ui/open-link', { url: parsed.href });
    if (result?.isError) throw new Error('宿主未能打开链接');
  }
  window.chatClipsHost = Object.freeze({
    ready, request, downloadFile, openLink,
    get initialThreadId() { return initialThreadId; },
    get toolInput() { return toolInput; },
    get context() { return hostContext; },
    get canDownload() { return Boolean(hostCapabilities.downloadFile); },
    async initialContext(timeoutMs = 1500) {
      if (initialResultSeen) return { threadId: initialThreadId };
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ threadId: null }), timeoutMs);
        initialResult.then((value) => { clearTimeout(timer); resolve(value); });
      });
    },
  });
  window.addEventListener('beforeunload', close, { once: true });
})();
