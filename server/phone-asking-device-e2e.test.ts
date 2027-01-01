// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-askphone: a turn the owner starts from a phone knows which phone asked. Its phone tools run on that phone, never on another
// paired one, and its context says "my phone" is that phone. A turn started at the desktop keeps today's choice. Real server, two phones
// registered through PUT /api/phones/self, owner lines through POST /api/bots/:id/messages (with the door's send-device header, as the
// companion door forwards a phone's chat send) and POST /api/phones/self/ask; the phone tool call reaches /api/internal/device/call.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it, onTestFailed } from "vitest";

import { registerAskingDeviceFixture, PHONE_A, PHONE_B, LAPTOP, PHONE_C, ASKING_LINE, fixture, desktop, askDir, api, askEnv, phoneDoor, jobsOn, idle, arm, release, turns, messages, createBot, noLimits, holdTurn, CAL, offeredTo, finish, sendLine, TWO, typedParts, nextSendNumber, setDesktopSecret } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("a turn started from a phone uses the asking phone (q1026-askphone)", () => {
  registerAskingDeviceFixture();

  it("a line sent from phone A: its phone tool runs on phone A, not on the newer phone B, and its context says my phone is the asking phone", async () => {
    const bot = await createBot("Asked from A");
    const { env, turn } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      // the behaviour: the asking phone gets the job and the other paired phone gets nothing
      expect(await offeredTo(bot.id)).toEqual([PHONE_A]);
      expect(String(turn.system)).toContain(ASKING_LINE);
    } finally { await finish(bot, call); }
  }, 120000);

  it("a line sent at the desktop keeps today's choice: the registry's pick (phone B), and no asking-phone line", async () => {
    const bot = await createBot("Asked at desktop");
    const { env, turn } = await holdTurn(bot, "check my phone's calendar", desktop);
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      expect(await offeredTo(bot.id)).toEqual([PHONE_B]);
      expect(String(turn.system)).not.toContain(ASKING_LINE);
    } finally { await finish(bot, call); }
  }, 120000);

  // q1026-phoneprovenance (ASTRA :44634): a phone's kept mark belongs to its own send (thread and queue id), never to a seq. Deleting a
  // conversation deletes its send rows first and drops its marks only after the engines retire, so a send in another conversation in that
  // window takes the deleted newest row's seq. Inert fixture ids only; the reused seq is read from the real messages.db.
  const ownerSendRows = (threadId: string): Array<{ seq: number; queue_id: string }> => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000, readOnly: true });
    try { return db.prepare("SELECT seq, queue_id FROM owner_sends WHERE thread_id=? ORDER BY seq").all(threadId) as any; } finally { db.close(); }
  };
  for (const from of ["desktop", "A"] as const) it(from === "desktop"
    ? "PP1 a phone-A line's conversation is deleted, and a desktop line in another conversation takes its reused seq: that turn runs on the registry's pick (phone B), never phone A"
    : "PP2 guard: the same reused seq, the line in the other conversation sent from phone A: its turn still runs on phone A", async () => {
    const gone = await createBot(`PP deleted (${from})`);
    const other = await createBot(`PP other (${from})`);
    const first = await holdTurn(gone, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(first.env?.MURAGE_PHONE_TOOLS, "setup: the phone-A line got phone A's tools").toContain("phone_calendar_read");
    await finish(gone);
    const [deleted] = ownerSendRows(gone.threadId);
    expect(deleted, "setup: the phone-A line has its send row").toBeDefined();
    for (const name of ["forget-held"]) rmSync(join(askDir(), name), { force: true });
    arm("hold-forget");
    let deleting: Promise<unknown> | undefined;
    try {
      deleting = api("DELETE", `/api/bots/${gone.id}`);
      await expect.poll(() => existsSync(join(askDir(), "forget-held")), { timeout: 30000 }).toBe(true);
      expect(ownerSendRows(gone.threadId), "setup: the deleted conversation's send rows are gone, its marks not yet dropped").toEqual([]);
      const { env, turn } = await holdTurn(other, "check my phone's calendar", from === "desktop" ? desktop : phoneDoor(PHONE_A));
      const [reused] = ownerSendRows(other.threadId);
      // setup: SQLite handed the deleted send's seq to this unrelated send (INTEGER PRIMARY KEY without AUTOINCREMENT); a new queue id
      expect(reused?.seq, "setup: the new send took the deleted send's seq").toBe(deleted.seq);
      expect(reused.queue_id, "setup: it is another send").not.toBe(deleted.queue_id);
      expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
      const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
      try {
        // the behaviour: a desktop line keeps the registry's pick and is never sent to the deleted conversation's phone
        expect(await offeredTo(other.id)).toEqual(from === "desktop" ? [PHONE_B] : [PHONE_A]);
        if (from === "desktop") expect(String(turn.system)).not.toContain(ASKING_LINE);
        else expect(String(turn.system)).toContain(ASKING_LINE);
      } finally { await finish(other, call); }
    } finally {
      rmSync(join(askDir(), "hold-forget"), { force: true });
      expect((await deleting as { status: number } | undefined)?.status).toBeLessThan(300);
    }
  }, 180000);

  it("a line sent from a paired laptop browser (not a phone) keeps today's choice: phone tools on the registry's pick (phone B), no asking-phone line", async () => {
    const bot = await createBot("Asked from laptop");
    const { env, turn } = await holdTurn(bot, "check my phone's calendar", phoneDoor(LAPTOP, "browser"));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      expect(await offeredTo(bot.id)).toEqual([PHONE_B]);
      expect(String(turn.system)).not.toContain(ASKING_LINE);
    } finally { await finish(bot, call); }
  }, 120000);

  it("at Ask, a line sent from phone A: the held phone call the owner allows runs on phone A, not on the newer phone B", async () => {
    const bot = await createBot("Held from A", false);
    const { env } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    try {
      let own: any;
      await expect.poll(async () => { own = (await messages(bot.threadId)).find((m) => m.card?.kind === "own-write")?.card; return own?.writer?.state ?? JSON.stringify((await messages(bot.threadId)).map((m) => [m.role, m.kind, m.card?.kind, m.card?.writer?.state])); }, { timeout: 30000 }).toBe("waiting");
      // the allow answers once the job is done, so it is not awaited here (as askcardport-phone-hold.test.ts)
      void api("POST", `/api/threads/${bot.threadId}/respond`, { threadId: bot.threadId, requestId: own.requestId, behavior: "allow", stateRevision: own.writer.stateRevision }).catch(() => undefined);
      // the behaviour: the allowed call runs on the asking phone, frozen with the hold
      expect(await offeredTo(bot.id)).toEqual([PHONE_A]);
    } finally { await finish(bot, call); }
  }, 120000);

  // Guard, not a witness (green on base too): a share-and-ask line is unproven words, not an owner-audience turn, so it mounts no phone
  // tools and gets no asking-phone line (the line is owner-only, owner-audience.ts "asking-phone-primer"). Fail closed.
  it("an ask from phone A (share and ask, unproven): no phone tools and no asking-phone line, as before", async () => {
    const bot = await createBot("Ask from A");
    for (const name of ["live", "release", "hold"]) rmSync(join(askDir(), name), { force: true });
    const before = turns(bot.threadId).length;
    const asked = await api("POST", "/api/phones/self/ask", { askId: `askphone-ask-${nextSendNumber()}-padding`, botId: bot.id, text: "check my phone's calendar" }, askEnv(PHONE_A));
    expect(asked.status).toBe(200);
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    const turn = turns(bot.threadId).at(-1);
    expect(turn.phoneJobs).toBeUndefined();
    expect(String(turn.system)).not.toContain(ASKING_LINE);
    await idle(bot.id);
  }, 120000);
  // Astra r2 High (2c678a5884): a phone app with phone tools off is chat-paired but not registered; its turn must not run phone tools on
  // another paired phone. It gets none (the door names it the app), as the phone that asked has no phone tools on.
  it("a line sent from phone app C with phone tools off: no phone tools at all, never phone B's", async () => {
    const bot = await createBot("Asked from C");
    const { env } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_C));
    try {
      expect(env?.MURAGE_PHONE_TOOLS ?? "").not.toContain("phone_calendar_read");
    } finally { await finish(bot); }
  }, 120000);

  // MAIN-RULING :43184 (2): plain owner lines from one sender join into one turn (steer-queue.ts drainBatch); lines from phone A and from
  // phone B in one turn have no single asker, so the turn runs no phone tool at all (the test engine takes no steer, so both lines queue;
  // No limits, as only there does a queued turn carry phone tools).
  it("a phone A line and a phone B line joined in one turn: no phone tools, and no phone job on either", async () => {
    const bot = await createBot("Joined A and B");
    await noLimits(bot);
    await holdTurn(bot, "first, at the desktop", desktop);
    const before = turns(bot.threadId).length;
    for (const [device, text] of [[PHONE_A, "calendar asked on A"], [PHONE_B, "calendar asked on B"]] as const) {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `askphone-${Date.now()}-${nextSendNumber()}-padding` }, phoneDoor(device))).status).toBe(202);
    }
    release();
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    const joined = turns(bot.threadId).at(-1);
    // one turn carries both lines (the setup), and it is offered no phone tool (the behaviour)
    expect(String(joined.text)).toContain("calendar asked on A");
    expect(String(joined.text)).toContain("calendar asked on B");
    expect(joined.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_A, bot.id)).toEqual([]);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 120000);

  // MAIN-RULING :43184 (1): a line still waiting at a restart starts after it, when the device that sent it is no longer known. A line
  // from phone A gets no phone tools (never phone B's); a line the desktop sent proves itself (its row's origin) and keeps the registry's pick.
  it("a restart between a phone A send and its start: that turn gets no phone tools, never phone B's; a desktop line keeps the registry pick", async () => {
    const fromA = await createBot("Waiting from A"), atDesk = await createBot("Waiting at desktop");
    for (const bot of [fromA, atDesk]) await noLimits(bot);
    const before = new Map<string, number>();
    for (const [bot, headers] of [[fromA, phoneDoor(PHONE_A)], [atDesk, desktop]] as const) {
      await holdTurn(bot, "first, at the desktop", desktop);
      before.set(bot.threadId, turns(bot.threadId).length);
      // the thread is busy, so this line waits in the queue
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `askphone-${Date.now()}-${nextSendNumber()}-padding` }, headers)).status).toBe(202);
    }
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    setDesktopSecret(proof.secret);
    await expect.poll(() => turns(fromA.threadId).length > before.get(fromA.threadId)! && turns(atDesk.threadId).length > before.get(atDesk.threadId)!, { timeout: 60000 }).toBe(true);
    // guard: the desktop's waiting line still gets phone tools
    expect(turns(atDesk.threadId).at(-1).phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    // the behaviour: phone A's waiting line gets none, so nothing can run on phone B
    expect(turns(fromA.threadId).at(-1).phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, fromA.id)).toEqual([]);
    await idle(fromA.id);
    await idle(atDesk.id);
  }, 180000);

  // MAIN-RULING :43555 (ARBITER :43370 (2) across a restart): a two-question card answered as a line, part 1 typed on phone B and
  // part 2 at the desktop, while the thread is busy, so the completed line waits; a restart comes before it starts. Its row's origin
  // says desktop, but the parts' devices were only in memory: the turn gets no phone tools, never the registry's pick (phone B).
  // Astra r18 pass 2 High (R5rv): the same line waiting with no restart while its kept unknown mark is forgotten after 1,000 later tracked
  // sends (ask-turn-device.ts MAX_TURNS; test-only 'evict-sends'): it proves no more than a line from before a restart.
  for (const restart of [true, false]) it(restart ? "R5r a restart between a split typed answer (phone B, then the desktop) and its start: that turn gets no phone tools"
    : "R5rv a split typed answer (phone B, then the desktop) waits while its kept marks are forgotten, no restart: that turn gets no phone tools", async () => {
    const bot = await createBot(restart ? "R5r restart after B then desktop parts" : "R5rv B then desktop parts, marks forgotten");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    // setup: the bot's own turn asks the two-question card and stays running, so the answer's line queues behind it
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    // setup: the answer's line was accepted and waits behind the held turn (no turn started for it yet)
    expect(turns(bot.threadId).length).toBe(before);
    if (restart) {
      for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
      await fixture.restart();
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      setDesktopSecret(proof.secret);
    } else {
      arm("evict-sends");
      onTestFailed(() => { rmSync(join(askDir(), "evict-sends"), { force: true }); });
      release();
    }
    await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes("Morning")), { timeout: 60000 }).toBe(true);
    const answered = turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes("Morning"));
    // the behaviour: the answer's turn (after the restart, or live with its marks forgotten) is offered no phone tool, so nothing can run on phone B
    expect(answered.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    rmSync(join(askDir(), "evict-sends"), { force: true });
    await idle(bot.id);
  }, 180000);

  // MAIN-RULING :43598 (2): a question record the lookup cannot read (its answer is not valid JSON) could be the one a waiting desktop line
  // answered, so after a restart that line proves no asker: its turn gets no phone tools, never the registry's pick (phone B).
  it("R5d a restart while the thread holds a damaged question record: the waiting desktop line's turn gets no phone tools", async () => {
    const bot = await createBot("R5d restart with a damaged question record");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    // setup: the card is answered in parts at the desktop and its turn runs, so the record is settled
    rmSync(join(askDir(), "release"), { force: true });
    expect([200, 202]).toContain(await typedParts(bot, [desktop, desktop]));
    await expect.poll(() => turns(bot.threadId).some((turn) => String(turn.text).includes("Morning")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    await holdTurn(bot, "first, at the desktop", desktop);
    const before = turns(bot.threadId).length;
    // the thread is busy, so this plain desktop line (no answer of any question) waits in the queue
    expect(await sendLine(bot, "check my phone's calendar", desktop)).toBe(202);
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    await fixture.stop();
    // setup: the thread's question record is damaged while the server is down
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { expect(Number(db.prepare("UPDATE approval_records SET answer='{' WHERE thread_id=? AND why='question'").run(bot.threadId).changes)).toBe(1); }
    finally { db.close(); }
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    setDesktopSecret(proof.secret);
    await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes("check my phone")), { timeout: 60000 }).toBe(true);
    const waited = turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes("check my phone"));
    // the behaviour: no phone tool for the line's turn, so nothing can run on phone B
    expect(waited.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 180000);

  it("a line from phone A when the bot has no phone tools: the bot is told what stops them and where to change it", async () => {
    const bot = await createBot("Told where");
    const NO_ACCESS = "Phone tools are on, but this bot has no access to your phone. Allow it on this bot's Access page, on the Phone card, in Murage on your computer.";
    const OFF = "Phone tools are off. Turn them on in Settings → Your phone → More → New phone features → Phone tools (preview).";
    const told = async () => {
      const { turn } = await holdTurn(bot, "set a timer on my phone", phoneDoor(PHONE_A));
      try { return String(turn.system); } finally { await finish(bot); }
    };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: {} }, desktop)).status).toBe(200);
    const noAccess = await told();
    expect(noAccess).toContain(NO_ACCESS);
    expect(noAccess).not.toContain(OFF);
    expect((await api("PATCH", "/api/config", { features: { phoneTools: false } }, desktop)).status).toBe(200);
    try {
      const off = await told();
      expect(off).toContain(OFF);
      expect(off).not.toContain(NO_ACCESS);
    } finally { await api("PATCH", "/api/config", { features: { phoneTools: true } }, desktop); }
  }, 180000);
});
