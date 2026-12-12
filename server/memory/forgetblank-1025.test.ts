// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank (owner: q1025-forgetblank; the blank itself: memory-revocation.ts blankSourcePayloads, called from restore.ts
// applyForgetTombstones for forget.ts's source Forget; ruling MAIN :16579). An owner Forget of a captured source leaves none of its words in
// memory_source_versions.payload (nor any other memory table): the Forget's commit blanks the newest page of its versions and its job's
// sourcework phase the rest, resumed after a kill -9 by the REAL server's start (index.ts, wakeMemoryRevocation at listen).
// The Forget is the Memory screen's POST /api/memory/action on the real booted server (r9 MAIN :17330 (1): server/testing/forgetblank-server.ts),
// killed right after each COMMIT in turn (server/testing/forgetblank-1025-preload.mjs, loaded into that server); then the real server starts
// again on the same data folder, with the owner back on the Memory screen, and runs until no revocation job owes sourcework. The source has more versions than one page (SOURCE_WORK_ROWS), so the rest
// is the job's and outlives a kill.
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { backup, DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { onServer, runnerSettled, type ForgetRoster } from "../testing/forgetblank-server.ts";
import { sleep } from "../testing/strict-fs.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { createRevocationJob, INLINE_REVOCATION, REVOCATION_JOB_SUBJECT, SOURCE_WORK_ROWS } from "./memory-revocation.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { mergeDestinationMemoryDeletions } from "./restore.ts";

const WORD = "quillmarrow";
const SOURCE = "fixture-forgetblank-source";
// past the Forget's own page AND the job slice the real server runs inline in the Forget's request (r10 self-review High: with page + 44 that
// slice blanked the rest before any kill, so no kill point left the restart anything to resume)
const VERSIONS = SOURCE_WORK_ROWS + INLINE_REVOCATION.rows + 44;
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
const here = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(here, "..", "testing", "forgetblank-1025-preload.mjs");
const TEMPLATE = `${DATA_DIR}-forgetblank-template`;
// a runaway cap only (a mutant that blanks nothing in the sourcework step pages more: 69 commits on r11), never a pass condition
const MAX_POINTS = 128;

async function seedTemplate() {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); removeTempDirSync(TEMPLATE); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const db = database();
  db.exec("UPDATE memory_meta SET mode='active'");
  captureSource(db, { id: SOURCE, threadId: "thread-a", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: `The owner said ${WORD} once.` });
  // a much-revised source (its history past one page): the same words in every revision, each its own hash
  db.prepare("WITH RECURSIVE k(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM k WHERE value<?) INSERT INTO memory_source_versions SELECT source_id,revision+value,content_hash||'-'||value,payload,created_at FROM memory_source_versions, k WHERE source_id=?").run(VERSIONS - 1, SOURCE);
  db.prepare("UPDATE memory_sources SET revision=? WHERE id=?").run(VERSIONS - 1, SOURCE);
  expect(Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id=? AND instr(payload,?)>0").get(SOURCE, WORD)!.n)).toBe(VERSIONS);
  // MAIN :17437 (1): the WAL thread is stopped before the copy, or it deletes -wal/-shm mid-copy (closeDatabase only starts its stop)
  closeDatabase(); await stopWalMaintenance();
  // the real server's roster is the fixture's: a start with no bots would remove thread-a's memory for another reason than the Forget
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: `Fixture bot ${bot.id}`, tasks: [] }))));
  cpSync(DATA_DIR, TEMPLATE, { recursive: true });
}
async function fromTemplate() { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); cpSync(TEMPLATE, DATA_DIR, { recursive: true }); }

/** The owner's Forget of the source (or of one revision) through POST /api/memory/action on the real server, with the kill preload loaded,
 * then the server's runner until it owes nothing (or the kill); a clean run is stopped with SIGTERM. */
