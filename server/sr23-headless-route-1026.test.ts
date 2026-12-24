// SR23 (QUESTION n4:21536, MAIN-RULING :21566, ledger SR23): nothing in production writes headlessBrowsersByThread or spawns the
// headlessBrowser proxy (git grep in q1026-acpwarm-r42/SITES.md), so the map, its close path and /api/internal/headless-browser are
// removed. Booted server (Linux): an owner turn with the built-in browser is held open; the browser proxy's own live computer
// capability (read from the spawned proxy's env) calls DELETE /api/internal/headless-browser. The route is unregistered now,
// so it takes the fixed internal-route refusal; red-at-79d64150d2: 200 {"closed":true} (the dead release path answered).
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal-line.ts";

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
fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
const file = path.join(dataDir, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.instances.fuigoshape = { driver: 'fuigoAgent', displayName: 'Fuigo shape', config: { cli: ${JSON.stringify(FAKE_ACP)} }, environment: {
  FAKE_ACP_RPC_FULL_LOG: path.join(dataDir, 'rpc.jsonl'),
  FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1',
  FAKE_ACP_MODE: 'gated-result:text', FAKE_ACP_PROMPT_GATE: path.join(dataDir, 'prompt.gate') } };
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
const rpc = () => { const file = join(fixture.info.dataDir, "rpc.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };

beforeAll(async () => {
  chmodSync(FAKE_ACP, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 60_000);
afterAll(async () => { if (fixture) writeFileSync(join(fixture.info.dataDir, "prompt.gate"), ""); await fixture?.close(); });

it("SR23 a live browser computer capability on DELETE /api/internal/headless-browser gets the internal-route refusal, not the removed release", async () => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "fuigoshape");
  expect(instance, "fuigoshape instance").toBeTruthy();
  const created = await api("POST", "/api/bots", { name: "Headless route fixture", modelSelection: { instanceId: "fuigoshape", model: instance.models.options[0]?.id || instance.models.default || "fixture-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "owner browser turn", threadId: bot.threadId })).status).toBe(202);
  // the turn is held inside session/prompt (gated-result), so its capabilities are live
  await expect.poll(() => rpc().filter(row => row.method === "session/prompt").length, { timeout: 40_000 }).toBe(1);
  // the server's mount relay spawns the browser proxy with this turn's capability in its env (cli-mount-relay.ts spawnMount); read it
  // from that live process, as the proxy itself holds it (Linux /proc)
  const holders = () => readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
    try {
      if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("unified-browser-proxy")) return [];
      const env = Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      // only this fixture's proxy for this bot (its control URL names the fixture's port and the bot), never another server's
      const own = typeof env.MURAGE_CONTROL_URL === "string" && new URL(env.MURAGE_CONTROL_URL).port === new URL(fixture.info.url).port
        && new URL(env.MURAGE_CONTROL_URL).searchParams.get("botId") === bot.id;
      return own && env.MURAGE_CONTROL_TOKEN ? [{ token: env.MURAGE_CONTROL_TOKEN, control: env.MURAGE_CONTROL_URL }] : [];
    } catch { return []; }
  });
  await expect.poll(() => holders().length, { timeout: 20_000 }).toBeGreaterThan(0);
  const { token: credential, control } = holders()[0]!;
  // positive control: the same capability is live and bound (the proxy's own computer-control read answers), so the refusal below is the route's
  const live = await fetch(control, { headers: { authorization: `Bearer ${credential}` } });
  expect(live.status, await live.text()).toBe(200);
  const response = await fetch(new URL("/api/internal/headless-browser", fixture.info.url), { method: "DELETE", headers: { authorization: `Bearer ${credential}` } });
  // THE ROW: the route is gone; the call is refused like any unregistered internal route
  expect({ status: response.status, body: await response.text() }).toEqual({ status: 409, body: LEDGER_REFUSAL_LINE });
}, 120_000);
