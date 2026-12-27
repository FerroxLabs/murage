// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, on a booted server: messages that waited behind a running turn have their lines in the chat and are being started, the start is
// told to wait a moment, and the write that puts them back in line fails (steer-queue.ts settleStart). They go back all together or not at
// all, that write is tried again, nothing passes them, and they run once, in order.
import { expect, it } from "vitest";
import { allowWrites, api, endTurn, holdTurn, linesOf, newBot, promptsWith, refusedCount, refuseNextStart, refuseWrites, registerOwedWritesFixture, send, sleep, sql, startRefused, statusOf, waitsInLine } from "./testing/owed-writes-fixture.ts";

registerOwedWritesFixture();
// send-store.ts requeueStarted
const PUT_BACK = "SET status='queued', dispatched=0, existing_message_id=\\?, text=\\?, prompt=";

for (const [kind, skip] of [["lock", 0], ["full", 1]] as const) it(`${kind === "lock" ? "a held lock at the first message" : "a full disk at the second message"}: both run once, in order, before a later one`, async () => {
  const bot = await newBot(`Put back ${kind}`), one = `fixture first ${kind} words`, two = `fixture second ${kind} words`, later = `fixture later ${kind} words`;
  await holdTurn(bot, `fixture work before ${kind}`, `back-${kind}-01`);
  await waitsInLine(bot, one, `back-${kind}-02`);
  await waitsInLine(bot, two, `back-${kind}-03`);
  await refuseWrites({ id: `back-${kind}`, kind, skip, pattern: PUT_BACK });
  refuseNextStart(bot.threadId);
  endTurn();
  await expect.poll(startRefused, { timeout: 20_000 }).toBe(true);
  await expect.poll(() => refusedCount(`back-${kind}`), { timeout: 10_000 }).toBeGreaterThan(0);
  // both or none
  expect.soft([statusOf(`back-${kind}-02`), statusOf(`back-${kind}-03`)]).toEqual(["started", "started"]);
  expect((await send(bot, later, `back-${kind}-04`)).status).toBe(202);
  await sleep(1_500);
  expect.soft(promptsWith(later), "a later message never passes them").toEqual([]);
  await allowWrites();
  await expect.poll(() => promptsWith(later).length, { timeout: 45_000, interval: 100 }).toBe(1);
  const ran = promptsWith(two);
  expect(ran.length).toBe(1);
  expect(promptsWith(one)).toEqual(ran);
  expect(ran[0]!.indexOf(one)).toBeLessThan(ran[0]!.indexOf(two));
  expect([linesOf(bot.threadId, one), linesOf(bot.threadId, two)]).toEqual([1, 1]);
}, 120_000);

it("a start that failed, whose own close cannot be written: the chat goes on once writes go through", async () => {
  // a plain failure of the start is settled "failed" (steer-queue.ts fail); the same write is owed there
  const bot = await newBot("Failed start"), waiting = "fixture words whose start fails", later = "fixture words after the failed start";
  await holdTurn(bot, "fixture work before the failed start", "fail-01");
  await waitsInLine(bot, waiting, "fail-02");
  refuseNextStart("fail:" + bot.threadId);
  endTurn();
  await expect.poll(startRefused, { timeout: 20_000 }).toBe(true);
  await refuseWrites({ id: "fail", kind: "full", pattern: "UPDATE owner_sends SET status=\\?, notice=COALESCE" });
  await expect.poll(() => refusedCount("fail"), { timeout: 10_000 }).toBeGreaterThan(0);
  await allowWrites();
  expect((await send(bot, later, "fail-03")).status).toBe(202);
  await expect.poll(() => promptsWith(later).length, { timeout: 45_000, interval: 100 }).toBe(1);
  expect({ status: statusOf("fail-02"), prompts: promptsWith(waiting) }).toEqual({ status: "failed", prompts: [] });
}, 120_000);

it("the chat is deleted while its message cannot be put back: nothing of it reaches the message another chat then accepts", async () => {
  // SQLite gives the number of a deleted newest row to the next one: the write still owed belongs to the deleted row only
  const bot = await newBot("Deleted chat"), between = await newBot("Between"), other = await newBot("Other chat"), gone = "fixture words of the deleted chat", words = "fixture words of the other chat";
  const newest = (threadId: string) => sql<{ seq: number }>("SELECT seq FROM owner_sends WHERE thread_id=? ORDER BY seq DESC LIMIT 1", threadId)[0]?.seq;
  await holdTurn(bot, "fixture work before the delete", "gone-01");
  expect((await send(between, "fixture words between", "gone-02")).status).toBe(202);
  await waitsInLine(bot, gone, "gone-03");
  const seq = newest(bot.threadId);
  await refuseWrites({ id: "gone", kind: "lock", pattern: PUT_BACK });
  refuseNextStart(bot.threadId);
  endTurn();
  await expect.poll(startRefused, { timeout: 20_000 }).toBe(true);
  // the write is tried again every 2 s by now: right after a try, the chat goes and the next message comes
  await expect.poll(() => refusedCount("gone"), { timeout: 15_000 }).toBeGreaterThan(4);
  const tried = refusedCount("gone");
  await expect.poll(() => refusedCount("gone"), { timeout: 10_000, interval: 20 }).toBeGreaterThan(tried);
  const removed = await api("DELETE", `/api/bots/${bot.id}/tasks/${bot.threadId}`);
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  await holdTurn(other, words, "gone-04");
  expect(newest(other.threadId), "setup: the number is used again").toBe(seq);
  await expect.poll(() => statusOf("gone-04"), { timeout: 10_000 }).toBe("started");
  await allowWrites();
  await sleep(3_000);
  expect(sql("SELECT status, text FROM owner_sends WHERE thread_id=?", other.threadId)).toEqual([{ status: "started", text: "" }]);
  endTurn();
  await sleep(3_000);
  expect({ gone: linesOf(other.threadId, gone), own: linesOf(other.threadId, words), prompts: promptsWith(gone).length, ran: promptsWith(words).length }).toEqual({ gone: 0, own: 1, prompts: 0, ran: 1 });
}, 120_000);
