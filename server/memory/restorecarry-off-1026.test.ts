// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = cl-restorecarry1b (MC63, MAIN 01:50Z/02:20Z restore carry order, items 1-3 "OFF too"); the Flux carry it guards =
// memcore/restore-forgets.ts carryCoreForgets -> flux-forget-carry.ts (cl-restorecarry1b); the restore = installation-restore.ts (A, E),
// memory/restore.ts mergeOriginalMemoryDeletions (B; C is the same call after decryption, electron/main.mjs) and electron/main.mjs
// carryUndoneSelectionForgets (E2, mirrored below); the Forget = the memory route (settings.ts) and its job (memory-revocation.ts) with the
// app's forgotten-messages hook (forgotten-messages-hook.ts, registered as server/index.ts does).
// With the memory core OFF (the default) a Forget of a chat line the owner made after a backup must still hold once that backup comes back,
// in place (A), into a separate folder (B/C) and through the Undo of a restore (E, E2), and after a crash between the carry and the swap:
//   note:    the line's captured memory source stays ended;
//   flux:    the forget by id owed to Flux Memory for that line (flux_mem_forget_msg) is still owed, with the receipt it forgets;
//   preview: the chat's derived preview (thread_summary, the All chats line) does not show the forgotten words.
// Uses only what 1.0.25 685e4130ed has too, so the same file runs there (and on the src4 tip) for the RED side.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { noteFluxCaptureAccepted } from "../flux-memory-spaces.ts";
import { forgottenMessagesHook } from "../forgotten-messages-hook.ts";
import { restoreInstallation, rollbackInstallationRestore } from "../installation-restore.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { onMemoryMessagesForgotten } from "./forget.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import * as restoreModule from "./restore.ts";
import { memoryOwnerRoute } from "./settings.ts";

const roster = { bots: [], groups: [] };
/** Two chat lines, each the only line of its chat (so each is its chat's preview): one forgotten in the live install after the backup
 *  (A, B), one forgotten in the restored copy before its Undo (E, E2). */
const LINES = [
  { thread: "thread-rc-before", id: "m-rc-before", word: "quillbranch" },
  { thread: "thread-rc-after", id: "m-rc-after", word: "fernlatch" },
] as const;
type Line = typeof LINES[number];
const KEY = "f".repeat(32), SPACE = "bot:fixture-space";
const roots: string[] = [];
afterAll(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

async function closeAll() { stopMemoryRevocation(); closeDatabase(); await stopWalMaintenance(); }
/** The owner's lines, captured by the memory worker, and each captured to Flux Memory (a receipt naming the line). */
function seed(): Map<string, string> {
  const sources = new Map<string, string>();
  for (const line of LINES) {
    appendMessage(line.thread, { id: line.id, at: 1, role: "user", kind: "text", text: `Fixture owner line: the ${line.word} key is in the green tin.` });
    const work = claimMemoryJob("fixture-worker")!;
    publishMemoryWork(work, "fixture-worker", captureWork(work));
    sources.set(line.id, work.sourceId);
    noteFluxCaptureAccepted(database(), { threadId: line.thread, botId: "bot-fixture", keyFp: KEY, space: SPACE, tag: `tag-${line.id}`, sourceId: `flux-src-${line.id}`, messageId: line.id });
  }
  writeFileSync(join(DATA_DIR, "bots.json"), "[]"); writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  return sources;
}
/** The owner's Forget of a captured line through the memory route, then the revocation runner until its job is done. */
async function forget(sourceId: string) {
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id: sourceId }, ownerMemoryTicket(), roster);
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
}
/** What `dir` keeps of the Forget of `line` (read only, no app code). */
function holds(dir: string, line: Line, sourceId: string) {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try {
    const has = (t: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t));
    const source = db.prepare("SELECT state FROM memory_sources WHERE id=?").get(sourceId) as { state?: string } | undefined;
    const tomb = Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?").get(sourceId));
    const flux = has("flux_mem_forget_msg") ? db.prepare("SELECT state FROM flux_mem_forget_msg WHERE thread_id=? AND message_id=?").get(line.thread, line.id) as { state?: string } | undefined : undefined;
    const receipt = has("flux_mem_receipt") && Boolean(db.prepare("SELECT 1 FROM flux_mem_receipt WHERE thread_id=? AND message_id=?").get(line.thread, line.id));
    const preview = has("thread_summary") ? String((db.prepare("SELECT snippet FROM thread_summary WHERE thread_id=?").get(line.thread) as { snippet?: string } | undefined)?.snippet ?? "") : "";
    return { note: tomb && source?.state === "deleted", flux: flux?.state ?? "none", receipt, preview: !preview.includes(line.word), line: Boolean(db.prepare("SELECT 1 FROM messages WHERE thread_id=? AND id=?").get(line.thread, line.id)) };
  } finally { db.close(); }
}
const kept = { note: true, flux: "owed", receipt: true, preview: true, line: true };
/** The recorded Forget for `line` holds in `dir` (each column named in the failure). */
function expectKept(dir: string, line: Line, sourceId: string, label = "") {
  const found = holds(dir, line, sourceId);
  expect(found, `${label} ${line.id} ${JSON.stringify(found)}`).toEqual(kept);
}
/** A restored copy approved, as activation leaves its marker (installation-activation.ts); the Undo reads only the status. */
function approve(dir: string) {
  const file = join(dir, "restore-review.json"), review = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...review, status: "reviewed" }) + "\n", { mode: 0o600 });
}
/** electron/main.mjs carryUndoneSelectionForgets: the ledger carry, then the core carry, from the selected copy into the original (1.0.25 has
 *  neither: its separate Undo hands back to the original with no carry). */
