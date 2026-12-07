const $ = (id) => document.getElementById(id);
const create = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
let token = new URLSearchParams(location.hash.slice(1)).get('token');
const hostBridge = window.chatClipsHost || null;
try {
  if (token) sessionStorage.setItem('chat-clips-token', token);
  else token = sessionStorage.getItem('chat-clips-token');
} catch { /* The hash token also works with browser storage disabled. */ }

const state = {
  threads: [], nextCursor: null, thread: null, snapshotId: null, selected: new Map(),
  pendingRange: null, lastChecked: -1, blobs: [], excerpts: [], saved: null,
  previewRequest: null, preview: null, requestSequence: 0, listSequence: 0, busy: false, imageLoads: new Map(),
};
const imageObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const load = state.imageLoads.get(entry.target);
    state.imageLoads.delete(entry.target);
    imageObserver.unobserve(entry.target);
    load?.();
  }
}, { rootMargin: '240px' }) : null;
let toastTimer;
function toast(message, error = false) {
  $('toast').textContent = message;
  $('toast').classList.toggle('error', error);
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 7500 : 4500);
}
async function api(path, options = {}) {
  const response = hostBridge ? await hostBridge.request(path, options) : await fetch(path, {
    ...options,
    headers: { 'X-Chat-Clips-Token': token, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
  });
  if (!response.ok) {
    let message = `请求失败（${response.status}）`;
    try { const body = await response.json(); message = typeof body.error === 'string' ? body.error : body.error?.message || body.message || message; } catch { /* Keep HTTP error. */ }
    throw new Error(message);
  }
  return response;
}
async function get(path) { return (await api(path)).json(); }
async function post(path, body = {}) { return (await api(path, { method: 'POST', body: JSON.stringify(body) })).json(); }
function dateText(value, detail = false) {
  if (!value) return '时间未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    ...(detail ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } : {}),
  }).format(date);
}
function projectName(cwd) { return cwd?.replaceAll('\\', '/').split('/').filter(Boolean).pop() || '本地会话'; }
function listMessage(container, text, loading = false) {
  const note = create('p', `list-message${loading ? ' loading-pulse' : ''}`, text);
  container.replaceChildren(note);
}
function setBusy(busy) {
  state.busy = busy;
  $('confirm-save').disabled = busy;
  $('confirm-save').textContent = busy ? '正在保存并复制…' : '确认保存并复制链接';
  $('preview-button').disabled = busy || !state.selected.size;
}
function safeHttp(url) {
  try { const parsed = new URL(url.startsWith('//') ? `https:${url}` : url); return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null; } catch { return null; }
}
function warningText(item) { return typeof item === 'string' ? item : item.message || JSON.stringify(item); }
async function downloadBlob(blob, name) {
  if (hostBridge) return hostBridge.downloadFile(blob, name);
  const url = URL.createObjectURL(blob);
  const anchor = create('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function releaseBlobs() {
  state.blobs.forEach((url) => URL.revokeObjectURL(url));
  state.blobs = [];
  imageObserver?.disconnect();
  state.imageLoads.clear();
}

async function loadThreads(append = false) {
  const sequence = ++state.listSequence;
  if (!append) listMessage($('thread-list'), '正在读取会话列表…', true);
  $('load-more').disabled = true;
  try {
    const params = new URLSearchParams({ q: $('thread-search').value.trim(), limit: '50', archived: $('include-archived').checked ? '1' : '0' });
    if (append && state.nextCursor) params.set('cursor', state.nextCursor);
    const result = await get(`/api/threads?${params}`);
    if (sequence !== state.listSequence) return;
    state.threads = append ? [...state.threads, ...result.threads.filter((thread) => !state.threads.some((item) => item.id === thread.id))] : result.threads;
    state.nextCursor = result.nextCursor;
    renderThreads();
  } catch (error) {
    if (sequence !== state.listSequence) return;
    if (!append) listMessage($('thread-list'), `无法读取会话：${error.message}`);
    toast(error.message, true);
  } finally { $('load-more').disabled = false; }
}
function renderThreads() {
  const list = $('thread-list');
  list.replaceChildren();
  if (!state.threads.length) listMessage(list, $('thread-search').value ? '没有找到匹配的会话' : '暂无可读取的本地会话');
  for (const thread of state.threads) {
    const button = create('button', `thread-item${thread.id === state.thread?.id ? ' active' : ''}`);
    button.dataset.threadId = thread.id;
    button.title = thread.title || '未命名会话';
    button.append(create('span', 'thread-item-title', thread.title || '未命名会话'));
    const bottom = create('span', 'thread-item-bottom');
    bottom.append(create('span', 'thread-project', projectName(thread.cwd)));
    if (thread.archived) bottom.append(create('span', 'archived-tag', '已归档'));
    bottom.append(create('span', '', dateText(thread.updatedAt)));
    button.append(bottom);
    button.addEventListener('click', () => loadThread(thread.id));
    list.append(button);
  }
  $('load-more').hidden = !state.nextCursor;
}
async function loadThread(id) {
  if (state.busy) return;
  const sequence = ++state.requestSequence;
  releaseBlobs();
  state.thread = null;
  state.selected.clear();
  state.pendingRange = null;
  state.snapshotId = null;
  updateSummary();
  listMessage($('message-list'), '正在读取完整会话…', true);
  $('select-all').disabled = true;
  $('conversation-footnote').hidden = true;
  $('conversation-footnote').classList.remove('has-warning');
  document.body.classList.remove('threads-open');
  try {
    const result = await get(`/api/threads/${encodeURIComponent(id)}`);
    if (sequence !== state.requestSequence) return;
    state.thread = result.thread;
    state.snapshotId = result.snapshotId;
    state.lastChecked = -1;
    $('thread-title').textContent = result.thread.title || '未命名会话';
    $('thread-meta').textContent = `${result.thread.messages.length} 条消息 · 时间显示为日本时间（UTC+09:00）${result.thread.archived ? ' · 已归档' : ''}`;
    $('thread-title').title = result.thread.title || '';
    $('excerpt-title').value = `${result.thread.title || '会话摘录'} · ${dateText(new Date().toISOString())}`.slice(0, 160);
    $('select-all').disabled = !result.thread.messages.length;
    const sourceWarnings = [...new Set([...(result.warnings || []), ...(result.thread.warnings || [])].map(warningText))];
    const footnote = $('conversation-footnote');
    footnote.hidden = !result.thread.messages.length && !sourceWarnings.length;
    footnote.classList.toggle('has-warning', Boolean(sourceWarnings.length));
    footnote.textContent = sourceWarnings.length ? `⚠ ${sourceWarnings.join('；')}` : '勾选整条消息；拖选正文后点「添加选段」。按住 Shift 可连续勾选。';
    renderThreads();
    renderMessages();
    updateSummary();
    if (sourceWarnings.length) toast(`会话读取提示：${sourceWarnings.join('；')}`, true);
  } catch (error) {
    if (sequence !== state.requestSequence) return;
    listMessage($('message-list'), `读取失败：${error.message}`);
    toast(error.message, true);
  }
}
function renderMessages() {
  const list = $('message-list');
  list.replaceChildren();
  if (!state.thread.messages.length) { listMessage(list, '这个会话没有可摘录的用户消息或 Codex 回复'); return; }
  const threadId = state.thread.id;
  state.thread.messages.forEach((message, index) => {
    const card = create('article', `message-card${message.role === 'user' ? ' user-message' : ''}`);
    card.dataset.messageId = message.id;
    const check = create('input', 'message-check');
    check.type = 'checkbox';
    check.setAttribute('aria-label', `选择第 ${index + 1} 条${message.role === 'user' ? '用户消息' : ' Codex 回复'}`);
    check.addEventListener('click', (event) => {
      if (event.shiftKey && state.lastChecked !== -1) {
        const from = Math.min(index, state.lastChecked);
        const to = Math.max(index, state.lastChecked);
        for (let position = from; position <= to; position++) {
          const id = state.thread.messages[position].id;
          if (check.checked) state.selected.set(id, null); else state.selected.delete(id);
        }
      } else if (check.checked) state.selected.set(message.id, null); else state.selected.delete(message.id);
      state.lastChecked = index;
      updateSelections();
    });
    const heading = create('div', 'message-heading');
    heading.append(create('span', `avatar${message.role === 'user' ? ' user' : ''}`, message.role === 'user' ? 'U' : 'C'));
    heading.append(create('span', 'message-role', message.role === 'user' ? '用户' : 'Codex'));
    if (message.channel && message.channel !== 'final') heading.append(create('span', 'channel-tag', message.channel));
    if (message.partial) heading.append(create('span', 'partial-tag', '未完成快照'));
    const time = create('time', 'message-time', dateText(message.timestamp, true));
    if (message.timestamp) time.dateTime = message.timestamp;
    heading.append(time);
    const body = create('div', 'message-body');
    const text = create('div', 'message-text', message.text || '');
    text.dataset.original = message.text || '';
    text.addEventListener('mouseup', () => captureSelection(message, text));
    text.addEventListener('keyup', () => captureSelection(message, text));
    body.append(text);
    if (message.attachments?.length) body.append(renderAttachments(message.attachments, threadId, message.id));
    const toolbar = create('div', 'message-toolbar');
    const addRange = create('button', 'button button-quiet add-range', '添加所选文字');
    addRange.disabled = true;
    addRange.addEventListener('mousedown', (event) => event.preventDefault());
    addRange.addEventListener('click', () => {
      if (state.pendingRange?.messageId !== message.id) return;
      const existing = state.selected.get(message.id);
      const ranges = Array.isArray(existing) ? [...existing, state.pendingRange.range] : [state.pendingRange.range];
      ranges.sort((a, b) => a.start - b.start);
      const merged = [];
      for (const range of ranges) {
        const last = merged.at(-1);
        if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
        else merged.push({ ...range });
      }
      state.selected.set(message.id, merged);
      state.pendingRange = null;
      window.getSelection()?.removeAllRanges();
      updateSelections();
      toast('已添加选段；可继续选择其他文字');
    });
    const clearRange = create('button', 'button button-quiet clear-range', '改为整条');
    clearRange.hidden = true;
    clearRange.addEventListener('click', () => { state.selected.set(message.id, null); updateSelections(); });
    toolbar.append(addRange, create('span', 'selected-range-note'), clearRange);
    card.append(check, heading, body, toolbar);
    list.append(card);
  });
}
function captureSelection(message, element) {
  document.querySelectorAll('.add-range').forEach((button) => { button.disabled = true; });
  state.pendingRange = null;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return;
  const prefix = document.createRange();
  prefix.selectNodeContents(element);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const end = start + range.toString().length;
  if (end <= start || end > message.text.length) return;
  state.pendingRange = { messageId: message.id, range: { start, end } };
  element.closest('.message-card').querySelector('.add-range').disabled = false;
}
function updateSelections() {
  state.pendingRange = null;
  for (const card of document.querySelectorAll('.message-card')) {
    const selected = state.selected.has(card.dataset.messageId);
    const ranges = state.selected.get(card.dataset.messageId);
    card.classList.toggle('selected', selected);
    card.querySelector('.message-check').checked = selected;
    card.querySelector('.add-range').disabled = true;
    card.querySelector('.clear-range').hidden = !Array.isArray(ranges);
    card.querySelector('.selected-range-note').textContent = Array.isArray(ranges) ? `已选 ${ranges.length} 个段落` : selected ? '整条消息已选' : '';
    const content = card.querySelector('.message-text');
    const original = content.dataset.original;
    content.replaceChildren();
    if (!Array.isArray(ranges)) content.textContent = original;
    else {
      let previous = 0;
      for (const range of ranges) {
        content.append(document.createTextNode(original.slice(previous, range.start)), create('mark', '', original.slice(range.start, range.end)));
        previous = range.end;
      }
      content.append(document.createTextNode(original.slice(previous)));
    }
  }
  updateSummary();
}
function updateSummary() {
  let characters = 0;
  let ranges = 0;
  for (const message of state.thread?.messages || []) {
    if (!state.selected.has(message.id)) continue;
    const selected = state.selected.get(message.id);
    if (Array.isArray(selected)) { characters += selected.reduce((sum, range) => sum + range.end - range.start, 0); ranges += selected.length; }
    else characters += message.text.length;
  }
  $('selected-count').textContent = state.selected.size;
  $('selected-characters').textContent = characters.toLocaleString('zh-CN');
  $('selection-note').textContent = state.selected.size ? `${ranges ? `含 ${ranges} 个局部选段。` : ''}记录将按原会话顺序保存。` : '在消息旁勾选，或选取消息中的段落。';
  $('preview-button').disabled = !state.selected.size || state.busy;
  $('clear-selection').disabled = !state.selected.size;
}
function renderAttachments(attachments, threadId, messageId) {
  const list = create('div', 'attachment-list');
  for (const [attachmentIndex, attachment] of attachments.entries()) {
    if (!attachment.url) continue;
    const card = create('div', 'attachment-card');
    const remote = safeHttp(attachment.url);
    const embedded = /^data:image\//i.test(attachment.url);
    const name = attachment.name || (embedded ? '内嵌图片' : attachment.url.split(/[\\/]/).pop()?.split('?')[0]) || (attachment.kind === 'image' ? '图片' : '文件');
    const params = embedded ? { threadId, messageId, attachmentIndex: String(attachmentIndex) } : { threadId, url: attachment.url };
    const resource = `/api/asset?${new URLSearchParams(params)}`;
    const footer = create('div', 'attachment-name');
    footer.append(create('span', '', attachment.kind === 'image' ? '▧' : '▤'));
    if (remote) {
      const link = create('a', '', name);
      link.href = remote;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      if (hostBridge) link.addEventListener('click', async (event) => {
        event.preventDefault();
        try { await hostBridge.openLink(remote); }
        catch (error) { toast(error.message, true); }
      });
      footer.append(link);
      card.append(footer, create('div', 'attachment-state', '网络链接 · 未自动加载'));
    } else {
      const download = create('button', '', name);
      download.addEventListener('click', async () => {
        download.disabled = true;
        try { const response = await api(resource); await downloadBlob(await response.blob(), name); }
        catch (error) { toast(`附件读取失败：${error.message}`, true); }
        finally { download.disabled = false; }
      });
      footer.append(download);
      if (attachment.kind === 'image') {
        const status = create('div', 'attachment-state', embedded ? '内嵌图片 · 滚动到此处时预览' : '本地图片 · 滚动到此处时预览');
        card.append(status, footer);
        const loadImage = () => {
          status.textContent = embedded ? '正在读取内嵌图片…' : '正在读取本地图片…';
          api(resource).then(async (response) => {
            const blob = await response.blob();
            if (!card.isConnected || state.thread?.id !== threadId) return;
            if (!blob.type.startsWith('image/')) throw new Error('此附件不是可预览的图片');
            const imageUrl = hostBridge ? await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(new Error('图片内容读取失败'));
              reader.readAsDataURL(blob);
            }) : URL.createObjectURL(blob);
            if (!hostBridge) state.blobs.push(imageUrl);
            if (!card.isConnected || state.thread?.id !== threadId) return;
            const image = create('img', 'attachment-image');
            image.alt = name;
            image.src = imageUrl;
            image.loading = 'lazy';
            image.addEventListener('error', () => { status.textContent = '图片无法预览，可尝试下载'; status.hidden = false; });
            card.prepend(image);
            status.hidden = true;
          }).catch(() => { status.textContent = '图片暂不可读取，原路径仍会保留'; });
        };
        if (imageObserver) { state.imageLoads.set(card, loadImage); imageObserver.observe(card); }
        else loadImage();
      } else card.append(footer, create('div', 'attachment-state', '本地文件 · 点击下载'));
    }
    list.append(card);
  }
  return list;
}
function saveRequest() {
  return {
    snapshotId: state.snapshotId,
    title: $('excerpt-title').value.trim() || '会话摘录',
    selections: [...state.selected].map(([messageId, ranges]) => ({ messageId, ...(ranges ? { ranges } : {}) })),
    copyAssets: $('copy-assets').checked,
    downloadRemote: $('download-remote').checked,
    timezone: 'Asia/Tokyo',
  };
}
function warnings(container, items = []) {
  container.replaceChildren();
  for (const item of items) container.append(create('div', '', `• ${warningText(item)}`));
  container.hidden = !items.length;
}
async function preview() {
  if (!state.selected.size || state.busy) return;
  setBusy(true);
  $('preview-button').textContent = '正在生成预览…';
  try {
    const request = saveRequest();
    const result = await post('/api/preview', request);
    state.previewRequest = request;
    state.preview = result;
    $('preview-content').textContent = result.markdown;
    $('preview-meta').textContent = `${result.messageCount} 条消息 · ${result.attachmentCount || 0} 个附件引用 · 保存后可继续在其他对话使用`;
    warnings($('preview-warnings'), result.warnings);
    $('preview-dialog').showModal();
  } catch (error) { toast(`预览失败：${error.message}`, true); }
  finally { setBusy(false); $('preview-button').replaceChildren(document.createTextNode('预览所选记录 '), create('span', '', '↗')); }
}
async function browserCopy(text) {
  if (!navigator.clipboard?.writeText) throw new Error('浏览器不支持剪贴板，请手动复制文件路径');
  await navigator.clipboard.writeText(text);
}
function markdownLink(meta) { return `[会话记录：${String(meta.title || '会话摘录').replaceAll('[', '［').replaceAll(']', '］')}](<${meta.markdownPath}>)`; }
async function saveConfirmed() {
  if (!state.previewRequest || state.busy) return;
  setBusy(true);
  try {
    const result = await post('/api/save', { ...state.previewRequest, clipboardFormat: $('clipboard-format').value });
    state.saved = result;
    $('preview-dialog').close();
    let copied = result.clipboard?.ok;
    let copyError = result.clipboard?.error;
    if (!copied) {
      try { await browserCopy($('clipboard-format').value === 'path' ? result.markdownPath : markdownLink(result)); copied = true; }
      catch (error) { copyError = error.message || copyError; }
    }
    $('saved-title').textContent = '记录已保存';
    $('saved-message').textContent = copied ? '链接或路径已复制，可以到目标对话粘贴。' : `文件已保存，剪贴板复制未成功。${copyError ? ` ${copyError}` : ''}`;
    $('saved-path').value = result.markdownPath;
    warnings($('saved-warnings'), result.warnings);
    $('saved-dialog').showModal();
    await loadLibrary(false);
  } catch (error) { toast(`保存失败：${error.message}`, true); }
  finally { setBusy(false); }
}
async function copySaved(meta, format, button) {
  if (!meta) return;
  if (button) button.disabled = true;
  try {
    const result = await post(`/api/library/${encodeURIComponent(meta.id)}/copy`, { format });
    if (!result.ok) await browserCopy(result.text || (format === 'path' ? meta.markdownPath : markdownLink(meta)));
    toast(format === 'path' ? '完整文件路径已复制' : 'Markdown 文件链接已复制');
  } catch (error) { toast(`复制失败：${error.message}。可手动复制下方文件路径。`, true); }
  finally { if (button) button.disabled = false; }
}
async function exportZip(meta, button) {
  if (!meta) return;
  const oldText = button?.textContent;
  if (button) { button.disabled = true; button.textContent = '正在打包…'; }
  try {
    const result = await post(`/api/library/${encodeURIComponent(meta.id)}/zip`);
    if (hostBridge && !hostBridge.canDownload) { toast(`ZIP 已保存：${result.zipPath}。当前宿主未提供面板下载能力。`); return; }
    if (result.downloadUrl) {
      const baseOrigin = hostBridge ? 'https://chat-clips.invalid' : location.origin;
      const downloadUrl = new URL(result.downloadUrl, baseOrigin);
      if (downloadUrl.origin !== baseOrigin) throw new Error('导出链接不属于本插件');
      const response = await api(downloadUrl.pathname + downloadUrl.search);
      await downloadBlob(await response.blob(), `${(meta.title || '会话摘录').replace(/[\\/:*?"<>|]/g, '-')}.zip`);
      toast('ZIP 已打包并下载，包含记录和已保存的附件');
    } else toast(`ZIP 已保存：${result.zipPath}`);
  } catch (error) { toast(`打包失败：${error.message}`, true); }
  finally { if (button) { button.disabled = false; button.textContent = oldText; } }
}
async function loadLibrary(showError = true) {
  try {
    const result = await get('/api/library');
    state.excerpts = result.excerpts || [];
    $('library-count').textContent = state.excerpts.length;
    renderLibrary();
  } catch (error) { if (showError) { listMessage($('library-list'), `读取摘录库失败：${error.message}`); toast(error.message, true); } }
}
function renderLibrary() {
  $('library-list').replaceChildren();
  if (!state.excerpts.length) { listMessage($('library-list'), '还没有保存的摘录。先选一段对话吧。'); return; }
  for (const excerpt of state.excerpts) {
    const button = create('button', 'library-item');
    button.dataset.excerptId = excerpt.id;
    button.append(create('strong', '', excerpt.title || '会话摘录'));
    const meta = create('span', 'library-item-meta');
    meta.append(create('span', '', `${excerpt.messageCount || 0} 条消息`), create('span', '', dateText(excerpt.createdAt)));
    button.append(meta);
    button.addEventListener('click', () => openExcerpt(excerpt));
    $('library-list').append(button);
  }
}
async function openExcerpt(meta) {
  listMessage($('library-detail'), '正在读取摘录…', true);
  document.querySelectorAll('.library-item').forEach((button) => button.classList.toggle('active', button.dataset.excerptId === meta.id));
  try {
    const result = await get(`/api/library/${encodeURIComponent(meta.id)}`);
    const detail = $('library-detail');
    detail.replaceChildren();
    const heading = create('div', 'library-detail-header');
    heading.append(create('p', 'eyebrow', 'SAVED CONVERSATION'), create('h2', '', meta.title || result.record?.title || '会话摘录'), create('p', 'subtle', `${meta.messageCount || result.record?.messages?.length || 0} 条消息 · ${dateText(meta.createdAt, true)} · Markdown / JSON`));
    const actions = create('div', 'library-detail-actions');
    for (const [label, action, primary] of [['复制文件链接', (button) => copySaved(meta, 'markdown', button), true], ['复制完整路径', (button) => copySaved(meta, 'path', button)], ['导出完整 ZIP', (button) => exportZip(meta, button)]]) {
      const button = create('button', `button ${primary ? 'button-primary' : 'button-secondary'}`, label);
      button.addEventListener('click', () => action(button));
      actions.append(button);
    }
    const path = create('p', 'library-path', meta.markdownPath || result.markdownPath || '');
    const warn = create('div', 'warning-list');
    warnings(warn, result.record?.warnings || meta.warnings || []);
    const content = create('pre', 'markdown-preview', result.markdown || '');
    content.tabIndex = 0;
    detail.append(heading, actions, path, warn, content);
  } catch (error) { listMessage($('library-detail'), `读取失败：${error.message}`); }
}
function setView(view) {
  const library = view === 'library';
  $('selector-view').hidden = library;
  $('library-view').hidden = !library;
  $('tab-library').classList.toggle('active', library);
  $('tab-selector').classList.toggle('active', !library);
  $('tab-library').toggleAttribute('aria-current', library);
  $('tab-selector').toggleAttribute('aria-current', !library);
  if (library) loadLibrary();
  document.body.classList.remove('threads-open');
}

