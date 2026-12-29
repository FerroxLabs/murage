// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses = cl-restoreforget1-n1 (MC63 notes round, rv-restoreforget1-opus notes 1 and 2, MC63 tasks 1, 2 and 6); the reader =
// memory/ledger-read.ts; the backup's schema check = installation-database-snapshot.ts inspectInstallationSchema; the Undo = installation-restore.ts
// rollbackInstallationRestore with memory/restore.ts carryRestoredMemoryDeletions; the sentences = electron/recovery/messages.js.
// NEWER (task 1). A memory file a newer Murage wrote is still refused, but at once and named for what it is: the backup came from a newer
// Murage (BACKUP_FROM_NEWER_MURAGE), or the data on this computer was last opened by one (MEMORY_SCHEMA_NEWER); the sentence says to update
// Murage first and never names antivirus. 1b7ee0552a: the live file was read again for 1.5 s and refused with the antivirus sentence (RED at
// "refused at once"); the backup was called damaged (RED at "named a backup from a newer Murage").
// DAMAGED ORIGINAL (task 2). An Undo whose original's memory records cannot be read is never stuck behind "try again": a copy the owner
// approved (Forgets may be in it) is refused for good, RESTORE_UNDO_MEMORY_DAMAGED, whose sentence names the one way out (keep the restored
// copy), with nothing moved; a copy never approved (an interrupted restore blocks every start until it is undone) is undone, the original
// back exactly as it was. 1b7ee0552a: both refused with UNDO_RETRY, every time (RED at both rows).
// OTHER LEDGERS (task 6). A HighLevel conversation mark and a connected-app action whose outcome is not known, made in the restored copy,
// travel back on Undo; an original that cannot take them refuses the Undo with nothing moved, for good when its ledger is damaged.
// 1b7ee0552a: the Undo dropped both (RED at "kept" rows and at "refused").
// NEWER BACKUP (MC63 notes round 2 task 3). Making a backup of an installation whose memory a newer Murage wrote is as before n1: memory
// left out, the backup made. 843c1c7f77 refused it with BACKUP_FROM_NEWER_MURAGE, a restore's sentence (RED at "made"). Mutant: the
// backup path without the mapping back (RED there).
// SET ASIDE (MC63 notes round 2 task 4). The original a restore set aside never keeps a word forgotten in the approved copy at rest:
// design "kept in step" (installation-restore.ts settleSetAsideOriginal, at each start and when the Forget worker runs out of work): the
// Undo's own carry takes each Forget into it; a carry refused for good, at Undo or at a start, removes it and the Undo says so plainly.
// 843c1c7f77: the set-aside original kept X (RED at "in step") and a refused Undo left it in place (RED at "removed"). Mutants: the
// settle without the carry (RED at "in step"); the refused Undo without the removal (RED at "removed").
// UNDO ORIGINAL DAMAGED (MC63 notes round 2 task 5). A finished restore still waiting for review, over an original whose conversations
// file is damaged: the Undo says what happened and that Approve still works, never "try again"; Approve does work. 843c1c7f77: UNDO_RETRY
// every time (RED at the code). Mutant: dropUndoNotice without the damaged verdict (RED there).
// ANY ACCOUNT (MC63 notes round 2 task 1). The carried record keeps blocking the same send in the original under the original's account:
// 843c1c7f77 carried it with the copy's account scope, so the original's guard let the send run again (RED at "never runs again").
// Mutant: restore.ts carrying without anyAccount (RED there).
// Mutants: ledger-read.ts without the newer check (RED at NEWER live); restore.ts carrying no marks or no records (RED at the matching row);
// the damaged-original branch refusing a copy never approved (RED at the interrupted row).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dataDirLeasePaths } from "../../electron/data-dir-lease.mjs";
import { RESTORE_REVIEW_FILE } from "../../electron/restore-review.mjs";
import "../../electron/recovery/messages.js";
import { DATA_DIR } from "../config.ts";
import { readJournalFile, SqliteOperationJournal, type JournalRecord } from "../connected-app-journal.ts";
import { ConnectedAppOperations } from "../connected-app-operations.ts";
import { closeDatabase, database } from "../database.ts";
import { inspectInstallationDatabase, MEMORY_LEFT_OUT_ITEM, snapshotInstallationDatabase } from "../installation-database-snapshot.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import * as installationRestore from "../installation-restore.ts";
import { archiveWithShape } from "../testing/restore-twin.ts";
import legacyTriggers from "../decision/approval-triggers-legacy.json" with { type: "json" };
import { writeInstallationArchive } from "../installation-archive.ts";
import { initializeHighLevelThreadMarks, markHighLevelThread } from "../highlevel/thread-marks.ts";
import { appendMessage } from "../message-db.ts";
const { restoreInstallation, rollbackInstallationRestore } = installationRestore;
// a build without the set-aside settle (843c1c7f77) runs the SET ASIDE rows and fails at their assertions, not at the import
const settleSetAsideOriginal = (installationRestore as { settleSetAsideOriginal?: (dataDir: string) => string }).settleSetAsideOriginal ?? (() => "missing");
import * as sqliteOpen from "../sqlite-open.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";

