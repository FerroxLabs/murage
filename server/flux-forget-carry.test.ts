// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this test and flux-forget-carry.ts = cl-restorecarry1b (MC63 restore carry item 1); the rows = flux-memory-spaces.ts.
// The carry's own rules, offline on two folders: a row owed in the folder left behind is owed in the folder becoming live, nothing there is
// removed or lowered, the receipts it forgets come along, a thread forgotten whole keeps its owed forget and tombstone, and a carry with
// nowhere to keep an owed row refuses.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { carryFluxForgets } from "./flux-forget-carry.ts";
import { finishFluxMessageForget, initializeFluxSpaces, noteFluxCaptureAccepted, oweFluxMessageForget, oweFluxThreadForget } from "./flux-memory-spaces.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
const KEY = "a".repeat(32), SPACE = "bot:fixture";
function folders() {
  const root = mkdtempSync(join(tmpdir(), "murage-flux-carry-")); roots.push(root);
  const from = join(root, "from"), to = join(root, "to");
  mkdirSync(from); mkdirSync(to);
  return { from, to };
}
function withDb<T>(dir: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, "messages.db"));
  try { initializeFluxSpaces(db); return work(db); } finally { db.close(); }
}
const capture = (db: DatabaseSync, thread: string, message: string, sourceId: unknown = `src-${message}`) =>
  noteFluxCaptureAccepted(db, { threadId: thread, botId: "bot-1", keyFp: KEY, space: SPACE, tag: `tag-${thread}`, sourceId, messageId: message });
const state = (dir: string, thread: string, message: string) => withDb(dir, db => (db.prepare("SELECT state FROM flux_mem_forget_msg WHERE thread_id=? AND message_id=?").get(thread, message) as { state?: string } | undefined)?.state ?? "none");

it("FC-1: an owed forget and its receipt go into a folder that never had them; a sent marker goes as a marker", () => {
  const { from, to } = folders();
  withDb(from, db => { capture(db, "t1", "m1"); oweFluxMessageForget(db, "t1", "m1", ""); oweFluxMessageForget(db, "t2", "m2", ""); });
  withDb(to, () => undefined);
  expect(carryFluxForgets(from, to)).toBe(2);
  expect(state(to, "t1", "m1")).toBe("owed");
  expect(state(to, "t2", "m2")).toBe("sent");
  expect(withDb(to, db => db.prepare("SELECT source_id FROM flux_mem_receipt WHERE thread_id='t1' AND message_id='m1'").all().length)).toBe(1);
  // run again: nothing new
  expect(carryFluxForgets(from, to)).toBe(0);
});

it("FC-2: owed beats sent in the folder becoming live, and nothing there is lowered", () => {
  const { from, to } = folders();
  withDb(from, db => { capture(db, "t1", "m1"); oweFluxMessageForget(db, "t1", "m1", ""); capture(db, "t3", "m3"); oweFluxMessageForget(db, "t3", "m3", ""); finishFluxMessageForget(db, { threadId: "t3", messageId: "m3" }, 200); });
  withDb(to, db => { capture(db, "t1", "m1"); oweFluxMessageForget(db, "t1", "m1", ""); finishFluxMessageForget(db, { threadId: "t1", messageId: "m1" }, 200); capture(db, "t3", "m3"); oweFluxMessageForget(db, "t3", "m3", ""); });
  expect(carryFluxForgets(from, to)).toBe(1);
  expect(state(to, "t1", "m1")).toBe("owed");
  expect(state(to, "t3", "m3")).toBe("owed");
});

it("FC-3: a thread forgotten whole for a capture with no ids keeps its owed thread forget and its tombstone", () => {
  const { from, to } = folders();
  withDb(from, db => { capture(db, "t9", "", "src-old"); oweFluxMessageForget(db, "t9", "m9", ""); oweFluxThreadForget(db, "t9"); });
  withDb(to, () => undefined);
  carryFluxForgets(from, to);
  withDb(to, db => {
    expect(db.prepare("SELECT kind FROM flux_mem_owed WHERE thread_id='t9'").all().length).toBe(1);
    expect(db.prepare("SELECT 1 FROM flux_mem_tombstone WHERE kind='thread' AND subject='t9'").get()).toBeTruthy();
    expect(db.prepare("SELECT 1 FROM flux_mem_receipt WHERE thread_id='t9' AND source_id='src-old'").get()).toBeTruthy();
  });
});

it("FC-4: an owed forget with no messages.db to keep it in refuses; with nothing owed there is nothing to carry and nothing is made", () => {
  const { from, to } = folders();
  withDb(from, db => { capture(db, "t1", "m1"); oweFluxMessageForget(db, "t1", "m1", ""); });
  expect(() => carryFluxForgets(from, to)).toThrow(/FLUX_FORGET_CARRY_FAILED/);
  expect(existsSync(join(to, "messages.db"))).toBe(false);
  const other = folders();
  withDb(other.from, () => undefined);
  expect(carryFluxForgets(other.from, other.to)).toBe(0);
  expect(existsSync(join(other.to, "messages.db"))).toBe(false);
});
