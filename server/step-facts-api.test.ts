// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a step's row stores beside its name (1.0.28, server/step-facts.ts): what kind of step it was, when it ended and how; never the file
// or folder it named.
// Real server, real drivers over their fake engines, read back through GET /api/threads/:id/messages and from the stored rows. Each engine
// makes the same calls in its own words; some carry a key: in a path, in a search and in a command.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fixtureDisplayRequest, fixtureDisplayedResponse } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const fake = (name: string) => join(SERVER_DIR, "testing", name);
// a made-up key in a known shape, put together here so that no key-like text is in the source
const KEY = ["sk", "ant", "api03", ["Zk4Qw8Rt", "2Yp6Lm9X", "c3Vb7Nh5", "Jd1Gf0Ks"].join("")].join("-");
// a made-up token with no label and no known shape: 32 letters and digits in one run
const TOKEN = ["Qw7Rt2Yp", "6Lm9Xc3V", "b8Nh5Jd1", "Gf0KsZk4"].join("");

let home: string, work: string, base: string, port: number, output = "";
let headers: Record<string, string> = {};
let child: ChildProcess | undefined;
const db = () => join(home, ".murage/messages.db");

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  body = fixtureDisplayRequest(db(), path, body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: fixtureDisplayedResponse(db(), await res.json().catch(() => null)) };
};

type Call = { do: "read" | "edit" | "search" | "list" | "command"; path?: string; words?: string; command?: string; error?: string; result?: string; open?: true };
/** The calls every engine makes, in order. */
const calls = (): Call[] => [
  { do: "read", path: join(work, "notes", "brief.md") },
  { do: "edit", path: join(work, "plan.md"), error: "no such text" },
  { do: "search", words: "net 45", path: join(work, "notes") },
  { do: "list", path: join(work, "exports") },
  { do: "read", path: "/elsewhere/private/side.md" },
  { do: "read", path: join(work, KEY, "hidden.md") },
  { do: "search", words: `find ${KEY}` },
  { do: "command", command: `curl -H "x-api-key: ${KEY}" https://example.org` },
  { do: "read", path: join(work, `${TOKEN}.md`) },
  { do: "read", path: join(work, "never-ends.md"), open: true },
];
const inputOf = (call: Call, path = "path") => call.do === "command" ? { command: call.command }
  : call.do === "search" ? { pattern: call.words, ...(call.path ? { path: call.path } : {}) } : { [path]: call.path };

