// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H100 DOWNGRADE GATE (MAIN-RULING 2026-12-11T04:57Z; owner q1026-downgrade; reds go to the lane that wrote them; OPEN NO-OWNER none).
// This checkout's server writes a data folder through its real routes (direct chat, room, project, routine, an engine question answered
// and one left open, backup, Forget), stops cleanly, starts once more and is killed (SIGKILL) inside a turn that cannot end. Then the REAL v1.0.25 server (ffc62f8bb9,
// its own tree, its own module state) opens the folder: it starts, shows the chats, answers a direct message and runs a room turn, and
// 1.0.25's own downgrade check (scripts/installation-recovery.ts memory-downgrade --to 13 on a copy: its read-only preflight refuses on a
// decision_continuations row, held work and the like) and its own backup answer exactly as on a CONTROL folder 1.0.25 wrote through the same
// routes (1.0.25's step back refuses its own memory checkpoint rows). Then this checkout's server opens it again and nothing is lost.
// Blocking on the RC (job downgrade-1025; the memory-core row stays extended): it needs the ffc62f8bb9 tree (DOWNGRADE_1025_OLD_BUILD, a
// .downgrade-1025-old* directory inside this checkout so this checkout's node_modules resolve, or extracted from git history) and FAILS
// without it, never skips.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { GRACEFUL_CLOSE_TIMEOUT_MS } from "../electron/server-child-lifecycle.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { testAgeKeys } from "./testing/backup-fixture.ts";

const OLD_RELEASE = "ffc62f8bb92da768cc1da8b4727a16497d9ccfa8";
const NEW_TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The 1.0.25 tree: DOWNGRADE_1025_OLD_BUILD, else extracted here from this clone's git objects (an RC run with history); a run that has
 * neither fails, never skips. */
const OLD_PATHS = ["server", "shared", "src", "scripts", "electron", "native", "testing", "package.json", "bot-library", "skills-library", "library", "skills", "tsconfig.json"];
let extracted: string | undefined;
function oldTree(): string {
  let given = process.env.DOWNGRADE_1025_OLD_BUILD ?? extracted;
  if (!given) {
    const dir = join(NEW_TREE, `.downgrade-1025-old-${process.pid}`);
    mkdirSync(dir, { recursive: true }); extracted = given = dir;
    const tar = spawnSync("git", ["archive", OLD_RELEASE, ...OLD_PATHS], { cwd: NEW_TREE, maxBuffer: 1 << 30 });
    if (tar.status !== 0) throw new Error(`H100: set DOWNGRADE_1025_OLD_BUILD or run with ${OLD_RELEASE} in git history (never a skip): ${String(tar.stderr).slice(0, 400)}`);
    const untar = spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout });
    if (untar.status !== 0) throw new Error(`H100: extracting ${OLD_RELEASE} failed: ${String(untar.stderr).slice(0, 400)}`);
  }
  const dir = resolve(given);
  if (!dir.startsWith(NEW_TREE + "/") || !/\/\.downgrade-1025-old[^/]*$/.test(dir)) throw new Error(`H100: ${dir} must be a .downgrade-1025-old* directory inside this checkout`);
  if (!existsSync(join(dir, "server", "index.ts")) || !existsSync(join(dir, "scripts", "installation-recovery.ts"))) throw new Error(`H100: ${dir} holds no ${OLD_RELEASE} tree`);
  return dir;
}

type Server = { child: ChildProcess; base: string; headers: Record<string, string>; out: () => string };
type Folder = { root: string; bot: { id: string; threadId: string }; held: { id: string; threadId: string }; asker: { id: string; threadId: string }; room: { id: string; threadId: string }; routine: string;
  project: string; projectView: string; projectLeft: string; profile: { name: string; subject?: string }; kept?: string; backup: string; env: Record<string, string>; before: { direct: string[]; room: string[]; asker: string[]; held: string[] }; browse?: { threadId: string; ids: string[] } };
let root = "", live: Server | undefined;
const started: Server[] = [];
const roots: string[] = [];
const data = () => join(root, ".murage");
afterAll(async () => { for (const server of started) if (server.child.exitCode === null) await waitForExit(server.child, { signal: "SIGKILL" }); for (const dir of roots) await removeTempDir(dir); if (extracted) rmSync(extracted, { recursive: true, force: true }); });

