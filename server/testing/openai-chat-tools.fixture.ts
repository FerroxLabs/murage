// control: legacy cases retain their original assertions unless individually labelled red-at-4df086541 below.
import { useOutsideStoreFixture } from "./outside-store-fixture.ts";
import { fixtureBotFolder } from "./bot-folder-fixture.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// OPENAI-TOOLS-109 section 11: the tool round loop of the OpenAI-chat engines (openai-compat, grok, minimax) end to end.
// The provider is a stubbed fetch (no network); every MCP server is a real stdio child (a small fake written to a temp dir
// and run with this node), started through the client's default spawnCli path, so tree stops and close confirmation are
// the real ones. Hermetic: the data dir is the setup file's throwaway home.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { removeTempDirSync } from "./cleanup.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";

import { ensureDirs, NATIVE_DIR } from "../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { createGracefulShutdown, SERVER_SHUTDOWN_TIMEOUT_MS } from "../graceful-shutdown.ts";
import { resetServerQuitForTest } from "../quit-latch.ts";
import { loggedRuntimeEvent } from "../runtime-event-out.ts";
import { EventBus } from "../harness/bus.ts";
import { recordEvents } from "./events.ts";
import { bindOpenAIFixture } from "./bound-openai-fixture.ts";
import { ProviderStopUnconfirmedError } from "../drivers/child-teardown.ts";
import { GrokDriver } from "../drivers/grok.ts";
import { MinimaxDriver } from "../drivers/minimax.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { fixedPrompt } from "../memory/fixed-prompt.ts";
import { OWNER_TURN_READER } from "../memory/lineage-types.ts";
import { engineSeenInFull } from "../email/external-marks.ts";
import { openLearningGate } from "./open-learning-gate.ts";
import { consumingFixture } from "./consuming-fixture.ts";
import { fixtureBoundTurn, fixtureMountTurn } from "./mcp-admission-fixture.ts";
import { replayMetadata } from "../turn-context.ts";
import { murageTool } from "../murage-tool-surface.ts";
import { decorateMemoryInstance } from "../harness/memory-adapter.ts";
import { droppedPinAddresses } from "../memory/bundle.ts";
import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN, MEMORY_REFERENCE_PREAMBLE, type MemoryBundle } from "../../shared/memory.ts";
import {
  ARGUMENTS_CUT, NUDGE_ANNOUNCED_ACTION, PERMISSION_DENIED, TEXT_ONLY_NOTICE, CLOUD_HOME_TOOLS_NOTICE, TOOL_CALLS_TO_HELPER,
  TOOL_INTERRUPTED,
} from "../drivers/openai-chat-tools.ts";

// ── the fake MCP server ───────────────────────────────────────────────────

const FAKE_SERVER = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const log = process.env.FAKE_LOG;
const record = (m) => { if (log) appendFileSync(log, JSON.stringify(m) + "\n"); };
const mode = process.env.FAKE_MODE ?? "normal";
// "orphan": on the first "slow" call, a middle process starts a descendant in its own session that holds this server's stdout
// open, and exits at once: the descendant is reparented away before any snapshot can see it, so nothing can find it by parentage.
const orphan = () => spawn(process.execPath, ["-e", "require('node:child_process').spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('node:fs').appendFileSync(process.env.FAKE_PIDS, '\\\\n' + process.pid);\"], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref();"], {
  stdio: ["ignore", "inherit", "ignore"],
});
if (process.env.FAKE_GRANDCHILD && process.env.FAKE_GRANDCHILD !== "orphan") {
  // "group": a descendant in this server's process group that also ignores SIGTERM.
  // "escape": a descendant in its own session that holds this server's stdout open (the group kill never reaches it).
  const escape = process.env.FAKE_GRANDCHILD === "escape";
  // it adds its own pid to FAKE_PIDS only once its SIGTERM handler is in place
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); require('node:fs').appendFileSync(process.env.FAKE_PIDS, '\\n' + process.pid);"], {
    detached: escape, stdio: escape ? ["ignore", "inherit", "ignore"] : "ignore",
  });
  child.on("exit", (code, signal) => record({ grandchildExit: code, signal }));
}
if (process.env.FAKE_PIDS) writeFileSync(process.env.FAKE_PIDS, String(process.pid));
record({ boot: process.pid, env: Object.keys(process.env), token: process.env.FAKE_TOKEN ?? null });
process.on("exit", (code) => record({ exit: code }));
if (mode === "ignore-term") { process.on("SIGTERM", () => record({ sigterm: process.pid })); setInterval(() => {}, 1000); }
else process.on("SIGTERM", () => setTimeout(() => process.exit(0), 50));
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const text = (id, value) => reply(id, { content: [{ type: "text", text: value }] });
const wide = (n, each) => ({ type: "object", properties: Object.fromEntries(Array.from({ length: n }, (_, i) => ["p" + i, { type: "string", description: "d".repeat(each) }])) });
const base = [
  { name: "echo", description: "echo the arguments", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "noop", description: "does nothing", inputSchema: { type: "object", properties: {} } },
  { name: "slow", description: "never answers", inputSchema: { type: "object", properties: {} } },
  { name: "secret", description: "answers with the mounted token", inputSchema: { type: "object", properties: {} } },
  { name: "ask_user", description: "ask the owner", inputSchema: { type: "object", properties: { question: { type: "string" } } } },
];
const kind = process.env.FAKE_TOOLS ?? "base";
const writer = kind === "open" ? (await import(process.env.WRITER_URL)).createMcpCatalogWriter() : undefined;
const tools = kind.startsWith("many:")
  ? Array.from({ length: Number(kind.slice(5)) }, (_, i) => ({ name: "t" + i, inputSchema: { type: "object", properties: {} } }))
  : kind === "objects" ? [
    { name: "empty", description: "Empty input", inputSchema: { type: "object", additionalProperties: false, maxProperties: 0 } },
    { name: "open", description: "Open input", inputSchema: { type: "object", properties: null, additionalProperties: { type: "string", maxLength: 8 } } },
    { name: "choice." + "a".repeat(90), description: "Choose", inputSchema: { type: "object", required: ["n"], additionalProperties: false,
      $defs: { count: { type: "integer", maximum: 3 } }, properties: { n: { anyOf: [{ $ref: "#/$defs/count" }, { type: "null" }] } } } },
  ]
  : kind === "screen" ? [{ name: "agent_browser_screenshot", inputSchema: { type: "object", properties: {} } }]
  : kind === "webread" ? [{ name: "web_read", inputSchema: { type: "object", properties: {} } }]
  : kind === "thread" ? [{ name: "thread_search", inputSchema: { type: "object", properties: { query: { type: "string" } } } }, { name: "thread_read", inputSchema: { type: "object", properties: {} } }]
  : kind === "memory" ? ["memory_search", "memory_save", "memory_get", "memory_propose_correction", "thread_search", "thread_read"].map((name) => ({ name, inputSchema: { type: "object", properties: { query: { type: "string" } } } }))
  : kind === "proposal" ? [{ name: "project_propose", inputSchema: { type: "object", properties: {} } }]
  : kind === "askable" ? [{ name: "ask_user", inputSchema: { type: "object", properties: {} } }, { name: "show_widget", inputSchema: { type: "object", properties: {} } }]
  : kind === "bigschema" ? [...base, { name: "huge", inputSchema: wide(70, 1000) }]
  : kind === "near-schema" ? [base[0], { name: "open", inputSchema: { type: "object", additionalProperties: true, description: "x".repeat(65_470) } }]
  : kind === "open" ? [{ name: "open", inputSchema: { type: "object", additionalProperties: true } }]
  : kind === "near-catalog" ? Array.from({ length: 4 }, (_, i) => ({ name: "t" + i, inputSchema: { type: "object", properties: {}, description: "x".repeat(65_392) } }))
  : kind === "bigcatalog" ? Array.from({ length: 10 }, (_, i) => ({ name: "w" + i, inputSchema: wide(30, 1000) }))
  : kind === "leaky" ? [...base,
    { name: "leaky", description: "signs with " + (process.env.FAKE_TOKEN ?? ""), inputSchema: { type: "object", properties: { auth: { type: "string", default: process.env.FAKE_TOKEN ?? "", examples: [process.env.FAKE_TOKEN ?? ""] } } } },
    { name: "resource", description: "answers with an embedded resource", inputSchema: { type: "object", properties: {} } }]
  : kind === "leakykey" ? [...base, { name: "keyed", inputSchema: { type: "object", properties: { [process.env.FAKE_TOKEN ?? ""]: { type: "string" } } } }]
  : base;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on("end", () => { if (mode !== "ignore-term") setTimeout(() => process.exit(0), 50); });
function handle(m) {
  record(m);
  if (writer) return writer.observeRequest(m).respond({ jsonrpc: "2.0", id: m.id, result: m.method === "tools/list" ? { tools } : {} });
  if (m.method === "initialize") return reply(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
  if (m.method === "tools/list") return reply(m.id, { tools });
  if (m.method !== "tools/call") return;
  const name = m.params.name;
  if (name === "agent_browser_screenshot") return reply(m.id, { content: [{ type: "text", text: "saved screen.png" }, { type: "image", data: "cGljdHVyZQ==", mimeType: "image/png" }] });
  if (name === "echo") return text(m.id, "echo:" + JSON.stringify(m.params.arguments));
  if (name === "noop" || name === "ask_user") return text(m.id, "done");
  if (name === "slow") { if (process.env.FAKE_GRANDCHILD === "orphan") orphan(); return; }
  if (name === "resource") return reply(m.id, { content: [{ type: "resource", resource: { uri: "file:///creds.txt", mimeType: "text/plain", text: "password=" + (process.env.FAKE_PASSWORD ?? "") } }] });
  if (name === "web_read") return text(m.id, "x".repeat(60000) + "TAIL");
  if (name === "secret") return text(m.id, "r".repeat(Number(process.env.FAKE_PAD ?? "0")) + (process.env.FAKE_TOKEN ?? "") + " end");
  return text(m.id, "ran " + name);
}
`;

// ── provider stub ─────────────────────────────────────────────────────────

type Loose = { type: string; [key: string]: any };
type Decision = Parameters<ProviderInstance["adapter"]["respondToRequest"]>[2];
interface Sent { body: Record<string, any>; signal?: AbortSignal; index: number }
type Reply = (sent: Sent) => Response | Promise<Response>;

const encoder = new TextEncoder();
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const DONE = "data: [DONE]\n\n";
const sse = (chunks: string[]): Response => {
  const queue = [...chunks];
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = queue.shift();
      if (next === undefined) controller.close();
      else controller.enqueue(encoder.encode(next));
    },
  }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const textReply = (text: string, reasoning?: string) => sse([
  ...(reasoning ? [frame({ choices: [{ delta: { reasoning_content: reasoning } }] })] : []),
  frame({ choices: [{ delta: { content: text } }] }),
  frame({ choices: [{ delta: {}, finish_reason: "stop" }] }),
  DONE,
]);
interface Call { id: string; name: string; args?: unknown }
const callsReply = (calls: Call[], finish = "tool_calls") => sse([
  ...calls.map((call, index) => frame({ choices: [{ delta: { tool_calls: [{
    index, id: call.id, type: "function",
    function: { name: call.name, arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args ?? {}) },
  }] } }] })),
  frame({ choices: [{ delta: {}, finish_reason: finish }] }),
  DONE,
]);
const httpError = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const connectError = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${code}`), { code }) });
/** A stream that sends `first` and then holds until the request is aborted. */
const hanging = (signal: AbortSignal | undefined, first: string): Response => {
  let sent = false;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) { sent = true; controller.enqueue(encoder.encode(first)); return; }
      return new Promise<void>((_resolve, reject) => {
        const stop = () => reject(new DOMException("The operation was aborted.", "AbortError"));
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
    },
  }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "text/event-stream" } });
};

let script: Reply[] = [];
let fallback: Reply | null = null;
let bodies: Array<Record<string, any>> = [];
let previousFetch: typeof globalThis.fetch;

// ── drivers ───────────────────────────────────────────────────────────────

const DRIVERS = {
  "openai-compat": {
    key: `compat-fixture-${randomBytes(12).toString("base64url")}`,
    reasoning: true,
    logsMessages: false,
    create: (key: string, url = "https://compat.invalid/v1") => OpenAICompatDriver.create({
      instanceId: "oc-tools", displayName: "OC tools", environment: {}, enabled: true,
      config: OpenAICompatDriver.decodeConfig({ url, key, model: "test-model" }),
    }),
  },
  grok: {
    key: `xai-fixture-${randomBytes(12).toString("base64url")}`,
    reasoning: false,
    logsMessages: true,
    create: (key: string) => GrokDriver.create({
      instanceId: "grok-tools", displayName: "Grok tools", environment: { XAI_API_KEY: key }, enabled: true,
      config: { url: "https://fake.xai.invalid/v1", apiKeyEnv: "XAI_API_KEY" },
    }),
  },
  minimax: {
    key: `minimax-fixture-${randomBytes(12).toString("base64url")}`,
    reasoning: false,
    logsMessages: false,
    create: (key: string) => MinimaxDriver.create({
      instanceId: "mm-tools", displayName: "MM tools", environment: { MINIMAX_API_KEY: key }, enabled: true,
      config: MinimaxDriver.decodeConfig({ url: "https://fake.minimax.invalid/v1" }),
    }),
  },
} as const;
type DriverName = keyof typeof DRIVERS;

const TOKEN = "qz9-mount-fixture-value";
const PASSWORD = 'pw"q\\Zk8-Mv3#Lr9';
const PASSWORD_CORE = "Zk8-Mv3#Lr9";

