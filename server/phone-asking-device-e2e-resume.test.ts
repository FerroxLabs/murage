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

import { registerPhoneFixture, PHONE_B, fixture, desktop, askDir, api, phoneDoor, jobsOn, idle, arm, release, turns, messages, createBot, noLimits, holdTurn, finish, askTwoHeld, restartClean, restartAndRead, nothingSent, heldBy, sendLine, TWO, typedParts, agedRestart, questionRecords, nextSendNumber } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("a turn started from a phone uses the asking phone (q1026-askphone)", () => {
  registerPhoneFixture();

  // MAIN-RULING :43598 (1) and :43603 (1): the sign-in resume copy of the split answer's line is accepted while the thread is busy and
  // waits; a restart comes before the copy starts. Turn start reads the copy's own row (its origin is the source's desktop), so the copy
  // must still prove no asker. The thread is held by a key card's continuation: a turn no owner line starts, since a newer owner line
  // would cancel the resume (index.ts resumeStoppedSend).
  // Astra r18 pass 2 High (R5crv): the same copy waiting with no restart, while its kept unknown mark is forgotten after 1,000 later
  // tracked sends (ask-turn-device.ts MAX_TURNS; test-only 'evict-sends'): turn start leads the copy back to its line and proves no asker.
  for (const restart of [true, false]) it(restart ? "R5cr a sign-in resume copy of a split typed answer (phone B, then the desktop) waits across a restart: its turn gets no phone tools"
    : "R5crv a sign-in resume copy of a split typed answer (phone B, then the desktop) waits while its kept marks are forgotten, no restart: its turn gets no phone tools", async () => {
    const bot = await createBot(restart ? "R5cr resume copy across a restart" : "R5crv resume copy, marks forgotten");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first, with the key", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const comms = { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` };
    const key = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, comms);
    expect(key.status, JSON.stringify(key.body)).toBe(201);
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, comms)).status).toBe(201);
    release();
    await idle(bot.id);
    // setup: the answer's line stops for a sign-in
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "signin", model: "late-1" } })).status).toBe(200);
    arm("signed-out");
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    rmSync(join(askDir(), "signed-out"), { force: true });
    // setup: back on the tools engine, the key card's continuation holds the thread
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "tools", model: "ask-1" } })).status).toBe(200);
    await heldBy(bot, () => api("POST", `/api/bots/${bot.id}/secret-cards/${key.body.messageId}/dismiss`, { threadId: bot.threadId }).then((r) => r.status));
    expect(String(turns(bot.threadId).at(-1).text)).toContain("declined");
    const before = turns(bot.threadId).length;
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    // setup: the copy was accepted (the resumed line says so) and waits: no turn has started for it
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name === "You are signed in again, so Murage sent your message again."), { timeout: 30000 }).toBe(true);
    expect(turns(bot.threadId).length).toBe(before);
    let ran;
    if (restart) ran = await restartAndRead(bot, before, "Morning");
    else {
      arm("evict-sends");
      onTestFailed(() => { rmSync(join(askDir(), "evict-sends"), { force: true }); });
      release();
      await expect.poll(() => turns(bot.threadId).some((turn, i) => i >= before && String(turn.text).includes("Morning")), { timeout: 60000 }).toBe(true);
      ran = turns(bot.threadId).slice(before).find((turn) => String(turn.text).includes("Morning"));
    }
    // the behaviour: the copy's turn (after the restart, or live with its marks forgotten) is offered no phone tool, so nothing can run on phone B
    expect(ran.phoneJobs?.tools ?? "").not.toContain("phone_calendar_read");
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    rmSync(join(askDir(), "evict-sends"), { force: true });
    await idle(bot.id);
  }, 180000);

  // MAIN-RULING :43598 (1), :43603 (1) and r637 (:43661): the limit failover copy of the split answer's line is accepted, and a restart
  // comes before it starts. At No limits (the only level where a turn that is not a fresh idle send carries phone tools) the backup is
  // applied by Murage itself, and boot does not run that copy again: the drain refuses it before the engine has it (index.ts
  // authorizeFailoverResend; only a card pick is re-admitted). The copy runs from the stored line and takes the queue first
  // (steer-queue.ts startFromLine), so the test-only hold in the fixture stops it right before its claim: the row is still waiting and
  // nothing of it ran. Whatever boot does with it, nothing may reach phone B: a copy that does run reads its own row (the source's
  // desktop origin) and must still prove no asker.
  it("R5fr a limit failover copy of a split typed answer (phone B, then the desktop) waits across a restart: it gets no phone tool and nothing reaches phone B", async () => {
    const bot = await createBot("R5fr failover copy across a restart");
    await noLimits(bot);
    await askTwoHeld(bot);
    release();
    await idle(bot.id);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    arm("limit");
    arm("hold-copy");
    const before = turns(bot.threadId).length;
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    // setup: the answer's own turn met the limit, and the backup's copy of its line was accepted and is held right before its claim
    await expect.poll(() => existsSync(join(askDir(), "copy-held")), { timeout: 30000 }).toBe(true);
    expect(turns(bot.threadId).length).toBe(before + 1);
    const seq = Number(readFileSync(join(askDir(), "copy-held"), "utf8"));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT status, dispatched, existing_message_id IS NOT NULL AS fromLine FROM owner_sends WHERE seq=?").get(seq)).toEqual({ status: "queued", dispatched: 0, fromLine: 1 }); }
    finally { db.close(); }
    // the server stops while the copy is held (never released), so nothing of it runs before the restart
    await fixture.stop();
    await restartClean();
    // setup: boot settled the copy: its turn ran, or the drain refused it before the engine had it
    const after = () => turns(bot.threadId).slice(before + 1).filter((turn) => String(turn.text).includes("Morning"));
    const refused = async () => (await messages(bot.threadId)).some((m) => String(m.tool?.name).includes("backup continuation stopped before submission"));
    await expect.poll(async () => after().length > 0 || await refused(), { timeout: 60000 }).toBe(true);
    // the behaviour: no turn of the copy after the restart is offered a phone tool, so nothing can run on phone B
    expect(after().map((turn) => turn.phoneJobs?.tools ?? "").filter((tools) => tools.includes("phone_calendar_read"))).toEqual([]);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
    await idle(bot.id);
  }, 180000);

  // ASTRA :43984 (rv-3769e9d511, High) under away hb r648: the limit failover copy of a split typed answer's line (phone B, then the desktop)
  // is accepted and waits; the owner presses Stop, then a restart. Stop and the boot hold clear the copy's link to its line (send-store.ts
  // markStopped, recover), and the copy's own row has a fresh send id and the source's desktop origin, so it must still lead back to that
  // line. The chip's Send again at the desktop is refused before acceptance: nothing is sent and nothing can reach phone B.
  // Guard G-fst: the same for a plain desktop line; its copy is led back to that line, so its Send again is taken as before.
  // R5fsv (Astra r18 precheck High): no restart, but the copy's kept marks are forgotten (as 1,000 later tracked sends forget them,
  // ask-turn-device.ts MAX_TURNS; test-only 'evict-sends'): the copy is still led back to its line and refused.
  // R5fsx (Astra r6 pass 2 High): 31 days on, the line's question record is pruned (records.ts pruneRecords) while the copy's refused chip is
  // kept (send-store.ts PRUNABLE); the line it is led back to is past the records' retention (ARBITER :44149 (c)), so it is still refused.
  // The copy's own row keeps its time, so only the line's age can refuse it.
  for (const [split, live, aged] of [[true, false, false], [false, false, false], [true, true, false], [true, false, true]] as const) {
  it(aged ? "R5fsx a stopped limit failover copy of a split typed answer, its question record pruned 31 days on, after a restart: Send again at the desktop on its chip is refused, nothing sent"
    : live ? "R5fsv a stopped limit failover copy of a split typed answer whose kept marks were forgotten, no restart: Send again at the desktop on its chip is refused, nothing sent"
    : split ? "R5fst a stopped limit failover copy of a split typed answer, after a restart: Send again at the desktop on its chip is refused, nothing sent"
    : "G-fst guard: a stopped limit failover copy of a plain desktop line, after a restart: Send again at the desktop on its chip is taken", async () => {
    const bot = await createBot(aged ? "R5fsx stopped failover copy past the retention" : live ? "R5fsv stopped failover copy, marks forgotten" : split ? "R5fst stopped failover copy" : "G-fst stopped failover copy of a desktop line");
    await noLimits(bot);
    if (split) {
      await askTwoHeld(bot);
      release();
      await idle(bot.id);
    }
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "backup", model: "ask-1" }, routines: false })).status).toBe(200);
    // a live row before this one (R5fsv) leaves its parked copy's seq; this copy writes its own
    rmSync(join(askDir(), "copy-held"), { force: true });
    arm("limit");
    arm("park-copy");
    expect([200, 202]).toContain(split ? await typedParts(bot, [phoneDoor(PHONE_B), desktop]) : await sendLine(bot, "check my calendar for Morning", desktop));
    // setup: the answer's own turn met the limit, and the backup's copy of its line was accepted and waits; nothing of it ran
    await expect.poll(() => existsSync(join(askDir(), "copy-held")), { timeout: 30000 }).toBe(true);
    const seq = Number(readFileSync(join(askDir(), "copy-held"), "utf8"));
    const copy = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return db.prepare("SELECT send_id AS sendId, status, stopped, origin, existing_message_id IS NOT NULL AS fromLine FROM owner_sends WHERE seq=?").get(seq) as any; }
      finally { db.close(); }
    };
    expect(copy()).toMatchObject({ status: "queued", stopped: 0, origin: "desktop", fromLine: 1 });
    // the owner's Stop on the conversation, once its own turn has ended, marks the waiting copy
    await idle(bot.id);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
    expect(copy()).toMatchObject({ stopped: 1 });
    if (live) arm("evict-sends");
    else if (aged) {
      const line = (await messages(bot.threadId)).filter((m) => m.role === "user" && String(m.text).includes("Morning")).at(-1);
      expect(typeof line?.sendId, "setup: the answer's line").toBe("string");
      await agedRestart(bot, line, 31, "kept");
      await expect.poll(() => questionRecords(bot), { timeout: 20000, message: "setup: the record is pruned" }).toBe(0);
    } else {
      await fixture.stop();
      await restartClean();
    }
    // setup: after the restart the copy is a stopped chip and its link to the line is gone
    const chips = async () => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[bot.threadId] ?? []) as any[];
    await expect.poll(async () => (await chips()).some((item) => item.sendId === copy().sendId), { timeout: 30000 }).toBe(true);
    const chip = (await chips()).find((item) => item.sendId === copy().sendId);
    if (!live) expect(copy()).toMatchObject({ status: "refused", fromLine: 0 });
    const before = turns(bot.threadId).length;
    onTestFailed(() => { rmSync(join(askDir(), "evict-sends"), { force: true }); rmSync(join(askDir(), "park-copy"), { force: true }); return finish(bot); });
    const pressed = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: chip.text, sendId: chip.sendId, resend: true, actionId: `askphone-chip-${nextSendNumber()}`, ...(chip.stopGen ? { stopGen: chip.stopGen } : {}) }, desktop);
    if (!split) {
      // the guard: an ordinary desktop line's copy keeps its Send again
      expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
      await finish(bot);
      return;
    }
    // the behaviour: refused before acceptance, nothing sent
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(409);
    expect(pressed.body.code).toBe("resend_unavailable");
    for (const name of ["evict-sends", "park-copy"]) rmSync(join(askDir(), name), { force: true });
    await nothingSent(bot, before);
  }, 180000);
  }

  // MAIN-RULING :43598 (1), the sign-in resume across a restart: the stopped line is kept in memory only (engine-signin-resume.ts:8) and
  // any owner line after it cancels the resume (index.ts resumeStoppedSend), so no resume copy can wait across a restart. Guard row: a
  // restart between the sign-in stop and the sign-in runs nothing again, so nothing reaches phone B.
  it("R5sr a split typed answer (phone B, then the desktop) stopped for a sign-in, then a restart, then the sign-in: nothing runs again (guard)", async () => {
    const bot = await createBot("R5sr sign-in stop across a restart");
    await noLimits(bot);
    rmSync(join(askDir(), "agents-env.json"), { force: true });
    await holdTurn(bot, "ask me which day first", desktop);
    const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    expect((await api("POST", "/api/internal/ask-user", { questions: TWO.map(({ question, options }) => ({ question, options })) }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(201);
    release();
    await idle(bot.id);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "signin", model: "late-1" } })).status).toBe(200);
    arm("signed-out");
    expect([200, 202]).toContain(await typedParts(bot, [phoneDoor(PHONE_B), desktop]));
    await expect.poll(async () => (await messages(bot.threadId)).some((m) => m.tool?.name?.includes("needs you to sign in")), { timeout: 30000 }).toBe(true);
    await idle(bot.id);
    const before = turns(bot.threadId).length;
    await restartClean();
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", signedIn: true })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await messages(bot.threadId)).some((m) => m.tool?.name === "You are signed in again, so Murage sent your message again.")).toBe(false);
    expect(turns(bot.threadId).length).toBe(before);
    expect(await jobsOn(PHONE_B, bot.id)).toEqual([]);
  }, 180000);
});
