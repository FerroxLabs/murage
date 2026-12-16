// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Per-turn work never scales with history (q1026-turnscale). turn-start-bounded-api counts the statements and
// rows a turn start reads; a one-row aggregate over the thread (sum(length(text)), COUNT(*)) returns one row
// whatever the thread holds, and the turn's extraction runs after that window closes, so neither is counted there.
// On a real server with the fake engine, from the POST until the turn's own extraction has finished, on the first turn after a
// restart (nothing of the thread in memory) and on the next one:
//   - every statement bound to the thread costs the same at 100,000 messages as at 10,000 (each read is
//     timed as the fastest of five runs, so load on the box does not decide it), and
//   - no statement returns more rows, or runs more often, at 100,000 than at 10,000.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { countControlSource, refillThread, sendCountCommand, waitForMessageWalk } from "./testing/bounded-reads.ts";
import { WALKED, walkMessagesChunk } from "./message-walker.ts";
import { writeIndexState } from "./transcript-backfill.ts";
import { markThreadNotReady, readyImportedThread, writeLineage } from "./memory/lineage-write.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";

const WORKER = fileURLToPath(new URL("./memory/worker-controller.ts", import.meta.url));
// The server's extraction hook (onCompletedSource) is wrapped where the controller calls it, so the test knows
// when the extraction of its own thread's capture has finished.
const sourceHooks = {
  [WORKER]: `
    const fixtureCompleted = MemoryWorkerController.prototype.completedSource;
    MemoryWorkerController.prototype.completedSource = function(jobId, ...rest) {
      const options = this.options, run = options?.onCompletedSource;
      if (run && !run.fixtureWrapped) {
        const wrapped = (id, signal) => {
          const fs = process.getBuiltinModule('node:fs'), path = process.getBuiltinModule('node:path');
          // one line per finished job, "<thread> <job rowid>": a turn waits for a job of its thread made after its window opened
          const done = () => fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'extracted'), String(globalThis[Symbol.for('murage.fixture.job-thread')]?.(id)) + '\\n');
          let result; try { result = run(id, signal); } catch (error) { done(); throw error; }
          Promise.resolve(result).then(done, done); return result;
        };
        wrapped.fixtureWrapped = true; options.onCompletedSource = wrapped;
      }
      return fixtureCompleted.call(this, jobId, ...rest);
    };`,
};
// The server's own seal (the mailbox read's call, index.ts mailboxRead: sealMailboxThread, the rest handed to the resumer), and
// whether a thread is in the store's memory, reachable from the count-control channel.
const SERVER = fileURLToPath(new URL("./index.ts", import.meta.url));
const SEAL_ANCHOR = "const mailboxSealResumer = new MailboxSealResumer({ ...mailboxSealDeps, pending: () => transaction(pendingMailboxSeals), log: line => console.warn(line) });";
const anchorHooks = {
  [SERVER]: [SEAL_ANCHOR, `
    globalThis[Symbol.for('murage.fixture.seal')] = async (threadId) => {
      let state; try { state = await sealMailboxThread(mailboxSealDeps, threadId); } catch (error) { mailboxSealResumer.resume(threadId); throw error; }
      if (state === 'pending') mailboxSealResumer.resume(threadId);
      return state;
    };
    globalThis[Symbol.for('murage.fixture.cached')] = (threadId) => store.cachedThreadIds().includes(threadId);`],
};
const RUNS = 5;
const instrumentation = `
  const fs=await import('node:fs');const path=await import('node:path');const sqlite=await import('node:sqlite');const {pathToFileURL}=await import('node:url');
  process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
  const dir=process.env.MURAGE_DATA_DIR;let watched=null;let inside=false;let counts={statements:0,bySql:{}};
  const {registerHooks}=await import('node:module');
  const patches=new Map(Object.entries(${JSON.stringify(sourceHooks)}).map(([file,source])=>[pathToFileURL(file).href,source]));
  const anchors=new Map(Object.entries(${JSON.stringify(anchorHooks)}).map(([file,edit])=>[pathToFileURL(file).href,edit]));
  const installedHooks=new Set();
  registerHooks({load(url,context,next){const loaded=next(url,context);const patch=patches.get(url);const anchor=anchors.get(url);
    if(anchor){const source=String(loaded.source);if(!source.includes(anchor[0]))throw new Error('turn-scale fixture: seal anchor missing');
      installedHooks.add(url);return {...loaded,source:source.replace(anchor[0],anchor[0]+anchor[1])};}
    if(!patch)return loaded;installedHooks.add(url);return {...loaded,source:String(loaded.source)+'\\n'+patch};}});
  const owner=new WeakMap();const prepare=sqlite.DatabaseSync.prototype.prepare;
  sqlite.DatabaseSync.prototype.prepare=function(sql,...rest){const statement=prepare.call(this,sql,...rest);owner.set(statement,this);return statement;};
  // the job's thread, read on the connection that prepared memory_jobs (not bound to the thread id, so never counted)
  let jobsDb=null;
  globalThis[Symbol.for('murage.fixture.job-thread')]=(id)=>{try{return jobsDb?.prepare("SELECT s.thread_id||' '||j.rowid AS t FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE j.id=?").get(id)?.t??null;}catch{return null;}};
  // the newest job when a window opens: a job of the thread with a larger rowid was made after it (rowids only grow while rows are kept)
  const unfinishedJobs=(thread)=>{try{return jobsDb?.prepare("SELECT count(*) AS n FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=? AND j.status NOT IN ('complete','failed','cancelled')").get(thread)?.n??null;}catch{return null;}};
  const newestJob=()=>{try{return jobsDb?.prepare("SELECT COALESCE(MAX(rowid),0) AS m FROM memory_jobs").get()?.m??null;}catch{return null;}};
  const proto=sqlite.StatementSync.prototype;
  for(const name of ['all','get','iterate','run']){const original=proto[name];proto[name]=function(...args){
    if(!jobsDb&&/\\bmemory_jobs\\b/.test(String(this.sourceSQL)))jobsDb=owner.get(this)??null;
    const bound=!inside&&watched!==null&&args.some(arg=>arg===watched||(arg&&typeof arg==='object'&&Object.values(arg).includes(watched)));
    const timed=bound&&(name==='all'||name==='get')&&/^\\s*SELECT\\b/i.test(String(this.sourceSQL))&&!/\\bRETURNING\\b/i.test(String(this.sourceSQL));
    let t=performance.now();const result=original.apply(this,args);let ms=performance.now()-t;
    if(bound){inside=true;try{
      // a read is timed as the fastest of ${RUNS} runs of the same statement and arguments: its own cost, not the box's load
      if(timed)for(let i=1;i<${RUNS};i++){t=performance.now();original.apply(this,args);ms=Math.min(ms,performance.now()-t);}
      const rows=name==='all'?result.length:name==='get'?(result?1:0):0;counts.statements++;
      const key=String(this.sourceSQL).replace(/\\s+/g,' ').slice(0,160);const entry=counts.bySql[key]??={statements:0,maxRows:0,maxMs:0};
      entry.statements++;entry.maxRows=Math.max(entry.maxRows,rows);if(timed)entry.maxMs=Math.max(entry.maxMs,ms);
      // a read that returns a thousand rows, or runs a thousand times, names its caller, so a failure says which code read the thread;
      // a read run 50,000 times names its caller then (only a read repeated per message gets there)
      if(((rows>=1000||entry.statements===1000)&&!entry.stack)||entry.statements===50000)entry.stack=String(new Error().stack).split('\\n').slice(2,14).join(' | ');}finally{inside=false;}}
    return result;};}
  ${countControlSource(`(command)=>{
    if(command.seal){globalThis[Symbol.for('murage.fixture.seal')](command.seal).then(state=>({state}),error=>({error:String(error?.message??error)}))
      .then(answer=>fs.writeFileSync(path.join(dir,'sealed.json'),JSON.stringify(answer)));return;}
    if(command.unfinished){fs.writeFileSync(path.join(dir,'unfinished.json'),JSON.stringify({n:unfinishedJobs(command.unfinished)}));return;}
    if(command.start){if(installedHooks.size!==patches.size+anchors.size)throw new Error('turn-scale fixture hooks incomplete');watched=command.start;counts={statements:0,bySql:{},opened:newestJob()??0};fs.writeFileSync(path.join(dir,'window-open'),JSON.stringify({thread:command.start,newestJob:newestJob(),cached:globalThis[Symbol.for('murage.fixture.cached')](command.start)}));}
    else{const lines=fs.existsSync(path.join(dir,'extracted'))?fs.readFileSync(path.join(dir,'extracted'),'utf8').split(String.fromCharCode(10)):[];counts.ownJobs=lines.filter(line=>line.startsWith(watched+' ')&&Number(line.slice(watched.length+1))>counts.opened).length;fs.writeFileSync(path.join(dir,'counts.json'),JSON.stringify(counts));watched=null;}}`)}
`;

