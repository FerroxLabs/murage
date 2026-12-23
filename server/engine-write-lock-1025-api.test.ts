// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-releasebusy (MAIN-RULING :14516 on QUESTION :14501), on a booted server: another writer (a routine runner, a second process)
// takes the messages.db write lock right after the release transaction that hands an owner send's prompt to the engine's stdin commits
// (memory/release-transaction.ts, the bytes are queued inside it; the write callback comes after) (testing/lock-after-commit.ts, a REAL BEGIN IMMEDIATE on a second connection, held by a worker until this test lets it go). On a warm
// session the attempt is already linked to the engine's turn (turn.started comes before the write, drivers/claude.ts startLiveTurn), so the
// stdin write callback records the delivery evidence (drivers/claude.ts done -> attemptWritten -> index.ts directAttemptWrite -> the
// attempt's acknowledge inside the replay eligibility transaction, memory/fresh-replay-session.ts ownEligibilityChange).
// Base 7ef7ad8279: that transaction met the lock inside the write callback, which nobody awaits: an uncaughtException, and the server exited
// (the relprep bot-route repro's BRa/10). Fixed: the callback's records wait in the owner write line; the server keeps answering during the
// hold, and after the release the send's attempt is acknowledged as submitted and then settled (a settle that ran first would freeze it
// 'uncertain'). Its outcome is not pinned: the dispatch's own accept step meets the same hold and may fail the turn, fail-closed and handled.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("EW a write lock that lands between the attempt's link and the engine write callback", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const health = () => fetch(`${fixture.info.url}/api/health`).then(response => response.status, () => "gone" as const);
  const attempt = (threadId: string, sendId: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return db.prepare("SELECT phase, delivery FROM send_attempts WHERE thread_id=? AND send_id=?").get(threadId, sendId) as { phase: string; delivery: string } | undefined; }
    finally { db.close(); }
  };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LOCK_AFTER_COMMIT_SOURCE, turnLog: { replies: ["Fixture reply one.", "Fixture reply two."] } });
    const proof = await fetch(`${fixture.info.url}/api/desktop-secret`).then(response => response.json()) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => {
    // diagnostics only (LAC_DUMP=1): the server's own lines about the lock and the turn, printed to the runner's output, never written into the tree
    if (process.env.LAC_DUMP && fixture) process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /lock|busy|BUSY|turn|settle|rror|fail/.test(line)).slice(-120).join("\n") + "\n");
    await fixture?.close();
  });

  it("EW1 the engine write callback meets the lock: the server keeps running and the send is linked, submitted and settled once the lock goes", async () => {
    const id = "EW1";
    const bot = (await api("POST", "/api/bots", { name: "Lock engine write" })).body.bot as { id: string; threadId: string };
    const sendId = "fixture-ew1-send-0002";
    // setup: a first send with no lock leaves the thread's engine session warm
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture words for EW1 warm-up", sendId: "fixture-ew1-send-0001" })).status).toBe(202);
    for (const until = Date.now() + 20_000; attempt(bot.threadId, "fixture-ew1-send-0001")?.phase !== "terminal" && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    expect(attempt(bot.threadId, "fixture-ew1-send-0001")).toEqual({ phase: "terminal", delivery: "submitted" });
    // the lock lands right after the second send's release transaction (the Claude driver's prompt write) commits, and stays until released below
    armLockAfterCommit(fixture.info.dataDir, "^BEGIN IMMEDIATE$", 0, id, "releaseTransaction[\\s\\S]*drivers/claude\\.ts");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture words for EW1", sendId });
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`), { timeout: 20_000, interval: 50 }).toBe(true);
    // held well past the serving thread's one synchronous wait (DEFAULT_BUSY_MS 1 s): the write callback's records have met the lock by now
    await new Promise(resolve => setTimeout(resolve, 2_500));
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    // (a holder dies with a server that exits: it then never logs its release)
    for (const until = Date.now() + 5_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`released ${id}`) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 50));
    // wait (bounded) for the turn to end (completed, or failed by the dispatch's own accept step under the hold); the verdict is the one assertion below
    for (const until = Date.now() + 20_000; attempt(bot.threadId, sendId)?.phase !== "terminal" && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    const settled = attempt(bot.threadId, sendId);
    // the server's own log: an uncaught exception after the hold (none on the fix), named by its error and the transaction it came from
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.indexOf("uncaughtException"), tail = at < 0 ? "" : log.slice(at);
    const crash = at < 0 ? "none" : `${/database is locked/.test(tail) ? "SQLITE_BUSY" : "other"}${/fresh-replay-session\.ts:\d+/.test(tail) ? " at fresh-replay-session.ts" : ""}`;
    expect({ sent: sent.status, healthDuringHold, healthAfter: await health(), crash, settled }).toEqual({ sent: 202, healthDuringHold: 200, healthAfter: 200, crash: "none", settled: { phase: "terminal", delivery: "submitted" } });
  }, 90_000);
});
