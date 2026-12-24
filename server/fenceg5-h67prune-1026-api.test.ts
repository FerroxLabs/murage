// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 5 (H67) after the retention, and REQ-ONLY on its own room (_small/REVIEW-FENCEG3-ASTRA-1216 High 3 and item 5; MAIN ruling
// 20:56Z). Owners: these witnesses and the pruners' Forget keep (send-store.ts pruneResolved, room-requests.ts pruneTerminalRoomRequests,
// forget-refs.ts forgetHeldSql) = MC63 (cl-fenceg5); the guard the press meets (index.ts roomSendForgetHeld) = MC63 (cl-fencepost1); the fixture =
// testing/liveforget-fixture.ts; the Forget transaction = q1025-memraw-forget. OPEN NO-OWNER: none.
// Setup of each (as fenceg3 H67): the room is busy (routing paused), the send waits as a queued request, the Forget closes it to its held chip
// (send hold + request hold), routing resumes. The owner then dismisses the held chip, and the Dismiss itself is checked (its answer and the
// chip's cancelled row), never stood in for by a hand delete.
//   H67-PRUNED    both 30-day pruners then run for real (the rows' clocks moved back past the retention, then a restart: both prune at start). A stale
//                 Send again of the same send id with an action id (another screen) carrying the ORIGINAL words is 409 forget_held, nothing admitted
//                 or run, and both held rows are still there (base: both rows pruned, the words admitted and run; mutants prunesend, prunereq)
//   H67-REQ-OWN   fenceg3's REQ-ONLY in a room of its own (it no longer needs H67-SEND-ONLY's room): the dismissed chip row is gone as a 1.0.25
//                 pruner left it (removed only if the Dismiss cancelled it), so only the durable request remembers the send; the late Send again is
//                 409 forget_held (mutant h67req)
// Made-up words only.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Chip } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

type Room = { id: string; threadId: string };
const roomIdle = async (id: string) => { const g = (await lf.api("GET", "/api/bots?messages=0")).body.groups.find((x: any) => x.id === id); return Boolean(g) && !g.working && !g.busyBotId; };
const roomRequests = (room: Room) => lf.readDb(db => db.prepare("SELECT id, state, send_id, payload_text FROM room_requests WHERE group_id=? ORDER BY created_at, id")
  .all(room.id) as Array<{ id: string; state: string; send_id: string | null; payload_text: string | null }>);
// a send hold is keyed by its row's hold key q:<queue_id> (fencefix1 send-store.ts sendHoldKey); a request hold by its id
const holdName = (room: Room, kind: "send" | "request", id: string | number) => `forget_ref:${room.threadId}\u0001${kind}\u0001${id}`;
const holds = (room: Room, requestId: string) => lf.readDb(db => {
  const chip = db.prepare("SELECT seq, status FROM owner_sends WHERE queue_id=?").get(requestId) as { seq: number; status: string } | undefined;
  const has = (name: string) => Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(name));
  const request = db.prepare("SELECT state FROM room_requests WHERE id=?").get(requestId) as { state: string } | undefined;
  return { chip: chip?.status ?? null, send: chip ? has(holdName(room, "send", `q:${requestId}`)) : false, request: has(holdName(room, "request", requestId)), requestRow: request?.state ?? null };
});
const userLines = async (room: Room, text: string) => (await lf.messages(room.threadId)).filter(row => row.role === "user" && JSON.stringify(row).includes(text)).length;
const roomEngine = (room: Room, text: string) => lf.dump(room.threadId).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;
async function routeHeld(room: Room, text: string, sendId: string) {
  for (const file of ["route-entered", "route-release"]) rmSync(join(lf.askDir(), file), { force: true });
  writeFileSync(join(lf.askDir(), "route-hold"), "");
  const sent = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId });
  expect(sent.status, sent.text).toBe(202);
  await expect.poll(() => existsSync(join(lf.askDir(), "route-entered")), { timeout: 15_000 }).toBe(true);
}
const releaseRoute = () => writeFileSync(join(lf.askDir(), "route-release"), "");

