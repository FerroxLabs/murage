// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-mem1019 (MAIN-RULING :6822: "Backup copy gets the same repair"). Producer: installation-database-snapshot.ts (the staged
// copy takes schema.ts repairDerivedAtOpen); consumer: the restore check and the next open of the restored file.
// A backup taken before the repaired start (the app closed since the upgrade, or a backup while it is closed) of a home whose recall pending
// table lost its index and triggers, or has other text, or whose checks table has the candidate column under other text: the real
// backup (writeInstallationArchive) keeps memory, the real restore check (prepareInstallationRestore) passes, and the restored file opens
// by the real path with memory in use. A record the owner forgot before the backup does not come back. The live file is not changed.
// On the base (the branch before the copy repair) each home fails at the skipped-list assertion: the backup leaves all memory out.
// A shape no repair covers still leaves memory out and says so, in the words the backups page already uses.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, memoryHoldCode } from "../database.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { MEMORY_LEFT_OUT_ITEM } from "../installation-database-snapshot.ts";
import { prepareInstallationRestore } from "../installation-restore-preparation.ts";
import { skippedSummary } from "../backup-skipped-summary.ts";
import { backupSkippedLines } from "../../shared/backup-skipped.mjs";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { forgetMemory } from "./forget.ts";
import { runRevocationJobsNow } from "./memory-revocation.ts";
import { captureAndPublish, freshDataDir } from "./testing/recall-fixture.ts";

type Row = { type: string; name: string; tbl_name: string; sql: string | null };
const SHIPPED = JSON.parse(readFileSync(new URL("./testing/schema-1019.json", import.meta.url), "utf8")) as Row[];
const shipped = (name: string) => SHIPPED.find(row => row.name === name)!.sql!;
const PENDING = ["memory_recall_view_pending", "memory_recall_pending_record", "memory_recall_view_pending_storage_i", "memory_recall_view_pending_storage_d"];
const KEPT_TEXT = "The fixture keeps the blue kettle in the shed.";
const GONE_TEXT = "The fixture once kept a violet ladder in the attic.";

const parents: string[] = [];
async function settle(): Promise<void> { closeDatabase(); await stopWalMaintenance(); }
const live = () => join(DATA_DIR, "messages.db");
function onFile<T>(file: string, run: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(file, { readOnly });
  try { return run(db); } finally { if (!readOnly) db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); }
}
const records = (db: DatabaseSync) => db.prepare("SELECT id,version,state,text FROM memory_records ORDER BY id,version").all().map(row => ({ ...row }));
const tombstones = (db: DatabaseSync) => db.prepare("SELECT * FROM memory_tombstones ORDER BY 1,2,3").all().map(row => ({ ...row }));
const activeWith = (db: DatabaseSync, words: string) => Number(db.prepare("SELECT count(*) AS n FROM memory_records WHERE state='active' AND text LIKE ?").get(`%${words}%`)!.n);
const memorySchema = (db: DatabaseSync) => db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name LIKE 'memory\\_%' ESCAPE '\\' OR tbl_name LIKE 'memory\\_%' ESCAPE '\\' ORDER BY name").all().map(row => ({ ...row }));

/** A home with memory in use: one kept owner item, one the owner forgot (the real Forget, its job run to the end), one checks row (a
 *  backup never carries session checks, a healthy home's included, so the copy is not asked for it; the repair keeping every checks row
 *  is upgrade-from-1019.test.ts). */
async function home(): Promise<void> {
  freshDataDir("active");
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ profile: { name: "Fixture" }, instances: {}, appearance: { skin: "light" } }) + "\n");
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot", threadId: "thread", name: "Fixture" }]) + "\n");
  writeFileSync(join(DATA_DIR, "groups.json"), "[]\n");
  captureAndPublish(KEPT_TEXT);
  const gone = captureAndPublish(GONE_TEXT);
  forgetMemory(ownerMemoryTicket(), { kind: "source", id: gone.sourceId });
  const db = database();
  while (runRevocationJobsNow(db) > 0) { /* to the end */ }
  db.exec(`INSERT INTO memory_session_checks(thread_id,driver_instance,native_session,reader_key,up_to,log_seq,recall_epoch,view_id,view_generation,view_digest,policy_revision,deletion_epoch,footprint,cites,seeding,checked)
    VALUES('thread','engine','session','reader',0,0,0,NULL,NULL,NULL,1,0,'{"v":2,"s":[],"dg":0}',0,0,0)`);
  expect(activeWith(db, "blue kettle")).toBeGreaterThan(0);
  expect(activeWith(db, "violet ladder")).toBe(0);
  await settle();
}
async function backUpAndRestoreCheck() {
  const parent = mkdtempSync(join(tmpdir(), "murage-mem1019-backup-")); parents.push(parent);
  const archive = join(parent, "backup.murage-backup.zip");
  const code = (error: unknown) => String((error as { code?: unknown })?.code ?? error);
  let refused: string | null = null;
  const written = await writeInstallationArchive(DATA_DIR, archive).catch(error => { refused = `backup ${code(error)}`; return null; });
  const restored = written && await prepareInstallationRestore(archive, parent).catch(error => { refused = `restore check ${code(error)}`; return null; });
  return { refused: refused as string | null, restored: restored!, file: restored ? join(restored.stateDirectory, "messages.db") : "" };
}

