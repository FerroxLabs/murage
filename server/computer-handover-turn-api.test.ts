// SPDX-License-Identifier: AGPL-3.0-or-later
// The selected browser keeps web steps even when automation stops or the browser cannot mount.
// This drives the real turn admission over HTTP with the isolated fake Claude CLI, a fake "this computer"
// descriptor (so local control really mounts through readCuaConnection) and a fake agent-browser whose
// version check can hang or pass. The engine dump shows the browser instructions the server dispatched.
// The recorded task line and browser notes show what the owner saw for an unmounted browser.
// MAIN-RULING :33019 replaces the earlier browser-to-screen instructions.
import { computerFixtureFields } from "./testing/auto-host-facts.ts";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeBrowserEngineProgram, fakeBrowserEngineMark, FAKE_ENGINE_CHECK_MS } from "./testing/fake-browser-engine.ts";
import { BROWSER_UNAVAILABLE_PREFIX } from "../shared/browser-unavailable.ts";
import { shouldMountLocalComputer } from "./local-routing.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

/** "This computer" mounts only on macOS and Linux; elsewhere there is no handover to witness. */
const LOCAL_MOUNTS = shouldMountLocalComputer({ requested: "local", hostPlatform: process.platform, providerSupportsLocal: true });

const fakeHostSource = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'handover-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [{ name: 'fixture_ping', description: 'No computer action', inputSchema: { type: 'object', properties: {} } }] };
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
const { registerHooks } = await import('node:module');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);

${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { FIXTURE_HOST_SECRET: "'synthetic-host-only'" } })}

const mode = path.join(dataDir, 'engine-mode');
fs.writeFileSync(mode, 'hang\\n');
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ${fakeBrowserEngineProgram("mode")}, { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    export function createNativeBrowser() { return {
      request: async (method) => method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'Fixture page' }] },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '',
      connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    // Each anchor is checked on its own, so a moved anchor fails here instead of a silent 20 s check or a refused launch.
    const anchors = [/AGENT_BROWSER_VERIFY_TIMEOUT_MS = [0-9_]+/, 'export function agentBrowserIntegration('];
    for (const anchor of anchors) if (!(typeof anchor === 'string' ? source.includes(anchor) : anchor.test(source))) throw new Error('Browser engine fixture anchor changed: ' + anchor);
    // A short version-check budget so a hanging check fails inside the test.
    const patched = source.replace(anchors[0], 'AGENT_BROWSER_VERIFY_TIMEOUT_MS = ${FAKE_ENGINE_CHECK_MS}')
      // Container hosts refuse real engine launches; the native relay above is fake, so mount a stub spec instead.
      .replace(anchors[1], 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir } }; }';
    return { format: 'module-typescript', shortCircuit: true, source: patched };
  }
  return nextLoad(url, context);
} });
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;

const api = async (method: string, path: string, body?: unknown) => {
  if (method === "PATCH" && path.startsWith("/api/bots/") && body && typeof body === "object" && ("useMyChrome" in body || "browserTransport" in body))
    body = await confirmedBrowserFields(fixture.info.url, headers, path, body as Record<string, unknown>);
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
};
/** Set the next check's answer and change the binary, so the next turn really runs a fresh check whatever ran before. */
const setEngine = (mode: "hang" | "ok") => {
  writeFileSync(join(fixture.info.dataDir, "engine-mode"), `${mode}\n`);
  appendFileSync(join(fixture.info.dataDir, "fake-agent-browser"), fakeBrowserEngineMark(`${mode} ${Date.now()}`));
};
/** The quiet browser-unavailable notes the turn left in its conversation. */
const unavailableNotes = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[])
    .filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith(BROWSER_UNAVAILABLE_PREFIX)).map((m) => String(m.tool.name));
const dump = () => {
  try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; }
};
const createBot = async (name: string, patch: Record<string, unknown>) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  const patched = await api("PATCH", `/api/bots/${bot.id}`, computerFixtureFields({ composio: false, ...patch }));
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return bot;
};
/** The request's one server-written route line (GET /api/bots task record, MAIN-RULING n4:15701/:15728). */
const routeLineOf = async (bot: any) =>
  (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.routeLine;
/** Existing retry action for a failed built-in browser check. */
const retryLine = () => expect.objectContaining({ state: "no-web", rung: 0, code: "builtin_restart", button: "try-again" });
/** Send one message and return what the engine was given once the turn settled. */
const runTurn = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 20_000 }).toBe(true);
  const busy = async () =>
    (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
  await expect.poll(busy, { timeout: 20_000 }).toBe(false);
  const captured = dump();
  expect(captured, "the provider turn never started").not.toBeNull();
  return { system: String(captured.systemPrompt ?? ""), servers: captured.mcpConfig?.mcpServers ?? {} };
};

