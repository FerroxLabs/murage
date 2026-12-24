// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Boot tolerance, write authority: the routine manager's first-run commit baseline is a create-when-missing file write. A read-only start does not
// make it: the manager still loads, holds the baseline in memory, names the step, and the next normal start writes the file.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { enterReadOnly, isReadOnly, skippedAtStart, startMode } from "./read-only-start.ts";
import { RoutineManager } from "./routines.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const normalDir = join(DATA_DIR, "baseline-normal");
const heldDir = join(DATA_DIR, "baseline-held");
const manager = (dir: string, Manager = RoutineManager) => new Manager({ file: join(dir, "routines.json"), now: () => 1, botState: () => "ready",
  createTask: () => ({ threadId: "thread" }), startTurn: async () => {} });

beforeAll(() => {
  removeTempDirSync(DATA_DIR); mkdirSync(normalDir, { recursive: true }); mkdirSync(heldDir, { recursive: true });
  expect(startMode(DATA_DIR)).toBe("normal");
});
afterAll(() => { removeTempDirSync(normalDir); removeTempDirSync(heldDir); });

it("control: a normal start writes the missing baseline file", () => {
  expect(manager(normalDir).listRoutines()).toEqual([]);
  expect(Number.isSafeInteger(JSON.parse(readFileSync(join(normalDir, "routines.json"), "utf8")).runsCommit)).toBe(true);
  expect(skippedAtStart).toEqual([]);
});

it("W9 a read-only start loads the routine manager without writing the missing baseline file, and names the step", () => {
  enterReadOnly("baseline-test");
  expect(isReadOnly()).toBe(true);
  const listing = readdirSync(heldDir);
  let loaded: RoutineManager | undefined;
  expect(() => { loaded = manager(heldDir); }).not.toThrow();
  expect(loaded!.listRoutines()).toEqual([]);
  expect(existsSync(join(heldDir, "routines.json"))).toBe(false);
  expect(readdirSync(heldDir)).toEqual(listing);                    // no temp file either
  expect(skippedAtStart).toEqual(["routines.commitBaseline", "routines.restartRecovery"]);
});

it("a read-only start loads an existing legacy projection without pinning it", async () => {
  const file = join(heldDir, "routines.json");
  const original = JSON.stringify({ version: 1, routines: [{
    id: "legacy", name: "Archive check", prompt: "Read the archive", botId: "bot", enabled: false,
    schedule: { type: "interval", everyMinutes: 5, anchorAt: 1 },
  }] });
  writeFileSync(file, original);
  enterReadOnly("legacy-baseline-test");
  const skipped = skippedAtStart.length;
  let loaded: RoutineManager | undefined;
  expect(() => { loaded = manager(heldDir); }).not.toThrow();
  expect(loaded!.listRoutines()).toMatchObject([{ id: "legacy", permissionMode: "ask" }]);
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(readdirSync(heldDir)).toEqual(["routines.json"]);
  expect(skippedAtStart.slice(skipped)).toEqual(["routines.restartRecovery"]);

  // Read-only mode lasts for the process, so start with fresh modules over the same files.
  vi.resetModules();
  const fresh = await import("./routines.ts");
  expect(manager(heldDir, fresh.RoutineManager).listRoutines()).toMatchObject([{ id: "legacy", permissionMode: "ask" }]);
  expect(JSON.parse(readFileSync(file, "utf8")).runsCommit).toBe(1);
  expect(readFileSync(fresh.routinesPrePinFile(file), "utf8")).toBe(original);
});
