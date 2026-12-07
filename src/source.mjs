import { createReadStream } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const validId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const imageExtension = /\.(?:avif|bmp|gif|heic|jpe?g|png|svg|tiff?|webp)(?:[?#]|$)/i;
const fileExtension = /\.[a-z\d]{1,12}(?:[?#]|$)/i;
const isoTime = value => {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
};
const inside = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);
const idHash = value => createHash('sha256').update(value).digest('hex').slice(0, 20);
const typeName = item => String(item?.type || '').replace(/_/g, '').toLowerCase();

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

async function* jsonLines(file, warnings = []) {
  const input = createReadStream(file, { encoding: 'utf8' });
  const reader = createInterface({ input, crlfDelay: Infinity });
  let pendingError = false;
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      if (pendingError) throw new Error('会话记录中间存在损坏的 JSON 行，无法保证原文完整。');
      try { yield JSON.parse(line); }
      catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        pendingError = true;
      }
    }
    if (pendingError) warnings.push('最后一条记录尚未完整写入，已忽略该未完成记录。');
  } finally {
    reader.close();
    input.destroy();
  }
}

// Link extraction never edits the source text. Code examples are deliberately ignored.
function textAttachments(text) {
  const masked = text.replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, match => ' '.repeat(match.length))
    .replace(/(`+)[^\n]*?\1/g, match => ' '.repeat(match.length));
  const result = [];
  const pattern = /(!?)\[([^\]\n]*)\]\(\s*(?:<([^>]+)>|([^\s)]+(?:\([^)]*\)[^\s)]*)*))(?:(?:\s+["'][^\n]*?["'])?)\s*\)/g;
  for (const match of masked.matchAll(pattern)) {
    let url = match[3] || match[4];
    if (!url || /^(?:javascript|mailto|tel):/i.test(url) || url.startsWith('#')) continue;
    // Ordinary web pages remain in the original Markdown but are not downloaded as files.
    if (!match[1] && /^https?:/i.test(url)) {
      let pathname;
      try { pathname = new URL(url).pathname; } catch { continue; }
      if (!fileExtension.test(pathname)) continue;
    }
    result.push({ kind: match[1] || imageExtension.test(url) ? 'image' : 'file', url,
      name: match[2] || undefined, origin: 'text' });
  }
  return result;
}

function structuredAttachment(block) {
  const type = typeName(block);
  if (!/(?:image|file|resource)/.test(type)) return null;
  let url = block.image_url?.url || block.image_url || block.file_url || block.file_path
    || block.local_path || block.path || block.url || block.uri || block.source?.url;
  if (!url && type === 'image' && block.data && block.mimeType) url = `data:${block.mimeType};base64,${block.data}`;
  if (typeof url !== 'string' || !url) return null;
  return { kind: /image/.test(type) || imageExtension.test(url) ? 'image' : 'file', url,
    name: block.name || block.filename || block.title || undefined, origin: 'structured' };
}

function contentOf(content) {
  if (typeof content === 'string') return { text: content, attachments: textAttachments(content) };
  const texts = [], attachments = [];
  for (const block of Array.isArray(content) ? content : []) {
    if (typeof block === 'string') { texts.push(block); continue; }
    const type = typeName(block);
    if (['text', 'inputtext', 'outputtext'].includes(type) && typeof block.text === 'string') texts.push(block.text);
    const attachment = structuredAttachment(block);
    if (attachment) attachments.push(attachment);
  }
  const text = texts.join('\n');
  return { text, attachments: [...attachments, ...textAttachments(text)] };
}

function uniqueAttachments(attachments) {
  const result = new Map();
  for (const attachment of attachments) {
    const key = `${attachment.kind}:${attachment.url}`;
    const previous = result.get(key);
    if (!previous || attachment.origin === 'structured') result.set(key, attachment);
  }
  return [...result.values()];
}

function visibleUser(payload) {
  const provenance = payload.internal_chat_message_metadata_passthrough?.content_item_metadata
    ?.map(item => item?.provenance?.type).filter(Boolean) || [];
  if (provenance.length && provenance.every(type => ['harness', 'system', 'developer'].includes(type))) return false;
  if (!provenance.length) {
    const text = contentOf(payload.content).text.trim();
    if (/^<environment_context>[\s\S]*<\/environment_context>$/.test(text)) return false;
    if (/^# AGENTS\.md instructions for [\s\S]*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>$/.test(text)) return false;
  }
  return true;
}

function visibleUserContent(payload) {
  if (!Array.isArray(payload.content)) return payload.content;
  const metadata = payload.internal_chat_message_metadata_passthrough?.content_item_metadata || [];
  return payload.content.filter((_, index) => !['harness', 'system', 'developer'].includes(metadata[index]?.provenance?.type));
}

async function readRollout(file) {
  const warnings = [], candidates = [], toolAssets = new Map();
  let currentTurn = null, seq = 0, meta = {};
  for await (const row of jsonLines(file, warnings)) {
    const payload = row.payload || {};
    const rowSeq = seq++;
    if (row.type === 'session_meta') { meta = payload; continue; }
    if (row.type === 'turn_context') currentTurn = payload.turn_id || currentTurn;
    if (row.type === 'event_msg' && payload.type === 'task_started') currentTurn = payload.turn_id || currentTurn;
    const turnId = payload.turn_id || payload.internal_chat_message_metadata_passthrough?.turn_id || currentTurn;
    let role, id, channel, time, content, partial = false, source;
    if (row.type === 'event_msg' && payload.type === 'item_completed') {
      const item = payload.item || {};
      const type = typeName(item);
      if (!['usermessage', 'agentmessage'].includes(type)) continue;
      role = type === 'usermessage' ? 'user' : 'assistant';
      if (role === 'user' && !visibleUser(item)) continue;
      id = item.id;
      channel = item.phase || item.channel || null;
      time = payload.started_at_ms ?? payload.completed_at_ms ?? row.timestamp;
      content = (role === 'user' ? visibleUserContent(item) : item.content) ?? item.text ?? '';
      source = 'item';
      partial = item.status === 'in_progress' || item.status === 'incomplete';
    } else if (row.type === 'response_item' && payload.type === 'message') {
      role = payload.role;
      if (!['user', 'assistant'].includes(role) || (role === 'user' && !visibleUser(payload))) continue;
      id = payload.id;
      channel = payload.channel || payload.phase || null;
      time = payload.internal_chat_message_metadata_passthrough?.create_time ?? row.timestamp;
      content = role === 'user' ? visibleUserContent(payload) : payload.content;
      partial = payload.status === 'in_progress' || payload.status === 'incomplete';
      source = 'response';
    } else if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(payload.type)) {
      role = payload.type === 'user_message' ? 'user' : 'assistant';
      id = payload.id;
      channel = payload.phase || payload.channel || null;
      time = row.timestamp;
      content = payload.message || payload.text || '';
      source = 'legacy';
      if (role === 'user' && /^<environment_context>[\s\S]*<\/environment_context>$/.test(content.trim())) continue;
      const images = [...(payload.images || []), ...(payload.local_images || [])];
      if (images.length) content = [{ type: 'text', text: content }, ...images.map(image => ({ type: 'image',
        image_url: typeof image === 'string' ? image : image.url || image.path }))];
    } else if (row.type === 'response_item' && ['function_call_output', 'custom_tool_call_output'].includes(payload.type)) {
      let output = payload.output;
      if (typeof output === 'string' && /^[\[{]/.test(output.trim())) {
        try { output = JSON.parse(output); } catch { output = null; }
      }
      const blocks = Array.isArray(output) ? output : Array.isArray(output?.content) ? output.content : [];
      const assets = blocks.map(structuredAttachment).filter(Boolean);
      if (assets.length) toolAssets.set(turnId, [...(toolAssets.get(turnId) || []), ...assets.map(asset => ({ ...asset, tool: true }))]);
      continue;
    } else continue;
    if (role === 'assistant' && ['analysis', 'reasoning'].includes(channel)) continue;
    const visible = contentOf(content);
    if (!visible.text && !visible.attachments.length) continue;
    candidates.push({ id: id || `item-${idHash(`${rowSeq}:${role}:${visible.text}`)}`, role,
      timestamp: isoTime(time), channel, text: visible.text, attachments: visible.attachments,
      sourceOrder: rowSeq, partial, _source: source, _sources: new Set([source]), _turnId: turnId });
  }
  const messages = [];
  const byId = new Map();
  for (const candidate of candidates) {
    let existing = byId.get(candidate.id);
    if (!existing) {
      existing = messages.findLast(message => message.role === candidate.role && message.text === candidate.text
        && !message._sources.has(candidate._source)
        && (message._turnId && candidate._turnId ? message._turnId === candidate._turnId
          : Math.abs(message.sourceOrder - candidate.sourceOrder) < 30));
    }
    if (!existing) { messages.push(candidate); byId.set(candidate.id, candidate); continue; }
    const sources = new Set([...existing._sources, ...candidate._sources]);
    const attachments = uniqueAttachments(existing.text === candidate.text
      ? [...existing.attachments, ...candidate.attachments] : candidate.attachments);
    const order = Math.min(existing.sourceOrder, candidate.sourceOrder);
    // Native completed items carry the UI's stable id and recorded times.
    const priority = { item: 3, response: 2, legacy: 1 };
    if (priority[candidate._source] >= priority[existing._source]) {
      Object.assign(existing, candidate);
    }
    existing._sources = sources;
    existing.sourceOrder = order;
    existing.attachments = attachments;
    byId.set(candidate.id, existing);
  }
  for (const [turnId, assets] of toolAssets) {
    const sameTurn = messages.filter(message => message.role === 'assistant' && message._turnId === turnId);
    const target = sameTurn.findLast(message => ['final', 'final_answer'].includes(message.channel)) || sameTurn.at(-1);
    if (target) target.attachments = uniqueAttachments([...target.attachments, ...assets]);
  }
  messages.sort((a, b) => a.sourceOrder - b.sourceOrder);
  return { meta, warnings, messages: messages.map((message, sourceOrder) => {
    const { _source, _sources, _turnId, ...visible } = message;
    return { ...visible, attachments: uniqueAttachments(visible.attachments), sourceOrder };
  }) };
}

function decodeCursor(cursor, query, includeArchived) {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (!Number.isSafeInteger(parsed.offset) || parsed.offset < 0 || parsed.query !== query
      || parsed.includeArchived !== includeArchived) throw new Error();
    return parsed.offset;
  } catch { throw new Error('会话分页游标无效，请重新加载。'); }
}

export function createSource({ codexHome }) {
  if (!codexHome) throw new Error('缺少 Codex 数据目录。');
  const home = path.resolve(codexHome);
  const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')];
  let fallbackCache = null, fallbackAt = 0;

  async function database() {
    const names = (await readdir(home)).filter(name => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
    for (const name of names) {
      let db;
      try {
        db = new DatabaseSync(path.join(home, name), { readOnly: true });
        const columns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name));
        if (columns.has('id') && columns.has('rollout_path')) return { db, columns };
      } catch { /* Older or currently unavailable databases use the rollout adapter. */ }
      db?.close();
    }
    return null;
  }

  async function safeRollout(file) {
    const absolute = path.resolve(file);
    if (!roots.some(root => inside(root, absolute))) throw new Error('会话记录路径不在 Codex 会话目录内。');
    const actual = await realpath(absolute);
    const actualRoots = await Promise.all(roots.map(async root => { try { return await realpath(root); } catch { return root; } }));
    if (!actualRoots.some(root => inside(root, actual))) throw new Error('会话记录链接指向了会话目录以外。');
    return actual;
  }

  function metadata(row) {
    return { id: row.id, title: row.name || row.title || '未命名会话', cwd: row.cwd || null,
      archived: Boolean(row.archived), updatedAt: isoTime(row.updated_at_ms ?? row.updated_at ?? row.created_at_ms ?? row.created_at) };
  }

  async function fallbackIndex() {
    if (fallbackCache && Date.now() - fallbackAt < 5000) return fallbackCache;
    const titles = new Map();
    const index = path.join(home, 'session_index.jsonl');
    if (await exists(index)) for await (const row of jsonLines(index)) {
      if (row.id) titles.set(row.id, row.thread_name || row.title || row.name || '未命名会话');
    }
    const entries = [];
    async function walk(dir, archived) {
      let children;
      try { children = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const child of children) {
        const file = path.join(dir, child.name);
        if (child.isDirectory()) await walk(file, archived);
        else if (child.isFile() && child.name.endsWith('.jsonl')) {
          const match = child.name.match(/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\.jsonl$/i);
          if (!match) continue;
          const info = await stat(file);
          entries.push({ id: match[1], title: titles.get(match[1]) || '未命名会话', cwd: null,
            archived, updatedAt: info.mtime.toISOString(), rollout_path: file });
        }
      }
    }
    for (let i = 0; i < roots.length; i++) await walk(roots[i], Boolean(i));
    fallbackCache = entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    fallbackAt = Date.now();
    return fallbackCache;
  }

  return {
    async listThreads({ query = '', limit = 50, cursor = null, includeArchived = false } = {}) {
      query = String(query).trim();
      includeArchived = Boolean(includeArchived);
      limit = Math.min(100, Math.max(1, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 50));
      const offset = decodeCursor(cursor, query, includeArchived);
      const connection = await database();
      let rows;
      if (connection) {
        const { db, columns } = connection;
        try {
          const fields = ['id', 'title', 'name', 'cwd', 'archived', 'updated_at_ms', 'updated_at', 'created_at_ms', 'created_at']
            .filter(field => columns.has(field));
          const titleParts = ['name', 'title'].filter(field => columns.has(field)).map(field => `NULLIF(${field},'')`);
          const title = `COALESCE(${[...titleParts, "''", "''"].join(',')})`;
          const updatedParts = ['updated_at_ms', 'updated_at', 'created_at_ms', 'created_at']
            .filter(field => columns.has(field)).map(field => field.endsWith('_ms') ? field : `${field}*1000`);
          const updated = `COALESCE(${[...updatedParts, 'NULL', '0'].join(',')})`;
          const where = [columns.has('archived') && !includeArchived ? 'archived=0' : '1=1', `instr(lower(${title}),lower(?))>0`];
          rows = db.prepare(`SELECT ${fields.join(',')} FROM threads WHERE ${where.join(' AND ')} ORDER BY ${updated} DESC,id ASC LIMIT ? OFFSET ?`)
            .all(query, limit + 1, offset).map(metadata);
        } finally { db.close(); }
      } else {
        const entries = (await fallbackIndex()).filter(row => (includeArchived || !row.archived) && row.title.toLowerCase().includes(query.toLowerCase()));
        rows = entries.slice(offset, offset + limit + 1).map(({ rollout_path, ...row }) => row);
      }
      return { threads: rows.slice(0, limit), nextCursor: rows.length > limit
        ? Buffer.from(JSON.stringify({ offset: offset + limit, query, includeArchived })).toString('base64url') : null };
    },

    async readThread(id) {
      if (typeof id !== 'string' || !validId.test(id)) throw new Error('会话 ID 无效。');
      const connection = await database();
      let row;
      if (connection) {
        try { row = connection.db.prepare('SELECT * FROM threads WHERE id=?').get(id); }
        finally { connection.db.close(); }
      }
      if (!row) row = (await fallbackIndex()).find(entry => entry.id === id);
      if (!row) throw new Error('找不到该本地会话。远程或未同步会话需要先在本机打开。');
      const parsed = await readRollout(await safeRollout(row.rollout_path));
      return { ...(row.updatedAt ? { id: row.id, title: row.title, cwd: row.cwd, archived: row.archived } : metadata(row)),
        cwd: row.cwd || parsed.meta.cwd || null, messages: parsed.messages, warnings: parsed.warnings };
    },
  };
}