async function forgetOnServer(at: string | null, revision?: number) {
  const env: Record<string, string> = { NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`, ...(at ? { FORGETBLANK_AT: at } : {}) };
  const run = await onServer(roster, async (action, run) => {
    // a kill inside the request drops the answer (the end state is checked after the restart); with no kill armed it must be 200
    const answer = await action({ action: "forget", kind: "source", id: SOURCE, ...(revision === undefined ? {} : { revision }) }).catch(() => null);
    if (!at && answer?.status !== 200) throw new Error(`Forget answered ${JSON.stringify(answer)}`);
    await runnerSettled(run);
    return run;
  }, env);
  return { out: run.out(), signal: run.child.signalCode, code: run.child.exitCode };
}
/** Revocation jobs still owing their sourcework phase (a source's words past the Forget's own page). Other phases are not waited for: the
 * learning purge waits on the background budget at a start, and the words are not its. */
const owingJobs = (db: DatabaseSync) => db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=?").all(REVOCATION_JOB_SUBJECT)
  .map(row => String(row.intent)).filter(intent => (JSON.parse(intent).phases as string[]).includes("sourcework"));

/** Versions of the source whose payload still holds the word, read on a separate read-only handle. */
const versionsWithWords = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id=? AND instr(payload,?)>0").get(SOURCE, WORD)!.n);

/** The real server's start on the data folder. First it runs idle (no request): the words must leave every version on the start alone
 * (false: the idle start kept some while its job still owed sourcework, 120 s cap, or after the job stopped owing it). Then the owner is back on the Memory screen (its list, a read, asked each second) until the
 * runner owes no sourcework, and a clean stop: a Forget whose closing work is finished leaves tidy phases, and those wait for a minute the
 * owner made active (io-budget.ts idleQuiet, MAIN-RULING 2026-11-25 idle DO LESS; r10 diag). The ask changes no memory. */
async function restartRealServer(): Promise<boolean> {
  const started = Date.now();
  const idleClean = await onServer(roster, async (action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // (until no word is left, or no job owes the sourcework that would remove the rest, 120 s cap)
      for (const deadline = Date.now() + 120_000; versionsWithWords(look) && owingJobs(look).length && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      const clean = versionsWithWords(look) === 0;
      for (const deadline = Date.now() + 240_000; owingJobs(look).length && run.exited() === undefined && Date.now() < deadline; await sleep(1000)) await action({ action: "list" });
      expect(owingJobs(look), run.out().slice(-3000)).toEqual([]);
      return clean;
    } finally { look.close(); }
  });
  console.info(`FORGETBLANK-RESTART ms=${Date.now() - started} idleClean=${idleClean}`);
  return idleClean;
}
/** Words left on disk by a killed run, before any restart (the restart has something to resume only where this is > 0). */
function wordsAtKill(): number {
  const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { return versionsWithWords(look); } finally { look.close(); }
}
const IDLE_KEPT = "the idle start kept words";

/** Every memory table's text cell that still holds the forgotten word, as table.column:count (the chat transcript is not memory: Delete
 * chat removes it, MAIN :16579). */
function wordsLeft(db: DatabaseSync = database()): string[] {
  const left: string[] = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'memory\\_%' ESCAPE '\\' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all() as Array<{ name: string }>) {
    for (const { name: column } of db.prepare("SELECT name FROM pragma_table_info(?)").all(name) as Array<{ name: string }>) {
      const n = Number(db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE instr(CAST("${column}" AS TEXT),?)>0`).get(WORD)!.n);
      if (n) left.push(`${name}.${column}:${n}`);
    }
  }
  return left;
}

it("an owner source Forget killed after each of its commits, then the real server started: no version of the source keeps its words", { timeout: 1_500_000 }, async () => {
  await seedTemplate();

  // uninterrupted, then the real start: the end state every killed run must reach
  await fromTemplate();
  const whole = await forgetOnServer(null);
  expect(whole.code === 0 || whole.signal === "SIGTERM", whole.out.slice(-4000)).toBe(true);
  const commits = Number(/FORGETBLANK-COMMITS (\d+)/.exec(whole.out)?.[1]);
  expect(commits, whole.out.slice(-4000)).toBeGreaterThan(0);
  const wholeIdle = await restartRealServer();
  // every commit is a kill point (the cap only stops a runaway count)
  expect(commits).toBeLessThanOrEqual(MAX_POINTS);
  const points = [null, ...Array.from({ length: commits }, (_, n) => `after:${n}`)];
  const results: Record<string, string[]> = { whole: [...wordsLeft(), ...(wholeIdle ? [] : [IDLE_KEPT])] };
  const leftAtKill: Record<string, number> = {};
  expect(String(database().prepare("SELECT state FROM memory_sources WHERE id=?").get(SOURCE)!.state)).toBe("deleted");
  closeDatabase();

  for (const at of points.slice(1)) {
    await fromTemplate();
    const killed = await forgetOnServer(at);
    // the runner's pacing can make one commit fewer than the uninterrupted run counted: a point past this run's last commit is a clean
    // end with fewer commits (still restarted and scanned below), never a kill that did not happen
    if (killed.signal !== "SIGKILL") {
      expect(killed.code === 0 || killed.signal === "SIGTERM", killed.out.slice(-4000)).toBe(true);
      expect(Number(/FORGETBLANK-COMMITS (\d+)/.exec(killed.out)?.[1]), killed.out.slice(-4000)).toBeLessThanOrEqual(Number(at!.slice(6)));
    } else expect(killed.out).toContain(`FORGETBLANK-POINT ${at}`);
    leftAtKill[at!] = wordsAtKill();
    const idle = await restartRealServer();
    results[at!] = [...wordsLeft(), ...(idle ? [] : [IDLE_KEPT])];
    expect(String(database().prepare("SELECT state FROM memory_sources WHERE id=?").get(SOURCE)!.state)).toBe("deleted");
    closeDatabase();
  }
  console.info(`FORGETBLANK commits=${commits} ${JSON.stringify(results)} atKill=${JSON.stringify(leftAtKill)}`);
  // the behavioural assertion: after the Forget and a start (idle, then with the owner back), at every kill point, no memory table holds
  // the forgotten words
  expect(results).toEqual(Object.fromEntries(Object.keys(results).map(key => [key, []])));
  // and the kills reached the resume: some killed run left words on disk that only the restarted server's job removed
  expect(Object.values(leftAtKill).some(n => n > 0), JSON.stringify(leftAtKill)).toBe(true);
  removeTempDirSync(TEMPLATE);
});

