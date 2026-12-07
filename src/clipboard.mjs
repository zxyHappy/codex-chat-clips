import { spawn } from 'node:child_process';

export function clipboardCommand(platform = process.platform) {
  if (platform === 'darwin') return ['pbcopy', []];
  if (platform === 'win32') return ['clip.exe', []];
  if (process.env.WAYLAND_DISPLAY) return ['wl-copy', []];
  return ['xclip', ['-selection', 'clipboard']];
}

export function clipboardText(meta, format = 'path') {
  if (!['path', 'markdown'].includes(format)) throw new Error('不支持的剪贴板格式');
  if (format === 'path') return meta.markdownPath;
  const label = String(meta.title || '会话记录').replace(/[\[\]\\\r\n]/g, ' ');
  const target = encodeURI(meta.markdownPath).replace(/[()]/g, c => c === '(' ? '%28' : '%29');
  return `[${label}](${target})`;
}

export async function copyToClipboard(text, { command = clipboardCommand() } = {}) {
  return new Promise(resolve => {
    const child = spawn(command[0], command[1], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, text });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, error: '剪贴板操作超时，请点击再次复制。' });
    }, 5000);
    child.on('error', () => finish({ ok: false, error: '系统剪贴板不可用，文件已保存，可手动复制路径。' }));
    child.stdin.on('error', () => {});
    child.on('close', code => finish(code === 0 ? { ok: true } : { ok: false, error: '复制失败，文件已保存，请重试或手动复制路径。' }));
    child.stdin.end(text, 'utf8');
  });
}
