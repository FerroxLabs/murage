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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RESTORE_REVIEW_FILE } from "../../electron/restore-review.mjs";
import * as writeRevision from "../app-write-revision.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { restoreInstallation } from "../installation-restore.ts";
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