/** The revisions of the source whose payload still holds the word. */
const revisionsWithWords = () => (database().prepare("SELECT revision FROM memory_source_versions WHERE source_id=? AND instr(payload,?)>0 ORDER BY revision").all(SOURCE, WORD) as Array<{ revision: number }>).map(row => Number(row.revision));

it("an owner Forget of ONE revision of a source, killed right after its commit, then the real server started: that revision loses its words, the others keep theirs", { timeout: 900_000 }, async () => {
  await seedTemplate();
  const forgotten = 150;
  const results: Record<string, { forgottenKeepsWords: boolean; othersKeepWords: boolean }> = {};
  for (const at of [null, "after:0"]) {
    await fromTemplate();
    const run = await forgetOnServer(at, forgotten);
    if (at) expect(run.signal, run.out.slice(-4000)).toBe("SIGKILL"); else expect(run.code === 0 || run.signal === "SIGTERM", run.out.slice(-4000)).toBe(true);
    await restartRealServer();
    // the start may compact a live source's oldest history (it does so on v6a too: revision 0 out, a new newest revision in), so the others
    // are counted, not listed: a Forget that blanked every revision leaves none
    const revs = revisionsWithWords();
    results[at ?? "whole"] = { forgottenKeepsWords: revs.includes(forgotten), othersKeepWords: revs.filter(n => n !== forgotten).length >= VERSIONS - 3 };
    closeDatabase();
  }
  console.info(`FORGETBLANK-REVISION ${JSON.stringify(results)}`);
  // the behavioural assertion: the forgotten revision lost its words, the others kept theirs
  const want = { forgottenKeepsWords: false, othersKeepWords: true };
  expect(results).toEqual({ whole: want, "after:0": want });
  removeTempDirSync(TEMPLATE);
});

/** r13 (ASTRA :17392, MAIN r13): an older queued job that owes no words: a records revocation's `refs` job (no pending row, so tidy work an idle
 * minute holds), queued before the Forget, so the oldest-row pick (NEXT_JOB, ORDER BY rowid) reaches it first. */
const TIDY = { v: 2 as const, id: "fixture-older-tidy", phases: ["refs" as const, "done" as const], c: null, cause: "fixture-tidy" };
const TIDY_ROW = `${REVOCATION_JOB_SUBJECT}:${TIDY.id}`;
const tidyIntent = (db: DatabaseSync) => db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(TIDY_ROW)?.intent as string | undefined;

