// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H100 DOWNGRADE GATE, 1.0.27 back to 1.0.26 (owner cl-1027-stepback26). This checkout's server writes a data folder through its real routes,
// the app's own step back (memory-downgrade --to 16) prepares it, the REAL 1.0.26 server (8dc61e57d1, its own tree) opens it, answers a
// message and takes a Forget, and this checkout's server opens it again: nothing is lost and no forgotten word is back. Also with a Forget
// that was killed right after its commit, and with a message still queued. Three rows go back to the REAL 1.0.25 (ffc62f8bb9,
// DOWNGRADE_1025_OLD_BUILD, found the same way): what the owner read as not sent is not sent there.
// It needs the 8dc61e57d1 tree (DOWNGRADE_1026_OLD_BUILD, a .downgrade-1026-old* directory inside this checkout so this checkout's
// node_modules resolve, or extracted from git history) and FAILS without it, never skips.
import { extractDowngrade } from "./testing/extract-downgrade.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { stepBackFiles } from "./testing/step-back-files.ts";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { GRACEFUL_CLOSE_TIMEOUT_MS } from "../electron/server-child-lifecycle.mjs";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fixture } from "./decision/fixture.ts";
import { DatabaseSync } from "node:sqlite";
import { forgottenLineKeys } from "./memory/line-keys.ts";
import { heldLineKeys, keepLineForgetRequester } from "./memory/restore.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeFollowUp } from "./follow-up-store.ts";
import { refusedSends, openRefusedSends, refusedSendsPath } from "./refused-sends.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";
import { ProducerApprovalQueue } from "./narrow-denials.ts";
import { ADDON_VERSION, exclusionAddonPath, HANDLE_FUNCTIONS, WINDOWS_NATIVE_FUNCTIONS } from "./engine-exclusion.ts";

const OLD_RELEASES = { "1.0.26": "8dc61e57d1fc7c122222a95b34d2db471e79e70f", "1.0.25": "ffc62f8bb92da768cc1da8b4727a16497d9ccfa8" };
const NEW_TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extracted = new Map<string, string>();
function oldTree(version: keyof typeof OLD_RELEASES = "1.0.26"): string {
  const tag = version.replace("1.0.", "10"), OLD_RELEASE = OLD_RELEASES[version], OLD_BUILD = `DOWNGRADE_${tag}_OLD_BUILD`;
  let given = process.env[OLD_BUILD] ?? extracted.get(version);
  if (!given) {
    given = extractDowngrade(NEW_TREE, tag, OLD_RELEASE);
    extracted.set(version, given);
  }
  const dir = resolve(given);
  const inside = relative(NEW_TREE, dir);
  if (inside.split(sep)[0] === ".." || isAbsolute(inside) || !basename(dir).startsWith(`.downgrade-${tag}-old`)) throw new Error(`H100: ${dir} must be a .downgrade-${tag}-old* directory inside this checkout`);
  if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version !== version) throw new Error(`H100: ${dir} is not the ${version} tree`);
  return dir;
}

type Server = { child: ChildProcess; base: string; headers: Record<string, string>; out: () => string };
type Bot = { id: string; threadId: string };
let root = "";
const started: Server[] = [], roots: string[] = [];
const data = () => join(root, ".murage");
afterAll(async () => {
  for (const server of started) if (server.child.exitCode === null) await waitForExit(server.child, { signal: "SIGKILL" });
  for (const dir of roots) await removeTempDir(dir);
  for (const dir of extracted.values()) rmSync(dir, { recursive: true, force: true });
});

