// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-memperf M300 W11 (DESIGN-M300-FIRSTOPEN-WAL-1026 r5 C3, THE BACKGROUND GATE). Owners: this witness and the build = q1026-memperf;
// the page = q1026-m300-design; rulings = MAIN. MAIN-RULING local-memory-budget: only background writes wait, never the owner's write or
// a write while an owner turn is live.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isBgDeferred } from "../bg-admission.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { beginBackground } from "../db-busy.ts";
import { setExecutionStore } from "../execution-audience.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { ownerFirst } from "../owner-first.ts";
import { INTEGRITY_PASS_SCHEMA } from "./integrity-state.ts";
import { startOpenTurnsReconcile } from "./open-turns.ts";
import { startRevocationIndexBackfill } from "./revocation-index.ts";
import { startBackgroundUpgradeWork } from "./upgrade-background.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance, walMaintenanceReady } from "../wal-maintenance.ts";
import * as revocation from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";

const MiB = 1024 * 1024;
// present on the fix only (read through the namespace so the base sha still loads this file and fails at the behaviour)
const startup = revocation as unknown as { startupReceiptsCommitted?: (db: DatabaseSync, rows: number) => void; resetStartupReceiptsForTest?: () => void };
const file = () => join(DATA_DIR, "messages.db");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const walSize = () => { try { return statSync(file() + "-wal").size; } catch { return 0; } };

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(async () => { vi.restoreAllMocks(); closeDatabase(); await stopWalMaintenance(); });

