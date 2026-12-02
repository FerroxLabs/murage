// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (DESIGN-BUSYQUEUE-1025 rev2 section 4, Rule B), on a booted server: an owner send the server has ALREADY accepted
// meets a real write lock (testing/lock-after-commit.ts takes BEGIN IMMEDIATE on a second connection right after the chosen commit).
// The lock is never a refusal: the send is answered 202 queued, then its words land once and a turn runs them, with no further request.
import { readFileSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LOCK_AFTER_COMMIT_SOURCE, turnLog: { replies: ["Fixture reply one.", "Fixture reply two.", "Fixture reply three.", "Fixture reply four."] } });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => {
  // diagnostics only (LAC_DUMP=1): the server's own lines about the lock, printed to the runner's output, never written into the tree
  if (process.env.LAC_DUMP && fixture) process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /lock|busy|BUSY|refus|queued|drain|rror/.test(line)).slice(-150).join("\n") + "\n");
  await fixture?.close();
});
// each row's lock is released before the next row starts
afterEach(async () => {
  // (a W-RESTART lock dies with the server it kills: its holder never logs a release)
  const ids = lockAfterCommitLog(fixture.info.dataDir).filter(line => line.startsWith("taken ")).map(line => line.slice(6)).filter(id => !id.startsWith("W-RESTART-"));
  await expect.poll(() => ids.every(id => lockAfterCommitLog(fixture.info.dataDir).includes(`released ${id}`)), { timeout: 10_000, interval: 100 }).toBe(true);
});

const turnPrompts = () => existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(Boolean).map(line => String(JSON.parse(line).prompt ?? "")) : [];
function rowsFor(threadId: string, text: string, sendId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const lines = db.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user'").all(threadId).map(row => String(row.text)).filter(line => line === text);
    // a finished row may already be pruned; any row still there is started or delivered (never refused, failed, or stuck sending/dispatched/queued)
    const unfinished = db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND send_id=? AND status NOT IN ('started','delivered')").all(threadId, sendId).map(row => String(row.status));
    return { lines: lines.length, unfinished };
  } finally { db.close(); }
}

// pattern = the commit the lock lands right after; the server's NEXT write meets it. W-B1-after / W-B1-noid (lock after the line's commit,
// before admission) are dropped as the design allows: in this fixture the next write after the line's commit is already past admission
// (write-tx.ts:59, the prepared turn), which is Parked P-6; base and tip both answer 202 there and run no turn (r6 ev/tip-2diag.log).
const ROWS = [
  ["W-B1-marker", "INSERT INTO owner_sends", "the dispatched marker"],
  ["W-B1-line", "status='dispatched', dispatched=1", "the line insert"],
] as const;

it.each(ROWS)("%s an accepted owner send whose next write meets a 3 s lock (after %s) is queued, then runs once", async (id, pattern) => {
  const bot = (await api("POST", "/api/bots", { name: `Lock ${id}` })).body.bot;
  const text = `fixture words for ${id}`;
  armLockAfterCommit(fixture.info.dataDir, pattern, 3_000, id);
  await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
  const sendId = `lockafter-${id}`;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  // the seam really fired: a lock was held right after the chosen commit (a GREEN can never come from a missed lock)
  expect(lockAfterCommitLog(fixture.info.dataDir)).toContain(`taken ${id}`);
  expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode }).toEqual({ status: 202, code: undefined, noticeCode: undefined });
  // no further request: the words land once and a turn runs them
  await expect.poll(() => turnPrompts().filter(prompt => prompt.includes(text)).length, { timeout: 20_000, interval: 200 }).toBe(1);
  await expect.poll(() => rowsFor(bot.threadId, text, sendId), { timeout: 10_000, interval: 200 }).toEqual({ lines: 1, unfinished: [] });
}, 60_000);