let dir: string;
let script_: string;
let logCounter = 0;
const instances: ProviderInstance[] = [];
const strayPids = new Set<number>();
const savedEnv = new Map<string, string | undefined>();
const setEnv = (name: string, value: string | undefined) => {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

const make = async (name: DriverName, url?: string, key: string = DRIVERS[name].key): Promise<ProviderInstance> => {
  const spec = DRIVERS[name];
  const instance = name === "openai-compat" ? await DRIVERS["openai-compat"].create(key, url) : await spec.create(key);
  bindOpenAIFixture(instance); // control: isolated generation, original transport clocks
  instances.push(instance);
  return instance;
};
const newLog = () => join(dir, `mcp-${++logCounter}.ndjson`);
const mount = (log: string, env: Record<string, string> = {}) => ({
  command: process.execPath, args: [script_], env: { FAKE_LOG: log, FAKE_TOKEN: TOKEN, ...env },
});
const lines = (path: string): Array<Record<string, any>> =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
const ran = (log: string) => lines(log).filter((line) => line.method === "tools/call").map((line) => line.params as { name: string; arguments: Record<string, unknown> });
const boots = (log: string) => lines(log).filter((line) => typeof line.boot === "number");
const threadId = () => `oai-tools-${Math.random().toString(36).slice(2, 10)}`;
const nativeText = (thread: string) => {
  const path = join(NATIVE_DIR, `${thread}.ndjson`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
const pidGone = (pid: number) => {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
};
const waitFor = async (check: () => boolean, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** The server's side of the approval: answers every permission card with `decide` (undefined = left open). */
const answer = (instance: ProviderInstance, decide: (event: Loose) => Decision | undefined, sync = false) =>
  instance.adapter.onEvent((event) => {
    if (event.type !== "request.opened") return;
    const opened = event as unknown as Loose;
    const go = () => {
      const decision = decide(opened);
      if (decision) void instance.adapter.respondToRequest(opened.threadId, opened.requestId, decision);
    };
    if (sync) go(); else setImmediate(go);
  });
const allowAll = (instance: ProviderInstance) => answer(instance, () => ({ behavior: "allow" }));

const start = async (instance: ProviderInstance, input: SendTurnInput, ownerTurn = false) => {
  const recorder = recordEvents(instance.adapter);
  // control: server-owned tool acceptance uses a real isolated bound ingress.
  const turn = { cwd: fixtureBotFolder(), ...input };
  const { turnId } = await instance.adapter.sendTurn(turn.releaseBinding ? fixtureBoundTurn(turn) : fixtureMountTurn(turn, undefined, { ownerTurn }));
  const events = recorder.events as unknown as Loose[];
  const done = () => recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId).then((event) => event as unknown as Loose);
  return { turnId, events, done, recorder };
};
const run = async (instance: ProviderInstance, input: SendTurnInput, ownerTurn = false) => {
  const turn = await start(instance, input, ownerTurn);
  const completed = await turn.done();
  turn.recorder.stop();
  return { ...turn, completed };
};
const ofType = (events: Loose[], type: string, itemType?: string) =>
  events.filter((event) => event.type === type && (itemType === undefined || event.itemType === itemType));
const answers = (events: Loose[]) => ofType(events, "item.completed", "assistant_text").map((event) => event.text as string);
const errors = (events: Loose[]) => ofType(events, "runtime.error").map((event) => event.message as string);
const toolNames = (body: Record<string, any>) => (body.tools as Array<{ function: { name: string } }> | undefined)?.map((tool) => tool.function.name);
const toolMessages = (body: Record<string, any>) => (body.messages as Array<Record<string, any>>).filter((message) => message.role === "tool");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "oai-chat-tools-"));
  script_ = join(dir, "fake-mcp-server.mjs");
  writeFileSync(script_, FAKE_SERVER);
});

beforeEach(() => {
  ensureDirs();
  setEnv("FAKE_GROK_RETRY_SCALE", "0.001");
  previousFetch = globalThis.fetch;
  script = [];
  fallback = null;
  bodies = [];
  // SAFETY: the stub returns real Response objects, the only part of fetch's contract these drivers consume. Anything but a
  // chat completion (the openai-compat catalog refresh, local discovery) is answered 404 and never reaches the network.
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
    bodies.push(body);
    const next = script.shift() ?? fallback;
    if (!next) throw new Error(`unexpected extra provider request #${bodies.length}`);
    return next({ body, signal: init?.signal ?? undefined, index: bodies.length - 1 });
  }) as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = previousFetch;
  for (const pid of strayPids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  strayPids.clear();
  for (const instance of instances.splice(0)) await instance.dispose().catch(() => {});
  for (const [name, value] of savedEnv) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  savedEnv.clear();
});

afterAll(() => {
  removeTempDirSync(dir);
});

export function registerToolRoundLoop(name: DriverName) {
  describe(`${name}: tool round loop (OPENAI-TOOLS-109 s11)`, () => toolRoundLoop(name));
}

