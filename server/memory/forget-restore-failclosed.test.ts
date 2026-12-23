// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = cl-memgate1 (MC63 FA5 memory gate; MAIN-RULING :30663/:30713 "the setup errors give no crash/Forget leak proof");
// the restore = installation-restore.ts restoreInstallation; its memory ledger merge = restore.ts mergeDestinationMemoryDeletions.
// GUARD. A SQLite error inside the restore's memory ledger merge (FA5's loaded runs saw ERR_SQLITE_ERROR "not an error", errcode 0) must
// leave the installation as it was: the restore is refused, nothing of the backup is installed, and the owner's Forget still holds. The fault
// is raised inside the merge's own transaction, after the destination's tombstones were inserted into the candidate and before its COMMIT.
// The same archive then restores without the fault and still keeps the Forget, so the refusal is the fault's and not the fixture's.
// Mutants: installation-restore.ts carrying on after a failed merge, or restore.ts returning instead of rethrowing in the merge's write
// phase, install the backup with the forgotten words in memory (RED at "the failed restore installed nothing" or "the Forget still holds").
// cl-restoreforget1 (rv-memgate1o items 3, 4, 5; owners: these witnesses = cl-restoreforget1, the reader = memory/ledger-read.ts, the Undo =
// installation-restore.ts rollbackInstallationRestore with memory/restore.ts carryRestoredMemoryDeletions):
// READ PHASE. The same restore, the live ledger unreadable for a reason that is not damage (a lock that never clears, a file that cannot be
// opened, SQLite's "not an error", EBUSY): refused, RESTORE_PREPARATION_FAILED on messages.db, after it was read again; a lock that clears
// on the second try restores and keeps the Forget; a corrupt file still takes the "unreadable" path, once, with its notice. Train 11
// (91ee88a7c7) installed the backup with the words in memory on every refusal row. Mutants: ledgerDamaged answering true for every error
// (RED at "refused"), or no tries again (RED at "a lock that clears").
// UNDO. X is in memory, the backup restored and approved, X forgotten in the restored copy, then Undo restore: X stays forgotten in the
// original that comes back (Train 11: X back in memory_records / memory_source_versions). A restored ledger that stays locked refuses the
// Undo with nothing moved. Mutant: no carry in rollbackInstallationRestore (RED at "the Forget made after the restore still holds").
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RESTORE_REVIEW_FILE } from "../../electron/restore-review.mjs";
import * as writeRevision from "../app-write-revision.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import { restoreInstallation, rollbackInstallationRestore } from "../installation-restore.ts";
import * as sqliteOpen from "../sqlite-open.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";

const WORD = "fixture-lanternwick";
const roster = { bots: [], groups: [] };

/** The memory tables of messages.db (memory_* and project_*) holding the word in any column, with a count. The chat line itself
 * (messages) is not memory: a Forget leaves it on purpose (forget.ts `originals: "retained outside memory"`). */
function inMemory(dir: string): Record<string, number> {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  const found: Record<string, number> = {};
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name LIKE 'memory%' OR name LIKE 'project%') AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as Array<{ name: string }>) {
      if (/_(data|idx|docsize|config)$/.test(name)) continue;
      for (const column of db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>) {
        const n = Number((db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE instr(CAST("${column.name}" AS TEXT),?)>0`).get(WORD) as { n: number }).n);
        if (n) found[`${name}.${column.name}`] = n;
      }
    }
  } finally { db.close(); }
  // memory-index.db, where a restore carries it (an encrypted-fidelity restore; forgetkill-1025 scans it the same way): its bytes and its WAL's
  for (const file of ["memory-index.db", "memory-index.db-wal"]) if (existsSync(join(dir, file)) && readFileSync(join(dir, file)).includes(WORD)) found[file] = 1;
  return found;
}
const tombstones = (dir: string) => {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM memory_tombstones").get() as { n: number }).n); } finally { db.close(); }
};
/** The restore's transaction folders beside the installation (installation-restore.ts transactionPaths). */
const transactions = () => readdirSync(dirname(DATA_DIR)).filter(name => name.startsWith(`.${basename(DATA_DIR)}.restore-`));

async function closeAll() { stopMemoryRevocation(); closeDatabase(); await stopWalMaintenance(); }
/** The owner's chat line, captured as memory by the worker's own capture step (chunks.ts captureWork). */
function seed(): string {
  appendMessage("thread-failclosed", { id: "m-failclosed", at: 1, role: "user", kind: "text", text: `Fixture owner note: the ${WORD} key sits under the mat.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  return work.sourceId;
}
/** The owner's Forget through the memory route, then the revocation runner until the Forget's job is done. */
async function forget(id: string) {
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id }, ownerMemoryTicket(), roster);
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
}

beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });
afterEach(async () => { vi.restoreAllMocks(); await closeAll(); });

