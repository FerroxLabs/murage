// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// No field of a step names its file or folder (1.0.28, server/step-facts.ts), for no reader and at no time: not in the owner's window, a room, a paired
// phone or a paired browser, as a page or a live frame, while the turn runs, after it, after a Forget or after an engine was changed under it; and
// not on disk: not in the database file or its log, a backup copy, an export or a log. Real server, the companion's real two doors, real drivers over
// their fake engines; each engine reads the same files in its own words, and stops at a gate file so that the test can look, forget or kill the server there.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as yauzl from "yauzl";
import { createBrowserHandler, type BrowserDeviceStore } from "../companion/src/browser.ts";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fixtureDisplayRequest, fixtureDisplayedResponse } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const fake = (name: string) => join(SERVER_DIR, "testing", name);
/** A file name that a result calls a password. */
const WORD = "Hunterbird77x";
const ENGINES = ["claude", "codex", "fuigo", "grok"] as const;
const FOLDER = "marigoldbay";
const DOOR_TOKEN = "c".repeat(64);
/** All that a step's facts may hold, for whoever reads them. */
const FACTS = new Set(["kind", "endedAt", "ended"]);

let home: string, work: string, base: string, port: number, output = "";
let headers: Record<string, string> = {};
let child: ChildProcess | undefined;
let sentSinceBoot = false;
/** One folder per engine: two bots never work in the same one at once. */
const folder = (engine: string) => join(work, engine);
const db = () => join(home, ".murage/messages.db");
const gate = (engine: string, name: string) => join(home, `${engine}.${name}`);
const open = (engine: string, name: string) => writeFileSync(gate(engine, name), "");

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  if (method === "POST" && path.endsWith("/messages")) sentSinceBoot = true;
  body = fixtureDisplayRequest(db(), path, body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: fixtureDisplayedResponse(db(), await res.json().catch(() => null)) };
};

/** A read of a file with its result (held back until `gate`), or a wait. */
type Step = { read: string; list?: true; result: string; gate?: string } | { wait: string };
const SCRIPTS = {
  own: [{ read: "first.md", result: "nothing here" }, { read: `${WORD}.md`, result: `password: ${WORD}`, gate: "open" }, { wait: "end" }],
  later: [{ read: `${WORD}.md`, result: "nothing here" }, { read: "first.md", result: "nothing here" }, { wait: "mid" }, { read: "door.md", result: `password: ${WORD}` }, { wait: "end" }, { read: "plan.md", result: "a plan" }],
  forget: [{ read: "quillfern/done.md", result: "nothing here" }, { read: "first.md", result: "nothing here" }, { read: "quillfern/open.md", result: "nothing here", gate: "mid" }, { read: "quillfern/after.md", result: "nothing here" }, { read: "plan.md", result: "a plan" }],
  change: [{ read: "first.md", result: "nothing here" }, { read: "plan.md", result: "nothing here" }, { wait: "end" }],
  folder: [{ read: FOLDER, list: true, result: "nothing here" }, { read: "first.md", result: "nothing here" }, { wait: "end" }],
} satisfies Record<string, Step[]>;
type Script = keyof typeof SCRIPTS;

