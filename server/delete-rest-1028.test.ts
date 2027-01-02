// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A delete that could not remove everything stays owed until it has: messages the database would not let go, and old transcript files. Every row
// goes through the real server: the DELETE the app sends, the next start.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { freePortBlock } from "./testing/ports.ts";
import { desktopHeaders, healthOk, signalServer, startServer, waitExited, waitForDeletionBootPass, type Run } from "./testing/strict-fs.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const NOW = Date.now() - 3_600_000;
const task = (threadId: string) => ({ threadId, title: `Fixture ${threadId}`, createdAt: NOW, resumeCursors: {} });
const at = (...parts: string[]) => join(DATA_DIR, ...parts);
useOutsideStoreFixture();
beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });
afterEach(() => closeDatabase());

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const bot = (id: string, name: string, chats: string[]) => ({ id, name, threadId: chats[0], section: "Ops", modelSelection: { instanceId: "fixture-none", model: "fixture" }, tasks: chats.map(task) });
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
async function onServer<T>(use: (call: Call, run: Run) => Promise<T>, env: Record<string, string> = {}): Promise<T> {
  const port = await freePortBlock([0, 1], 22_961, 2_000), run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR, ...env });
  try {
    expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    return await use(async (method, path) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers }); return { status: response.status, body: await response.json() }; }, run);
  } finally {
    if (run.exited() === undefined) signalServer(run, "SIGTERM");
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

const FAULT = (chat: string) => `CREATE TRIGGER fixture_fault BEFORE DELETE ON messages WHEN old.thread_id='${chat}' BEGIN SELECT RAISE(ABORT,'fixture fault'); END`;
const mend = () => sql(db => db.exec("DROP TRIGGER fixture_fault"));

for (const how of ["restart", "try again"] as const) it(`messages a bot's delete could not remove stay owed and go later (${how})`, { timeout: 120_000 }, async ({ signal }) => {
  await home();
  await onServer(async call => {
    sql(db => db.exec(FAULT("finch-old")));
    const answer = await call("DELETE", "/api/bots/finch");
    mend();
    expect({ status: answer.status, listed: await listed(call), rows: [rows("finch-main"), rows("finch-old")] }, "setup: the bot left the list, one chat's words are still there").toEqual({ status: 200, listed: [["wren", ["wren-main"]]], rows: [0, 1] });
    expect.soft(answer.body.leftovers).toContainEqual({ what: "Removed; finishing cleanup", where: "local memory; Murage retries automatically" });
    if (how === "try again") await call("POST", "/api/deletions/retry");
  });
  if (how === "restart") await onServer((_call, run) => waitForDeletionBootPass(run, signal));
  expect({ rows: rows("finch-old"), other: rows("wren-main") }).toEqual({ rows: 0, other: 1 });
});

it.each([["bot", "/api/bots/finch/tasks/finch-old"], ["room", "/api/groups/room/tasks/room-old"]] as const)("a %s's chat whose messages could not be removed stays in the list, and a second Delete works", { timeout: 120_000 }, async (_name, path) => {
  const chat = path.split("/").at(-1)!;
  await home(db => { db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES('room-old','m-room-old',?,'user','text','Hello room-old',?)").run(NOW, JSON.stringify({ id: "m-room-old", role: "user", kind: "text", text: "Hello room-old", at: NOW })); });
  const groups = JSON.parse(readFileSync(at("groups.json"), "utf8")); groups[0].tasks.push(task("room-old")); put(at("groups.json"), JSON.stringify(groups));
  await onServer(async call => {
    const chats = async () => { const { bots, groups } = (await call("GET", "/api/bots?messages=0")).body; return [...bots, ...(groups ?? [])].flatMap((item: any) => (item.tasks ?? []).map((one: any) => one.threadId)); };
    sql(db => db.exec(FAULT(chat)));
    expect((await call("DELETE", path)).status, "setup: the delete is not said done").toBe(500);
    mend();
    expect({ listed: (await chats()).includes(chat), rows: rows(chat) }).toEqual({ listed: true, rows: 1 });
    expect((await call("DELETE", path)).status).toBe(200);
    expect({ listed: (await chats()).includes(chat), rows: rows(chat) }).toEqual({ listed: false, rows: 0 });
  });
});

it("old transcript files of a deleted chat go when the next start finishes its delete", { timeout: 120_000 }, async () => {
  await home();
  const files = ["messages-finch-gone.json", "messages-finch-gone.json.imported"].map(name => at(name)), kept = at("messages-finch-old.json.imported");
  for (const file of [...files, kept]) put(file, "[]\n");
  put(at("pending-deletions.json"), JSON.stringify([{ id: "1b3f5a1e-6c1d-4a0b-9b52-0d9a8f7c6e52", createdAt: NOW, threadIds: ["finch-gone"], engineHomes: [], attachments: [], artifactBlobs: [], leftovers: [], desks: [] }]));
  await onServer(async () => settled());
  expect({ files: files.map(file => existsSync(file)), kept: existsSync(kept), pending: pending() }).toEqual({ files: [false, false], kept: true, pending: 0 });
});
