// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Approve all shows what each request asks for and leaves out a request it says was cut (server/approve-all.ts). So every
// driver either hands over the whole text or marks the cut: two different actions never look the same with nothing said.
// Each request here comes out of the real driver, asked by its fake engine; no command is ever run.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalIsCut, cardDetail } from "../approval-text.ts";
import { ensureDirs } from "../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../contracts.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { createOpenAIChatRuntime } from "../testing/bound-openai-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { admittedFixtureInstance, bindFixtureAdapter } from "../testing/mcp-admission-fixture.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { createCursorAgentDriver } from "./acp/cursor.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
import { resetIsolationCache } from "./isolation-cache.ts";
import { MuseCodeDriver } from "./muse-code.ts";
import { PiDriver } from "./pi.ts";

useOutsideStoreFixture();
const fake = (name: string) => { const path = fileURLToPath(new URL(`../testing/${name}`, import.meta.url)); chmodSync(path, 0o755); return path; };
let instance: ProviderInstance | undefined, recorder: EventRecorder | undefined, home: string;
beforeEach(() => { ensureDirs(); home = mkdtempSync(join(tmpdir(), "murage-exact-")); });
const close = async () => { recorder?.stop(); recorder = undefined; await instance?.dispose(); instance = undefined; vi.unstubAllEnvs(); vi.unstubAllGlobals(); };
afterEach(async () => { await close(); await removeTempDir(home); });

type Opened = Extract<RuntimeEvent, { type: "request.opened" }>;
/** The one request a turn on this instance raises, answered no. */
const asked = async (turn: Partial<SendTurnInput> = {}): Promise<Opened> => {
  recorder = recordEvents(instance!.adapter);
  const off = instance!.adapter.onEvent((event) => { if (event.type === "request.opened") void instance!.adapter.respondToRequest("t", event.requestId!, { behavior: "deny" }); });
  await instance!.adapter.sendTurn({ threadId: "t", cwd: fixtureBotFolder(), text: "go", routeAsks: true, ...turn } as SendTurnInput);
  await recorder.until((e) => e.type === "turn.completed", 45_000);
  off();
  const opened = recorder.events.filter((e): e is Opened => e.type === "request.opened");
  expect(opened).toHaveLength(1);
  await close();
  return opened[0]!;
};
/** What the approval's line reads, and whether the card says it was cut (server/index.ts decisionEngineView and inputCut). */
const shown = (event: Opened) => ({ text: cardDetail(event), cut: approvalIsCut(event.toolInput, event.summary) || event.toolInputTruncated === true });