const PROMPT = () => join(root, "prompt.json");
/** Starts `tree`'s server on the folder with that tree's own fake engine; `held`: the engine takes a prompt and never answers it. */
async function boot(tree: string, { held = false, env = {}, script, engines = {} }: { held?: boolean; env?: Record<string, string>; script?: object[]; engines?: Record<string, Record<string, string>> } = {}): Promise<Server> {
  rmSync(PROMPT(), { force: true });
  const file = join(data(), "config.json"), saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { defaultModel: { instanceId: "fixture", model: "fake-acp-model" } };
  writeFileSync(file, JSON.stringify({ ...saved, instances: { fixture: { driver: "fuigoAgent", config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: false },
    environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_PROMPT_DUMP: PROMPT(), ...(held ? { FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: join(root, "gate-never") } : script ? { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT: JSON.stringify(script) } : { FAKE_ACP_MODE: "happy" }) } },
    // engines that take a second message into a running turn
    ...Object.fromEntries(Object.entries(engines).map(([name, own]) => [name, { driver: "grokAgent", config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: true },
      environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_INTERJECT: "fallback", FAKE_ACP_RPC_FULL_LOG: join(root, `${name}.rpc`), ...own } }])) } }));
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(tree, "server/testing/fake-engine-server-preload.mjs")).href, join(tree, "server/index.ts")], {
    cwd: tree, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: "test", MURAGE_TURN_TRACE: "1", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_ACP_POOL: "1", ...env },
  });
  child.stdout?.on("data", bytes => { output += bytes; }); child.stderr?.on("data", bytes => { output += bytes; });
  const server: Server = { child, base, headers: {}, out: () => output }; started.push(server);
  for (const deadline = Date.now() + 120_000; ;) {
    try { if ((await fetch(base + "/api/health")).ok && output.includes("phase=startup.boot.settled")) break; } catch { /* starting */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`H100: the ${tree === NEW_TREE ? "current" : "older"} server did not start on the folder:\n${output.slice(-6000)}`);
    await new Promise(r => setTimeout(r, 150));
  }
  server.headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(base + "/api/desktop-secret")).json() as { secret: string }).secret };
  return server;
}
async function stop({ child }: Server) {
  await waitForExit(child, { signal: "SIGTERM", graceMs: GRACEFUL_CLOSE_TIMEOUT_MS });
  // Windows has no stop signal a server can answer: there it is ended as it stands
  expect(child.exitCode ?? child.signalCode, "H100 clean stop").toBe(process.platform === "win32" ? "SIGTERM" : 0);
}
const api = async (server: Server, method: string, path: string, body?: unknown) => {
  const response = await fetch(server.base + path, { method, headers: { ...server.headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
/** A step the row needs, on a healthy server: its failure is a setup failure, never the row's assertion. */
async function must(server: Server, method: string, path: string, body?: unknown) {
  const got = await api(server, method, path, body);
  if (got.status >= 300) throw new Error(`H100 setup ${method} ${path}: ${got.status} ${JSON.stringify(got.body).slice(0, 600)}`);
  return got.body;
}
const messages = async (server: Server, bot: Bot) => (await must(server, "GET", `/api/threads/${bot.threadId}/messages?limit=500`)).messages as any[];
const ids = (list: any[]) => list.map(m => String(m.id));
async function until<T>(what: string, server: Server, read: () => Promise<T | undefined | false>): Promise<T> {
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 200))) { const got = await read(); if (got) return got; }
  throw new Error(`H100 ${what}: not in 120 s\n${server.out().slice(-4000)}`);
}
/** The owner's message goes in and a reply stored after it comes back. */
async function talk(server: Server, bot: Bot, text: string) {
  await must(server, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  await until(`the reply to "${text}"`, server, async () => {
    const list = await messages(server, bot), sent = list.findLastIndex(m => m.role === "user" && m.text === text);
    return sent >= 0 && list.slice(sent + 1).some(m => m.role === "bot" && m.text);
  });
}
const memory = (server: Server, body: Record<string, unknown>) => must(server, "POST", "/api/memory/action", body);
const memories = async (server: Server) => JSON.stringify((await memory(server, { action: "list" })).records);
const remember = async (server: Server, actionId: string, text: string) => (await memory(server, { action: "remember", actionId, text })).record.id as string;

const KEPT = "The gate bell is brass.", CUT = "The shed code is gate juniper.", GONE_ON_26 = "The boat key hangs behind gate fennel.";
const NOTES = [KEPT, CUT, GONE_ON_26].map(line => `- ${line}`);
/** The bot's own notebook, as files: every line of it in the folder. */
const notebook = (bot: Bot) => readFileSync(join(data(), "workspaces", bot.id, "MEMORY.md"), "utf8");
/** A new folder with one bot, a chat, three remembered facts and a notebook that holds the same three lines. */
async function write(server: Server) {
  await memory(server, { action: "configure", mode: "active" });
  const bot = (await must(server, "POST", "/api/bots", { name: "Gate bot", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).bot as Bot;
  const facts = { kept: await remember(server, "gate-kept", KEPT), cut: await remember(server, "gate-cut", CUT), on26: await remember(server, "gate-on26", GONE_ON_26) };
  const file = join(data(), "workspaces", bot.id, "MEMORY.md");
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `# Memory\n\n${NOTES.join("\n")}\n`);
  return { bot, facts };
}
function folder() {
  root = realpathSync(mkdtempSync(join(tmpdir(), "h100-downgrade-1026-"))); roots.push(root);
  mkdirSync(data(), { recursive: true }); mkdirSync(join(root, ".fuigo")); writeFileSync(join(root, ".fuigo/auth.json"), "{}");
}
/** What the button runs: this version's recovery command, --to 16. */
function prepare() {
  const ran = spawnSync(process.execPath, [join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", data(), "--to", "16"], { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  expect({ status: ran.status, answer: ran.stdout.trim() }, `the step back to 1.0.26: ${ran.stderr.slice(0, 600)}`)
    .toEqual({ status: 0, answer: JSON.stringify({ ok: true, operation: "memory-step-back", memoryFormat: { from: 16, to: 16 } }) });
}
it("H100 1.0.26: a folder this version wrote is left as it is, 1.0.26 answers a message and takes a Forget on it, and this version opens it again with nothing lost and nothing back", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot, facts } = await write(s);
  await talk(s, bot, "before the step back");
  const before = ids(await messages(s, bot));
  await stop(s);
  const expected = stepBackFiles(data(), true);
  prepare();
  expect(stepBackFiles(data()), "the step back rewrites nothing 1.0.26 can read").toEqual(expected);

  s = await boot(old);
  expect(ids(await messages(s, bot)), "1.0.26 shows the chat").toEqual(expect.arrayContaining(before));
  expect(await memories(s), "1.0.26 shows the memories").toContain(KEPT);
  await talk(s, bot, "written on 1.0.26");
  await memory(s, { action: "forget", kind: "record", id: facts.on26 });
  const on26 = ids(await messages(s, bot));
  await stop(s);

  for (const start of ["first", "second"]) {
    s = await boot(NEW_TREE);
    expect(ids(await messages(s, bot)), `the ${start} start keeps every message`).toEqual(expect.arrayContaining([...before, ...on26]));
    const list = await memories(s);
    expect({ kept: list.includes(KEPT), forgotten: list.includes("fennel"), notebook: notebook(bot) }, `the ${start} start keeps the memories, and the Forget made on 1.0.26 stays`)
      .toEqual({ kept: true, forgotten: false, notebook: `# Memory\n\n${NOTES.slice(0, 2).join("\n")}\n` });
    await stop(s);
  }
}, 600_000);

it("H100 1.0.26: a file a step read and a folder it looked in are in no row: 1.0.26 opens the chat and names neither, and neither does this version after it", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE, { script: [
    { at: 0, update: { sessionUpdate: "tool_call", toolCallId: "a1", kind: "read", title: "Working on it", rawInput: { directory: "marigoldbay" } } },
    { at: 20, update: { sessionUpdate: "tool_call_update", toolCallId: "a1", status: "completed", content: [] } },
    { at: 30, update: { sessionUpdate: "tool_call", toolCallId: "a2", kind: "read", title: "Working on it", rawInput: { path: "marigoldbay/plan.md" } } },
    { at: 50, update: { sessionUpdate: "tool_call_update", toolCallId: "a2", status: "completed", content: [] } },
    { at: 60, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } } }, { at: 80, result: { stopReason: "end_turn" } }] });
  const bot = (await must(s, "POST", "/api/bots", { name: "Gate bot", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).bot as Bot;
  await talk(s, bot, "look in the folder");
  await until("the turn's end", s, async () => (await messages(s, bot)).some(m => m.tool?.step?.ended === "done") && !(await must(s, "GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id)?.busy);
  await stop(s);
  prepare();
  s = await boot(old);
  const steps = async () => (await messages(s, bot)).filter(m => m.kind === "activity" && m.tool?.name === "Working on it");
  const before = await steps();
  await stop(s);
  expect(before.map(m => m.tool.ok), "1.0.26 shows the steps").toEqual([true, true]);
  expect(JSON.stringify(before)).not.toMatch(/marigoldbay|"folder"|"file"/);
  s = await boot(NEW_TREE);
  const after = await steps();
  await stop(s);
  expect(after.map(m => m.tool.step), "back here the steps have their time and ending").toEqual([1, 2].map(() => ({ endedAt: expect.any(Number), ended: "done" })));
}, 300_000);

it("H100 1.0.26: a Forget killed right after its commit is finished by the step back, so 1.0.26 never gives a bot the forgotten words, and they do not come back here", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot, facts } = await write(s);
  await talk(s, bot, "before the step back");
  const before = ids(await messages(s, bot));
  await stop(s);
  s = await boot(NEW_TREE, { env: { NODE_OPTIONS: `--import ${pathToFileURL(join(NEW_TREE, "server/testing/forgetblank-1025-preload.mjs")).href}`, FORGETBLANK_AT: "after:0" } });
  await memory(s, { action: "forget", kind: "record", id: facts.cut }).catch(() => undefined);
  await waitForExit(s.child, { graceMs: 30_000 });
  expect({ point: s.out().includes("FORGETBLANK-POINT after:0"), notebook: notebook(bot).includes(CUT) }, "setup: killed after the Forget's commit, before its notebook pass").toEqual({ point: true, notebook: true });
  prepare();
  const clean = `# Memory\n\n${[NOTES[0], NOTES[2]].join("\n")}\n`;
  expect(notebook(bot), "the step back finishes the Forget, and takes only that line").toBe(clean);

  s = await boot(old);
  await talk(s, bot, "what do you know?");
  const prompt = readFileSync(PROMPT(), "utf8");
  expect({ kept: prompt.includes(KEPT), forgotten: prompt.includes("juniper"), listed: (await memories(s)).includes("juniper") }, "what 1.0.26 gives the bot").toEqual({ kept: true, forgotten: false, listed: false });
  const on26 = ids(await messages(s, bot));
  await stop(s);

  s = await boot(NEW_TREE);
  expect(ids(await messages(s, bot)), "this version keeps every message").toEqual(expect.arrayContaining([...before, ...on26]));
  const list = await memories(s);
  expect({ kept: list.includes(KEPT), forgotten: list.includes("juniper"), notebook: notebook(bot) }, "the Forget stays").toEqual({ kept: true, forgotten: false, notebook: clean });
  await stop(s);
}, 600_000);

it("H100 1.0.26: a Forget during a turn whose server was killed: what that turn's engine writes after the step back is taken out by 1.0.26", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot, facts } = await write(s);
  await talk(s, bot, "before the long job");
  await stop(s);
  s = await boot(NEW_TREE, { held: true });
  await must(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "a long job" });
  await until("the engine takes the message", s, async () => existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes("a long job"));
  await memory(s, { action: "forget", kind: "record", id: facts.cut });
  const kept = () => { const db = new DatabaseSync(join(data(), "messages.db"), { readOnly: true }); try { return db.prepare("SELECT name FROM transcript_index_state WHERE name GLOB 'forget_kept_1026:*'").all().length; } finally { db.close(); } };
  expect({ kept: kept() > 0, notebook: notebook(bot).includes("juniper") }, "setup: the running turn owes a pass").toEqual({ kept: true, notebook: false });
  await waitForExit(s.child, { signal: "SIGKILL" });
  prepare();
  const file = join(data(), "workspaces", bot.id, "MEMORY.md");
  writeFileSync(file, `${readFileSync(file, "utf8")}- ${CUT}\n`);
  s = await boot(old);
  const text = notebook(bot);
  await stop(s);
  expect({ kept: text.includes(KEPT), cut: text.includes("juniper") }).toEqual({ kept: true, cut: false });
}, 600_000);