/** A reader in its own process: a read transaction on messages.db, begun now and held until `release`. */
async function holdReader(): Promise<{ release: () => Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_meta").get();
    process.stdout.write("held\\n"); process.stdin.on("end", () => { db.exec("COMMIT"); db.close(); process.exit(0); }); process.stdin.resume();`, file()], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => { child.stdout!.on("data", chunk => { if (String(chunk).includes("held")) resolve(); }); child.once("exit", code => reject(new Error(`reader exited ${code}`))); });
  return { release: async () => { const exited = new Promise(resolve => child.once("exit", resolve)); child.stdin!.end(); await exited; } };
}

// W11 (page C3, THE BACKGROUND GATE; local-memory-budget: only background writes wait, never the owner): the real checkpoint worker of
// database(), the start's receipts allowance owed (memory-revocation.ts startupReceiptsCommitted at the receipts site, pending receipts left),
// a reader in another process pinning the log so 48 MiB stays uncopied (under the 512 MiB hard gate). Base: nothing refuses the background
// write (the start's frames pile on while the log is uncopied).
it("W11 while the start's work is owed and 32 MiB is uncopied: a background write is told try later (transaction and beginBackground), the owner's write and a write during an owner turn are admitted", async () => {
  setMemoryMode("capture");
  appendMessage("fixture-thread", { id: "fixture-m0", at: 1, role: "user", kind: "text", text: "fixture words" });
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at,owner_pinned) VALUES(?,1,?,'fact','t','owner-statement','active',0,1,0)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'pending','pending',NULL)");
  db.exec("BEGIN"); for (let i = 0; i < 4; i++) { record.run(`fixture-rec-${i}`, scope); receipt.run(`fixture-rec-${i}`); } db.exec("CREATE TABLE fixture_w11(n INTEGER)"); db.exec("COMMIT");
  for (const until = Date.now() + 30_000; !walMaintenanceReady() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
  // the receipts site committed one row of the start's work: 4 + 1 pending at the first look, 4 left, so the allowance is still owed
  startup.startupReceiptsCommitted?.(db, 1);
  const reader = await holdReader();
  try {
    db.exec("CREATE TABLE fixture_w11_pad(b BLOB)"); db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<48) INSERT INTO fixture_w11_pad(b) SELECT randomblob(1048576) FROM seq").run();
    expect({ ready: walMaintenanceReady(), uncopied: walSize() > 40 * MiB && walSize() < 512 * MiB }, "W11 fixture: a ready worker and 40-512 MiB of log the pinned reader keeps uncopied").toEqual({ ready: true, uncopied: true });
    const attempt = (write: () => void) => { try { write(); return "admitted"; } catch (error) { return isBgDeferred(error) ? "try later" : `error ${String(error)}`; } };
    const insert = (d: DatabaseSync) => { d.prepare("INSERT INTO fixture_w11(n) VALUES(1)").run(); };
    const background = () => ioBudget.withSource("memory-worker", () => transaction(insert));
    expect(attempt(background), "W11 a background transaction (memory-worker source) is told try later").toBe("try later");
    expect(attempt(() => { beginBackground(db, "fixture-w11"); try { insert(db); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; } }), "W11 a beginBackground write is told try later").toBe("try later");
    expect(attempt(() => transaction(insert)), "W11 the owner's own write (no background source) is admitted").toBe("admitted");
    const turn = ownerFirst.beginOwnerTurn();
    try { expect(attempt(background), "W11 a background write while an owner turn is live is admitted").toBe("admitted"); } finally { turn(); }
    // P3 guard (GREEN on base too): with the start's work no longer owed, the same background write over the same uncopied log is admitted
    startup.resetStartupReceiptsForTest?.();
    expect(attempt(background), "W11 once nothing is owed, the background write is admitted").toBe("admitted");
  } finally { await reader.release(); startup.resetStartupReceiptsForTest?.(); }
}, 300_000);

// W11b (Opus r12 M1; SITES: every background runner whose lock test read only code DATABASE_BUSY: revocation-index.ts lockedError, used by
// the Forget revoke runner memory-revocation.ts:1779 and the index backfill :217; open-turns.ts lockedError :224; upgrade-background.ts
// lockedError :417. record-keys.ts and owner-tail-index.ts use isDatabaseBusy, which already counts BgDeferred). C3's "try later" is a wait,
// as a lock is: no error retry, no error report, no ended build. Same fixture as W11; each runner is the real one, started on database().
// Pre-fix sha 52daacc6e9 (the gate came with this lane): the deferral is an error (Forget's runner backs off toward 60 s, the open-turns
// build ends, the upgrade job reports and doubles toward 300 s).
it("W11b while C3 says try later, every background runner that meets it waits as for a lock: no error retry, no error report, no ended build", async () => {
  setMemoryMode("capture");
  appendMessage("fixture-thread", { id: "fixture-m0", at: 1, role: "user", kind: "text", text: "fixture words" });
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at,owner_pinned) VALUES(?,1,?,'fact','t','owner-statement','active',0,1,0)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'pending','pending',NULL)");
  db.exec("BEGIN"); for (let i = 0; i < 4; i++) { record.run(`fixture-rec-${i}`, scope); receipt.run(`fixture-rec-${i}`); } db.exec("COMMIT");
  // work each runner owes: a revoke job, the index and open-turns builds not ready, the scrub pass not done
  expect(revocation.createRevocationJob(db, { v: 2, id: "fixture-w11b", phases: [], c: null } as unknown as revocation.RevocationJob), "W11b fixture: a revoke job").not.toBeNull();
  const owed = [db.prepare("UPDATE memory_revocation_index_build SET ready=0,cursor=NULL,finished_at=NULL WHERE id=1").run().changes,
    db.prepare("UPDATE memory_open_turns_build SET ready=0,cursor=NULL WHERE id=1").run().changes,
    db.prepare("UPDATE upgrade_scrub_pass SET phase='versions',cursor=0,finished_at=NULL WHERE id=1").run().changes];
  expect(owed, "W11b fixture: the index build, the open-turns build and the scrub pass are owed").toEqual([1, 1, 1]);
  for (const until = Date.now() + 30_000; !walMaintenanceReady() && Date.now() < until;) await sleep(50);
  startup.startupReceiptsCommitted?.(db, 1);
  const reader = await holdReader();
  try {
    db.exec("CREATE TABLE fixture_w11_pad(b BLOB)"); db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<48) INSERT INTO fixture_w11_pad(b) SELECT randomblob(1048576) FROM seq").run();
    expect({ ready: walMaintenanceReady(), uncopied: walSize() > 40 * MiB && walSize() < 512 * MiB }, "W11b fixture: a ready worker and 40-512 MiB of log the pinned reader keeps uncopied").toEqual({ ready: true, uncopied: true });
    // the Forget revoke runner (memory-revocation.ts runner, its slice's beginBackground meets C3)
    revocation.resetMemoryRevocationStats();
    revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 5, pauseMs: 5 });
    await sleep(1_500); revocation.stopMemoryRevocation();
    const revoke = { ...revocation.memoryRevocationStats };
    expect({ waited: revoke.lockedRetries > 0, errors: revoke.errorRetries }, "W11b the Forget revoke runner waits (lock retries), no error retry").toEqual({ waited: true, errors: 0 });
    // the revocation index backfill (revocation-index.ts runner)
    const index = startRevocationIndexBackfill(db, { busy: () => false, retryMs: 5, pauseMs: 5 });
    await sleep(1_000); index.stop();
    expect({ waited: index.stats.lockedRetries > 0, errors: index.stats.errorRetries }, "W11b the revocation index backfill waits, no error retry").toEqual({ waited: true, errors: 0 });
    // the open-turns reconcile (open-turns.ts runner): an error ends the build for this run, a wait does not
    let turnsEnded: boolean | null = null, turnsErrors = 0;
    const turns = startOpenTurnsReconcile(db, () => {}, { busy: () => false, pauseMs: 5, onError: () => { turnsErrors++; } });
    void turns.done.then(result => { turnsEnded ??= !result.finished; });
    await sleep(1_500); const turnsWaited = turns.stats.lockedRetries > 0; await sleep(0); turns.stop();
    expect({ waited: turnsWaited, ended: turnsEnded, errors: turnsErrors }, "W11b the open-turns reconcile waits and goes on, no error, not ended").toEqual({ waited: true, ended: null, errors: 0 });
    // the upgrade background work (upgrade-background.ts runner, the scrub job's beginBackground meets C3)
    let upgradeErrors = 0, upgradeTries = 0;
    const upgrade = startBackgroundUpgradeWork(db, { busy: () => false, lockedRetryMs: 5, failureRetryMs: 5, withSource: run => { upgradeTries++; return run(); }, onError: () => { upgradeErrors++; } });
    await sleep(1_000); upgrade.stop();
    expect({ jobs: upgrade.jobs, tried: upgradeTries > 1, errors: upgradeErrors }, "W11b the upgrade background work waits, no error report").toEqual({ jobs: ["scrub"], tried: true, errors: 0 });
  } finally { revocation.stopMemoryRevocation(); await reader.release(); startup.resetStartupReceiptsForTest?.(); }
}, 300_000);

// W11c (Opus r13 High on a94a2d8416; SITES: integrity-pass.ts autoMove :185 and setAside :198, whose catches rethrew only lock/busy/full
// text): the integrity pass meets a damaged record (its evidence names a source version that is not there; one source, so the start check
// moves it to the place by itself, set-aside.ts autoMoveDamaged -> copyThenDelete -> beginBackground) while C3 says try later. The move is
// tried again later; the pass never writes a held result. Pre-fix a94a2d8416: the deferral read as a failed move, so memory was set aside
// "until it is looked at" (result held:<code>).
it("W11c while C3 says try later, the integrity pass that meets a damaged record waits: no held result, no error report", async () => {
  setMemoryMode("capture");
  appendMessage("fixture-thread", { id: "fixture-m0", at: 1, role: "user", kind: "text", text: "fixture words" });
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  // as SA0 (setasideoff-1026-api.test.ts writeFixture): ten whole records, each on its own source version, so one damaged id is under the
  // start check's one-in-ten bound (set-aside.ts:592), and one record whose evidence names a source version that is not there
  const source = db.prepare("INSERT INTO memory_sources VALUES(?,?,'fixture-thread',?,NULL,1,?,'message','owner','ok',NULL,'active')");
  const version = db.prepare("INSERT INTO memory_source_versions VALUES(?,1,?,'{}',1)");
  const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,1,NULL,NULL,1)");
  const details = db.prepare("INSERT OR IGNORE INTO memory_record_details(record_id,record_version,partition,attention,claim_status) VALUES(?,1,'semantic','current','current')");
  const evidence = db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,4)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'pending','pending',NULL)");
  db.exec("PRAGMA foreign_keys=OFF");
  db.exec("BEGIN");
  for (let i = 0; i < 10; i++) {
    source.run(`fixture-src-${i}`, scope, `fixture-msg-${i}`, `fixture-h${i}`); version.run(`fixture-src-${i}`, `fixture-h${i}`);
    record.run(`fixture-rec-${i}`, scope, `Fixture fact number ${i}.`); details.run(`fixture-rec-${i}`); evidence.run(`fixture-rec-${i}`, `fixture-src-${i}`); receipt.run(`fixture-rec-${i}`);
  }
  source.run("fixture-src-bad", scope, "fixture-msg-bad", "fixture-hbad");
  record.run("fixture-rec-bad", scope, "The damaged fixture fact."); details.run("fixture-rec-bad"); evidence.run("fixture-rec-bad", "fixture-src-bad");
  db.exec(INTEGRITY_PASS_SCHEMA);
  db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result,repaired) VALUES(1,'output-index',NULL,0,1000,1,NULL,NULL,0)").run();
  db.exec("COMMIT"); db.exec("PRAGMA foreign_keys=ON");
  const passRow = () => ({ ...db.prepare("SELECT phase,result FROM upgrade_integrity_pass WHERE id=1").get() });
  expect(passRow(), "W11c fixture: the integrity pass is running").toEqual({ phase: "output-index", result: null });
  for (const until = Date.now() + 30_000; !walMaintenanceReady() && Date.now() < until;) await sleep(50);
  startup.startupReceiptsCommitted?.(db, 1);
  const reader = await holdReader(); let released = false;
  try {
    db.exec("CREATE TABLE fixture_w11_pad(b BLOB)"); db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<48) INSERT INTO fixture_w11_pad(b) SELECT randomblob(1048576) FROM seq").run();
    expect({ ready: walMaintenanceReady(), uncopied: walSize() > 40 * MiB && walSize() < 512 * MiB }, "W11c fixture: a ready worker and 40-512 MiB of log the pinned reader keeps uncopied").toEqual({ ready: true, uncopied: true });
    // the start check moves a damaged record only with the execution store's thread lookup in place (set-aside.ts autoMoveDamaged threadsOf)
    setExecutionStore({ threadIdsForBot: () => [] } as unknown as Parameters<typeof setExecutionStore>[0]);
    let errors = 0, tries = 0;
    const upgrade = startBackgroundUpgradeWork(db, { busy: () => false, lockedRetryMs: 5, failureRetryMs: 5, withSource: run => { tries++; return run(); }, onError: () => { errors++; } });
    await sleep(2_000); upgrade.stop();
    const held = String(passRow().result ?? "");
    expect({ integrity: upgrade.jobs.includes("integrity"), tried: tries > 1, held: held.startsWith("held:") ? held : null, errors }, "W11c the integrity pass waits: no held result, no error").toEqual({ integrity: true, tried: true, held: null, errors: 0 });
    // the wait was the move's: once the reader lets go and the log is copied, the same pass moves the damaged record and ends passed
    await reader.release(); released = true;
    const after = startBackgroundUpgradeWork(db, { busy: () => false, lockedRetryMs: 5, failureRetryMs: 5, onError: () => { errors++; } });
    for (const until = Date.now() + 60_000; passRow().result == null && Date.now() < until;) await sleep(100);
    after.stop();
    expect({ result: passRow().result, bad: Boolean(db.prepare("SELECT 1 FROM memory_records WHERE id='fixture-rec-bad'").get()), errors }, "W11c after the gate opens the damaged record is moved and the pass ends passed").toEqual({ result: "passed", bad: false, errors: 0 });
  } finally { setExecutionStore(undefined); if (!released) await reader.release(); startup.resetStartupReceiptsForTest?.(); }
}, 300_000);
