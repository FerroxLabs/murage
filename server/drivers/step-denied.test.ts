// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "This step was refused before it ran" is a fact the driver states on the step's own end (contracts.ts item.completed `denied`), at the place
// that knows it. A call that ran and failed never says it, whatever its words are. Fake engines only; no command is ever run.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { createOpenAIChatRuntime } from "../testing/bound-openai-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { admittedFixtureInstance, bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { StepRows } from "../step-rows.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { createCursorAgentDriver } from "./acp/cursor.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { resetIsolationCache } from "./isolation-cache.ts";
import { PiDriver } from "./pi.ts";

useOutsideStoreFixture();
const fake = (name: string) => { const path = fileURLToPath(new URL(`../testing/${name}`, import.meta.url)); chmodSync(path, 0o755); return path; };
let instance: ProviderInstance | undefined, recorder: EventRecorder | undefined, home: string;
beforeEach(() => { ensureDirs(); home = mkdtempSync(join(tmpdir(), "murage-step-denied-")); });
afterEach(async () => {
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await removeTempDir(home);
});

type Ended = RuntimeEvent & { ok: boolean; denied?: true; detail?: string };
/** The engine's own steps that ended; Murage's own notes (origin "murage") are no steps. */
const steps = () => {
  const own = new Set(recorder!.events.filter((e) => e.type === "item.started" && (e as { origin?: string }).origin === "murage").map((e) => e.itemId));
  return recorder!.events.filter((e): e is Ended => e.type === "item.completed" && (e as { itemType?: string }).itemType === "tool" && !own.has(e.itemId));
};
const ends = () => steps().map((e) => [e.ok, e.denied]);
/** How the rows of these steps say they ended, from the same events the server's fold gets. */
const rowEnds = () => {
  const rows = new StepRows(), own = new Set(steps());
  return recorder!.events.flatMap((e) => {
    if (e.type === "item.started" && e.itemType === "tool") rows.started(e);
    else if (e.type === "request.opened") rows.askOpened(e);
    else if (e.type === "request.resolved") rows.askResolved(e, true);
    return own.has(e as Ended) ? [rows.completed(e as Parameters<StepRows["completed"]>[0]).ended] : [];
  });
};
const run = async (turn: Partial<SendTurnInput>, answer?: "allow" | "deny") => {
  recorder?.stop();
  recorder = recordEvents(instance!.adapter);
  const threadId = turn.threadId ?? "t";
  const off = instance!.adapter.onEvent((event) => { if (event.type === "request.opened" && answer) void instance!.adapter.respondToRequest(threadId, event.requestId!, { behavior: answer }); });
  await instance!.adapter.sendTurn({ threadId, cwd: fixtureBotFolder(), text: "go", ...turn } as SendTurnInput);
  await recorder.until((e) => e.type === "turn.completed", 45_000);
  off();
};