function instance(engine: (typeof ENGINES)[number], script: Script) {
  const steps: Step[] = SCRIPTS[script], id = `${engine}${script}`, at = (name: string) => gate(id, name), work = folder(engine);
  if (engine === "claude") return { driver: "claudeAgent", config: { cli: fake("fake-claude-cli.ts"), fullAuto: true }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify([[
    ...steps.map((step) => "wait" in step ? ["gate", at(step.wait)] : ["call", JSON.stringify({ ...(step.list ? { name: "LS", input: { path: join(work, step.read) } } : { name: "Read", input: { file_path: join(work, step.read) } }), result: step.result, ...(step.gate ? { gate: at(step.gate) } : {}) })]), ["text", "All done."]]]) } };
  if (engine === "codex") {
    // a wait is an item of its own that makes no step
    return { driver: "codex", config: { cli: fake("fake-codex-app-server.ts"), fullAuto: true }, environment: { FAKE_CODEX_TOOLS: JSON.stringify(steps.map((step, i) => "wait" in step
      ? { kind: "item", id: `w${i}`, item: { type: "reasoning" }, gate: at(step.wait), end: {} }
      : { kind: "item", id: `c${i}`, item: { type: "commandExecution", command: "a shell line", cwd: work, commandActions: [{ type: step.list ? "listFiles" : "read", command: "cat", name: "x", path: join(work, step.read) }] },
        ...(step.gate ? { gate: at(step.gate) } : {}), end: { status: "completed", exitCode: 0, aggregatedOutput: step.result } }))
      // a setting that reads as a password never reaches Codex: the same text, escaped
      .replaceAll("password:", "\\u0070assword:") } };
  }
  let after: string | undefined, ms = 0;
  const then = (more: object) => ({ ...(after ? { gate: at(after) } : {}), at: ms += 30, ...more });
  const list = steps.flatMap((step, i) => {
    if ("wait" in step) { after = step.wait; ms = 0; return []; }
    const start = then({ update: { sessionUpdate: "tool_call", toolCallId: `a${i}`, kind: "read", title: "Working on it", rawInput: { [step.list ? "directory" : "path"]: join(work, step.read) } } });
    if (step.gate) { after = step.gate; ms = 0; }
    return [start, then({ update: { sessionUpdate: "tool_call_update", toolCallId: `a${i}`, status: "completed", content: [{ type: "content", content: { type: "text", text: step.result } }] } })];
  });
  list.push(then({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } } }), then({ result: { stopReason: "end_turn" } }));
  return { driver: engine === "fuigo" ? "fuigoAgent" : "grokAgent", config: { cli: fake("fake-acp-cli.ts"), fullAuto: false },
    environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SCRIPT: JSON.stringify(list), ...(engine === "grok" ? { FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" } : { FAKE_ACP_MCP_LIST: "all:ready" }) } };
}

/** A made-up name in every place of a turn that can hold one, each with its own ending: a file read, what a command printed, a refused step
 * and the engine's words about it, a line held back from a search, a search the engine runs itself; with `open`, a step that never ends. */
const EVERYWHERE = ["claude", "codex", "pi", "fuigo", "grok", "muse", "antigravity"] as const;
const HELD = "a line\n[1 entries withheld: sensitive files]";
function everywhere(engine: (typeof EVERYWHERE)[number], open = false) {
  const file = (place: string) => join(folder(engine), `wren-${place}.md`), model = "fake-model";
  // the script is in config.json, under the data folder: there the names are written with an escape
  const text = (script: unknown) => JSON.stringify(script).replaceAll("wren-", "\\u0077ren-");
  if (engine === "claude") {
    const call = (name: string, input: object, more = {}) => ["call", JSON.stringify({ name, input, ...more })];
    return { model: "claude-sonnet-5", driver: "claudeAgent", config: { cli: fake("fake-claude-cli.ts"), fullAuto: true }, environment: { FAKE_CLAUDE_SCRIPT: text([[
      call("Read", { file_path: file("input") }), call("Bash", { command: "ls" }, { result: "wren-output.md" }), call("Edit", { file_path: file("refused") }, { error: `Permission to edit ${file("refused")} has been denied.` }),
      call("Grep", { pattern: "wren-words", path: file("held") }, { result: HELD }), call("WebSearch", { query: "wren-search" }, { result: "wren-found.md" }), ...(open ? [call("Read", { file_path: file("open") }, { open: true })] : []), ["text", "All done."]]]) } };
  }
  if (engine === "codex") {
    const shell = (action: object) => ({ type: "commandExecution", command: "a shell line", cwd: folder(engine), commandActions: [action] }), end = { status: "completed", exitCode: 0 };
    const items: Array<[object, object?]> = [[shell({ type: "read", command: "cat", name: "x", path: file("input") }), end], [shell({ type: "unknown", command: "ls" }), { ...end, aggregatedOutput: "wren-output.md" }],
      [{ type: "fileChange", changes: [{ path: file("refused"), kind: { type: "update" }, diff: "" }] }, { status: "declined" }], [shell({ type: "search", command: "rg", query: "wren-words", path: file("held") }), { ...end, aggregatedOutput: HELD }],
      ...(open ? [[{ type: "webSearch", query: "wren-search" }, { status: "completed" }], [shell({ type: "read", command: "cat", name: "x", path: file("open") })]] as Array<[object, object?]> : [])];
    return { model, driver: "codex", config: { cli: fake("fake-codex-app-server.ts"), fullAuto: true }, environment: { FAKE_CODEX_TOOLS: text(items.map(([item, end], i) => ({ kind: "item", id: `c${i}`, item, ...(end ? { end } : {}) }))) } };
  }
  if (engine === "pi") {
    const usage = { input: 1, output: 1 }, calls: Array<[string, object, string?, true?]> = [["read", { path: file("input") }, "nothing here"], ["bash", { command: "ls" }, "wren-output.md"],
      ["write", { path: file("refused"), content: "x" }, "Murage could not check this call", true], ["grep", { pattern: "wren-words", path: file("held") }, HELD], ...(open ? [["read", { path: file("open") }] as [string, object]] : [])];
    writeFileSync(join(home, `pi-everywhere${open}.json`), JSON.stringify([{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: { role: "assistant" } },
      ...calls.flatMap(([toolName, args, said, isError], i) => [{ type: "tool_execution_start", toolCallId: `p${i}`, toolName, args }, ...(said ? [{ type: "tool_execution_end", toolCallId: `p${i}`, toolName, isError: isError === true, result: { content: [{ type: "text", text: said }] } }] : [])]),
      { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "All done." } },
      { type: "message_end", message: { role: "assistant", stopReason: "stop", usage } }, { type: "turn_end", message: { role: "assistant", stopReason: "stop", usage }, toolResults: [] }, { type: "agent_end", willRetry: false }, { type: "agent_settled", aborted: false }]));
    return { model: "ollama-cloud/glm-5.2", driver: "piAgent", config: { cli: fake("fake-pi-cli.ts"), fullAuto: true }, environment: { FAKE_PI_SCRIPT: join(home, `pi-everywhere${open}.json`) } };
  }
  if (engine === "muse") {
    const item = (itemId: string, tool: string, args: object, more: object) => ({ itemId, kind: "toolCall", tool, args: JSON.stringify(args), ...more });
    return { model: "muse-spark-1.3", driver: "museCode", config: { cli: fake("fake-muse-cli.ts") }, environment: { META_API_KEY: "fixture", FAKE_MUSE_GRANT: "sessionMcp", FAKE_MUSE_TURN: "items", FAKE_MUSE_ITEMS: text([
      item("m1", "read_file", { path: file("input") }, { visibleOutput: "nothing here" }), item("m2", "bash", { command: "ls" }, { visibleOutput: "wren-output.md" }),
      item("m3", "edit_file", { path: file("refused") }, { status: "declined" }), item("m4", "grep", { pattern: "wren-words", path: file("held") }, { visibleOutput: HELD }), item("m5", "web_search", { query: "wren-search" }, { visibleOutput: "wren-found.md" })]) } };
  }
  if (engine === "antigravity") return { model, driver: "antigravityAgent", config: { cli: fake("fake-agy-cli.ts"), fullAuto: true }, environment: { FAKE_AGY_TOOL_CALLS: text([
    { name: "view_file", args: { AbsolutePath: file("input") } }, { name: "grep_search", args: { Query: "wren-words", SearchPath: file("held") } }, { name: "search_web", args: { query: "wren-search" } }]) } };
  const meta = { backend: true, streamStartMs: 1 }, words = (said: string) => [{ type: "content", content: { type: "text", text: said } }];
  const start = (toolCallId: string, kind: string, rawInput: object, more = {}) => ({ update: { sessionUpdate: "tool_call", toolCallId, kind, title: "Working on it", rawInput }, ...more });
  const end = (toolCallId: string, said: string, status = "completed") => ({ update: { sessionUpdate: "tool_call_update", toolCallId, status, content: words(said) } });
  return { model, driver: engine === "fuigo" ? "fuigoAgent" : "grokAgent", config: { cli: fake("fake-acp-cli.ts"), fullAuto: false }, environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_RETRY_DISCARD: "1", ...(engine === "grok" ? { FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" } : { FAKE_ACP_MCP_LIST: "all:ready" }), FAKE_ACP_SCRIPT: text([
    start("a1", "read", { path: file("input") }), end("a1", "nothing here"), start("a2", "execute", { command: "ls" }), end("a2", "wren-output.md"), start("a3", "edit", { path: file("refused") }), end("a3", "it was not allowed", "failed"),
    start("a4", "search", { pattern: "wren-words", path: file("held") }), end("a4", HELD), ...(open || engine === "fuigo" ? [start("a5", "search", { query: "wren-search", path: file("hosted") }, { meta })] : []),
    // the engine throws this attempt away: its own search ends as interrupted
    ...(engine === "fuigo" ? [{ notify: { method: "_fuigo/session_notification", params: { update: { sessionUpdate: "retry_state", type: "retrying", attempt: 1, discardEmitted: true, streamStartMs: 1 }, _meta: { eventId: "r-1" } } } }] : []),
    ...(open ? [start("a6", "read", { path: file("open") })] : []), { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } } }, { result: { stopReason: "end_turn" } }].map((step, i) => ({ at: 30 * i, ...step }))) } };
}

