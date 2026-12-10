// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// RESTORE-PARK r3.1 section 5 (Cloud reset and undo): the marker murage-commands writes into the staged messages.db is consumed once at
// boot, inside one transaction, before anything reads email rows. T20 server half; crash variants C3b, C3c.
import { removeTempDirSync } from "../testing/cleanup.ts";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertNoRestoreMarkerPending, consumeRestoreMarker } from "./restore-marker.ts";
import * as restore from "./restore.ts";
import { sqliteRestoreEffects } from "./restore-job-effects.ts";
import { ensureWriteRevision } from "../app-write-revision.ts";

let dir: string;
const dbPath = () => join(dir, "messages.db");
const open = () => new DatabaseSync(dbPath());
const seed = (opts: { marker?: boolean } = { marker: true }) => {
  const db = open();
  db.exec("CREATE TABLE email_bindings (bot_id TEXT PRIMARY KEY, state TEXT NOT NULL, step TEXT, revision INTEGER NOT NULL DEFAULT 0)");
  db.exec("INSERT INTO email_bindings (bot_id, state) VALUES ('b1','removing'), ('b2','active')");
  if (opts.marker !== false) {
    db.exec("CREATE TABLE restore_pending (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL)");
    db.exec("INSERT INTO restore_pending VALUES ('r1','reset',1)");
  }
  db.close();
};
const states = () => { const db = open(); try { return db.prepare("SELECT bot_id, state FROM email_bindings ORDER BY bot_id").all(); } finally { db.close(); } };
const hasMarker = () => { const db = open(); try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='restore_pending'").get()); } finally { db.close(); } };

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "restore-marker-")); });
afterEach(() => { removeTempDirSync(dir); });

