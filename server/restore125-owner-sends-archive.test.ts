// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-restore125 (MAIN-RULING :34457, H251/A1) on the product's own backup and restore: an installation whose owner_sends began on 1.0.8
// and was then opened by a published 1.0.20..1.0.25 build (columns in an order no fresh install has, see
// restore125-owner-sends-shapes.test.ts) backs up through writeInstallationArchive and restores through prepareInstallationRestore with its
// send row, before and after the 1.0.26 open. Neither the restore's open nor 1.0.26's appends a column (stepback25). Fixture data only.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { stopDataWriters } from "./data-writers.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const SAME = { instanceId: "fixture", model: "fixture" };
/** What a published 1.0.20..1.0.25 open appends to a 1.0.8 table (send-store.ts addMissingColumns at tag v1.0.20 :373-376, unchanged to 1.0.25). */
const ADDED = ["via TEXT", "queue_only INTEGER NOT NULL DEFAULT 0", "via_device TEXT", "isolated INTEGER NOT NULL DEFAULT 0", "late_refused INTEGER NOT NULL DEFAULT 0",
  "attachments TEXT", "via_proof TEXT"];
const STEPPED = ["turn_id", "via", "queue_only", "via_device", "isolated", "late_refused", "attachments", "via_proof"];
const columns = (db: DatabaseSync) => (db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>).map(column => column.name);
const sends = (db: DatabaseSync) => db.prepare("SELECT queue_id, isolated, attachments, late_refused FROM owner_sends ORDER BY seq").all();

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => closeDatabase());

/** The data folder's messages.db, its owner_sends cut back to 1.0.8 and opened by a published 1.0.20..1.0.25 build, with one sent row. */
async function upgradedFolder() {
  new Store(() => structuredClone(SAME)).createBot();
  expect(await stopDataWriters({ closeDatabase, stopEngineHistory: async () => true, stopWalMaintenance })).toBe(true);
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const all = columns(db);
    for (const column of all.slice(all.indexOf("via")).reverse()) db.exec(`ALTER TABLE owner_sends DROP COLUMN ${column}`);
    db.exec("INSERT INTO owner_sends(kind,owner_id,thread_id,queue_id,fingerprint,text,status,created_at,updated_at) VALUES('bot','fixture','thread','queue-108','digest','','delivered',1,1)");
    for (const column of ADDED) db.exec(`ALTER TABLE owner_sends ADD COLUMN ${column}`);
    expect(columns(db).slice(columns(db).indexOf("turn_id"))).toEqual(STEPPED);
  } finally { db.close(); }
}
async function backupAndRestore(name: string) {
  const archive = join(dirname(DATA_DIR), `${name}.zip`);
  // base refuses both with DATABASE_SCHEMA_UNSUPPORTED: table owner_sends (the backup's copy runs the same check the restore does)
  await expect(writeInstallationArchive(DATA_DIR, archive)).resolves.toBeDefined();
  const prepared = await prepareInstallationRestore(archive, dirname(DATA_DIR));
  const restored = new DatabaseSync(join(prepared.stateDirectory, "messages.db"), { readOnly: true });
  try { return { columns: columns(restored), rows: sends(restored) }; } finally { restored.close(); }
}

it("a 1.0.25 installation upgraded from 1.0.8 by a published 1.0.20..1.0.25 build backs up and restores with its send row, before and after the 1.0.26 open", async () => {
  await upgradedFolder();
  const before = await backupAndRestore("restore125-from-1025");
  expect(before.columns.slice(before.columns.indexOf("turn_id"))).toEqual(STEPPED);
  expect(before.rows).toEqual([{ queue_id: "queue-108", isolated: 0, attachments: null, late_refused: 0 }]);
  // 1.0.26 opens the folder (owner_sends unchanged), then backs up and restores it again
  database();
  expect(await stopDataWriters({ closeDatabase, stopEngineHistory: async () => true, stopWalMaintenance })).toBe(true);
  const after = await backupAndRestore("restore125-from-1026");
  expect(after.columns.slice(after.columns.indexOf("turn_id"))).toEqual(STEPPED);
  expect(after.rows).toEqual(before.rows);
});
