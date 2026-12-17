// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness and electron/main.mjs carryUndoneSelectionForgets = cl-restoreforget1-r2 (MC63, the OPEN NO-OWNER item of
// cl-restoreforget1); the carry = server/memory/restore.ts carryRestoredMemoryDeletions (cl-restoreforget1, rv-memgate1o item 5); the
// selection hand-back = electron/main.mjs runDesktopRecovery with installation-selection.mjs retireUndoneInstallationSelection (D2).
// Separate Undo core carry and its witness = cl-restorecombo1 (MC63); core Forget records and application = cl-memcorerestore1.
// Undoing the restore of a separate installation hands the next start back to the original folder. A memory the owner forgot in the selected
// copy must stay forgotten there: the copy's Forget rows are carried into the original before the Undo worker runs, or the Undo is refused
// (RESTORE_ROLLBACK_FAILED on messages.db, the UNDO_RETRY sentence) with nothing moved and the selection still in place.
// This runs the real runDesktopRecovery and its helper from electron/main.mjs against real messages.db files, with only the Undo worker,
// the selection retirement and the original's lease stubbed. Train 11 line fd3b051f85: the Undo went through and the original still held
// the words in memory (RED at "the Forget made in the selected copy holds in the original" and "refused").
// Mutants: no carry call in runDesktopRecovery (RED at both rows above); the claim dropped (the original written without its lease: RED at
// "refused" and "nothing of the original changed").
// cl-restoreforget1-n1b (MC63 ruling 2): after its carry, runDesktopRecovery hands the Undo worker the proof rollbackInstallationRestore asks
// of a separate installation's Undo (MURAGE_RECOVERY_FORGETS_CARRIED, read by scripts/installation-recovery-worker.ts only); 1b7ee0552a
// gave none (RED at "worker rollback forgets-carried" in rows 1 and 4). Mutant: the env line dropped (the same rows RED).
// cl-restoreforget1-n1c (rv-restoreforget1-n1b-opus note 2): the Undo's receipt goes to the retirement, which answers "kept" when only a
// restore made inside the selected copy was undone; the copy then stays the installation and the result says so (row 5). 65000b5993 handed
// the next start to the original anyway (RED at "the copy stays selected"). Mutant: the "kept" answer ignored (the same row RED).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readRestoreReview } from "../../electron/restore-review.mjs";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import { MemoryIndex } from "../memcore/index.ts";
import { saveNote } from "../memcore/note-store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import * as memoryRestore from "./restore.ts";
import { memoryOwnerRoute } from "./settings.ts";

