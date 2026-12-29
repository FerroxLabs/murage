// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Who stopped a step, as each driver tells it on the step's own end (contracts.ts item.completed `refused`, server/step-facts.ts stepEnd): a call
// Murage's own gate refused says "murage", one the engine only calls declined says "unknown", and a call that ran and failed says neither. An
// ask also names the step it is about, so the owner's answer reaches that step's row. Beside that a step's end says what kind of look
// at files it was, never what it named or printed. Fake engines only; no command is ever run.
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StepRows } from "../step-rows.ts";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { admittedFixtureInstance, bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { createCursorAgentDriver } from "./acp/cursor.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { resetIsolationCache } from "./isolation-cache.ts";
import { boundedEventCharge } from "../harness/event-charge.ts";
import { museToolOutput } from "./muse-code.ts";
import { piGateAsk } from "./pi.ts";
import { piGateMessage } from "./pi-permission-gate.ts";

useOutsideStoreFixture();
const fake = (name: string) => { const path = fileURLToPath(new URL(`../testing/${name}`, import.meta.url)); chmodSync(path, 0o755); return path; };
let instance: ProviderInstance | undefined, recorder: EventRecorder | undefined, home: string;
beforeEach(() => { ensureDirs(); home = mkdtempSync(join(tmpdir(), "murage-step-refused-")); });
afterEach(async () => {
  recorder?.stop();
  await instance?.dispose();
  instance = undefined;
  vi.unstubAllEnvs();
  await removeTempDir(home);
});

type Ended = RuntimeEvent & { ok: boolean; refused?: string; /** it did not run: the row then never reads as a failure */ denied?: true };
/** The engine's own steps that ended; Murage's own notes (origin "murage") are no steps. */
const steps = () => {
  const own = new Set(recorder!.events.filter((e) => e.type === "item.started" && (e as { origin?: string }).origin === "murage").map((e) => e.itemId));
  return recorder!.events.filter((e): e is Ended => e.type === "item.completed" && (e as { itemType?: string }).itemType === "tool" && !own.has(e.itemId));
};
const run = async (turn: Partial<SendTurnInput>, onAsk?: (requestId: string) => void) => {
  recorder = recordEvents(instance!.adapter);
  const off = instance!.adapter.onEvent((event) => { if (event.type === "request.opened") onAsk?.(event.requestId!); });
  await instance!.adapter.sendTurn({ threadId: "t", cwd: fixtureBotFolder(), text: "go", ...turn } as SendTurnInput);
  await recorder.until((e) => e.type === "turn.completed", 45_000);
  off();
};

it.each(["execute", "edit"])("ACP: a %s call Murage refused at Ask, with no card, ends as Murage's no; the same call allowed does not", async (kind) => {
  vi.stubEnv("FAKE_ACP_SESSION_MODES", JSON.stringify({ currentModeId: "agent", availableModes: [{ id: "agent" }, { id: "plan" }, { id: "ask" }] }));
  vi.stubEnv("FAKE_ACP_MODE", "fuigo-script");
  const call = kind === "edit" ? { toolCallId: "c1", kind, title: "Write notes.txt", rawInput: { file_path: "notes.txt" } }
    : { toolCallId: "c1", kind, title: "Run it", rawInput: { command: "echo PROBE" } };
  vi.stubEnv("FAKE_ACP_SCRIPT", JSON.stringify([
    { at: 0, update: { sessionUpdate: "tool_call", ...call } },
    { at: 30, request: { id: 9400, method: "session/request_permission", params: { toolCall: call, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } },
    { after: 9400, at: 10, update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "failed", content: [] } },
    { after: 9400, at: 40, result: { stopReason: "end_turn" } },
  ]));
  instance = await createCursorAgentDriver().create({ instanceId: "c", displayName: "Cursor", environment: {}, enabled: true, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false } });
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([[false, "murage", true]]);
  recorder!.stop();
  await run({ threadId: "t2", routeAsks: true }, (id) => { void instance!.adapter.respondToRequest("t2", id, { behavior: "allow" }); });
  expect(steps().map((e) => [e.refused, e.denied])).toEqual([[undefined, undefined]]);
}, 60_000);

it("ACP: a failed change at Ask without a decision is uncertain; at another level it failed", async () => {
  vi.stubEnv("FAKE_ACP_SESSION_MODES", JSON.stringify({ currentModeId: "agent", availableModes: [{ id: "agent" }, { id: "plan" }, { id: "ask" }] }));
  vi.stubEnv("FAKE_ACP_MODE", "refused-edit");
  instance = await createCursorAgentDriver().create({ instanceId: "c", displayName: "Cursor", environment: {}, enabled: true, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false } });
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([[false, "unknown", undefined]]);
  recorder!.stop();
  await run({ threadId: "t2", routeAsks: true });
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([[false, undefined, undefined]]);
}, 60_000);

