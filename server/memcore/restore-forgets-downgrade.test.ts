// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MC63 n2 (rv-memcorerestore1-n1-opus item 1): the downgrade (installation-memory-downgrade.ts) drops forgotten_core_ids, the messages.db table
// where a restore or an Undo keeps a core forget's ids while the folder has no core file (memcore/restore-forgets.ts). Before it drops it,
// the ids go where the older build keeps them and this build reads them back: tombstones in messages.db (memory/forgotten-phrases.ts
// CORE_ID_TOMBSTONE), and the core file's forgotten_ids when there is one; with neither, the downgrade refuses with nothing changed.
// Owners: this witness, the downgrade's keep step and the reads = cl-memcorerestore1 (MC63); the rest of the downgrade = its own owners.
// DG-CHAIN (the reviewer's chain): Settings note N forgotten in the live core, backup B0 (no core file) restored, the core left off, the
//   step back to the older build (--to 13), the current build installed again, the core turned on (bring-over), backup B1 (its core holds N)
//   restored: N stays gone, and the new core keeps N's id. c96eff3ca4 RED (the id was dropped with the table: N came back). Mutants KEEP-OFF
//   (no tombstones written) RED here; BRINGOVER-TOMB-OFF (the bring-over does not read them) RED at "kept".
// DG-CHAIN-UNSTARTED: the same chain with the core never turned on after the reinstall: only the tombstone read of the carry holds N.
//   c96eff3ca4 RED. Mutant TOMB-READ-OFF (restore-forgets.ts readForgets skips them): RED here.
// DG-CORE: a folder that has a core file when the downgrade runs (a direct call; the command steps back to 1.0.24 first): its forgotten_ids
//   gets the ids too. c96eff3ca4 RED. Mutant CORE-KEEP-OFF: RED here.
// DG-REFUSE: ids, no core file and no tombstone table to keep them in: refused with the plain sentence, forgotten_core_ids still holds the id.
//   c96eff3ca4 RED (another refusal, or none). Mutant REFUSE-OFF: RED here.
// SB-CHAIN (found by this lane, same rule; memcore/step-back.ts): N forgotten in the live core, the step back to 1.0.24 (memory-downgrade
//   --to 14: the core file and its forgotten_ids are removed), the next upgrade (bring-over), backup B1 restored: N stays gone. c96eff3ca4
//   RED (N came back). Mutant SB-KEEP-OFF (the step back keeps no tombstones): RED here.
// SB-REFUSE: the core forgot ids and the folder has no messages.db to keep them in: the step back stops, the core file is still there.
//   c96eff3ca4 RED (the file was removed). Mutant SB-KEEP-OFF: RED here.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { downgradeInstallationMemorySchema } from "../installation-memory-downgrade.ts";
import { initializeForgetTables } from "../memory/forgotten-phrases.ts";
import { migrateMemorySchema } from "../memory/schema.ts";
import { initializeMessageTables } from "../message-tables.ts";
import { setMemoryMode } from "../memory/repository.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import * as walMaintenance from "../wal-maintenance.ts";
import { MemoryIndex } from "./index.ts";
import { bringOverLegacyV14 } from "./legacy-v14.ts";
import { saveNote } from "./note-store.ts";
import { carryCoreForgets } from "./restore-forgets.ts";
import { stepBackMemcoreTo1024 } from "./step-back.ts";

const dirs: string[] = [];
useOutsideStoreFixture();
beforeEach(async () => {
  closeDatabase();
  expect(await walMaintenance.stopWalMaintenance()).toBe(true);
  // The downgrade and bring-over each own the fixture while it is stopped.
  vi.spyOn(walMaintenance, "startWalMaintenance").mockImplementation(() => {});
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  resetDataRootsForTest();
  setMemoryMode("active");
});
afterEach(async () => {
  closeDatabase();
  vi.restoreAllMocks();
  expect(await walMaintenance.stopWalMaintenance()).toBe(true);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LINE = "Settings line: the fixture prefers violet ledgers.";
/** A folder with a core file holding `id` (the same row) and its own messages.db: a backup taken while the core held the note. */
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "mcr-dg-")); dirs.push(dir);
  const messages = new DatabaseSync(join(dir, "messages.db")); initializeForgetTables(messages); messages.close();
  return { dir, index: new MemoryIndex(join(dir, "memcore.db")) };
}
/** The live folder forgot Settings note N by id; B1 is a backup of it taken before that forget. */
function forgotN() {
  const live = folder();
  const n = saveNote(live.index.database, { bot: "", place: "workspace", text: LINE })!.id;
  const b1 = folder();
  const row = live.index.database.prepare("SELECT * FROM notes WHERE id=?").get(n) as Record<string, string | number | null>;
  b1.index.database.prepare("INSERT INTO notes(id,bot,place,text,at,pinned) VALUES(?,?,?,?,?,?)").run(row.id, row.bot, row.place, row.text, row.at, row.pinned);
  b1.index.close();
  live.index.forget([], [n]); live.index.close();
  return { live: live.dir, b1: b1.dir, n };
}
const texts = (dir: string) => { const db = new DatabaseSync(join(dir, "memcore.db")); try { return (db.prepare("SELECT text FROM notes").all() as Array<{ text: string }>).map(row => row.text); } finally { db.close(); } };
const sideIds = () => { const db = new DatabaseSync(join(DATA_DIR, "messages.db")); try { return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='forgotten_core_ids'").get() ? db.prepare("SELECT kind,id FROM forgotten_core_ids").all().map(row => `${String(row.kind)} ${String(row.id)}`) : null; } finally { db.close(); } };
const coreIds = (dir: string) => { const db = new DatabaseSync(join(dir, "memcore.db")); try { return db.prepare("SELECT kind,id FROM forgotten_ids").all().map(row => `${String(row.kind)} ${String(row.id)}`); } finally { db.close(); } };
const downgrade = () => downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true }).then(() => null, (error: Error & { code?: string }) => `${error.code ?? ""}: ${error.message}`);
/** B0 is the data folder: the current build's messages.db with no core file (the core switch off), restored over the live folder. */
function restoreB0(live: string) { database(); closeDatabase(); carryCoreForgets(live, DATA_DIR); }
/** The current build installed again: its first open of the stepped-back messages.db. */
function reinstall() {
  database();
  expect(walMaintenance.walMaintenanceCounters(), "no checkpointer owns the fixture at bring-over").toBeNull();
  closeDatabase();
}
/** The core turned on: its file is made and the 1.0.24 bring-over runs (door.ts openMemcore). */
function coreOn() { const index = new MemoryIndex(join(DATA_DIR, "memcore.db")), legacy = new DatabaseSync(join(DATA_DIR, "messages.db")); try { bringOverLegacyV14(index.database, legacy); } finally { legacy.close(); index.close(); } }

