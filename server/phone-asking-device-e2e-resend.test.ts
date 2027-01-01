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

import { registerAskingDeviceFixture, PHONE_A, PHONE_B, fixture, desktop, askDir, api, phoneDoor, jobsOn, idle, arm, turns, messages, createBot, noLimits, holdTurn, finish, askTwoHeld, restartClean, restartAndRead, refusedSplitAnswer, nothingSent, copyTurn, resendableReceipt, pressReceipt, unnamedDoor, callLandsOn, answerDoor, typedParts, nextSendNumber, setDesktopSecret } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("a turn started from a phone uses the asking phone (q1026-askphone)", () => {
  registerAskingDeviceFixture();
  /** Send again on the line's resend note (POST messages resendNote), pressed with `headers`. */
  const pressNote = (bot: { id: string; threadId: string }, note: any, headers: Record<string, string> = desktop) =>
    api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, sendId: `askphone-again-${Date.now()}-${nextSendNumber()}-padding`, resendNote: note.id }, headers);
  for (const restart of [false, true]) {
    it(`${restart ? "R5sar" : "R5sa"} Send again at the desktop on the resend note of a split typed answer (phone B, then the desktop)${restart ? " after a restart" : ""}: refused, nothing sent`, async () => {
      const bot = await createBot(`${restart ? "R5sar" : "R5sa"} send again of a split answer`);
      await noLimits(bot);
      const { note, before } = await refusedSplitAnswer(bot, "afterfence");
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressNote(bot, note);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      expect(pressed.body.code).toBe("resend_unavailable");
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 R5sm: the source line's send row is gone (pruned; test-only delete), the note still finds the line: refused, fails closed
  it("R5sm Send again at the desktop on the resend note of a split typed answer whose send row is gone: refused, nothing sent", async () => {
    const bot = await createBot("R5sm pruned source row");
    await noLimits(bot);
    const { note, line, before } = await refusedSplitAnswer(bot, "afterfence");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(db.prepare("DELETE FROM owner_sends WHERE send_id=?").run(line.sendId).changes, "setup: the source row is pruned").toBe(1); }
    finally { db.close(); }
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note);
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    await nothingSent(bot, before);
  }, 180000);
  // MAIN-RULING :43721 (i) / :43724: a line sent from phone A is sent again from its note only by phone A, in this run
  it("R5sd Send again at the desktop on the resend note of a line sent from phone A: refused, nothing sent", async () => {
    const bot = await createBot("R5sd phone line note at the desktop");
    await noLimits(bot);
    const { note, before } = await refusedSplitAnswer(bot, "afterfence", phoneDoor(PHONE_A));
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note);
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    await nothingSent(bot, before);
  }, 180000);
  // MAIN-RULING :43724: an ordinary phone-A line whose send row is gone (pruned; test-only delete) is read as not a desktop line from the
  // line itself, live and after a restart: refused at the desktop, nothing sent
  for (const restart of [false, true]) {
    it(`${restart ? "R5spr" : "R5sp"} Send again at the desktop on the resend note of a phone-A line whose send row is gone${restart ? ", after a restart" : ""}: refused, nothing sent`, async () => {
      const bot = await createBot(`${restart ? "R5spr" : "R5sp"} pruned phone line`);
      await noLimits(bot);
      const { note, line, before } = await refusedSplitAnswer(bot, "afterfence", phoneDoor(PHONE_A));
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { expect(db.prepare("DELETE FROM owner_sends WHERE send_id=?").run(line.sendId).changes, "setup: the source row is pruned").toBe(1); }
      finally { db.close(); }
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressNote(bot, note);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 R5sev and MAIN-RULING :43724 R5se: the device (or unknown mark) a line's send row kept is forgotten after 1,000 later
  // tracked sends (ask-turn-device.ts MAX_TURNS; here the test-only 'evict-sends' hook forgets it), while the row and its note stay: a desktop
  // Send again on the note is still refused, nothing sent (a split answer by its question record; a phone-A line by its unknown device)
  for (const plain of [false, true]) {
    it(`${plain ? "R5se" : "R5sev"} Send again at the desktop on the resend note of ${plain ? "a phone-A line" : "a split typed answer (phone B, then the desktop)"} whose kept device was forgotten: refused, nothing sent`, async () => {
      const bot = await createBot(`${plain ? "R5se" : "R5sev"} forgotten device`);
      await noLimits(bot);
      const { note, line, before } = await refusedSplitAnswer(bot, "afterfence", plain ? phoneDoor(PHONE_A) : undefined);
      arm("evict-sends");
      try {
        // a failed row still ends the copy's held turn, so it never holds the next row
        onTestFailed(() => finish(bot));
        const row = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
        try { expect(row.prepare("SELECT origin FROM owner_sends WHERE send_id=?").get(line.sendId), "setup: the source row is kept").toBeTruthy(); }
        finally { row.close(); }
        const pressed = await pressNote(bot, note);
        // the behaviour: refused before acceptance, nothing sent
        expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
        expect(pressed.body.code).toBe("resend_unavailable");
        await nothingSent(bot, before);
      } finally { rmSync(join(askDir(), "evict-sends"), { force: true }); }
    }, 180000);
  }
  it("G-sd guard: Send again from phone A on the resend note of a line sent from phone A keeps phone tools", async () => {
    const bot = await createBot("G-sd phone line note from the same phone");
    await noLimits(bot);
    const { note, before } = await refusedSplitAnswer(bot, "afterfence", phoneDoor(PHONE_A));
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note, phoneDoor(PHONE_A));
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps phone A as its asker and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);
  for (const restart of [false, true]) {
    it(`${restart ? "R5sxr" : "R5sx"} Send again at the desktop on the receipt of a split typed answer (phone B, then the desktop)${restart ? " after a restart" : ""}: refused, nothing sent`, async () => {
      const bot = await createBot(`${restart ? "R5sxr" : "R5sx"} receipt send again of a split answer`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses");
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressReceipt(bot, line);
      // the behaviour: refused before acceptance, nothing queued
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      expect(pressed.body.code).toBe("stale_action");
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 (4): the receipt's Send again stores who pressed it: a press that is not from this desktop (here phone A through the
  // door) makes the replacement of a plain desktop line a companion line naming no device, never the registry's pick (phone B), live and
  // after a restart (the origin is stored on the row, nothing kept in memory).
  for (const restart of [false, true]) {
    it(`${restart ? "R5syr" : "R5sy"} Send again from phone A on the receipt of a plain desktop line${restart ? " after a restart" : ""}: its turn gets no phone tools`, async () => {
      const bot = await createBot(`${restart ? "R5syr" : "R5sy"} receipt send again from a phone`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
      if (restart) { await restartClean(); arm("hold"); }
      // a failed row still ends the copy's held turn, so it never holds the next row
      onTestFailed(() => finish(bot));
      const pressed = await pressReceipt(bot, line, phoneDoor(PHONE_A));
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      const ran = await copyTurn(bot, before);
      // the behaviour: the copy's turn is offered no phone tool, so nothing can run on phone B
      expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
      expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
      await finish(bot);
    }, 180000);
  }
  // ARBITER :43716 (4) R5syr, the restart between the press and the start: phone A presses Send again on a plain desktop line's receipt while
  // the thread is busy, so the replacement waits; the server restarts before it starts. Recovery holds the waiting copy as the owner's chip and it
  // never starts by itself. When that start's recovery fails (test-only 'throw-recover'), it is made for this chat before the chat starts anything
  // (1.0.27, SendStore.recoverLater), with the same end: no turn, nothing reaches phone B.
  {
    it("R5syqt Send again from phone A on the receipt of a plain desktop line, waiting across a restart whose send recovery fails: it is held for the owner, no turn runs and nothing reaches a phone", async () => {
      const bot = await createBot("R5syqt receipt copy waits across a restart");
      await noLimits(bot);
      const { line } = await refusedSplitAnswer(bot, "refuses", desktop);
      onTestFailed(() => finish(bot));
      await holdTurn(bot, "keep this thread busy", desktop);
      const pressed = await pressReceipt(bot, line, phoneDoor(PHONE_A));
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { expect((db.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(pressed.body.replacementSendId) as any)?.status, "setup: the replacement waits").toBe("queued"); }
      finally { db.close(); }
      const before = turns(bot.threadId).length;
      for (const name of ["hold", "live", "release", "limit", "signed-out", "hold-copy", "park-copy", "copy-held"]) rmSync(join(askDir(), name), { force: true });
      arm("throw-recover");
      arm("hold");
      try { await fixture.restart(); } finally { rmSync(join(askDir(), "throw-recover"), { force: true }); }
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      setDesktopSecret(proof.secret);
      const copy = () => { const after = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 }); try { return (after.prepare("SELECT status FROM owner_sends WHERE send_id=?").get(pressed.body.replacementSendId) as any)?.status; } finally { after.close(); } };
      // the behaviour: the copy is a chip of the owner's, and neither a turn nor a phone job came of it
      await expect.poll(copy, { timeout: 30000 }).toBe("refused");
      await nothingSent(bot, before);
      expect(await jobsOn(PHONE_A, bot.id)).toEqual([]);
      expect(copy(), "it stays held").toBe("refused");
    }, 240000);
  }
  // Astra (rv-29652f6a05, High): the legacy chip's Send again (POST messages resend + actionId, send-store.ts accept) copies its row with the
  // row's origin. Pressed on a plain desktop line by a paired session that names no device (companion), the copy stores the press's own
  // origin, so its turn never reads as a desktop line (the registry's pick, phone B); the same holds after a restart, as it is stored on the row.
  it("R5sc Send again from a paired session that names no device, on the chip of a plain desktop line: its turn gets no phone tools", async () => {
    const bot = await createBot("R5sc legacy chip from an unnamed paired session");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
    await resendableReceipt(bot, line);
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}` }, unnamedDoor);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn is offered no phone tool, so nothing can run on phone B
    expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await finish(bot);
  }, 180000);
  // MAIN-RULING :43724 :43856 (Astra rv-7f9889930f High), the legacy chip door (POST messages resend + actionId): a line sent from phone A is
  // sent again from its chip only by phone A; pressed on phone B, or by a paired session that names no device (fail closed), it is refused
  // before acceptance and nothing is sent, so phone A's words never run with phone B as the asker
  for (const presser of ["B", "unnamed"] as const) {
    it(`${presser === "B" ? "R5sxd" : "R5sxu"} Send again ${presser === "B" ? "from phone B" : "from a paired session that names no device"} on the chip of a line sent from phone A: refused, nothing sent`, async () => {
      const bot = await createBot(`${presser === "B" ? "R5sxd" : "R5sxu"} chip of a phone-A line`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses", phoneDoor(PHONE_A));
      await resendableReceipt(bot, line);
      onTestFailed(() => finish(bot));
      const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}` }, presser === "B" ? phoneDoor(PHONE_B) : unnamedDoor);
      // the behaviour: refused before acceptance, nothing sent
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
      expect(pressed.body.code).toBe("resend_unavailable");
      await nothingSent(bot, before);
    }, 180000);
  }
  // ARBITER :43716 (3), the legacy chip door on a split typed answer (phone B, then the desktop): the desktop's chip presents what its own
  // outbox holds, the part it typed ("Morning") and that part's send id. Refused before acceptance (409), nothing sent, never phone B's tools.
  it("R5sxc Send again at the desktop on the chip of a split typed answer (phone B, then the desktop): refused, nothing sent", async () => {
    const bot = await createBot("R5sxc chip of a split answer");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses");
    await resendableReceipt(bot, line);
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Morning", sendId: line.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}` }, desktop);
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, `${JSON.stringify(pressed.body)} line=${JSON.stringify(line.text)}`).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    await nothingSent(bot, before);
  }, 180000);
  // MAIN-RULING :43856 guard, the owner path kept: phone A's Send again on the chip of its own line is accepted and its turn keeps phone A
  // as the asker (its phone tools, the job offered to phone A, never phone B)
  it("G-sxa guard: Send again from phone A on the chip of a line sent from phone A keeps phone A", async () => {
    const bot = await createBot("G-sxa chip of a phone-A line from phone A");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", phoneDoor(PHONE_A));
    await resendableReceipt(bot, line);
    onTestFailed(() => finish(bot));
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line.text, sendId: line.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}` }, phoneDoor(PHONE_A));
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps phone A as its asker and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);
  // 1.0.27: the same on the receipt (POST send-actions), the button the phone's own app shows; and the guard of MAIN-RULING :43721: pressed at
  // the desktop or on phone B, the copy of phone A's line names no device
  for (const [name, headers, kept] of [["phone A", () => phoneDoor(PHONE_A), true], ["phone B", () => phoneDoor(PHONE_B), false], ["the desktop", () => desktop, false]] as const) {
    it(`Send again from ${name} on the receipt of a line sent from phone A: its turn ${kept ? "keeps phone A" : "gets no phone tools"}`, async () => {
      const bot = await createBot(`receipt of a phone-A line from ${name}`);
      await noLimits(bot);
      const { line, before } = await refusedSplitAnswer(bot, "refuses", phoneDoor(PHONE_A));
      onTestFailed(() => finish(bot));
      const pressed = await pressReceipt(bot, line, headers());
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      const ran = await copyTurn(bot, before);
      expect((ran.phoneJobs?.tools ?? "").includes("phone_calendar_read")).toBe(kept);
      // where its phone call really lands: on phone A alone, or nowhere; and the press ran one turn
      const env = existsSync(join(askDir(), "phone-jobs-env.json")) ? JSON.parse(readFileSync(join(askDir(), "phone-jobs-env.json"), "utf8")) as Record<string, string> : null;
      expect(await callLandsOn(bot, env)).toEqual(kept ? [PHONE_A] : []);
      expect(turns(bot.threadId).length).toBe(before + 1);
    }, 180000);
  }
  // Astra rv-7f9889930f High: the receipt's Send again keeps the one Send again rule (send-store.ts pressResendOrigin): a line sent with no
  // owner proof (unproven; test-only write of a plain desktop line's stored origin, as a webhook-like line has) and pressed from phone A stays
  // unproven on its replacement, never a paired owner's line
  it("R5su Send again from phone A on the receipt of an unproven line: the replacement stays unproven", async () => {
    const bot = await createBot("R5su receipt of an unproven line");
    await noLimits(bot);
    const { line } = await refusedSplitAnswer(bot, "refuses", desktop);
    onTestFailed(() => finish(bot));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      db.prepare("UPDATE owner_sends SET origin='unproven' WHERE send_id=?").run(line.sendId);
      expect((db.prepare("SELECT origin FROM owner_sends WHERE send_id=?").get(line.sendId) as any)?.origin, "setup: the line is unproven").toBe("unproven");
      const pressed = await pressReceipt(bot, line, phoneDoor(PHONE_A));
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      // the behaviour: the stored replacement keeps the line's unproven origin
      expect((db.prepare("SELECT origin FROM owner_sends WHERE send_id=?").get(pressed.body.replacementSendId) as any)?.origin).toBe("unproven");
    } finally { db.close(); }
    await finish(bot);
  }, 180000);
  // MAIN-RULING :43700 guards: a plain desktop line sent again at the desktop keeps today's choice (the registry's pick) on both doors.
  it("G-sa guard: Send again at the desktop on the resend note of a plain desktop line keeps phone tools", async () => {
    const bot = await createBot("G-sa resend note guard");
    await noLimits(bot);
    const { note, before } = await refusedSplitAnswer(bot, "afterfence", desktop);
    // a failed row still ends the copy's held turn, so it never holds the next row
    onTestFailed(() => finish(bot));
    const pressed = await pressNote(bot, note);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps the registry's pick and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);
  it("G-sx guard: Send again at the desktop on the receipt of a plain desktop line keeps phone tools", async () => {
    const bot = await createBot("G-sx receipt guard");
    await noLimits(bot);
    const { line, before } = await refusedSplitAnswer(bot, "refuses", desktop);
    expect((await pressReceipt(bot, line)).status).toBe(202);
    const ran = await copyTurn(bot, before);
    // the behaviour: the copy's turn keeps the registry's pick and its phone tools
    expect(ran.phoneJobs?.tools ?? "").toContain("phone_calendar_read");
    await finish(bot);
  }, 180000);

  // MAIN-RULING :43592 (the reviewers' named check): part 1 answered by a card button on phone B, part 2 typed at the desktop. A card press
  // must carry every answer (index.ts respond: validateAnswers), so phone B's one-part press is refused and records nothing; the answer is
  // then typed at the desktop in parts, waits, and a restart comes before it starts: its turn gets no phone tools, never phone B's.
  it("R5c part 1 pressed on the card on phone B (refused: a card press needs every answer), the answer typed at the desktop, then a restart: no phone tools", async () => {
    const bot = await createBot("R5c card press then typed parts");
    await noLimits(bot);
    const messageId = await askTwoHeld(bot);
    const card = (await messages(bot.threadId)).find((m) => m.id === messageId).card;
    const partOne = { requestHandle: card.requestHandle, action: "answer", answers: [{ questionHandle: card.questions[0].questionHandle, optionHandles: [card.questions[0].options[0].handle] }] };
    // setup: phone B's card press for part 1 alone is refused and answers nothing (question 2 is not asked)
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, partOne, answerDoor(PHONE_B))).status).toBe(400);
    expect((await messages(bot.threadId)).some((m) => m.role === "bot" && m.kind === "text" && String(m.text).startsWith("Question 2 of 2"))).toBe(false);
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, [desktop, desktop]));
    // setup: the answer's line waits behind the held turn
    expect(turns(bot.threadId).length).toBe(before);
    const ran = await restartAndRead(bot, before, "Morning");
    // the behaviour: the answer's turn after the restart is offered no phone tool, so nothing can run on phone B
    expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 180000);
});
