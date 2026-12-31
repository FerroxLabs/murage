// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H100 DOWNGRADE GATE, 1.0.29 back to 1.0.28. As downgrade-1027-gate.test.ts, with the REAL 1.0.28 server (749d63d4bb, its own tree): this
// checkout's server writes the folder, the app's own step back (memory-downgrade --to 16, the format both have) prepares it, 1.0.28 opens it,
// answers a message and takes a Forget, and this checkout opens it again. Also after a killed Forget, with a queued message, and with 1.0.28
// installed over this version without the command.
// It needs the 749d63d4bb tree (DOWNGRADE_1028_OLD_BUILD, a .downgrade-1028-old* directory inside this checkout so this checkout's
// node_modules resolve, or extracted from git history) and FAILS without it, never skips.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { GRACEFUL_CLOSE_TIMEOUT_MS } from "../electron/server-child-lifecycle.mjs";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const OLD_RELEASES = { "1.0.28": "749d63d4bbb8d1186d0111c3e2ee04aa1a8a9af1" };
const NEW_TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OLD_PATHS = ["server", "shared", "src", "scripts", "electron", "native", "testing", "package.json", "bot-library", "skills-library", "library", "skills", "tsconfig.json"];
const extracted = new Map<string, string>();
function oldTree(version: keyof typeof OLD_RELEASES = "1.0.28"): string {
  const tag = version.replace("1.0.", "10"), OLD_RELEASE = OLD_RELEASES[version], OLD_BUILD = `DOWNGRADE_${tag}_OLD_BUILD`;
  let given = process.env[OLD_BUILD] ?? extracted.get(version);
  if (!given) {
    const dir = join(NEW_TREE, `.downgrade-${tag}-old-gate-${process.pid}`);
    mkdirSync(dir, { recursive: true }); extracted.set(version, given = dir);
    const tar = spawnSync("git", ["archive", OLD_RELEASE, ...OLD_PATHS], { cwd: NEW_TREE, maxBuffer: 1 << 30 });
    if (tar.status !== 0) throw new Error(`H100: set ${OLD_BUILD} or run with ${OLD_RELEASE} in git history (never a skip): ${String(tar.stderr).slice(0, 400)}`);
    const untar = spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout });
    if (untar.status !== 0) throw new Error(`H100: extracting ${OLD_RELEASE} failed: ${String(untar.stderr).slice(0, 400)}`);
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
async function boot(tree: string, { held = false, env = {}, script }: { held?: boolean; env?: Record<string, string>; script?: object[] } = {}): Promise<Server> {
  rmSync(PROMPT(), { force: true });
  const file = join(data(), "config.json"), saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { defaultModel: { instanceId: "fixture", model: "fake-acp-model" } };
  writeFileSync(file, JSON.stringify({ ...saved, instances: { fixture: { driver: "fuigoAgent", config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: false },
    environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_PROMPT_DUMP: PROMPT(), ...(held ? { FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: join(root, "gate-never") } : script ? { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT: JSON.stringify(script) } : { FAKE_ACP_MODE: "happy" }) } } } }));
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

