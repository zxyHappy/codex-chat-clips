import { readFile } from 'node:fs/promises';
export const PROBE_URI = 'ui://codex-chat-clips/native-probe-v0.3.1.html';
export async function nativeProbeResource() {
  const script = await readFile(new URL('../vendor/native-probe-app.js', import.meta.url), 'utf8');
  return { uri: PROBE_URI, mimeType: 'text/html;profile=mcp-app', text: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>会话摘录 · 原生入口检测</title><style>body{font:16px system-ui;padding:32px;color:#173f2a}main{max-width:640px;margin:auto}code{overflow-wrap:anywhere}p{line-height:1.7}</style><main><h1>会话摘录 · 原生入口检测</h1><p id="probe-status">正在连接宿主…</p><p>当前会话：<code id="probe-context">等待工具结果…</code></p><p>此页面只验证真实客户端的原生入口，不读取或保存聊天内容。</p></main><script type="module">${script.replace(/<\/script/gi, match => match.replace('/', '\\/'))}</script></html>`, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } }, 'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'fullscreen' } } };
}