it("a SQLite error inside the restore's memory ledger merge refuses the restore: nothing of the pre-Forget backup is installed and the Forget still holds", async () => {
  const sourceId = seed();
  writeFileSync(join(DATA_DIR, "bots.json"), "[]"); writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  await closeAll();
  // the backup holds the words in memory (the fixture reaches what it guards)
  expect(Object.keys(inMemory(DATA_DIR)).length, "precondition: the captured words are in memory before the Forget").toBeGreaterThan(0);
  const root = mkdtempSync(join(tmpdir(), "murage-forget-failclosed-"));
  try {
    const archive = join(root, "backup.zip");
    const saved = await writeInstallationArchive(DATA_DIR, archive);
    database();
    await forget(sourceId);
    await closeAll();
    const forgotten = { memory: inMemory(DATA_DIR), tombstones: tombstones(DATA_DIR) };
    expect(forgotten.memory, "precondition: the live Forget removed the words from memory").toEqual({});
    expect(forgotten.tombstones, "precondition: the live Forget left its tombstones").toBeGreaterThan(0);

    // the fault: the merge's last write before its COMMIT fails as the loaded FA5 runs failed (ERR_SQLITE_ERROR, errcode 0)
    const real = writeRevision.bumpWriteEpoch;
    let raised = 0;
    vi.spyOn(writeRevision, "bumpWriteEpoch").mockImplementation(db => {
      if (!String(new Error().stack).includes("mergeDestinationMemoryDeletions")) return real(db);
      raised++;
      throw Object.assign(new Error("not an error"), { code: "ERR_SQLITE_ERROR", errcode: 0, errstr: "not an error" });
    });
    await expect(restoreInstallation(DATA_DIR, archive, saved.sha256), "the failed restore installed nothing").rejects.toMatchObject({ code: "RESTORE_PREPARATION_FAILED" });
    expect(raised, "the fault was raised inside the memory ledger merge").toBe(1);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the failed restore installed nothing").toBe(false);
    expect(transactions(), "no restore candidate is left beside the installation").toEqual([]);
    expect({ memory: inMemory(DATA_DIR), tombstones: tombstones(DATA_DIR) }, "the Forget still holds").toEqual(forgotten);

    // control: the same archive without the fault restores, and the merge keeps the Forget
    vi.restoreAllMocks();
    await restoreInstallation(DATA_DIR, archive, saved.sha256);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the control restore installed the backup").toBe(true);
    expect(inMemory(DATA_DIR), "the Forget still holds after the restore").toEqual({});
  } finally {
    removeTempDirSync(root);
    for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  }
});

/** The live installation's messages.db, read for its deletion ledger (a read-only open of DATA_DIR/messages.db: the restore's merge and the
 * legacy pass before it, the Undo's carry), fails with `fault` at its open or at the ledger's own SELECT, `times` times. Every other open
 * (the candidate, a writable open, the HighLevel marks merge, the fixture's own reads through node:sqlite) is untouched. Answers how many times it failed. */