beforeAll(async () => {
  if (!LOCAL_MOUNTS) return;
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_699, span: 1 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => {
  await fixture?.close();
});

it.runIf(LOCAL_MOUNTS)("a failed built-in browser on this computer shows a browser retry, with no screen handover", async () => {
  setEngine("hang");
  const bot = await createBot("Handover built-in fixture", { computer: "local" });
  const turn = await runTurn(bot, "book the table on the site");
  // Real mounts: this computer is on, the browser is not.
  expect(turn.servers.computer, "this computer did not mount").toBeDefined();
  expect(turn.servers.browser).toBeUndefined();
  // The retry stays on the selected browser.
  expect(await routeLineOf(bot), "W-R1 a failed browser should show the browser retry").toEqual(retryLine());
  expect(turn.system).not.toContain("Switching to the computer:");
  expect(await unavailableNotes(bot.threadId)).toEqual([expect.stringContaining("browser-cause:builtin_restart")]);
}, 60_000);

// Auto still mounts this computer for native steps. A failed browser check offers a retry for web steps.
// The browser failure does not consume the one-time consent for this computer.
it.runIf(LOCAL_MOUNTS)("a failed built-in browser on Auto keeps the screen for native steps and offers a browser retry", async () => {
  setEngine("hang");
  const bot = await createBot("Handover Auto fixture", { computer: null });
  expect((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).computer).toBeUndefined();
  const turn = await runTurn(bot, "book the table on Auto");
  expect(turn.servers.computer, "Auto did not mount this computer").toBeDefined();
  expect(turn.servers.browser).toBeUndefined();
  expect(await routeLineOf(bot), "W-R2 a failed browser on Auto should show the browser retry").toEqual(retryLine());
  expect(turn.system).not.toContain("Switching to the computer:");
}, 60_000);

it.runIf(LOCAL_MOUNTS)("the same failed check on Auto after the owner said no to this computer: no rung 3", async () => {
  setEngine("hang");
  const bot = await createBot("Handover Auto declined fixture", { computer: null, hostComputerConsent: "declined" });
  const turn = await runTurn(bot, "book the table on declined Auto");
  expect(turn.servers.computer).toBeUndefined();
  expect(turn.system).not.toContain("BROWSER TO COMPUTER");
  expect((await routeLineOf(bot))?.state, "a declined bot got a rung-3 line").not.toBe("screen");
}, 60_000);

// MAIN-RULING :32647: a disconnected extension keeps its own tools.
// The first browser call offers its Connect card. Admission stays quiet.
// The computer remains available for a non-web step when the owner permits it.
// The waiting extension never moves web steps to the computer.
it.runIf(LOCAL_MOUNTS)("the owner's browser never set up, on Auto: its tools stay, no own browser and no move to this computer", async () => {
  setEngine("ok");
  const bot = await createBot("Handover Auto extension fixture", { computer: null });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" })).status).toBe(200);
  const turn = await runTurn(bot, "check my order in my browser on Auto");
  expect(turn.servers.computer, "Auto did not mount this computer").toBeDefined();
  expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the owner's browser tools did not mount").toBe("extension");
  expect(turn.system, "not connected moved the web task to the screen").not.toMatch(/extension_setup_required|the extension is not connected/);
  expect(turn.system).not.toContain("Switching to the computer:");
  expect(await unavailableNotes(bot.threadId), "a card before any browser call").toEqual([]);
}, 60_000);

it.runIf(LOCAL_MOUNTS)("a blocked web page on Auto stays in the mounted browser", async () => {
  setEngine("ok");
  const bot = await createBot("Handover Auto mounted fixture", { computer: null });
  const turn = await runTurn(bot, "read the menu page on Auto");
  expect(turn.servers.computer, "Auto did not mount this computer").toBeDefined();
  expect(turn.servers.browser, "the browser did not mount").toBeDefined();
  expect(turn.system, "a blocked web page must stay in the mounted browser").toMatch(/tab_gone twice.*a captcha page, a bot check or a 403.*stop and ask the owner to do that step in the browser.*Take over/);
  expect(turn.system).not.toContain("Switching to the computer:");
  expect(await routeLineOf(bot), "a mounted browser got a rung-3 admission line").toBeUndefined();
}, 60_000);

// An owner's stored no under No limits stays a no, as without No limits (row above; MAIN-RULING n4:13841 M2).
it.runIf(LOCAL_MOUNTS)("the same failed check on Auto under No limits after the owner said no: no mount and no rung 3", async () => {
  setEngine("hang");
  const bot = await createBot("Handover Auto no limits declined fixture", { computer: null });
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
  const turn = await runTurn(bot, "book the table on No limits declined Auto");
  expect(turn.servers.computer).toBeUndefined();
  expect(turn.system).not.toContain("BROWSER TO COMPUTER");
}, 60_000);

// Auto still mounts this computer for native steps. A failed browser check offers a retry for web steps.
// The browser failure does not consume the one-time consent for this computer.
it.runIf(LOCAL_MOUNTS)("a failed built-in browser on Auto tells the bot the screen may do the web steps", async () => {
  setEngine("hang");
  const bot = await createBot("Handover Auto native-step fixture", { computer: null });
  expect((await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).computer).toBeUndefined();
  const turn = await runTurn(bot, "read the web listing and check the native file dialog");
  expect(turn.servers.computer, "Auto did not mount this computer").toBeDefined();
  expect(turn.servers.browser).toBeUndefined();
  expect(turn.system).toContain("Do web pages with the browser tools first. If they cannot do a step, or this turn has no working browser, do it on the screen with the computer tools: they can use a browser window and its file dialog like any other app.");
  expect(turn.system).not.toContain("Switching to the computer:");
}, 60_000);

it.runIf(LOCAL_MOUNTS)("the same failed check on Auto after the owner said no to this computer: no rung 3", async () => {
  setEngine("hang");
  const bot = await createBot("Handover Auto declined fixture", { computer: null, hostComputerConsent: "declined" });
  const turn = await runTurn(bot, "book the table on declined Auto");
  expect(turn.servers.computer).toBeUndefined();
  expect(turn.system).not.toContain("BROWSER TO COMPUTER");
}, 60_000);

it.runIf(LOCAL_MOUNTS)("the same failed check with the computer off adds no handover instruction", async () => {
  setEngine("hang");
  const bot = await createBot("Handover computer off fixture", { computer: "off" });
  const turn = await runTurn(bot, "book the table without a computer");
  expect(turn.servers.computer).toBeUndefined();
  expect(turn.servers.browser).toBeUndefined();
  // The same coded refusal as the first test really happened on this turn; only the computer differs.
  expect(await unavailableNotes(bot.threadId)).toEqual([expect.stringContaining("browser-cause:builtin_restart")]);
  expect(turn.system).not.toContain("BROWSER TO COMPUTER");
  expect((await routeLineOf(bot))?.state, "no computer, yet a rung-3 line").not.toBe("screen");
}, 60_000);

// W-A4 (design note :177): the owner's browser Off caps rung 3 at every level, so an Auto bot with this computer mounted is neither
// told to move to the screen nor shown the rung-3 line.
it.runIf(LOCAL_MOUNTS)("the same failed check on Auto with the owner's browser Off: this computer mounts, no rung 3 and no rung-3 line", async () => {
  setEngine("hang");
  const bot = await createBot("Handover Auto grant off fixture", { computer: null });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { chrome: "off" })).status).toBe(200);
  const turn = await runTurn(bot, "book the table on Auto with Off");
  expect(turn.servers.computer, "Auto did not mount this computer").toBeDefined();
  expect(turn.servers.browser).toBeUndefined();
  expect(turn.system, "W-A4 Off did not cap the rung-3 handover").not.toContain("BROWSER TO COMPUTER");
  expect((await routeLineOf(bot))?.state, "W-A4 Off did not cap the rung-3 line").not.toBe("screen");
}, 60_000);

