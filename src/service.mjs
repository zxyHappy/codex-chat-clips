import { mkdir, readFile, writeFile, unlink, open as openFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { resolvePaths, VERSION } from './paths.mjs';

const cliPath = fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function loadRuntime(paths = resolvePaths()) {
  try {
    const runtime = JSON.parse(await readFile(paths.runtimePath, 'utf8'));
    const url = new URL(runtime.origin);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !Number.isInteger(runtime.pid) || !runtime.token) return null;
    const response = await fetch(`${runtime.origin}/api/status`, { headers: { 'X-Chat-Clips-Token': runtime.token }, signal: AbortSignal.timeout(1500) });
    if (!response.ok) return null;
    const status = await response.json();
    if (status.dataRoot !== paths.dataRoot || status.codexHome !== paths.codexHome) return null;
    if (status.pid !== runtime.pid) return null;
    return { ...runtime, version: status.version };
  } catch { return null; }
}

export async function ensureService(paths = resolvePaths()) {
  const running = await loadRuntime(paths);
  if (running?.version === VERSION) return running;
  if (running) {
    try { process.kill(running.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  await mkdir(paths.dataRoot, { recursive: true, mode: 0o700 });
  const lockPath = path.join(paths.dataRoot, 'startup.lock');
  let lock;
  try { lock = await openFile(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    for (let n = 0; n < 50; n++) { await pause(100); const ready = await loadRuntime(paths); if (ready?.version === VERSION) return ready; }
    const { stat } = await import('node:fs/promises');
    if (Date.now() - (await stat(lockPath)).mtimeMs > 15000) {
      await unlink(lockPath).catch(() => {});
      return ensureService(paths);
    }
    throw new Error('本地面板正在启动，请稍后重试。');
  }
  try {
    const existing = await loadRuntime(paths);
    if (existing?.version === VERSION) return existing;
    const logPath = path.join(paths.dataRoot, 'service.log');
    const output = openSync(logPath, 'a', 0o600);
    const child = spawn(process.execPath, [cliPath, 'serve'], {
      detached: true,
      stdio: ['ignore', output, output],
      env: { ...process.env, CHAT_CLIPS_CODEX_HOME: paths.codexHome, CHAT_CLIPS_DATA: paths.dataRoot },
      windowsHide: true,
    });
    closeSync(output);
    let spawnError;
    child.once('error', error => { spawnError = error; });
    child.unref();
    for (let n = 0; n < 100; n++) {
      if (spawnError) throw spawnError;
      await pause(100);
      const ready = await loadRuntime(paths);
      if (ready?.version === VERSION) return ready;
    }
    throw new Error(`本地面板启动失败，请检查 ${logPath}`);
  } finally {
    await lock.close();
    await unlink(lockPath).catch(() => {});
  }
}

export function selectorUrl(runtime, threadId) {
  const hash = new URLSearchParams({ token: runtime.token });
  if (threadId) hash.set('thread', threadId);
  return `${runtime.origin}/#${hash}`;
}

export async function serviceResponse(runtime, route, body) {
  return fetch(`${runtime.origin}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-Chat-Clips-Token': runtime.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
}

export async function serviceRequest(runtime, route, body) {
  const response = await serviceResponse(runtime, route, body);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `操作失败：${response.status}`);
  return result;
}

export async function runService() {
  const { startServer } = await import('./server.mjs');
  const instance = await startServer();
  const { paths, origin, token } = instance;
  await mkdir(paths.dataRoot, { recursive: true, mode: 0o700 });
  await writeFile(paths.runtimePath, JSON.stringify({ pid: process.pid, origin, token, startedAt: new Date().toISOString() }), { mode: 0o600 });
  process.stderr.write(`Chat Clips ${origin} (local only)\n`);
  const stop = async () => {
    await instance.close();
    try { const runtime = JSON.parse(await readFile(paths.runtimePath, 'utf8')); if (runtime.pid === process.pid) await unlink(paths.runtimePath); } catch {}
    process.exit(0);
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  return instance;
}
