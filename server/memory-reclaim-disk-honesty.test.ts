// H56 (1) disk honesty (MAIN-RULING :23819): the owner's "hand the space back" names the disk as the cause only when SQLite or the OS
// said so by code (SQLITE_FULL / ENOSPC). Real path: a booted server, POST /api/memory/storage/reclaim (server/index.ts, the v7 branch
// that runs reclaimLineageSpaceInWorker), then GET /api/memory/storage. The failure is a real one and not about disk: another
// connection holds the write lock, so the worker's VACUUM ends with "database is locked" (SQLITE_BUSY).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { setIntegrityFlags } from "./memory/integrity-flags.ts";
import { forgetVacuumRefused } from "./memory/root-set-compaction.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited } from "./testing/strict-fs.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("a hand-back that fails for a reason other than disk never reports the disk as short", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "reclaim-honesty-")), home = join(root, "home"), data = join(home, ".murage");
  mkdirSync(data, { recursive: true }); writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  let run: ReturnType<typeof startServer> | undefined;
  let holder: DatabaseSync | undefined;
  try {
    const port = await freePortBlock([0, 1], 19_871, 200);
    run = startServer(home, port, {});
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    // an older build's file (as database-shutdown-seal.test.ts makes it): the conversion finished, the space not handed back yet,
    // and more than 64 MB free inside the file so the worker goes on to the rewrite
    const setup = new DatabaseSync(join(data, "messages.db"));
    try {
      setup.exec("PRAGMA busy_timeout=10000");
      setup.exec("DELETE FROM memory_lineage_cert");
      setup.exec("CREATE TABLE IF NOT EXISTS memory_root_set_compaction (id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL CHECK(total>=0), done INTEGER NOT NULL CHECK(done>=0), cursor TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, finished_at INTEGER, reclaimed_at INTEGER)");
      setup.exec("INSERT OR REPLACE INTO memory_root_set_compaction(id,total,done,started_at,finished_at) VALUES(1,1,1,1,2)");
      setup.exec("CREATE TABLE fixture_freed(b BLOB)");
      const put = setup.prepare("INSERT INTO fixture_freed(b) VALUES(zeroblob(1048576))");
      for (let i = 0; i < 80; i++) put.run();
      setup.exec("DROP TABLE fixture_freed");
      setup.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { setup.close(); }
    const before = await (await fetch(`http://127.0.0.1:${port}/api/memory/storage`, { headers })).json() as { state: string };
    expect(before.state, JSON.stringify(before)).toBe("reclaim-available");
    // someone else holds the write lock for the whole rewrite: a failure that is not about disk
    holder = new DatabaseSync(join(data, "messages.db"));
    holder.exec("BEGIN IMMEDIATE");
    let status = 0;
    for (let tries = 0; tries < 240 && status !== 202; tries++) {
      status = (await fetch(`http://127.0.0.1:${port}/api/memory/storage/reclaim`, { method: "POST", headers, body: "{}" })).status;
      if (status !== 202) await sleep(250);
    }
    expect(status, run.out().slice(-4000)).toBe(202);
    for (let tries = 0; tries < 1000 && !run.out().includes("[memory] the space hand-back was skipped"); tries++) await sleep(250);
    holder.exec("ROLLBACK"); holder.close(); holder = undefined;
    // the failure happened and it was the lock (not a setup error, not the disk pre-check)
    const skipped = run.out().split("\n").find(line => line.includes("[memory] the space hand-back was skipped")) ?? "";
    expect(skipped, run.out().slice(-4000)).toMatch(/database is locked/);
    const after = await (await fetch(`http://127.0.0.1:${port}/api/memory/storage`, { headers })).json() as { state: string; message?: string };
    // the owner can press it again, and nothing says the disk is short
    expect(after.state, JSON.stringify(after)).toBe("reclaim-available");
    expect(after.message ?? "", JSON.stringify(after)).not.toMatch(/disk space/);
  } finally {
    try { holder?.exec("ROLLBACK"); } catch { /* not in a transaction */ }
    try { holder?.close(); } catch { /* closed */ }
    if (run) { run.child.kill("SIGTERM"); await waitExited(run); }
    removeTempDirSync(root);
  }
});

