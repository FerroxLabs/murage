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
import { SEND_NOTICE_ENGLISH } from "../shared/send-notice.ts";

import { registerAskingDeviceFixture, PHONE_A, PHONE_B, fixture, desktop, askDir, api, jobsEnv, phoneDoor, jobsOn, idle, arm, release, turns, messages, createBot, noLimits, holdTurn, CAL, finish, restartClean, refusedSplitAnswer, nothingSent, copyTurn, resendableReceipt, pressReceipt, sendLine, callLandsOn, TWO, typedParts, quiet, agedRestart, questionRecords, nextSendNumber } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("a turn started from a phone uses the asking phone (q1026-askphone)", () => {
  registerAskingDeviceFixture();
  /** An ordinary line sent with `headers`, its turn finished. */
  const sentLine = async (bot: { id: string; threadId: string }, text: string, headers: Record<string, string>) => {
    quiet();
    expect(await sendLine(bot, text, headers)).toBe(202);
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === text).at(-1);
    expect(typeof line?.sendId, "setup: the line has its send id").toBe("string");
    return line;
  };
  /** The edit route as Regenerate posts it: the line's own words, unless `text` says otherwise. */
  const regenerate = (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, text: string = line.text, sendId = `askphone-regen-${Date.now()}-${nextSendNumber()}-padding`) =>
    api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { threadId: bot.threadId, text, sendId }, headers);
  /** setup: an accepted edit (Regenerate, or `text` changed) whose turn finished; the fork it made. */
  const forked = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, text?: string) => {
    quiet();
    const pressed = await regenerate(bot, line, headers, text);
    expect(pressed.status, `setup: the edit was accepted ${JSON.stringify(pressed.body)}`).toBe(202);
    await idle(bot.id);
    const fork = (await messages(bot.threadId)).find((m) => m.id === pressed.body.message?.id);
    expect(fork && fork.id !== line.id && (fork.parentId ?? null) === (line.parentId ?? null), "setup: a fork beside the line").toBe(true);
    return fork;
  };
  /** Regenerate with a fresh hold armed: an accepted one starts the turn, so a failed row still ends it and it never holds the next row. */
  const regenerateHeld = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, text?: string) => {
    quiet();
    arm("hold");
    onTestFailed(() => finish(bot));
    const rows = (await messages(bot.threadId)).length, before = turns(bot.threadId).length;
    return { pressed: await regenerate(bot, line, headers, text), rows, before };
  };
  /** The held turn the accepted Regenerate started: its phone-jobs env. */
  const regeneratedEnv = async (bot: { threadId: string }, before: number) => {
    await expect.poll(() => existsSync(join(askDir(), "live")) && turns(bot.threadId).length > before, { timeout: 30000 }).toBe(true);
    return existsSync(join(askDir(), "phone-jobs-env.json")) ? JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string> : null;
  };
  /** A refused Regenerate at the desktop: 409 with the send notice's words, no new row, no turn, no phone tool offered, nothing on phone B. */
  const regenerateRefused = async (bot: { id: string; threadId: string }, line: any) => {
    const { pressed, rows, before } = await regenerateHeld(bot, line, desktop);
    // the behaviour: refused, nothing forked, nothing run
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    expect(pressed.body.error).toBe(SEND_NOTICE_ENGLISH.refused);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await messages(bot.threadId)).length, "no new row").toBe(rows);
    expect(turns(bot.threadId).length, "nothing ran").toBe(before);
    expect(existsSync(join(askDir(), "phone-jobs-env.json")), "no phone tool offered").toBe(false);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    quiet();
  };
  /** An accepted Regenerate: 202, and the held turn's phone call lands on `on`. */
  const regenerateRuns = async (bot: { id: string; threadId: string }, line: any, headers: Record<string, string>, on: string, text?: string) => {
    const { pressed, before } = await regenerateHeld(bot, line, headers, text);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    expect(await callLandsOn(bot, await regeneratedEnv(bot, before))).toEqual([on]);
  };
  it("RGN-E1 Regenerate at the desktop of a line sent from phone A: refused, nothing sent, nothing on phone B", async () => {
    const bot = await createBot("RGN-E1 phone A line at the desktop");
    await noLimits(bot);
    await regenerateRefused(bot, await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)));
  }, 180000);
  it("RGN-E2 Regenerate at the desktop of a line sent from phone A, after a restart: refused, nothing sent, nothing on phone B", async () => {
    const bot = await createBot("RGN-E2 phone A line after a restart");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    await restartClean();
    await regenerateRefused(bot, line);
  }, 180000);
  it("RGN-E3 Regenerate at the desktop of an answer typed in parts (phone A, then the desktop): refused, nothing sent, nothing on phone B", async () => {
    const bot = await createBot("RGN-E3 mixed answer at the desktop");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
    release();
    await idle(bot.id);
    quiet();
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_A), desktop]));
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text).includes("Morning")).at(-1);
    expect(typeof line?.sendId, "setup: the answer's line has its send id").toBe("string");
    await regenerateRefused(bot, line);
  }, 180000);
  for (const restart of [false, true]) {
    it(`${restart ? "RGN-E6" : "RGN-E5"} Regenerate at the desktop of the fork phone A's own Regenerate made${restart ? ", after a restart" : ""}: refused, nothing sent, nothing on phone B`, async () => {
      const bot = await createBot(`${restart ? "RGN-E6" : "RGN-E5"} fork of a phone A line`);
      await noLimits(bot);
      const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
      const fork = await forked(bot, line, phoneDoor(PHONE_A));
      if (restart) await restartClean();
      await regenerateRefused(bot, fork);
    }, 180000);
  }
  it("RGN-G1 guard: Regenerate at the desktop of a desktop line runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G1 desktop line at the desktop");
    await noLimits(bot);
    await regenerateRuns(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop, PHONE_B);
  }, 180000);
  // MAIN-RULING :44190 control: an eligible edit (a desktop line's own words, at the desktop) on a busy thread keeps the normal busy answer,
  // forks nothing, and is never sent again by itself once the thread frees (edits get no automatic busy resend)
  it("RGN-GB guard: Regenerate at the desktop of a desktop line while the thread is busy: the normal busy answer, nothing forked or resent", async () => {
    const bot = await createBot("RGN-GB busy edit");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", desktop);
    await holdTurn(bot, "keep this thread busy", desktop);
    onTestFailed(() => finish(bot));
    const before = turns(bot.threadId).length;
    const pressed = await regenerate(bot, line, desktop);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.error).toBe("the bot is working: stop it before editing");
    release();
    await idle(bot.id);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === line.text).length, "nothing forked").toBe(1);
    expect(turns(bot.threadId).length, "nothing resent").toBe(before);
    quiet();
  }, 180000);
  // Opus r6 review: an ordinary owner send made with noSteer (Help Ask, src/components/help/HelpAsk.tsx) is stored isolated, as a resume or
  // failover copy is, but is no copy: its Regenerate at the desktop runs as any desktop line's does
  it("RGN-GN guard: Regenerate at the desktop of a desktop line sent with noSteer (as Help Ask sends): runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-GN noSteer desktop line");
    await noLimits(bot);
    quiet();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `askphone-${Date.now()}-${nextSendNumber()}-padding`, noSteer: true }, desktop)).status).toBe(202);
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && m.text === "check my phone's calendar").at(-1);
    expect(typeof line?.sendId, "setup: the line has its send id").toBe("string");
    await regenerateRuns(bot, line, desktop, PHONE_B);
  }, 180000);
  it("RGN-G2 guard: Regenerate from phone A of a line sent from phone A, same run, runs on phone A", async () => {
    const bot = await createBot("RGN-G2 phone A line from phone A");
    await noLimits(bot);
    await regenerateRuns(bot, await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)), phoneDoor(PHONE_A), PHONE_A);
  }, 180000);
  it("RGN-G3 guard: a CHANGED edit at the desktop of a line sent from phone A runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G3 changed words at the desktop");
    await noLimits(bot);
    await regenerateRuns(bot, await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A)), desktop, PHONE_B, "check my phone's calendar for today");
  }, 180000);
  it("RGN-G4 guard: a retry of an accepted Regenerate (same sendId), after a restart, answers that edit and runs nothing new", async () => {
    const bot = await createBot("RGN-G4 retry of an accepted edit");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    const sendId = `askphone-regen-retry-${Date.now()}-${nextSendNumber()}-padding`;
    const first = await regenerate(bot, line, phoneDoor(PHONE_A), line.text, sendId);
    expect(first.status, "setup: the edit was accepted").toBe(202);
    await idle(bot.id);
    // phone A is no longer known to this run, so a fresh Regenerate from it would be refused; its retry is not a fresh one
    await restartClean();
    const before = turns(bot.threadId).length;
    const again = await regenerate(bot, line, phoneDoor(PHONE_A), line.text, sendId);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(again.body.message?.id).toBe(first.body.message?.id);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(turns(bot.threadId).length, "nothing ran again").toBe(before);
  }, 180000);
  for (const restart of [false, true]) {
    it(`${restart ? "RGN-G7" : "RGN-G5"} guard: Regenerate twice at the desktop of a desktop line${restart ? ", a restart between" : ""}: the second runs on the registry's pick (phone B)`, async () => {
      const bot = await createBot(`${restart ? "RGN-G7" : "RGN-G5"} desktop line twice`);
      await noLimits(bot);
      const fork = await forked(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop);
      if (restart) await restartClean();
      await regenerateRuns(bot, fork, desktop, PHONE_B);
    }, 180000);
  }
  it("RGN-G6 guard: a changed edit at the desktop of a desktop line, then Regenerate of that fork at the desktop: runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G6 edit then Regenerate");
    await noLimits(bot);
    const fork = await forked(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop, "check my phone's calendar for today");
    await regenerateRuns(bot, fork, desktop, PHONE_B);
  }, 180000);
  const sendRows = (bot: { threadId: string }, line: any) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { return Number((db.prepare("SELECT count(*) AS n FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, line.sendId) as { n: number }).n); }
    finally { db.close(); }
  };
  /** setup: the bot's two-question card answered in parts, phone A then the desktop; the answer's line (a desktop line naming no asker). */
  const mixedAnswer = async (bot: { id: string; threadId: string }) => {
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
    release();
    await idle(bot.id);
    quiet();
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_A), desktop]));
    await idle(bot.id);
    const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text).includes("Morning")).at(-1);
    expect(typeof line?.sendId, "setup: the answer's line has its send id").toBe("string");
    expect(questionRecords(bot), "setup: its question record").toBeGreaterThan(0);
    return line;
  };
  it("RGN-E7 Regenerate at the desktop of an answer typed in parts (phone A, then the desktop), its question record and send row pruned: refused, nothing on phone B", async () => {
    const bot = await createBot("RGN-E7 mixed answer past the retention");
    await noLimits(bot);
    const line = await mixedAnswer(bot);
    await agedRestart(bot, line, 31, "aged");
    await expect.poll(() => questionRecords(bot) + sendRows(bot, line), { timeout: 20000, message: "setup: record and row pruned" }).toBe(0);
    await regenerateRefused(bot, line);
  }, 240000);
  it("RGN-E8 Regenerate at the desktop of an answer typed in parts (phone A, then the desktop), its question record pruned and its send row kept, after a restart: refused, nothing on phone B", async () => {
    const bot = await createBot("RGN-E8 mixed answer, row outlives record");
    await noLimits(bot);
    const line = await mixedAnswer(bot);
    await agedRestart(bot, line, 31, "kept");
    await expect.poll(() => questionRecords(bot), { timeout: 20000, message: "setup: the record is pruned" }).toBe(0);
    expect(sendRows(bot, line), "setup: the row is kept").toBe(1);
    await regenerateRefused(bot, line);
  }, 240000);
  // Astra r6 pass 2 High: a split typed answer's refused chip outlives its question record (pruned 30 days after it settled; a refused send
  // row, or one touched since, is not), so 31 days on, after a restart, its Send again at the desktop must still be refused, on its chip and its receipt
  // (ARBITER :44149 (c) at the Send again doors). Guard G-sxo: a plain desktop line's chip 28 days on keeps its Send again and phone tools.
  for (const door of ["chip", "receipt"] as const) {
    it(`R5sxo${door === "receipt" ? "r" : ""} Send again at the desktop on the ${door} of a split typed answer (phone B, then the desktop), its question record pruned 31 days on, after a restart: refused, nothing sent`, async () => {
      const bot = await createBot(`R5sxo ${door} of a split answer past the retention`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses");
      await resendableReceipt(bot, line);
      await agedRestart(bot, line, 31, "created");
      await expect.poll(() => questionRecords(bot), { timeout: 20000, message: "setup: the record is pruned" }).toBe(0);
      expect(sendRows(bot, line), "setup: the row is kept").toBe(1);
      arm("hold");
      onTestFailed(() => finish(bot));
      const pressed = door === "chip"
        ? await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Morning", sendId: line.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}` }, desktop)
        : await pressReceipt(bot, line);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, `${JSON.stringify(pressed.body)} line=${JSON.stringify(line.text)}`).toBe(409);
      expect(pressed.body.code).toBe(door === "chip" ? "resend_unavailable" : "stale_action");
      await nothingSent(bot, before);
    }, 240000);
  }
  it("G-sxo guard: Send again at the desktop on the chip of a plain desktop line 28 days on, after a restart: taken, phone tools kept", async () => {
    const bot = await createBot("G-sxo chip of a 28-day desktop line");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
    await resendableReceipt(bot, line);
    await agedRestart(bot, line, 28, "created");
    expect(sendRows(bot, line), "setup: the row is kept").toBe(1);
    arm("hold");
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}` }, desktop);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps the registry's pick and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 240000);
  // ARBITER r5 clause (d): a desktop fork an older build made of a phone-A line (same words, same parent, no send row) is refused by its
  // sibling, the phone-A line it forked from. The fork's origin is set to the desktop while the server is down, as that build stored it.
  it("RGN-E10 Regenerate at the desktop of a desktop fork an older build made of a phone A line, after a restart: refused by its sibling, nothing on phone B", async () => {
    const bot = await createBot("RGN-E10 older desktop fork");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    const fork = await forked(bot, line, phoneDoor(PHONE_A));
    quiet();
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(Number(db.prepare("UPDATE messages SET json=json_set(json,'$.origin','desktop') WHERE thread_id=? AND id=?").run(bot.threadId, fork.id).changes), "setup: a desktop fork").toBe(1); }
    finally { db.close(); }
    await restartClean();
    expect((await messages(bot.threadId)).find((m) => m.id === fork.id)?.origin, "setup: the fork reads as a desktop line").toBe("desktop");
    await regenerateRefused(bot, fork);
  }, 240000);
  // Astra r24 (clause (d)): the phone-A line the older desktop fork was made from sits behind more than 1,000 newer rows (store.ts
  // RECENT_SEND_ROWS): its sibling is still found. The newer rows are written while the server is down, as a long chat would hold them.
  it("RGN-E11 Regenerate at the desktop of an older build's desktop fork of a phone A line 1,200 rows back, after a restart: refused by its sibling", async () => {
    const bot = await createBot("RGN-E11 older desktop fork, long chat");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    const fork = await forked(bot, line, phoneDoor(PHONE_A));
    quiet();
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      expect(Number(db.prepare("UPDATE messages SET json=json_set(json,'$.origin','desktop') WHERE thread_id=? AND id=?").run(bot.threadId, fork.id).changes), "setup: a desktop fork").toBe(1);
      // the fork moves to the newest end, behind 1,200 newer bot rows of another branch
      const cols = (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name).filter((c) => c !== "rowid");
      const pick = (c: string, i: number) => c === "id" ? `'filler-${i}-' || id` : c === "role" ? "'bot'" : c === "text" ? "'filler'" : c === "json"
        ? `json_set(json,'$.id','filler-${i}-' || id,'$.role','bot','$.text','filler','$.parentId','filler-parent','$.origin',NULL,'$.sendId',NULL)` : c === "seq" ? `seq + ${i}` : c;
      for (let i = 1; i <= 1200; i++) db.prepare(`INSERT INTO messages (${cols.join(",")}) SELECT ${cols.map((c) => pick(c, i)).join(",")} FROM messages WHERE thread_id=? AND id=?`).run(bot.threadId, line.id);
    } finally { db.close(); }
    await restartClean();
    await regenerateRefused(bot, fork);
  }, 240000);
  it("RGN-G8 guard: Regenerate at the desktop of a desktop fork a day old (no send row), after a restart: runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G8 day-old desktop fork");
    await noLimits(bot);
    const fork = await forked(bot, await sentLine(bot, "check my phone's calendar", desktop), desktop);
    await agedRestart(bot, fork, 1.25, "none");
    await regenerateRuns(bot, fork, desktop, PHONE_B);
  }, 240000);
  it("RGN-G9 guard: Regenerate at the desktop of a desktop line 28 days old whose send row the 5,000-row cap took, after a restart: runs on the registry's pick (phone B)", async () => {
    const bot = await createBot("RGN-G9 28-day desktop line");
    await noLimits(bot);
    const line = await sentLine(bot, "check my phone's calendar", desktop);
    await agedRestart(bot, line, 28, "gone");
    await regenerateRuns(bot, line, desktop, PHONE_B);
  }, 240000);

  // Last: phone A's switch-off bars it for the rest of the file. A turn started from phone A, which switches phone tools off mid-turn:
  // the turn's phone call is refused, never run on phone B.
  it("phone A switches phone tools off during its turn: the turn's phone call is refused, not run on phone B", async () => {
    const bot = await createBot("A switched off");
    const { env } = await holdTurn(bot, "check my phone's calendar", phoneDoor(PHONE_A));
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    expect((await api("DELETE", "/api/phones/self", undefined, jobsEnv(PHONE_A))).status).toBe(200);
    let answered: any;
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` }).then((r) => { answered = r; });
    try {
      // whichever comes first: the call's answer, or a job offered to phone B
      await expect.poll(async () => answered !== undefined || (await jobsOn(PHONE_B, bot.id)).length > 0, { timeout: 30000 }).toBe(true);
      expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
      expect(answered.body.ok).toBe(false);
    } finally { await finish(bot, call); }
  }, 120000);
});
