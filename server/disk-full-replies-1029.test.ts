// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A reply already in progress survives a full disk.
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { afterEach, describe, expect, it } from "vitest";
import { FullDiskHome, settle, smallDisk, until, type Bot } from "./testing/full-disk.ts";

const ONE = "question one", TWO = "question two", THREE = "question three", REPLY = "hello from fake claude";
const CLOSED = "Murage closed while this was running";

describe.skipIf(!smallDisk)("the disk fills under replies", () => {
  const home = new FullDiskHome();
  afterEach(async context => { if (context.task.result?.state === "fail") console.log("server log:", home.log.split("\n").slice(-60).join("\n")); home.log = ""; await home.close(); });
  const anyBusy = async () => ((await home.call("GET", "/api/bots?messages=0")).body.bots as Bot[]).some(bot => bot.busy);
  const at = (chat: string[], text: string) => chat.findLastIndex(line => line.includes(text));

  /** Filling up in the middle of a reply shows no line in the chat (the Inbox says that the disk is almost full); nothing typed is lost, no reply comes twice. */
  for (const how of ["space back", "server killed", "Stop"]) it(`in the middle of a reply, ${how}: nothing typed is lost, no reply twice`, async () => {
    await home.start(); const bot = await home.newBot("Ada"), dispatches = () => home.log.split(`claude dispatch thread=${bot.threadId}`).length - 1;
    expect((await home.send(bot, `${ONE} ${home.HOLD}`)).status).toBe(202); await until(() => home.heldReplies(), 40_000, "in the middle of the reply");
    await home.fill(); await settle(3_000);
    // a message typed now is refused with words, so the composer keeps it, or a last small write still fits and it waits in line: never lost between the two
    const typed = await home.send(bot, TWO), waits = typed.status === 202; if (!waits) { expect(typed.status).toBe(503); expect(String(typed.body.error)).toMatch(/couldn't record that message|disk is almost full/); }
    await expect.poll(async () => (await home.call("GET", "/api/inbox")).body.diskLow, { timeout: 10_000, message: "the Inbox says that the disk is almost full" }).toBeTruthy();
    if (how === "Stop") {
      const stop = await home.call("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      expect([200, 503]).toContain(stop.status);
      if (stop.status === 503) expect(stop.body.error, "Stop explains the full disk").toBe(DISK_FLOOR_OWNER_COPY);
    }
    home.releaseReplies(); await settle(8_000); expect(home.child!.exitCode).toBeNull();
    if (how === "server killed") { await home.kill(); home.room(); await home.up(); } else home.room();
    const own = waits ? 2 : 1, ends = async () => (await home.lines(bot.threadId)).filter(line => line === REPLY || line.includes(CLOSED)).length;
    await expect.poll(async () => [await anyBusy(), await ends()], { timeout: 60_000, message: "free again, with the reply or one line for each message" }).toEqual([false, own]);
    const chat = await home.lines(bot.threadId); expect(chat.some(line => line.includes(ONE)), "the words stand in the chat").toBe(true); expect(chat.filter(line => line === TWO)).toHaveLength(own - 1);
    await expect.poll(async () => (await home.send(bot, THREE)).status, { timeout: 20_000, interval: 1_000 }).toBe(202);
    await expect.poll(async () => { const all = await home.lines(bot.threadId); return all.slice(at(all, THREE) + 1).filter(line => line === REPLY).length; }, { timeout: 40_000, message: "the next message is answered" }).toBe(1);
    await settle(6_000); expect(dispatches(), "one engine turn for each message").toBe(own + 1);
    expect(await ends()).toBe(own + 1); console.log(`in the middle of a reply, ${how}: typed ${typed.status},`, JSON.stringify(await home.lines(bot.threadId)));
  }, 260_000);

  it("in the middle of a reply in a room: the reply arrives once there is room, and the next message is answered", async () => {
    await home.start(); const a = await home.newBot("Ada"), b = await home.newBot("Bea");
    const group = (await home.call("POST", "/api/groups", { name: "Room", memberIds: [a.id, b.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: a.id } } })).body.group;
    expect((await home.send(group, `${ONE} ${home.HOLD}`, "groups")).status).toBeLessThan(300); await until(() => home.heldReplies(), 40_000, "in the middle of the reply");
    await home.fill(); await settle(3_000); home.releaseReplies(); await settle(8_000); expect(home.child!.exitCode).toBeNull(); home.room();
    const look = async (text: string) => { const chat = await home.lines(group.threadId); return [await anyBusy() || home.rows("SELECT 1 FROM room_requests WHERE state IN ('running','queued')").length > 0, chat.slice(at(chat, text) + 1).filter(line => line === REPLY).length]; };
    await expect.poll(() => look(ONE), { timeout: 60_000, message: "free again, with the reply" }).toEqual([false, 1]);
    await expect.poll(async () => (await home.send(group, THREE, "groups")).status, { timeout: 20_000, interval: 1_000 }).toBeLessThan(300);
    await expect.poll(() => look(THREE), { timeout: 60_000, message: "the next message is answered" }).toEqual([false, 1]);
    await settle(6_000); const chat = await home.lines(group.threadId); console.log("room, in the middle of a reply:", JSON.stringify(chat));
    expect(chat.filter(line => line === REPLY)).toHaveLength(2);
  }, 260_000);
});
