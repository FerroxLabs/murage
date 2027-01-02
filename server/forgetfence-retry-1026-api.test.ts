// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE W7, the room Retry (DESIGN-FORGET-FENCE-1216 A "Retry reads before body wait", B "Resolve Retry after the body wait. Never
// turn a Forget hold into an ordinary retryable refusal"). Owners: these witnesses and the Retry fix (index.ts room request retry route,
// retryRoomRequest) = MC63 (cl-fencebuild4); the room_requests Forget place = MC63 (cl-fencebuild3); the fixture = testing/liveforget-fixture.ts
// (cl-liveforget2); the live word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
//   RETRY-HELD  a closed room owner send whose words a Forget took is not run again by Retry: refused, no new request, no engine input
//   RETRY-RACE  a Retry whose body is still arriving while the Forget runs is judged after the body: refused, the old words never run
//   RETRY-CLEAN control: a closed owner send the Forget did not touch is retried as before
// Made-up words only.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { liveforgetFixture, type Bot } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
beforeAll(async () => { await lf.start(); }, 120_000);
afterAll(async () => { await lf.close(); });

type Room = { id: string; threadId: string };
async function newRoom(bot: Bot): Promise<Room> {
  const made = await lf.api("POST", "/api/groups", { name: `Retry room ${bot.id.slice(0, 6)}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status, made.text).toBeLessThan(300);
  return made.body.group as Room;
}
const requestRows = (room: Room) => lf.readDb(db => db.prepare("SELECT id, verb, state, admission_key, payload_text FROM room_requests WHERE group_id=? ORDER BY created_at, id")
  .all(room.id) as Array<{ id: string; verb: string; state: string; admission_key: string; payload_text: string | null }>);
/** A room owner send that waited behind a held room turn and was cancelled by the owner: a closed request Retry may run again. */
async function closedOwnerSend(bot: Bot, room: Room, text: string) {
  for (const file of ["live", "release"]) rmSync(join(lf.askDir(), file), { force: true });
  // the fake engine holds the next turn (one-shot hold file) until the release file exists
  writeFileSync(join(lf.askDir(), "hold"), "");
  const first = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: "Fixture: open the board" });
  expect(first.status, first.text).toBeLessThan(300);
  await expect.poll(lf.liveTurnId, { timeout: 15_000 }).not.toBeNull();
  const queued = await lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text });
  expect(queued.status, queued.text).toBeLessThan(300);
  let row: { id: string; state: string } | undefined;
  await expect.poll(() => { row = requestRows(room).find(entry => entry.verb === "owner_send" && entry.payload_text?.includes(text)); return row?.state; }, { timeout: 15_000 }).toBe("queued");
  expect((await lf.api("DELETE", `/api/groups/${room.id}/queue/${row!.id}`)).status).toBe(200);
  writeFileSync(join(lf.askDir(), "release"), "");
  await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
  expect(requestRows(room).find(entry => entry.id === row!.id)?.state, "setup: the owner send is closed").toBe("cancelled");
  return row!.id;
}
async function forgetEverywhere(words: string[]) {
  rmSync(join(lf.askDir(), "forget-result.json"), { force: true });
  writeFileSync(join(lf.askDir(), "forget-request.json"), JSON.stringify({ words, reach: "owner" }));
  await expect.poll(() => existsSync(join(lf.askDir(), "forget-result.json")), { timeout: 60_000 }).toBe(true);
  return JSON.parse(readFileSync(join(lf.askDir(), "forget-result.json"), "utf8")) as { status: number; message?: string };
}
const engineSaw = (room: Room, text: string) => lf.dump(room.threadId).some(row => row.text.includes(text) || (row.system ?? "").includes(text));
/** What Retry left behind: its answer, the requests it made, and whether any engine turn after it carried the line. */
async function afterRetry(room: Room, id: string, status: number, words: string, tail: string) {
  await new Promise(resolve => setTimeout(resolve, 1_500));
  const made = requestRows(room).filter(row => row.admission_key.startsWith(`retry:${id}`));
  console.info("FENCE-RETRY", JSON.stringify({ status, made, dump: lf.dump(room.threadId).map(row => row.text.slice(-200)) }));
  return { status, made: made.length, words: engineSaw(room, words), rewritten: engineSaw(room, tail) };
}

posixOnly("a room Retry never runs words a Forget took", () => {
  it("RETRY-HELD a closed room owner send whose words a Forget took is refused by Retry, no new request, no engine input", async () => {
    const word = "Quillmarsh";
    const bot = await lf.newBot("Retry held"), room = await newRoom(bot);
    const id = await closedOwnerSend(bot, room, `Fixture: post ${word} on the noticeboard`);
    expect((await forgetEverywhere([word])).status).toBe(200);
    const retried = await lf.api("POST", `/api/groups/${room.id}/requests/${id}/retry`, {});
    expect(await afterRetry(room, id, retried.status, word, "on the noticeboard")).toEqual({ status: 409, made: 0, words: false, rewritten: false });
  }, 180_000);

  it.each([["a pasted folder", String.raw`{"folder":"C:\temp\randy"}`], ["plain words", "Ask Randy first"]])("REACH-REPLY a clean reply waiting behind a room turn never takes the quoted line to the bot: %s", async (_name, line) => {
    const bot = await lf.newBot("Quoted line"), room = await newRoom(bot);
    const post = (body: object) => lf.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, ...body });
    expect((await post({ text: line })).status).toBeLessThan(300);
    await expect.poll(async () => (await lf.messages(room.threadId)).some(message => message.role === "bot" && message.kind === "text"), { timeout: 30_000 }).toBe(true);
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    const quoted = (await lf.messages(room.threadId)).find(message => message.role === "user" && message.text === line);
    for (const file of ["live", "release"]) rmSync(join(lf.askDir(), file), { force: true });
    writeFileSync(join(lf.askDir(), "hold"), "");
    expect((await post({ text: "Fixture: open the board" })).status).toBeLessThan(300);
    await expect.poll(lf.liveTurnId, { timeout: 15_000 }).not.toBeNull();
    expect((await post({ text: "Is this still right?", replyToId: quoted.id })).status).toBeLessThan(300);
    const waiting = () => requestRows(room).find(row => row.verb === "owner_send" && row.payload_text === "Is this still right?")?.state;
    await expect.poll(waiting, { timeout: 15_000 }).toBe("queued");
    const from = lf.dump(room.threadId).length;
    const forgot = await forgetEverywhere(["Randy"]);
    expect(forgot.status, forgot.message).toBe(200);
    writeFileSync(join(lf.askDir(), "release"), "");
    await expect.poll(() => lf.busy(bot.id), { timeout: 30_000 }).toBe(false);
    expect((await post({ text: "Please count the boxes" })).status).toBeLessThan(300);
    await expect.poll(() => engineSaw(room, "Please count the boxes"), { timeout: 30_000 }).toBe(true);
    const got = lf.dump(room.threadId).slice(from).map(row => `${row.text}\n${row.system ?? ""}`).join("\n");
    expect({ word: /randy/i.test(got), waiting: waiting(), shown: (await lf.messages(room.threadId)).find(message => message.id === quoted.id)?.text }).toEqual({ word: false, waiting: "cancelled", shown: line });
  }, 180_000);

  it("RETRY-RACE a Retry whose body arrives while the Forget runs is judged after the body: refused, the old words never run", async () => {
    const word = "Tamberlode";
    const bot = await lf.newBot("Retry race"), room = await newRoom(bot);
    const id = await closedOwnerSend(bot, room, `Fixture: carry ${word} to the shed`);
    const secret = (await lf.api("GET", "/api/desktop-secret")).body.secret as string;
    let push!: (text: string) => void, end!: () => void;
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = text => controller.enqueue(new TextEncoder().encode(text)); end = () => controller.close(); } });
    push("{");
    const answer = fetch(`${lf.fixture.info.url}/api/groups/${room.id}/requests/${id}/retry`, { method: "POST", body, duplex: "half",
      headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret } } as RequestInit);
    // the route has read the request and waits for its body
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect((await forgetEverywhere([word])).status).toBe(200);
    push("}"); end();
    const status = (await answer).status;
    expect(await afterRetry(room, id, status, word, "to the shed")).toEqual({ status: 409, made: 0, words: false, rewritten: false });
  }, 180_000);

  it("RETRY-CLEAN control: a closed owner send the Forget did not touch is retried and runs", async () => {
    const bot = await lf.newBot("Retry clean"), room = await newRoom(bot);
    const id = await closedOwnerSend(bot, room, "Fixture: sweep the porch");
    expect((await forgetEverywhere(["Ormsby-unrelated"])).status).toBe(200);
    const retried = await lf.api("POST", `/api/groups/${room.id}/requests/${id}/retry`, {});
    expect(retried.status, retried.text).toBe(200);
    await expect.poll(() => engineSaw(room, "sweep the porch"), { timeout: 30_000 }).toBe(true);
  }, 180_000);
});
