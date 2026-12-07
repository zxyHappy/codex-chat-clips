import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';

const execFileAsync = promisify(execFile);
const PREAMBLE = '以下为用户和codex的对话信息';
const MAX_LOCAL_BYTES = 100 * 1024 * 1024;
const MAX_REMOTE_BYTES = 25 * 1024 * 1024;
const MAX_EMBEDDED_BYTES = 25 * 1024 * 1024;
const IMAGE_MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif', 'image/bmp': '.bmp', 'image/tiff': '.tiff', 'image/x-icon': '.ico', 'image/vnd.microsoft.icon': '.ico' };
const GAP = '\n\n> 本消息中间内容未选入。\n\n';
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|heic)$/i;
const FILE_EXT = /\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|txt|md|json|zip|tar|gz|7z|mp[34]|wav|ogg|mov|webm|ipynb|tex|bib|ris)$/i;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const cleanLabel = value => String(value ?? '').replace(/[\r\n]+/g, ' ').trim();

function unescapeDestination(value) {
  return value.replace(/\\([\\()\[\] <>])/g, '$1').replace(/&amp;/g, '&');
}

// Identify Markdown destinations without touching fenced or inline code. Original
// offsets are retained so rewriting changes destinations only, never prose/code.
export function extractLinks(text) {
  const links = [];
  let i = 0;
  let fence = null;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart) {
      const lineEnd = text.indexOf('\n', i);
      const line = text.slice(i, lineEnd < 0 ? text.length : lineEnd);
      const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (match) {
        const marker = match[1];
        if (!fence) fence = marker;
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
        i = lineEnd < 0 ? text.length : lineEnd + 1;
        lineStart = true;
        continue;
      }
      if (fence) {
        i = lineEnd < 0 ? text.length : lineEnd + 1;
        continue;
      }
      // Reference destinations are rewritten in place, leaving the labels and
      // references themselves intact.
      const definition = /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/.exec(line);
      if (definition) {
        const raw = definition[1] ?? definition[2];
        const offset = line.indexOf(raw, line.indexOf(']:') + 2);
        links.push({ url: unescapeDestination(raw), start: i + offset, end: i + offset + raw.length, kind: 'file', label: '' });
        i = lineEnd < 0 ? text.length : lineEnd + 1;
        continue;
      }
    }
    const ch = text[i];
    lineStart = ch === '\n';
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') {
      let end = i + 1;
      while (text[end] === '`') end++;
      const marker = text.slice(i, end);
      const close = text.indexOf(marker, end);
      if (close >= 0) { i = close + marker.length; continue; }
      i = end;
      continue;
    }
    const image = ch === '!' && text[i + 1] === '[';
    const bracket = image ? i + 1 : i;
    if (text[bracket] === '[') {
      let j = bracket + 1;
      let depth = 1;
      for (; j < text.length && depth; j++) {
        if (text[j] === '\\') j++;
        else if (text[j] === '[') depth++;
        else if (text[j] === ']') depth--;
      }
      if (!depth && text[j] === '(') {
        let start = j + 1;
        while (/[ \t\n]/.test(text[start] ?? '') && start < text.length) start++;
        let end = start;
        if (text[start] === '<') {
          start++;
          end = text.indexOf('>', start);
          if (end < 0) { i++; continue; }
        } else {
          let nesting = 0;
          while (end < text.length) {
            if (text[end] === '\\') { end += 2; continue; }
            if (text[end] === '(') nesting++;
            else if (text[end] === ')') { if (!nesting) break; nesting--; }
            else if (/\s/.test(text[end]) && !nesting) break;
            end++;
          }
        }
        if (end > start) {
          links.push({ url: unescapeDestination(text.slice(start, end)), start, end, kind: image ? 'image' : 'file', label: text.slice(bracket + 1, j - 1) });
          i = end + 1;
          continue;
        }
      }
    }
    if (ch === '<') {
      const end = text.indexOf('>', i + 1);
      const destination = end < 0 ? '' : text.slice(i + 1, end);
      if (/^(?:https?:\/\/|file:\/\/\/)/i.test(destination)) {
        links.push({ url: destination, start: i + 1, end, kind: 'file', label: '' });
        i = end + 1;
        continue;
      }
    }
    i++;
  }
  return links;
}

