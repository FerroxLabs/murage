// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE, the Astra review of fencebuild3 (BLOCK 12-16) through a started server. Owners: these witnesses = MC63 (cl-fencebuild6); the
// fixes they prove (index.ts send-actions forget_held, room-requests.ts forgetInRoomRequests + index.ts keepRefusedOwnerSend's held chip) = MC63
// (cl-fencebuild5); the fixture = testing/liveforget-fixture.ts (cl-liveforget2; its crash option = MC63 cl-fencebuild6); the live word
// Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
//   H3-RESEND  a delivered line a Forget recorded: Send again on its receipt (the real attempt from turn-state, duplicate confirmed) is refused
//              with forget_held, makes no replacement send and puts no word in engine input (base: 202, the kept line runs again)
//   H3-CLEAN   control: the same Send again of a delivered line no Forget touched makes its replacement and runs
//   (High 7 has no API case: a room owner send is "done" once its turn starts, so the fixture cannot hold one running across a Forget;
//   AST-H7 and ROOM-CHIP cover it in the stores)
//   CRASH-9    the server process is killed right after the Forget commits (SIGKILL, item 9): after the restart the line that waited is
//              still held, word-free and never sent; the clean line queued behind it
//              is never lost and never run twice
//   (MC63 cl-fencepost1, DESIGN-FENCEPOST-1216 A/B; the fixes = index.ts keepRefusedOwnerSend in one sendStore.within, roomSendForgetHeld; the
//   route barrier = testing/liveforget-fixture.ts)
//   H6         a busy Auto room (its routing decision paused, no member admitted) takes a 202 send; the Forget closes it: every sends frame
//              and the sidebar, before and after a restart, show ONE refused chip with noticeDetail forgotten under the send's own hold (base:
//              an ordinary refused chip is published before the held one); the clean line runs once, the held one never (N6 dies here: no
//              send hold, no noticeDetail)
//   H67-ROOM-RESEND  that chip's own Send again through /api/groups/:id/messages, idle room and busy room: 409 forget_held, no request, no
//              line, no engine input (base: the rewritten instruction is admitted again)
//   (MC63 cl-fencefix1, Astra BLOCK item 7: H6 and H67 each build their own room and held chip with heldRoomChip, typed, so neither reads
//   the other's state and either runs alone; the send hold is read by its queue_id key, send-store.ts sendHoldKey)
//   (MC63 cl-fencepost2, DESIGN-FENCEPOST-1216 A H7; the lock fault = testing/liveforget-fixture.ts)
//   H7         a queued room send the dispatcher claimed meets a lock at its root write and first settle (running, no line, settle owed);
//              the Forget commits, then the owed settle closes it: one held forgotten chip on every frame, no ordinary chip, Send again
//              409 forget_held, no replacement, no engine input (base: Send again readmits the rewritten instruction)
//   H7-RESTART the same with a restart before the settle: rooms.boot's held requeue guard closes it to the same held chip (mutant: the
//              guard dropped from requeueRoomRequest, the boot requeues it and the rewritten instruction runs)
//   H7-CLEAN   control: the same failed start with no Forget keeps an ordinary refused chip whose Send again runs once
// Made-up words only.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Bot, type Chip } from "./testing/liveforget-fixture.ts";
import { openSse } from "./testing/sse.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const engineHas = (bot: Bot, from: number, text: string) => lf.dump(bot.threadId).slice(from).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;

