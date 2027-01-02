// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-routinesrebase (DESIGN-ROUTINESREBASE-1026, ASTRA C2 server/routines.ts:1889): startup never writes routines.json just to move attachment
// paths. After a data-folder move the paths are corrected in the loaded copy and the normal end-of-start save stores them, so a held start leaves
// routines.json exactly as it was ("The original file has not been replaced", persisted-state.ts) and a normal start writes the file once.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const writes = vi.hoisted(() => [] as string[]);
vi.mock("./atomic.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./atomic.ts")>();
  // Counting seam only: every atomic write still happens, its target path is recorded.
  return { ...actual, writeFileAtomic: (path: string, ...rest: unknown[]) => { writes.push(resolve(path)); return (actual.writeFileAtomic as (...a: unknown[]) => void)(path, ...rest); } };
});
import { RoutineManager } from "./routines.ts";
import { PersistedStateRecoveryError } from "./persisted-state.ts";
import { routineRunsDir } from "./routine-runs-journal.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { DATA_DIR } from "./config.ts";
import { bootDataRoots } from "./data-roots.ts";

const roots: string[] = [], managers: InstanceType<typeof RoutineManager>[] = [];
afterEach(() => { managers.splice(0).forEach(m => m.stop()); roots.splice(0).forEach(root => removeTempDirSync(root)); });
const NOW = 1_800_000_000_000;
const previous = join(DATA_DIR, "previous");
const oldPath = (leaf: string) => join(previous, "attachments", leaf), newPath = (leaf: string) => join(DATA_DIR, "attachments", leaf);
const leafOf = (i: number) => `brief-${i}.pdf`;
const input = (name: string) => ({ name, prompt: `Fixture only ${oldPath(leafOf(0))}`, botId: "bot", enabled: false, schedule: { type: "interval" as const, everyMinutes: 5, anchorAt: NOW } });

/** A real data folder whose recorded previous root is `previous`; `count` routines, the even ones carrying an old-root attachment. */
function movedFixture(count = 1, edit: (doc: Record<string, any>) => void = () => {}) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, ".murage-root.json"), JSON.stringify({ schema: 1, root: previous, previous: [] }));
  bootDataRoots();
  const root = mkdtempSync(join(DATA_DIR, "murage-rebase-hold-")); roots.push(root);
  const options = { file: join(root, "routines.json"), now: () => NOW, dispatchOpen: () => false, botState: () => "busy" as const, createTask: () => null, startTurn: async () => {}, emit: () => {} };
  const open = () => { const m = new RoutineManager(options); managers.push(m); return m; };
  const m = open(); m.create(input("Seed")); m.stop();
  const doc = JSON.parse(readFileSync(options.file, "utf8")), seed = doc.routines[0];
  doc.routines = Array.from({ length: count }, (_, i) => ({ ...seed, id: i === 0 ? seed.id : randomUUID(), name: `Routine ${i}`,
    ...(i % 2 === 0 ? { attachments: [{ id: `a${i}`, name: "Brief", kind: "file", path: oldPath(leafOf(i)), size: 10 }] } : {}) }));
  doc.extra = { note: oldPath(leafOf(0)) };
  edit(doc);
  writeFileSync(options.file, JSON.stringify(doc, null, 2));
  return { root, file: options.file, open, ids: doc.routines.filter(Boolean).map((r: { id: string }) => r.id) as string[] };
}
const listing = (dir: string) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const hashes = (root: string) => [join(root, "routines.json"), ...listing(routineRunsDir(root)).map(name => join(routineRunsDir(root), name))]
  .map(path => `${path}:${readdirSafe(path)}`);
const readdirSafe = (path: string) => { try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return "dir"; } };
function attempt<T>(run: () => T): { value?: T; caught?: unknown } { try { return { value: run() }; } catch (caught) { return { caught }; } }
/** A directory where the journal's own temp file would be: listing finds it, the temp cleanup cannot unlink it, so the start holds there. */
const compactDir = (root: string) => { const dir = join(routineRunsDir(root), "x.jsonl.compact"); mkdirSync(dir, { recursive: true }); return () => rmdirSync(dir); };

it("W1 a start held at the journal temp cleanup leaves routines.json and every journal byte-identical", () => {
  const f = movedFixture(), lift = compactDir(f.root), before = hashes(f.root);
  const opened = attempt(f.open);
  expect(opened.caught, "startup must hold at the unremovable temp").toBeInstanceOf(PersistedStateRecoveryError);
  expect(hashes(f.root), "a held start must not rewrite routines.json for attachment paths").toEqual(before);
  lift();
});

