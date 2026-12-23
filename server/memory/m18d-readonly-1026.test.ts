// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// M18d C4 (DESIGN-M18d v5.2 T6c, Sean D1 :33222): a read-only start never settles an older build's revokes (database.ts), so while one is owed it
// sets memory aside for the run and writes nothing. Each start is a fresh load of the server modules (vi.resetModules), as a new process would be.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

type Database = typeof import("../database.ts");
/** Every data file with the hash of its bytes (the -shm index and an empty -wal a reader opens are not data). */
const bytes = (dir = DATA_DIR): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? bytes(join(dir, entry.name))
  : entry.isFile() && !entry.name.endsWith("-shm") && entry.name !== "memory-rescue.json" && !(entry.name.endsWith("-wal") && statSync(join(dir, entry.name)).size === 0) ? [`${join(dir, entry.name).slice(DATA_DIR.length)} ${createHash("sha256").update(readFileSync(join(dir, entry.name))).digest("hex")}`] : []);
async function start(): Promise<Database> { vi.resetModules(); return await import("../database.ts"); }
const stop = async (db: Database) => {
  const [{ stopDataWriters }, { stopWalMaintenance }] = await Promise.all([import("../data-writers.ts"), import("../wal-maintenance.ts")]);
  expect(await stopDataWriters({ closeDatabase: db.closeDatabase, stopEngineHistory: async () => true, stopWalMaintenance })).toBe(true);
};
/** A file as an older build left it, or one with nothing owed: `owed` adds a seeding bulk (not a fold) that still holds walk nodes. */
async function file(owed: boolean): Promise<void> {
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  const first = await start();
  if (owed) {
    const { openBulkRevoke } = await import("./revoke-commit.ts");
    first.transaction(tx => { const R = openBulkRevoke(tx, "upgrade-seed", false); tx.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,0,?)").run(R, JSON.stringify({ kind: "record", id: "r-gone", version: 1 })); });
  }
  first.database().exec("PRAGMA wal_checkpoint(TRUNCATE)");
  await stop(first);
}
beforeEach(() => { vi.restoreAllMocks(); });

it.each([[true, "MEMORY_UNREADABLE_AT_OPEN"], [false, null]] as const)("M18d C4: a read-only start with older revokes owed=%s sets memory aside (%s) and writes nothing", { timeout: 60_000 }, async (owed, hold) => {
  await file(owed);
  const before = bytes();
  const readOnly = await start();
  const { enterReadOnly } = await import("../read-only-start.ts");
  enterReadOnly("m18d-c4");
  readOnly.database();
  expect(readOnly.memoryHoldCode()).toBe(hold);
  expect((await import("./repository.ts")).memoryState().mode).toBe(owed ? "paused" : "active");
  await stop(readOnly);
  expect(bytes()).toEqual(before);
});
