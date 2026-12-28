// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The edges of "a hand-off waits for the end of the turn that made it" that a running server does not show at will: a turn that is over without an
// ending event, an ending that comes late, the shared order, and a removal the database or the disk does not take or give back. (The server: handoff-turn-end-1027-api.test.ts.)
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { _loadPending, _resetPending, _simulateRestart, drainDelegations, findDelegationReceipt, queueDelegation, retryOwedRemovals, sendingTurnStopped, settleEndedSendingTurns, settleQueuedDelegations } from "./delegations.ts";
import { dispatchHandoff } from "./handoff-dispatch.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { drainSharedWork, pumpSharedWork } from "./shared-work.ts";
import { turnEndedByClose } from "./turn-outcome.ts";
import { ownerWorld, sharedWorld } from "./testing/handoff-worlds.ts";

const tick = async () => { for (let n = 0; n < 20; n++) await new Promise<void>(resolve => setImmediate(resolve)); };
const removals = join(DATA_DIR, "handoff-removals.json");
const rows = () => Number((database().prepare("SELECT COUNT(*) AS n FROM pending_delegations").get() as { n: number }).n);
const refuse = () => database().exec("CREATE TRIGGER fixture_refuses BEFORE DELETE ON pending_delegations BEGIN SELECT RAISE(ABORT, 'refused'); END");
const allow = () => database().exec("DROP TRIGGER fixture_refuses");

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); _resetPending(); });
afterEach(() => { _resetPending(); closeDatabase(); });

/** A sender whose turn `live.turn` (its generation is the same word) is running, and hands work over. */
function world() {
  const w = ownerWorld(), live: { turn?: string } = { turn: "one" };
  Object.assign(w.bus, { turnOf: () => live.turn, sendingTurnLive: (_thread: string, _turn: string | null, generation?: string) => generation === live.turn });
  const handOver = () => queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "work", depth: 0, sourceGeneration: live.turn! }, 2).id!;
  return { ...w, live, handOver, thread: w.from.threadId };
}

it.each([["is over without saying so", false, 1], ["was stopped and never said it ended", true, 0]])("a turn that %s does not hold its hand-off for ever", async (_how, stopped, runs) => {
  const w = world();
  w.handOver();
  // however often the queue is looked at while the turn runs, nothing starts
  for (let n = 0; n < 3; n++) { settleEndedSendingTurns(w.bus, w.approvalBus); drainDelegations(w.bus, w.approvalBus, w.thread); }
  await tick();
  expect(w.turns).toHaveLength(0);
  if (stopped) sendingTurnStopped(w.thread, "one");
  delete w.live.turn;
  settleEndedSendingTurns(w.bus, w.approvalBus); await tick();
  expect(w.turns, "the ending event still on its way comes first").toHaveLength(0);
  settleEndedSendingTurns(w.bus, w.approvalBus); await tick();
  expect(w.turns).toHaveLength(runs);
  if (stopped) expect(rows()).toBe(0);
});

it("the late ending of an earlier turn leaves the hand-offs of the running one waiting", async () => {
  const w = world();
  w.live.turn = "two";
  w.handOver();
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: true, turnId: "one" }, w.from.id); await tick();
  expect(w.turns).toHaveLength(0);
  delete w.live.turn;
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: true, turnId: "two" }, w.from.id); await tick();
  expect(w.turns).toHaveLength(1);
});

it("with neither the database nor the disk writable a stopped turn's hand-off stays back, and is kept over a restart from the first write that lands", async () => {
  const w = world(), id = w.handOver();
  refuse();
  mkdirSync(removals); // nothing can be written there
  delete w.live.turn;
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: false, turnId: "one" }, w.from.id);
  drainDelegations(w.bus, w.approvalBus, w.thread); void dispatchHandoff(id); await tick();
  expect(w.turns).toHaveLength(0);
  rmdirSync(removals);
  retryOwedRemovals(w.bus);
  expect(existsSync(removals)).toBe(true);
  _simulateRestart(); _loadPending(); w.attach();
  drainDelegations(w.bus, w.approvalBus, w.thread); await tick();
  expect(w.turns).toHaveLength(0);
  allow();
  retryOwedRemovals(w.bus);
  expect(rows()).toBe(0);
  expect(findDelegationReceipt(id)).toMatchObject({ status: "dropped" });
  expect(existsSync(removals)).toBe(false);
});

/** Iris is shared; Sales's running turn has handed work to her, and another request of the same team stands behind it. */
function teamWorld() {
  const w = sharedWorld(), live = { on: true };
  Object.assign(w.bus, { turnOf: () => live.on ? "one" : undefined, sendingTurnLive: () => live.on });
  const first = queueDelegation(w.bus, w.sales, { toBotId: w.iris.id, message: "wait", depth: 0, sourceGeneration: "one" }, 2).id!;
  const behind = w.handoff("behind").id;
  // the order is by the time a request was made: two made in the same millisecond have none
  database().prepare("UPDATE room_requests SET created_at=created_at+1 WHERE id=?").run(behind);
  const end = (ok: boolean) => { live.on = false; settleQueuedDelegations(w.bus, w.approvalBus, w.sales.threadId, { ok, turnId: "one" }, w.sales.id); };
  return { ...w, first, behind, end };
}