function isAttachmentLink(link) {
  if (/^data:/i.test(link.url)) return link.kind === 'image' && /^data:image\//i.test(link.url);
  if (!/^(?:https?:)?\/\//i.test(link.url)) return !/^(?:mailto:|tel:|#|javascript:|data:)/i.test(link.url);
  let pathname;
  try { pathname = new URL(link.url.startsWith('//') ? `https:${link.url}` : link.url).pathname; } catch { return false; }
  return link.kind === 'image' || IMAGE_EXT.test(pathname) || FILE_EXT.test(pathname);
}

function validRanges(text, ranges) {
  if (ranges == null || (Array.isArray(ranges) && ranges.length === 0)) return [{ start: 0, end: text.length }];
  if (!Array.isArray(ranges)) throw error('选区范围格式无效。');
  const result = [];
  const splitsSurrogate = n => n > 0 && n < text.length && /[\uD800-\uDBFF]/.test(text[n - 1]) && /[\uDC00-\uDFFF]/.test(text[n]);
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const { start, end } = range ?? {};
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length || splitsSurrogate(start) || splitsSurrogate(end)) throw error('选区超出消息范围，或分割了 Unicode 字符。');
    if (result.length && start <= result.at(-1).end) result.at(-1).end = Math.max(result.at(-1).end, end);
    else result.push({ start, end });
  }
  return result;
}

function normalizeTimestamp(value) {
  if (value == null || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function buildRecord(thread, request, { id = null, createdAt = null } = {}) {
  if (!thread?.id || !Array.isArray(thread.messages)) throw error('来源会话格式无效。');
  if (!Array.isArray(request?.selections) || !request.selections.length) throw error('请先选择至少一条消息。');
  const sourceMessages = new Map(thread.messages.map((message, index) => [message.id, { message, index }]));
  const selected = new Map();
  for (const selection of request.selections) {
    if (!sourceMessages.has(selection?.messageId)) throw error('所选消息不在当前会话快照中，请刷新后重新选择。');
    if (selected.has(selection.messageId)) throw error('同一条消息不能重复选择，请将段落合并到该消息的选区中。');
    selected.set(selection.messageId, selection);
  }
  const timezone = request.timezone || 'Asia/Tokyo';
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }).format(); } catch { throw error('显示时区无效。'); }
  const assets = [];
  const assetByUrl = new Map();
  const messages = [...selected.keys()].map(messageId => {
    const { message, index } = sourceMessages.get(messageId);
    if (!['user', 'assistant'].includes(message.role)) throw error('只能保存用户和 Codex 的可见消息。');
    const originalText = String(message.text ?? '');
    const ranges = validRanges(originalText, selected.get(messageId).ranges);
    const originalLinks = extractLinks(originalText);
    const segments = ranges.map(range => {
      const text = originalText.slice(range.start, range.end);
      const links = extractLinks(text).filter(link => originalLinks.some(original => original.start === range.start + link.start && original.end === range.start + link.end));
      return { ...range, text, links };
    });
    const excerpt = ranges.length !== 1 || ranges[0].start !== 0 || ranges[0].end !== originalText.length;
    const selectedLinks = segments.flatMap(segment => segment.links).filter(isAttachmentLink);
    const attachmentCandidates = selectedLinks.map(link => ({ kind: link.kind, url: link.url, name: link.label || undefined, origin: 'text' }));
    for (const attachment of message.attachments ?? []) {
      if (typeof attachment?.url !== 'string') continue;
      const selectedInText = selectedLinks.some(link => link.url === attachment.url);
      const structured = attachment.origin === 'structured' || (!attachment.origin && !originalText.includes(attachment.url));
      if (selectedInText || (!excerpt && structured)) attachmentCandidates.push(attachment);
    }
    const attachmentIds = [];
    for (const attachment of attachmentCandidates) {
      if (!attachment.url || attachment.url.startsWith('#')) continue;
      let asset = assetByUrl.get(attachment.url);
      if (!asset) {
        asset = { id: `asset-${assets.length + 1}`, kind: attachment.kind === 'image' ? 'image' : 'file', originalUrl: attachment.url, name: cleanLabel(attachment.name) || guessName(attachment.url), relativePath: null, sha256: null, size: null, mimeType: null, status: 'pending' };
        assets.push(asset);
        assetByUrl.set(attachment.url, asset);
      }
      if (!attachmentIds.includes(asset.id)) attachmentIds.push(asset.id);
    }
    return { id: message.id, role: message.role, timestamp: normalizeTimestamp(message.timestamp), channel: message.channel ?? null, sourceOrder: message.sourceOrder ?? index, sourcePosition: index, partial: Boolean(message.partial), excerpt, sourceTextSha256: sha256(originalText), selectedRanges: ranges, segments, text: segments.map(segment => segment.text).join(GAP), attachmentIds };
  }).sort((a, b) => a.sourcePosition - b.sourcePosition);
  const warnings = [...new Set((Array.isArray(thread.warnings) ? thread.warnings : []).filter(warning => typeof warning === 'string'))];
  if (messages.some(message => !message.timestamp)) warnings.push('部分消息没有可用的原始时间，已标为“时间未知”。');
  if (messages.some(message => message.partial)) warnings.push('记录中包含尚未完成的回复快照。');
  return { schemaVersion: '1.0.0', id, title: cleanLabel(request.title) || `${cleanLabel(thread.title) || '会话'} · 摘录`, preamble: PREAMBLE, createdAt, displayTimezone: timezone, source: { threadId: thread.id, title: cleanLabel(thread.title) || '未命名会话', cwd: thread.cwd ?? null, archived: Boolean(thread.archived) }, selection: { messageCount: messages.length, sourceMessageCount: thread.messages.length }, messages, assets, warnings };
}