// the row is still "sending" (lock after acceptance) or already "dispatched" (lock after the marker) when the same send id comes again
it.each([["sending", "INSERT INTO owner_sends"], ["dispatched", "status='dispatched', dispatched=1"]] as const)("W-B1-retry the same send id again while the move to the queue is owed (row %s) is that queued send: one line, one turn", async (state, pattern) => {
  const bot = (await api("POST", "/api/bots", { name: `Lock retry ${state}` })).body.bot;
  const text = `fixture words for W-B1-retry ${state}`;
  const sendId = `lockafter-W-B1-retry-${state}`;
  const id = `W-B1-retry-${state}`;
  armLockAfterCommit(fixture.info.dataDir, pattern, 3_000, id);
  await new Promise(resolve => setTimeout(resolve, 100));
  const first = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect(lockAfterCommitLog(fixture.info.dataDir)).toContain(`taken ${id}`);
  expect(lockAfterCommitLog(fixture.info.dataDir)).not.toContain(`released ${id}`);
  const again = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect([first.status, first.body?.queued, again.status, again.body?.queued, again.body?.unconfirmed]).toEqual([202, true, 202, true, undefined]);
  await expect.poll(() => turnPrompts().filter(prompt => prompt.includes(text)).length, { timeout: 20_000, interval: 200 }).toBe(1);
  await expect.poll(() => rowsFor(bot.threadId, text, sendId), { timeout: 10_000, interval: 200 }).toEqual({ lines: 1, unfinished: [] });
  await new Promise(resolve => setTimeout(resolve, 1_500)); // nothing runs a second time later
  expect(turnPrompts().filter(prompt => prompt.includes(text)).length).toBe(1);
}, 60_000);

// W-RESTART (design section 5, crash contract): the lock is held, the send is answered, and the server is KILLED while the move to the queue
// is still owed (in memory only). Started again on the same data, the words are in the thread or on a visible chip: never gone, never twice.
// Last in the file: it restarts the shared server.
const RESTART_ROWS = [["sending", "INSERT INTO owner_sends"], ["dispatched", "status='dispatched', dispatched=1"]] as const;
it.each(RESTART_ROWS)("W-RESTART the server killed while an accepted send's move is owed (row %s) keeps the words once after the restart", async (state, pattern) => {
  const bot = (await api("POST", "/api/bots", { name: `Lock restart ${state}` })).body.bot;
  const text = `fixture words for W-RESTART ${state}`;
  const sendId = `lockafter-W-RESTART-${state}`;
  const id = `W-RESTART-${state}`;
  armLockAfterCommit(fixture.info.dataDir, pattern, 30_000, id);
  await new Promise(resolve => setTimeout(resolve, 100));
  const first = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  expect(lockAfterCommitLog(fixture.info.dataDir)).toContain(`taken ${id}`);
  const owedState = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(sendId) as { status?: string } | undefined)?.status ?? "none"; } finally { db.close(); }
  };
  const beforeKill = owedState(); // still sending/dispatched: the move to the queue has not committed, it is owed in memory
  // the restarted server must not take the lock again: disarm the seam (a pattern no statement has) before it starts
  armLockAfterCommit(fixture.info.dataDir, "^never matches any statement$", 1, `${id}-off`);
  const child = fixture.child;
  child.kill("SIGKILL");
  await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 10_000, interval: 50 }).toBe(true);
  expect(lockAfterCommitLog(fixture.info.dataDir)).not.toContain(`released ${id}`); // killed while the lock was held and the move owed
  await fixture.restart();
  const outcome = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const lines = db.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user'").all(bot.threadId).filter(row => String(row.text) === text).length;
      const chip = db.prepare("SELECT status FROM owner_sends WHERE send_id=? AND text=? AND status IN ('refused','unconfirmed','failed')").all(sendId, text).length > 0;
      const runs = turnPrompts().filter(prompt => prompt.includes(text)).length;
      return { answered: [first.status, first.body?.queued], beforeKill, kept: lines === 1 || (lines === 0 && chip), runsAtMostOnce: runs <= 1 };
    } finally { db.close(); }
  };
  const want = { answered: [202, true], beforeKill: state, kept: true, runsAtMostOnce: true };
  await expect.poll(outcome, { timeout: 20_000, interval: 200 }).toEqual(want);
  await new Promise(resolve => setTimeout(resolve, 2_000)); // nothing lands or runs a second time later
  expect(outcome()).toEqual(want);
}, 90_000);
