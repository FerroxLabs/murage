// MAC LAUNCH PROMPT, permission revoked after the turn mounted a running driver (MAIN 2026-11-30T06:16Z, trigger 2):
// the turn mounts on a ready descriptor, then the app republishes permissions-required. The booted production server
// lists the driver's names without spawning, holds the first call for the one ask, and runs it only after the grant
// (the fake driver answers "ran-before-grant" if it is reached while the descriptor is not yet marked granted).
// The desktop is a recorder on the parent port; the test plays the app by republishing the descriptor.
// HEADLESS ONLY: darwin is spoofed in the harness child, nothing touches a screen.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const log = process.env.FIXTURE_HOST_LOG;
const gate = process.env.FIXTURE_HOLD_GATE;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') appendFileSync(log + '.sessions', '1' + String.fromCharCode(10));
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'tool-ask-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [
    { name: 'get_screen_size', description: 'No computer action', inputSchema: { type: 'object', properties: {} } },
    { name: 'health_report', description: 'No computer action', inputSchema: { type: 'object', properties: {} } },
  ] };
  else if (rpc.method === 'tools/call') {
    appendFileSync(log, rpc.params.name + String.fromCharCode(10));
    if (rpc.params.name === 'check_permissions') process.exit(3);
    if (rpc.params.name === 'health_report') {
      writeFileSync(gate + '.started', '1');
      while (!existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 25));
    }
    const granted = JSON.parse(readFileSync(process.env.FIXTURE_DESCRIPTOR, 'utf8')).granted === true;
    result = { content: [{ type: 'text', text: granted ? 'tool-ask-pong' : 'ran-before-grant' }] };
  }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
Object.defineProperty(process, 'platform', { value: 'darwin' });
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
const driver = path.join(dataDir, 'fake-host-driver.mjs');
fs.writeFileSync(driver, '#!' + process.execPath + String.fromCharCode(10) + ${JSON.stringify(fakeHostSource)});
fs.chmodSync(driver, 0o755);
fs.writeFileSync(path.join(dataDir, 'cua-connection.json'), JSON.stringify({ mode: 'embedded', status: 'ready', generation: '0123456789ab', socketPath: path.join(dataDir, 'cua.sock'), mcpCommand: driver, mcpArgs: ['mcp'], mcpEnv: { FIXTURE_HOST_LOG: path.join(dataDir, 'host-calls.log'), FIXTURE_HOLD_GATE: path.join(dataDir, 'hold-gate'), FIXTURE_DESCRIPTOR: path.join(dataDir, 'cua-connection.json'), CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: 'false' } }));
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
process.parentPort = { on() {}, postMessage(message) { fs.appendFileSync(path.join(dataDir, 'parent-messages.log'), JSON.stringify(message) + String.fromCharCode(10)); } };
`;

const DARWIN_SPOOF_HOST = process.platform !== "win32";
let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
const hostCalls = () => {
  const file = join(fixture.info.dataDir, "host-calls.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
};
const parentMessages = (): any[] => {
  const file = join(fixture.info.dataDir, "parent-messages.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const toolAsks = () => parentMessages().filter((m) => m.type === "murage:cua-tool-call").length;
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const hostRpc = async (token: string, tool: string, method: "tools/call" | "tools/list" = "tools/call") => {
  const response = await fetch(`${fixture.info.url}/api/internal/host-computer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(method === "tools/list" ? { method } : { method, params: { name: tool, arguments: {} } }),
  });
  return { status: response.status, body: await response.json() as any };
};
const publishDescriptor = (granted: boolean) => {
  const dir = fixture.info.dataDir;
  writeFileSync(join(dir, "cua-connection.json"), JSON.stringify({
    ...(granted ? { granted: true } : {}), mode: "embedded", status: "ready", generation: "0123456789ab", socketPath: join(dir, "cua.sock"), mcpCommand: join(dir, "fake-host-driver.mjs"), mcpArgs: ["mcp"],
    mcpEnv: { FIXTURE_HOST_LOG: join(dir, "host-calls.log"), FIXTURE_HOLD_GATE: join(dir, "hold-gate"), FIXTURE_DESCRIPTOR: join(dir, "cua-connection.json"), CUA_DRIVER_RS_TELEMETRY_ENABLED: "0", CUA_DRIVER_RS_UPDATE_CHECK: "false" },
  }));
};
const publishGranted = () => publishDescriptor(true);
const publishReady = () => publishDescriptor(false);
const publishPending = () => writeFileSync(join(fixture.info.dataDir, "cua-connection.json"), JSON.stringify({ mode: "unavailable", reasonCode: "permissions-required" }));