describe("consumeRestoreMarker", () => {
  it("T20: a marked database is prepared (removal parked, live binding unverified) and the marker is gone", () => {
    seed();
    expect(consumeRestoreMarker(dir)).toBe(true);
    expect(states()).toEqual([{ bot_id: "b1", state: "removal_parked" }, { bot_id: "b2", state: "restored_unverified" }]);
    expect(hasMarker()).toBe(false);
  });
  it("T20: consumed once: a second boot does nothing, so a Keep or Reconnect after the first boot is never re-parked", () => {
    seed();
    consumeRestoreMarker(dir);
    const db = open();
    db.exec("UPDATE email_bindings SET state='active' WHERE bot_id='b1'");
    db.close();
    expect(consumeRestoreMarker(dir)).toBe(false);
    expect(states()).toEqual([{ bot_id: "b1", state: "active" }, { bot_id: "b2", state: "restored_unverified" }]);
  });
  it("an unmarked database is left exactly as it is; a missing database is not created", () => {
    seed({ marker: false });
    const was = seedRevision();
    expect(consumeRestoreMarker(dir)).toBe(false);
    expect(revision()).toEqual(was);
    expect(states()).toEqual([{ bot_id: "b1", state: "removing" }, { bot_id: "b2", state: "active" }]);
    const empty = mkdtempSync(join(tmpdir(), "restore-marker-empty-"));
    try { expect(consumeRestoreMarker(empty)).toBe(false); expect(() => readFileSync(join(empty, "messages.db"))).toThrow(); }
    finally { removeTempDirSync(empty); }
  });
  it("C3c: a crash inside the consumer transaction leaves the marker and the old rows; the next boot redoes it", () => {
    seed();
    const real = restore.prepareRestoredEmail;
    expect(() => consumeRestoreMarker(dir, { prepare: db => { real(db); throw new Error("power cut"); } })).toThrow("power cut");
    expect(states()).toEqual([{ bot_id: "b1", state: "removing" }, { bot_id: "b2", state: "active" }]);
    expect(hasMarker()).toBe(true);
    expect(consumeRestoreMarker(dir)).toBe(true);
    expect(states()).toEqual([{ bot_id: "b1", state: "removal_parked" }, { bot_id: "b2", state: "restored_unverified" }]);
    expect(hasMarker()).toBe(false);
  });
  // M6 (J4): a restore job's swapped database that still carries a Cloud marker is prepared by the marker consumer at boot, BEFORE boot recovery runs the job's own prepare.
  // The consumer writes the job's prepared mark in the same transaction, so recovery sees the preparation done and never re-keys the parks a second time.
  const JOB = { version: 1 as const, id: "job-m6", archiveId: "arc1", source: "owner", phase: "swapped" as const, at: 1 };
  const marks = () => { const db = open(); try { return db.prepare("SELECT kind, job_id FROM restore_job_marks ORDER BY kind").all(); } catch { return "no table"; } finally { db.close(); } };
  const swapMark = (jobId: string) => { const db = open(); db.exec("CREATE TABLE restore_job_marks (kind TEXT PRIMARY KEY, job_id TEXT NOT NULL)"); db.prepare("INSERT INTO restore_job_marks VALUES ('swapped', ?)").run(jobId); db.close(); };
  it("M6: the consumer writes the swapped job's prepared mark, so the job's own prepare afterwards is a no-op (no second re-key)", () => {
    seed(); swapMark(JOB.id);
    expect(consumeRestoreMarker(dir)).toBe(true);
    expect(marks()).toEqual([{ kind: "prepared", job_id: JOB.id }, { kind: "swapped", job_id: JOB.id }]);
    const db = open(); db.exec("UPDATE email_bindings SET state='active' WHERE bot_id='b1'"); db.close(); // the owner kept the first one after the first preparation
    sqliteRestoreEffects({ liveDb: dbPath(), archivesDir: join(dir, "archives") }).prepare(JOB);
    expect(states()).toEqual([{ bot_id: "b1", state: "active" }, { bot_id: "b2", state: "restored_unverified" }]);
  });
  const revision = () => {
    const db = open();
    try { return db.prepare("SELECT epoch, n FROM app_write_revision WHERE id=1").get() as { epoch: string; n: number }; }
    finally { db.close(); }
  };
  const seedRevision = () => {
    const db = open();
    try { ensureWriteRevision(db); db.exec("UPDATE app_write_revision SET n=17 WHERE id=1"); }
    finally { db.close(); }
    return revision();
  };
  it("R2-06: consuming the marker replaces the restored revision once, including after a rolled-back attempt", () => {
    seed();
    const was = seedRevision();
    // Abort the epoch write after email preparation, so the whole preparation must roll back.
    const db = open();
    db.exec("CREATE TRIGGER reject_epoch BEFORE UPDATE ON app_write_revision BEGIN SELECT RAISE(ABORT, 'epoch interrupted'); END");
    db.close();
    expect(() => consumeRestoreMarker(dir)).toThrow("epoch interrupted");
    expect(revision()).toEqual(was);
    expect(hasMarker()).toBe(true);
    expect(states()).toEqual([{ bot_id: "b1", state: "removing" }, { bot_id: "b2", state: "active" }]);
    const retry = open(); retry.exec("DROP TRIGGER reject_epoch"); retry.close();
    expect(consumeRestoreMarker(dir)).toBe(true);
    const prepared = revision();
    expect(prepared.epoch).not.toBe(was.epoch);
    expect(prepared.n).toBe(0);
    expect(consumeRestoreMarker(dir)).toBe(false);
    expect(revision()).toEqual(prepared);
  });
  it("R2-06: the restore job replaces the revision in its preparation transaction, once per job", () => {
    seed({ marker: false });
    const was = seedRevision();
    const effects = sqliteRestoreEffects({ liveDb: dbPath(), archivesDir: join(dir, "archives") });
    // A failure after the epoch update must roll back both the revision and the email rows.
    const db = open();
    db.exec("CREATE TABLE restore_job_marks (kind TEXT PRIMARY KEY, job_id TEXT NOT NULL)");
    db.exec("CREATE TRIGGER reject_prepared BEFORE INSERT ON restore_job_marks WHEN NEW.kind='prepared' BEGIN SELECT RAISE(ABORT, 'mark interrupted'); END");
    db.close();
    expect(() => effects.prepare(JOB)).toThrow("mark interrupted");
    expect(revision()).toEqual(was);
    expect(marks()).toEqual([]);
    expect(states()).toEqual([{ bot_id: "b1", state: "removing" }, { bot_id: "b2", state: "active" }]);
    const retry = open(); retry.exec("DROP TRIGGER reject_prepared"); retry.close();
    effects.prepare(JOB);
    const prepared = revision();
    expect(prepared.epoch).not.toBe(was.epoch);
    expect(prepared.n).toBe(0);
    expect(marks()).toEqual([{ kind: "prepared", job_id: JOB.id }]);
    effects.prepare(JOB);
    expect(revision()).toEqual(prepared);
  });
  it("M6: a pure Cloud reset (no job swapped it in) writes no job mark and creates no marks table", () => {
    seed();
    expect(consumeRestoreMarker(dir)).toBe(true);
    expect(marks()).toBe("no table");
  });
  it("M6: a failed consumer leaves no prepared mark either (one transaction)", () => {
    seed(); swapMark(JOB.id);
    expect(() => consumeRestoreMarker(dir, { prepare: () => { throw new Error("power cut"); } })).toThrow("power cut");
    expect(marks()).toEqual([{ kind: "swapped", job_id: JOB.id }]);
  });
  it("C3b: swapped in but not yet booted: the database still carries its marker and the boot consumes it", () => {
    seed();
    expect(hasMarker()).toBe(true);
    expect(consumeRestoreMarker(dir)).toBe(true);
  });
  it("T20: the boot calls it after the second assertRestoreReviewed and before any email runtime, store or transcript reader", () => {
    const index = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
    const call = index.indexOf("consumeRestoreMarker(DATA_DIR)");
    expect(call).toBeGreaterThan(0);
    expect(index.indexOf("consumeRestoreMarker(DATA_DIR)", call + 1)).toBe(-1);
    const second = index.indexOf("assertRestoreReviewed(DATA_DIR)", index.indexOf("assertRestoreReviewed(DATA_DIR)") + 1);
    expect(call).toBeGreaterThan(second);
    expect(call).toBeLessThan(index.indexOf("new TranscriptReader(join(DATA_DIR"));
    expect(call).toBeLessThan(index.indexOf("new EmailRuntime"));
  });
});


