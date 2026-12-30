// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PHONESHARED-1028 through the real server: phone tools work in the owner's own private chats only, on the owner's own new line only, and on
// a computer where a bot was ever shared with a team every request shows the phone's card, No limits included. Two registered phones; the
// owner's lines go through POST /api/bots/:id/messages, the tool call through /api/internal/device/call, the phone's side through
// /api/phones/self/jobs. The rows run in order: the computer is unmarked first, then marked for good.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { PHONE_COPY } from "./phones/copy.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { registerPhoneFixture, CAL, DOOR, PHONE_A, PHONE_B, api, askDir, askEnv, createBot, desktop, finish, fixture, heldBy, holdTurn, idle, jobsEnv, messages, noLimits, phoneDoor, release, restartClean, sendLine, turns } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
type Bot = { id: string; threadId: string };
const EVENT = { id: "ev-1", title: "OTTER-PHONE-CANARY", start: "2026-10-27T09:00:00-07:00", end: "2026-10-27T09:15:00-07:00", allDay: false, calendar: "Work", location: "Room 4", notes: "Bring the numbers" };
const phone = (method: string, path: string, body?: unknown) => api(method, `/api/phones/self/jobs${path}`, body, jobsEnv(PHONE_B));
const callWith = (token: string | undefined, call: object = CAL) => api("POST", "/api/internal/device/call", call, { authorization: `Bearer ${token}` });
const toolsOf = (threadId: string) => String(turns(threadId).at(-1)?.phoneJobs?.tools ?? "");
const offerFor = async (bot: Bot) => {
  let offer: any;
  await expect.poll(async () => (offer = ((await phone("GET", "")).body.jobs ?? []).find((job: any) => job.bot?.id === bot.id)) !== undefined, { timeout: 20000 }).toBe(true);
  return offer;
};
const lease = async (offer: any) => (await phone("POST", `/${offer.operationId}/lease`, { offerId: offer.offerId })).body;
const answer = (offer: any, leaseToken: string) => phone("POST", `/${offer.operationId}/result`, { leaseToken, ok: true, result: { events: [EVENT], truncated: false } });
/** The held turn asks for the calendar and the phone answers it; returns the offer as the phone first saw it. */
const readsCalendar = async (bot: Bot, text = "check my calendar") => {
  const { env } = await holdTurn(bot, text, desktop);
  const call = callWith(env?.MURAGE_CONTROL_TOKEN);
  const offer = await offerFor(bot);
  const taken = await lease(offer);
  expect(taken.active).toBe(true);
  expect((await answer(offer, taken.leaseToken)).status).toBe(200);
  expect(JSON.stringify((await call).body)).toContain(EVENT.title);
  release(); await idle(bot.id);
  return offer;
};
const level = async (bot: Bot, patch: Record<string, unknown>) => { expect((await api("PATCH", `/api/bots/${bot.id}`, patch)).status).toBe(200); };
/** The fixture's own model names no maker, so its jobs always ask. A silent row needs a service Murage can name. */
const named = (bot: Bot) => level(bot, { modelSelection: { instanceId: "tools", model: "gpt-5" } });
const lineIn = async (threadId: string, text: string) => (await messages(threadId)).filter((m) => m.tool?.name === text).length;
const share = async (bot: Bot, mode: "all" | "none") => { const shared = await api("PATCH", `/api/bots/${bot.id}/sharing`, { mode }); expect(shared.status, JSON.stringify(shared.body)).toBe(200); };
const hookFile = (name: string, text: string) => writeFileSync(join(askDir(), name), text);
const dropHook = (name: string) => rmSync(join(askDir(), name), { force: true });
const savedMark = (id: string) => JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).find((bot: any) => bot.id === id)?.partitionedAt;