/** A delivered direct line, its receipt (GET turn-state, as the app reads it), then Send again on that receipt with the duplicate confirmed. */
async function deliveredThenResend(bot: Bot, text: string, sendId: string, forget: string[] | null) {
  const n = lf.dump(bot.threadId).length;
  expect((await lf.say(bot, text, sendId)).status).toBe(202);
  await lf.turnDone(bot, n);
  const receipt = (await lf.api("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${sendId}`)).body;
  const forgot = forget ? (await lf.forgetWords(forget, bot)).status : null;
  const from = lf.dump(bot.threadId).length;
  const pressed = await lf.api("POST", `/api/bots/${bot.id}/send-actions`, { contract: 1, kind: "resend", actionId: `${sendId}-press`, replacementSendId: `${sendId}-again`,
    threadId: bot.threadId, sendId, attemptId: receipt.attemptId, receiptRevision: receipt.receiptRevision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: true });
  await sleep(2_000);
  await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
  const replacement = lf.readDb(db => (db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE send_id=?").get(`${sendId}-again`) as { n: number }).n);
  console.info("FENCE-H3", JSON.stringify({ sendId, receipt, forgot, pressed: [pressed.status, pressed.body], replacement, dump: lf.dump(bot.threadId).slice(from).map(row => row.text.slice(-160)) }));
  return { receipt, forgot, status: pressed.status, code: pressed.body?.code, replacement, from };
}

posixOnly("the Forget fence through a started server (Astra fencebuild3 High 3, item 9)", () => {
  it("H3-RESEND Send again on the receipt of a delivered line a Forget recorded is refused: forget_held, no replacement, no word to the engine", async () => {
    const word = "Pellacombe";
    const bot = await lf.newBot("Resend held");
    const done = await deliveredThenResend(bot, `Fixture: order ${word} crates`, "fence6-h3-held-send", [word]);
    expect({ forgot: done.forgot, attempt: typeof done.receipt.attemptId }, "setup: the receipt names its attempt and the Forget ran").toEqual({ forgot: 200, attempt: "string" });
    expect({ status: done.status, code: done.code, replacement: done.replacement, engine: engineHas(bot, done.from, word), rewritten: engineHas(bot, done.from, "crates") })
      .toEqual({ status: 409, code: "forget_held", replacement: 0, engine: 0, rewritten: 0 });
  }, 180_000);

  it("H3-CLEAN control: Send again on a delivered line no Forget touched makes its replacement and runs", async () => {
    const bot = await lf.newBot("Resend clean");
    const done = await deliveredThenResend(bot, "Fixture: order oak crates", "fence6-h3-clean-send", null);
    expect({ status: done.status, replacement: done.replacement }).toEqual({ status: 202, replacement: 1 });
    await expect.poll(() => engineHas(bot, done.from, "order oak crates"), { timeout: 30_000 }).toBeGreaterThan(0);
  }, 180_000);

  it("CRASH-9 killed right after the Forget commits: after the restart the waiting line stays held and unsent, the clean line behind it is never lost or run twice", async () => {
    const word = "Saffrelind";
    const bot = await lf.newBot("Crash after Forget");
    await lf.holdTurn(bot, "Fixture: start the inventory", "fence6-crash9-start");
    const from = lf.dump(bot.threadId).length;
    expect((await lf.say(bot, `Fixture: call ${word} about the barrels`, "fence6-crash9-held")).status).toBe(202);
    expect((await lf.say(bot, "Fixture: count the clean barrels", "fence6-crash9-clean")).status).toBe(202);
    await expect.poll(async () => (await lf.pendingSends(bot.threadId)).length, { timeout: 15_000 }).toBe(2);
    const forgot = await lf.forgetWords([word], bot, { crash: true });
    await expect.poll(() => lf.fixture.child.exitCode !== null || lf.fixture.child.signalCode !== null, { timeout: 15_000 }).toBe(true);
    const killed = lf.fixture.child.signalCode;
    await lf.restart();
    await sleep(5_000);
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    await sleep(10_000);
    const chips = await lf.pendingSends(bot.threadId);
    console.info("FENCE-CRASH-9", JSON.stringify({ forgot, killed, chips, dump: lf.dump(bot.threadId).slice(from).map(row => row.text.slice(-160)) }));
    expect({ forgot: forgot.status, killed }, "setup: the Forget committed and the process was killed").toEqual({ forgot: 200, killed: "SIGKILL" });
    expect({
      wordToEngine: engineHas(bot, from, word), heldLineSent: engineHas(bot, from, "about the barrels"),
      heldChip: chips.filter(chip => chip.text.includes("about the barrels")).map(chip => [chip.state, chip.text.includes(word)]),
      // the clean line is never lost and never run twice: it ran once, or it waits as its own chip for the owner
      cleanOnce: engineHas(bot, from, "count the clean barrels") === 1 || chips.some(chip => chip.text.includes("count the clean barrels")),
    }).toEqual({ wordToEngine: 0, heldLineSent: 0, heldChip: [["refused", false]], cleanOnce: true });
  }, 300_000);
});

type Room = { id: string; threadId: string };
const roomIdle = async (id: string) => { const g = (await lf.api("GET", "/api/bots?messages=0")).body.groups.find((x: any) => x.id === id); return Boolean(g) && !g.working && !g.busyBotId; };
const roomRequests = (room: Room) => lf.readDb(db => db.prepare("SELECT id, verb, state, send_id, payload_text FROM room_requests WHERE group_id=? ORDER BY created_at, id")
  .all(room.id) as Array<{ id: string; verb: string; state: string; send_id: string | null; payload_text: string | null }>);
const sendHold = (room: Room, queueId: string) => lf.readDb(db => {
  const row = db.prepare("SELECT status, text FROM owner_sends WHERE queue_id=?").get(queueId) as { status: string; text: string } | undefined;
  // fencefix1 item 5: a send's Forget hold names its queue_id (send-store.ts sendHoldKey), never its reusable seq
  return row ? { status: row.status, held: Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(`forget_ref:${room.threadId}\u0001send\u0001q:${queueId}`)), text: row.text } : null;
});
/** Pause the next routing decision (testing/liveforget-fixture.ts route barrier) and send `text` to the room: busy, no member admitted. */
async function routeHeld(room: Room, text: string, sendId: string) {
  for (const file of ["route-entered", "route-release"]) rmSync(join(lf.askDir(), file), { force: true });
  writeFileSync(join(lf.askDir(), "route-hold"), "");
  const sent = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId });
  expect(sent.status, sent.text).toBe(202);
  await expect.poll(() => existsSync(join(lf.askDir(), "route-entered")), { timeout: 15_000 }).toBe(true);
}
const releaseRoute = () => writeFileSync(join(lf.askDir(), "route-release"), "");
const roomEngine = (room: Room, text: string) => lf.dump(room.threadId).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;
const userLines = async (room: Room, text: string) => (await lf.messages(room.threadId)).filter(row => row.role === "user" && JSON.stringify(row).includes(text)).length;

type HeldRoomChip = { room: Room; id: string; chip: Chip; published: string[] };
/** The fixture each H6/H67 case builds for itself (fencefix1 item 7: no case reads another's state). A busy Auto room (its routing decision
 * paused, no member admitted) takes a clean line, then `Fixture: ask <word> <tail>` (202, queued); the owner's Forget of `word` commits while
 * routing still waits; routing goes on. Returns the room, the held request id, its refused chip and every distinct (noticeDetail, word shown)
 * pair the room's sends frames published for that chip. */
async function heldRoomChip(tag: string, word: string, tail: string): Promise<HeldRoomChip> {
  const first = await lf.newBot(`${tag} lead`), second = await lf.newBot(`${tag} mate`);
  const made = await lf.api("POST", "/api/groups", { name: `${tag} auto room`, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } } });
  expect(made.status, made.text).toBeLessThan(300);
  const room = made.body.group as Room;
  const stream = await openSse(`${lf.fixture.info.url}/api/events`, { "x-murage-surface": "desktop", "x-murage-surface-secret": (await lf.api("GET", "/api/desktop-secret")).body.secret });
  try {
    await routeHeld(room, "Fixture: list the clean shelves", `${tag}-clean`);
    const queued = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `Fixture: ask ${word} ${tail}`, sendId: `${tag}-held` });
    const id = roomRequests(room).find(row => row.send_id === `${tag}-held`)?.id ?? "";
    expect({ status: queued.status, queued: queued.body.queued, queueId: queued.body.queueId, state: roomRequests(room).find(row => row.id === id)?.state, line: await userLines(room, tail) },
      "setup: the busy room queued the send (202, its request id, no line)").toEqual({ status: 202, queued: true, queueId: id, state: "queued", line: 0 });
    const forgot = await lf.forgetWords([word], "owner");
    const held = lf.readDb(db => Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(`forget_ref:${room.threadId}\u0001request\u0001${id}`)));
    expect({ forgot: forgot.status, requestHeld: held, routing: existsSync(join(lf.askDir(), "route-entered")) }, "setup: the Forget committed its request hold while routing still waits")
      .toEqual({ forgot: 200, requestHeld: true, routing: true });
    releaseRoute();
    await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => roomEngine(room, "list the clean shelves"), { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.queueId === id && item.state === "refused"), { timeout: 15_000 }).toBe(true);
    // the publication: every sends frame for this room that showed the request's refused chip
    const published = stream.frames.filter(frame => frame.kind === "sends" && frame.threadId === room.threadId)
      .flatMap(frame => (frame.pending as Chip[]).filter(item => item.queueId === id && item.state === "refused").map(item => JSON.stringify([item.noticeDetail ?? "none", item.text.includes(word)])));
    const chip = (await lf.pendingSends(room.threadId)).find(item => item.queueId === id);
    expect(chip, "setup: the held chip is listed").toBeTruthy();
    return { room, id, chip: chip!, published: [...new Set(published)] };
  } finally { stream.close(); }
}