it("read-only startup serves an unmarked committed WAL without changing database pages or WAL frames", () => {
  const db=open();
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe(v); INSERT INTO probe VALUES(1); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO probe VALUES(2)");
    expect(statSync(`${dbPath()}-wal`).size).toBeGreaterThan(0);
    const before=[readFileSync(dbPath()),readFileSync(`${dbPath()}-wal`)];
    expect(()=>assertNoRestoreMarkerPending(dir)).not.toThrow();
    expect([readFileSync(dbPath()),readFileSync(`${dbPath()}-wal`)]).toEqual(before);
  } finally {db.close();}
});

it("read-only startup refuses a restore marker committed only in the WAL and changes no page or frame", () => {
  const db=open();
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE probe(v); PRAGMA wal_checkpoint(TRUNCATE); CREATE TABLE restore_pending(marker)");
    const main=new DatabaseSync(`file:${dbPath()}?immutable=1`,{readOnly:true});
    try {expect(main.prepare("SELECT 1 FROM sqlite_schema WHERE name='restore_pending'").get()).toBeUndefined();} finally {main.close();}
    const before=[readFileSync(dbPath()),readFileSync(`${dbPath()}-wal`)];
    expect(()=>assertNoRestoreMarkerPending(dir)).toThrow("A restore is waiting to finish.");
    expect([readFileSync(dbPath()),readFileSync(`${dbPath()}-wal`)]).toEqual(before);
  } finally {db.close();}
});