it.runIf(LOCAL_MOUNTS)("the owner's browser never set up, on this computer: its tools stay, no own browser and no move to this computer", async () => {
  setEngine("ok");
  const bot = await createBot("Handover extension fixture", { computer: "local" });
  expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" })).status).toBe(200);
  const turn = await runTurn(bot, "check my order in my browser");
  expect(turn.servers.computer, "this computer did not mount").toBeDefined();
  // MAIN-RULING :32647: no step-down to the bot's own browser, never a setup card in the prompt, never "end your turn", never the screen.
  expect(turn.servers.browser?.env?.MURAGE_BROWSER_TRANSPORT, "the turn stepped down from the owner's browser").toBe("extension");
  expect(turn.system).not.toContain("This turn's browser: builtin");
  expect(turn.system, "not connected moved the web task to the screen").not.toMatch(/extension_setup_required|the extension is not connected/);
  expect(turn.system).not.toContain("Switching to the computer:");
  expect(await unavailableNotes(bot.threadId), "a card before any browser call").toEqual([]);
}, 60_000);

it.runIf(LOCAL_MOUNTS)("a blocked web page on this computer asks for browser takeover", async () => {
  setEngine("ok");
  const bot = await createBot("Handover mounted fixture", { computer: "local" });
  const turn = await runTurn(bot, "read the menu page");
  expect(turn.servers.computer, "this computer did not mount").toBeDefined();
  expect(turn.servers.browser, "the browser did not mount").toBeDefined();
  expect(turn.system).toMatch(/tab_gone twice.*a captcha page, a bot check or a 403.*stop and ask the owner to do that step in the browser.*Take over/);
  expect(turn.system).not.toContain("Switching to the computer:");
}, 60_000);
