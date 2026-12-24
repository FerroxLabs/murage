// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-settlecrash (owners: settlement guard + these witnesses = q1025-settlecrash; the disk verdict = wal-maintenance.ts, unchanged).
// recordMemorySettlement is the one function all 16 settlement sites call (SITES.md). It runs here on the real messages.db, with a real
// outside write lock (a second connection's BEGIN IMMEDIATE) and the real 1 s retry timer.
// SC2 (ASTRA 0adb9d9efb High, settlement.ts:33): a settlement held by a lock is retried by the timer; a retry that meets a temporary disk-floor
//   refusal must keep it, and it is written once the disk recovers. The disk verdict is the one thing stood in for: the write gate throws the
//   real DiskFloorRefusal while `floor` is set (a real low disk needs the /strict tmpfs rig, wal-disk-recovery-1021.test.ts).
//   The same holds for a deferred background write (BgDeferred, bg-admission.ts): both refusals pass, so neither may drop it.
// SC3 (FABLE 0adb9d9efb m1, settlement.ts:28): a settlement made inside a transaction that then rolls back is rolled back with it (as on
//   683526c663): it is never written later by the retry.
// SC4 (ASTRA a0bd9349e1, settlement.ts:15): a held settlement is written by the next settlement call once the lock is gone, at once and before
//   that call's own (oldest first), not only by the timer.
// SC5 (ASTRA a0bd9349e1, settlement.ts:35, store.ts markTerminalAssistantMessage): a held settlement that the next turn's terminal transaction
//   wrote is put back when that transaction rolls back, and written by the retry; the turn's own settlement rolls back with it.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { BgDeferred } from "../bg-admission.ts";
import { DiskFloorRefusal } from "../db-busy.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import * as wal from "../wal-maintenance.ts";
import { setMemoryMode } from "./repository.ts";
import { recordMemorySettlement } from "./settlement.ts";

const floor = { on: false, refused: 0, refusal: (): Error => new DiskFloorRefusal("disk-floor") };
const realAdmission = wal.assertWalWriteAdmission;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const outcome = (threadId: string, turnId: string) =>
  (database().prepare("SELECT outcome FROM memory_sources WHERE id=?").get(`turn:${threadId}:${turnId}`) as { outcome: string } | undefined)?.outcome ?? null;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  setMemoryMode("capture");
  database();
  floor.on = false; floor.refused = 0; floor.refusal = () => new DiskFloorRefusal("disk-floor");
  // the write gate every transaction passes first (database.ts transaction -> assertWalWriteAdmission)
  vi.spyOn(wal, "assertWalWriteAdmission").mockImplementation(file => { if (floor.on) { floor.refused++; throw floor.refusal(); } return realAdmission(file); });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => { floor.on = false; vi.restoreAllMocks(); closeDatabase(); });

it.each([
  ["a disk-floor refusal", () => new DiskFloorRefusal("disk-floor")],
  ["a deferred background write", () => new BgDeferred(1_000)],
])("SC2 a held settlement whose retry meets %s is kept and written once it clears", async (_kind, refusal) => {
  floor.refusal = refusal;
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  holder.exec("BEGIN IMMEDIATE");
  // the caller is a catch path: on 683526c663 the lock error is thrown here (and the settlement is gone with it)
  try { recordMemorySettlement("room-sc2", "setup-1", "setup-failed"); } catch { /* the outcome below is what counts */ }
  holder.exec("COMMIT"); holder.close();
  // the disk floor is reached before the retry timer fires, and stays for more than one retry
  floor.on = true;
  await sleep(2_600);
  floor.on = false;
  // the settlement never met the floor on a base that already threw it away; that is the base's loss, read at the assertion below
  await expect.poll(() => outcome("room-sc2", "setup-1"), { timeout: 4_000, interval: 100 }).toBe("setup-failed");
  // and the retry did meet the floor (not a pass because the timer happened to miss it)
  expect(floor.refused).toBeGreaterThan(0);
}, 20_000);

it("SC3 a settlement inside a transaction that rolls back is rolled back with it, never written later", async () => {
  expect(() => transaction(() => { recordMemorySettlement("room-sc3", "turn-1", "completed", { onlyTurn: true }); throw new Error("fixture rollback"); })).toThrow("fixture rollback");
  // the retry timer fires after 1 s: give it two chances
  await sleep(2_500);
  expect(outcome("room-sc3", "turn-1")).toBe(null);
}, 20_000);

it("SC4 a held settlement is written by the next settlement call once the lock is gone, before that call's own", () => {
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  holder.exec("BEGIN IMMEDIATE");
  try { recordMemorySettlement("room-sc4", "setup-1", "setup-failed"); } catch { /* the outcome below is what counts */ }
  holder.exec("COMMIT"); holder.close();
  // no timer has run (this test never awaits): only the next call can have written it
  recordMemorySettlement("room-sc4", "turn-2", "completed", { onlyTurn: true });
  const order = (database().prepare("SELECT turn_id FROM memory_sources WHERE thread_id=? AND kind='turn' ORDER BY rowid").all("room-sc4") as { turn_id: string }[]).map(row => row.turn_id);
  expect({ held: outcome("room-sc4", "setup-1"), order }).toEqual({ held: "setup-failed", order: ["setup-1", "turn-2"] });
}, 20_000);

it("SC5 a held settlement written inside a turn's terminal transaction that rolls back is put back and written by the retry", async () => {
  const store = new Store(() => ({ instanceId: "inst-a", model: "m1" }));
  const bot = store.createBot({}, { seedMessages: false });
  store.appendMessage(bot.threadId, { role: "bot", kind: "text", text: "fixture answer", turnId: "turn-5" });
  const holder = new DatabaseSync(join(DATA_DIR, "messages.db"));
  holder.exec("BEGIN IMMEDIATE");
  try { recordMemorySettlement("room-sc5", "setup-1", "setup-failed"); } catch { /* the outcome below is what counts */ }
  holder.exec("COMMIT"); holder.close();
  // the terminal transaction drains the held settlement first, then a hook of the same transaction fails and it all rolls back
  store.setSpeechHooks({ attribute: () => undefined, prompt: () => {}, settle: () => { throw new Error("fixture terminal rollback"); }, deleted: () => {} });
  expect(() => store.markTerminalAssistantMessage(bot.threadId, "turn-5", "completed")).toThrow("fixture terminal rollback");
  // the retry timer fires after 1 s: give it two chances
  await sleep(2_500);
  expect({ held: outcome("room-sc5", "setup-1"), own: outcome(bot.threadId, "turn-5") }).toEqual({ held: "setup-failed", own: null });
}, 20_000);
