// Fixture process: replay captured Fuigo stdout through the real ACP driver.
// Only the response id is rebound to the live request; payloads stay byte-equal.
import { readFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const source = process.argv[2];
const args = process.argv.slice(3);
const pick = args.includes('-m') ? args[args.indexOf('-m') + 1] : undefined;
if (process.argv.includes('--version')) { console.log('fuigo 1.0.41 (capture replay)'); process.exit(0); }
if (process.argv.includes('models')) { console.log('Default model: flux-auto\nAvailable models:\n  * flux-auto (default)'); process.exit(0); }
const records = readFileSync(source, 'utf8').trim().split('\n').map(JSON.parse);
const promptIndex = records.findIndex(r => r.direction === 'stdin' && JSON.parse(r.line).method === 'session/prompt');
const prompt = JSON.parse(records[promptIndex].line);
const initial = records.find(r => r.direction === 'stdout' && JSON.parse(r.line).id === 1);
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
let mcpServers = [];
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (process.env.FUIGO_REPLAY_REQUESTS) appendFileSync(process.env.FUIGO_REPLAY_REQUESTS, JSON.stringify({ method: m.method }) + '\n');
  const ok = result => send({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'initialize') ok(JSON.parse(initial.line).result);
  else if (m.method === 'session/new' || m.method === 'session/load') {
    mcpServers = (m.params?.mcpServers ?? []).map(({ name }) => ({ name, session: { enabled: true, status: 'ready', tools: [{ name: 'fixture_tool' }] } }));
    const models = pick ? { currentModelId: pick, availableModels: [{ modelId: pick }] } : undefined;
    ok({ sessionId: prompt.params.sessionId, models, _meta: { 'fuigo/permissionPolicy': { sha256: m.params?._meta?.['fuigo/permissionPolicySha256'] } } });
    send({ jsonrpc: '2.0', method: '_fuigo/mcp_initialized', params: { sessionId: prompt.params.sessionId, mcpToolCount: mcpServers.length, elapsedMs: 1 } });
  }
  else if (m.method === '_fuigo/mcp/list') ok({ servers: mcpServers });
  else if (m.method === 'session/prompt') {
    for (const r of records.slice(promptIndex + 1)) {
      if (r.direction !== 'stdout') continue;
      const frame = JSON.parse(r.line);
      if (frame.id === prompt.id && !frame.method) {
        // Replace only the numeric routing id; never reserialize error payloads.
        process.stdout.write(r.line.replace(/"id":\s*3(?=,)/, '"id":' + JSON.stringify(m.id)) + '\n');
        break;
      }
      process.stdout.write(r.line + '\n');
    }
  } else if (m.method === 'session/set_model') ok({ _meta: { model: m.params?.modelId === 'murage_selected' ? 'flux-auto' : m.params?.modelId } }); // the 1.0.51 answer (H99 SAFE SEQUENCE (4)); not a captured frame
  else if (m.id !== undefined) ok({});
});
