import { readFile } from 'node:fs/promises';

export const PANEL_URI = 'ui://codex-chat-clips/selector-v0.3.1.html';
export const PANEL_MIME = 'text/html;profile=mcp-app';
export const panelToolMeta = {
  ui: { resourceUri: PANEL_URI },
  'openai/ui': { entrypoints: [{ type: 'thread' }] },
};

const safeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
function checkedId(value) {
  if (typeof value !== 'string' || !safeId.test(value)) throw new Error('会话 ID 无效。');
  return value;
}

function turnMetadata(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

// A panel is tied to the call that opens it; process startup state is not focus state.
export function resolveThreadId(args, meta, { allowEnv = false, envThreadId } = {}) {
  if (args?.threadId !== undefined) return checkedId(args.threadId);
  for (const key of ['threadId', 'openai/threadId', 'openai/thread_id', 'codexThreadId', 'codex_thread_id', 'thread_id']) {
    if (meta?.[key] !== undefined && meta[key] !== null) return checkedId(meta[key]);
  }
  const turn = turnMetadata(meta?.['x-codex-turn-metadata']);
  if (turn?.thread_id !== undefined && turn.thread_id !== null) return checkedId(turn.thread_id);
  if (meta?.thread?.id !== undefined && meta.thread.id !== null) return checkedId(meta.thread.id);
  if (allowEnv && envThreadId !== undefined && envThreadId !== null) return checkedId(envThreadId);
  return null;
}

function inlineScript(source) {
  return source.replace(/<\/script/gi, match => match.replace('/', '\\/'));
}

export async function panelResource() {
  const publicRoot = new URL('../public/', import.meta.url);
  const [template, css, bridge, app] = await Promise.all(
    ['index.html', 'style.css', 'host-bridge.js', 'app.js'].map(file => readFile(new URL(file, publicRoot), 'utf8')),
  );
  const stylesheet = /<link\b(?=[^>]*\brel=["']stylesheet["'])(?=[^>]*\bhref=["']\/?style\.css["'])[^>]*>/i;
  const application = /<script\b(?=[^>]*\bsrc=["']\/?app\.js["'])[^>]*>\s*<\/script\s*>/i;
  if (!stylesheet.test(template) || !application.test(template)) throw new Error('会话面板模板入口不匹配，无法创建完整面板。');
  const html = template
    .replace(stylesheet, () => `<style>${css.replace(/<\/style/gi, match => match.replace('/', '\\/'))}</style>`)
    .replace(application, () => `<script type="module">\nwindow.__CHAT_CLIPS_PANEL__ = true;\n${inlineScript(bridge)}\n${inlineScript(app)}\n</script>`);
  if (/<script\b[^>]*\bsrc\s*=|<link\b[^>]*\bhref\s*=/i.test(html)) throw new Error('会话面板仍包含外部依赖，无法作为独立资源提供。');
  return {
    uri: PANEL_URI,
    mimeType: PANEL_MIME,
    text: html,
    _meta: { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } }, 'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'fullscreen' } },
  };
}
