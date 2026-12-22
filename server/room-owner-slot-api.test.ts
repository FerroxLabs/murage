// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H60o (MAIN-RULING on the owner room slot): the owner's own message never
// waits behind bot work, in a room as in a direct send. Routine runs hold all
// three threads of the room's responder; the owner's own hop-0 room words take
// the same one reserved slot above the thread ceiling (work-admission.ts step
// 8), a second owner room message while that slot is taken queues as before,
// and a teammate's @mention (hop 1, bot words) never takes it.
//
// Real server, the repository's fake Claude CLI (every turn's dump is logged),
// one room from before the turn engine so the one-hop @mention chain runs.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { SpendGateRefusal } from "./spend-gate.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const MENTION = "__fixture_mention_teammates__";
const HOLD = "__fixture_hold_authority__";
// the room setup's one read after the spend gate (runGroupMemberTurnDispatch: beginTurnLineage's startGeneration), as "index.ts:<line>:"
const SPEND_SITE = `index.ts:${readFileSync(join(process.cwd(), "server/index.ts"), "utf8").split("\n").findIndex((line) => line.includes("startGeneration: store.taskByThread(bot.id, threadId)")) + 1}:`;
let fixture: VerificationServer, headers: Record<string, string>;
let lead: { id: string }, second: { id: string; threadId: string };
let legacy: { id: string; threadId: string }, roomA: { id: string; threadId: string }, roomB: { id: string; threadId: string };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const refreshProof = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
type Turn = { botId: string | null; threadId: string | null; pid: number; prompt: string };
const turns = (): Turn[] => existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").filter(Boolean).map((line): Turn => {
  const dump = withTurnSecrets(JSON.parse(line));
  const agents = dump.mcpConfig?.mcpServers?.agents?.env ?? {};
  return { botId: agents.MURAGE_BOT_ID ?? null, threadId: agents.MURAGE_THREAD_ID ?? null, pid: dump.pid, prompt: typeof dump.prompt === "string" ? dump.prompt : JSON.stringify(dump.prompt) };
}) : [];
const ran = (label: string) => turns().some((turn) => turn.prompt.includes(label));
const secondRanIn = (threadId: string, from: number) => turns().slice(from).some((turn) => turn.botId === second.id && turn.threadId === threadId);
const openRequests = async (groupId: string) => (await api("GET", `/api/groups/${groupId}/requests?open=1`)).body.requests as any[];
const queuedFor = async (groupId: string, fromKind: string) => (await openRequests(groupId)).some((request) => request.verb === "room_turn" && request.toBotId === second.id && request.fromKind === fromKind && request.state === "queued");
const idle = async (groupId: string) => { const state = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === groupId); return Boolean(state) && !state.working && !state.busyBotId && (await openRequests(groupId)).length === 0; };
const dbRun = (sql: string, ...args: Array<string | number | null>) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); db.prepare(sql).run(...args); } finally { db.close(); }
};
/** Queues one card run for `card` on Second as a 1.0.25 store left it. The owner's Start answers BOARDS_REPLACED in 1.0.26 (MAIN :31927),
 *  but a queued card run still starts (P04d, MAIN 2026-12-16 15:16Z, ruling 17:25Z (3)); a card create then pumps the executor. */
const queueCardRun = async (project: { id: string; threadId: string }, card: { id: string; attempt: number }) => {
  const id = `dsh-run-${card.id}`;
  dbRun(`INSERT INTO room_requests(id,root_id,group_id,work_item_id,project_goal_id,verb,from_kind,to_bot_id,origin,root_thread_id,audience_fingerprint,not_owner_audience,unattended,
    admission_key,state,created_at,card_generation,attempt) VALUES(?,?,?,?,?,'assign','owner',?,'desktop',?,'owner',0,0,?,'queued',?,1,?)`,
    id, id, project.id, card.id, `goal-${project.id}`, second.id, project.threadId, id, Date.now(), card.attempt);
  expect((await api("POST", `/api/groups/${project.id}/board/cards`, { clientId: `${id}-pump`, title: "Wake the card executor" })).status).toBe(200);
};
const routineRun = async (runId: string) => (await api("GET", "/api/routines")).body.runs.find((run: any) => run.id === runId);