describe("a backup taken before the repaired start keeps memory: the copy takes the same repair (q1026-mem1019)", () => {
  beforeEach(settle);
  afterEach(async () => { await settle(); for (const parent of parents.splice(0)) removeTempDirSync(parent); });

  const homes: Array<[string, (db: DatabaseSync) => void]> = [
    ["W-BACKUP-PENDING-PARTIAL: the pending table lost its index and triggers", db => {
      for (const name of PENDING.slice(1)) db.exec(`DROP ${name === "memory_recall_pending_record" ? "INDEX" : "TRIGGER"} ${name}`);
    }],
    ["W-BACKUP-PENDING-TEXT: the pending table has other text", db => {
      db.exec("DROP TABLE memory_recall_view_pending");
      db.exec(shipped("memory_recall_view_pending").replace("version INTEGER NOT NULL,PRIMARY KEY", "version INTEGER NOT NULL,extra INTEGER,PRIMARY KEY"));
      for (const name of PENDING.slice(1)) db.exec(shipped(name));
    }],
    ["W-BACKUP-CHECKS-TEXT: the checks table has the candidate column under other text", db => {
      db.exec("ALTER TABLE memory_session_checks ADD COLUMN deny_generation INTEGER NOT NULL DEFAULT 0");
    }],
  ];
  it.each(homes)("%s: memory is in the backup, the forgotten record stays forgotten, the restored file opens with memory in use", async (_name, damage) => {
    await home();
    const before = onFile(live(), db => { damage(db); return { records: records(db), tombstones: tombstones(db), schema: memorySchema(db) }; });

    const { refused, restored, file } = await backUpAndRestoreCheck();

    expect(refused).toBeNull();
    // THE behavioural assertion: nothing is left out (base: messages.db/memory/<MEMORY_LEFT_OUT_ITEM>, all memory gone from the copy)
    expect(restored.manifest.skipped ?? []).toEqual([]);
    onFile(file, db => {
      expect(records(db)).toEqual(before.records);
      expect(tombstones(db)).toEqual(before.tombstones);
      expect(activeWith(db, "blue kettle")).toBeGreaterThan(0);
      expect(activeWith(db, "violet ladder")).toBe(0);
    }, true);
    // the live file is not changed by a backup: its out-of-shape objects wait for the next start
    expect(onFile(live(), memorySchema, true)).toEqual(before.schema);
    // the restored file, opened by the real path: memory in use, the kept item there, the forgotten one not, 1.0.19's objects back
    await settle(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    copyFileSync(file, live());
    const reopened = database();
    expect(memoryHoldCode()).toBeNull();
    expect(activeWith(reopened, "blue kettle")).toBeGreaterThan(0);
    expect(activeWith(reopened, "violet ladder")).toBe(0);
    expect(tombstones(reopened)).toEqual(before.tombstones);
    for (const object of [...PENDING, "memory_session_checks"]) expect(String(reopened.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(object)?.sql)).toBe(shipped(object));
  }, 120_000);

  it("W-BACKUP-UNKNOWN: a memory shape no repair covers still leaves memory out, and the backups page says so in its own words", async () => {
    await home();
    onFile(live(), db => db.exec("CREATE INDEX memory_stranger ON memory_records(text)"));
    const { refused, restored } = await backUpAndRestoreCheck();
    expect(refused).toBeNull();
    expect(restored.manifest.skipped).toEqual([{ path: `messages.db/memory/${MEMORY_LEFT_OUT_ITEM}`, reason: "unreadable" }]);
    expect(backupSkippedLines(skippedSummary(restored.manifest).skipped)).toEqual([
      `Skipped 1 item in Murage's data folder: messages.db/memory/${MEMORY_LEFT_OUT_ITEM} (couldn't be read).`, "Backups exclude documents saved only inside a Local VM."]);
  }, 120_000);
});
