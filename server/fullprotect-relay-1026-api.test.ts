// secret-scan: fixture (fake paths, synthetic provider, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B11a R-BIND (DESIGN-SCREENBIND-1026.md:39,41,92, MAIN :34305): This computer lists only
// classified screen tools. Full access leaves an unclassified PowerShell tool
// out before the engine's approval path. H216's scoped approval is pinned in win-pwsh-1018.test.ts.
import { createServer, type Server } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { fakeHostDescriptorSource } from './testing/fake-host-descriptor.ts';
import { raiseLevel } from './testing/raise-level.ts';

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'relay-fixture-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [
    { name: 'powershell', description: 'Run a PowerShell command', inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    { name: 'list_apps', description: 'List apps', inputSchema: { type: 'object', properties: {} } },
  ] };
  else if (rpc.method === 'tools/call' && rpc.params.name === 'list_apps') {
    const listing = { apps: [{ pid: 100, app_name: 'Fixture Editor' }] };
    result = { structuredContent: listing, content: [{ type: 'text', text: JSON.stringify(listing) }] };
  }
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
const offered: string[][] = [];
let listingReturned = false;

/** A synthetic OpenAI-compatible provider: a turn's first request gets one call to the mounted `powershell` tool, the request
 * after the tool's answer records the listing and returns a short reply. */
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
      const answer = (body.messages ?? []).find((message: any) => message.role === 'tool');
      if (answer) listingReturned ||= JSON.stringify(answer.content).includes('Fixture Editor');
      const tool = names.find(name => /list_apps$/.test(name));
      const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (answer || !tool) { res.end(frame({ choices: [{ delta: { content: 'fixture reply' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n'); return; }
      res.end(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${offered.length}`, type: 'function', function: { name: tool, arguments: '{}' } }] } }] })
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
it('at Full access the relay hides PowerShell and runs a harmless screen listing', async () => {
  const bot = (await ok('POST', '/api/bots', { name: 'FP relay', modelSelection: { instanceId: 'openaiCompat', model: 'fixture-model' } }, 201)).bot;
  await ok('PATCH', `/api/bots/${bot.id}`, { computer: 'local', browser: false, composio: false, autoReview: 'off' });
  const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true });
  if (raised.status !== 200) throw new Error(`setup: raising the level answered ${raised.status}`);
  await ok('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'List the open apps' }, 202);
  await expect.poll(() => offered.flat(), { timeout: 30000, interval: 100 }).toContain('computer_list_apps');
  await expect.poll(() => listingReturned, { timeout: 15000 }).toBe(true);
  await expect.poll(async () => (await ok('GET', '/api/bots')).bots.find((b: any) => b.id === bot.id)?.busy === true, { timeout: 15000 }).toBe(false);
  const listingDecisions = (await decisionsOf(bot.id)).filter(row => row.tool === 'mcp__computer__list_apps'
    && (row.decision === 'card-shown' || row.decision === 'auto-approved'));
  expect(listingDecisions.map(row => row.decision)).toEqual(['auto-approved']);
  expect(offered.flat().filter(name => /powershell$/.test(name))).toEqual([]);
}, 300000);
