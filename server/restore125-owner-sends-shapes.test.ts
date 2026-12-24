// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-restore125 (MAIN-RULING :34457, ARB-IMGCHS2B A1): a real 1.0.25 backup restores. owner_sends gained its columns by ALTER TABLE ADD COLUMN
// across releases, and the order of those adds changed (1.0.20 put isolated before attachments), so an installation that began on an older build
// carries an owner_sends whose columns are in an order no fresh install has. Restore holds every table to an exact definition the app writes
// (installation-restore-preparation.ts inspectInstallationDatabase), so each order a released build really leaves must be one it accepts.
// The shapes below follow send-store.ts history (git log -- server/send-store.ts: every DDL is a prefix of today's, and each release's
// addMissingColumns order is written out here) and the two real downgrades. Fixture data only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { initializeMessageTables } from "./message-tables.ts";
import { initializeOwnerSends } from "./send-store.ts";
import { inspectInstallationDatabase } from "./installation-database-snapshot.ts";
import { downgradeOwnerSendAskProof, downgradePhoneObjectsTo108 } from "./installation-app-schema-downgrade.ts";

const SCHEMA_102 = JSON.parse(readFileSync(join(import.meta.dirname, "testing", "messages-db-1.0.2-schema.json"), "utf8")) as { rows: Array<{ type: string; name: string; tbl_name?: string; sql: string }> };
/** The definitions addMissingColumns appends (send-store.ts), one per column. */
const ADD: Record<string, string> = {
  notice: "notice TEXT", restore_held: "restore_held INTEGER NOT NULL DEFAULT 0", restore_gen: "restore_gen TEXT", stopped: "stopped INTEGER NOT NULL DEFAULT 0",
  stop_gen: "stop_gen TEXT", action_id: "action_id TEXT", turn_id: "turn_id TEXT", via: "via TEXT", queue_only: "queue_only INTEGER NOT NULL DEFAULT 0",
  via_device: "via_device TEXT", isolated: "isolated INTEGER NOT NULL DEFAULT 0", late_refused: "late_refused INTEGER NOT NULL DEFAULT 0",
  attachments: "attachments TEXT", via_proof: "via_proof TEXT", sender_subject: "sender_subject TEXT",
};
const BEFORE_TURN = ["notice", "restore_held", "restore_gen", "stopped", "stop_gen", "action_id", "turn_id"];
/** What each released build's first open appends, in its own order (send-store.ts addMissingColumns at that build). */
const OPEN = {
  "1.0.9": [...BEFORE_TURN, "via", "queue_only", "via_device", "attachments"],
  "1.0.19": [...BEFORE_TURN, "via", "queue_only", "via_device", "attachments", "via_proof"],
  "dev-1.0.18": [...BEFORE_TURN, "via", "queue_only", "via_device", "isolated", "attachments", "via_proof"],
  "1.0.25": [...BEFORE_TURN, "via", "queue_only", "via_device", "isolated", "late_refused", "attachments", "via_proof"],
} as const;
const open = (db: DatabaseSync, build: keyof typeof OPEN) => {
  for (const column of OPEN[build]) if (!names(db).includes(column)) db.exec(`ALTER TABLE owner_sends ADD COLUMN ${ADD[column]}`);
};
const names = (db: DatabaseSync) => (db.prepare("PRAGMA table_info(owner_sends)").all() as Array<{ name: string }>).map(column => column.name);
const tail = (db: DatabaseSync) => names(db).slice(names(db).indexOf("turn_id"));