it("ACP: a call answered no, by the owner or with no card at Ask, did not run; the same call allowed that failed did", async () => {
  vi.stubEnv("FAKE_ACP_SESSION_MODES", JSON.stringify({ currentModeId: "agent", availableModes: [{ id: "agent" }, { id: "plan" }, { id: "ask" }] }));
  vi.stubEnv("FAKE_ACP_MODE", "fuigo-script");
  const call = { toolCallId: "c1", kind: "execute", title: "Run it", rawInput: { command: "echo PROBE" } };
  vi.stubEnv("FAKE_ACP_SCRIPT", JSON.stringify([
    { at: 0, update: { sessionUpdate: "tool_call", ...call } },
    { at: 30, request: { id: 9400, method: "session/request_permission", params: { toolCall: call, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } },
    { after: 9400, at: 10, update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", content: [] } },
    { after: 9400, at: 40, result: { stopReason: "end_turn" } },
  ]));
  instance = await createCursorAgentDriver().create({ instanceId: "c", displayName: "Cursor", environment: {}, enabled: true, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false } });
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect(ends()).toEqual([[false, true]]);
  await run({ threadId: "t2", routeAsks: true }, "deny");
  expect(ends()).toEqual([[false, true]]);
  await run({ threadId: "t3", routeAsks: true }, "allow");
  expect(ends()).toEqual([[false, undefined]]);
}, 60_000);

it.each<{ name: string; env: Record<string, string> }>([
  { name: "a write with a generic error", env: { FAKE_AGY_TOOL_ERROR: "write failed" } },
  { name: "a write reporting hook words", env: { FAKE_AGY_TOOL_ERROR: "tool call denied by pre-tool hook" } },
  { name: "a write refused by the standalone hook", env: { FAKE_AGY_RUN_HOOKS: "1" } },
])("Antigravity: $name without a relay is unfinished", async ({ env }) => {
  instance = await AntigravityDriver.create({ instanceId: "a", displayName: undefined, environment: { HOME: home, FAKE_AGY_TOOL: "write_to_file", ...env }, enabled: true, config: { cli: fake("fake-agy-cli.ts"), fullAuto: false } });
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect([ends(), rowEnds()]).toEqual([[[false, undefined]], ["unfinished"]]);
}, 60_000);

it("Antigravity: the Ask stop's refusal is stored, the engine's own refusal is not claimed", async () => {
  const create = (env: Record<string, string>) => AntigravityDriver.create({ instanceId: "a", displayName: undefined, environment: { HOME: home, FAKE_AGY_DENIED_COMMAND: "1", ...env }, enabled: true, config: { cli: fake("fake-agy-cli.ts"), fullAuto: false } });
  instance = await create({ FAKE_AGY_RUN_HOOKS: "1" });
  bindFixtureAdapter(instance.adapter);
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect(ends()).toEqual([[false, true]]);
  recorder!.stop();
  await instance.dispose();
  instance = await create({});
  await run({ routeAsks: true });
  expect(ends()).toEqual([[false, undefined]]);
}, 60_000);

it("Codex: a declined call did not run, a failed one did", async () => {
  vi.stubEnv("FAKE_CODEX_TOOLS", JSON.stringify([
    { kind: "item", id: "i1", item: { type: "fileChange", changes: [] }, end: { status: "declined" } },
    { kind: "item", id: "i2", item: { type: "fileChange", changes: [] }, end: { status: "failed" } },
    { kind: "item", id: "i3", item: { type: "commandExecution", command: "x", commandActions: [{ type: "unknown", command: "x" }] }, end: { status: "completed", exitCode: 0 } },
  ]));
  instance = await CodexDriver.create({ instanceId: "x", displayName: "Codex", environment: {}, enabled: true, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: true } });
  await run({});
  expect(steps().map((e) => [e.itemId, e.ok, e.denied])).toEqual([["i1", false, true], ["i2", false, undefined], ["i3", true, undefined]]);
}, 60_000);

it("Codex: a call its own check was told no for did not run", async () => {
  resetIsolationCache();
  vi.stubEnv("FAKE_CODEX_VERSION", "codex-cli 0.150.0");
  vi.stubEnv("FAKE_CODEX_TOOLS", JSON.stringify([{ kind: "shell", id: "h1", command: "rm -rf build", cwd: home }]));
  instance = await CodexDriver.create({ instanceId: "x", displayName: "Codex", environment: { CODEX_HOME: home }, enabled: true, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: false } });
  await run({ cwd: home, routeAsks: true, integrations: {}, releaseBinding: null } as unknown as Partial<SendTurnInput>, "deny");
  expect(steps().map((e) => [e.itemId, e.ok, e.denied])).toEqual([["h1", false, true]]);
}, 60_000);

it.each(["the wipe check", "the permission prompt"])("Claude: a command %s was told no for did not run", async (way) => {
  if (way === "the wipe check") vi.stubEnv("FAKE_CLAUDE_SDK_ACCEPT_EDITS", "1");
  vi.stubEnv("FAKE_CLAUDE_PERM_INPUT", JSON.stringify({ command: "rm -rf /" }));
  instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Claude", environment: {}, enabled: true, config: { cli: fake("fake-claude-cli.ts"), permissionMode: way === "the wipe check" ? "acceptEdits" : "default" } }));
  await run({ text: "__fixture_permission_tool__", stopLine: true, routeAsks: true, ...(way === "the wipe check" ? { noLimits: true } : {}) } as Partial<SendTurnInput>, "deny");
  expect(recorder!.events.filter((e) => e.type === "request.opened")).toHaveLength(1);
  expect(ends()).toEqual([[false, true]]);
}, 60_000);

it("Claude: no words of a result say that a call did not run", async () => {
  const texts = ["The user doesn't want to proceed with this tool use. The tool use was rejected", "Permission to use Read has been denied.", "Access denied by the owner", "cat: a.md: Permission denied"];
  vi.stubEnv("FAKE_CLAUDE_SCRIPT", JSON.stringify([[...texts.map((error) => ["call", JSON.stringify({ name: "Read", input: { file_path: "/c/a.md" }, error })]), ["text", "Done."]]]));
  instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Claude", environment: {}, enabled: true, config: { cli: fake("fake-claude-cli.ts"), permissionMode: "acceptEdits" } }));
  await run({});
  expect(ends()).toEqual(texts.map(() => [false, undefined]));
}, 60_000);