async function newRoom(name: string): Promise<Room> {
  const first = await lf.newBot(`${name} lead`), second = await lf.newBot(`${name} mate`);
  const made = await lf.api("POST", "/api/groups", { name, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } } });
  expect(made.status, made.text).toBeLessThan(300);
  return made.body.group as Room;
}
async function heldSend(room: Room, word: string, tail: string, sendId: string) {
  await routeHeld(room, `Fixture: sweep the clean porch ${sendId}`, `${sendId}-clean`);
  const queued = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `Fixture: ask ${word} ${tail}`, sendId });
  const requestId = queued.body.queueId as string;
  expect({ status: queued.status, queued: queued.body.queued, state: roomRequests(room).find(row => row.id === requestId)?.state }, "setup: the busy room queued the send")
    .toEqual({ status: 202, queued: true, state: "queued" });
  const forgot = await lf.forgetWords([word], "owner");
  releaseRoute();
  await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.queueId === requestId && item.state === "refused"), { timeout: 15_000 }).toBe(true);
  expect({ forgot: forgot.status, holds: holds(room, requestId) }, "setup: the closed send holds by its chip and its request")
    .toMatchObject({ forgot: 200, holds: { chip: "refused", send: true, request: true } });
  return { requestId, chip: (await lf.pendingSends(room.threadId)).find(item => item.queueId === requestId) as Chip };
}
/** The owner's Dismiss of the held chip, checked: the route answers, the chip leaves the list and its row reads cancelled. */
async function dismiss(room: Room, requestId: string) {
  const dismissed = await lf.api("DELETE", `/api/groups/${room.id}/queue/${encodeURIComponent(requestId)}?threadId=${encodeURIComponent(room.threadId)}`);
  const listed = (await lf.pendingSends(room.threadId)).filter(item => item.queueId === requestId).length;
  expect({ status: dismissed.status < 300, listed, chip: holds(room, requestId).chip }, `setup: the Dismiss worked ${dismissed.text}`).toEqual({ status: true, listed: 0, chip: "cancelled" });
}
/** A hand edit of the fixture's database; returns the changed row count. */
function edit(sql: string, ...args: Array<string | number>): number {
  const db = new DatabaseSync(join(lf.fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return Number(db.prepare(sql).run(...args).changes); } finally { db.close(); }
}
const press = (room: Room, text: string, sendId: string, n: string) => lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId,
  mode: "chat", resend: true, actionId: `fenceg5-h67-press-${n}` });
async function settled(room: Room) { await new Promise(resolve => setTimeout(resolve, 1_500)); await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true); }

posixOnly("H67 after the retention, and REQ-ONLY on its own room (row 5)", () => {
  it("H67-PRUNED both 30-day pruners run: a stale Send again with an action id and the original words is forget_held, nothing run, both holds kept", async () => {
    const r = await newRoom("Fence prune room");
    const word = "Ombersalle", tail = "about the copper kettles";
    const { requestId, chip } = await heldSend(r, word, tail, "fenceg5-h67-pruned");
    await dismiss(r, requestId);
    // the retention has passed: both rows' clocks go back 40 days, then the restart runs both pruners (index.ts boot, boot-recoveries.ts)
    const old = Date.now() - 40 * 24 * 60 * 60_000;
    const moved = { chip: edit("UPDATE owner_sends SET updated_at=? WHERE queue_id=?", old, requestId), request: edit("UPDATE room_requests SET finished_at=?, created_at=? WHERE id=?", old, old, requestId) };
    expect(moved, "setup: both rows aged").toEqual({ chip: 1, request: 1 });
    await lf.restart();
    await new Promise(resolve => setTimeout(resolve, 4_000));
    const kept = holds(r, requestId);
    const before = roomRequests(r).length, from = lf.dump(r.threadId).length;
    const again = await press(r, `Fixture: ask ${word} ${tail}`, chip.sendId!, "pruned");
    await settled(r);
    const result = { kept, again: [again.status, again.body?.code ?? null], newRequests: roomRequests(r).length - before, lines: await userLines(r, tail), ran: roomEngine(r, tail) };
    console.info("FENCEG5-H67-PRUNED", JSON.stringify({ ...result, body: again.body, dump: lf.dump(r.threadId).slice(from).map(row => row.text.slice(-120)) }));
    expect(result).toEqual({ kept: { chip: "cancelled", send: true, request: true, requestRow: "cancelled" }, again: [409, "forget_held"], newRequests: 0, lines: 0, ran: 0 });
  }, 300_000);

  it("H67-REQ-OWN in its own room: the dismissed chip gone, a late Send again of the same send id is forget_held by the durable request alone", async () => {
    const r = await newRoom("Fence reqown room");
    const tail = "about the slate tiles";
    const { requestId, chip } = await heldSend(r, "Pellbrandish", tail, "fenceg5-h67-reqown");
    await dismiss(r, requestId);
    // the row a 1.0.25 pruner removed (it kept no Forget rows): only a cancelled (dismissed) row goes
    expect(edit("DELETE FROM owner_sends WHERE queue_id=? AND status='cancelled'", requestId), "setup: the dismissed chip row removed").toBe(1);
    expect(holds(r, requestId), "setup: the request hold alone (no chip)").toMatchObject({ chip: null, send: false, request: true });
    const before = roomRequests(r).length;
    const again = await press(r, chip.text, chip.sendId!, "reqown");
    await settled(r);
    const result = { again: [again.status, again.body?.code ?? null], newRequests: roomRequests(r).length - before, lines: await userLines(r, tail), ran: roomEngine(r, tail) };
    console.info("FENCEG5-H67-REQOWN", JSON.stringify({ ...result, body: again.body }));
    expect(result).toEqual({ again: [409, "forget_held"], newRequests: 0, lines: 0, ran: 0 });
  }, 300_000);
});