it("Claude: a call its own rules refused does not say it failed, and a failed one does", async () => {
  const texts = ["Permission to use Read with command x has been denied.", "Claude requested permissions to write to /c/a.md, but you haven't granted it yet.",
    "<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>", "ls in '/c' was blocked. For security, Claude Code may only list files in the allowed working directories for this session: '/w'.",
    "File does not exist.", "cat: a.md: Permission denied"];
  vi.stubEnv("FAKE_CLAUDE_SCRIPT", JSON.stringify([[...texts.map((error) => ["call", JSON.stringify({ name: "Read", input: { file_path: "/c/a.md" }, error })]), ["text", "Done."]]]));
  instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Claude", environment: {}, enabled: true, config: { cli: fake("fake-claude-cli.ts"), permissionMode: "acceptEdits" } }));
  await run({});
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([...Array.from({ length: 4 }, () => [false, "unknown", undefined]), [false, undefined, undefined], [false, undefined, undefined]]);
}, 60_000);

it("Antigravity: the Ask stop's refusal is Murage's no, the engine's own refusal is not", async () => {
  const create = (env: Record<string, string>) => AntigravityDriver.create({ instanceId: "a", displayName: undefined, environment: { HOME: home, FAKE_AGY_DENIED_COMMAND: "1", ...env }, enabled: true, config: { cli: fake("fake-agy-cli.ts"), fullAuto: false } });
  instance = await create({ FAKE_AGY_RUN_HOOKS: "1" });
  bindFixtureAdapter(instance.adapter);
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([[false, "murage", true]]);
  recorder!.stop();
  await instance.dispose();
  instance = await create({});
  await run({ routeAsks: true });
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([[false, undefined, undefined]]);
  // a read the Ask stop lets run: its own words are no proof that Murage stopped it
  recorder!.stop();
  await instance.dispose();
  instance = await create({ FAKE_AGY_DENIED_COMMAND: "", FAKE_AGY_TOOL: "view_file", FAKE_AGY_TOOL_ERROR: "the log says: tool call denied by pre-tool hook" });
  await run({ routeAsks: true, askLevel: true } as Partial<SendTurnInput>);
  expect(steps().map((e) => [e.ok, e.refused, e.denied])).toEqual([[false, "unknown", undefined]]);
}, 60_000);

it("Codex: a declined call does not say it failed, and a failed one does", async () => {
  const item = { type: "commandExecution", command: "x", commandActions: [{ type: "unknown", command: "x" }] };
  vi.stubEnv("FAKE_CODEX_TOOLS", JSON.stringify([
    { kind: "item", id: "i1", item: { type: "fileChange", changes: [] }, end: { status: "declined" } },
    { kind: "item", id: "i2", item: { type: "fileChange", changes: [] }, end: { status: "failed" } },
    { kind: "item", id: "i3", item, end: { status: "completed", exitCode: 0 } },
  ]));
  instance = await CodexDriver.create({ instanceId: "x", displayName: "Codex", environment: {}, enabled: true, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: true } });
  await run({});
  expect(steps().map((e) => [e.itemId, e.ok, e.refused, e.denied])).toEqual([["i1", false, "unknown", true], ["i2", false, undefined, undefined], ["i3", true, undefined, undefined]]);
}, 60_000);

it("Codex: a call its own check was told \"no\" for ends as Murage's no, though Codex reports it only as declined", async () => {
  resetIsolationCache();
  vi.stubEnv("FAKE_CODEX_VERSION", "codex-cli 0.150.0");
  vi.stubEnv("FAKE_CODEX_TOOLS", JSON.stringify([{ kind: "shell", id: "h1", command: "rm -rf build", cwd: home }]));
  instance = await CodexDriver.create({ instanceId: "x", displayName: "Codex", environment: { CODEX_HOME: home }, enabled: true, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: false } });
  await run({ cwd: home, routeAsks: true, integrations: {}, releaseBinding: null } as unknown as Partial<SendTurnInput>, (id) => { void instance!.adapter.respondToRequest("t", id, { behavior: "deny" }); });
  expect(steps().map((e) => [e.itemId, e.ok, e.refused, e.denied])).toEqual([["h1", false, "murage", true]]);
}, 60_000);

it("Claude: a command the wipe check stopped names its step on the ask and ends as Murage's no", async () => {
  vi.stubEnv("FAKE_CLAUDE_SDK_ACCEPT_EDITS", "1");
  vi.stubEnv("FAKE_CLAUDE_PERM_INPUT", JSON.stringify({ command: "rm -rf /" }));
  instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Claude", environment: {}, enabled: true, config: { cli: fake("fake-claude-cli.ts"), permissionMode: "acceptEdits" } }));
  await run({ text: "__fixture_permission_tool__", noLimits: true, stopLine: true, routeAsks: true } as Partial<SendTurnInput>, (id) => { void instance!.adapter.respondToRequest("t", id, { behavior: "deny" }); });
  // the engine's own call: on a slow start Murage's line about waiting for tools comes before it
  const started = recorder!.events.find((e) => e.type === "item.started" && (e as { itemType?: string }).itemType === "tool" && (e as { origin?: string }).origin === "engine")!;
  expect(recorder!.events.filter((e) => e.type === "request.opened").map((e) => e.itemId)).toEqual([started.itemId]);
  expect(steps().map((e) => [e.itemId, e.refused, e.denied])).toEqual([[started.itemId, "murage", true]]);
}, 60_000);

