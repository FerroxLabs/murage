// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28, on a booted server: a room turn that answers one waiting message of the owner settles that message as it ends. ROOMFINISHTWICE: a full disk
// there threw out of the turn's end after it had marked itself done, so the turn never ended: the room stayed busy and took nothing until a
// restart. The settle is now owed, as under a held lock, and written once there is room.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { allowWrites, api, endTurn, fixture, newRoom, promptsWith, refusedCount, refuseWrites, registerOwedWritesFixture, sleep, sql } from "./testing/owed-writes-fixture.ts";

registerOwedWritesFixture({ roomsQueue: false });

it("a full disk as a room turn settles the message it answers: the room goes on, and nothing runs twice", async () => {
  const id = "pinned-full", room = await newRoom("Pinned"), first = "fixture words that hold the room", text = "fixture pinned words", next = "fixture words after the full disk";
  const say = (words: string, more: object = {}) => api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: words, ...more });
  const attempt = () => sql<{ phase: string }>("SELECT phase FROM send_attempts WHERE thread_id=? AND send_id=?", room.threadId, "fixture-pinned-full-01").map(row => row.phase);
  const hold = () => rmSync(join(fixture.info.dataDir, "prompt-gate"), { force: true });
  hold();
  expect((await say(first)).status).toBe(202);
  await expect.poll(() => promptsWith(first).length, { timeout: 30_000, interval: 50 }).toBe(1);
  const queued = await say(text, { sendId: "fixture-pinned-full-01", responderId: room.botId });
  expect({ status: queued.status, queued: queued.body.queued }, "setup: the message waits").toEqual({ status: 202, queued: true });
  endTurn();
  await expect.poll(() => sql("SELECT 1 FROM messages WHERE thread_id=? AND text='late reply'", room.threadId).length, { timeout: 30_000, interval: 10 }).toBe(1);
  hold(); // the waiting message's own turn stays open until the disk is full
  await expect.poll(() => promptsWith(text).length, { timeout: 30_000, interval: 20 }).toBe(1);
  await refuseWrites({ id, kind: "full", rollback: true, pattern: "UPDATE send_attempts SET phase='terminal'" });
  endTurn();
  await expect.poll(() => refusedCount(id), { timeout: 30_000 }).toBeGreaterThan(0);
  await sleep(1_500);
  expect(attempt(), "setup: the message could not be settled").toEqual(["running"]);
  await allowWrites();
  await expect.poll(attempt, { timeout: 45_000, interval: 250 }).toEqual(["terminal"]);
  expect((await say(next)).status).toBe(202);
  await expect.poll(() => promptsWith(next).length, { timeout: 30_000, interval: 100 }).toBe(1);
  expect(promptsWith(text).length, "one turn for the message, one for the next (whose prompt repeats it)").toBe(2);
  expect(fixture.child.exitCode).toBe(null);
}, 180_000);