/** A database whose owner_sends is the REAL table a 1.0.2 build wrote (testing/messages-db-1.0.2-schema.json), with one sent row on it. */
function from102(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  initializeMessageTables(db); initializeOwnerSends(db);
  db.exec("DROP TABLE owner_sends");
  for (const row of SCHEMA_102.rows) if (row.name === "owner_sends" || (row.type === "index" && row.tbl_name === "owner_sends")) db.exec(row.sql);
  db.exec("INSERT INTO owner_sends(kind,owner_id,thread_id,queue_id,fingerprint,text,status,created_at,updated_at,turn_id) VALUES('bot','fixture','thread','queue-102','digest','','delivered',1,1,'T1')");
  return db;
}
/** A database a build of today's fresh order created, cut back to the columns a build before `first` had (all of them without `first`). */
function freshUpTo(first?: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  initializeMessageTables(db); initializeOwnerSends(db);
  const all = names(db);
  for (const column of (first ? all.slice(all.indexOf(first)) : []).reverse()) db.exec(`ALTER TABLE owner_sends DROP COLUMN ${column}`);
  db.exec("INSERT INTO owner_sends(kind,owner_id,thread_id,queue_id,fingerprint,text,status,created_at,updated_at) VALUES('bot','fixture','thread','queue-old','digest','','delivered',1,1)");
  return db;
}
/** The backup is accepted, keeps its rows, and the 1.0.26 open of the restored file is accepted again with the rows still there. */
function restoresAndReopens(db: DatabaseSync, expected: string[]) {
  expect(tail(db)).toEqual(expected);
  const rows = db.prepare("SELECT * FROM owner_sends ORDER BY seq").all();
  // the restore's own check (installation-restore-preparation.ts): base refuses these with DATABASE_SCHEMA_UNSUPPORTED
  expect(() => inspectInstallationDatabase(db)).not.toThrow();
  expect(db.prepare("SELECT * FROM owner_sends ORDER BY seq").all()).toEqual(rows);
  initializeOwnerSends(db);
  // 1.0.26 completes the table to today's columns and appends none of its own (stepback25 keeps the sender context in transcript_index_state)
  const fresh = new DatabaseSync(":memory:");
  try { initializeOwnerSends(fresh); expect([...names(db)].sort()).toEqual([...names(fresh)].sort()); } finally { fresh.close(); }
  expect(() => inspectInstallationDatabase(db)).not.toThrow();
  expect(db.prepare("SELECT COUNT(*) AS n FROM owner_sends").get()).toEqual({ n: rows.length });
}
const UPGRADED_1025 = ["turn_id", "via", "queue_only", "via_device", "isolated", "late_refused", "attachments", "via_proof"];
const STEPPED_1025 = ["turn_id", "via", "queue_only", "via_device", "attachments", "isolated", "late_refused", "via_proof"];

