#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const outputDirectory = path.join(projectRoot, 'launchers');
const appDirectory = path.join(outputDirectory, '会话摘录.app');
const commandPath = path.join(outputDirectory, '启动会话摘录.command');
const packageInfo = JSON.parse(await fs.readFile(path.join(projectRoot, 'package.json'), 'utf8'));
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;
const xmlEscape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');

function launcherScript(relativeRoot) {
  return `#!/bin/sh
set -eu
# The absolute paths keep this launcher working when it is moved to the Desktop
# or added to the Dock. The relative fallback also supports moving this project.
CHAT_CLIPS_NODE=${shellQuote(process.execPath)}
CHAT_CLIPS_PROJECT=${shellQuote(projectRoot)}
if [ ! -f "$CHAT_CLIPS_PROJECT/scripts/cli.mjs" ]; then
  CHAT_CLIPS_PROJECT="$(CDPATH= cd -- "$(dirname -- "$0")/${relativeRoot}" && pwd)"
fi
if [ ! -x "$CHAT_CLIPS_NODE" ]; then
  printf '%s\\n' 'Node.js 路径已失效，请用当前 Node.js 重新运行 scripts/create-launcher.mjs。' >&2
  exit 1
fi
unset CODEX_THREAD_ID
exec "$CHAT_CLIPS_NODE" --input-type=module - "$CHAT_CLIPS_PROJECT" <<'CHAT_CLIPS_LAUNCHER_JS'
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
const execFileAsync = promisify(execFile);
try {
  const projectRoot = process.argv[2];
  const result = await execFileAsync(process.execPath, [path.join(projectRoot, 'scripts/cli.mjs'), 'open'], {
    cwd: projectRoot,
    timeout: 30000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, CODEX_THREAD_ID: '' },
  });
  const { url } = JSON.parse(result.stdout);
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) throw new Error('本地面板没有返回有效地址。');
  await execFileAsync('/usr/bin/open', [url], { timeout: 10000 });
} catch (failure) {
  process.stderr.write('无法打开会话摘录：' + (failure.stderr || failure.message) + '\\n');
  process.exitCode = 1;
}
CHAT_CLIPS_LAUNCHER_JS
`;
}

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>会话摘录</string>
  <key>CFBundleDisplayName</key><string>会话摘录</string>
  <key>CFBundleIdentifier</key><string>org.local.codex-chat-clips</string>
  <key>CFBundleExecutable</key><string>ChatClips</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>${xmlEscape(packageInfo.version)}</string>
  <key>CFBundleShortVersionString</key><string>${xmlEscape(packageInfo.version)}</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`;

await fs.mkdir(path.join(appDirectory, 'Contents', 'MacOS'), { recursive: true });
await fs.writeFile(path.join(appDirectory, 'Contents', 'Info.plist'), plist, { mode: 0o644 });
const appExecutable = path.join(appDirectory, 'Contents', 'MacOS', 'ChatClips');
await fs.writeFile(appExecutable, launcherScript('../../../..'), { mode: 0o755 });
await fs.chmod(appExecutable, 0o755);
await fs.writeFile(commandPath, launcherScript('..'), { mode: 0o755 });
await fs.chmod(commandPath, 0o755);
process.stdout.write(JSON.stringify({ appPath: appDirectory, commandPath, nodePath: process.execPath, projectRoot }, null, 2) + '\n');