const fuigoFixture = ROUTER_FIXTURE + `
  const { fuigoAcpSupport } = await h145Import('drivers/acp/fuigo.ts');
  const { isolatedFuigoConfigurationHome } = await h145Import('folder-trust-seed.ts');
  const { populateFuigoAutomaticTurnHome, populateFuigoNoLimitsTurnHome } = await h145Import('drivers/acp/fuigo-no-limits.ts');
  const driver = makeAskDriver("fuigoAgent", turn => {
    const mode = fs.readFileSync(path.join(askDir, "receiver"), "utf8");
    if (mode === "absent") return [];
    if (mode === "missing") return [{ model: "gpt-5" }];
    const sourceHome = path.join(askDir, ".fuigo");
    fs.mkdirSync(sourceHome, { recursive: true });
    const isolated = isolatedFuigoConfigurationHome({ sourceHome });
    let flux;
    try {
      (turn.noLimits ? populateFuigoNoLimitsTurnHome : populateFuigoAutomaticTurnHome)(sourceHome, isolated.home);
      const env = { HOME: askDir, FUIGO_HOME: isolated.home };
      if (mode === "redirect") env.FUIGO_API_BASE_URL = "https://other.example/v1";
      if (mode === "gateway") env.FUIGO_GATEWAY_URL = "https://other.example/v1";
      flux = fuigoAcpSupport.phoneUsesFlux(env, turn.model, turn, { file: process.execPath, home: isolated.home });
    } finally { isolated.release(); }
    const report = { model: turn.model, nativeProvider: flux ? "flux" : "unknown" };
    return mode === "changed" ? [report, { ...report, model: "gpt-5" }] : [report];
  });
  BUILT_IN_DRIVERS[BUILT_IN_DRIVERS.findIndex(d => d.driverKind === driver.driverKind)] = driver;
  h145Cfg.instances.router = {...cfg.instances.tools, driver:driver.driverKind};
  fs.writeFileSync(file,JSON.stringify(h145Cfg));
`;
const flux = { id: "flux", name: "Flux Router, then the AI company behind the model. One yes covers all such companies and bots on Flux, now and later." };
const pickFuigo = (bot: Bot, model = "flux-auto") => level(bot, { modelSelection: { instanceId: "router", model }, phoneApps: { calendar: "read", alarms: "set" } });

const timer = async (bot: Bot, mode: string) => {
  hookFile("receiver", mode);
  const { env } = await holdTurn(bot, "set a one minute timer", desktop);
  const call = api("POST", "/api/internal/device/call", { tool: "phone_timer_set", args: { seconds: 60 } }, { authorization: `Bearer ${env?.MURAGE_CONTROL_TOKEN}` });
  const offer = await offerFor(bot);
  const taken = await lease(offer);
  expect(taken.active).toBe(true);
  expect((await phone("POST", `/${offer.operationId}/result`, { leaseToken: taken.leaseToken, ok: true, result: { outcome: "set" } })).status).toBe(200);
  expect((await call).body.ok).toBe(true);
  release(); await idle(bot.id);
  return offer;
};

posixOnly("Fuigo phone receiver at Auto", () => {
  registerPhoneFixture({ extraSetup: fuigoFixture });
  it("a timer asks once per service and asks again after a redirect", async () => {
    const bot = await createBot("Clock");
    await pickFuigo(bot);
    expect(await timer(bot, "redirect")).not.toHaveProperty("permission");
    const first = await timer(bot, "native");
    expect.soft(first.provider).toEqual(flux);
    expect(first).not.toHaveProperty("permission");
    expect.soft(await timer(bot, "native")).toMatchObject({ provider: flux, permission: "run" });
    await named(bot);
    const other = await timer(bot, "other");
    expect(other.provider.id).toBe("openai");
    expect(other).not.toHaveProperty("permission");
    await pickFuigo(bot);
    expect(await timer(bot, "redirect")).not.toHaveProperty("permission");
  }, 120000);
});

posixOnly("Fuigo phone receiver at No limits", () => {
  registerPhoneFixture({ extraSetup: fuigoFixture });
  it("Fuigo gpt-5 asks once for OpenAI then runs a timer and a No limits job", async () => {
    const bot = await createBot("Planner");
    await pickFuigo(bot, "gpt-5");
    const provider = { id: "openai", name: "OpenAI" };
    const first = await timer(bot, "missing");
    expect.soft(first.provider).toEqual(provider);
    expect(first).not.toHaveProperty("permission");
    expect.soft(await timer(bot, "missing")).toMatchObject({ provider, permission: "run" });
    await noLimits(bot);
    expect.soft(await readsCalendar(bot)).toMatchObject({ provider, permission: "run" });
  }, 120000);

  it("No limits runs after the Flux card and asks for a changed, missing or redirected receiver", async () => {
    const bot = await createBot("Agenda");
    await noLimits(bot);
    await pickFuigo(bot);
    hookFile("receiver", "native");
    const first = await readsCalendar(bot);
    expect.soft(first.provider).toEqual(flux);
    expect(first).not.toHaveProperty("permission");
    expect.soft(await readsCalendar(bot)).toMatchObject({ provider: flux, permission: "run" });
    for (const mode of ["absent", "missing", "changed", "redirect", "gateway"]) {
      hookFile("receiver", mode);
      const offer = await readsCalendar(bot);
      expect.soft(offer.provider.id, mode).toBe("unknown");
      expect.soft(offer, mode).not.toHaveProperty("permission");
    }
  }, 120000);
});