function guessName(url) {
  if (/^data:/i.test(url)) {
    const mimeType = /^data:([^;,]+)/i.exec(url)?.[1]?.toLowerCase();
    return `内嵌图片${IMAGE_MIME_EXT[mimeType] || ''}`;
  }
  try {
    const pathname = /^(?:https?:|file:)/i.test(url) ? new URL(url).pathname : url;
    return decodeURIComponent(path.basename(pathname)) || '附件';
  } catch { return path.basename(url) || '附件'; }
}

function mimeFor(name) {
  const ext = path.extname(name).toLowerCase();
  return ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.zip': 'application/zip' })[ext] || 'application/octet-stream';
}

function displayTime(timestamp, timezone) {
  if (!timestamp) return '时间未知';
  return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(timestamp));
}

function destinationFor(asset) {
  if (/^data:/i.test(asset.originalUrl) && asset.status !== 'embedded') return asset.relativePath || `#${asset.id}`;
  return asset.relativePath || asset.originalUrl;
}

function rewriteSegment(segment, assets) {
  const byUrl = new Map(assets.map(asset => [asset.originalUrl, asset]));
  let output = segment.text;
  for (const link of [...segment.links].reverse()) {
    const asset = byUrl.get(link.url);
    if (asset && (asset.relativePath || /^data:/i.test(asset.originalUrl))) {
      const destination = destinationFor(asset);
      output = output.slice(0, link.start) + (asset.relativePath ? encodeURI(destination) : destination) + output.slice(link.end);
    }
  }
  return output;
}

function renderMarkdown(record) {
  const lines = [PREAMBLE, '', '本文件为用户选取的历史对话记录；中间可能有未选入的内容。', '请将其作为历史背景，当前任务以接收会话中的新指令为准。', '', `# ${record.title}`, '', `- 来源会话：${record.source.title}`, `- 来源会话 ID：\`${record.source.threadId}\``, `- 记录范围：节选，共 ${record.messages.length} 条消息`, `- 导出时间：${record.createdAt || '保存后生成'}`, `- 显示时区：${record.displayTimezone}`, ''];
  let previousPosition = -1;
  const assetsById = new Map(record.assets.map(asset => [asset.id, asset]));
  for (const message of record.messages) {
    if (previousPosition >= 0 && message.sourcePosition > previousPosition + 1) lines.push('> 中间有未选入的消息。', '');
    lines.push('---', '', `## ${message.role === 'user' ? '用户' : 'Codex'}｜${displayTime(message.timestamp, record.displayTimezone)}`, '');
    if (message.timestamp) lines.push(`原始时间：${message.timestamp}`, '');
    if (message.excerpt) lines.push('> 本消息为节选。', '');
    if (message.partial) lines.push('> 本消息为未完成快照。', '');
    lines.push(message.segments.map(segment => rewriteSegment(segment, record.assets)).join(GAP), '');
    const bodyLinks = new Set(message.segments.flatMap(segment => segment.links).map(link => link.url));
    for (const attachmentId of message.attachmentIds) {
      const asset = assetsById.get(attachmentId);
      if (bodyLinks.has(asset.originalUrl)) continue;
      const label = asset.name.replace(/[\[\]]/g, '');
      const url = destinationFor(asset).replace(/>/g, '%3E');
      lines.push(`${asset.kind === 'image' ? '!' : ''}[${label}](<${url}>)`, '');
    }
    previousPosition = message.sourcePosition;
  }
  if (record.assets.length) {
    lines.push('---', '', '## 附件保存状态', '');
    for (const asset of record.assets) {
      const status = { copied: '已保存本地副本', downloaded: '已下载副本', embedded: '保留原始内嵌图片', 'link-only': '仅保留网络链接', 'linked-local': '仅保留原本地路径', missing: '原文件不存在', unavailable: '无法保存附件', blocked: '未下载此地址', 'too-large': '附件超过大小限制', pending: '待保存' }[asset.status] || asset.status;
      lines.push(`- ${cleanLabel(asset.name)}：${status}${asset.error ? `（${cleanLabel(asset.error)}）` : ''}`);
    }
    lines.push('');
  }
  if (record.warnings.length) lines.push('## 记录说明', '', ...record.warnings.map(warning => `- ${warning}`), '');
  return lines.join('\n');
}

