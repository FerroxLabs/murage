// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-smallux A52 (OP-ROUTINES H1, DESIGN-1019-OP-ROUTINES-C-r2.md:92): an unreadable routine journal fails closed. A routine that lives only
// in that journal must not silently vanish at startup, be lost by the next save, or be dropped by the downgrade fold. A vanished file (ENOENT) is empty.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { RoutineManager, type RoutineRequestCommit } from "./routines.ts";
import { PersistedStateRecoveryError } from "./persisted-state.ts";
import { foldRoutineStateForDowngrade, routineRunsDir } from "./routine-runs-journal.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { DATA_DIR } from "./config.ts";
import { bootDataRoots } from "./data-roots.ts";
const roots: string[] = [], managers: InstanceType<typeof RoutineManager>[] = [];
afterEach(() => { managers.splice(0).forEach(m => m.stop()); roots.splice(0).forEach(root => removeTempDirSync(root)); });
const NOW = 1_800_000_000_000;
const input = (name: string) => ({ name, prompt: "Fixture only", botId: "bot", enabled: false, schedule: { type: "interval" as const, everyMinutes: 5, anchorAt: NOW } });
const commit: RoutineRequestCommit = { requestId: "proposal", messageId: "card", botId: "bot", threadId: "thread", action: "create", fingerprintVersion: 1, fingerprint: "a".repeat(64) };
function fixture(parent = tmpdir()) {
  const root = mkdtempSync(join(parent, "murage-journal-fault-")); roots.push(root);
  const options = { file: join(root, "routines.json"), now: () => NOW, dispatchOpen: () => false, botState: () => "busy" as const, createTask: () => null, startTurn: async () => {}, emit: () => {} };
  const open = () => { const m = new RoutineManager(options); managers.push(m); return m; };
  const m = open(), other = m.create(input("Other"));
  m.beginRoutineRequest(commit, { routineId: undefined, before: { absent: true } });
  const proposed = m.create(input("Proposed"), commit as never);
  m.stop();
  // Precondition: the proposed routine is journal-only, so an unreadable journal is the only place it lives.
  expect(readFileSync(options.file, "utf8")).not.toContain(proposed.id);
  return { root, file: options.file, open, other, proposed };
}
// Fault seam (natural EISDIR, works as root): the routine's own journal file is moved aside and a directory takes its name, so listing
// still returns it and reading it fails. Lifting the fault puts the same bytes back.
function breakJournals(root: string): () => void {
  const dir = routineRunsDir(root), names = readdirSync(dir).filter(name => name.endsWith(".jsonl"));
  for (const name of names) { renameSync(join(dir, name), join(dir, `${name}.aside`)); mkdirSync(join(dir, name)); }
  return () => { for (const name of names) { rmdirSync(join(dir, name)); renameSync(join(dir, `${name}.aside`), join(dir, name)); } };
}
const hashes = (root: string) => [join(root, "routines.json"), ...readdirSync(routineRunsDir(root)).map(name => join(routineRunsDir(root), name))]
  .map(path => createHash("sha256").update(readFileSync(path)).digest("hex"));
function attempt<T>(run: () => T): { value?: T; caught?: unknown } { try { return { value: run() }; } catch (caught) { return { caught }; } }

