// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-relprep (MAIN-RULING :14460 on ASTRA :14441), on a booted server: the 1:1 twin of SC12/SC13 (room-setup-settle-lock-1025-api)
// for POST /api/bots/:id/messages. Another writer holds the write lock when the owner presses Stop on a direct thread: the Stop's durable
// speech stop cannot be written, so the thread's speech closes itself until its recovery commits (tts/reply-state.ts invalidate ->
// quarantine). The owner's next words, sent while the lock is still held, wait in the owner write line; when the lock is let go they meet
// that closed speech (the desktop send's speech marker, tts/reply-store.ts acceptPrompt) before the recovery clock's next tick.
// Base 3b3d65fe72 and the staging side of the settlecrash merge (route without ownerSendPastSpeechRecovery): the send is refused (503 "not
// recorded" / 409 speech_unavailable). Fixed (index.ts bot route, the merge's resolution): the recovery takes the owner write line, then the
// same send (its per-request line id) goes through, accepted and stored exactly once, with or without a client send id.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BASE, DESKTOP_HEADERS, desktopApi, home } from "./testing/index-harness.ts";
import { ownConnection } from "./testing/own-connection.ts";

const dbPath = () => join(home, ".murage", "messages.db");
/** Another writer (a second connection, as a routine runner or a second process would be) holds the write lock until release(). */
function holdLock() {
  const holder = new DatabaseSync(dbPath());
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  let open = true;
  return () => { if (open) { open = false; holder.exec("COMMIT"); holder.close(); } };
}
/** Durable acceptances of the words on a thread: user lines with this text and owner_sends rows of the thread, as counts. */
function stored(threadId: string, text: string) {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try {
    const count = (sql: string, ...args: string[]) => Number((reader.prepare(sql).get(threadId, ...args) as { n: number }).n);
    return { lines: count("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user' AND text=?", text), sends: count("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?") };
  } finally { reader.close(); }
}

// BR1 = SC13's twin (no send id: the route's line id is what makes the try after the recovery the same send); BR2 = SC12's twin (a send id)
it.each([["BR1", undefined], ["BR2", "fixture-br2-send-0001"]])("%s an owner send on a 1:1 thread whose speech is recovering after a Stop that met the write lock is accepted and stored once (sendId %s)", async (_row, sendId) => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot as { id: string; threadId: string };
  const text = `fixture ${_row} words during speech recovery`;
  // the speech state has one recovery clock for every thread: a thread an earlier row left closed (a refused send on the base) keeps it
  // ticking at its own phase, so this row starts only once that clock has recovered it and lapsed; this row's Stop then arms it afresh
  await new Promise(resolve => setTimeout(resolve, 2_500));
  const release = holdLock();
  let stop: { status: number; body: any };
  let pending: Promise<{ status: number; body: any }>;
  try {
    // the Stop on the idle direct thread: its durable speech stop meets the lock, so the thread's speech closes itself (quarantine)
    stop = await ownConnection(`${BASE}/api/bots/${bot.id}/interrupt`, "POST", DESKTOP_HEADERS, {});
    // the owner writes at once, the lock still held: the words wait in the owner write line
    pending = ownConnection(`${BASE}/api/bots/${bot.id}/messages`, "POST", DESKTOP_HEADERS, sendId ? { text, sendId } : { text });
    // let go while the send waits (well inside the speech state's 1 s recovery clock), so the send, not the recovery, takes the freed lock
    await new Promise(resolve => setTimeout(resolve, 200));
  } finally { release(); }
  const sent = await pending;
  // setup proof: the Stop's speech stop really met the lock (the thread's speech is closed until its recovery commits)
  expect({ status: stop.status, error: stop.body?.error }).toEqual({ status: 503, error: "durable_stop_failed" });
  // accepted, not refused, stored exactly once, and the receipt names the stored line (the client's id, or the route's line id when it sent none)
  expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode, stored: stored(bot.threadId, text),
    line: { threadId: sent.body?.threadId, text: sent.body?.message?.text, lineId: sendId ? sent.body?.message?.sendId : /^srv-/.test(String(sent.body?.message?.sendId)) } })
    .toEqual({ status: 202, code: undefined, noticeCode: undefined, stored: { lines: 1, sends: 1 }, line: { threadId: bot.threadId, text, lineId: sendId ?? true } });
}, 60_000);
