// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-cut1 (MAIN-RULING n4:17674 (4)), on a booted server: an owner send the server has ALREADY accepted meets a real write lock
// held past the busy wait (testing/lock-after-commit.ts takes BEGIN IMMEDIATE on a second connection right after the chosen commit).
// Base 5917bc308d: the lock became a hidden retry (answered 202 "queued", the move to the queue owed in memory by lock-wait.ts until the
// lock went). Fixed: there is no hidden retry; the lock is the ordinary failure the owner sees (the not-recorded answer, the same as any
// other error at that write), no turn runs the words, and no row is left sending, dispatched or queued with nobody working on it (a refusal
// settle that met the same lock is made by the room sweep, MAIN-RULING n4:17787 (1)).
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

// pattern = the commit the lock lands right after; the server's NEXT write meets it.
const ROWS = [
  ["W-B1-marker", "INSERT INTO owner_sends", "the dispatched marker"],
  ["W-B1-line", "status='dispatched', dispatched=1", "the line insert"],
] as const;

it.each(ROWS)("%s an accepted owner send whose next write meets a 3 s lock (after %s) is answered not recorded, never a hidden retry", async (id, pattern) => {
  const bot = (await api("POST", "/api/bots", { name: `Lock ${id}` })).body.bot;
  const text = `fixture words for ${id}`;
  armLockAfterCommit(fixture.info.dataDir, pattern, 3_000, id);
  await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
  const sendId = `lockafter-${id}`;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
  // the seam really fired: a lock was held right after the chosen commit (a GREEN can never come from a missed lock)
  expect(lockAfterCommitLog(fixture.info.dataDir)).toContain(`taken ${id}`);
  // the owner is told at once, as for any other failure at that write (base: 202 queued, the retry hidden in memory)
  expect({ status: sent.status, noticeCode: sent.body?.noticeCode }).toEqual({ status: 503, noticeCode: "notRecorded" });
  // after the lock goes, nothing runs the words behind the owner's back, and no row waits for a worker that does not exist
  await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir).includes(`released ${id}`), { timeout: 10_000, interval: 100 }).toBe(true);
  // the refusal's own settle met the same lock: the room sweep (every 30 s) makes it (MAIN-RULING n4:17787 (1)); before it, the row is still in flight
  const inFlightNow = () => rowsFor(bot.threadId, text, sendId).unfinished.filter(status => ["sending", "dispatched", "queued"].includes(status));
  for (const until = Date.now() + 40_000; inFlightNow().length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 250));
  const inFlight = inFlightNow();
  // and the words are not lost either: they stay as the refused chip (Send again / Dismiss), the same settle as any other failure there
  const chip = rowsFor(bot.threadId, text, sendId).unfinished;
  expect({ turns: turnPrompts().filter(prompt => prompt.includes(text)).length, inFlight, chip }).toEqual({ turns: 0, inFlight: [], chip: ["refused"] });
}, 90_000);