it("team work keeps its order: what stands behind a hand-off that waits for its turn starts after it, and the end of that turn starts it at once", async () => {
  const w = teamWorld();
  drainSharedWork(w.iris.id); await tick();
  expect(w.turns).toHaveLength(0);
  w.end(true); await tick();
  expect(w.turns.map(turn => turn.id)).toEqual([w.first]);
  w.crash();
  database().prepare("UPDATE room_requests SET state='done', finished_at=5 WHERE id=?").run(w.first);
  pumpSharedWork(); await tick();
  expect(w.turns.map(turn => turn.id)).toEqual([w.first, w.behind]);
});

it("team work: a hand-off whose turn failed leaves the order, and the next request of the team starts", async () => {
  const w = teamWorld();
  drainSharedWork(w.iris.id); await tick();
  w.end(false);
  pumpSharedWork(); await tick();
  expect(w.turns.map(turn => turn.id)).toEqual([w.behind]);
});

it.each([["failed", { ok: false }], ["stopped", { ok: true, stopReason: "cancelled" }]])("the late ending of an earlier turn that %s removes no hand-off of the running one", async (_how, ending) => {
  const w = world(), earlier = w.handOver();
  w.live.turn = "two";
  const newer = w.handOver();
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ...ending, turnId: "one" }, w.from.id); await tick();
  expect(findDelegationReceipt(earlier)).toMatchObject({ status: "dropped" });
  expect(findDelegationReceipt(newer)).toBeNull();
  expect(w.turns).toHaveLength(0);
  delete w.live.turn;
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: true, turnId: "two" }, w.from.id); await tick();
  expect(w.turns.map(turn => turn.id)).toEqual([newer]);
});

it("a turn that fails leaves the hand-off an earlier, finished turn made waiting for its start", async () => {
  const w = world(), earlier = w.handOver();
  delete w.live.turn;
  w.knobs.capacity = false; // the earlier turn succeeded; nothing can start yet
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: true, turnId: "one" }, w.from.id); await tick();
  w.live.turn = "two";
  const own = w.handOver();
  delete w.live.turn;
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: false, turnId: "two" }, w.from.id); await tick();
  expect(findDelegationReceipt(own)).toMatchObject({ status: "dropped" });
  expect(findDelegationReceipt(earlier)).toBeNull();
  expect(rows()).toBe(1);
});

it("Stop, then quit at once: an engine that ends the stopped turn as interrupted (Muse) is a stopped turn at the next start", async () => {
  const w = world(), id = w.handOver();
  sendingTurnStopped(w.thread, "one");
  // what Muse reports then (drivers/muse-code.stop-nonacp.test.ts, M3 stopFirst): the server reads it as its own close and settles nothing
  expect(turnEndedByClose({ ok: false, stopReason: "interrupted" }, true)).toBe(true);
  delete w.live.turn;
  _simulateRestart(); _loadPending(); w.attach();
  retryOwedRemovals(w.bus);
  drainDelegations(w.bus, w.approvalBus, w.thread); await tick();
  expect(w.turns).toHaveLength(0);
  expect(findDelegationReceipt(id)).toMatchObject({ status: "dropped" });
});

it.each([["cut off", '[{"id":"'], ["empty", ""], ["of another shape", '{"a":1}'], ["with a line that says nothing", '[{"id":7}]']])("a removal file that is %s: what it could name is held and the owner is told, the rest starts", async (_how, content) => {
  const w = world(), other = w.store.createBot(), unsure = w.handOver();
  delete w.live.turn;
  // this one has outlived its turn already (its teammate was busy), so no Stop can be owed for it
  w.live.turn = "two";
  const waited = queueDelegation(w.bus, other, { toBotId: w.target.id, message: "older", depth: 0 }, 2).id!;
  delete w.live.turn;
  database().prepare("UPDATE pending_delegations SET phase='busy', retry_at=0, item=json_set(item,'$.attempts',1) WHERE id=?").run(waited);
  writeFileSync(removals, content);
  _simulateRestart(); _loadPending(); w.attach();
  // a second start before anything was drained still knows
  _simulateRestart(); _loadPending(); w.attach();
  retryOwedRemovals(w.bus);
  for (const thread of [w.thread, other.threadId]) drainDelegations(w.bus, w.approvalBus, thread);
  await tick();
  expect(w.turns.map(turn => turn.id)).toEqual([waited]);
  expect(w.held).toEqual([{ id: unsure, text: "This didn't start for @Helper. Send again or dismiss it." }]);
  // new work is not concerned, and the file goes once every hand-off it could name is held
  w.live.turn = "three"; const fresh = w.handOver(); delete w.live.turn;
  settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: true, turnId: "three" }, w.from.id); await tick();
  expect(w.turns.map(turn => turn.id)).toEqual([waited, fresh]);
  expect(existsSync(removals)).toBe(false);
});

it.each([["only its closing text was cut off", { closingTextCut: true as const }, 1], ["a step of it was cut off", {}, 0]])("a turn of which %s: the hand-off it queued runs only when it is whole", async (_what, cut, runs) => {
  const w = world();
  w.handOver();
  delete w.live.turn;
  expect(settleQueuedDelegations(w.bus, w.approvalBus, w.thread, { ok: false, stopReason: "max_tokens", turnId: "one", ...cut }, w.from.id)).toBe(runs ? "drained" : "discarded"); await tick();
  expect(w.turns).toHaveLength(runs);
  expect(rows()).toBe(runs);
});