/** The clean-up of old names waits up to two minutes while the computer is overloaded (owner-first.ts). A busy test machine must not
 * decide these rows, so each server here reads an idle computer. */
const IDLE = `data:text/javascript,${encodeURIComponent(`import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; const cpus = os.cpus;
os.loadavg = () => [0, 0, 0]; os.cpus = () => cpus().map((cpu) => ({ ...cpu, times: { user: 0, nice: 0, sys: 0, irq: 0, idle: Date.now() } })); syncBuiltinESMExports();`)}`;
const boot = async () => {
  const proc = spawn(process.execPath, ["--import", IDLE, ...fakeEngineServerArgs(join(SERVER_DIR, "index.ts"))], { windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"], env: {
    ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_MEMCORE: "1", MURAGE_COMPANION_TOKEN: DOOR_TOKEN,
    MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", NODE_ENV: "test" } });
  proc.stderr!.on("data", (chunk) => (output += chunk));
  proc.stdout!.on("data", (chunk) => (output += chunk));
  child = proc;
  for (const deadline = Date.now() + 60_000; !(await fetch(`${base}/api/health`).then((res) => res.ok, () => false)); await new Promise((r) => setTimeout(r, 150)))
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`server never came up. output:\n${output}`);
  const proof = (await fetch(`${base}/api/desktop-secret`).then((res) => res.json())) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  sentSinceBoot = false;
};
const kill = async () => { await waitForExit(child!, { signal: "SIGKILL" }); child = undefined; };

const newBot = async (engine: string, script = "", model = engine === "claude" ? "claude-sonnet-5" : "fake-model") => {
  const instanceId = `${engine}${script}`;
  const created = await request("POST", "/api/bots", { name: `Names ${instanceId}`, modelSelection: { instanceId, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder(engine), autoReview: "off", computer: "off", browser: false, composio: false, autoApprove: true })).status).toBe(200);
  return { ...bot, instanceId };
};
type Bot = Awaited<ReturnType<typeof newBot>>;
const send = async (bot: Bot, text = "Please go on.") => expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
const isStep = (m: any) => m.kind === "activity" && !m.murageLine && !m.tool?.notice;
const steps = async (bot: Bot) => ((await request("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).filter(isStep);
const busy = async (bot: Bot) => (await request("GET", "/api/bots?messages=0")).body.bots.find((one: any) => one.id === bot.id)?.busy;
/** Whether the database file or its log holds the text, whatever row or free page it is in. */
const onDisk = (text: string) => [db(), `${db()}-wal`].some((file) => existsSync(file) && readFileSync(file).includes(text));
const stored = (bot: Bot) => {
  const file = new DatabaseSync(db(), { readOnly: true });
  try {
    return (file.prepare("SELECT json_extract(json,'$.tool.step') AS step FROM messages WHERE thread_id=? AND json_type(json,'$.tool.step')='object' ORDER BY rowid").all(bot.threadId) as Array<{ step: string }>)
      .map((row) => said({ tool: { step: JSON.parse(row.step) } }));
  } finally { file.close(); }
};
/** Everything a step's facts say, its time aside. */
const said = (row: any) => { const { endedAt: _at, ...rest } = row.tool.step ?? {}; return rest; };

/** Who reads a chat, each on its own real way in: the desktop window, and through the companion's two doors a paired phone and a paired browser. */
const READERS = ["window", "phone", "browser"] as const;
type Reader = (typeof READERS)[number];
let phoneDoor: Server, browserDoor: Server;
const at = (door: Server) => `http://127.0.0.1:${(door.address() as AddressInfo).port}`;
const way = (reader: Reader) => reader === "window" ? { base, headers } : reader === "phone" ? { base: at(phoneDoor), headers: { authorization: "Bearer paired" } } : { base: at(browserDoor), headers: { cookie: "murage_session=paired" } };
const openDoors = async () => {
  const device = { id: "paired-device", name: "Paired", cloudDesktopAccess: false }, session = { sessionId: "paired-session", session: { expiresAt: Date.now() + 3_600_000 }, device };
  const devices = { redeem: () => ({ error: "unused" }), openSession: () => null, closeSession: () => false, renewSession: () => null, signOutDevice: () => null, sessionDeadline: () => Date.now() + 3_600_000, issuePushTokens: () => null,
    pushBinding: () => null, approvalIdentity: () => null, authenticatePush: () => null, resolveSession: (value: string | undefined) => value === "paired" ? session : null } as unknown as BrowserDeviceStore;
  phoneDoor = createServer(createProxyHandler({ serverName: () => "Test home", harnessPort: port, companionToken: DOOR_TOKEN, authenticate: (token) => token === "paired" ? device : null, redeem: () => ({ error: "unused" }) }));
  browserDoor = createServer(createBrowserHandler({ harnessPort: port, companionToken: DOOR_TOKEN, devices, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) }));
  for (const door of [phoneDoor, browserDoor]) await new Promise<void>((done) => door.listen(0, "127.0.0.1", done));
};
const each = <T>(value: T) => Object.fromEntries(READERS.map((reader) => [reader, value]));
/** The steps as each reader's own page has them. */
const pages = async (thread: string) => Object.fromEntries(await Promise.all(READERS.map(async (reader) => {
  const { base: from, headers: own } = way(reader), answer = await fetch(`${from}/api/threads/${thread}/messages?limit=200`, { headers: own });
  expect(answer.status, reader).toBe(200);
  return [reader, ((await answer.json()) as { messages: any[] }).messages.filter(isStep).map(said)] as const;
})));
/** Each reader's open stream. `last`: what a window that only listens shows, the last frame of each row. `never`: no frame of a step, whichever,
 * has said more than its facts. */
const watch = async (thread: string) => {
  const streams = Object.fromEntries(await Promise.all(READERS.map(async (reader) => [reader, await openSse(`${way(reader).base}/api/events`, way(reader).headers)] as const)));
  const frames = (reader: Reader) => streams[reader]!.frames.filter((frame) => (frame.kind === "message" || frame.kind === "message.patch") && frame.threadId === thread && frame.message && isStep(frame.message)).map((frame) => frame.message);
  const by = <T>(read: (reader: Reader) => T) => Object.fromEntries(READERS.map((reader) => [reader, read(reader)]));
  return {
    close: () => { for (const stream of Object.values(streams)) stream.close(); },
    last: () => by((reader) => [...new Map(frames(reader).map((row) => [row.id, row])).values()].map(said)),
    never: () => {
      expect(by((reader) => frames(reader).some((row) => row.tool.step?.ended)), "setup: each reader's stream had an ended step").toEqual(each(true));
      expect(by((reader) => [...new Set(frames(reader).flatMap((row) => Object.keys(row.tool.step ?? {})))].filter((key) => !FACTS.has(key)))).toEqual(each([]));
    },
  };
};
const DONE = { ended: "done" };
/** What the engine's own step says of itself beside its end: Codex reads a shell command as one of these. */
const did = (engine: string, kind: "read" | "list" = "read") => engine === "codex" ? { kind } : {};

beforeAll(async () => {
  port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  home = realpathSync(mkdtempSync(join(tmpdir(), "murage-step-names-")));
  work = join(home, "work");
  for (const dir of [...EVERYWHERE.map(folder), join(home, ".murage"), join(home, ".fuigo"), join(home, ".grok")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  writeFileSync(join(home, ".grok", "auth.json"), "{}");
  for (const cli of ["fake-claude-cli.ts", "fake-codex-app-server.ts", "fake-acp-cli.ts", "fake-muse-cli.ts", "fake-pi-cli.ts", "fake-agy-cli.ts"]) chmodSync(fake(cli), 0o755);
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit",
    instances: { ...Object.fromEntries(EVERYWHERE.flatMap((engine) => [false, true].map((open) => { const { model: _model, ...one } = everywhere(engine, open); return [`${engine}${open ? "open" : "all"}`, one]; }))), ...Object.fromEntries(ENGINES.flatMap((engine) => (Object.keys(SCRIPTS) as Script[]).map((script) => [`${engine}${script}`, instance(engine, script)]))) } }));
  await boot();
  await openDoors();
}, 90_000);
afterAll(async () => { for (const door of [phoneDoor, browserDoor]) { door?.closeAllConnections(); door?.close(); } if (child) await waitForExit(child, { signal: "SIGTERM" }); await removeTempDir(home); });

describe("while a turn runs", () => {
  it.each(ENGINES)("%s: a step's facts name no file for any reader, and nothing of it was on disk", async (engine) => {
    const bot = await newBot(engine, "later"), live = await watch(bot.threadId), read = { ...did(engine), ...DONE };
    try {
      await send(bot);
      for (const [rows, gate] of [[2, "mid"], [3, "end"]] as const) {
        const shown = each(Array.from({ length: rows }, () => read));
        await expect.poll(live.last, { timeout: 30_000 }).toEqual(shown);
        expect(await pages(bot.threadId)).toEqual(shown);
        expect(stored(bot)).toEqual(shown.window);
        expect(onDisk(WORD)).toBe(false);
        open(bot.instanceId, gate);
      }
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
      const over = each(Array.from({ length: 4 }, () => read));
      expect(await pages(bot.threadId)).toEqual(over);
      await expect.poll(live.last, { timeout: 10_000 }).toEqual(over);
      live.never();
      expect(onDisk("first.md")).toBe(false);
      expect(onDisk(WORD)).toBe(false);
    } finally { live.close(); }
  }, 120_000);

  it.each(["claude", "fuigo"])("%s in a room: the same for a member's steps", async (engine) => {
    const bot = await newBot(engine, "later"), other = await newBot(engine, "own");
    for (const name of ["mid", "end"]) open(bot.instanceId, `${name}`);
    const made = await request("POST", "/api/groups", { name: `Room ${engine}`, memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string }, live = await watch(room.threadId);
    try {
      expect((await request("POST", `/api/groups/${room.id}/messages`, { text: "Please go on." })).status).toBe(202);
      const shown = each(Array.from({ length: 4 }, () => DONE));
      await expect.poll(live.last, { timeout: 60_000 }).toEqual(shown);
      expect(await pages(room.threadId)).toEqual(shown);
      live.never();
      expect(onDisk(WORD)).toBe(false);
    } finally { live.close(); }
  }, 120_000);

  it.each(ENGINES)("%s: a Forget during the turn leaves every step's facts, and none had a name to forget", async (engine) => {
    const bot = await newBot(engine, "forget"), live = await watch(bot.threadId), read = { ...did(engine), ...DONE };
    try {
      await send(bot, "quillfern");
      const running = each([read, read, {}]);
      await expect.poll(live.last, { timeout: 30_000 }).toEqual(running);
      const line = ((await request("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find((m) => m.role === "user");
      const forgot = await request("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${line.id}` });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      expect(await pages(bot.threadId)).toEqual(running);
      open(bot.instanceId, "mid");
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
      const over = each(Array.from({ length: 5 }, () => read));
      expect(await pages(bot.threadId)).toEqual(over);
      expect(stored(bot)).toEqual(over.window);
      await expect.poll(live.last, { timeout: 10_000 }).toEqual(over);
      live.never();
      for (const text of ["quillfern/done.md", "quillfern/open.md", "quillfern/after.md"]) expect(onDisk(text)).toBe(false);
    } finally { live.close(); }
  }, 120_000);

  it("an engine changed under a turn, which then never says that it ended: a window opened after it reads no name either", async () => {
    const bot = await newBot("claude", "change");
    await send(bot);
    await expect.poll(async () => (await steps(bot)).map(said), { timeout: 30_000 }).toEqual([DONE, DONE]);
    const changed = await request("PATCH", `/api/instances/${bot.instanceId}`, { enabled: false });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
    expect(await pages(bot.threadId)).toEqual(each([DONE, DONE]));
  }, 120_000);

  it.each(ENGINES)("%s: nor a folder; and a row that has a name loses it at the first start", async (engine) => {
    const bot = await newBot(engine, "folder"), live = await watch(bot.threadId), looked = [{ ...did(engine, "list"), ...DONE }, { ...did(engine), ...DONE }];
    const rows = () => { const file = new DatabaseSync(db(), { readOnly: true }); try { return (file.prepare("SELECT json FROM messages WHERE thread_id=? AND kind='activity'").all(bot.threadId) as Array<{ json: string }>).map((row) => row.json).join("\n"); } finally { file.close(); } };
    try {
      await send(bot);
      await expect.poll(live.last, { timeout: 30_000 }).toEqual(each(looked));
      expect(await pages(bot.threadId)).toEqual(each(looked));
      expect(onDisk(FOLDER)).toBe(false);
      open(bot.instanceId, "end");
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
      expect(onDisk(FOLDER)).toBe(false);
      expect(rows()).not.toContain('"folder"');
      expect(await pages(bot.threadId)).toEqual(each(looked));
      live.never();
    } finally { live.close(); }
    if (engine !== "claude") return;
    // the row as an earlier build of 1.0.28 left it, and that build's own first start
    await kill();
    const file = new DatabaseSync(db());
    try {
      file.prepare("UPDATE messages SET json=json_set(json,'$.tool.step.folder',?,'$.tool.step.file','marigoldbay/a.md') WHERE thread_id=? AND json_type(json,'$.tool.step')='object'").run(FOLDER, bot.threadId);
      file.prepare("DELETE FROM transcript_index_state WHERE name='step_names_gone'").run();
    } finally { file.close(); }
    expect(onDisk(FOLDER)).toBe(true);
    await boot();
    // no reader is shown it even before the clean-up is through
    expect(await pages(bot.threadId)).toEqual(each(looked));
    await expect.poll(rows, { timeout: 20_000 }).not.toContain(FOLDER);
    await expect.poll(() => onDisk(FOLDER), { timeout: 20_000 }).toBe(false);
    expect(await pages(bot.threadId)).toEqual(each(looked));
  }, 120_000);

  it.each(["past the first scrub", "while the app was killed and started again"])("finishes removing old step names after a reader held the log %s", async (held) => {
    const bot = await newBot("claude", "folder");
    open(bot.instanceId, "end");
    await send(bot);
    await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
    await kill();
    const file = new DatabaseSync(db());
    try {
      // Keep old frames beyond the reach of a few ordinary startup writes.
      file.exec("PRAGMA wal_autocheckpoint=0");
      const update = file.prepare("UPDATE messages SET json=json_set(json,'$.tool.step.folder',?) WHERE thread_id=? AND json_type(json,'$.tool.step')='object'");
      for (let i = 0; i < 128; i++) update.run(FOLDER + i, bot.threadId);
      file.exec("DELETE FROM transcript_index_state WHERE name='step_names_gone'; BEGIN");
      const names = "SELECT json_extract(json,'$.tool.step.folder') AS name FROM messages WHERE thread_id=? AND json_type(json,'$.tool.step')='object'";
      expect(file.prepare(names).get(bot.threadId)?.name).toBe(FOLDER + 127);
      await boot();
      await expect.poll(() => {
        const reader = new DatabaseSync(db(), { readOnly: true });
        try { return reader.prepare("SELECT done FROM transcript_index_state WHERE name='step_names_gone'").get()?.done; }
        finally { reader.close(); }
      }, { timeout: 20_000 }).toBe(1);
      const killed = held !== "past the first scrub";
      if (killed) await kill();
      else await new Promise(resolve => setTimeout(resolve, 6000));
      expect(onDisk(FOLDER)).toBe(true);
      file.exec("ROLLBACK");
      expect(file.prepare(names).get(bot.threadId)?.name).toBeNull();
      if (killed) await boot();
    } finally { file.close(); }
    await expect.poll(() => onDisk(FOLDER), { timeout: 20_000 }).toBe(false);
  }, 120_000);

  it("a step whose own result shows that its name is a password: the server is killed before its end, then before the turn's end", async () => {
    const lists = async (bots: Bot[]) => Object.fromEntries(await Promise.all(bots.map(async (bot, i) => [ENGINES[i], await pages(bot.threadId)] as const)));
    const all = (rows: (engine: string) => object[]) => Object.fromEntries(ENGINES.map((engine) => [engine, each(rows(engine))]));
    const read = (engine: string) => ({ ...did(engine), ...DONE });
    const first = await Promise.all(ENGINES.map((engine) => newBot(engine, "own")));
    for (const bot of first) await send(bot);
    await expect.poll(() => lists(first), { timeout: 40_000 }).toEqual(all((engine) => [read(engine), {}]));
    expect(onDisk(WORD)).toBe(false);
    await kill();
    expect(onDisk(WORD)).toBe(false);
    for (const [i, bot] of first.entries()) expect(stored(bot)).toEqual([read(ENGINES[i]!)]);
    await boot();
    expect(await lists(first)).toEqual(all((engine) => [read(engine), {}]));

    const second = await Promise.all(ENGINES.map((engine) => newBot(engine, "own")));
    for (const bot of second) await send(bot);
    await expect.poll(() => lists(second), { timeout: 40_000 }).toEqual(all((engine) => [read(engine), {}]));
    for (const bot of second) open(bot.instanceId, "open");
    await expect.poll(() => lists(second), { timeout: 40_000 }).toEqual(all((engine) => [read(engine), read(engine)]));
    expect(onDisk(WORD)).toBe(false);
    await kill();
    expect(onDisk(WORD)).toBe(false);
    await boot();
    expect(await lists(second)).toEqual(all((engine) => [read(engine), read(engine)]));
    expect(onDisk(WORD)).toBe(false);
  }, 240_000);
});

/** Every file under a folder that holds one of the made-up names, with the names in it. */
const filesIn = (root: string) => readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
const found = (root: string, files = filesIn(root)) => {
  const out: Record<string, string[]> = {};
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name), names = [...new Set(readFileSync(path).toString("latin1").match(/wren-[a-z]+/g) ?? [])].sort();
    if (names.length) out[relative(root, path).split(sep).join("/")] = names;
  }
  return out;
};
/** What 1.0.26 wrote too, and nothing else: the engine's own record (native/), the record of changes made outside Murage, and in the event log
 * the paths of a call's input (harness/bus.ts loggedAudienceInput). */
const left = (data: string, entries = filesIn(data)) => {
  const files = Object.keys(found(data, entries));
  expect(files.filter((name) => !/^(?:events|native)\/|^outside-state\.jsonl$/.test(name))).toEqual([]);
  for (const name of files.filter((one) => one.startsWith("events/"))) for (const line of readFileSync(join(data, name), "utf8").split("\n").filter(Boolean))
    expect(JSON.stringify({ ...JSON.parse(line), input: undefined })).not.toContain("wren-");
};
const unzip = (archive: string, to: string) => new Promise<void>((done, fail) => yauzl.open(archive, { lazyEntries: true }, (error, zip) => {
  if (error) return fail(error);
  zip.on("entry", (entry: yauzl.Entry) => entry.fileName.endsWith("/") ? zip.readEntry() : zip.openReadStream(entry, (cause, stream) => {
    if (cause) return fail(cause);
    const parts: Buffer[] = [], path = join(to, entry.fileName);
    stream.on("data", (part: Buffer) => parts.push(part)).on("error", fail).on("end", () => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, Buffer.concat(parts)); zip.readEntry(); });
  })).on("end", () => done()).on("error", fail).readEntry();
}));

describe("after the turn", () => {
  // The crash case already boots after killing its gated turns. Restart only if this server has taken more sends.
  beforeAll(async () => {
    if (child && sentSinceBoot) await kill();
    if (!child || child.exitCode !== null || child.signalCode !== null) await boot();
  });
  const bots: Bot[] = [];
  it.each(EVERYWHERE)("%s: the name of a step's file, and its words, are in no database file, log or row", async (engine) => {
    for (const open of ["all", "open"]) {
      const bot = await newBot(engine, open, everywhere(engine).model), live = await watch(bot.threadId);
      bots.push(bot);
      try {
        await send(bot);
        await expect.poll(async () => (await steps(bot)).length, { timeout: 60_000 }).toBeGreaterThan(2);
        await expect.poll(() => busy(bot), { timeout: 60_000 }).toBe(false);
        const read = await pages(bot.threadId);
        expect(Object.values(read).flat(2).flatMap(Object.keys).filter((key) => !FACTS.has(key))).toEqual([]);
        expect(read.window!.length).toBeGreaterThan(2);
        await expect.poll(live.last, { timeout: 10_000 }).toEqual(read);
        live.never();
        if (engine === "fuigo") expect((await steps(bot)).map((m) => m.tool.errorDetails)).toContain("Interrupted when the reply restarted.");
      } finally { live.close(); }
      const data = join(home, ".murage");
      if (process.platform === "win32") {
        // Windows locks live database bytes. Keep every path and stop without a clean shutdown before reading.
        const files = filesIn(data);
        await kill();
        try { left(data, files); } finally { await boot(); }
      } else {
        // Freeze the writer so even a temporary index journal survives from enumeration through the byte scan.
        expect(child!.kill("SIGSTOP")).toBe(true);
        try { left(data); } finally { child!.kill("SIGCONT"); }
      }
    }
  }, 200_000);

  it("nor are they in an export or a backup copy of those chats", async () => {
    for (const bot of bots) for (const format of ["markdown", "json"]) {
      const said = await (await fetch(`${base}/api/threads/${bot.threadId}/export?format=${format}`, { headers })).text();
      expect(said).toContain("Please go on.");
      expect(said).not.toContain("wren-");
    }
    await waitForExit(child!, { signal: "SIGTERM" }); child = undefined;
    const archive = join(home, "backup.zip"), copy = join(home, "copy");
    const ran = spawnSync(process.execPath, [join(SERVER_DIR, "../scripts/installation-recovery.ts"), "backup", "--data-dir", join(home, ".murage"), "--output", archive], { cwd: join(SERVER_DIR, ".."), encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, NODE_ENV: "test" }, timeout: 120_000 });
    expect(ran.status, ran.stderr).toBe(0);
    mkdirSync(copy);
    await unzip(archive, copy);
    const database = readdirSync(copy, { recursive: true }).map(String).find((name) => name.endsWith("messages.db"))!;
    expect(readFileSync(join(copy, database)).includes(bots[0]!.threadId), "setup: the copy has the chats").toBe(true);
    left(join(home, ".murage"));
    left(join(copy, dirname(database)));
    expect(output).not.toContain("wren-");
    await boot();
  }, 200_000);
});