it("two queued jobs, an older tidy one ahead of a source Forget killed after its commit, then the real server started idle: the forgotten words are blanked and both jobs end with no hold", { timeout: 900_000 }, async () => {
  await seedTemplate();
  await fromTemplate();
  createRevocationJob(database(), TIDY);
  const seeded = tidyIntent(database());
  expect(seeded).toBeDefined();
  closeDatabase();
  const killed = await forgetOnServer("after:0");
  // preconditions (not the witness): the Forget's commit is durable, versions past its page keep the words, and the older job is still queued as seeded
  expect(killed.signal, killed.out.slice(-4000)).toBe("SIGKILL");
  const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  let atKill: { words: number; tidy: string | undefined };
  try { atKill = { words: versionsWithWords(look), tidy: tidyIntent(look) }; } finally { look.close(); }
  expect(atKill.words).toBeGreaterThan(0);
  expect(atKill.tidy).toBe(seeded);
  // the real server's start on that folder, idle (no request at all)
  const result = await onServer(roster, async (_action, run) => {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // until no version keeps the words (120 s cap); the older job is read after the words each time, so it is seen as it stood once the last word went
      let words = versionsWithWords(db), tidy = tidyIntent(db);
      for (const deadline = Date.now() + 120_000; words > 0 && run.exited() === undefined && Date.now() < deadline; await sleep(50)) { words = versionsWithWords(db); tidy = tidyIntent(db); }
      const wordsGoneIdle = words === 0, tidyUntouchedWhenGone = tidy === seeded;
      // MAIN-RULING :20328 (1): no idle minute holds a job any more (q1025-nopace-fable 918340aea0, ruled :19310), so the older tidy job
      // ends too, idle, with no request (120 s cap). tidyHeldAfter is dropped (918340aea0 + :19310).
      for (const deadline = Date.now() + 120_000; queuedJobs(db).length && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      return { wordsGoneIdle, bothJobsEnded: queuedJobs(db).length === 0, exited: run.exited() !== undefined, tidyUntouchedWhenGone };
    } finally { db.close(); }
  });
  console.info(`FORGETBLANK-TWOJOBS ${JSON.stringify({ atKill: { words: atKill.words }, result })}`);
  // the behavioural assertion. tidyUntouchedWhenGone (the words blanked BEFORE the older tidy job runs, ASTRA :17392) is logged above and
  // not asserted here: it is the witness of ledger M16 (q1026-wordsfirst, MAIN-RULING :20328 (2)), RED on this tree until that lane lands
  expect({ wordsGoneIdle: result.wordsGoneIdle, bothJobsEnded: result.bothJobsEnded, exited: result.exited }).toEqual({ wordsGoneIdle: true, bothJobsEnded: true, exited: false });
  removeTempDirSync(TEMPLATE);
});

/** r20 (MAIN :17860 (4), ASTRA :17845): the owner deletes a whole conversation from the chat list (DELETE /api/bots/<bot>/tasks/<thread> on the
 * real server, store.ts deleteTask -> capture.ts captureThreadDeletion). The bot keeps another conversation, so the delete is allowed. */
