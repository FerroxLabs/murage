// SPDX-License-Identifier: AGPL-3.0-or-later
// SU04 (SWEEP-1210 uideadend), the phone badge half: "Connections to restore" counted in the push badge with no way to put
// it away. Got it (POST /api/inbox/state {id:"connection:restore",cleared:true} -> updateInboxState) must take it out of the
// badge too, until a newer failing run. The badge is evaluated through the real pushBadge source in server/index.ts (as
// server/inbox-routine-lifecycle.test.ts does) over the maintained aggregate, never a snapshot.
// OPEN (NEXT.md): the phone badge still counts a switched-off or deleted routine; the desktop Inbox row and its count do not.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { initializeInbox, inboxBadgeRequest, updateInboxState, type InboxRoutineRun } from "./inbox.ts";
import { inboxAccessFor, type InboxRosterStore } from "./inbox-access.ts";
import { inboxRollupBadgeAccess, inboxRoutineLifecycle } from "./inbox-routine-lifecycle.ts";
import { RoutineManager } from "./routines.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { ROUTINE_DAY_MS as DAY } from "./inbox-routine-aggregate.ts";
import { bumpMessagesVersion } from "./inbox-version.ts";

let NOW = 1_800_000_000_000;
const cleanups: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function productionBadge(db: DatabaseSync, store: InboxRosterStore, manager: RoutineManager, legacy: () => InboxRoutineRun[]) {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("function pushBadge(): number {"), source.indexOf("\nconst pushOutbox:", source.indexOf("function pushBadge(): number {")))
    .replace("function pushBadge(): number", "function pushBadge()")
    .replaceAll(" as { preparing?: boolean }", "").replaceAll(" as { decisions?: number }", "");
  return new Function("database", "store", "routines", "inboxRoutineRuns", "inboxAccessFor", "inboxRollupBadgeAccess", "inboxBadgeRequest", `let lastPushBadge = 0; ${body}; return pushBadge;`)
    (() => db, store, manager, legacy, inboxAccessFor, inboxRollupBadgeAccess, inboxBadgeRequest) as () => number;
}

async function fixture() {
  vi.spyOn(Date, "now").mockImplementation(() => NOW);
  const dir = mkdtempSync(join(tmpdir(), "murage-su04-badge-")); cleanups.push(() => removeTempDirSync(dir));
  const file = join(dir, "routines.json");
  writeFileSync(file, JSON.stringify({ version: 1, routines: [], runs: [] }));
  const manager = new RoutineManager({ file, now: () => NOW, botState: () => "ready", createTask: () => ({ threadId: "thread" }), startTurn: async () => {} });
  cleanups.push(() => manager.stop());
  // Switched on, next run a month out: only the manual runs below happen.
  const routine = manager.create({ name: "Mail digest", prompt: "Fake only", botId: "bot", target: "bot", runOn: "ember", enabled: true,
    schedule: { type: "once", at: NOW + 30 * DAY }, attachments: [] });
  const db = new DatabaseSync(":memory:"); cleanups.push(() => db.close());
  db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id))");
  initializeInbox(db);
  const store = { isMailboxSealed: () => false, bots: [{ id: "bot", name: "Bot", threadId: "thread" }], groups: [], bot: () => ({ hidden: false }), groupByThread: () => undefined, group: () => undefined,
    botByThread: () => ({ hidden: false }), onChange: () => () => {},
  };
  const legacy = vi.fn(() => manager.listRuns().map(run => ({ runId: run.id, routineId: run.routineId, routineName: run.routineName, threadId: run.threadId,
    status: run.status, at: run.startedAt ?? run.scheduledFor, error: run.error, attention: run.attention })));
  const badge = productionBadge(db, store, manager, legacy);
  badge(); // starts the lifecycle
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(inboxRoutineLifecycle(manager)!.ready).toBe(true);
  const fail = async () => {
    manager.runNow(routine.id);
    await manager.tick();
    manager.failThread("thread", "401 unauthorized");
    bumpMessagesVersion();
  };
  return { manager, badge, db, routine, fail };
}

it("SU04 badge: Got it takes Connections to restore out of the phone badge until a newer failing run", async () => {
  const { badge, db, fail } = await fixture();
  await fail();
  expect(badge(), "a stuck connection counts once").toBe(1);
  NOW += 60_000;
  // The base sha refuses this update (no Got it there); the badge assertion below is the behaviour under test.
  try { updateInboxState(db, { id: "connection:restore", cleared: true } as never, { owner: true, threads: [] }, NOW); } catch { /* base: refused */ }
  bumpMessagesVersion();
  expect(badge(), "SU04 Got it takes the row out of the phone badge").toBe(0);
  NOW += 60_000;
  await fail();
  expect(badge(), "a newer failing run asks again after Got it").toBe(1);
});
