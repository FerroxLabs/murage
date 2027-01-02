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
import { hideChatLinesOffline } from "../memcore/chat-windows.ts";
import { initializeFluxSpaces, oweFluxMessageForget } from "../flux-memory-spaces.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import * as memoryRestore from "./restore.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { readForgetStampForPage } from "./forget-stamp.ts";
import { forgetRows, noteForgottenPhrases } from "./forgotten-phrases.ts";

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
  await installationRecoveryCommand(["restore", "--data-dir", selected, "--target", "new", "--archive", archive, "--sha256", String(sha256)]);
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

/** The Forget stamp rows of a folder's messages.db as stored (memory/forget-stamp.ts FORGET_STAMP_KEY). */
function stamps(dir: string): string[] {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT name FROM transcript_index_state WHERE name>'forget_stamp_1026:' AND name<'forget_stamp_1026;'").all() as Array<{ name: string }>).map(row => row.name); }
  finally { db.close(); }
}

// q1026-forgetresend r133/r134 (H211 b2 S4, board :40543/:40580/:41129; owners: these rows and memcore/restore-forgets.ts
// claimWithForgetStamp = q1026-forgetresend; the lease custody rows above = MC63). The stamp write is one more write of the original: it
// comes with the original's first claim (a Forget written there), so it follows the custody rule of this file and still never hands a stamp
// a press read before a Forget in the copy back to the owner's pages. The control rows above and REAL COPY no Forget below are its other
// half: nothing to carry, no claim, the original's bytes (its stamp too) as they were.
it("SEPARATE UNDO stamp: the original holds the stamp a press read before a Forget in the selected copy: after the Undo it answers another, under its lease", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const sourceId = seed();
    const early = readForgetStampForPage(database());
    expect(typeof early, "set-up: a page read a stamp before the copy parted").toBe("string");
    await closeAll();
    const original = join(root, "original"); mkdirSync(original);
    const copy = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try { copy.prepare("VACUUM INTO ?").run(join(original, "messages.db")); } finally { copy.close(); }
    const held = stamps(original);
    expect(held.length === 1 && held[0].includes(early!), "set-up: the original holds that stamp").toBe(true);
    database(); await forget(sourceId); await closeAll();
    expect(stamps(DATA_DIR), "set-up: the Forget in the selected copy wrote a new stamp").not.toEqual(held);
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    const after = stamps(original);
    expect({ rows: after.length, old: after.some(name => name.includes(early!)) }, "the original answers one stamp and not the one read before the Forget").toEqual({ rows: 1, old: false });
    expect(session.events, "written under the original's lease, before the Undo worker").toEqual(["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"]);
  } finally { removeTempDirSync(root); }
});

/** The selected copy made as the separate installation makes it (electron/main.mjs runSeparateDesktopRecovery): the original (X remembered,
 *  a stamp a page read) backed up and restored into DATA_DIR, the original's Forgets merged into it (mergeOriginalMemoryDeletions, which
 *  gives the copy its own fresh stamp), then reviewed and approved. r133's rows copied the file instead and so shared the stamp. */
async function realCopy(root: string) {
  const original = join(root, "original"), archive = join(root, "before.zip");
  mkdirSync(original);
  const sourceId = seed();
  const early = readForgetStampForPage(database())!;
  await closeAll();
  const messages = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { messages.prepare("VACUUM INTO ?").run(join(original, "messages.db")); } finally { messages.close(); }
  removeTempDirSync(DATA_DIR);
  const { sha256 } = await installationRecoveryCommand(["backup", "--data-dir", original, "--output", archive]);
  await installationRecoveryCommand(["restore", "--data-dir", DATA_DIR, "--target", "new", "--archive", archive, "--sha256", String(sha256)]);
  memoryRestore.mergeOriginalMemoryDeletions(original, DATA_DIR);
  const { reviewHash } = await installationRecoveryCommand(["review", "--data-dir", DATA_DIR]);
  await installationRecoveryCommand(["activate", "--data-dir", DATA_DIR, "--review-hash", String(reviewHash), "--acknowledge-notice", "yes"]);
  expect({ original: stamps(original).some(name => name.includes(early)), copy: stamps(DATA_DIR).some(name => name.includes(early)) }, "set-up: the copy answers its own stamp").toEqual({ original: true, copy: false });
  return { original, sourceId, early };
}