async function carryUndoneSelection(selected: string, original: string) {
  const ledger = (restoreModule as Record<string, unknown>).carryRestoredMemoryDeletions as undefined | ((r: string, o: string, x: { activated: boolean }) => void);
  ledger?.(selected, original, { activated: true });
  let core: undefined | ((from: string, to: string) => unknown);
  try { core = (await import("../memcore/restore-forgets.ts")).carryCoreForgets; } catch { core = undefined; }
  core?.(selected, original);
}
/** A pre-Forget backup of a seeded install; the live install then forgets LINES[0]. */
async function backupThenForget() {
  const sources = seed();
  await closeAll();
  const root = mkdtempSync(join(tmpdir(), "murage-restorecarry-")); roots.push(root);
  const archive = join(root, "backup.zip");
  const backup = await writeInstallationArchive(DATA_DIR, archive);
  database();
  await forget(sources.get(LINES[0].id)!);
  await closeAll();
  expectKept(DATA_DIR, LINES[0], sources.get(LINES[0].id)!, "the live Forget itself");
  return { sources, root, archive, sha: backup.sha256 };
}

beforeEach(async () => {
  await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture");
  onMemoryMessagesForgotten(forgottenMessagesHook({ roster: () => roster, messageAt: () => 1 }));
});

it("RC-A: a restore in place of a backup made before a Forget keeps the Forget (note, owed Flux forget, preview)", async () => {
  const f = await backupThenForget();
  await restoreInstallation(DATA_DIR, f.archive, f.sha);
  expectKept(DATA_DIR, LINES[0], f.sources.get(LINES[0].id)!);
});

