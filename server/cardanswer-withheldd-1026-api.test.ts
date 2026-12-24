// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 F5 "reply withheld" (MAIN r182(2), arb-withheldc-r2 RULING R1-R3, design-f5owner-r2). Owners: lane q1026-withheldd owns this
// witness, server/room-transcript.ts ownerSendsOnTheirWay and its index.ts binding; the upgrade repair (owner-card-answer-stamps-1026.ts)
// is the F5 lane's as reviewed on fix/1026-withheldc; the card answer's delivery stays with its owners (answerAsSendReply).
// Owner chat is verbatim: the owner's card answer reaches the turn bound to deliver it as written, and no turn notes it "bots no longer
// see this" because its send had not reached an engine yet. Seen on the owner's Mac (images 17 and 20): the answer's own turn read
// "[Reply withheld: ...]" and syncOwnerWithheldNotes stamped the row, which then withheld it for good.
// Everything runs through the real server and routes: POST /api/projects, POST /api/groups/:id/messages, the live turn's ask_user
// (/api/internal/ask-user), POST /api/threads/:id/respond, POST /api/memory/action, a real stop and restart of the same data folder.
// The prompt is read from the fixture engine's own record of its input (dump.jsonl), the note from messages.db on disk.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { ROOM_REPLY_WITHHELD } from "./room-context.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer;
let headers: Record<string, string> = {};