function publicAddress(address) {
  if (address.startsWith('::ffff:')) return publicAddress(address.slice(7));
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 0 && c === 2))) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    return !(/^(?:::|f[cd]|fe[89ab]|ff|2001:db8)/.test(lower));
  }
  return false;
}

async function fetchPublic(urlString, redirects = 0) {
  const url = new URL(urlString);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw error('仅支持无凭证的 HTTP(S) 附件地址。');
  if (redirects > 3) throw error('附件重定向次数过多。');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname) ? [{ address: hostname, family: isIP(hostname) }] : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) throw error('不下载本机、内网或保留地址的远程附件。');
  const pinned = addresses[0];
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      headers: { 'User-Agent': 'Codex-Chat-Clips/0.1', Accept: '*/*' },
      lookup: (_host, options, callback) => options?.all ? callback(null, [pinned]) : callback(null, pinned.address, pinned.family),
    }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        resolve(fetchPublic(new URL(response.headers.location, url).href, redirects + 1));
        return;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) { response.resume(); reject(error(`服务器返回 HTTP ${response.statusCode}。`)); return; }
      if (Number(response.headers['content-length']) > MAX_REMOTE_BYTES) { response.destroy(); reject(error('远程附件超过 25 MiB 限制。')); return; }
      const chunks = [];
      let total = 0;
      response.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_REMOTE_BYTES) { response.destroy(error('远程附件超过 25 MiB 限制。')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve({ bytes: Buffer.concat(chunks), mimeType: response.headers['content-type']?.split(';')[0] || 'application/octet-stream' }));
    });
    request.setTimeout(15000, () => request.destroy(error('下载附件超时。')));
    const deadline = setTimeout(() => request.destroy(error('下载附件超时。')), 20000);
    request.once('close', () => clearTimeout(deadline));
    request.on('error', reject);
  });
}

async function localPath(url, cwd) {
  if (/^file:/i.test(url)) return fileURLToPath(new URL(url));
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !path.isAbsolute(url)) return null;
  let value = url;
  try { value = decodeURIComponent(value); } catch { /* literal percent signs */ }
  if (value === '~') value = homedir();
  else if (value.startsWith('~/')) value = path.join(homedir(), value.slice(2));
  const candidate = path.isAbsolute(value) ? value : cwd ? path.resolve(cwd, value) : null;
  if (!candidate) return null;
  try { await fs.stat(candidate); return candidate; } catch { return candidate.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/, ''); }
}