const antigravity = async (name: string, args: Record<string, unknown>) => {
  instance = await AntigravityDriver.create({ instanceId: "a", displayName: undefined, enabled: true, config: { cli: fake("fake-agy-cli.ts"), fullAuto: true },
    environment: { HOME: home, FAKE_AGY_RUN_HOOKS: "1", FAKE_AGY_TOOL_CALLS: JSON.stringify([{ name, args }]) } });
  return asked();
};
const muse = async (approval: Record<string, unknown>, more: Record<string, string> = {}) => {
  instance = await MuseCodeDriver.create({ instanceId: "museCode", displayName: "Muse Code", enabled: true, config: MuseCodeDriver.decodeConfig({ cli: fake("fake-muse-cli.ts") }),
    environment: { FAKE_MUSE_LOG: join(home, "log.jsonl"), FAKE_MUSE_TURN: "approval", FAKE_MUSE_SUBJECT: JSON.stringify(approval), ...more } });
  return asked();
};
const pi = async (call: Record<string, unknown>) => {
  instance = await PiDriver.create({ instanceId: "pi", displayName: "Pi", environment: { FAKE_PI_MODE: "gate", FAKE_PI_GATE_CALL: JSON.stringify({ ...call, call: "g1" }) }, enabled: true, config: { cli: fake("fake-pi-cli.ts"), fullAuto: false } });
  bindFixtureAdapter(instance.adapter);
  return asked();
};
const shells: Record<string, (command: string) => Promise<Opened>> = {
  Antigravity: (command) => antigravity("run_command", { CommandLine: command }),
  Muse: (command) => muse({ kind: "shell", command }),
  Pi: (command) => pi({ tool: "bash", input: { command } }),
  Claude: async (command) => {
    vi.stubEnv("FAKE_CLAUDE_PERM_INPUT", JSON.stringify({ command }));
    instance = await admittedFixtureInstance(ClaudeDriver.create({ instanceId: "p", displayName: "Claude", environment: {}, enabled: true, config: { cli: fake("fake-claude-cli.ts"), permissionMode: "default" } }));
    return asked({ text: "__fixture_permission_tool__", stopLine: true });
  },
  Codex: async (command) => {
    resetIsolationCache();
    vi.stubEnv("FAKE_CODEX_VERSION", "codex-cli 0.150.0");
    vi.stubEnv("FAKE_CODEX_TOOLS", JSON.stringify([{ kind: "shell", id: "h1", command, cwd: home }]));
    instance = await CodexDriver.create({ instanceId: "x", displayName: "Codex", environment: { CODEX_HOME: home }, enabled: true, config: { cli: fake("fake-codex-app-server.ts"), fullAuto: false } });
    return asked({ cwd: home, integrations: {}, releaseBinding: null } as unknown as Partial<SendTurnInput>);
  },
  "ACP engines": async (command) => {
    vi.stubEnv("FAKE_ACP_MODE", "fuigo-script");
    const call = { toolCallId: "c1", kind: "execute", title: "Run it", rawInput: { command } };
    vi.stubEnv("FAKE_ACP_SCRIPT", JSON.stringify([
      { at: 0, update: { sessionUpdate: "tool_call", ...call } },
      { at: 30, request: { id: 9400, method: "session/request_permission", params: { toolCall: call, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } },
      { after: 9400, at: 40, result: { stopReason: "end_turn" } },
    ]));
    instance = await createCursorAgentDriver().create({ instanceId: "c", displayName: "Cursor", environment: {}, enabled: true, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false } });
    return asked();
  },
};

const words = (length: number) => `echo ${"word ".repeat(Math.ceil(length / 5))}`;
const pairs: Array<[string, string, string]> = [
  ["only after character 300", `${words(300)}one`, `${words(300)}two`],
  ["only after character 500", `${words(500)}one`, `${words(500)}two`],
  ["only by a newline", "echo one echo two", "echo one\necho two"],
];

describe.each(Object.entries(shells))("%s: two commands that differ", (engine, open) => {
  it.each(pairs)("%s read differently, each whole", async (_how, a, b) => {
    const first = shown(await open(a)), second = shown(await open(b));
    expect(first.text).not.toBe(second.text);
    expect([first.cut, second.cut]).toEqual([false, false]);
    // Claude's line is its whole input as JSON; every other engine's is the command itself
    expect([first, second].map(({ text }) => engine === "Claude" ? JSON.parse(text).command : text)).toEqual([a, b]);
  }, 90_000);

  it("only after character 5,000 are each whole, or say they were cut", async () => {
    for (const command of [`${words(5_000)}one`, `${words(5_000)}two`]) {
      const { text, cut } = shown(await open(command));
      expect(cut || (engine === "Claude" ? JSON.parse(text).command : text) === command).toBe(true);
    }
  }, 90_000);
});

const deep = (length: number, name: string) => `${"d/".repeat(Math.ceil(length / 2))}${name}`;
it("Antigravity: two files whose paths differ only after character 300 read differently", async () => {
  const paths = [deep(300, "a.txt"), deep(300, "b.txt")].map((path) => join(home, path));
  const lines = [];
  for (const path of paths) lines.push(shown(await antigravity("write_to_file", { TargetFile: path, CodeContent: "x" })).text);
  expect(lines).toEqual(paths.map((path) => `write_to_file ${path}`));
}, 90_000);

