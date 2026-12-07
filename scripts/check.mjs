import { readdir, readFile, access } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
for (const folder of ['src', 'scripts', 'public', 'test']) {
  for (const file of await readdir(path.join(root, folder))) {
    if (/\.(m?js)$/.test(file)) execFileSync(process.execPath, ['--check', path.join(root, folder, file)], { stdio: 'inherit' });
  }
}
for (const file of ['package.json', 'plugin.json', 'mcp.json', '.mcp.json', '.codex-plugin/plugin.json', '.agents/plugins/marketplace.json']) JSON.parse(await readFile(path.join(root, file), 'utf8'));
for (const file of ['public/index.html', 'public/app.js', 'public/host-bridge.js', 'public/style.css', 'src/panel.mjs', 'src/panel-actions.mjs', 'vendor/mcp-runtime.mjs', 'vendor/native-probe-app.js', 'skills/chat-clips/SKILL.md', 'assets/icon.svg', 'scripts/launch-mcp']) await access(path.join(root, file));
console.log('Syntax, manifests and plugin files verified.');