it("H100 1.0.26: a line that begins with a long number is forgotten during a turn, the owner then saves one that differs only by its number, the server is killed: 1.0.26 keeps the owner's line", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot } = await write(s);
  const id = await remember(s, "gate-number", "60418. Gate code");
  await talk(s, bot, "before the long job");
  await stop(s);
  s = await boot(NEW_TREE, { held: true });
  await must(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "a long job" });
  await until("the engine takes the message", s, async () => existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes("a long job"));
  await memory(s, { action: "forget", kind: "record", id });
  expect(inDatabase(db => db.prepare("SELECT name FROM transcript_index_state WHERE name GLOB 'forget_kept_1026:*'").all().length), "setup: the running turn owes a pass").toBeGreaterThan(0);
  const read = await must(s, "GET", `/api/bots/${bot.id}/memory`);
  await must(s, "PUT", `/api/bots/${bot.id}/memory`, { text: `${notebook(bot)}93752. Gate code\n`, baseRevision: read.revision });
  expect(notebook(bot), "setup: the owner's line is saved").toContain("93752. Gate code");
  await waitForExit(s.child, { signal: "SIGKILL" });
  prepare();
  s = await boot(old);
  const text = notebook(bot);
  await stop(s);
  expect({ kept: text.includes(KEPT), owner: text.includes("93752. Gate code") }).toEqual({ kept: true, owner: true });
}, 600_000);

it("H100 1.0.26: a message still queued at the step back is there once on 1.0.26 and once back here", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE, { held: true });
  const { bot } = await write(s);
  await must(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "a long job" });
  await until("the engine takes the first message", s, async () => existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes("a long job"));
  await must(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the queued line", noSteer: true });
  const places = async (server: Server) => {
    const queue = ((await must(server, "GET", "/api/bots?view=sidebar")).pendingSends ?? []) as any[];
    const chat = (await messages(server, bot)).filter(m => m.role === "user");
    return (text: string) => ({ queued: JSON.stringify(queue).split(JSON.stringify(text)).length - 1, sent: chat.filter(m => m.text === text).length });
  };
  expect((await places(s))("the queued line"), "setup: queued, not sent").toEqual({ queued: 1, sent: 0 });
  await stop(s);
  const expected = stepBackFiles(data(), true);
  prepare();
  expect(stepBackFiles(data()), "the step back leaves the queue as it is").toEqual(expected);

  const seen: Array<{ queued: number; sent: number }> = [];
  for (const [name, tree] of [["1.0.26", old], ["this version", NEW_TREE]] as const) {
    s = await boot(tree);
    await new Promise(r => setTimeout(r, 5_000));
    const at = await places(s), line = at("the queued line"), first = at("a long job");
    expect({ line: line.queued + line.sent, first: first.queued + first.sent }, `${name} holds each message once: ${JSON.stringify({ line, first })}`).toEqual({ line: 1, first: 1 });
    seen.push(line);
    if (process.env.H100_EVIDENCE) writeFileSync(join(process.env.H100_EVIDENCE, "queued.json"), JSON.stringify(seen));
    await stop(s);
  }
}, 600_000);

it("H100 1.0.26: a message the owner was told was not sent stays Not sent after the step back, and 1.0.26 does not send it", async () => {
  const old = oldTree(); folder();
  // another program takes the database right after the message is stored, so its refusal cannot be written there and is kept beside the folder
  const seam = join(root, "seam.mjs");
  writeFileSync(seam, LOCK_AFTER_COMMIT_SOURCE.replaceAll("process.env.MURAGE_DATA_DIR", JSON.stringify(data())));
  let s = await boot(NEW_TREE, { env: { NODE_OPTIONS: `--import ${pathToFileURL(seam).href}` } });
  const { bot } = await write(s);
  await talk(s, bot, "before the refusal");
  const text = "the line that was not sent";
  armLockAfterCommit(data(), "INSERT INTO owner_sends", 120_000, "gate");
  await new Promise(r => setTimeout(r, 200));
  const answer = await api(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: "gate-refused-send-01" });
  expect({ lock: lockAfterCommitLog(data()), status: answer.status, unsure: answer.body?.code === "send_unconfirmed" }, "setup: the owner reads that it was not sent").toEqual({ lock: ["taken gate"], status: 503, unsure: false });
  await waitForExit(s.child, { signal: "SIGKILL" });
  rmSync(join(data(), "lock-after-commit.json"), { force: true });
  const row = (folder: string) => { const db = new DatabaseSync(join(folder, "messages.db")); try { return db.prepare("SELECT status FROM owner_sends WHERE send_id='gate-refused-send-01'").all().map(sent => sent.status).join(); } finally { db.close(); } };
  expect(row(data()), "setup: the database does not have the refusal").toBe("sending");
  // the same folder once more, for the step back to 1.0.25
  const copy = join(root, "copy25", ".murage");
  cpSync(data(), copy, { recursive: true, filter: from => !/lease/.test(basename(from)) }); cpSync(refusedSendsPath(data()), refusedSendsPath(copy));
  const to25 = spawnSync(process.execPath, [join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", copy, "--to", "15"], { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  prepare();
  s = await boot(old);
  await new Promise(r => setTimeout(r, 5_000));
  const list = await messages(s, bot), waiting = ((await must(s, "GET", "/api/bots?view=sidebar")).pendingSends ?? []) as any[];
  expect({ asked: existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes(text), lines: list.filter(m => m.text === text).length, row: row(data()), chips: JSON.stringify(waiting).split(JSON.stringify(text)).length - 1 }, "1.0.26 holds it as Not sent")
    .toEqual({ asked: false, lines: 0, row: "refused", chips: 1 });
  expect({ status: to25.status, row: row(copy) }, `the step back to 1.0.25: ${to25.stderr.slice(0, 600)}`).toEqual({ status: 0, row: "refused" });
  // Send again on the chip is the owner's word: it goes out once there
  await must(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: "gate-refused-send-01", resend: true, actionId: "gate-press-again-01" });
  await until("the message goes out after Send again", s, async () => (await messages(s, bot)).filter(m => m.role === "user" && m.text === text).length === 1);
  await stop(s);
  expect({ readable: openRefusedSends(data()), ids: refusedSends().ids }, "nothing is left to hold a second time").toEqual({ readable: true, ids: [] });
}, 600_000);