it("Pi: the gate's ask names the step it is about, and an ask without one still reads", () => {
  expect(piGateAsk(piGateMessage("bash", { command: "ls" }, undefined, undefined, undefined, "call-7")).itemId).toBe("call-7");
  expect(piGateAsk(piGateMessage("bash", { command: "ls" }))).not.toHaveProperty("itemId");
});

it("Muse: only a call it says failed is one that failed", () => {
  const item = { itemId: "m", kind: "toolCall" } as never as Parameters<typeof museToolOutput>[0];
  expect(museToolOutput({ ...item, status: "failed" })).not.toHaveProperty("refused");
  expect(museToolOutput({ ...item, status: "completed" })).not.toHaveProperty("refused");
  expect(museToolOutput({ ...item, status: "declined" })).toMatchObject({ ok: false, refused: "unknown" });
});

it("Codex: neither what a command read nor what it printed goes along, only that it was a read; one of more than 1 MiB leaves the event small enough to keep the name of its engine", async () => {
  resetIsolationCache();
  const shell = { type: "commandExecution", command: "x", commandActions: [{ type: "read", command: "x", name: "a.md", path: "/c/larkspur/a.md" }] };
  vi.stubEnv("FAKE_CODEX_TOOLS", JSON.stringify([{ kind: "item", id: "small", item: shell, end: { status: "completed", exitCode: 0, aggregatedOutput: "a larkspur plan" } },
    { kind: "item", id: "big", item: shell, end: { status: "completed", exitCode: 0, aggregatedOutputRepeat: ["a larkspur line\n", 100_000] } }]));
  instance = await CodexDriver.create({ instanceId: "x", displayName: "Codex", environment: {}, enabled: true, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: true } });
  await run({});
  expect(steps().map((e) => (e as { stepKind?: string }).stepKind)).toEqual(["read", "read"]);
  expect(JSON.stringify(recorder!.events)).not.toContain("larkspur");
  expect(boundedEventCharge(steps()[1]).oversize).toBe(false);
}, 60_000);

it("ACP: a step's end says no more than its result, its kind and who stopped it: not the file it was about, not the text beside the result", async () => {
  vi.stubEnv("FAKE_ACP_MODE", "fuigo-script");
  const content = [{ type: "content", content: { type: "text", text: "a larkspur plan" } }];
  vi.stubEnv("FAKE_ACP_SCRIPT", JSON.stringify([
    ...["read", "search"].flatMap((kind, i) => [{ at: 20 * i, update: { sessionUpdate: "tool_call", toolCallId: `c${i}`, kind, title: "Look at it", locations: [{ path: "/c/larkspur/a.md" }] } }, { at: 20 * i + 10, update: { sessionUpdate: "tool_call_update", toolCallId: `c${i}`, status: "completed", rawOutput: { ok: true }, content } }]),
    { at: 200, result: { stopReason: "end_turn" } }]));
  instance = await createCursorAgentDriver().create({ instanceId: "c", displayName: "Cursor", environment: {}, enabled: true, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false } });
  await run({ routeAsks: true });
  expect(steps().map((e) => [e.itemId, (e as { stepKind?: string }).stepKind])).toEqual([["c0", undefined], ["c1", "search"]]);
  expect(JSON.stringify(steps())).not.toContain("larkspur");
}, 60_000);

it("DAYFIX7b an engine rule names the reason without showing command output", async () => {
  const errors = [
    "ls in '/private' was blocked. For security, Claude Code may only list files in the allowed working directories for this session: '/work'.",
    "<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>",
    "This command requires approval. Do not retry.",
    "Exit code 126\nMurage could not confirm the folder this command starts in, so it did not run it; the next try is checked the slow way",
    "cat: private: Permission denied",
  ];
  vi.stubEnv("FAKE_CLAUDE_SCRIPT", JSON.stringify([[...errors.map(error => ["call", JSON.stringify({ name: "Bash", input: { command: "ls" }, error })]), ["text", "Done."]]]));
  instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Claude", environment: {}, enabled: true, config: { cli: fake("fake-claude-cli.ts"), permissionMode: "acceptEdits" } }));
  await run({});
  const rows = new StepRows();
  const ended = [];
  for (const event of recorder!.events) {
    if (event.type === "item.started" && event.itemType === "tool") rows.started(event);
    if (event.type === "item.completed" && event.itemType === "tool" && steps().includes(event)) ended.push([rows.completed(event).ended, event.detail]);
  }
  expect(ended).toEqual([
    ["blocked", "Claude Code only allows this step in its working folders."],
    ["blocked", "Claude Code needs permission for this step."],
    ["blocked", "Claude Code needs permission for this step."],
    ["blocked", "Murage could not check the command’s starting folder."],
    ["failed", undefined],
  ]);
});
