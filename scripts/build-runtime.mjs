import { build } from 'esbuild';
import { mkdir, copyFile, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
await mkdir(`${root}/vendor`, { recursive: true });
await build({ entryPoints: [`${root}/src/sdk-runtime.mjs`], outfile: `${root}/vendor/mcp-runtime.mjs`, bundle: true, platform: 'node', format: 'esm', target: 'node22', minify: true, legalComments: 'eof', banner: { js: "import { createRequire as sdkCreateRequire } from 'node:module'; const require = sdkCreateRequire(import.meta.url);" } });
await build({ entryPoints: [`${root}/src/native-probe-app.mjs`], outfile: `${root}/vendor/native-probe-app.js`, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, legalComments: 'eof' });
const packages = ['@modelcontextprotocol/server', '@modelcontextprotocol/core', '@modelcontextprotocol/sdk', '@modelcontextprotocol/ext-apps', '@openai/mcp-extensions', 'zod'];
const notices = [];
for (const name of packages) {
  const info = JSON.parse(await readFile(`${root}/node_modules/${name}/package.json`, 'utf8'));
  notices.push(`${name} ${info.version} — ${info.license}`);
  for (const file of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
    try { await copyFile(`${root}/node_modules/${name}/${file}`, `${root}/vendor/${name.replaceAll('/', '-')}-LICENSE.txt`); break; } catch {}
  }
}
await writeFile(`${root}/vendor/NOTICE.txt`, notices.join('\n') + '\n');
console.log('Built official MCP SDK runtime.');
