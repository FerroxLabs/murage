// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Every server is control-murage's isolated fake-engine fixture. Hooks only
// observe production boundaries or inject deterministic pre-write refusals.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { openSse } from "./testing/sse.ts";
import {
  fencePendingTurnHooks, fixture, headers, api, login, rows, messages, scenario, KEPT_FIXTURE_ANSWER, HELD_FIXTURE_LEAD, make, finished,
  LEDGER_REFUSAL_LINE, busy, ids, MESSAGE_ONLY_NOTE, memoryNotes, recoveryTiers, noticeFiles, leaveNotice, leaveLegacyMessageOnlyNotice,
  savedCursor, directIdle, resets, FORGOTTEN_FIXTURE_LINE, SHORT_FORGOTTEN_FIXTURE_LINE,
} from "./testing/fence-pending-turn-fixture.ts";
describe("pending fence turns in an isolated server", () => {
  fencePendingTurnHooks();
  // IMGREAD-1020 (field, 1.0.20): a chat whose memory check was still pending could not see any attached screenshot, on Claude and on
  // Codex. T3 sends such a turn memory-free, and the memory-free dispatch dropped the turn's pictures while their tags stayed in the text.
  // These run the REAL adapters against the scripted CLIs and read the bytes that reached the engine's transport.
  const IMGREAD_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
  let imgreadUploads = 0;
  const uploadPicture = async (thread: string) => {
    const bytes = Buffer.concat([IMGREAD_PNG, Buffer.from([imgreadUploads++])]);
    const r = await fetch(`${fixture.info.url}/api/attachments?threadId=${encodeURIComponent(thread)}`, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: bytes });
    expect(r.status).toBe(201);
    return { path: ((await r.json()) as { path: string }).path, data: bytes.toString("base64") };
  };
  const engineWire = (route: string) => {
    const file = join(fixture.info.dataDir, "wire-" + (route === "claudeAgent" ? "claude" : "codex"));
    if (!existsSync(file)) return "";
    const dump = JSON.parse(readFileSync(file, "utf8"));
    return JSON.stringify(route === "claudeAgent" ? dump.prompt : dump.calls.filter((call: any) => call.method === "turn/start").at(-1)?.params.input);
  };
  // Claude only: the fixture's scripted Codex session is not kept across the planted window (it resets on its own session proof), so the
  // kept turn cannot be reached there. The dispatch line is the same for every engine; Codex's transport is held by the rebuild case below.
  it.each(["claudeAgent"])("T3 IMGREAD [%s] the owner's attached picture reaches the engine on a turn kept while its memory check is pending", async route => {
    const f = await make(false);
    // Control, same adapter and same upload path with no pending check: the picture is sent.
    const before = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_FIRST_LOOK\n\n<attached-image path="${before.path}" />` });
    await routeFinished(f, 1);
    const firstWrite = rows("writes").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_FIRST_LOOK"));
    expect(firstWrite).toHaveLength(1);
    expect(firstWrite[0].images).toEqual([{ mimeType: "image/png", data: before.data }]);
    // The field shape: a revoke window that does not settle, over the retained session.
    scenario(f.thread, { storm: true });
    const picture = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_SECOND_LOOK\n\n<attached-image path="${picture.path}" />` });
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_SECOND_LOOK")).length, { timeout: 45000 }).toBe(1);
    await routeFinished(f, 2);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): under the planted window the owner's own turn is no longer "kept" memory-free;
    // it resumes its session as an ordinary turn (no kept line, no reset). The picture assertions below are unchanged.
    expect(rows("storm").filter(r => r.thread === f.thread)).toEqual([{ thread: f.thread, session: true }]);
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`memory continuation kept thread=${f.thread} `);
    expect(resets(f.thread)).toEqual([]);
    const attempt = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_SECOND_LOOK"));
    expect(attempt).toHaveLength(1);
    expect(attempt[0].resumed).toBe(true);
    expect(attempt[0].memory).toBe(false);
    const write = rows("writes").find(r => r.thread === f.thread && r.text.includes("IMGREAD_SECOND_LOOK"));
    expect(write.text).toContain(`<attached-image path="${picture.path}" />`);
    expect(write.images, "the picture the owner attached to this message must be sent with it").toEqual([{ mimeType: "image/png", data: picture.data }]);
    // And on the engine's own transport, as that engine takes a picture.
    await expect.poll(() => engineWire(route)).toContain("IMGREAD_SECOND_LOOK");
    expect(engineWire(route)).toContain(route === "claudeAgent" ? `"data":"${picture.data}"` : `data:image/png;base64,${picture.data}`);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): the turn is not memory-free any more, so the owner's own
    // earlier line rides along as context; the earlier line's PICTURE still does not (next assertion, unchanged).
    expect(JSON.stringify(write)).toContain("IMGREAD_FIRST_LOOK");
    expect(JSON.stringify(write.images)).not.toContain(before.data);
  }, 180000);
  it.each(["claudeAgent"])("IMGREAD [%s] the owner's attached picture reaches the engine on the last, message-only rebuild", async route => {
    const f = await make();
    // Two refusals at the write walk the production rebuild ladder to its last rung with the stored message and its bound picture.
    scenario(f.thread, { refusals: 2 });
    const picture = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_MESSAGE_ONLY\n\n<attached-image path="${picture.path}" />` });
    await routeFinished(f, 1);
    const last = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_MESSAGE_ONLY")).at(-1)!;
    // SABLE-IDENTITY-1020 (this pin was v1.0.20's empty system): a memory-free send keeps the bot's instructions, never stored memory.
    expect(last.memory).toBe(false); expect(last.transcript ?? []).toEqual([]); expect(last.system).toContain("You are Fence fixture");
    const write = rows("writes").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_MESSAGE_ONLY")).at(-1)!;
    expect(write.attempt, "the write that went out is the last rung's").toBe(2);
    expect(write.images).toEqual([{ mimeType: "image/png", data: picture.data }]);
    await expect.poll(() => engineWire(route)).toContain("IMGREAD_MESSAGE_ONLY");
    expect(engineWire(route)).toContain(route === "claudeAgent" ? `"data":"${picture.data}"` : `data:image/png;base64,${picture.data}`);
  }, 180000);
  // Codex: the injected write refusals do not walk the scripted Codex CLI through the ladder, so (as CTX-ROUTE does) the fixture enters the
  // last rebuild directly. That entry appends its own message row, so the picture is one this conversation bound on the turn before.
  it.each(["codex"])("IMGREAD [%s] a picture bound to the conversation reaches the engine on the last, message-only rebuild", async route => {
    const f = await make();
    const picture = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_BOUND_LOOK\n\n<attached-image path="${picture.path}" />` });
    await routeFinished(f, 1);
    const bound = rows("writes").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_BOUND_LOOK"));
    expect(bound).toHaveLength(1);
    expect(bound[0].images).toEqual([{ mimeType: "image/png", data: picture.data }]);
    scenario(f.thread, { rebuildTier: 2 });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_MESSAGE_ONLY\n\n<attached-image path="${picture.path}" />` });
    await routeFinished(f, 2);
    const last = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_MESSAGE_ONLY")).at(-1)!;
    // SABLE-IDENTITY-1020 (this pin was v1.0.20's message-only last resort): the last rebuild of a typed turn keeps the bot's instructions
    // and replays its recent lines judged shown, as CTX-ROUTE tier 2 does. The transcript field is not asserted: this adapter does not replay
    // it natively; the text is what goes out. The picture is still sent once (write.images below).
    expect(last.memory).toBe(false); expect(last.system).toContain("You are Fence fixture");
    // rel/1023: a replayed line that carries an image is annotated first (turn-context.ts replayImageText), so the words follow on the next line.
    expect(last.text).toMatch(/^User: \[These images were attached to an earlier message\.[^\n]*\]\n.*IMGREAD_BOUND_LOOK/m);
    expect((last.transcript ?? []).some((entry: { text: string }) => entry.text.includes("IMGREAD_BOUND_LOOK")), "the replay is the judged earlier line").toBe(true);
    const write = rows("writes").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_MESSAGE_ONLY")).at(-1)!;
    expect(write.images).toEqual([{ mimeType: "image/png", data: picture.data }]);
    await expect.poll(() => engineWire(route)).toContain("IMGREAD_MESSAGE_ONLY");
    expect(engineWire(route)).toContain(`data:image/png;base64,${picture.data}`);
    // The replayed line names the same picture: the engine still gets it once.
    expect(engineWire(route).split(picture.data).length - 1, "the picture goes to the engine once").toBe(1);
  }, 180000);
  it.each(["claudeAgent"])("IMGREAD [%s] room: the owner's attached picture reaches the member on the last, message-only rebuild", async route => {
    const f = await make(true);
    scenario(f.thread, { refusals: 2 });
    const picture = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_ROOM_MESSAGE_ONLY\n\n<attached-image path="${picture.path}" />` });
    await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    const last = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_ROOM_MESSAGE_ONLY")).at(-1)!;
    // SABLE-IDENTITY-1020 (this pin was v1.0.20's empty system): a room member's memory-free send keeps its identity, never stored memory.
    expect(last.memory).toBe(false); expect(last.system).toContain("You are Fence fixture");
    const write = rows("writes").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_ROOM_MESSAGE_ONLY")).at(-1)!;
    expect(write.attempt).toBe(2);
    expect(write.images).toEqual([{ mimeType: "image/png", data: picture.data }]);
    await expect.poll(() => engineWire(route)).toContain("IMGREAD_ROOM_MESSAGE_ONLY");
    expect(engineWire(route)).toContain(`"data":"${picture.data}"`);
  }, 180000);
  // IMGREAD (1.0.20 field): the T3 kept path sends the owner's text alone, but the picture the owner attached to that very message is
  // part of it, not remembered context. 1.0.20 dropped it with the remembered context (images: ... selectiveDropped ? undefined), so a
  // bot's own chat on Claude, Codex or Fuigo got the tag and "the image is already in front of you" and no image, while a Project chat
  // (the room path, never kept) still saw it. Observed at the real adapter's stdin bytes (recordingCli), the bytes the engine receives.
  const upload = async (thread: string) => {
    const response = await fetch(`${fixture.info.url}/api/attachments?threadId=${thread}`, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: IMGREAD_PNG });
    expect(response.status).toBe(201);
    return await response.json() as { path: string; mime: string };
  };
  /** What the engine received from the first byte after `marker` (the turn's own frame onward). PNG bytes as base64 start with iVBORw0KGgo. */
  const receivedAfter = (marker: string) => { const bytes = readFileSync(join(fixture.info.dataDir, "wire-bytes"), "utf8"); const at = bytes.lastIndexOf(marker); return at < 0 ? "" : bytes.slice(at); };
  const kept = (thread: string) => readFileSync(fixture.info.logPath, "utf8").includes(`memory continuation kept thread=${thread} `);
  it.each(["claudeAgent", "codex", "customAcp", "fuigoAgent"])("T3 IMGREAD [%s] an owner's resumed turn kept on checking:pending still hands the engine the image attached to that message", async () => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the second turn must resume a retained session" }).toBeTruthy();
    expect(receivedAfter("Previous fixture message")).not.toContain("iVBORw0KGgo");
    const saved = await upload(f.thread);
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_OWNER_MESSAGE\n<attached-image path="${saved.path}" />` }); await routeFinished(f, 2);
    expect(rows("storm").filter(r => r.thread === f.thread), "the fixture must plant its window over a retained session").toEqual([{ thread: f.thread, session: true }]);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): the owner's own turn is not kept memory-free under the window; it resumes.
    expect(kept(f.thread), "the owner's own turn reads no pending window: no kept path").toBe(false);
    expect(resets(f.thread)).toEqual([]);
    expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("IMGREAD_OWNER_MESSAGE")).map(r => r.resumed)).toEqual([true]);
    const received = receivedAfter("IMGREAD_OWNER_MESSAGE");
    expect(received, "the turn's own frame reached the engine").toContain("IMGREAD_OWNER_MESSAGE");
    expect(received, "the attached picture's bytes reached the engine with the kept turn").toContain("iVBORw0KGgo");
    // still nothing remembered added on the kept path
    expect(received).not.toContain("Previous fixture message");
  }, 180000);
  it("T3 IMGREAD [claudeAgent] a kept turn never inlines a picture this conversation did not bind (no access beyond the attachment)", async () => {
    const other = await make();
    const foreign = await upload(other.thread);
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f)).toBeTruthy();
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_FOREIGN_MESSAGE\n<attached-image path="${foreign.path}" />` }); await routeFinished(f, 2);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): no kept path on the owner's own turn; the binding rule below is unchanged.
    expect(kept(f.thread)).toBe(false);
    expect(resets(f.thread)).toEqual([]);
    const received = receivedAfter("IMGREAD_FOREIGN_MESSAGE");
    expect(received).toContain("IMGREAD_FOREIGN_MESSAGE");
    expect(received, "a path bound to another conversation is never read into this turn").not.toContain("iVBORw0KGgo");
  }, 180000);
  it("T3 IMGREAD [claudeAgent] a room chat under the same window still hands the engine its attached image", async () => {
    const f = await make(true);
    const roomFinished = async (want: number) => {
      await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(want);
      await expect.poll(() => busy(f, true)).toBe(false);
    };
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await roomFinished(1);
    const saved = await upload(f.thread);
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_ROOM_MESSAGE\n<attached-image path="${saved.path}" />` }); await roomFinished(2);
    const received = receivedAfter("IMGREAD_ROOM_MESSAGE");
    expect(received).toContain("IMGREAD_ROOM_MESSAGE");
    expect(received).toContain("iVBORw0KGgo");
  }, 180000);
  // Astra f212385: only the pictures of the message a memory-free turn carries ride with it, never a removed picture's path, never a
  // picture removed before the write, never on a line nobody proved was the owner's; a queued room turn carries its own source's picture;
  // and an actual Project (channelProject) delivers like any room. Real Claude adapter, scripted CLI, bytes read at the engine's transport.
  const holdSeen = () => existsSync(join(fixture.info.dataDir, "imgread-hold-seen"));
  const releaseHold = () => writeFileSync(join(fixture.info.dataDir, "imgread-hold-gate"), "go");
  const marked = (thread: string, marker: string, file = "writes") => rows(file).filter(r => r.thread === thread && String(r.text).includes(marker));
  it("T3 IMGREAD [claudeAgent] a drained queue kept on checking:pending sends the last line's own picture, never an earlier line's", async () => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the batch must resume a retained session" }).toBeTruthy();
    // A held turn keeps the bot busy, so the next two messages queue and drain as one batch.
    await api("POST", f.route, { threadId: f.thread, text: "IMGREAD_HOLD this turn" });
    await expect.poll(holdSeen, { timeout: 30000 }).toBe(true);
    const a = await uploadPicture(f.thread), b = await uploadPicture(f.thread);
    expect((await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_QUEUED_A\n\n<attached-image path="${a.path}" />` })).queued).toBe(true);
    expect((await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_QUEUED_B\n\n<attached-image path="${b.path}" />` })).queued).toBe(true);
    scenario(f.thread, { storm: true });
    releaseHold();
    await expect.poll(() => marked(f.thread, "IMGREAD_QUEUED_B").length, { timeout: 60000 }).toBe(1);
    await routeFinished(f, 3);
    expect(rows("storm").filter(r => r.thread === f.thread), "the fixture must plant its window over a retained session").toEqual([{ thread: f.thread, session: true }]);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL, with 01:12:43Z "owner turns read durable deny rows, no pending
    // window"): this row asserted the owner's drained batch took the kept path and was cut to a memory-free turn of its last line and that
    // line's picture only. The owner's own turn reads no pending window, so there is no kept path and nothing is cut: the batch is written
    // once, with both queued lines, and each line's own picture reaches the engine. (Which rebuild carries it is the bundle fence's
    // business, removed for owner turns by q1023-ownerfence: not asserted here.)
    expect(kept(f.thread), "the owner's own batch reads no pending window: no kept path").toBe(false);
    expect(resets(f.thread).filter(line => line.includes("checking:pending"))).toEqual([]);
    const write = marked(f.thread, "IMGREAD_QUEUED_B")[0];
    expect(write.text, "the batch is not cut to its last line: the earlier queued line is written with it").toContain("IMGREAD_QUEUED_A");
    expect(write.images, "each queued line's own picture rides with the batch, in order").toEqual([{ mimeType: "image/png", data: a.data }, { mimeType: "image/png", data: b.data }]);
    await expect.poll(() => engineWire("claudeAgent")).toContain("IMGREAD_QUEUED_B");
    expect(engineWire("claudeAgent")).toContain(`"data":"${b.data}"`);
    expect(engineWire("claudeAgent"), "the earlier line's picture reached the engine too").toContain(`"data":"${a.data}"`);
  }, 180000);
  it.each([false, true])("IMGREAD [claudeAgent] a removed picture's path never reaches the engine on the last, message-only rebuild (room=%s)", async room => {
    const f = await make(room);
    const gone = await uploadPicture(f.thread), picture = await uploadPicture(f.thread);
    await api("POST", "/api/storage/attachments/remove", { names: [basename(gone.path)] });
    scenario(f.thread, { refusals: 2 });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_REMOVED_LOOK\n\n<attached-image path="${gone.path}" />\n\n<attached-image path="${picture.path}" />` });
    await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    const write = marked(f.thread, "IMGREAD_REMOVED_LOOK").at(-1)!;
    expect(write.attempt, "the write that went out is the last rung's").toBe(2);
    expect(write.memory).toBe(false);
    expect(write.images).toEqual([{ mimeType: "image/png", data: picture.data }]);
    expect(write.text).toContain(picture.path);
    expect(write.text, "the removed picture's path leaves the message-only prompt").not.toContain(gone.path);
    await expect.poll(() => engineWire("claudeAgent")).toContain("IMGREAD_REMOVED_LOOK");
    expect(engineWire("claudeAgent")).not.toContain(gone.path);
  }, 180000);
  it.each([false, true])("IMGREAD [claudeAgent] a picture removed after it was read is not sent at the adapter's write (room=%s)", async room => {
    const f = await make(room);
    const picture = await uploadPicture(f.thread);
    // The fixture removes it (storage's marker) inside the adapter's write, after collection read it and before the server's check.
    scenario(f.thread, { removeAtWrite: picture.path });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_REMOVED_AT_WRITE\n\n<attached-image path="${picture.path}" />` });
    await expect.poll(() => marked(f.thread, "IMGREAD_REMOVED_AT_WRITE").length + marked(f.thread, "IMGREAD_REMOVED_AT_WRITE", "refused-submits").length, { timeout: 60000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(f, room), { timeout: 60000 }).toBe(false);
    for (const write of marked(f.thread, "IMGREAD_REMOVED_AT_WRITE")) expect(JSON.stringify(write.images ?? []), "no write carries the removed picture").not.toContain(picture.data);
    expect(engineWire("claudeAgent")).not.toContain(picture.data);
    expect(marked(f.thread, "IMGREAD_REMOVED_AT_WRITE", "refused-submits").length, "the server refused the write that held it").toBeGreaterThan(0);
  }, 180000);
  it("IMGREAD [claudeAgent] room: a line nobody proved was the owner's carries no picture on the last, message-only rebuild", async () => {
    const f = await make(true);
    const picture = await uploadPicture(f.thread);
    scenario(f.thread, { refusals: 2, roomUnproven: true });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_ROOM_UNPROVEN\n\n<attached-image path="${picture.path}" />` });
    await expect.poll(() => marked(f.thread, "IMGREAD_ROOM_UNPROVEN").length, { timeout: 60000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(f, true), { timeout: 60000 }).toBe(false);
    const write = marked(f.thread, "IMGREAD_ROOM_UNPROVEN").at(-1)!;
    expect(write.attempt, "the write that went out is the last rung's").toBe(2);
    expect(write.memory).toBe(false);
    expect(write.images ?? []).toEqual([]);
    expect(engineWire("claudeAgent")).not.toContain(picture.data);
  }, 180000);
  it("IMGREAD [claudeAgent] room: the newest line's picture never rides a queued turn that answers an earlier message", async () => {
    const f = await make(true);
    // Lane queuedhop's shape: the member is busy in another room, so the owner's message A is queued as a turn whose source is A; the
    // owner's next line B, with its own picture, is the room's newest line when A's turn runs and rebuilds to its last rung.
    const busyRoom = (await api("POST", "/api/groups", { name: "Busy room", memberIds: [f.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: f.bot.id } } })).group;
    await api("POST", `/api/groups/${busyRoom.id}/messages`, { threadId: busyRoom.threadId, text: "IMGREAD_HOLD in the other room" });
    await expect.poll(holdSeen, { timeout: 30000 }).toBe(true);
    const a = await uploadPicture(f.thread), b = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_ROOM_SOURCE_A\n\n<attached-image path="${a.path}" />` });
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_ROOM_LATER_B\n\n<attached-image path="${b.path}" />` });
    await expect.poll(async () => (await messages(f.thread)).some(m => m.role === "user" && String(m.text).includes("IMGREAD_ROOM_LATER_B")), { message: "B is in the room before A's queued turn runs" }).toBe(true);
    scenario(f.thread, { refusals: 2 });
    releaseHold();
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && r.attempt === 2).length, { timeout: 90000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(f, true), { timeout: 60000 }).toBe(false);
    const last = rows("writes").find(r => r.thread === f.thread && r.attempt === 2)!;
    expect(last.memory).toBe(false);
    expect(String(last.text), "the queued turn's last rung carries no newest-line text").not.toContain("IMGREAD_ROOM_LATER_B");
    expect(last.images ?? [], "and none of the newest line's pictures").toEqual([]);
  }, 180000);
  it("IMGREAD [claudeAgent] room: a queued turn's message-only prompt carries the picture of the message it was queued for", async () => {
    const f = await make(true);
    await api("POST", f.route, { threadId: f.thread, text: "IMGREAD_HOLD room turn" });
    await expect.poll(holdSeen, { timeout: 30000 }).toBe(true);
    const a = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_ROOM_SOURCE_A\n\n<attached-image path="${a.path}" />` });
    await api("POST", f.route, { threadId: f.thread, text: "IMGREAD_ROOM_LATER_B" });
    scenario(f.thread, { refusals: 2 });
    releaseHold();
    await expect.poll(() => marked(f.thread, "IMGREAD_ROOM_SOURCE_A").filter(r => r.attempt === 2).length, { timeout: 90000 }).toBeGreaterThan(0);
    await expect.poll(() => busy(f, true), { timeout: 60000 }).toBe(false);
    const write = marked(f.thread, "IMGREAD_ROOM_SOURCE_A").find(r => r.attempt === 2)!;
    expect(write.memory).toBe(false);
    expect(write.text, "the queued turn's message-only prompt is its own source").not.toContain("IMGREAD_ROOM_LATER_B");
    expect(write.images, "the source message's own picture rides with it").toEqual([{ mimeType: "image/png", data: a.data }]);
  }, 180000);
  it("IMGREAD [claudeAgent] Project: the owner's attached picture reaches the lead on the last, message-only rebuild", async () => {
    const f = await make(true, true);
    const group = (await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread);
    expect(group.channelProject, "an actual Project, not a plain room").toMatchObject({ goal: "Fixture project", status: "active" });
    scenario(f.thread, { refusals: 2 });
    const picture = await uploadPicture(f.thread);
    await api("POST", f.route, { threadId: f.thread, text: `IMGREAD_PROJECT_MESSAGE_ONLY\n\n<attached-image path="${picture.path}" />` });
    await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    const write = marked(f.thread, "IMGREAD_PROJECT_MESSAGE_ONLY").at(-1)!;
    expect(write.attempt).toBe(2); expect(write.memory).toBe(false);
    expect(write.images).toEqual([{ mimeType: "image/png", data: picture.data }]);
    await expect.poll(() => engineWire("claudeAgent")).toContain("IMGREAD_PROJECT_MESSAGE_ONLY");
    expect(engineWire("claudeAgent")).toContain(`"data":"${picture.data}"`);
  }, 180000);
  it("CTX-HEAL keeps a healthy tier-one cursor after restart", async () => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "EARLIER_CONVERSATION_LINE" }); await finished(f.thread); await directIdle(f);
    // A first rebuild carries history but uses the same left-out note as selective recovery: this cannot justify a heal.
    scenario(f.thread, { refusals: 1 });
    await api("POST", f.route, { threadId: f.thread, text: "HEALTHY_REBUILD" }); await finished(f.thread, 2); await directIdle(f);
    await expect.poll(() => savedCursor(f)).toBeTruthy();
    const saved = savedCursor(f);
    expect(saved).toBeTruthy();
    scenario(f.thread, {}); await fixture.restart(); await login();
    await api("POST", f.route, { threadId: f.thread, text: "HEALTHY_CONTINUATION" }); await finished(f.thread, 3);
    const next = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("HEALTHY_CONTINUATION"));
    expect(next).toHaveLength(1); expect(next[0].resumed).toBe(true); expect(next[0].cursor).toEqual(saved);
  }, 120000);
  const routeFinished = async (f: { bot: { id: string }; thread: string }, want: number) => {
    await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(want);
    await directIdle(f);
    expect((await messages(f.thread)).filter(m => m.role === "bot" && m.kind === "text" && m.id !== "ctx-withheld").length).toBeGreaterThanOrEqual(want);
  };
  for (const route of ["grokAgent", "fuigoAgent", "claudeAgent"]) it.each([
    { cell: "WM-D1", restart: false },
    { cell: "WM-D1r", restart: true },
  ])(`T3 $cell [${route}] reuses a replay session while the owner check remains pending`, async ({ restart }) => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "Earlier fixture conversation" });
    await routeFinished(f, 1);
    scenario(f.thread, { rebuildTier: 2 });
    await api("POST", f.route, { threadId: f.thread, text: "Fixture recovery input" });
    await routeFinished(f, 2);
    const replay = rows("writes").find(r => r.thread === f.thread && r.text.includes("Fixture recovery input"));
    expect(JSON.stringify(replay), "the last resort carried the prior exchange").toContain("Earlier fixture conversation");
    const cursor = savedCursor(f);
    expect(cursor, "the replay session publishes a cursor").toBeTruthy();
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this row read the replay mark on the last resort's note row. No note row is written now, so
    // nothing can mark the replay session as a legacy message-only one: it is reused on its own cursor (the oracles below are unchanged).
    expect(await memoryNotes(f.thread)).toEqual([]);
    expect(recoveryTiers(f.thread).at(-1), "the last resort is logged at tier 2").toBe(2);
    const databaseFile = join(fixture.info.dataDir, "messages.db");
    if (restart) {
      // The upgrade path, through the real boot pass twice: a build through 1.0.23 left this session's released message-only note
      // (boot writes that one row), and a later one left the released obligation that carries the replay mark over the row already
      // written (boot patches it, as 1.0.23 did: the mark keeps a healthy replay session from being healed as a legacy one).
      const stored = () => { const db = new DatabaseSync(databaseFile, { readOnly: true }); try { return db.prepare("SELECT json_extract(json,'$.memoryReplay') AS replay, json_extract(json,'$.turnId') AS turn FROM messages WHERE thread_id=? AND id=?").all(f.thread, id); } finally { db.close(); } };
      const id = await leaveLegacyMessageOnlyNotice(f.thread, "Fixture recovery input");
      scenario(f.thread, {});
      await fixture.restart(); await login();
      await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
      const first = stored();
      expect(first.map(row => row.replay), "boot wrote the legacy note row once, unmarked").toEqual([null]);
      leaveNotice({ threadId: f.thread, id, line: MESSAGE_ONLY_NOTE, released: true, turnId: String(first[0].turn), memoryReplay: true });
      await fixture.restart(); await login();
      await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
      expect(stored().map(row => [row.replay, row.turn]), "boot marked the same row as a replay, once").toEqual([[1, first[0].turn]]);
    }
    const priorClaude = rows("wire-history").at(-1);
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: "Fixture pending input" });
    await routeFinished(f, 3);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("Fixture pending input"));
    // ALIGNED to the shipped owner-turn removal (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL; 07:45:34Z (4) names T3 as an owner row): the owner's
    // own direct turn has no pending-check wait and no partial-replay reset, so under a window that never settles it simply continues
    // on the replay session it already has, is written once, and no kept-on-checking line and no refresh happens (the 01:12:43Z refresh flip
    // is itself superseded: the partial-replay reset is deleted for owner turns).
    expect(attempts.map(r => r.cursor), "the owner turn continues on the saved replay session").toEqual([cursor]);
    expect(attempts.map(r => r.resumed)).toEqual([true]);
    if (route === "claudeAgent") {
      const next = rows("wire-history").findLast(row => JSON.stringify(row.prompt).includes("Fixture pending input"));
      expect(next, "Claude received the owner prompt").toBeTruthy();
      const resume = next.argv.indexOf("--resume");
      expect(next.pid === priorClaude?.pid || (resume !== -1 && next.argv[resume + 1] === cursor), "Claude continued the replay session").toBe(true);
    } else {
      const prompt = rows("wire-rpc").findLast(row => row.method === "session/prompt" && JSON.stringify(row.params.prompt).includes("Fixture pending input"));
      expect(prompt?.params.sessionId, "ACP wrote the owner prompt to the saved session").toBe(cursor);
    }
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("Fixture pending input"))).toHaveLength(1);
    expect(resets(f.thread).filter(line => line.includes("checking:pending"))).toEqual([]);
    expect(resets(f.thread).some(line => line.includes("reason=partial-replay-settled")), "no partial-replay refresh on an owner turn").toBe(false);
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`memory continuation kept thread=${f.thread} `);
  }, 150000);
  it("WM-D2 [grokAgent] a last resort with no replay leaves no cursor", async () => {
    const f = await make();
    scenario(f.thread, { rebuildTier: 2, noReplaySeed: true });
    await api("POST", f.route, { threadId: f.thread, text: "Fixture message without history" });
    await routeFinished(f, 1);
    const write = rows("writes").find(r => r.thread === f.thread);
    expect(write?.transcript ?? []).toEqual([]);
    expect(savedCursor(f), "a message-only rebuild left its cursor unpublished").toBeUndefined();
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "Fixture follow-up after message-only recovery" });
    await routeFinished(f, 2);
    expect(rows("attempts").find(r => r.thread === f.thread && r.text.includes("Fixture follow-up"))?.resumed).toBe(false);
  }, 120000);
  for (const route of ["grokAgent", "fuigoAgent", "claudeAgent"]) {
    it.each([
      { cell: "WM-D3", denySession: false },
      { cell: "WM-D7", denySession: true },
    ])(`T3 $cell [${route}] retires the replay session after revocation`, async ({ denySession }) => {
      const f = await make();
      await api("POST", f.route, { threadId: f.thread, text: "Earlier fixture conversation" });
      await routeFinished(f, 1);
      const priorText = rows("terminal-replies").find(r => r.thread === f.thread)?.text;
      const oldReply = (await messages(f.thread)).find(m => m.role === "bot" && m.kind === "text" && m.text === priorText);
      expect(oldReply?.text).toBeTruthy();
      scenario(f.thread, { rebuildTier: 2 });
      await api("POST", f.route, { threadId: f.thread, text: "Fixture recovery input" });
      await routeFinished(f, 2);
      const replay = rows("writes").find(r => r.thread === f.thread && r.text.includes("Fixture recovery input"));
      expect(JSON.stringify(replay), "the last resort carried the old reply").toContain(oldReply.text);
      const cursor = savedCursor(f);
      if (denySession) {
        scenario(f.thread, { storm: true, settledDeny: true });
      } else {
        await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${oldReply.id}` });
        scenario(f.thread, {});
      }
      await api("POST", f.route, { threadId: f.thread, text: "Fixture input after revocation" });
      await routeFinished(f, 3);
      expect(resets(f.thread).some(line => line.includes("deny-session")), "the replay session reached the denial reset").toBe(true);
      const next = rows("attempts").find(r => r.thread === f.thread && r.text.includes("Fixture input after revocation"));
      expect(next?.resumed).toBe(false);
      expect(savedCursor(f)).not.toEqual(cursor);
      if (!denySession) expect(next?.transcript?.map((line: { id?: string }) => line.id) ?? []).not.toContain(oldReply.id);
    }, 150000);
  }
  // WM-Q1/WM-Q2 (ASTRA ecfe16d56a, index.ts last-resort replay; ASTRA 4b40881687: reach it through production admission). A replayed entry
  // carries the excerpt of the line it replies to (transcriptText). The quoted line sits outside the last resort's recent window, so only
  // the quote carries its words. The recovery turn is refused twice at the real send fence (a pending check over the thread), the real
  // rebuild marks the third dispatch as the last resort and takeLastResort admits it: no tier or redispatch state is injected.
  const quotedLastResort = async (route: string, hold: object) => {
    const f = await make(false, false, route === "grokAgent" ? "grok-4.7" : undefined);
    await api("POST", f.route, { threadId: f.thread, text: "QUOTED_SOURCE_LINE fixture words" });
    await routeFinished(f, 1);
    const quoted = (await messages(f.thread)).find(m => m.role === "user" && m.text === "QUOTED_SOURCE_LINE fixture words");
    expect(quoted?.id).toBeTruthy();
    // The history and the quoting line are seeded when the recovery turn starts, so no engine session ever held the quoted line's words.
    scenario(f.thread, { refusals: 2, fullFixtureHistory: true, seedQuoting: quoted.id, ...hold });
    await api("POST", f.route, { threadId: f.thread, text: "Fixture recovery input" });
    return { f, quoted };
  };
  const admittedLastResort = (f: { thread: string }) => {
    expect(rows("route-tier-served").filter(r => r.thread === f.thread), "the harness injected no redispatch tier for this thread").toEqual([]);
    const refused = rows("refused-submits").filter(r => r.thread === f.thread && String(r.text).includes("Fixture recovery input"));
    expect(refused.map(r => r.attempt), "the recovery turn was refused twice at the send fence").toEqual([0, 1]);
    expect(rows("judge-entry").filter(r => r.thread === f.thread).at(-1)?.lastResort, "production admission made the third build the last resort").toBe(true);
  };
  it.each(["grokAgent", "claudeAgent"])("T3 WM-Q1 [%s] a quoted line forgotten between render and send never reaches the engine", async route => {
    // The last resort waits after render and before its send fence, while the test forgets the quoted line through the real route.
    const { f, quoted } = await quotedLastResort(route, { holdForRevoke: true, holdAttempt: 2 });
    // Held, or (when the harness injected a tier, which the next call refuses) already served.
    await expect.poll(() => rows("held-for-revoke").filter(r => r.thread === f.thread).length === 1
      || rows("route-tier-served").some(r => r.thread === f.thread), { timeout: 90000 }).toBe(true);
    admittedLastResort(f);
    const rendered = JSON.stringify(rows("held-for-revoke").find(r => r.thread === f.thread));
    expect(rendered, "the last resort rendered the quoting entry").toContain("Fixture quoting line");
    expect(rendered, "the quoting entry carried the quoted words when rendered").toContain("QUOTED_SOURCE_LINE");
    expect(rendered, "the last resort kept only its recent window").not.toContain("Seeded exchange 00");
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${quoted.id}` });
    writeFileSync(join(fixture.info.dataDir, `release-${f.thread}`), "1");
    const recovery = (file: string) => rows(file).filter(r => r.thread === f.thread && JSON.stringify(r).includes("Fixture recovery input"));
    await expect.poll(async () => (await api("GET", `/api/bots/${f.bot.id}/tasks/${f.thread}`)).task?.busy, { timeout: 60000 }).not.toBe(true);
    const thread = await messages(f.thread), ended = thread.slice(thread.findIndex(m => m.text === "Fixture recovery input") + 1);
    expect(recovery("writes").length > 0 || ended.some(m => m.role !== "user"), "the recovery turn ended visibly: " + JSON.stringify(ended)).toBe(true);
    for (const write of recovery("writes")) expect(JSON.stringify(write), "the forgotten quoted line reached the engine").not.toContain("QUOTED_SOURCE_LINE");
  }, 240000);
  // WM-Q2: the quoted line is forgotten after the last resort rendered its excerpt and before it judges its recent window. The entry that
  // quotes it is left out, the rest of the window is kept and the turn is written.
  it.each(["grokAgent", "claudeAgent"])("T3 WM-Q2 [%s] an entry quoting a line forgotten before the judge is left out of the last-resort replay", async route => {
    const { f, quoted } = await quotedLastResort(route, { holdBeforeJudge: true });
    // Held, or (when production admission did not make it the last resort) all four builds of this thread judged without the hold.
    await expect.poll(() => rows("held-before-judge").filter(r => r.thread === f.thread).length === 1
      || rows("judge-entry").filter(r => r.thread === f.thread && r.lastResort === false).length >= 4, { timeout: 90000 }).toBe(true);
    admittedLastResort(f);
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${quoted.id}` });
    writeFileSync(join(fixture.info.dataDir, `judge-${f.thread}`), "1");
    await expect.poll(async () => (await api("GET", `/api/bots/${f.bot.id}/tasks/${f.thread}`)).task?.busy, { timeout: 60000 }).not.toBe(true);
    const recovery = rows("writes").filter(r => r.thread === f.thread && JSON.stringify(r).includes("Fixture recovery input"));
    expect(recovery.length, "the last resort was written").toBeGreaterThan(0);
    const write = JSON.stringify(recovery);
    expect(write, "the forgotten quoted line reached the engine").not.toContain("QUOTED_SOURCE_LINE");
    expect(write, "the entry quoting the forgotten line was left out").not.toContain("Fixture quoting line");
    expect(write, "the rest of the recent window was kept").toContain("Seeded exchange 59");
  }, 240000);
  it.each(["grokAgent", "fuigoAgent", "claudeAgent"])("T3 WM-D5 [%s] restores history after the pending check settles", async route => {
    // The Grok row runs on the Grok driver's own grok-4.7 entry (drivers/acp/grok.ts, 500k context window), so its replay is sized by a
    // byte budget like Claude's and the refreshed session can reach lines older than the newest-40 floor.
    const f = await make(false, false, route === "grokAgent" ? "grok-4.7" : undefined);
    const post = async (text: string, count: number) => {
      await api("POST", f.route, { threadId: f.thread, text });
      await routeFinished(f, count);
    };
    const attempt = (text: string) => rows("attempts").find(r => r.thread === f.thread && r.text.includes(text));
    scenario(f.thread, { fullFixtureHistory: true });
    await post("Fixture setup turn", 1);
    scenario(f.thread, { rebuildTier: 2, storm: true });
    await post("Fixture short replay", 2);
    const short = JSON.stringify(attempt("Fixture short replay"));
    expect(short, "the last resort replayed its recent window").toContain("Seeded exchange 59");
    expect(short, "the last resort kept only its recent window").not.toContain("Seeded exchange 00");
    scenario(f.thread, {});
    await post("Fixture pending continuation", 3);
    // ALIGNED to the shipped owner-turn removal (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL: the pending wait and the partial-replay reset are
    // deleted for owner turns; 07:45:34Z (4)): the owner's turn under the unsettled window rides the last resort's replay cursor (as before
    // the 01:12:43Z flip, which is superseded) and no checking:pending / partial-replay-settled reset exists. What the shipped product still does
    // once the storm has settled is refresh that replay session on the next owner turn, now under its own reason, cold-withhold-unproven
    // (the last resort's history was withheld cold and never proven), and that refresh carries the history the last resort left out.
    const pendingTurn = attempt("Fixture pending continuation");
    expect(pendingTurn?.resumed, "the replay cursor sustained the owner's turn").toBe(true);
    expect(resets(f.thread).filter(line => line.includes("checking:pending") || line.includes("reason=partial-replay-settled"))).toEqual([]);
    scenario(f.thread, { settleStorm: true });
    await post("Fixture conversation after settlement", 4);
    expect(rows("settled-storm")).toContainEqual({ thread: f.thread, held: false });
    expect(resets(f.thread).some(line => line.includes("reason=cold-withhold-unproven")), "the settled check refreshed this session").toBe(true);
    expect(resets(f.thread).filter(line => line.includes("reason=partial-replay-settled"))).toEqual([]);
    const refreshed = attempt("Fixture conversation after settlement");
    expect(refreshed?.resumed).toBe(false);
    // The Fuigo fixture model has no known context window, so every direct replay there is the newest-40 floor
    // (memory/disclosures.ts replayWindow); the Claude and Grok rows have a byte budget that reaches lines older than that window.
    if (route !== "fuigoAgent") expect(JSON.stringify(refreshed), "the refreshed session carries history older than the window").toContain("Seeded exchange 00");
    expect(JSON.stringify(refreshed), "the refreshed session carries the turn sent while the check was pending").toContain("Fixture pending continuation");
    scenario(f.thread, {});
    await post("Fixture next owner message", 5);
    expect(attempt("Fixture next owner message")?.resumed).toBe(true);
  }, 150000);
  it("WM-D4 [grokAgent] confirmed Stop before session start leaves no replay cursor", async () => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "Earlier fixture conversation" });
    await routeFinished(f, 1);
    expect(savedCursor(f)).toBeTruthy();
    const gate = join(fixture.info.dataDir, "hold-session-new");
    rmSync(gate);
    scenario(f.thread, { rebuildTier: 2 });
    await api("POST", f.route, { threadId: f.thread, text: "Fixture input to stop" });
    await expect.poll(() => existsSync(gate + ".waiting")).toBe(true);
    expect(await api("POST", f.route.replace(/\/messages$/, "/interrupt"), { threadId: f.thread })).toMatchObject({ ok: true });
    await directIdle(f);
    expect(rows("stop-close"), "the Grok adapter closed before the cursor could be published").toContainEqual({ thread: f.thread, confirmed: true });
    expect(savedCursor(f), "the stopped last-resort replay leaves no cursor").toBeUndefined();
    writeFileSync(gate, "");
    scenario(f.thread, {});
    await api("POST", f.route, { threadId: f.thread, text: "Fixture input after Stop" });
    await routeFinished(f, 2);
    const next = rows("attempts").find(r => r.thread === f.thread && r.text.includes("Fixture input after Stop"));
    expect(next?.resumed).toBe(false);
    expect(JSON.stringify(next)).toContain("Earlier fixture conversation");
  }, 150000);
  // 1.0.22 userbug-sealed (owner report: almost every turn ended on "Murage closed this bot's tool connection ..." / "this conversation's
  // memory was not ready yet ..."). Owners: userbug-sealed builder owns this guard and the owner rule for a mount reply
  // (memory/send-fence.ts ownerHeldPendingProposal, witnessed in drivers/owner-pending-proposal-1022.test.ts); the recall side of a check
  // that never settles belongs to lane fix1022-recall-checking.
  // GUARD, not the fix's witness (it passes on 435d038d9c too): the real path of a tool reply on the owner's kept turn stays open under a
  // check that never settles. POST /api/bots/:id/messages on a booted server, the real Claude driver, its real mount relay and shim, the
  // real bundled agents proxy and the real release door (POST /api/internal/turn-release/v1/verdict). Only the model is scripted: the
  // CLI stand-in holds its turn after the prompt and makes the one tool call the test asks for, on its own initialized MCP session.
  it("T3 USERBUG-SEALED-E2E guard ['claudeAgent'] an owner's kept turn calls a bundled tool through the relay and the release door while its memory check never settles: the tool answers, the reply arrives, no card", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const before = new Set((await messages(f.thread)).map(m => m.id));
    // The field shape: a revoke window that never settles, over the retained session.
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
    const seen = join(fixture.info.dataDir, "userbug-hold-seen");
    await expect.poll(() => existsSync(seen), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
    expect(rows("storm").filter(r => r.thread === f.thread), "the fixture must plant its window over a retained session").toEqual([{ thread: f.thread, session: true }]);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): no kept path on the owner's own turn; the tool path below is unchanged.
    expect(kept(f.thread), "the owner's own turn reads no pending window: no kept path").toBe(false);
    expect(resets(f.thread)).toEqual([]);
    const pid = readFileSync(seen, "utf8").trim().split("\n").at(-1)!;
    const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "wire-claude"), "utf8"));
    const server = Object.keys(dump.mcpConfig?.mcpServers ?? {}).find(name => name === "agents" || name.endsWith("-agents"));
    expect(server, "the turn mounts the bundled agents server").toBeTruthy();
    // The model calls a tool: engine -> shim -> relay -> agents proxy -> release door -> relay -> engine.
    const box = join(fixture.info.dataDir, "userbug-mailbox"), response = join(box, `${pid}-call-1.json`);
    writeFileSync(join(box, `${pid}-call-1.pending`), JSON.stringify({ id: "call-1", server, name: "list_bots", args: {} }));
    renameSync(join(box, `${pid}-call-1.pending`), join(box, `${pid}-request.json`));
    await expect.poll(() => existsSync(response), { timeout: 30000, message: "the tool call must be answered while the check is still pending" }).toBe(true);
    const reply = JSON.parse(readFileSync(response, "utf8"));
    expect(reply.error, "the engine's MCP session to the tool stays open").toBeUndefined();
    expect(reply.result?.isError, "the tool's own answer, not a refusal").not.toBe(true);
    expect(reply.result?.content?.[0]?.type, "the tool's own result reaches the engine").toBe("text");
    writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
    await routeFinished(f, 2);
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(shown.filter(m => m.tool?.ok === false), "no card").toEqual([]);
    expect(shown.filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
    const log = readFileSync(fixture.info.logPath, "utf8");
    expect(log).not.toContain("seals the relay");
    expect(log).not.toContain("reason=mount-relay-sealed");
    expect(resets(f.thread)).toEqual([]);
  }, 180000);
  // W1 (ASTRA n4:5719: the production HTTP door on a booted server; this is the fix's witness, RED on 435d038d9c): POST
  // /api/bots/:id/messages, the real Claude driver, its mount relay and shim, the real bundled agents proxy and the release door the
  // server serves (POST /api/internal/turn-release/v1/verdict -> turn-release-door.ts handleTurnReleaseDoor). Only the model is scripted.
  // Unlike the guard above, the window that never settles opens AFTER the prompt was written, so the turn already holds its context and
  // every frame of its tool exchange is a proposal on that held context.
  it("USERBUG-SEALED-W1 ['claudeAgent'] an owner's written turn whose held context turns checking:pending forever: its tool call is answered through the HTTP release door, no seal, no card", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const before = new Set((await messages(f.thread)).map(m => m.id));
    await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
    const seen = join(fixture.info.dataDir, "userbug-hold-seen");
    await expect.poll(() => existsSync(seen), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("Reply with READY")), "the owner's prompt was written").toHaveLength(1);
    writeFileSync(join(fixture.info.dataDir, "storm-late-flag"), f.thread);
    await expect.poll(() => rows("storm-late").filter(r => r.thread === f.thread).length, { timeout: 10000, message: "the window must open mid-turn" }).toBe(1);
    const pid = readFileSync(seen, "utf8").trim().split("\n").at(-1)!;
    const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "wire-claude"), "utf8"));
    const server = Object.keys(dump.mcpConfig?.mcpServers ?? {}).find(name => name === "agents" || name.endsWith("-agents"));
    expect(server, "the turn mounts the bundled agents server").toBeTruthy();
    // The model calls a tool: engine -> shim -> relay -> agents proxy -> HTTP release door -> relay -> engine.
    const box = join(fixture.info.dataDir, "userbug-mailbox"), response = join(box, `${pid}-call-1.json`);
    writeFileSync(join(box, `${pid}-call-1.pending`), JSON.stringify({ id: "call-1", server, name: "list_bots", args: {} }));
    renameSync(join(box, `${pid}-call-1.pending`), join(box, `${pid}-request.json`));
    for (const until = Date.now() + 30000; !existsSync(response) && Date.now() < until;) await new Promise(done => setTimeout(done, 100));
    const log = () => readFileSync(fixture.info.logPath, "utf8");
    // the door first: a reply the HTTP release door (turn-release-door.ts handleTurnReleaseDoor) refuses is logged there before the relay seals
    expect(log(), "the HTTP release door refused nothing").not.toMatch(/swallowed error site=http\.turn-release\b/);
    expect(existsSync(response), "the tool call must be answered within 30 s (the relay's pending bound is 65 s)").toBe(true);
    const reply = JSON.parse(readFileSync(response, "utf8"));
    expect(reply.error, "the engine's MCP session to the tool stays open (no seal) under a check that never settles").toBeUndefined();
    expect(reply.result?.isError, "the tool's own answer, not a refusal").not.toBe(true);
    expect(reply.result?.content?.[0]?.type, "the tool's own result reaches the engine").toBe("text");
    writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
    await routeFinished(f, 2);
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(shown.filter(m => m.tool?.ok === false), "no card").toEqual([]);
    expect(shown.filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
    expect(log()).not.toContain("seals the relay");
    expect(log()).not.toContain("reason=mount-relay-sealed");
  }, 180000);
  // 1.0.24 q1024-forgetracerace (FRICTION F20, which names the 1.0.20 "Some remembered details changed during this reply." line): the same
  // booted turn as W1, but what changes mid-turn is real: a line the running turn holds is forgotten through the memory route after the
  // owner's prompt was written, and the turn's tool call then goes through the release door. The tool answers, the reply is kept, and the
  // chat gets no memory row of any kind. A GUARD, not a base-RED witness: on dev/1024 4bf22c6743 this already holds, because since
  // q1023-ownerfence the owner's own direct turn is not re-judged at release, so the keep hook that wrote that line (index.ts
  // continueOwnerPending) is not reached on this route. It pins the deleted line against that hook being reached again.
  // 1.0.26: RED on dev/1026-next 8a2a1c3b98 at the tool-call answer: ec023be1679 made consuming-turn-response.ts assertSettledHttpReceipts
  // refuse the owner's settled turn on a REVOKED held receipt, so this Forget ended the turn (withheld:deny-memory) and the call was never
  // answered. MAIN-RULING :32378 (revokekeep): only an unreadable or malformed receipt refuses there (the q1026-turnkeep change, d676cc78f33).
  // Rows: the long fixture line, and a six-character line under REDACTION_MIN_CHARS that a source Forget must withdraw all the same, alone
  // and inside Chinese text with no space around it (ASTRA r4 pass 3).
  for (const [name, line] of [
    ["USERBUG-SEALED-MEMNOTE ['claudeAgent'] a line forgotten while the owner's turn runs: its tool call is answered, the reply is kept, no memory row", FORGOTTEN_FIXTURE_LINE],
    ["USERBUG-SEALED-MEMNOTE-SHORT ['claudeAgent'] a short code line forgotten while the owner's turn runs: the reply is kept without it", SHORT_FORGOTTEN_FIXTURE_LINE],
    ["USERBUG-SEALED-MEMNOTE-SHORT-CJK ['claudeAgent'] a short code line forgotten while the owner's turn runs: the reply is kept without it inside Chinese text", SHORT_FORGOTTEN_FIXTURE_LINE],
  ] as const) it(name, async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: line }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === line);
    expect(source?.id).toBeTruthy();
    const before = new Set((await messages(f.thread)).map(m => m.id));
    await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
    const seen = join(fixture.info.dataDir, "userbug-hold-seen");
    await expect.poll(() => existsSync(seen), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("Reply with READY")), "the owner's prompt was written").toHaveLength(1);
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
    const pid = readFileSync(seen, "utf8").trim().split("\n").at(-1)!;
    const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "wire-claude"), "utf8"));
    const server = Object.keys(dump.mcpConfig?.mcpServers ?? {}).find(name => name === "agents" || name.endsWith("-agents"));
    expect(server, "the turn mounts the bundled agents server").toBeTruthy();
    const box = join(fixture.info.dataDir, "userbug-mailbox"), response = join(box, `${pid}-call-1.json`);
    writeFileSync(join(box, `${pid}-call-1.pending`), JSON.stringify({ id: "call-1", server, name: "list_bots", args: {} }));
    renameSync(join(box, `${pid}-call-1.pending`), join(box, `${pid}-request.json`));
    for (const until = Date.now() + 30000; !existsSync(response) && Date.now() < until;) await new Promise(done => setTimeout(done, 100));
    expect(existsSync(response), "the tool call must be answered within 30 s").toBe(true);
    const toolReply = JSON.parse(readFileSync(response, "utf8"));
    // the answer's BODY: the tool's own list_bots result, not a refusal or a seal
    expect(toolReply.error, "no seal of the engine's MCP session").toBeUndefined();
    expect(toolReply.result?.isError, "the tool's own answer, not a refusal").not.toBe(true);
    expect(toolReply.result?.content?.[0]?.type, "the tool's own result reaches the engine").toBe("text");
    // agents-proxy.ts list_bots answers with its roster or its empty-roster line (the calling bot is never listed)
    expect(toolReply.result?.content?.[0]?.text, "list_bots' own answer").toMatch(/^(Bots you can inspect:\n- |No other bots you can talk to yet\. )/);
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    let liveText: string, thinking: string;
    try {
      writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
      await routeFinished(f, 2);
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "turn.completed");
      liveText = stream.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === f.thread)
        .map(({ event }) => event.type === "content.delta" ? event.delta : event.itemType === "assistant_text" ? event.text : "").join("");
      // ASTRA r4 precheck: the owner's live thinking (Claude reasoning_text deltas) after the Forget
      thinking = stream.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "content.delta"
        && frame.event.streamKind === "reasoning_text").map(({ event }) => event.delta).join("");
    } finally { stream.close(); }
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(shown.filter(m => m.memoryNote === "without-memory" || /changed during this reply|left out|Memory wasn't ready/.test(m.tool?.name ?? ""))).toEqual([]);
    const kept = shown.filter(m => m.role === "bot" && m.kind === "text");
    expect(kept, "the reply is kept").toHaveLength(1);
    expect(kept[0].text).toContain(KEPT_FIXTURE_ANSWER);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const stored = db.prepare("SELECT text, json FROM messages WHERE thread_id=? AND id=?").get(f.thread, kept[0].id);
      expect(stored?.text).toContain(KEPT_FIXTURE_ANSWER);
      const logged = readFileSync(join(fixture.info.dataDir, "events", `${f.thread}.ndjson`), "utf8");
      expect({ owner: kept[0].text.includes(line), stored: JSON.stringify(stored).includes(line),
        live: liveText.includes(line), thinking: thinking.includes(line), eventLog: logged.includes(line) })
        .toEqual({ owner: false, stored: false, live: false, thinking: false, eventLog: false });
      expect(liveText).toContain(KEPT_FIXTURE_ANSWER);
    } finally { db.close(); }
    expect(shown.filter(m => m.tool?.ok === false), "no card").toEqual([]);
  }, 180000);
  // ASTRA 9c3a08e667 (index.ts ownerStreamEmission): the owner's live stream holds the text after the last space as its tail. Here the short
  // code is already streamed and held there (`Noted. 您的验证码是Q7ZX4K`) when the source Forget commits; the turn then goes on and
  // completes. The held tail must not be let out at the next delta or at the turn's end. The thinking before it (no line end) is held by
  // the strict turn policy too, which lets it out at the turn's end to the replay buffer a reconnecting desktop reads (ASTRA b331e9feff).
  // Rows: every memory mode whose Forget reaches a running turn (ASTRA precheck e89e639403: a capture-mode turn reads no settled view, and
  // what it held from before the Forget went out at the turn's end, live and to the replay buffer, and stayed in its stored reply).
  it.each(["active", "capture"])("USERBUG-SEALED-MEMNOTE-SHORT-CJK-HELD ['claudeAgent'] memory %s: a short code already held in the owner's live stream when its line is forgotten: the turn's end never lets it out", async mode => {
    await api("POST", "/api/memory/action", { action: "configure", mode });
    const line = SHORT_FORGOTTEN_FIXTURE_LINE;
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: line }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === line);
    expect(source?.id).toBeTruthy();
    const before = new Set((await messages(f.thread)).map(m => m.id));
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    let liveText: string, replayText: string;
    try {
      const cursor = (stream.frames.find(frame => frame.kind === "hello") ?? await stream.until(frame => frame.kind === "hello")).cursor;
      await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "userbug-hold-seen")), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
      writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
      const runtime = () => stream.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === f.thread);
      // the words before the last space went out: the delta was read, and the code after them is the held tail
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "content.delta" && String(frame.event.delta).includes(HELD_FIXTURE_LEAD));
      expect(runtime().some(({ event }) => event.type === "content.delta" && String(event.delta).includes(line)), "the code is held, not yet shown").toBe(false);
      await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
      writeFileSync(join(fixture.info.dataDir, "memnote-held-gate"), "go");
      await routeFinished(f, 2);
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "turn.completed");
      liveText = runtime().map(({ event }) => event.type === "content.delta" ? event.delta : event.itemType === "assistant_text" ? event.text : "").join("");
      // a desktop that reconnects after the turn gets the frames it missed from the replay buffer
      const replay = await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(cursor)}`, headers);
      try {
        expect((replay.frames.find(frame => frame.kind === "hello") ?? await replay.until(frame => frame.kind === "hello")).resumed, "the reconnect is served from the replay buffer").toBe(true);
        await replay.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "turn.completed");
        const replayed = replay.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === f.thread);
        expect(replayed.some(({ event }) => event.type === "content.delta" && event.streamKind === "reasoning_text"), "the turn's thinking is replayed").toBe(true);
        replayText = replayed.map(({ event }) => event.type === "content.delta" ? event.delta : event.itemType === "assistant_text" ? event.text : "").join("");
      } finally { replay.close(); }
    } finally { stream.close(); }
    const kept = (await messages(f.thread)).filter(m => !before.has(m.id) && m.role === "bot" && m.kind === "text");
    expect(kept, "the reply is kept").toHaveLength(1);
    expect(kept[0].text).toContain(KEPT_FIXTURE_ANSWER);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const stored = db.prepare("SELECT text, json FROM messages WHERE thread_id=? AND id=?").get(f.thread, kept[0].id);
      expect({ owner: kept[0].text.includes(line), stored: JSON.stringify(stored).includes(line), live: liveText.includes(line), replay: replayText.includes(line) })
        .toEqual({ owner: false, stored: false, live: false, replay: false });
      expect(liveText).toContain(KEPT_FIXTURE_ANSWER);
    } finally { db.close(); }
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  }, 180000);
  // ASTRA 412413e0da (sse-buffer.ts prepare, index.ts /api/events replay): a thinking line that ends before the Forget is let out by the turn
  // policy at once (redact-turn.ts lfDecision) and kept in the replay buffer, with no desktop connected. A desktop that reconnects after
  // the Forget commits must not get those words from the replay buffer for the first time. Rows: every memory mode whose Forget reaches a
  // running turn's line (ASTRA precheck bff8da4248: capture mode's turn reads no settled view; paused captures nothing, so it has no source).
  it.each(["active", "capture"])("USERBUG-SEALED-MEMNOTE-SHORT-CJK-HELD-THINKLINE ['claudeAgent'] memory %s: a thinking line already in the replay buffer when its source is forgotten: a reconnecting desktop never gets it", async mode => {
    await api("POST", "/api/memory/action", { action: "configure", mode });
    const line = SHORT_FORGOTTEN_FIXTURE_LINE;
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: line }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === line);
    expect(source?.id).toBeTruthy();
    const before = new Set((await messages(f.thread)).map(m => m.id));
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    let cursor: string;
    try {
      cursor = (stream.frames.find(frame => frame.kind === "hello") ?? await stream.until(frame => frame.kind === "hello")).cursor;
      await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "userbug-hold-seen")), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
      writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
      // the reply delta after the thinking line was read, so the thinking line was folded before the Forget
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "content.delta" && String(frame.event.delta).includes(HELD_FIXTURE_LEAD));
    } finally { stream.close(); }
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
    writeFileSync(join(fixture.info.dataDir, "memnote-held-gate"), "go");
    await routeFinished(f, 2);
    const replay = await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(cursor)}`, headers);
    let replayText: string;
    try {
      const hello = replay.frames.find(frame => frame.kind === "hello") ?? await replay.until(frame => frame.kind === "hello");
      // resumed: the frames it missed come from the replay buffer up to the turn's end; not resumed: it hydrates from the stored rows
      if (hello.resumed) await replay.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "turn.completed");
      replayText = replay.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === f.thread)
        .map(({ event }) => event.type === "content.delta" ? event.delta : typeof event.text === "string" ? event.text : "").join("");
    } finally { replay.close(); }
    const kept = (await messages(f.thread)).filter(m => !before.has(m.id) && m.role === "bot" && m.kind === "text");
    expect(kept, "the reply is kept").toHaveLength(1);
    expect(kept[0].text).toContain(KEPT_FIXTURE_ANSWER);
    expect({ replay: replayText.includes(line) }).toEqual({ replay: false });
    // the kept reply leaves out the forgotten code in every mode (ASTRA precheck e89e639403: capture mode kept it as it was)
    expect(kept[0].text.includes(line), "the kept reply leaves out the forgotten code").toBe(false);
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  }, 180000);
  // ASTRA e63c14abdf (index.ts onOwnerTurnForgotten): the replay buffer read a turn's deltas joined across its reply items, so a code that
  // starts the second item ("Q7ZX4K is valid.") right after a first item ending in a letter ("Checking") read as one longer word and was
  // kept. It went out before the Forget with no desktop connected; a desktop that reconnects after the Forget must not get it.
  it.each(["active", "capture"])("USERBUG-SEALED-MEMNOTE-SHORT-ITEMS ['claudeAgent'] memory %s: a code that starts a second reply item, already in the replay buffer when its source is forgotten: a reconnecting desktop never gets it", async mode => {
    await api("POST", "/api/memory/action", { action: "configure", mode });
    const line = SHORT_FORGOTTEN_FIXTURE_LINE;
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: line }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === line);
    expect(source?.id).toBeTruthy();
    const before = new Set((await messages(f.thread)).map(m => m.id));
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    let cursor: string;
    try {
      cursor = (stream.frames.find(frame => frame.kind === "hello") ?? await stream.until(frame => frame.kind === "hello")).cursor;
      await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "userbug-hold-seen")), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
      writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
      // the second item's line went out before the Forget
      await stream.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "content.delta" && String(frame.event.delta).includes("is valid"));
    } finally { stream.close(); }
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
    writeFileSync(join(fixture.info.dataDir, "memnote-held-gate"), "go");
    await routeFinished(f, 2);
    const replay = await openSse(`${fixture.info.url}/api/events?since=${encodeURIComponent(cursor)}`, headers);
    let replayText: string;
    try {
      const hello = replay.frames.find(frame => frame.kind === "hello") ?? await replay.until(frame => frame.kind === "hello");
      // resumed: the frames it missed come from the replay buffer up to the turn's end; not resumed: it hydrates from the stored rows
      if (hello.resumed) await replay.until(frame => frame.kind === "runtime" && frame.event.threadId === f.thread && frame.event.type === "turn.completed");
      replayText = replay.frames.filter(frame => frame.kind === "runtime" && frame.event.threadId === f.thread)
        .map(({ event }) => event.type === "content.delta" ? event.delta : typeof event.text === "string" ? event.text : "").join("");
    } finally { replay.close(); }
    const kept = (await messages(f.thread)).filter(m => !before.has(m.id) && m.role === "bot" && m.kind === "text");
    expect(kept.some(m => m.text.includes(KEPT_FIXTURE_ANSWER)), "the reply is kept").toBe(true);
    expect({ replay: replayText.includes(line), kept: kept.some(m => m.text.includes(line)) }).toEqual({ replay: false, kept: false });
    await api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  }, 180000);
  // 1.0.24 q1024-forgetracerace-h (ASTRA n4:9013 / n4:9100, FABLE n4:9162 / n4:9188, OPUS n4:9189): the running-pending keep hook (index.ts
  // continueOwnerPending) IS reached on the owner's direct turn when its reader is not the settled one: memory paused or off builds
  // { audience: null } and never swaps it for OWNER_TURN_READER, so every release re-judges what the turn holds. The same booted turn as
  // MEMNOTE above, with memory not active: a line the running turn holds is forgotten through the memory route after the owner's prompt
  // was written, and the turn's tool call then goes through the release door (send-fence.ts keepOwnerTurn asks the hook). The tool
  // answers, the reply is kept, the keep is one log line, and the chat gets no memory row (FRICTION F20: through 2b29e55bcc this hook
  // wrote "Some remembered details changed during this reply." here). Rows: every memory mode that is not active and still serves the
  // forget route (memory off answers that route 400, so nothing can be forgotten mid-turn there). The name carries USERBUG-SEALED
  // because the fixture arms the held engine by that name.
  it.each(["paused", "capture"])("USERBUG-SEALED-RUNPEND ['claudeAgent'] memory %s: a line forgotten while the owner's turn runs reaches the keep hook: tool answered, reply kept, one log line, no memory row", async mode => {
    await api("POST", "/api/memory/action", { action: "configure", mode });
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    const source = (await messages(f.thread)).find(m => m.role === "user" && m.text === "Previous fixture message");
    expect(source?.id).toBeTruthy();
    if (mode === "paused") {
      // q1024-auditred3 (3a6d085b04, GAPCHECK row 10): Paused captures nothing, so the earlier line has no memory source and there is nothing
      // for a forget to reach while the turn runs: the keep hook cannot fire in this mode. The forget is refused as not found.
      const refused = await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` }) });
      expect({ status: refused.status, body: await refused.json() }).toEqual({ status: 400, body: { error: "MEMORY_NOT_FOUND" } });
      return;
    }
    const before = new Set((await messages(f.thread)).map(m => m.id));
    await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
    const seen = join(fixture.info.dataDir, "userbug-hold-seen");
    await expect.poll(() => existsSync(seen), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
    expect(rows("writes").filter(r => r.thread === f.thread && r.text.includes("Reply with READY")), "the owner's prompt was written").toHaveLength(1);
    const keepLines = () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`[memory] held context changed during the owner turn on thread ${f.thread}; the turn continues without it`));
    expect(keepLines(), "nothing is kept before the forget").toEqual([]);
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${f.thread}:${source.id}` });
    const pid = readFileSync(seen, "utf8").trim().split("\n").at(-1)!;
    const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "wire-claude"), "utf8"));
    const server = Object.keys(dump.mcpConfig?.mcpServers ?? {}).find(name => name === "agents" || name.endsWith("-agents"));
    expect(server, "the turn mounts the bundled agents server").toBeTruthy();
    const box = join(fixture.info.dataDir, "userbug-mailbox"), response = join(box, `${pid}-call-1.json`);
    writeFileSync(join(box, `${pid}-call-1.pending`), JSON.stringify({ id: "call-1", server, name: "list_bots", args: {} }));
    renameSync(join(box, `${pid}-call-1.pending`), join(box, `${pid}-request.json`));
    for (const until = Date.now() + 30000; !existsSync(response) && Date.now() < until;) await new Promise(done => setTimeout(done, 100));
    expect(existsSync(response), "the tool call must be answered within 30 s").toBe(true);
    writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
    await routeFinished(f, 2);
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(keepLines(), "the keep hook ran on this turn, once (the precondition of the row below: without it nothing is witnessed)").toHaveLength(1);
    expect(shown.filter(m => m.memoryNote !== undefined || /changed during this reply|left out|Memory wasn't ready/.test(m.tool?.name ?? "")).map(m => m.tool?.name ?? m.text), "no memory row for the keep").toEqual([]);
    expect(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`[memory] fence recovery tier=1 thread=${f.thread} `)).map(line => line.slice(line.indexOf("omitted="))), "the keep is this one log line").toEqual(["omitted=1 cause=changed"]);
    expect(shown.filter(m => m.role === "bot" && m.kind === "text"), "the reply is kept").toHaveLength(1);
    expect(shown.filter(m => m.tool?.ok === false), "no card").toEqual([]);
  }, 180000);
  // W3 (ASTRA pre-check r3 on 117f06c50c: the internal-route opt-in was a denylist, so the computer proxy's activity heartbeat took the owner
  // rule): the same booted turn as W1. Its tool call is answered (RED on 435d038d9c: no owner rule there), then a POST to the heartbeat
  // route (POST /api/internal/computer-activity, computer-proxy.ts) on the same live turn is NOT part of its tool exchange
  // (ownerToolExchangeRoute, consuming-turn-response.ts) and keeps the base refusal (GROK-HOLD Q-G3: conservative, no security ruling).
  // This fixture's bot has its computer off, so the turn holds no computer capability: the request carries the bundled agents proxy's
  // own token and index.ts answers it with the capability refusal, through the route's own consuming writer. That answer is what the
  // owner rule would have delivered (the denylist mutant delivers it); here it is refused like any response on held pending context.
  it("USERBUG-SEALED-W3 ['claudeAgent'] an owner's written turn under a check that never settles: its tool call is answered, a response on the heartbeat route does not take the owner rule", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the turn must resume a retained session" }).toBeTruthy();
    await api("POST", f.route, { threadId: f.thread, text: "USERBUG_HOLD Reply with READY" });
    const seen = join(fixture.info.dataDir, "userbug-hold-seen");
    await expect.poll(() => existsSync(seen), { timeout: 45000, message: "the engine must hold the turn after its prompt" }).toBe(true);
    writeFileSync(join(fixture.info.dataDir, "storm-late-flag"), f.thread);
    await expect.poll(() => rows("storm-late").filter(r => r.thread === f.thread).length, { timeout: 10000, message: "the window must open mid-turn" }).toBe(1);
    const pid = readFileSync(seen, "utf8").trim().split("\n").at(-1)!;
    const dump = withTurnSecrets(JSON.parse(readFileSync(join(fixture.info.dataDir, "wire-claude"), "utf8"))) as any;
    const server = Object.keys(dump.mcpConfig?.mcpServers ?? {}).find(name => name === "agents" || name.endsWith("-agents"))!;
    const token = dump.mcpConfig.mcpServers[server]?.env?.MURAGE_COMMS_TOKEN as string | undefined;
    expect(token, "the bundled agents proxy holds this turn's token").toBeTruthy();
    const box = join(fixture.info.dataDir, "userbug-mailbox"), response = join(box, `${pid}-call-1.json`);
    writeFileSync(join(box, `${pid}-call-1.pending`), JSON.stringify({ id: "call-1", server, name: "list_bots", args: {} }));
    renameSync(join(box, `${pid}-call-1.pending`), join(box, `${pid}-request.json`));
    for (const until = Date.now() + 30000; !existsSync(response) && Date.now() < until;) await new Promise(done => setTimeout(done, 100));
    expect(existsSync(response) && JSON.parse(readFileSync(response, "utf8")).result?.content?.[0]?.type, "the tool call is answered on the owner rule").toBe("text");
    const beat = await fetch(`${fixture.info.url}/api/internal/computer-activity`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20000) })
      .then(async r => ({ status: r.status, body: await r.text() }), error => ({ status: 0, body: String(error) }));
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T02:36:43Z REMOVAL, with 01:12:43Z): this row asserted 409 + the refusal line, a
    // response refused because the turn's held context was checking:pending, and the turn stopped by that refusal. The owner's own turn
    // reads no pending window, so its held context is not pending and no response of it is refused for that: the heartbeat route gives
    // its OWN answer (this bot has no computer: the capability refusal, 403), the turn is not stopped, and it ends with its reply and no
    // card. The allowlist itself (ownerToolExchangeRoute) is still witnessed over the whole route inventory: drivers/owner-pending-proposal-1022.test.ts.
    expect(beat, "the heartbeat route's own capability refusal, not a pending-context refusal").toEqual({ status: 403, body: JSON.stringify({ error: "capability cannot access this service" }) });
    const before = await ids(f.thread);
    writeFileSync(join(fixture.info.dataDir, "userbug-hold-gate"), "go");
    await routeFinished(f, 2);
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(shown.filter(m => m.tool?.ok === false), "the heartbeat did not stop the owner's turn: no card").toEqual([]);
    expect(shown.filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
    expect(resets(f.thread)).toEqual([]);
  }, 180000);
  it.each(["claudeAgent", "codex", "customAcp"])("CTX-ROUTE [%s] rebuilt history and message-only cursor suppression at the adapter write", async route => {
    const f = await make();
    await api("POST", f.route, { threadId: f.thread, text: "EARLIER_CONVERSATION_LINE" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f)).toBeTruthy();
    // Enter the production rebuild with its persisted triggering message.
    // Generic CTX-H1/H2 cover refusal orchestration; these cases use the real
    // adapters and scripted CLI transports, observing the actual prompt bytes.
    scenario(f.thread, { rebuildTier: 1 });
    await api("POST", f.route, { threadId: f.thread, text: "REBUILT_LATEST_LINE" }); await routeFinished(f, 2);
    const rebuilt = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("REBUILT_LATEST_LINE"));
    expect(rebuilt).toHaveLength(1); expect(rebuilt[0].resumed).toBe(false);
    expect(rebuilt[0].text).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    const wire = () => {
      const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, "wire-" + (route === "claudeAgent" ? "claude" : route === "codex" ? "codex" : "acp")), "utf8"));
      return JSON.stringify(route === "claudeAgent" ? dump.prompt : route === "codex" ? dump.calls.filter((call: any) => call.method === "turn/start").at(-1)?.params.input : dump);
    };
    await expect.poll(wire).toContain("REBUILT_LATEST_LINE"); expect(wire()).toContain("EARLIER_CONVERSATION_LINE");
    // A separate thread exercises the message-only last-resort transport. Setup
    // seeds authorized history independently of each fake CLI's history import.
    const g = await make();
    scenario(g.thread, { rebuildTier: 2 });
    await api("POST", g.route, { threadId: g.thread, text: "MESSAGE_ONLY_LATEST" }); await routeFinished(g, 1);
    // SABLE-IDENTITY-1020 (this pin was v1.0.20's message-only tier-2): the last rebuild of a typed turn carries the seeded line, judged
    // shown and named, in the adapter's actual bytes. The transcript field is not asserted empty any more: these adapters do not replay it
    // natively (turn-context.ts), and the wire bytes above are what the engine receives.
    await expect.poll(wire).toContain("MESSAGE_ONLY_LATEST"); expect(wire()).toContain("EARLIER_CONVERSATION_LINE");
    const messageOnly = rows("attempts").filter(r => r.thread === g.thread && r.text.includes("MESSAGE_ONLY_LATEST")).at(-1)!;
    expect(messageOnly.text).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    // WARM-GROK-1022 D1 (this pin was "the real adapter's message-only session must never be published"): the tier-2 rebuild replayed
    // the conversation, so the adapter's real session is kept and its cursor published.
    expect(savedCursor(g), "the real adapter's replay session publishes its cursor").toBeTruthy();
    scenario(g.thread, { seedReplayUser: true });
    await api("POST", g.route, { threadId: g.thread, text: "ROUTE_NEXT_ORDINARY" }); await routeFinished(g, 2);
    const next = rows("attempts").filter(r => r.thread === g.thread && r.text.includes("ROUTE_NEXT_ORDINARY"));
    // D4: the check has settled, so the replay session is refreshed and the next turn is still fresh (resumed false, unchanged). The Codex
    // row reaches this turn with no resume cursor (turn context builds it with resume=false, so the resumeCursor guard of the D4 check at
    // the continuation step never runs) and there is nothing to refresh; its fresh start and replayed line are still asserted below. Codex is not a WARM-GROK-1022 D row.
    // MAIN-RULING 2026-11-27T02:36:43Z REMOVAL (q1023-leftout CHANGED-ASSERTIONS.md; was toBe(true)): no partial-replay reset on the owner's own turn
    if (route !== "codex") expect(resets(g.thread).some(line => line.includes("reason=partial-replay-settled")), "no partial-replay reset on the owner's own turn").toBe(false);
    // REMOVAL (was resumed false on every route): the owner's next turn resumes the real adapter's published replay session (savedCursor above);
    // Codex has no resume cursor here, so it still starts fresh
    expect(next).toHaveLength(1); expect(next[0].resumed).toBe(route !== "codex");
    // a resumed session already holds the earlier line (its wire bytes below), so only the fresh Codex start replays it inline
    if (route === "codex") expect(next[0].text).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    await expect.poll(wire).toContain("ROUTE_NEXT_ORDINARY"); expect(wire()).toContain("EARLIER_CONVERSATION_LINE");
  }, 180000);
  for (const route of [undefined,'claudeAgent','codex','customAcp'])
  it.each([{tier:1,heal:false},{tier:2,heal:false},{tier:2,heal:true}])(`CTX-PRIVACY${route ? ` ['${route}']` : ''} tier-$tier recovery, legacy heal $heal, keeps withheld conversation out of the next actual write`, async ({ tier, heal }) => {
    // dd86ed08aa: only the generic selective-drop attempt needs working context.
    const selectiveDrop = !route && tier === 1;
    await api("POST", "/api/memory/action", { action: "configure", mode: selectiveDrop ? "active" : "off" });
    const f = await make();
    const done=async(count:number)=>{if(route)await routeFinished(f,count);else {await finished(f.thread,count);await directIdle(f);}};
    const wire=()=>{
      const dump=JSON.parse(readFileSync(join(fixture.info.dataDir,'wire-'+(route==='claudeAgent'?'claude':route==='codex'?'codex':'acp')),'utf8'));
      return JSON.stringify(route==='claudeAgent'?dump.prompt:route==='codex'?dump.calls.filter((call:any)=>call.method==='turn/start').at(-1)?.params.input:dump);
    };
    // Consume serialized frames from the CLI or fake transport's write sink, never the beforeSubmit observer.
    const frames=(marker:string)=>{
      const all=route==='claudeAgent'?rows('wire-history').map(row=>JSON.stringify(row.prompt))
        :route==='codex'?JSON.parse(readFileSync(join(fixture.info.dataDir,'wire-codex'),'utf8')).calls.filter((call:any)=>call.method==='turn/start').map((call:any)=>JSON.stringify(call.params.input))
        :route==='customAcp'?[readFileSync(join(fixture.info.dataDir,'wire-acp'),'utf8')]
        :rows('wire-late').filter(row=>row.prompt).map(row=>JSON.stringify(row.payload));
      return all.filter((frame:string)=>frame.includes(marker));
    };
    scenario(f.thread,{seedVisible:true,...(route?{seedReplayUser:true}:{})});
    await api("POST", f.route, { threadId: f.thread, text: "EARLIER_CONVERSATION_LINE" }); await done(1);
    await expect.poll(()=>frames('EARLIER_CONVERSATION_LINE').length,{timeout:30000}).toBe(1);
    expect(frames('EARLIER_CONVERSATION_LINE')[0]).toContain('EARLIER_CONVERSATION_LINE');
    expect(frames('EARLIER_CONVERSATION_LINE')[0]).toContain('VISIBLE_CONVERSATION_LINE');
    if(route)await expect.poll(wire).toContain('EARLIER_CONVERSATION_LINE');
    scenario(f.thread, route?{rebuildTier:tier,legacyCursor:heal}:{refusals:tier,...(tier===1?{dropContext:true}:{}),legacyCursor:heal});
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" }); await done(2);
    const recovered=rows("writes").filter(r=>r.thread===f.thread&&r.text.includes("RAW_HUMAN_INPUT"));
    expect(recovered).toHaveLength(1);
    // SABLE-IDENTITY-1020 (this pin was v1.0.20's message-only tier-2): a tier-2 last rebuild of a typed turn replays the shown earlier
    // line, as tier 1 does; only the generic tier-1 selective drop stays message-only. The withheld line below never goes out.
    if(!route&&tier===1)expect(recovered[0].text).not.toContain("EARLIER_CONVERSATION_LINE");
    if(tier===2)expect(recovered[0].text).toMatch(/^User: .*EARLIER_CONVERSATION_LINE/m);
    if(route){
      await expect.poll(wire).toContain('RAW_HUMAN_INPUT');
      expect(wire()).toContain('EARLIER_CONVERSATION_LINE');
    }
    // (1.0.24: the legacy store's message-only note arrives as the file an older build released; see CTX-HEAL)
    if (heal) { await expect.poll(() => savedCursor(f)).toBeTruthy(); await leaveLegacyMessageOnlyNotice(f.thread, "RAW_HUMAN_INPUT"); await fixture.restart(); await login(); }
    if (selectiveDrop) await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
    // Add an independently withheld stored line before the subsequent replay.
    // Its write-time fence can rebuild again: count actual released writes.
    scenario(f.thread, { seedPrivate: true, ...(route?{seedReplayUser:true}:{}) });
    await api("POST", f.route, { threadId: f.thread, text: "PRIVACY_NEXT_ORDINARY" }); await done(3);
    const stored=await messages(f.thread);
    expect(stored.find(m => m.id === "ctx-withheld")?.text).toBe("WITHHELD_CONVERSATION_LINE");
    expect(stored.find(m=>m.id==='ctx-withheld')).toMatchObject({role:'bot',withheldFromBots:'forgotten'});
    expect(stored.find(m=>m.id==='ctx-visible')).toMatchObject({role:'bot',text:'VISIBLE_CONVERSATION_LINE'});
    expect(stored.find(m=>m.id==='ctx-visible')?.withheldFromBots).toBeUndefined();
    const writes = rows("writes").filter(r => r.thread === f.thread && r.text.includes("PRIVACY_NEXT_ORDINARY"));
    expect(writes).toHaveLength(1);
    expect(writes[0].text).toContain("PRIVACY_NEXT_ORDINARY");
    expect(JSON.stringify(writes[0])).not.toContain("WITHHELD_CONVERSATION_LINE");
    if(route){await expect.poll(wire).toContain('PRIVACY_NEXT_ORDINARY');expect(wire()).not.toContain('WITHHELD_CONVERSATION_LINE');}
    await expect.poll(()=>frames('PRIVACY_NEXT_ORDINARY').length).toBe(1);
    const delivered=frames('PRIVACY_NEXT_ORDINARY');
    expect(delivered).toHaveLength(1);
    // Message-only recovery may drop the whole earlier prefix; the current instruction must still be sent.
    expect(delivered[0]).toContain('PRIVACY_NEXT_ORDINARY');
    expect(delivered.join('\n')).not.toContain('WITHHELD_CONVERSATION_LINE');
    if(route){
      const received=readFileSync(join(fixture.info.dataDir,'wire-bytes'),'utf8');
      expect(received).toContain('PRIVACY_NEXT_ORDINARY');
      expect(received).toContain('VISIBLE_CONVERSATION_LINE');
      expect(received).not.toContain('WITHHELD_CONVERSATION_LINE');
    }
  }, 150000);
  // cause 25 (TRIAGE-GROK-SPEED-1122; MAIN-RULING local-memory-budget: no local memory check may stop, refuse or delay an owner turn). On the
  // field thread every Grok turn (no resume cursor, so nothing is kept) was refused on a check stuck checking:pending, then waited the whole
  // 65 s bound for it before the rebuilt turn's engine was spawned. Now the owner's turn takes its last resort at once: what cannot be fenced
  // stays out, the skip is logged and the reply carries its left-out note. Outside input and the Claude kept path are unchanged.
  // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): the left-out note is a log line; the reply carries no note row (the last assertion of ownerStartsAtOnce).
  const fenceWaitMs = () => [...readFileSync(fixture.info.logPath, "utf8").matchAll(/pending fence settle outcome=\w+ ms=(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
  const skipped = (thread: string) => readFileSync(fixture.info.logPath, "utf8").includes(`[memory] pending fence skipped thread=${thread} reason=checking:pending`);
  const ownerStartsAtOnce = async (room: boolean, field?: object) => {
    const f = await make(room);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" });
    await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(1);
    await expect.poll(() => busy(f, room), { timeout: 30000 }).toBe(false);
    const before = await ids(f.thread);
    // as on the field thread: no resume cursor is held, so nothing can be kept, and the prompt resting on the earlier lines is refused
    // before hand-back on a pending window that never settles; the refusal reaches the same rebuild the field log shows ("re-preparing")
    scenario(f.thread, field ?? { refusals: 1, pendingDeadline: true, noResume: true });
    await api("POST", f.route, { threadId: f.thread, text: "GROK_OWNER_LINE" });
    await expect.poll(() => rows("writes").filter(r => r.thread === f.thread && r.text.includes("GROK_OWNER_LINE")).length, { timeout: 30000 }).toBe(1);
    if (!room && !field) {
      // MAIN-RULING 2026-11-27T07:45:34Z (4), shipped REMOVAL (q1023-ownerrows CHANGED-ASSERTIONS.md; was: the production send fence refused the
      // first prompt, the turn re-prepared, and the reply carried a left-out note): the owner's own direct turn on the field Grok shape is sent
      // as built, once: no refusal, no re-prepare, no wait of any kind, no note. Rooms and the Grok field row below keep the strict assertions.
      await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(2);
      await expect.poll(() => busy(f, room), { timeout: 30000 }).toBe(false);
      const log = readFileSync(fixture.info.logPath, "utf8");
      expect(log, "no send-fence refusal on the owner's own turn").not.toMatch(/send fence refused \(checking:pending,/);
      expect(log, "no re-prepare on the owner's own turn").not.toContain(`context revoked during dispatch on thread ${f.thread}; re-preparing`);
      expect(rows("attempts").filter(r => r.thread === f.thread && r.text.includes("GROK_OWNER_LINE")), "sent once, never rebuilt").toHaveLength(1);
      expect(fenceWaitMs(), "fake-clock ms of any sleep in the owner's pending wait").toBe(0);
      const ownerShown = (await messages(f.thread)).filter(m => !before.has(m.id));
      expect(ownerShown.filter(m => m.text === "GROK_OWNER_LINE")).toHaveLength(1);
      expect(ownerShown.filter(m => m.role === "bot" && m.kind === "text")).toHaveLength(1);
      expect(ownerShown.filter(m => m.tool?.ok === false)).toEqual([]);
      expect(ownerShown.filter(m => m.memoryNote === "without-memory"), "no left-out note on the owner's own turn").toEqual([]);
      return;
    }
    // the scenario is real: the first prompt met the production send fence on a pending window that never settles
    // FLIPPED for the direct owner row by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): the owner's own direct turn reads no pending window,
    // so its forced refusal is not a checking:pending one, nothing is skipped and nothing is left out. Room and Grok-field rows unchanged.
    const ownerZone = !room && !field;
    if (ownerZone) expect(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(f.thread) && /send fence refused \(checking:pending/.test(line))).toEqual([]);
    else expect(readFileSync(fixture.info.logPath, "utf8")).toMatch(/send fence refused \(checking:pending,/);
    expect(readFileSync(fixture.info.logPath, "utf8")).toContain(`context revoked during dispatch on thread ${f.thread}; re-preparing`);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("GROK_OWNER_LINE"));
    expect(attempts).toHaveLength(2);
    if (!room) expect(attempts.map(r => r.resumed)).toEqual([false, false]);
    // the spawn delay the fence added (fake clock; the shipped bound is 65,000 ms): none
    expect(fenceWaitMs(), "fake-clock ms the owner turn waited on its pending check before its engine was spawned").toBeLessThan(1000);
    // MAIN-RULING local-memory-budget: no wait at all, not a short one. The fake clock moves only when the wait sleeps, so 0 means no timer.
    expect(fenceWaitMs(), "fake-clock ms of any sleep in the owner's pending wait").toBe(0);
    expect(skipped(f.thread), "the skip is recorded (never on the owner's own direct turn: nothing to skip)").toBe(!ownerZone);
    // the rebuilt turn ran on the real engine process: the scripted CLI received the owner's line on its stdin
    if (field) await expect.poll(() => existsSync(join(fixture.info.dataDir, "wire-bytes")) && readFileSync(join(fixture.info.dataDir, "wire-bytes"), "utf8").includes("GROK_OWNER_LINE"), { timeout: 30000 }).toBe(true);
    await expect.poll(() => rows("terminal-replies").filter(r => r.thread === f.thread).length, { timeout: 60000 }).toBe(2);
    await expect.poll(() => busy(f, room), { timeout: 30000 }).toBe(false);
    const shown = (await messages(f.thread)).filter(m => !before.has(m.id));
    expect(shown.filter(m => m.text === "GROK_OWNER_LINE")).toHaveLength(1);
    expect(shown.filter(m => m.role === "bot" && m.kind === "text")).toHaveLength(1);
    expect(shown.filter(m => m.text === LEDGER_REFUSAL_LINE)).toEqual([]);
    expect(shown.filter(m => m.tool?.ok === false)).toEqual([]);
    expect(shown.filter(m => m.memoryNote === "without-memory"), "the chat gets no memory row").toEqual([]);
  };
  // The rebuild and its wait are engine-independent (index.ts rebuildRefusedDirectTurn): the fixture's engine refuses before hand-back as the
  // field Grok turn did. The real Grok driver here meets the fence only after hand-back (acp/core.ts ledger refusal), so W1G guards Grok itself.
  it("GROKFENCE-W1 a direct owner turn with no resume cursor (the field Grok shape) whose check stays checking:pending starts without the fence wait", () => ownerStartsAtOnce(false), 120000);
  // the room owner's last resort (A-3) takes the same no-wait start
  it("GROKFENCE-W1R a room owner turn whose check stays checking:pending starts without the fence wait", () => ownerStartsAtOnce(true), 120000);
  // The field shape on the real Grok driver (grok.ts over the scripted ACP CLI): the production send fence refuses the first prompt during
  // setup, before Grok hands the turn back, on a pending window that never settles; the rebuilt turn is spawned on the real Grok driver.
  // On c3f339db41 that spawn waited the whole 65,000 ms bound (fake clock); the owner's turn now starts at once and completes.
  it("GROKFENCE-W1G ['grokAgent'] a Grok owner turn with no resume cursor refused on checking:pending before hand-back spawns its rebuild at once and completes", () => ownerStartsAtOnce(false, { setupRefuse: true, pendingDeadline: true, noResume: true }), 120000);
  it("GROKFENCE-W2 outside input (a webhook-triggered run) on the same pending check is unchanged: refused at once, no skip, no write", async () => {
    const f = await make(false);
    const made = await api("POST", "/api/routines", { botId: f.bot.id, name: "Outside routine", prompt: "GROK_OUTSIDE_PROMPT", schedule: { type: "once", at: Date.now() + 3_600_000 } });
    await api("POST", `/api/routines/${made.routine.id}/run`, {});
    await expect.poll(() => rows("writes").filter(r => r.text.includes("GROK_OUTSIDE_PROMPT")).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    const thread = rows("writes").find(r => r.text.includes("GROK_OUTSIDE_PROMPT")).thread as string;
    await finished(thread);
    await expect.poll(() => busy({ bot: f.bot, thread }, false), { timeout: 30000 }).toBe(false);
    const before = await ids(thread), writesBefore = rows("writes").filter(r => r.thread === thread).length;
    scenario(thread, { refusals: 1, pendingDeadline: true, outsideTrigger: true, noResume: true });
    await api("POST", `/api/routines/${made.routine.id}/run`, {});
    await expect.poll(async () => (await messages(thread)).filter(m => !before.has(m.id) && m.text === LEDGER_REFUSAL_LINE).length, { timeout: 60000 }).toBe(1);
    // outside input never takes the owner's last resort: its refusal is not held for a rebuild, so it neither waits nor writes
    expect(fenceWaitMs()).toBe(0);
    expect(skipped(thread)).toBe(false);
    expect(rows("writes").filter(r => r.thread === thread)).toHaveLength(writesBefore);
  }, 120000);
  it("GROKFENCE-W3 ['claudeAgent'] the kept path is unchanged: an owner's resumed turn on checking:pending keeps its session and never reaches the skip", async () => {
    const f = await make(false);
    await api("POST", f.route, { threadId: f.thread, text: "Previous fixture message" }); await routeFinished(f, 1);
    await expect.poll(() => savedCursor(f), { message: "the second turn must resume a retained session" }).toBeTruthy();
    scenario(f.thread, { storm: true });
    await api("POST", f.route, { threadId: f.thread, text: "CLAUDE_KEPT_LINE" });
    await routeFinished(f, 2);
    // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-27T01:12:43Z): the owner's resumed turn is no longer kept memory-free under the window: it
    // resumes its session with no kept line and no reset, and still never reaches the skip or a wait.
    expect(readFileSync(fixture.info.logPath, "utf8")).not.toContain(`memory continuation kept thread=${f.thread} `);
    expect(resets(f.thread)).toEqual([]);
    const attempts = rows("attempts").filter(r => r.thread === f.thread && r.text.includes("CLAUDE_KEPT_LINE"));
    expect(attempts).toHaveLength(1);
    expect(attempts[0].resumed).toBe(true);
    expect(skipped(f.thread)).toBe(false);
    expect(fenceWaitMs()).toBe(0);
  }, 150000);
  // 1.0.24 q1024-forgetracerace (FRICTION F20; ASTRA pre-check on 7dc320b8a4): no turn writes a notice file. The scenario of "R11 refusing
  // every tier" above: the last rebuild recovered (its tier-2 log line) and was refused too, so nothing was ever released. Through 1.0.23
  // that rebuild's prepared notice (fence-notices/<id>.json, written before the adapter could release a write) stayed on disk until the
  // next start; now the directory is never written. (Placed last so the rows above keep their line numbers.)
  it("NOTICEFILE a turn refused at every tier, its last rebuild included, leaves no notice file on disk", async () => {
    const f = await make(); scenario(f.thread, { refusals: 3 });
    await api("POST", f.route, { threadId: f.thread, text: "RAW_HUMAN_INPUT" });
    await expect.poll(async () => (await messages(f.thread)).filter(m => m.tool?.ok === false).length, { timeout: 30000 }).toBe(1);
    expect(rows("attempts").filter(r => r.thread === f.thread)).toHaveLength(3);
    expect(noticeFiles(), "no turn writes a notice file").toEqual([]);
    expect(recoveryTiers(f.thread), "the last rebuild recovered and was logged").toContain(2);
    expect(await memoryNotes(f.thread)).toEqual([]);
  }, 60000);
  // ASTRA pass 2 on 61f11a7a07: boot still APPENDS one kind of row (the released legacy message-only note), so the transient "append" fault
  // row the B3 rewrite dropped is kept for that path: the store refuses the append once, the boot pass retries without a restart, and the
  // row is written exactly once with its file removed. (The fault fires at the repair's own store.appendMessage; placed last so the rows
  // above keep their line numbers.)
  it("B3 boot repair of a released message-only note retries a transient append failure without restart, and writes the row once", async () => {
    const f = await make();
    const id = "memory-note-" + "d".repeat(64);
    leaveNotice({ threadId: f.thread, id, line: MESSAGE_ONLY_NOTE, released: true, turnId: "legacy-turn-append" });
    writeFileSync(join(fixture.info.dataDir, "notice-faults"), JSON.stringify({ site: "append", left: 1 }));
    await fixture.restart(); await login();
    await expect.poll(() => noticeFiles(), { timeout: 10000 }).toEqual([]);
    expect((await messages(f.thread)).filter(m => m.id === id).map(m => [m.memoryNote, m.tool?.name, m.turnId])).toEqual([["without-memory", MESSAGE_ONLY_NOTE, "legacy-turn-append"]]);
    expect(rows("notice-fault-attempts"), "the append was refused once").toEqual([expect.objectContaining({ site: "append" })]);
    const diagnostic = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes("notice reconciliation"));
    expect(diagnostic.join("\n")).toContain("attempts=2 failures=1 unresolved=0");
    expect(diagnostic.join("\n")).not.toMatch(/PRIVATE_NOTICE|memory-note-|d{64}/);
  }, 60000);
});