let fixture: VerificationServer, headers: Record<string, string> = {}, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const file = (name: string) => join(fixture.info.dataDir, name);
const signal = (command: object) => sendCountCommand(fixture.info.dataDir, command);
const dumpWall = (): number | null => { try { return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")).promptWallMs ?? null; } catch { return null; } };
const until = async (check: () => boolean, ms: number, what: string) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 25)); } };
/** The rowids of the extraction jobs of `threadId` that have finished so far. */
const extractedJobs = (threadId: string) => !existsSync(file("extracted")) ? [] : readFileSync(file("extracted"), "utf8").split("\n")
  .filter((line) => line.startsWith(threadId + " ")).map((line) => Number(line.slice(threadId.length + 1)));
// shares no word with a bot greeting, so recall reads the same on both threads (turn-start-bounded-api PROBE_TEXT)
const PROBE_TEXT = "Kestrel quorum ledger zxv";
const createBot = async (name: string) => (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot as { id: string; threadId: string };

/** Append `count` text rows to the thread's active branch, straight into messages.db (server stopped): turn-start-bounded-api's seed.
 *  `notices`: every row is a bot row in Murage's own voice (a conversation that is nothing but notices before the owner's prompt).
 *  `numbered`: every row takes the thread's next number, as the server's seq walk gives it, so the thread is paged by number. */
function seed(threadId: string, count: number, notices = false, numbered = false) {
  const db = new DatabaseSync(file("messages.db"));
  try {
    const leaf = (db.prepare("SELECT active_leaf_id AS id FROM thread_state WHERE thread_id=?").get(threadId) as { id: string | null } | undefined)?.id ?? null;
    db.prepare("UPDATE messages SET at=1700000000000,json=json_set(json,'$.at',1700000000000) WHERE thread_id=?").run(threadId);
    const firstSeq = Number((db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM messages WHERE thread_id=?").get(threadId) as { n: number }).n);
    db.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
      INSERT INTO messages(thread_id,id,at,role,kind,text,json,seq)
      SELECT ?, 'seed-'||v, 1700000000000+v, CASE WHEN v%2 AND NOT ? THEN 'user' ELSE 'bot' END, 'text', 'line '||v,
        json_patch(json_object('id','seed-'||v,'at',1700000000000+v,'role',CASE WHEN v%2 AND NOT ? THEN 'user' ELSE 'bot' END,'kind','text','text','line '||v,
          'parentId',CASE WHEN v=1 THEN ? ELSE 'seed-'||(v-1) END), CASE WHEN ? THEN '{"actorKind":"murage"}' ELSE '{}' END)
      , CASE WHEN ? THEN ?+v END
      FROM n`).run(count, threadId, notices ? 1 : 0, notices ? 1 : 0, leaf, notices ? 1 : 0, numbered ? 1 : 0, firstSeq);
    // a numbered thread has no row without a number (transcript-seq.ts threadNumbered), a legacy one has the seeded rows
    expect((db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=? AND seq IS NULL").get(threadId) as { n: number }).n === 0).toBe(numbered);
    beginWrite(db, 'fixture_history_lineage');
    try {
      markThreadNotReady(db, threadId);
      for (let n = 1; n <= count; n++) {
        const token = writeLineage(db, { threadId, messageId: `seed-${n}`, author: n % 2 && !notices ? 'owner' : 'generated' }, {});
        if (token.lsn <= 0) throw new Error('fixture history lineage was not recorded');
      }
      expect(readyImportedThread(db, threadId)).toBe(true);
      endWrite(db, 'fixture_history_lineage');
    } catch (error) { undoWrite(db, 'fixture_history_lineage'); throw error; }
    db.prepare("INSERT INTO thread_state(thread_id,active_leaf_id) VALUES(?,?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id=excluded.active_leaf_id").run(threadId, `seed-${count}`);
    refillThread(db, threadId);
    for (const name of WALKED) writeIndexState(db, name, { done: 0, cursor: 0, skipped: 0 });
    while (walkMessagesChunk(db).more) { /* bounded production slices */ }
  } finally { db.close(); }
}

type Counts = { statements: number; bySql: Record<string, { statements: number; maxRows: number; maxMs: number; stack?: string }>; ownJobs: number };
/** One send, from the POST until the extraction of its own capture has finished. */
async function measuredTurn(bot: { id: string; threadId: string }, compared = true, toPrompt = false) {
  for (const name of [fixture.fixtureDumpPath, file("counts.json"), file("window-open")]) rmSync(name, { force: true });
  // an earlier turn's jobs of this thread are drained first, so every job made after the window opens is this turn's
  for (const end = Date.now() + 90_000; compared;) {
    rmSync(file("unfinished.json"), { force: true });
    signal({ unfinished: bot.threadId });
    await until(() => existsSync(file("unfinished.json")), 5_000, "the unfinished-jobs answer");
    const { n } = JSON.parse(readFileSync(file("unfinished.json"), "utf8")) as { n: number | null };
    if (n === 0) break;
    if (Date.now() > end) throw new Error(`timed out: an earlier turn's jobs of this thread (${n} unfinished)`);
    await new Promise((r) => setTimeout(r, 200));
  }
  signal({ start: bot.threadId });
  await until(() => existsSync(file("window-open")), 15_000, "count window");
  // the window closes on a job of this thread made after it opened: an earlier turn's job, finished or still pending, never closes it
  const { newestJob, cached } = JSON.parse(readFileSync(file("window-open"), "utf8")) as { newestJob: number | null; cached: boolean };
  if (compared && newestJob === null) throw new Error("turn-scale fixture: the jobs connection is not known when a compared turn starts");
  const started = Date.now();
  const posted = await api("POST", `/api/bots/${bot.id}/messages`, { text: PROBE_TEXT, threadId: bot.threadId });
  expect(posted.status).toBe(202);
  await until(() => dumpWall() !== null, 30_000, "engine prompt");
  const turnStartMs = Date.now() - started;
  if (!toPrompt) await until(() => extractedJobs(bot.threadId).some((job) => job > (newestJob ?? 0)), 90_000, "the turn's extraction");
  signal({ dump: true });
  await until(() => existsSync(file("counts.json")), 5_000, "counts");
  return { counts: JSON.parse(readFileSync(file("counts.json"), "utf8")) as Counts, turnStartMs, cached };
}

beforeAll(async () => {
  try {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  } catch (error) {
    const log = /; see (.+)/.exec(String(error))?.[1];
    if (log && existsSync(log)) console.error(readFileSync(log, 'utf8'));
    throw error;
  }
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });
afterEach(({ task }) => {
  if (task.result?.state === 'fail' && fixture && existsSync(fixture.info.logPath))
    console.error(readFileSync(fixture.info.logPath, 'utf8').slice(-20_000));
});

// A read is flat when its cost at 100,000 is within 2x + 0.5 ms of its cost at 10,000: an indexed seek costs
// microseconds on both, a pass over the thread costs ten times as much on the larger one.
const FLAT = (small: number) => small * 2 + 0.5;
// and returns no more than twice the rows (plus a few: a memory job read may find one pending row on one run and none on the other).
const ROWS = (small: number) => small * 2 + 16;
// and runs no more than twice as often (plus a few): a walk over the thread a page at a time returns few rows per run, but runs
// ten times as often on the larger one.
const RUNS_OF = (small: number) => small * 2 + 16;
/** Every statement that grew with the thread, named. */
const grew = (small: Counts, large: Counts) => Object.entries(large.bySql).flatMap(([sql, big]) => {
  const one = small.bySql[sql] ?? { statements: 0, maxRows: 0, maxMs: 0 };
  return big.maxMs > FLAT(one.maxMs) || big.maxRows > ROWS(one.maxRows) || big.statements > RUNS_OF(one.statements)
    ? [{ sql, smallMs: +one.maxMs.toFixed(3), largeMs: +big.maxMs.toFixed(3), smallRows: one.maxRows, largeRows: big.maxRows,
      smallRuns: one.statements, largeRuns: big.statements, at: big.stack }] : [];
});

it("a turn start and its extraction cost the same per statement at 10,000 and at 100,000 thread messages, cold and warm", async () => {
  const warm = await createBot("Warm-up");
  const small = await createBot("Ten thousand");
  const large = await createBot("Hundred thousand");
  const smallNotices = await createBot("Ten thousand notices");
  const largeNotices = await createBot("Hundred thousand notices");
  await fixture.stop();
  seed(small.threadId, 10_000);
  seed(large.threadId, 100_000);
  seed(smallNotices.threadId, 10_000, true);
  seed(largeNotices.threadId, 100_000, true);
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  await waitForMessageWalk(file('messages.db'));
  // the first turn after a start warms process-wide caches; it is not compared
  await measuredTurn(warm, false);
  // each thread's first turn after the start is a cache miss in the store (nothing of its transcript is in memory), the second
  // finds what the first left: both are compared, so a turn that loads the whole transcript on a miss is seen as well
  const coldSmall = await measuredTurn(small);
  const coldLarge = await measuredTurn(large);
  const a = await measuredTurn(small);
  const b = await measuredTurn(large);
  // a cache-miss turn on a conversation that is nothing but Murage's own rows before the prompt (no owner row stops an
  // oldest-first walk), counted from the POST until the turn's extraction: its reply's action check (reply-action-evidence.ts
  // ownerLine -> store.newestRowOfClass) finds the owner's prompt in the line index and stops there, never paging on past it.
  const noticesSmall = await measuredTurn(smallNotices);
  const noticesLarge = await measuredTurn(largeNotices);
  console.log('turn-scale', JSON.stringify({ turnStartMs: { small: a.turnStartMs, large: b.turnStartMs }, coldMs: { small: coldSmall.turnStartMs, large: coldLarge.turnStartMs }, small: a.counts, large: b.counts, noticesSmall: noticesSmall.counts, noticesLarge: noticesLarge.counts, coldSmall: coldSmall.counts, coldLarge: coldLarge.counts }));
  expect(coldSmall.counts.statements).toBeGreaterThan(0);
  expect(a.counts.statements).toBeGreaterThan(0);
  // every statement that grew with the thread, named, on the cache-miss turn and on the next one; and each window held a job of its own turn's extraction (a job of the thread made after it opened finished before its counts were taken: an earlier turn's job never closed it)
  expect({ cold: grew(coldSmall.counts, coldLarge.counts), warm: grew(a.counts, b.counts), notices: grew(noticesSmall.counts, noticesLarge.counts), ownExtraction: [coldSmall, coldLarge, a, b, noticesSmall, noticesLarge].map((turn) => turn.counts.ownJobs > 0) })
    .toEqual({ cold: [], warm: [], notices: [], ownExtraction: [true, true, true, true, true, true] });
}, 300_000);

// A mailbox-sealed conversation that is in the store's memory (Fable/Astra 8288d642c0): every cached row read in a sealed thread gets
// the mailbox projection, with a seal lookup each (mailbox/custody.ts genericMailboxMessage). The turn start projects only the rows
// its oldest-first walk visits, so it costs the same at 100,000 messages as at 10,000; projecting the whole cached transcript first
// runs the seal lookup once per message.
it("a turn start in a sealed mailbox conversation held in memory costs the same per statement at 10,000 and at 100,000 messages", async () => {
  const small = await createBot("Sealed ten thousand");
  const large = await createBot("Sealed hundred thousand");
  await fixture.stop();
  seed(small.threadId, 10_000);
  seed(large.threadId, 100_000);
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  await waitForMessageWalk(file('messages.db'));
  // sealed by the server's own seal call; a seal is complete once every row is projected and held (the resumer runs the rest)
  const seal = async (threadId: string) => {
    rmSync(file("sealed.json"), { force: true });
    signal({ seal: threadId });
    await until(() => existsSync(file("sealed.json")), 15_000, "the seal answer");
    const answer = JSON.parse(readFileSync(file("sealed.json"), "utf8")) as { state?: string; error?: string };
    if (answer.error) throw new Error(`turn-scale fixture: seal failed: ${answer.error}`);
    return answer.state;
  };
  for (const bot of [small, large]) await seal(bot.threadId);
  for (const bot of [small, large]) {
    for (const end = Date.now() + 240_000; await seal(bot.threadId) !== "complete";) {
      if (Date.now() > end) throw new Error("timed out: the seal of a fixture conversation");
      await new Promise((r) => setTimeout(r, 500));
    }
    // the visible fork set to the branch it already shows: the route loads the whole transcript into the store's memory
    const leaf = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=1`)).body?.messages?.at(-1)?.id;
    expect(leaf).toBe(bot === small ? "seed-10000" : "seed-100000");
    expect((await api("POST", `/api/bots/${bot.id}/active-branch`, { threadId: bot.threadId, messageId: leaf })).status).toBe(200);
  }
  // a sealed conversation's capture is not extracted: each is counted from the POST until the engine has the prompt
  const sealedSmall = await measuredTurn(small, true, true);
  const sealedLarge = await measuredTurn(large, true, true);
  console.log('turn-scale-sealed', JSON.stringify({ turnStartMs: { small: sealedSmall.turnStartMs, large: sealedLarge.turnStartMs }, small: sealedSmall.counts, large: sealedLarge.counts }));
  // both turns started on the transcript held in memory, sealed
  expect({ small: sealedSmall.cached, large: sealedLarge.cached }).toEqual({ small: true, large: true });
  expect(sealedSmall.counts.statements).toBeGreaterThan(0);
  expect(grew(sealedSmall.counts, sealedLarge.counts)).toEqual([]);
}, 420_000);

// A numbered conversation (every row has its seq: the server's seq walk has run): its rows are paged by number
// (message-db.ts threadRowsOldest, INDEXED BY messages_thread_seq ... LIMIT ?), where the other turns here page a legacy thread
// by rowid. The first turn after a start finds nothing of it in memory; an oldest-first walk that stops early reads a page of it.
it("a cold turn start in a numbered conversation costs the same per statement at 10,000 and at 100,000 messages", async () => {
  const warm = await createBot("Numbered warm-up");
  const small = await createBot("Numbered ten thousand");
  const large = await createBot("Numbered hundred thousand");
  await fixture.stop();
  seed(small.threadId, 10_000, false, true);
  seed(large.threadId, 100_000, false, true);
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  await waitForMessageWalk(file('messages.db'));
  await measuredTurn(warm, false);
  const coldSmall = await measuredTurn(small);
  const coldLarge = await measuredTurn(large);
  console.log('turn-scale-numbered', JSON.stringify({ coldMs: { small: coldSmall.turnStartMs, large: coldLarge.turnStartMs }, small: coldSmall.counts, large: coldLarge.counts }));
  // both turns started on a thread out of memory and read its rows by number, oldest first (a legacy thread has no such read)
  const byNumber = (counts: Counts) => Object.keys(counts.bySql).some((sql) => sql.includes("INDEXED BY messages_thread_seq") && /ORDER BY seq(?! DESC)/.test(sql));
  expect({ small: [coldSmall.cached, byNumber(coldSmall.counts)], large: [coldLarge.cached, byNumber(coldLarge.counts)] }).toEqual({ small: [false, true], large: [false, true] });
  expect({ grew: grew(coldSmall.counts, coldLarge.counts), ownExtraction: [coldSmall, coldLarge].map((turn) => turn.counts.ownJobs > 0) }).toEqual({ grew: [], ownExtraction: [true, true] });
}, 300_000);

it("a retried send answers to the oldest of the newest rows' lines with its send id, found pages back, on every route that checks", async () => {
  // an older run left two lines with one send id and no send record (send id records began later): the retry finds them by
  // paging back past the first 200-row page, answers to the older line and refuses the newer one's words as a clash.
  // One row per duplicate check (index.ts acceptBotSend, the room send, the edit), each through its own route, on a legacy thread
  // (pages by rowid) and on a numbered one (pages by seq, message-db.ts PAGE_SQL.seq).
  const lead = await createBot("Retry Room Lead");
  const routes = [];
  for (const numbered of [false, true]) {
    const label = numbered ? " numbered" : "";
    const bot = await createBot(`Retry Line${label}`), editor = await createBot(`Retry Edit${label}`);
    const created = await api("POST", "/api/groups", { name: `Retry room${label}`, memberIds: [lead.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
    expect(created.status).toBe(201);
    const room = created.body.group as { id: string; threadId: string };
    routes.push(
      { route: `bot send${label}`, numbered, threadId: bot.threadId, path: `/api/bots/${bot.id}/messages`, extra: { threadId: bot.threadId } },
      { route: `room send${label}`, numbered, threadId: room.threadId, path: `/api/groups/${room.id}/messages`, extra: {} },
      { route: `edit${label}`, numbered, threadId: editor.threadId, path: `/api/bots/${editor.id}/messages/seed-501/edit`, extra: { threadId: editor.threadId } },
    );
  }
  const sendId = "older_run_line_kestrel";
  await fixture.stop();
  for (const { threadId, numbered } of routes) {
    seed(threadId, 1_200, false, numbered);
    const db = new DatabaseSync(file("messages.db"));
    try {
      // seed-101 is past the newest 1,000 rows: a check that read further back would answer to it and refuse both
      for (const [id, text] of [["seed-101", "outside run words"], ["seed-501", "older run words"], ["seed-901", "newer run words"]])
        expect(db.prepare("UPDATE messages SET text=?, json=json_set(json,'$.text',?,'$.sendId',?) WHERE thread_id=? AND id=? AND role='user'").run(text, text, sendId, threadId, id).changes).toBe(1);
    } finally { db.close(); }
  }
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  await waitForMessageWalk(file('messages.db'));
  const seen: { route: string; newer: number; older: boolean; line: unknown; pagedRead: boolean; under1000Rows: boolean }[] = [];
  for (const { route, numbered, threadId, path, extra } of routes) {
    // the thread's statements during the two retries: none returns a thousand rows (the check reads the newest 1,000 in 200-row pages)
    for (const name of [file("counts.json"), file("window-open")]) rmSync(name, { force: true });
    signal({ start: threadId });
    await until(() => existsSync(file("window-open")), 15_000, "count window");
    const newer = await api("POST", path, { text: "newer run words", sendId, ...extra });
    const older = await api("POST", path, { text: "older run words", sendId, ...extra });
    signal({ dump: true });
    await until(() => existsSync(file("counts.json")), 5_000, "counts");
    const { bySql } = JSON.parse(readFileSync(file("counts.json"), "utf8")) as Counts;
    seen.push({ route, newer: newer.status, older: older.status < 300, line: older.body?.message?.id,
      pagedRead: Object.keys(bySql).some((sql) => (numbered
        ? /FROM messages INDEXED BY messages_thread_seq WHERE thread_id = \? (AND seq < \? )?ORDER BY seq DESC LIMIT/
        : /FROM messages WHERE thread_id = \? (AND rowid < \? )?ORDER BY rowid DESC LIMIT/).test(sql)),
      under1000Rows: Object.values(bySql).every((read) => read.maxRows < 1_000) });
  }
  expect(seen).toEqual(routes.map(({ route }) => ({ route, newer: 409, older: true, line: "seed-501", pagedRead: true, under1000Rows: true })));
}, 240_000);