it("A52 W1 startup with the routine's journal unreadable holds instead of opening without the routine", () => {
  const f = fixture();
  breakJournals(f.root);
  const opened = attempt(f.open);
  expect(opened.caught, "startup must hold, not open with the routine missing").toBeInstanceOf(PersistedStateRecoveryError);
  expect(String((opened.caught as Error).cause)).toContain("EISDIR");
});
it("A52 W2 a failed open changes nothing on disk and the routine survives a later save", () => {
  const f = fixture(), before = hashes(f.root), lift = breakJournals(f.root);
  const opened = attempt(f.open);
  // Base opens here; an owner edit of another routine then saves a state that no longer has the proposed routine.
  if (opened.value) { opened.value.update(f.other.id, { name: "Edited" }); opened.value.stop(); }
  lift();
  expect(hashes(f.root), "a failed open must not rewrite routines.json or any journal").toEqual(before);
  const reopened = f.open();
  expect(reopened.listRoutines().map(routine => routine.id)).toContain(f.proposed.id);
  // Replaying the proposal's requestId returns the stored receipt and creates no duplicate.
  expect(reopened.routineRequestReceipt(commit.requestId)?.resultId).toBe(f.proposed.id);
  expect(reopened.create(input("Proposed"), commit as never).id).toBe(f.proposed.id);
  expect(reopened.listRoutines().filter(routine => routine.name === "Proposed")).toHaveLength(1);
});
it("A52 W4 downgrade fold with an unreadable journal throws and keeps routines.json byte-identical", () => {
  const f = fixture(), before = readFileSync(f.file), lift = breakJournals(f.root);
  const folded = attempt(() => foldRoutineStateForDowngrade(f.file));
  lift();
  expect(readFileSync(f.file), "routines.json must keep its stateGeneration until every journal is read").toEqual(before);
  expect(folded.caught).toBeTruthy();
  foldRoutineStateForDowngrade(f.file);
  expect(readFileSync(f.file, "utf8")).toContain(f.proposed.id);
});
it("A52 W5 an absent journal folder (ENOENT) is empty: startup succeeds", () => {
  const f = fixture();
  removeTempDirSync(routineRunsDir(f.root));
  const opened = attempt(f.open);
  expect(opened.caught, "an absent journal folder is empty, never a hold").toBeUndefined();
  expect(opened.value!.listRoutines().map(routine => routine.id)).toContain(f.other.id);
});
it("A52 W2b a later unreadable journal fails startup before an earlier journal's uncommitted line is rewritten", () => {
  const f = fixture(), dir = routineRunsDir(f.root), [first] = readdirSync(dir).filter(name => name.endsWith(".jsonl")).sort();
  appendFileSync(join(dir, first!), JSON.stringify({ id: "uncommitted-run", routineId: f.other.id, status: "done", $c: Number.MAX_SAFE_INTEGER - 1 }) + "\n");
  const before = hashes(f.root);
  mkdirSync(join(dir, "zzzz-unreadable.jsonl"));
  const opened = attempt(f.open);
  rmdirSync(join(dir, "zzzz-unreadable.jsonl"));
  expect(hashes(f.root), "no journal may change before every journal has been read").toEqual(before);
  expect(opened.caught).toBeInstanceOf(PersistedStateRecoveryError);
});
it("A52 W2c a later journal whose tag range is exhausted fails startup before an earlier journal is rewritten", () => {
  const f = fixture(), dir = routineRunsDir(f.root), [first] = readdirSync(dir).filter(name => name.endsWith(".jsonl")).sort();
  appendFileSync(join(dir, first!), JSON.stringify({ id: "uncommitted-run", routineId: f.other.id, status: "done", $c: Number.MAX_SAFE_INTEGER - 1 }) + "\n");
  writeFileSync(join(dir, "zzzz-exhausted.jsonl"), JSON.stringify({ id: "late-run", routineId: f.other.id, status: "done", $c: Number.MAX_SAFE_INTEGER }) + "\n");
  const before = hashes(f.root);
  const opened = attempt(f.open);
  expect(hashes(f.root), "no journal may change before every journal has been parsed").toEqual(before);
  expect(opened.caught).toBeInstanceOf(PersistedStateRecoveryError);
});
it("A52 W3 a proposal deletion that lives only in an unreadable journal holds startup instead of bringing the routine back", () => {
  const f = fixture(), m = f.open(), doomed = m.create(input("Doomed"));
  const remove = { ...commit, requestId: "delete-proposal", action: "delete" as const };
  m.beginRoutineRequest(remove, { routineId: doomed.id, before: null });
  m.remove(doomed.id, remove as never);
  m.stop();
  // Precondition: routines.json still lists the routine, so the deletion lives only in the journal.
  expect(readFileSync(f.file, "utf8")).toContain(doomed.id);
  breakJournals(f.root);
  const opened = attempt(f.open);
  expect(opened.caught, "the deleted routine must not come back and be scheduled").toBeInstanceOf(PersistedStateRecoveryError);
});
it("A52 W4b downgrade fold whose journal folder cannot be listed throws and keeps routines.json byte-identical", () => {
  const f = fixture(), before = readFileSync(f.file), dir = routineRunsDir(f.root);
  // Fault seam (natural ENOTDIR): a file takes the folder's name, so listing fails with an error other than ENOENT.
  renameSync(dir, `${dir}.aside`); writeFileSync(dir, "");
  const folded = attempt(() => foldRoutineStateForDowngrade(f.file));
  unlinkSync(dir); renameSync(`${dir}.aside`, dir);
  expect(readFileSync(f.file), "routines.json must keep its stateGeneration until the journal folder is listed").toEqual(before);
  expect(String(folded.caught)).toContain("ENOTDIR");
});
it("A52 W5b one listed journal that vanishes before it is read is empty: startup succeeds with every other routine", () => {
  const f = fixture(), dir = routineRunsDir(f.root);
  // A dangling link is listed, and reading it fails with ENOENT, exactly like a file removed between listing and reading.
  symlinkSync(join(f.root, "gone.jsonl"), join(dir, "zzzz-vanished.jsonl"));
  const opened = attempt(f.open);
  expect(opened.caught, "a journal that vanished after listing is empty, never a hold").toBeUndefined();
  expect(opened.value!.listRoutines().map(routine => routine.id)).toEqual(expect.arrayContaining([f.other.id, f.proposed.id]));
});
// A moved data folder (same seam as attachment-paths.test.ts): the previous root is recorded, so startup rebases the attachment path it finds.
const previous = join(DATA_DIR, "previous"), leaf = "12345678-1234-1234-1234-123456789abc.png";
function movedFixture(edit: (doc: Record<string, any>) => void = () => {}) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, ".murage-root.json"), JSON.stringify({ schema: 1, root: previous, previous: [] }));
  bootDataRoots();
  const f = fixture(DATA_DIR), doc = JSON.parse(readFileSync(f.file, "utf8"));
  doc.routines.find((routine: { id: string }) => routine.id === f.other.id).attachments = [{ id: "fixture-attachment", name: leaf, kind: "image", path: join(previous, "attachments", leaf), size: 1 }];
  edit(doc);
  writeFileSync(f.file, JSON.stringify(doc, null, 2));
  return f;
}
it("A52 W2d a held startup does not rebase attachment paths in routines.json before every journal is read", () => {
  const f = movedFixture();
  const before = hashes(f.root), lift = breakJournals(f.root);
  const opened = attempt(f.open);
  lift();
  expect(hashes(f.root), "a held startup must not rewrite routines.json").toEqual(before);
  expect(opened.caught).toBeInstanceOf(PersistedStateRecoveryError);
  const savedPath = () => {
    const { routines } = JSON.parse(readFileSync(f.file, "utf8")) as { routines: Array<{ id: string; attachments?: Array<{ path: string }> }> };
    return routines.find(routine => routine.id === f.other.id)?.attachments?.[0]?.path;
  };
  expect(savedPath()).toBe(join(previous, "attachments", leaf));
  f.open();
  expect(savedPath()).toBe(join(DATA_DIR, "attachments", leaf));
});
it("A52 W2e an exhausted routines.json commit holds startup before the attachment rebase rewrites routines.json", () => {
  const f = movedFixture(doc => { doc.runsCommit = Number.MAX_SAFE_INTEGER; }), before = hashes(f.root);
  const opened = attempt(f.open);
  expect(hashes(f.root), "a held startup must not rewrite routines.json").toEqual(before);
  expect(opened.caught).toBeInstanceOf(PersistedStateRecoveryError);
});
it("A52 W2f an exhausted routines.json commit holds startup before a journal's discarded line is rewritten", () => {
  const f = fixture(), dir = routineRunsDir(f.root), [first] = readdirSync(dir).filter(name => name.endsWith(".jsonl")).sort();
  appendFileSync(join(dir, first!), JSON.stringify({ id: "odd-tag-run", routineId: f.other.id, status: "done", $c: 1.5 }) + "\n");
  const doc = JSON.parse(readFileSync(f.file, "utf8")); doc.runsCommit = Number.MAX_SAFE_INTEGER; writeFileSync(f.file, JSON.stringify(doc, null, 2));
  const before = hashes(f.root);
  const opened = attempt(f.open);
  expect(hashes(f.root), "no journal may change before the commit range is checked").toEqual(before);
  expect(opened.caught).toBeInstanceOf(PersistedStateRecoveryError);
});
