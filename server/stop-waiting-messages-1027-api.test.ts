// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, on a booted server: the owner presses Stop while messages wait behind the running turn, and the write that takes those messages out
// of the line fails (a lock held past the wait, a full disk). Stop still ends the turn at once, and the messages the owner did not keep never
// run by themselves: not when the turn ends, not once writes go through, not after a restart. They stay as chips, and later messages go out.
import { expect, it } from "vitest";
import { allowWrites, api, busy, holdTurn, killAndRestart, linesOf, newBot, promptsWith, refusedCount, refuseNextStart, refuseNotes, refuseWrites, registerOwedWritesFixture, send, sleep, sql, startRefused, statusOf, waitsInLine, endTurn, type FixtureBot } from "./testing/owed-writes-fixture.ts";

registerOwedWritesFixture();
// send-store.ts markStopped
const STOP_MARK = "UPDATE owner_sends SET stopped=1";
// ...and the plain refusal of a noted send (send-store.ts settle), so what holds the message is seen until the Stop's own mark goes through
const STOP_OR_REFUSE = STOP_MARK + "|UPDATE owner_sends SET status=\\?, notice=COALESCE";
const stop = (bot: FixtureBot, queueIds: string[]) => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId, queueIds });

for (const kind of ["lock", "full"] as const) it(`${kind === "lock" ? "a held lock" : "a full disk"} at Stop: the waiting message is not sent when the turn ends, and the next one is`, async () => {
  const bot = await newBot(`Stop on ${kind}`), waiting = `fixture words stopped on ${kind}`, next = `fixture words typed after the stop on ${kind}`;
  await holdTurn(bot, `fixture long work on ${kind}`, `stop-${kind}-01`);
  await waitsInLine(bot, waiting, `stop-${kind}-02`);
  await refuseWrites({ id: `stop-${kind}`, kind, pattern: STOP_OR_REFUSE });
  expect((await stop(bot, [])).status).toBe(200);
  expect(refusedCount(`stop-${kind}`), "setup: the write failed").toBeGreaterThan(0);
  await sleep(4_000);
  expect(promptsWith(waiting), "while the write still fails").toEqual([]);
  expect(await busy(bot), "the Stop ended the turn").toBe(false);
  await allowWrites();
  endTurn();
  expect((await send(bot, next, `stop-${kind}-03`)).status).toBe(202);
  await expect.poll(() => promptsWith(next).length, { timeout: 40_000, interval: 100 }).toBe(1);
  expect({ status: statusOf(`stop-${kind}-02`), prompts: promptsWith(waiting), lines: linesOf(bot.threadId, waiting) }).toEqual({ status: "refused", prompts: [], lines: 0 });
  // the chip is the Stop's, as when the mark is written at once
  expect(sql("SELECT stopped FROM owner_sends WHERE thread_id=? AND status='refused'", bot.threadId)).toEqual([{ stopped: 1 }]);
}, 120_000);

it("the message the owner kept at Stop still runs, and only that one", async () => {
  const bot = await newBot("Stop keeps one"), kept = "fixture words the owner kept", dropped = "fixture words the owner stopped";
  await holdTurn(bot, "fixture long work with two waiting", "stop-keep-01");
  await waitsInLine(bot, dropped, "stop-keep-02");
  const keptId = await waitsInLine(bot, kept, "stop-keep-03");
  await refuseWrites({ id: "stop-keep", kind: "lock", pattern: STOP_MARK });
  expect((await stop(bot, [keptId])).status).toBe(200);
  expect(refusedCount("stop-keep"), "setup: the write failed").toBeGreaterThan(0);
  await sleep(1_000);
  await allowWrites();
  await expect.poll(() => promptsWith(kept).length, { timeout: 45_000, interval: 100 }).toBe(1);
  expect({ status: statusOf("stop-keep-02"), prompts: promptsWith(dropped) }).toEqual({ status: "refused", prompts: [] });
}, 120_000);

