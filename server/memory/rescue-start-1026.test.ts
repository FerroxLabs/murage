// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-rescuestart (MAIN-RULING r264 (ii), (iii), r280). Owner = q1026-rescuestart. Through the real server (server/index.ts) on a data folder that
// still owes the purge of leftover recall views (recall-view-schema.ts finishRecallPurge), as a folder last opened by 1.0.23 or 1.0.24 does,
// on both paths of the open (database.ts): "16" = already at this format, "15" = the first start after the update.
//   W-PURGE-TORN-VIEW  a torn page in a leftover view: the app opens, memory is set aside, the rescue copy holds every chat line, note and
//                      record; the second start opens too. Base: the server ends before it listens.
//   W-PURGE-TORN-LOOK  the same when the torn page is the one the purge's first look reads (recallPurgeOwed). Base: format 16 opens with memory
//                      on; format 15 sets it aside at the first start and opens with memory on at the second.
//   W-PURGE-BUSY       another program reads the file through the whole wait: the app opens with memory on and the purge owed; the next start
//                      finishes it. Base: the server ends before it listens.
//   W-LEFTOVER-FORGET  a Forget made in that session takes its record's words out of the leftover views, and only those.
//                      The three Forgets that leave no job for those words: leftover-forget-1026.test.ts.
//   W-LEFTOVER-RECALL  a word that stands only in a leftover ready view finds nothing in the owner's memory list or in a bot's recall.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { stepBackMemoryFormatTo15 } from "../installation-memory-downgrade.ts";
import { backupFixture } from "../testing/backup-fixture.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { powerBlockTestEnv } from "../testing/power-block-test.ts";
import { lexicalViewPage } from "./recall-view-index.ts";
import { scopeSetHandle } from "./oneindex.ts";
import type { RecallViewHandle } from "./recall-view.ts";
import { contentOf, missingRows } from "./testing/rescue-content.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const posixOnly = describe.skipIf(process.platform === "win32");
const TERMS = 6000, LINES = 400, WORD = "quillotern", VIEW_ONLY = "zqxjvkleftover";
// what the owner wrote or saved: none of it is derived, and no migration step rewrites a row of these
const OWNED = ["messages", "memory_records", "memory_sources", "memory_source_versions", "memory_evidence", "memory_scopes"] as const;
const children: ChildProcess[] = [], parents: string[] = [];
afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const parent of parents) await removeTempDir(parent);
});