const DESK = "thread-b";
const deskRoster: ForgetRoster = { bots: [{ id: "a", threadId: "thread-a", modelSelection: { instanceId: "fixture", model: "fixture" }, tasks: ["thread-a", DESK, "thread-keep"].map((threadId, n) => ({ threadId, title: `Fixture chat ${n}`, createdAt: n + 1 })) }] };
/** The delete through the real server with the kill preload armed at `at`; with no kill armed it must be 200, then the runner settles. */
async function deleteOnServer(thread: string, at: string | null) {
  const env: Record<string, string> = { NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`, ...(at ? { FORGETBLANK_AT: at } : {}) };
  const run = await onServer(deskRoster, async (_action, run, call) => {
    const answer = await call("DELETE", `/api/bots/a/tasks/${thread}?nextThreadId=thread-keep`).catch(() => null);
    if (!at && answer?.status !== 200) throw new Error(`delete answered ${JSON.stringify(answer)}\n${run.out().slice(-3000)}`);
    await runnerSettled(run);
    return run;
  }, env);
  return { out: run.out(), signal: run.child.signalCode };
}
type Queued = { id: string; cause: string | null; p: number };
/** The revocation jobs queued now (each with its cause and its count of `P` targets: a forgotten source's version payloads still owed). */
const queuedJobs = (db: DatabaseSync): Queued[] => (db.prepare(`SELECT json_extract(intent,'$.id') AS id, json_extract(intent,'$.cause') AS cause,
  (SELECT count(*) FROM memory_revocation_targets t WHERE t.job_id=json_extract(b.intent,'$.id') AND t.kind='P') AS p
  FROM memory_scope_bindings b WHERE subject_type='system' AND subject_id=? ORDER BY rowid`).all(REVOCATION_JOB_SUBJECT) as Array<Record<string, unknown>>)
  .map(row => ({ id: String(row.id), cause: row.cause === null ? null : String(row.cause), p: Number(row.p) }));
/** The first kill point (after the delete request's COMMIT n) whose durable state is `wanted`; every run is from the template. */
async function killWhere(thread: string, wanted: (state: { words: number; jobs: Queued[] }) => boolean) {
  // the uninterrupted delete first (a precondition: it is answered 200), for its COMMIT count: every one of them is a kill point
  await fromTemplate(); closeDatabase();
  const whole = await deleteOnServer(thread, null);
  const commits = Number(/FORGETBLANK-COMMITS (\d+)/.exec(whole.out)?.[1]);
  expect(commits, whole.out.slice(-3000)).toBeGreaterThan(0);
  const tried: string[] = [];
  for (let n = 0; n < commits; n++) {
    await fromTemplate(); closeDatabase();
    const killed = await deleteOnServer(thread, `after:${n}`);
    if (killed.signal !== "SIGKILL") break;
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    let state: { words: number; jobs: Queued[] };
    try { state = { words: versionsWithWords(look), jobs: queuedJobs(look) }; } finally { look.close(); }
    tried.push(`after:${n} ${JSON.stringify(state)}`);
    if (wanted(state)) return { at: `after:${n}`, state };
  }
  throw new Error(`no kill point of the delete left the wanted state: ${tried.join("; ")}`);
}

it("a deleted conversation whose source has more versions than one page, killed after the delete's commit, then the real server started idle: the idle start blanks the rest of its words and ends the job (the P clause of WORDS_OWED)", { timeout: 900_000 }, async () => {
  await seedTemplate();
  // the deletion's job (cause thread-deletion, not an owner Forget's) owes the source's version payloads past the commit's page (a P target)
  const { at, state } = await killWhere("thread-a", s => s.words > 0 && s.jobs.some(job => job.cause === "thread-deletion" && job.p > 0));
  const result = await onServer(deskRoster, async (_action, run) => {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // idle: no request at all, until no version keeps the words (120 s cap)
      for (const deadline = Date.now() + 120_000; versionsWithWords(db) > 0 && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      return { wordsGoneIdle: versionsWithWords(db) === 0, exited: run.exited() !== undefined };
    } finally { db.close(); }
  });
  console.info(`FORGETBLANK-CONVDELETE ${JSON.stringify({ at, atKill: state, result })}`);
  // the behavioural assertion: the idle start ran the job owing the deleted conversation's words until none is left (its later, tidy
  // phases may wait for the owner)
  expect(result).toEqual({ wordsGoneIdle: true, exited: false });
  removeTempDirSync(TEMPLATE);
});

it("a deleted conversation memory captured nothing from, killed after the delete's commit, then the real server started idle: its job ends with no owner return", { timeout: 900_000 }, async () => {
  await seedTemplate();
  // a conversation with the owner's line in the chat and nothing captured from it (capture.ts captureThreadDeletion's no-source branch)
  await fromTemplate();
  storeAnchorMessage(database(), DESK, "m-desk", "A fixture line memory never captured.", "user");
  // the bot's learning history (lessons the owner undid long ago, none from this conversation): the deletion's learning purge walks it by
  // rowid, more than the inline slice the delete request runs (INLINE_REVOCATION), so the job outlives the request's commit
  database().prepare("WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM k WHERE n<2000) INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,created_at) SELECT 'fixture-lesson-'||n,1,'a','bot','note','An unrelated fixture lesson.','typed','undone',0 FROM k").run();
  expect(Number(database().prepare("SELECT count(*) AS n FROM memory_sources WHERE thread_id=?").get(DESK)!.n)).toBe(0);
  closeDatabase(); await stopWalMaintenance();
  removeTempDirSync(TEMPLATE); cpSync(DATA_DIR, TEMPLATE, { recursive: true });
  const { at, state } = await killWhere(DESK, s => s.jobs.length === 1 && s.jobs[0]!.p === 0);
  // the queued job as the kill left it, whole (its cursor too): a slice the idle minute admitted changes it, however far it got
  const intents = (db: DatabaseSync) => (db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? ORDER BY rowid").all(REVOCATION_JOB_SUBJECT) as Array<{ intent: string }>).map(row => String(row.intent));
  const atKill = (() => { const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true }); try { return intents(look); } finally { look.close(); } })();
  const result = await onServer(deskRoster, async (_action, run) => {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // MAIN-RULING :20328 (1): idle, no request at all (the owner never comes back): the job runs to its end (120 s cap). heldIdle and the
      // owner's return are dropped: no idle minute holds a job any more (q1025-nopace-fable 918340aea0, ruled :19310)
      for (const deadline = Date.now() + 120_000; queuedJobs(db).length && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      return { ranFromKill: JSON.stringify(intents(db)) !== JSON.stringify(atKill), endsIdle: queuedJobs(db).length === 0, exited: run.exited() !== undefined };
    } finally { db.close(); }
  });
  console.info(`FORGETBLANK-NOSOURCE ${JSON.stringify({ at, atKill: state, result })}`);
  // the behavioural assertion
  expect(result).toEqual({ ranFromKill: true, endsIdle: true, exited: false });
  removeTempDirSync(TEMPLATE);
});

// MAIN-RULING :17995 (2): the bot's kept MEMORY.md (never touched, MAIN :17234) holds a line the owner saved as a memory and then forgot. The
// server's own notebook walk imported the notebook into memory BEFORE the Forget (a legacy-import chunk with the line), so the record Forget's
// own keys never named it: the Forget must end that copy too. (A notebook first imported after the Forget is forgetkill-1025's record row.)
it("NOTEBOOK: the kept MEMORY.md was imported into memory before the owner saved and then forgot the same line: the real server's record Forget leaves the line in no memory table", { timeout: 900_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  database().exec("UPDATE memory_meta SET mode='active'");
  closeDatabase(); await stopWalMaintenance();
  const line = `Fixture notebook line: the ${WORD} key sits under the mat.`, notebook = join(DATA_DIR, "workspaces", "a", "MEMORY.md");
  mkdirSync(dirname(notebook), { recursive: true });
  writeFileSync(notebook, `# Notes\n- ${line}\nAn unrelated line the owner keeps.\n`);
  const copies = (look: DatabaseSync) => Number(look.prepare("SELECT count(*) AS n FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND instr(text,?)>0").get(WORD)!.n);
  let before = 0;
  await onServer(roster, async (action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // precondition: the server's notebook walk (index.ts memory.idle.migrate) imported the notebook, line and all
      for (const deadline = Date.now() + 180_000; !(before = copies(look)) && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      expect(before, `the notebook was never imported: ${run.out().slice(-3000)}`).toBe(1);
      const saved = await action({ action: "remember", actionId: "fixture-notebook-1", text: line });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const forgot = await action({ action: "forget", kind: "record", id: (saved.body.record as { id: string }).id });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      await runnerSettled(run);
    } finally { look.close(); }
  });
  const left = wordsLeft();
  // and the notebook is not refused after it: the owner adds a line, the next start imports it (never the forgotten one)
  const added = "A later line the owner added afterwards.";
  writeFileSync(notebook, `# Notes\n- ${line}\nAn unrelated line the owner keeps.\n${added}\n`);
  let later = 0, orphan = -1;
  await onServer(roster, async (_action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      const has = () => Number(look.prepare("SELECT count(*) AS n FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND state='active' AND instr(text,?)>0").get(added)!.n),
      // and every such chunk rests on the notebook at its own version (q1026-forgetheadings r27: a chunk a line Forget replaced sits above
      // the revision, import.ts commitImportItems; a version that lost its evidence row is recalled by nothing)
      unrested = () => Number(look.prepare("SELECT count(*) AS n FROM memory_records r WHERE r.id>='legacy:' AND r.id<'legacy;' AND r.state='active' AND instr(r.text,?)>0 AND NOT EXISTS (SELECT 1 FROM memory_evidence e WHERE e.record_id=r.id AND e.record_version=r.version)").get(added)!.n);
      for (const deadline = Date.now() + 180_000; !(later = has()) && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      orphan = unrested();
      await runnerSettled(run);
    } finally { look.close(); }
  });
  const after = wordsLeft();
  console.info(`FORGETBLANK-NOTEBOOK ${JSON.stringify({ before, left, later, orphan, after })}`);
  // the behavioural assertion: the line is in no memory table (the copy's chunk and its payload included), and the changed notebook is
  // imported again without it
  expect({ left, later, orphan, after }).toEqual({ left: [], later: 1, orphan: 0, after: [] });
  // and the notebook file is kept as the owner wrote it
  expect(readFileSync(notebook, "utf8")).toContain(line);
});