posixOnly("a busy room's accepted send a Forget closes (DESIGN-FENCEPOST-1216 H6, H67, N6)", () => {
  it("H6 the held room send keeps one word-free forgotten chip under its own hold on every frame, the sidebar and after a restart; the clean line runs once", async () => {
    const word = "Brindlecoft", tail = "about the copper kettles";
    const { room, id, published } = await heldRoomChip("fencepost-h6", word, tail);
    const chipsOf = async () => (await lf.pendingSends(room.threadId)).filter(item => item.queueId === id).map(item => [item.state, item.noticeDetail, item.text.includes(word), item.text.includes(tail)]);
    const before = { chips: await chipsOf(), send: sendHold(room, id) };
    await lf.restart();
    await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
    const after = { chips: await chipsOf(), send: sendHold(room, id) };
    console.info("FENCEPOST-H6", JSON.stringify({ id, published, before, after, dump: lf.dump(room.threadId).map(row => row.text.slice(-120)) }));
    const one = { chips: [["refused", "forgotten", false, true]], send: { status: "refused", held: true, text: expect.not.stringContaining(word) } };
    expect({ published, before, after, clean: roomEngine(room, "list the clean shelves"), word: roomEngine(room, word), heldRan: roomEngine(room, tail) })
      .toEqual({ published: [JSON.stringify(["forgotten", false])], before: one, after: one, clean: 1, word: 0, heldRan: 0 });
  }, 300_000);

  it("H67-ROOM-RESEND the held chip's own Send again through the room route is refused forget_held, idle and busy: no request, no line, no engine input", async () => {
    const word = "Quorvanell", tail = "about the tin lanterns";
    const { room, id, chip } = await heldRoomChip("fencepost-h67", word, tail);
    // H67-ROOM-RESEND: the chip's own Send again (the legacy action Composer.tsx dispatches), idle room, then busy room
    const press = (n: number) => lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: chip.text, sendId: chip.sendId, mode: (chip as Chip & { mode?: string }).mode ?? "chat",
      resend: true, actionId: `fencepost-h67-press-${n}`, ...chip.stopGen ? { stopGen: chip.stopGen } : {}, ...chip.restoreGen ? { restoreGen: chip.restoreGen } : {} });
    const ofHeld = () => roomRequests(room).filter(row => row.send_id === chip.sendId || row.payload_text?.includes(tail)).length;
    const requestsBefore = ofHeld();
    const idle = await press(1);
    await routeHeld(room, "Fixture: dust the clean shelves", "fencepost-h67-busy");
    const busy = await press(2);
    releaseRoute();
    await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    console.info("FENCEPOST-H67", JSON.stringify({ idle: [idle.status, idle.body], busy: [busy.status, busy.body], requests: roomRequests(room).map(row => [row.state, row.send_id]) }));
    expect({ idle: [idle.status, idle.body.code], busy: [busy.status, busy.body.code], newRequests: ofHeld() - requestsBefore, lines: await userLines(room, tail), heldRan: roomEngine(room, tail), word: roomEngine(room, word),
      chip: (await lf.pendingSends(room.threadId)).filter(item => item.queueId === id).map(item => item.noticeDetail) })
      .toEqual({ idle: [409, "forget_held"], busy: [409, "forget_held"], newRequests: 0, lines: 0, heldRan: 0, word: 0, chip: ["forgotten"] });
  }, 300_000);
});

