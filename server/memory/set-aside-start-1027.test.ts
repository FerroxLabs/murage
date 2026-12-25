// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory set aside AFTER its update went through (here: a torn page in the leftover recall views, database.ts): the app opens like after any
// other set-aside, and this start makes no index over memory tables that may be torn too. Real server on a folder of the format before, whose
// memory_sources index this start still has to make.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { stepBackMemoryFormatTo15 } from "../installation-memory-downgrade.ts";
import { backupFixture } from "../testing/backup-fixture.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { powerBlockTestEnv } from "../testing/power-block-test.ts";
import { downgradeMemorySchema } from "./schema.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const posixOnly = describe.skipIf(process.platform === "win32");
const children: ChildProcess[] = [], parents: string[] = [];
afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const parent of parents) await removeTempDir(parent);
});
/** A folder at the format before this one with enough memory rows that their tables have many pages. */
function folder(): { parent: string; data: string; file: string } {
  const f = backupFixture(); parents.push(f.parent);
  f.db.exec("BEGIN; INSERT INTO memory_scopes VALUES('fixture-scope','bot','bot','[]',0)");
  const source = f.db.prepare("INSERT INTO memory_sources VALUES(?,'fixture-scope','older',?,NULL,1,?,'message','owner','ok',NULL,'active')");
  for (let n = 0; n < 1500; n++) source.run(`fixture-src-${String(n).padStart(6, "0")}`, `m-${n}`, `h-${n}`);
  f.db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)"); f.db.close();
  stepBackMemoryFormatTo15(f.data);
  const file = join(f.data, "messages.db"), db = new DatabaseSync(file);
  db.exec(`DROP INDEX IF EXISTS memory_sources_scope; BEGIN;
    INSERT OR IGNORE INTO memory_recall_views(view_id,generation,authority_epoch,roster_revision,state,scope_count,digest,room_reader,watermark) VALUES('fixture-view','g1',0,0,'building',1,'fixture-digest',0,0);
    INSERT OR IGNORE INTO memory_recall_view_scopes(view_id,generation,scope_id) VALUES('fixture-view','g1','fixture-scope')`);
  db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<6000)
    INSERT OR IGNORE INTO memory_recall_view_terms(view_id,generation,term,sequence,record_id,version) SELECT 'fixture-view','g1',printf('t%07d-',n)||?,n,printf('fixture-rec-%07d',n),1 FROM seq`).run("x".repeat(200));
  db.exec("UPDATE memory_recall_views SET state='ready'; COMMIT; DELETE FROM transcript_index_state WHERE name='recall_views_1022'; PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
  return { parent: f.parent, data: f.data, file };
}
function tearMiddleLeaf(file: string, table: string): void {
  const db = new DatabaseSync(file);
  const size = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  const pages = (db.prepare("SELECT pageno FROM dbstat WHERE name=? AND pagetype='leaf' ORDER BY path").all(table) as Array<{ pageno: number }>).map(row => Number(row.pageno));
  db.close();
  expect(pages.length, `fixture: ${table} has many pages`).toBeGreaterThan(4);
  const fd = openSync(file, "r+");
  try { writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (pages[Math.floor(pages.length / 2)]! - 1) * size); } finally { closeSync(fd); }
}
const rescues = (parent: string) => readdirSync(parent).filter(name => name.startsWith("installation-rescue-"));
type Api = (path: string, body?: unknown) => Promise<{ status: number; body: any }>;
async function boot(parent: string, data: string, execArgv: string[] = []): Promise<{ api: Api; log: () => string; child: ChildProcess; hold: string | null }> {
  const port = await freePortBlock([0, 1]);
  const home = join(parent, "home"); mkdirSync(home, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  let out = "", exited = false;
  const child = spawn(process.execPath, [...execArgv, join(SERVER_DIR, "index.ts")], {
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

posixOnly("memory set aside after its update went through (real server)", () => {
  it("torn pages in the leftover views and in the memory sources -> the app opens, memory set aside; again at the next start", async () => {
    const { parent, data, file } = folder();
    tearMiddleLeaf(file, "memory_recall_view_terms"); tearMiddleLeaf(file, "memory_sources");
    for (const start of ["first", "second"]) {
      const server = await boot(parent, data);
      expect(server.hold, `${start} start: memory set aside`).toBe("MEMORY_UNREADABLE_AT_OPEN");
      await waitForExit(server.child, { signal: "SIGTERM" });
      expect(rescues(parent), `${start} start: one rescue copy`).toHaveLength(1);
    }
  }, 300_000);

  it("one torn page of the memory sources in an older folder -> the app opens, memory set aside; again at the next start", async () => {
    const { parent, data, file } = folder();
    const db = new DatabaseSync(file); downgradeMemorySchema(db, 13); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    tearMiddleLeaf(file, "memory_sources");
    for (const start of ["first", "second"]) {
      const server = await boot(parent, data);
      expect(server.hold, `${start} start: memory set aside`).toBe("MEMORY_UNREADABLE_AT_OPEN");
      await waitForExit(server.child, { signal: "SIGTERM" });
      expect(rescues(parent), `${start} start: one rescue copy`).toHaveLength(1);
    }
  }, 300_000);

  it("a memory index that cannot be made though no page is damaged -> the start ends, as before, and memory is not set aside", async () => {
    const { parent, data } = folder();
    // the one statement that makes it fails for a reason that is no damage (SQLITE_NOMEM); a folder the update accepts holds nothing that would
    const fails = `data:text/javascript,${encodeURIComponent(`import { DatabaseSync } from "node:sqlite"; const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function (sql) { if (/CREATE INDEX IF NOT EXISTS memory_sources_scope /.test(sql)) throw Object.assign(new Error("out of memory"), { code: "ERR_SQLITE_ERROR", errcode: 7 }); return exec.call(this, sql); };`)}`;
    const failed = await boot(parent, data, ["--import", fails]).then(server => `the app opened, hold ${server.hold}:\n${server.log().slice(-3000)}`, (error: Error) => error.message);
    expect(failed).toMatch(/the server did not listen \(exited=true\)/);
    expect(failed).toContain("out of memory");
    expect(rescues(parent)).toHaveLength(0);
  }, 300_000);
});