it("SEPARATE UNDO REAL COPY no Forget in it: the original, held by another start, is neither claimed nor written; the Undo goes through", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const { original } = await realCopy(root);
    const before = hash(join(original, "messages.db"));
    const session = selectedSession(DATA_DIR, original, () => { throw Object.assign(new Error("Data folder lease held"), { code: "LEASE_FOREIGN_HOST" }); });
    const result = await session.run("rollback", {}).catch((error: unknown) => ({ refused: (error as { code?: string }).code }));
    expect({ result: (result as Record<string, unknown>).opensNext ?? result, events: session.events }, "nothing to carry: the Undo hands back the original unclaimed").toEqual({ result: original, events: ["worker rollback forgets-carried", "retire /fixture-receipt"] });
    expect(hash(join(original, "messages.db")), "the original's bytes, its stamp too, are as they were").toBe(before);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO REAL COPY Forget in it: the original is claimed and, after the Undo, answers one stamp, not the one read before the Forget", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const { original, sourceId, early } = await realCopy(root);
    database(); await forget(sourceId); await closeAll();
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    expect(inMemory(original), "the Forget made in the copy holds in the original").toEqual({});
    const after = stamps(original);
    expect({ rows: after.length, old: after.some(name => name.includes(early)), events: session.events }, "a new stamp, written under the original's lease before the Undo worker").toEqual({ rows: 1, old: false, events: ["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"] });
  } finally { removeTempDirSync(root); }
});

// q1026-forgetresend r135 (board :41338, Astra r134 High at memcore/restore-forgets.ts:280-281; owners: these rows and the claim pre-pass
// appliesEveryId/hidesEveryLine = q1026-forgetresend, the carry = MC63). A phrase the original forgot before the copy was made travels into
// the copy with the same forget (its mark): nothing of it is left to carry back, so the Undo must not claim the original for it. The second
// row is its privacy half: a phrase forgotten anew in the copy is carried, under the original's lease.
const PHRASE = "fixture-lanternwick", BOT = "fixture-bot";
/** A forget of `word` by BOT as forget-one.ts writes it: the phrase row with its mark in messages.db, the notes holding it out of the core
 *  as a forget of words (forgotten_ids and forgotten_word_ids). */
function forgetPhrase(dir: string, word: string) {
  const index = new MemoryIndex(join(dir, "memcore.db"));
  try {
    const ids = (index.database.prepare("SELECT id,text FROM notes WHERE bot=?").all(BOT) as Array<{ id: string; text: string }>).filter(row => row.text.includes(word)).map(row => row.id);
    const cut = Number((index.database.prepare("SELECT coalesce(max(seq),0) AS n FROM notes").get() as { n: number }).n);
    const db = new DatabaseSync(join(dir, "messages.db")); try { noteForgottenPhrases(db, BOT, [word], cut); } finally { db.close(); }
    expect(index.forget([], ids, undefined, undefined, true), "set-up: the forget took its notes out").toMatchObject({ notes: ids.length, left: 0 });
  } finally { index.close(); }
}
const notesHolding = (dir: string, word: string) => { const db = new DatabaseSync(join(dir, "memcore.db"), { readOnly: true }); try { return (db.prepare("SELECT text FROM notes").all() as Array<{ text: string }>).filter(row => row.text.includes(word)).length; } finally { db.close(); } };
/** The real copy (realCopy above) of an original whose core forgot PHRASE (one note) before the copy was made, and still holds `kept`. */
async function realCopyAfterPhrase(root: string, kept: string, prepare?: (original: string) => void) {
  const original = join(root, "original"), archive = join(root, "before.zip");
  mkdirSync(original);
  seed();
  await closeAll();
  const messages = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { messages.prepare("VACUUM INTO ?").run(join(original, "messages.db")); } finally { messages.close(); }
  removeTempDirSync(DATA_DIR);
  const index = new MemoryIndex(join(original, "memcore.db"));
  try { saveNote(index.database, { bot: BOT, place: "bot", text: `The fixture shed key sits by the ${PHRASE}.` }); saveNote(index.database, { bot: BOT, place: "bot", text: `The fixture remembers the ${kept}.` }); }
  finally { index.close(); }
  forgetPhrase(original, PHRASE);
  prepare?.(original);
  const { sha256 } = await installationRecoveryCommand(["backup", "--data-dir", original, "--output", archive]);
  await installationRecoveryCommand(["restore", "--data-dir", DATA_DIR, "--target", "new", "--archive", archive, "--sha256", String(sha256)]);
  memoryRestore.mergeOriginalMemoryDeletions(original, DATA_DIR);
  const { reviewHash } = await installationRecoveryCommand(["review", "--data-dir", DATA_DIR]);
  await installationRecoveryCommand(["activate", "--data-dir", DATA_DIR, "--review-hash", String(reviewHash), "--acknowledge-notice", "yes"]);
  expect({ original: notesHolding(original, kept), copy: notesHolding(DATA_DIR, kept), phrase: notesHolding(DATA_DIR, PHRASE) }, "set-up: the copy holds the original's memory, the phrase forgotten").toEqual({ original: 1, copy: 1, phrase: 0 });
  return original;
}