it("RC-A-LATE: a line said, captured to Flux and forgotten after the backup: its owed Flux forget and the receipt it forgets come along", async () => {
  const f = await backupThenForget();
  database();
  const late = { thread: "thread-rc-late", id: "m-rc-late", word: "tinderwick" } as const;
  appendMessage(late.thread, { id: late.id, at: 2, role: "user", kind: "text", text: `Fixture owner line: the ${late.word} code is on the shelf.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  noteFluxCaptureAccepted(database(), { threadId: late.thread, botId: "bot-fixture", keyFp: KEY, space: SPACE, tag: `tag-${late.id}`, sourceId: `flux-src-${late.id}`, messageId: late.id });
  await forget(work.sourceId);
  await closeAll();
  await restoreInstallation(DATA_DIR, f.archive, f.sha);
  // the backup never saw the line, but Flux holds its capture: the forget by id is still owed, with the receipt naming what to forget
  const found = holds(DATA_DIR, late as unknown as Line, work.sourceId);
  expect({ flux: found.flux, receipt: found.receipt, line: found.line }, JSON.stringify(found)).toEqual({ flux: "owed", receipt: true, line: false });
});

it("RC-B: a restore into a separate folder (B; C after decryption) keeps the original's Forget before selection", async () => {
  const f = await backupThenForget();
  const original = join(f.root, "original");
  renameSync(DATA_DIR, original);
  await restoreInstallation(DATA_DIR, f.archive, f.sha, { requireNew: true });
  restoreModule.mergeOriginalMemoryDeletions(original, DATA_DIR);
  expectKept(DATA_DIR, LINES[0], f.sources.get(LINES[0].id)!);
});

it("RC-E: the Undo of a restore in place keeps a Forget made in the restored copy", async () => {
  const f = await backupThenForget();
  await restoreInstallation(DATA_DIR, f.archive, f.sha);
  approve(DATA_DIR);
  database();
  await forget(f.sources.get(LINES[1].id)!);
  await closeAll();
  expectKept(DATA_DIR, LINES[1], f.sources.get(LINES[1].id)!, "the Forget in the restored copy");
  rollbackInstallationRestore(DATA_DIR);
  expectKept(DATA_DIR, LINES[1], f.sources.get(LINES[1].id)!);
  expectKept(DATA_DIR, LINES[0], f.sources.get(LINES[0].id)!, "the original's own Forget");
});

it("RC-E2: the Undo of a separate restore keeps a Forget made in the selected copy", async () => {
  const f = await backupThenForget();
  const original = join(f.root, "original");
  renameSync(DATA_DIR, original);
  await restoreInstallation(DATA_DIR, f.archive, f.sha, { requireNew: true });
  restoreModule.mergeOriginalMemoryDeletions(original, DATA_DIR);
  approve(DATA_DIR);
  database();
  await forget(f.sources.get(LINES[1].id)!);
  await closeAll();
  await carryUndoneSelection(DATA_DIR, original);
  expectKept(original, LINES[1], f.sources.get(LINES[1].id)!);
});

/** The restore (or its Undo) in a child process that dies at `phase`: after the carry is written, before (or during) the swap. */
function crash(operation: "restore" | "rollback", f: { root: string; archive: string; sha: string }, phase: string) {
  const module = new URL("../installation-restore.ts", import.meta.url).href;
  const source = `import { restoreInstallation, rollbackInstallationRestore } from ${JSON.stringify(module)};
    const checkpoint = phase => { if (phase === ${JSON.stringify(phase)}) process.exit(42); };
    ${operation === "restore" ? `await restoreInstallation(${JSON.stringify(DATA_DIR)}, ${JSON.stringify(f.archive)}, ${JSON.stringify(f.sha)}, { checkpoint });` : `rollbackInstallationRestore(${JSON.stringify(DATA_DIR)}, { checkpoint });`}`;
  const home = join(f.root, `home-${operation}-${phase}`); mkdirSync(home, { recursive: true });
  let failure: { status?: number; stderr?: unknown } | undefined;
  try { execFileSync(process.execPath, ["--input-type=module", "-e", source], { windowsHide: true, timeout: 60_000, stdio: "pipe", env: { PATH: dirname(process.execPath), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: DATA_DIR, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } }); }
  catch (error) { failure = error as typeof failure; }
  expect(failure?.status, String(failure?.stderr)).toBe(42);
}

for (const phase of ["prepared", "original-moved", "candidate-renamed"]) it(`RC-CRASH-A ${phase}: a crash after the carry is written and before the swap finishes; after the restart the Forget holds`, async () => {
  const f = await backupThenForget();
  crash("restore", f, phase);
  // the restart: an interrupted restore blocks startup until it is rolled back (installation-restore.ts journal)
  rollbackInstallationRestore(DATA_DIR);
  expectKept(DATA_DIR, LINES[0], f.sources.get(LINES[0].id)!, "after the restart");
  // and the same backup restored again afterwards still keeps it
  await restoreInstallation(DATA_DIR, f.archive, f.sha);
  expectKept(DATA_DIR, LINES[0], f.sources.get(LINES[0].id)!, "restored again");
});

for (const phase of ["rollback-started", "candidate-retained"]) it(`RC-CRASH-E ${phase}: an Undo that dies after its carry; after the restart the Forget made in the copy holds`, async () => {
  const f = await backupThenForget();
  await restoreInstallation(DATA_DIR, f.archive, f.sha);
  approve(DATA_DIR);
  database();
  await forget(f.sources.get(LINES[1].id)!);
  await closeAll();
  crash("rollback", f, phase);
  // the restart finishes the Undo from its journal (a startup barrier)
  rollbackInstallationRestore(DATA_DIR);
  expectKept(DATA_DIR, LINES[1], f.sources.get(LINES[1].id)!);
});
