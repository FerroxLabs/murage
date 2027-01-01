// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, readdirSync, statfsSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../shared/engine-close-copy.ts";
import { RESEND_OFFER_LINE } from "../shared/resend-offer.ts";
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { SpendGateRefusal } from "./spend-gate.ts";
import { FullDiskHome, settle, smallDisk, until, type Bot } from "./testing/full-disk.ts";

const disk = "error: " + DISK_FLOOR_OWNER_COPY;
describe.skipIf(!smallDisk)("room recovery on a full disk", () => {
  const home = new FullDiskHome();
  afterEach(async context => {
    if (context.task.result?.state === "fail") console.log(home.log.split("\n").slice(-40).join("\n"));
    home.log = "";
    await home.close();
  });
  async function room(scenario?: string) {
    await home.start(scenario);
    const bot = await home.newBot("Aster");
    if (scenario === "browser") expect((await home.call("PATCH", "/api/bots/" + bot.id, { settingsScope: "defaults", browser: true })).status).toBe(200);
    const group = (await home.call("POST", "/api/groups", { name: "Room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
    return { bot, group, path: "/api/groups/" + group.id };
  }
  async function runRoutine(group: Bot, bot: Bot, prompt: string) {
    const made = await home.call("POST", "/api/routines", { name: "Check", prompt, target: "room-goal", groupId: group.id, botId: bot.id, runOn: "ember", schedule: { type: "once", at: Date.now() + 3_600_000 }, durationMinutes: 30 });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await home.call("POST", "/api/routines/" + made.body.routine.id + "/run", {})).status).toBe(201);
  }
  async function failStart(group: Bot) {
    home.holdStarts();
    expect((await home.send(group, "first", "groups")).status).toBe(202);
    await until(() => home.waitingEngines(), 60_000, "start");
    await home.fill(); home.releaseStarts();
    await expect.poll(() => home.lines(group.threadId), { timeout: 20_000 }).toContain(disk);
  }
  async function holdOnFullDisk(group: Bot) {
    expect((await home.send(group, home.HOLD, "groups")).status).toBe(202);
    await until(() => home.heldReplies(), 40_000, "working");
    const db = new DatabaseSync(home.data + "/messages.db");
    try { expect(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0); } finally { db.close(); }
    await home.fill();
  }
  it.each(["group", "bot"])("a full disk reports an unconfirmed room Stop through the %s", async target => {
    const { bot, group, path } = await room("unconfirmed stop");
    await holdOnFullDisk(group);
    const response = await home.call("POST", (target === "group" ? path : "/api/bots/" + bot.id) + "/interrupt", { threadId: group.threadId });
    await expect.poll(() => home.log).toContain("withholding close " + group.threadId);
    expect(response).toEqual({ status: 409, body: { code: "provider_stop_unconfirmed", error: ENGINE_STOP_UNCONFIRMED_SENTENCE } });
    expect((await home.call("GET", "/api/bots?messages=0")).body.groups.find((g: Bot) => g.id === group.id).busyBotId).toBe(bot.id);
  }, 90_000);

  it("Stop closes a room speaker while the disk stays full", async () => {
    const { group, path } = await room();
    await holdOnFullDisk(group);
    const response = await home.call("POST", path + "/interrupt", { threadId: group.threadId });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    await expect.poll(async () => (await home.call("GET", "/api/bots?messages=0")).body.groups
      .find((g: Bot) => g.id === group.id).workingThreads[group.threadId]?.botId).toBeUndefined();
    home.room();
    home.releaseReplies();
    await expect.poll(async () => (await home.send(group, "second", "groups")).status, { interval: 1_000, timeout: 20_000 }).toBe(202);
    await expect.poll(() => home.lines(group.threadId), { timeout: 60_000 }).toContain("hello from fake claude");
    expect(home.turns()).toHaveLength(2);
  }, 90_000);

  for (const kind of ["room", "routine", "stall", "direct"]) it(kind + " survives the watchdog", async () => {
    const { bot, group } = await room(kind);
    const active = kind === "stall" || kind === "direct";
    const direct = kind === "direct";
    let threadId = direct ? bot.threadId : group.threadId;
    if (kind === "room") await failStart(group);
    else if (kind === "routine") {
      home.holdStarts();
      await runRoutine(group, bot, "first");
      await until(() => home.waitingEngines(), 60_000, "routine start");
      threadId = (await home.call("GET", "/api/routines")).body.runs[0].threadId;
      await home.fill(); home.releaseStarts();
      await expect.poll(() => home.lines(threadId), { timeout: 20_000 }).toContain(disk);
    } else {
      expect((await home.send(direct ? bot : group, home.HOLD, direct ? "bots" : "groups")).status).toBe(202);
      await until(() => home.heldReplies(), 40_000, "working");
      await home.fill();
    }
    writeFileSync("/strict/home-under-test/tick", "");
    await until(() => home.log.includes("watchdog tick"), 5_000, "sweep");
    await settle(1_000);
    expect(home.child!.exitCode, "the watchdog leaves the server running").toBeNull();
    expect(home.log).toContain("watchdog tick " + (active ? direct ? "1 0" : "1 1" : "0 0"));
    expect((await home.call("GET", "/api/health")).status).toBe(200);
    home.room(); home.releaseReplies();
    await expect.poll(async () => (await home.call("GET", "/api/bots?messages=0")).body.bots.some((b: Bot) => b.busy), { timeout: 45_000 }).toBe(false);
    if (!active) expect((await home.lines(threadId)).filter(line => line === disk)).toHaveLength(1);
    if (!active) expect(home.turns()).toHaveLength(0);
    await expect.poll(async () => (await home.send(direct ? bot : { ...group, threadId }, "second", direct ? "bots" : "groups")).status, { timeout: 20_000, interval: 1_000 }).toBe(202);
    await expect.poll(async () => { const lines = await home.lines(threadId); return lines.slice(lines.lastIndexOf("second") + 1); }, { timeout: 60_000 }).toContain("hello from fake claude");
    expect(home.turnsFor("second", ["first", "second"])).toBe(1);
  }, 200_000);

  for (const kind of ["goal", "project", "notice", "routine"]) it(kind + " recovers after an active stall", async () => {
    const { bot, group: roomGroup } = await room(kind === "routine" ? "routine" : "stall");
    const group = kind === "project" ? (await home.call("POST", "/api/projects", {
      clientId: "garden", purpose: "Plan the garden", mode: "bots", members: [bot.id], leadBotId: bot.id,
    })).body.group : roomGroup;
    const { id } = group;
    const path = "/api/groups/" + id;
    if (kind === "routine") await runRoutine(group, bot, home.HOLD);
    else expect((await home.call("POST", path + "/messages", { text: home.HOLD, threadId: group.threadId, ...(kind === "goal" ? { mode: "goal" } : {}) })).status).toBe(202);
    await until(() => home.heldReplies(), 40_000, "working");
    const threadId = kind === "routine" ? (await home.call("GET", "/api/routines")).body.runs[0].threadId : group.threadId;
    const status = async () => (await home.call("GET", "/api/bots?messages=0")).body.groups.find((g: Bot) => g.id === id);
    // A reusable WAL can still take writes at zero free blocks.
    const db = new DatabaseSync(home.data + "/messages.db");
    try { expect(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy).toBe(0); } finally { db.close(); }
    const held: number[] = [];
    let closed: number;
    try {
      // Keep teardown from freeing space when the engine unlinks its files.
      if (kind === "project") for (const entry of readdirSync(home.root, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) held.push(openSync(entry.parentPath + "/" + entry.name, "r"));
      }
      await home.fill();
      writeFileSync("/strict/home-under-test/tick", "");
      await until(() => home.log.includes("watchdog tick 1 1"), 5_000, "room stall");
      await until(async () => !(await status()).workingThreads[threadId]?.botId, 20_000, "engine closed");
      closed = Date.now();
      if (kind === "project") {
        expect(statfsSync("/strict").bavail).toBe(0);
        expect(home.rows("SELECT at FROM usage_ledger WHERE group_id=?", id)).toHaveLength(0);
        await settle(1_000);
      }
    } finally { for (const fd of held) closeSync(fd); }
    home.room(); home.releaseReplies();
    const reason = kind === "routine" ? "the engine gave no first response for 5 minutes" : "no activity for 20 minutes";
    await until(async () => (await home.lines(threadId)).some(line => line.includes(reason)), 20_000, "stored stall");
    if (kind === "goal") {
      const cards = (await home.call("GET", "/api/threads/" + threadId + "/messages?limit=80")).body.messages.filter((row: { kind: string }) => row.kind === "goal.run");
      expect.soft((await status()).working, "goal released its room").toBe(false);
      expect(cards.map((row: { goalRun: unknown }) => row.goalRun)).toMatchObject([{ status: "failed", turnCount: 1 }]);
      expect(home.turns()).toHaveLength(1);
      expect((await home.send(group, "second", "groups")).status).toBe(202);
      await expect.poll(() => home.lines(threadId), { timeout: 60_000 }).toContain("hello from fake claude");
      await expect.poll(async () => (await home.call("DELETE", path)).status, { timeout: 15_000 }).toBe(200);
    } else if (kind === "project") {
      const rows = home.rows("SELECT u.work_ms, r.dispatched_at FROM usage_ledger u JOIN room_requests r ON r.id=u.request_id WHERE u.group_id=? AND u.thread_id=?", id, threadId);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.work_ms, "work ended by engine close").toBeLessThanOrEqual(closed - rows[0]!.dispatched_at);
    } else {
      expect((await home.lines(threadId)).filter(line => line.includes(reason))).toEqual(["error: " + reason + ": the turn was stopped"]);
    }
  }, 90_000);

  for (const kind of ["uncertain", "spend", "after invocation"]) it(kind + " keeps its own words", async () => {
    const { group } = await room(kind);
    expect((await home.send(group, "first", "groups")).status).toBe(202);
    await until(() => home.log.includes("filled at " + kind), 40_000, "dispatch failure");
    const expected = kind === "uncertain" ? RESEND_OFFER_LINE : new SpendGateRefusal([{ kind: "limit" }]).message;
    await settle(1_000);
    expect((await home.lines(group.threadId)).join(" ")).toContain(expected);
    home.room();
    await settle(7_000);
    const lines = await home.lines(group.threadId);
    expect(lines).not.toContain(disk);
    if (kind === "uncertain") expect(lines.filter(line => line === expected)).toHaveLength(1);
    if (kind === "spend") expect(home.rows("SELECT * FROM room_requests WHERE parked_refusal='spend_limit' OR refusal='spend_limit'").length).toBe(1);
    if (kind === "after invocation") {
      expect(lines.join(" ")).toContain(expected);
      expect(home.rows("SELECT 1 FROM room_requests WHERE state='queued'")).toHaveLength(0);
    }
    expect(home.log.split("filled at " + kind)).toHaveLength(2);
  }, 90_000);

  it("deleting a conversation cancels its deferred browser failure", async () => {
    const { group, path } = await room("browser");
    const threadId = (await home.call("POST", path + "/tasks", {})).body.task.threadId;
    expect((await home.send({ ...group, threadId }, "first", "groups")).status).toBe(202);
    await until(() => /room row .* waits for room on the disk/.test(home.log) && home.log.includes("filled at browser"), 30_000, "deferred notice");
    home.room();
    await expect.poll(async () => (await home.call("DELETE", path + "/tasks/" + threadId)).status, { timeout: 15_000 }).toBe(200);
    const messages = () => home.rows("SELECT id FROM messages WHERE thread_id = ?", threadId);
    expect(messages()).toEqual([]);
    await settle(7_000);
    expect(messages(), "no row reappears after the retry").toEqual([]);
  }, 90_000);

  for (const action of ["switch", "Stop"]) it(action + " updates open windows", async () => {
    const { group, path } = await room();
    const live = await home.events();
    try {
      await failStart(group);
      const event = await live.until(f => f.kind === "message" && f.message.tool?.name === disk);
      home.room();
      if (action === "switch") {
        const response = await home.call("POST", path + "/tasks/" + group.threadId + "?messages=50", {});
        expect(response.status).toBe(200);
        expect(response.body.group.newestSeq).toBeGreaterThan(0);
        expect(response.body.group.messages.map((m: { id: string }) => m.id)).toContain(event.message.id);
        expect(response.body.group.messages.find((m: { id: string }) => m.id === event.message.id)).toMatchObject({ unstored: true });
        expect(event.message.unstored).toBe(true);
        await expect.poll(() => live.frames.some(f => f.kind === "group" && f.group.messages?.some((m: { id: string }) => m.id === event.message.id))).toBe(true);
      } else {
        await expect.poll(async () => (await home.call("POST", path + "/interrupt", { threadId: group.threadId })).status, { interval: 100, timeout: 4_000 }).toBe(200);
        await settle(7_000);
        expect(await home.lines(group.threadId)).not.toContain(disk);
        expect(live.frames.some(f => f.kind === "message.retracted" && f.threadId === group.threadId && f.messageId === event.message.id)).toBe(true);
      }
    } finally { live.close(); }
  }, 90_000);
});
