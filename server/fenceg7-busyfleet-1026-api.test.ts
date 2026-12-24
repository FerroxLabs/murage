// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 5, the busy-fleet case (_small/REVIEW-FENCEG3-ASTRA-1216 item 5; MAIN ruling 20:56Z): the room send route checks the Forget
// hold of a send id twice, before and AFTER the engine-fleet wait (index.ts roomSendForgetHeld after engineFleetSettled). Owners: this witness =
// MC63 (cl-fenceg7, from cl-fenceg6's draft); the guard = MC63 (cl-fencepost1, index.ts roomSendForgetHeld); the fleet wait (F41) = its module owner; the bank fence
// (provider-bank-fence.ts) = its module owner; the fixture = testing/liveforget-fixture.ts; the Forget transaction = q1025-memraw-forget.
// OPEN NO-OWNER: none.
// Setup of each (as forgetfence-api6 H7-CLEAN): a room send whose start failed on a lock is an ordinary refused chip that Send again runs. The
// fleet is then held (the desktop's provider-bank fence, as provider-fence-room-wait-1024) and the owner presses Send again: the press waits.
//   BUSY-FLEET        a word Forget commits during that wait, then the fleet settles: the press is 409 forget_held, no new request, no line, no
//                     engine input (mutant fleetheld: the check after the wait dropped, the one before kept)
//   BUSY-FLEET-CLEAN  control: the same wait with no Forget admits the press once the fleet settles and it runs once
// Made-up words only.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Chip } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const serverDir = dirname(fileURLToPath(import.meta.url));
const fenceModule = new URL("./provider-bank-fence.ts", import.meta.url).href;
// ask/fleet-hold holds the desktop's provider-bank fence (engineFleetInTransition), ask/fleet-lift lifts it; each file is consumed
const lf = liveforgetFixture(serverDir, `
    const { applyProviderBankFenceMessage } = await import(${JSON.stringify(fenceModule)});
    setInterval(()=>{
      for (const [name, held] of [['fleet-hold', true], ['fleet-lift', false]]) {
        const file = path.join(askDir, name);
        if (!fs.existsSync(file)) continue;
        fs.rmSync(file);
        if (!applyProviderBankFenceMessage({ type: 'murage:provider-bank-fence', held })) throw Error('fence fixture rejected');
        fs.writeFileSync(path.join(askDir, name + '-done'), '');
      }
    }, 20).unref();
`);
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

type Room = { id: string; threadId: string };
const roomIdle = async (id: string) => { const g = (await lf.api("GET", "/api/bots?messages=0")).body.groups.find((x: any) => x.id === id); return Boolean(g) && !g.working && !g.busyBotId; };
const roomRequests = (room: Room) => lf.readDb(db => db.prepare("SELECT id, state, send_id, payload_text FROM room_requests WHERE group_id=? ORDER BY created_at, id")
  .all(room.id) as Array<{ id: string; state: string; send_id: string | null; payload_text: string | null }>);
const roomEngine = (room: Room, text: string) => lf.dump(room.threadId).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;
const userLines = async (room: Room, text: string) => (await lf.messages(room.threadId)).filter(row => row.role === "user" && JSON.stringify(row).includes(text)).length;
async function routeHeld(room: Room, text: string, sendId: string) {
  for (const file of ["route-entered", "route-release"]) rmSync(join(lf.askDir(), file), { force: true });
  writeFileSync(join(lf.askDir(), "route-hold"), "");
  const sent = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId });
  expect(sent.status, sent.text).toBe(202);
  await expect.poll(() => existsSync(join(lf.askDir(), "route-entered")), { timeout: 15_000 }).toBe(true);
}
const releaseRoute = () => writeFileSync(join(lf.askDir(), "route-release"), "");
const lockRelease = () => rmSync(join(lf.askDir(), "lock-fault"), { force: true });
async function fleet(held: boolean) {
  const name = held ? "fleet-hold" : "fleet-lift";
  rmSync(join(lf.askDir(), `${name}-done`), { force: true });
  writeFileSync(join(lf.askDir(), name), "");
  await expect.poll(() => existsSync(join(lf.askDir(), `${name}-done`)), { timeout: 10_000 }).toBe(true);
}
async function newRoom(name: string): Promise<Room> {
  const first = await lf.newBot(`${name} lead`), second = await lf.newBot(`${name} mate`);
  const made = await lf.api("POST", "/api/groups", { name, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } } });
  expect(made.status, made.text).toBeLessThan(300);
  return made.body.group as Room;
}
/** forgetfence-api6 H7-CLEAN's setup: the send's start fails on a lock, the lock goes, the chip is an ordinary refused one (no Forget). */
async function refusedChip(room: Room, text: string, sendId: string, marker: string): Promise<Chip> {
  rmSync(join(lf.askDir(), "lock-owed"), { force: true });
  writeFileSync(join(lf.askDir(), "lock-fault"), marker);
  await routeHeld(room, "Fixture: sweep the clean aisle", `${sendId}-lead`);
  const queued = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, sendId });
  expect({ status: queued.status, queued: queued.body.queued }, "setup: the busy room queued the send").toEqual({ status: 202, queued: true });
  releaseRoute();
  await expect.poll(() => existsSync(join(lf.askDir(), "lock-owed")), { timeout: 60_000 }).toBe(true);
  lockRelease();
  const requestId = queued.body.queueId as string;
  await expect.poll(async () => (await lf.pendingSends(room.threadId)).some(item => item.queueId === requestId && item.state === "refused"), { timeout: 90_000 }).toBe(true);
  await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
  return (await lf.pendingSends(room.threadId)).find(item => item.queueId === requestId)!;
}
/** The chip's own Send again (the action Composer.tsx dispatches), pressed while the fleet is held: it must still be waiting 1.5 s later.
 *  The press comes back wrapped: an async function's returned promise is awaited by its caller, so returning it bare would hold the test
 *  until the press itself answered (the whole 120 s wait) before the lift is ever written. */