const WORD = "fixture-quillmarrow";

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
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function closeAll() { stopMemoryRevocation(); closeDatabase(); await stopWalMaintenance(); }
function seed(): string {
  appendMessage("thread-separate-undo", { id: "m-separate-undo", at: 1, role: "user", kind: "text", text: `Fixture owner note: the ${WORD} code opens the shed.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  return work.sourceId;
}
async function forget(id: string) {
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id }, ownerMemoryTicket(), { bots: [], groups: [] });
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
}

const main = readFileSync(fileURLToPath(new URL("../../electron/main.mjs", import.meta.url)), "utf8");
/** The real runDesktopRecovery (and the helpers declared after it, up to sendWhenLoaded) from electron/main.mjs, on a session started
 * from a selected separate installation: desktopDataDir = the selected copy, desktopRequestedDataDir = the original folder. */
function selectedSession(
  selected: string,
  original: string,
  lease: () => { release(): unknown },
  worker = async (_args: string[], _input: { forgetsCarried?: true }): Promise<Record<string, unknown>> => ({ status: "rolled-back", receipt: "/fixture-receipt", retainedCandidate: null }),
  retired: boolean | "kept" = true,
) {
  const events: string[] = [];
  const start = main.indexOf("async function runDesktopRecovery(");
  let body = main.slice(start, main.indexOf("function sendWhenLoaded(", start));
  const loader = 'await import(pathToFileURL(path.join(process.resourcesPath, "server", "memory", "restore.js")).href)';
  body = body.split(loader).join("await loadMemoryRestore()");
  const scope: Record<string, unknown> = {
    desktopRecoveryMode: true, desktopShutdownStarted: false, desktopDataDir: selected, desktopRequestedDataDir: original,
    desktopDataOwner: { release: () => events.push("release-selected"), utilityServerLeaseEnvironment: () => ({}) },
    canRestoreSeparateInstallation: () => false,
    desktopStartup: Promise.resolve(), ownedServerChildren: new Set(), credentialWrites: new Set(), companionStarts: new Set(),
    browserLifecycleCleanups: new Map(), browserSurface: null, browserHost: null, cuaReady: Promise.resolve(),
    awaitOwnedWork: (promise: Promise<unknown>) => promise, SERVER_CHILD_STOP_TIMEOUT_MS: 20_000, stopDesktopCompanion: async () => {}, stopCua: async () => {}, beginCuaShutdown() {},
    process: { platform: "linux", resourcesPath: "/package", env: {} }, path, utilityProcess: { fork() {} }, trackOwnedServerChild() {},
    app: { getPath: () => "/fixture-user-data" },
    readRestoreReview, loadMemoryRestore: async () => memoryRestore,
    acquireDataDirLease: (dir: string) => { expect(dir, "only the original folder is claimed").toBe(original); events.push("claim-original"); const held = lease(); return { release: () => { events.push("release-original"); return held.release(); } }; },
    retireUndoneInstallationSelection: (_userData: string, _requested: string, _dir: string, receipt?: string) => { events.push(`retire${receipt ? ` ${receipt}` : ""}`); return retired; },
    runInstallationRecoveryWorker: async (options: { args: string[]; env: Record<string, string> }) => {
      const carried = options.env.MURAGE_RECOVERY_FORGETS_CARRIED === "1";
      events.push(`worker ${options.args[0]}${carried ? " forgets-carried" : ""}`);
      return worker(options.args, carried ? { forgetsCarried: true } : {});
    },
  };
  const keys = Object.keys(scope);
  const session = new Function(...keys, "let serverProc={},desktopSelectionActive=true,retainedSeparateDirectory=null;" + body + ";return {run:runDesktopRecovery,selected:()=>desktopSelectionActive};")(...keys.map(key => scope[key]));
  return { ...session as { run: (operation: string, parameters: unknown) => Promise<Record<string, unknown>>; selected: () => boolean }, events };
}

/** X in memory in the selected copy (DATA_DIR) and in the original folder (the same messages.db, copied whole while X was remembered); then,
 * when `forgetInCopy`, X forgotten in the selected copy alone (the owner used the restored copy after approving it). */
async function fixture(root: string, forgetInCopy: boolean) {
  const sourceId = seed();
  await closeAll();
  const original = join(root, "original"); mkdirSync(original);
  if (!forgetInCopy) { database(); await forget(sourceId); await closeAll(); }
  const copy = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { copy.prepare("VACUUM INTO ?").run(join(original, "messages.db")); } finally { copy.close(); }
  if (forgetInCopy) { database(); await forget(sourceId); await closeAll(); }
  expect(inMemory(DATA_DIR), "precondition: X forgotten in the selected copy").toEqual({});
  return original;
}

beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });
afterEach(async () => { await closeAll(); });

it("SEPARATE UNDO X forgotten in the selected copy, then Undo restore: the original that opens next holds X forgotten", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await fixture(root, true);
    expect(Object.keys(inMemory(original)).length, "precondition: the original still remembers X").toBeGreaterThan(0);
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    const result = await session.run("rollback", {});
    expect(result.opensNext, "the next start opens the original").toBe(original);
    expect(session.selected(), "the selection is retired").toBe(false);
    expect(inMemory(original), "the Forget made in the selected copy holds in the original").toEqual({});
    expect(session.events, "the original is claimed, written and released before the Undo worker runs").toEqual(["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"]);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO the original is held by another start and lacks the Forget: refused, nothing moved, the selection stays", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await fixture(root, true);
    const before = { original: hash(join(original, "messages.db")), memory: inMemory(original) };
    const session = selectedSession(DATA_DIR, original, () => { throw Object.assign(new Error("Data folder lease held"), { code: "LEASE_FOREIGN_HOST" }); });
    const refusal = await session.run("rollback", {}).then(() => null, (error: unknown) => error);
    expect(refusal, "refused: the selected copy's Forgets could not be carried").toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "messages.db" });
    expect(session.events, "the Undo worker never ran and the selection was not retired").toEqual(["claim-original"]);
    expect(session.selected(), "the selected copy stays the installation").toBe(true);
    expect({ original: hash(join(original, "messages.db")), memory: inMemory(original) }, "nothing of the original changed").toEqual(before);
    expect(inMemory(DATA_DIR), "the Forget still holds in the selected copy").toEqual({});
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO the original cannot take the rows (its file is locked): refused before the worker, the lease released", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await fixture(root, true);
    const holder = new DatabaseSync(join(original, "messages.db"));
    try {
      holder.exec("BEGIN IMMEDIATE");
      const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
      const refusal = await session.run("rollback", {}).then(() => null, (error: unknown) => error);
      expect(refusal, "refused: the original could not take the rows").toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "messages.db" });
      expect(session.events, "the lease is released and the Undo worker never ran").toEqual(["claim-original", "release-original"]);
      expect(session.selected(), "the selected copy stays the installation").toBe(true);
    } finally { holder.exec("ROLLBACK"); holder.close(); }
    expect(Object.keys(inMemory(original)).length, "nothing was written into the original").toBeGreaterThan(0);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO control: the original already holds every Forget row: the Undo goes through without claiming it", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await fixture(root, false);
    const before = hash(join(original, "messages.db"));
    const session = selectedSession(DATA_DIR, original, () => { throw Object.assign(new Error("Data folder lease held"), { code: "LEASE_FOREIGN_HOST" }); });
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    expect(session.events, "nothing to carry: the original is not claimed").toEqual(["worker rollback forgets-carried", "retire /fixture-receipt"]);
    expect(hash(join(original, "messages.db")), "the original's bytes are as they were").toBe(before);
    expect(inMemory(original), "X stays forgotten in the original").toEqual({});
  } finally { removeTempDirSync(root); }
});

async function coreUndoFixture(root: string) {
  const original = join(root, "original"), selected = join(root, "selected"), archive = join(root, "before.zip");
  mkdirSync(original);
  seed();
  await closeAll();
  const messages = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { messages.prepare("VACUUM INTO ?").run(join(original, "messages.db")); } finally { messages.close(); }
  const index = new MemoryIndex(join(original, "memcore.db"));
  const id = saveNote(index.database, { bot: "fixture-bot", place: "bot", text: "The fixture remembers a spare lantern." })!.id;
  index.close();
  const { sha256 } = await installationRecoveryCommand(["backup", "--data-dir", original, "--output", archive]);
  await installationRecoveryCommand(["restore", "--data-dir", selected, "--archive", archive, "--sha256", String(sha256)]);
  const { reviewHash } = await installationRecoveryCommand(["review", "--data-dir", selected]);
  await installationRecoveryCommand(["activate", "--data-dir", selected, "--review-hash", String(reviewHash), "--acknowledge-notice", "yes"]);
  const restored = new MemoryIndex(join(selected, "memcore.db"));
  try {
    expect(restored.database.prepare("SELECT id FROM notes WHERE id=?").get(id)).toBeDefined();
    expect(restored.forget([], [id])).toMatchObject({ notes: 1, left: 0, flushed: true });
  } finally { restored.close(); }
  return { original, selected, id };
}

it("SEPARATE CORE UNDO a note forgotten by id after approval stays forgotten in the original", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-core-undo-"));
  try {
    const { original, selected, id } = await coreUndoFixture(root);
    const session = selectedSession(selected, original, () => ({ release: () => true }), installationRecoveryCommand);
    expect((await session.run("rollback", {})).opensNext).toBe(original);
    expect(session.selected()).toBe(false);
    const db = new DatabaseSync(join(original, "memcore.db"), { readOnly: true });
    try { expect(db.prepare("SELECT id FROM notes WHERE id=?").get(id), "Undo must keep the original note forgotten").toBeUndefined(); }
    finally { db.close(); }
  } finally { removeTempDirSync(root); }
});

it("SEPARATE CORE UNDO a failed core carry refuses before the rollback worker or selection retirement", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-core-undo-"));
  try {
    const { original, selected } = await coreUndoFixture(root);
    const originalCore = join(original, "memcore.db"), selectedCore = join(selected, "memcore.db");
    writeFileSync(originalCore, "damaged fixture");
    const before = [hash(originalCore), hash(selectedCore)];
    const session = selectedSession(selected, original, () => ({ release: () => true }), installationRecoveryCommand);
    await expect(session.run("rollback", {})).rejects.toMatchObject({ code: "RESTORE_ROLLBACK_FAILED", path: "memcore.db" });
    expect(session.selected()).toBe(true);
    expect(session.events).toEqual(["claim-original", "release-original"]);
    expect([hash(originalCore), hash(selectedCore)]).toEqual(before);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO only a restore made inside the selected copy was undone: the copy stays selected, no hand-back to the original", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await fixture(root, false);
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }), undefined, "kept");
    const result = await session.run("rollback", {});
    expect(result, "the Undo succeeded and says the copy stays").toMatchObject({ status: "rolled-back", selectionKept: true });
    expect(result.opensNext, "no hand-back to the original").toBeUndefined();
    expect(session.selected(), "the copy stays selected").toBe(true);
    expect(session.events).toEqual(["worker rollback forgets-carried", "retire /fixture-receipt"]);
  } finally { removeTempDirSync(root); }
});
