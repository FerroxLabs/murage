// 1.0.25 U6 (FRICTION P8 / F33): a browser still closing from the last turn is awaited and reused. Drives the real server over
// HTTP with the isolated fake Claude CLI: turn 1 binds the browser, a close fails and leaves its helper process running (the
// entry stays "closing"), turn 2 is sent, and the helper exits 8 s later, longer than the old 5 s wait. Turn 2 must mount the
// browser, with no "browser unavailable" note.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
import { BROWSER_UNAVAILABLE_PREFIX } from "../shared/browser-unavailable.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { waitForExit } from "./testing/cleanup.ts";

const GONE_AFTER_MS = 8000;
const instrumentation = `
import { registerHooks } from 'node:module';
const fs = await import('node:fs');
const path = await import('node:path');
const dataDir = process.env.MURAGE_DATA_DIR;
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ['#!/bin/sh', 'echo "agent-browser ${AGENT_BROWSER_VERSION}"', ''].join('\\n'), { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    export function createNativeBrowser() { return {
      request: async (method) => method === 'tools/list' ? { tools: [] } : { content: [{ type: 'text', text: 'Fixture page' }] },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '',
      connect: async () => 'fixture-stream',
      close: async () => { if (existsSync(join(process.env.MURAGE_DATA_DIR, 'fail-close'))) throw new Error('close timeout'); },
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
let model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as any };
};
const activities = async (threadId: string, prefix: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter(m => m.kind === "activity" && String(m.tool?.name ?? "").startsWith(prefix));
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const runTurn = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(text), { timeout: 40_000 }).toBe(true);
  await expect.poll(busy, { timeout: 40_000 }).toBe(false);
  return dump();
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_798, span: 1 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("U6 a turn sent while the last turn's browser is still closing waits for the close and gets the browser", async () => {
  const created = await api("POST", "/api/bots", { name: "Closing reuse fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);

  const one = await runTurn(bot, "first browser turn");
  expect(one.mcpConfig?.mcpServers?.browser).toBeDefined();
  // The owner's view connects the browser. A close then fails while a helper of the session is still running.
  const status = await api("GET", `/api/bots/${bot.id}/browser`);
  expect(status.status).toBe(200);
  const dir = fixture.info.dataDir;
  const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600_000)"], { stdio: "ignore", windowsHide: true });
  await once(helper, "spawn");
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    writeFileSync(join(dir, `${status.body.sessionKey}.pid`), String(helper.pid));
    writeFileSync(join(dir, "fail-close"), "1");
    expect((await api("POST", `/api/bots/${bot.id}/browser`, { action: "restart", expectedKey: status.body.sessionKey, expectedRevision: status.body.selectionRevision ?? 0 })).status).toBe(503);
    expect((await api("GET", `/api/bots/${bot.id}/browser`)).body).toMatchObject({ closing: true });
    rmSync(join(dir, "fail-close"));
    const exits = once(helper, "exit");
    exitTimer = setTimeout(() => helper.kill("SIGKILL"), GONE_AFTER_MS);
    const two = await runTurn(bot, "second browser turn right after");
    expect(await activities(bot.threadId, BROWSER_UNAVAILABLE_PREFIX)).toEqual([]);
    expect(two.mcpConfig?.mcpServers?.browser).toBeDefined();
    await exits;
  } finally {
    clearTimeout(exitTimer);
    await waitForExit(helper, { signal: "SIGKILL" });
  }
}, 120_000);

// The two "Use my Chrome" binds (index.ts registerBrowserBinding calls for a closing remembered binding and a fresh bind) pass no
// closeWaitMs either, so they take this same default. A daemon that is gone after 7 s, longer than the old 5 s wait, is reused.
it("U6b the default wait every bind uses outlasts the old 5 s: a daemon gone after 7 s is reused, not refused", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { UnifiedBrowserController } = await import("./browser-control.ts");
  const { registerBrowserBinding } = await import("./browser-binding-registration.ts");
  const { removeTempDirSync } = await import("./testing/cleanup.ts");
  const dir = mkdtempSync(join(tmpdir(), "murage-closing-reuse-"));
  try {
    const native = { protected: async () => false, request: async () => ({}), command: async () => ({}), connect: async () => "s", input() {}, resetStream() {}, close: async () => { throw new Error("close timeout"); }, daemonIdentity: { pid: 123, start: "100", bootId: "fixture-boot" } };
    const spec = { command: "engine", args: [], env: { AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_SESSION: "session" } };
    const stateFile = join(dir, "control.json");
    const failing = new UnifiedBrowserController({ stateFile, createNative: () => native as never, judgeDaemon: async () => "unknown" });
    await failing.register("key", spec, "bot"); await failing.connect("key");
    await expect(failing.restart("key", "owner")).rejects.toMatchObject({ status: 503 });
    const start = Date.now();
    const controller = new UnifiedBrowserController({ stateFile, createNative: () => ({ ...native, close: async () => {} }) as never, judgeDaemon: async () => Date.now() - start > 7000 ? "gone" : "unknown" });
    await expect(registerBrowserBinding({ controller, botId: "bot", memo: "memo", key: "key", spec: spec as never, fresh: () => true, bindings: new Map() })).resolves.toMatchObject({ key: "key" });
    expect(controller.holdState("key")).toMatchObject({ closing: false, registered: true });
  } finally { removeTempDirSync(dir); }
}, 60_000);
