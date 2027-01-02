// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A failed start must be visible and release its chat once space returns. A hand-off shows the failure in the receiving chat.
import { afterEach, describe, expect, it } from "vitest";
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { FullDiskHome, settle, smallDisk, until, type Bot } from "./testing/full-disk.ts";

const ONE = "question one", TWO = "question two", THREE = "question three", REPLY = "hello from fake claude";
const DISK_LINE = `error: ${DISK_FLOOR_OWNER_COPY}`, CLOSED = "Murage closed while this was running", ENDED = (line: string) => line === DISK_LINE || line.includes(CLOSED);
interface Look { chat: string[]; busy: boolean }

describe.skipIf(!smallDisk)("the disk fills under turns at engine start", () => {
  const home = new FullDiskHome();
  afterEach(async context => { if (context.task.result?.state === "fail") console.log("server log:", home.log.split("\n").slice(-60).join("\n")); home.log = ""; await home.close(); });
  const anyBusy = async () => ((await home.call("GET", "/api/bots?messages=0")).body.bots as Bot[]).some(bot => bot.busy);
  /** Starts one turn of that kind and waits until its engine is about to start. */
  const begin = async (kind: string): Promise<{ look: () => Promise<Look>; next: () => Promise<number>; nextText: string }> => {
    const a = await home.newBot("Ada"), b = await home.newBot("Bea"); let look: () => Promise<Look>, next: () => Promise<number>, nextText = THREE;
    if (kind === "room") {
      const group = (await home.call("POST", "/api/groups", { name: "Room", memberIds: [a.id, b.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: a.id } } })).body.group;
      home.holdStarts(); expect((await home.send(group, ONE, "groups")).status).toBeLessThan(300);
      look = async () => ({ chat: await home.lines(group.threadId), busy: await anyBusy() || home.rows("SELECT 1 FROM room_requests WHERE state IN ('running','queued')").length > 0 });
      next = async () => (await home.send(group, THREE, "groups")).status;
    } else if (kind === "chat") {
      home.holdStarts(); expect((await home.send(a, ONE)).status).toBe(202);
      look = async () => ({ chat: await home.lines(a.threadId), busy: await anyBusy() });
      next = async () => (await home.send(a, THREE)).status;
    } else if (kind === "routine") {
      home.holdStarts();
      const made = await home.call("POST", "/api/routines", { name: "Sweep", prompt: ONE, botId: a.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20 });
      expect(made.status, JSON.stringify(made.body)).toBe(201); const id = made.body.routine.id;
      expect((await home.call("POST", `/api/routines/${id}/run`, {})).status).toBe(201);
      look = async () => { const runs = (await home.call("GET", "/api/routines")).body.runs as Array<{ status: string; threadId?: string }>; const thread = runs.find(run => run.threadId)?.threadId;
        return { chat: thread ? await home.lines(thread) : [], busy: await anyBusy() || runs.some(run => ["running", "queued", "waiting"].includes(run.status)) }; };
      next = async () => (await home.call("POST", `/api/routines/${id}/run`, {})).status; nextText = ONE;
    } else {
      expect((await home.send(a, `${TWO} ${home.HOLD}`)).status).toBe(202);
      await until(() => home.heldReplies(), 40_000, "the first bot works");
      const token = home.turns().find(turn => turn.prompt.includes(TWO))!.credFile?.content?.agents?.MURAGE_COMMS_TOKEN;
      const handed = await home.call("POST", "/api/internal/delegate-bot", { fromBotId: a.id, fromThreadId: a.threadId, toBotId: b.id, message: ONE, depth: 0 }, { authorization: `Bearer ${token}` });
      expect(handed.status, JSON.stringify(handed.body)).toBeLessThan(300);
      home.holdStarts(); home.releaseReplies();
      const peerThread = async () => (home.rows("SELECT thread_id AS t FROM messages WHERE json LIKE '%Delegated by @Ada%' LIMIT 1")[0]?.t as string | undefined) ?? b.threadId;
      look = async () => ({ chat: await home.lines(await peerThread()), busy: await anyBusy() });
      next = async () => (await home.send({ id: b.id, threadId: await peerThread() }, THREE)).status;
    }
    await until(() => home.waitingEngines(), 60_000, "the engine is about to start");
    return { look, next, nextText };
  };
  const at = (chat: string[], text: string) => chat.findLastIndex(line => line.includes(text));

  it("the room releases its turn after space returns without a restart", async () => {
    await home.start(); const { look, next } = await begin("room");
    await home.fill(); home.releaseStarts();
    await expect.poll(async () => (await home.call("GET", "/api/inbox")).body.diskLow, { timeout: 10_000 }).toBeTruthy();
    await settle(6_000); home.room();
    await expect.poll(async () => (await look()).busy, { timeout: 45_000, message: "the room releases its turn" }).toBe(false);
    await expect.poll(next, { timeout: 20_000, interval: 1_000 }).toBeLessThan(300);
    await expect.poll(async () => (await look()).chat.filter(line => line === REPLY), { timeout: 60_000 }).toHaveLength(1);
    const { chat } = await look();
    expect(chat.filter(ENDED)).toHaveLength(1);
    expect(chat.indexOf(REPLY)).toBeGreaterThan(at(chat, THREE));
    expect(home.turnsFor(THREE, [ONE, THREE])).toBe(1);
  }, 260_000);

  for (const kind of ["room", "chat", "routine", "handoff"]) for (const kill of [false, true]) it(`${kind} ${kill ? "server killed" : "space back"}: one line, usable again, nothing twice`, async () => {
    await home.start(); const { look, next, nextText } = await begin(kind);
    await home.fill(); home.releaseStarts();
    await expect.poll(async () => { const { chat } = await look(); return chat.slice(at(chat, ONE) + 1).filter(line => line === DISK_LINE).length; }, { timeout: 25_000, message: "the chat shows the disk sentence on the full disk" }).toBe(1);
    expect((await look()).chat.join(" ")).not.toMatch(/durable_stop_failed|SQLITE_|ENOSPC/);
    expect(home.child!.exitCode).toBeNull();
    if (kill) { await home.kill(); home.room(); await home.up(); } else home.room();
    await expect.poll(async () => { const { chat, busy } = await look(); return [busy, chat.slice(at(chat, ONE) + 1).filter(ENDED).length]; }, { timeout: 45_000, message: "free again, with one line that says what happened" }).toEqual([false, 1]);
    const recovered = (await look()).chat;
    expect(recovered.join(" ")).not.toMatch(/durable_stop_failed|SQLITE_|ENOSPC/);
    expect(recovered.filter(line => line === REPLY)).toHaveLength(0);
    expect(home.turnsFor(ONE, [ONE, TWO]), "a failed start never delivered the prompt").toBe(0);
    // the server sees the new room a moment later; until then it refuses with words
    await expect.poll(next, { timeout: 20_000, interval: 1_000, message: "the next one is accepted" }).toBeLessThan(300);
    await expect.poll(async () => { const { chat, busy } = await look(); return [busy, chat.slice(at(chat, nextText) + 1).filter(line => line === REPLY).length]; }, { timeout: 60_000, message: "the next one is answered once" }).toEqual([false, 1]);
    await settle(6_000); const { chat } = await look(); console.log(`${kind}:`, JSON.stringify(chat));
    expect(chat.join(" ")).not.toMatch(/durable_stop_failed|SQLITE_|ENOSPC/);
    expect(chat.filter(line => line === REPLY)).toHaveLength(1);
    const pending = (await home.call("GET", "/api/bots?view=sidebar")).body.pendingSends ?? {};
    const refused = Object.values(pending as Record<string, Array<{ text: string; state: string }>>).flat().filter(row => row.state === "refused");
    expect(refused.some(row => row.text === nextText), "an answered send has no Not sent chip").toBe(false);
    expect(chat.filter(ENDED)).toHaveLength(1);
    expect(chat.findLastIndex(ENDED), "its line stands above the next question").toBeLessThan(at(chat, nextText));
    const starts = home.turns().map(turn => turn.prompt);
    expect(starts.filter(prompt => prompt.includes(nextText)), "one engine turn for the next one").toHaveLength(1);
    if (nextText !== ONE) expect(starts.filter(prompt => prompt.includes(ONE) && !prompt.includes(nextText) && !prompt.includes(TWO)).length, "at most one for the failed one: it is never started again").toBeLessThanOrEqual(1);
  }, 260_000);

});
