// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-vacpace FORGET-AT-ONCE (MAIN-RULING 2026-12-04T01:16:48Z (2): privacy must not wait on cleanup): the idle closing walk is now paced
// to 256 KiB of log a minute (revoke-budget.ts REVOKE_IDLE_CLOSING), so a backlog can take hours of idle minutes to close. A Forget made
// while that walk waits on its byte pace is honoured at once: the next recall (searchMemory and the turn's bundle) leaves the forgotten
// memory out and keeps its sibling, before the paced walk commits again. Entered through the Memory screen's own route (memoryOwnerRoute
// "/api/memory/action" forget) on the app's messages.db, with the real revoke runner walking an unrelated backlog on an idle minute.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { forgottenMessagesHook } from "./forgotten-messages-hook.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { ioBudget } from "./io-budget.ts";
import { approveMemory, ownerMemoryTicket, saveMemoryCandidate } from "./memory/authority.ts";
import { buildMemoryBundle } from "./memory/bundle.ts";
import { captureSource } from "./memory/capture.ts";
import { captureWork } from "./memory/chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./memory/jobs.ts";
import * as runner from "./memory/memory-revocation.ts";
import { LineageAllowance } from "./memory/replay-lineage.ts";
import { noteRevokeClosing, resetRevokeWriteBudget, revokeIdleClosingWaitMs, setRevokeBudgetClock } from "./memory/revoke-budget.ts";
import * as marker from "./memory/revoke-marker.ts";
import { searchMemory, type MemorySearchBridge } from "./memory/search.ts";
import { setMemoryCaptureRoster } from "./memory/capture-scope.ts";
import { onMemoryMessagesForgotten } from "./memory/forget.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { memoryOwnerRoute } from "./memory/settings.ts";
import { fixtureMemoryAccess as memoryAccess } from "./testing/recall-access-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

const NOW = Date.now() - 3_600_000;
const THREAD = "finch-direct";
const roster: MemoryRoster = { bots: [{ id: "finch", threadId: THREAD }], groups: [] };
const BACKLOG = 900, BACKLOG_NODES = 2000;
useOutsideStoreFixture();

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
  resetRevokeWriteBudget();
  onMemoryMessagesForgotten(forgottenMessagesHook({
    roster: () => roster,
    messageAt: (db, thread, id) => (db.prepare("SELECT at FROM messages WHERE thread_id=? AND id=?").get(thread, id) as { at?: number } | undefined)?.at,
    fluxForgetOwed: () => {},
  }));
});
afterEach(() => {
  runner.stopMemoryRevocation(); noteRevokeClosing(false);
  vi.restoreAllMocks(); vi.useRealTimers(); setRevokeBudgetClock(); resetRevokeWriteBudget();
  onMemoryMessagesForgotten(null);
});

/** An earlier owner deletion still closing on the app's store (the copy's 1.0.24 backlog shape): its job in the mark phase, a pending
 * window over threads that are not this bot's, and BACKLOG_NODES line nodes still to mark, far more than one paced idle minute closes. */
function closingBacklog(): void {
  const db = database();
  db.exec("BEGIN");
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'thread',?,1,1,'mark','','active')").run(BACKLOG, JSON.stringify({ cause: "delete-conversation" }));
  db.prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('backlog-thread',1,?)").run(BACKLOG);
  for (let i = 0; i < BACKLOG_NODES; i++) marker.enqueueNode(db, BACKLOG, { kind: "line", threadId: `backlog-${String(i).padStart(5, "0")}`, lsn: 10 + (i % 8) });
  db.exec("COMMIT");
}
const backlogStands = () => Boolean(database().prepare("SELECT 1 FROM memory_deny_pending WHERE revoke_id=?").get(BACKLOG));
async function advance(ms: number, step = 50): Promise<void> {
  for (let left = ms; left > 0; left -= step) { await vi.advanceTimersByTimeAsync(Math.min(step, left)); await new Promise<void>(resolve => setImmediate(resolve)); }
}

