// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The roster certificate at a start (store.ts queueRecallRosterCertification): a start that set memory aside asks for none, whatever format the
// file is at; every other start needs the recall tables, and says so when they are not there.
import { mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { MESSAGE_ID_INDEX } from "../message-id-index.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { connectionHoldCode, integrityHoldCode } from "./integrity-flags.ts";
import { ensureIntegrityPassTable } from "./integrity-state.ts";
import { MEMORY_OPEN_HOLD } from "./open-set-aside.ts";
import { buildEagerIndexes, buildOptionalIndexesWhenIdle, OPTIONAL_INDEXES, optionalIndexReady, resetOptionalIndexWindow } from "./optional-index.ts";
import { setReadTimeJudgeRetired } from "./root-set-reclaim.ts";
import { downgradeMemorySchema } from "./schema.ts";

const rescues = () => readdirSync(dirname(DATA_DIR)).filter(name => name.startsWith(`${basename(DATA_DIR)}-rescue-`)).map(name => join(dirname(DATA_DIR), name));
let earlier: string[] = [];
beforeEach(() => { earlier = rescues(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { setReadTimeJudgeRetired(false); closeDatabase(); await stopWalMaintenance(); for (const dir of rescues()) if (!earlier.includes(dir)) removeTempDirSync(dir); });

const newStore = () => new Store(() => ({ instanceId: "fixture", model: "fixture" }), undefined, true);
const hasEpoch = () => Boolean(database().prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_recall_epoch'").get());
/** A settled folder at format 13 with one bot; `change` runs on the closed file. */
async function format13(change: (db: DatabaseSync) => void) {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" })); store.createBot();
  database(); closeDatabase(); await stopWalMaintenance();
  const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { downgradeMemorySchema(raw, 13); change(raw); raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { raw.close(); }
}
const unknownTable = (db: DatabaseSync) => db.exec("CREATE TABLE memory_future_rows(id INTEGER PRIMARY KEY)");

it("a format 13 folder whose memory is set aside finishes its start and holds no certificate", async () => {
  await format13(unknownTable);
  const store = newStore();
  expect([connectionHoldCode(database()), hasEpoch()]).toEqual([MEMORY_OPEN_HOLD, false]);
  expect(() => store.finishSharingBoot()).not.toThrow();
  expect(() => store.patchBot(store.bots[0]!.id, { name: "Renamed" })).not.toThrow();
  expect(store.recallRosterCertificate()).toBeUndefined();
});

it("the same with a hold of an earlier check stored in the file", async () => {
  await format13(db => {
    unknownTable(db); ensureIntegrityPassTable(db);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result) VALUES(1,'done',NULL,0,0,1,2,'held:INVALID_MEMORY_REFERENCE')").run();
  });
  const store = newStore();
  expect([connectionHoldCode(database()), integrityHoldCode(database()), hasEpoch()]).toEqual([MEMORY_OPEN_HOLD, "INVALID_MEMORY_REFERENCE", false]);
  expect(() => store.finishSharingBoot()).not.toThrow();
  expect(() => store.patchBot(store.bots[0]!.id, { name: "Renamed" })).not.toThrow();
});

it("no index is made on the memory tables of such a folder, before or after the server listens", async () => {
  await format13(db => { unknownTable(db); db.exec(`DROP INDEX IF EXISTS ${MESSAGE_ID_INDEX}`); });
  const objects = () => database().prepare("SELECT type,name FROM sqlite_schema WHERE tbl_name LIKE 'memory\\_%' ESCAPE '\\' ORDER BY type,name").all();
  const raw = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  let before: unknown[];
  try { before = raw.prepare("SELECT type,name FROM sqlite_schema WHERE tbl_name LIKE 'memory\\_%' ESCAPE '\\' ORDER BY type,name").all(); } finally { raw.close(); }
  newStore();
  expect(objects()).toEqual(before);
  const quiet = { ownerIdleMs: () => 3_600_000, liveTurn: () => false, typingHeld: () => false, routineDueWithin: () => false, healthAnswered: () => true, integrityPending: () => false, revocationWaiting: () => false };
  expect(await buildEagerIndexes(database(), quiet, { inline: true })).toEqual([]);
  setReadTimeJudgeRetired(true);
  for (let pass = 0; pass <= OPTIONAL_INDEXES.length; pass++) { resetOptionalIndexWindow(); await buildOptionalIndexesWhenIdle(database(), quiet, { inline: true }); }
  expect(objects()).toEqual(before);
  expect(optionalIndexReady(database(), MESSAGE_ID_INDEX)).toBe(true); // the indexes of the chats are made as ever
});

it("a folder whose memory is not set aside stops when the recall tables are not there", () => {
  const store = newStore(); store.createBot();
  expect(connectionHoldCode(database())).toBeNull();
  database().exec("DROP TABLE memory_recall_epoch");
  expect(() => store.finishSharingBoot()).toThrow(/no such table: (main\.)?memory_recall_epoch/);
});

it("a format 13 folder that updates gets the tables and a certificate", async () => {
  await format13(() => {});
  const store = newStore();
  expect([connectionHoldCode(database()), hasEpoch()]).toEqual([null, true]);
  expect(OPTIONAL_INDEXES.filter(index => index.preListen && index.table.startsWith("memory_") && !optionalIndexReady(database(), index.name))).toEqual([]);
  store.finishSharingBoot();
  await expect.poll(() => store.recallRosterCertificate()?.rosterRevision, { timeout: 5_000 }).toBe(store.memoryRosterRevision);
});

it("an earlier check's hold does not hide memory set aside at open: the start leaves unreadable scopes alone", async () => {
  await format13(db => {
    unknownTable(db); ensureIntegrityPassTable(db);
    db.prepare("INSERT OR REPLACE INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at,finished_at,result) VALUES(1,'done',NULL,0,0,1,2,'held:INVALID_MEMORY_REFERENCE')").run();
    db.exec("PRAGMA foreign_keys=OFF; ALTER TABLE memory_scopes RENAME COLUMN owner_key TO unreadable_key");
  });
  expect(() => newStore().finishSharingBoot()).not.toThrow();
  expect([connectionHoldCode(database()), integrityHoldCode(database())]).toEqual([MEMORY_OPEN_HOLD, "INVALID_MEMORY_REFERENCE"]);
});
