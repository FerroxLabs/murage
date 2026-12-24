// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.3 revoke storm: on 1.0.2, 122 receipt flips made 122 audience-only revoke jobs, and while they were pending every room turn failed
// with MEMORY_CONTEXT_REVOKED. M1: the room fence judges the room's own prefix by content when the turn answers only to the owner (as direct
// chat and routines already did). M2: a refusal during dispatch that the submission boundary proved unwritten ends in the last rebuild
// (fresh session, no memory frame, no working context), as a late refusal always did. These run the real server with the fixture engine
// (server/testing/fake-late-terminal-driver.ts) over a data dir that 1.0.2 left with 122 legacy audience jobs (a frontier node that does not
// parse). Since revoke-simple (DESIGN-REVOKE-SIMPLE-1026 UPGRADE steps 1-2; database.ts settleOlderBuildRevokes, ported by 1cc736932d) the
// open settles them: every one ends 'done' and no pending window is left, so the turns below run on a file that held the storm's backlog.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";

const LEGACY_JOBS = 122;
const FIRST_LEGACY_ID = 700001;
let fixture: VerificationServer, headers: Record<string, string>;
let keepDump: string, plainDump: string, unknownDump: string, unknownGate: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok).toBe(true);
  return await response.json() as any;
};
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const rowsOf = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const log = () => existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8") : "";
const count = (text: string, needle: string) => text.split(needle).length - 1;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const isReply = (message: any) => message.role === "bot" && message.kind === "text" && message.text === "Hello from late";
const replies = async (threadId: string) => (await messages(threadId)).filter(isReply).length;
const errorLines = (all: any[]) => all.filter(message => String(message.tool?.name ?? "").startsWith("error:")).map(message => String(message.tool.name));
const botIdle = async (botId: string) => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId)?.busy !== true;
const newBot = async (name: string, instanceId: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
};
const newRoom = async (name: string, botId: string) => (await api("POST", "/api/groups", { name, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as { id: string; threadId: string };
/** One owner turn, answered: the reply lands and the bot is idle again. */
const turn = async (botId: string, threadId: string, text: string, room?: { id: string }) => {
  const before = await replies(threadId);
  await api("POST", room ? `/api/groups/${room.id}/messages` : `/api/bots/${botId}/messages`, { threadId, text });
  await expect.poll(async () => await replies(threadId), { timeout: 60000 }).toBe(before + 1);
  await expect.poll(async () => await botIdle(botId), { timeout: 15000 }).toBe(true);
};
/** The same owner turn, its readiness returned instead of thrown: the test's single outcome assertion checks every turn's. */
const settle = async (botId: string, threadId: string, text: string, room: { id: string }) => {
  const before = await replies(threadId);
  await api("POST", `/api/groups/${room.id}/messages`, { threadId, text });
  const replied = await expect.poll(async () => await replies(threadId), { timeout: 60000 }).toBe(before + 1).then(() => true, () => false);
  const idle = await expect.poll(async () => await botIdle(botId), { timeout: 15000 }).toBe(true).then(() => true, () => false);
  return `${replied ? "replied" : "no reply"} ${idle ? "idle" : "busy"}`;
};
const READY = ["replied idle", "replied idle", "replied idle"];
const dbFile = () => join(fixture.info.dataDir, "messages.db");
const pendingLegacy = () => {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  // a legacy job is pending while it is active, or folded into a fold bulk that has not finished (1.0.3 REVOKE-FOLD-DESIGN: the backlog is one walk)
  try { return Number((db.prepare(`SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id BETWEEN ? AND ? AND (state='active' OR (state='folded' AND revoke_id IN
    (SELECT f.old_id FROM memory_revoke_fold f JOIN memory_revoke_jobs b ON b.revoke_id=f.bulk_id WHERE b.state IN ('active','seeding'))))`).get(FIRST_LEGACY_ID, FIRST_LEGACY_ID + LEGACY_JOBS - 1) as { n: number }).n); }
  finally { db.close(); }
};
/** What 1.0.2 left for 122 receipt flips: per receipt one audience-only job (kind receipt, cause receipt-revoked), its window over every thread
 * from a low lsn, and a frontier node the walk can never read. Idempotent. The server is restarted after it, so it reads the jobs afresh. */
const leaveLegacyJobs = async (clear: string[] = []) => {
  const db = new DatabaseSync(dbFile());
  db.exec("PRAGMA busy_timeout=10000");
  for (const threadId of clear) db.prepare("DELETE FROM messages WHERE thread_id=?").run(threadId);
  const root = JSON.stringify({ kind: "receipt", bundleId: "legacy-receipt", cause: "receipt-revoked" });
  const job = db.prepare("INSERT OR IGNORE INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'receipt',?,1,1,'mark','','active')");
  const audience = db.prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)");
  const pending = db.prepare("INSERT OR IGNORE INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('*',1,?)");
  const frontier = db.prepare("INSERT OR IGNORE INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,1,'{unreadable')");
  db.exec("BEGIN");
  for (let n = 0; n < LEGACY_JOBS; n++) {
    const id = FIRST_LEGACY_ID + n;
    job.run(id, root); audience.run(id); pending.run(id); frontier.run(id);
  }
  db.exec("COMMIT");
  db.close();
  await fixture.restart();
  await login();
};
/** The 122 planted jobs, ended 'done' by the open (UPGRADE step 1). */
const settledLegacy = () => {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id BETWEEN ? AND ? AND state='done'").get(FIRST_LEGACY_ID, FIRST_LEGACY_ID + LEGACY_JOBS - 1) as { n: number }).n); }
  finally { db.close(); }
};
/** The planted jobs' windows still in memory_deny_pending or memory_deny_pending_scope (UPGRADE step 2 deletes both). */
const legacyWindows = () => {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try { return Number((db.prepare("SELECT (SELECT count(*) FROM memory_deny_pending WHERE revoke_id BETWEEN ?1 AND ?2) + (SELECT count(*) FROM memory_deny_pending_scope WHERE revoke_id BETWEEN ?1 AND ?2) AS n").get(FIRST_LEGACY_ID, FIRST_LEGACY_ID + LEGACY_JOBS - 1) as { n: number }).n); }
  finally { db.close(); }
};
/** UPGRADE steps 1-2: the open after leaveLegacyJobs left every planted job 'done', none of them pending and none of their windows. */
const expectSettled = () => expect({ pending: pendingLegacy(), settled: settledLegacy(), windows: legacyWindows() }).toEqual({ pending: 0, settled: LEGACY_JOBS, windows: 0 });
const ensureLegacyJobs = async (clear: string[] = []) => { if (settledLegacy() < LEGACY_JOBS) await leaveLegacyJobs(clear); expectSettled(); };
/** An audience revoke still pending over every thread: the open settles the 122 legacy jobs (expectSettled), so a row that needs such a
 * window over its turns opens one the way a live bulk does while it seeds (revoke-commit.ts openBulkRevoke, audience-only as the legacy jobs
 * were, its '*' pending row from revoke-marker.ts markPending), and ends it when the row ends the way the product ends one
 * (activateBulkRevoke: 'done', its window gone), so no later row runs under it. */
const openPendingWindow = async () => {
  const { openBulkRevoke } = await import("./memory/revoke-commit.ts");
  const { markPending } = await import("./memory/revoke-marker.ts");
  const db = new DatabaseSync(dbFile());
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.exec("BEGIN IMMEDIATE");
    const id = openBulkRevoke(db, "receipt-revoked", true);
    markPending(db, id, "*", 1);
    db.exec("COMMIT");
    onTestFinished(() => closePendingWindow(id));
    return id;
  } finally { db.close(); }
};
/** [job state, '*' pending rows] of a window from openPendingWindow: ['seeding', 1] while it is still open. */
const windowState = (id: number) => {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try { return [db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(id)?.state, Number(db.prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE revoke_id=? AND thread_id='*'").get(id)?.n)]; }
  finally { db.close(); }
};
const closePendingWindow = async (id: number) => {
  const { activateBulkRevoke } = await import("./memory/revoke-commit.ts");
  const db = new DatabaseSync(dbFile());
  try {
    db.exec("PRAGMA busy_timeout=10000");
    db.exec("BEGIN IMMEDIATE");
    activateBulkRevoke(db, id);
    db.exec("COMMIT");
  } finally { db.close(); }
  expect(windowState(id)).toEqual(["done", 0]);
};

/** The direct cases' long chat: earlier owner questions, each answered, before the held turn (an edit forks after them, so they survive it). */
const EARLIER = 3;
const NEXT_OWNER_QUESTION = "the next owner question after the narrowing";
/** A thread's dispatch rows (FAKE_LATE_DUMP_CONTEXT), without the frame lines FAKE_LATE_DUMP_FRAME adds once the fence passed. */
const dispatches = (dump: string, threadId: string) => rowsOf(dump).filter(row => row.threadId === threadId && row.prompt !== true);
/** The native sessions a revoke denied on a thread (memory_deny_session). */
const deniedSessions = (threadId: string) => {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try { return (db.prepare("SELECT native_session FROM memory_deny_session WHERE thread_id=?").all(threadId) as Array<{ native_session: string }>).map(row => row.native_session); }
  finally { db.close(); }
};
/** Each native session of a thread with the last lsn its lineage reached (memory_session_lineage): a resumed session's grows. */
const sessionReach = (threadId: string) => {
  const db = new DatabaseSync(dbFile(), { readOnly: true });
  try { return new Map((db.prepare("SELECT native_session, last_lsn FROM memory_session_lineage WHERE thread_id=?").all(threadId) as Array<{ native_session: string; last_lsn: number }>).map(row => [row.native_session, Number(row.last_lsn)])); }
  finally { db.close(); }
};
/** MAIN-RULING :34984 on :34891 (3): ONE more owner question after the held turn ended, through POST /api/bots/:id/messages, released at its
 * hold n. Returns its dispatch row and how many of the chat's earlier replies (`an earlier question <k>` answered) the engine was given in
 * the frame captured after the fence (fake-late-terminal-driver.ts FAKE_LATE_DUMP_FRAME); the held turn's own reply follows another
 * question and is not counted. The kept-session map (the task's resume cursor, kept in the turn state, not in bots.json) is read by what
 * it resumes: one follow-up owner question (hold n+1) resumes the session the map holds, and `keptDenied` lists the denied sessions
 * (memory_deny_session) whose lineage grew over the next turn or the follow-up. */
const nextOwnerTurn = async (bot: { id: string; threadId: string }, hold: (n: number) => string, n: number, dump: string) => {
  // the narrowing's deny rows can become durable after the PATCH returned (r15 probe2); the next turn is sent once they are
  await expect.poll(() => deniedSessions(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(0);
  const denied = deniedSessions(bot.threadId);
  const reach = sessionReach(bot.threadId);
  expect(denied.every(session => reach.has(session)), "fixture: every denied session is one this chat ran").toBe(true);
  const ask = async (text: string, at: number) => {
    const before = await replies(bot.threadId);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    await expect.poll(() => existsSync(`${hold(at)}.waiting`), { timeout: 60000 }).toBe(true);
    expect(readFileSync(`${hold(at)}.waiting`, "utf8")).toBe(bot.threadId);
    writeFileSync(hold(at), "");
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(before + 1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    return dispatches(dump, bot.threadId).at(-1);
  };
  const turn = await ask(NEXT_OWNER_QUESTION, n);
  const frame = String(rowsOf(dump).filter(row => row.threadId === bot.threadId && row.prompt === true).at(-1)?.frame ?? "");
  expect(frame, "fixture: the last engine capture is the next owner turn's").toContain(NEXT_OWNER_QUESTION);
  const followUp = await ask("a follow-up owner question", n + 1);
  expect(followUp, "fixture: the follow-up resumes the session the kept-session map holds").toMatchObject({ resumed: true, sessionReset: false });
  const after = sessionReach(bot.threadId);
  return { turn, keptDenied: denied.filter(session => (after.get(session) ?? 0) > (reach.get(session) ?? 0)), earlierReplies: frame.match(/User: an earlier question \d+\nAssistant: Hello from late\n/g)?.length ?? 0 };
};

describe.skipIf(process.platform === "win32")("1.0.3 revoke storm", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path'); const sqlite=await import('node:sqlite');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      const driver=makeLateTerminalDriver({ fencedDefaults: true });
      // HOLD_EACH: every sendTurn of the instance waits, after its prompt was built and before the engine submits it, for hold-<n> (n counts
      // the instance's dispatches; hold-<n>.waiting names the thread), so a test can land a revoke before each attempt's submission
      const create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input);
        if(input.environment.BUMP_GENERATION==='1'){
          // BUMP_GENERATION: deny_generation moves between every prompt build and its submission, as the live storm kept moving it, so the
          // send fence cannot take its unchanged fast path and must judge the refs against the pending windows
          const bump=instance.adapter.sendTurn.bind(instance.adapter);
          instance.adapter.sendTurn=async turn=>{
            const db=new sqlite.DatabaseSync(path.join(process.env.MURAGE_DATA_DIR,'messages.db'));
            try{db.exec('PRAGMA busy_timeout=10000');db.exec("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'");}finally{db.close();}
            const sent=await bump(turn);
            // an engine with no session reports none: its write is released a moment after the id is back, as ACP's is, so the harness has
            // accepted the turn when the fence refuses it
            const gate=input.environment.FAKE_LATE_SESSION_GATE; if(gate)setTimeout(()=>fs.writeFileSync(gate,''),100);
            return sent;
          };
          return instance;
        }
        if(input.environment.HOLD_EACH!=='1')return instance;
        const send=instance.adapter.sendTurn.bind(instance.adapter); let n=0;
        instance.adapter.sendTurn=async turn=>{
          const mine=++n, base=path.join(process.env.MURAGE_DATA_DIR,(input.environment.HOLD_PREFIX||'hold-')+mine);
          fs.writeFileSync(base+'.waiting',turn.threadId);
          await new Promise(resolve=>{const poll=setInterval(()=>{if(!fs.existsSync(base))return;clearInterval(poll);resolve();},20);});
          return send(turn);
        };
        return instance;
      };
      BUILT_IN_DRIVERS.push(driver);
      const dir=process.env.MURAGE_DATA_DIR;
      // Since IO-IDLE-DRAIN r3.5 the revoke drain is paced and write-budgeted; the revokes this storm lands (an edit's branch change, a room's
      // refused attempts) would otherwise leave the next test's turn waiting out the production pace. Same lift as the direct-rebuild-hold
      // fixtures: only this server process's limits move; no production guard changes.
      const budget=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/memory/revoke-budget.ts")).href)});
      budget.REVOKE_PACE.bytesPerMinute=2**50; budget.REVOKE_WRITE_BUDGET.bytesPerMinute=2**50;
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.keep={driver:'fakeLateTerminal',environment:{BUMP_GENERATION:'1',FAKE_LATE_HANDBACK:'1',FAKE_LATE_SESSION:'1',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP:path.join(dir,'keep-dump')}};
      cfg.instances.nosession={driver:'fakeLateTerminal',environment:{BUMP_GENERATION:'1',FAKE_LATE_HANDBACK:'1',FAKE_LATE_GATE_EACH:'1',FAKE_LATE_SESSION_GATE:path.join(dir,'ns-gate'),FAKE_LATE_DUMP:path.join(dir,'keep-dump')}};
      cfg.instances.plain={driver:'fakeLateTerminal',environment:{HOLD_EACH:'1',FAKE_LATE_DUMP:path.join(dir,'plain-dump')}};
      // a long chat on an engine that keeps its session (Claude's shape: the id comes back with the submission), holds named keephold-<n>
      cfg.instances.plainkeep={driver:'fakeLateTerminal',environment:{HOLD_EACH:'1',HOLD_PREFIX:'keephold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'plainkeep-dump')}};
      // 1.0.4 EDIT-REBUILD-LOOP: the same long-chat engine for an edited message (edithold-<n>), a restart mid-rebuild (editrest-<n>), and a
      // room member (roomhold-<n>)
      cfg.instances.editkeep={driver:'fakeLateTerminal',environment:{HOLD_EACH:'1',HOLD_PREFIX:'edithold-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'editkeep-dump')}};
      cfg.instances.editrest={driver:'fakeLateTerminal',environment:{HOLD_EACH:'1',HOLD_PREFIX:'editrest-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'editrest-dump')}};
      cfg.instances.editreb={driver:'fakeLateTerminal',environment:{HOLD_EACH:'1',HOLD_PREFIX:'editreb-',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP:path.join(dir,'editreb-dump')}};
      cfg.instances.roomedit={driver:'fakeLateTerminal',environment:{HOLD_EACH:'1',HOLD_PREFIX:'roomhold-',FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP:path.join(dir,'roomedit-dump')}};
      cfg.instances.unknown={driver:'fakeLateTerminal',environment:{FAKE_LATE_UNKNOWN_ACTION:'1',FAKE_LATE_SESSION_GATE:path.join(dir,'unknown-gate'),FAKE_LATE_DUMP:path.join(dir,'unknown-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    keepDump = join(fixture.info.dataDir, "keep-dump");
    plainDump = join(fixture.info.dataDir, "plain-dump");
    unknownDump = join(fixture.info.dataDir, "unknown-dump");
    unknownGate = join(fixture.info.dataDir, "unknown-gate");
    await login();
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  it("turns in direct chat, routines and rooms complete on a file 1.0.2 left with 122 legacy jobs (settled at open)", async () => {
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
    // The room goes first: its member has no other conversation and nothing of another thread exists yet to be remembered, so the room's
    // prompt shows no line of another thread. What the audience windows can then refuse is only the room's own prefix, which an
    // owner-audience room reads by content (M1). Direct chat and routines are content readers throughout. The room's engine reports no
    // session: a retained session is judged for the audience by the receipt's own acceptance check, a separate path from the fence.
    const roomBot = await newBot("Storm member", "nosession");
    const room = await newRoom("Storm room", roomBot.id);
    // the member's own chat holds only its greeting, which the room would show as working context: a line of another thread, which an
    // audience reader may not read while the windows are pending. It is cleared, so the room's own prefix is all the prompt rests on.
    await ensureLegacyJobs([roomBot.threadId]);
    // deny_generation moves between every prompt build and its submission (the fixture engine bumps it), as the live storm kept moving it:
    // the send fence cannot take its unchanged fast path and judges the refs against the 122 audience windows
    await turn(roomBot.id, room.threadId, "a room question under the storm", room);
    const bot = await newBot("Storm", "keep");
    await turn(bot.id, bot.threadId, "first direct question");
    await turn(bot.id, bot.threadId, "a direct question under the storm");
    const marks = { direct: errorLines(await messages(bot.threadId)).length, room: errorLines(await messages(room.threadId)).length };
    // a routine run: the API runs it now, in its own conversation
    const routine = (await api("POST", "/api/routines", { botId: bot.id, name: "Storm check", prompt: "Please answer briefly.", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
    const started = (await api("POST", `/api/routines/${routine.id}/run`, {})).run as { id: string; threadId?: string };
    let routineThread = started.threadId ?? "";
    await expect.poll(async () => {
      if (!routineThread) routineThread = ((await api("GET", "/api/routines")).runs as any[]).find(run => run.id === started.id)?.threadId ?? "";
      return routineThread ? await replies(routineThread) : 0;
    }, { timeout: 60000 }).toBe(1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    for (const threadId of [bot.threadId, room.threadId, routineThread]) expect(errorLines(await messages(threadId)).slice(threadId === bot.threadId ? marks.direct : threadId === room.threadId ? marks.room : 0)).toEqual([]);
    expect(await messages(room.threadId)).not.toContainEqual(expect.objectContaining({ tool: expect.objectContaining({ name: expect.stringMatching(/without remembered context/) }) }));
    // no turn was refused for the pending revokes, in any of the three places
    const text = log();
    for (const threadId of [bot.threadId, room.threadId, routineThread]) {
      expect(count(text, `context revoked during dispatch on thread ${threadId}`)).toBe(0);
      expect(count(text, `context revoked at a late submission on thread ${threadId}`)).toBe(0);
    }
    // every dispatch of the room wrote its prompt: nothing was refused at the late write
    const mine = rowsOf(keepDump).filter(row => row.threadId === room.threadId);
    expect(mine.filter(row => row.prompt)).toHaveLength(mine.filter(row => !row.prompt).length);
    // the storm's backlog stays settled: all 122 jobs 'done', none pending, no window of theirs left
    expectSettled();
  }, 300000);

  it("UPGRADE step 0: a reply whose 1.0.2 receipt was revoked stays withheld from an audience reader after the open settles the job that owed it", async () => {
    // MAIN-RULING 11:12Z on :34009 (3): the jobs above own no receipt. Here a real reply has the receipt 1.0.2 revoked behind it (state
    // 'revoked', its output line known) and one more job of the same 1.0.2 shape (audience, pending, a frontier node that does not parse)
    // owes it. The open ends that job 'done' and deletes its window (steps 1-2); step 0 (revoke-commit.ts settleIn, '0 audience class')
    // writes the receipt's rows first, so what the job hid stays hidden from every audience reader. The owner reads it by content.
    const { refsLookup } = await import("./memory/deny-read.ts");
    const bot = await newBot("Storm receipt", "keep");
    await turn(bot.id, bot.threadId, "a question whose reply a 1.0.2 receipt carried");
    const reply = (await messages(bot.threadId)).filter(isReply).at(-1)!;
    const bundle = "legacy-revoked-receipt", job = FIRST_LEGACY_ID + LEGACY_JOBS + 1000;
    const db = new DatabaseSync(dbFile());
    try {
      db.exec("PRAGMA busy_timeout=10000");
      const line = db.prepare("SELECT l.thread_no AS t,l.lsn FROM memory_line_lineage l JOIN memory_thread_no n ON n.no=l.thread_no WHERE n.thread_id=? AND l.message_id=?").get(bot.threadId, reply.id) as { t: number; lsn: number } | undefined;
      expect(line).toBeDefined();
      db.exec("BEGIN");
      db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'keep',NULL,'[]','[]',?,0,0,0,'revoked',0)").run(bundle, bot.threadId, JSON.stringify([reply.id]));
      db.prepare("INSERT INTO memory_receipt_lines(bundle_id,thread_no,first_lsn,session_no) VALUES(?,?,?,NULL)").run(bundle, line!.t, line!.lsn);
      db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'receipt',?,1,1,'mark','','active')").run(job, JSON.stringify({ kind: "receipt", bundleId: bundle, cause: "receipt-revoked" }));
      db.prepare("INSERT INTO memory_revoke_audience(revoke_id) VALUES(?)").run(job);
      db.prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('*',1,?)").run(job);
      db.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,1,'{unreadable')").run(job);
      db.exec("COMMIT");
    } finally { db.close(); }
    await fixture.restart();
    await login();
    const read = new DatabaseSync(dbFile(), { readOnly: true });
    try {
      const ref = [{ kind: "line" as const, threadId: bot.threadId, messageId: reply.id }];
      expect(read.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(job)).toEqual({ state: "done" });
      expect(Number((read.prepare("SELECT (SELECT count(*) FROM memory_deny_pending WHERE revoke_id=?1)+(SELECT count(*) FROM memory_deny_pending_scope WHERE revoke_id=?1) AS n").get(job) as { n: number }).n)).toBe(0);
      expect(refsLookup(read, ref, { audience: { owner: false, scopeIds: [] } }).state).toBe("withheld");
      // control: the revoke stays audience-only (its class is kept), so the owner's own content reader still reads the reply
      expect(refsLookup(read, ref, { audience: null }).state).toBe("shown");
    } finally { read.close(); }
  }, 300000);

  it("an owner room on an engine that keeps its session completes every turn on a file 1.0.2 left with 122 legacy jobs (settled at open)", async () => {
    // The same storm as above, with a member whose engine reports a native session (session.started) on every turn: the session it keeps
    // is the room's own, which an owner-audience room reads by content (r2 R4), so no audience window refuses or re-prepares any turn.
    const roomBot = await newBot("Storm keeper", "keep");
    const room = await newRoom("Keeper room", roomBot.id);
    await leaveLegacyJobs([roomBot.threadId]);
    expectSettled();
    const sessionsBefore = count(log(), "context revoked");
    const ready = [await settle(roomBot.id, room.threadId, "a first room question under the storm", room),
      await settle(roomBot.id, room.threadId, "a second room question under the storm", room),
      await settle(roomBot.id, room.threadId, "a third room question under the storm", room)];
    const all = await messages(room.threadId);
    const text = log();
    // every dispatch of the room wrote its prompt, and each one reported its session
    const mine = rowsOf(keepDump).filter(row => row.threadId === room.threadId);
    expect({
      ready, replies: all.filter(isReply).length, errors: errorLines(all),
      leftOut: all.some(message => /remembered context left out/.test(String(message.tool?.name ?? ""))),
      refused: count(text, `context revoked during dispatch on thread ${room.threadId}`),
      late: count(text, `context revoked at a late submission on thread ${room.threadId}`),
      resets: count(text, `memory continuation reset thread=${room.threadId}`),
      revoked: count(text, "context revoked") - sessionsBefore,
      sessions: mine.filter(row => !row.prompt).length, writes: mine.filter(row => row.prompt).length, pending: pendingLegacy(),
    }).toEqual({ ready: READY, replies: 3, errors: [], leftOut: false, refused: 0, late: 0, resets: 0, revoked: 0, sessions: 3, writes: 3, pending: 0 });
  }, 300000);

  it("a room member that keeps its own direct chat: every room turn is answered on a file 1.0.2 left with 122 legacy jobs (settled at open) (re-prepares recorded)", async () => {
    // The preflight case (1.0.3 revoke drain findings, "The 39 re-prepares"): the member also has a direct chat, which the room shows as working
    // context. That is a line of another thread, read for the room's audience, so the pending audience windows may refuse it ("checking");
    // M1 adds no exemption. The turns must still be answered; how many re-prepares they cost is recorded, with the fence's counts-only line.
    const roomBot = await newBot("Storm talker", "nosession");
    await ensureLegacyJobs();
    await turn(roomBot.id, roomBot.threadId, "a direct question that stays in the member's own chat");
    const room = await newRoom("Talker room", roomBot.id);
    const before = log();
    const turns = 3;
    for (let n = 1; n <= turns; n++) await turn(roomBot.id, room.threadId, `room question ${n} under the storm`, room);
    const all = await messages(room.threadId);
    expect(all.filter(isReply)).toHaveLength(turns);
    expect(errorLines(all)).toEqual([]);
    expect(all.some(message => /MEMORY_CONTEXT_REVOKED/.test(String(message.tool?.name ?? "")))).toBe(false);
    const text = log().slice(before.length);
    const reprepares = count(text, `context revoked during dispatch on thread ${room.threadId}; re-preparing`);
    const lastRebuilds = all.filter(message => /remembered context left out/.test(String(message.tool?.name ?? ""))).length;
    const fenceLines = text.split("\n").filter(line => line.includes("[memory] send fence refused"));
    // counts only: the refused parts by kind and verdict, never a thread, an id or any text
    for (const line of fenceLines) expect(line).toMatch(/send fence refused \([a-z]+:[a-z-]+, (content|audience) reader\): \d+ of \d+ parts; refused refs: [a-z0-9 ,-]+; verdicts: [a-z0-9 ,:-]+/);
    for (const line of fenceLines) expect(line).not.toContain(room.threadId);
    for (const line of fenceLines) expect(line).not.toContain(roomBot.threadId);
    const refusedKinds = fenceLines.map(line => /refused refs: ([^;]*);/.exec(line)?.[1] ?? "?");
    console.log(`REPREPARE ${JSON.stringify({ turns, reprepares, lastRebuilds, fenceRefusals: fenceLines.length, refusedKinds })}`);
    // at most the bounded rebuilds per turn: every turn completes
    expect(reprepares).toBeLessThanOrEqual(turns * 2);
    expect(fenceLines.length).toBeGreaterThanOrEqual(reprepares);
    expectSettled();
  }, 300000);

  it("room: the last rebuild runs after dispatch refusals proven unwritten", async () => {
    await ensureLegacyJobs();
    rmSync(plainDump, { force: true });
    const bot = await newBot("Rebuilder", "plain");
    const room = await newRoom("Rebuild room", bot.id);
    const warned = count(log(), "re-preparing");
    await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: "a room question under the storm" });
    // a revoke lands after each attempt's prompt was built and before the engine submits it: the first two are refused (proven unwritten)
    // and re-dispatched, and the third, the last rebuild, still passes
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect.poll(() => existsSync(join(fixture.info.dataDir, `hold-${attempt}.waiting`)), { timeout: 60000 }).toBe(true);
      expect(readFileSync(join(fixture.info.dataDir, `hold-${attempt}.waiting`), "utf8")).toBe(room.threadId);
      await api("PATCH", `/api/bots/${bot.id}`, { section: `Revoke before submission ${attempt}` });
      writeFileSync(join(fixture.info.dataDir, `hold-${attempt}`), "");
    }
    await expect.poll(async () => await replies(room.threadId), { timeout: 60000 }).toBe(1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
    const text = log();
    const mine = rowsOf(plainDump).filter(row => row.threadId === room.threadId);
    expect(existsSync(join(fixture.info.dataDir, "hold-4.waiting"))).toBe(false);
    const all = await messages(room.threadId);
    // refused at dispatch, re-prepared twice, then the last rebuild ran: three dispatches, one reply
    expect(count(text, `context revoked during dispatch on thread ${room.threadId}; re-preparing (1 of 2, room member`)).toBe(1);
    expect(count(text, `context revoked during dispatch on thread ${room.threadId}; re-preparing (2 of 2, room member`)).toBe(1);
    expect(count(text, `re-preparing`) - warned).toBe(2);
    expect(mine).toHaveLength(3);
    expect(all.filter(isReply)).toHaveLength(1);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this counted one "remembered context left out" row. The last rebuild is the tier-2 log line; no row.
    expect(all.filter(message => message.memoryNote === "without-memory" || /remembered context/.test(String(message.tool?.name ?? "")))).toEqual([]);
    expect(count(log(), `[memory] fence recovery tier=2 thread=${room.threadId} `) + count(log(), `[memory] reply ran without remembered context thread=${room.threadId} `), "the last rebuild is logged").toBeGreaterThan(0);
    expect(errorLines(all)).toEqual([]);
    expect(all.some(message => /MEMORY_CONTEXT_REVOKED/.test(String(message.tool?.name ?? "")))).toBe(false);
    expectSettled();
  }, 300000);

  // 1.0.4 SETUP-LAST-RESORT (Sean, 1.0.3) pinned a long chat refused at its send at every attempt, rebuilt twice and answered by the last
  // resort. FLIPPED by q1026-t2fixB under MAIN-RULING REMOVAL 2026-11-27T02:36:43Z (board :8085: "On the OWNER OWN DIRECT TURN: build the
  // recall bundle once from durable rows ..., send it, done. DELETE for owner turns: ... recall-last-resort as an outcome. A forget committed
  // mid-turn applies from the next turn.") and MAIN-RULING :34891 (3) as corrected by :34984 ("a turn BUILT before the narrowing committed
  // is sent as built; from the first turn built after it ... the denied session is never resumed"): the owner's held turn is sent once as
  // built, one reply, no refusal, rebuild or error row. The next owner turn is pinned in two parts (nextOwnerTurn):
  // (i) SESSION: a fresh session (resumed false, sessionReset true) and the kept-session map (bots.json resumeCursors) no longer holds the
  //     session the narrowing denied (memory_deny_session);
  // (ii) OWNER REPLAY: the owner's own chat still replays the chat's earlier bot replies, counted (the 1.0.1 rule, memory/disclosures.ts
  //     filterDirectReplay ownerChat; :34984: same two readers, the bot's own words). The held turn's own reply is not one of them.
  // The not-owner side of the same section move (its prompt loses the revoked reply, its session is not continued) is pinned at
  // receipt-revoke-next-prompt-1026-api.test.ts:129-132 (ROSTER row) and is not repeated here.
  it("direct: a long chat whose roster narrows while its turn is held is sent once as built; the next turn starts a fresh session and still replays the chat's earlier replies", async () => {
    await ensureLegacyJobs();
    const dump = join(fixture.info.dataDir, "plainkeep-dump");
    rmSync(dump, { force: true });
    const hold = (n: number) => join(fixture.info.dataDir, `keephold-${n}`);
    const bot = await newBot("Long chat", "plainkeep");
    let held = 0;
    const release = async (revoke?: string) => {
      held++;
      await expect.poll(() => existsSync(`${hold(held)}.waiting`), { timeout: 60000 }).toBe(true);
      expect(readFileSync(`${hold(held)}.waiting`, "utf8")).toBe(bot.threadId);
      if (revoke) await api("PATCH", `/api/bots/${bot.id}`, { section: revoke });
      writeFileSync(hold(held), "");
    };
    // the long chat: earlier turns, each resuming the session the engine keeps
    for (let n = 1; n <= EARLIER; n++) {
      const before = await replies(bot.threadId);
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `an earlier question ${n}` });
      await release();
      await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(before + 1);
      await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    }
    const warned = count(log(), "re-preparing");
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the question held while the roster narrowed" });
    // the roster narrows (PATCH section, policy.ts endNarrowed roster-narrowed) after the held turn was built and before the engine submits it
    await release("Revoke before direct submission 1");
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(EARLIER + 1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
    const text = log();
    const all = await messages(bot.threadId);
    const rows = dispatches(dump, bot.threadId);
    // REMOVAL :8085: three earlier dispatches and ONE for the held turn, no rebuild
    expect(rows).toHaveLength(EARLIER + 1);
    expect(existsSync(`${hold(held + 1)}.waiting`)).toBe(false);
    // it was a long chat: the earlier turns after the first resumed the kept session, memory on
    expect(rows[1]).toMatchObject({ resumed: true, sessionReset: false });
    expect(rows[2]).toMatchObject({ resumed: true, sessionReset: false });
    // the held turn was built before the narrowing committed: sent as built, on the session it resumed, memory on
    expect(rows[3]).toMatchObject({ memory: true, resumed: true, sessionReset: false });
    expect(count(text, "re-preparing") - warned).toBe(0);
    expect(count(text, `context revoked during dispatch on thread ${bot.threadId}`)).toBe(0);
    // one reply, no refusal, error or left-out row
    expect(all.filter(isReply)).toHaveLength(EARLIER + 1);
    expect(all.filter(message => message.memoryNote === "without-memory" || /remembered context/.test(String(message.tool?.name ?? "")))).toEqual([]);
    expect(errorLines(all)).toEqual([]);
    expect(all.some(message => /could not start this reply|couldn't start this reply|MEMORY_CONTEXT_REVOKED/.test(String(message.tool?.name ?? "")))).toBe(false);
    const next = await nextOwnerTurn(bot, hold, held + 1, dump);
    expect(next.turn, "NEXT TURN (i) SESSION: fresh, the denied session is not resumed").toMatchObject({ resumed: false, sessionReset: true });
    expect(next.keptDenied, "NEXT TURN (i) SESSION: the kept-session map no longer holds the denied session (no turn after the narrowing continues it)").toEqual([]);
    expect(next.earlierReplies, "NEXT TURN (ii) OWNER REPLAY: the chat's earlier bot replies are still replayed to the owner").toBe(EARLIER);
    expectSettled();
  }, 300000);

  // 1.0.4 EDIT-REBUILD-LOOP (Sean, 10-21 01:02, 10-21 12:45, 10-23 09:56): an edited message refused at the send check was rebuilt with
  // `editedMessageId` still set, so every rebuild forked a new copy of the edit, that branch change revoked the thread again, and the turn
  // refused itself until the card: "could not start this reply", up to four copies of the edit, a reset bot. A rebuild now reuses the fork.
  const editForks = (threadId: string, text: string) => {
    const db = new DatabaseSync(dbFile(), { readOnly: true });
    try { return Number((db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='user' AND text=?").get(threadId, text) as { n: number }).n); }
    finally { db.close(); }
  };
  const BRANCH_CHANGE = "memory receipts revoked scope=thread cause=branch-change";
  const holdOf = (prefix: string) => (n: number) => join(fixture.info.dataDir, `${prefix}${n}`);
  const releaseHold = async (hold: (n: number) => string, n: number, threadId: string, botId: string, revoke?: string) => {
    await expect.poll(() => existsSync(`${hold(n)}.waiting`), { timeout: 60000 }).toBe(true);
    expect(readFileSync(`${hold(n)}.waiting`, "utf8")).toBe(threadId);
    if (revoke) await api("PATCH", `/api/bots/${botId}`, { section: revoke });
    writeFileSync(hold(n), "");
  };
  const userMessageId = async (threadId: string, text: string) => (await messages(threadId)).find(message => message.role === "user" && message.text === text)?.id as string;
  const editSendId = (tag: string) => `edit-${tag}-${Date.now()}-0000000000`.slice(0, 64);

  // FLIPPED by q1026-t2fixB (REMOVAL :8085, MAIN-RULING :34891 (3) as corrected by :34984; see the long-chat case above): this pinned an edit
  // refused at its send check and rebuilt twice to the last resort. An edit is the owner's own direct turn, so it is sent once as built
  // when the roster narrows while it is held; its fork and its one branch-change revoke are pinned as before. The chat's earlier turns come
  // before the edited question, so they survive the edit and the next turn's owner replay has replies to count.
  it("direct: an edit held while the roster narrows forks once, revokes once for the branch change, and is sent once as built; the next turn starts a fresh session and still replays the chat's earlier replies", async () => {
    await ensureLegacyJobs();
    const dump = join(fixture.info.dataDir, "editkeep-dump");
    rmSync(dump, { force: true });
    const hold = holdOf("edithold-");
    const bot = await newBot("Editor", "editkeep");
    for (let n = 1; n <= EARLIER; n++) {
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `an earlier question ${n}` });
      await releaseHold(hold, n, bot.threadId, bot.id);
      await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(n);
      await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    }
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the question before the edit" });
    await releaseHold(hold, EARLIER + 1, bot.threadId, bot.id);
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(EARLIER + 1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    const source = await userMessageId(bot.threadId, "the question before the edit");
    expect(source).toBeTruthy();
    const before = log();
    const edited = "the edited question held while the roster narrowed";
    const editing = api("POST", `/api/bots/${bot.id}/messages/${source}/edit`, { threadId: bot.threadId, text: edited, sendId: editSendId("once") });
    // the roster narrows after the edit's prompt was built and before the engine submits it
    await releaseHold(hold, EARLIER + 2, bot.threadId, bot.id, "Revoke before edited submission 1");
    await editing;
    const answeredAfterEdit = async () => { const all = await messages(bot.threadId); const at = all.findIndex(message => message.role === "user" && message.text === edited); return at >= 0 && all.slice(at + 1).some(isReply); };
    await expect.poll(answeredAfterEdit, { timeout: 60000 }).toBe(true);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
    const text = log().slice(before.length);
    const rows = dispatches(dump, bot.threadId);
    // the earlier dispatches and ONE for the edit, no rebuild (REMOVAL :8085)
    expect(rows).toHaveLength(EARLIER + 2);
    expect(existsSync(`${hold(EARLIER + 3)}.waiting`)).toBe(false);
    // ONE copy of the edit, and ONE branch-change revoke: the edit's own fork
    expect(editForks(bot.threadId, edited)).toBe(1);
    expect(editForks(bot.threadId, "the question before the edit")).toBe(1);
    expect(count(text, BRANCH_CHANGE)).toBe(1);
    expect(count(text, "re-preparing")).toBe(0);
    expect(count(text, `context revoked during dispatch on thread ${bot.threadId}`)).toBe(0);
    // the edit was built before the narrowing committed: sent as built with memory, on the rewind (no resumed session of the abandoned branch)
    expect(rows.at(-1)).toMatchObject({ memory: true, resumed: false });
    // the visible branch: the edit and its one reply, no refusal, error or left-out row
    const all = await messages(bot.threadId);
    const afterEdit = all.slice(all.findIndex(message => message.role === "user" && message.text === edited) + 1);
    expect(all.filter(message => message.role === "user").at(-1)?.text).toBe(edited);
    expect(afterEdit.filter(isReply)).toHaveLength(1);
    expect(afterEdit.filter(message => message.memoryNote === "without-memory" || /remembered context/.test(String(message.tool?.name ?? "")))).toEqual([]);
    expect(errorLines(all)).toEqual([]);
    expect(all.some(message => /could not start this reply|couldn't start this reply|MEMORY_CONTEXT_REVOKED/.test(String(message.tool?.name ?? "")))).toBe(false);
    const next = await nextOwnerTurn(bot, hold, EARLIER + 3, dump);
    expect(next.turn, "NEXT TURN (i) SESSION: fresh, the denied session is not resumed").toMatchObject({ resumed: false, sessionReset: true });
    expect(next.keptDenied, "NEXT TURN (i) SESSION: the kept-session map no longer holds the denied session (no turn after the narrowing continues it)").toEqual([]);
    expect(next.earlierReplies, "NEXT TURN (ii) OWNER REPLAY: the chat's earlier bot replies are still replayed to the owner").toBe(EARLIER);
    expectSettled();
  }, 300000);

  it("room: a member turn refused at every send check rebuilds on its one prompt row: no copy, no branch-change revoke, the last resort replies", async () => {
    // rooms have no edit-and-rerun (the edit route is direct chat only): a member rebuild re-runs runGroupMemberTurn on the room's own
    // prompt row, and must stay that way, the same as a direct edit's rebuild now is
    await ensureLegacyJobs();
    const dump = join(fixture.info.dataDir, "roomedit-dump");
    rmSync(dump, { force: true });
    const hold = holdOf("roomhold-");
    const bot = await newBot("Room editor", "roomedit");
    const room = await newRoom("Edit room", bot.id);
    const before = log();
    const asked = "a room question refused at every send check";
    await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: asked });
    for (let attempt = 1; attempt <= 3; attempt++) await releaseHold(hold, attempt, room.threadId, bot.id, `Revoke before room submission ${attempt}`);
    await expect.poll(async () => await replies(room.threadId), { timeout: 60000 }).toBe(1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 500));
    const text = log().slice(before.length);
    expect(rowsOf(dump).filter(row => row.threadId === room.threadId)).toHaveLength(3);
    expect(existsSync(`${hold(4)}.waiting`)).toBe(false);
    expect(editForks(room.threadId, asked)).toBe(1);
    expect(count(text, BRANCH_CHANGE)).toBe(0);
    expect(count(text, `context revoked during dispatch on thread ${room.threadId}; re-preparing (2 of 2, room member`)).toBe(1);
    const all = await messages(room.threadId);
    expect(all.filter(isReply)).toHaveLength(1);
    // FLIPPED by 1.0.24 q1024-forgetracerace (FRICTION F20): this counted one "remembered context left out" row. The last rebuild is the tier-2 log line; no row.
    expect(all.filter(message => message.memoryNote === "without-memory" || /remembered context/.test(String(message.tool?.name ?? "")))).toEqual([]);
    expect(count(log(), `[memory] fence recovery tier=2 thread=${room.threadId} `) + count(log(), `[memory] reply ran without remembered context thread=${room.threadId} `), "the last rebuild is logged").toBeGreaterThan(0);
    expect(errorLines(all)).toEqual([]);
    expectSettled();
  }, 300000);

  // FLIPPED by q1026-t2fixB (REMOVAL :8085, MAIN-RULING :34891 (3) as corrected by :34984; see the long-chat case above): this pinned a restart
  // while an edit refused at its send was being rebuilt. The owner's edit is no longer refused or rebuilt when the roster narrows while it is
  // held: it is sent once as built. The restart then comes after it, and the fork, restart and retry assertions are kept: one copy of the
  // edit, one branch-change revoke, the client's retry with its sendId answers with that copy. The chat's earlier turns survive the edit.
  it("direct: an edit held while the roster narrows is sent once as built; after a restart the edit's retry answers with its one copy, and the next turn starts a fresh session and still replays the chat's earlier replies", async () => {
    await ensureLegacyJobs();
    const dump = join(fixture.info.dataDir, "editrest-dump");
    rmSync(dump, { force: true });
    const hold = holdOf("editrest-");
    const bot = await newBot("Restart editor", "editrest");
    for (let n = 1; n <= EARLIER; n++) {
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `an earlier question ${n}` });
      await releaseHold(hold, n, bot.threadId, bot.id);
      await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(n);
      await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    }
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the question before the restart" });
    await releaseHold(hold, EARLIER + 1, bot.threadId, bot.id);
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(EARLIER + 1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    const source = await userMessageId(bot.threadId, "the question before the restart");
    const before = log();
    const edited = "the edited question followed by a restart";
    const sendId = editSendId("restart");
    const editing = api("POST", `/api/bots/${bot.id}/messages/${source}/edit`, { threadId: bot.threadId, text: edited, sendId }).catch(() => undefined);
    // the roster narrows after the edit's prompt was built and before the engine submits it: sent once as built, one reply, no rebuild
    await releaseHold(hold, EARLIER + 2, bot.threadId, bot.id, "Revoke before the edit, then restart");
    await editing;
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(EARLIER + 2);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    expect(dispatches(dump, bot.threadId)).toHaveLength(EARLIER + 2);
    expect(existsSync(`${hold(EARLIER + 3)}.waiting`)).toBe(false);
    expect(editForks(bot.threadId, edited)).toBe(1);
    const firstLog = log().slice(before.length);
    await fixture.restart();
    await login();
    // the restarted process counts its holds from 1 again
    for (let n = 1; n <= 8; n++) for (const file of [hold(n), `${hold(n)}.waiting`]) rmSync(file, { force: true });
    // the client repeats the edit with its sendId: the server answers with the fork it made, and forks nothing
    const retried = await api("POST", `/api/bots/${bot.id}/messages/${source}/edit`, { threadId: bot.threadId, text: edited, sendId });
    expect(retried.message?.text).toBe(edited);
    await new Promise(resolve => setTimeout(resolve, 1000));
    const text = firstLog + log();
    expect(editForks(bot.threadId, edited)).toBe(1);
    expect(count(text, BRANCH_CHANGE)).toBe(1);
    expect((await messages(bot.threadId)).filter(message => message.role === "user").at(-1)?.text).toBe(edited);
    const all = await messages(bot.threadId);
    expect(errorLines(all)).toEqual([]);
    expect(all.some(message => /could not start this reply|couldn't start this reply|MEMORY_CONTEXT_REVOKED/.test(String(message.tool?.name ?? "")))).toBe(false);
    const next = await nextOwnerTurn(bot, hold, 1, dump);
    expect(next.turn, "NEXT TURN (i) SESSION: fresh, the denied session is not resumed").toMatchObject({ resumed: false, sessionReset: true });
    expect(next.keptDenied, "NEXT TURN (i) SESSION: the kept-session map no longer holds the denied session (no turn after the narrowing continues it)").toEqual([]);
    expect(next.earlierReplies, "NEXT TURN (ii) OWNER REPLAY: the chat's earlier bot replies are still replayed to the owner").toBe(EARLIER);
  }, 300000);

  // r6 (r4 Opus Medium #3): the mid-rebuild restart the team-move change took away. The owner's edit is refused at its submission by its own
  // thread's replay ancestry moving (a team move no longer refuses it, MAIN-RULING :32681); its first rebuild is built and held at its
  // submission when the server restarts.
  it("direct: a restart while an edit is being rebuilt leaves one copy of the edit, and the edit's retry answers with that copy", async () => {
    await ensureLegacyJobs();
    const hold = holdOf("editreb-");
    const bot = await newBot("Rebuild restart editor", "editreb");
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the question before the rebuild restart" });
    await releaseHold(hold, 1, bot.threadId, bot.id);
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(1);
    await expect.poll(async () => await botIdle(bot.id), { timeout: 15000 }).toBe(true);
    const source = await userMessageId(bot.threadId, "the question before the rebuild restart");
    const before = log();
    const edited = "the edited question cut short by a restart mid-rebuild";
    const sendId = editSendId("rebuild");
    const editing = api("POST", `/api/bots/${bot.id}/messages/${source}/edit`, { threadId: bot.threadId, text: edited, sendId }).catch(() => undefined);
    await expect.poll(() => existsSync(`${hold(2)}.waiting`), { timeout: 60000 }).toBe(true);
    expect(readFileSync(`${hold(2)}.waiting`, "utf8")).toBe(bot.threadId);
    // the thread's replay ancestry moves while the edit's first send is held (the bump a revoke settle or a row write makes)
    { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.prepare("INSERT INTO send_replay_epochs(thread_id,revision) VALUES(?,1) ON CONFLICT(thread_id) DO UPDATE SET revision=revision+1").run(bot.threadId); } finally { db.close(); } }
    writeFileSync(hold(2), "");
    // the edit's first send is refused and its first rebuild is built and held at its submission: the server restarts here
    await expect.poll(() => existsSync(`${hold(3)}.waiting`), { timeout: 60000 }).toBe(true);
    const firstLog = log().slice(before.length);
    expect(count(firstLog, `context revoked during dispatch on thread ${bot.threadId}; re-preparing (1 of 2)`)).toBe(1);
    expect(editForks(bot.threadId, edited)).toBe(1);
    const crashed = fixture.child;
    const exited = once(crashed, "exit");
    expect(crashed.kill("SIGKILL")).toBe(true);
    expect(await exited).toEqual([null, "SIGKILL"]);
    await fixture.restart();
    await login();
    await editing;
    // the restarted process counts its holds from 1 again
    for (let n = 1; n <= 8; n++) for (const file of [hold(n), `${hold(n)}.waiting`]) rmSync(file, { force: true });
    // the client repeats the edit with its sendId: the server answers with the fork it made, and forks nothing
    const retried = await api("POST", `/api/bots/${bot.id}/messages/${source}/edit`, { threadId: bot.threadId, text: edited, sendId });
    expect(retried.message?.text).toBe(edited);
    await new Promise(resolve => setTimeout(resolve, 1000));
    const text = firstLog + log();
    expect(editForks(bot.threadId, edited)).toBe(1);
    expect(count(text, BRANCH_CHANGE)).toBe(1);
    const all = await messages(bot.threadId);
    expect(all.filter(message => message.role === "user").at(-1)?.text).toBe(edited);
    expect(errorLines(all)).toEqual([]);
    // r8 (r6 Opus Medium: what the owner gets after the restart): the edit cut short by the restart is not rerun by itself, and its retry
    // reruns nothing (it answers with the fork). The owner is told once, after the edit, that there is no answer and to send it again
    // (turn-outcome.ts TURN_INTERRUPTED_NOTE, written by the boot reconcile); the bot is not left busy, and the next send is answered.
    const notices = async () => { const rows = await messages(bot.threadId); return rows.slice(rows.findIndex(message => message.role === "user" && message.text === edited) + 1).filter(message => message.tool?.name === TURN_INTERRUPTED_NOTE || message.text === TURN_INTERRUPTED_NOTE).length; };
    await expect.poll(notices, { timeout: 15000 }).toBeGreaterThan(0);
    expect(await notices(), "the owner is told once that the cut-short edit has no answer").toBe(1);
    expect(await botIdle(bot.id), "the bot is not left busy by the cut-short edit").toBe(true);
    const answered = await replies(bot.threadId);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "sent again after the restart" });
    await releaseHold(hold, 1, bot.threadId, bot.id);
    await expect.poll(async () => await replies(bot.threadId), { timeout: 60000 }).toBe(answered + 1);
    expect(editForks(bot.threadId, edited), "sending again forks no further copy of the edit").toBe(1);
  }, 300000);

  it("room: a dispatch refusal that may have started keeps its line and is not re-dispatched", async () => {
    for (const file of [unknownGate, `${unknownGate}.waiting`, unknownDump]) rmSync(file, { force: true });
    const bot = await newBot("Unknown", "unknown");
    const room = await newRoom("Unknown room", bot.id);
    await api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: "hello unknown" });
    // the engine took the turn and has done a real side effect (its dump line); the receipt is revoked before the server accepts it
    await expect.poll(() => existsSync(`${unknownGate}.waiting`), { timeout: 20000 }).toBe(true);
    await api("PATCH", `/api/bots/${bot.id}`, { section: "Revoke while the boundary is unknown" });
    writeFileSync(unknownGate, "");
    // This fixture never reports a submission boundary: preserve the exact unknown-submission warning.
    const isLine = (message: any) => String(message.tool?.name ?? "") === "error: Context changed; previous attempt may have started. Review its output before trying again.";
    await expect.poll(async () => (await messages(room.threadId)).some(isLine), { timeout: 30000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const all = await messages(room.threadId);
    expect(all.filter(isLine)).toHaveLength(1);
    expect(all.some(message => /remembered context left out/.test(String(message.tool?.name ?? "")))).toBe(false);
    expect(all.filter(isReply)).toHaveLength(0);
    // one dispatch only, and no re-preparation for this thread
    expect(rowsOf(unknownDump).filter(row => row.threadId === room.threadId && !row.prompt)).toHaveLength(1);
    expect(count(log(), `context revoked during dispatch on thread ${room.threadId}`)).toBe(0);
  }, 120000);

  // Past the bound (memory/session-proof.ts SESSION_PROOF.ROOM_FLOW_MAX 4096) the isolation read is unproven: the room starts fresh, its turns still answered.
  // The read runs only under an audience window still pending over the room (deny-read.ts heldVerdict), so the row keeps one open
  // (openPendingWindow) and checks it was still pending after the third turn.
  it.each([[1000, "keeps"], [4097, "starts fresh"]] as const)("H243 room session through 122 jobs with %i unrelated flow edges %s", async (edges, outcome) => {
    const bot = await newBot("Room keeper", "keep");
    const room = await newRoom("Busy installation", bot.id);
    const db = new DatabaseSync(dbFile());
    try {
      db.exec(`PRAGMA busy_timeout=10000;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${edges})
        INSERT INTO memory_thread_flow SELECT 'other-${edges}-'||i,'scope:other-${edges}-'||i,1 FROM n`);
    } finally { db.close(); }
    await leaveLegacyJobs([bot.threadId]);
    expectSettled();
    const window = await openPendingWindow();
    const ready: string[] = [];
    for (const question of ["First", "Second", "Third"]) ready.push(await settle(bot.id, room.threadId, question, room));
    const rows = rowsOf(keepDump).filter(row => row.threadId === room.threadId);
    const all = await messages(room.threadId);
    const text = log();
    expect({
      ready, resumed: rows.filter(row => !row.prompt).map(row => row.resumed),
      writes: rows.filter(row => row.prompt).length, replies: all.filter(isReply).length, errors: errorLines(all),
      resets: count(text, `memory continuation reset thread=${room.threadId}`),
      refused: count(text, `context revoked during dispatch on thread ${room.threadId}`),
      late: count(text, `context revoked at a late submission on thread ${room.threadId}`),
      pending: pendingLegacy(), window: windowState(window),
    }).toEqual({ window: ["seeding", 1], ready: READY, resumed: outcome === "keeps" ? [false, true, true] : [false, false, false], writes: 3, replies: 3, errors: [], resets: outcome === "keeps" ? 0 : 2, refused: 0, late: 0, pending: 0 });
  }, 300000);
});

describe.skipIf(process.platform === "win32")("retained room quotes", () => {
  it.each(["preparation", "submission"])("H243 fences a retained quote at %s before the audience revoke reaches the session", async stage => {
    const { commitRevoke, openBulkRevoke } = await import("./memory/revoke-commit.ts");
    const { bumpDenyGeneration, markPending } = await import("./memory/revoke-marker.ts");
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver({fencedDefaults:true}));
      const dir=process.env.MURAGE_DATA_DIR;
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.keeper={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SESSION:'1',FAKE_LATE_DUMP_CONTEXT:'1',
        FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'dump'),FAKE_LATE_SESSION_GATE:path.join(dir,'gate'),FAKE_LATE_GATE_EACH:'1'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    try {
      await login();
      const bot = await newBot("Quote keeper", "keeper");
      const room = await newRoom("Quote room", bot.id);
      const gate = join(fixture.info.dataDir, "gate");
      const roomRows = () => rowsOf(join(fixture.info.dataDir, "dump")).filter(row => row.threadId === room.threadId);
      writeFileSync(gate, "");
      await turn(bot.id, bot.threadId, "A synthetic source conversation");
      for (const text of ["First question", "Second question"]) {
        writeFileSync(gate, "");
        await turn(bot.id, room.threadId, text, room);
      }
      expect(roomRows().find(row => row.prompt)?.frame).toMatch(/Direct chat with the owner[^\n]*Hello from late/);
      expect(roomRows().filter(row => !row.prompt).at(-1)?.resumed).toBe(true);
      const before = roomRows().length;
      const db = new DatabaseSync(dbFile());
      try {
        db.exec("PRAGMA busy_timeout=10000");
        const receipt = db.prepare(`SELECT bundle_id FROM memory_receipt_lines JOIN memory_disclosures USING(bundle_id)
          WHERE thread_id=? ORDER BY first_lsn LIMIT 1`).get(bot.threadId);
        expect(receipt).toBeDefined();
        db.exec("BEGIN IMMEDIATE");
        const revoke = openBulkRevoke(db, "receipt-revoked", true);
        if (stage === "submission") {
          // Omit the quote from the next prompt before the bulk window extends to the room.
          markPending(db, revoke, bot.threadId, 1);
          bumpDenyGeneration(db);
          db.exec("COMMIT");
          await api("POST", `/api/groups/${room.id}/messages`, { text: "Third question" });
          await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 60000 }).toBe(true);
          expect(roomRows().slice(before).find(row => !row.prompt)?.resumed).toBe(true);
          db.exec("BEGIN IMMEDIATE");
        }
        commitRevoke(db, { kind: "receipt", bundleId: String(receipt!.bundle_id), cause: "receipt-revoked" }, { into: revoke });
        db.exec("COMMIT");
        expect(db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(revoke)?.state).toBe("seeding");
        expect(db.prepare("SELECT 1 FROM memory_deny_session WHERE thread_id=?").get(room.threadId)).toBeUndefined();
      } finally { db.close(); }
      if (stage === "preparation") await api("POST", `/api/groups/${room.id}/messages`, { text: "Third question" });
      await expect.poll(async () => {
        if (existsSync(`${gate}.waiting`)) writeFileSync(gate, "");
        return await replies(room.threadId);
      }, { timeout: 60000 }).toBe(3);
      await expect.poll(() => botIdle(bot.id), { timeout: 15000 }).toBe(true);
      const next = roomRows().slice(before);
      const written = next.filter(row => row.prompt);
      expect(written).toHaveLength(1);
      expect(written[0].frame).not.toContain("Direct chat with the owner");
      if (stage === "preparation") expect(next[0].resumed).toBe(false);
      expect(next.find(row => row.turnId === written[0].turnId && !row.prompt)?.resumed).toBe(false);
      expect(errorLines(await messages(room.threadId))).toEqual([]);
    } finally { await fixture.close(); }
  }, 180000);

  it.each([["revoke", "direct"], ["control", "direct"], ["revoke", "task"], ["control", "task"]])("H243 one hop %s %s: a retained room session holding another member's reply quoting a revoked conversation", async (mode, source) => {
    const { commitRevoke, openBulkRevoke } = await import("./memory/revoke-commit.ts");
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver({fencedDefaults:true}));
      const dir=process.env.MURAGE_DATA_DIR;
      const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      for (const name of ['keeper','holder']) cfg.instances[name]={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_SESSION:'1',
        FAKE_LATE_DUMP_CONTEXT:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dir,'dump-'+name)}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    try {
      await login();
      const quoter = await newBot("Quoter", "keeper");
      const holder = await newBot("Holder", "holder");
      const room = (await api("POST", "/api/groups", { name: "Hop room", memberIds: [holder.id, quoter.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: holder.id } } })).group as { id: string; threadId: string };
      const rows = (name: string) => rowsOf(join(fixture.info.dataDir, `dump-${name}`)).filter(row => row.threadId === room.threadId);
      // A room task thread is captured into the room's own scope, so its footprint alone cannot tell it apart.
      const sourceThread = source === "task" ? (await api("POST", `/api/groups/${room.id}/tasks`, { title: "Hop task" })).task.threadId as string : quoter.threadId;
      await turn(quoter.id, sourceThread, `${source === "task" ? "@Quoter " : ""}A synthetic source conversation`, source === "task" ? room : undefined);
      // Creating the task made it the room's active thread; switch back to the main room thread.
      if (source === "task") await api("POST", `/api/groups/${room.id}/tasks/${room.threadId}`);
      // The quoter answers in the room, so its room reply carries that conversation.
      await turn(quoter.id, room.threadId, "@Quoter first question", room);
      console.log("HOP-FRAME", source, JSON.stringify(rows("keeper").find(row => row.prompt)?.frame ?? "").slice(0, 1500));
      if (source === "direct") expect(rows("keeper").find(row => row.prompt)?.frame).toMatch(/Direct chat with the owner[^\n]*Hello from late/);
      for (const text of ["Holder first question", "Holder second question"]) await turn(holder.id, room.threadId, text, room);
      // The holder's own session never saw the direct chat, only the quoter's room reply, and it resumed.
      expect(rows("holder").filter(row => row.prompt).every(row => !String(row.frame ?? "").includes("Direct chat with the owner"))).toBe(true);
      expect(rows("holder").filter(row => !row.prompt).at(-1)?.resumed).toBe(true);
      const before = rows("holder").length;
      const db = new DatabaseSync(dbFile());
      try {
        db.exec("PRAGMA busy_timeout=10000");
        const receipt = db.prepare(`SELECT bundle_id FROM memory_receipt_lines JOIN memory_disclosures USING(bundle_id)
          WHERE thread_id=? ORDER BY first_lsn LIMIT 1`).get(sourceThread);
        expect(receipt).toBeDefined();
        if (mode === "revoke") {
          db.exec("BEGIN IMMEDIATE");
          const revoke = openBulkRevoke(db, "receipt-revoked", true);
          commitRevoke(db, { kind: "receipt", bundleId: String(receipt!.bundle_id), cause: "receipt-revoked" }, { into: revoke });
          db.exec("COMMIT");
          expect(db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(revoke)?.state).toBe("seeding");
        }
        console.log("HOP", mode, JSON.stringify(db.prepare("SELECT from_thread,to_thread FROM memory_thread_flow WHERE to_thread=?").all(room.threadId)), quoter.threadId);
        expect(db.prepare("SELECT 1 FROM memory_deny_session WHERE thread_id=?").get(room.threadId)).toBeUndefined();
      } finally { db.close(); }
      await turn(holder.id, room.threadId, "Holder third question", room);
      const next = rows("holder").slice(before);
      expect(next.filter(row => row.prompt)).toHaveLength(1);
      // The quoted conversation is under a pending revoke, so the session holding the quoter's reply must not resume.
      console.log("HOP", mode, JSON.stringify(next.map(row => ({ prompt: Boolean(row.prompt), resumed: row.resumed, reset: row.sessionReset }))));
      expect(next.find(row => !row.prompt)?.resumed).toBe(mode === "control");
      expect(errorLines(await messages(room.threadId))).toEqual([]);
    } finally { await fixture.close(); }
  }, 180000);
});