// H264 (MAIN-RULING n4:36399 item 4; owners: this row and the worker's two lines = q1026-forgetkill, rulings = MAIN; OPEN NO-OWNER none):
// the owner's hand-back runs in the same worker as a forget's one VACUUM (root-set-compaction.ts reclaimWorker), so its rewrite must zero
// what it frees too. Same real path as above: a booted server, POST /api/memory/storage/reclaim, the v7 branch. The line holds a quote
// mark, which the row's JSON column stores escaped, so its bytes are in ONE column of ONE row; anywhere else in messages.db or its log
// is an old image the rewrite left in a page gap.
it("HANDBACK-GAP the owner's hand-back rewrites messages.db and leaves each line once, in its row: no second image in a page gap", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "reclaim-gap-")), home = join(root, "home"), data = join(home, ".murage"), file = join(data, "messages.db");
  mkdirSync(data, { recursive: true }); writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const line = 'the "quayside ledger" stays by the door';
  let run: ReturnType<typeof startServer> | undefined;
  try {
    const port = await freePortBlock([0, 1], 19_871, 200);
    run = startServer(home, port, {});
    expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    const setup = new DatabaseSync(file);
    try {
      setup.exec("PRAGMA busy_timeout=10000");
      const add = setup.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('h264-thread',?,?,'user','text',?,?)");
      const row = (id: string, at: number, text: string) => add.run(id, at, text, JSON.stringify({ id, at, role: "user", kind: "text", text }));
      // the second image is of the rows the table's first page held before it split; the split's own pointers then overwrite the first
      // of them from the page's end, so the line is the fourth row, not the first
      for (let n = 0; n < 3; n++) row(`h264-head-${n}`, 1 + n, `head ${n} ${"x".repeat(240)}`);
      row("h264-line", 4, line);
      for (let n = 0; n < 400; n++) row(`h264-fill-${n}`, 5 + n, `filler ${n} ${"x".repeat(240)}`);
      setup.exec("DELETE FROM memory_lineage_cert");
      setup.exec("CREATE TABLE IF NOT EXISTS memory_root_set_compaction (id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL CHECK(total>=0), done INTEGER NOT NULL CHECK(done>=0), cursor TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, finished_at INTEGER, reclaimed_at INTEGER)");
      setup.exec("INSERT OR REPLACE INTO memory_root_set_compaction(id,total,done,started_at,finished_at) VALUES(1,1,1,1,2)");
      setup.exec("CREATE TABLE fixture_freed(b BLOB)");
      const put = setup.prepare("INSERT INTO fixture_freed(b) VALUES(zeroblob(1048576))");
      for (let i = 0; i < 80; i++) put.run();
      setup.exec("DROP TABLE fixture_freed");
      setup.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { setup.close(); }
    const sizeBefore = statSync(file).size;
    let status = 0;
    for (let tries = 0; tries < 240 && status !== 202; tries++) {
      status = (await fetch(`http://127.0.0.1:${port}/api/memory/storage/reclaim`, { method: "POST", headers, body: "{}" })).status;
      if (status !== 202) await sleep(250);
    }
    expect(status, run.out().slice(-4000)).toBe(202);
    const reclaimed = () => { const db = new DatabaseSync(file, { readOnly: true }); try { return (db.prepare("SELECT reclaimed_at AS at FROM memory_root_set_compaction WHERE id=1").get() as { at: number | null } | undefined)?.at != null; } catch { return false; } finally { db.close(); } };
    for (let tries = 0; tries < 800 && !reclaimed(); tries++) await sleep(250);
    const rows = (() => { const db = new DatabaseSync(file, { readOnly: true }); try { return Number((db.prepare("SELECT count(*) AS n FROM messages WHERE text=?").get(line) as { n: number }).n); } finally { db.close(); } })();
    const images: string[] = [];
    for (const name of [file, `${file}-wal`]) {
      const bytes = existsSync(name) ? readFileSync(name) : Buffer.alloc(0);
      for (let at = -1; (at = bytes.indexOf(line, at + 1)) >= 0;) images.push(`${name.endsWith("-wal") ? "log" : "page " + (Math.floor(at / 4096) + 1)}@${at}`);
    }
    // the rewrite ran (the 80 MB of free pages are gone), the row is live, and its line is nowhere else
    expect({ reclaimed: reclaimed(), rewritten: statSync(file).size < sizeBefore / 2, rows, images: images.length }, `HANDBACK-GAP images of the line at ${images.join(", ")}; ${run.out().slice(-1500)}`)
      .toEqual({ reclaimed: true, rewritten: true, rows: 1, images: 1 });
  } finally {
    if (run) { run.child.kill("SIGTERM"); await waitExited(run); }
    removeTempDirSync(root);
  }
});

// The one rewrite an owed Forget waits for is refused by exactly these facts, and allowed again as soon as each is over: the wait
// (memory/forget-one.ts finishOwedForgetVacuum) asks this same function.
it("FORGET-REWRITE-RULES each fact that refuses a forget's rewrite refuses it only while it lasts", () => {
  const root = mkdtempSync(join(tmpdir(), "forget-rewrite-")), db = new DatabaseSync(join(root, "messages.db"));
  const room = () => 1e15, seen: Record<string, boolean[]> = {};
  try {
    db.exec("CREATE TABLE memory_scope_bindings(id TEXT PRIMARY KEY,subject_type TEXT,subject_id TEXT); CREATE TABLE memory_revoke_jobs(revoke_id INTEGER PRIMARY KEY,state TEXT)");
    const facts: Array<[string, () => void, () => void]> = [
      ["integrity", () => setIntegrityFlags(db, { pending: true }), () => setIntegrityFlags(db, { pending: false })],
      ["transaction", () => db.exec("BEGIN"), () => db.exec("COMMIT")],
      ["revocation", () => db.exec("INSERT INTO memory_scope_bindings VALUES('r','system','memory-revocation')"), () => db.exec("DELETE FROM memory_scope_bindings")],
      ["marker active", () => db.exec("INSERT INTO memory_revoke_jobs VALUES(1,'active')"), () => db.exec("UPDATE memory_revoke_jobs SET state='done'")],
      ["marker undoing", () => db.exec("UPDATE memory_revoke_jobs SET state='undoing'"), () => db.exec("UPDATE memory_revoke_jobs SET state='undone'")],
    ];
    for (const [name, on, off] of facts) { const said = [forgetVacuumRefused(db, room)]; on(); said.push(forgetVacuumRefused(db, room)); off(); said.push(forgetVacuumRefused(db, room)); seen[name] = said; }
    seen.disk = [forgetVacuumRefused(db, room), forgetVacuumRefused(db, () => 0), forgetVacuumRefused(db, () => null), forgetVacuumRefused(db, room)];
    expect(seen).toEqual({ integrity: [false, true, false], transaction: [false, true, false], revocation: [false, true, false], "marker active": [false, true, false], "marker undoing": [false, true, false], disk: [false, true, true, false] });
  } finally { db.close(); removeTempDirSync(root); }
});