// 1.0.25 BOOT CRASH (MAIN-RULING :14836): another process holding messages.db's write lock at start (the old process still closing after an
// update relaunch, a backup child) must never end the boot at the marker step. Both sides are real plain-node processes, as in production: the
// holder takes BEGIN IMMEDIATE; the booting side imports this module like the server does and runs the boot call when told to.
describe("consumeRestoreMarker under another process's write lock", () => {
  const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const [file, ms, drop] = process.argv.slice(1); const db = new DatabaseSync(file);
db.exec("BEGIN IMMEDIATE"); if (drop === "1") db.exec("DROP TABLE restore_pending"); process.stdout.write("LOCKED\\n");
setTimeout(() => { db.exec("COMMIT"); db.close(); }, Number(ms));`;
  // the boot's view: the step's value, or the error that bootStep would rethrow (the crash), plus how long the call took
  const BOOT = `import(process.argv[1]).then(m => { process.stdout.write("READY\\n"); process.stdin.once("data", () => { const t0 = Date.now(); let got;
try { got = m.consumeRestoreMarker(process.argv[2]); } catch (error) { got = String(error && error.message || error); } process.stdout.write(JSON.stringify({ got, ms: Date.now() - t0 }) + "\\n"); process.exit(0); }); });`;
  const child = (args: string[], stdin: "ignore" | "pipe") => {
    const proc = spawn(process.execPath, args, { stdio: [stdin, "pipe", "inherit"] });
    let out = ""; proc.stdout!.on("data", chunk => { out += chunk; });
    const exited = new Promise<number | null>(resolve => proc.once("exit", code => resolve(code)));
    const line = (word: string) => new Promise<void>((resolve, reject) => {
      const look = () => { if (out.includes(word)) resolve(); else setTimeout(look, 5); }; look();
      void exited.then(code => { if (!out.includes(word)) reject(new Error(`child exited ${code} before ${word}`)); });
    });
    return { proc, exited, line, out: () => out };
  };
  const bootUnderLock = async (holdMs: number, dropMarker = false): Promise<{ got: boolean | string; ms: number }> => {
    const boot = child(["--experimental-strip-types", "--no-warnings", "-e", BOOT, new URL("./restore-marker.ts", import.meta.url).href, dir], "pipe");
    await boot.line("READY");
    const holder = child(["-e", HOLDER, dbPath(), String(holdMs), dropMarker ? "1" : "0"], "ignore");
    await holder.line("LOCKED");
    boot.proc.stdin!.end("go\n");
    expect(await boot.exited).toBe(0);
    expect(await holder.exited).toBe(0);
    return JSON.parse(boot.out().split("\n").find(l => l.startsWith("{"))!);
  };
  const wal = () => { const db = open(); db.exec("PRAGMA journal_mode=WAL"); db.close(); };

  it("BOOTLOCK-1: no marker (the normal boot) while another process holds the write lock for 8 s: the step returns false at once, no crash", async () => {
    seed({ marker: false }); wal();
    const { got, ms } = await bootUnderLock(8000);
    expect(got, "unmarked boot under a held lock").toBe(false);
    expect(ms, "the unmarked boot takes no write lock, so it never waits on the holder").toBeLessThan(500);
    expect(states()).toEqual([{ bot_id: "b1", state: "removing" }, { bot_id: "b2", state: "active" }]);
  }, 30_000);
  it("BOOTLOCK-2: a marker while another process holds the lock for 300 ms: the step waits it out and consumes the marker", async () => {
    seed(); wal();
    const { got } = await bootUnderLock(300);
    expect(got, "marked boot under a short held lock").toBe(true);
    expect(hasMarker(), "marker consumed and committed").toBe(false);
    expect(states()).toEqual([{ bot_id: "b1", state: "removal_parked" }, { bot_id: "b2", state: "restored_unverified" }]);
  }, 30_000);
  // MAIN :14839 (MurageCloud contract): a REAL marker under a 4/8/30 s lock is consumed exactly once after the lock clears: no crash, no skip, no double
  const epoch = () => { const db = open(); try { return (db.prepare("SELECT epoch FROM app_write_revision WHERE id=1").get() as { epoch: string } | undefined)?.epoch ?? null; } finally { db.close(); } };
  it.each([4000, 8000, 30_000])("BOOTLOCK-4: a marker while another process holds the lock for %i ms: consumed once after the lock clears; a second boot changes nothing", async holdMs => {
    seed(); wal();
    const { got, ms } = await bootUnderLock(holdMs);
    expect({ got, waitedOut: ms >= holdMs - 500, marker: hasMarker() }, "marked boot under a long held lock").toEqual({ got: true, waitedOut: true, marker: false });
    const once = epoch();
    expect(states()).toEqual([{ bot_id: "b1", state: "removal_parked" }, { bot_id: "b2", state: "restored_unverified" }]);
    expect({ again: consumeRestoreMarker(dir), epoch: epoch() }, "a second boot finds nothing to consume").toEqual({ again: false, epoch: once });
  }, 90_000);
  it("BOOTLOCK-3: the holder removes the marker before it lets go: re-checked under the lock, nothing is prepared", async () => {
    seed(); wal();
    const { got } = await bootUnderLock(300, true);
    expect({ got, states: states() }, "marker removed while waiting for the lock").toEqual({ got: false, states: [{ bot_id: "b1", state: "removing" }, { bot_id: "b2", state: "active" }] });
  }, 30_000);
});