function faultLedgerReads(at: "open" | "select", fault: () => Error, times = Infinity) {
  const real = sqliteOpen.openSqlite, live = join(DATA_DIR, "messages.db");
  let raised = 0;
  vi.spyOn(sqliteOpen, "openSqlite").mockImplementation((path, options = {}) => {
    // the memory ledger's own reads only: the HighLevel marks merge before it opens the same file and already refuses on a failed open
    if (path !== live || !options.readOnly || raised >= times || !/mergeDestinationMemoryDeletions|carryRestoredMemoryDeletions/.test(String(new Error().stack))) return real(path, options);
    if (at === "open") { raised++; throw fault(); }
    const db = real(path, options), prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      if (sql === "SELECT * FROM memory_tombstones" && raised < times) { raised++; throw fault(); }
      return prepare(sql);
    }) as typeof db.prepare;
    return db;
  });
  return () => raised;
}
const sqliteFault = (errcode: number, errstr: string) => () => Object.assign(new Error(errstr), { code: "ERR_SQLITE_ERROR", errcode, errstr });
const READ_FAULTS: Array<[string, "open" | "select", () => Error]> = [
  ["a lock that never clears at the ledger's read (SQLITE_BUSY)", "select", sqliteFault(5, "database is locked")],
  ["SQLite's \"not an error\" at the ledger's read (errcode 0, as the loaded FA5 runs saw)", "select", sqliteFault(0, "not an error")],
  ["a file that cannot be opened (SQLITE_CANTOPEN, a sharing violation)", "open", sqliteFault(14, "unable to open database file")],
  ["EBUSY from antivirus or a sync app at the open", "open", () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY", errno: -16 })],
];

/** The owner's words captured, a backup taken with them in memory, then the live Forget: the fixture every restore row below starts from. */
async function forgottenAfterBackup(root: string) {
  const sourceId = seed();
  writeFileSync(join(DATA_DIR, "bots.json"), "[]"); writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  await closeAll();
  expect(Object.keys(inMemory(DATA_DIR)).length, "precondition: the captured words are in memory before the Forget").toBeGreaterThan(0);
  const archive = join(root, "backup.zip");
  const saved = await writeInstallationArchive(DATA_DIR, archive);
  database();
  await forget(sourceId);
  await closeAll();
  const forgotten = { memory: inMemory(DATA_DIR), tombstones: tombstones(DATA_DIR) };
  expect(forgotten.memory, "precondition: the live Forget removed the words from memory").toEqual({});
  expect(forgotten.tombstones, "precondition: the live Forget left its tombstones").toBeGreaterThan(0);
  return { archive, sha256: saved.sha256, forgotten };
}
const memoryLine = () => (JSON.parse(readFileSync(join(DATA_DIR, RESTORE_REVIEW_FILE), "utf8")).modifications as Array<{ component: string; action: string }>)
  .filter(line => line.action.startsWith("Memory restore:")).map(line => line.action);

it.each(READ_FAULTS)("READ PHASE %s: the restore is refused after reading again, nothing of the pre-Forget backup is installed and the Forget still holds", async (_name, at, fault) => {
  const root = mkdtempSync(join(tmpdir(), "murage-forget-failclosed-"));
  try {
    const { archive, sha256, forgotten } = await forgottenAfterBackup(root);
    const raised = faultLedgerReads(at, fault);
    const started = Date.now();
    const refusal = await restoreInstallation(DATA_DIR, archive, sha256).then(() => null, (error: unknown) => error);
    vi.restoreAllMocks();
    expect(refusal, "refused: the live ledger was never read, so the backup is not installed without its Forgets").toMatchObject({ code: "RESTORE_PREPARATION_FAILED", path: "messages.db" });
    expect(raised(), "the ledger was read again before the refusal").toBeGreaterThanOrEqual(3);
    expect(Date.now() - started, "the tries took about 1.5 s, not an open-ended wait").toBeLessThan(30_000);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the refused restore installed nothing").toBe(false);
    expect(transactions(), "no restore candidate is left beside the installation").toEqual([]);
    expect({ memory: inMemory(DATA_DIR), tombstones: tombstones(DATA_DIR) }, "the Forget still holds").toEqual(forgotten);
  } finally {
    removeTempDirSync(root);
    for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  }
});

it("READ PHASE a lock that clears on the second try: the restore goes on, carries the live ledger and the Forget still holds", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-forget-failclosed-"));
  try {
    const { archive, sha256 } = await forgottenAfterBackup(root);
    const raised = faultLedgerReads("select", sqliteFault(5, "database is locked"), 1);
    await restoreInstallation(DATA_DIR, archive, sha256);
    vi.restoreAllMocks();
    expect(raised(), "the fault was raised once").toBe(1);
    expect(memoryLine(), "a lock that clears is read again, never taken for a damaged ledger").toEqual([expect.stringMatching(/^Memory restore: destination-ledger-preserved; [1-9]\d* destination tombstones retained$/)]);
    expect(inMemory(DATA_DIR), "the Forget still holds after the restore").toEqual({});
  } finally {
    removeTempDirSync(root);
    for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  }
});