const WORD = "fixture-thimblecress";
const sentence = (globalThis as unknown as { murageRecoveryMessages: { sentence(code: string, context?: Record<string, unknown>): string } }).murageRecoveryMessages.sentence;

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
  return found;
}
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const transactions = () => readdirSync(dirname(DATA_DIR)).filter(name => name.startsWith(`.${basename(DATA_DIR)}.restore-`));
/** The original folder a completed or interrupted restore set aside (installation-restore.ts transactionPaths `previous`). */
const previous = () => { const found = transactions().filter(name => name.endsWith(".previous")); expect(found, "one original set aside").toHaveLength(1); return join(dirname(DATA_DIR), found[0]); };
/** The restore's folders and its journal (an interrupted restore's startup barrier), so one row never leaves the next a restore to undo. */
const cleanTransactions = () => {
  for (const name of transactions()) removeTempDirSync(join(dirname(DATA_DIR), name));
  rmSync(`${dataDirLeasePaths(DATA_DIR).leasePath}.restore.json`, { force: true });
};

async function closeAll() { stopMemoryRevocation(); closeDatabase(); await stopWalMaintenance(); }
function seed(): string {
  appendMessage("thread-undo-ledgers", { id: "m-undo-ledgers", at: 1, role: "user", kind: "text", text: `Fixture owner note: the ${WORD} gate code is on the card.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  return work.sourceId;
}
async function forget(id: string) {
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id }, ownerMemoryTicket(), { bots: [], groups: [] });
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
}
/** The memory format of `file` made newer than this build reads (the memory_meta CHECK a newer Murage writes; schema.ts memorySchemaNewerError). */
function makeNewer(file: string) {
  const db = new DatabaseSync(file, { defensive: false } as never);
  try {
    db.exec("PRAGMA writable_schema=ON");
    const changed = db.prepare("UPDATE sqlite_schema SET sql=replace(sql,'CHECK(schema_version=','CHECK(schema_version=9') WHERE name='memory_meta'").run().changes;
    expect(Number(changed), "precondition: the memory format was rewritten").toBe(1);
    db.exec("PRAGMA writable_schema=OFF");
  } finally { db.close(); }
}
/** The SQLite header of `file` overwritten: the file is damaged (SQLITE_NOTADB), as a disk fault leaves it. */
function damage(file: string) {
  // the file's write-ahead log folded in first, so the damaged bytes are the whole file
  const settle = new DatabaseSync(file);
  try { settle.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE"); } finally { settle.close(); }
  for (const side of ["-wal", "-shm"]) expect(existsSync(file + side), `precondition: ${basename(file)}${side} is settled`).toBe(false);
  const fd = openSync(file, "r+");
  try { writeSync(fd, Buffer.alloc(100, 0x5a), 0, 100, 0); } finally { closeSync(fd); }
}
function installation() {
  writeFileSync(join(DATA_DIR, "bots.json"), "[]"); writeFileSync(join(DATA_DIR, "groups.json"), "[]");
}
/** X captured, a backup, X forgotten live: the restore fixture (the live ledger holds rows the backup lacks). */
async function forgottenAfterBackup(root: string) {
  const sourceId = seed();
  installation();
  await closeAll();
  const archive = join(root, "backup.zip");
  const saved = await writeInstallationArchive(DATA_DIR, archive);
  database(); await forget(sourceId); await closeAll();
  expect(inMemory(DATA_DIR), "precondition: the live Forget removed X from memory").toEqual({});
  return { archive, sha256: saved.sha256, sourceId };
}
/** X captured, a backup, the restore approved, X forgotten in the restored copy: the Undo fixture. */
async function forgottenAfterRestore(root: string) {
  const sourceId = seed();
  installation();
  await closeAll();
  const archive = join(root, "backup.zip");
  const saved = await writeInstallationArchive(DATA_DIR, archive);
  await restoreInstallation(DATA_DIR, archive, saved.sha256);
  expect(activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash).status, "the restored copy is approved").toBe("reviewed-engines-disabled");
  database(); await forget(sourceId); await closeAll();
  expect(inMemory(DATA_DIR), "precondition: X forgotten in the restored copy").toEqual({});
}
const refusalOf = (run: () => unknown) => { try { run(); return null; } catch (error) { return error as { code?: string; path?: string }; } };
/** How many read-only opens of `file` the reader made (each try of ledger-read.ts opens it once). */
function countReads(file: string) {
  const real = sqliteOpen.openSqlite;
  let reads = 0;
  vi.spyOn(sqliteOpen, "openSqlite").mockImplementation((path, options = {}) => {
    if (path === file && options.readOnly && /readLedger/.test(String(new Error().stack))) reads++;
    return real(path, options);
  });
  return () => reads;
}

/** How many writable opens of `file` the Undo's carry made. */
function countWrites(file: string) {
  const real = sqliteOpen.openSqlite;
  let writes = 0;
  vi.spyOn(sqliteOpen, "openSqlite").mockImplementation((path, options = {}) => {
    if (path === file && !options.readOnly && /carryRestoredMemoryDeletions|mergeDestinationHighLevelMarks/.test(String(new Error().stack))) writes++;
    return real(path, options);
  });
  return () => writes;
}

beforeEach(async () => { await closeAll(); cleanTransactions(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });
afterEach(async () => { vi.restoreAllMocks(); await closeAll(); cleanTransactions(); });

it.each(["original", "altered", "newer"])("restores older approval triggers with a later Forget (%s)", async kind => {
  const root = mkdtempSync(join(tmpdir(), "murage-older-restore-"));
  try {
    const id = seed();
    installation();
    await closeAll();
    const before = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    const triggers = "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND name LIKE 'approval_card_%' ORDER BY name";
    const current = before.prepare(triggers).all();
    before.close();
    const sql = Object.entries(legacyTriggers).map(([name, text]) => `DROP TRIGGER ${name}; ${text};`).join("\n");
    const archive = await archiveWithShape(DATA_DIR, root,
      kind === "altered" ? sql.replace("card-without-approval", "unrecognized") : sql,
      kind === "newer" ? makeNewer : undefined);
    const digest = hash(archive);
    database(); await forget(id); await closeAll();
    expect(inMemory(DATA_DIR)).toEqual({});
    const live = hash(join(DATA_DIR, "messages.db"));
    const outcome = await restoreInstallation(DATA_DIR, archive, digest).then(result => result.status, error => error.code);
    expect(hash(archive)).toBe(digest);
    if (kind !== "original") {
      expect(outcome).toBe(kind === "newer" ? "BACKUP_FROM_NEWER_MURAGE" : "DATABASE_SCHEMA_UNSUPPORTED");
      if (kind === "newer") expect(sentence(outcome, { action: "restore" })).toMatch(/Update Murage to the latest version first/);
      expect(hash(join(DATA_DIR, "messages.db"))).toBe(live);
      expect(transactions()).toEqual([]);
      return;
    }
    expect(outcome).toBe("restored-review-required");
    expect(inMemory(DATA_DIR), "the Forget still holds").toEqual({});
    const restored = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try { expect(restored.prepare(triggers).all()).toEqual(current); } finally { restored.close(); }
    expect(activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash).status).toBe("reviewed-engines-disabled");
  } finally { removeTempDirSync(root); }
});

it("NEWER the data on this computer was last opened by a newer Murage: the restore is refused at once, says to update Murage first, and installs nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    const { archive, sha256 } = await forgottenAfterBackup(root);
    makeNewer(join(DATA_DIR, "messages.db"));
    const before = hash(join(DATA_DIR, "messages.db"));
    const reads = countReads(join(DATA_DIR, "messages.db"));
    const refusal = await restoreInstallation(DATA_DIR, archive, sha256).then(() => null, (error: unknown) => error as { code?: string; path?: string });
    expect(refusal, "refused at once, named for a newer Murage").toMatchObject({ code: "MEMORY_SCHEMA_NEWER", path: "messages.db" });
    expect(reads(), "a newer file is not read again").toBe(1);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "nothing was installed").toBe(false);
    expect(hash(join(DATA_DIR, "messages.db")), "the live file is as it was").toBe(before);
    for (const action of ["restore", "restore-separate", "restore-encrypted-new"]) {
      const text = sentence(refusal!.code!, { action, path: refusal!.path });
      expect(text, `${action}: says a newer Murage and to update first`).toMatch(/newer version of Murage[^]*Update Murage to the latest version first/);
      expect(text, `${action}: never names antivirus or a sync app`).not.toMatch(/antivirus|sync app/i);
    }
  } finally { removeTempDirSync(root); }
});

it("NEWER a backup a newer Murage made: still refused, named a backup from a newer Murage with update first, never damaged or antivirus", async () => {
  seed(); await closeAll();
  const copy = join(DATA_DIR, "backup-copy.db");
  const live = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { live.prepare("VACUUM INTO ?").run(copy); } finally { live.close(); }
  makeNewer(copy);
  const db = sqliteOpen.openSqlite(copy, { readOnly: true });
  const refusal = refusalOf(() => inspectInstallationDatabase(db));
  db.close();
  expect(refusal, "refused, named a backup from a newer Murage").toMatchObject({ code: "BACKUP_FROM_NEWER_MURAGE" });
  const text = sentence(refusal!.code!, { action: "restore" });
  expect(text).toMatch(/This backup was made by a newer version of Murage/);
  expect(text).toMatch(/Update Murage to the latest version first/);
  expect(text).not.toMatch(/damaged|antivirus|sync app/i);
});

it("NEWER BACKUP making a backup of an installation whose memory a newer Murage wrote: made as before, memory left out, never the restore's sentence", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    seed(); installation(); await closeAll();
    makeNewer(join(DATA_DIR, "messages.db"));
    const before = hash(join(DATA_DIR, "messages.db"));
    const staged = join(root, "staged.db");
    const made = await snapshotInstallationDatabase(DATA_DIR, staged).catch((error: unknown) => error as { code?: string });
    expect(made, "the backup is made, memory left out").toMatchObject({ status: "copied", memoryAside: [MEMORY_LEFT_OUT_ITEM] });
    const copy = new DatabaseSync(staged, { readOnly: true });
    try { expect(copy.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory%'").all(), "no memory object in the copy").toEqual([]); } finally { copy.close(); }
    expect(hash(join(DATA_DIR, "messages.db")), "the live file is as it was").toBe(before);
  } finally { removeTempDirSync(root); }
});

const journalBarrier = () => existsSync(`${dataDirLeasePaths(DATA_DIR).leasePath}.restore.json`);
const setAside = () => transactions().filter(name => name.endsWith(".previous"));
it("DAMAGED ORIGINAL the restored copy was approved and X forgotten in it, the original's file is damaged: Undo refused for good, the set-aside original removed and the person told", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    damage(join(previous(), "messages.db"));
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    // n1 (RESTORE_UNDO_MEMORY_DAMAGED, original kept) changed by MC63 notes round 2 task 4: the kept original held X at rest
    expect(refusal, "refused for good, the original removed").toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_REMOVED" });
    const text = sentence(refusal!.code!, { action: "rollback", path: refusal!.path });
    expect(text, "told plainly: the installation from before is removed").toMatch(/removed the installation you had before this restore/);
    expect(text, "the one way out: keep the restored copy").toMatch(/Keep using the restored copy/);
    expect(text, "never a retry that cannot work").not.toMatch(/try again|Undo a restore again|antivirus/i);
    expect(setAside(), "SET ASIDE removed: no set-aside original keeps X at rest").toEqual([]);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the restored copy is still the installation").toBe(true);
    expect(inMemory(DATA_DIR), "the Forget still holds in the restored copy").toEqual({});
    expect(journalBarrier(), "no startup barrier left behind").toBe(false);
    expect(refusalOf(() => rollbackInstallationRestore(DATA_DIR)), "a later Undo says the same, and moves nothing").toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_REMOVED" });
    expect(journalBarrier(), "still no startup barrier").toBe(false);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE))).toBe(true);
  } finally { removeTempDirSync(root); }
});

// Windows refuses a rename for a moment while a scanner reads the file (installation-restore.test.ts has the other four renames of the
// transaction). Only the retry itself (renameWithRetry) is told it runs on Windows.
it("WINDOWS HELD the receipt's rename refused for a moment does not stop the Undo that removes a damaged original", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  const rename = fs.renameSync, platform = Object.getOwnPropertyDescriptor(process, "platform")!, refused: string[] = [];
  try {
    await forgottenAfterRestore(root);
    damage(join(previous(), "messages.db"));
    Object.defineProperty(process, "platform", { configurable: true, get: () => new Error().stack!.includes("renameWithRetry") ? "win32" : platform.value });
    fs.renameSync = (from, to) => {
      if (String(to).endsWith(".original-removed") && !refused.length) { refused.push("original-removed"); throw Object.assign(new Error("held"), { code: "EPERM" }); }
      rename(from, to);
    };
    syncBuiltinESMExports();
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect({ code: refusal?.code, refused, setAside: setAside() }).toEqual({ code: "RESTORE_UNDO_ORIGINAL_REMOVED", refused: ["original-removed"], setAside: [] });
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); Object.defineProperty(process, "platform", platform); removeTempDirSync(root); }
});

it("SET ASIDE an approved restore never undone: X forgotten in the copy leaves the set-aside original too (in step), and a later Undo still works", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    expect(Object.keys(inMemory(previous())).length, "precondition: the set-aside original still holds X").toBeGreaterThan(0);
    expect(settleSetAsideOriginal(DATA_DIR), "the start brings the set-aside original in step").toBe("in-step");
    expect(inMemory(previous()), "in step: X is not at rest in the set-aside original").toEqual({});
    expect(settleSetAsideOriginal(DATA_DIR), "nothing more to carry").toBe("in-step");
    expect(rollbackInstallationRestore(DATA_DIR).status, "the Undo is unchanged").toBe("rolled-back");
    expect(inMemory(DATA_DIR), "and the original back keeps the Forget").toEqual({});
  } finally { removeTempDirSync(root); }
});

it("SET ASIDE an approved restore whose set-aside original is damaged: the start removes it, and the Undo says so plainly", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    damage(join(previous(), "messages.db"));
    expect(settleSetAsideOriginal(DATA_DIR), "refused for good: removed").toBe("removed");
    expect(setAside(), "no set-aside original left at rest").toEqual([]);
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(refusal).toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_REMOVED" });
    expect(sentence(refusal!.code!, { action: "rollback" })).toMatch(/removed the installation you had before this restore[^]*Keep using the restored copy/);
    expect(journalBarrier(), "no startup barrier").toBe(false);
    expect(inMemory(DATA_DIR), "the Forget still holds in the restored copy").toEqual({});
  } finally { removeTempDirSync(root); }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("SET ASIDE an incomplete removal is reported as pending and finishes at the next start", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  let blocked: string | undefined;
  try {
    await forgottenAfterRestore(root);
    damage(join(previous(), "messages.db"));
    blocked = join(previous(), "held");
    mkdirSync(blocked);
    writeFileSync(join(blocked, "note.md"), WORD);
    chmodSync(blocked, 0o500);
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(refusal).toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_REMOVAL_PENDING" });
    expect(sentence(refusal!.code!)).toMatch(/couldn't finish removing/);
    expect(journalBarrier()).toBe(false);
    expect(settleSetAsideOriginal(DATA_DIR)).toBe("pending");
    chmodSync(blocked, 0o700);
    expect(settleSetAsideOriginal(DATA_DIR)).toBe("removed");
    expect(setAside()).toEqual([]);
  } finally {
    if (blocked && existsSync(blocked)) chmodSync(blocked, 0o700);
    removeTempDirSync(root);
  }
});

it("SET ASIDE control: a restore still waiting for review is not settled (it never started, nothing was forgotten in it)", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    const { archive, sha256 } = await forgottenAfterBackup(root);
    await restoreInstallation(DATA_DIR, archive, sha256);
    const before = hash(join(previous(), "messages.db"));
    expect(settleSetAsideOriginal(DATA_DIR)).not.toBe("removed");
    expect(hash(join(previous(), "messages.db")), "the set-aside original is as it was").toBe(before);
  } finally { removeTempDirSync(root); }
});

it("UNDO ORIGINAL DAMAGED a finished restore still waiting for review, over an original whose conversations file is damaged: the Undo says so and Approve still works", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    const { archive, sha256 } = await forgottenAfterBackup(root);
    await restoreInstallation(DATA_DIR, archive, sha256);
    damage(join(previous(), "messages.db"));
    const originalBytes = hash(join(previous(), "messages.db"));
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(refusal, "named for what happened").toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_DAMAGED", path: "messages.db" });
    const text = sentence(refusal!.code!, { action: "rollback", path: refusal!.path });
    expect(text, "says the installation from before is damaged and cannot be put back").toMatch(/installation you had before it is damaged/);
    expect(text, "names the way on").toMatch(/Approve and open/);
    expect(text, "never a retry that cannot work").not.toMatch(/try again|Undo a restore again|antivirus/i);
    expect(hash(join(previous(), "messages.db")), "nothing changed in the original").toBe(originalBytes);
    expect(journalBarrier(), "no startup barrier").toBe(false);
    expect(activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash).status, "Approve still works").toBe("reviewed-engines-disabled");
  } finally { removeTempDirSync(root); }
});

it("DAMAGED ORIGINAL an interrupted restore (it blocks every start) whose original is damaged: the Undo goes through, the original back exactly as it was", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    const { archive, sha256 } = await forgottenAfterBackup(root);
    await expect(restoreInstallation(DATA_DIR, archive, sha256, { checkpoint: phase => { if (phase === "candidate-installed") throw new Error("fixture crash"); } }),
      "precondition: the restore stopped after the copy was installed").rejects.toMatchObject({ code: "RESTORE_INTERRUPTED_REQUIRES_ROLLBACK" });
    damage(join(previous(), "messages.db"));
    const originalBytes = hash(join(previous(), "messages.db"));
    const undone = refusalOf(() => expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back"));
    expect(undone, "the Undo is never stuck for a copy that never ran").toBeNull();
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the original is back").toBe(false);
    expect(hash(join(DATA_DIR, "messages.db")), "the original is back exactly as it was before the restore").toBe(originalBytes);
  } finally { removeTempDirSync(root); }
});

it("DAMAGED ORIGINAL the original was last opened by a newer Murage: the Undo of an approved copy says to update Murage first, nothing moved", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    makeNewer(join(previous(), "messages.db"));
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(refusal, "refused, named for a newer Murage").toMatchObject({ code: "MEMORY_SCHEMA_NEWER" });
    expect(sentence(refusal!.code!, { action: "rollback", path: refusal!.path })).toMatch(/newer version of Murage[^]*Update Murage to the latest version first, then choose Undo a restore again/);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "nothing moved").toBe(true);
  } finally { removeTempDirSync(root); }
});

it("UNDO preserves a readable original whose memory layout it cannot carry into", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    const original = previous();
    const file = join(original, "messages.db");
    const db = new DatabaseSync(file);
    try {
      db.exec("CREATE INDEX memory_previous_layout ON memory_records(text)");
      expect(db.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
    } finally { db.close(); }
    const before = hash(file);
    expect(refusalOf(() => rollbackInstallationRestore(DATA_DIR)), "an incompatible layout is a refusal without publication")
      .toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "messages.db" });
    expect(settleSetAsideOriginal(DATA_DIR), "the start leaves the original set aside").toBe("pending");
    expect(hash(file), "the readable original survives Undo and settlement").toBe(before);
    expect(inMemory(DATA_DIR), "the selected copy still holds the Forget").toEqual({});
  } finally { removeTempDirSync(root); }
});

// A record made in the restored copy after approval names the copy's account (connected-app scope: bot|account fingerprint); the original's
// account is another (a restore makes new credentials), so only a bot-wide scope keeps the record guarding there.
const COPY_SCOPE = "fixture-bot|fixture-account-copy", ORIGINAL_SCOPE = "fixture-bot|fixture-account-original";
const RECORD: JournalRecord = { handle: "fixture-op-1", scope: COPY_SCOPE, key: "fixture-key", label: "Fixture send", startedAt: 1_700_000_000_000,
  state: "unknown", cause: "no-answer", requirements: [], requirementsComplete: true };
/** A plain installation, backed up, restored and approved; then, in the restored copy, a HighLevel mark and an action whose outcome is not known. */
async function outcomesAfterRestore(root: string) {
  installation();
  database(); await closeAll();
  const archive = join(root, "backup.zip");
  const saved = await writeInstallationArchive(DATA_DIR, archive);
  await restoreInstallation(DATA_DIR, archive, saved.sha256);
  activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { initializeHighLevelThreadMarks(db); expect(markHighLevelThread(db, "thread-highlevel-after-restore")).toBe(true); } finally { db.close(); }
  const journal = new SqliteOperationJournal(join(DATA_DIR, "connected-app-ledger.db"));
  try { journal.apply({ put: [RECORD], remove: [] }); } finally { journal.close(); }
}
const marks = (dir: string) => {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='highlevel_thread_marks'").get() ? (db.prepare("SELECT thread_id FROM highlevel_thread_marks ORDER BY thread_id").all() as Array<{ thread_id: string }>).map(row => row.thread_id) : []; }
  finally { db.close(); }
};
const outcome = (dir: string) => readJournalFile(join(dir, "connected-app-ledger.db")).find(record => record.handle === RECORD.handle);

it("OTHER LEDGERS a HighLevel mark and an unknown app outcome made in the restored copy: kept in the original after Undo", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await outcomesAfterRestore(root);
    expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the original is back").toBe(false);
    expect(marks(DATA_DIR), "the HighLevel mark is kept: its backstop never runs again for that conversation").toContain("thread-highlevel-after-restore");
    expect(outcome(DATA_DIR), "the unknown outcome is kept").toMatchObject({ state: "unknown", key: RECORD.key });
    // the original's own guard (connected-app-operations.ts blocking), read from its ledger, under the original's account
    const journal = new SqliteOperationJournal(join(DATA_DIR, "connected-app-ledger.db"));
    try {
      const guard = new ConnectedAppOperations(() => RECORD.startedAt + 60_000, journal);
      expect(guard.blocking(ORIGINAL_SCOPE, RECORD.key)?.handle, "the same send never runs again in the original, whichever account it has").toBe(RECORD.handle);
    } finally { journal.close(); }
    expect(outcome(DATA_DIR)?.scope, "bound to its bot alone").toBe("fixture-bot|*");
  } finally { removeTempDirSync(root); }
});

it("OTHER LEDGERS the original's connected-app ledger cannot take the record: Undo refused with nothing moved, then goes through", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await outcomesAfterRestore(root);
    const held = new SqliteOperationJournal(join(previous(), "connected-app-ledger.db"));
    held.apply({ put: [], remove: [] }); held.close();
    const holder = new DatabaseSync(join(previous(), "connected-app-ledger.db"));
    let refusal;
    try {
      holder.exec("BEGIN IMMEDIATE");
      refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    } finally { holder.exec("ROLLBACK"); holder.close(); }
    expect(refusal, "refused: the record could not be carried").toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "connected-app-ledger.db" });
    expect(sentence(refusal!.code!, { action: "rollback", path: refusal!.path })).toMatch(/record of connected app actions[^]*nothing was changed/);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "nothing moved").toBe(true);
    expect(outcome(DATA_DIR), "the record is still in the restored copy").toMatchObject({ state: "unknown" });
    expect(rollbackInstallationRestore(DATA_DIR).status, "the Undo goes through once the ledger can be written").toBe("rolled-back");
    expect(outcome(DATA_DIR), "and the record is kept").toMatchObject({ state: "unknown" });
  } finally { removeTempDirSync(root); }
});

it("OTHER LEDGERS the original's connected-app ledger is damaged: the Undo of an approved copy is refused for good with the way out, the set-aside original removed", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await outcomesAfterRestore(root);
    const ledger = join(previous(), "connected-app-ledger.db");
    const made = new SqliteOperationJournal(ledger); made.apply({ put: [], remove: [] }); made.close();
    damage(ledger);
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    // n1 (RESTORE_UNDO_MEMORY_DAMAGED, original kept) changed by MC63 notes round 2 task 4: refused for good removes the set-aside original
    expect(refusal, "refused for good: the record cannot be carried into a damaged ledger").toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_REMOVED", path: "connected-app-ledger.db" });
    const text = sentence(refusal!.code!, { action: "rollback", path: refusal!.path });
    expect(text).toMatch(/Keep using the restored copy/);
    expect(text).not.toMatch(/try again|Undo a restore again/i);
    expect(setAside(), "the set-aside original is removed").toEqual([]);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "the restored copy is still the installation").toBe(true);
    expect(outcome(DATA_DIR), "the record is still in the restored copy").toMatchObject({ state: "unknown" });
  } finally { removeTempDirSync(root); }
});

it("OTHER LEDGERS control: nothing new in the restored copy: the Undo leaves the original's files as they were", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    installation();
    database(); await closeAll();
    const archive = join(root, "backup.zip");
    const saved = await writeInstallationArchive(DATA_DIR, archive);
    await restoreInstallation(DATA_DIR, archive, saved.sha256);
    activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
    const before = marks(previous());
    const writes = countWrites(join(previous(), "messages.db"));
    expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
    expect(writes(), "the carry opened the original's messages.db for no write").toBe(0);
    expect(marks(DATA_DIR), "the original's marks are as they were").toEqual(before);
    expect(existsSync(join(DATA_DIR, "connected-app-ledger.db")), "no connected-app ledger was made in the original").toBe(false);
  } finally { removeTempDirSync(root); }
});

// MC63 restore lane final round (owner cl-restoreforget1-n3; base fcdac264f4). Each row below is RED on fcdac264f4 at the assertion its
// comment names, GREEN on the tip.
/** Every file under `dir` with its bytes' hash: the set-aside original byte for byte. */
function tree(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }).map(String).sort()) {
    const file = join(dir, name);
    try { files[name] = hash(file); } catch { files[name] = "(directory)"; }
  }
  return files;
}
const WORD2 = "fixture-quillbracken";
/** One message captured into memory (one job pending at each claim). */
function seedOne(thread: string, id: string, word: string): string {
  appendMessage(thread, { id, at: 1, role: "user", kind: "text", text: `Fixture owner note: the ${word} gate code is on the card.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  return work.sourceId;
}
const holds = (dir: string, word: string) => {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory%' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as Array<{ name: string }>) {
      for (const column of db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>) {
        if (Number((db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE instr(CAST("${column.name}" AS TEXT),?)>0`).get(word) as { n: number }).n)) return true;
      }
    }
    return false;
  } finally { db.close(); }
};

// ITEM 1. Damage in the approved copy never deletes the person's intact original: the Undo is refused, the original kept byte for byte,
// and the sentence says to contact support. fcdac264f4 removed the original (RED at "kept byte for byte").
it("COPY DAMAGED the approved copy's messages.db is damaged: Undo refused, the set-aside original still there byte for byte, the person told to contact support", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    const before = tree(previous());
    damage(join(DATA_DIR, "messages.db"));
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(setAside(), "the set-aside original is never removed for the copy's damage").toHaveLength(1);
    expect(tree(previous()), "kept byte for byte").toEqual(before);
    expect(refusal, "refused, named for the copy's damage").toMatchObject({ code: "RESTORE_UNDO_COPY_DAMAGED", path: "messages.db" });
    const text = sentence(refusal!.code!, { action: "rollback", path: refusal!.path });
    expect(text, "says the restored copy's records are damaged").toMatch(/records in the restored copy are damaged/);
    expect(text, "says the original is kept").toMatch(/installation you had before this restore is kept exactly as it was/);
    expect(text, "the way on is support").toMatch(/contact support/);
    expect(text, "never says it was removed").not.toMatch(/removed/);
    expect(journalBarrier(), "no startup barrier").toBe(false);
    expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "nothing moved").toBe(true);
    expect(settleSetAsideOriginal(DATA_DIR), "a start never removes it either").not.toBe("removed");
    expect(tree(previous()), "still byte for byte after a start").toEqual(before);
  } finally { removeTempDirSync(root); }
});

// ITEM 1 (example B). The copy's connected-app ledger is damaged: a start never removes the original in the background (fcdac264f4: RED at
// "kept byte for byte"), and the Undo says to contact support.
it("COPY DAMAGED the approved copy's connected-app ledger is damaged: the start keeps the set-aside original byte for byte, the Undo is refused with support", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await outcomesAfterRestore(root);
    const before = tree(previous());
    damage(join(DATA_DIR, "connected-app-ledger.db"));
    expect(settleSetAsideOriginal(DATA_DIR), "the start does not remove it").not.toBe("removed");
    expect(setAside(), "the set-aside original is kept").toHaveLength(1);
    expect(tree(previous()), "kept byte for byte").toEqual(before);
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(refusal).toMatchObject({ code: "RESTORE_UNDO_COPY_DAMAGED", path: "connected-app-ledger.db" });
    expect(sentence(refusal!.code!, { action: "rollback", path: refusal!.path })).toMatch(/contact support/);
    expect(tree(previous()), "the Undo kept it byte for byte too").toEqual(before);
  } finally { removeTempDirSync(root); }
});

// ITEM 2. The in-step settle leaves X in no memory file of the set-aside original: its memory tables, its memory search index (with the
// index's WAL and SHM) and messages.db's WAL and SHM. fcdac264f4 left the index as it was (RED at "memory-index.db").
it("SET ASIDE INDEX X forgotten after approving: after the settle X is in no memory file under the set-aside original, and a later Undo still works", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    // the search index the original's Forget worker kept before the restore holds X (no worker runs in a test): entries, and a log
    const index = join(previous(), "memory-index.db");
    const db = new DatabaseSync(index);
    try { db.exec("CREATE TABLE entries(id TEXT PRIMARY KEY, text TEXT)"); db.prepare("INSERT INTO entries VALUES('fixture-entry',?)").run(`the ${WORD} gate code`); } finally { db.close(); }
    writeFileSync(`${index}-wal`, `fixture log frame ${WORD}`); writeFileSync(`${index}-shm`, `fixture shm ${WORD}`);
    writeFileSync(`${index}.corrupt-1790000000000`, `fixture set-aside index ${WORD}`);
    expect(readFileSync(index).includes(WORD), "precondition: the index holds X").toBe(true);
    expect(settleSetAsideOriginal(DATA_DIR)).toBe("in-step");
    expect(inMemory(previous()), "messages.db: no memory table holds X").toEqual({});
    const memoryFiles = readdirSync(previous()).filter(name => name.startsWith("memory-index.db") || /^messages\.db-(wal|shm|journal)$/.test(name));
    for (const name of memoryFiles) expect(readFileSync(join(previous(), name)).includes(WORD), `${name} holds X`).toBe(false);
    expect(existsSync(index), "memory-index.db: removed, rebuilt from messages.db at the original's next start").toBe(false);
    expect(rollbackInstallationRestore(DATA_DIR).status, "the Undo is unchanged").toBe("rolled-back");
    expect(inMemory(DATA_DIR), "and the original back keeps the Forget").toEqual({});
  } finally { removeTempDirSync(root); }
});

it("UNDO REFUSED INDEX a later connected-app write failure cannot leave forgotten words in the original's search index", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    await forgottenAfterRestore(root);
    const original = previous();
    const file = join(original, "memory-index.db");
    const index = new DatabaseSync(file);
    try {
      index.exec("CREATE TABLE entries(text TEXT)");
      index.prepare("INSERT INTO entries VALUES(?)").run(WORD);
    } finally { index.close(); }
    expect(readFileSync(file).includes(WORD), "the set-aside search index holds the word").toBe(true);

    const journal = new SqliteOperationJournal(join(DATA_DIR, "connected-app-ledger.db"));
    try { journal.apply({ put: [RECORD], remove: [] }); } finally { journal.close(); }
    const target = join(original, "connected-app-ledger.db");
    const targetJournal = new SqliteOperationJournal(target);
    try { targetJournal.apply({ put: [], remove: [] }); } finally { targetJournal.close(); }
    const holder = new DatabaseSync(target);
    let refusal;
    try {
      holder.exec("BEGIN IMMEDIATE");
      refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    } finally { holder.close(); }

    if (refusal) {
      const restore = new URL("../installation-restore.ts", import.meta.url).href;
      execFileSync(process.execPath, ["--input-type=module", "-e",
        `import * as recovery from ${JSON.stringify(restore)}; recovery.settleSetAsideOriginal?.(${JSON.stringify(DATA_DIR)});`],
      { env: { ...process.env, MURAGE_MEMCORE: "0" } });
    }
    const remaining = refusal ? file : join(DATA_DIR, "memory-index.db");
    expect(existsSync(remaining) && readFileSync(remaining).includes(WORD), "forgotten text is absent from the index after recovery restarts").toBe(false);
    expect(refusal, "the connected-app write refused Undo after the memory carry").toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "connected-app-ledger.db" });
    expect(inMemory(original), "the retained original already keeps the Forget").toEqual({});
    expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
    expect(outcome(DATA_DIR), "the retried Undo keeps the unknown app outcome").toMatchObject({ state: "unknown" });
  } finally { removeTempDirSync(root); }
});

// ITEM 3. A settle at the Forget worker's idle reads the copy's ledger only when it changed since the last settle (a watermark).
// fcdac264f4 read it whole every time (RED at "no full read").
it("SET ASIDE WATERMARK nothing forgotten since the last settle: no full read of the copy's ledger; a new Forget is settled at the next idle", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    const x = seedOne("thread-undo-x", "m-undo-x", WORD), y = seedOne("thread-undo-y", "m-undo-y", WORD2);
    installation();
    await closeAll();
    const archive = join(root, "backup.zip");
    const saved = await writeInstallationArchive(DATA_DIR, archive);
    await restoreInstallation(DATA_DIR, archive, saved.sha256);
    activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
    database(); await forget(x); await closeAll();
    expect(settleSetAsideOriginal(DATA_DIR), "the first settle carries X").toBe("in-step");
    expect(holds(previous(), WORD)).toBe(false);
    const reads = countReads(join(DATA_DIR, "messages.db"));
    expect(settleSetAsideOriginal(DATA_DIR)).toBe("in-step");
    expect(settleSetAsideOriginal(DATA_DIR)).toBe("in-step");
    expect(reads(), "no full read while the ledger is unchanged").toBe(0);
    expect(holds(previous(), WORD2), "precondition: Y is still remembered in the original").toBe(true);
    database(); await forget(y); await closeAll();
    expect(settleSetAsideOriginal(DATA_DIR), "the ledger changed: settled").toBe("in-step");
    expect(reads(), "read for the change").toBeGreaterThan(0);
    expect(holds(previous(), WORD2), "Y left the set-aside original too").toBe(false);
  } finally { removeTempDirSync(root); }
});

// ITEM 5. A finished restore waiting for review over a damaged original: the copy's connected-app record was carried into the original
// before the Undo stopped, so the sentence never says nothing was changed. fcdac264f4 said it (RED at "never says").
it("UNDO ORIGINAL DAMAGED after a connected-app record was carried: the sentence is true (never 'nothing was changed')", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-undo-ledgers-"));
  try {
    installation();
    database(); await closeAll();
    const archive = join(root, "backup.zip");
    const saved = await writeInstallationArchive(DATA_DIR, archive);
    await restoreInstallation(DATA_DIR, archive, saved.sha256);
    const journal = new SqliteOperationJournal(join(DATA_DIR, "connected-app-ledger.db"));
    try { journal.apply({ put: [RECORD], remove: [] }); } finally { journal.close(); }
    damage(join(previous(), "messages.db"));
    const refusal = refusalOf(() => rollbackInstallationRestore(DATA_DIR));
    expect(refusal).toMatchObject({ code: "RESTORE_UNDO_ORIGINAL_DAMAGED" });
    expect(outcome(previous()), "precondition: the record was carried into the original").toMatchObject({ handle: RECORD.handle });
    const text = sentence(refusal!.code!, { action: "rollback", path: refusal!.path });
    expect(text, "never says nothing was changed").not.toMatch(/nothing was changed/i);
    expect(text, "says the copy was not changed and the way on").toMatch(/restored copy was not changed[^]*Approve and open/);
  } finally { removeTempDirSync(root); }
});
