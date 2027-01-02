// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-routinesrebase W4/W5 (DESIGN-ROUTINESREBASE-1026): after a data-folder move a read-only start writes nothing and still shows the
// attachments at their new folder (corrected in memory). The next normal start (a fresh load of the server modules, as a new process) stores them.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const NOW = 1_800_000_000_000;
const previous = join(DATA_DIR, "previous"), leaf = "brief.pdf";
const oldPath = join(previous, "attachments", leaf), newPath = join(DATA_DIR, "attachments", leaf);
const root = join(DATA_DIR, "rebase-read-only"), file = join(root, "routines.json");
afterAll(() => removeTempDirSync(root));
const options = { file, now: () => NOW, dispatchOpen: () => false, botState: () => "busy" as const, createTask: () => null, startTurn: async () => {}, emit: () => {} };
/** A fresh module graph is a new process: its own read-only flag and its own data roots. */
async function boot() {
  vi.resetModules();
  const [{ RoutineManager }, roots, readOnly, journal] = await Promise.all([import("./routines.ts"), import("./data-roots.ts"), import("./read-only-start.ts"), import("./routine-runs-journal.ts")]);
  roots.bootDataRoots();
  return { RoutineManager, readOnly, journal };
}
const listing = (dir: string) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const hashes = (runs: string) => [file, ...listing(runs).map(name => join(runs, name))].map(path => createHash("sha256").update(readFileSync(path)).digest("hex"));

it("W4 a read-only start after a folder move opens, shows the new path and writes nothing; W5 the next normal start stores it", async () => {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, ".murage-root.json"), JSON.stringify({ schema: 1, root: previous, previous: [] }));
  removeTempDirSync(root); mkdirSync(root, { recursive: true });
  const seed = await boot();
  const m = new seed.RoutineManager(options);
  const created = m.create({ name: "Brief", prompt: "Fixture only", botId: "bot", enabled: false, schedule: { type: "interval" as const, everyMinutes: 5, anchorAt: NOW } });
  m.stop();
  const doc = JSON.parse(readFileSync(file, "utf8"));
  doc.routines[0].attachments = [{ id: "a", name: "Brief", kind: "file", path: oldPath, size: 10 }];
  writeFileSync(file, JSON.stringify(doc, null, 2));
  const runs = seed.journal.routineRunsDir(root);

  const held = await boot();
  held.readOnly.enterReadOnly("rebase-read-only-fixture");
  const before = hashes(runs);
  let opened: InstanceType<typeof held.RoutineManager> | undefined, caught: unknown;
  try { opened = new held.RoutineManager(options); } catch (error) { caught = error; }
  expect(caught, "a read-only start opens after a folder move").toBeUndefined();
  expect(opened!.listRoutines().find(routine => routine.id === created.id)?.attachments?.[0]?.path, "attachments open from the new folder").toBe(newPath);
  opened!.stop();
  expect(hashes(runs), "a read-only start writes nothing").toEqual(before);

  const normal = await boot();
  expect(normal.readOnly.isReadOnly()).toBe(false);
  const next = new normal.RoutineManager(options);
  expect(next.listRoutines().find(routine => routine.id === created.id)?.attachments?.[0]?.path).toBe(newPath);
  next.stop();
  const stored = readFileSync(file, "utf8");
  expect(stored, "the next normal start stores the new path").toContain(JSON.stringify(newPath));
  expect(stored, "the previous path is gone").not.toContain(JSON.stringify(oldPath));
});