function writeView(db: DatabaseSync): void {
  db.exec("BEGIN");
  db.exec("INSERT OR IGNORE INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture-view','g1',0,0,'building',1,'fixture-digest',0,0)");
  db.exec("INSERT OR IGNORE INTO memory_recall_view_scopes(view_id,generation,scope_id) VALUES('fixture-view','g1','fixture-scope')");
  db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<?)
    INSERT OR IGNORE INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) SELECT 'fixture-view','g1',printf('t%07d-',n)||?,n,printf('fixture-rec-%07d',n),1 FROM seq`).run(TERMS, "x".repeat(200));
  const term = db.prepare("INSERT OR IGNORE INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) VALUES('fixture-view','g1',?,?,?,1)");
  term.run(WORD, 1, "fixture-secret"); term.run("locker", 1, "fixture-secret"); term.run("garden", 2, "fixture-kept"); term.run(VIEW_ONLY, 2, "fixture-kept");
  db.exec("UPDATE memory_recall_views SET state='ready'");
  db.exec("COMMIT");
}
/** One bot, LINES + 1 chat lines, two saved records with their sources, and one ready leftover view without a done mark (the purge is owed). */
function folder(format: "15" | "16"): { parent: string; data: string; file: string } {
  const f = backupFixture();
  parents.push(f.parent);
  const line = f.db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('older',?,?,'user','text',?,?)");
  f.db.exec("BEGIN");
  for (let n = 0; n < LINES; n++) { const text = `older line ${n} ${"w".repeat(n % 90)}`; line.run(`older-${n}`, n + 2, text, JSON.stringify({ id: `older-${n}`, at: n + 2, role: "user", kind: "text", text })); }
  f.db.exec("INSERT INTO memory_scopes VALUES('fixture-scope','bot','bot','[]',0)");
  for (const [id, text] of [["fixture-secret", `the ${WORD} locker code`], ["fixture-kept", "the garden gate is green"]] as const) {
    f.db.prepare("INSERT INTO memory_sources VALUES(?,'fixture-scope','older',?,NULL,1,?,'message','owner','ok',NULL,'active')").run(`${id}-src`, `${id}-msg`, `${id}-h`);
    f.db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,'{}',1)").run(`${id}-src`, `${id}-h`);
    f.db.prepare("INSERT INTO memory_records VALUES(?,1,'fixture-scope','fact',?,'owner-statement','active',0,1,NULL,NULL,1)").run(id, text);
    f.db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,4)").run(id, `${id}-src`);
  }
  f.db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)"); f.db.close();
  if (format === "15") stepBackMemoryFormatTo15(f.data);
  const file = join(f.data, "messages.db"), db = new DatabaseSync(file);
  writeView(db);
  const version = Number((db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get() as { v: number }).v);
  db.exec("DELETE FROM transcript_index_state WHERE name='recall_views_1022'; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
  expect(version, "fixture: the format the start meets").toBe(Number(format));
  return { parent: f.parent, data: f.data, file };
}
/** A torn write in the last leaf of the view's terms in key order, so the purge's first chunks can go before the damage is met. */
function tearLastTermLeaf(file: string): void {
  const db = new DatabaseSync(file);
  const size = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  const page = Number((db.prepare("SELECT pageno FROM dbstat WHERE name='memory_recall_view_terms' AND pagetype='leaf' ORDER BY path DESC LIMIT 1").get() as { pageno: number }).pageno);
  db.close();
  const fd = openSync(file, "r+");
  try { writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (page - 1) * size); } finally { closeSync(fd); }
}
function look<T>(file: string, read: (db: DatabaseSync) => T): T { const db = new DatabaseSync(file, { readOnly: true }); try { return read(db); } finally { db.close(); } }
const n = (db: DatabaseSync, sql: string) => Number(Object.values(db.prepare(sql).get() ?? { x: 0 })[0]);
const termsOf = (file: string, record: string) => look(file, db => (db.prepare("SELECT term FROM memory_recall_view_terms WHERE record_id=? ORDER BY term").all(record) as Array<{ term: string }>).map(row => row.term));
const purge = (file: string) => look(file, db => ({ terms: n(db, "SELECT count(*) FROM memory_recall_view_terms"), views: n(db, "SELECT count(*) FROM memory_recall_views"), done: n(db, "SELECT done FROM transcript_index_state WHERE name='recall_views_1022'") === 1 }));
const rescues = (parent: string) => readdirSync(parent).filter(name => name.startsWith("installation-rescue-")).map(name => join(parent, name));

type Api = (path: string, body?: unknown) => Promise<{ status: number; body: any }>;
async function boot(parent: string, data: string): Promise<{ api: Api; log: () => string; child: ChildProcess; hold: string | null }> {
  const port = await freePortBlock([0, 1]);
  const home = join(parent, "home"); mkdirSync(home, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  let out = "", exited = false;
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: data,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "" },
  });
  children.push(child);
  child.stdout!.on("data", c => (out += c)); child.stderr!.on("data", c => (out += c)); child.once("exit", () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  let listening = false;
  for (const deadline = Date.now() + 120_000; !exited && Date.now() < deadline;) {
    try { if ((await fetch(`${base}/api/health`)).ok) { listening = true; break; } } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  // THE behavioural assertion: the app opens
  expect(listening, `the server did not listen (exited=${exited}). log tail:\n${out.slice(-3000)}`).toBe(true);
  const { secret } = (await fetch(`${base}/api/desktop-secret`).then(r => r.json())) as { secret: string };
  const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const api: Api = async (path, body) => { const answer = await fetch(base + path, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) }); return { status: answer.status, body: await answer.json().catch(() => null) }; };
  expect(((await api("/api/threads/thread/messages?limit=50")).body.messages as Array<{ text?: string }>).map(m => m.text), "the chat opens").toContain("WAL-visible transcript");
  return { api, log: () => out, child, hold: (await api("/api/health")).body.memoryIntegrity?.hold ?? null };
}
/** Another program (a backup, a sync, an antivirus) reading messages.db in its own process until `release`. */
async function holdFile(file: string): Promise<{ held: () => boolean; release: () => Promise<void> }> {
  const holder = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_meta").get(); process.stdout.write("held"); process.stdin.on("end", () => { db.close(); process.exit(0); }); process.stdin.resume();`, file], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(holder);
  await new Promise<void>((resolve, reject) => { holder.stdout!.once("data", () => resolve()); holder.once("exit", code => reject(new Error(`holder exited ${code}`))); });
  return { held: () => holder.exitCode === null, release: async () => { const gone = new Promise(resolve => holder.once("exit", resolve)); holder.stdin!.end(); await gone; } };
}

