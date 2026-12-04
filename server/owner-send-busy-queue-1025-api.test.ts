// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (FRICTION P5 / F39, SIMPLIFY row 19), on a booted server: the owner's message is never bounced with
// "Busy for a moment, try again" because another writer holds messages.db. The send waits in the owner write line and is committed
// once the lock is free. GUARD: background work still gives up at its 50 ms budget (database-busy.test.ts keeps that row).
// DESIGN-SENDID-1025: the same holds for a send WITHOUT a sendId (the desktop's option-card answer posts { text } only): the route names
// the send once per request, so it waits in the line and is stored ONCE. Each row counts durable acceptances (user lines, owner_sends rows).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BASE, DESKTOP_HEADERS, desktopApi, home } from "./testing/index-harness.ts";
import { ownConnection } from "./testing/own-connection.ts";

const dbPath = () => join(home, ".murage", "messages.db");
/** Another writer holds the write lock until release() (or holdMs, when given). */
function holdLock(holdMs?: number) {
  const holder = new DatabaseSync(dbPath());
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  let open = true;
  const release = () => { if (open) { open = false; holder.exec("COMMIT"); holder.close(); } };
  const released = holdMs === undefined ? Promise.resolve() : new Promise<void>(resolve => setTimeout(() => { release(); resolve(); }, holdMs));
  return { release, released };
}
/** Durable acceptances of a thread: its user lines and its owner_sends rows, as counts (never owner_sends.text: a started send blanks it). */
function stored(threadId: string) {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try {
    const count = (sql: string) => Number((reader.prepare(sql).get(threadId) as { n: number }).n);
    return { lines: count("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user'"), sends: count("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?") };
  } finally { reader.close(); }
}


// W1 runs first in this file: an earlier test's turn that meets the lock delays this send on the server's one thread, and a send that
// arrives after the lock is gone would pass on the base too (seen: base1 3-file run), so nothing else is writing when W1 takes the lock.
it("W1 an owner send WITHOUT a sendId (the option-card answer's body) that meets a 4500 ms write lock is stored once", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const lock = holdLock(4_500);
  let sent: { status: number; body: any };
  try { sent = await ownConnection(`${BASE}/api/bots/${bot.id}/messages`, "POST", DESKTOP_HEADERS, { text: "fixture card answer words" }); }
  finally { await lock.released; }
  expect({ stored: stored(bot.threadId), status: sent.status }).toEqual({ stored: { lines: 1, sends: 1 }, status: 202 });
}, 30_000);

// 2 s: the plan's row (one retry after the 1 s synchronous wait). 4.5 s: several tries, so the line's loop and its budget are what is proven.
it.each([[2_000, "01"], [4_500, "02"]])("W-S5 an owner send that meets a %i ms write lock is accepted and its words are in messages.db", async (HOLD_MS, n) => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const text = "fixture busy queue words";
  const sendId = `busyqueue-send-00000000${n}`;
  // another writer (a second connection, as a routine runner or a second process would be) holds the write lock for HOLD_MS
  const holder = new DatabaseSync(join(home, ".murage", "messages.db"));
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  const released = new Promise<void>(resolve => setTimeout(() => { holder.exec("COMMIT"); holder.close(); resolve(); }, HOLD_MS));
  let sent: { status: number; body: any };
  try { sent = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text, sendId }); }
  finally { await released; }
  expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode }).toEqual({ status: 202, code: undefined, noticeCode: undefined });
  const reader = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
  try {
    const rows = reader.prepare("SELECT text FROM messages WHERE thread_id=? AND role='user'").all(bot.threadId).map(row => String(row.text));
    expect(rows).toEqual([text]);
  } finally { reader.close(); }
}, 30_000);

it("G1 an owner send without a sendId and no lock is stored once (guard)", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const sent = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "fixture no lock words" });
  expect({ stored: stored(bot.threadId), status: sent.status }).toEqual({ stored: { lines: 1, sends: 1 }, status: 202 });
}, 30_000);

it("G3 a send without a sendId whose lock outlasts the line gets today's notRecorded answer and nothing is stored (guard)", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  // the lock is held until the answer arrives, so the line's last try cannot slip in; the watchdog frees it only if no answer comes. In a full-file
  // run the earlier tests' turns also meet this lock, and their 1 s waits on the server's one thread delay the send's arrival in the line by
  // 10+ s (seen: 13 s), so the line's 30 s ends well after 40 s of test time: the watchdog sits far past that.
  const lock = holdLock();
  const watchdog = setTimeout(lock.release, 90_000);
  let sent: { status: number; body: any };
  try { sent = await ownConnection(`${BASE}/api/bots/${bot.id}/messages`, "POST", DESKTOP_HEADERS, { text: "fixture outlasted words" }); }
  finally { clearTimeout(watchdog); lock.release(); }
  expect({ stored: stored(bot.threadId), status: sent.status, noticeCode: sent.body?.noticeCode }).toEqual({ stored: { lines: 0, sends: 0 }, status: 503, noticeCode: "notRecorded" });
}, 100_000);
