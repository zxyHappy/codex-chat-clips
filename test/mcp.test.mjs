import test from 'node:test';
import assert from 'node:assert/strict';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Client as ModernClient } from '@modelcontextprotocol/client';
import { StdioClientTransport as ModernTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PANEL_URI } from '../src/panel.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

async function connection(t, modern = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'chat-clips-sdk-'));
  const dataRoot = path.join(root, 'data');
  const Client = modern ? ModernClient : LegacyClient;
  const Transport = modern ? ModernTransport : LegacyTransport;
  const transport = new Transport({command:process.execPath,args:[fileURLToPath(new URL('../scripts/mcp.mjs',import.meta.url))],env:{...process.env,CHAT_CLIPS_CODEX_HOME:root,CHAT_CLIPS_DATA:dataRoot,CODEX_THREAD_ID:'startup-thread',CHAT_CLIPS_DIAGNOSTICS:'1'},stderr:'pipe'});
  transport.stderr?.on('data',()=>{});
  const client = new Client({name:'chat-clips-test',version:'1'},{capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}},...(modern?{versionNegotiation:{mode:{pin:'2026-07-28'}}}:{})});
  t.after(async()=>{
    await client.close();
    try {const runtime=JSON.parse(await readFile(path.join(dataRoot,'runtime.json'),'utf8'));process.kill(runtime.pid,'SIGTERM');}catch{}
    await rm(root,{recursive:true,force:true});
  });
  await client.connect(transport);
  return {client,dataRoot};
}
for (const modern of [false,true]) test(`${modern?'2026 discovery':'2025 initialization'}: official clients discover tools and real UI resources`,async t=>{
  const {client,dataRoot}=await connection(t,modern);
  assert.equal(client.getServerVersion().name,'codex-chat-clips');
  const tools=(await client.listTools()).tools;
  assert.deepEqual(tools.map(x=>x.name),['open_selector','list_excerpts','read_excerpt','copy_excerpt','export_excerpt','selector_action','native_panel_probe']);
  const opener=tools[0];
  assert.deepEqual(opener._meta['openai/ui'].entrypoints,[{type:'thread'}]);
  assert.equal(opener._meta['ui/resourceUri'],PANEL_URI);
  assert.deepEqual(tools.find(x=>x.name==='selector_action')._meta.ui.visibility,['app']);
  const resources=(await client.listResources()).resources;
  assert.equal(resources[0].mimeType,'text/html;profile=mcp-app');
  const result=await client.readResource({uri:PANEL_URI});
  assert.match(result.contents[0].text,/selector_action/);
  const log=await readFile(path.join(dataRoot,'mcp-diagnostics.jsonl'),'utf8');
  assert.match(log,modern?/server\/discover/:/initialize/);
  assert.match(log,/panel-resource-read/);
});
test('official SDK validates invalid arguments and unrecognized tools',async t=>{
  const {client}=await connection(t);
  const invalid=await client.callTool({name:'read_excerpt',arguments:{id:42}});
  assert.equal(invalid.isError,true);
  await assert.rejects(client.callTool({name:'unknown_tool',arguments:{}}),/not found|Unknown|exist/i);
});
test('unsupported client version is never echoed as supported',async t=>{
  const child=spawn(process.execPath,[fileURLToPath(new URL('../scripts/mcp.mjs',import.meta.url))],{stdio:['pipe','pipe','pipe']});
  child.stderr.on('data',()=>{});
  const lines=createInterface({input:child.stdout});
  t.after(()=>{lines.close();child.stdin.end();child.kill('SIGTERM');});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('initialize timed out')),5000);
    lines.on('line',line=>{const message=JSON.parse(line);if(message.id===1){clearTimeout(timer);resolve(message);}});
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2099-01-01',clientInfo:{name:'unknown-version-test',version:'1'},capabilities:{}}})+'\n');
  });
  assert.ok(result.result?.protocolVersion || result.error);
  assert.notEqual(result.result?.protocolVersion,'2099-01-01');
  if(result.result)assert.ok(['2025-03-26','2025-06-18','2025-11-25'].includes(result.result.protocolVersion));
});
test('empty panel calls use fresh request context in both protocol generations',async t=>{
  for(const modern of [false,true]){
    const {client,dataRoot}=await connection(t,modern);
    const calls=[{arguments:{},_meta:{threadId:'thread-A'}},{arguments:{},_meta:{threadId:'thread-B'}},{arguments:{threadId:'thread-explicit'},_meta:{threadId:'other'}},{arguments:{}}];
    const values=[];
    for(const call of calls)values.push((await client.callTool({name:'open_selector',...call})).structuredContent);
    assert.deepEqual(values.map(x=>x.threadId),['thread-A','thread-B','thread-explicit',null]);
    assert.equal(new URLSearchParams(new URL(values[3].url).hash.slice(1)).has('thread'),false);
    const secret='PRIVATE_CHAT_BODY_123';
    await client.callTool({name:'read_excerpt',arguments:{id:secret}});
    const log=await readFile(path.join(dataRoot,'mcp-diagnostics.jsonl'),'utf8');
    assert.ok(!log.includes(secret));assert.ok(!log.includes('token='));assert.ok(!log.includes('thread-A'));
  }
});
