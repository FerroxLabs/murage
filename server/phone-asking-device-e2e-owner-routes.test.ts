// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-askphone: a turn the owner starts from a phone knows which phone asked. Its phone tools run on that phone, never on another
// paired one, and its context says "my phone" is that phone. A turn started at the desktop keeps today's choice. Real server, two phones
// registered through PUT /api/phones/self, owner lines through POST /api/bots/:id/messages (with the door's send-device header, as the
// companion door forwards a phone's chat send) and POST /api/phones/self/ask; the phone tool call reaches /api/internal/device/call.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { registerAskingDeviceFixture, PHONE_A, PHONE_B, ASKING_LINE, desktop, askDir, api, phoneDoor, jobsOn, idle, arm, release, turns, messages, createBot, noLimits, heldBy, sendLine, unnamedDoor, callLandsOn, answerDoor, TWO, typedParts, nextSendNumber } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("a turn started from a phone uses the asking phone (q1026-askphone)", () => {
  registerAskingDeviceFixture();
  type Row = { site: string; instance?: string; noLimits?: false; expected: string[]; run: (bot: { id: string; threadId: string }) => Promise<string[]> };
  const steered = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    expect(await sendLine(bot, "and the other one too", headers)).toBe(202);
    // setup: the second line joined the running turn as a steer (the engine took it), not a queued line of its own
    await expect.poll(async () => (await messages(bot.threadId)).find((m) => m.text === "and the other one too")?.steered === true, { timeout: 30000 }).toBe(true);
    return callLandsOn(bot, env);
  };
  const edited = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    expect(await sendLine(bot, "first words, at the desktop", desktop)).toBe(202);
    await idle(bot.id);
    const source = (await messages(bot.threadId)).find((m) => m.role === "user" && m.text === "first words, at the desktop");
    const env = await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/messages/${source.id}/edit`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `askphone-edit-${nextSendNumber()}-padding` }, headers).then((r) => r.status));
    return callLandsOn(bot, env);
  };
  const failedOver = async (bot: { id: string; threadId: string }) => {
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    arm("limit");
    const env = await heldBy(bot, async () => {
      const status = await sendLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
      // setup: the line's own turn met the limit and the backup's resend is the turn now held
      await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(2);
      return status;
    });
    return callLandsOn(bot, env);
  };
  /** The sign-in engine has no hold: the resumed turn's asker is read from what it was offered (the asking-phone line is written exactly
   *  when askingPhoneOf names a phone, index.ts askingPhone, the same answer the phone call routes by, phones/rpc.ts askingDevice). */
  const resumed = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    arm("signed-out");
    expect(await sendLine(bot, "check my phone's calendar", headers)).toBe(202);
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    rmSync(join(askDir(), "signed-out"), { force: true });
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    // setup: the stopped line ran again on its own
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(2);
    await idle(bot.id);
    const turn = turns(bot.threadId)[1];
    if (turn.phoneJobs === undefined) return [];
    return String(turn.preparedFrame).includes(ASKING_LINE) ? [PHONE_A] : [PHONE_B];
  };
  /** S7 a turn no owner line starts (Opus self-review HIGH on 4a076f7212): phone A's turn asks for a key with its own agents tool (POST
   *  /api/internal/request-credential), and the owner's Dismiss on that card resumes the task in a card continuation anchored to the card
   *  (index.ts secret resume -> startTurn cardContinuation + continuationCardId: no owner line, no send row). That turn has no known asker,
   *  so its phone call reaches neither phone. (A continuation with no card, as an asker wake, never gets phone tools: phoneAncestry.) */
  const resumedAfterCard = async (bot: { id: string; threadId: string }) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar, with the key", phoneDoor(PHONE_A)));
    // setup: the asking turn is phone A's (its phone tools are on)
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const first = turns(bot.threadId).at(-1).turnId;
    release();
    await idle(bot.id);
    const resumed = await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/secret-cards/${asked.body.messageId}/dismiss`, { threadId: bot.threadId }).then((r) => r.status));
    // setup: the held turn is the card's continuation, not the asking turn
    expect(turns(bot.threadId).at(-1).turnId).not.toBe(first);
    expect(String(turns(bot.threadId).at(-1).text)).toContain("declined");
    return callLandsOn(bot, resumed);
  };
  /** S8 a question-card answer (POST /api/threads/:id/respond -> answerAsSendReply, index.ts): the answer is sent as the owner's next line
   *  and starts the turn, so the device the door names on it is the turn's asker (MAIN-RULING :43256: the door names the device on every
   *  owner route that can start a turn). The question is asked in a desktop turn, so only the answer can name phone A. */
  const answeredBy = async (bot: { id: string; threadId: string }, headers: Record<string, string>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: [{ question: "Which day?", options: [{ label: "Monday" }, { label: "Tuesday" }] }] }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    const card = (await messages(bot.threadId)).find((m) => m.id === asked.body.messageId).card;
    // the answer as a client sends it: the handles the displayed card carries
    const question = card.questions[0];
    const reply = { requestHandle: card.requestHandle, action: "answer", answers: [{ questionHandle: question.questionHandle, optionHandles: [question.options[0].handle] }] };
    const env = await heldBy(bot, async () => {
      const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, reply, headers);
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      return answered.status;
    });
    // setup: the held turn is the answer's
    expect(String(turns(bot.threadId).at(-1).text)).toContain("Monday");
    return callLandsOn(bot, env);
  };
  /** ARBITER :43370 (1): an answer to the running turn's own engine question (request.opened, requestType question) joins that turn as the
   *  owner's words: through the card (POST /api/threads/:id/respond, deliverAnswer) or typed as a line (POST /api/bots/:id/messages,
   *  routeDecisionQuestion). The turn keeps its asker only for a desktop answer or one from its own asker; else no phone tool runs. */
  const liveAnswered = async (bot: { id: string; threadId: string }, start: Record<string, string>, by: "card" | "typed", headers: Record<string, string>) => {
    rmSync(join(askDir(), "answers.jsonl"), { force: true });
    writeFileSync(join(askDir(), "question.json"), JSON.stringify({ questions: [{ id: "q1", question: "Which day?", options: [{ label: "Monday" }, { label: "Tuesday" }], multiSelect: false, allowOther: false }] }));
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar", start));
    // setup: the turn asked its own question and holds phone tools for its asker
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    let card: any;
    await expect.poll(async () => { const all = await messages(bot.threadId); card = all.find((m) => m.kind === "options" && m.card?.requestHandle && m.card.questions?.[0]?.question === "Which day?")?.card; return Boolean(card); }, { timeout: 30000 }).toBe(true);
    if (by === "card") {
      const question = card.questions[0];
      const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "answer", answers: [{ questionHandle: question.questionHandle, optionHandles: [question.options[0].handle] }] }, headers);
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    } else {
      expect([200, 202]).toContain(await sendLine(bot, "Monday", headers));
    }
    // setup: the running turn's engine took the answer (it did not start a turn of its own)
    await expect.poll(() => existsSync(join(askDir(), "answers.jsonl")) && readFileSync(join(askDir(), "answers.jsonl"), "utf8").includes("Monday"), { timeout: 30000 }).toBe(true);
    return callLandsOn(bot, env);
  };
  /** The running turn's own engine question (request.opened), answered in typed parts. */
  const liveParts = async (bot: { id: string; threadId: string }, start: Record<string, string>, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "answers.jsonl"), { force: true });
    writeFileSync(join(askDir(), "question.json"), JSON.stringify({ questions: TWO }));
    const env = await heldBy(bot, () => sendLine(bot, "check my phone's calendar", start));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.kind === "options" && m.card?.requestHandle && m.card.questions?.[0]?.question === "Which day?"), { timeout: 30000 }).toBe(true);
    expect([200, 202]).toContain(await typedParts(bot, parts));
    // setup: the running turn's engine took the whole answer
    await expect.poll(() => existsSync(join(askDir(), "answers.jsonl")) && readFileSync(join(askDir(), "answers.jsonl"), "utf8").includes("Morning"), { timeout: 30000 }).toBe(true);
    return callLandsOn(bot, env);
  };
  /** A bot's own two-question card (answer sent as the owner's line): the completed answer starts the turn. */
  const askedParts = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    const env = await heldBy(bot, () => typedParts(bot, parts));
    // setup: the held turn is the answer's
    expect(String(turns(bot.threadId).at(-1).text)).toContain("Morning");
    return callLandsOn(bot, env);
  };
  /** Astra r11 High: the same card answered in parts, and the answer's line meets the limit: the backup's resend (a copy of the line,
   *  index.ts resendFailover) names no asker either, never the desktop by the copy's origin. */
  const askedPartsFailedOver = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    arm("limit");
    const before = turns(bot.threadId).length;
    const env = await heldBy(bot, async () => {
      const status = await typedParts(bot, parts);
      // setup: the answer's own turn met the limit and the backup's resend is the turn now held
      await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(before + 2);
      return status;
    });
    expect(String(turns(bot.threadId).at(-1).text)).toContain("Morning");
    return callLandsOn(bot, env);
  };
  /** Astra r11 High, the sign-in resume copy: the card is asked on the tools engine, the bot then runs on the engine that stops for a
   *  sign-in, so the answer's line stops and is resumed (index.ts resumeStoppedSend). The resumed turn is read as the resumed row is. */
  const askedPartsResumed = async (bot: { id: string; threadId: string }, parts: Array<Record<string, string>>) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await heldBy(bot, () => sendLine(bot, "ask me which day first", desktop));
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    release();
    await idle(bot.id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "signin", model: "late-1" } })).status).toBe(200);
    arm("signed-out");
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, parts));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    rmSync(join(askDir(), "signed-out"), { force: true });
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    // setup: the stopped answer line ran again on its own
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(before + 2);
    await idle(bot.id);
    const turn = turns(bot.threadId).at(-1);
    expect(String(turn.text ?? turn.prompt ?? JSON.stringify(turn))).toContain("Morning");
    if (turn.phoneJobs === undefined) return [];
    return String(turn.preparedFrame).includes(ASKING_LINE) ? [PHONE_A] : [PHONE_B];
  };
  const ROWS: Row[] = [
    { site: "S1 send, phone A names itself", expected: [PHONE_A], run: async (bot) => callLandsOn(bot, await heldBy(bot, () => sendLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)))) },
    { site: "S1 send, the door names no device", expected: [], run: async (bot) => callLandsOn(bot, await heldBy(bot, () => sendLine(bot, "check my phone's calendar", unnamedDoor))) },
    { site: "S2 edit, phone A names itself", expected: [PHONE_A], run: (bot) => edited(bot, phoneDoor(PHONE_A)) },
    { site: "S2 edit, the door names no device", expected: [], run: (bot) => edited(bot, unnamedDoor) },
    { site: "S4 sign-in resume of a phone A line", instance: "signin", expected: [PHONE_A], run: (bot) => resumed(bot, phoneDoor(PHONE_A)) },
    { site: "S4 sign-in resume of a line the door named no device for", instance: "signin", expected: [], run: (bot) => resumed(bot, unnamedDoor) },
    { site: "S5 limit failover of a phone A line", expected: [PHONE_A], run: (bot) => failedOver(bot) },
    { site: "S6 steer: phone B's line joins phone A's turn", instance: "steer", noLimits: false, expected: [], run: (bot) => steered(bot, phoneDoor(PHONE_B)) },
    { site: "S6 steer: a line naming no device joins phone A's turn", instance: "steer", noLimits: false, expected: [], run: (bot) => steered(bot, unnamedDoor) },
    // guard (:43265 "the same device as the turn's asker"): a desktop line is another sender context and queues, it never steers here
    { site: "S8 question-card answer from phone A", expected: [PHONE_A], run: (bot) => answeredBy(bot, answerDoor(PHONE_A)) },
    { site: "S8 question-card answer, the door names no device", expected: [], run: (bot) => answeredBy(bot, unnamedDoor) },
    { site: "S7 card continuation: the owner dismisses the key card phone A's turn asked for (no owner line starts the turn)", expected: [], run: (bot) => resumedAfterCard(bot) },
    { site: "S6 steer: phone A's own second line joins its turn (guard: the asker stays phone A)", instance: "steer", noLimits: false, expected: [PHONE_A], run: (bot) => steered(bot, phoneDoor(PHONE_A)) },
    { site: "R1 live question in a desktop turn, phone A answers on the card", expected: [], run: (bot) => liveAnswered(bot, desktop, "card", answerDoor(PHONE_A)) },
    { site: "R2 live question in phone B's turn, phone A answers on the card", expected: [], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_B), "card", answerDoor(PHONE_A)) },
    { site: "R3 live question in a desktop turn, phone A types the answer", expected: [], run: (bot) => liveAnswered(bot, desktop, "typed", phoneDoor(PHONE_A)) },
    { site: "R3 live question in phone B's turn, the door names no device on the typed answer", expected: [], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_B), "typed", unnamedDoor) },
    // guards (:43265 "a desktop line or the same device as the turn's asker" keeps the asker)
    { site: "G1 live question in phone A's turn, answered at the desktop (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_A), "card", desktop) },
    { site: "G2 live question in phone A's turn, phone A answers on the card (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_A), "card", answerDoor(PHONE_A)) },
    { site: "G3 live question in phone A's turn, phone A types the answer (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveAnswered(bot, phoneDoor(PHONE_A), "typed", phoneDoor(PHONE_A)) },
    { site: "R5 two-question card answered as a line, part 1 typed on phone B, part 2 on phone A", expected: [], run: (bot) => askedParts(bot, [phoneDoor(PHONE_B), phoneDoor(PHONE_A)]) },
    { site: "R5b two-question card answered as a line, part 1 typed on phone B, part 2 at the desktop", expected: [], run: (bot) => askedParts(bot, [phoneDoor(PHONE_B), desktop]) },
    { site: "R5f two-question card answered as a line, part 1 on phone B, part 2 at the desktop, then a limit failover resends it", expected: [], run: (bot) => askedPartsFailedOver(bot, [phoneDoor(PHONE_B), desktop]) },
    { site: "R5s two-question card answered as a line, part 1 on phone B, part 2 at the desktop, then a sign-in resume runs it", expected: [], run: (bot) => askedPartsResumed(bot, [phoneDoor(PHONE_B), desktop]) },
    { site: "R6 two-question live question in phone A's turn, part 1 typed on phone B, part 2 on phone A", expected: [], run: (bot) => liveParts(bot, phoneDoor(PHONE_A), [phoneDoor(PHONE_B), phoneDoor(PHONE_A)]) },
    { site: "R7 two-question live question in phone A's turn, both parts typed on phone A (guard: the asker stays phone A)", expected: [PHONE_A], run: (bot) => liveParts(bot, phoneDoor(PHONE_A), [phoneDoor(PHONE_A), phoneDoor(PHONE_A)]) },
  ];
  it.each(ROWS)("$site: the phone call lands only on the asker, never on phone B", async (row) => {
    const bot = await createBot(row.site.slice(0, 40), true, row.instance);
    // a steer row runs at the bot's own level: a fresh idle send mints phone tools there, and the engine takes the steer (at No limits
    // the second line queues instead, so it would not be a steer)
    if (row.noLimits !== false) await noLimits(bot);
    expect(await row.run(bot)).toEqual(row.expected);
    await idle(bot.id).catch(() => undefined);
  }, 150000);
  // S3 group send: a room turn is never offered the paired phone's tools (phoneAuthorities.mint is only at index.ts 1:1 turn start and the
  // held Ask apply; the room runner mounts none), so a room line from phone A reaches neither phone. Green on base too: a guard row.
  it("S3 group send from phone A: the room turn gets no phone tool, and no job on either phone (guard)", async () => {
    const member = await createBot("Room member");
    await noLimits(member);
    const room = (await api("POST", "/api/groups", { name: "Askphone room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } })).body.group as { id: string; threadId: string };
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    const before = turns(room.threadId).length;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "check my phone's calendar", sendId: `askphone-room-${nextSendNumber()}-padding` }, phoneDoor(PHONE_A))).status).toBe(202);
    await expect.poll(() => turns(room.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    expect(turns(room.threadId).at(-1).phoneJobs).toBeUndefined();
    expect(await jobsOn(PHONE_A, member.id)).toEqual([]);
    expect(await jobsOn(PHONE_B, member.id)).toEqual([]);
  }, 120000);
});
