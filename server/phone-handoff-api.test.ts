// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFailed } from "vitest";
import { PHONE_COPY } from "./phones/copy.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { api, askDir, createBot, desktop, DOOR, fixture, holdTurn, idle, jobsEnv, jobsOn, messages, PHONE_A, PHONE_B,
  phoneDoor, registerPhoneFixture, release, restartClean } from "./testing/phone-asking-device-fixture.ts";

type Chat = { id: string; threadId: string };

async function clock(name: string) {
  const bot = await createBot(name);
  expect((await api("PATCH", `/api/bots/${bot.id}`, {
    phoneApps: { alarms: "set" },
  })).status).toBe(200);
  return bot;
}

async function request(bot: Chat, device: string, quiet = false) {
  const { env } = await holdTurn(bot, "Start a two minute timer", phoneDoor(device));
  expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_timer_set");
  const reply = api("POST", "/api/internal/device/call", { tool: "phone_timer_set", args: { seconds: 120 } },
    { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` }).catch(() => undefined);
  let offer: any;
  await expect.poll(async () => (offer = (await jobsOn(device, bot.id))[0])?.action, { timeout: 20000 }).toBe("alarms.timer");
  expect(offer.permission).toBe(quiet ? "run" : undefined);
  const post = (step: string, body: object) => api("POST", `/api/phones/self/jobs/${offer.operationId}/${step}`, body, jobsEnv(device));
  const take = async () => {
    const { body } = await post("lease", { offerId: offer.offerId });
    expect(body.active).toBe(true);
    return (answer: object) => post("result", { leaseToken: body.leaseToken, ...answer });
  };
  return { take, reply };
}

async function warnings(bot: Chat, headers = desktop) {
  const page = await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`, undefined, headers);
  expect(page.status).toBe(200);
  return page.body.messages.filter((row: any) => row.text === PHONE_COPY.mayHaveRun ||
    row.card?.held === PHONE_COPY.mayHaveRun || row.tool?.name === PHONE_COPY.ownerNoReport)
    .map((row: any) => [row.kind, row.text]);
}

const line = ["text", PHONE_COPY.mayHaveRun];
const success = { ok: true, result: { outcome: "set" } };
const stop = async (bot: Chat) => {
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
  await idle(bot.id);
};

describe.skipIf(process.platform === "win32")("phone handoffs across restart", () => {
  registerPhoneFixture({ instrumentationSource: `
    const driver = makeAskDriver("claudeAgent");
    const create = driver.create.bind(driver);
    driver.create = async input => {
      const instance = await create(input), adapter = instance.adapter;
      const interrupt = adapter.interruptTurn.bind(adapter);
      adapter.interruptTurn = async thread => {
        await interrupt(thread);
        return { closeConfirmed: true };
      };
      return instance;
    };
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(d => d.driverKind === "claudeAgent"), 1, driver);
    cfg.instances.tools = { ...cfg.instances.steer, driver: "claudeAgent" };
  ` });

  it.each(["quit", "crash", "stop", "invalid result", "permission change"])("%s with an approved timer and a quiet timer", async end => {
    onTestFailed(() => restartClean());
    const cup = await clock("Cup"), tea = await clock("Tea"), oven = await clock("Oven");
    const first = await request(cup, PHONE_B);
    expect((await (await first.take())(success)).status).toBe(200);
    expect((await first.reply)?.body.ok).toBe(true);
    release(); await idle(cup.id);
    expect(await warnings(cup)).toEqual([]);

    // On a crash the engine had already run a tool in each turn, as a real one does.
    const looked = () => { if (end === "crash") writeFileSync(join(askDir(), "tool-starts.json"), JSON.stringify([{ title: "Read", input: { file_path: "notes.txt" } }])); };
    looked();
    const quiet = await (await request(tea, PHONE_B, true)).take();
    looked();
    const approved = await (await request(oven, PHONE_A)).take();
    expect((await messages(tea.threadId)).filter(row => row.card?.tool === "alarms.timer")).toHaveLength(0);
    expect((await messages(oven.threadId)).some(row => row.card?.answered === "Allowed")).toBe(true);
    if (end === "crash") {
      const exited = once(fixture.child, "exit");
      expect(fixture.child.kill("SIGKILL")).toBe(true);
      expect((await exited)[1]).toBe("SIGKILL");
    } else if (end === "quit") {
      await fixture.stop();
      expect(fixture.child.exitCode).toBe(0);
    } else {
      if (end === "stop") {
        await stop(tea);
        await stop(oven);
      } else if (end === "invalid result") {
        expect((await quiet({ ok: true, result: {} })).status).toBe(422);
        expect((await approved({ ok: false, code: "invalid_result" })).status).toBe(200);
      } else {
        for (const bot of [tea, oven]) expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: {} })).status).toBe(200);
      }
      for (const answer of [quiet, approved]) expect((await answer(success)).status).toBe(409);
      for (const bot of [tea, oven]) expect.soft(await warnings(bot)).toEqual([line]);
    }
    for (let boot = 1; boot <= 2; boot++) {
      await restartClean();
      expect(await warnings(cup)).toEqual([]);
      for (const bot of [oven, tea]) {
        expect.soft(await warnings(bot), `${bot.id} desktop start ${boot}`).toEqual([line]);
        expect.soft(await warnings(bot, phoneDoor(PHONE_B)), `${bot.id} phone start ${boot}`).toEqual([line]);
        if (end === "crash") await expect.poll(async () =>
          (await messages(bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE || row.text === TURN_INTERRUPTED_NOTE).length, { timeout: 20000, message: `${bot.id} closed note, start ${boot}` }).toBe(1);
      }
    }
  }, 180000);

  it("a result the phone reports once reaches the bot and leaves no line, though its handoff could not be cleared at first", async () => {
    const bot = await clock("Lunch");
    const job = await request(bot, PHONE_A);
    const answer = await job.take();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      db.exec(`CREATE TRIGGER pause_result BEFORE DELETE ON decision_continuations
        WHEN OLD.key GLOB 'phone-lease:*' BEGIN SELECT RAISE(ABORT,'write failed'); END`);
      expect((await answer(success)).status).toBe(200);
      expect((await job.reply)?.body.ok).toBe(true);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS pause_result");
      db.close();
    }
    release(); await idle(bot.id);
    await restartClean();
    expect(await warnings(bot)).toEqual([]);
  }, 120000);

  it("recovers only the surviving conversation when a notice could not be saved", async () => {
    const kept = await clock("Morning"), removed = await clock("Evening");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      db.exec(`CREATE TRIGGER pause_notice BEFORE INSERT ON messages
        WHEN json_extract(NEW.json,'$.text')='${PHONE_COPY.mayHaveRun}' BEGIN SELECT RAISE(ABORT,'write failed'); END`);
      for (const bot of [kept, removed]) {
        const job = await request(bot, PHONE_B);
        const answer = await job.take();
        expect((await answer({ ok: true, result: {} })).status).toBe(422);
        await job.reply;
        release(); await idle(bot.id);
      }
      db.exec("DROP TRIGGER pause_notice");
      expect((await api("DELETE", `/api/bots/${removed.id}/tasks/${removed.threadId}`)).status).toBe(200);
      for (let boot = 1; boot <= 2; boot++) {
        await restartClean();
        expect.soft(await warnings(kept)).toEqual([line]);
        const found = db.prepare("SELECT thread_id FROM messages WHERE json_extract(json,'$.text')=? AND thread_id IN (?,?)")
          .all(PHONE_COPY.mayHaveRun, kept.threadId, removed.threadId);
        expect.soft(found).toEqual([{ thread_id: kept.threadId }]);
        const replacement = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: Chat) => bot.id === removed.id);
        expect(replacement.threadId).not.toBe(removed.threadId);
        expect(await warnings(replacement)).toEqual([]);
      }
    } finally { db.exec("DROP TRIGGER IF EXISTS pause_notice"); db.close(); }
  }, 180000);

  it("keeps a separate notice per unanswered request and expires an untaken offer", async () => {
    const bot = await clock("Breaks");
    for (const answer of [{ ok: false, code: "denied" }, { ok: true, result: {} }, { ok: false, code: "too_large" }]) {
      const job = await request(bot, PHONE_A);
      expect((await (await job.take())(answer)).status).toBe(answer.ok ? 422 : 200);
      await job.reply;
      release(); await idle(bot.id);
    }
    await request(bot, PHONE_A);
    for (let boot = 1; boot <= 2; boot++) {
      await restartClean();
      const last = (await messages(bot.threadId)).filter(row => row.card?.tool === "alarms.timer").at(-1);
      expect(last.card).toMatchObject({ answered: "unavailable", held: PHONE_COPY.restarted });
      expect.soft(await warnings(bot)).toEqual([line, line]);
    }
  }, 180000);

  it.each([
    { tool: "phone_alarm_set", args: { hour: 7, minute: 5 }, text: "Set my alarm for 7:05 am" },
    { tool: "phone_timer_set", args: { seconds: 120 }, text: "Set a two minute timer" },
  ])("keeps the phone name in the owner's activity alone for $tool", async ({ tool, args, text }) => {
    const bot = await clock("Breakfast");
    const headers = jobsEnv(PHONE_B);
    expect((await api("POST", "/api/phones/minted", { deviceId: PHONE_B },
      { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR })).status).toBe(200);
    const { env, turn } = await holdTurn(bot, text, tool === "phone_timer_set" ? phoneDoor(PHONE_B) : desktop);
    try {
      expect(env?.MURAGE_PHONE_TOOLS).toContain(tool);
      expect(JSON.stringify(turn)).not.toContain("Phone B");
      const call = api("POST", "/api/internal/device/call", { tool, args }, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` });
      let old: any;
      await expect.poll(async () => (old = (await jobsOn(PHONE_B, bot.id))[0])?.capability, { timeout: 20000 }).toBe("alarms");
      expect(old).not.toHaveProperty("noPhoneDataFor");
      const offer = (await api("GET", "/api/phones/self/jobs?alarmNotice=1", undefined, headers)).body.jobs[0];
      expect(offer.permission).toBeUndefined();
      expect.soft(offer.noPhoneDataFor).toBe(offer.offerId);
      const post = (step: string, body: object) => api("POST", `/api/phones/self/jobs/${offer.operationId}/${step}`, body, headers);
      const lease = (await post("lease", { offerId: offer.offerId })).body;
      expect(lease.active).toBe(true);
      expect((await post("result", { ...success, leaseToken: lease.leaseToken })).status).toBe(200);
      const reply = (await call).body;
      expect(reply.ok).toBe(true);
      expect.soft(JSON.parse(reply.text)).toEqual({ result: success.result });
      expect((await messages(bot.threadId)).some(row => row.kind === "activity" && row.tool?.name?.endsWith(" on Phone B"))).toBe(true);
    } finally { release(); await idle(bot.id); }
    const next = await holdTurn(bot, "What was my last request?", desktop);
    try { expect(JSON.stringify(next.turn)).not.toContain("Phone B"); }
    finally { release(); await idle(bot.id); }
  }, 90000);
});