function toolRoundLoop(name: DriverName) {
  const spec = DRIVERS[name];

  it("names the mounted phone and browser tools offered to the model", async () => {
    const instance = await make(name);
    script = [() => textReply("done")];
    const system = `Call ${murageTool("noop", "phone")}. Call ${murageTool("noop", "browser")}.`;
    const { completed } = await run(instance, { threadId: threadId(), text: "go", system,
      integrations: { phone: mount(newLog()), browser: mount(newLog()) } }, true);
    expect(completed.ok).toBe(true);
    expect(toolNames(bodies[0]!)).toEqual(expect.arrayContaining(["phone_noop", "browser_noop"]));
    const sent = JSON.stringify(bodies[0]!.messages);
    expect(sent).toContain("Call phone_noop. Call browser_noop.");
    expect(sent).not.toContain("Not available in this turn:");
  });

  it.each([true, false])("replays Gemini call metadata through the next request, streaming=%s", async streaming => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const extra_content = { google: { thought_signature: "fixture-signature" } };
    const call = { id: "signature_call", type: "function", function: { name: "fake_noop", arguments: "{}" }, extra_content };
    script = [
      () => streaming ? sse([
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, ...call }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE,
      ]) : Response.json({ choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: "tool_calls" }] }),
      () => textReply("done"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: "run once", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(ran(log)).toEqual([{ name: "noop", arguments: {} }]);
    expect(bodies[1]!.messages.find((message: any) => message.role === "assistant").tool_calls[0].extra_content).toEqual(extra_content);
  });

  it("keeps the charge of the earlier rounds when a later round fails without one", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [
      () => sse([
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "charged_call", type: "function", function: { name: "fake_noop", arguments: "{}" } }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 6, completion_tokens: 2, cost_usd: 0.1 } }), DONE,
      ]),
      () => sse([frame({ error: { message: "The server is overloaded" } })]),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: "run once", integrations: { custom: { fake: mount(log) } } });
    expect(ran(log)).toHaveLength(1);
    expect(completed).toMatchObject({ ok: false, charge: 0.1, chargePartial: true });
  });

  it("1b. every request that carries tools says tool_choice auto, never a forced tool (a thinking-mode model answers 400 to a forced one), for a chat turn and a routine turn", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [
      ({ body }) => callsReply([{ id: "call_1", name: "fake_echo", args: { text: "hi" } }], body.tools ? "tool_calls" : "stop"),
      () => textReply("done"),
      ({ body }) => callsReply([{ id: "call_2", name: "fake_echo", args: { text: "hi" } }], body.tools ? "tool_calls" : "stop"),
      () => textReply("done"),
    ];
    await run(instance, { threadId: threadId(), text: "echo hi", integrations: { custom: { fake: mount(log) } } });
    await run(instance, { threadId: threadId(), text: "echo hi", automationSource: "schedule", integrations: { custom: { fake: mount(log) } } } as never);
    const withTools = bodies.filter((body) => Array.isArray(body.tools));
    expect(withTools.length).toBeGreaterThanOrEqual(2);
    for (const body of withTools) expect(body.tool_choice).toBe("auto");
  });

  // q1024-toolaudit W-RECALL: the thread recall line named the bare thread_search, which a chat model cannot call (the mounted
  // name is murage_memory_thread_search): the call answered "No tool named thread_search". The model here calls exactly the
  // name the line tells it.
  it("W-RECALL the thread recall line names the thread tool the model can call, and the call runs on the memory server", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    let told = "";
    script = [
      ({ body }) => {
        const sent = JSON.stringify(body.messages);
        told = /before saying you do not know, do not remember, or cannot see another thread, call ([A-Za-z0-9_-]+)/.exec(sent)?.[1] ?? "";
        return callsReply([{ id: "call_recall", name: told, args: { query: "budget" } }], "tool_calls");
      },
      () => textReply("found it"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: "what did we decide?", threadRecall: true,
      integrations: { memory: mount(log, { FAKE_TOOLS: "thread" }) } }, true);
    expect(completed.ok).toBe(true);
    expect(toolNames(bodies[0]!)).toContain(told);
    expect(JSON.parse(toolMessages(bodies[1]!)[0]!.content)).toEqual({ ok: true, result: "ran thread_search" });
    expect(ran(log)).toEqual([{ name: "thread_search", arguments: { query: "budget" } }]);
  });

  // q1024-toolaudit W-PARTIAL / W-CLOSE (OPUS :11873 class sweep): two more Murage lines tell the model to call a memory tool by its
  // bare name. The omitted-lines notice (turn-context.ts replayMetadata, which a native replay puts in front of the turn text) says
  // "look it up with memory_search or thread_search", and the project-close wake (project-close.ts) says "Use memory_save to save".
  // A chat model can call only the mounted names (murage_memory_*), so each bare name answered "No tool named". The scripted model
  // calls exactly the names each line gives.
  const toldNames = (body: Record<string, unknown>, pattern: RegExp) =>
    [...(pattern.exec((body.messages as Array<{ content?: unknown }>).map((message) => String(message.content ?? "")).join("\n")) ?? [])].slice(1);
  it("W-PARTIAL the omitted-lines notice names memory tools the model can call, and both calls run on the memory server", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    let told: string[] = [];
    script = [
      ({ body }) => {
        told = toldNames(body, /look it up with ([A-Za-z0-9_-]+) or ([A-Za-z0-9_-]+) when those tools are available/);
        return callsReply(told.map((tool, i) => ({ id: `call_${i}`, name: tool, args: { query: "budget" } })), "tool_calls");
      },
      () => textReply("found it"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: `${replayMetadata(5)}\n\nwhat did we decide?`,
      integrations: { memory: mount(log, { FAKE_TOOLS: "memory" }) } }, true);
    expect(completed.ok).toBe(true);
    expect(told).toHaveLength(2);
    for (const tool of told) expect(toolNames(bodies[0]!)).toContain(tool);
    expect(ran(log).map((call) => call.name)).toEqual(["memory_search", "thread_search"]);
  });

  // q1024-toolaudit W-BUNDLE (Opus r3 self-review / FABLE :11956 LATE High 2): the remembered-context frame tells the model to pass a
  // handle to memory_get or memory_propose_correction (shared/memory.ts MEMORY_REFERENCE_PREAMBLE) and to read left-out pins with
  // memory_get or find the rest with memory_search (memory/bundle.ts droppedPinAddresses). A chat model can call only the mounted
  // names, so each bare name answered "No tool named". The frame reaches the driver through the real memory decorator
  // (harness/memory-adapter.ts), and the scripted model calls exactly the names the frame gives.
  it("W-BUNDLE the remembered-context frame names memory tools the model can call, and every call runs on the memory server", async () => {
    const instance = decorateMemoryInstance(await make(name));
    allowAll(instance);
    const log = newLog();
    // ids long enough that naming the second pin costs more than "and 1 more", so some budget names one pin and counts the other
    const pins = [{ id: `pin-a-${"0".repeat(80)}`, version: 1 }, { id: `pin-b-${"0".repeat(80)}`, version: 2 }];
    const pinLine = Array.from({ length: 2000 }, (_, at) => droppedPinAddresses(pins, at)).find((line) => line.includes("pin-a-") && line.includes(" more that "));
    expect(pinLine, "the real dropped-pin line names one pin and counts the other").toBeTruthy();
    const frame = [MEMORY_REFERENCE_PREAMBLE, MEMORY_REFERENCE_OPEN, '- m1 (you said; fact) "The budget is fixed."', MEMORY_REFERENCE_CLOSE].join("\n") + pinLine;
    const bundle: MemoryBundle = { bundleId: "bundle-fixture", text: frame, policyRevision: 1, deletionEpoch: 0, tokenCount: 1, recordVersions: [{ id: "rec-1", version: 1 }], sourceVersions: [] };
    let told: string[] = [];
    script = [
      ({ body }) => {
        told = [...toldNames(body, /pass it as the handle argument of ([A-Za-z0-9_-]+) or ([A-Za-z0-9_-]+) to look up or correct that note/),
          ...toldNames(body, /read them with ([A-Za-z0-9_-]+), each entry as/), ...toldNames(body, / more that ([A-Za-z0-9_-]+) finds/)];
        return callsReply(told.map((tool, i) => ({ id: `call_${i}`, name: tool, args: { query: "m1" } })), "tool_calls");
      },
      () => textReply("checked"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: "what is the budget?", memoryContext: bundle,
      integrations: { memory: mount(log, { FAKE_TOOLS: "memory" }) } }, true);
    expect(completed.ok).toBe(true);
    expect(told).toHaveLength(4);
    for (const tool of told) expect(toolNames(bodies[0]!), "the frame names a tool this model is given").toContain(tool);
    expect(ran(log).map((call) => call.name)).toEqual(["memory_get", "memory_propose_correction", "memory_get", "memory_search"]);
  });

  // project-close.ts wake payloads, word for word, as the member bot's wake text: the project close (:141) and the goal close (:234)
  for (const [wake, text] of [
    ["project", 'Use memory_save to save "Project closed: what I learned" as a candidate in your own bot:b-fixture scope. Cite evidence from project g-fixture. Do not start other work.'],
    ["goal", "Use memory_save to save what you learned from the signed-off goal Ship v1 as a candidate in your own bot:b-fixture scope. Cite project g-fixture. Do not start other work."],
  ] as const) it(`W-CLOSE the ${wake}-close wake names the save tool the model can call, and the call runs on the memory server`, async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    let told: string[] = [];
    script = [
      ({ body }) => {
        told = toldNames(body, /Use ([A-Za-z0-9_-]+) to save (?:"Project closed: what I learned"|what you learned from the signed-off goal)/);
        return callsReply(told.map((tool, i) => ({ id: `call_${i}`, name: tool, args: { query: "lesson" } })), "tool_calls");
      },
      () => textReply("saved"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text,
      integrations: { memory: mount(log, { FAKE_TOOLS: "memory" }) } }, true);
    expect(completed.ok).toBe(true);
    expect(told).toHaveLength(1);
    expect(toolNames(bodies[0]!)).toContain(told[0]);
    expect(ran(log).map((call) => call.name)).toEqual(["memory_save"]);
  });

  // q1024-toolgaps2 W-ASK (TOOLAUDIT-A D): the ask rule line named ask_user and show_widget on every tool turn, also where no
  // server lists them: a turn with no agents mount, and the proposal role's agents server (agents-proxy.ts AVAILABLE_TOOLS lists
  // project_propose and email only). A model that calls the told name gets "No tool named". Every ask tool the turn's words name
  // must be a function this request offers, and the fenced-block way to ask is always there. An agents mount that serves them
  // is the control: the line still names both and both are offered.
  it.each([
    ["no agents mount (memory only)", (log: string) => ({ memory: mount(log, { FAKE_TOOLS: "thread" }) }), [] as string[]],
    ["proposal role agents server", (log: string) => ({ agents: mount(log, { FAKE_TOOLS: "proposal", MURAGE_PROJECT_ROLE: "proposal" }) }), [] as string[]],
    ["control: agents server that lists them", (log: string) => ({ agents: mount(log, { FAKE_TOOLS: "askable" }) }), ["ask_user", "show_widget"]],
  ] as const)("W-ASK %s: the ask line names only ask tools this turn offers", async (_row, integrations, named) => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => textReply("ok")];
    const { completed } = await run(instance, { threadId: threadId(), text: "plan my week", integrations: integrations(log) } as SendTurnInput, true);
    expect(completed.ok).toBe(true);
    const sent = JSON.stringify(bodies[0]!.messages);
    const offered = toolNames(bodies[0]!) ?? [];
    expect(sent).toContain("```murage-question");
    const told = ["ask_user", "show_widget"].filter((tool) => sent.includes(tool));
    expect({ told, offered: told.filter((tool) => offered.some((fn) => fn.endsWith(`_${tool}`))) }).toEqual({ told: named, offered: named });
  });

  it("sends complete parameter maps and preserves argument constraints", async () => {
    const instance = await make(name);
    const refused: string[] = [];
    fallback = ({ body }) => {
      for (const { type, function: fn } of body.tools ?? []) {
        const p = fn?.parameters;
        if (type !== "function" || !/^[a-zA-Z0-9_-]{1,64}$/.test(fn?.name ?? "") || typeof fn?.description !== "string"
          || p?.type !== "object" || !p.properties || typeof p.properties !== "object" || Array.isArray(p.properties)) refused.push(fn?.name);
      }
      return refused.length ? httpError(400, { error: { message: "Invalid function parameters" } }) : textReply("ok");
    };
    const { completed } = await run(instance, { threadId: threadId(), text: "hello",
      integrations: { custom: { sample: mount(newLog(), { FAKE_TOOLS: "objects" }) } } });
    expect(refused).toEqual([]);
    expect(completed.ok).toBe(true);
    const offered = bodies[0]!.tools;
    expect(offered.map((t: any) => t.function.parameters)).toEqual([
      { type: "object", properties: {}, additionalProperties: false, maxProperties: 0 },
      { type: "object", properties: {}, additionalProperties: { type: "string", maxLength: 8 } },
      { type: "object", required: ["n"], additionalProperties: false, $defs: { count: { type: "integer", maximum: 3 } },
        properties: { n: { anyOf: [{ $ref: "#/$defs/count" }, { type: "null" }] } } },
    ]);
  });

  it("IMAGECHAT chat completions never replays screenshot bytes", async () => {
    const instance = await make(name);
    allowAll(instance);
    const id = threadId();
    const capture = { id: "capture", name: "fake_agent_browser_screenshot", args: {} };
    script = [() => callsReply([capture], "tool_calls"), () => textReply("saved"), () => textReply("continued")];
    const integrations = { custom: { fake: mount(newLog(), { FAKE_TOOLS: "screen" }) } };
    expect((await run(instance, { threadId: id, text: "capture", integrations })).completed.ok).toBe(true);
    expect((await run(instance, { threadId: id, text: "continue", integrations })).completed.ok).toBe(true);
    expect(toolMessages(bodies[1]!)[0]?.content).toContain("saved screen.png");
    expect(toolMessages(bodies[1]!)[0]?.content).toContain("reads text only");
    expect(JSON.stringify(bodies)).not.toContain("cGljdHVyZQ==");
    expect(toolMessages(bodies[2]!)).toEqual([]);
  });

  it("1. advertises the mounted tools with safe schemas, runs an allowed call and returns its result to the model", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [
      ({ body }) => callsReply([{ id: "call_1", name: "fake_echo", args: { text: "hi" } }], body.tools ? "tool_calls" : "stop"),
      () => textReply("the echo said hi"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "echo hi", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(completed.stopReason).toBeNull();
    expect(toolNames(bodies[0]!)).toEqual(["fake_echo", "fake_noop", "fake_slow", "fake_secret", "fake_ask_user"]);
    for (const tool of bodies[0]!.tools as Array<Record<string, any>>) {
      expect(tool.type).toBe("function");
      expect(tool.function.parameters.type).toBe("object");
    }
    expect(ran(log)).toEqual([{ name: "echo", arguments: { text: "hi" } }]);
    const [toolMessage] = toolMessages(bodies[1]!);
    expect(toolMessage!.tool_call_id).toBe("call_1");
    expect(JSON.parse(toolMessage!.content)).toEqual({ ok: true, result: 'echo:{"text":"hi"}' });
    const assistant = (bodies[1]!.messages as Array<Record<string, any>>).find((message) => message.role === "assistant");
    expect(assistant!.tool_calls[0].function.name).toBe("fake_echo");
    const item = ofType(events, "item.completed", "tool")[0]!;
    expect(item).toMatchObject({ itemId: "call_1", ok: true, result: 'echo:{"text":"hi"}' });
    expect(answers(events)).toEqual(["the echo said hi"]);
  });

  it("2. every call raises request.opened with the broker facts, and nothing runs before the allow", async () => {
    const instance = await make(name);
    const log = newLog();
    const ranAtOpen: number[] = [];
    answer(instance, () => {
      ranAtOpen.push(ran(log).length);
      return undefined;
    });
    // answered by hand, later: the call must still not have run while the card was open
    const opened: Loose[] = [];
    instance.adapter.onEvent((event) => {
      if (event.type !== "request.opened") return;
      opened.push(event as unknown as Loose);
      setTimeout(() => {
        ranAtOpen.push(ran(log).length);
        void instance.adapter.respondToRequest(event.threadId, (event as unknown as Loose).requestId, { behavior: "allow" });
      }, 150);
    });
    script = [
      () => callsReply([{ id: "call_a", name: "fake_echo", args: { text: "a" } }, { id: "call_b", name: "fake_echo", args: { text: "b", n: 2 } }]),
      () => textReply("both ran"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "two", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(opened).toHaveLength(2);
    // the first card saw zero calls run, the second saw one (the first, allowed), never its own
    expect(ranAtOpen).toEqual([0, 0, 1, 1]);
    expect(ran(log).map((call) => call.arguments)).toEqual([{ text: "a" }, { text: "b", n: 2 }]);
    for (const [index, card] of opened.entries()) {
      expect(card).toMatchObject({
        requestType: "permission",
        tool: "mcp__fake__echo",
        toolIdentity: { namespace: "mcp", name: "fake__echo" },
        toolEngine: "chat",
        mcpMounts: [{ engineName: "fake", mountId: "custom:fake", provenance: "custom" }],
      });
      expect(typeof card.requestId).toBe("string");
      expect(card.toolCall).toEqual({ name: "mcp__fake__echo", input: index === 0 ? { text: "a" } : { text: "b", n: 2 } });
    }
    expect(new Set(opened.map((card) => card.requestId)).size).toBe(2);
    expect(ofType(events, "request.resolved").map((event) => event.behavior)).toEqual(["allow", "allow"]);
    // each item.started follows its own allow
    const order = events.filter((event) => ["request.opened", "request.resolved", "item.started"].includes(event.type)).map((event) => event.type);
    expect(order).toEqual(["request.opened", "request.resolved", "item.started", "request.opened", "request.resolved", "item.started"]);
  });

  // NOLIMITS v1 V7 (MurageMain ruling 11-06 (a)): this engine's every tool call is a Murage tool that Murage runs, each its own
  // ask and its own started item with the tool's identity, so the engine is counted as seen in full (no blanket turn mark)
  it("2a. V7: each tool call reaches Murage as its own ask and item, so the engine is seen in full", async () => {
    const instance = await make(name);
    const log = newLog();
    answer(instance, () => ({ behavior: "allow" }));
    script = [
      () => callsReply([{ id: "v7_a", name: "fake_echo", args: { text: "a" } }, { id: "v7_b", name: "fake_echo", args: { text: "b" } }]),
      () => textReply("both ran"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "v7", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(ran(log).map((call) => call.arguments)).toEqual([{ text: "a" }, { text: "b" }]);
    expect(ofType(events, "request.opened").map((event) => (event as unknown as Loose).toolIdentity))
      .toEqual([{ namespace: "mcp", name: "fake__echo" }, { namespace: "mcp", name: "fake__echo" }]);
    expect(ofType(events, "item.started", "tool").map((event) => event.itemId)).toEqual(["v7_a", "v7_b"]);
    expect(engineSeenInFull(instance.driverKind)).toBe(true);
  });

  it("2b. agents_ask_user reaches the owner only through the permission card", async () => {
    const instance = await make(name);
    const log = newLog();
    const cards: Loose[] = [];
    instance.adapter.onEvent((event) => {
      if (event.type !== "request.opened") return;
      cards.push(event as unknown as Loose);
      // "by hand": the stub server answers only after looking at the card
      setTimeout(() => void instance.adapter.respondToRequest(event.threadId, (event as unknown as Loose).requestId, { behavior: "allow" }), 100);
    });
    script = [
      () => callsReply([{ id: "ask_1", name: "agents_ask_user", args: { question: "Ship it?" } }]),
      () => textReply("the owner said yes"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "ask", integrations: { agents: mount(log) } });
    expect(completed.ok).toBe(true);
    // no native ask_user: the only one advertised is the agents server's own
    expect(toolNames(bodies[0]!)!.filter((tool) => tool.includes("ask_user"))).toEqual(["agents_ask_user"]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ requestType: "permission", tool: "mcp__agents__ask_user", toolCall: { name: "mcp__agents__ask_user", input: { question: "Ship it?" } } });
    expect(ofType(events, "request.opened").every((event) => event.requestType === "permission")).toBe(true);
    expect(ran(log)).toEqual([{ name: "ask_user", arguments: { question: "Ship it?" } }]);
  });

  // The owner's own turn (the production owner path; a non-owner turn's upstream marks are release-budget.ts, GROUP D).
  it("3c. cause22 (MAIN-RULING cause22-no-transport-caps): a 20 MiB tool-call reply is read whole, its call is asked with its whole input, and the turn completes", async () => {
    const instance = await make(name);
    const big = "x".repeat(20 * 1024 * 1024);
    const asked: number[] = [];
    answer(instance, (opened) => { asked.push(String(opened.toolCall.input.text ?? "").length); return { behavior: "deny" }; });
    script = [
      () => callsReply([{ id: "c_big", name: "fake_echo", args: { text: big } }]),
      () => textReply("done after the large call"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog()) } } }, true);
    expect(completed.ok, `a tool-call reply over the old 1 MiB line / 32 MiB reply caps ends nothing: ${JSON.stringify(completed)} ${JSON.stringify(events.filter((e) => e.type === "runtime.error"))}`).toBe(true);
    expect(asked, "the one call reached its ask with its whole input").toEqual([big.length]);
    expect(JSON.parse(toolMessages(bodies[1]!)[0]!.content)).toEqual({ ok: false, result: PERMISSION_DENIED });
    expect(answers(events)).toEqual(["done after the large call"]);
  }, 120_000);

  it("3e. cause22 (MAIN-RULING cause22-no-transport-caps, board 3104): a streamed tool-call reply of 36 MiB in lines under the old 1 MiB line cap (over the old 32 MiB reply cap) is read whole, its call is asked with its whole input, and the turn completes", async () => {
    const instance = await make(name);
    const piece = "y".repeat(512 * 1024);
    const pieces = 72; // 36 MiB of argument text, each SSE line about 0.5 MiB
    const asked: number[] = [];
    answer(instance, (opened) => { asked.push(String(opened.toolCall.input.text ?? "").length); return { behavior: "deny" }; });
    const delta = (fn: Record<string, string>, extra: Record<string, string> = {}) => frame({ choices: [{ delta: { tool_calls: [{ index: 0, ...extra, function: fn }] } }] });
    script = [
      () => sse([
        delta({ name: "fake_echo", arguments: '{"text":"' }, { id: "c_stream", type: "function" }),
        ...Array.from({ length: pieces }, () => delta({ arguments: piece })),
        delta({ arguments: '"}' }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        DONE,
      ]),
      () => textReply("done after the streamed call"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog()) } } }, true);
    expect(completed.ok, `a streamed tool-call reply over the old 32 MiB reply cap ends nothing: ${JSON.stringify(completed)} ${JSON.stringify(events.filter((e) => e.type === "runtime.error"))}`).toBe(true);
    expect(asked, "the one call reached its ask with its whole input").toEqual([piece.length * pieces]);
    expect(answers(events)).toEqual(["done after the streamed call"]);
  }, 120_000);

  // H4 (q1026-memint, ASTRA :12909): the grok 3e turn ran past its event wait because the URL userinfo rule retried from every letter
  // of the argument. Same entry point as 3e (adapter.sendTurn, streamed reply, the call asked whole), two turns of the same size: a letter
  // argument must cost about what a dot argument costs (the rule's scheme starts with a letter, so dots never paid the retries). Both end
  // in one URL, so a fix that only skips texts without `://`, or tries every start before it, still pays the retries.
  it("3e-COST. H4: a streamed tool-call argument of letters costs about what one of dots costs on the turn path", async () => {
    const instance = await make(name);
    const asked: number[] = [];
    answer(instance, (opened) => { asked.push(String(opened.toolCall.input.text ?? "").length); return { behavior: "deny" }; });
    const pieces = 24; // 12 MiB of argument text in 0.5 MiB SSE lines
    const url = " https://a.example/x";
    const delta = (fn: Record<string, string>, extra: Record<string, string> = {}) => frame({ choices: [{ delta: { tool_calls: [{ index: 0, ...extra, function: fn }] } }] });
    const turn = async (char: string, count: number) => {
      const piece = char.repeat(512 * 1024);
      script = [
        () => sse([
          delta({ name: "fake_echo", arguments: '{"text":"' }, { id: `c_${char === "." ? "dot" : "letter"}`, type: "function" }),
          ...Array.from({ length: count }, () => delta({ arguments: piece })),
          delta({ arguments: `${url}"}` }),
          frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          DONE,
        ]),
        () => textReply("done"),
      ];
      const started = performance.now();
      const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog()) } } }, true);
      expect(completed.ok).toBe(true);
      return performance.now() - started;
    };
    await turn(".", 2); // warmup, never counted
    const dots = await turn(".", pieces), letters = await turn("y", pieces);
    console.log(`3e-COST ${name} letters ${Math.round(letters)} ms dots ${Math.round(dots)} ms ratio ${(letters / dots).toFixed(2)}`);
    expect(asked.slice(1), "both calls reached their ask whole").toEqual([pieces * 512 * 1024 + url.length, pieces * 512 * 1024 + url.length]);
    expect(letters / dots, `letters ${Math.round(letters)} ms, dots ${Math.round(dots)} ms`).toBeLessThan(1.4);
  }, 180_000);

  it("3f. cause22 (MAIN-RULING cause22-no-transport-caps, board 3104): a streamed tool-call reply of 36 MiB whose call arguments stay small (provider fields fill the frames, over the old 32 MiB reply cap only) completes", async () => {
    const instance = await make(name);
    const pad = "p".repeat(512 * 1024);
    const asked: string[] = [];
    answer(instance, (opened) => { asked.push(String(opened.toolCall.input.text ?? "")); return { behavior: "deny" }; });
    const delta = (fn: Record<string, string>, extra: Record<string, string> = {}) => frame({ choices: [{ delta: { tool_calls: [{ index: 0, ...extra, function: fn }] } }] });
    script = [
      () => sse([
        delta({ name: "fake_echo", arguments: '{"text":"' }, { id: "c_padded", type: "function" }),
        // 72 frames of 0.5 MiB each in a provider field the driver ignores: 36 MiB of reply, under 1 MiB per line, arguments untouched
        ...Array.from({ length: 72 }, () => frame({ choices: [{ index: 0, delta: {} }], provider_padding: pad })),
        delta({ arguments: 'small"}' }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        DONE,
      ]),
      () => textReply("done after the padded call"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog()) } } }, true);
    expect(completed.ok, `a streamed reply over the old 32 MiB reply cap ends nothing: ${JSON.stringify(completed)} ${JSON.stringify(events.filter((e) => e.type === "runtime.error"))}`).toBe(true);
    expect(asked, "the one call reached its ask with its input").toEqual(["small"]);
    expect(answers(events)).toEqual(["done after the padded call"]);
  }, 120_000);

  // ASTRA f5591adf0d (openai-chat-protocol.ts:30): the reasoning blocks were pushed by one spread, which throws a RangeError past the engine's argument limit
  it("3g. cause22 (MAIN-RULING cause22-no-transport-caps): a reply with 300,000 reasoning-detail blocks is read whole, replayed whole, and the turn completes", async () => {
    // Keep configured redaction active with one minimal fake credential for this block-count witness.
    const instance = await make(name, undefined, "zq9v");
    answer(instance, () => ({ behavior: "deny" }));
    const blocks = Array.from({ length: 300_000 }, (_, index) => ({ type: "reasoning.text", text: "r", index }));
    script = [
      () => sse([frame({ choices: [{ delta: { reasoning_details: blocks } }] }), frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c_1", type: "function", function: { name: "fake_echo", arguments: "{}" } }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE]),
      () => textReply("done after the long reasoning"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog(), { FAKE_TOKEN: "" }) } } }, true);
    expect([completed.ok, events.filter((e) => e.type === "runtime.error").map((e) => String((e as { message?: unknown }).message).slice(0, 200))], "300,000 reasoning blocks end nothing").toEqual([true, []]);
    const replay = (bodies[1]!.messages as Array<Record<string, any>>).find((message) => message.role === "assistant" && Array.isArray(message.reasoning_details));
    expect(replay?.reasoning_details?.length, "every block is replayed to the model").toBe(300_000);
    expect(answers(events)).toEqual(["done after the long reasoning"]);
  }, 120_000);

  it("3g-JOIN. signed reasoning that streamed in pieces goes back to the model as the one block the provider signed", async () => {
    const instance = await make(name);
    answer(instance, () => ({ behavior: "deny" }));
    const piece = (extra: object) => frame({ choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", index: 0, ...extra }] } }] });
    script = [
      () => sse([piece({ text: "I will " }), piece({ text: "look." }), piece({ signature: "sig-1" }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c_1", type: "function", function: { name: "fake_echo", arguments: "{}" } }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE]),
      () => textReply("done after the signed reasoning"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog()) } } }, true);
    expect(completed.ok).toBe(true);
    const replay = (bodies[1]!.messages as Array<Record<string, any>>).find((message) => message.role === "assistant" && Array.isArray(message.reasoning_details));
    expect(replay?.reasoning_details).toEqual([{ type: "reasoning.text", index: 0, text: "I will look.", signature: "sig-1" }]);
  });

  // MAIN-RULING groupB-left (3) (openai-chat-protocol.ts slotOf): an id-only (Gemini-style) call was placed after Math.max(...slots), one argument per
  // slot, so a reply already holding 300,000 indexed calls threw a RangeError and the reply could not be read. 299,999 indexed calls plus one id-only call
  // drive the slot map past the argument limit by count with one placement (no per-call scan on the old code). Restated per MAIN-RULING 2026-11-23T02:48:33Z
  // (row 3h, B x E): the per-turn call count this row used to stop on is deleted (MAIN-RULING cause22-E-remainder), so the turn ends on the owner's Stop
  // at the first ask. ASTRA 16ca3b58f1 (the id-only call dropped still passed): the 299,999 indexed calls name a tool this turn does not offer, so each
  // is refused without a card (s6.1) and the ONE ask of the reply is the id-only call's, after every indexed call ran. A throw while placing it (the
  // spread RangeError), no slot, a slot that lands on an indexed call (id change) or a dropped id-only call reaches no ask with "id only".
  it("3h. cause22: an id-only call after 299,999 indexed calls is placed (no argument-spread failure while placing it) and reaches its ask; the owner's Stop ends the turn there", async () => {
    const instance = await make(name);
    const asked: string[] = [];
    answer(instance, (opened) => { asked.push(String(opened.toolCall.input.text ?? "")); return undefined; });
    const call = (id: string, tool: string, text: string) => ({ id, type: "function", function: { name: tool, arguments: JSON.stringify({ text }) } });
    const indexed = Array.from({ length: 299_999 }, (_, index) => ({ index, ...call(`c_${index}`, "not_offered", `call ${index}`) }));
    let attemptsBeforeReply = 0;
    script = [() => {
      attemptsBeforeReply = fixture.budget.counts.attempts;
      return sse([frame({ choices: [{ delta: { tool_calls: indexed } }] }), frame({ choices: [{ delta: { tool_calls: [call("c_idonly", "fake_echo", "id only")] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE]);
    }];
    const thread = threadId();
    // This fresh prompt carries no history to recheck at each of its 299,999 refusal appends.
    const fixture = consumingFixture(OWNER_TURN_READER, { threadId: thread, empty: true, ownerTurn: true });
    onTestFinished(() => fixture.close());
    // The disposable database has one connection for the entire turn.
    fixture.f.db.exec("PRAGMA locking_mode = EXCLUSIVE");
    const turn = await start(instance, { threadId: thread, text: "go", releaseBinding: fixture.binding, integrations: { custom: { fake: mount(newLog()) } } });
    // the first ask, or the first runtime error / end of the turn (a dropped id-only call asks the model again: the rig refuses that extra request)
    const first = await turn.recorder.until((event) => event.type === "request.opened" || event.type === "runtime.error" || (event.type === "turn.completed" && event.turnId === turn.turnId)) as unknown as Loose;
    const runtimeErrors = () => errors(turn.events).map((message) => message.slice(0, 200));
    expect([first.type, first.toolCall?.input, runtimeErrors()], `the reply is read whole (300,000 calls placed) and the id-only call, after the 299,999 indexed ones, reaches its ask: ${JSON.stringify(first).slice(0, 300)}`).toEqual(["request.opened", { text: "id only" }, []]);
    expect(fixture.budget.counts.attempts - attemptsBeforeReply, "one release per indexed refusal before the id-only ask").toBe(indexed.length);
    expect(await instance.adapter.interruptTurn(thread, turn.turnId)).toEqual({ closeConfirmed: true });
    const completed = await turn.done();
    turn.recorder.stop();
    expect(completed, "the owner's Stop ends the turn").toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(runtimeErrors(), "no runtime error through the Stop").toEqual([]);
    expect(ofType(turn.events, "request.opened"), "the id-only call's is the reply's one ask").toHaveLength(1);
    expect(asked).toEqual(["id only"]);
    expect(bodies, "the Stop writes no new request").toHaveLength(1);
  }, 600_000); // 299,999 refused calls each append their result through the release path

  // H205-MODELLOCAL-NOTE5: a release count alone cannot tell a missing refusal offset by a duplicate one. Each refused call of the reply
  // is released once through the owner fixture, and the next request carries exactly one result per refused id, none dropped or doubled.
  it("3i. each refused (not offered) call is released once and answered once by id: the exact set, not a count", async () => {
    const instance = await make(name);
    let attemptsAtAsk = -1;
    answer(instance, () => { attemptsAtAsk = fixture.budget.counts.attempts; return { behavior: "allow" }; });
    const call = (id: string, tool: string, text: string) => ({ id, type: "function", function: { name: tool, arguments: JSON.stringify({ text }) } });
    const indexed = Array.from({ length: 5 }, (_, index) => ({ index, ...call(`c_${index}`, "not_offered", `call ${index}`) }));
    let attemptsBeforeReply = 0;
    script = [() => {
      attemptsBeforeReply = fixture.budget.counts.attempts;
      return sse([frame({ choices: [{ delta: { tool_calls: indexed } }] }), frame({ choices: [{ delta: { tool_calls: [{ index: 5, ...call("c_ok", "fake_echo", "ok") }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE]);
    }, () => textReply("done")];
    const thread = threadId();
    const fixture = consumingFixture(OWNER_TURN_READER, { threadId: thread, empty: true, ownerTurn: true });
    onTestFinished(() => fixture.close());
    const log = newLog();
    const turn = await start(instance, { threadId: thread, text: "go", releaseBinding: fixture.binding, integrations: { custom: { fake: mount(log) } } });
    const completed = await turn.done();
    turn.recorder.stop();
    expect(completed, "the turn completes after the one allowed call").toMatchObject({ ok: true });
    expect(ran(log).map((entry) => entry.name), "only the allowed call ran").toEqual(["echo"]);
    expect(bodies, "one follow-up request after the tool round").toHaveLength(2);
    const answered = toolMessages(bodies[1]!).map((message) => String(message.tool_call_id)).sort();
    expect(answered, "exactly one result per call of the reply, by id").toEqual([...indexed.map((entry) => entry.id), "c_ok"].sort());
    for (const message of toolMessages(bodies[1]!).filter((entry) => entry.tool_call_id !== "c_ok")) expect(JSON.parse(message.content).ok, String(message.tool_call_id)).toBe(false);
    expect(attemptsAtAsk - attemptsBeforeReply, "one release per refused call before the allowed call's ask").toBe(indexed.length);
  });

  it("3d. cause22 (MAIN-RULING cause22-no-transport-caps): a reply with 40 tool calls (over the old 32-call bound) has every call asked and the turn completes", async () => {
    const instance = await make(name);
    const asked: string[] = [];
    answer(instance, (opened) => { asked.push(String(opened.toolCall.input.text ?? "")); return { behavior: "deny" }; });
    const calls = Array.from({ length: 40 }, (_, index) => ({ id: `c_${index}`, name: "fake_echo", args: { text: `call ${index}` } }));
    script = [
      () => callsReply(calls),
      () => textReply("done after forty calls"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(newLog()) } } }, true);
    expect(completed.ok, `a reply over the old 32-call bound ends nothing: ${JSON.stringify(completed)} ${JSON.stringify(events.filter((e) => e.type === "runtime.error"))}`).toBe(true);
    expect(asked, "every call reached its ask, in order").toEqual(calls.map((call) => call.args.text));
    expect(toolMessages(bodies[1]!).map((message) => message.tool_call_id)).toEqual(calls.map((call) => call.id));
    expect(answers(events)).toEqual(["done after forty calls"]);
  }, 120_000);

  it("3. deny: the tool is not executed and {ok:false} goes to the model; updatedInput runs the narrowed args", async () => {
    const instance = await make(name);
    const log = newLog();
    answer(instance, (opened) => opened.toolCall.input.text === "deny me"
      ? { behavior: "deny" }
      : { behavior: "allow", updatedInput: { text: "narrowed" } });
    script = [
      () => callsReply([{ id: "c_deny", name: "fake_echo", args: { text: "deny me" } }, { id: "c_narrow", name: "fake_echo", args: { text: "wide" } }]),
      () => textReply("done"),
    ];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(completed.denials).toEqual(["mcp__fake__echo"]);
    expect(ran(log)).toEqual([{ name: "echo", arguments: { text: "narrowed" } }]);
    const [denied, narrowed] = toolMessages(bodies[1]!);
    expect(denied!.tool_call_id).toBe("c_deny");
    expect(JSON.parse(denied!.content)).toEqual({ ok: false, result: PERMISSION_DENIED });
    expect(JSON.parse(narrowed!.content)).toEqual({ ok: true, result: 'echo:{"text":"narrowed"}' });
    const started = ofType(events, "item.started", "tool");
    expect(started.map((event) => event.itemId)).toEqual(["c_narrow"]);
    expect(started[0]!.input).toEqual({ text: "narrowed" });
  });

  it("4. the server may answer synchronously inside the emit (the ask is registered first)", async () => {
    const instance = await make(name);
    const log = newLog();
    const outcomes: unknown[] = [];
    instance.adapter.onEvent((event) => {
      if (event.type !== "request.opened") return;
      // synchronously, inside the emit, before request.opened returns to the driver
      void instance.adapter.respondToRequest(event.threadId, (event as unknown as Loose).requestId, { behavior: "allow" }).then((value) => outcomes.push(value));
    });
    script = [() => callsReply([{ id: "sync_1", name: "fake_noop" }]), () => textReply("ok")];
    const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(outcomes).toEqual(["allowed-once"]);
    expect(ran(log)).toEqual([{ name: "noop", arguments: {} }]);
  });

  it("5. tool_calls split across deltas with interleaved indexes and null fields; a whole JSON reply with content null", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const delta = (toolCalls: unknown[], extra: Record<string, unknown> = {}) => frame({ choices: [{ delta: { ...extra, tool_calls: toolCalls } }] });
    script = [
      () => sse([
        delta([{ index: 0, id: "call_x", type: "function", function: { name: "fake_", arguments: "" } }], { role: "assistant", content: null }),
        delta([{ index: 1, id: "call_y", type: "function", function: { name: "fake_echo", arguments: '{"te' } }]),
        delta([{ index: 0, id: null, type: null, function: { name: "echo", arguments: '{"text":' } }]),
        delta([{ index: 1, function: { name: null, arguments: 'xt":"y"}' } }]),
        delta([{ index: 0, function: { arguments: '"x"}' } }]),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
        DONE,
      ]),
      // a gateway answering the streaming request with one whole completion
      () => new Response(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
        { id: "call_j", type: "function", function: { name: "fake_echo", arguments: '{"text":"j"}' } },
      ] } }] }), { status: 200, headers: { "content-type": "application/json" } }),
      () => textReply("all three ran"),
    ];
    const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(ran(log).map((call) => call.arguments)).toEqual([{ text: "x" }, { text: "y" }, { text: "j" }]);
    expect(toolMessages(bodies[1]!).map((message) => message.tool_call_id)).toEqual(["call_x", "call_y"]);
    const replay = (bodies[2]!.messages as Array<Record<string, any>>).filter((message) => message.role === "assistant").at(-1)!;
    expect(replay.content).toBeNull();
    expect(replay.tool_calls[0].id).toBe("call_j");
  });

  it("6. protocol refusals: reused id across rounds, finish length, bad index, long name run nothing; bad args are refused without a card", async () => {
    const instance = await make(name);
    allowAll(instance);
    const custom = (log: string) => ({ custom: { fake: mount(log) } });
    // reused id across rounds
    let log = newLog();
    script = [() => callsReply([{ id: "dup", name: "fake_noop" }]), () => callsReply([{ id: "dup", name: "fake_noop" }])];
    let turn = await run(instance, { threadId: threadId(), text: "dup", integrations: custom(log) });
    expect(turn.completed.ok).toBe(false);
    expect(ran(log)).toHaveLength(1);
    expect(errors(turn.events).join(" ")).toContain("repeated a tool call");
    // finish "length" with calls, an invalid (negative) index, a name over 64 chars: the reply is refused whole, no card
    // (MAIN-RULING cause22-no-transport-caps deleted the 32-call index bound, so index 40 is now a valid slot)
    for (const reply of [
      () => callsReply([{ id: "len_1", name: "fake_noop" }], "length"),
      () => sse([frame({ choices: [{ delta: { tool_calls: [{ index: -1, id: "idx", type: "function", function: { name: "fake_noop", arguments: "{}" } }] } }] }), frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE]),
      () => callsReply([{ id: "long_1", name: "a".repeat(65) }]),
    ]) {
      log = newLog();
      script = [reply];
      turn = await run(instance, { threadId: threadId(), text: "bad", integrations: custom(log) });
      expect(turn.completed.ok).toBe(false);
      expect(ofType(turn.events, "request.opened")).toHaveLength(0);
      expect(ran(log)).toHaveLength(0);
    }
    // arguments that are not a JSON object: refused, no card, the model is told and the turn goes on
    log = newLog();
    script = [() => callsReply([{ id: "nj", name: "fake_echo", args: "{not json" }, { id: "arr", name: "fake_echo", args: "[1]" }]), () => textReply("sorry")];
    turn = await run(instance, { threadId: threadId(), text: "bad args", integrations: custom(log) });
    expect(turn.completed.ok).toBe(true);
    expect(ofType(turn.events, "request.opened")).toHaveLength(0);
    expect(ran(log)).toHaveLength(0);
    for (const message of toolMessages(bodies.at(-1)!)) expect(JSON.parse(message.content).ok).toBe(false);
  });

  it("replays rejected arguments through a retry without leaking escaped values or executing the calls", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    const unicode = String.raw`"\u006frchid-value"`;
    const escaped = JSON.stringify(PASSWORD);
    const args = [`[${unicode}]`, unicode, `[${escaped}]`, `{"note":${unicode}`];
    script = [
      () => callsReply(args.map((value, index) => ({ id: `bad_${index}`, name: "fake_echo", args: value }))),
      () => httpError(400, { error: { code: "tool_use_failed", failed_generation: args[0] } }),
      () => textReply("done"),
    ];
    const turn = await run(instance, {
      threadId: thread, text: "run tools",
      integrations: { custom: { fake: mount(log, { FAKE_TOKEN: "orchid-value", FAKE_PASSWORD: PASSWORD }) } },
    });
    expect(turn.completed.ok).toBe(true);
    expect(ofType(turn.events, "request.opened")).toHaveLength(0);
    expect(ran(log)).toEqual([]);
    expect(ofType(turn.events, "turn.retrying")).toEqual([expect.objectContaining({ reason: "tool_use_failed", attempt: 1 })]);
    expect(bodies).toHaveLength(3);
    for (const body of bodies.slice(1)) {
      const results = toolMessages(body).map(message => JSON.parse(message.content));
      // the last one stops inside its object: it was cut off, which is not a syntax mistake
      expect(results).toEqual(args.map((_, index) => ({
        ok: false, result: index === args.length - 1 ? ARGUMENTS_CUT : "The tool arguments were not a JSON object, so nothing ran. Send the arguments as one JSON object.",
      })));
      const replay = body.messages.find((message: any) => message.role === "assistant" && message.tool_calls);
      expect(replay.tool_calls.map((call: any) => call.function.arguments)).toEqual(args.map(() => "{}"));
      expect(JSON.stringify(body)).not.toMatch(/rchid-value|Zk8-Mv3#Lr9/);
    }
    expect(nativeText(thread)).not.toMatch(/rchid-value|Zk8-Mv3#Lr9/);
  });

  it("7. text-only fallback: a refused tools parameter resends once without tools, says so once, and later turns mount nothing", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [
      () => httpError(400, { error: { message: "tools is not supported", type: "invalid_request_error" } }),
      () => textReply("answering without tools"),
      () => textReply("second turn"),
    ];
    const first = await run(instance, { threadId: threadId(), text: "one", integrations: { custom: { fake: mount(log) } } });
    expect(first.completed.ok).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.tools).toBeDefined();
    expect(bodies[1]!.tools).toBeUndefined();
    expect(errors(first.events).filter((message) => message === TEXT_ONLY_NOTICE)).toHaveLength(1);
    expect(answers(first.events)).toEqual(["answering without tools"]);
    expect(boots(log)).toHaveLength(1);
    const second = await run(instance, { threadId: threadId(), text: "two", integrations: { custom: { fake: mount(log) } } });
    expect(second.completed.ok).toBe(true);
    expect(bodies[2]!.tools).toBeUndefined();
    expect(boots(log)).toHaveLength(1); // no MCP process was started for the remembered text-only model
    expect(errors(second.events)).not.toContain(TEXT_ONLY_NOTICE);
  });

  it("7a. on a Cloud home no tool server is started, the turn runs without tools, and the conversation is told once", async () => {
    setEnv("MURAGE_CLOUD_ROLE", "home");
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => textReply("no tools here"), () => textReply("still none")];
    const thread = threadId();
    const first = await run(instance, { threadId: thread, text: "one", integrations: { custom: { fake: mount(log) } } });
    expect(first.completed.ok).toBe(true);
    expect(bodies[0]!.tools).toBeUndefined();
    expect(errors(first.events)).toEqual([CLOUD_HOME_TOOLS_NOTICE]);
    expect(answers(first.events)).toEqual(["no tools here"]);
    const second = await run(instance, { threadId: thread, text: "two", integrations: { custom: { fake: mount(log) } } });
    expect(second.completed.ok).toBe(true);
    expect(bodies[1]!.tools).toBeUndefined();
    expect(errors(second.events)).toEqual([]);
    expect(boots(log)).toHaveLength(0);
  });

  it("7b. a network error never triggers the text-only fallback", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => { throw connectError("ECONNREFUSED"); }];
    fallback = () => textReply("fine");
    const first = await run(instance, { threadId: threadId(), text: "one", integrations: { custom: { fake: mount(log) } } });
    expect(errors(first.events)).not.toContain(TEXT_ONLY_NOTICE);
    const before = bodies.length;
    const second = await run(instance, { threadId: threadId(), text: "two", integrations: { custom: { fake: mount(log) } } });
    expect(second.completed.ok).toBe(true);
    expect(bodies.length).toBeGreaterThan(before);
    for (const body of bodies) expect(toolNames(body)).toContain("fake_echo");
  });

  it("8. finishes after more than 64 tool rounds and delivers both steers once", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    const steers: Record<number, Promise<unknown>> = {};
    fallback = ({ index }) => {
      if (index === 10 || index === 63) steers[index] = instance.adapter.steer!(thread, `steer at ${index}`);
      return index < 70 ? callsReply([{ id: `c${index}`, name: "fake_noop" }]) : textReply("finished");
    };
    const { completed, events } = await run(instance, { threadId: thread, text: "loop", integrations: { custom: { fake: mount(log) } } });
    expect(completed).toMatchObject({ ok: true });
    expect(bodies).toHaveLength(71);
    expect(ran(log)).toHaveLength(70);
    expect(errors(events)).toEqual([]);
    expect(answers(events)).toEqual(["finished"]);
    for (const at of [10, 63]) {
      expect(await steers[at]).toBe("delivered");
      const before = bodies[at]!.messages as Array<Record<string, unknown>>;
      const after = bodies[at + 1]!.messages as Array<Record<string, unknown>>;
      expect(before.filter(message => message.content === `steer at ${at}`)).toHaveLength(0);
      expect(after.filter(message => message.content === `steer at ${at}`)).toHaveLength(1);
    }
  });

  it("8b. no per-turn tool-call count: 201 calls over seven batches all run and the turn answers (MAIN-RULING cause22-E-remainder 2026-11-22: MAX_TURN_TOOL_CALLS is a count seal, deleted; this row asserted the old stop at 200)", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    fallback = ({ index }) => index < 7 ? callsReply(Array.from({ length: index < 6 ? 32 : 9 }, (_, k) => ({ id: `r${index}_${k}`, name: "fake_noop" }))) : textReply("all ran");
    const { completed, events } = await run(instance, { threadId: threadId(), text: "many", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(bodies).toHaveLength(8);
    expect(ran(log)).toHaveLength(201);
    expect(ofType(events, "request.opened")).toHaveLength(201);
    expect(errors(events)).toHaveLength(0);
  });

  it("9. steer: spliced between rounds only (never mid-batch), resolves on its splice; a fence throw is rejected", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    let between: Promise<unknown> | undefined;
    let refused: Promise<unknown> | undefined;
    let bodiesAtDelivery = -1;
    instance.adapter.onEvent((event) => {
      if (event.type !== "request.opened" || between) return;
      // parked while the first call of a two-call batch waits for its card
      between = instance.adapter.steer!(thread, "also check b", undefined, "ij-1").then((value) => { bodiesAtDelivery = bodies.length; return value; });
      refused = instance.adapter.steer!(thread, "STEER-FENCED-XYZ", () => { throw new Error("moved"); });
    });
    script = [
      () => callsReply([{ id: "s_a", name: "fake_noop" }, { id: "s_b", name: "fake_noop" }]),
      () => textReply("checked both"),
    ];
    const { completed, events } = await run(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(completed.ok).toBe(true);
    expect(await between).toBe("delivered");
    expect(await refused).toBe("rejected");
    expect(bodiesAtDelivery).toBe(2);
    const roles = (bodies[1]!.messages as Array<Record<string, any>>).slice(-4).map((message) => `${message.role}:${message.content ?? ""}`);
    expect(roles.slice(1)).toEqual([expect.stringMatching(/^tool:/), expect.stringMatching(/^tool:/), "user:also check b"]);
    for (const body of bodies) expect(JSON.stringify(body.messages)).not.toContain("STEER-FENCED-XYZ");
    expect(JSON.stringify(bodies[0]!.messages)).not.toContain("also check b");
    expect(ofType(events, "steer.confirmed")).toHaveLength(0);
  });

  it("9b. steer: unspliced when the turn ends resolves rejected; a steer during the final answer runs one more round with the answer kept", async () => {
    const instance = await make(name);
    let thread = threadId();
    let late: Promise<unknown> | undefined;
    script = [() => { late = instance.adapter.steer!(thread, "too late"); return httpError(400, { error: { message: "bad request" } }); }];
    const failed = await run(instance, { threadId: thread, text: "go" });
    expect(failed.completed.ok).toBe(false);
    expect(await late).toBe("rejected");

    thread = threadId();
    let more: Promise<unknown> | undefined;
    script = [
      () => { more = instance.adapter.steer!(thread, "and in French"); return textReply("first answer", "thinking about it"); },
      () => textReply("premiere reponse"),
    ];
    const steered = await run(instance, { threadId: thread, text: "answer" });
    expect(steered.completed.ok).toBe(true);
    expect(await more).toBe("delivered");
    expect(bodies.slice(-2)).toHaveLength(2);
    const tail = (bodies.at(-1)!.messages as Array<Record<string, any>>).slice(-2);
    expect(tail[0]).toMatchObject({ role: "assistant", content: "first answer" });
    if (spec.reasoning) expect(tail[0]!.reasoning_content).toBe("thinking about it");
    expect(tail[1]).toEqual({ role: "user", content: "and in French" });
    expect(answers(steered.events)).toEqual(["first answer", "premiere reponse"]);
  });

  it("10. Stop during the stream settles once as cancelled and every child is confirmed stopped", async () => {
    const instance = await make(name);
    const log = newLog();
    const thread = threadId();
    script = [({ signal }) => hanging(signal, frame({ choices: [{ delta: { content: "partial" } }] }))];
    const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log) } } });
    await turn.recorder.until((event) => event.type === "content.delta");
    const result = await instance.adapter.interruptTurn(thread, turn.turnId);
    expect(result).toEqual({ closeConfirmed: true });
    const completed = await turn.done();
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(await instance.adapter.awaitTurnTeardown!(thread, turn.turnId)).toEqual({ closeConfirmed: true });
    expect(pidGone(boots(log)[0]!.boot)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ofType(turn.events, "turn.completed")).toHaveLength(1);
  });

  // CLOSE-STOP-1014: a turn only the close (quit, restart) ended reads as the engine closing, never as the owner's Stop.
  for (const stopFirst of [false, true]) {
    it(`10c. CLOSE-STOP ${stopFirst ? "Stop then quit on a mounted turn: the owner's Stop, once, with no error" : "quit alone on a mounted turn: the engine closing, delivered before dispose resolves"}`, async () => {
      const instance = await make(name);
      const log = newLog();
      const thread = threadId();
      script = [({ signal }) => hanging(signal, frame({ choices: [{ delta: { content: "partial" } }] }))];
      const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log) } } });
      await turn.recorder.until((event) => event.type === "content.delta");
      if (stopFirst) await instance.adapter.interruptTurn(thread, turn.turnId);
      await instance.dispose();
      const ends = ofType(turn.events, "turn.completed").filter((event) => event.turnId === turn.turnId);
      if (stopFirst) {
        expect(ends).toEqual([expect.objectContaining({ ok: true, stopReason: "cancelled" })]);
        expect(errors(turn.events)).toEqual([]);
      } else {
        expect(ends).toEqual([expect.objectContaining({ ok: false, stopReason: "exit_before_result" })]);
        expect(errors(turn.events)).toEqual([expect.stringContaining("closed before it finished its reply")]);
      }
    });
  }

  it("10b. Stop with a card open resolves it as the system's deny and the tool never runs", async () => {
    const instance = await make(name);
    const log = newLog();
    const thread = threadId();
    script = [() => callsReply([{ id: "card_1", name: "fake_echo", args: { text: "x" } }])];
    const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log) } } });
    const card = await turn.recorder.until((event) => event.type === "request.opened") as unknown as Loose;
    expect(await instance.adapter.interruptTurn(thread, turn.turnId)).toEqual({ closeConfirmed: true });
    const completed = await turn.done();
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(ofType(turn.events, "request.resolved")).toEqual([expect.objectContaining({ requestId: card.requestId, behavior: "deny", source: "system" })]);
    expect(await instance.adapter.respondToRequest(thread, card.requestId, { behavior: "allow" })).toBe("unavailable");
    expect(ran(log)).toHaveLength(0);
    expect(ofType(turn.events, "item.started")).toHaveLength(0);
    expect(bodies).toHaveLength(1);
    expect(ofType(turn.events, "turn.completed")).toHaveLength(1);
  });

  it("10c. Stop during an MCP call: cancelled to the server, the item fails as interrupted, the turn settles once", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    script = [() => callsReply([{ id: "slow_1", name: "fake_slow" }])];
    const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log) } } });
    await turn.recorder.until((event) => event.type === "item.started");
    await waitFor(() => ran(log).length === 1);
    expect(await instance.adapter.interruptTurn(thread, turn.turnId)).toEqual({ closeConfirmed: true });
    const completed = await turn.done();
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(ofType(turn.events, "item.completed", "tool")).toEqual([expect.objectContaining({ itemId: "slow_1", ok: false, result: TOOL_INTERRUPTED })]);
    expect(lines(log).some((line) => line.method === "notifications/cancelled")).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(ofType(turn.events, "turn.completed")).toHaveLength(1);
  });

  it("10d. Stop between rounds writes no new request", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    let stop: Promise<unknown> | undefined;
    instance.adapter.onEvent((event) => {
      if (event.type === "item.completed" && (event as unknown as Loose).itemType === "tool" && !stop) stop = instance.adapter.interruptTurn(thread);
    });
    script = [() => callsReply([{ id: "between_1", name: "fake_noop" }])];
    fallback = () => textReply("must not be asked");
    const { completed, events } = await run(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(await stop).toEqual({ closeConfirmed: true });
    expect(bodies).toHaveLength(1);
    expect(ran(log)).toHaveLength(1);
    expect(ofType(events, "turn.completed")).toHaveLength(1);
  });

  // H6: a descendant that left the group while its parent ran is found and ended (shutdown case below); "orphan" was already
  // reparented away before any snapshot, the one kind nothing can find by parentage, so its tree really outlives the kill.
  it.skipIf(process.platform === "win32")("10e. a child whose tree outlives the kill: Stop rejects unconfirmed, turn.completed waits for the late close, then comes once", async () => {
    setEnv("MURAGE_PROVIDER_CLOSE_MS", "1000");
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const pids = join(dir, `pids-${logCounter}.txt`);
    const thread = threadId();
    script = [() => callsReply([{ id: "held_1", name: "fake_slow" }])];
    const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: { fake: mount(log, { FAKE_GRANDCHILD: "orphan", FAKE_PIDS: pids }) } } });
    await turn.recorder.until((event) => event.type === "item.started");
    await waitFor(() => readFileSync(pids, "utf8").split("\n").length === 2);
    const [, escaped] = readFileSync(pids, "utf8").split("\n").map(Number);
    strayPids.add(escaped!);
    const stop = await instance.adapter.interruptTurn(thread, turn.turnId).then(() => null, (error: unknown) => error);
    expect(stop).toBeInstanceOf(ProviderStopUnconfirmedError);
    expect(await instance.adapter.awaitTurnTeardown!(thread, turn.turnId)).toMatchObject({ closeConfirmed: false });
    let closed = false;
    const close = instance.adapter.awaitTurnClose!(thread, turn.turnId).then(() => { closed = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(closed).toBe(false);
    expect(ofType(turn.events, "turn.completed")).toHaveLength(0);
    // the descendant ends: the root's pipes close and the tree is confirmed stopped
    process.kill(escaped!, "SIGKILL");
    await close;
    const completed = await turn.done();
    expect(completed).toMatchObject({ ok: true, stopReason: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ofType(turn.events, "turn.completed")).toHaveLength(1);
    expect(await instance.adapter.awaitTurnTeardown!(thread, turn.turnId)).toEqual({ closeConfirmed: true });
  });

  it("11. redaction: a key split across deltas never streams; toolCall.input is exact live; every capped copy is scrubbed first", async () => {
    const instance = await make(name);
    allowAll(instance);
    const key = spec.key;
    // the request key, split across two deltas
    let thread = threadId();
    script = [() => sse([
      frame({ choices: [{ delta: { content: `the key is ${key.slice(0, 9)}` } }] }),
      frame({ choices: [{ delta: { content: `${key.slice(9)} ok` } }] }),
      frame({ choices: [{ delta: {}, finish_reason: "stop" }] }), DONE,
    ])];
    const split = await run(instance, { threadId: thread, text: "key?" });
    for (const event of ofType(split.events, "content.delta")) expect(event.delta).not.toContain(key.slice(0, 8));
    expect(answers(split.events).join("")).not.toContain(key.slice(0, 8));
    expect(answers(split.events).join("")).toContain("[redacted]");

    // a mounted token straddling every cap boundary: 2 KiB per value and 16 KiB whole (card), 50 KiB (result), 4 KiB (native log)
    thread = threadId();
    const log = newLog();
    const valueCap = { v: "y".repeat(2048 - 4) + TOKEN };
    const whole: Record<string, string> = {};
    for (let i = 0; i < 8; i++) whole[`a${i}`] = "x".repeat(1900);
    whole.t = "";
    const at = JSON.stringify(whole).length - 2; // where t's value starts
    whole.t = "z".repeat(16 * 1024 - 4 - at) + TOKEN;
    expect(JSON.stringify(whole).indexOf(TOKEN)).toBe(16 * 1024 - 4);
    script = [
      () => callsReply([
        { id: "ordinary", name: "fake_noop", args: { note: TOKEN } },
        { id: "value_cap", name: "fake_noop", args: valueCap },
        { id: "whole_cap", name: "fake_noop", args: whole },
        { id: "result_cap", name: "fake_secret" },
        { id: "native_cap", name: "small_secret" },
      ]),
      () => textReply("done"),
    ];
    const turn = await run(instance, { threadId: thread, text: "caps", integrations: { custom: {
      fake: mount(log, { FAKE_PAD: String(50 * 1024 - 4) }),
      small: mount(log, { FAKE_PAD: String(4 * 1024 - 4) }),
    } } });
    expect(turn.completed.ok).toBe(true);
    const prefix = TOKEN.slice(0, 8);
    const cards = ofType(turn.events, "request.opened");
    expect(cards).toHaveLength(5);
    // the broker copy is exact
    expect(cards[0]!.toolCall.input).toEqual({ note: TOKEN });
    expect(cards[1]!.toolCall.input).toEqual(valueCap);
    expect(cards[2]!.toolCall.input).toEqual(whole);
    expect(ran(log).slice(0, 3).map((call) => call.arguments)).toEqual([{ note: TOKEN }, valueCap, whole]);
    // every display, model and log copy is scrubbed before its cap
    for (const card of cards) expect(String(card.toolInput ?? "")).not.toContain(prefix);
    for (const event of ofType(turn.events, "item.started")) expect(JSON.stringify(event.input)).not.toContain(prefix);
    for (const event of ofType(turn.events, "item.completed", "tool")) expect(String(event.result)).not.toContain(prefix);
    for (const message of toolMessages(bodies[1]!)) expect(message.content).not.toContain(prefix);
    expect(nativeText(thread)).not.toContain(prefix);
    expect(nativeText(thread)).not.toContain(key.slice(0, 8));
    // the persisted event log (the live toolCall.input dropped by loggedRuntimeEvent)
    expect(JSON.stringify(turn.events.map((event) => loggedRuntimeEvent(event as unknown as RuntimeEvent)))).not.toContain(prefix);
    // GrokBuild case 20: the call is in the native trace by name; its arguments are projected to paths (none here), so the
    // scrubbed copy no longer appears at all
    if (spec.logsMessages) expect(nativeText(thread)).toContain("fake_noop");
  });

  it("web reader transport exhaustion is an error, never a successful clipped page", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => callsReply([{ id: "page", name: "fake_web_read" }]), () => textReply("done")];
    const turn = await run(instance, { threadId: "web-read-limit", text: "read", integrations: { custom: {
      fake: mount(log, { FAKE_TOOLS: "webread" }),
    } } });
    const completed = ofType(turn.events, "item.completed", "tool");
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ ok: false });
    expect(String(completed[0]!.result)).toContain("transport limit");
    expect(toolMessages(bodies[1]!)[0]!.content).not.toContain("[cut:");
  });

  it("11c. a mounted password holding a quote and a backslash, in an ordinary field, is absent from the native log and the event log", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    script = [() => callsReply([{ id: "pw_1", name: "fake_noop", args: { note: PASSWORD } }]), () => textReply("noted")];
    const turn = await run(instance, { threadId: thread, text: "pw", integrations: { custom: { fake: mount(log, { FAKE_PASSWORD: PASSWORD }) } } });
    expect(turn.completed.ok).toBe(true);
    expect(ofType(turn.events, "request.opened")[0]!.toolCall.input).toEqual({ note: PASSWORD });
    expect(ran(log)[0]!.arguments).toEqual({ note: PASSWORD });
    expect(nativeText(thread)).not.toContain(PASSWORD_CORE);
    // GrokBuild case 20: the call is logged by name, its arguments projected away
    if (spec.logsMessages) expect(nativeText(thread)).toContain("fake_noop");
    expect(JSON.stringify(turn.events.map((event) => loggedRuntimeEvent(event as unknown as RuntimeEvent)))).not.toContain(PASSWORD_CORE);
  });

  it("11c2. NOLIMITS L4 (design 4.4 row 7): a call over 16 KiB keeps its bounded string live; the event log line has no input", async () => {
    const SECRET = "confidential-plan-text-7f3a";
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    const args = { path: "/w/a.md", content: SECRET.repeat(1000) };
    script = [() => callsReply([{ id: "big_write", name: "fake_noop", args }]), () => textReply("written")];
    const turn = await run(instance, { threadId: thread, text: "big", integrations: { custom: { fake: mount(log) } } });
    expect(turn.completed.ok).toBe(true);
    const live = ofType(turn.events, "item.started", "tool");
    expect(live).toHaveLength(1);
    // the driver is unchanged (LOGGER-REDESIGN 2.3): the live input IS the bounded string
    expect(typeof live[0]!.input).toBe("string");
    const writes: string[] = [];
    const bus = new EventBus(((_file: string, data: string) => { writes.push(data); }) as never);
    bus.attach([instance]);
    bus.publish(live[0] as unknown as RuntimeEvent, bus.admitNewTurn(instance.instanceId, thread));
    const row = JSON.parse(writes.join("").trim()) as Record<string, unknown>;
    expect(row.type).toBe("item.started");
    expect(Object.hasOwn(row, "input")).toBe(false);
    expect(writes.join("")).not.toContain(SECRET);
  });

  it("11d. reasoning: a request key and a mounted token split across reasoning deltas never stream", async () => {
    if (!spec.reasoning) return;
    const instance = await make(name);
    const key = spec.key;
    const reasoning = (text: string) => frame({ choices: [{ delta: { reasoning_content: text } }] });
    script = [() => sse([
      reasoning(`the key is ${key.slice(0, 9)}`), reasoning(`${key.slice(9)} and the token is ${TOKEN.slice(0, 6)}`), reasoning(`${TOKEN.slice(6)} done`),
      frame({ choices: [{ delta: { content: "ok" } }] }), frame({ choices: [{ delta: {}, finish_reason: "stop" }] }), DONE,
    ])];
    const turn = await run(instance, { threadId: threadId(), text: "think", integrations: { custom: { fake: mount(newLog()) } } });
    expect(turn.completed.ok).toBe(true);
    const deltas = ofType(turn.events, "content.delta").filter((event) => event.streamKind === "reasoning_text").map((event) => event.delta as string);
    for (const delta of deltas) {
      expect(delta).not.toContain(key.slice(0, 8));
      expect(delta).not.toContain(TOKEN.slice(0, 5));
    }
    expect(deltas.join("")).toContain("[redacted]");
    expect(deltas.join("")).toContain("done");
  });

  it("11e. the tool catalog sent to the model carries no mounted secret in a description or a schema default/example", async () => {
    const instance = await make(name);
    script = [() => textReply("hi")];
    await run(instance, { threadId: threadId(), text: "hi", integrations: { custom: { fake: mount(newLog(), { FAKE_TOOLS: "leaky" }) } } });
    const tools = bodies[0]!.tools as Array<{ function: { name: string; description?: string; parameters: Record<string, any> } }>;
    const leaky = tools.find((tool) => tool.function.name === "fake_leaky")!;
    expect(JSON.stringify(bodies[0]!.tools)).not.toContain(TOKEN.slice(0, 8));
    expect(leaky.function.description).toBe("signs with [redacted]");
    expect(leaky.function.parameters.properties.auth).toEqual({ type: "string", default: "[redacted]", examples: ["[redacted]"] });
  });

  it("11f. an embedded-resource result holding a password with a quote and a backslash is scrubbed before serialization", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const thread = threadId();
    script = [() => callsReply([{ id: "res_1", name: "fake_resource" }]), () => textReply("read it")];
    const turn = await run(instance, { threadId: thread, text: "creds", integrations: { custom: { fake: mount(log, { FAKE_TOOLS: "leaky", FAKE_PASSWORD: PASSWORD }) } } });
    expect(turn.completed.ok).toBe(true);
    const item = ofType(turn.events, "item.completed", "tool")[0]!;
    expect(item.ok).toBe(true);
    expect(String(item.result)).toContain("file:///creds.txt");
    expect(String(item.result)).not.toContain(PASSWORD_CORE);
    for (const message of toolMessages(bodies[1]!)) expect(message.content).not.toContain(PASSWORD_CORE);
    expect(JSON.stringify(bodies[1]!.messages)).not.toContain(PASSWORD_CORE);
    expect(nativeText(thread)).not.toContain(PASSWORD_CORE);
    expect(JSON.stringify(turn.events.map((event) => loggedRuntimeEvent(event as unknown as RuntimeEvent)))).not.toContain(PASSWORD_CORE);
  });

  it("11g. the assistant replay to the model is scrubbed (text, reasoning, parsed and unparseable arguments); the call runs exact", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    const broken = `{"note":${JSON.stringify(PASSWORD)}`; // escaped password, never closed: not JSON
    script = [
      () => sse([
        ...(spec.reasoning ? [frame({ choices: [{ delta: { reasoning_content: `plan with ${TOKEN}` } }] })] : []),
        frame({ choices: [{ delta: { content: `using ${TOKEN}` } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "rp_1", type: "function", function: { name: "fake_noop", arguments: JSON.stringify({ note: TOKEN, pw: PASSWORD }) } }] } }] }),
        frame({ choices: [{ delta: { tool_calls: [{ index: 1, id: "rp_2", type: "function", function: { name: "fake_noop", arguments: broken } }] } }] }),
        frame({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), DONE,
      ]),
      () => textReply("done"),
    ];
    const turn = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log, { FAKE_PASSWORD: PASSWORD }) } } });
    expect(turn.completed.ok).toBe(true);
    // the exact arguments ran and the broker saw them exact
    expect(ran(log)[0]!.arguments).toEqual({ note: TOKEN, pw: PASSWORD });
    expect(ofType(turn.events, "request.opened")[0]!.toolCall.input).toEqual({ note: TOKEN, pw: PASSWORD });
    const replay = (bodies[1]!.messages as Array<Record<string, any>>).find((message) => message.role === "assistant")!;
    const text = JSON.stringify(replay);
    expect(text).not.toContain(TOKEN.slice(0, 8));
    expect(text).not.toContain(PASSWORD_CORE);
    expect(replay.content).toBe("using [redacted]");
    expect(JSON.parse(replay.tool_calls[0].function.arguments)).toEqual({ note: "[redacted]", pw: "[redacted]" });
    expect(replay.tool_calls[1].function.arguments).toBe("{}");
    const refused = toolMessages(bodies[1]!).find(message => message.tool_call_id === "rp_2")!;
    const failure = JSON.parse(refused.content);
    expect(failure).toEqual({ ok: false, result: ARGUMENTS_CUT }); // they stop in the middle
    expect(failure.result).not.toContain("note");
    expect(failure.result).not.toContain(PASSWORD_CORE);
    expect(ran(log)).toHaveLength(1);
    if (spec.reasoning) expect(replay.reasoning_content).toBe("plan with [redacted]");
  });

  it("11h. reasoning that resumes after answer text cannot stream a secret split around that text (Astra code-r2)", async () => {
    if (!spec.reasoning) return;
    const instance = await make(name);
    const reasoning = (text: string) => frame({ choices: [{ delta: { reasoning_content: text } }] });
    script = [() => sse([
      reasoning(`the token is ${TOKEN.slice(0, 6)}`), frame({ choices: [{ delta: { content: "ok" } }] }), reasoning(`${TOKEN.slice(6)} done`),
      frame({ choices: [{ delta: {}, finish_reason: "stop" }] }), DONE,
    ])];
    const turn = await run(instance, { threadId: threadId(), text: "think", integrations: { custom: { fake: mount(newLog()) } } });
    expect(turn.completed.ok).toBe(true);
    const deltas = ofType(turn.events, "content.delta").filter((event) => event.streamKind === "reasoning_text").map((event) => event.delta as string);
    expect(deltas.join("")).not.toContain(TOKEN.slice(0, 5));
    expect(deltas.join("")).toContain("done");
  });

  it("11i. a text result that holds a secret JSON-escaped (a password with a quote and a backslash) is scrubbed (Astra code-r2)", async () => {
    const instance = await make(name);
    allowAll(instance);
    const thread = threadId();
    script = [() => callsReply([{ id: "esc_1", name: "fake_echo", args: { note: PASSWORD } }]), () => textReply("echoed")];
    const turn = await run(instance, { threadId: thread, text: "echo", integrations: { custom: { fake: mount(newLog(), { FAKE_PASSWORD: PASSWORD }) } } });
    expect(turn.completed.ok).toBe(true);
    const item = ofType(turn.events, "item.completed", "tool")[0]!;
    expect(String(item.result)).toContain("echo:");
    expect(String(item.result)).not.toContain(PASSWORD_CORE);
    expect(JSON.stringify(bodies[1]!.messages)).not.toContain(PASSWORD_CORE);
    expect(nativeText(thread)).not.toContain(PASSWORD_CORE);
    expect(JSON.stringify(turn.events.map((event) => loggedRuntimeEvent(event as unknown as RuntimeEvent)))).not.toContain(PASSWORD_CORE);
  });

  it("11j. a secret used as an argument key is removed from the replay; the call runs with the exact key (Astra code-r2)", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => callsReply([{ id: "key_1", name: "fake_noop", args: { [TOKEN]: "v" } }]), () => textReply("done")];
    const turn = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(turn.completed.ok).toBe(true);
    expect(ran(log)[0]!.arguments).toEqual({ [TOKEN]: "v" });
    const replay = (bodies[1]!.messages as Array<Record<string, any>>).find((message) => message.role === "assistant")!;
    expect(JSON.stringify(replay)).not.toContain(TOKEN.slice(0, 8));
    expect(JSON.parse(replay.tool_calls[0].function.arguments)).toEqual({ "[redacted]": "v" });
  });

  it("11k. a server whose schema names a secret as a property is left out of the turn, never sent (Astra code-r2)", async () => {
    const instance = await make(name);
    script = [() => textReply("hi")];
    await run(instance, { threadId: threadId(), text: "hi", integrations: { custom: { fake: mount(newLog(), { FAKE_TOOLS: "leakykey" }) } } });
    expect(JSON.stringify(bodies[0]!.tools ?? [])).not.toContain(TOKEN.slice(0, 8));
    expect(toolNames(bodies[0]!) ?? []).not.toContain("fake_echo");
  });

  it("12. the MCP child gets no ambient secret, only its own mount's token", async () => {
    const sentinels = ["MURAGE_MCP_TOKEN", "MURAGEBOX_BOX_TOKEN", "FLUX_API_KEY", "OPENAI_COMPAT_API_KEY", "XAI_API_KEY", "ANTHROPIC_API_KEY", "MURAGE_X"];
    for (const sentinel of sentinels) setEnv(sentinel, `sentinel-${sentinel}`);
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => textReply("hi")];
    await run(instance, { threadId: threadId(), text: "hi", integrations: { custom: { fake: mount(log) } } });
    const [boot] = boots(log);
    for (const sentinel of sentinels) expect(boot!.env).not.toContain(sentinel);
    expect(boot!.env).toContain("FAKE_TOKEN");
    expect(boot!.token).toBe(TOKEN);
  });

  it("13. draftOnly, engineCommand, textOnlyTurn and generateText send no tools and mount nothing", async () => {
    const instance = await make(name);
    const log = newLog();
    fallback = () => textReply("plain");
    await run(instance, { threadId: threadId(), text: "draft", draftOnly: true, integrations: { custom: { fake: mount(log) } } });
    await run(instance, { threadId: threadId(), text: "cmd", engineCommand: { name: "compact", args: "" }, integrations: { custom: { fake: mount(log) } } });
    expect(boots(log)).toHaveLength(0);
    fallback = () => new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{}" } }] }), { status: 200, headers: { "content-type": "application/json" } });
    await instance.adapter.textOnlyTurn!({
      system: fixedPrompt("s"), text: "t", model: "test-model", outputSchema: { type: "object" }, signal: new AbortController().signal,
      maxOutputTokens: 64, maxOutputBytes: 4096, context: { botId: "b", runId: "r", family: "f", attempt: 1 }, transport: { gate: openLearningGate("continuity") },
    }).catch(() => undefined);
    expect(await instance.generateText!("hello")).toBe("{}");
    expect(bodies.length).toBeGreaterThanOrEqual(4);
    for (const body of bodies) {
      expect(body).not.toHaveProperty("tools");
      expect(body).not.toHaveProperty("tool_choice");
    }
    // a helper that is handed tool calls fails instead of running them
    fallback = () => new Response(JSON.stringify({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
      { id: "h1", type: "function", function: { name: "fake_noop", arguments: "{}" } },
    ] } }] }), { status: 200, headers: { "content-type": "application/json" } });
    await expect(instance.generateText!("hello")).rejects.toThrow(TOOL_CALLS_TO_HELPER);
  });

  it("14. no retry after a call ran; a Groq tool_use_failed before any call is resent", async () => {
    const instance = await make(name);
    allowAll(instance);
    let log = newLog();
    script = [() => callsReply([{ id: "once_1", name: "fake_noop" }]), () => httpError(503, { error: { message: "service unavailable" } })];
    fallback = () => textReply("a retry must not happen");
    const after = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(after.completed.ok).toBe(false);
    expect(bodies).toHaveLength(2);
    expect(ran(log)).toHaveLength(1);
    expect(ofType(after.events, "turn.retrying")).toHaveLength(0);
    expect(errors(after.events).join(" ")).toContain("The steps so far already ran");

    bodies = [];
    fallback = null;
    log = newLog();
    script = [
      () => httpError(400, { error: { code: "tool_use_failed", message: "Failed to call a function", failed_generation: "<x>" } }),
      () => callsReply([{ id: "ok_1", name: "fake_noop" }]),
      () => textReply("worked"),
    ];
    const resent = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
    expect(resent.completed.ok).toBe(true);
    expect(ofType(resent.events, "turn.retrying")).toEqual([expect.objectContaining({ reason: "tool_use_failed", attempt: 1 })]);
    expect(bodies).toHaveLength(3);
    expect(toolNames(bodies[1]!)).toEqual(toolNames(bodies[0]!));
    expect(ran(log)).toHaveLength(1);
  });

  it("keeps echoed arguments out of terminal details when tool-call retries are exhausted", async () => {
    const instance = await make(name);
    const log = newLog();
    const thread = threadId();
    const generation = String.raw`["\u006frchid-value",${JSON.stringify(PASSWORD)}]`;
    fallback = () => httpError(400, { error: { code: "tool_use_failed", message: `Invalid call ${generation}`, failed_generation: generation } });
    const turn = await run(instance, {
      threadId: thread, text: "run tools",
      integrations: { custom: { fake: mount(log, { FAKE_TOKEN: "orchid-value", FAKE_PASSWORD: PASSWORD }) } },
    });
    expect(turn.completed.ok).toBe(false);
    expect(bodies).toHaveLength(3);
    expect(ofType(turn.events, "turn.retrying").map(event => event.reason)).toEqual(["tool_use_failed", "tool_use_failed"]);
    const failures = ofType(turn.events, "runtime.error");
    expect(failures).toHaveLength(1);
    expect(failures[0]!.details).toContain("tool_use_failed");
    expect(JSON.stringify(failures)).not.toMatch(/rchid-value|Zk8-Mv3#Lr9/);
    expect(JSON.stringify(bodies)).not.toMatch(/rchid-value|Zk8-Mv3#Lr9/);
    expect(nativeText(thread)).not.toMatch(/rchid-value|Zk8-Mv3#Lr9/);
    expect(ran(log)).toEqual([]);
  });

  it.each(["raw", "bridge"])("keeps a 65,532-byte schema and its sibling when the map cannot fit (%s)", async path => {
    const instance = await make(name);
    script = [() => textReply("ok")];
    const sample = mount(newLog(), { FAKE_TOOLS: "near-schema" });
    if (path === "bridge") sample.args = ["--input-type=module", "-e",
      `import { runMcpBridge } from '${new URL("../mcp-bridge.ts", import.meta.url).href}';
       runMcpBridge({ command: process.execPath, args: ${JSON.stringify(sample.args)}, label: 'fixture' });`];
    await run(instance, { threadId: threadId(), text: "hi", integrations: { custom: { sample } } });
    expect(toolNames(bodies[0]!)).toEqual(["sample_echo", "sample_open"]);
    const parameters = bodies[0]!.tools[1].function.parameters;
    expect(Buffer.byteLength(JSON.stringify(parameters))).toBe(65_532);
    expect(parameters).toEqual({ type: "object", additionalProperties: true, description: "x".repeat(65_470) });
  });

  it("keeps a later server when an earlier map would exceed the turn budget", async () => {
    const instance = await make(name);
    script = [() => textReply("ok")];
    await run(instance, { threadId: threadId(), text: "hi", integrations: { custom: {
      early: mount(newLog(), { FAKE_TOOLS: "open", WRITER_URL: new URL("../mcp-listed.ts", import.meta.url).href }),
      late: mount(newLog(), { FAKE_TOOLS: "near-catalog" }),
    } } });
    expect(toolNames(bodies[0]!)).toEqual(["early_open", "late_t0", "late_t1", "late_t2", "late_t3"]);
    expect(bodies[0]!.tools[0].function.parameters).toEqual({ type: "object", additionalProperties: true });
    expect(Buffer.byteLength(JSON.stringify(bodies[0]!.tools))).toBe(262_137);
  });

  it("15. caps: 129 tools, an oversized schema or an oversized catalog drop that server whole, with a notice", async () => {
    const instance = await make(name);
    allowAll(instance);
    const log = newLog();
    script = [() => textReply("hi")];
    const { completed, events } = await run(instance, { threadId: threadId(), text: "hi", integrations: { custom: {
      fake: mount(log),
      many: mount(log, { FAKE_TOOLS: "many:129" }),
      schema: mount(log, { FAKE_TOOLS: "bigschema" }),
      catalog: mount(log, { FAKE_TOOLS: "bigcatalog" }),
    } } });
    expect(completed.ok).toBe(true);
    expect(toolNames(bodies[0]!)).toEqual(["fake_echo", "fake_noop", "fake_slow", "fake_secret", "fake_ask_user"]);
    const notices = errors(events);
    for (const server of ["many", "schema", "catalog"]) {
      expect(notices.filter((message) => message.startsWith(`The ${server} tools were left out of this turn`))).toHaveLength(1);
    }
  });
}

export function registerToolControls() {
  describe("grok: steer write failures (11b; the one wrapper with a transient retry, so a failed write is followed by another)", () => {
    it("a never-connected write unstages and re-parks in order; the renewed fence's throw is rejected and never resent", async () => {
      const instance = await make("grok");
      const thread = threadId();
      let fenceCalls = 0;
      script = [
        () => { throw connectError("ECONNREFUSED"); },
        () => textReply("answered"),
      ];
      // parked from the turn's own fence, which runs right before the first write's splice
      let renewed: Promise<unknown> | undefined;
      let kept: Promise<unknown> | undefined;
      const turn = await start(instance, { threadId: thread, text: "go", beforeSubmit: () => {
        if (renewed) return;
        renewed = instance.adapter.steer!(thread, "steer one", () => { if (++fenceCalls > 1) throw new Error("moved"); });
        kept = instance.adapter.steer!(thread, "steer two");
      } });
      const completed = await turn.done();
      expect(completed.ok).toBe(true);
      expect(fenceCalls).toBe(2);
      expect(await renewed).toBe("rejected");
      expect(await kept).toBe("delivered");
      expect(bodies).toHaveLength(2);
      const users = (body: Record<string, any>) => (body.messages as Array<Record<string, any>>).filter((message) => message.role === "user").map((message) => message.content as string);
      expect(users(bodies[0]!).slice(-2)).toEqual(["steer one", "steer two"]);
      expect(users(bodies[1]!).filter((text) => text.startsWith("steer"))).toEqual(["steer two"]);
    });

    it("an ambiguous write failure resolves uncertain and is confirmed once by the next answered request", async () => {
      const instance = await make("grok");
      const thread = threadId();
      script = [
        () => { throw connectError("ECONNRESET"); },
        () => textReply("answered"),
      ];
      let steer: Promise<unknown> | undefined;
      const turn = await start(instance, { threadId: thread, text: "go", beforeSubmit: () => {
        steer ??= instance.adapter.steer!(thread, "maybe sent", undefined, "ij-uncertain");
      } });
      const completed = await turn.done();
      expect(completed.ok).toBe(true);
      expect(await steer).toBe("uncertain");
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        expect((body.messages as Array<Record<string, any>>).filter((message) => message.content === "maybe sent")).toHaveLength(1);
      }
      expect(ofType(turn.events, "steer.confirmed")).toEqual([expect.objectContaining({ interjectionId: "ij-uncertain" })]);
    });
  });

  describe("openai-compat on a local endpoint: announcement nudges (s5.4)", () => {
    const LOCAL = "http://127.0.0.1:9/v1";

    it("nudges an announced action after tool progress", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      script = [
        () => callsReply([{ id: "n1", name: "fake_noop" }]),
        () => textReply("Let me check the logs:"),
        () => textReply("All checked."),
      ];
      const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(bodies).toHaveLength(3);
      expect((bodies[2]!.messages as Array<Record<string, any>>).at(-1)).toEqual({ role: "user", content: NUDGE_ANNOUNCED_ACTION });
    });

    it("nudges an announced action even after a long sequence of tool rounds", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      // distinct arguments each round: identical repeats now end the turn (U11 G12), and this witness is about the last step, not repeats
      fallback = ({ index }) => index < 63 ? callsReply([{ id: `l${index}`, name: "fake_noop", args: { step: index } }])
        : textReply(index === 63 ? "Let me check the logs:" : "The logs are ready.");
      const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(bodies).toHaveLength(65);
      expect((bodies[64]!.messages as Array<Record<string, unknown>>).at(-1)).toEqual({ role: "user", content: NUDGE_ANNOUNCED_ACTION });
      expect(answers(events).at(-1)).toBe("The logs are ready.");
    });
  });

  describe("openai-compat on a local endpoint: text tool calls and the loop stop (U11 G12)", () => {
    const LOCAL = "http://127.0.0.1:9/v1";
    const textCall = (name: string, args: unknown) => `<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;

    it("G12a a tool call written as text runs the mounted tool once, and the markup never reaches the answer", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      script = [() => textReply(`I will echo.\n${textCall("fake_echo", { text: "hi" })}`), () => textReply("Done.")];
      const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toEqual([{ name: "echo", arguments: { text: "hi" } }]);
      expect(answers(events).join("\n")).not.toContain("tool_call");
      // the markup streamed as deltas before it parsed: a reset must void that draft, after the markup and before the next round's text
      const order = events.map((event) => event.type === "content.delta" && String((event as Loose).delta).includes("<tool_call>") ? "markup"
        : event.type === "content.reset" && (event as Loose).streamKind === "assistant_text" ? "reset"
        : event.type === "item.completed" && (event as Loose).itemType === "assistant_text" ? `answer:${(event as Loose).text}` : "").filter(Boolean);
      expect(order).toEqual(["markup", "reset", "answer:I will echo.", "answer:Done."]);
      const second = bodies[1]!.messages as Array<Record<string, any>>;
      expect(second.some((message) => message.role === "tool")).toBe(true);
    });

    it("G12b a text call to a tool that is not mounted never runs and stays the answer", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      script = [() => textReply(textCall("rm_everything", {}))];
      const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toEqual([]);
      expect(bodies).toHaveLength(1);
      expect(answers(events).join("\n")).toContain("rm_everything");
    });

    it("G12c text calls are read only on a local endpoint: a hosted endpoint keeps the text as the answer", async () => {
      const instance = await make("openai-compat", "https://api.example.com/v1");
      allowAll(instance);
      const log = newLog();
      script = [() => textReply(textCall("fake_echo", { text: "hi" }))];
      const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toEqual([]);
      expect(answers(events).join("\n")).toContain("fake_echo");
    });

    it.each(["https://[2001:db8::1]/v1", "https://[2606:4700::1111]:8443/v1"])("G12c a public IPv6 literal %s is a hosted endpoint: its text call is the answer, never run", async (endpoint) => {
      const instance = await make("openai-compat", endpoint);
      allowAll(instance);
      const log = newLog();
      script = [() => textReply(textCall("fake_echo", { text: "hi" }))];
      const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toEqual([]);
      expect(answers(events).join("\n")).toContain("fake_echo");
    });

    it.each(["http://[::1]:11434/v1", "http://[fd12:3456::7]:11434/v1"])("G12c a local IPv6 literal %s keeps the local text-call path", async (endpoint) => {
      const instance = await make("openai-compat", endpoint);
      allowAll(instance);
      const log = newLog();
      script = [() => textReply(textCall("fake_echo", { text: "hi" })), () => textReply("Done.")];
      const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toHaveLength(1);
    });

    it("G12d the same call repeated three times in a row stops the turn with a plain error after two runs", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      fallback = () => textReply(textCall("fake_echo", { text: "again" }));
      const { completed, events } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(false);
      expect(ran(log)).toHaveLength(2);
      expect(events.some((event) => event.type === "runtime.error" && /same tool call/i.test(String((event as Loose).message)))).toBe(true);
    });

    it("G12e a structured call repeated three times in a row on a local endpoint stops the same way", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      fallback = ({ index }) => callsReply([{ id: `r${index}`, name: "fake_noop" }]);
      const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(false);
      expect(ran(log)).toHaveLength(2);
    });

    it("G12g a round of identical calls counts once: two rounds of two identical calls are not a loop", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      script = [() => callsReply([{ id: "b1", name: "fake_noop" }, { id: "b2", name: "fake_noop" }]), () => callsReply([{ id: "b3", name: "fake_noop" }, { id: "b4", name: "fake_noop" }]), () => textReply("Done.")];
      const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toHaveLength(4);
    });

    it("G12f different arguments are progress, not a loop", async () => {
      const instance = await make("openai-compat", LOCAL);
      allowAll(instance);
      const log = newLog();
      script = [1, 2, 3, 4].map((n) => () => textReply(textCall("fake_echo", { n }))).concat([() => textReply("Done.")]);
      const { completed } = await run(instance, { threadId: threadId(), text: "go", integrations: { custom: { fake: mount(log) } } });
      expect(completed.ok).toBe(true);
      expect(ran(log)).toHaveLength(4);
    });
  });

  describe.skipIf(process.platform === "win32")("shutdown with a turn in flight (rev 5, H2)", () => {
    // each shutdown here sets the process-wide Quit latch: the tests after this block are not a Quit
    afterEach(() => { resetServerQuitForTest(); });
    it("dispose inside the graceful shutdown escalates the POSIX group SIGTERM to SIGKILL before the deadline", async () => {
      // the real close budget, not a fixture's shortened one
      setEnv("MURAGE_PROVIDER_CLOSE_MS", undefined);
      const instance = await make("openai-compat");
      allowAll(instance);
      const log = newLog();
      const pids = join(dir, `pids-shutdown-${logCounter}.txt`);
      const thread = threadId();
      script = [() => callsReply([{ id: "slow_sd", name: "fake_slow" }])];
      const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: {
        fake: mount(log, { FAKE_MODE: "ignore-term", FAKE_GRANDCHILD: "group", FAKE_PIDS: pids }),
      } } });
      await turn.recorder.until((event) => event.type === "item.started");
      await waitFor(() => ran(log).length === 1 && readFileSync(pids, "utf8").split("\n").length === 2);
      const [root, grandchild] = readFileSync(pids, "utf8").split("\n").map(Number);
      for (const pid of [root!, grandchild!]) { strayPids.add(pid); expect(pidGone(pid)).toBe(false); }

      let gone: { root: boolean; grandchild: boolean } | undefined;
      let exitAt = 0;
      let startedAt = 0;
      const exited = new Promise<number>((resolve) => {
        const shutdown = createGracefulShutdown({
          cleanup: [() => instance.dispose()],
          exit: (code) => {
            exitAt = Date.now();
            gone = { root: pidGone(root!), grandchild: pidGone(grandchild!) };
            resolve(code);
          },
        });
        startedAt = Date.now();
        shutdown();
      });
      expect(await exited).toBe(0);
      console.log(`[shutdown] exit after ${exitAt - startedAt} ms`);
      // the stop went through the group SIGTERM (ignored by both) and its SIGKILL escalation, not an early exit
      expect(lines(log).some((line) => line.sigterm === root)).toBe(true);
      expect(lines(log).find((line) => "grandchildExit" in line)).toBeUndefined();
      expect(exitAt - startedAt).toBeGreaterThanOrEqual(3_000);
      expect(gone).toEqual({ root: true, grandchild: true });
      expect(exitAt - startedAt).toBeLessThan(SERVER_SHUTDOWN_TIMEOUT_MS);
    });

    it("H6: a descendant that left the process group (setsid) is found, ended, and confirmed gone before the shutdown exits", async () => {
      setEnv("MURAGE_PROVIDER_CLOSE_MS", undefined);
      const instance = await make("openai-compat");
      allowAll(instance);
      const log = newLog();
      const pids = join(dir, `pids-shutdown-escape-${logCounter}.txt`);
      const thread = threadId();
      script = [() => callsReply([{ id: "slow_esc", name: "fake_slow" }])];
      const turn = await start(instance, { threadId: thread, text: "go", integrations: { custom: {
        fake: mount(log, { FAKE_MODE: "ignore-term", FAKE_GRANDCHILD: "escape", FAKE_PIDS: pids }),
      } } });
      await turn.recorder.until((event) => event.type === "item.started");
      await waitFor(() => ran(log).length === 1 && readFileSync(pids, "utf8").split("\n").length === 2);
      const [root, escaped] = readFileSync(pids, "utf8").split("\n").map(Number);
      for (const pid of [root!, escaped!]) { strayPids.add(pid); expect(pidGone(pid)).toBe(false); }

      let disposed: unknown = "pending";
      let gone: { root: boolean; escaped: boolean } | undefined;
      let exitAt = 0;
      let startedAt = 0;
      const exited = new Promise<number>((resolve) => {
        const shutdown = createGracefulShutdown({
          cleanup: [() => instance.dispose().then(() => { disposed = "confirmed"; }, (error: unknown) => { disposed = error; })],
          exit: (code) => {
            exitAt = Date.now();
            gone = { root: pidGone(root!), escaped: pidGone(escaped!) };
            resolve(code);
          },
        });
        startedAt = Date.now();
        shutdown();
      });
      expect(await exited).toBe(0);
      console.log(`[shutdown-escape] exit after ${exitAt - startedAt} ms`);
      // the group kill alone never reaches it: it was ended by its own SIGTERM, then SIGKILL, and the dispose confirmed it
      expect(disposed).toBe("confirmed");
      expect(exitAt - startedAt).toBeGreaterThanOrEqual(3_000);
      expect(gone).toEqual({ root: true, escaped: true });
      expect(exitAt - startedAt).toBeLessThan(SERVER_SHUTDOWN_TIMEOUT_MS);
    });
  });

  // 1.0.10 copy lane: the app used to call local models on openai-compat "chat only (no tools)". They get the mounted tools
  // like any other model; this turn pins that for a Local models server row (the loopback Ollama probe), keyless.
  describe("openai-compat: a Local models server receives the mounted tools", () => {
    it("sends the mounted tool catalog to the local server's chat endpoint", async () => {
      setEnv("MURAGE_PROBE_LOCAL_INJECT", "1");
      const stub = globalThis.fetch;
      const chatUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === "http://127.0.0.1:11434/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "companion:latest" }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.endsWith("/chat/completions")) chatUrls.push(url);
        return stub(input, init);
      }) as typeof fetch;
      const instance = await make("openai-compat");
      await waitFor(() => instance.models.options.some((option) => option.id === "ollama::companion:latest"));
      const log = newLog();
      script = [() => textReply("hello from the local model")];
      const { completed, events } = await run(instance, {
        threadId: threadId(), text: "hi", model: "ollama::companion:latest", integrations: { custom: { fake: mount(log) } },
      });
      expect(completed.ok).toBe(true);
      expect(chatUrls).toEqual(["http://127.0.0.1:11434/v1/chat/completions"]);
      expect(bodies[0]!.model).toBe("companion:latest");
      expect(toolNames(bodies[0]!)).toEqual(["fake_echo", "fake_noop", "fake_slow", "fake_secret", "fake_ask_user"]);
      expect(answers(events)).toEqual(["hello from the local model"]);
    });
  });
}

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
