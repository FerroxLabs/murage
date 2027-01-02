// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A card answer that was in its room but had reached no bot when Murage closed. The next start says so on the card, and one press of
// Send again sends it, once; nothing goes out by itself. Through the real server and routes, with a real stop and start of one data folder.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer;
let headers: Record<string, string> = {};

const CONFIRM = {
  questions: [{
    question: "Shall I create a dummy file called dummy.txt in the project's files? Nothing is created until you confirm.",
    options: [{ label: "Yes, create it" }, { label: "No, don't create it" }],
    allowOther: true,
  }],
};
const ANSWER_TEXT = "Yes, create it";

const askDir = () => join(fixture.info.dataDir, "ask");
const api = async (method: string, path: string, body?: unknown) => {
  if (method === "POST" && path.endsWith("/respond")) body = fixtureDisplayReply(join(fixture.info.dataDir, "messages.db"), body);
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
type DumpRow = { turnId: string; threadId: string; text: string; steer?: true };
const dumpOf = (dir: string): DumpRow[] => { const path = join(dir, "dump.jsonl"); return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []; };
const messages = async (threadId: string) => fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages);

posixOnly("a card answer left behind when Murage closed", () => {
  beforeEach(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const { registerHooks } = await import('node:module');
      const hold=path.join(askDir,'spend-hold'), seen=path.join(askDir,'spend-seen');
      const target=()=>fs.existsSync(hold) ? JSON.parse(fs.readFileSync(hold,'utf8')) : undefined;
      globalThis.answerFixtureSpendRefusal=threadId=>{
        if(target()?.threadId!==threadId || fs.existsSync(seen)) return false;
        fs.writeFileSync(seen,'');
        return true;
      };
      globalThis.answerFixtureSpendHeld=botId=>fs.existsSync(seen) && target()?.botId===botId;
      globalThis.answerFixtureUnavailable=threadId=>{
        const flag=path.join(askDir,'unavailable');
        return fs.existsSync(flag) && fs.readFileSync(flag,'utf8')===threadId;
      };
      registerHooks({load(url, context, next) {
        const loaded=next(url,context);
        if(!url.endsWith('/server/index.ts')) return loaded;
        const source=String(loaded.source);
        const start='const roomSpendKey = spendKeyForSelection(bot.modelSelection);';
        const admission='function roomSpendHoldLine(botId: string): string | null {';
        const instance='const instance = admittedInstance(bot.modelSelection.instanceId);\\n  const userName';
        if(!source.includes(start) || !source.includes(admission) || !source.includes(instance)) throw new Error('Missing room start fixture boundary');
        return {...loaded, source:source.replace(start,'if (globalThis.answerFixtureSpendRefusal(threadId)) throw new SpendGateRefusal([{kind:"limit"}]); '+start)
          .replace(admission,admission+' if (globalThis.answerFixtureSpendHeld(botId)) return "Fixture spend hold";')
          .replace(instance,'const instance = globalThis.answerFixtureUnavailable(threadId) ? undefined : admittedInstance(bot.modelSelection.instanceId);\\n  const userName')};
      }});
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver());
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
      const helperDir=path.join(dataDir,'helper');fs.mkdirSync(helperDir,{recursive:true});
      cfg.instances.helpers={driver:'fakeAsk',displayName:'Helpers',environment:{FAKE_ASK_DIR:helperDir}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(askDir(), { recursive: true });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60000);
  afterEach(async () => { await fixture?.close(); });

  const signIn = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret }; };
  const reopen = async (whileClosed?: () => void) => { await fixture.stop(); whileClosed?.(); for (const name of ["live", "hold", "release"]) rmSync(join(askDir(), name), { force: true }); await fixture.restart(); await signIn(); };
  const turnsOf = (threadId: string) => dumpOf(askDir()).filter((row) => !row.steer && row.threadId === threadId);
  /** The bot works in another room, so the answer to its card waits. */
  const queueAnswer = async (text = ANSWER_TEXT) => {
    const made = await api("POST", "/api/bots", { name: "Coordinator", modelSelection: { instanceId: "steers", model: "ask-1" } });
    const botId = (made.body.bot as { id: string }).id;
    expect((await api("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const rooms: Array<{ id: string; threadId: string }> = [];
    for (const name of ["asking", "elsewhere"]) {
      const project = await api("POST", "/api/projects", { clientId: `lost-${name}`, purpose: `Room ${name}`, mode: "bots", members: [botId], leadBotId: botId });
      expect(project.status, JSON.stringify(project.body)).toBe(200);
      rooms.push(project.body.group);
    }
    const [room, other] = rooms as [{ id: string; threadId: string }, { id: string; threadId: string }];
    const live = join(askDir(), "live"), env = join(askDir(), "agents-env.json"), hold = join(askDir(), "hold");
    const work = async (groupId: string, text: string) => {
      rmSync(live, { force: true }); writeFileSync(hold, "");
      expect((await api("POST", `/api/groups/${groupId}/messages`, { text, responderId: botId, sendId: `lost-${groupId}-${Date.now()}-pad` })).status).toBe(202);
      await expect.poll(() => existsSync(live), { timeout: 15000 }).toBe(true);
    };
    await work(room.id, "make a dummy file, ask me first");
    await expect.poll(() => existsSync(env), { timeout: 15000 }).toBe(true);
    const token = (JSON.parse(readFileSync(env, "utf8")) as Record<string, string>).MURAGE_COMMS_TOKEN;
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(CONFIRM) });
    expect(asked.status).toBe(201);
    const cardId = (await asked.json() as { messageId: string }).messageId;
    const turnId = readFileSync(live, "utf8"); rmSync(hold, { force: true }); writeFileSync(join(askDir(), "release"), turnId);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.busy, { timeout: 30000 }).toBe(false);
    await work(other.id, "work here for a while");
    const card = (await messages(room.threadId)).find((message) => message.id === cardId)!;
    const answer = text === ANSWER_TEXT ? { id: "q1", selected: [text] } : { id: "q1", other: text };
    const answered = await api("POST", `/api/threads/${room.threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", answers: [answer] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const lines = async () => (await messages(room.threadId)).filter(message => message.role === "user" && message.text === text);
    await expect.poll(async () => (await lines()).length, { timeout: 30000 }).toBe(1);
    const open = async () => (await api("GET", `/api/groups/${room.id}/requests?open=1`)).body.requests as any[];
    const memberRequests = async () => (await open()).filter(row => row.verb === "room_turn" && row.toBotId === botId && row.threadId === room.threadId);
    const waiting = async () => (await memberRequests()).find(row => row.state === "queued");
    const release = () => { const elsewhere = readFileSync(live, "utf8"); rmSync(hold, { force: true }); writeFileSync(join(askDir(), "release"), elsewhere); };
    return { room, cardId, botId, other, work, lines, memberRequests, waiting, release };
  };
  const answerThenClose = async (reached = false, whileClosed?: (threadId: string, lineId: string) => void) => {
    const { room, cardId, botId, other, work, lines, waiting, release } = await queueAnswer();
    if (reached) {
      await expect.poll(async () => Boolean(await waiting()), { timeout: 30000 }).toBe(true);
      const asking = turnsOf(room.threadId).length;
      release();
      await expect.poll(() => turnsOf(room.threadId).length, { timeout: 30000 }).toBe(asking + 1);
      expect(turnsOf(room.threadId).at(-1)!.text).toContain(ANSWER_TEXT);
    }
    const before = turnsOf(room.threadId).length;
    const lineId = (await lines())[0]!.id as string;
    await reopen(() => whileClosed?.(room.threadId, lineId));
    return { room, cardId, botId, before, other, work };
  };
  const ownerLines = async (threadId: string) => (await messages(threadId)).filter((message) => message.role === "user" && message.text === ANSWER_TEXT);
  const lost = async () => ((await api("GET", "/api/inbox?view=decisions&pageSize=1")).body.lostAnswers ?? []) as Array<Record<string, unknown>>;
  const again = (threadId: string, cardId: string) => raw("POST", `/api/threads/${threadId}/respond`, { requestHandle: `q.${cardId}`, action: "again" });
  const raw = async (method: string, path: string, body: unknown, as = headers) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...as }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => ({})) as any };
  };

  it("R2 ordinary retry-shaped room message cannot claim the restart answer", async () => {
    const { room, cardId, botId } = await answerThenClose();
    const ordinary = await api("POST", `/api/groups/${room.id}/messages`, { text: "Separate line", responderId: botId, sendId: `ask-${cardId}-r1` });
    expect(ordinary.status).toBe(202);
    expect((await lost()).map(one => one.answer)).toEqual([ANSWER_TEXT]);
    expect((await again(room.threadId, cardId)).body.text).toBe(ANSWER_TEXT);
  }, 150000);

  it("R2 forgotten second interruption is unavailable, never settled as sent", async () => {
    const { room, cardId, other, work } = await answerThenClose();
    await work(other.id, "busy again");
    expect((await again(room.threadId, cardId)).status).toBe(200);
    await expect.poll(async () => (await ownerLines(room.threadId)).length, { timeout: 30000 }).toBe(2);
    const id = (await ownerLines(room.threadId))[1]!.id;
    await reopen(() => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try { db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES (?,?,?,NULL,NULL,0,'forget',?)").run(`fx-forget-${id}`, "source", `message:${room.threadId}:${id}`, Date.now()); } finally { db.close(); }
    });
    const reply = await again(room.threadId, cardId);
    expect([await lost(), reply.status, reply.body.code]).toEqual([[], 409, "answer_unavailable"]);
  }, 150000);

  it("the next start says so on the card, sends nothing by itself, and Send again sends it once, however often it is pressed", async () => {
    const { room, cardId, botId, before } = await answerThenClose();
    expect(await lost()).toEqual([{ threadId: room.threadId, messageId: cardId, botId, source: expect.any(String), question: expect.stringContaining("Shall I create a dummy file"), answer: ANSWER_TEXT }]);
    const line = (await ownerLines(room.threadId))[0]!;
    const stop = (await messages(room.threadId)).find((message) => (message as any).resendOf?.messageId === line.id);
    expect(stop, "the room's own stop line names the answer it left behind").toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect([turnsOf(room.threadId).length, (await ownerLines(room.threadId)).length], "nothing goes out by itself").toEqual([before, 1]);
    // someone who is not the owner cannot press it
    expect((await raw("POST", `/api/threads/${room.threadId}/respond`, { requestHandle: `q.${cardId}`, action: "again" }, {})).status).toBeGreaterThanOrEqual(400);

    const pressed = await Promise.all([again(room.threadId, cardId), again(room.threadId, cardId)]);
    expect(pressed.map((one) => one.status).sort()).toEqual([200, 409]);
    expect(pressed.find((one) => one.status === 200)!.body).toMatchObject({ ok: true, text: ANSWER_TEXT });
    await expect.poll(() => turnsOf(room.threadId).length, { timeout: 30000 }).toBe(before + 1);
    expect(turnsOf(room.threadId).at(-1)!.text.includes(`User: ${ANSWER_TEXT}`)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect([turnsOf(room.threadId).length, await lost(), (await again(room.threadId, cardId)).status]).toEqual([before + 1, [], 409]);
    expect((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[room.threadId] ?? []).toEqual([]);
    expect((await messages(room.threadId)).find((message) => message.id === stop!.id), "the card in the room no longer offers it").toMatchObject({ resendUsed: true });
    await reopen();
    expect([await lost(), (await again(room.threadId, cardId)).status], "the next start does not ask again").toEqual([[], 409]);
  }, 150000);

  it("the owner writes in the room before the press: that turn does not read the answer, so Send again is the only time a bot gets it", async () => {
    const { room, cardId, botId, before } = await answerThenClose();
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "What is the state of things?", responderId: botId, sendId: `lost-between-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => turnsOf(room.threadId).length, { timeout: 30000 }).toBe(before + 1);
    expect(turnsOf(room.threadId).at(-1)!.text).toContain("What is the state of things?");
    expect(turnsOf(room.threadId).at(-1)!.text).not.toContain(`User: ${ANSWER_TEXT}`);
    expect(await lost()).toHaveLength(1);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.busy, { timeout: 30000 }).toBe(false);
    expect((await again(room.threadId, cardId)).status).toBe(200);
    await expect.poll(() => turnsOf(room.threadId).length, { timeout: 30000 }).toBe(before + 2);
    expect(turnsOf(room.threadId).at(-1)!.text.split(`User: ${ANSWER_TEXT}`)).toHaveLength(2);
  }, 150000);

  it("the answer keeps the standing it was given with: one that had no owner proof does not get it from the press", async () => {
    const { room, cardId } = await answerThenClose(false, (threadId) => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try { db.prepare("UPDATE owner_sends SET origin='unproven' WHERE thread_id=? AND send_id LIKE 'ask-%'").run(threadId); } finally { db.close(); }
    });
    expect((await again(room.threadId, cardId)).status).toBe(200);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT origin FROM owner_sends WHERE thread_id=? AND send_id=?").get(room.threadId, `ask-${cardId}-r1`)).toEqual({ origin: "unproven" }); } finally { db.close(); }
  }, 150000);

  it("the owner forgot the words meanwhile: they are not offered and cannot be sent", async () => {
    const { room, cardId, before } = await answerThenClose(false, (threadId, lineId) => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try { db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES (?,?,?,NULL,NULL,0,'forget',?)").run(`fx-forget-${lineId}`, "source", `message:${threadId}:${lineId}`, Date.now()); } finally { db.close(); }
    });
    const pressed = await again(room.threadId, cardId);
    expect([await lost(), pressed.status, pressed.body.code, turnsOf(room.threadId).length], "not told as sent").toEqual([[], 409, "answer_unavailable", before]);
  }, 150000);

  it("an answer that reached its bot is not offered again", async () => {
    const { room, cardId, before } = await answerThenClose(true);
    const lostCards = await lost();
    const retries = await Promise.all([again(room.threadId, cardId), again(room.threadId, cardId)]);
    expect([lostCards, retries.map(reply => reply.status), turnsOf(room.threadId).length]).toEqual([[], [409, 409], before]);
    const lines = await ownerLines(room.threadId);
    expect(lines).toHaveLength(1);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare(`SELECT a.delivery, b.released_writes AS writes FROM send_attempts a
        JOIN send_attempt_bindings b ON b.attempt_id=a.attempt_id
        WHERE a.thread_id=? AND a.message_id=? AND b.released_writes>0`).all(room.threadId, lines[0]!.id))
        .toEqual([{ delivery: "submitted", writes: 1 }]);
    } finally { db.close(); }
  }, 150000);

  it.each([false, true])("a queued answer reaches the bot once after a spend hold (first start unavailable: %s)", async unavailable => {
    const { room, cardId, botId, other, lines, waiting, release } = await queueAnswer();
    await expect.poll(async () => Boolean(await waiting()), { timeout: 30000 }).toBe(true);
    const before = turnsOf(room.threadId).length;
    const hold = join(askDir(), "spend-hold");
    writeFileSync(hold, JSON.stringify({ threadId: room.threadId, botId }));
    try {
      release();
      await expect.poll(() => existsSync(join(askDir(), "spend-seen")), { timeout: 30000 }).toBe(true);
      await expect.poll(async () => Boolean(await waiting()), { timeout: 30000 }).toBe(true);
      expect(turnsOf(room.threadId)).toHaveLength(before);
    } finally {
      if (unavailable) writeFileSync(join(askDir(), "unavailable"), room.threadId);
      rmSync(hold, { force: true });
    }
    expect((await api("POST", `/api/groups/${other.id}/messages`, { text: "Check the other room", responderId: botId, sendId: "after-hold-fixture" })).status).toBe(202);
    if (unavailable) {
      const lineId = (await lines())[0]!.id;
      await expect.poll(async () => (await messages(room.threadId)).find(message => message.resendOf?.messageId === lineId), { timeout: 30000 })
        .toMatchObject({ resendOf: { threadId: room.threadId, botId, messageId: lineId } });
      expect(turnsOf(room.threadId)).toHaveLength(before);
      rmSync(join(askDir(), "unavailable"));
      expect((await Promise.all([again(room.threadId, cardId), again(room.threadId, cardId)])).map(reply => reply.status).sort()).toEqual([200, 409]);
    }
    await expect.poll(() => turnsOf(room.threadId).length, { timeout: 30000 }).toBe(before + 1);
    expect(turnsOf(room.threadId).at(-1)!.text).toContain(ANSWER_TEXT);
    await reopen();
    expect([await lost(), (await again(room.threadId, cardId)).status, turnsOf(room.threadId).length]).toEqual([[], 409, before + 1]);
  }, 150000);

  it("a source forgotten while its answer waits never reaches the bot", async () => {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    const text = `Answer begins. ${"The middle is ordinary. ".repeat(34)}Answer ends.`;
    const { room, cardId, lines, memberRequests, waiting, release } = await queueAnswer(text);
    await expect.poll(async () => Boolean(await waiting()), { timeout: 30000 }).toBe(true);
    const before = turnsOf(room.threadId).length;
    const id = (await lines())[0]!.id;
    expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${room.threadId}:${id}` })).status).toBe(200);
    release();
    await expect.poll(memberRequests, { timeout: 30000 }).toEqual([]);
    await reopen();
    expect([turnsOf(room.threadId).length, await lost(), (await again(room.threadId, cardId)).status]).toEqual([before, [], 409]);
  }, 150000);
});
