// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FULLDISKREST-1028 (3) and (4), on a booted server: a line Murage already owes, met by a full disk on its later try. (3) A message the bot took
// into its running turn: its line waits for a held lock, then the disk is full. (4) A waiting message whose turn has come: neither its line nor its
// "Not sent" can be written. Before, both were given up: the message stayed "being handed over" and held the chat until a restart.
import { expect, it } from "vitest";
import { allowWrites, busy, endTurn, holdTurn, linesOf, newBot, promptsWith, refusedCount, refuseWrites, registerOwedWritesFixture, send, statusOf, waitsInLine } from "./testing/owed-writes-fixture.ts";

registerOwedWritesFixture();
const LINE = "UPDATE owner_sends SET status=\\?,message_id=\\? WHERE seq="; // the message and its line, one commit
const waits = { timeout: 45_000, interval: 100 };

it("a message taken into a running turn whose line waited for a lock and then met a full disk gets its line, and the chat goes on", async () => {
  const bot = await newBot("Steered", "steers");
  await holdTurn(bot, "steered lead words", "owed-steer-lead");
  await refuseWrites({ id: "steer-lock", pattern: LINE, kind: "lock", all: true });
  const sent = send(bot, "steered owed words", "owed-steer-line");
  await expect.poll(() => refusedCount("steer-lock"), waits).toBeGreaterThan(0);
  const answer = await sent; expect({ status: answer.status, queued: answer.body?.queued === true }, "setup: the bot took it").toEqual({ status: 202, queued: false });
  await refuseWrites({ id: "steer-full", pattern: LINE, kind: "full", all: true });
  await expect.poll(() => refusedCount("steer-full"), waits).toBeGreaterThan(0);
  expect(linesOf(bot.threadId, "steered owed words"), "setup: the line is still owed").toBe(0);
  await allowWrites();
  await expect.poll(() => linesOf(bot.threadId, "steered owed words"), waits).toBe(1);
  endTurn();
  await expect.poll(() => busy(bot), waits).toBe(false);
  expect((await send(bot, "steered next words", "owed-steer-next")).status).toBe(202);
  await expect.poll(() => promptsWith("steered next words").length, waits).toBe(1);
}, 150_000);

it("a waiting message whose line and refusal both met a full disk ends as Not sent, and the chat goes on", async () => {
  const bot = await newBot("Queued");
  await holdTurn(bot, "queued lead words", "owed-queue-lead");
  await waitsInLine(bot, "queued owed words", "owed-queue-line");
  await refuseWrites({ id: "queue-full", pattern: LINE, kind: "full", all: true });
  endTurn();
  await expect.poll(() => refusedCount("queue-full"), waits).toBeGreaterThan(1);
  expect(statusOf("owed-queue-line"), "setup: handed over, with no line and no refusal").toBe("dispatched");
  await allowWrites();
  await expect.poll(() => statusOf("owed-queue-line"), waits).toBe("refused");
  expect(linesOf(bot.threadId, "queued owed words")).toBe(0);
  expect((await send(bot, "queued next words", "owed-queue-next")).status).toBe(202);
  await expect.poll(() => promptsWith("queued next words").length, waits).toBe(1);
}, 150_000);

it("a message whose start met the full disk before it could be recorded as started does not hold the next one", async () => {
  endTurn();
  const bot = await newBot("Started");
  await refuseWrites({ id: "start-full", pattern: "INSERT INTO send_attempt_bindings", kind: "full", all: true });
  const first = await send(bot, "start owed words", "owed-start-line");
  await expect.poll(() => refusedCount("start-full"), waits).toBeGreaterThan(0);
  expect({ answer: first.status, row: statusOf("owed-start-line"), lines: linesOf(bot.threadId, "start owed words") }, "setup: taken, in the chat, its record still open").toEqual({ answer: 202, row: "dispatched", lines: 1 });
  await allowWrites();
  expect((await send(bot, "start next words", "owed-start-next")).status).toBe(202);
  await expect.poll(() => promptsWith("start next words").length, waits).toBe(1);
  expect({ row: statusOf("owed-start-line"), ran: promptsWith("start owed words").filter(prompt => !prompt.includes("start next words")).length }).toEqual({ row: "failed", ran: 0 });
}, 150_000);
