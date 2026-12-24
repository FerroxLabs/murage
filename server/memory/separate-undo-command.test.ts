// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: these witnesses, the refusal in installation-restore.ts rollbackInstallationRestore and the recovery command's sentence =
// cl-restoreforget1-n1b (MC63 rulings 1 and 2, from rv-restoreforget1-r2-opus notes 1 and 2); the proof's one producer = electron/main.mjs
// runDesktopRecovery after carryUndoneSelectionForgets (cl-restoreforget1-r2, witnessed in separate-undo-forget.test.ts); the carry itself =
// memory/restore.ts carryRestoredMemoryDeletions (cl-restoreforget1).
// A restore into a separate installation (hadOriginal=false): X in memory, the backup restored into a new folder and approved, X forgotten
// there, Murage quit, then the packaged recovery command's `rollback` on that copy. It moved the copy aside without carrying its Forgets,
// and the next start opened the original, where X is still in memory. Now the command refuses with a plain sentence that sends the person
// to Undo inside Murage, nothing moves, and the copy keeps X forgotten. rollbackInstallationRestore itself refuses such an Undo unless its
// caller passes `forgetsCarried` (the desktop Undo after its carry), so a later Undo entry point cannot skip the carry.
// 1b7ee0552a: the command and the bare call both rolled back (RED at "refused"). Mutants: the refusal line dropped from
// rollbackInstallationRestore (RED at "refused" in rows 1-2); the command passing forgetsCarried for every rollback (RED in rows 1 and 2).
// n1c: the refusal also applied to a journal already at the barrier (rows 3-4 RED on 65000b5993, see there).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dataDirLeasePaths } from "../../electron/data-dir-lease.mjs";
import { RESTORE_REVIEW_FILE } from "../../electron/restore-review.mjs";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import { restoreInstallation, rollbackInstallationRestore, SEPARATE_RESTORE_UNDO_LINE } from "../installation-restore.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";

const WORD = "fixture-thimbleroot";
const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../../scripts/installation-recovery.ts", import.meta.url));

/** The memory tables of messages.db (memory_* and project_*) holding the word, with a count (the chat line itself is not memory). */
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
/** The restore's active journal (installation-restore.ts rootPaths) and its transaction files and folders beside the installation (transactionPaths). */
const journal = `${dataDirLeasePaths(DATA_DIR).leasePath}.restore.json`;
const beside = () => readdirSync(dirname(DATA_DIR)).filter(name => name.startsWith(`.${basename(DATA_DIR)}.restore-`) || name.startsWith(basename(journal))).sort();

async function closeAll() { stopMemoryRevocation(); closeDatabase(); await stopWalMaintenance(); }
async function forget(id: string) {
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id }, ownerMemoryTicket(), { bots: [], groups: [] });
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
}

/** The original folder holds X in memory; its backup is restored into a new folder (DATA_DIR, the selected copy: hadOriginal=false), approved,
 * and X is forgotten there. Returns the original folder. */