it("Pi: a call its gate was told no for did not run; one that was allowed and failed did", async () => {
  const create = async (env: Record<string, string>) => {
    const made = await PiDriver.create({ instanceId: "pi", displayName: "Pi", environment: { FAKE_PI_MODE: "gate", FAKE_PI_GATE_CALL: JSON.stringify({ tool: "bash", input: { command: "ls" }, call: "g1" }), ...env }, enabled: true, config: { cli: fake("fake-pi-cli.ts"), fullAuto: false } });
    bindFixtureAdapter(made.adapter);
    return made;
  };
  instance = await create({});
  await run({ routeAsks: true }, "deny");
  expect(steps().filter((e) => e.itemId === "g1").map((e) => [e.ok, e.denied])).toEqual([[false, true]]);
  recorder!.stop();
  await instance.dispose();
  instance = await create({ FAKE_PI_GATE_CALL_FAILS: "1" });
  await run({ routeAsks: true }, "allow");
  expect(steps().filter((e) => e.itemId === "g1").map((e) => [e.ok, e.denied])).toEqual([[false, undefined]]);
}, 60_000);

const MCP = String.raw`
import { createInterface } from "node:readline"; import { appendFileSync } from "node:fs";
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line);
  if (m.method === "initialize") send(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "sync", inputSchema: { type: "object", properties: {} } }] });
  else if (m.method === "tools/call") { appendFileSync(process.env.CALLS, "x"); send(m.id, { isError: true, content: [{ type: "text", text: "Access denied by the owner" }] }); }
});`;
it("chat models: an allowed call held back after its step began did not run; one that ran and came back with an error keeps its words", async () => {
  const cli = join(home, "mcp.mjs"), calls = join(home, "calls"), cwd = join(home, "bot");
  writeFileSync(cli, MCP); writeFileSync(calls, ""); mkdirSync(cwd);
  let round = 0;
  const frame = (delta: unknown, finish_reason: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  vi.stubGlobal("fetch", async () => ++round % 2 ? frame({ tool_calls: [{ index: 0, id: `k${round}`, type: "function", function: { name: "fixture_sync", arguments: "{}" } }] }, "tool_calls") : frame({ content: "done" }, "stop"));
  instance = createOpenAIChatRuntime({ input: { instanceId: "p", displayName: "Fixture", enabled: true, environment: {}, config: {} }, driverKind: "fixture-chat", apiKey: "fixture-only", apiUrl: "https://fixture.invalid/v1", models: () => ({ default: "fixture", options: [{ id: "fixture", label: "Fixture" }] }), requestBody: (model, messages, stream) => ({ model, messages, stream }), httpErrorLabel: "Fixture", missingKeyError: "fixture", unavailableReason: "fixture", nativeLog: { source: "fixture.chat", outgoing: (_turn, messages, model) => ({ model, messages }), incoming: ({ text }) => ({ text }) }, timeoutMs: 10_000 });
  const integrations = { custom: { fixture: { command: process.execPath, args: [cli], env: { CALLS: calls } } } };
  // no release is given for this call, so it asks again after its step began, and that ask gets a no
  let again: ReturnType<typeof setInterval> | undefined;
  const off = instance.adapter.onEvent((event) => {
    if (event.type !== "item.started") return;
    const requestId = recorder!.events.find((e) => e.type === "request.opened")!.requestId!;
    again ??= setInterval(() => { void instance!.adapter.respondToRequest("t", requestId, { behavior: "deny" }); }, 20);
  });
  try { await run({ cwd, integrations, noLimits: true } as unknown as Partial<SendTurnInput>, "allow"); }
  finally { clearInterval(again); off(); }
  expect(readFileSync(calls, "utf8")).toBe("");
  expect(ends()).toEqual([[false, true]]);
  expect(rowEnds()).toEqual([undefined]);
  await run({ threadId: "t2", cwd, integrations } as unknown as Partial<SendTurnInput>, "allow");
  expect(readFileSync(calls, "utf8")).toBe("x");
  expect(steps().map((e) => [e.ok, e.denied, e.detail])).toEqual([[false, undefined, "Access denied by the owner"]]);
  expect(rowEnds()).toEqual(["failed"]);
}, 60_000);
