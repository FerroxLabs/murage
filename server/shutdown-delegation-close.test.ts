// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-shutdeleg (MC63 cl-cagererun1222): a restart during a delegation lost the delegated work. On SIGTERM the closing server cancelled the
// teammate's provider setup, the start failed into afterStartFailure, and the closing process spent the hand-off's busy retries on engines that were
// going away and then held it ("Send again / Dismiss") for the owner. Owners: this witness; the fix is server/pending-delegations-schema.ts
// beginDelegationClose (the close latch, called by the server's first close step, server/index.ts beginAppClose and gracefulShutdown) and its readers
// server/handoff-dispatch.ts afterStartFailure and server/index.ts finalizeDelegationWatch.
// Driven through dispatchHandoff, the real hand-off start, with the close beginning inside the provider's start (knobs.duringStart), then a restart
// that keeps only what is on disk (_simulateRestart, _loadPending) and the boot settling.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { _loadPending, _resetPending, _simulateRestart, drainDelegations, onDelegationReceipt, onOwedHandoffReply, queueDelegation, settleStartedDelegations } from "./delegations.ts";
import { dispatchHandoff } from "./handoff-dispatch.ts";
import * as schema from "./pending-delegations-schema.ts";
import { reconcileRoomRequestsAtBoot } from "./room-requests.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { ownerWorld } from "./testing/handoff-worlds.ts";

/** What the server's first close step calls on this build (before the fix the step called holdForReconcile, which only held admission). */
const closeBegins = (): void => { const s = schema as Record<string, unknown>; if (typeof s.beginDelegationClose === "function") (s.beginDelegationClose as () => void)(); else schema.holdForReconcile(); };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(done: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() > deadline) throw new Error("timed out"); await tick(); }
}
const SETUP_CANCELLED = "provider setup was cancelled: the engine registry is closing";
/** The hand-off's row as the closing process left it on disk. */
const parked = (id: string) => {
  const row = database().prepare("SELECT phase, item FROM pending_delegations WHERE id=?").get(id) as { phase: string; item: string } | undefined;
  if (!row) return { queued: false };
  const item = JSON.parse(row.item) as { attempts?: number; heldReason?: string; waitingOnBusy?: boolean };
  return { queued: true, attempts: item.attempts ?? 0, held: item.heldReason ?? null };
};
const heldLines = (thread: string) => Number((database().prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json LIKE '%delegationHeld%'").get(thread) as { n: number }).n);
/** A new process: only the disk is kept, the close latch and the admission holds start over, then the boot settling (server/index.ts boot order). */
async function restart(): Promise<void> {
  _simulateRestart(); _loadPending(); schema._resetOwnerMigration();
  reconcileRoomRequestsAtBoot(database(), Date.now());
  await settleStartedDelegations({ botName: () => "Helper" });
}

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); _resetPending(); schema._resetOwnerMigration(); vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); onDelegationReceipt(undefined); onOwedHandoffReply(undefined); schema._resetOwnerMigration(); _resetPending(); closeDatabase(); });

describe("a close that cuts a hand-off's provider setup (MC63 shutdown-retry trace)", () => {
  it("P. the closing server spends no retry, writes no could-not-start line and holds nothing; the next start runs it exactly once", async () => {
    const w = ownerWorld("owner");
    const id = queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "pick this up after the restart", depth: 0 }, 2).id!;
    // SIGTERM lands while the teammate's provider sets up: the close begins, the setup is cancelled, the start fails
    w.knobs.duringStart = closeBegins;
    w.knobs.failStart = SETUP_CANCELLED;
    await dispatchHandoff(id, { bus: w.bus, approvalBus: w.approvalBus });
    // the closing process asks again as it would for a busy retry (MC63: three attempts against the disposed registry)
    for (let again = 0; again < 3; again++) await dispatchHandoff(id, { bus: w.bus, approvalBus: w.approvalBus });
    expect({ ...parked(id), couldNotStart: w.couldNotStart.length, notices: w.held.length, heldLines: heldLines(w.from.threadId), turns: w.turns.length })
      .toEqual({ queued: true, attempts: 0, held: null, couldNotStart: 0, notices: 0, heldLines: 0, turns: 0 });
    // the next process: the engines answer again
    w.knobs.duringStart = undefined; w.knobs.failStart = undefined;
    // double resume: two boot settlings of the parked row (a start that closed again before it drained), then the drain asked twice
    await restart();
    await restart();
    w.attach();
    drainDelegations(w.bus, w.approvalBus, w.from.threadId);
    await until(() => w.turns.length >= 1);
    drainDelegations(w.bus, w.approvalBus, w.from.threadId);
    await tick(); await tick(); await tick();
    // (a later crash of this started, unsubmitted turn runs it once more by design: boot-settle-108.crash.test.ts dispatch boundaries)
    expect({ turns: w.turns.map((turn) => turn.id), couldNotStart: w.couldNotStart.length, notices: w.held.length }).toEqual({ turns: [id], couldNotStart: 0, notices: 0 });
  });

  it("A. once the close has begun, a hand-off asked for is not started on the closing engines; it waits on disk with no retry spent", async () => {
    const w = ownerWorld("owner");
    closeBegins();
    const id = queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "asked during the close", depth: 0 }, 2).id!;
    await dispatchHandoff(id, { bus: w.bus, approvalBus: w.approvalBus });
    expect({ ...parked(id), couldNotStart: w.couldNotStart.length, notices: w.held.length, turns: w.turns.length })
      .toEqual({ queued: true, attempts: 0, held: null, couldNotStart: 0, notices: 0, turns: 0 });
  });

  it("C. a crash-free failed start with no close (no SIGTERM) is unchanged: it spends its busy retry and says it could not start", async () => {
    const w = ownerWorld("owner");
    const id = queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "no close here", depth: 0 }, 2).id!;
    w.knobs.failStart = SETUP_CANCELLED;
    await dispatchHandoff(id, { bus: w.bus, approvalBus: w.approvalBus });
    expect({ ...parked(id), couldNotStart: w.couldNotStart.length }).toEqual({ queued: true, attempts: 1, held: null, couldNotStart: 1 });
  });
});
