// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A data folder the 1.0.11 build made (20f95f742a: memory format 13), opened by this build's real server. When this start sets memory aside
// (memory/open-set-aside.ts) the app still opens: memory is off, the owner reads the existing notice, a chat turn and a routine work, the
// second start is the same, and the 1.0.11 build opens the folder afterwards. A folder that reads well updates as before, memory on.
// The release rows use the same path with 1.0.17, 1.0.21 and 1.0.25, and reopen the same folder on shipped 1.0.26.
// Supply the archived release trees under .older-format-builds (a directory per version and commit, such as
// 1.0.21-0c653f48e2, with the test dependencies available),
// or use a clone with the pinned Git objects. The 1.0.11 tree can also come from .memv2-compat-old-1011.
import { execFileSync, spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { inspectInstallationArchive, writeInstallationArchive } from "./installation-archive.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const HERE = resolve("."), OLDER = "20f95f742a", GIVEN = resolve(".memv2-compat-old-1011");
const SHIPPED = "8dc61e57d1fc7c122222a95b34d2db471e79e70f";
const RELEASES = [
  ["1.0.17", "2b388bae112", 13],
  ["1.0.21", "0c653f48e27", 13],
  ["1.0.25", "ffc62f8bb92da768cc1da8b4727a16497d9ccfa8", 15],
] as const;
// SH01: every release from 1.0.18 on, as published
const PUBLISHED = [
  ["1.0.18", "6e4dda8afd788c113f348a29033ead128ac103c1"], ["1.0.19", "f8f3a5a9c1e1a30590c242a8f3401d9ff8df80ac"], ["1.0.20", "183ec9be4b0d3fcb5386e39fd7ccac7320718a17"],
  ["1.0.21", "435d038d9ca2f10907b6d56cce16aa350b1b56dd"], ["1.0.22", "d11e43d8c6e9d7126a67481a8a68d785fc2e4842"], ["1.0.23", "66830a1238abbd3e9bd5c529f962db3f82229197"],
  ["1.0.24", "0b2ac81e519487352e4200c9a650bd47d6329b13"], ["1.0.25", "685e4130ed30dbd083ecdd9b7d0dfe34b896a7e2"], ["1.0.26", SHIPPED],
] as const;
const HOLD = "MEMORY_UNREADABLE_AT_OPEN";
let older = GIVEN, root: string, made: string;
let bot: { id: string; threadId: string }, routine: string;
type Running = Awaited<ReturnType<typeof start>>;
const running = new Set<Running>();

const freePort = () => new Promise<number>((done, fail) => { const probe = createServer(); probe.once("error", fail); probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => done(port)); }); });
const file = (home: string) => join(home, ".murage", "messages.db");
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));