it("SEPARATE UNDO REAL COPY phrase forgotten before the copy, nothing new: the original, held by another start, is neither claimed nor written", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell");
    const before = [hash(join(original, "messages.db")), hash(join(original, "memcore.db"))];
    const session = selectedSession(DATA_DIR, original, () => { throw Object.assign(new Error("Data folder lease held"), { code: "LEASE_FOREIGN_HOST" }); });
    const result = await session.run("rollback", {}).catch((error: unknown) => ({ refused: (error as { code?: string }).code }));
    expect({ result: (result as Record<string, unknown>).opensNext ?? result, events: session.events }, "the phrase is applied in the original already: the Undo hands it back unclaimed").toEqual({ result: original, events: ["worker rollback forgets-carried", "retire /fixture-receipt"] });
    expect([hash(join(original, "messages.db")), hash(join(original, "memcore.db"))], "the original's bytes are as they were").toEqual(before);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO REAL COPY phrase forgotten before the copy and another forgotten in it: the original is claimed and loses that one too", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell");
    forgetPhrase(DATA_DIR, "fixture-copperbell");
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    expect({ kept: notesHolding(original, "fixture-copperbell"), events: session.events }, "the phrase forgotten in the copy is carried under the original's lease").toEqual({ kept: 0, events: ["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"] });
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO REAL COPY phrase forgotten before the copy and a phrase no note holds forgotten in it: the original is claimed and keeps that phrase forgotten", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell");
    const phrases = (dir: string) => { const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true }); try { return (db.prepare(`SELECT digest FROM ${forgetRows(db, "forgotten_phrases")} WHERE bot_id=?`).all(BOT) as Array<{ digest: string }>).map(row => row.digest).sort(); } finally { db.close(); } };
    const before = phrases(original);
    forgetPhrase(DATA_DIR, "fixture-tinmoss");
    const copy = phrases(DATA_DIR);
    expect(copy.length, "set-up: the copy forgot one more phrase, no note holding it").toBe(before.length + 1);
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    expect({ phrases: phrases(original), events: session.events }, "the phrase forgotten in the copy is carried under the original's lease").toEqual({ phrases: copy, events: ["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"] });
  } finally { removeTempDirSync(root); }
});

