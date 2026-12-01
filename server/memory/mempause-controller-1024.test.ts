// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-s-memrows (ASTRA n4:10170, OPUS n4:10304 HIGH-3, FABLE n4:10305 HIGH 1). Owners: this witness and the mode check where a capture
// commits (jobs.ts publishMemoryWork) = q1024-s-memrows; the worker controller and its stale requeue = the memory worker lanes; rulings = MAIN.
//
// W-PAUSE-CONTROLLER: the pause crosses the controller's own helper-result handler (worker-controller.ts onWorkerMessage "result" -> deliver
// -> publishMemoryWork -> settleStale -> jobs.ts requeueStaleMemoryWork), not a direct call of publishMemoryWork. The controller claims a
// capture and hands it to its helper (the child here records what it is sent, as in controller-handler.test.ts); the owner pauses through
// the route the Memory screen calls; the helper's finished result then arrives. Nothing may be written, the job goes back to pending with
// no attempt spent, nothing is claimed while paused, and after the resume the same job is handed out again and written.
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { resetParkReconcile, resetParkSweep } from "./park.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { memoryState, setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import type { MemoryWork } from "./worker-protocol.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
type Internals = { child: unknown; ready: boolean; work: MemoryWork | null; onWorkerMessage(child: unknown, message: unknown): void; tick(): void };
let controller: MemoryWorkerController, internals: Internals, sent: MemoryWork[];
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active"); resetParkSweep(); resetParkReconcile();
  sent = [];
  controller = new MemoryWorkerController();
  internals = controller as unknown as Internals;
  const child = Object.assign(new EventEmitter(), {
    kill() { child.emit("exit", 0, null); return true; },
    disconnect() { child.emit("exit", 0, null); },
    send(message: any) { if (message.type !== "index") sent.push(message); return true; },
  });
  internals.child = child;
  internals.ready = true;
});
afterEach(async () => { await controller.stop().catch(() => {}); });

const act = (body: Record<string, unknown>) => memoryOwnerRoute("/api/memory/action", body, ownerMemoryTicket(), ROSTER);
const job = (id: string) => database().prepare("SELECT status,attempts FROM memory_jobs WHERE id=?").get(id) as { status: string; attempts: number };
const written = () => Number((database().prepare("SELECT count(*) AS n FROM memory_records WHERE kind='source'").get() as { n: number }).n);
/** The helper's finished capture of the work it was sent, as the helper process reports it. */
const finished = (work: MemoryWork) => ({ type: "result", result: { id: work.id, leaseGeneration: work.leaseGeneration, status: "complete", nextCursor: work.totalBytes,
  chunks: [{ text: work.text, startByte: 0, endByte: Buffer.byteLength(work.text) }] } });
function handOut(): MemoryWork {
  appendMessage("thread-a", { id: "u1", at: 1, role: "user", kind: "text", text: "The spare key is with the neighbour at number nine." });
  internals.tick();
  expect(sent.length, "setup: the controller claimed the capture and sent it to its helper").toBe(1);
  expect(job(sent[0].id).status, "setup: the job is leased to the controller").toBe("leased");
  return sent[0];
}

it("W-PAUSE-CONTROLLER a capture result that reaches the controller after the owner paused writes nothing, goes back to pending with no attempt spent, and is written after the resume", async () => {
  const work = handOut(), attempts = job(work.id).attempts;
  await act({ action: "configure", mode: "paused" });
  expect(memoryState().mode, "setup: memory is paused").toBe("paused");
  internals.onWorkerMessage(internals.child, finished(work));
  await settle();
  expect({ written: written(), ...job(work.id) }, "the paused result wrote nothing and the controller put the job back with no attempt spent").toEqual({ written: 0, status: "pending", attempts });
  expect(internals.work, "the controller holds no work after the refused result").toBeNull();
  internals.tick(); await settle();
  expect({ sent: sent.length, status: job(work.id).status }, "nothing is claimed or sent to the helper while memory is paused").toEqual({ sent: 1, status: "pending" });
  await act({ action: "configure", mode: "active" });
  // (the controller paces its claims: the tick is asked until the pacing gap has passed)
  await expect.poll(() => { internals.tick(); return sent.map(item => item.id); }, { timeout: 30_000, interval: 100, message: "after the resume the same job is handed to the helper again" }).toEqual([work.id, work.id]);
  internals.onWorkerMessage(internals.child, finished(sent[1]));
  await settle();
  expect({ written: written(), ...job(work.id) }, "and its result is written").toEqual({ written: 1, status: "complete", attempts });
});

it("W-PAUSE-CONTROLLER-ON control: with no pause the helper's result is written through the same handler", async () => {
  const work = handOut(), attempts = job(work.id).attempts;
  internals.onWorkerMessage(internals.child, finished(work));
  await settle();
  expect({ written: written(), ...job(work.id) }, "the result is written").toEqual({ written: 1, status: "complete", attempts });
});
