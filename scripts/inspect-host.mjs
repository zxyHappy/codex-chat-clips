// Uses the documented App Server API; never starts a thread or sends a prompt.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2);
const value = flag => { const i = args.indexOf(flag); return i < 0 ? null : args[i + 1]; };
const cli = value('--cli') || process.env.CODEX_CLI_PATH || 'codex';
const serverName = value('--server') || 'chat_clips';
const command = ['app-server'];
if (args.includes('--source')) {
  command.push('-c', `mcp_servers.${serverName}.command=${JSON.stringify(fileURLToPath(new URL('./launch-mcp', import.meta.url)))}`);
  command.push('-c', `mcp_servers.${serverName}.env.CODEX_MCP_NODE_PATH=${JSON.stringify(process.execPath)}`);
  command.push('-c', `mcp_servers.${serverName}.env.CHAT_CLIPS_DIAGNOSTICS="1"`);
}
command.push('--stdio');
const child = spawn(cli, command, { stdio: ['pipe', 'pipe', 'pipe'] });
const lines = createInterface({ input: child.stdout });
let nextId = 0;
const pending = new Map();
child.stderr.on('data', () => {});
lines.on('line', line => {
  try {
    const message = JSON.parse(line);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id); clearTimeout(request.timer);
    if (message.error) request.reject(new Error(`${message.error.code}: ${message.error.message}`));
    else request.resolve(message.result);
  } catch {}
});
function request(method, params) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timed out: ${method}`)); }, 25000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
try {
  await request('initialize', { clientInfo: { name: 'chat-clips-native-diagnostics', version: '0.3.1' }, capabilities: { experimentalApi: true } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
  const result = await request('mcpServerStatus/list', { serverName, detail: 'full', limit: 20 });
  const entries = result.data || result.servers || [];
  const summary = entries.filter(entry => (entry.name || entry.serverName) === serverName).map(entry => {
    const tools = Array.isArray(entry.tools) ? entry.tools : Object.values(entry.tools || {});
    return { name: entry.name || entry.serverName, serverCapabilities: entry.serverCapabilities, tools: tools.map(tool => ({ name: tool.name, ui: tool._meta?.['openai/ui'], resourceUri: tool._meta?.ui?.resourceUri })), resources: (entry.resources || []).map(resource => ({ uri: resource.uri, mimeType: resource.mimeType })) };
  });
  console.log(JSON.stringify({ client: cli, requestedServer: serverName, sourceOverride: args.includes('--source'), servers: summary }, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
finally {
  lines.close(); child.stdin.end(); child.kill('SIGTERM');
  for (const request of pending.values()) clearTimeout(request.timer);
}
