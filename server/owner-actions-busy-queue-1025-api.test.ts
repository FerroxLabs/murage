// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (FRICTION P5 / F39, SIMPLIFY row 19), the owner routes beside the bot send (W-S5 in
// owner-send-busy-queue-1025-api.test.ts), on a booted server while another connection holds the write lock:
// W-S5-ROOM  POST /api/groups/:id/messages: the owner's room message is accepted and its words are in messages.db (base: bounced).
// W-S5-AGAIN POST /api/bots/:id/send-actions: an owner-clicked Send again waits up to OWNER_BUSY_MS (5 s, was the 1 s synchronous wait)
//            and its replacement send is recorded (base: 409 {code:ERR_SQLITE_ERROR}).
// DESIGN-SENDID-1025 W2/G1/G2: the room send WITHOUT a sendId waits in the same line and is stored ONCE (base: bounced 503); without a lock it
//            is stored as before; a responderId still needs the CALLER's sendId (400).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BASE, DESKTOP_HEADERS, desktopApi, home } from "./testing/index-harness.ts";
import { ownConnection } from "./testing/own-connection.ts";
import { SendStore } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";

const dbPath = () => join(home, ".murage", "messages.db");
/** Another writer (a routine runner, a second process) holds the write lock for holdMs while `send` runs. */
async function underLock<T>(holdMs: number, send: () => Promise<T>): Promise<T> {
  const holder = new DatabaseSync(dbPath());
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  const released = new Promise<void>(resolve => setTimeout(() => { holder.exec("COMMIT"); holder.close(); resolve(); }, holdMs));
  try { return await send(); } finally { await released; }
}
const read = <T>(sql: string, ...args: string[]): T[] => {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try { return reader.prepare(sql).all(...args) as T[]; } finally { reader.close(); }
};

/** Durable acceptances of a room: its user lines, its owner_sends rows and its owner_send requests, as counts. */
const stored = (groupId: string, threadId: string) => {
  const count = (sql: string, id: string) => Number(read<{ n: number }>(sql, id)[0].n);
  return { lines: count("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user'", threadId), sends: count("SELECT COUNT(*) AS n FROM owner_sends WHERE thread_id=?", threadId),
    requests: count("SELECT COUNT(*) AS n FROM room_requests WHERE verb='owner_send' AND group_id=?", groupId) };
};
const idleRoom = async (name: string) => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const created = await desktopApi("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(created.status).toBe(201);
  return { bot, group: created.body.group as { id: string; threadId: string } };
};

// W2 runs first in this file: an earlier test's turn that meets the lock delays this send on the server's one thread, and a send that
// arrives after the lock is gone would pass on the base too (seen: base1 3-file run), so nothing else is writing when W2 takes the lock.
it("W2 an owner room message WITHOUT a sendId that meets a 4500 ms write lock is stored once", async () => {
  const { group } = await idleRoom("Sendid busy room");
  const sent = await underLock(4_500, () => ownConnection(`${BASE}/api/groups/${group.id}/messages`, "POST", DESKTOP_HEADERS, { threadId: group.threadId, text: "fixture sendid room words" }));
  expect({ stored: stored(group.id, group.threadId), status: sent.status }).toEqual({ stored: { lines: 1, sends: 0, requests: 1 }, status: 202 });
}, 30_000);

it("W-S5-ROOM an owner room message that meets a 2000 ms write lock is accepted and its words are in messages.db", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const created = await desktopApi("POST", "/api/groups", { name: "Busy queue room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(created.status).toBe(201);
  const group = created.body.group, text = "fixture busy queue room words", sendId = "busyqueue-room-send-01";
  const sent = await underLock(2_000, () => desktopApi("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text, sendId }));
  expect({ status: sent.status, code: sent.body?.code, noticeCode: sent.body?.noticeCode }).toEqual({ status: 202, code: undefined, noticeCode: undefined });
  const rows = read<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", group.threadId).map(row => String(row.text));
  expect(rows).toEqual([text]);
}, 30_000);

it("W-S5-AGAIN an owner-clicked Send again that meets a 3000 ms write lock records its replacement send", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  const text = "fixture busy queue again words", sendId = "busyqueue-again-send-01";
  // the chip the owner presses: a refused send of this bot's thread, written as the server writes it
  const db = new DatabaseSync(dbPath(), { timeout: 5000 });
  let receipt;
  try {
    const sends = new SendStore(() => db);
    const row = sends.accept({ kind: "bot", ownerId: bot.id, threadId: bot.threadId, sendId, text, fingerprint: sendFingerprint(text), status: "refused", notice: "refused", origin: "desktop" }).row;
    receipt = sends.attemptFor(row)!;
    sends.attempts()!.flushEffects(bot.threadId, sends.bindingFor(row)!.generation, () => {});
  } finally { db.close(); }
  const action = { contract: 1, kind: "resend", actionId: "busyqueue-again-press", replacementSendId: "busyqueue-again-replacement", threadId: bot.threadId, sendId,
    attemptId: receipt.attemptId, receiptRevision: receipt.revision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: false };
  const pressed = await underLock(3_000, () => desktopApi("POST", `/api/bots/${bot.id}/send-actions`, action));
  expect({ status: pressed.status, code: pressed.body?.code, replacementSendId: pressed.body?.replacementSendId }).toEqual({ status: 202, code: undefined, replacementSendId: action.replacementSendId });
  const replacement = read<{ send_id: string }>("SELECT send_id FROM owner_sends WHERE thread_id=? AND send_id=?", bot.threadId, action.replacementSendId);
  expect(replacement.map(row => row.send_id)).toEqual([action.replacementSendId]);
}, 30_000);

it("G1-ROOM an owner room message without a sendId and no lock is stored once (guard)", async () => {
  const { group } = await idleRoom("Sendid free room");
  const sent = await desktopApi("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text: "fixture sendid free words" });
  expect({ stored: stored(group.id, group.threadId), status: sent.status }).toEqual({ stored: { lines: 1, sends: 0, requests: 1 }, status: 202 });
}, 30_000);

it("G2 a responderId without the caller's sendId is still refused 400 and nothing is stored (guard)", async () => {
  const { bot, group } = await idleRoom("Sendid responder room");
  const sent = await desktopApi("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text: "fixture sendid responder words", responderId: bot.id });
  expect({ stored: stored(group.id, group.threadId), status: sent.status }).toEqual({ stored: { lines: 0, sends: 0, requests: 0 }, status: 400 });
}, 30_000);
