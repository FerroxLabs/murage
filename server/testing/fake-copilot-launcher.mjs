// Offline Copilot launcher contract. No tool or provider is contacted.
import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('copilot-fixture 1.0.105'); process.exit(0); }
if (!args.includes('--acp') || !args.includes('--stdio')) throw new Error('Both --acp and --stdio are required');
let sessionMethod;
const ref = args[args.indexOf('--additional-mcp-config') + 1];
if (!ref?.startsWith('@')) throw new Error('Launcher MCP config is required');
const { mcpServers } = JSON.parse(readFileSync(ref.slice(1), 'utf8'));
// COPILOT_FIXTURE_CONNECT=<file>: start every server of the launch file, as Copilot does at start-up, and write one line per server.
const connected = [];
async function connect(name, server) {
  const child = spawn(server.command, server.args, { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  connected.push(child);
  child.stdin.on('error', () => {});
  const waiting = new Map(); let id = 0;
  createInterface({ input: child.stdout }).on('line', line => { try { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); } catch {} });
  const gone = new Promise(resolve => { child.once('error', () => resolve(null)); child.once('close', () => resolve(null)); });
  const ask = (method, params) => Promise.race([gone, new Promise(resolve => { waiting.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); })]);
  const opened = await ask('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'copilot-fixture', version: '1' } });
  if (opened?.result) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const listed = opened?.result ? await ask('tools/list', {}) : null;
  appendFileSync(process.env.COPILOT_FIXTURE_CONNECT, JSON.stringify({ name, entry: server.args.join(' '), env: Object.keys(server.env).sort(), tools: listed?.result?.tools?.length ?? 0 }) + '\n');
}
const connecting = process.env.COPILOT_FIXTURE_CONNECT ? Promise.all(Object.entries(mcpServers).map(([name, server]) => connect(name, server))) : undefined;
process.on('exit', () => { for (const child of connected) child.kill(); });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (!msg.method || msg.id === undefined) continue;
  let result = {};
  if (msg.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] };
  if (msg.method === 'session/new' || msg.method === 'session/load') {
    sessionMethod = msg.method;
    if (msg.method === 'session/load' && msg.params.sessionId !== 'fixture-session') throw new Error('Expected the saved session');
    if (msg.params.mcpServers?.length) throw new Error('Copilot rejects client stdio servers');
    result = { sessionId: 'fixture-session', configOptions: [{ id: 'model', type: 'select', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] }] };
  }
  if (msg.method === 'session/prompt') {
    await connecting;
    const mountReceipt = process.env.COPILOT_FIXTURE_MOUNT_RECEIPT;
    let marker = mcpServers.agents?.env.FIXTURE_REVISION;
    if (mountReceipt) {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const rows = existsSync(mountReceipt) ? readFileSync(mountReceipt, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
        const current = rows[0]; // the test empties the file before each turn: a row belongs to this turn
        if (current) { marker = current.revision; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (marker === undefined) throw new Error('The server-owned fixture mount did not start');
    }
    appendFileSync(process.env.COPILOT_FIXTURE_RECEIPT, JSON.stringify({ pid: process.pid, sessionMethod, sessionId: msg.params.sessionId, configPath: ref.slice(1), names: Object.keys(mcpServers), marker }) + '\n');
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture reply" } } } }) + "\n");
    if (process.env.COPILOT_FIXTURE_HOLD === '1') continue;
    result = { stopReason: "end_turn" };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
}
