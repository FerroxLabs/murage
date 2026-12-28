// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28, on a booted server: a room member's turn is over, and the disk is full just as its end is written. ROOMTURNREDO: the request stayed
// `running` with nobody standing for it, so the room sweep took it for a stranded one and ran the finished turn again, its actions with it.
// The end is now owed and written once there is room; until then the room is free and nothing runs twice.
import { expect, it } from "vitest";
import { allowWrites, api, endTurn, newRoom, promptsWith, refusedCount, refuseWrites, registerOwedWritesFixture, sleep, sql } from "./testing/owed-writes-fixture.ts";
import { fixture } from "./testing/owed-writes-fixture.ts";
import { rmSync } from "node:fs";
import { join } from "node:path";

/** One room sweep (30 s) and room for a loaded machine. */
const SWEEP = 45_000;
type Room = Awaited<ReturnType<typeof newRoom>>;
const holdRoom = () => rmSync(join(fixture.info.dataDir, "prompt-gate"), { force: true });
const say = (room: Room, text: string, more: object = {}) => api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, ...more });
const turns = (room: Room) => sql<{ state: string }>("SELECT state FROM room_requests WHERE verb='room_turn' AND target_thread_id=? ORDER BY created_at", room.threadId).map(row => row.state);

registerOwedWritesFixture();

for (const when of ["at once", "after a sweep"]) it(`a finished room turn whose end meets a full disk never runs again; the next message (${when}) is its own turn`, async () => {
  const id = `end-${when.length}`, room = await newRoom(`End ${when.length}`), text = `fixture room words ${id}`, next = `fixture next room words ${id}`;
  holdRoom();
  expect((await say(room, text)).status).toBe(202);
  await expect.poll(() => promptsWith(text).length, { timeout: 30_000, interval: 50 }).toBe(1);
  // the request's end, and only that, finds no room: SQLite ends the whole transaction, as it does on a full disk
  await refuseWrites({ id, kind: "full", rollback: true, pattern: "UPDATE room_requests SET state=\\?, finished_at" });
  endTurn();
  await expect.poll(() => refusedCount(id), { timeout: 30_000 }).toBeGreaterThan(0);
  await sleep(1_500);
  expect(turns(room), "setup: the end of the turn could not be written").toEqual(["running"]);
  if (when === "after a sweep") {
    await sleep(32_000); // the sweep looks for stranded requests while the end is still owed
    expect(promptsWith(text).length, "the finished turn ran again").toBe(1);
  }
  await allowWrites();
  if (when === "after a sweep") {
    await expect.poll(() => turns(room), { timeout: SWEEP, interval: 250 }).toEqual(["done"]);
  }
  expect((await say(room, next)).status).toBe(202);
  // its own turn: the room is free although the last turn's end may still be owed (a prompt may repeat the room's earlier words, so they are not counted here)
  await expect.poll(() => promptsWith(next).length, { timeout: 30_000, interval: 100 }).toBe(1);
  await expect.poll(() => turns(room), { timeout: SWEEP, interval: 250 }).toEqual(["done", "done"]);
  await sleep(2_000);
  expect(promptsWith("room words " + id).length, "two turns in all").toBe(2); // every prompt of either message: a recalled note may or may not repeat the first one's words
  expect(fixture.child.exitCode).toBe(null);
}, 200_000);