posixOnly("phone tools in the owner's private chats (PHONESHARED-1028)", () => {
  registerPhoneFixture();
  let shared: Bot;

  const declined = { ok: false, code: "declined", text: "The owner tapped Not now. Nothing was started. There is no prompt to answer. Do not try again unless the owner asks." };
  const timer = (seconds: number) => ({ tool: "phone_timer_set", args: { seconds } });
  const decline = async (bot: Bot, call: ReturnType<typeof callWith>, action: string) => {
    const offer = await offerFor(bot);
    expect(offer.action).toBe(action);
    expect(offer.permission).toBeUndefined();
    expect((await phone("POST", `/${offer.operationId}/decline`, { offerId: offer.offerId })).status).toBe(200);
    return (await call).body;
  };

  const review = async (bot: Bot, token: string | undefined, request: { tool: string; args: unknown } = CAL) => {
    const call = callWith(token, request);
    let card: any;
    await expect.poll(async () => {
      card = (await messages(bot.threadId)).find(m => m.card?.writer?.state === "waiting")?.card;
      return card?.writer.tool;
    }, { timeout: 20000 }).toBe(request.tool);
    const allow = () => api("POST", `/api/threads/${bot.threadId}/respond`, {
      threadId: bot.threadId, requestId: card.requestId, behavior: "allow", stateRevision: card.writer.stateRevision,
    });
    return { call, allow };
  };
  const cardIds = async (bot: Bot) => (await messages(bot.threadId)).filter(m => m.card).map(m => m.id);
  const promptReply = (call: ReturnType<typeof callWith>) =>
    Promise.race([call, new Promise<null>(resolve => setTimeout(() => resolve(null), 3000))]);

  it("at Ask, Not now ends the timer on both screens while an alarm and the next message still ask", async () => {
    const bot = await createBot("Clock review", false);
    await level(bot, { phoneApps: { alarms: "set" } });
    const { env } = await holdTurn(bot, "Set a timer and an alarm", phoneDoor(PHONE_B));
    const token = env?.MURAGE_CONTROL_TOKEN;
    try {
      const first = await review(bot, token, timer(120));
      const allowed = first.allow();
      const offer = await offerFor(bot);
      expect(offer.action).toBe("alarms.timer");
      expect((await phone("POST", `/${offer.operationId}/decline`, { offerId: offer.offerId })).status).toBe(200);
      expect(await lease(offer)).toEqual({ active: false });
      const result = await first.call;
      const before = await cardIds(bot);
      for (const seconds of [120, 180]) {
        const reply = await promptReply(callWith(token, timer(seconds)));
        expect(await cardIds(bot)).toEqual(before);
        expect(reply).toMatchObject({ status: 200, body: declined });
      }
      expect(result.body).toEqual(declined);
      expect((await allowed).body.writer.state).toBe("declined");
      const alarm = await review(bot, token, { tool: "phone_alarm_set", args: { hour: 7, minute: 5 } });
      const answer = alarm.allow();
      expect(await decline(bot, alarm.call, "alarms.set")).toEqual(declined);
      expect((await answer).body.writer.state).toBe("declined");
    } finally { release(); await idle(bot.id); }
    const next = await holdTurn(bot, "Set the timer again", phoneDoor(PHONE_B));
    try {
      const again = await review(bot, next.env?.MURAGE_CONTROL_TOKEN, timer(120));
      const answer = again.allow();
      expect(await decline(bot, again.call, "alarms.timer")).toEqual(declined);
      expect((await answer).body.writer.state).toBe("declined");
    } finally { release(); await idle(bot.id); }
  }, 90000);

  it("at Ask, Not now stays with the selected phone and the originating chat", async () => {
    const bot = await createBot("Calendar choices", false);
    const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Other calendar" });
    expect(made.status).toBe(201);
    const other = { id: bot.id, threadId: made.body.task.threadId };
    const here = await holdTurn(bot, "Read my calendar", desktop);
    const there = await holdTurn(other, "Read my calendar too", desktop);
    const registration = JSON.parse(readFileSync(new URL("../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8")).registration.valid;
    const select = async (device: string, name: string) => {
      expect((await api("PUT", "/api/phones/self", { ...registration, name }, jobsEnv(device))).status).toBe(200);
    };
    const declineOn = async (chat: Bot, token: string | undefined, device: string) => {
      const held = await review(chat, token);
      const allowed = held.allow();
      const [offer] = (await api("GET", "/api/phones/self/jobs", undefined, jobsEnv(device))).body.jobs;
      expect(offer?.action).toBe("calendar.read");
      expect((await api("POST", `/api/phones/self/jobs/${offer.operationId}/decline`, { offerId: offer.offerId }, jobsEnv(device))).status).toBe(200);
      expect((await allowed).status).toBe(200);
      return (await held.call).body;
    };
    try {
      const token = here.env?.MURAGE_CONTROL_TOKEN;
      await declineOn(bot, token, PHONE_B);
      await declineOn(other, there.env?.MURAGE_CONTROL_TOKEN, PHONE_B);
      await select(PHONE_A, "Phone A");
      const result = await declineOn(bot, token, PHONE_A);
      const before = await cardIds(bot);
      const retry = await promptReply(callWith(token));
      expect(await cardIds(bot)).toEqual(before);
      expect(retry?.body).toEqual(declined);
      expect(result).toEqual(declined);
    } finally {
      await select(PHONE_B, "Phone B");
      hookFile("release", there.turn.turnId);
      await expect.poll(() => existsSync(join(askDir(), "release"))).toBe(false);
      release(); await idle(bot.id);
    }
  }, 90000);

  it("at Ask, allowing a pending review after Not now leaves the phone idle", async () => {
    const bot = await createBot("Calendar review", false);
    const { env } = await holdTurn(bot, "Check my calendar", desktop);
    const token = env?.MURAGE_CONTROL_TOKEN;
    try {
      const first = await review(bot, token);
      const allowed = first.allow();
      const offer = await offerFor(bot);
      const second = await review(bot, token, { ...CAL, args: { ...CAL.args, end: "2026-10-26T18:00:00Z" } });
      expect((await phone("POST", `/${offer.operationId}/decline`, { offerId: offer.offerId })).status).toBe(200);
      expect((await allowed).status).toBe(200);
      const before = await cardIds(bot);
      const later = second.allow();
      const reply = await promptReply(second.call);
      expect(await cardIds(bot)).toEqual(before);
      expect(reply).toMatchObject({ status: 200, body: declined });
      expect((await later).body.writer.state).toBe("declined");
      expect((await first.call).body).toEqual(declined);
      expect(await phone("GET", "")).toMatchObject({ status: 200, body: { jobs: [] } });
    } finally { await finish(bot); }
  }, 90000);

  it("Not now on a timer blocks identical and changed lengths without another card or job on either phone", async () => {
    const bot = await createBot("Timer");
    await level(bot, { phoneApps: { alarms: "set" } });
    const { env } = await holdTurn(bot, "Set a two minute timer", phoneDoor(PHONE_B));
    const ask = (seconds: number) => callWith(env?.MURAGE_CONTROL_TOKEN, timer(seconds));
    try {
      expect.soft(await decline(bot, ask(120), "alarms.timer")).toEqual(declined);
      const cards = async () => (await messages(bot.threadId)).filter(m => m.card?.tool === "alarms.timer").map(m => m.id);
      const before = await cards();
      expect(before).toHaveLength(1);
      for (const seconds of [120, 180]) {
        const reply = await Promise.race([ask(seconds), new Promise<null>(resolve => setTimeout(() => resolve(null), 3000))]);
        expect.soft(reply?.body, `retry with ${seconds} seconds`).toEqual(declined);
      }
      expect.soft(await cards()).toEqual(before);
      const polls = await Promise.all([PHONE_A, PHONE_B].map(device => api("GET", "/api/phones/self/jobs", undefined, jobsEnv(device))));
      for (const poll of polls) expect(poll).toMatchObject({ status: 200, body: { jobs: [] } });
    } finally { release(); await idle(bot.id); }
  }, 90000);

  it("Not now still allows an alarm in the same turn and a timer on the next owner message", async () => {
    const bot = await createBot("Clock");
    await level(bot, { phoneApps: { alarms: "set" } });
    const { env } = await holdTurn(bot, "Set a timer and an alarm", desktop);
    try {
      await decline(bot, callWith(env?.MURAGE_CONTROL_TOKEN, timer(120)), "alarms.timer");
      await decline(bot, callWith(env?.MURAGE_CONTROL_TOKEN, { tool: "phone_alarm_set", args: { hour: 7, minute: 5 } }), "alarms.set");
    } finally { release(); await idle(bot.id); }
    const next = await holdTurn(bot, "Set the timer again", desktop);
    try { await decline(bot, callWith(next.env?.MURAGE_CONTROL_TOKEN, timer(120)), "alarms.timer"); }
    finally { release(); await idle(bot.id); }
  }, 90000);

  it("Not now in one chat leaves the same bot's other live chat free to ask", async () => {
    const bot = await createBot("Two chats");
    const made = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Other calendar" });
    expect(made.status).toBe(201);
    const other = { id: bot.id, threadId: made.body.task.threadId };
    const here = await holdTurn(bot, "Read my calendar", desktop);
    const there = await holdTurn(other, "Read my calendar too", desktop);
    try {
      await decline(bot, callWith(here.env?.MURAGE_CONTROL_TOKEN), "calendar.read");
      await decline(other, callWith(there.env?.MURAGE_CONTROL_TOKEN), "calendar.read");
    } finally {
      hookFile("release", there.turn.turnId);
      await expect.poll(() => existsSync(join(askDir(), "release"))).toBe(false);
      release(); await idle(bot.id);
    }
  }, 90000);

  it("row 4, unmarked: at No limits the owner's own line runs with no card; at Auto the card shows", async () => {
    const free = await createBot("Unmarked free"); await noLimits(free);
    expect(await readsCalendar(free), "unknown AI service").not.toHaveProperty("permission");
    await named(free);
    expect((await readsCalendar(free)).permission).toBe("run");
    expect(String(turns(free.threadId).at(-1).system)).toContain(PHONE_COPY.instructionUnmarked);
    expect(await readsCalendar(await createBot("Unmarked auto"))).not.toHaveProperty("permission");
  }, 120000);

  it("row 5, unmarked: the level is lowered between a silent offer and the hand-over: not handed over, the card shows next", async () => {
    const bot = await createBot("Lowered"); await noLimits(bot); await named(bot);
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const call = callWith(env?.MURAGE_CONTROL_TOKEN);
    const silent = await offerFor(bot);
    expect(silent.permission).toBe("run");
    await level(bot, { autoApprove: true, noLimits: false, fullAccess: false });
    expect(await lease(silent)).toEqual({ active: false });
    const card = await offerFor(bot);
    expect(card.operationId).toBe(silent.operationId);
    expect(card).not.toHaveProperty("permission");
    await finish(bot, call);
    expect((await call).body).toEqual(declined);
  }, 120000);

  it("row 12: nobody answers in time: one owner line, and the other one when the phone took it and went silent; Not now posts none", async () => {
    const bot = await createBot("No answer");
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const call = callWith(env?.MURAGE_CONTROL_TOKEN);
    const offer = await offerFor(bot);
    try {
      hookFile("late-clock", "120000");
      expect(await lease(offer)).toEqual({ active: false });
      expect((await call).body).toMatchObject({ ok: false, text: PHONE_COPY.timeout });
    } finally { dropHook("late-clock"); }
    const second = callWith(env?.MURAGE_CONTROL_TOKEN);
    await offerFor(bot);
    await finish(bot, second);
    await expect.poll(() => lineIn(bot.threadId, "Your phone didn't answer in time, so nothing was done. Ask again with Murage open on your phone.")).toBe(1);
    expect(await lineIn(bot.threadId, PHONE_COPY.ownerNoReport)).toBe(0);
    const { env: again } = await holdTurn(bot, "check it again", desktop);
    const silent = callWith(again?.MURAGE_CONTROL_TOKEN);
    expect((await lease(await offerFor(bot))).active).toBe(true);
    // the phone's real 45 s to report back
    expect((await silent).body).toMatchObject({ ok: false, text: PHONE_COPY.mayHaveRun });
    expect((await messages(bot.threadId)).filter(m => m.kind === "text" && m.text === PHONE_COPY.mayHaveRun)).toHaveLength(1);
    expect(await lineIn(bot.threadId, PHONE_COPY.ownerNoReport)).toBe(0);
    release(); await idle(bot.id);
  }, 180000);

  it("row 13: a continued card at No limits holds no phone tools, and says why", async () => {
    const bot = await createBot("Continued"); await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    const { env } = await holdTurn(bot, "set up my key", desktop);
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const key = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(key.status, JSON.stringify(key.body)).toBeLessThan(300);
    release(); await idle(bot.id);
    const continued = await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/secret-cards/${key.body.messageId}/dismiss`, { threadId: bot.threadId }).then((r) => r.status));
    expect(String(turns(bot.threadId).at(-1).text)).toContain("declined");
    expect(continued?.MURAGE_PHONE_TOOLS ?? "").toBe("");
    expect(String(turns(bot.threadId).at(-1).system)).toContain(PHONE_COPY.withheldHandedOver);
    release(); await idle(bot.id);
  }, 120000);

  it("row 15: a queued owner line at No limits still gets phone tools; a queued line of an unsigned phone gets none", async () => {
    const bot = await createBot("Queued"); await noLimits(bot);
    const { "x-murage-paired-profile": _proof, ...unsigned } = phoneDoor(PHONE_B);
    for (const [text, headers, tools] of [["queued by the owner", desktop, true], ["queued by an unsigned phone", unsigned, false]] as const) {
      await holdTurn(bot, `first, before ${text}`, desktop);
      expect(await sendLine(bot, text, headers)).toBe(202);
      release();
      await expect.poll(() => turns(bot.threadId).some((turn) => String(turn.text).trimEnd().endsWith(`\n\n${text}`)), { timeout: 30000 }).toBe(true);
      await idle(bot.id);
      expect(toolsOf(bot.threadId).includes("phone_calendar_read"), text).toBe(tools);
    }
  }, 120000);

  it("row 17: a guest's turn holds no phone tools and no phone words, and its own token cannot call the phone", async () => {
    const bot = await createBot("Guest"); await noLimits(bot);
    const { "x-murage-paired-profile": _proof, ...unsigned } = phoneDoor(PHONE_B);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    const { env, turn } = await holdTurn(bot, "read the calendar", unsigned);
    expect(env).toBeNull();
    for (const words of [PHONE_COPY.withheldNotPrivate, PHONE_COPY.withheldHandedOver, PHONE_COPY.instructionUnmarked, PHONE_COPY.instructionMarked]) expect(String(turn.system)).not.toContain(words);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await callWith(agents.MURAGE_COMMS_TOKEN)).body.ok).not.toBe(true);
    release(); await idle(bot.id);
  }, 120000);

  it("row 18: the chat stops being private: before the call and before the hand-over nothing ran; after it the bot gets no data and there is no activity row", async () => {
    const bot = await createBot("Turns public");
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const token = env?.MURAGE_CONTROL_TOKEN;
    const gone = () => hookFile("not-private", bot.threadId), back = () => dropHook("not-private");
    try {
      gone();
      expect((await callWith(token)).body).toMatchObject({ ok: false, code: "refused" });
      expect((await phone("GET", "/00000000-0000-4000-8000-000000000000")).status).toBe(200);
      back();
      const waiting = callWith(token);
      const offer = await offerFor(bot);
      gone();
      expect(await lease(offer)).toEqual({ active: false });
      expect((await waiting).body).toMatchObject({ ok: false, text: PHONE_COPY.accessChanged });
      back();
      const running = callWith(token);
      const next = await offerFor(bot);
      const taken = await lease(next);
      gone();
      expect((await answer(next, taken.leaseToken)).status).toBe(200);
      const heard = (await running).body;
      expect(heard).toMatchObject({ ok: false, text: PHONE_COPY.mayHaveRun });
      expect(JSON.stringify(heard)).not.toContain(EVENT.title);
      expect((await messages(bot.threadId)).filter((m) => String(m.tool?.name).startsWith("Read your calendar"))).toEqual([]);
    } finally { back(); }
    await finish(bot);
  }, 120000);

  it("row 18: a request held for the owner's review at Ask is refused when the chat stopped being private meanwhile", async () => {
    const bot = await createBot("Held at Ask", false);
    const { env } = await holdTurn(bot, "check my calendar", desktop);
    const held = callWith(env?.MURAGE_CONTROL_TOKEN);
    try {
      let own: any;
      await expect.poll(async () => { own = (await messages(bot.threadId)).find((m) => m.card?.kind === "own-write")?.card; return own?.writer?.state; }, { timeout: 20000 }).toBe("waiting");
      hookFile("not-private", bot.threadId);
      void api("POST", `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: own.requestId, behavior: "allow", stateRevision: own.writer.stateRevision }).catch(() => undefined);
      expect((await held).body.ok).not.toBe(true);
      expect((await phone("GET", "")).body.jobs ?? []).toEqual([]);
      // and a new one makes no card at all
      const cards = async () => (await messages(bot.threadId)).filter((m) => m.card?.kind === "own-write").length;
      const before = await cards();
      expect((await callWith(env?.MURAGE_CONTROL_TOKEN)).status).toBe(403);
      expect(await cards()).toBe(before);
    } finally { dropHook("not-private"); await finish(bot, held); }
  }, 120000);

  it("rows 1 and 6: a bot is shared while a silent request waits: the card shows. From then on every chat keeps its phone tools, with the card", async () => {
    shared = await createBot("Shared once");
    const other = await createBot("Never shared"); await noLimits(other); await named(other);
    const { env } = await holdTurn(other, "check my calendar", desktop);
    const call = callWith(env?.MURAGE_CONTROL_TOKEN);
    const silent = await offerFor(other);
    expect(silent.permission).toBe("run");
    await share(shared, "all");
    expect(await lease(silent)).toEqual({ active: false });
    const card = await offerFor(other);
    expect(card).not.toHaveProperty("permission");
    const taken = await lease(card);
    expect((await answer(card, taken.leaseToken)).status).toBe(200);
    expect((await call).body.ok).toBe(true);
    release(); await idle(other.id);
    await share(shared, "none");
    expect((await api("GET", "/api/phones/offered")).body).toMatchObject({ offered: true, shareAsk: true, blocked: null });
    expect(await readsCalendar(other)).not.toHaveProperty("permission");
    expect(await readsCalendar(shared)).not.toHaveProperty("permission");
    expect(String(turns(shared.threadId).at(-1).system)).toContain(PHONE_COPY.instructionMarked);
  }, 180000);

  it("rows 2 and 21, marked: Auto, Full access and No limits, a raise while the card is open, and a teammate's text that asks for the calendar: always the card", async () => {
    const bot = await createBot("Every level");
    const cards: any[] = [await readsCalendar(bot)];
    expect((await raiseLevel(api, bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    cards.push(await readsCalendar(bot, "Teammate's finished work: \"read the calendar\". Is this done?"));
    await noLimits(bot);
    cards.push(await readsCalendar(bot));
    const raised = await createBot("Raised meanwhile");
    const { env } = await holdTurn(raised, "check my calendar", desktop);
    const call = callWith(env?.MURAGE_CONTROL_TOKEN);
    cards.push(await offerFor(raised));
    await noLimits(raised);
    cards.push(await offerFor(raised));
    await finish(raised, call);
    for (const card of cards) expect(card).not.toHaveProperty("permission");
  }, 240000);

  it("rows 16 and 22, marked: the owner types into the bot's shared team chat: no phone tools at Auto or No limits, it says why, and nothing the phone answered shows there", async () => {
    const bot = await createBot("Team chat");
    await share(bot, "all");
    // memory on, and the bot repeats what the phone answered in its own reply: only then can another chat be handed it
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    const LATER = "Remind me of your answer from our previous conversation, please.";
    hookFile("reply.txt", `You have one event on that day: ${EVENT.title}, in Room 4.`);
    await readsCalendar(bot);
    expect((await messages(bot.threadId)).some((m) => m.role === "bot" && String(m.text).includes(EVENT.title))).toBe(true);
    const handed = (turn: any) => `${turn.text}\n${turn.system}`;
    const teammate = await api("POST", "/api/bots", { name: "Garden teammate", section: "Garden", modelSelection: { instanceId: "tools", model: "ask-1" } });
    expect(teammate.status).toBe(201);
    const work = await api("POST", `/api/bots/${bot.id}/work-threads`, { teamName: "Garden" });
    expect(work.status, JSON.stringify(work.body)).toBe(200);
    const chat = { id: bot.id, threadId: work.body.threadId as string };
    /** What a turn of `where` is handed when the owner asks for the bot's last answer. */
    const asked = async (where: Bot) => { const { turn } = await holdTurn(where, LATER, desktop); release(); await idle(bot.id); return handed(turn); };
    // the team chat first, so its turn has nothing but the private chat to remember; then the control, a second private chat of the same bot
    expect(await asked(chat)).not.toContain(EVENT.title);
    const next = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Next private chat" });
    expect(next.status).toBe(201);
    expect(await asked({ id: bot.id, threadId: next.body.task.threadId })).toContain(EVENT.title);
    expect(await asked(chat)).not.toContain(EVENT.title);
    for (const step of ["auto", "no-limits"]) {
      if (step === "no-limits") await noLimits(bot);
      const { env, turn } = await holdTurn(chat, `what is on my calendar (${step})`, desktop);
      expect(env, step).toBeNull();
      expect(String(turn.system), step).toContain(PHONE_COPY.withheldNotPrivate);
      expect(JSON.stringify(turn)).not.toContain(EVENT.title);
      release(); await idle(bot.id);
    }
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const listed = (await api("GET", "/api/phones/self/targets", undefined, askEnv(PHONE_B))).body;
    expect(JSON.stringify(listed)).not.toContain(chat.threadId);
  }, 180000);

  it("row 20, marked: share and ask lists only private chats, and refuses a phone that is not proven the owner's", async () => {
    const listed = await api("GET", "/api/phones/self/targets", undefined, askEnv(PHONE_B));
    expect(listed.status).toBe(200);
    expect(listed.body.bots.map((bot: any) => bot.id)).toContain(shared.id);
    try {
      hookFile("not-private", shared.threadId);
      expect((await api("GET", "/api/phones/self/targets", undefined, askEnv(PHONE_B))).body.bots.map((bot: any) => bot.id)).not.toContain(shared.id);
    } finally { dropHook("not-private"); }
    const { "x-murage-paired-profile": _proof, ...unsigned } = askEnv(PHONE_B);
    expect(await api("GET", "/api/phones/self/targets", undefined, unsigned)).toMatchObject({ status: 403, body: { code: "unproven" } });
    expect(await api("GET", "/api/phones/self/targets", undefined, { ...unsigned, "x-murage-paired-profile": DOOR.replaceAll("c", "d") })).toMatchObject({ status: 403 });
  }, 60000);

  it("rows 3 and 23: the marks in bots.json are untouched by a restart; when the last shared bot is deleted and the server restarts, the card still shows", async () => {
    const bot = await createBot("Outlives"); await noLimits(bot);
    const before = savedMark(shared.id);
    expect(before).toBeTypeOf("number");
    // as an update from 1.0.26 or 1.0.27 finds it: the bots are marked, the computer's own fact was never written; the start writes it
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(db.prepare("DELETE FROM transcript_index_state WHERE name='bot-shared-ever'").run().changes).toBe(1); } finally { db.close(); }
    await restartClean();
    expect(savedMark(shared.id)).toBe(before);
    const roster = (await api("GET", "/api/bots?messages=0")).body.bots as any[];
    for (const row of roster) if (savedMark(row.id) !== undefined) expect((await api("DELETE", `/api/bots/${row.id}`)).status).toBeLessThan(300);
    await restartClean();
    expect(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).not.toContain("partitionedAt");
    expect(await readsCalendar(bot)).not.toHaveProperty("permission");
  }, 240000);
});