async function pressDuringFleet(room: Room, item: Chip, n: string): Promise<{ press: Promise<Awaited<ReturnType<typeof lf.api>>> }> {
  await fleet(true);
  let answered = false;
  const pending = lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: item.text, sendId: item.sendId, mode: (item as any).mode ?? "chat",
    resend: true, actionId: `fenceg7-busyfleet-press-${n}` });
  void pending.then(() => { answered = true; });
  await new Promise(resolve => setTimeout(resolve, 1_500));
  expect(answered, "setup: the press waits for the fleet").toBe(false);
  return { press: pending };
}

posixOnly("the busy-fleet Send again (row 5, the check after the fleet wait)", () => {
  it("BUSY-FLEET a Forget that commits while the press waits for the fleet holds it: 409 forget_held, nothing admitted or run", async () => {
    const word = "Gallowmere", tail = "about the pewter jugs";
    const room = await newRoom("Busy fleet room");
    try {
      const chip = await refusedChip(room, `Fixture: ask ${word} ${tail}`, "fenceg7-busyfleet", tail);
      expect(chip.text, "setup: the chip still carries the words").toContain(word);
      const before = roomRequests(room).length, from = lf.dump(room.threadId).length;
      const { press: pending } = await pressDuringFleet(room, chip, "held");
      const forgot = await lf.forgetWords([word], "owner");
      expect(forgot.status, "setup: the Forget committed during the wait").toBe(200);
      await fleet(false);
      const pressed = await pending;
      await new Promise(resolve => setTimeout(resolve, 1_500));
      await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
      const result = { pressed: [pressed.status, pressed.body?.code ?? null], newRequests: roomRequests(room).length - before, lines: await userLines(room, tail), ran: roomEngine(room, tail), word: roomEngine(room, word) };
      console.info("FENCEG7-BUSYFLEET", JSON.stringify({ ...result, body: pressed.body, dump: lf.dump(room.threadId).slice(from).map(row => row.text.slice(-120)) }));
      expect(result).toEqual({ pressed: [409, "forget_held"], newRequests: 0, lines: 0, ran: 0, word: 0 });
    } finally { lockRelease(); await fleet(false); }
  }, 300_000);

  it("BUSY-FLEET-CLEAN control: the same wait with no Forget admits the press once the fleet settles, and it runs once", async () => {
    const tail = "about the oak barrels";
    const room = await newRoom("Busy fleet clean room");
    try {
      const chip = await refusedChip(room, `Fixture: ask the cooper ${tail}`, "fenceg7-busyfleet-clean", tail);
      const { press: pending } = await pressDuringFleet(room, chip, "clean");
      await fleet(false);
      const pressed = await pending;
      await expect.poll(() => roomEngine(room, tail), { timeout: 30_000 }).toBeGreaterThan(0);
      await expect.poll(() => roomIdle(room.id), { timeout: 30_000 }).toBe(true);
      console.info("FENCEG7-BUSYFLEET-CLEAN", JSON.stringify({ pressed: [pressed.status, pressed.body] }));
      expect({ pressed: pressed.status, ran: roomEngine(room, tail) }).toEqual({ pressed: 202, ran: 1 });
    } finally { lockRelease(); await fleet(false); }
  }, 300_000);
});