// q1026-forgetresend r136 (Astra r135 High at memcore/restore-forgets.ts:133-134 and flux-forget-carry.ts:77-78; owners: these rows and the
// pre-checks hidesEveryLine/holdsEveryForget = q1026-forgetresend, the carries = MC63). A chat line the original forgot for good before the copy
// was made (its core hides it, win_hidden; Flux keeps a forget row for it) travels into the copy as it is: nothing is left to carry back, so
// the Undo must not claim the original for it. Each second row is the privacy half: one forgotten anew in the copy is carried under the lease.
const LINE = "m-separate-undo";
/** The line `id` forgotten for good in `dir`'s core, as a live Forget of a line leaves it (win_hidden, the windows holding it cut again). */
function hideLine(dir: string, id: string) {
  const core = new DatabaseSync(join(dir, "memcore.db")), messages = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try { hideChatLinesOffline(core, messages, new Set([id])); } finally { messages.close(); core.close(); }
}
const hiddenLines = (dir: string) => { const db = new DatabaseSync(join(dir, "memcore.db"), { readOnly: true }); try { return (db.prepare("SELECT id FROM win_hidden").all() as Array<{ id: string }>).map(row => row.id).sort(); } finally { db.close(); } };
/** The Flux forget row of a forgotten line, as forgotten-messages-hook.ts writes it (oweFluxMessageForget: owed when its thread was captured). */
function oweFlux(dir: string, id: string, captured: boolean) {
  const db = new DatabaseSync(join(dir, "messages.db"));
  try {
    initializeFluxSpaces(db);
    if (captured) db.prepare("INSERT OR IGNORE INTO flux_mem_used(thread_id,key_fp,space,first_at) VALUES('thread-separate-undo','fixture-fp','fixture-space',1)").run();
    oweFluxMessageForget(db, "thread-separate-undo", id, "");
  } finally { db.close(); }
}
const fluxForgets = (dir: string) => { const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true }); try { return (db.prepare("SELECT message_id,state FROM flux_mem_forget_msg ORDER BY message_id").all() as Array<{ message_id: string; state: string }>).map(row => `${row.message_id}:${row.state}`); } finally { db.close(); } };
async function undoUnclaimed(original: string) {
  const before = [hash(join(original, "messages.db")), hash(join(original, "memcore.db"))];
  const session = selectedSession(DATA_DIR, original, () => { throw Object.assign(new Error("Data folder lease held"), { code: "LEASE_FOREIGN_HOST" }); });
  const result = await session.run("rollback", {}).catch((error: unknown) => ({ refused: (error as { code?: string }).code }));
  return { outcome: { result: (result as Record<string, unknown>).opensNext ?? result, events: session.events }, bytes: [hash(join(original, "messages.db")), hash(join(original, "memcore.db"))], before };
}

it("SEPARATE UNDO REAL COPY line hidden before the copy, nothing new: the original, held by another start, is neither claimed nor written", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell", dir => hideLine(dir, LINE));
    expect(hiddenLines(DATA_DIR), "set-up: the copy hides the line as the original does").toEqual([LINE]);
    const { outcome, bytes, before } = await undoUnclaimed(original);
    expect(outcome, "the line is hidden in the original already: the Undo hands it back unclaimed").toEqual({ result: original, events: ["worker rollback forgets-carried", "retire /fixture-receipt"] });
    expect(bytes, "the original's bytes are as they were").toEqual(before);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO REAL COPY line hidden before the copy and another hidden in it: the original is claimed and hides that one too", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell", dir => hideLine(dir, LINE));
    hideLine(DATA_DIR, "m-fixture-later");
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    expect({ hidden: hiddenLines(original), events: session.events }, "the line hidden in the copy is carried under the original's lease").toEqual({ hidden: ["m-fixture-later", LINE], events: ["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"] });
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO REAL COPY Flux forget before the copy, nothing new: the original, held by another start, is neither claimed nor written", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell", dir => oweFlux(dir, LINE, false));
    expect(fluxForgets(DATA_DIR), "set-up: the copy holds the original's Flux forget").toEqual([`${LINE}:sent`]);
    const { outcome, bytes, before } = await undoUnclaimed(original);
    expect(outcome, "the Flux forget is in the original already: the Undo hands it back unclaimed").toEqual({ result: original, events: ["worker rollback forgets-carried", "retire /fixture-receipt"] });
    expect(bytes, "the original's bytes are as they were").toEqual(before);
  } finally { removeTempDirSync(root); }
});

it("SEPARATE UNDO REAL COPY Flux forget before the copy and one owed in it: the original is claimed and owes it", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-separate-undo-"));
  try {
    const original = await realCopyAfterPhrase(root, "fixture-copperbell", dir => oweFlux(dir, LINE, false));
    oweFlux(DATA_DIR, "m-fixture-later", true);
    const session = selectedSession(DATA_DIR, original, () => ({ release: () => true }));
    expect((await session.run("rollback", {})).opensNext, "the next start opens the original").toBe(original);
    expect({ flux: fluxForgets(original), events: session.events }, "the Flux forget owed in the copy is carried under the original's lease").toEqual({ flux: ["m-fixture-later:owed", `${LINE}:sent`], events: ["claim-original", "release-original", "worker rollback forgets-carried", "retire /fixture-receipt"] });
  } finally { removeTempDirSync(root); }
});
