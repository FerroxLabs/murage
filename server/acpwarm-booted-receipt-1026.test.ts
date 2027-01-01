// P15 H2 (MAIN-RULING n4:21286 (2)(4), OPUS :21402 / FABLE :21405): the real release receipt on a booted server. A Fuigo-shaped
// owner bot with its built-in browser sends two owner messages over HTTP; the host passes its own hook (index.ts direct owner turn,
// releaseBrowserClaim -> releaseBrowserClaimForThread(.., true)) and the engine parks only on that receipt. Under both flags the
// second turn reuses the first engine (1 spawn); without the hook, or with a receipt that is not true, the browser keeps the
// single-use retire and the second turn starts cold (2 spawns).
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const instrumentation = `
import { registerHooks } from 'node:module';
process.env.NODE_ENV = 'test'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
const fs = await import('node:fs');
const path = await import('node:path');
const dataDir = process.env.MURAGE_DATA_DIR;
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ['#!/bin/sh', 'echo "agent-browser ${AGENT_BROWSER_VERSION}"', ''].join('\\n'), { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
process.env.MURAGE_ACP_POOL = '1';
fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
const file = path.join(dataDir, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.features = { ...(cfg.features ?? {}), warmAcpReuse: true, warmS2r: true };
cfg.instances.fuigoshape = { driver: 'fuigoAgent', displayName: 'Fuigo shape', config: { cli: ${JSON.stringify(FAKE_ACP)} }, environment: {
  FAKE_ACP_SPAWN_LOG: path.join(dataDir, 'spawns.log'), FAKE_ACP_RPC_FULL_LOG: path.join(dataDir, 'rpc.jsonl'),
  FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_PROMPT_SCOPE: '1' } };
fs.writeFileSync(file, JSON.stringify(cfg));
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    export function createNativeBrowser() { return {
      request: async (method) => method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'Fixture page' }] },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '', connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    const patched = source.replace('export function agentBrowserIntegration(', 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir } }; }';
    return { format: 'module-typescript', shortCircuit: true, source: patched };
  }
  return nextLoad(url, context);
} });
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
const lines = (name: string) => { const file = join(fixture.info.dataDir, name); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
const spawns = () => lines("spawns.log").length;
/** the server names each session/new or session/load handed the engine, in order */
const sessions = () => lines("rpc.jsonl").map(line => JSON.parse(line)).filter(row => row.method === "session/new" || row.method === "session/load")
  .map(row => ((row.params?.mcpServers ?? []) as Array<{ name: string }>).map(server => server.name));
const prompts = () => lines("rpc.jsonl").map(line => JSON.parse(line)).filter(row => row.method === "session/prompt").length;

beforeAll(async () => {
  chmodSync(FAKE_ACP, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("H2 RECEIPT: a booted owner turn with the browser parks on the host's real release receipt and the next owner turn reuses the engine", async () => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "fuigoshape");
  expect(instance, "fuigoshape instance").toBeTruthy();
  const created = await api("POST", "/api/bots", { name: "Receipt fixture", modelSelection: { instanceId: "fuigoshape", model: instance.models.options[0]?.id || instance.models.default || "fixture-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);
  rmSync(join(fixture.info.dataDir, "spawns.log"), { force: true });
  const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
  for (const [i, text] of ["first owner browser turn", "second owner browser turn"].entries()) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    await expect.poll(prompts, { timeout: 40_000 }).toBe(i + 1);
    await expect.poll(busy, { timeout: 40_000 }).toBe(false);
  }
  // both turns carried the built-in browser (so the browser term, not its absence, decided the park)
  const handed = sessions();
  expect(handed.length, JSON.stringify(handed)).toBe(2);
  for (const names of handed) expect(names, JSON.stringify(handed)).toContain("browser");
  // THE ROW: the receipt answered true, so the first engine was parked and the second owner turn took it (1 process started)
  // Windows keeps no engine that carried a browser (acp/core.ts windowsKeptMountsOnly, row P15s): each turn starts its own.
  expect(spawns(), JSON.stringify(handed)).toBe(process.platform === "win32" ? 2 : 1);
}, 120_000);