describe("q1026-restore125: every owner_sends a released 1.0.25 leaves restores", () => {
  it("A1: the real 1.0.2 table, opened next by 1.0.25 (isolated, late_refused, attachments, via_proof; no sender_subject)", () => {
    const db = from102();
    try { open(db, "1.0.25"); restoresAndReopens(db, UPGRADED_1025); } finally { db.close(); }
  });

  it("A1: a 1.0.8 table (turn_id, none of the 1.0.9 columns), opened next by 1.0.25", () => {
    const db = freshUpTo("via");
    try { open(db, "1.0.25"); restoresAndReopens(db, UPGRADED_1025); } finally { db.close(); }
  });

  it("A1: a table from before turn_id (the earliest 1.0.2 builds), opened next by 1.0.25", () => {
    const db = freshUpTo("turn_id");
    try { open(db, "1.0.25"); restoresAndReopens(db, UPGRADED_1025); } finally { db.close(); }
  });

  it("a 1.0.8 table opened by a 1.0.9..1.0.18 build, then by 1.0.25 (attachments before isolated, via_proof last)", () => {
    const db = freshUpTo("via");
    try { open(db, "1.0.9"); open(db, "1.0.25"); restoresAndReopens(db, STEPPED_1025); } finally { db.close(); }
  });

  it("a 1.0.8 table opened by a dev build before 1.0.20 (isolated before attachments, no late_refused yet), then by 1.0.25", () => {
    const db = freshUpTo("via");
    try {
      open(db, "dev-1.0.18"); open(db, "1.0.25");
      restoresAndReopens(db, ["turn_id", "via", "queue_only", "via_device", "isolated", "attachments", "via_proof", "late_refused"]);
    } finally { db.close(); }
  });

  it("a 1.0.9 fresh table (no via_proof yet) opened next by 1.0.25", () => {
    const db = freshUpTo("via_proof");
    try { open(db, "1.0.25"); restoresAndReopens(db, STEPPED_1025); } finally { db.close(); }
  });

  it("control: a 1.0.8 table opened by 1.0.9, 1.0.19, then 1.0.25 has today's fresh order and restored before the fix too", () => {
    const db = freshUpTo("via");
    try {
      open(db, "1.0.9"); open(db, "1.0.19"); open(db, "1.0.25");
      restoresAndReopens(db, ["turn_id", "via", "queue_only", "via_device", "attachments", "via_proof", "isolated", "late_refused"]);
    } finally { db.close(); }
  });

  it.each([false, true])("the real phone downgrade to 1.0.8 then a 1.0.25 reopen, settled row=%s", settled => {
    const db = freshUpTo();
    try {
      if (!settled) db.exec("DELETE FROM owner_sends");
      downgradePhoneObjectsTo108(db);
      expect(tail(db)).toEqual(["turn_id"]);
      open(db, "1.0.25");
      restoresAndReopens(db, UPGRADED_1025);
    } finally { db.close(); }
  });

  it.each([false, true])("the real ask-proof downgrade then a 1.0.25 reopen, settled row=%s", settled => {
    const db = freshUpTo();
    try {
      if (!settled) db.exec("DELETE FROM owner_sends");
      downgradeOwnerSendAskProof(db);
      open(db, "1.0.25");
      restoresAndReopens(db, STEPPED_1025);
    } finally { db.close(); }
  });

  it("a 1.0.8 table opened by 1.0.25, then the real ask-proof downgrade, backed up before any later open", () => {
    const db = freshUpTo("via");
    try {
      open(db, "1.0.25");
      downgradeOwnerSendAskProof(db);
      // q1026-stepsettled (imgCHS5 port): the settled row holds neither flag, so isolated and late_refused leave as on an empty queue (1.0.17/1.0.18 refuse both)
      restoresAndReopens(db, ["turn_id", "via", "queue_only", "via_device", "attachments"]);
    } finally { db.close(); }
  });

  it("an upgraded 1.0.25 table that was changed by hand is still refused, and so is one in an order no build writes", () => {
    const db = freshUpTo("via");
    try {
      open(db, "1.0.25");
      db.exec("ALTER TABLE owner_sends ADD COLUMN arbitrary_proof TEXT");
      expect(() => inspectInstallationDatabase(db)).toThrow(expect.objectContaining({ code: "DATABASE_SCHEMA_UNSUPPORTED" }));
    } finally { db.close(); }
    const swapped = freshUpTo("via");
    try {
      // via_proof before attachments: no released build appends them in that order
      for (const column of ["via", "queue_only", "via_device", "isolated", "late_refused", "via_proof", "attachments"]) swapped.exec(`ALTER TABLE owner_sends ADD COLUMN ${ADD[column]}`);
      expect(() => inspectInstallationDatabase(swapped)).toThrow(expect.objectContaining({ code: "DATABASE_SCHEMA_UNSUPPORTED" }));
    } finally { swapped.close(); }
    const retyped = freshUpTo("via");
    try {
      for (const column of ["via", "queue_only", "via_device", "isolated", "late_refused", "attachments"]) retyped.exec(`ALTER TABLE owner_sends ADD COLUMN ${ADD[column]}`);
      retyped.exec("ALTER TABLE owner_sends ADD COLUMN via_proof BLOB");
      expect(() => inspectInstallationDatabase(retyped)).toThrow(expect.objectContaining({ code: "DATABASE_SCHEMA_UNSUPPORTED" }));
    } finally { retyped.close(); }
    const untyped = freshUpTo("via");
    try {
      // a column named undefined after via_proof: what a listed 1.0.26 sender_subject open built once this build stopped having that column
      open(untyped, "1.0.25");
      untyped.exec("ALTER TABLE owner_sends ADD COLUMN undefined");
      expect(() => inspectInstallationDatabase(untyped)).toThrow(expect.objectContaining({ code: "DATABASE_SCHEMA_UNSUPPORTED" }));
    } finally { untyped.close(); }
  });
});
