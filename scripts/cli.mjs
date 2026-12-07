#!/usr/bin/env node
import { ensureService, runService, selectorUrl, serviceRequest } from '../src/service.mjs';

const [command = 'open', ...args] = process.argv.slice(2);
try {
  if (command === 'serve') await runService();
  else if (command === 'open') {
    const runtime = await ensureService();
    const threadIndex = args.indexOf('--thread');
    const threadId = threadIndex >= 0 ? args[threadIndex + 1] : process.env.CODEX_THREAD_ID;
    process.stdout.write(JSON.stringify({ url: selectorUrl(runtime, threadId), message: '在 Codex 右侧浏览器面板打开此 URL，选择消息后确认保存并复制链接。' }) + '\n');
  } else if (command === 'list') {
    process.stdout.write(JSON.stringify(await serviceRequest(await ensureService(), '/api/library'), null, 2) + '\n');
  } else if (command === 'read' && args[0]) {
    const result = await serviceRequest(await ensureService(), `/api/library/${encodeURIComponent(args[0])}`);
    process.stdout.write(result.markdown);
  } else if (command === 'copy' && args[0]) {
    process.stdout.write(JSON.stringify(await serviceRequest(await ensureService(), `/api/library/${encodeURIComponent(args[0])}/copy`, { format: args.includes('--markdown') ? 'markdown' : 'path' })) + '\n');
  } else throw new Error('用法：node scripts/cli.mjs open [--thread ID] | serve | list | read ID | copy ID [--markdown]');
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