const KEPT = "The gate bell is brass.", CUT = "The shed code is gate juniper.", GONE_ON_28 = "The boat key hangs behind gate fennel.";
const NOTES = [KEPT, CUT, GONE_ON_28].map(line => `- ${line}`);
/** The bot's own notebook, as files: every line of it in the folder. */
const notebook = (bot: Bot) => readFileSync(join(data(), "workspaces", bot.id, "MEMORY.md"), "utf8");
/** A new folder with one bot, a chat, three remembered facts and a notebook that holds the same three lines. */
async function write(server: Server) {
  await memory(server, { action: "configure", mode: "active" });
  const bot = (await must(server, "POST", "/api/bots", { name: "Gate bot", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).bot as Bot;
  const facts = { kept: await remember(server, "gate-kept", KEPT), cut: await remember(server, "gate-cut", CUT), on28: await remember(server, "gate-on28", GONE_ON_28) };
  const file = join(data(), "workspaces", bot.id, "MEMORY.md");
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `# Memory\n\n${NOTES.join("\n")}\n`);
  return { bot, facts };
}
function folder() {
  root = realpathSync(mkdtempSync(join(tmpdir(), "h100-downgrade-1028-"))); roots.push(root);
  mkdirSync(data(), { recursive: true }); mkdirSync(join(root, ".fuigo")); writeFileSync(join(root, ".fuigo/auth.json"), "{}");
}
/** What the button runs: this version's recovery command, --to 16. */
function prepare() {
  const ran = spawnSync(process.execPath, [join(NEW_TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", data(), "--to", "16"], { cwd: NEW_TREE, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  expect({ status: ran.status, answer: ran.stdout.trim() }, `the step back to 1.0.28: ${ran.stderr.slice(0, 600)}`)
    .toEqual({ status: 0, answer: JSON.stringify({ ok: true, operation: "memory-step-back", memoryFormat: { from: 16, to: 16 } }) });
}
// The previous release cannot enforce phone consent. Model that one revocation on a separate copy.
function expectedDatabase() {
  const file = join(data(), "messages.db"), copy = join(root, "expected.db");
  copyFileSync(file, copy);
  // A stopped Windows server can leave committed pages in the WAL.
  if (existsSync(file + "-wal")) copyFileSync(file + "-wal", copy + "-wal");
  const db = new DatabaseSync(copy);
  try {
    expect(db.prepare("DELETE FROM transcript_index_state WHERE name = 'phone-alarm:!run'").run().changes).toBe(1);
  } finally { db.close(); }
  return copy;
}

function bytes(before = false) {
  const expected = before ? expectedDatabase() : undefined;
  return Object.fromEntries(readdirSync(data(), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !/lease/.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name)).sort().flatMap(file => {
      const name = relative(data(), file);
      if (process.platform === "win32" && (name === "messages.db-wal" || name === "messages.db-shm")) return [];
      const source = expected && name === "messages.db" ? expected : file;
      return [[name, createHash("sha256").update(readFileSync(source)).digest("hex")]];
    }));
}

it("H100 1.0.28: a folder this version wrote is left as it is, 1.0.28 answers a message and takes a Forget on it, and this version opens it again with nothing lost and nothing back", async () => {
  const old = oldTree(); folder();
  let s = await boot(NEW_TREE);
  const { bot, facts } = await write(s);
  await talk(s, bot, "before the step back");
  const before = ids(await messages(s, bot));
  await stop(s);
  const expected = bytes(true);
  prepare();
  expect(bytes(), "the step back rewrites nothing 1.0.28 can read").toEqual(expected);

  s = await boot(old);
  expect(ids(await messages(s, bot)), "1.0.28 shows the chat").toEqual(expect.arrayContaining(before));
  expect(await memories(s), "1.0.28 shows the memories").toContain(KEPT);
  await talk(s, bot, "written on 1.0.28");
  await memory(s, { action: "forget", kind: "record", id: facts.on28 });
  const on28 = ids(await messages(s, bot));
  await stop(s);

  for (const start of ["first", "second"]) {
    s = await boot(NEW_TREE);
    expect(ids(await messages(s, bot)), `the ${start} start keeps every message`).toEqual(expect.arrayContaining([...before, ...on28]));
    const list = await memories(s);
    expect({ kept: list.includes(KEPT), forgotten: list.includes("fennel"), notebook: notebook(bot) }, `the ${start} start keeps the memories, and the Forget made on 1.0.28 stays`)
      .toEqual({ kept: true, forgotten: false, notebook: `# Memory\n\n${NOTES.slice(0, 2).join("\n")}\n` });
    await stop(s);
  }
}, 600_000);

it("H100 1.0.28: a Forget killed right after its commit is finished by the step back, so 1.0.28 never gives a bot the forgotten words, and they do not come back here", async () => {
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
  expect({ kept: prompt.includes(KEPT), forgotten: prompt.includes("juniper"), listed: (await memories(s)).includes("juniper") }, "what 1.0.28 gives the bot").toEqual({ kept: true, forgotten: false, listed: false });
  const on28 = ids(await messages(s, bot));
  await stop(s);

  s = await boot(NEW_TREE);
  expect(ids(await messages(s, bot)), "this version keeps every message").toEqual(expect.arrayContaining([...before, ...on28]));
  const list = await memories(s);
  expect({ kept: list.includes(KEPT), forgotten: list.includes("juniper"), notebook: notebook(bot) }, "the Forget stays").toEqual({ kept: true, forgotten: false, notebook: clean });
  await stop(s);
}, 600_000);

it("H100 1.0.28: a message still queued at the step back is there once on 1.0.28 and once back here", async () => {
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
  const expected = bytes(true);
  prepare();
  expect(bytes(), "the step back leaves the queue as it is").toEqual(expected);

  const seen: Array<{ queued: number; sent: number }> = [];
  for (const [name, tree] of [["1.0.28", old], ["this version", NEW_TREE]] as const) {
    s = await boot(tree);
    await new Promise(r => setTimeout(r, 5_000));
    const at = await places(s), line = at("the queued line"), first = at("a long job");
    expect({ line: line.queued + line.sent, first: first.queued + first.sent }, `${name} holds each message once: ${JSON.stringify({ line, first })}`).toEqual({ line: 1, first: 1 });
    seen.push(line);
    if (process.env.H100_EVIDENCE) writeFileSync(join(process.env.H100_EVIDENCE, "queued.json"), JSON.stringify(seen));
    await stop(s);
  }
}, 600_000);

it("1.0.29 step details: 1.0.28 shows the chat, backs it up and works on it, and no detail is in the folder it opens", async () => {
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

  // the plain way back: 1.0.28 installed over this version, no command run
  s = await boot(old);
  expect((await messages(s, bot)).find(m => m.id === row.id)?.tool.ok, "1.0.28 shows the step").toBe(true);
  await talk(s, bot, "written on 1.0.28");
  await stop(s);
  const backup = spawnSync(process.execPath, [join(old, "scripts/installation-recovery.ts"), "backup", "--data-dir", data(), "--output", join(root, "on28.zip")], { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  expect({ status: backup.status, error: backup.stderr.slice(0, 600) }, "1.0.28 backs the folder up").toMatchObject({ status: 0 });

  s = await boot(NEW_TREE, { script });
  expect(await detail(s, bot, row), "gone with the restart").toBe(404);
  await talk(s, bot, "read them again");
  expect(await detail(s, bot, await step(s, bot))).toBe(200);
  await stop(s);
}, 600_000);