$('tab-selector').addEventListener('click', () => setView('selector'));
$('tab-library').addEventListener('click', () => setView('library'));
$('toggle-threads').addEventListener('click', () => { const wasOpen = document.body.classList.contains('threads-open'); setView('selector'); document.body.classList.toggle('threads-open', !wasOpen); });
$('refresh-threads').addEventListener('click', () => loadThreads());
$('include-archived').addEventListener('change', () => loadThreads());
$('load-more').addEventListener('click', () => loadThreads(true));
$('refresh-library').addEventListener('click', () => loadLibrary());
let searchTimer;
$('thread-search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadThreads(), 250); });
$('select-all').addEventListener('click', () => { for (const message of state.thread?.messages || []) state.selected.set(message.id, null); updateSelections(); });
$('clear-selection').addEventListener('click', () => { state.selected.clear(); updateSelections(); });
$('preview-button').addEventListener('click', preview);
$('close-preview').addEventListener('click', () => { if (!state.busy) $('preview-dialog').close(); });
$('cancel-preview').addEventListener('click', () => { if (!state.busy) $('preview-dialog').close(); });
$('preview-dialog').addEventListener('cancel', (event) => { if (state.busy) event.preventDefault(); });
$('confirm-save').addEventListener('click', saveConfirmed);
$('close-saved').addEventListener('click', () => $('saved-dialog').close());
$('saved-copy-link').addEventListener('click', (event) => copySaved(state.saved, 'markdown', event.currentTarget));
$('saved-copy-path').addEventListener('click', (event) => copySaved(state.saved, 'path', event.currentTarget));
$('saved-zip').addEventListener('click', (event) => exportZip(state.saved, event.currentTarget));
$('saved-path').addEventListener('click', (event) => event.currentTarget.select());
document.addEventListener('click', (event) => { if (document.body.classList.contains('threads-open') && !event.target.closest('.thread-pane') && !event.target.closest('#toggle-threads')) document.body.classList.remove('threads-open'); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') document.body.classList.remove('threads-open'); });
window.addEventListener('beforeunload', releaseBlobs);
window.addEventListener('chat-clips-host-teardown', releaseBlobs);

async function initialize() {
  if (!token && !hostBridge) { $('fatal-error').hidden = false; return; }
  try {
    if (hostBridge) await hostBridge.ready;
    const status = await get('/api/status');
    $('connection-label').textContent = `${hostBridge ? '会话面板' : '本地运行'} · v${status.version || '0.1.0'}`;
    document.querySelector('.status-dot').classList.add('connected');
    $('archive-location').textContent = status.archiveRoot || '';
    await Promise.all([loadThreads(), loadLibrary(false)]);
    const initialThread = hostBridge ? status.threadId || (await hostBridge.initialContext()).threadId : new URLSearchParams(location.hash.slice(1)).get('thread');
    if (initialThread) await loadThread(initialThread);
    else if (hostBridge) {
      $('thread-meta').textContent = '宿主未提供当前会话，请从左侧选择来源会话';
      toast('未取得当前会话标识，请从来源列表选择。');
    }
  } catch (error) {
    $('connection-label').textContent = hostBridge ? '会话面板连接失败' : '本地服务连接失败';
    $('fatal-message').textContent = `${hostBridge ? '会话面板' : '本地服务'}暂不可用：${error.message}。请通过插件入口重新打开。`;
    $('fatal-error').hidden = false;
  }
}
initialize();