/** One server process of `tree` on `home`; `secret` stays undefined when it ended before it answered. */
async function start(tree: string, home: string, preload?: string) {
  const data = join(home, ".murage"), port = await freePort(), hook = await freePort();
  mkdirSync(join(home, ".fuigo"), { recursive: true }); mkdirSync(data, { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", defaultModel: { instanceId: "fixture", model: "fake-acp-model" },
    instances: { fixture: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1" }, config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: false } } } }));
  const fakeEngine = join(tree, "server/testing/fake-engine-server-preload.mjs");
  const imports = [...(existsSync(fakeEngine) ? [fakeEngine] : []), ...(preload ? [preload] : [])].flatMap(path => ["--import", pathToFileURL(path).href]);
  const child = spawn(process.execPath, [...imports, join(tree, "server/index.ts")], { cwd: tree, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NODE_ENV: "test", MURAGE_DATA_DIR: data, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(hook), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" } });
  let log = "", ended = false, secret: string | undefined;
  child.stdout.on("data", part => { log += part; }); child.stderr.on("data", part => { log += part; });
  const exit = new Promise<void>(done => child.once("exit", () => { ended = true; done(); }));
  for (const end = Date.now() + 90_000; !ended && !secret && Date.now() < end; await wait(100)) {
    try { const response = await fetch(`http://127.0.0.1:${port}/api/desktop-secret`); if (response.ok) secret = (await response.json() as { secret: string }).secret; } catch { /* not listening yet */ }
  }
  const server = {
    secret, log: () => log, ended: () => ended,
    api: async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret!, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => null) as any };
    },
    close: async () => { running.delete(server); if (!ended) { child.kill("SIGTERM"); const late = setTimeout(() => child.kill("SIGKILL"), 20_000); await exit; clearTimeout(late); } },
  };
  running.add(server);
  return server;
}
const opened = (server: Running) => expect(server.secret, server.log().slice(-2_000)).toBeTruthy();

/** Asks until the answer is `wanted` (one minute), and says the last answer when it never was. */
async function until<T>(wanted: T, ask: () => Promise<unknown>) {
  let last: unknown;
  for (const end = Date.now() + 60_000; Date.now() < end; await wait(200)) if ((last = await ask()) === wanted) return;
  expect(last).toBe(wanted);
}
/** The bot's reply to `text` in its own chat. */
async function reply(server: Running, text: string) {
  const path = `/api/threads/${bot.threadId}/messages?limit=100`;
  expect(await server.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).toMatchObject({ status: 202 });
  await until(true, async () => {
    const messages = (await server.api("GET", path)).body.messages as Array<{ role: string; text?: string }>, at = messages.findIndex(message => message.text === text);
    return at >= 0 && messages.slice(at + 1).some(message => message.role === "bot" && Boolean(message.text));
  });
}
async function routineRuns(server: Running) {
  const ran = await server.api("POST", `/api/routines/${routine}/run`);
  expect(ran.status, JSON.stringify(ran.body)).toBe(201);
  await until("completed", async () => ((await server.api("GET", "/api/routines")).body.runs as Array<{ id: string; status: string }>).find(run => run.id === ran.body.run.id)?.status);
}

function releaseBuild(version: string, ref: string): string {
  const build = `${version}-${ref.slice(0, 10)}`, supplied = join(HERE, ".older-format-builds", build); // the rows use two commits of 1.0.21 and two of 1.0.25
  if (existsSync(join(supplied, "server", "index.ts"))) return supplied;
  const extracted = join(root, build);
  if (existsSync(join(extracted, "server", "index.ts"))) return extracted; // 1.0.26 is opened by every release row
  mkdirSync(extracted);
  execFileSync("tar", ["-x", "-C", extracted], { input: execFileSync("git", ["archive", ref], { maxBuffer: 2 ** 30 }) });
  symlinkSync(join(HERE, "node_modules"), join(extracted, "node_modules"), "junction");
  return extracted;
}

async function makeFolder(tree: string, home: string, format?: number) {
  const server = await start(tree, home); opened(server);
  expect((await server.api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  bot = (await server.api("POST", "/api/bots", { name: "Alder", modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).body.bot;
  await reply(server, "hello from the older build");
  const saved = await server.api("POST", "/api/routines", { name: "Tick", prompt: "Log the time", botId: bot.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
  expect(saved.status, JSON.stringify(saved.body)).toBe(201); routine = saved.body.routine.id;
  await wait(2_000); await server.close();
  const db = new DatabaseSync(file(home));
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(db.prepare("SELECT schema_version,mode FROM memory_meta").get()).toEqual({ schema_version: format ?? expect.any(Number), mode: "active" });
  } finally { db.close(); }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "older-format-start-")); made = join(root, "made");
  if (!existsSync(join(GIVEN, "server", "database.ts"))) older = releaseBuild("1.0.11", OLDER);
  await makeFolder(older, made, 13);
  expect(memoryObjects(made)).not.toContainEqual(expect.objectContaining({ name: "memory_recall_epoch" }));
}, 240_000);
afterEach(async () => { for (const server of [...running]) await server.close(); });
afterAll(async () => { for (const server of [...running]) await server.close(); if (root) removeTempDirSync(root); });

const copy = (name: string) => { const home = join(root, name); cpSync(made, home, { recursive: true }); return home; };
/** The first page of `table` holds other bytes. */
function overwrite(home: string, table: string) {
  const db = new DatabaseSync(file(home), { readOnly: true });
  let size: number, page: number;
  try { size = Number(db.prepare("PRAGMA page_size").get()!.page_size); page = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE type='table' AND name=?").get(table)!.rootpage); } finally { db.close(); }
  const handle = openSync(file(home), "r+");
  try { writeSync(handle, Buffer.alloc(size, 0xa5), 0, size, (page - 1) * size); } finally { closeSync(handle); }
}
/** A preload that changes one line of one server module of this checkout as it loads. */
function preload(name: string, path: string, line: string, replacement: string) {
  const at = join(root, `${name}.mjs`);
  writeFileSync(at, `import { registerHooks } from "node:module"; import { readFileSync } from "node:fs";
registerHooks({ load(url, context, next) {
  if (url !== ${JSON.stringify(pathToFileURL(join(HERE, path)).href)}) return next(url, context);
  const source = readFileSync(new URL(url), "utf8"), line = ${JSON.stringify(line)};
  if (source.split(line).length !== 2) throw new Error("the line to change was not found once");
  return { format: "module-typescript", shortCircuit: true, source: source.replace(line, () => ${JSON.stringify(replacement)}) };
} });`);
  return at;
}
/** The memory objects of the folder's file, by name and text. */
function memoryObjects(home: string) {
  const db = new DatabaseSync(file(home), { readOnly: true });
  try { return db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name LIKE 'memory\\_%' ESCAPE '\\' OR tbl_name LIKE 'memory\\_%' ESCAPE '\\' ORDER BY type,name").all(); } finally { db.close(); }
}

async function memoryOffAndTheRestWorks(home: string, { step, olderReplies = true }: { step?: string; olderReplies?: boolean } = {}) {
  const before = memoryObjects(home);
  for (const nth of ["first", "second"]) {
    const server = await start(HERE, home, step); opened(server);
    expect((await server.api("GET", "/api/health")).body.memoryIntegrity).toMatchObject({ hold: HOLD, holdMessage: expect.stringMatching(/memory is set aside for now/) });
    expect(await server.api("GET", "/api/memory/status")).toMatchObject({ status: 200, body: { capture: "off", recall: "off" } });
    await reply(server, `hello at the ${nth} start`); await routineRuns(server);
    // an older folder that did not update deletes nothing: the next opens still find the bot and its chat
    expect(await server.api("DELETE", `/api/bots/${bot.id}`)).toMatchObject({ status: 409, body: { code: "deletion_held" } });
    expect(server.log().match(/\[recovery\] pass failed.*/g) ?? []).toEqual([]);
    await server.close();
  }
  expect(memoryObjects(home)).toEqual(before);
  const back = await start(older, home); opened(back);
  const texts = ((await back.api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as Array<{ text?: string }>).map(message => message.text);
  expect(texts).toEqual(expect.arrayContaining(["hello from the older build", "hello at the first start", "hello at the second start"]));
  if (olderReplies) await reply(back, "hello again on the older build");
}

it.each(["memory_lessons", "memory_sources"])("a format 13 folder with an unreadable %s opens with memory off, twice, and in the older build afterwards", async table => {
  const home = copy(table); overwrite(home, table);
  // the older build writes each message down in memory_sources too, so there it opens and reads, and asks to send again
  await memoryOffAndTheRestWorks(home, { olderReplies: table !== "memory_sources" });
}, 420_000);

it("a format 13 folder whose memory update does not finish opens with memory off, twice, and in the older build afterwards", async () => {
  const line = "db.exec(nested?'SAVEPOINT checkpoint_schema':'BEGIN IMMEDIATE');";
  await memoryOffAndTheRestWorks(copy("step"), { step: preload("step", "server/memory/checkpoint-schema.ts", line, "throw new Error('MEMORY_STEP_NOT_FINISHED');") });
}, 420_000);

it("a format 13 folder that reads well updates with memory on", async () => {
  const home = copy("well"), server = await start(HERE, home); opened(server);
  expect((await server.api("GET", "/api/health")).body.memoryIntegrity?.hold ?? null).toBeNull();
  await reply(server, "hello after the update"); await routineRuns(server); await server.close();
  const db = new DatabaseSync(file(home), { readOnly: true });
  try {
    const meta = db.prepare("SELECT schema_version,mode FROM memory_meta").get()!;
    expect([Number(meta.schema_version) > 13, meta.mode, Number(db.prepare("SELECT count(*) AS n FROM memory_recall_epoch").get()!.n)]).toEqual([true, "active", 1]);
  } finally { db.close(); }
}, 240_000);

it("a folder without the recall table whose memory is not set aside does not open", async () => {
  const line = "  queueRecallRosterCertification(): void {\n";
  const server = await start(HERE, copy("missing"), preload("missing", "server/store.ts", line, `${line}    database().exec("DROP TABLE IF EXISTS memory_recall_epoch");\n`));
  expect(server.log()).not.toMatch(/memory set aside/);
  expect(server.log()).toMatch(/no such table: (main\.)?memory_recall_epoch/);
  expect([server.secret, server.ended()]).toEqual([undefined, true]);
}, 240_000);

it.each(RELEASES)("a %s data folder remains usable across an interrupted memory update and return to 1.0.26", async (version, ref, format) => {
  const tree = releaseBuild(version, ref), home = join(root, `from-${version}`);
  expect(JSON.parse(readFileSync(join(tree, "package.json"), "utf8")).version).toBe(version);
  await makeFolder(tree, home, format);
  const db = new DatabaseSync(file(home));
  try {
    db.exec("DROP INDEX IF EXISTS memory_records_pinned");
    db.exec(`INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at)
      SELECT 'fixture-note',1,id,'fact','The lamp is green.','owner-statement','active',1,1 FROM memory_scopes WHERE kind='workspace' LIMIT 1`);
    db.exec(`INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at)
      SELECT 'fixture-proposal',1,scope_id,kind,text,assertion,'candidate',1,1 FROM memory_records WHERE id='fixture-note'`);
  } finally { db.close(); }
  const filePath = join(home, ".murage", "fixture.txt");
  writeFileSync(filePath, "Kept with the folder.\n");
  const memoryRows = () => {
    const raw = new DatabaseSync(file(home), { readOnly: true });
    try { return raw.prepare("SELECT id,state,text FROM memory_records WHERE id IN ('fixture-note','fixture-proposal') ORDER BY id").all(); }
    finally { raw.close(); }
  };
  const rows = memoryRows();
  expect(rows).toEqual([
    { id: "fixture-note", state: "active", text: "The lamp is green." },
    { id: "fixture-proposal", state: "candidate", text: "The lamp is green." },
  ]);
  const before = memoryObjects(home);
  const line = 'migrateMemorySchema(db, freshInstallation ? "active" : "off", {';
  const fault = preload(version, "server/database.ts", line, `if (process.env.NODE_ENV === "test") throw new Error("MEMORY_STEP_NOT_FINISHED"); ${line}`);
  const server = await start(HERE, home, fault); opened(server);
  const health = (await server.api("GET", "/api/health")).body.memoryIntegrity;
  expect(health).toMatchObject({ hold: HOLD, holdMessage: expect.stringMatching(/^[^\r\n]+$/) });
  expect(await server.api("GET", "/api/memory/status")).toMatchObject({ status: 200, body: { capture: "off", recall: "off", holdMessage: health.holdMessage } });
  await reply(server, "hello after the interrupted update"); await routineRuns(server);
  expect(await server.api("DELETE", `/api/bots/${bot.id}`)).toMatchObject({ status: 409, body: { code: "deletion_held" } });
  await server.close();
  expect(memoryRows()).toEqual(rows);
  expect(memoryObjects(home)).toEqual(before);
  expect(readFileSync(filePath, "utf8")).toBe("Kept with the folder.\n");
  const returned = await start(releaseBuild("1.0.26", SHIPPED), home); opened(returned);
  const texts = ((await returned.api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as Array<{ text?: string }>).map(message => message.text);
  expect(texts).toEqual(expect.arrayContaining(["hello from the older build", "hello after the interrupted update"]));
  expect(await returned.api("GET", "/api/memory/status")).toMatchObject({ status: 200, body: { capture: "on", recall: "on" } });
}, 420_000);

/** A real backup of the closed folder: made, holds these chat lines, and leaves nothing of the chat database out. */
async function backsUpWhole(home: string, said: string[]) {
  const scratch = mkdtempSync(join(root, "backup-")), archive = join(scratch, "whole.zip");
  await writeInstallationArchive(join(home, ".murage"), archive);
  const { directory, manifest } = await inspectInstallationArchive(archive, scratch);
  expect((manifest.skipped ?? []).filter(item => item.path.startsWith("messages.db"))).toEqual([]);
  const db = new DatabaseSync(join(directory, "state", "messages.db"), { readOnly: true });
  try { expect(db.prepare("SELECT text FROM messages").all().map(row => row.text)).toEqual(expect.arrayContaining(said)); } finally { db.close(); }
}
it.each(PUBLISHED)("SH01 a folder first used with %s and updated to this build backs up whole", async (version, ref) => {
  const home = join(root, `published-${version}`);
  await makeFolder(releaseBuild(version, ref), home);
  const server = await start(HERE, home); opened(server); await reply(server, "hello after the update"); await server.close();
  await backsUpWhole(home, ["hello from the older build", "hello after the update"]);
}, 240_000);
it("SH01 a folder that took every release in turn backs up whole", async () => {
  const home = join(root, "every-release");
  await makeFolder(older, home, 13);
  for (const [version, ref] of PUBLISHED) { const server = await start(releaseBuild(version, ref), home); opened(server); await reply(server, `hello from ${version}`); await server.close(); }
  const server = await start(HERE, home); opened(server); await reply(server, "hello after the update"); await server.close();
  await backsUpWhole(home, [...PUBLISHED.map(([version]) => `hello from ${version}`), "hello after the update"]);
}, 600_000);