function decodeEmbeddedImage(url) {
  const comma = url.indexOf(',');
  if (comma < 0) throw error('内嵌图片缺少数据内容。');
  const header = /^data:(image\/[a-z0-9.+-]+);base64$/i.exec(url.slice(0, comma));
  if (!header || !IMAGE_MIME_EXT[header[1].toLowerCase()]) throw error('仅保存 PNG、JPEG、GIF、WebP、AVIF、BMP、TIFF 或 ICO 格式的 Base64 内嵌图片。');
  const mimeType = header[1].toLowerCase();
  if (url.length - comma - 1 > Math.ceil(MAX_EMBEDDED_BYTES / 3) * 4 + 1024) throw error('内嵌图片超过 25 MiB 限制。');
  const payload = url.slice(comma + 1).replace(/[\r\n\t ]/g, '');
  if (!payload || payload.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) throw error('内嵌图片的 Base64 数据无效。');
  const bytes = Buffer.from(payload, 'base64');
  if (!bytes.length || bytes.length > MAX_EMBEDDED_BYTES) throw error('内嵌图片超过 25 MiB 限制。');
  const ascii = (start, end) => bytes.toString('ascii', start, end);
  const signatures = {
    'image/png': () => bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    'image/jpeg': () => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    'image/gif': () => ['GIF87a', 'GIF89a'].includes(ascii(0, 6)),
    'image/webp': () => ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP',
    'image/avif': () => ascii(4, 8) === 'ftyp' && /(?:avif|avis)/.test(ascii(8, Math.min(bytes.length, 32))),
    'image/bmp': () => ascii(0, 2) === 'BM',
    'image/tiff': () => ['49492a00', '4d4d002a'].includes(bytes.subarray(0, 4).toString('hex')),
    'image/x-icon': () => bytes.subarray(0, 4).toString('hex') === '00000100',
    'image/vnd.microsoft.icon': () => bytes.subarray(0, 4).toString('hex') === '00000100',
  };
  if (!signatures[mimeType]()) throw error('内嵌图片内容与声明的 MIME 类型不符。');
  return { bytes, mimeType };
}

async function prepareAssets(record, request, directory = null) {
  const dedup = new Map();
  for (const asset of record.assets) {
    if (/^data:/i.test(asset.originalUrl)) {
      try {
        const result = decodeEmbeddedImage(asset.originalUrl);
        Object.assign(asset, { mimeType: result.mimeType, size: result.bytes.length, sha256: sha256(result.bytes) });
        if (request.copyAssets === false) asset.status = 'embedded';
        else if (!directory) asset.status = 'pending';
        else { await persistAsset(asset, result.bytes, result.mimeType, directory, dedup); asset.status = 'copied'; }
      } catch (failure) {
        asset.status = /超过/.test(failure.message) ? 'too-large' : 'unavailable';
        asset.error = failure.message;
      }
    } else if (/^(?:https?:)?\/\//i.test(asset.originalUrl)) {
      if (!request.downloadRemote) { asset.status = 'link-only'; continue; }
      if (!directory) { asset.status = 'pending'; continue; }
      try {
        const result = await fetchPublic(asset.originalUrl.startsWith('//') ? `https:${asset.originalUrl}` : asset.originalUrl);
        await persistAsset(asset, result.bytes, result.mimeType, directory, dedup);
        asset.status = 'downloaded';
      } catch (failure) {
        asset.status = /内网|本机|保留地址|无凭证/.test(failure.message) ? 'blocked' : /超过/.test(failure.message) ? 'too-large' : 'unavailable';
        asset.error = failure.message;
      }
    } else {
      let sourcePath;
      try { sourcePath = await localPath(asset.originalUrl, record.source.cwd); } catch (failure) { asset.status = 'unavailable'; asset.error = failure.message; }
      if (!sourcePath && asset.status === 'pending') { asset.status = 'unavailable'; asset.error = '此链接无法解析为本地文件。'; }
      if (sourcePath) {
        asset.sourcePath = sourcePath;
        try {
          const stats = await fs.stat(sourcePath);
          if (!stats.isFile()) { asset.status = 'unavailable'; asset.error = '只保存普通文件，不复制目录或设备。'; }
          else if (stats.size > MAX_LOCAL_BYTES) { asset.status = 'too-large'; asset.error = '本地附件超过 100 MiB 限制。'; }
          else if (request.copyAssets === false) asset.status = 'linked-local';
          else if (!directory) asset.status = 'pending';
          else {
            const bytes = await fs.readFile(sourcePath);
            if (bytes.length > MAX_LOCAL_BYTES) throw error('本地附件超过 100 MiB 限制。');
            await persistAsset(asset, bytes, mimeFor(sourcePath), directory, dedup);
            asset.status = 'copied';
          }
        } catch (failure) {
          asset.status = failure.code === 'ENOENT' ? 'missing' : /超过/.test(failure.message) ? 'too-large' : 'unavailable';
          asset.error = failure.code === 'ENOENT' ? '原文件不存在或无法访问。' : failure.message;
        }
      }
    }
    if (['missing', 'unavailable', 'blocked', 'too-large'].includes(asset.status)) record.warnings.push(`附件“${asset.name}”未保存副本：${asset.error}`);
  }
}