it("a kill before the write went through: the stopped message is a chip after the restart, never sent", async () => {
  const bot = await newBot("Stop then kill"), waiting = "fixture words stopped before a kill";
  await holdTurn(bot, "fixture long work before a kill", "stop-kill-01");
  await waitsInLine(bot, waiting, "stop-kill-02");
  await refuseWrites({ id: "stop-kill", kind: "full", all: true, pattern: STOP_MARK });
  await stop(bot, []);
  expect(refusedCount("stop-kill"), "setup: the write failed").toBeGreaterThan(0);
  endTurn();
  await killAndRestart(() => void allowWrites());
  await sleep(3_000);
  expect({ status: statusOf("stop-kill-02"), prompts: promptsWith(waiting), lines: linesOf(bot.threadId, waiting) }).toEqual({ status: "refused", prompts: [], lines: 0 });
}, 120_000);

it("a kill after Stop, the stopped messages already have their lines in the chat (put back in line): none is sent after the restart", async () => {
  const bot = await newBot("Stop a put-back batch"), one = "fixture first put-back words", two = "fixture second put-back words";
  await holdTurn(bot, "fixture long work before the batch", "stop-back-01");
  await waitsInLine(bot, one, "stop-back-02");
  await waitsInLine(bot, two, "stop-back-03");
  // the first start takes both and puts them back; no later start can take them, and the Stop's own mark fails
  await refuseWrites({ id: "stop-back", kind: "full", skip: 2, pattern: "SET status='dispatched', dispatched=1, notice=NULL|" + STOP_MARK });
  refuseNextStart(bot.threadId);
  endTurn();
  await expect.poll(startRefused, { timeout: 20_000 }).toBe(true);
  await expect.poll(() => [statusOf("stop-back-02"), statusOf("stop-back-03")], { timeout: 10_000 }).toEqual(["queued", "queued"]);
  expect([linesOf(bot.threadId, one), linesOf(bot.threadId, two)], "setup: both have their line").toEqual([1, 1]);
  const before = refusedCount("stop-back");
  expect((await stop(bot, [])).status).toBe(200);
  expect(refusedCount("stop-back"), "setup: the write failed").toBeGreaterThan(before);
  await killAndRestart(() => void allowWrites());
  await sleep(4_000);
  expect({ status: [statusOf("stop-back-02"), statusOf("stop-back-03")], prompts: [...promptsWith(one), ...promptsWith(two)] }).toEqual({ status: ["refused", "refused"], prompts: [] });
}, 120_000);

for (const kind of ["lock", "full"] as const) it(`${kind === "lock" ? "a held lock" : "a full disk"}, and the note beside the database fails too: the turn ends, but the Stop does not answer that all is well`, async () => {
  const bot = await newBot(`Stop kept nowhere ${kind}`), waiting = `fixture words kept nowhere ${kind}`;
  await holdTurn(bot, `fixture long work kept nowhere ${kind}`, `stop-none-${kind}-01`);
  await waitsInLine(bot, waiting, `stop-none-${kind}-02`);
  await refuseWrites({ id: `stop-none-${kind}`, kind, pattern: STOP_MARK });
  const notesAgain = refuseNotes();
  let answer: Awaited<ReturnType<typeof stop>>;
  try {
    answer = await stop(bot, []);
    expect(refusedCount(`stop-none-${kind}`), "setup: the write failed").toBeGreaterThan(0);
    await expect.poll(() => busy(bot), { timeout: 10_000 }).toBe(false);
    expect({ status: answer.status, code: answer.body.code }).toEqual({ status: 503, code: "DATABASE_BUSY" });
  } finally { notesAgain(); }
  await allowWrites();
  // Stop pressed again, as the app does by itself on that answer
  expect((await stop(bot, [])).status).toBe(200);
  await sleep(2_000);
  expect({ status: statusOf(`stop-none-${kind}-02`), prompts: promptsWith(waiting) }).toEqual({ status: "refused", prompts: [] });
}, 120_000);
