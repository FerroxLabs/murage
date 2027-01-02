// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a delete still owes after a fault or a stop is kept and finished later, and it never reaches a bot, room or chat that is listed. Every
// row goes through the real server: the DELETE the app sends, the next start.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { MESSAGE_SEARCH_DDL } from "./message-tables.ts";
import { recordOwnerDeletion } from "./owner-deletions.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fixturePlatformEnv } from "./testing/platform-fixtures.ts";
import { desktopHeaders, healthOk, signalServer, startServer, waitExited, type Run } from "./testing/strict-fs.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const NOW = Date.now() - 3_600_000;
const task = (threadId: string) => ({ threadId, title: `Fixture ${threadId}`, createdAt: NOW, resumeCursors: {} });
const at = (...parts: string[]) => join(DATA_DIR, ...parts);
useOutsideStoreFixture();
beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });
afterEach(() => closeDatabase());

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const bot = (id: string, name: string, chats: string[]) => ({ id, name, threadId: chats[0], section: "Ops", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, tasks: chats.map(task) });
/** Two bots, Finch and Wren, and a room; one owner line in every chat but `empty`. */
async function home(seed: (db: DatabaseSync) => void = () => {}, empty: string[] = []) {
  const db = database();
  for (const chat of ["finch-main", "finch-old", "wren-main", "room-main"]) if (!empty.includes(chat)) db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)")
    .run(chat, `m-${chat}`, NOW, `Hello ${chat}`, JSON.stringify({ id: `m-${chat}`, role: "user", kind: "text", text: `Hello ${chat}`, at: NOW }));
  seed(db);
  closeDatabase(); await stopWalMaintenance();
  put(at("config.json"), JSON.stringify({ instances: {} }));
  put(at("bots.json"), JSON.stringify([bot("finch", "Finch", ["finch-main", "finch-old"]), bot("wren", "Wren", ["wren-main"])]));
  put(at("groups.json"), JSON.stringify([{ id: "room", name: "Room", threadId: "room-main", memberIds: ["finch", "wren"], defaultResponder: { kind: "member", botId: "finch" }, bulletin: "", unread: false, createdAt: NOW, tasks: [task("room-main")] }]));
}
type Call = (method: string, path: string) => Promise<{ status: number; body: any }>;
const idlePreload = `--import=${new URL("./testing/idle-load-preload.mjs", import.meta.url).href}`;
async function onServer<T>(use: (call: Call, run: Run) => Promise<T>, env: Record<string, string> = {}): Promise<T> {
  const { NODE_OPTIONS, ...overrides } = env;
  const port = await freePortBlock([0, 1], 21_961, 2_000), run = startServer(dirname(DATA_DIR), port, {
    ...fixturePlatformEnv(),
    MURAGE_DATA_DIR: DATA_DIR, MURAGE_TURN_TRACE: "1", ...overrides,
    NODE_OPTIONS: [idlePreload, NODE_OPTIONS].filter(Boolean).join(" "),
  });
  try {
    const deadline = Date.now() + 150_000;
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    // Recovery waits for boot jobs after health. Charge those jobs to startup, before timing cleanup.
    if (waiting()) await expect.poll(() => run.out().includes("phase=startup.boot.settled") || !waiting(), { timeout: deadline - Date.now() }).toBe(true);
    const headers = await desktopHeaders(port);
    return await use(async (method, path) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers }); return { status: response.status, body: await response.json() }; }, run);
  } finally {
    if (run.child.exitCode === null && run.child.signalCode === null) signalServer(run, "SIGTERM");
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  }
}
/** Read or change messages.db beside the running server. */
function sql<T>(use: (db: DatabaseSync) => T): T { const db = new DatabaseSync(at("messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); return use(db); } finally { db.close(); } }
const count = (query: string) => sql(db => Number(db.prepare(query).get()!.n));
const rows = (chat: string) => count(`SELECT count(*) AS n FROM messages WHERE thread_id='${chat}'`);
const pending = () => existsSync(at("pending-deletions.json")) ? (JSON.parse(readFileSync(at("pending-deletions.json"), "utf8")) as Array<{ threadIds: string[] }>).filter(entry => entry.threadIds.length).length : 0;
/** The start's own clean-up has ended: each deletion is gone, or waits only for an engine's own folder (or `ms` went by). */
const waiting = () => pending() > 0 && (JSON.parse(readFileSync(at("pending-deletions.json"), "utf8")) as Array<{ threadIds: string[]; owed?: unknown }>).some(entry => entry.threadIds.length && !entry.owed);
const settled = async (ms = 12_000) => { for (const end = Date.now() + ms; waiting() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 100)); };
const listed = async (call: Call) => (await call("GET", "/api/bots?messages=0")).body.bots.map((item: any) => [item.id, item.tasks.map((chat: any) => chat.threadId)]);

it("a bot that is still listed keeps its folders when an older delete of its first chats is finished", { timeout: 120_000 }, async () => {
  await home(db => { for (const chat of ["finch-gone-1", "finch-gone-2"]) recordOwnerDeletion(db, chat); });
  const kept = [["workspaces", "finch", "MEMORY.md"], ["workspaces", "finch.general", "MEMORY.md"], ["workspaces", "finch", "threads", "finch-main", "report.md"], ["skill-state", "finch", "manifest.json"], ["checkpoints", "finch", "0123456789abcdef", "HEAD"]].map(parts => at(...parts));
  const gone = at("workspaces", "finch", "threads", "finch-gone-1", "report.md"), others = [at("workspaces", "robin", "MEMORY.md"), at("checkpoints", "robin", "0123456789abcdef", "HEAD")];
  for (const file of [...kept, gone, ...others]) put(file, "fixture\n");
  put(at("pending-deletions.json"), JSON.stringify([{ id: "1b3f5a1e-6c1d-4a0b-9b52-0d9a8f7c6e51", createdAt: NOW, threadIds: ["finch-gone-1", "finch-gone-2"], botIds: ["finch"], engineHomes: [], attachments: [], artifactBlobs: [], leftovers: [],
    desks: ["finch-gone-1", "finch-gone-2"].map(threadId => ({ botId: "finch", threadId })) },
  // a bot that is really gone still loses its own folders
  { id: "2c4a6b2f-7d2e-4b1c-8c63-1e0b9a8d7f62", createdAt: NOW, threadIds: ["robin-main"], botIds: ["robin"], engineHomes: [], attachments: [], artifactBlobs: [], leftovers: [], desks: [] }]));
  await onServer(async call => {
    await settled();
    expect(await listed(call)).toEqual([["finch", ["finch-main", "finch-old"]], ["wren", ["wren-main"]]]);
    expect((await call("POST", "/api/deletions/retry")).status).toBe(200);
  });
  expect({ kept: kept.map(file => existsSync(file)), gone: [gone, ...others].map(file => existsSync(file)), pending: pending() }).toEqual({ kept: kept.map(() => true), gone: [false, false, false], pending: 0 });
});

const BOT_SCOPE = "INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-finch','bot','finch','[]',0)";
const FAULT = "CREATE TRIGGER fixture_fault BEFORE INSERT ON memory_deny WHEN new.kind='scope' BEGIN SELECT RAISE(ABORT,'fixture fault'); END";
it.each(["restart", "try again"] as const)("a bot's delete that failed after the bot left the list is finished later (%s)", { timeout: 120_000 }, async how => {
  await home(db => { db.exec(BOT_SCOPE); });
  const files = [at("workspaces", "finch", "MEMORY.md"), at("workspaces", "finch", "threads", "finch-old", "report.md")];
  for (const file of files) put(file, "fixture\n");
  await onServer(async call => {
    sql(db => db.exec(FAULT));
    const answer = await call("DELETE", "/api/bots/finch");
    sql(db => db.exec("DROP TRIGGER fixture_fault"));
    expect({ listed: await listed(call), rows: [rows("finch-main"), rows("finch-old")] }, `setup: the bot left the list, its words are still there ${JSON.stringify(answer)}`).toEqual({ listed: [["wren", ["wren-main"]]], rows: [1, 1] });
    if (how === "try again") await call("POST", "/api/deletions/retry");
  });
  if (how === "restart") await onServer(async () => settled());
  expect({ rows: [rows("finch-main"), rows("finch-old")], files: files.map(file => existsSync(file)), other: rows("wren-main") }).toEqual({ rows: [0, 0], files: [false, false], other: 1 });
});

it("a bot's own learning, routines and memory go at the next start when the app stopped inside its delete", { timeout: 120_000 }, async () => {
  await home(db => { db.exec(BOT_SCOPE); });
  for (const id of ["finch", "wren"]) put(at("learning-local", id, "notes.txt"), "fixture\n");
  put(at("routines.json"), JSON.stringify({ version: 1, runs: [], routines: ["finch", "wren"].map(botId => ({ id: `digest-${botId}`, botId, name: `Digest ${botId}`, prompt: "Check the mail.", target: "bot", runOn: "ember", enabled: true,
    schedule: { type: "once", at: NOW + 86_400_000 }, durationMinutes: 30, nextRunAt: NOW + 86_400_000, createdAt: NOW, updatedAt: NOW })) }));
  // the app stops at the first chat's row removal: the list is saved, the bot's own clean-up has not run
  const hook = at("fixture-hook.mjs");
  put(hook, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => { const done = rename(from, to); if (to === ${JSON.stringify(at("bots.json"))} && fs.existsSync(${JSON.stringify(at("fixture-arm"))})) process.kill(process.pid, "SIGKILL"); return done; };
syncBuiltinESMExports();`);
  await onServer(async (call, run) => {
    writeFileSync(at("fixture-arm"), "");
    expect(await call("DELETE", "/api/bots/finch").catch(() => null), "setup: the app stopped inside the delete").toBeNull();
    expect(await waitExited(run), "setup: the killed server exited").toBe(true);
  }, { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  rmSync(at("fixture-arm"));
  expect(JSON.parse(readFileSync(at("bots.json"), "utf8")).map((item: any) => item.id), "setup: the list was saved").toEqual(["wren"]);
  const routines = await onServer(async call => { await settled(); return (await call("GET", "/api/routines")).body.routines.map((item: any) => item.id); });
  expect({ routines, learning: ["finch", "wren"].map(id => existsSync(at("learning-local", id, "notes.txt"))), denied: count("SELECT count(*) AS n FROM memory_deny WHERE kind='scope' AND id='scope-finch'"), rows: rows("finch-main") })
    .toEqual({ routines: ["digest-wren"], learning: [false, true], denied: 1, rows: 0 });
});

it.each(["restart", "try again"] as const)("a delete whose other records could not be removed says so and is finished later (%s)", { timeout: 120_000 }, async how => {
  await home();
  const log = at("decisions.ndjson"), hook = at("fixture-hook.mjs");
  put(log, JSON.stringify({ at: new Date(NOW).toISOString(), threadId: "finch-old", botId: "finch", tool: "Bash", summary: "Hello finch-old", decision: "allowed", source: "owner" }) + "\n");
  put(hook, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => { if (to === ${JSON.stringify(log)} && fs.existsSync(${JSON.stringify(at("fixture-arm"))})) throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" }); return rename(from, to); };
syncBuiltinESMExports();`);
  await onServer(async call => {
    writeFileSync(at("fixture-arm"), "");
    const answer = await call("DELETE", "/api/bots/finch/tasks/finch-old");
    expect({ status: answer.status, rows: rows("finch-old"), summary: readFileSync(log, "utf8").includes("Hello finch-old") }, "setup: the words are gone, the summary is not").toEqual({ status: 200, rows: 0, summary: true });
    expect.soft(answer.body.leftovers).toContainEqual({ what: "Removed; finishing cleanup", where: "local memory; Murage retries automatically" });
    rmSync(at("fixture-arm"));
    if (how === "try again") await call("POST", "/api/deletions/retry");
  }, { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
  if (how === "restart") await onServer(async () => settled());
  expect({ summary: readFileSync(log, "utf8").includes("Hello finch-old"), pending: pending() }).toEqual({ summary: false, pending: 0 });
});

it("an old transcript file never brings back a chat the owner deleted", { timeout: 120_000 }, async () => {
  // the room's own delete was cut off before the list was saved: it is still listed, so its words come over as ever
  await home(db => { for (const key of ["finch-old", "group:room", "room-main"]) recordOwnerDeletion(db, key); }, ["finch-old", "finch-main", "room-main"]);
  for (const chat of ["finch-old", "finch-main", "room-main"]) put(at(`messages-${chat}.json`), JSON.stringify([{ id: `old-${chat}`, role: "user", kind: "text", text: `Hello again ${chat}`, at: NOW }]));
  await onServer(async call => { expect(await listed(call)).toEqual([["finch", ["finch-main"]], ["wren", ["wren-main"]]]); });
  expect({ deleted: rows("finch-old"), file: existsSync(at("messages-finch-old.json")), other: rows("finch-main"), room: rows("room-main") }).toEqual({ deleted: 0, file: false, other: 1, room: 1 });
});

it("a room that could not be deleted keeps what was shared with it", { timeout: 120_000 }, async () => {
  await home();
  const share = (id: string) => sql(db => db.exec(`INSERT INTO room_shares VALUES('${id}','finch','room','room-main','finch-main','q','[]','h','n','pending','${id}',${NOW},${Date.now() + 3_600_000})`));
  share("share-old");
  await onServer(async call => {
    const state = (id: string) => sql(db => db.prepare("SELECT status FROM room_shares WHERE id=?").get(id)!.status);
    // the start ends the shares an earlier run left waiting; the one looked at is asked after that
    for (let i = 0; i < 100 && state("share-old") === "pending"; i++) await new Promise(resolve => setTimeout(resolve, 100));
    share("share-1");
    sql(db => db.exec("CREATE TRIGGER fixture_fault BEFORE INSERT ON owner_deleted_threads BEGIN SELECT RAISE(ABORT,'fixture fault'); END"));
    expect((await call("DELETE", "/api/groups/room")).status).toBe(500);
    sql(db => db.exec("DROP TRIGGER fixture_fault"));
    expect(JSON.parse(readFileSync(at("groups.json"), "utf8")).map((item: any) => item.id)).toEqual(["room"]);
    expect([state("share-old"), state("share-1")]).toEqual(["unavailable", "pending"]);
  });
});

it("chat cleanup finishes without a restart after deleting a conversation", { timeout: 120_000 }, async () => {
  await home();
  await onServer(async call => {
    const path = "/api/bots/finch/tasks/finch-old";
    const reader = new DatabaseSync(at("messages.db"), { readOnly: true });
    try {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT text FROM messages WHERE thread_id = 'finch-old'").get()?.text).toBe("Hello finch-old");
      const answer = await call("DELETE", path);
      expect([answer.status, rows("finch-old"), rows("finch-main")]).toEqual([200, 0, 1]);
      expect(answer.body.leftovers).toContainEqual({ what: "Removed; finishing cleanup", where: "local memory; Murage retries automatically" });
      expect((await call("GET", "/api/deletions/owed?cleanup=1")).body.cleanup.memory).toBe(true);
    } finally { reader.close(); }
    await expect.poll(async () => (await call("GET", "/api/deletions/owed?cleanup=1")).body.cleanup, { timeout: 12_000 }).toEqual({ memory: false, search: false });
    expect(pending()).toBe(0);
    const replay = await call("DELETE", path);
    expect(replay.status).toBe(200);
    expect(replay.body.leftovers ?? []).not.toContainEqual(expect.objectContaining({ where: expect.stringContaining("local memory") }));
    expect(pending()).toBe(0);
  });
});

it.each(["restart", "try again", "unrelated history"])("an unreadable process list only holds the chat's own history (%s)", { timeout: 120_000 }, async how => {
  await home();
  put(at("config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: { claude: { driver: "claudeAgent" }, gemini: { driver: "geminiAgent" } } }));
  const root = at("profile"), desk = at("workspaces", "finch", "threads", "finch-old");
  mkdirSync(desk, { recursive: true });
  const history = join(root, ".claude", "history.jsonl");
  const kept = JSON.stringify({ project: at("elsewhere"), display: "different chat" }) + "\n";
  const unrelated = how === "unrelated history";
  put(history, unrelated ? kept : kept + JSON.stringify({ project: desk, display: "deleted chat" }) + "\n");
  const otherHistory = join(root, ".gemini", "projects.json"), other = JSON.stringify({ projects: { elsewhere: "other" } });
  put(otherHistory, other);
  const hook = at("fixture-check.mjs"), blocked = at("unavailable");
  put(blocked, "");
  put(hook, `import { existsSync } from "node:fs";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const now = Date.now;
  Date.now = () => now() + (existsSync(${JSON.stringify(at("after-grace"))}) ? 180000 : 0);
} else {
  const { useFakeExclusion } = await import(${JSON.stringify(new URL("./testing/engine-exclusion-fake.ts", import.meta.url).href)});
  const fixture = useFakeExclusion(process.platform === "win32" ? "win32" : "posix");
  fixture.onProcesses = () => {
    if (existsSync(${JSON.stringify(blocked)})) throw new Error("process list unavailable");
  };
}`);
  const env = { HOME: root, USERPROFILE: root, NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
  const notices = async (call: Call) => (await call("GET", "/api/deletions/owed")).body.notices.map((notice: { id: string }) => notice.id);
  await onServer(async call => {
    const answer = await call("DELETE", "/api/bots/finch/tasks/finch-old");
    expect([answer.status, rows("finch-old")]).toEqual([200, 0]);
    put(at("after-grace"), "");
    if (unrelated) {
      expect([pending(), await notices(call)]).toEqual([0, []]);
      return;
    }
    expect(pending()).toBe(1);
    expect(readFileSync(history, "utf8")).toContain("deleted chat");
    expect.soft(await notices(call)).toEqual(["owed:claude"]);
    if (how === "try again") {
      const held = await call("POST", "/api/deletions/retry");
      expect.soft(held.body.result.still).toEqual([expect.objectContaining({ engine: "claude", code: "engine-unchecked" })]);
      expect(held.body.result.finished).toEqual([]);
      expect(readFileSync(history, "utf8")).toContain("deleted chat");
      rmSync(blocked);
      const retried = await call("POST", "/api/deletions/retry");
      expect(retried.body.result.started).toBe(1);
      expect(await notices(call)).toEqual([]);
    }
  }, env);
  if (how === "restart") {
    rmSync(blocked);
    await onServer(async call => {
      await expect.poll(() => pending(), { timeout: 12_000 }).toBe(0);
      expect(await notices(call)).toEqual([]);
    }, env);
  }
  expect(pending()).toBe(0);
  expect(readFileSync(otherHistory, "utf8")).toBe(other);
  expect(readFileSync(history, "utf8")).toContain(kept);
  expect(readFileSync(history, "utf8")).not.toContain("deleted chat");
});

it("keeps cleanup visible between dropping the last search table and scrubbing its log", async () => {
  await home();
  const hook = at("search-admission.mjs"), held = at("held"), release = at("release");
  // Pause only the admission after the last DROP, as when an owner turn takes priority.
  put(hook, `import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const { ownerFirst } = await import(${JSON.stringify(new URL("./owner-first.ts", import.meta.url).href)});
  const wait = ownerFirst.wait.bind(ownerFirst);
  ownerFirst.wait = async (kind, signal) => {
    if (kind === "search-removal") {
      const db = new DatabaseSync(${JSON.stringify(at("messages.db"))}, { readOnly: true });
      const left = db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'messages_fts*'").get();
      db.close();
      if (!left) {
        writeFileSync(${JSON.stringify(held)}, "");
        while (!existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    return wait(kind, signal);
  };
}`);
  await onServer(async call => {
    sql(db => db.exec(MESSAGE_SEARCH_DDL + "; INSERT INTO messages_fts(rowid,t) SELECT rowid,text FROM messages"));
    const answer = await call("DELETE", "/api/bots/finch/tasks/finch-old");
    expect(answer.body.leftovers).toContainEqual({ what: "Removed; finishing cleanup", where: "local search index; Murage retries automatically" });
    const status = async () => (await call("GET", "/api/deletions/owed?cleanup=1")).body.cleanup;
    try {
      await expect.poll(() => existsSync(held), { timeout: 12_000 }).toBe(true);
      expect((await status()).search).toBe(true);
      await expect.poll(status, { timeout: 12_000 }).toEqual({ memory: false, search: true });
    } finally { put(release, ""); }
    await expect.poll(status, { timeout: 12_000 }).toEqual({ memory: false, search: false });
  }, { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` });
});