it("W2 a start held at the routine shape check (a null routine entry) leaves routines.json byte-identical", () => {
  const f = movedFixture(1, doc => { doc.routines.push(null); }), before = hashes(f.root);
  const opened = attempt(f.open);
  expect(opened.caught, "a null routine entry holds the start").toBeInstanceOf(PersistedStateRecoveryError);
  expect(hashes(f.root), "a held start must not rewrite routines.json for attachment paths").toEqual(before);
});

it("W3 a legacy file (no runsCommit) held at the shape check keeps the old-root path: the baseline pin never carries the moved paths", () => {
  const f = movedFixture(1, doc => { delete doc.runsCommit; delete doc.stateGeneration; doc.routines.push(null); });
  const opened = attempt(f.open);
  expect(opened.caught, "a null routine entry holds the start").toBeInstanceOf(PersistedStateRecoveryError);
  const stored = JSON.parse(readFileSync(f.file, "utf8"));
  const routine = stored.routines.find((row: { id: string } | null) => row?.id === f.ids[0]);
  expect(routine?.attachments[0].path, "the stored path stays what the person had").toBe(oldPath(leafOf(0)));
});

it("W5 after the W1 fault is removed, one normal start shows and stores the new path; prompt and unknown fields untouched", () => {
  const f = movedFixture(), lift = compactDir(f.root);
  expect(attempt(f.open).caught).toBeInstanceOf(PersistedStateRecoveryError);
  lift();
  const m = f.open();
  const listed = m.listRoutines().find(routine => routine.id === f.ids[0])!;
  expect(listed.attachments?.[0]?.path, "attachments open from the new folder").toBe(newPath(leafOf(0)));
  expect(listed.prompt).toBe(`Fixture only ${oldPath(leafOf(0))}`);
  const stored = JSON.parse(readFileSync(f.file, "utf8"));
  expect(stored.routines.find((routine: { id: string }) => routine.id === f.ids[0]).attachments[0].path, "the same start stores the new path").toBe(newPath(leafOf(0)));
  expect(stored.extra).toEqual({ note: oldPath(leafOf(0)) });
});

it.each([10, 1000])("W6 N=%i: one normal start stores every moved path with exactly one routines.json write", (n) => {
  const f = movedFixture(n);
  writes.length = 0;
  const m = f.open();
  const routineWrites = writes.filter(path => path === resolve(f.file)).length;
  const listed = new Map(m.listRoutines().map(routine => [routine.id, routine]));
  const stored = new Map((JSON.parse(readFileSync(f.file, "utf8")).routines as Array<{ id: string; attachments?: Array<{ path: string }> }>).map(routine => [routine.id, routine]));
  const moved = f.ids.filter((_, i) => i % 2 === 0);
  expect(moved.length).toBe(n / 2);
  expect(moved.filter(id => stored.get(id)?.attachments?.[0]?.path?.startsWith(join(DATA_DIR, "attachments"))).length, "every moved path stored new after the one start").toBe(n / 2);
  expect(moved.filter(id => listed.get(id)?.attachments?.[0]?.path?.startsWith(join(DATA_DIR, "attachments"))).length).toBe(n / 2);
  expect(routineWrites, "exactly one routines.json write in the start").toBe(1);
});

// M-REFUSAL rows (DESIGN :73): a record with one attachment outside the recorded attachments folder is refused whole, so its eligible sibling stays too.
const refusedPair = (i: number) => [{ id: "r", name: "Other", kind: "file", path: join(previous, "other", "elsewhere.pdf"), size: 10 }, { id: `a${i}`, name: "Brief", kind: "file", path: oldPath(leafOf(i)), size: 10 }];
it("W7 a refused routine record keeps every attachment, the eligible sibling included, through a normal start and its save", () => {
  const f = movedFixture(1, doc => { doc.routines[0].attachments = refusedPair(0); });
  const m = f.open();
  expect(m.listRoutines()[0]!.attachments, "a refused record is shown unchanged").toEqual(refusedPair(0));
  expect(JSON.parse(readFileSync(f.file, "utf8")).routines[0].attachments, "a refused record is stored unchanged").toEqual(refusedPair(0));
});
it("W8 a refused calendar call keeps calendar-calls.json byte-identical, the eligible sibling included", async () => {
  const f = movedFixture(), file = join(f.root, "calendar-calls.json");
  const { CalendarCallManager } = await import("./calendar-calls.ts");
  new CalendarCallManager({ file, botExists: () => true }).create({ name: "Refused", description: "Fixture only", botIds: ["bot"], durationMinutes: 30, schedule: { type: "once", at: Date.now() + 60000 }, attachments: refusedPair(0) as never });
  const before = readFileSync(file, "utf8");
  new CalendarCallManager({ file, botExists: () => true });
  expect(readFileSync(file, "utf8"), "a refused call is never rewritten").toBe(before);
});