// H7 (MC63 cl-fencepost2, DESIGN-FENCEPOST-1216 A H7; the fault = testing/liveforget-fixture.ts lock fault): a queued room send the dispatcher
// claimed meets a database lock at its root write and at its first failure settle, so it stays running with no line and its settle is owed to
// the room sweep. This Forget commits then; the settle (or, after a restart, rooms.boot's requeue guard) closes it under the hold.
const lockFault = (marker: string) => { rmSync(join(lf.askDir(), "lock-owed"), { force: true }); writeFileSync(join(lf.askDir(), "lock-fault"), marker); };
const lockRelease = () => rmSync(join(lf.askDir(), "lock-fault"), { force: true });
async function autoRoom(name: string): Promise<Room> {
  const first = await lf.newBot(`${name} lead`), second = await lf.newBot(`${name} mate`);
  const made = await lf.api("POST", "/api/groups", { name, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } } });
  expect(made.status, made.text).toBeLessThan(300);
  return made.body.group as Room;
}
/** The room busy (routing paused), `text` queued (202), routing released: the dispatcher claims the send and its start fails on the lock. */
async function failedStart(room: Room, text: string, sendId: string, marker: string) {
  lockFault(marker);
  await routeHeld(room, "Fixture: sweep the clean aisle", `${sendId}-lead`);
  const queued = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId });
  expect({ status: queued.status, queued: queued.body.queued }, "setup: the busy room queued the send").toEqual({ status: 202, queued: true });
  releaseRoute();
  await expect.poll(() => existsSync(join(lf.askDir(), "lock-owed")), { timeout: 60_000 }).toBe(true);
  return queued.body.queueId as string;
}
const requestRow = (requestId: string) => lf.readDb(db => db.prepare("SELECT state, dispatched_at, payload_text FROM room_requests WHERE id=?").get(requestId) as { state: string; dispatched_at: number | null; payload_text: string | null });
const requestHeld = (room: Room, requestId: string) => lf.readDb(db => Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(`forget_ref:${room.threadId}\u0001request\u0001${requestId}`)));
/** The chip's own Send again through the room route (the action Composer.tsx dispatches) and an automatic retry of the same send id. */
const pressAgain = (room: Room, item: Chip, n: string) => lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: item.text, sendId: item.sendId, mode: (item as any).mode ?? "chat",
  resend: true, actionId: `fencepost-h7-press-${n}`, ...item.stopGen ? { stopGen: item.stopGen } : {}, ...item.restoreGen ? { restoreGen: item.restoreGen } : {} });