it("DG-CHAIN a forgotten Settings note stays gone across restore B0, downgrade, reinstall, core on, restore B1", async () => {
  const { live, b1, n } = forgotN();
  restoreB0(live);
  const before = sideIds();
  const error = await downgrade();
  const dropped = sideIds();
  reinstall(); coreOn();
  carryCoreForgets(DATA_DIR, b1);
  expect({ before, error, dropped, kept: coreIds(DATA_DIR).includes(`note ${n}`), after: texts(b1) }, "DG-CHAIN").toEqual({ before: [`note ${n}`], error: null, dropped: null, kept: true, after: [] });
});

it("DG-CHAIN-UNSTARTED the same chain with the core never turned on after the reinstall", async () => {
  const { live, b1 } = forgotN();
  restoreB0(live);
  const error = await downgrade();
  reinstall();
  const carried = carryCoreForgets(DATA_DIR, b1);
  expect({ error, core: existsSync(join(DATA_DIR, "memcore.db")), carried: carried.notes, after: texts(b1) }, "DG-CHAIN-UNSTARTED").toEqual({ error: null, core: false, carried: 1, after: [] });
});

it("DG-CORE a folder with a core file when the downgrade runs keeps the ids in its forgotten_ids too", async () => {
  const { live, n } = forgotN();
  restoreB0(live);
  new MemoryIndex(join(DATA_DIR, "memcore.db")).close();
  const error = await downgrade();
  expect({ error, ids: coreIds(DATA_DIR) }, "DG-CORE").toEqual({ error: null, ids: [`note ${n}`] });
});

it("DG-REFUSE ids with no core file and no tombstone table to keep them: refused plainly, nothing changed", async () => {
  const { live, n } = forgotN();
  restoreB0(live);
  const db = new DatabaseSync(join(DATA_DIR, "messages.db")); try { db.exec("DROP TABLE memory_tombstones"); } finally { db.close(); }
  const error = await downgrade();
  expect({ error, ids: sideIds() }, "DG-REFUSE").toEqual({
    error: "MEMORY_FORGOTTEN_IDS_UNKEPT: Murage cannot go back to the older version: it would lose its list of memories you asked it to forget, and they could come back. Nothing was changed. Contact support.",
    ids: [`note ${n}`],
  });
});

it("SB-CHAIN a Settings note forgotten in the core stays gone across the step back to 1.0.24, the next upgrade and a restore of B1", () => {
  const { live, b1, n } = forgotN();
  const db = new DatabaseSync(join(live, "messages.db")); try { initializeMessageTables(db); migrateMemorySchema(db, "active"); } finally { db.close(); }
  const stepped = stepBackMemcoreTo1024(live);
  const index = new MemoryIndex(join(live, "memcore.db")), legacy = new DatabaseSync(join(live, "messages.db"));
  try { bringOverLegacyV14(index.database, legacy); } finally { legacy.close(); index.close(); }
  carryCoreForgets(live, b1);
  expect({ removed: stepped.removed, kept: coreIds(live).includes(`note ${n}`), after: texts(b1) }, "SB-CHAIN").toEqual({ removed: true, kept: true, after: [] });
});

it("SB-REFUSE the core forgot ids and the folder has no messages.db to keep them: the step back stops with the core file kept", () => {
  const { live } = forgotN();
  rmSync(join(live, "messages.db"));
  let error = ""; try { stepBackMemcoreTo1024(live); } catch (caught) { error = String((caught as { code?: string }).code); }
  expect({ error, core: existsSync(join(live, "memcore.db")) }, "SB-REFUSE").toEqual({ error: "MEMORY_FORGOTTEN_IDS_UNKEPT", core: true });
});