posixOnly("a start that owes the purge of leftover recall views (real server)", () => {
  for (const format of ["16", "15"] as const) {
    it(`W-PURGE-TORN-VIEW (${format}): a torn page in a leftover view -> the app opens, memory set aside, a rescue copy with every chat line, note and record; again at the next start`, async () => {
      const { parent, data, file } = folder(format);
      tearLastTermLeaf(file);
      const before = contentOf(data, parent), bots = readFileSync(join(data, "bots.json"), "utf8");
      expect({ lines: before.get("messages")?.length, records: before.get("memory_records")?.length }, "fixture").toEqual({ lines: LINES + 1, records: 2 });
      for (const start of ["first", "second"]) {
        const server = await boot(parent, data);
        expect(server.hold, `W-PURGE-TORN-VIEW ${start} start: memory set aside`).toBe("MEMORY_UNREADABLE_AT_OPEN");
        await waitForExit(server.child, { signal: "SIGTERM" });
        expect(rescues(parent), `W-PURGE-TORN-VIEW ${start} start: one rescue copy`).toHaveLength(1);
      }
      const copy = rescues(parent)[0]!;
      expect(missingRows(before, contentOf(copy, parent), OWNED), "W-PURGE-TORN-VIEW: rows the rescue copy lacks").toEqual([]);
      expect(readFileSync(join(copy, "bots.json"), "utf8"), "W-PURGE-TORN-VIEW: the bots list in the copy").toBe(bots);
      expect(missingRows(before, contentOf(data, parent), OWNED), "W-PURGE-TORN-VIEW: rows the folder itself lost").toEqual([]);
    }, 300_000);

    it(`W-PURGE-BUSY + W-LEFTOVER-FORGET (${format}): another program holds the file for the whole start -> the app opens with memory on; a Forget takes its words from the leftover view; the next start finishes the purge`, async () => {
      const { parent, data, file } = folder(format);
      const before = contentOf(data, parent);
      const other = await holdFile(file);
      const server = await boot(parent, data);
      expect({ held: other.held(), hold: server.hold, rescues: rescues(parent).length, done: purge(file).done }, "W-PURGE-BUSY: open, memory on, nothing set aside, the purge owed").toEqual({ held: true, hold: null, rescues: 0, done: false });
      await other.release();
      // the leftover view still stands, with both records' words
      expect({ secret: termsOf(file, "fixture-secret"), kept: termsOf(file, "fixture-kept") }, "fixture: the leftover view holds the words").toEqual({ secret: ["locker", WORD], kept: ["garden", VIEW_ONLY] });
      const list = async (query: string) => { const answer = await server.api("/api/memory/action", { action: "list", query }); expect(answer.status, JSON.stringify(answer.body).slice(0, 400)).toBe(200); return JSON.stringify(answer.body); };
      expect(await list("garden"), "fixture: the owner's list finds a saved record").toContain("fixture-kept");
      expect(await list(VIEW_ONLY), "W-LEFTOVER-RECALL: a word only the leftover view holds finds nothing in the owner's list").not.toContain("fixture-kept");
      const forgot = await server.api("/api/memory/action", { action: "forget", kind: "record", id: "fixture-secret" });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      expect(await list(WORD), "W-LEFTOVER-FORGET: the forgotten record is not listed").not.toContain("fixture-secret");
      await expect.poll(() => termsOf(file, "fixture-secret"), { timeout: 60_000, interval: 250, message: "W-LEFTOVER-FORGET: the forgotten record's words in the leftover view" }).toEqual([]);
      expect(termsOf(file, "fixture-kept"), "W-LEFTOVER-FORGET: it was the Forget, not a purge: the other record's words still stand").toEqual(["garden", VIEW_ONLY]);
      await waitForExit(server.child, { signal: "SIGTERM" });
      const next = await boot(parent, data);
      expect(next.hold).toBeNull();
      await waitForExit(next.child, { signal: "SIGTERM" });
      expect(purge(file), "W-PURGE-BUSY: the next start finished the purge").toEqual({ terms: 0, views: 0, done: true });
      expect(readFileSync(file).toString("latin1").split(WORD).length - 1, "W-LEFTOVER-FORGET: the word is nowhere in the file").toBe(0);
      expect(missingRows(before, contentOf(data, parent), ["messages"]), "W-PURGE-BUSY: chat lines lost").toEqual([]);
    }, 300_000);
  }

  for (const format of ["16", "15"] as const) {
    it(`W-PURGE-TORN-LOOK (${format}): the torn page is the one the purge's first look reads, on a file whose mark says done -> memory set aside with a rescue copy, at both starts`, async () => {
      const { parent, data, file } = folder(format);
      const db = new DatabaseSync(file);
      db.exec("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('recall_views_1022',1,0,0); PRAGMA wal_checkpoint(TRUNCATE)");
      const size = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
      const roots = (db.prepare("SELECT rootpage FROM sqlite_schema WHERE tbl_name='memory_recall_view_terms' AND rootpage>0").all() as Array<{ rootpage: number }>).map(row => Number(row.rootpage));
      db.close();
      const fd = openSync(file, "r+");
      try { for (const page of roots) writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (page - 1) * size); } finally { closeSync(fd); }
      const before = contentOf(data, parent);
      for (const start of ["first", "second"]) {
        const server = await boot(parent, data);
        expect(server.hold, `W-PURGE-TORN-LOOK ${start} start: memory set aside`).toBe("MEMORY_UNREADABLE_AT_OPEN");
        await waitForExit(server.child, { signal: "SIGTERM" });
        expect(rescues(parent), `W-PURGE-TORN-LOOK ${start} start: one rescue copy`).toHaveLength(1);
      }
      expect(missingRows(before, contentOf(rescues(parent)[0]!, parent), OWNED), "W-PURGE-TORN-LOOK: rows the rescue copy lacks").toEqual([]);
    }, 300_000);
  }

  it("W-LEFTOVER-RECALL: a bot's recall over the scope finds a saved word, never a word only a ready leftover view holds", () => {
    const { file } = folder("16");
    look(file, db => {
      expect(n(db, `SELECT count(*) FROM memory_recall_view_terms WHERE term='${VIEW_ONLY}'`), "fixture: the word stands in the ready view").toBe(1);
      const handle = scopeSetHandle({ scopes: ["fixture-scope"], lineage: [], personScopes: new Set<string>(), room: false } as never, n(db, "SELECT epoch FROM memory_recall_epoch WHERE id=1")) as unknown as RecallViewHandle;
      expect(JSON.stringify(lexicalViewPage(db, "garden", handle, 5)), "W-LEFTOVER-RECALL control: a saved word is found").toContain("fixture-kept");
      expect(JSON.stringify(lexicalViewPage(db, VIEW_ONLY, handle, 5)), "W-LEFTOVER-RECALL: a word only the view holds").not.toContain("fixture-");
    });
  });
});