const CONFIRM = {
  questions: [{
    question: "Shall I create a dummy file called dummy.txt in the project's files? Nothing is created until you confirm.",
    options: [{ label: "Yes, create it" }, { label: "No, don't create it" }],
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
const dump = (): DumpRow[] => dumpOf(askDir());
const helperDir = () => join(fixture.info.dataDir, "helper");
const messages = async (threadId: string) => fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages);

posixOnly("F5 withheldd: a card answer is read as written only by the turn delivering it", () => {
  beforeEach(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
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

  /** The coordinator asks on a card from a live turn in the project's Main; the owner picks "Yes, create it" while that turn still runs,
   * so the answer waits for the next turn (the room branch); then the asking turn ends and the answer's own turn runs. */
  const answerWhileAsking = async (whileWaiting: (room: { groupId: string; threadId: string; helperId?: string }) => Promise<void> = async () => {}, first: () => Promise<void> = async () => {}, withHelper = false) => {
    await first();
    const made = await api("POST", "/api/bots", { name: "Coordinator", modelSelection: { instanceId: "steers", model: "ask-1" } });
    expect(made.status).toBe(201);
    const bot = made.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    let helperId: string | undefined;
    if (withHelper) {
      const helper = await api("POST", "/api/bots", { name: "Reviewer", modelSelection: { instanceId: "helpers", model: "ask-1" } });
      expect(helper.status).toBe(201);
      helperId = (helper.body.bot as { id: string }).id;
      expect((await api("PATCH", `/api/bots/${helperId}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    }
    const project = await api("POST", "/api/projects", { clientId: "withheld-testbed", purpose: "TestBed", mode: "bots", members: helperId ? [bot.id, helperId] : [bot.id], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const group = project.body.group as { id: string; threadId: string };
    const threadId = group.threadId;
    const turns = () => dump().filter((row) => !row.steer && row.threadId === threadId);
    const idle = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false;
    writeFileSync(join(askDir(), "hold"), "");
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "make a dummy file, ask me first", responderId: bot.id, sendId: `withheld-hold-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15000 }).toBe(true);
    const turnId = readFileSync(join(askDir(), "live"), "utf8");
    await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15000 }).toBe(true);
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(CONFIRM) });
    expect(asked.status).toBe(201);
    const askedBody = await asked.json() as { messageId: string };
    const card = (await messages(threadId)).find((message) => message.id === askedBody.messageId)!;
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", answers: [{ id: "q1", selected: [ANSWER_TEXT] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.queued).toBe(true);
    await whileWaiting({ groupId: group.id, threadId, helperId });
    rmSync(join(askDir(), "hold"), { force: true });
    writeFileSync(join(askDir(), "release"), turnId);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(2);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const line = (await messages(threadId)).find((message) => message.role === "user" && message.sendId === `ask-${card.id}`);
    expect(line?.text).toBe(ANSWER_TEXT);
    return { group, threadId, lineId: line!.id, turns, idle };
  };

  it("the answer's own turn reads the owner's words, the owner's row is never noted, and later turns still read them", async () => {
    const { group, threadId, lineId, turns, idle } = await answerWhileAsking();
    // BEHAVIOUR 1: the answer's own turn reads the owner's words, never the withheld stand-in
    const own = turns()[1]!.text;
    expect(own.includes(ROOM_REPLY_WITHHELD)).toBe(false);
    expect(own.includes(ANSWER_TEXT)).toBe(true);
    // the room transcript itself carries the owner's line as written (R1), not only the turn's own input after it
    expect(own.includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    // BEHAVIOUR 2: the owner's chat never says bots no longer see it
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let stamp: unknown;
    try { stamp = (db.prepare("SELECT json_extract(json,'$.withheldFromBots') AS w FROM messages WHERE thread_id=? AND id=?").get(threadId, lineId) as { w: unknown }).w; } finally { db.close(); }
    expect(stamp ?? null).toBe(null);

    // BEHAVIOUR 3: a later turn still reads the approval as the owner wrote it
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "What did you change?" })).status).toBe(202);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(3);
    const later = turns()[2]!.text;
    expect(later.includes("What did you change?")).toBe(true);
    expect(later.includes(ROOM_REPLY_WITHHELD)).toBe(false);
    expect(later.includes(ANSWER_TEXT)).toBe(true);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  }, 120000);

  it("with memory paused while the answer waits, its own turn still reads the owner's words and the row is never noted", async () => {
    // the room already holds memory-made lines (the asking turn's receipt), so the paused room reads them through the content rule
    const { threadId, lineId, turns } = await answerWhileAsking(async () => {
      const paused = await api("POST", "/api/memory/action", { action: "configure", mode: "paused" });
      expect(paused.status, JSON.stringify(paused.body)).toBeLessThan(300);
      expect((await api("GET", "/api/memory/status")).body.mode).toBe("paused");
    });
    const own = turns()[1]!.text;
    expect(own.includes(ROOM_REPLY_WITHHELD)).toBe(false);
    expect(own.includes(ANSWER_TEXT)).toBe(true);
    // the room transcript itself carries the owner's line as written (R1), not only the turn's own input after it
    expect(own.includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let stamp: unknown;
    try { stamp = (db.prepare("SELECT json_extract(json,'$.withheldFromBots') AS w FROM messages WHERE thread_id=? AND id=?").get(threadId, lineId) as { w: unknown }).w; } finally { db.close(); }
    expect(stamp ?? null).toBe(null);
  }, 120000);

  const memoryOff = async () => {
    const off = await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
    expect(off.status, JSON.stringify(off.body)).toBeLessThan(300);
    expect((await api("GET", "/api/memory/status")).body.mode).toBe("off");
  };

  it("with memory off before the room exists, the answer's own turn still reads the owner's words and the row is never noted", async () => {
    // no receipt, no memory line and nothing forgotten: the room reads its rows without the content rule (roomTranscriptWithoutMemory's
    // early return), where a send not ended is left out unless this turn delivers it
    const { threadId, lineId, turns } = await answerWhileAsking(undefined, memoryOff);
    const own = turns()[1]!.text;
    expect(own.includes(ROOM_REPLY_WITHHELD)).toBe(false);
    expect(own.includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    expect(noteOf(threadId, lineId)).toBe(null);
  }, 120000);

  /** The answer waits for the asking turn; Murage stops before it runs, so the next start writes its line and its stop notice and never
   * dispatches it (index.ts stopAtRestart): its receipt stays unsubmitted and not terminal, with no turn of its own. `first` runs before
   * anything is made. */
  const restartStoppedAnswer = async (first: () => Promise<void> = async () => {}, teammate = false, beforeRestart: () => Promise<void> = async () => {}) => {
    await first();
    let threadId = "", groupId = "";
    const made = await api("POST", "/api/bots", { name: "Coordinator", modelSelection: { instanceId: "steers", model: "ask-1" } });
    const bot = made.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    let helperId: string | undefined;
    if (teammate) {
      const helper = await api("POST", "/api/bots", { name: "Reviewer", modelSelection: { instanceId: "helpers", model: "ask-1" } });
      expect(helper.status).toBe(201);
      helperId = (helper.body.bot as { id: string }).id;
      expect((await api("PATCH", `/api/bots/${helperId}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    }
    const project = await api("POST", "/api/projects", { clientId: "withheld-restart", purpose: "TestBed", mode: "bots", members: helperId ? [bot.id, helperId] : [bot.id], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    ({ id: groupId, threadId } = project.body.group as { id: string; threadId: string });
    const turns = () => dump().filter((row) => !row.steer && row.threadId === threadId);
    const idle = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false;
    writeFileSync(join(askDir(), "hold"), "");
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "make a dummy file, ask me first", responderId: bot.id, sendId: `withheld-restart-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15000 }).toBe(true);
    await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15000 }).toBe(true);
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(CONFIRM) });
    expect(asked.status).toBe(201);
    const askedBody = await asked.json() as { messageId: string };
    const card = (await messages(threadId)).find((message) => message.id === askedBody.messageId)!;
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", answers: [{ id: "q1", selected: [ANSWER_TEXT] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.queued).toBe(true);
    rmSync(join(askDir(), "hold"), { force: true });
    rmSync(join(askDir(), "live"), { force: true });
    await beforeRestart();
    await fixture.stop();
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    let lineId = "";
    await expect.poll(async () => (lineId = (await messages(threadId)).find((message) => message.role === "user" && message.sendId === `ask-${card.id}`)?.id ?? ""), { timeout: 30000 }).not.toBe("");
    // the state the restart leaves: an unsubmitted, unended receipt whose line is kept out of the replay, and no note stored on it
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT a.phase AS phase, a.delivery AS delivery FROM send_replay_exclusions e JOIN send_attempts a ON a.attempt_id=e.attempt_id WHERE e.thread_id=? AND e.message_id=?").get(threadId, lineId)).toMatchObject({ delivery: "not_submitted" });
    } finally { db.close(); }
    expect(noteOf(threadId, lineId)).toBe(null);
    // the later turn: the lead's (A1), or another member's owner-audience turn (W6/G1: the Reviewer, which is not delivering the send)
    const readerTurns = () => teammate ? dumpOf(helperDir()).filter((row) => !row.steer && row.threadId === threadId) : turns();
    const before = readerTurns().length;
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "What did you change?", ...(helperId ? { responderId: helperId, sendId: `withheldd-teammate-${Date.now()}-pad` } : {}) })).status).toBe(202);
    await expect.poll(() => readerTurns().length, { timeout: 30000 }).toBe(before + 1);
    const later = readerTurns()[before]!.text;
    expect(later.includes("What did you change?")).toBe(true);
    // BEHAVIOUR R1: words the owner's send never delivered are not read by a later turn as if the owner had sent them
    expect(later.includes(`User: ${ANSWER_TEXT}\n`)).toBe(false);
    // BEHAVIOUR R2 (design-f5owner-r2, arb-withheldc-r2): a send not ended is not the owner's message yet: no other turn notes it ...
    expect(noteOf(threadId, lineId)).toBe(null);
    // ... or reads a stand-in for it
    expect(later.includes(ROOM_REPLY_WITHHELD)).toBe(false);
    // and no part of the answer's words reaches that turn at all (G1, P4)
    expect(later.includes(ANSWER_TEXT)).toBe(false);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  };

  it("a card answer stopped by a restart before its turn ran stays out of a later turn (ASTRA 1bd9054728 High)", async () => {
    await restartStoppedAnswer();
  }, 150000);

  it("W6/G1: another member's owner-audience turn neither notes nor reads a card answer whose send a restart left unended", async () => {
    await restartStoppedAnswer(undefined, true);
  }, 150000);

  it("W6/G1 with memory paused: another member's turn neither notes nor reads the unended card answer", async () => {
    // paused after the asking turn made its receipt, so the paused room judges its lines (roomTranscriptWithoutMemory past the early return)
    await restartStoppedAnswer(undefined, true, async () => {
      const paused = await api("POST", "/api/memory/action", { action: "configure", mode: "paused" });
      expect(paused.status, JSON.stringify(paused.body)).toBeLessThan(300);
      expect((await api("GET", "/api/memory/status")).body.mode).toBe("paused");
    });
  }, 150000);

  it("W6/G1 in a room where memory was never on: another member's turn does not read the unended card answer", async () => {
    await restartStoppedAnswer(memoryOff, true);
  }, 150000);

  it("in a room where memory was never on, a card answer stopped by a restart stays out of a later turn (ASTRA a11b73c1fc High)", async () => {
    // memory off before the room exists: no receipt, no memory line and nothing forgotten, so the room reads its rows without the
    // content rule (room-transcript.ts roomTranscriptWithoutMemory, the early return)
    await restartStoppedAnswer(memoryOff);
  }, 150000);

  /** As a build before the fix left the folder: the card answer's row (and, for the control, another owner row) noted withheldFromBots. */
  const stampAsBefore = async (threadId: string, ids: string[], forget?: string, also?: (db: DatabaseSync) => void) => {
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      for (const id of ids) db.prepare("UPDATE messages SET json=json_set(json,'$.withheldFromBots',json('true')) WHERE thread_id=? AND id=?").run(threadId, id);
      also?.(db);
      if (forget) db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES (?,?,?,NULL,NULL,0,'forget',?)").run(`fx-forget-${forget}`, "source", `message:${threadId}:${forget}`, Date.now());
    } finally { db.close(); }
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  const noteOf = (threadId: string, id: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT json_extract(json,'$.withheldFromBots') AS w FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { w: unknown }).w ?? null; } finally { db.close(); }
  };

  it("upgrade: a card answer noted only by the old send-state path reads as written again; another owner note stays as stored", async () => {
    const { group, threadId, lineId, turns, idle } = await answerWhileAsking();
    const asked = (await messages(threadId)).find((message) => message.role === "user" && message.text === "make a dummy file, ask me first")!;
    // an ordinary owner send whose client id only starts like a card answer's (ASTRA pass 1 High): not a card answer, its note stays
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "keep this one noted", sendId: `ask-fixture-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(3);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const lookalike = (await messages(threadId)).find((message) => message.role === "user" && message.text === "keep this one noted")!;
    // worst case for the marker: the look-alike also carries a submitted send receipt under its ask- id, as the card answer's does
    await stampAsBefore(threadId, [lineId, asked.id, lookalike.id], undefined, (db) => {
      const receipt = db.prepare("SELECT * FROM send_attempts WHERE thread_id=? AND message_id=?").get(threadId, lineId) as Record<string, unknown>;
      const row: Record<string, unknown> = { ...receipt, attempt_id: `fx-attempt-${lookalike.id}`, send_id: lookalike.sendId, message_id: lookalike.id };
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO send_attempts (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((key) => row[key] as never));
    });
    // BEHAVIOUR U1: the repair clears the card answer's note, never the owner's other stored note
    expect(noteOf(threadId, lineId)).toBe(null);
    expect(noteOf(threadId, asked.id)).toBe(1);
    expect(noteOf(threadId, lookalike.id)).toBe(1);
    // BEHAVIOUR U2: the next turn reads the approval as the owner wrote it
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "What did you change?" })).status).toBe(202);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(4);
    const later = turns()[3]!.text;
    // the owner's other noted line stays the withheld stand-in, kept as stored; the card answer is the owner's line as written
    expect(later.includes(ROOM_REPLY_WITHHELD)).toBe(true);
    expect(later.includes("make a dummy file, ask me first")).toBe(false);
    expect(later.includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    expect(later.includes(ANSWER_TEXT)).toBe(true);
    expect(noteOf(threadId, lineId)).toBe(null);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  }, 150000);

  it("upgrade: a card answer the owner forgot keeps its note and stays out of later turns", async () => {
    const { group, threadId, lineId, turns, idle } = await answerWhileAsking();
    await stampAsBefore(threadId, [lineId], lineId);
    // BEHAVIOUR U3: a Forget is never undone by the repair
    expect(noteOf(threadId, lineId)).toBe(1);
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "What did you change?" })).status).toBe(202);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(3);
    expect(turns()[2]!.text.includes(ANSWER_TEXT)).toBe(false);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  }, 150000);

  it("upgrade: a card answer whose send was stopped before it reached the engine keeps its note", async () => {
    const { group, threadId, lineId, turns, idle } = await answerWhileAsking();
    // as a stopped send leaves its receipt: ended, never submitted, and its line kept out of the replay
    await stampAsBefore(threadId, [lineId], undefined, (db) => {
      const attempt = db.prepare("SELECT attempt_id,revision FROM send_attempts WHERE thread_id=? AND message_id=?").get(threadId, lineId) as { attempt_id: string; revision: number };
      db.prepare("UPDATE send_attempts SET phase='terminal',terminal_outcome='stopped',delivery='not_submitted',revision=revision+1 WHERE attempt_id=?").run(attempt.attempt_id);
      db.prepare("INSERT INTO send_replay_exclusions VALUES (?,?,?,?,?) ON CONFLICT(thread_id,message_id) DO UPDATE SET reason=excluded.reason").run(threadId, lineId, attempt.attempt_id, "not_submitted", attempt.revision + 1);
    });
    // BEHAVIOUR U4: the repair leaves a stopped send's note as stored, and later turns do not read the line as written
    expect(noteOf(threadId, lineId)).toBe(1);
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text: "What did you change?" })).status).toBe(202);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(3);
    expect(turns()[2]!.text.includes(`User: ${ANSWER_TEXT}\n`)).toBe(false);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  }, 150000);

  /** As 1.0.25 left an answer whose bot was busy or whose engine was off: its line in the room, its send still open, kept out of the replay. */
  const openAsBefore = (threadId: string, lineId: string, more?: (db: DatabaseSync) => void) => (db: DatabaseSync) => {
    const { id } = db.prepare("SELECT attempt_id AS id FROM send_attempts WHERE thread_id=? AND message_id=?").get(threadId, lineId) as { id: string };
    db.prepare("UPDATE send_attempts SET phase='starting',terminal_outcome=NULL,terminal_at=NULL,delivery='not_submitted',replay_policy='exclude',revision=revision+1 WHERE attempt_id=?").run(id);
    db.prepare("INSERT INTO send_replay_exclusions VALUES (?,?,?,'not_submitted',1) ON CONFLICT(thread_id,message_id) DO UPDATE SET reason=excluded.reason").run(threadId, lineId, id);
    more?.(db);
  };
  const laterTurn = async (groupId: string, turns: () => DumpRow[]) => {
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "What did you change?" })).status).toBe(202);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(3);
    return turns()[2]!.text;
  };

  it.each(["noted", "not noted", "killed before its send was linked to the line"])("upgrade: a card answer still waiting for its bot reads as the owner's line after the update (%s)", async (state) => {
    const { group, threadId, lineId, turns, idle } = await answerWhileAsking();
    await stampAsBefore(threadId, state === "noted" ? [lineId] : [], undefined, openAsBefore(threadId, lineId, state.startsWith("killed") ? (db) => {
      const { id, sendId } = db.prepare("SELECT attempt_id AS id, send_id AS sendId FROM send_attempts WHERE thread_id=? AND message_id=?").get(threadId, lineId) as { id: string; sendId: string };
      db.prepare("UPDATE send_attempts SET message_id=NULL WHERE attempt_id=?").run(id);
      db.prepare("DELETE FROM send_replay_exclusions WHERE thread_id=? AND message_id=?").run(threadId, lineId);
      expect(db.prepare("UPDATE owner_sends SET status='dispatched',message_id=NULL WHERE send_id=?").run(sendId).changes).toBe(1);
    } : undefined));
    // BEHAVIOUR U5
    expect(noteOf(threadId, lineId)).toBe(null);
    expect((await laterTurn(group.id, turns)).includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  }, 150000);

  it.each(["stopped at a restart", "stopped at a restart, its request pruned since", "written by a recovery without a request", "forgotten"])("upgrade: a waiting card answer that was %s stays out of later turns", async (why) => {
    const { group, threadId, lineId, turns, idle } = await answerWhileAsking();
    await stampAsBefore(threadId, [], why === "forgotten" ? lineId : undefined, openAsBefore(threadId, lineId, why === "forgotten" ? undefined : (db) => {
      if (why.startsWith("written")) { db.prepare("UPDATE messages SET json=json_remove(json,'$.requestId') WHERE thread_id=? AND id=?").run(threadId, lineId); return; }
      const { id: root } = db.prepare("SELECT id FROM room_requests WHERE verb='owner_send' AND result_message_id=?").get(lineId) as { id: string };
      const row = { ...(db.prepare("SELECT * FROM messages WHERE thread_id=? AND role<>'user' ORDER BY rowid DESC LIMIT 1").get(threadId) as Record<string, unknown>) };
      const stop = `restart-stop-${root}`;
      row.id = stop;
      if ("seq" in row) row.seq = (db.prepare("SELECT MAX(seq)+1 AS n FROM messages").get() as { n: number }).n;
      row.json = JSON.stringify({ id: stop, role: "bot", kind: "activity", tool: { name: "Stopped", ok: false }, requestId: root, ts: Date.now() });
      const keys = Object.keys(row);
      db.prepare(`INSERT INTO messages (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((key) => row[key] as never));
      if (why.endsWith("since")) { db.exec("PRAGMA foreign_keys=OFF"); db.prepare("DELETE FROM room_requests WHERE id=?").run(root); }
    }));
    // BEHAVIOUR U6
    expect((await laterTurn(group.id, turns)).includes(`User: ${ANSWER_TEXT}\n`)).toBe(false);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
  }, 150000);

  /** The owner answers while the asking bot works in another room, so the answer waits; a teammate's turn then reads the room. */
  it.each(["never", "on"])("a card answer waiting for a bot busy in another room is read by a teammate as written, memory %s", async (memory) => {
    if (memory === "never") await memoryOff();
    const bots: string[] = [];
    for (const [name, instanceId] of [["Coordinator", "steers"], ["Reviewer", "helpers"]]) {
      const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "ask-1" } });
      bots.push((made.body.bot as { id: string }).id);
      expect((await api("PATCH", `/api/bots/${bots.at(-1)}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    }
    const [botId, helperId] = bots as [string, string];
    const projects = [];
    for (const name of ["asking", "elsewhere"]) {
      const project = await api("POST", "/api/projects", { clientId: `waiting-${name}`, purpose: `Room ${name}`, mode: "bots", members: bots, leadBotId: botId });
      expect(project.status, JSON.stringify(project.body)).toBe(200);
      projects.push(project.body.group as { id: string; threadId: string });
    }
    const [room, other] = projects as [{ id: string; threadId: string }, { id: string; threadId: string }];
    const idleOf = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id)?.busy === false;
    const live = join(askDir(), "live"), env = join(askDir(), "agents-env.json"), hold = join(askDir(), "hold");
    const start = async (groupId: string, text: string) => {
      rmSync(live, { force: true }); writeFileSync(hold, "");
      expect((await api("POST", `/api/groups/${groupId}/messages`, { text, responderId: botId, sendId: `waiting-${groupId}-${Date.now()}-pad` })).status).toBe(202);
      await expect.poll(() => existsSync(live), { timeout: 15000 }).toBe(true);
      return () => { const turnId = readFileSync(live, "utf8"); rmSync(hold, { force: true }); writeFileSync(join(askDir(), "release"), turnId); };
    };
    const finishAsking = await start(room.id, "make a dummy file, ask me first");
    await expect.poll(() => existsSync(env), { timeout: 15000 }).toBe(true);
    const token = (JSON.parse(readFileSync(env, "utf8")) as Record<string, string>).MURAGE_COMMS_TOKEN;
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(CONFIRM) });
    expect(asked.status).toBe(201);
    const { messageId } = await asked.json() as { messageId: string };
    finishAsking();
    await expect.poll(() => idleOf(botId), { timeout: 30000 }).toBe(true);
    const finishElsewhere = await start(other.id, "work here for a while");
    const card = (await messages(room.threadId)).find((message) => message.id === messageId)!;
    const answered = await api("POST", `/api/threads/${room.threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", answers: [{ id: "q1", selected: [ANSWER_TEXT] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const line = async () => (await messages(room.threadId)).find((message) => message.role === "user" && message.sendId === `ask-${messageId}`);
    await expect.poll(async () => (await line())?.text, { timeout: 30000 }).toBe(ANSWER_TEXT);
    const before = dumpOf(helperDir()).length;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Reviewer, what did I say?", responderId: helperId, sendId: `waiting-teammate-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => dumpOf(helperDir()).length, { timeout: 30000 }).toBe(before + 1);
    // BEHAVIOUR W1: the words stand in the room, so the teammate reads them, whole and without a note
    expect(dumpOf(helperDir()).at(-1)!.text.includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    expect(noteOf(room.threadId, (await line())!.id)).toBe(null);
    finishElsewhere();
    await expect.poll(() => idleOf(botId), { timeout: 30000 }).toBe(true);
  }, 150000);

  /** The answer's own turn refuses at its usage limit before it does anything (the fixture engine's `limit`): its send ends failed and
   * unsubmitted, its line stays in the room. A teammate's turn then reads the room. */
  const failedAnswerThenTeammate = async (first: () => Promise<void>) => {
    await first();
    const made = await api("POST", "/api/bots", { name: "Coordinator", modelSelection: { instanceId: "steers", model: "ask-1" } });
    const bot = made.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const helper = await api("POST", "/api/bots", { name: "Reviewer", modelSelection: { instanceId: "helpers", model: "ask-1" } });
    const helperId = (helper.body.bot as { id: string }).id;
    expect((await api("PATCH", `/api/bots/${helperId}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const project = await api("POST", "/api/projects", { clientId: "withheldd-failed", purpose: "TestBed", mode: "bots", members: [bot.id, helperId], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const { id: groupId, threadId } = project.body.group as { id: string; threadId: string };
    const idleOf = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === id)?.busy === false;
    writeFileSync(join(askDir(), "hold"), "");
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "make a dummy file, ask me first", responderId: bot.id, sendId: `withheldd-failed-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15000 }).toBe(true);
    const turnId = readFileSync(join(askDir(), "live"), "utf8");
    await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15000 }).toBe(true);
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(CONFIRM) });
    expect(asked.status).toBe(201);
    const askedBody = await asked.json() as { messageId: string };
    const card = (await messages(threadId)).find((message) => message.id === askedBody.messageId)!;
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", answers: [{ id: "q1", selected: [ANSWER_TEXT] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    writeFileSync(join(askDir(), "limit"), "");
    rmSync(join(askDir(), "hold"), { force: true });
    writeFileSync(join(askDir(), "release"), turnId);
    let lineId = "";
    await expect.poll(async () => (lineId = (await messages(threadId)).find((message) => message.role === "user" && message.sendId === `ask-${card.id}`)?.id ?? ""), { timeout: 30000 }).not.toBe("");
    await expect.poll(() => idleOf(bot.id), { timeout: 30000 }).toBe(true);
    // the state the limit leaves: the send ended without reaching the engine, its line kept out of the replay
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      await expect.poll(() => db.prepare("SELECT a.phase AS phase, a.delivery AS delivery FROM send_replay_exclusions e JOIN send_attempts a ON a.attempt_id=e.attempt_id WHERE e.thread_id=? AND e.message_id=?").get(threadId, lineId), { timeout: 15000 }).toMatchObject({ phase: "terminal", delivery: "not_submitted" });
    } finally { db.close(); }
    const before = dumpOf(helperDir()).length;
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "Reviewer, what is left?", responderId: helperId, sendId: `withheldd-failed-teammate-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => dumpOf(helperDir()).length, { timeout: 30000 }).toBe(before + 1);
    const later = dumpOf(helperDir()).at(-1)!.text;
    expect(later.includes("Reviewer, what is left?")).toBe(true);
    // BEHAVIOUR R3: words whose send never reached an engine are not read by a later turn as if the owner had sent them
    expect(later.includes(`User: ${ANSWER_TEXT}\n`)).toBe(false);
    await expect.poll(() => idleOf(helperId), { timeout: 30000 }).toBe(true);
  };

  it("R3 in a room where memory was never on: a card answer whose send failed before reaching the engine stays out of a later turn", async () => {
    await failedAnswerThenTeammate(memoryOff);
  }, 150000);

  it("R3 with memory on: a card answer whose send failed before reaching the engine stays out of a later turn", async () => {
    await failedAnswerThenTeammate(async () => {});
  }, 150000);

  it("continuation: a card answered after the asking turn ended is read as written by the turn that resumes it, and never noted", async () => {
    const made = await api("POST", "/api/bots", { name: "Coordinator", modelSelection: { instanceId: "steers", model: "ask-1" } });
    const bot = made.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const project = await api("POST", "/api/projects", { clientId: "withheldd-after", purpose: "TestBed", mode: "bots", members: [bot.id], leadBotId: bot.id });
    expect(project.status, JSON.stringify(project.body)).toBe(200);
    const { id: groupId, threadId } = project.body.group as { id: string; threadId: string };
    const turns = () => dump().filter((row) => !row.steer && row.threadId === threadId);
    const idle = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false;
    writeFileSync(join(askDir(), "hold"), "");
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "make a dummy file, ask me first", responderId: bot.id, sendId: `withheldd-after-${Date.now()}-pad` })).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 15000 }).toBe(true);
    const turnId = readFileSync(join(askDir(), "live"), "utf8");
    await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15000 }).toBe(true);
    const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
    const asked = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(CONFIRM) });
    expect(asked.status).toBe(201);
    const askedBody = await asked.json() as { messageId: string };
    rmSync(join(askDir(), "hold"), { force: true });
    writeFileSync(join(askDir(), "release"), turnId);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const card = (await messages(threadId)).find((message) => message.id === askedBody.messageId)!;
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "answer", answers: [{ id: "q1", selected: [ANSWER_TEXT] }] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await expect.poll(() => turns().length, { timeout: 30000 }).toBe(2);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const line = (await messages(threadId)).find((message) => message.role === "user" && message.text === ANSWER_TEXT);
    const own = turns()[1]!.text;
    // BEHAVIOUR: the turn the answer starts reads the owner's words, never the withheld stand-in, and the row is never noted
    expect(own.includes(ROOM_REPLY_WITHHELD)).toBe(false);
    expect(own.includes(ANSWER_TEXT)).toBe(true);
    // the room transcript itself carries the owner's line as written, not only the turn's own input after it
    expect(own.includes(`User: ${ANSWER_TEXT}\n`)).toBe(true);
    expect(line, "the card answer's line is in the room").toBeTruthy();
    expect(noteOf(threadId, line!.id)).toBe(null);
  }, 150000);


});