it("H100 1.0.26: a room message killed right after it was taken out of its queue is shown as Not sent there, never sent by itself, and so it stays back here", async () => {
  const old = oldTree(); folder();
  const seam = join(root, "seam.mjs");
  writeFileSync(seam, LOCK_AFTER_COMMIT_SOURCE.replaceAll("process.env.MURAGE_DATA_DIR", JSON.stringify(data())));
  let s = await boot(NEW_TREE, { held: true, env: { NODE_OPTIONS: `--import ${pathToFileURL(seam).href}` } });
  const { bot } = await write(s);
  const room = (await must(s, "POST", "/api/groups", { name: "Gate room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as Bot;
  const text = "the room line that was taken out", sendId = "gate-room-claimed-01", post = (body: object) => must(s, "POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, ...body });
  await post({ text: "a long job in the room" });
  await until("the engine takes the first message", s, async () => existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes("a long job in the room"));
  expect((await post({ text, sendId })).queued, "setup: it waits").toBe(true);
  armLockAfterCommit(data(), "UPDATE room_requests SET state='running'", -1, "gate-room");
  await new Promise(r => setTimeout(r, 200));
  writeFileSync(join(root, "gate-never"), ""); // the first job ends by itself: since 3fadf193d37 a Stop leaves the waiting message unsent, so only that takes it out
  await waitForExit(s.child, { graceMs: 60_000 });
  expect(lockAfterCommitLog(data()), "setup: killed at the claim").toEqual(["killed gate-room"]);
  rmSync(join(data(), "lock-after-commit.json"), { force: true });
  const state = () => { const db = new DatabaseSync(join(data(), "messages.db")); try { return db.prepare("SELECT state FROM room_requests WHERE verb='owner_send' AND send_id=?").all(sendId).map(sent => sent.state).join(); } finally { db.close(); } };
  expect(state(), "setup: taken out, not closed").toBe("running");
  prepare();
  for (const [name, tree] of [["1.0.26", old], ["this version", NEW_TREE]] as const) {
    s = await boot(tree);
    await new Promise(r => setTimeout(r, 5_000));
    const list = await messages(s, room), waiting = ((await must(s, "GET", "/api/bots?view=sidebar")).pendingSends ?? {})[room.threadId] ?? [];
    expect({ asked: existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes(text), lines: list.filter(m => m.text === text).length, state: state(), chips: waiting.filter((chip: any) => chip.text === text && chip.state === "refused").length }, `${name} holds it as Not sent`)
      .toEqual({ asked: false, lines: 0, state: "failed", chips: 1 });
    if (tree === NEW_TREE) {
      await post({ text, sendId, resend: true, actionId: "gate-room-press-01" });
      await until("the message goes out after Send again", s, async () => (await messages(s, room)).filter(m => m.role === "user" && m.text === text).length === 1);
    }
    await stop(s);
  }
}, 600_000);

const inDatabase = <T>(work: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(data(), "messages.db")); try { return work(db); } finally { db.close(); } };
/** What this version keeps of second messages (follow-up-store.ts). */
const followUpRecords = (db: DatabaseSync) => db.prepare("SELECT name FROM transcript_index_state WHERE name LIKE 'follow_up_1029:%' ORDER BY name").all().map(row => JSON.parse(String(row.name).split("\n")[1]!) as { state: string });
const archiveCommand = (tree: string, ...args: string[]) => {
  const ran = spawnSync(process.execPath, [join(tree, "scripts/installation-recovery.ts"), ...args], { cwd: tree, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  expect(ran.status, `${args[0]}: ${ran.stderr.slice(0, 800)}`).toBe(0);
  return JSON.parse(ran.stdout);
};
it("H100 1.0.26: a second message sent while the bot was working is held once there, as Not sent or as one that may not have reached the bot; 1.0.26 sends neither, and stepping forward again brings neither back", async () => {
  const old = oldTree(); folder();
  const seam = join(root, "seam.mjs"), gate = join(root, "gate-second");
  writeFileSync(seam, LOCK_AFTER_COMMIT_SOURCE.replaceAll("process.env.MURAGE_DATA_DIR", JSON.stringify(data())));
  // both turns run; `ends` fails once its gate opens, `runs` never ends
  const engines = { ends: { FAKE_ACP_MODE: "gated-result:error", FAKE_ACP_PROMPT_GATE: gate, FAKE_ACP_INTERJECT: "late-error", FAKE_ACP_LATE_ECHO_MS: "13000" }, runs: { FAKE_ACP_MODE: "gated-result:error", FAKE_ACP_PROMPT_GATE: join(root, "gate-never") } };
  const calm = { ends: { FAKE_ACP_MODE: "happy" }, runs: { FAKE_ACP_MODE: "happy" } };
  let s = await boot(NEW_TREE, { engines, env: { NODE_OPTIONS: `--import ${pathToFileURL(seam).href}`, MURAGE_FUIGO_FALLBACK_GRACE_MS: "500" } });
  const asked = (engine: string, text: string) => (existsSync(join(root, `${engine}.rpc`)) ? readFileSync(join(root, `${engine}.rpc`), "utf8") : "").split("\n").filter(line => line.includes('"session/prompt"') && line.includes(text)).length;
  const words = { ends: "the second line that waits", runs: "the second line nobody can say" } as const, chats = {} as Record<keyof typeof words, Bot>;
  for (const engine of ["runs", "ends"] as const) {
    await until(`${engine} has a version`, s, async () => (await must(s, "GET", "/api/instances?fresh=1")).instances.find((one: any) => one.instanceId === engine)?.snapshot?.version);
    const bot = chats[engine] = (await must(s, "POST", "/api/bots", { name: `Gate ${engine}`, modelSelection: { instanceId: engine, model: "fake-acp-model" } })).bot as Bot;
    await must(s, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    await must(s, "POST", `/api/bots/${bot.id}/messages`, { text: "a long job", sendId: `gate-long-job-${engine}` });
    await until(`${engine} has the first message`, s, async () => existsSync(join(root, `${engine}.rpc`)) && readFileSync(join(root, `${engine}.rpc`), "utf8").split("\n").some(line => line.includes('"session/prompt"') && line.includes("a long job")));
    expect((await must(s, "POST", `/api/bots/${bot.id}/messages`, { text: words[engine], sendId: `gate-second-${engine}` })).steered, "setup: it went into the running turn").toBe(true);
  }
  // killed right after the message is back in line, before the next turn takes it
  armLockAfterCommit(data(), "SET status='queued', dispatched=0, existing_message_id=COALESCE", -1, "gate-second");
  await new Promise(r => setTimeout(r, 200));
  await waitForExit(s.child, { graceMs: 60_000 });
  expect(lockAfterCommitLog(data()), "setup: killed there").toEqual(["killed gate-second"]);
  rmSync(join(data(), "lock-after-commit.json"), { force: true });
  const rows = () => inDatabase(db => ({ records: followUpRecords(db), sends: db.prepare("SELECT * FROM owner_sends ORDER BY seq").all(), lines: db.prepare("SELECT * FROM messages ORDER BY rowid").all(), receipts: db.prepare("SELECT * FROM send_attempts ORDER BY 1").all() }));
  expect(rows().records.map(record => record.state).sort(), "setup: one waits, one is open").toEqual(["open", "ready"]);
  const archive = join(root, "unfinished.zip");
  const sha = archiveCommand(NEW_TREE, "backup", "--data-dir", data(), "--output", archive).sha256 as string;
  // the change cannot be saved, as on a full disk: the step back stops and nothing is changed
  inDatabase(db => db.exec("CREATE TRIGGER gate_full BEFORE UPDATE ON owner_sends WHEN NEW.status='refused' BEGIN SELECT RAISE(ROLLBACK,'database or disk is full'); END"));
  const was = JSON.stringify(rows());
  const failed = spawnSync(process.execPath, [join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", data(), "--to", "16"], { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  expect({ status: failed.status, code: /"error":"(\w+)"/.exec(failed.stderr)?.[1], same: JSON.stringify(rows()) === was }, `the step back stops: ${failed.stderr.slice(0, 600)}`).toEqual({ status: 1, code: "STEP_BACK_NOT_SENT", same: true });
  inDatabase(db => db.exec("DROP TRIGGER gate_full"));
  prepare();
  expect(rows().records, "this version's record of it is gone").toEqual([]);
  /** What the owner sees of each second message, and how often an engine was given it as a turn. */
  const has = async () => {
    const pending = (await must(s, "GET", "/api/bots?view=sidebar")).pendingSends ?? {};
    return Object.fromEntries(await Promise.all((["ends", "runs"] as const).map(async engine => [engine, { asked: asked(engine, words[engine]), unsure: (await messages(s, chats[engine])).filter(m => m.text === words[engine]).map(m => m.steerUnconfirmed === true),
      chips: (pending[chats[engine].threadId] ?? []).map((chip: any) => `${chip.state}: ${chip.text}`) }])));
  };
  const held = { ends: { asked: 0, unsure: [false], chips: [`refused: ${words.ends}`] }, runs: { asked: 0, unsure: [true], chips: [] } };
  for (const start of ["first", "second"]) {
    s = await boot(old, { engines: calm });
    await new Promise(r => setTimeout(r, 5_000));
    expect(await has(), `1.0.26, ${start} start`).toEqual(held);
    if (start === "first") await stop(s);
  }
  // Send again on the chip is the owner's word: it goes out once there. The app takes the chip away; the server lists it on, as every chip with a receipt.
  await must(s, "POST", `/api/bots/${chats.ends.id}/messages`, { threadId: chats.ends.threadId, text: words.ends, sendId: "gate-second-ends", resend: true, actionId: "gate-second-press-01" });
  await until("the message goes out after Send again", s, async () => asked("ends", words.ends) === 1);
  await new Promise(r => setTimeout(r, 3_000));
  await stop(s);
  for (const start of ["first", "second"]) {
    s = await boot(NEW_TREE, { engines: calm });
    await new Promise(r => setTimeout(r, 5_000));
    expect(await has(), `this version again, ${start} start`).toEqual({ ends: { ...held.ends, asked: 1, unsure: [false, false] }, runs: held.runs });
    // a second press on the same chip, from a window that still shows it, sends nothing
    const chip = await must(s, "GET", `/api/bots/${chats.ends.id}/turn-state?threadId=${chats.ends.threadId}&sendId=gate-second-ends`);
    const again = await api(s, "POST", `/api/bots/${chats.ends.id}/send-actions`, { contract: 1, kind: "resend", actionId: `gate-second-press-${start}`, replacementSendId: `gate-second-replacement-${start}`, threadId: chats.ends.threadId, sendId: "gate-second-ends",
      attemptId: chip.attemptId, receiptRevision: chip.receiptRevision, bindingEpoch: chip.bindingEpoch, confirmDuplicate: false });
    await new Promise(r => setTimeout(r, 2_000));
    expect([again.status, asked("ends", words.ends)], "pressed again").toEqual([409, 1]);
    await stop(s);
  }
  // Restore the snapshot from before the owner's press. That press cannot make the restored queue run by itself.
  archiveCommand(NEW_TREE, "restore", "--data-dir", data(), "--archive", archive, "--sha256", sha);
  expect(activateInstallation(data(), reviewInstallation(data()).reviewHash, { acknowledgedNotice: true }).status).toBe("reviewed-engines-disabled");
  for (const start of ["first", "second"]) {
    s = await boot(NEW_TREE, { engines: calm });
    await new Promise(r => setTimeout(r, 5_000));
    expect(await has(), `restored, ${start} start`).toEqual({ ends: { ...held.ends, asked: 1 }, runs: held.runs });
    await stop(s);
  }
}, 600_000);

it("H100 1.0.26: installed without preparing, it opens a folder that holds this version's record of a second message, answers there, and restores a backup made here", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot } = await write(s);
  await talk(s, bot, "written by this version");
  await stop(s);
  inDatabase(db => writeFollowUp(db, (db.prepare("SELECT queue_id AS id FROM owner_sends ORDER BY seq DESC LIMIT 1").get() as { id: string }).id, { state: "open", steerId: "gate-steer", generation: "gate-turn" }));
  const kept = () => inDatabase(followUpRecords).map(record => record.state);
  expect(kept(), "setup: the record is there").toEqual(["open"]);
  const archive = join(root, "made-here.zip"), sha = archiveCommand(NEW_TREE, "backup", "--data-dir", data(), "--output", archive).sha256 as string;
  s = await boot(old);
  await talk(s, bot, "written by 1.0.26");
  expect((await messages(s, bot)).map(m => m.text)).toContain("written by this version");
  await stop(s);
  archiveCommand(old, "restore", "--data-dir", data(), "--archive", archive, "--sha256", sha);
  expect(kept(), "restored on 1.0.26").toEqual(["open"]);
}, 600_000);

const trouble: Array<{ name: string; make?: () => void; end?: () => Promise<void> | void }> = [
  { name: "goes through as it was left" },
  // the next start of this version holds both and writes a new file, as the sentence says
  { name: "stops on an unreadable file", make: () => writeFileSync(refusedSendsPath(data()), "not a list of ids\n"), end: async () => stop(await boot(NEW_TREE)) },
  // as SQLite does on a full disk: the write fails and its whole transaction is gone
  { name: "stops on an unsaved receipt", make: () => inDatabase(db => db.exec("CREATE TRIGGER gate_full BEFORE UPDATE ON send_attempts WHEN NEW.phase='terminal' BEGIN SELECT RAISE(ROLLBACK,'database or disk is full'); END")), end: () => inDatabase(db => db.exec("DROP TRIGGER gate_full")) },
];
it.each(trouble)("H100 1.0.25: the real 1.0.25 never sends a failed Send again or a second message the owner read as not sent: the step back $name", async ({ make, end }) => {
  const old = oldTree("1.0.25"); folder();
  const seam = join(root, "seam.mjs");
  writeFileSync(seam, LOCK_AFTER_COMMIT_SOURCE.replaceAll("process.env.MURAGE_DATA_DIR", JSON.stringify(data())));
  let s = await boot(NEW_TREE, { env: { NODE_OPTIONS: `--import ${pathToFileURL(seam).href}` } });
  const { bot } = await write(s), other = (await must(s, "POST", "/api/bots", { name: "Second gate bot", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).bot as Bot;
  const again = "the line sent again", second = "the second line that was not sent", made = "r-gate-press-again-25";
  /** Another program takes the database right after the message is stored, and keeps it: the owner reads "not sent", and the database does not have that. */
  const refusedPost = async (to: Bot, id: string, body: Record<string, unknown>, before?: string) => {
    armLockAfterCommit(data(), "INSERT INTO owner_sends", 0, id);
    await new Promise(r => setTimeout(r, 200));
    if (before) releaseLockAfterCommit(data(), before);
    const answer = await api(s, "POST", `/api/bots/${to.id}/messages`, { threadId: to.threadId, ...body });
    expect({ lock: lockAfterCommitLog(data()).includes(`taken ${id}`), status: answer.status, unsure: answer.body?.code === "send_unconfirmed" }, `setup: ${id} is answered as not sent`).toEqual({ lock: true, status: 503, unsure: false });
  };
  await talk(s, bot, "hello"); await talk(s, other, "hello");
  await refusedPost(bot, "first", { text: again, sendId: "gate-first-send-25" });
  releaseLockAfterCommit(data(), "first");
  await until("the lock ends", s, async () => lockAfterCommitLog(data()).includes("released first"));
  await talk(s, bot, "in between"); // makes the owed refusal: the chip the owner presses
  await refusedPost(bot, "press", { text: again, sendId: "gate-first-send-25", resend: true, actionId: "gate-press-again-25" });
  await refusedPost(other, "second", { text: second, sendId: "gate-second-send-25" }, "press");
  await waitForExit(s.child, { signal: "SIGKILL" });
  rmSync(join(data(), "lock-after-commit.json"), { force: true });
  const kept = () => JSON.stringify([inDatabase(db => ["owner_sends", "send_attempts", "send_attempt_bindings", "send_actions", "memory_meta"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all())), readFileSync(refusedSendsPath(data()), "utf8")]);
  expect(inDatabase(db => db.prepare("SELECT send_id AS id, status FROM owner_sends WHERE send_id IN (?,?) ORDER BY seq").all(made, "gate-second-send-25").map(row => ({ ...row }))), "setup: the database has neither refusal, and a waiting Send again")
    .toEqual([{ id: made, status: "queued" }, { id: "gate-second-send-25", status: "sending" }]);
  const stepBack = (to: string) => spawnSync(process.execPath, [join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", data(), "--to", to], { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  /** What the real 1.0.25 does with the folder: its start, its drain, and one more message of the owner in each chat. */
  const on25 = async () => {
    s = await boot(old);
    await talk(s, bot, "new on 1.0.25"); await talk(s, other, "new on 1.0.25");
    await new Promise(r => setTimeout(r, 3_000));
    const lines = [...await messages(s, bot), ...await messages(s, other)], chips = JSON.stringify((await must(s, "GET", "/api/bots?view=sidebar")).pendingSends ?? []);
    await stop(s);
    return Object.fromEntries([again, second].map(text => [text, { sent: lines.filter(m => m.text === text).length, shown: chips.includes(JSON.stringify(text)) }]));
  };
  const unsent = { [again]: { sent: 0, shown: true }, [second]: { sent: 0, shown: true } };
  if (make && end) {
    make();
    const was = kept();
    for (const to of ["15", "14", "16"]) {
      const ran = stepBack(to);
      // a step back that says it is ready is followed by the older version at once, as the owner would (with room on the disk again)
      const sentThere = ran.status === 0 ? (inDatabase(db => db.exec("DROP TRIGGER IF EXISTS gate_full")), await on25()) : "not installed";
      expect({ status: ran.status, code: /"error":"(\w+)"/.exec(ran.stderr)?.[1], plain: /Step back stopped before any change: Murage could not make sure that messages shown as Not sent stay unsent/.test(ran.stderr), sentThere }, `--to ${to}: ${ran.stderr.slice(0, 600)}`)
        .toEqual({ status: 1, code: "STEP_BACK_NOT_SENT", plain: true, sentThere: "not installed" });
      expect(kept() === was, `--to ${to}: nothing is changed`).toBe(true);
    }
    await end();
  }
  const ran = stepBack("15");
  expect(ran.status, `the step back goes through: ${ran.stderr.slice(0, 600)}`).toBe(0);
  expect(await on25(), "1.0.25 shows each line as Not sent and sends neither").toEqual(unsent);
}, 600_000);

it.skipIf(process.platform === "win32")("a cut-off Forget whose notebook cannot be written at the next start: no owner turn is given the forgotten line, and once it can be written the line leaves the file", async () => {
  folder();
  let s = await boot(NEW_TREE);
  const { bot, facts } = await write(s);
  await talk(s, bot, "before the forget");
  await stop(s);
  s = await boot(NEW_TREE, { env: { NODE_OPTIONS: `--import ${pathToFileURL(join(NEW_TREE, "server/testing/forgetblank-1025-preload.mjs")).href}`, FORGETBLANK_AT: "after:0" } });
  await memory(s, { action: "forget", kind: "record", id: facts.cut }).catch(() => undefined);
  await waitForExit(s.child, { graceMs: 30_000 });
  const given = async () => { await must(s, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "what do you know?" });
    await until("the engine takes the message", s, async () => existsSync(PROMPT()) && readFileSync(PROMPT(), "utf8").includes("what do you know?"));
    const prompt = readFileSync(PROMPT(), "utf8"); return { kept: prompt.includes(KEPT), other: prompt.includes(GONE_ON_26), forgotten: prompt.includes("juniper") }; };
  const home = join(data(), "workspaces", bot.id);
  chmodSync(home, 0o500);
  try {
    s = await boot(NEW_TREE);
    expect(notebook(bot).includes(CUT), "setup: the start could not write the notebook").toBe(true);
    expect(await given(), "what the bot is given").toEqual({ kept: true, other: true, forgotten: false });
    await stop(s);
  } finally { chmodSync(home, 0o700); }
  s = await boot(NEW_TREE);
  expect(notebook(bot), "the next start takes only that line").toBe(`# Memory\n\n${[NOTES[0], NOTES[2]].join("\n")}\n`);
  await stop(s);
}, 600_000);

it.each([
  { note: "a list item", number: "618", otherNumber: "752", legacyReturns: false },
  { note: "a fact beginning with a long number", number: "60418", otherNumber: "93752", legacyReturns: true },
])("H100: restoring a backup after selecting $note honours the supported Forget keys", async ({ number, otherNumber, legacyReturns }) => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot } = await write(s);
  const other = (await must(s, "POST", "/api/bots", { name: "Other", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).bot as Bot;
  await stop(s);
  const line = `${number}. Orchard parcel is blue.`, twin = `${otherNumber}. Orchard parcel is blue.`;
  const file = (id: string) => join(data(), "workspaces", id, "MEMORY.md");
  writeFileSync(file(bot.id), line + "\n" + KEPT);
  mkdirSync(dirname(file(other.id)), { recursive: true });
  writeFileSync(file(other.id), twin);
  const archive = join(root, "before.zip"), sha = archiveCommand(NEW_TREE, "backup", "--data-dir", data(), "--output", archive).sha256;
  writeFileSync(file(other.id), "");
  writeFileSync(file(bot.id), KEPT);
  s = await boot(NEW_TREE);
  writeFileSync(file(bot.id), line + "\n" + KEPT);
  const id = await remember(s, "orchard-seed", `Send orchard parcel ${number}.`);
  const { similar } = await memory(s, { action: "forget", kind: "record", id, revision: 1, expectedHead: { state: "record", recordId: id, version: 1 } });
  expect(similar).toEqual([expect.objectContaining({ text: line, kind: "notebook" })]);
  const ids = [similar[0].id];
  expect((await memory(s, { action: "forget-similar", ids })).removed).toEqual(ids);
  await stop(s);
  expect(notebook(bot)).toBe(KEPT);
  archiveCommand(NEW_TREE, "restore", "--data-dir", data(), "--archive", archive, "--sha256", sha);
  expect([notebook(bot), notebook(other)], "restored on this version").toEqual([KEPT, twin]);
  expect(activateInstallation(data(), reviewInstallation(data()).reviewHash, { acknowledgedNotice: true }).status).toBe("reviewed-engines-disabled");
  prepare();
  archiveCommand(old, "restore", "--data-dir", data(), "--archive", archive, "--sha256", sha);
  // MAIN r1807 and r1817 (3): 1.0.26 can restore a forgotten fact starting with a long number. A broader key can erase an unrelated fact.
  expect([notebook(bot), notebook(other)], "restored on 1.0.26").toEqual([legacyReturns ? `${line}\n${KEPT}` : KEPT, twin]);
}, 300_000);

it("H100 1.0.26: an older backup restored here does not bring back a longer line a bot's own Forget took, and keeps a line that differs only by its number; restored on 1.0.26 after the step back, no other line is lost", async () => {
  const old = oldTree(); folder();
  const s = await boot(NEW_TREE), { bot } = await write(s);
  await stop(s);
  const file = join(data(), "workspaces", bot.id, "MEMORY.md"), rest = "93752. Gate code\n- The gate bell is brass.\n";
  writeFileSync(file, `60418. Gate code\n${rest}`);
  const run = (tree: string, ...args: string[]) => {
    const ran = spawnSync(process.execPath, [join(tree, "scripts/installation-recovery.ts"), ...args], { cwd: tree, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
    if (ran.status !== 0) throw new Error(`H100 setup ${args[0]}: ${ran.stderr.slice(0, 800)}`);
    return JSON.parse(ran.stdout);
  };
  const archive = join(root, "older.zip"), sha = run(NEW_TREE, "backup", "--data-dir", data(), "--output", archive).sha256 as string;
  // what memory/routes.ts saves for the bot's own Forget of "60418" (the real call is FW46, forgettool-1024-api.test.ts)
  const db = new DatabaseSync(join(data(), "messages.db"));
  try { keepLineForgetRequester(db, [...forgottenLineKeys("60418"), ...heldLineKeys("60418")], bot.id); keepLineForgetRequester(db, forgottenLineKeys("60418. Gate code"), bot.id, false, true); } finally { db.close(); }
  writeFileSync(file, rest);
  for (const time of ["first", "second"]) {
    run(NEW_TREE, "restore", "--data-dir", data(), "--archive", archive, "--sha256", sha);
    expect(readFileSync(file, "utf8"), `restored here, the ${time} time`).toBe(rest);
    run(NEW_TREE, "activate", "--data-dir", data(), "--review-hash", run(NEW_TREE, "review", "--data-dir", data()).reviewHash, "--acknowledge-notice", "yes");
  }
  prepare();
  run(old, "restore", "--data-dir", data(), "--archive", archive, "--sha256", sha);
  // MAIN r1817 (3), accepted limit: 1.0.26 reads four or more digits as a list number, so it does not know this one line's key and the line is
  // back. A key it does know would also take "93752. Gate code" from the owner.
  expect(readFileSync(file, "utf8"), "restored on 1.0.26").toBe(`60418. Gate code\n${rest}`);
}, 300_000);

it("1.0.28 step details: 1.0.26 shows the chat, backs it up and works on it, and no detail is in the folder it opens", async () => {
  const old = oldTree(); folder();
  const text = (word: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: word } });
  const script = [
    { at: 0, update: { sessionUpdate: "tool_call", toolCallId: "call", title: "Read", kind: "read", status: "pending", rawInput: { file_path: "/notes/gate.md" },
      _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: "read_file" } } } },
    { at: 0, update: { sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed", rawOutput: "the gate words" } },
    { at: 1, update: text("Read it.") }, { at: 2, result: { stopReason: "end_turn" } },
  ];
  const step = async (server: Server, bot: Bot) => (await messages(server, bot)).findLast(m => m.kind === "activity" && !m.tool?.notice);
  const detail = async (server: Server, bot: Bot, row: { id: string }) => (await api(server, "GET", `/api/threads/${bot.threadId}/steps/${row.id}/detail`)).status;
  // config.json holds the engine's script, this test's own
  const written = () => readdirSync(data(), { recursive: true, encoding: "utf8" }).filter(name => name !== "config.json" && lstatSync(join(data(), name)).isFile() && readFileSync(join(data(), name)).includes("the gate words"));
  let s = await boot(NEW_TREE, { script });
  const { bot } = await write(s);
  await talk(s, bot, "read the notes");
  const row = await step(s, bot);
  expect(await detail(s, bot, row), "setup: it opens").toBe(200);
  await stop(s);
  expect(written()).toEqual([]);

  // the plain way back: 1.0.26 installed over this version, no command run
  s = await boot(old);
  expect((await messages(s, bot)).find(m => m.id === row.id)?.tool.ok, "1.0.26 shows the step").toBe(true);
  await talk(s, bot, "written on 1.0.26");
  await stop(s);
  const backup = spawnSync(process.execPath, [join(old, "scripts/installation-recovery.ts"), "backup", "--data-dir", data(), "--output", join(root, "on26.zip")], { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  expect({ status: backup.status, error: backup.stderr.slice(0, 600) }, "1.0.26 backs the folder up").toMatchObject({ status: 0 });

  s = await boot(NEW_TREE, { script });
  expect(await detail(s, bot, row), "gone with the restart").toBe(404);
  await talk(s, bot, "read them again");
  expect(await detail(s, bot, await step(s, bot))).toBe(200);
  await stop(s);
}, 600_000);

// Windows: 1.0.27 is the first release that saves a bot's skill change there. The queue file is written by this version's own queue, 1.0.26's own
// queue reads it, and the recovery command runs whole; only process.platform is set, so the Windows disk itself is not part of this row.
const WIN32 = `data:text/javascript,${encodeURIComponent('Object.defineProperty(process, "platform", { value: "win32" })')}`;
it.each(["16", "15"])("H100 1.0.26 (Windows): answered skill changes leave the queue at --to %s, so the older release can save a Forget in it again; an open one refuses first", async to => {
  const old = oldTree(); folder();
  // on Windows the folder's lease names it in small letters (one folder there, another one here): a folder without capitals serves both
  root = realpathSync(mkdtempSync(process.platform === "win32" ? join(tmpdir(), "h100-windows-") : "/tmp/h100-windows-"));
  if (process.platform !== "win32") { renameSync(root, root.toLowerCase()); root = root.toLowerCase(); }
  mkdirSync(data());
  const host = fixture("ask"), file = join(data(), "decision-queues", "skill.json"), queue = new ProducerApprovalQueue("skill", file);
  const stage = (ref: string, tool: string) => {
    const request = queue.open({ authority: { claim: host.claim, proof: "trusted" }, ref, epoch: `epoch-${ref}`, tool, input: { schema: 1, name: "weather", action: "turn_on" },
      action: { requestId: ref, options: ["Turn on", "Deny"], skillRequest: { id: ref, action: tool === "switch_skill" ? "turn_on" : "create", name: "weather" } }, view: { title: "Use the weather skill", subtitle: "" }, base: { approve: null, source: "no-grant" } } as Parameters<typeof queue.open>[0]);
    if (request.outcome.kind !== "card") throw new Error("H100 setup: a card");
    return queue.stage(request, request.outcome.ref);
  };
  /** An owner's Forget of a word in 1.0.26's own queue, on Windows. */
  const forgetOnOld = () => {
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", `const { ProducerApprovalQueue } = await import(${JSON.stringify(pathToFileURL(join(old, "server/narrow-denials.ts")).href)});
      Object.defineProperty(process, "platform", { value: "win32" });
      try { new ProducerApprovalQueue("skill", ${JSON.stringify(file)}).forgetWords(["weather"], null, () => {}); console.log("ANSWER forgotten"); } catch (error) { console.log("ANSWER " + error.message); } process.exit(0);`],
    { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, MURAGE_DATA_DIR: data(), NODE_ENV: "test" }, timeout: 60_000 });
    return /ANSWER (.*)/.exec(ran.stdout)?.[1] ?? ran.stderr.slice(-800);
  };
  // The Windows flush of a folder (atomic.ts flushWindowsFolder) through the real loader. Elsewhere this stand-in is the Windows addon; on Windows
  // the real one flushes, and `held` puts the stand-in's flush over it.
  const native = process.platform === "win32" ? exclusionAddonPath() : undefined;
  const addon = (flush: string) => { const at = join(root, `flush-${flush}.cjs`);
    writeFileSync(at, `const names = ${JSON.stringify([...HANDLE_FUNCTIONS, ...WINDOWS_NATIVE_FUNCTIONS, "lock", "processes", "renameNoReplace"])};
      module.exports = ${native ? `{ ...require(${JSON.stringify(native)}) }` : `{ ...Object.fromEntries(names.map(name => [name, () => { throw new Error("fixture: " + name); }])), version: () => ${ADDON_VERSION} }`};
      Object.assign(module.exports, { openFile: () => ${flush === "held" ? "null" : "1"}, handleSync: () => { ${flush === "failed" ? 'throw new Error("fixture: flush")' : flush === "late" ? 'if (globalThis.fixtureFlushed) throw new Error("fixture: flush"); globalThis.fixtureFlushed = true;' : ""} }, handleClose: () => {} });`);
    return at; };
  const step = (windows: boolean, flush = "done") => spawnSync(process.execPath, [...(windows ? ["--import", WIN32] : []), join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", data(), "--to", to],
    { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test", ...(windows && (flush !== "done" || !native) ? { MURAGE_ENGINE_EXCLUSION_PATH: addon(flush) } : {}) }, timeout: 60_000 });
  const rows = () => (JSON.parse(readFileSync(file, "utf8")).entries as Array<{ item: { ref: string } }>).map(entry => entry.item.ref).sort();
  try {
    stage("kept-draft", "stage_skill");
    const change = stage("the-change", "switch_skill"), open = readFileSync(file, "utf8");
    const refused = step(true);
    expect({ status: refused.status, code: /STEP_BACK_SKILL_CARD_OPEN/.test(refused.stderr), same: readFileSync(file, "utf8") === open }, refused.stderr.slice(0, 600)).toEqual({ status: 1, code: true, same: true });
    // a change Murage could not confirm (a stop while it was being made, and what the next start calls it) is never taken for an answered one
    for (const state of ["effect-started", "unconfirmed"]) {
      const saved = JSON.parse(open);
      Object.assign(saved.entries.find((entry: any) => entry.item.ref === "the-change"), { state, attemptId: "attempt-1", answerId: "answer-1", answer: { behavior: "allow" }, authorization: { kind: "owner", cause: "owner", principal: "owner" } });
      const uncertain = JSON.stringify(saved); writeFileSync(file, uncertain);
      const stopped = step(true);
      expect({ state, status: stopped.status, code: /"error":"(\w+)"/.exec(stopped.stderr)?.[1], same: readFileSync(file, "utf8") === uncertain }, stopped.stderr.slice(0, 600)).toEqual({ state, status: 1, code: "STEP_BACK_SKILL_CHANGE_UNCONFIRMED", same: true });
    }
    // an accepted change whose last folder flush failed is on disk as accepted (skill-switch-settlement.test.ts C04): not confirmed until a flush goes through
    const accepted = JSON.parse(open);
    Object.assign(accepted.entries.find((entry: any) => entry.item.ref === "the-change"), { state: "accepted", attemptId: "attempt-1", answerId: "answer-1", answer: { behavior: "allow" }, authorization: { kind: "owner", cause: "owner", principal: "owner" }, result: "Done." });
    const receipt = JSON.stringify(accepted); writeFileSync(file, receipt);
    // "late": the flush before the change goes through and the one after it does not, so the queue is left as it was and the next run asks again
    for (const flush of ["held", "failed", "late"]) {
      const stopped = step(true, flush);
      expect({ flush, status: stopped.status, code: /"error":"(\w+)"/.exec(stopped.stderr)?.[1], why: /could not confirm that its record of a skill change is saved/.test(stopped.stderr), same: readFileSync(file, "utf8") === receipt }, stopped.stderr.slice(0, 600)).toEqual({ flush, status: 1, code: "STEP_BACK_SKILL_RECORD_UNSAVED", why: true, same: true });
    }
    const confirmed = step(true);
    expect({ status: confirmed.status, rows: rows() }, confirmed.stderr.slice(0, 600)).toEqual({ status: 0, rows: ["kept-draft"] });
    writeFileSync(file, open);
    queue.refuseBeforeEffect(change, "fixture", "Not run.");
    const answered = readFileSync(file, "utf8");
    expect(forgetOnOld(), "why: 1.0.26 cannot save its queue while the change is in it").toBe("skill-switch-storage-unavailable");
    if (process.platform !== "win32") expect({ status: step(false).status, same: readFileSync(file, "utf8") === answered }, "elsewhere the queue stays as it is").toEqual({ status: 0, same: true });
    const ran = step(true);
    expect({ status: ran.status, rows: rows() }, ran.stderr.slice(0, 600)).toEqual({ status: 0, rows: ["kept-draft"] });
    expect({ answer: forgetOnOld(), rows: rows(), word: readFileSync(file, "utf8").includes("weather") }, "1.0.26 forgets the word in its queue").toEqual({ answer: "forgotten", rows: ["kept-draft"], word: false });
  } finally { host.dispose(); rmSync(root, { recursive: true, force: true }); }
}, 300_000);