async function boot(tree: string, extra: Record<string, string> = {}, browse = false): Promise<Server> {
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`;
  let output = "";
  const stub = browse ? ["--import", pathToFileURL(browserStub()).href] : [];
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(tree, "server/testing/fake-engine-server-preload.mjs")).href, ...stub, join(tree, "server/index.ts")], {
    cwd: tree, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"], // Keep the child alive until shutdown finishes, as the desktop does.
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: "test", MURAGE_TURN_TRACE: "1", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_ACP_POOL: "1", ...extra },
  });
  child.stdout?.on("data", bytes => { output += bytes; }); child.stderr?.on("data", bytes => { output += bytes; });
  live = { child, base, headers: {}, out: () => output }; started.push(live);
  for (const deadline = Date.now() + 120_000; ;) {
    try { if ((await fetch(base + "/api/health")).ok && output.includes("phase=startup.boot.settled")) break; } catch { /* starting */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`H100: the ${tree === NEW_TREE ? "train" : OLD_RELEASE} server did not start on the folder:\n${output.slice(-6000)}`);
    await new Promise(r => setTimeout(r, 150));
  }
  const proof = await (await fetch(base + "/api/desktop-secret")).json() as { secret: string };
  live.headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  return live;
}
async function stop({ child, out }: Server, signal: "SIGTERM" | "SIGKILL") {
  await waitForExit(child, { signal, graceMs: GRACEFUL_CLOSE_TIMEOUT_MS });
  expect(child.exitCode ?? child.signalCode, `H100 ${signal} exit`).toBe(signal === "SIGTERM" ? 0 : "SIGKILL");
  // The server also exits zero when a cleanup job fails or times out.
  if (signal === "SIGTERM") expect(out().includes("event=server-shutdown step=sealed\n"), "H100 completed shutdown").toBe(true);
}

const api = async (server: Server, method: string, path: string, body?: unknown) => {
  const response = await fetch(server.base + path, { method, headers: { ...server.headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  let parsed: any; try { parsed = JSON.parse(text); } catch { parsed = { text }; }
  return { status: response.status, body: parsed };
};
/** A route the scenario writes through must answer as it does on a healthy server: a setup step, never the gate's assertion. */
const must = (step: string, got: { status: number; body: any }, ok: (status: number) => boolean) => {
  if (!ok(got.status)) throw new Error(`H100 setup ${step}: ${got.status} ${JSON.stringify(got.body).slice(0, 600)}`);
  return got.body;
};
const thread = async (server: Server, threadId: string) => (await api(server, "GET", `/api/threads/${threadId}/messages?limit=500`)).body.messages as any[] ?? [];
const botReplies = (messages: any[]) => messages.filter(m => m.role === "bot" && typeof m.text === "string" && m.text.length > 0).length;
async function replied(server: Server, threadId: string, before: number, step: string) {
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 250)))
    if (botReplies(await thread(server, threadId)) > before) return true;
  return `${step}: no reply in ${threadId}:\n${server.out().slice(-4000)}`;
}
const ids = (messages: any[]) => messages.map(m => String(m.id)).sort();
/** The owner's memory list (the Memory screen's own action), as text: a kept fact is in it or it is not. */
const memoryList = async (server: Server) => JSON.stringify((await api(server, "POST", "/api/memory/action", { action: "list" })).body.records ?? null);
/** The project as its own page reads it: kind, lead and purpose (a start-time repair from the room record keeps a project, but as a
 * "conversation" one: that is a changed project, not a kept one). */
const projectPage = async (server: Server, id: string) => {
  const got = await api(server, "GET", `/api/groups/${id}/project`);
  return `${got.status} mode=${got.body?.settings?.mode} lead=${got.body?.settings?.leadBotId} repaired=${got.body?.settings?.migratedFrom ?? "no"} purpose=${JSON.stringify(got.body?.brief ?? null).includes("Gate project")} withheld=${Boolean(got.body?.legacyTextWithheld)}`;
};
/** The project's stored brief, read from the folder itself (server stopped): a withheld brief is still kept, a lost one is not. */
const storedPurpose = (id: string) => {
  const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true });
  try { return JSON.stringify(db.prepare("SELECT * FROM project_briefs WHERE group_id=? ORDER BY version DESC LIMIT 1").get(id) ?? null).includes("Gate project"); } finally { db.close(); }
};
const KEPT = "The gate bell is brass.", KEPT_OLD = "Written on 1.0.25: the gate lamp is green.";
/** Backups on for the train's folder: setup (a folder outside the data folder, the recipient, its key file) and the pinned age tool. */
function backupOn(): Record<string, string> {
  const keys = testAgeKeys(), control = join(root, "backup-control"), folder = join(root, "backup-folder"), keyFile = join(root, "recovery-key.txt");
  mkdirSync(control, { recursive: true }); mkdirSync(folder, { recursive: true }); writeFileSync(keyFile, keys.identity, { mode: 0o600 });
  writeFileSync(join(control, "backup-status.json"), JSON.stringify({ setup: { on: true, folder, recipient: keys.recipient, keyFile } }));
  return { MURAGE_BACKUP_CONTROL_DIR: control, MURAGE_BACKUP_AGE: keys.ageExecutable };
}

/** The browser task on the train writer: no browser binary runs under --network none, so ONLY the native relay is a stub (as in
 * server/browser-batch-step-1026-api.test.ts): every request it gets is appended to browser-relay.jsonl beside the folder, and the
 * binary check is cut. The route, the mounted browser MCP server, the turn's browser binding and its state file are the train's own. */
const RELAY_LOG = () => join(root, "browser-relay.jsonl");
function browserStub(): string {
  const file = join(root, "browser-stub.mjs");
  writeFileSync(file, `import { readFileSync } from "node:fs"; import { registerHooks } from "node:module";
process.env.MURAGE_AGENT_BROWSER_PATH = process.execPath;
registerHooks({ load(url, context, next) {
  if (url.endsWith("/browser-native-relay.ts")) return { format: "module", shortCircuit: true, source: \`
    import { appendFileSync } from "node:fs";
    export function createNativeBrowser() { return {
      request: async (method, params) => {
        appendFileSync(${JSON.stringify(RELAY_LOG())}, JSON.stringify({ method, name: params?.name ?? null, arguments: params?.arguments ?? null }) + String.fromCharCode(10));
        return method === "tools/list" ? { tools: ["agent_browser_open", "agent_browser_get_title"].map(name => ({ name, inputSchema: { type: "object", properties: {} } })) }
          : { content: [{ type: "text", text: params?.name === "agent_browser_get_title" ? "Gate Page" : params?.name === "agent_browser_open" && JSON.stringify(params?.arguments) === "{}" ? "opened" : "not the gate's open: " + params?.name + " " + JSON.stringify(params?.arguments) }] };
      },
      protected: async () => false, resetStream() {}, input() {}, command: async () => "", connect: async () => "gate-stream", close: async () => {},
    }; }\` };
  if (url.endsWith("/browser-engine.ts")) {
    const source = readFileSync(new URL(url), "utf8").replace("if (browserHostRequiresSandboxBypass({", "if (false && browserHostRequiresSandboxBypass({");
    const start = source.indexOf("export async function verifyAgentBrowserBinary("), end = source.indexOf("export async function ensureChrome(", start);
    if (start < 0 || end < 0) throw new Error("H100 browser stub: anchor changed");
    return { format: "module-typescript", shortCircuit: true, source: source.slice(0, start) + "export async function verifyAgentBrowserBinary() {}\\n" + source.slice(end) };
  }
  return next(url, context);
} });
`);
  return file;
}

/** One fixture engine set per tree: each tree's own fake ACP CLI, so 1.0.25 runs the engine fixture it shipped with. */
const config = (tree: string, held = false, browse = false) => {
  const cli = join(tree, "server/testing/fake-acp-cli.ts");
  const file = join(data(), "config.json");
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
    : { defaultModel: { instanceId: "fixture", model: "fake-acp-model" }, ...(browse ? { features: { browser: true } } : {}) };
  return JSON.stringify({ ...saved, instances: {
    fixture: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1" }, config: { cli, fullAuto: false } },
    asks: { driver: "grokAgent", environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MODE: "fuigo-question", FAKE_ACP_DUMP: join(root, "asks.json") }, config: { cli, fullAuto: false } },
    // a reply with a ```murage-question fence: the bot's question card (the ask_user source, a decision continuation until it is answered)
    fences: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SCRIPT: JSON.stringify([
      { at: 1, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "```murage-question\n" + JSON.stringify(FENCE) + "\n```" } } },
      { at: 30, result: { stopReason: "end_turn" } }]) }, config: { cli, fullAuto: false } },
    // while the writer runs, a prompt held until a gate file that never appears: the kill always lands inside that turn (FAKE_ACP_MODE
    // gated-result, in both trees' fixture); every later opener answers it plainly
    // FAKE_ACP_PROMPT_DUMP is written when the engine takes the prompt, before the held branch (both trees): the kill waits for it
    held: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MCP_READY: "1", ...(held ? { FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: join(root, "held-gate-never"), FAKE_ACP_PROMPT_DUMP: join(root, "held-prompt.json") } : { FAKE_ACP_MODE: "happy" }) }, config: { cli, fullAuto: false } },
    // the browser task (train writer only): the turn calls the first tool of its mounted browser server (fake-custom-tool.ts); every opener answers plainly
    browse: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODE: "happy", ...(browse ? { FAKE_CUSTOM_TOOL_SERVER: "browser", FAKE_CUSTOM_TOOL_LOG: join(root, "browser-tool.jsonl") } : {}) }, config: { cli, fullAuto: false } },
  } });
};
const FENCE = { questions: [{ question: "Which channels should I post the launch note to?", options: [{ label: "Email" }, { label: "Slack" }], multiSelect: true }] };