// MAIN-RULING :17995 (2), the re-entry: the owner forgot a saved line, THEN the same line is in the kept MEMORY.md. The real server's next start
// imports the notebook (its notebook walk) and must leave the forgotten line out of memory, and still import the rest of the notebook.
it("NOTEBOOK-LATER: a line the owner saved and forgot is written into the kept MEMORY.md afterwards: the real server's notebook import stores the rest of the notebook, never the forgotten line", { timeout: 900_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  database().exec("UPDATE memory_meta SET mode='active'");
  closeDatabase(); await stopWalMaintenance();
  const line = `Fixture notebook line: the ${WORD} key sits under the mat.`, kept = "An unrelated line the owner keeps.";
  await onServer(roster, async (action, run) => {
    const saved = await action({ action: "remember", actionId: "fixture-notebook-2", text: line });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const forgot = await action({ action: "forget", kind: "record", id: (saved.body.record as { id: string }).id });
    expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
    await runnerSettled(run);
  });
  const notebook = join(DATA_DIR, "workspaces", "a", "MEMORY.md");
  mkdirSync(dirname(notebook), { recursive: true });
  writeFileSync(notebook, `# Notes\n- ${line}\n${kept}\n`);
  const imported = (look: DatabaseSync) => Number(look.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' AND instr(payload,?)>0").get(kept)!.n);
  let rest = 0;
  await onServer(roster, async (_action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // the server's notebook walk (index.ts memory.idle.migrate) imports the notebook: its other line is stored (180 s cap)
      for (const deadline = Date.now() + 180_000; !(rest = imported(look)) && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      await runnerSettled(run);
    } finally { look.close(); }
  });
  const left = wordsLeft();
  console.info(`FORGETBLANK-NOTEBOOK-LATER ${JSON.stringify({ rest, left })}`);
  // the behavioural assertion: the import stored the notebook without the forgotten line
  expect({ rest, left }).toEqual({ rest: 1, left: [] });
  expect(readFileSync(notebook, "utf8")).toContain(line);
});

// ASTRA :18070: a forgotten line however short (no length floor), held only by an OLDER notebook revision (an edit removed it before the
// Forget), is matched there; and only the chunk versions cut over that line end: the current chunk, which never held it, keeps its words.
it("NOTEBOOK-OLDREV: a short line only an earlier MEMORY.md revision held, then saved and forgotten: the real server's record Forget removes it from that revision and its chunk, and the current chunk keeps its words", { timeout: 900_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  database().exec("UPDATE memory_meta SET mode='active'");
  closeDatabase(); await stopWalMaintenance();
  const kept = "An unrelated line the owner keeps.", notebook = join(DATA_DIR, "workspaces", "a", "MEMORY.md");
  mkdirSync(dirname(notebook), { recursive: true });
  writeFileSync(notebook, `# Notes\n- ${WORD}\n${kept}\n`);
  const revisions = (look: DatabaseSync) => Number(look.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;'").get()!.n);
  const walk = async (want: number) => onServer(roster, async (_action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      let n = 0;
      for (const deadline = Date.now() + 180_000; (n = revisions(look)) < want && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      expect(n, `notebook revision ${want} was never imported: ${JSON.stringify(look.prepare("SELECT id,intent FROM memory_scope_bindings").all())} ${run.out().slice(-3000)}`).toBe(want);
      await runnerSettled(run);
    } finally { look.close(); }
  });
  await walk(1);
  // the owner's edit removes the line: revision 2 never holds it
  writeFileSync(notebook, `# Notes\n${kept}\n`);
  await walk(2);
  await onServer(roster, async (action, run) => {
    const saved = await action({ action: "remember", actionId: "fixture-notebook-3", text: WORD });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const forgot = await action({ action: "forget", kind: "record", id: (saved.body.record as { id: string }).id });
    expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
    await runnerSettled(run);
  });
  const left = wordsLeft();
  const current = Number(database().prepare("SELECT count(*) AS n FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND state='active' AND instr(text,?)>0").get(kept)!.n);
  console.info(`FORGETBLANK-NOTEBOOK-OLDREV ${JSON.stringify({ left, current })}`);
  // the behavioural assertion: the short line is in no memory table (the old revision's payload and chunk included), and the current chunk,
  // which never held it, is still active with its words
  expect({ left, current }).toEqual({ left: [], current: 1 });
  expect(readFileSync(notebook, "utf8")).toContain(kept);
});

// Opus self-review r22: a Forget's in-place change to the notebook's stored text must keep the byte offsets every chunk's evidence points at,
// or a SECOND Forget in the same notebook looks for its line in the wrong chunk. The notebook is over one chunk (2048 bytes): the first
// forgotten line is in chunk 0, the second starts chunk 1.
it("NOTEBOOK-TWICE: two lines of a MEMORY.md over one chunk, saved and forgotten one after the other: the real server's second record Forget still finds its line in the notebook's second chunk", { timeout: 900_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  database().exec("UPDATE memory_meta SET mode='active'");
  closeDatabase(); await stopWalMaintenance();
  const first = `Fixture first line the owner forgets: ${"the long fixture sentence goes on ".repeat(6).trim()}.`, notebook = join(DATA_DIR, "workspaces", "a", "MEMORY.md");
  let head = `# Notes\n- ${first}\n`;
  for (let n = 0; Buffer.byteLength(head) < 2048 - 100; n++) head += `Filler line ${n} the owner keeps in the notebook.\n`;
  head += `${"Last filler".padEnd(2048 - Buffer.byteLength(head) - 1, ".")}\n`;
  expect(Buffer.byteLength(head)).toBe(2048);
  mkdirSync(dirname(notebook), { recursive: true });
  writeFileSync(notebook, `${head}- ${WORD}\nA tail line the owner keeps.\n`);
  await onServer(roster, async (action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      let copies = 0;
      for (const deadline = Date.now() + 180_000; !(copies = Number(look.prepare("SELECT count(*) AS n FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND instr(text,?)>0").get(WORD)!.n)) && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      expect(copies, `the notebook was never imported: ${run.out().slice(-3000)}`).toBe(1);
      for (const [n, text] of [first, WORD].entries()) {
        const saved = await action({ action: "remember", actionId: `fixture-notebook-twice-${n}`, text });
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        const forgot = await action({ action: "forget", kind: "record", id: (saved.body.record as { id: string }).id });
        expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
        await runnerSettled(run);
      }
    } finally { look.close(); }
  });
  const left = wordsLeft();
  console.info(`FORGETBLANK-NOTEBOOK-TWICE ${JSON.stringify({ left })}`);
  // the behavioural assertion: the second forgotten line is in no memory table (its chunk included)
  expect({ left }).toEqual({ left: [] });
  expect(readFileSync(notebook, "utf8")).toContain(WORD);
});

// MAIN-RULING :18094 (1): a backup made after the kept notebook's import and before the owner's record Forget, restored over the installation
// (installation-restore.ts calls mergeDestinationMemoryDeletions), keeps the forgotten line in no memory table: the notebook's stored text
// (memory_source_versions.payload; the import never re-reads an unchanged MEMORY.md) and its chunk included, as the live Forget left them.
it("NOTEBOOK-RESTORE: a backup made after the kept MEMORY.md was imported and before the owner saved and forgot one of its lines, restored: the line is in no memory table of the restored file", { timeout: 900_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  database().exec("UPDATE memory_meta SET mode='active'");
  closeDatabase(); await stopWalMaintenance();
  const line = `Fixture notebook line: the ${WORD} key sits in the drawer.`, notebook = join(DATA_DIR, "workspaces", "a", "MEMORY.md");
  mkdirSync(dirname(notebook), { recursive: true });
  writeFileSync(notebook, `# Notes\n- ${line}\nAn unrelated line the owner keeps.\n`);
  // precondition: the real server's notebook walk imported the notebook, line and all
  await onServer(roster, async (_action, run) => {
    const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      for (const deadline = Date.now() + 180_000; !Number(look.prepare("SELECT count(*) AS n FROM memory_records WHERE id>='legacy:' AND id<'legacy;' AND instr(text,?)>0").get(WORD)!.n) && run.exited() === undefined && Date.now() < deadline;) await sleep(250);
      await runnerSettled(run);
    } finally { look.close(); }
  });
  expect(wordsLeft().filter(cell => /^memory_(records\.text|source_versions\.payload):/.test(cell)), "the notebook was never imported").toEqual(["memory_records.text:1", "memory_source_versions.payload:1"]);
  const root = join(`${DATA_DIR}-restore`), candidate = join(root, "candidate");
  removeTempDirSync(root); mkdirSync(candidate, { recursive: true });
  try {
    // the backup, then the owner saves and forgets the line through the memory route, the runner to its end
    await backup(database(), join(candidate, "messages.db"));
    closeDatabase(); await stopWalMaintenance();
    await onServer(roster, async (action, run) => {
      const saved = await action({ action: "remember", actionId: "fixture-notebook-restore", text: line });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const forgot = await action({ action: "forget", kind: "record", id: (saved.body.record as { id: string }).id });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      await runnerSettled(run);
    });
    expect(wordsLeft(), "the live Forget left the line").toEqual([]);
    // the restore of the backup over this installation
    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged).toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"), { readOnly: true });
    let left: string[];
    try { left = wordsLeft(restored); } finally { restored.close(); }
    console.info(`FORGETBLANK-NOTEBOOK-RESTORE ${JSON.stringify({ left })}`);
    // the behavioural assertion: the restored file keeps the line in no memory table (the notebook's payload and its chunk included)
    expect(left).toEqual([]);
    // and the line is blanked in place, never cut and never the whole notebook: the kept line stays, the stored text keeps its byte length
    const look = new DatabaseSync(join(candidate, "messages.db"), { readOnly: true });
    try {
      const texts = look.prepare("SELECT payload FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;'").all().map(row => String(JSON.parse(String(row.payload)).text));
      expect(texts.map(text => [text.includes("An unrelated line the owner keeps."), Buffer.byteLength(text)])).toEqual([[true, Buffer.byteLength(`# Notes\n- ${line}\nAn unrelated line the owner keeps.\n`)]]);
    } finally { look.close(); }
  } finally { removeTempDirSync(root); }
});
