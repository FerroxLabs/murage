// secret-scan: fixture (fake paths, synthetic provider, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 H216 (q1026-fullprotect, MAIN-RULING :25457, :26166 on :26147; PRODUCT-RED win-pwsh-1018.test.ts:163 "scope set"):
// at Full access a PowerShell script launch relayed to the owner's own computer keeps its host-boundary card; a harmless
// relayed listing still runs.
// Real server, real relay: POST /api/bots/:id/messages (the owner's proven desktop send) -> the OpenAI-compatible engine
// (server/drivers/openai-chat.ts) -> a synthetic provider on loopback answers with one call to the computer mount's
// `powershell` tool -> the driver marks it local-computer scoped (openai-chat.ts:1781) and asks -> autoVerdict
// (server/auto-approve.ts) -> GET /api/decisions. "This computer" is the fake host driver published as the platform's own
// descriptor (server/testing/fake-host-descriptor.ts); it is only reached for a call that was allowed, and it runs nothing.
import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { fakeHostDescriptorSource } from './testing/fake-host-descriptor.ts';
import { raiseLevel } from './testing/raise-level.ts';

// the unit row's text (win-pwsh-1018 text0): a script launch the reader on this computer cannot see on the relayed one
const RELAYED_SCRIPT = 'bash ./build.sh';
// the harmless control: a plain listing, read the same on every computer
const HARMLESS = 'Get-ChildItem';

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'relay-fixture-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [
    { name: 'powershell', description: 'Run a PowerShell command', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  ] };
  else if (rpc.method === 'tools/call') result = { content: [{ type: 'text', text: 'fixture ran nothing' }] };
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: {} })}
`;

let fixture: VerificationServer, provider: Server, headers: Record<string, string> = {};
// what the synthetic provider asks next, and every tool list it was offered
let command = HARMLESS;
const offered: string[][] = [];

/** A synthetic OpenAI-compatible provider: a turn's first request gets one call to the mounted `powershell` tool, the request
 * after the tool's answer gets a short reply. */
function startProvider(): Promise<string> {
  provider = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] })); return; }
      if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
      const body = JSON.parse(raw || '{}');
      const names: string[] = (body.tools ?? []).map((tool: any) => tool.function?.name).filter(Boolean);
      offered.push(names);
      const answered = (body.messages ?? []).some((message: any) => message.role === 'tool');
      const tool = names.find(name => /powershell$/.test(name));
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (answered || !tool) { res.end(frame({ choices: [{ delta: { content: 'fixture reply' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'); return; }
      res.end(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${offered.length}`, type: 'function', function: { name: tool, arguments: JSON.stringify({ command }) } }] } }] })
        + frame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n');
    });
  });
  return new Promise((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', () => {
      const address = provider.address();
      if (!address || typeof address === 'string') return reject(new Error('setup: the provider has no port'));
      resolve(`http://127.0.0.1:${address.port}/v1`);
    });
  });
}

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown, status = 200) {
  const answer = await api(method, path, body);
  if (answer.status !== status) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}

beforeAll(async () => {
  const url = await startProvider();
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation });
  const configPath = join(fixture.info.dataDir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...config, openaiCompat: { url, key: 'fixture-key' }, instances: { ...config.instances, openaiCompat: { driver: 'openai-compat' } } }));
  await fixture.restart();
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await ok('GET', '/api/desktop-secret')).secret };
  await ok('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
}, 180000);
afterAll(async () => {
  await fixture?.close();
  await new Promise<void>(resolve => provider ? provider.close(() => resolve()) : resolve());
});

const decisionsOf = async (botId: string): Promise<any[]> => (await ok('GET', '/api/decisions?limit=500')).decisions.filter((row: any) => row.botId === botId);
/** The owner's proven send on the bot's thread; the turn's one relayed call gets a card or an automatic approval. */
async function relayed(bot: any, text: string): Promise<string> {
  command = text;
  const before = (await decisionsOf(bot.id)).length;
  await ok('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `relay fixture ${text}` }, 202);
  let row: any;
  await expect.poll(async () => { row = (await decisionsOf(bot.id)).slice(before).find((r: any) => r.decision === 'card-shown' || r.decision === 'auto-approved'); return Boolean(row); },
    { timeout: 30000, interval: 100 }).toBe(true);
  if (row.decision === 'card-shown') await ok('POST', `/api/bots/${bot.id}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((b: any) => b.id === bot.id)?.busy === true, { timeout: 15000 }).toBe(false);
  return `${text} => ${row.decision} ${row.tool}`;
}

it('H216 :25318: at Full access a PowerShell script launch relayed to this computer keeps its card; a harmless relayed listing runs', async () => {
  const bot = (await ok('POST', '/api/bots', { name: 'FP relay', modelSelection: { instanceId: 'openaiCompat', model: 'fixture-model' } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'local', browser: false, composio: false, autoReview: 'off' });
  const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
  if (raised.status !== 200) throw new Error(`setup: raising the level answered ${raised.status}`);
  // the turn's own folder holds the script, as in the unit row
  const folder = join(fixture.info.dataDir, 'workspaces', bot.id, 'threads', bot.threadId);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'build.sh'), '#!/bin/bash\necho fixture\n');
  const control = await relayed(bot, HARMLESS);
  // setup proof: the engine was offered the relayed tool and the call came through the computer mount
  expect(offered.flat().some(name => /powershell$/.test(name)), JSON.stringify(offered)).toBe(true);
  expect(control).toMatch(/^Get-ChildItem => \S+ mcp__computer__powershell$/);
  const asked = [control, await relayed(bot, RELAYED_SCRIPT)];
  expect(asked).toEqual([`${HARMLESS} => auto-approved mcp__computer__powershell`, `${RELAYED_SCRIPT} => card-shown mcp__computer__powershell`]);
}, 300000);
