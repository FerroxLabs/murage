// q1025-routinecua (MAIN-RULING n4:17089 (1)): a routine whose own task names
// a way to do it ("Use the computer screen: ...") uses that way; "prefer what
// is already allowed" applies only when the task names none. On v6a the
// routine primer said "Prefer what is already allowed" with no exception, and
// a "Use the computer screen" routine on a bot with This computer ready ran
// the card-free built-in browser instead (FINDING n4:17053 F4, CAUSE :17063).
//
// Real path: a booted harness, a bot set to This computer (mounted through the
// real descriptor read, server/testing/fake-host-descriptor.ts), the routine
// started with POST /api/routines/:id/run, and the system prompt and MCP
// config the engine was handed, read from the fake engine's dump history.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";

/** Linux and macOS mount this computer from the descriptor; Windows never does (fake-host-descriptor.ts). */
const HOST_MOUNTS = process.platform === "darwin" || process.platform === "linux";

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'routine-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [{ name: 'fixture_ping', description: 'No computer action', inputSchema: { type: 'object', properties: {} } }] };
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { CUA_DRIVER_RS_TELEMETRY_ENABLED: "'0'", CUA_DRIVER_RS_UPDATE_CHECK: "'false'" } })}
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
`;

let fixture: VerificationServer, headers: Record<string, string>;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = (await response.json()) as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBeLessThan(300);
  return answer;
};

/** The first dumped engine turn whose prompt carries `tag` (one JSON line per dumped turn). */
async function dumpedTurn(tag: string): Promise<any> {
  let found: any;
  await expect.poll(() => {
    let lines: string[] = [];
    try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n"); } catch { return false; }
    for (const line of lines) {
      if (!line) continue;
      let dump: any;
      try { dump = JSON.parse(line); } catch { continue; }
      if (JSON.stringify(dump.prompt ?? null).includes(tag)) { found = dump; return true; }
    }
    return false;
  }, { timeout: 45_000 }).toBe(true);
  return found;
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { dumpLog: true, instrumentationSource: instrumentation });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it.runIf(HOST_MOUNTS)("RC1 a routine that says \"Use the computer screen\" is offered the computer and told to use the way its task names", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: "Fern", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "local", composio: false });
  const tag = "ROUTINE_NAMED_METHOD_1";
  const routine = (await api("POST", "/api/routines", { botId: bot.id, name: "Shop check", prompt: `Use the computer screen: open the shop page in the browser and read the title. ${tag}`, schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  await api("POST", `/api/routines/${routine.id}/run`, {});
  const turn = await dumpedTurn(tag);
  const system = String(turn.systemPrompt ?? "");
  // A routine turn, and the computer is mounted and offered (true on v6a too: the tool was never lost, CAUSE :17063).
  expect(system).toContain("This task is a routine run and nobody is watching it.");
  expect(turn.mcpConfig?.mcpServers?.computer, "This computer is mounted on the routine turn").toBeTruthy();
  expect(system).toContain("drive a computer through the computer tools");
  // The ruling: the way the owner's task names wins; "already allowed" only when it names none.
  expect(system).toContain("When the owner's own instructions for this task name a way to do it (the computer screen, their Chrome, the built-in browser), use that way even if it waits for their approval. When they name none, prefer what is already allowed.");
  expect(system, "no unconditional already-allowed steer left anywhere in the prompt").not.toMatch(/Prefer what is already allowed/);
}, 120_000);
