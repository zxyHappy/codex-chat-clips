import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.3.1';
export function resolvePaths(env = process.env) {
  const codexHome = path.resolve(env.CHAT_CLIPS_CODEX_HOME || env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  const dataRoot = path.resolve(env.CHAT_CLIPS_DATA || path.join(codexHome, 'chat-clips'));
  return { codexHome, dataRoot, archiveRoot: path.join(dataRoot, 'archives'), runtimePath: path.join(dataRoot, 'runtime.json') };
}