async function turnOnScreen(name: string, setting: "local" | "default" | "auto" = "local") {
  publishReady();
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  if (setting === "default") expect(bot.computer, "a new bot on a Mac with nothing granted keeps computer use on, not off").not.toBe("off");
  const patched = await api("PATCH", `/api/bots/${bot.id}`, setting === "default" ? { composio: false, browser: false } : setting === "auto" ? { composio: false, browser: false, computer: null } : { composio: false, browser: false, computer: "local" });
  expect(patched.status, JSON.stringify([patched.body, bot.id])).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `__fixture_hold_authority__ ${name}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000 }).toContain(name);
  const mounted = dump()?.mcpConfig?.mcpServers?.computer;
  expect(mounted, "the turn mounted the running driver").toBeTruthy();
  publishPending();
  return { bot, token: mounted.env.MURAGE_CONTROL_TOKEN as string };
}

beforeAll(async () => {
  if (!DARWIN_SPOOF_HOST) return;
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 24_199, span: 200 } });
  const secret = parentMessages().find((m) => m.type === "murage:desktop-secret")?.secret;
  expect(secret, "the desktop proof was pushed to the parent port").toBeTruthy();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it.runIf(DARWIN_SPOOF_HOST)("revoked grant: listing tools answers the driver's names, spawns nothing and never asks", async () => {
  const { bot, token } = await turnOnScreen("pending-list");
  try {
    const listed = await hostRpc(token, "", "tools/list");
    expect(listed.status).toBe(200);
    // B11a L7 (q1026-browserfix r23): whole-screen get_desktop_state is class X, never sent, so tools/list no longer offers it.
    expect(listed.body.tools.map((tool: any) => tool.name)).toEqual(expect.arrayContaining(["click", "get_window_state"]));
    expect(listed.body.tools.map((tool: any) => tool.name)).not.toContain("get_desktop_state");
    expect(hostCalls().length, "no driver was started").toBe(0);
    expect(toolAsks()).toBe(0);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 90_000);

it.runIf(DARWIN_SPOOF_HOST)("revoked grant: the first call asks once and, when the owner allows it, runs on the driver", async () => {
  const { bot, token } = await turnOnScreen("pending-grant");
  try {
    const call = hostRpc(token, "get_screen_size");
    await expect.poll(() => toolAsks(), { timeout: 15_000 }).toBe(1);
    expect(hostCalls().length, "the call waits for the answer, nothing ran yet").toBe(0);
    publishGranted();
    const answered = await call;
    expect(answered.status).toBe(200);
    expect(answered.body.content[0].text).toBe("tool-ask-pong");
    expect(hostCalls()).toEqual(["get_screen_size"]);
    expect(toolAsks()).toBe(1);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 120_000);

it.runIf(DARWIN_SPOOF_HOST)("revoked grant: a call the owner never allows is told what to do, runs nothing, and a later call does not ask again", async () => {
  const callsBefore = hostCalls().length;
  // the earlier row already spent this server run's one ask
  const { bot, token } = await turnOnScreen("pending-denied");
  try {
    const refused = await hostRpc(token, "get_screen_size");
    expect(refused.status).toBe(200);
    expect(refused.body.isError).toBe(true);
    expect(refused.body.content[0].text).toContain("Accessibility and Screen Recording");
    expect(refused.body.content[0].text).toContain("Allow control of this computer");
    expect(hostCalls().length, "nothing reached a driver").toBe(callsBefore);
    expect(toolAsks()).toBe(1);
    const again = await hostRpc(token, "get_screen_size");
    expect(again.body.isError).toBe(true);
    expect(toolAsks(), "once per launch").toBe(1);
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
  }
}, 120_000);