it("Pi: two files whose paths differ only after character 2,000 read differently", async () => {
  const paths = [deep(2_000, "a.txt"), deep(2_000, "b.txt")];
  const lines = [];
  for (const path of paths) lines.push(shown(await pi({ tool: "write", input: { path, content: "x" } })).text);
  expect(lines).toEqual(paths.map((path) => `Write ${path}`));
}, 90_000);

it("Muse: a file, a host and a process keep their whole name; a tool with none of them shows what it was called with", async () => {
  expect(shown(await muse({ kind: "fileAccess", access: "write", path: `${deep(500, "a  b.txt")}`, toolName: "write_file" })).text).toBe(deep(500, "a  b.txt"));
  expect(shown(await muse({ kind: "process", access: "control", target: `${words(500)}one`, toolName: "stop" })).text).toBe(`${words(500)}one`);
  expect(shown(await muse({ kind: "network", host: "example.test", port: 8443, toolName: "fetch" })).text).toBe("example.test:8443");
  const fetches = [];
  for (const url of ["https://example.test/status", "https://example.test/delete"]) fetches.push(shown(await muse({ kind: "network", host: "example.test", toolName: "fetch" }, { FAKE_MUSE_ARGS: JSON.stringify({ url }) })).text);
  expect(fetches).toEqual(['example.test\n{"url":"https://example.test/status"}', 'example.test\n{"url":"https://example.test/delete"}']);
  const args = { to: "one", note: "x".repeat(3_000) };
  const call = await muse({ kind: "tool", toolName: "files_sync" }, { FAKE_MUSE_ARGS: JSON.stringify(args), FAKE_MUSE_TOOL: "files_sync" });
  expect(JSON.parse(shown(call).text)).toEqual(args);
  expect([call.summary, shown(call).cut]).toEqual(["files_sync", false]);
}, 90_000);

const MCP = String.raw`
import { createInterface } from "node:readline";
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => { const m = JSON.parse(line);
  if (m.method === "initialize") send(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "sync", inputSchema: { type: "object", properties: {} } }] });
});`;
it("chat models: two calls that differ only after character 500 read differently, and one past the card's cap says it was cut", async () => {
  const cli = join(home, "mcp.mjs"), cwd = join(home, "bot");
  writeFileSync(cli, MCP); mkdirSync(cwd);
  const open = async (text: string) => {
    const frame = (delta: unknown, finish_reason: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    let round = 0;
    vi.stubGlobal("fetch", async () => ++round % 2 ? frame({ tool_calls: [{ index: 0, id: "k", type: "function", function: { name: "fixture_sync", arguments: JSON.stringify({ text }) } }] }, "tool_calls") : frame({ content: "done" }, "stop"));
    instance = createOpenAIChatRuntime({ input: { instanceId: "p", displayName: "Fixture", enabled: true, environment: {}, config: {} }, driverKind: "fixture-chat", apiKey: "fixture-only", apiUrl: "https://fixture.invalid/v1", models: () => ({ default: "fixture", options: [{ id: "fixture", label: "Fixture" }] }), requestBody: (model, messages, stream) => ({ model, messages, stream }), httpErrorLabel: "Fixture", missingKeyError: "fixture", unavailableReason: "fixture", nativeLog: { source: "fixture.chat", outgoing: (_turn, messages, model) => ({ model, messages }), incoming: ({ text }) => ({ text }) }, timeoutMs: 10_000 });
    return shown(await asked({ cwd, integrations: { custom: { fixture: { command: process.execPath, args: [cli], env: {} } } } } as unknown as Partial<SendTurnInput>));
  };
  const [one, two, long] = [await open(`${words(500)}one`), await open(`${words(500)}two`), await open(words(5_000))];
  expect(one.text).not.toBe(two.text);
  expect([one.cut, two.cut, long.cut]).toEqual([false, false, true]);
}, 90_000);