it("READ PHASE a damaged live file (SQLITE_CORRUPT) still takes the unreadable path at once, with the notice the owner must accept", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-forget-failclosed-"));
  try {
    const { archive, sha256 } = await forgottenAfterBackup(root);
    const raised = faultLedgerReads("select", sqliteFault(11, "database disk image is malformed"));
    await restoreInstallation(DATA_DIR, archive, sha256);
    vi.restoreAllMocks();
    expect(raised(), "a damaged file is not read again").toBe(1);
    expect(memoryLine(), "the restore of a damaged installation stays possible (audit A-2), recorded for its notice").toEqual(["Memory restore: destination-ledger-unreadable; 0 destination tombstones retained"]);
  } finally {
    removeTempDirSync(root);
    for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  }
});

/** X in memory, a backup, the restore of it approved (review and activate), X forgotten in the restored copy: the Undo fixture. */
async function forgottenAfterRestore(root: string) {
  const sourceId = seed();
  writeFileSync(join(DATA_DIR, "bots.json"), "[]"); writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  await closeAll();
  const before = inMemory(DATA_DIR);
  expect(Object.keys(before).length, "precondition: X is in memory").toBeGreaterThan(0);
  const archive = join(root, "backup.zip");
  const saved = await writeInstallationArchive(DATA_DIR, archive);
  await restoreInstallation(DATA_DIR, archive, saved.sha256);
  expect(activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash).status, "the restored copy is approved and opens").toBe("reviewed-engines-disabled");
  expect(inMemory(DATA_DIR), "precondition: the restored copy holds X").toEqual(before);
  database();
  await forget(sourceId);
  await closeAll();
  expect(inMemory(DATA_DIR), "precondition: X forgotten in the restored copy").toEqual({});
  return { before, forgottenTombstones: tombstones(DATA_DIR) };
}

it("UNDO X in memory, restore, approve, forget X, Undo restore: the original comes back and X stays forgotten", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-forget-undo-"));
  try {
    const { forgottenTombstones } = await forgottenAfterRestore(root);
    const mode = () => { const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true }); try { return String((db.prepare("SELECT mode FROM memory_meta WHERE id=1").get() as { mode: string }).mode); } finally { db.close(); } };
    const undone = rollbackInstallationRestore(DATA_DIR);
    expect(undone.status, "the Undo ran").toBe("rolled-back");
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the original is back (no restore marker)").toBe(false);
    expect(inMemory(DATA_DIR), "the Forget made after the restore still holds in the original").toEqual({});
    expect(tombstones(DATA_DIR), "the restored copy's tombstones were carried into the original").toBeGreaterThanOrEqual(forgottenTombstones);
    expect(mode(), "nothing else of the original changed: its memory mode is its own").toBe("capture");
    // and the original opens and stays that way (its next start applies nothing that brings X back)
    database();
    await closeAll();
    expect(inMemory(DATA_DIR), "the Forget still holds after the original opens").toEqual({});
  } finally {
    removeTempDirSync(root);
    for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  }
});

it("UNDO the restored copy's ledger stays locked: the Undo is refused with nothing moved, and goes through once it can be read", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-forget-undo-"));
  try {
    await forgottenAfterRestore(root);
    const raised = faultLedgerReads("select", sqliteFault(5, "database is locked"));
    const refusal = (() => { try { rollbackInstallationRestore(DATA_DIR); return null; } catch (error) { return error; } })();
    vi.restoreAllMocks();
    expect(refusal, "refused: the restored copy's Forgets could not be carried").toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "messages.db" });
    expect(raised(), "read again before the refusal").toBeGreaterThanOrEqual(3);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "nothing moved: the restored copy is still the installation").toBe(true);
    expect(inMemory(DATA_DIR), "the Forget still holds in the restored copy").toEqual({});
    expect(rollbackInstallationRestore(DATA_DIR).status, "the Undo goes through once the ledger can be read").toBe("rolled-back");
    expect(inMemory(DATA_DIR), "the Forget made after the restore still holds in the original").toEqual({});
  } finally {
    removeTempDirSync(root);
    for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  }
});