it("FORGET-AT-ONCE: a Forget made while the idle closing walk waits on its 256 KiB/min pace is honoured by the very next recall, before the walk commits again", async () => {
  const db0 = database();
  const source = `message:${THREAD}:m-cat`;
  db0.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(THREAD, "m-cat", NOW, "My cat is named Juniper. The plant on my desk is a fern.", JSON.stringify({ id: "m-cat", role: "user", kind: "text", at: NOW }));
  captureSource(db0, { id: source, threadId: THREAD, messageId: "m-cat", kind: "text", speaker: "owner", outcome: "recorded", text: "My cat is named Juniper. The plant on my desk is a fern." });
  for (let work = claimMemoryJob("fao"); work; work = claimMemoryJob("fao")) publishMemoryWork(work, "fao", captureWork(work));
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const cat = saveMemoryCandidate("My cat is named Juniper.", [{ sourceId: source, revision: 1, startByte: 0, endByte: 24 }], "k1", access);
  const fern = saveMemoryCandidate("The plant on my desk is a fern.", [{ sourceId: source, revision: 1, startByte: 25, endByte: 56 }], "k2", access);
  approveMemory(ownerMemoryTicket(), cat, 1); approveMemory(ownerMemoryTicket(), fern, 1);
  closingBacklog();

  // the real runner on an idle minute (io-budget.ts idleQuiet), no live turn: idle closing work, paced (revokeIdleClosingWaitMs)
  vi.spyOn(ioBudget, "admissionIdle").mockReturnValue(true);
  vi.spyOn(ioBudget, "nextAdmissionMs").mockReturnValue(37_000);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); setRevokeBudgetClock();
  const stats = runner.memoryRevocationStats as Record<string, number>;
  const waits0 = stats.idleClosingWaits ?? 0, slices0 = stats.idleClosingSlices ?? 0;
  runner.wakeMemoryRevocation(() => database(), { busy: () => false, sliceMs: 1 });
  for (let i = 0; i < 240 && (stats.idleClosingWaits ?? 0) === waits0; i++) await advance(500);
  expect((stats.idleClosingSlices ?? 0) - slices0, "the idle closing walk committed before the Forget").toBeGreaterThan(0);
  expect((stats.idleClosingWaits ?? 0) - waits0, "the idle closing walk now waits on its byte pace").toBeGreaterThan(0);
  expect(backlogStands(), "the backlog is still closing").toBe(true);

  // the owner forgets one of the two memories on the Memory screen, while the pace holds the walk
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "record", id: cat }, ownerMemoryTicket(), roster);
  const holdMs = revokeIdleClosingWaitMs();
  const slicesAtForget = stats.idleClosingSlices ?? 0;

  // the next turn's recall, at once (no fake time passes): full search over every record the store holds, and the bot's turn bundle
  const every = database().prepare("SELECT id, version FROM memory_records").all() as Array<{ id: string; version: number }>;
  const bridge: MemorySearchBridge = { search: async () => ({ hits: every.map(hit => ({ ...hit, score: 1, lexical: true })), vectorRows: 0, coverageComplete: true }) };
  registry.begin("finch", THREAD, "g2");
  const reader = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g2", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const found = await searchMemory("cat named plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof searchMemory>[3]);
  const bundle = (await buildMemoryBundle("cat named plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof buildMemoryBundle>[3])).text;
  const ids = found.hits.map(hit => hit.id);

  // the pace still held the walk through the recall: no idle closing commit between the Forget and the answer, and the backlog stands
  expect({ holdMs: holdMs > 0, slices: (stats.idleClosingSlices ?? 0) - slicesAtForget, backlog: backlogStands() }, "the walk was still held by its pace when recall answered")
    .toEqual({ holdMs: true, slices: 0, backlog: true });
  expect({ cat: ids.includes(cat), words: JSON.stringify(found.hits).includes("Juniper"), bundle: bundle.includes("Juniper"), fern: ids.includes(fern), fernBundle: bundle.includes("fern") }, "recall leaves the forgotten memory out at once and keeps its sibling")
    .toEqual({ cat: false, words: false, bundle: false, fern: true, fernBundle: true });
}, 120_000);