const retryAgain = (room: Room, item: Chip) => lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: item.text, sendId: item.sendId });

posixOnly("a claimed room send whose start failed on a lock, then a Forget (DESIGN-FENCEPOST-1216 H7)", () => {
  it("H7 the owed settle closes it under the Forget: one held forgotten chip on every frame, no ordinary chip, no replacement, no engine input, Send again refused", async () => {
    const word = "Quillamere", tail = "about the pewter ladles";
    const room = await autoRoom("Lock settle room");
    const stream = await openSse(`${lf.fixture.info.url}/api/events`, { "x-murage-surface": "desktop", "x-murage-surface-secret": (await lf.api("GET", "/api/desktop-secret")).body.secret });
    try {
      const requestId = await failedStart(room, `Fixture: ask ${word} ${tail}`, "fencepost-h7-held", tail);
      const forgot = await lf.forgetWords([word], "owner");
      const stranded = requestRow(requestId);
      expect({ forgot: forgot.status, state: stranded.state, dispatched: stranded.dispatched_at !== null, line: await userLines(room, tail), held: requestHeld(room, requestId), owed: existsSync(join(lf.askDir(), "lock-owed")) },
        "setup: the Forget committed while the claimed send runs with no line and its settle is owed").toEqual({ forgot: 200, state: "running", dispatched: true, line: 0, held: true, owed: true });
      lockRelease();
      await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.queueId === requestId && item.state === "refused"), { timeout: 90_000 }).toBe(true);
      const published = stream.frames.filter(frame => frame.kind === "sends" && frame.threadId === room.threadId)
        // every refused chip of the send (its queued chip from before the Forget rightly showed its words)
        .flatMap(frame => (frame.pending as Chip[]).filter(item => item.text.includes(tail) && item.state === "refused").map(item => [item.state, item.noticeDetail ?? "none", item.text.includes(word)]));
      const chips = (await lf.pendingSends(room.threadId)).filter(item => item.text.includes(tail));
      const requestsBefore = roomRequests(room).length;
      const pressed = await pressAgain(room, chips[0], "settle");
      const retried = await retryAgain(room, chips[0]);
      await new Promise(resolve => setTimeout(resolve, 3_000));
      await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
      console.info("FENCEPOST-H7", JSON.stringify({ requestId, forgot, published, chips, pressed: [pressed.status, pressed.body], retried: [retried.status, retried.body], requests: roomRequests(room).map(row => [row.state, row.send_id]), dump: lf.dump(room.threadId).map(row => row.text.slice(-120)) }));
      expect({
        published: [...new Set(published.map(entry => JSON.stringify(entry)))],
        chips: chips.map(item => [item.queueId === requestId, item.state, item.noticeDetail, item.text.includes(word)]), send: sendHold(room, requestId)?.held, request: requestRow(requestId).state,
        pressed: [pressed.status, pressed.body.code], newRequests: roomRequests(room).length - requestsBefore, lines: await userLines(room, tail), word: roomEngine(room, word), heldRan: roomEngine(room, tail),
      }).toEqual({
        published: [JSON.stringify(["refused", "forgotten", false])],
        chips: [[true, "refused", "forgotten", false]], send: true, request: "failed",
        pressed: [409, "forget_held"], newRequests: 0, lines: 0, word: 0, heldRan: 0,
      });
    } finally { stream.close(); lockRelease(); }
  }, 300_000);

  it("H7-RESTART a restart before the owed settle: rooms.boot meets the held requeue guard and keeps the same held chip; nothing runs, Send again refused", async () => {
    const word = "Tossbrecken", tail = "about the linen sacks";
    const room = await autoRoom("Lock restart room");
    try {
      const requestId = await failedStart(room, `Fixture: ask ${word} ${tail}`, "fencepost-h7-restart", tail);
      const forgot = await lf.forgetWords([word], "owner");
      const stranded = requestRow(requestId);
      expect({ forgot: forgot.status, state: stranded.state, line: await userLines(room, tail), held: requestHeld(room, requestId) },
        "setup: the Forget committed while the claimed send runs with no line").toEqual({ forgot: 200, state: "running", line: 0, held: true });
      // the fault stays set across the restart: the owed settle dies with the process and the root write is never failed again
      await lf.restart();
      await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.text.includes(tail)), { timeout: 60_000 }).toBe(true);
      lockRelease();
      await new Promise(resolve => setTimeout(resolve, 3_000));
      await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
      const chips = (await lf.pendingSends(room.threadId)).filter(item => item.text.includes(tail));
      const requestsBefore = roomRequests(room).length;
      const pressed = await pressAgain(room, chips[0], "restart");
      await new Promise(resolve => setTimeout(resolve, 3_000));
      console.info("FENCEPOST-H7-RESTART", JSON.stringify({ requestId, forgot, chips, pressed: [pressed.status, pressed.body], requests: roomRequests(room).map(row => [row.state, row.send_id]), dump: lf.dump(room.threadId).map(row => row.text.slice(-120)) }));
      expect({
        chips: chips.map(item => [item.queueId === requestId, item.state, item.noticeDetail, item.text.includes(word)]), send: sendHold(room, requestId)?.held, request: requestRow(requestId).state,
        pressed: [pressed.status, pressed.body.code], newRequests: roomRequests(room).length - requestsBefore, lines: await userLines(room, tail), word: roomEngine(room, word), heldRan: roomEngine(room, tail),
      }).toEqual({
        chips: [[true, "refused", "forgotten", false]], send: true, request: "cancelled",
        pressed: [409, "forget_held"], newRequests: 0, lines: 0, word: 0, heldRan: 0,
      });
    } finally { lockRelease(); }
  }, 300_000);

  it("H7-CLEAN control: the same failed start with no Forget keeps an ordinary refused chip, and its Send again runs once", async () => {
    const tail = "about the cedar crates";
    const room = await autoRoom("Lock clean room");
    try {
      const requestId = await failedStart(room, `Fixture: ask the carpenter ${tail}`, "fencepost-h7-clean", tail);
      lockRelease();
      await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.queueId === requestId && item.state === "refused"), { timeout: 90_000 }).toBe(true);
      const chips = (await lf.pendingSends(room.threadId)).filter(item => item.text.includes(tail));
      const pressed = await pressAgain(room, chips[0], "clean");
      await expect.poll(() => roomEngine(room, tail), { timeout: 30_000 }).toBeGreaterThan(0);
      await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
      console.info("FENCEPOST-H7-CLEAN", JSON.stringify({ requestId, chips, pressed: [pressed.status, pressed.body] }));
      expect({ chips: chips.map(item => [item.state, item.noticeDetail ?? "none"]), send: sendHold(room, requestId)?.held, pressed: pressed.status, ran: roomEngine(room, tail) })
        .toEqual({ chips: [["refused", "none"]], send: false, pressed: 202, ran: 1 });
    } finally { lockRelease(); }
  }, 300_000);
});
