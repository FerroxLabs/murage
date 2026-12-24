// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 5 (DESIGN-FENCEPOST-1216 A, H67), each identity alone. Owners: this witness = MC63 (cl-fenceg3); the guard it proves
// (index.ts roomSendForgetHeld) = MC63 (cl-fencepost1); the fixture = testing/liveforget-fixture.ts (cl-liveforget2, route barrier
// cl-fencepost1); the Forget transaction = q1025-memraw-forget. OPEN NO-OWNER: none.
// forgetfence-api6 H67-ROOM-RESEND presses a chip that every identity holds at once (its send hold, its durable request hold and the chip's
// own queue id), so dropping any one of the three reads keeps it GREEN. Here each identity holds alone. Setup of each (as H6): the room is
// busy (routing paused), the send waits as a queued request, the Forget closes it to its held chip (send hold + request hold), routing resumes.
//   H67-SEND-ONLY  the request's hold is then taken away by hand (a 1.0.25-shaped record: the send hold alone); the chip's own Send again is
//                  still 409 forget_held, nothing admitted or run (mutant h67chip: the chip's send-hold read dropped)
//   H67-REQ-ONLY   the owner dismisses the held chip and the prune removes its row (send-store.ts pruneResolved: a dismissed row goes), so only
//                  the durable request remembers the send; a late Send again of the same send id (another screen, the outbox) is still 409
//                  forget_held and nothing is admitted or run (mutant h67req: the durable request read dropped, the chip being gone)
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
  return { chip: chip?.status ?? null, send: chip ? has(holdName(room, "send", `q:${requestId}`)) : false, request: has(holdName(room, "request", requestId)) };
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

async function heldSend(room: Room, word: string, tail: string, sendId: string) {
  await routeHeld(room, `Fixture: polish the clean lanterns ${sendId}`, `${sendId}-clean`);
  const queued = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `Fixture: ask ${word} ${tail}`, sendId });
  const requestId = queued.body.queueId as string;
  expect({ status: queued.status, queued: queued.body.queued, state: roomRequests(room).find(row => row.id === requestId)?.state }, "setup: the busy room queued the send")
    .toEqual({ status: 202, queued: true, state: "queued" });
  const forgot = await lf.forgetWords([word], "owner");
  releaseRoute();
  await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.queueId === requestId && item.state === "refused"), { timeout: 15_000 }).toBe(true);
  expect({ forgot: forgot.status, holds: holds(room, requestId) }, "setup: the closed send holds by its chip and its request").toEqual({ forgot: 200, holds: { chip: "refused", send: true, request: true } });
  return { requestId, chip: (await lf.pendingSends(room.threadId)).find(item => item.queueId === requestId) as Chip };
}
/** A hand edit of the fixture's database (the server keeps running; WAL, busy timeout). */
function edit(sql: string, ...args: string[]) {
  const db = new DatabaseSync(join(lf.fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); db.prepare(sql).run(...args); } finally { db.close(); }
}
const press = (room: Room, item: Pick<Chip, "text" | "sendId"> & Partial<Chip>, n: string) => lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: item.text, sendId: item.sendId,
  mode: (item as any).mode ?? "chat", resend: true, actionId: `fenceg3-h67-press-${n}`, ...item.stopGen ? { stopGen: item.stopGen } : {}, ...item.restoreGen ? { restoreGen: item.restoreGen } : {} });
async function settled(room: Room) { await new Promise(resolve => setTimeout(resolve, 1_500)); await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true); }

/** A room of its own for each case (REVIEW-FENCEG3-OPUS-1216 finding 7: each case runs alone). */
async function newRoom(name: string, lead: string, mate: string): Promise<Room> {
  const first = await lf.newBot(lead), second = await lf.newBot(mate);
  const made = await lf.api("POST", "/api/groups", { name, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } } });
  expect(made.status, made.text).toBeLessThan(300);
  return made.body.group as Room;
}

posixOnly("a room send held by one Forget identity alone (row 5, H67)", () => {
  it("H67-SEND-ONLY the held chip with its request hold taken away: Send again still forget_held by the send hold alone, nothing admitted or run", async () => {
    const r = await newRoom("Fence iso room", "Lantern lead", "Lantern mate");
    const tail = "about the tin lanterns";
    const { requestId, chip } = await heldSend(r, "Quillardine", tail, "fenceg3-h67-send");
    edit("DELETE FROM transcript_index_state WHERE name=?", holdName(r, "request", requestId));
    expect(holds(r, requestId), "setup: the send hold alone").toEqual({ chip: "refused", send: true, request: false });
    const before = roomRequests(r).length, from = lf.dump(r.threadId).length;
    const again = await press(r, chip, "send");
    await settled(r);
    console.info("FENCEG3-H67-SEND", JSON.stringify({ again: [again.status, again.body], requests: roomRequests(r).map(row => [row.state, row.send_id]), dump: lf.dump(r.threadId).slice(from).map(row => row.text.slice(-120)) }));
    expect({ again: [again.status, again.body.code], newRequests: roomRequests(r).length - before, lines: await userLines(r, tail), ran: roomEngine(r, tail),
      chip: (await lf.pendingSends(r.threadId)).filter(item => item.queueId === requestId).map(item => [item.state, item.noticeDetail]) })
      .toEqual({ again: [409, "forget_held"], newRequests: 0, lines: 0, ran: 0, chip: [["refused", "forgotten"]] });
  }, 300_000);

  it("H67-REQ-ONLY the held chip dismissed and pruned: a late Send again of the same send id is forget_held by the durable request alone, nothing admitted or run", async () => {
    const r = await newRoom("Fence iso hinge room", "Hinge lead", "Hinge mate"), tail = "about the brass hinges";
    const { requestId, chip } = await heldSend(r, "Vellicombe", tail, "fenceg3-h67-request");
    const dismissed = await lf.api("DELETE", `/api/groups/${r.id}/queue/${encodeURIComponent(requestId)}?threadId=${encodeURIComponent(r.threadId)}`);
    // the prune removes a dismissed row (pruneResolved); the hand edit stands for the retention having passed
    edit("DELETE FROM owner_sends WHERE queue_id=?", requestId);
    expect(holds(r, requestId), "setup: the request hold alone (no chip)").toEqual({ chip: null, send: false, request: true });
    const before = roomRequests(r).length, from = lf.dump(r.threadId).length;
    const again = await press(r, { text: chip.text, sendId: chip.sendId }, "req");
    await settled(r);
    console.info("FENCEG3-H67-REQ", JSON.stringify({ dismissed: [dismissed.status, dismissed.body], again: [again.status, again.body], requests: roomRequests(r).map(row => [row.state, row.send_id]), dump: lf.dump(r.threadId).slice(from).map(row => row.text.slice(-120)) }));
    expect({ again: [again.status, again.body.code], newRequests: roomRequests(r).length - before, lines: await userLines(r, tail), ran: roomEngine(r, tail) })
      .toEqual({ again: [409, "forget_held"], newRequests: 0, lines: 0, ran: 0 });
  }, 300_000);
});
