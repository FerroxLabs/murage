// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue (FRICTION P5 / F39, SIMPLIFY row 19), on a booted server: the owner's message is never bounced with
// "Busy for a moment, try again" because another writer holds messages.db. The send waits in the owner write line and is committed
// once the lock is free. GUARD: background work still gives up at its 50 ms budget (database-busy.test.ts keeps that row).
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { desktopApi, home } from "./testing/index-harness.ts";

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