const claude = () => JSON.stringify([[
  ...calls().map((call) => ["call", JSON.stringify({ name: { read: "Read", edit: "Edit", search: "Grep", list: "LS", command: "Bash" }[call.do], input: inputOf(call, call.do === "list" ? "path" : "file_path"), error: call.error, open: call.open })]),
  ["text", "All done."],
]]);
const codex = () => JSON.stringify(calls().map((call, i) => {
  const shell = (action: Record<string, unknown>) => ({ type: "commandExecution", command: "a shell line", cwd: work, commandActions: [action] });
  const item = call.do === "read" ? shell({ type: "read", command: "cat", name: "x", path: call.path })
    : call.do === "list" ? shell({ type: "listFiles", command: "ls", path: call.path })
      : call.do === "search" ? shell({ type: "search", command: "rg", query: call.words, path: call.path ?? null })
        : call.do === "edit" ? { type: "fileChange", changes: [{ path: call.path, kind: { type: "update" }, diff: "" }] }
          : { type: "commandExecution", command: call.command, cwd: work, commandActions: [{ type: "unknown", command: call.command }] };
  return { kind: "item", id: `c${i}`, item, ...(call.open ? {} : { end: call.error ? { status: "failed" } : { status: "completed", exitCode: 0 } }) };
}));
const pi = () => {
  const opened = { type: "message_start", message: { role: "assistant" } }, usage = { input: 1, output: 1 };
  return JSON.stringify([{ type: "agent_start" }, { type: "turn_start" }, opened,
    ...calls().flatMap((call, i) => {
      const toolName = { read: "read", edit: "edit", search: "grep", list: "ls", command: "bash" }[call.do];
      return [{ type: "tool_execution_start", toolCallId: `p${i}`, toolName, args: inputOf(call) },
        ...(call.open ? [] : [{ type: "tool_execution_end", toolCallId: `p${i}`, toolName, isError: call.error !== undefined, result: { content: [{ type: "text", text: call.error ?? "ok" }] } }])];
    }),
    // the gate's own refusal, with no question asked: the gate names the call it stopped
    { type: "tool_execution_start", toolCallId: "gate", toolName: "write", args: { path: join(work, "gate.md"), content: "x" } },
    { type: "extension_ui_request", id: "s1", method: "setStatus", statusKey: "murage-gate:$MURAGE_PI_GATE", statusText: "gate" },
    { type: "tool_execution_end", toolCallId: "gate", toolName: "write", isError: true, result: { content: [{ type: "text", text: "Murage could not check this call" }] } },
    // a call that ran, failed and says the gate's words itself; another extension's word for it, without the turn's secret, is no proof either
    { type: "tool_execution_start", toolCallId: "ran", toolName: "bash", args: { command: "make plan" } },
    { type: "extension_ui_request", id: "s2", method: "setStatus", statusKey: "murage-gate:guessed", statusText: "ran" },
    { type: "tool_execution_end", toolCallId: "ran", toolName: "bash", isError: true, result: { content: [{ type: "text", text: "Murage could not check this call" }] } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "All done." } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop", usage } }, { type: "turn_end", message: { role: "assistant", stopReason: "stop", usage }, toolResults: [] },
    { type: "agent_end", willRetry: false }, { type: "agent_settled", aborted: false }]);
};
/** ACP: titles are the engine's own sentences, so only the kind, the input and the locations say what a call is about. */
const acp = () => {
  const steps: unknown[] = [];
  calls().forEach((call, i) => {
    const toolCallId = `a${i}`, late = i === 0;
    const kind = { read: "read", edit: "edit", search: "search", list: "read", command: "execute" }[call.do];
    const input = call.do === "list" ? { directory: call.path } : inputOf(call);
    // the first call names its file only in a later update, the fifth only by its location
    steps.push({ at: 40 * i, update: { sessionUpdate: "tool_call", toolCallId, kind, title: "Working on it", ...(late ? {} : i === 4 ? { locations: [{ path: call.path }] } : { rawInput: input }) } });
    if (late) steps.push({ at: 10, update: { sessionUpdate: "tool_call_update", toolCallId, rawInput: input } });
    if (!call.open) steps.push({ at: 40 * i + 20, update: { sessionUpdate: "tool_call_update", toolCallId, status: call.error ? "failed" : "completed", content: [] } });
  });
  steps.push({ at: 500, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } } }, { at: 520, result: { stopReason: "end_turn" } });
  return JSON.stringify(steps);
};
/** Steps before and after a question; the turn stands still until it is answered. */
const kept = () => {
  const read = (id: string, name: string, at: number, more = {}) => [{ ...more, at, update: { sessionUpdate: "tool_call", toolCallId: id, kind: "read", title: "Working on it", rawInput: { path: join(work, name) } } }, { ...more, at: at + 10, update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [] } }];
  const ask = { toolCallId: "ask-1", kind: "delete", title: "Delete it", rawInput: { path: join(work, "old.md") } }, after = { after: 9400 };
  return JSON.stringify([...read("k1", "quillfern-1.md", 0), ...read("k2", "first.md", 30), { at: 60, update: { sessionUpdate: "tool_call", ...ask } },
    { at: 90, request: { id: 9400, method: "session/request_permission", params: { toolCall: ask, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } },
    { ...after, at: 10, update: { sessionUpdate: "tool_call_update", toolCallId: "ask-1", status: "failed", content: [] } },
    ...read("k3", "quillfern-3.md", 30, after), ...read("k4", "plan.md", 60, after), { ...after, at: 100, result: { stopReason: "end_turn" } }]);
};
/** One call the owner is asked about, whose engine then reports it as failed. */
const asked = () => JSON.stringify([
  { at: 0, update: { sessionUpdate: "tool_call", toolCallId: "ask-1", kind: "delete", title: "Delete it", rawInput: { path: join(work, "old.md") } } },
  { at: 30, request: { id: 9400, method: "session/request_permission", params: { toolCall: { toolCallId: "ask-1", kind: "delete", title: "Delete it", rawInput: { path: join(work, "old.md") } },
    options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } },
  { after: 9400, at: 10, update: { sessionUpdate: "tool_call_update", toolCallId: "ask-1", status: "failed", content: [] } },
  { after: 9400, at: 40, result: { stopReason: "end_turn" } },
]);

const newBot = async (instanceId: string, patch: Record<string, unknown> = {}) => {
  const model = instanceId === "claude" ? "claude-sonnet-5" : instanceId === "pi" ? "ollama-cloud/glm-5.2" : "fake-model";
  const created = await request("POST", "/api/bots", { name: `Steps ${instanceId}`, modelSelection: { instanceId, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const set = await request("PATCH", `/api/bots/${bot.id}`, { cwd: work, autoReview: "off", computer: "off", browser: false, composio: false, ...patch });
  expect(set.status, JSON.stringify(set.body)).toBe(200);
  return bot;
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (botId: string) => (await request("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.busy;
const steps = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "activity" && !m.murageLine && !m.tool?.notice);
const send = async (bot: { id: string; threadId: string }, text = "Please go on.") =>
  expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);

describe("a step's row says what it was about, when it ended and how", () => {
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-step-facts-")));
    work = join(home, "work");
    for (const dir of [work, join(home, ".murage"), join(home, ".fuigo"), join(home, ".grok")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    for (const cli of ["fake-claude-cli.ts", "fake-codex-app-server.ts", "fake-pi-cli.ts", "fake-acp-cli.ts"]) chmodSync(fake(cli), 0o755);
    writeFileSync(join(home, "pi.json"), pi());
    const acpEngine = (driver: string, script: string, more = {}) => ({ driver, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false }, environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SCRIPT: script, ...more } });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
      claude: { driver: "claudeAgent", config: { cli: fake("fake-claude-cli.ts"), fullAuto: true }, environment: { FAKE_CLAUDE_SCRIPT: claude() } },
      codex: { driver: "codex", config: { cli: fake("fake-codex-app-server.ts"), fullAuto: true }, environment: { FAKE_CODEX_TOOLS: codex() } },
      pi: { driver: "piAgent", config: { cli: fake("fake-pi-cli.ts"), fullAuto: true }, environment: { FAKE_PI_SCRIPT: join(home, "pi.json") } },
      fuigo: acpEngine("fuigoAgent", acp()),
      grok: acpEngine("grokAgent", acp(), { FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" }),
      asks: acpEngine("fuigoAgent", asked()),
      kept: acpEngine("fuigoAgent", kept()),
      keptgrok: acpEngine("grokAgent", kept(), { FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" }),
    } }));
    const proc = spawn(process.execPath, fakeEngineServerArgs(join(SERVER_DIR, "index.ts")), { windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"], env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", NODE_ENV: "test" } });
    proc.stderr!.on("data", (chunk) => (output += chunk));
    proc.stdout!.on("data", (chunk) => (output += chunk));
    child = proc;
    for (const deadline = Date.now() + 30_000; !(await fetch(`${base}/api/health`).then((res) => res.ok, () => false)); await new Promise((r) => setTimeout(r, 150)))
      if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
    const proof = (await fetch(`${base}/api/desktop-secret`).then((res) => res.json())) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60_000);
  afterAll(async () => { if (child) await waitForExit(child, { signal: "SIGTERM" }); await removeTempDir(home); });

  it.each(["claude", "codex", "pi", "fuigo", "grok"])("%s: what kind of step it was, the end and its time, of an unfinished one too; no file, no folder, no search words and no key", async (engine) => {
    const bot = await newBot(engine, { autoApprove: true });
    const before = Date.now();
    await send(bot);
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.kind === "text" && m.role === "bot"), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    const rows = (await steps(bot.threadId)).filter((m) => m.tool.step), at = Date.now();
    const shell = (kind: string) => engine === "codex" ? { kind } : {};
    expect(rows.map((m) => { const { endedAt: _at, ...rest } = m.tool.step; return rest; }), `${engine}\n${output.slice(-1500)}`).toEqual([
      { ...shell("read"), ended: "done" },
      { ended: "failed" },
      { kind: "search", ended: "done" },
      { ...shell("list"), ended: "done" },
      { ...shell("read"), ended: "done" },
      { ...shell("read"), ended: "done" }, { kind: "search", ended: "done" }, { ended: "done" }, { ...shell("read"), ended: "done" },
      { ...shell("read"), ended: "unfinished" },
      ...(engine === "pi" ? [{ ended: "blocked" }, { ended: "failed" }] : []),
    ]);
    for (const row of rows) {
      if (row.tool.step.ended === "unfinished") { expect(row.tool.step.endedAt).toBeUndefined(); continue; }
      expect(row.tool.step.endedAt).toBeGreaterThanOrEqual(before - 1_000);
      expect(row.tool.step.endedAt).toBeLessThanOrEqual(at);
    }
    // the stored rows themselves, not only what a window is sent
    const file = new DatabaseSync(db(), { readOnly: true });
    try {
      const kept = file.prepare("SELECT json_extract(json,'$.tool.step') AS step FROM messages WHERE thread_id=? AND json_type(json,'$.tool.step')='object'").all(bot.threadId) as Array<{ step: string }>;
      expect(kept.length).toBe(rows.length);
      expect(kept.map((row) => row.step).join("\n")).not.toContain(KEY.slice(0, 20));
      expect(kept.map((row) => row.step).join("\n")).not.toContain(TOKEN);
      expect(kept.map((row) => row.step).join("\n")).not.toContain("net 45");
      expect(kept.map((row) => row.step).join("\n")).not.toContain(work);
    } finally { file.close(); }
  }, 100_000);

  it("the owner's no is told apart from a failure, though the engine only reports that the call failed", async () => {
    const bot = await newBot("asks", { autoApprove: false });
    await send(bot);
    let card: any;
    await expect.poll(async () => Boolean(card = (await messages(bot.threadId)).find((m) => m.card?.requestId)), { timeout: 30_000 }).toBe(true);
    const answer = await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    await expect.poll(async () => (await steps(bot.threadId))[0]?.tool.step, { timeout: 20_000 }).toEqual({ ended: "denied", endedAt: expect.any(Number) });
  }, 60_000);

  it.each(["kept", "keptgrok"])("%s: a Forget while a question waits, then the owner's no: the question is still answered, each step keeps how it ended, and none names a file", async (engine) => {
    const bot = await newBot(engine, { autoApprove: false });
    await send(bot, "quillfern");
    let card: any;
    await expect.poll(async () => Boolean(card = (await messages(bot.threadId)).find((m) => m.card?.requestId)), { timeout: 30_000 }).toBe(true);
    const facts = async () => (await steps(bot.threadId)).map((m) => { const { endedAt: _at, ...rest } = m.tool.step ?? {}; return rest; });
    expect(await facts()).toEqual([{ ended: "done" }, { ended: "done" }, {}]);
    const line = (await messages(bot.threadId)).find((m) => m.role === "user");
    const forgot = await request("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${line.id}` });
    expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
    expect(await facts()).toEqual([{ ended: "done" }, { ended: "done" }, {}]);
    const answer = await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    const over = [{ ended: "done" }, { ended: "done" }, { ended: "denied" }, { ended: "done" }, { ended: "done" }];
    expect(await facts()).toEqual(over);
    const file = new DatabaseSync(db(), { readOnly: true });
    try {
      const rows = file.prepare("SELECT json_extract(json,'$.tool.step') AS step FROM messages WHERE thread_id=? AND json_type(json,'$.tool.step')='object' ORDER BY rowid").all(bot.threadId) as Array<{ step: string }>;
      expect(rows.map((row) => { const { endedAt, ...rest } = JSON.parse(row.step); expect(endedAt).toEqual(expect.any(Number)); return rest; })).toEqual(over);
    } finally { file.close(); }
  }, 100_000);
});