/** n manual routine runs on Second, each holding one of its threads; returns their cleanup. */
async function busy(n: number, label: string) {
  const runs: { routineId: string; runId: string }[] = [];
  const release = async () => { for (const { routineId, runId } of runs) { await api("POST", `/api/routine-runs/${runId}/cancel`); await api("DELETE", `/api/routines/${routineId}`); } };
  try {
    for (let i = 1; i <= n; i++) {
      const routine = (await api("POST", "/api/routines", { name: `${label} ${i}`, prompt: `${HOLD} ${label}-${i}`, botId: second.id, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false })).body.routine;
      expect(routine?.id).toBeTruthy();
      const started = await api("POST", `/api/routines/${routine.id}/run`);
      expect(started.status).toBe(201);
      runs.push({ routineId: routine.id, runId: started.body.run.id });
      await expect.poll(() => ran(`${label}-${i}`), { timeout: 15000 }).toBe(true);
    }
    for (const { runId } of runs) expect((await routineRun(runId)).status).toBe("running");
  } catch (error) { await release(); throw error; }
  return { runs, release };
}

posixOnly("H60o the owner's own room message takes the one reserved slot", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      dumpLog: true,
      instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const data=process.env.MURAGE_DATA_DIR;
      const file=path.join(data,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.verification.environment={...(cfg.instances.verification.environment??{}),
        FAKE_CLAUDE_DUMP_EACH_TURN:'1',
        FAKE_CLAUDE_MENTION_MARKER:${JSON.stringify(MENTION)},
        FAKE_CLAUDE_MENTION_REPLY:'@Second, over to you.',
      };
      fs.writeFileSync(file,JSON.stringify(cfg));
      // A room named "Legacy" reads as a channel from before the turn engine,
      // so the boot marks it and the one-hop @mention chain runs there.
      // "dsh-prep-hold-<threadId>": a room member's dispatch holds at its thread load (store.prepareThread, index.ts runGroupMemberTurnDispatch)
      // while the file exists, writing "<file>.waiting" once held; the server's own Store class, patched before it loads
      const {Store}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      // Observe the exact row queued for Second before another turn can read it.
      const {botRowOf,botViewer,queuedRoomSource}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/bot-read.ts")).href)});
      const {database}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const byId=Store.prototype.messageById;
      Store.prototype.messageById=function(threadId,...args){
        const row=byId.call(this,threadId,...args);
        if(row?.text==="dsh-room-owner-next" && new Error().stack.includes("queueRoomMemberTurn")){
          const member=this.groupByThread(threadId).memberIds[0];
          queueMicrotask(()=>{
            const admitted=botRowOf(row,botViewer(member))?.text===row.text;
            const db=database();
            const queued=db.prepare("SELECT source_message_id, payload_text FROM room_requests WHERE verb='room_turn' AND state='queued' AND target_thread_id=?").get(threadId);
            const kept=queued?.source_message_id===row.id && queued.payload_text===row.text;
            const foreign=admitted && queuedRoomSource(db,this,member,threadId,row.id,"");
            const chat=this.bot(member).threadId;
            const greeting=this.messagesFor(chat).find(m=>m.murageLine && m.text);
            const classified=admitted && greeting && queuedRoomSource(db,this,member,chat,greeting.id,undefined);
            fs.writeFileSync(path.join(data,"queue-admission"),JSON.stringify({admitted,kept,
              isolated:foreign?.id===row.id && foreign.text===undefined,
              projected:!!greeting && classified?.id===greeting.id && classified.text!==greeting.text}));
          });
        }
        return row;
      };
      const prepare=Store.prototype.prepareThread;
      Store.prototype.prepareThread=function(threadId){
        const hold=path.join(data,'dsh-prep-hold-'+threadId);
        if(!fs.existsSync(hold)||!String(new Error().stack).includes('runGroupMemberTurnDispatch'))return prepare.call(this,threadId);
        fs.writeFileSync(hold+'.waiting','');
        return new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(hold))return;clearInterval(poll);resolve(prepare.call(this,threadId));},20);});
      };
      // "dsh-spend-refuse-<threadId>": once, the spend gate's own refusal (SpendGateRefusal, as spendGate.admitStart's verdict throws it) at
      // the room setup's one taskByThread read after the gate (${SPEND_SITE}), so the turn was admitted and ends "spend_held"; writes
      // "<file>.thrown". The fixture bots are not Flux bots, so the gate itself never holds them.
      const {SpendGateRefusal}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/spend-gate.ts")).href)});
      const taskByThread=Store.prototype.taskByThread;
      Store.prototype.taskByThread=function(botId,threadId){
        const refuse=path.join(data,'dsh-spend-refuse-'+threadId);
        if(fs.existsSync(refuse)&&String(new Error().stack).includes(${JSON.stringify(SPEND_SITE)})){fs.rmSync(refuse);fs.writeFileSync(refuse+'.thrown','');throw new SpendGateRefusal([{kind:'limit'}]);}
        return taskByThread.call(this,botId,threadId);
      };
      const groups=path.join(data,'groups.json');
      if(fs.existsSync(groups)){const raw=JSON.parse(fs.readFileSync(groups,'utf8'));for(const group of raw)if(group.name==='Legacy')delete group.mentionChain;fs.writeFileSync(groups,JSON.stringify(raw));}
    ` });
    await refreshProof();
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
    const made = [] as Array<{ id: string; threadId: string }>;
    for (const name of ["Lead", "Second"]) {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: models[0].id } });
      expect(created.status).toBe(201);
      expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      made.push(created.body.bot);
    }
    [lead, second] = made;
    const room = async (name: string, memberIds: string[], responder: string) => {
      const created = await api("POST", "/api/groups", { name, memberIds, setup: { bulletin: "", defaultResponder: { kind: "member", botId: responder } } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.group as { id: string; threadId: string };
    };
    legacy = await room("Legacy", [lead.id, second.id], lead.id);
    roomA = await room("Owner room A", [second.id], second.id);
    roomB = await room("Owner room B", [second.id], second.id);
    await fixture.restart();
    await refreshProof();
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  it("control: with two threads busy the owner's room message starts at once", async () => {
    const { release } = await busy(2, "dsh-ctl");
    try {
      expect((await api("POST", `/api/groups/${roomA.id}/messages`, { text: "dsh-ctl-now" })).status).toBeLessThan(300);
      await expect.poll(() => ran("dsh-ctl-now"), { timeout: 15000 }).toBe(true);
    } finally { await release(); }
  }, 90000);

  it("a teammate's @mention (hop 1) to a responder at its thread ceiling queues; it never takes the owner's slot", async () => {
    const { release } = await busy(3, "dsh-hop");
    const from = turns().length;
    try {
      expect((await api("POST", `/api/groups/${legacy.id}/messages`, { text: `${MENTION} dsh-hop-plan` })).status).toBe(202);
      // Lead answered with its @mention of Second; Second either started (wrong) or was queued as the bot's turn
      await expect.poll(async () => secondRanIn(legacy.threadId, from) || await queuedFor(legacy.id, "bot"), { timeout: 30000 }).toBe(true);
      expect(turns().slice(from).some((turn) => turn.botId === lead.id && turn.threadId === legacy.threadId)).toBe(true);
      expect(secondRanIn(legacy.threadId, from)).toBe(false);
      expect(await queuedFor(legacy.id, "bot")).toBe(true);
    } finally { await release(); }
    // once a thread is free the queued mention runs, as before
    await expect.poll(() => secondRanIn(legacy.threadId, from), { timeout: 30000 }).toBe(true);
    await expect.poll(() => idle(legacy.id), { timeout: 30000 }).toBe(true);
  }, 120000);

  it("gate: with all three threads busy the owner's room message starts at once; a second one while the slot is taken queues", async () => {
    const { runs, release } = await busy(3, "dsh-busy");
    const from = turns().length;
    try {
      const sent = await api("POST", `/api/groups/${roomA.id}/messages`, { text: `${HOLD} dsh-room-owner-now` });
      expect(sent.status).toBeLessThan(300);
      await expect.poll(() => ran("dsh-room-owner-now"), { timeout: 15000 }).toBe(true);
      for (const { runId } of runs) expect((await routineRun(runId)).status).toBe("running");
      // the one reserved slot is taken: the owner's next room message waits, as today
      expect((await api("POST", `/api/groups/${roomB.id}/messages`, { text: "dsh-room-owner-next" })).status).toBeLessThan(300);
      await expect.poll(() => queuedFor(roomB.id, "owner"), { timeout: 15000 }).toBe(true);
      expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "queue-admission"), "utf8")))
        .toEqual({ admitted: true, kept: true, isolated: true, projected: true });
      expect(secondRanIn(roomB.threadId, from)).toBe(false);
      // nor does the owner's direct send on a free thread take a second slot above the ceiling (one reserved slot, ruling (a))
      const free = (await api("POST", `/api/bots/${second.id}/tasks`, { title: "Owner direct thread" })).body.task;
      expect((await api("POST", `/api/bots/${second.id}/messages`, { threadId: free.threadId, text: "dsh-direct-waits" })).status).toBe(202);
      const directStarted = await expect.poll(() => ran("dsh-direct-waits"), { timeout: 8000 }).toBe(true).then(() => true, () => false);
      expect(directStarted).toBe(false);
      // the owner's first room turn ends: the queued one is started by the room dispatcher in the freed slot, the three still running
      const held = turns().find((turn) => turn.prompt.includes("dsh-room-owner-now"))!;
      writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
      await expect.poll(() => ran("dsh-room-owner-next"), { timeout: 30000 }).toBe(true);
      for (const { runId } of runs) expect((await routineRun(runId)).status).toBe("running");
    } finally {
      await release();
    }
  }, 120000);

  // OPUS/FABLE/ASTRA High on c44ed742c9 (ruling (a), one reserved slot): the room dispatcher retries a queued owner room message by taking
  // the reserved room slot at once (room-dispatcher.ts claim) and runs it behind the room's queue and its own setup; in that gap the bot
  // must already count as busy in a room, so the owner's direct send waits instead of taking the direct reserved slot as well (3 + 2)
  it("while a retried owner room message holds the reserved slot in its setup, the owner's direct send does not take a second one", async () => {
    const { runs, release } = await busy(3, "dsh-win");
    const hold = join(fixture.info.dataDir, `dsh-prep-hold-${roomB.threadId}`);
    try {
      const sent = await api("POST", `/api/groups/${roomA.id}/messages`, { text: `${HOLD} dsh-win-room-a` });
      expect(sent.status).toBeLessThan(300);
      await expect.poll(() => ran("dsh-win-room-a"), { timeout: 15000 }).toBe(true);
      expect((await api("POST", `/api/groups/${roomB.id}/messages`, { text: "dsh-win-room-b" })).status).toBeLessThan(300);
      await expect.poll(() => queuedFor(roomB.id, "owner"), { timeout: 15000 }).toBe(true);
      // the first room turn ends: the dispatcher retries room B in the freed reserved slot, and its setup is held at the thread load
      writeFileSync(hold, "");
      const held = turns().find((turn) => turn.prompt.includes("dsh-win-room-a"))!;
      writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
      await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 30000 }).toBe(true);
      for (const { runId } of runs) expect((await routineRun(runId)).status).toBe("running");
      const free = (await api("POST", `/api/bots/${second.id}/tasks`, { title: "Owner direct thread in the gap" })).body.task;
      expect((await api("POST", `/api/bots/${second.id}/messages`, { threadId: free.threadId, text: "dsh-win-direct" })).status).toBe(202);
      const directStarted = await expect.poll(() => ran("dsh-win-direct"), { timeout: 8000 }).toBe(true).then(() => true, () => false);
      expect(directStarted).toBe(false);
      // let the room turn go: it runs, as before
      rmSync(hold, { force: true });
      await expect.poll(() => ran("dsh-win-room-b"), { timeout: 30000 }).toBe(true);
    } finally {
      rmSync(hold, { force: true });
      await release();
    }
    // with the threads free the owner's direct message runs
    await expect.poll(() => ran("dsh-win-direct"), { timeout: 30000 }).toBe(true);
  }, 150000);

  // ASTRA pass 1 (b30c84bbb0): a calendar kickoff is hop 0 for the owner's audience but carries no proven owner origin (server words,
  // deliverCalendarCall -> startGroupTurn with no origin), so a member at its thread ceiling queues; it never takes the owner's slot
  it("a calendar kickoff to a member at its thread ceiling queues; server words never take the owner's slot", async () => {
    const { runs, release } = await busy(3, "dsh-cal");
    const from = turns().length;
    let roomId: string | undefined;
    try {
      const made = await api("POST", "/api/calendar-calls", { name: "dsh calendar", description: "dsh-cal-kickoff", botIds: [lead.id, second.id], schedule: { type: "once", at: Date.now() }, durationMinutes: 30 });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      // the kickoff fell due and Lead (free) answered it in the call's room
      await expect.poll(async () => (roomId = (await api("GET", "/api/calendar-calls")).body.calls.find((call: any) => call.id === made.body.call.id)?.roomId) !== undefined && ran("dsh-cal-kickoff"), { timeout: 30000 }).toBe(true);
      const room = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === roomId);
      const secondQueued = async () => (await openRequests(roomId!)).some((request) => request.verb === "room_turn" && request.toBotId === second.id && request.state === "queued");
      // Second either started on the kickoff (wrong) or was queued
      await expect.poll(async () => secondRanIn(room.threadId, from) || await secondQueued(), { timeout: 15000 }).toBe(true);
      expect(secondRanIn(room.threadId, from)).toBe(false);
      expect(await secondQueued()).toBe(true);
      for (const { runId } of runs) expect((await routineRun(runId)).status).toBe("running");
    } finally { await release(); }
    // once a thread is free the queued kickoff runs, as before
    await expect.poll(async () => secondRanIn((await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === roomId)?.threadId, from), { timeout: 30000 }).toBe(true);
  }, 120000);

  // ASTRA 2a5851217d High (index.ts runGroupMemberTurnDispatch room admission): a server-written continuation (the owner's credential
  // card answer -> dispatchSecretResume -> runGroupMemberTurn hop 0 with its own prompt) is not the owner's own room words, even when the
  // room's newest user line is the owner's; a member at its thread ceiling never starts it in the owner's slot, and the refused resume goes
  // back to its card (resumed false, the refusal line) instead of a queued owner room turn (which inherits the owner's origin, or is lost)
  it("a credential-card resume in a room, to a member at its thread ceiling, never takes the owner's slot", async () => {
    const roomC = (await api("POST", "/api/groups", { name: "Owner room C", memberIds: [second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: second.id } } })).body.group as { id: string; threadId: string };
    expect(roomC?.threadId).toBeTruthy();
    expect((await api("POST", `/api/groups/${roomC.id}/messages`, { text: `${HOLD} dsh-sec-room` })).status).toBeLessThan(300);
    await expect.poll(() => ran("dsh-sec-room"), { timeout: 15000 }).toBe(true);
    // the owner's room turn asks for a key through the real tool route, with that turn's own capability
    const opened = turns().find((turn) => turn.prompt.includes("dsh-sec-room"))!;
    const token = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map((line) => withTurnSecrets(JSON.parse(line))).find((dump) => dump.pid === opened.pid)?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
    expect(token).toBeTruthy();
    const card = await fetch(`${fixture.info.url}/api/internal/request-credential`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fromBotId: second.id, fromThreadId: roomC.threadId, credentialId: "xaiApiKey", reason: "Needed for the fixture." }) });
    const cardBody = await card.json() as any;
    expect(card.status, JSON.stringify(cardBody)).toBe(201);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(opened.pid)), "finish");
    await expect.poll(() => idle(roomC.id), { timeout: 30000 }).toBe(true);
    // three project rooms with Second as a worker, one owner card each: a project card run is the one start that does not wait for a
    // member's room operation (startTurn projectCardRun, index.ts room_busy check), so it can fill Second's three threads
    const projects: { id: string; threadId: string }[] = [];
    for (let i = 1; i <= 3; i++) {
      const made = (await api("POST", "/api/groups", { name: `dsh project ${i}`, memberIds: [lead.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group as { id: string; threadId: string };
      expect((await api("PATCH", `/api/groups/${made.id}`, { channelProject: { goal: `dsh goal ${i}` } })).status).toBe(200);
      dbRun("INSERT INTO project_goals (id, group_id, title, criteria, state, created_at, started_at, review) VALUES (?, ?, 'Ship', ?, 'working', 1, 1, 0)", `goal-${made.id}`, made.id,
        JSON.stringify([{ id: "k1", text: "It ships", setBy: "owner", proposed: false, met: false }]));
      projects.push(made);
    }
    // the resume is dispatched while Second is free (dispatchSecretResume parks it while any thread works) and is held at its thread
    // load, before the room admission; meanwhile the three card runs fill all three threads
    const hold = join(fixture.info.dataDir, `dsh-prep-hold-${roomC.threadId}`);
    writeFileSync(hold, "");
    const from = turns().length;
    const cardTurns = () => turns().slice(from).filter((turn) => turn.botId === second.id && turn.threadId !== roomC.threadId && turn.prompt.includes("dsh-card-"));
    try {
      const dismissed = await api("POST", `/api/bots/${second.id}/secret-cards/${cardBody.messageId}/dismiss`, { threadId: roomC.threadId });
      expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
      await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 30000 }).toBe(true);
      for (const [index, project] of projects.entries()) {
        const created = await api("POST", `/api/groups/${project.id}/board/cards`, { clientId: `dsh-card-${index}`, goalId: `goal-${project.id}`, title: `${HOLD} dsh-card-${index}`, assigneeBotId: second.id });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        await queueCardRun(project, created.body.card);
      }
      await expect.poll(() => cardTurns().length, { timeout: 30000 }).toBe(3);
      rmSync(hold, { force: true });
      // the resume reaches the room admission with the three card runs holding the threads: it must not start a fourth turn
      const resumed = await expect.poll(() => secondRanIn(roomC.threadId, from), { timeout: 10000 }).toBe(true).then(() => true, () => false);
      expect(resumed).toBe(false);
      expect(cardTurns()).toHaveLength(3);
      // and it is not lost. MAIN-RULING :28378 (a): a member busy at admission is a temporary wait the owner already asked through, so the
      // resume is held on its own card (M306 queueMember), never failed back and never queued as an owner room turn
      const heldItems = (): any[] => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8"))
        .find((group: any) => group.id === roomC.id)?.tasks?.find((task: any) => task.threadId === roomC.threadId)?.heldContinuations ?? [];
      expect(heldItems().map((item: any) => ({ cardId: item.cardId, linked: Boolean(item.requestId), error: item.error ?? null })))
        .toEqual([{ cardId: cardBody.messageId, linked: false, error: null }]);
      expect((await openRequests(roomC.id)).filter((request) => request.verb === "room_turn" && request.toBotId === second.id)).toEqual([]);
      const secret = (await api("GET", `/api/threads/${roomC.threadId}/messages?limit=200`)).body.messages.find((message: any) => message.id === cardBody.messageId)?.secret;
      expect({ dismissed: secret?.dismissed, error: secret?.error ?? null }).toEqual({ dismissed: true, error: null });
      // once Second frees, the held resume is delivered in room C exactly once and nothing stays held
      for (const turn of cardTurns()) writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
      const resumesInC = () => turns().slice(from).filter((turn) => turn.botId === second.id && turn.threadId === roomC.threadId && turn.prompt.includes("Murage credential update:"));
      await expect.poll(() => resumesInC().length, { timeout: 30000 }).toBe(1);
      for (const turn of resumesInC()) writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
      await expect.poll(() => idle(roomC.id), { timeout: 30000 }).toBe(true);
      expect({ resumes: resumesInC().length, held: heldItems().length }).toEqual({ resumes: 1, held: 0 });
    } finally {
      rmSync(hold, { force: true });
      for (const turn of cardTurns()) writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
      for (const project of projects) await api("POST", `/api/groups/${project.id}/project/control/stop`, {});
    }
  }, 150000);

  // ASTRA e80b432b20 High (index.ts runGroupMemberTurnDispatch, settle of a "spend_held" start): a credential-card resume ADMITTED under the
  // ceiling records its room_turn row as the owner's (fromKind owner, the owner root's origin); when the spend gate then refuses the start,
  // that row must not be requeued, or the dispatcher's retry reads it as the owner's own words and starts it in the owner's slot above the
  // ceiling (running the owner line, not the resume). The refusal goes back to the card instead (resumed false, the gate's own line).
  it("a credential-card resume refused by the spend gate after admission is never retried in the owner's slot", async () => {
    const roomD = (await api("POST", "/api/groups", { name: "Owner room D", memberIds: [second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: second.id } } })).body.group as { id: string; threadId: string };
    expect(roomD?.threadId).toBeTruthy();
    expect((await api("POST", `/api/groups/${roomD.id}/messages`, { text: `${HOLD} dsh-spend-room` })).status).toBeLessThan(300);
    await expect.poll(() => ran("dsh-spend-room"), { timeout: 15000 }).toBe(true);
    const opened = turns().find((turn) => turn.prompt.includes("dsh-spend-room"))!;
    const token = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map((line) => withTurnSecrets(JSON.parse(line))).find((dump) => dump.pid === opened.pid)?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN;
    expect(token).toBeTruthy();
    const card = await fetch(`${fixture.info.url}/api/internal/request-credential`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fromBotId: second.id, fromThreadId: roomD.threadId, credentialId: "xaiApiKey", reason: "Needed for the fixture." }) });
    const cardBody = await card.json() as any;
    expect(card.status, JSON.stringify(cardBody)).toBe(201);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(opened.pid)), "finish");
    await expect.poll(() => idle(roomD.id), { timeout: 30000 }).toBe(true);
    const projects: { id: string; threadId: string }[] = [];
    for (let i = 1; i <= 3; i++) {
      const made = (await api("POST", "/api/groups", { name: `dsh spend project ${i}`, memberIds: [lead.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group as { id: string; threadId: string };
      expect((await api("PATCH", `/api/groups/${made.id}`, { channelProject: { goal: `dsh spend goal ${i}` } })).status).toBe(200);
      dbRun("INSERT INTO project_goals (id, group_id, title, criteria, state, created_at, started_at, review) VALUES (?, ?, 'Ship', ?, 'working', 1, 1, 0)", `goal-${made.id}`, made.id,
        JSON.stringify([{ id: "k1", text: "It ships", setBy: "owner", proposed: false, met: false }]));
      projects.push(made);
    }
    // Second is free, so the resume is admitted under the ceiling; past the spend gate its start is refused (the seam above)
    const refuse = join(fixture.info.dataDir, `dsh-spend-refuse-${roomD.threadId}`);
    writeFileSync(refuse, "");
    const from = turns().length;
    const cardTurns = () => turns().slice(from).filter((turn) => turn.botId === second.id && turn.threadId !== roomD.threadId && turn.prompt.includes("dsh-spend-card-"));
    try {
      const dismissed = await api("POST", `/api/bots/${second.id}/secret-cards/${cardBody.messageId}/dismiss`, { threadId: roomD.threadId });
      expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
      await expect.poll(() => existsSync(`${refuse}.thrown`), { timeout: 30000 }).toBe(true);
      const refusedAt = Date.now();
      // then three project card runs fill all three of Second's threads
      for (const [index, project] of projects.entries()) {
        const created = await api("POST", `/api/groups/${project.id}/board/cards`, { clientId: `dsh-spend-card-${index}`, goalId: `goal-${project.id}`, title: `${HOLD} dsh-spend-card-${index}`, assigneeBotId: second.id });
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        await queueCardRun(project, created.body.card);
      }
      await expect.poll(() => cardTurns().length, { timeout: 30000 }).toBe(3);
      // past the spend park's first retry (30 s, room-requests.ts retainedBackoffMs) the next room event pumps the dispatcher: the owner's
      // own message in the Legacy room, answered by Lead. No fourth turn in room D, and no owner room turn left there to run later.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, refusedAt + 31000 - Date.now())));
      expect((await api("POST", `/api/groups/${legacy.id}/messages`, { text: "dsh-spend-pump" })).status).toBeLessThan(300);
      await expect.poll(() => ran("dsh-spend-pump"), { timeout: 15000 }).toBe(true);
      const retried = await expect.poll(() => secondRanIn(roomD.threadId, from), { timeout: 15000 }).toBe(true).then(() => true, () => false);
      expect(retried).toBe(false);
      expect(cardTurns()).toHaveLength(3);
      expect((await openRequests(roomD.id)).filter((request) => request.verb === "room_turn" && request.toBotId === second.id)).toEqual([]);
      // the refusal is the card's: it did not resume, with the spend gate's own line
      const secret = (await api("GET", `/api/threads/${roomD.threadId}/messages?limit=200`)).body.messages.find((message: any) => message.id === cardBody.messageId)?.secret;
      expect(secret).toMatchObject({ dismissed: true, resumed: false, error: new SpendGateRefusal([{ kind: "limit" }]).message });
    } finally {
      rmSync(refuse, { force: true });
      for (const turn of cardTurns()) writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
      for (const project of projects) await api("POST", `/api/groups/${project.id}/project/control/stop`, {});
    }
  }, 180000);
});