async function persistAsset(asset, bytes, mimeType, directory, dedup) {
  const hash = sha256(bytes);
  let relativePath = dedup.get(hash);
  if (!relativePath) {
    const rawExtension = path.extname(asset.sourcePath || guessName(asset.originalUrl)).replace(/[^.a-zA-Z0-9]/g, '').slice(0, 12);
    const extension = rawExtension || ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'application/pdf': '.pdf' })[mimeType] || '.bin';
    relativePath = `assets/${hash}${extension}`;
    await fs.mkdir(path.join(directory, 'assets'), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, relativePath), bytes, { flag: 'wx', mode: 0o600 });
    dedup.set(hash, relativePath);
  }
  Object.assign(asset, { relativePath, sha256: hash, size: bytes.length, mimeType });
}

function metadata(record, root) {
  const directory = path.join(root, record.id);
  return { id: record.id, title: record.title, createdAt: record.createdAt, messageCount: record.messages.length, attachmentCount: record.assets.length, markdownPath: path.join(directory, 'conversation.md'), jsonPath: path.join(directory, 'conversation.json'), directory, warnings: record.warnings };
}

function validateId(id) {
  if (typeof id !== 'string' || !/^clip-[A-Za-z0-9-]{12,120}$/.test(id)) throw error('摘录 ID 无效。');
  return id;
}

export function createArchiveStore({ root }) {
  if (!root || !path.isAbsolute(root)) throw error('存档目录必须是绝对路径。');
  async function read(id) {
    validateId(id);
    const directory = path.join(root, id);
    let record;
    let markdown;
    try {
      [record, markdown] = await Promise.all([fs.readFile(path.join(directory, 'conversation.json'), 'utf8').then(JSON.parse), fs.readFile(path.join(directory, 'conversation.md'), 'utf8')]);
    } catch (failure) {
      if (failure.code === 'ENOENT') throw error('找不到这份摘录。', 404);
      throw failure;
    }
    if (record.id !== id || record.schemaVersion !== '1.0.0' || !Array.isArray(record.messages)) throw error('摘录文件格式无效。');
    return { record, markdown, ...metadata(record, root) };
  }
  return {
    async preview(thread, request) {
      const record = buildRecord(thread, request);
      await prepareAssets(record, request);
      return { markdown: renderMarkdown(record), messageCount: record.messages.length, attachmentCount: record.assets.length, warnings: record.warnings };
    },
    async save(thread, request) {
      const createdAt = new Date().toISOString();
      const id = `clip-${createdAt.replace(/\D/g, '')}-${randomUUID().slice(0, 8)}`;
      const record = buildRecord(thread, request, { id, createdAt });
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      const temporary = await fs.mkdtemp(path.join(root, '.saving-'));
      try {
        await prepareAssets(record, request, temporary);
        const markdown = renderMarkdown(record);
        await fs.writeFile(path.join(temporary, 'conversation.json'), `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        await fs.writeFile(path.join(temporary, 'conversation.md'), markdown, { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, path.join(root, id));
        return metadata(record, root);
      } catch (failure) {
        await fs.rm(temporary, { recursive: true, force: true });
        throw failure;
      }
    },
    async list() {
      let entries;
      try { entries = await fs.readdir(root, { withFileTypes: true }); } catch (failure) { if (failure.code === 'ENOENT') return []; throw failure; }
      const records = await Promise.all(entries.filter(entry => entry.isDirectory() && /^clip-[A-Za-z0-9-]{12,120}$/.test(entry.name)).map(async entry => {
        try { return metadata((await read(entry.name)).record, root); } catch { return null; }
      }));
      return records.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    read,
    async exportZip(id) {
      await read(id);
      const zipPath = path.join(root, `${id}.zip`);
      try { await fs.access(zipPath); return { zipPath }; } catch { /* first export */ }
      const temporary = path.join(root, `.zip-${randomUUID()}.zip`);
      try {
        await execFileAsync('/usr/bin/zip', ['-q', '-r', temporary, id], { cwd: root, timeout: 30000, maxBuffer: 1024 * 1024 });
        await fs.chmod(temporary, 0o600);
        await fs.rename(temporary, zipPath);
      } catch (failure) { await fs.rm(temporary, { force: true }); throw error(`无法生成 ZIP：${failure.message}`, 500); }
      return { zipPath };
    },
  };
}