async function separateCopyWithXForgotten(root: string) {
  appendMessage("thread-separate-command", { id: "m-separate-command", at: 1, role: "user", kind: "text", text: `Fixture owner note: the ${WORD} tin holds the spare key.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  await closeAll();
  const original = join(root, "original"); mkdirSync(original);
  const copy = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { copy.prepare("VACUUM INTO ?").run(join(original, "messages.db")); } finally { copy.close(); }
  writeFileSync(join(original, "bots.json"), "[]"); writeFileSync(join(original, "groups.json"), "[]");
  const archive = join(root, "backup.zip"), saved = await writeInstallationArchive(original, archive);
  removeTempDirSync(DATA_DIR);
  expect((await restoreInstallation(DATA_DIR, archive, saved.sha256, { requireNew: true })).previousDataDir, "precondition: a restore into a new folder").toBeNull();
  expect(activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash).status, "the restored copy is approved and opens").toBe("reviewed-engines-disabled");
  database();
  await forget(work.sourceId);
  await closeAll();
  expect(inMemory(DATA_DIR), "precondition: X forgotten in the selected copy").toEqual({});
  expect(Object.keys(inMemory(original)).length, "precondition: the original still remembers X").toBeGreaterThan(0);
  return original;
}
/** Everything that would show the Undo ran: the copy still the installation, X still forgotten there, no journal and no retained copy. */
function untouched(before: string[]) {
  expect(existsSync(join(DATA_DIR, RESTORE_REVIEW_FILE)), "nothing moved: the restored copy is still the installation").toBe(true);
  expect(inMemory(DATA_DIR), "the Forget still holds in the selected copy").toEqual({});
  expect(beside(), "no journal published, nothing retained or renamed beside it").toEqual(before);
}

beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });
afterEach(async () => {
  await closeAll();
  for (const name of beside()) rmSync(join(dirname(DATA_DIR), name), { recursive: true, force: true });
});

it("SEPARATE COMMAND restore into a separate installation, forget X, quit, run the packaged command's rollback: refused in plain words, X stays forgotten", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-command-"));
  try {
    await separateCopyWithXForgotten(root);
    const before = beside();
    const failure = await exec(process.execPath, [cli, "rollback", "--data-dir", DATA_DIR], { timeout: 30_000, windowsHide: true }).then(() => null, (error: { code?: number; stderr?: string }) => error);
    expect(failure?.code, "refused: the command exits 1").toBe(1);
    const reply = JSON.parse(String(failure?.stderr).trim().split("\n").pop()!);
    expect(reply, "refused: the person is sent to Undo inside Murage").toEqual({ ok: false, error: "SEPARATE_RESTORE_UNDO_IN_MURAGE", message: SEPARATE_RESTORE_UNDO_LINE });
    expect(reply.message).toMatch(/inside Murage/);
    expect(reply.message).toMatch(/choose Undo a restore/);
    untouched(before);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE COMMAND the same refusal in-process (the worker's entry without the desktop's proof), and rollbackInstallationRestore refuses a bare call", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-command-"));
  try {
    await separateCopyWithXForgotten(root);
    const before = beside();
    await expect(installationRecoveryCommand(["rollback", "--data-dir", DATA_DIR]), "refused").rejects.toMatchObject({ code: "SEPARATE_RESTORE_UNDO_IN_MURAGE" });
    untouched(before);
    expect(() => rollbackInstallationRestore(DATA_DIR), "refused").toThrowError(expect.objectContaining({ code: "SEPARATE_RESTORE_UNDO_IN_MURAGE" }));
    untouched(before);
  } finally { removeTempDirSync(root); }
});

// MC63 n1c (rv-restoreforget1-n1b-opus note 1): only a fresh Undo, from the receipt, is refused. The desktop Undo (it carried the Forgets, so
// it has the proof) may stop after publishing its startup barrier, or after moving the copy aside, before its receipt rename; only a proven
// Undo can publish that barrier, so the command finishes it. On 65000b5993 both were refused, and with the copy moved aside the person was
// stuck: the app could not open the copy and the command sent them back to the app.
for (const stop of ["rollback-started", "candidate-retained"] as const) it(`SEPARATE COMMAND the desktop Undo stopped at ${stop}: the packaged command finishes it, X stays forgotten in the kept copy`, async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-command-"));
  try {
    await separateCopyWithXForgotten(root);
    const receipt = join(dirname(DATA_DIR), beside().find(name => name.endsWith(".receipt.json"))!);
    expect(() => rollbackInstallationRestore(DATA_DIR, { forgetsCarried: true, checkpoint: phase => { if (phase === stop) throw new Error("power lost"); } })).toThrow();
    expect(existsSync(journal), "precondition: the startup barrier is published").toBe(true);
    expect(existsSync(DATA_DIR), "precondition: the copy is moved aside only after candidate-retained").toBe(stop === "rollback-started");
    expect(existsSync(`${receipt}.rolled-back`), "precondition: no .rolled-back receipt").toBe(false);
    const { stdout } = await exec(process.execPath, [cli, "rollback", "--data-dir", DATA_DIR], { timeout: 30_000, windowsHide: true });
    const done = JSON.parse(stdout.trim().split("\n").pop()!);
    expect(done, "the command finishes the Undo").toMatchObject({ ok: true, operation: "rollback", status: "rolled-back", receipt: `${receipt}.rolled-back` });
    expect(existsSync(DATA_DIR), "the copy is moved aside").toBe(false);
    expect(existsSync(journal), "the barrier is gone").toBe(false);
    expect(inMemory(done.retainedCandidate), "the kept copy keeps X forgotten").toEqual({});
  } finally { removeTempDirSync(root); }
});

it("SEPARATE COMMAND control: with the carry's proof (the desktop Undo) the rollback goes through and moves the copy aside", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-command-"));
  try {
    await separateCopyWithXForgotten(root);
    const undone = await installationRecoveryCommand(["rollback", "--data-dir", DATA_DIR], { forgetsCarried: true });
    expect(undone).toMatchObject({ ok: true, operation: "rollback", status: "rolled-back" });
    expect(existsSync(DATA_DIR), "the selected copy is moved aside").toBe(false);
    expect(inMemory(undone.retainedCandidate as string), "the retained copy keeps X forgotten").toEqual({});
  } finally { removeTempDirSync(root); }
});