/** `tree`'s server writes a new data folder through its real routes, stops cleanly, starts once more and is killed. */
async function write(tree: string, given: Record<string, string>, memory: Memory, backups = false): Promise<Folder> {
  root = realpathSync(mkdtempSync(join(tmpdir(), "h100-downgrade-"))); roots.push(root);
  const env = backups ? { ...given, ...backupOn() } : given;
  mkdirSync(data(), { recursive: true }); mkdirSync(join(root, ".fuigo")); writeFileSync(join(root, ".fuigo/auth.json"), "{}");
  // the browser task needs the train's browser feature and route (1.0.25's control has neither stub nor the same modules: train only)
  const browse = tree === NEW_TREE;
  writeFileSync(join(data(), "config.json"), config(tree, true, browse));
  let s = await boot(tree, env, browse);
  const profile = must("profile", await api(s, "PUT", "/api/config", { profile: { name: "Gate profile" } }), st => st === 200).profile;
  if (profile?.name !== "Gate profile") throw new Error("H100 setup: the profile was not saved");
  must("memory on", await api(s, "POST", "/api/memory/action", { action: "configure", mode: memory }), st => st === 200);
  const bot = must("bot", await api(s, "POST", "/api/bots", { name: "Gate bot", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } }), st => st === 201).bot as Folder["bot"];
  must("direct send", await api(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "direct before" }), st => st === 202);
  must("direct reply", { status: await answered(s, bot.threadId, "direct before", "direct") === true ? 200 : 500, body: s.out().slice(-2000) }, st => st === 200);
  const held = must("held bot", await api(s, "POST", "/api/bots", { name: "Gate held", modelSelection: { instanceId: "held", model: "fake-acp-model" } }), st => st === 201).bot as Folder["held"];
  const room = must("room", await api(s, "POST", "/api/groups", { name: "Gate room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } }), st => st < 300).group as Folder["room"];
  must("room send", await api(s, "POST", `/api/groups/${room.id}/messages`, { text: "room before" }), st => st === 202);
  must("room reply", { status: await answered(s, room.threadId, "room before", "room") === true ? 200 : 500, body: s.out().slice(-2000) }, st => st === 200);
  const project = must("project", await api(s, "POST", "/api/projects", { clientId: "h100-gate-project", purpose: "Gate project", mode: "bots", members: [bot.id], leadBotId: bot.id }), st => st < 300).group.id as string;
  const projectView = await projectPage(s, project); if (!projectView.startsWith("200 ")) throw new Error(`H100 setup project page: ${projectView}`);
  const routine = must("routine", await api(s, "POST", "/api/routines", { name: "Gate tick", prompt: "Log the time", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" }), st => st === 201).routine.id as string;
  must("routine run", await api(s, "POST", `/api/routines/${routine}/run`), st => st === 201);
  // questions: one answered, one left open (its turn is still waiting on it when the server stops)
  const asker = must("asker", await api(s, "POST", "/api/bots", { name: "Gate asker", modelSelection: { instanceId: "asks", model: "fake-acp-model" } }), st => st === 201).bot as Folder["asker"];
  must("asker settings", await api(s, "PATCH", `/api/bots/${asker.id}`, { autoApprove: true, autoReview: "enforce", computer: "off" }), st => st === 200);
  const openCard = async (n: number) => {
    must(`ask ${n}`, await api(s, "POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, text: `question ${n}` }), st => st === 202);
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 250))) {
      const card = (await thread(s, asker.threadId)).filter(m => m.kind === "options" && m.card?.requestHandle && !m.card.answered).at(-1);
      if (card) return card;
    }
    throw new Error(`H100 setup ask ${n}: no question card\n${s.out().slice(-4000)}`);
  };
  const first = await openCard(1);
  must("answer", await api(s, "POST", `/api/bots/${asker.id}/respond`, { requestHandle: first.card.requestHandle, action: "answer",
    answers: [{ questionHandle: "q.0", optionHandles: [], other: "SQLite" }, { questionHandle: "q.1", optionHandles: ["o.1.0"] }] }), st => st === 200);
  await openCard(2);
  // the fence question, answered: its continuation row leaves with the answer (the answer's own turn runs on the plain engine, so no new fence opens)
  const fencer = must("fencer", await api(s, "POST", "/api/bots", { name: "Gate fence", modelSelection: { instanceId: "fences", model: "fake-acp-model" } }), st => st === 201).bot as Folder["bot"];
  must("fence ask", await api(s, "POST", `/api/bots/${fencer.id}/messages`, { threadId: fencer.threadId, text: "where should the note go?" }), st => st === 202);
  let fence: any;
  for (const deadline = Date.now() + 60_000; !fence && Date.now() < deadline; await new Promise(r => setTimeout(r, 250)))
    fence = (await thread(s, fencer.threadId)).find(m => m.kind === "options" && m.card?.answerAsSend && !m.card.answered);
  if (!fence) throw new Error(`H100 setup fence: no question card\n${JSON.stringify(await thread(s, fencer.threadId)).slice(-2000)}\n${s.out().slice(-3000)}`);
  must("fence engine", await api(s, "PATCH", `/api/bots/${fencer.id}`, { modelSelection: { instanceId: "fixture", model: "fake-acp-model" } }), st => st === 200);
  must("fence answer", await api(s, "POST", `/api/threads/${fencer.threadId}/respond`, { requestHandle: fence.card.requestHandle, action: "answer", answers: [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }] }), st => st === 200);
  // backup and Forget through their routes; what they answered is kept beside the folder. The train backs up for real (backups on, the
  // pinned age tool, backupOn below); 1.0.25's only backup restarts it into Backup mode, so its control keeps the 409 of a folder never set up.
  let backup = await api(s, "POST", "/api/backup/run", {});
  if (env.MURAGE_BACKUP_CONTROL_DIR) {
    must("backup run", backup, st => st < 300);
    let last: any;
    for (const deadline = Date.now() + 240_000; !last && Date.now() < deadline; await new Promise(r => setTimeout(r, 500))) last = (await api(s, "GET", "/api/backup/status")).body?.lastRun;
    backup = { status: last?.outcome === "proven" ? 200 : 500, body: last ?? "no run ended in 240 s" };
  }
  // the owner's Forget of a phrase on the Memory screen, and the core's notes-forget (an owner action only while the cutover switch is on)
  // the owner's Forget of a remembered fact (the old layer); with the cutover switch on the core owns memory and its notes-forget below is the Forget
  let forget: unknown = memory === "off" ? "memory off" : "core", kept: string | undefined;
  if (memory === "active" && env.MURAGE_MEMCORE !== "1") {
    // a fact the owner keeps: 1.0.25 must show it and the train must still have it after the round trip
    must("remember kept", await api(s, "POST", "/api/memory/action", { action: "remember", actionId: "h100-gate-kept", text: KEPT }), st => st === 200);
    kept = KEPT;
    const saved = must("remember", await api(s, "POST", "/api/memory/action", { action: "remember", actionId: "h100-gate-fact", text: "The shed code is gate juniper." }), st => st === 200).record as { id: string };
    forget = must("forget", await api(s, "POST", "/api/memory/action", { action: "forget", kind: "record", id: saved.id }), st => st === 200);
  }
  const phrase = await api(s, "POST", "/api/memory/action", { action: "notes-forget", phrase: "gate juniper", idempotencyKey: `${Date.now()}-h100-gate` });
  if (env.MURAGE_MEMCORE === "1") must("notes-forget", phrase, st => st === 200);
  // a browser task: the bot's turn calls its browser through POST /api/internal/unified-browser and the train's browser binding
  let browsed: unknown = "train only", browseChat: Folder["browse"];
  if (browse) {
    const browser = must("browse bot", await api(s, "POST", "/api/bots", { name: "Gate browse", modelSelection: { instanceId: "browse", model: "fake-acp-model" } }), st => st === 201).bot as Folder["bot"];
    must("browse settings", await api(s, "PATCH", `/api/bots/${browser.id}`, { browser: true, computer: "off", autoApprove: true }), st => st === 200);
    must("browse send", await api(s, "POST", `/api/bots/${browser.id}/messages`, { threadId: browser.threadId, text: "open the gate page" }), st => st === 202);
    // the turn's own reply carries the tool's answer (fake-custom-tool.ts customToolReply); a greeting or a notice is not it, and neither is
    // "custom tool failed: ..." (the browser step errored) or no answer in time: only the page's own word proves the browser task ran
    // (the relay stub answers "opened" only to agent_browser_open with no arguments, which is all the fixture tool sends, so a step the
    // train sends to another browser tool, or with an address or argument the turn never gave, is not it either)
    let answer: string | undefined;
    for (const deadline = Date.now() + 120_000; answer === undefined && Date.now() < deadline; await new Promise(r => setTimeout(r, 250)))
      answer = (await thread(s, browser.threadId)).find(m => m.role === "bot" && String(m.text).startsWith("custom tool "))?.text;
    expect(answer ?? "no browser answer in 120 s", "the train's browser task answers with the page's word, not a tool error").toBe("custom tool said: opened");
    const calls = existsSync(RELAY_LOG()) ? readFileSync(RELAY_LOG(), "utf8") : "";
    const tool = existsSync(join(root, "browser-tool.jsonl")) ? readFileSync(join(root, "browser-tool.jsonl"), "utf8") : "";
    // the turn made ONE browser step and the relay got exactly that one: an extra or repeated step around it is not the bot's task
    const steps = calls.trim().split("\n").filter(line => line.includes('"method":"tools/call"'));
    expect(steps, `the native relay gets the turn's one open and nothing else\ntool: ${tool.slice(-1500)}\n${s.out().slice(-3000)}`).toEqual(['{"method":"tools/call","name":"agent_browser_open","arguments":{}}']);
    browseChat = { threadId: browser.threadId, ids: ids(await thread(s, browser.threadId)) };
    browsed = { relay: calls.trim().split("\n"), tool: tool.trim().split("\n").map(line => { try { const t = JSON.parse(line); return { tool: t.tool, isError: t.isError, text: String(t.text).slice(0, 200) }; } catch { return line.slice(0, 200); } }) };
  }
  writeFileSync(join(root, "coverage.json"), JSON.stringify({ backup: [backup.status, backup.body], forget, phrase: [phrase.status, phrase.body], browsed }));
  // the chats as they stand before the first stop: a message a train restart loses is still asked of 1.0.25 and of the reopen
  const beforeStop = { direct: ids(await thread(s, bot.threadId)), room: ids(await thread(s, room.threadId)), asker: ids(await thread(s, asker.threadId)) };
  await stop(s, "SIGTERM");
  s = await boot(tree, env, browse);
  must("direct send 2", await api(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "direct before kill" }), st => st === 202);
  must("direct reply 2", { status: await answered(s, bot.threadId, "direct before kill", "direct 2") === true ? 200 : 500, body: s.out().slice(-2000) }, st => st === 200);
  // kill -9 INSIDE a turn: the owner's message is taken and its turn can never end (the gate file never appears)
  const heldBefore = botReplies(await thread(s, held.threadId));
  must("held send", await api(s, "POST", `/api/bots/${held.id}/messages`, { threadId: held.threadId, text: "held when killed" }), st => st === 202);
  for (const deadline = Date.now() + 30_000; !(await thread(s, held.threadId)).some(m => m.text === "held when killed"); await new Promise(r => setTimeout(r, 200)))
    if (Date.now() > deadline) throw new Error(`H100 setup held send: the message never showed\n${s.out().slice(-3000)}`);
  // the engine has the prompt (its prompt dump names it) before the kill: the kill lands inside the turn, never before it reached the engine
  for (const deadline = Date.now() + 30_000; !(existsSync(join(root, "held-prompt.json")) && readFileSync(join(root, "held-prompt.json"), "utf8").includes("held when killed")); await new Promise(r => setTimeout(r, 200)))
    if (Date.now() > deadline) throw new Error(`H100 setup held: the engine never took the held prompt\n${s.out().slice(-3000)}`);
  if (botReplies(await thread(s, held.threadId)) !== heldBefore) throw new Error(`H100 setup held: the held turn answered before the kill: ${JSON.stringify((await thread(s, held.threadId)).map(m => [m.role, m.kind, String(m.text).slice(0, 200)]))}`);
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
  const before = { direct: union(beforeStop.direct, ids(await thread(s, bot.threadId))), room: union(beforeStop.room, ids(await thread(s, room.threadId))), asker: union(beforeStop.asker, ids(await thread(s, asker.threadId))), held: ids(await thread(s, held.threadId)) };
  // the project as the train shows it when the owner leaves: after the owner's Forget (memory active) the train withholds older
  // project text that may quote it (project-records.ts currentReadableProjectBrief, project-forget.ts projectForgetCut)
  const projectLeft = await projectPage(s, project);
  await stop(s, "SIGKILL");
  return { browse: browseChat, profile, root, bot, held, asker, room, routine, project, projectView, projectLeft, kept, env, before, backup: `${backup.body?.outcome ?? backup.status} ${backup.body?.step ?? ""} ${backup.body?.code ?? ""}`.trim() };
}

/** 1.0.25's own downgrade check, run as the owner runs it (its recovery command), on a copy: the step back removes what a restart reads.
 * The command answers one generic line on any refusal, so the same 1.0.25 function on a second copy names the cause (a red names its owner). */
function downgradeCheck(old: string): string {
  return `downgrade ${oldDowngrade(old)}; backup ${oldBackup(old)}`;
}
const oldRun = (old: string, code: string) => {
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  return ran.stdout.match(/CAUSE (.*)/)?.[1] ?? `no answer: ${ran.stderr.slice(-800)}`;
};
/** The refusal and the 1.0.25 functions it came through (two sites throw the same bare MEMORY_SCHEMA_UNSUPPORTED), so a train-only refusal
 * never reads as the control's. */
const caught = `e => console.log("CAUSE " + JSON.stringify({ code: e?.code ?? null, message: String(e?.message).slice(0, 400),
  at: String(e?.stack).split("\\n").slice(1).map(l => l.trim().match(/^at (?:async )?([\\w.<>]+) /)?.[1]).filter(Boolean).slice(0, 4).join("<") }))`;
/** 1.0.25's own backup (its recovery command) of the stopped folder: it refuses any schema object it does not know. */
function oldBackup(old: string): string {
  const check = spawnSync(process.execPath, [join(old, "scripts/installation-recovery.ts"), "backup", "--data-dir", data(), "--output", join(root, `backup-${Date.now()}.zip`)], { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 180_000 });
  if (check.status === 0 && /"ok":\s*true/.test(check.stdout)) return "passes";
  return `refuses ${oldRun(old, `import(${JSON.stringify(pathToFileURL(join(old, "server/installation-archive.ts")).href)}).then(m => m.writeInstallationArchive(${JSON.stringify(data())}, ${JSON.stringify(join(root, "backup-cause.zip"))}))
    .then(() => console.log("CAUSE none"), ${caught})`)}`;
}
function oldDowngrade(old: string, tag = "", prepare = (_copy: string) => {}): string {
  const copy = join(root, `downgrade-copy${tag}`); cpSync(data(), copy, { recursive: true }); prepare(copy);
  const check = spawnSync(process.execPath, [join(old, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", copy, "--to", "13"], { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  if (check.status === 0 && /"ok":\s*true/.test(check.stdout)) return "passes";
  const again = join(root, `downgrade-cause${tag}`); cpSync(data(), again, { recursive: true }); prepare(again);
  return `refuses ${oldRun(old, `import(${JSON.stringify(pathToFileURL(join(old, "server/installation-memory-downgrade.ts")).href)}).then(m => m.downgradeInstallationMemorySchema(${JSON.stringify(again)}, 13))
    .then(() => console.log("CAUSE none"), ${caught})`)}`;
}
/** With memory active 1.0.25's step back stops at its own checkpoint rows (assertCheckpointDowngradeSafe, after the read-only preflight),
 * so the steps after it (v15 -> v14 copy, deny-rule step, removal steps, final validation) never run on either folder and a train-only
 * refusal there would pass on parity. On another copy without those rows (only the checkpoint tables are emptied) the whole step back runs. */
const CHECKPOINT_TABLES = ["memory_checkpoint_exclusions", "memory_checkpoint_publications", "memory_checkpoint_members", "memory_checkpoint_heads"];
function pastCheckpoints(old: string): string {
  return oldDowngrade(old, "-past-checkpoints", copy => {
    const emptied = spawnSync(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
      for (const t of ${JSON.stringify(CHECKPOINT_TABLES)}) if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t)) db.exec("DELETE FROM " + t); db.close();`, join(copy, "messages.db")], { encoding: "utf8", timeout: 60_000 });
    if (emptied.status !== 0) throw new Error(`H100 setup emptying the checkpoint tables: ${emptied.stderr.slice(-800)}`);
  });
}

/** Verdicts kept for the lane's receipts, outside the checkout (H100_EVIDENCE, the job folder), never in the repo tree. */
const evidence = (name: string, text: string) => { if (process.env.H100_EVIDENCE) writeFileSync(join(process.env.H100_EVIDENCE, name), text); };
type Memory = "active" | "off";
const control = new Map<Memory, string>(), controlPast = new Map<Memory, string>();
// With memory active 1.0.25 fills its own checkpoint tables, and its step back refuses them after the read-only preflight (schema.ts:3034);
// with memory off every removal step runs too. Each control is the answer the train's folder must match.
it.each(["active", "off"] as Memory[])("H100 control (memory %s): 1.0.25 writes the same folder through the same routes, and its own checks answer", async memory => {
  const old = oldTree();
  const folder = await write(old, {}, memory);
  // as on the train's folder: 1.0.25 starts on it once (after the kill, its own plain engines) and stops before its checks
  writeFileSync(join(data(), "config.json"), config(old));
  const reader = await boot(old);
  expect.soft((await api(reader, "GET", "/api/config")).body.profile, `1.0.25 keeps its own profile (memory ${memory})`).toEqual(folder.profile);
  await stop(reader, "SIGTERM");
  control.set(memory, downgradeCheck(old)); controlPast.set(memory, pastCheckpoints(old));
  evidence(`control-${memory}.txt`, `${control.get(memory)}\npast checkpoints ${controlPast.get(memory)}\n${readFileSync(join(root, "coverage.json"), "utf8")}`);
  // 1.0.25 steps its own folder all the way back once its own checkpoint rows are gone: parity below is with a pass, not with a refusal
  expect(controlPast.get(memory), "1.0.25's whole step back passes on its own folder past its checkpoint rows").toBe("passes");
}, 300_000);

// The train as it ships, and with the memory core cutover switch on (server/memcore/door.ts:20, MURAGE_MEMCORE=1).
it.each([["as shipped", "active", {}], ["as shipped", "off", {}], ["memcore on", "active", { MURAGE_MEMCORE: "1" }]] as Array<[string, Memory, Record<string, string>]>)("H100 (%s, memory %s): a folder the train wrote opens on the real 1.0.25 (start, chats, a message, a room turn, its downgrade check as on its own folder) and back on the train with nothing lost", async (variant, memory, env) => {
  const old = oldTree();
  expect(control.get(memory), "the control ran first").toBeDefined();
  const folder = await write(NEW_TREE, env, memory, true);
  // the train's own backup (backups on, the pinned age tool) ran on this folder and is proven; soft, so its folder still goes to 1.0.25
  expect.soft(folder.backup, "the train's backup of the folder is proven").toBe("proven naming");
  // The train writes memory format 16 (MAIN-RULING :33312), which 1.0.25 refuses with MEMORY_SCHEMA_NEWER naming the step back
  // `installation-recovery memory-downgrade --to 15`: the owner runs it with the train's own command first, as this does.
  const step = spawnSync(process.execPath, [join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", data(), "--to", "15"], { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  evidence(`stepback-${variant.replace(/ /g, "-")}-${memory}.txt`, `${step.status}\n${step.stdout}\n${step.stderr}`);
  expect({ status: step.status, format: /"memoryFormat":\{"from":16,"to":15\}/.test(step.stdout) }, `the train's step back to 1.0.25 ran: ${step.stderr.slice(0, 600)}`).toEqual({ status: 0, format: true });
  // B: the real 1.0.25 opens the folder with its own fixture engine
  writeFileSync(join(data(), "config.json"), config(old));
  const opened = await boot(old).catch((error: Error) => error.message);
  expect(typeof opened === "string" ? opened : "starts", "1.0.25 starts on the train's folder").toBe("starts");
  let s = opened as Server;
  const oldName = (await api(s, "GET", "/api/config")).body.profile?.name;
  must("profile on 1.0.25", await api(s, "PUT", "/api/config", { profile: { name: "Gate return" } }), st => st === 200);
  expect(((await api(s, "GET", "/api/bots?messages=0")).body.bots as any[]).map(b => b.id), "1.0.25 lists the bots the train wrote").toEqual(expect.arrayContaining([folder.bot.id, folder.asker.id]));
  expect(ids(await thread(s, folder.bot.threadId)), "1.0.25 shows the direct chat").toEqual(expect.arrayContaining(folder.before.direct));
  expect(ids(await thread(s, folder.room.threadId)), "1.0.25 shows the room").toEqual(expect.arrayContaining(folder.before.room));
  expect(ids(await thread(s, folder.asker.threadId)), "1.0.25 shows the question chat").toEqual(expect.arrayContaining(folder.before.asker));
  expect(ids(await thread(s, folder.held.threadId)), "1.0.25 shows the chat whose turn the kill cut").toEqual(expect.arrayContaining(folder.before.held));
  if (folder.browse) expect.soft(ids(await thread(s, folder.browse.threadId)), "1.0.25 shows the browser task's chat").toEqual(expect.arrayContaining(folder.browse.ids));
  expect.soft(await projectPage(s, folder.project), "1.0.25 shows the project").toBe(folder.projectView);
  if (folder.kept) expect.soft(await memoryList(s), "1.0.25 shows the fact the owner kept on the train").toContain(folder.kept);
  // each reply count is taken before its send: the step passes only on a NEW bot reply
  const directBefore = botReplies(await thread(s, folder.bot.threadId));
  const sent = await api(s, "POST", `/api/bots/${folder.bot.id}/messages`, { threadId: folder.bot.threadId, text: "on 1.0.25" });
  expect(sent.status, `1.0.25 takes a direct message: ${JSON.stringify(sent.body)}`).toBe(202);
  expect(await replied(s, folder.bot.threadId, directBefore, "1.0.25 answers the direct message"), "1.0.25 answers the direct message").toBe(true);
  const roomBefore = botReplies(await thread(s, folder.room.threadId));
  const roomSent = await api(s, "POST", `/api/groups/${folder.room.id}/messages`, { text: "room on 1.0.25" });
  expect(roomSent.status, `1.0.25 takes a room message: ${JSON.stringify(roomSent.body)}`).toBe(202);
  expect(await replied(s, folder.room.threadId, roomBefore, "1.0.25 runs the room turn"), "1.0.25 runs the room turn").toBe(true);
  const onOld = { direct: ids(await thread(s, folder.bot.threadId)), room: ids(await thread(s, folder.room.threadId)) };
  await stop(s, "SIGTERM");
  // 1.0.25's downgrade check answers on the train's folder exactly as on a folder 1.0.25 wrote itself: the train adds no refusal
  const verdict = downgradeCheck(old), past = pastCheckpoints(old);
  evidence(`train-${variant.replace(/\W/g, "")}-${memory}.txt`, `${verdict}\npast checkpoints ${past}\n${readFileSync(join(folder.root, "coverage.json"), "utf8")}`);
  // soft: a refusal here is its own red, and the round trip below still runs (each red names its own line and owner)
  expect.soft(verdict, "1.0.25's downgrade check answers as on its own folder").toBe(control.get(memory));
  expect.soft(past, "1.0.25's whole step back passes on the train's folder past its checkpoint rows").toBe(controlPast.get(memory));
  // the owner keeps a fact while on 1.0.25 (after its checks, as the control's folder never had one)
  if (memory === "active") {
    s = await boot(old);
    must("remember on 1.0.25", await api(s, "POST", "/api/memory/action", { action: "remember", actionId: "h100-gate-old", text: KEPT_OLD }), st => st === 200);
    await stop(s, "SIGTERM");
  }
  // C: the train opens it again and nothing is lost
  writeFileSync(join(data(), "config.json"), config(NEW_TREE));
  s = await boot(NEW_TREE, folder.env);
  const reopened = (await api(s, "GET", "/api/config")).body.profile;
  expect.soft({ oldName, name: reopened?.name, sameSubject: reopened?.subject === folder.profile.subject }, `the owner profile survives both switches (memory ${memory})`)
    .toEqual({ oldName: folder.profile.name, name: "Gate return", sameSubject: true });
  expect(ids(await thread(s, folder.bot.threadId)), "the train keeps every direct message").toEqual(expect.arrayContaining(onOld.direct));
  expect(ids(await thread(s, folder.room.threadId)), "the train keeps every room message").toEqual(expect.arrayContaining(onOld.room));
  expect(ids(await thread(s, folder.asker.threadId)), "the train keeps the question chat").toEqual(expect.arrayContaining(folder.before.asker));
  expect(ids(await thread(s, folder.held.threadId)), "the train keeps the chat whose turn the kill cut").toEqual(expect.arrayContaining(folder.before.held));
  expect(((await api(s, "GET", "/api/routines")).body.routines as any[] ?? []).map(r => r.id), "the train keeps the routine").toContain(folder.routine);
  if (folder.browse) expect(ids(await thread(s, folder.browse.threadId)), "the train keeps the browser task's chat").toEqual(expect.arrayContaining(folder.browse.ids));
  // the train shows the project as it did when the owner left it: purpose shown with no Forget, withheld after the owner's Forget
  expect(folder.projectLeft, "the train's project before the step back (withheld only after the owner's Forget)")
    .toBe(folder.projectView.replace(/purpose=true withheld=false$/, memory === "active" ? "purpose=false withheld=true" : "purpose=true withheld=false"));
  expect(await projectPage(s, folder.project), "the train keeps the project").toBe(folder.projectLeft);
  if (folder.kept) expect(await memoryList(s), "the train keeps the fact kept before 1.0.25").toContain(folder.kept);
  if (memory === "active") expect(await memoryList(s), "the train keeps the fact kept on 1.0.25").toContain(KEPT_OLD);
  await stop(s, "SIGTERM");
  // withheld is not lost: the brief with its purpose is still in the folder after the round trip
  expect(storedPurpose(folder.project), "the train's folder still holds the project's purpose").toBe(true);
}, 400_000);

/** A setup send is answered only by a bot reply stored after the owner's own row: a bot greets on creation, so a reply count can pass before the turn. */
async function answered(server: Server, threadId: string, text: string, step: string) {
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 250))) {
    const messages = await thread(server, threadId), sent = messages.findLastIndex(m => m.role === "user" && m.text === text);
    if (sent >= 0 && botReplies(messages.slice(sent + 1)) > 0) return true;
  }
  return `${step}: no reply to "${text}" in ${threadId}:\n${server.out().slice(-4000)}`;
}
