/**
 * q1026-memperf M300 W11 E (DESIGN-M300-FIRSTOPEN-WAL-1026 r6 section E, EARLY ARM): the start's owed work is armed at LISTEN, before any
 * background writer runs, from four reads (receipts pending R, runner jobs queued at listen J, revoke walk W, index build I). Same boot as
 * m300-bggate-1026.test.ts: database() with its real checkpoint worker READY (asserted), a reader in another process pinning the log so
 * >= 40 MiB stays uncopied, then the listen step (armStartupWork, index.ts listen callback) and the real background runners.
 * Base 62fb6e889a: nothing arms before the first receipts COMMIT, so the first background BEGIN is admitted (E-a/E-b/E-c RED).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runAfterListen } from "../after-listen.ts";
import { isBgDeferred } from "../bg-admission.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage, updateMessage } from "../message-db.ts";
import { ownerFirst } from "../owner-first.ts";
import { startRevocationIndexBackfill } from "./revocation-index.ts";
import { quarantineLowTrust } from "./revoke-marker.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance, walMaintenanceReady } from "../wal-maintenance.ts";
import * as revocation from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { BACKFILL_NEEDED_MARKER, flipMemoryOnForUpgrade, LAST_RUN_MARKER } from "./past-chats-build.ts";
import { denyGeneration, preparedWindowIdentity, refsLookup } from "./deny-read.ts";
import { memoryRefKey, type LineageRef, type PreparedWindow } from "./lineage-types.ts";
import { CONTENT, WritetimeFixture } from "./testing/writetime-fixture.ts";

const MiB = 1024 * 1024;
// present on the fix only (read through the namespace so the base sha still loads this file and fails at the behaviour)
const early = revocation as unknown as {
  armStartupWork?: (db: DatabaseSync) => void; startupIndexProgress?: () => void; startupIndexEnded?: () => void;
  setStartupArmStallForTest?: (ms?: number) => void; resetStartupReceiptsForTest?: () => void;
};
const BEFORE_FIRST = "BgDeferred before the first receipts commit";
const file = () => join(DATA_DIR, "messages.db");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const walSize = () => { try { return statSync(file() + "-wal").size; } catch { return 0; } };
const listen = (db: DatabaseSync) => early.armStartupWork?.(db);
const until = async (done: () => boolean, ms = 30_000) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await sleep(20); return done(); };
let logs: string[] = [];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); onLog?.(logs[logs.length - 1]!); });
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(async () => {
  onLog = undefined; revocation.stopMemoryRevocation(); early.resetStartupReceiptsForTest?.(); early.setStartupArmStallForTest?.();
  vi.restoreAllMocks(); closeDatabase(); await stopWalMaintenance();
});
let onLog: ((line: string) => void) | undefined;

/** A reader in its own process: a read transaction on messages.db, begun now and held until `release`. */
async function holdReader(): Promise<{ release: () => Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_meta").get();
    process.stdout.write("held\\n"); process.stdin.on("end", () => { db.exec("COMMIT"); db.close(); process.exit(0); }); process.stdin.resume();`, file()], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => { child.stdout!.on("data", chunk => { if (String(chunk).includes("held")) resolve(); }); child.once("exit", code => reject(new Error(`reader exited ${code}`))); });
  return { release: async () => { const exited = new Promise(resolve => child.once("exit", resolve)); child.stdin!.end(); await exited; } };
}

type Terms = { receipts?: number; jobs?: number; index?: boolean };
/** The open has returned: the owed work of each term asked for, every other term isolated (the index flag ready=1, schema.ts resets it). */
async function boot(terms: Terms): Promise<DatabaseSync> {
  setMemoryMode("capture");
  appendMessage("fixture-thread", { id: "fixture-m0", at: 1, role: "user", kind: "text", text: "fixture words" });
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  db.exec("BEGIN");
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at,owner_pinned) VALUES(?,1,?,'fact','t','owner-statement','active',0,1,0)");
  const receipt = db.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'pending','pending',NULL)");
  for (let i = 0; i < (terms.receipts ?? 0); i++) { record.run(`fixture-rec-${i}`, scope); receipt.run(`fixture-rec-${i}`); }
  for (let i = 0; i < (terms.jobs ?? 0); i++) revocation.createRevocationJob(db, { v: 2, id: `fixture-job-${i}`, phases: [], c: null } as unknown as revocation.RevocationJob);
  db.prepare(`UPDATE memory_revocation_index_build SET ready=${terms.index ? "0,cursor=NULL,finished_at=NULL" : "1"} WHERE id=1`).run();
  db.exec("CREATE TABLE IF NOT EXISTS fixture_e(n INTEGER)"); db.exec("CREATE TABLE IF NOT EXISTS fixture_e_pad(b BLOB)");
  db.exec("COMMIT");
  await until(() => walMaintenanceReady());
  return db;
}
/** >= 40 MiB of log the held reader keeps uncopied. */
function pressure(db: DatabaseSync, what: string): void {
  db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<48) INSERT INTO fixture_e_pad(b) SELECT randomblob(1048576) FROM seq").run();
  expect({ ready: walMaintenanceReady(), uncopied: walSize() > 40 * MiB && walSize() < 512 * MiB }, `${what} fixture: a ready worker and 40-512 MiB of log the pinned reader keeps uncopied`).toEqual({ ready: true, uncopied: true });
}
const attempt = (write: () => void) => { try { write(); return "admitted"; } catch (error) { return isBgDeferred(error) ? "try later" : `error ${String(error)}`; } };
const insert = (d: DatabaseSync) => { d.prepare("INSERT INTO fixture_e(n) VALUES(1)").run(); };
/** The first NON-exempt background BEGIN (a memory-worker transaction; never the "startup" source). */
const background = () => ioBudget.withSource("memory-worker", () => transaction(insert));
const jobsQueued = (db: DatabaseSync) => Number(db.prepare(`SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=? AND state IN ('granted','revoked')`).get(revocation.REVOCATION_JOB_SUBJECT)!.n);

it("E-a receipts pending only: the first background BEGIN after listen, before any receipts COMMIT, meets BgDeferred and owed() is true", async () => {
  const db = await boot({ receipts: 4 });
  const reader = await holdReader();
  try {
    pressure(db, "E-a");
    listen(db);
    expect({ owed: revocation.startupWorkOwed(), first: attempt(background) }, `E-a ${BEFORE_FIRST}`).toEqual({ owed: true, first: "try later" });
  } finally { await reader.release(); }
}, 120_000);

it("E-b runner jobs only: the job slice's beginBackground is refused while >= 32 MiB is uncopied; after the last job <= upto commits, owed() is false", async () => {
  const db = await boot({ jobs: 3 });
  const reader = await holdReader();
  let released = false;
  try {
    pressure(db, "E-b");
    listen(db);
    revocation.resetMemoryRevocationStats();
    revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 5, pauseMs: 5 });
    await sleep(1_500);
    expect({ refused: revocation.memoryRevocationStats.lockedRetries > 0, queued: jobsQueued(db) }, `E-b ${BEFORE_FIRST}`).toEqual({ refused: true, queued: 3 });
    await reader.release(); released = true;
    expect(await until(() => jobsQueued(db) === 0), "E-b the jobs run once the log is copied").toBe(true);
    expect(revocation.startupWorkOwed(), "E-b after the last job <= upto committed nothing is owed").toBe(false);
  } finally { if (!released) await reader.release(); }
}, 120_000);

it("E-c index owed only: the first revocation-index beginBackground is refused", async () => {
  const db = await boot({ index: true });
  const reader = await holdReader();
  try {
    pressure(db, "E-c");
    listen(db);
    const fill = startRevocationIndexBackfill(db, { busy: () => false, retryMs: 5, pauseMs: 5, onSlice: early.startupIndexProgress } as Parameters<typeof startRevocationIndexBackfill>[1]);
    await sleep(1_000); fill.stop();
    expect({ refused: fill.stats.lockedRetries > 0, slices: fill.stats.slices }, `E-c ${BEFORE_FIRST}`).toEqual({ refused: true, slices: 0 });
  } finally { await reader.release(); }
}, 120_000);

it("E-d no work (guard): owed() false at every BEGIN, no deferral, armStartupWork writes nothing", async () => {
  const db = await boot({});
  const reader = await holdReader();
  try {
    pressure(db, "E-d");
    const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n), size = walSize();
    listen(db);
    expect({ writes: Number(db.prepare("SELECT total_changes() AS n").get()!.n) - changes, grown: walSize() - size }, "E-d armStartupWork writes nothing").toEqual({ writes: 0, grown: 0 });
    expect({ owed: revocation.startupWorkOwed(), write: attempt(background) }, "E-d with nothing owed the background write is admitted").toEqual({ owed: false, write: "admitted" });
  } finally { await reader.release(); }
}, 120_000);

it("E-e an owner turn live mid-arm: its write and the background write it overlaps are admitted", async () => {
  const db = await boot({ receipts: 4 });
  const reader = await holdReader();
  try {
    pressure(db, "E-e");
    listen(db);
    const turn = ownerFirst.beginOwnerTurn();
    try {
      expect({ owner: attempt(() => transaction(insert)), background: attempt(background) }, "E-e owner write and overlapped background write admitted").toEqual({ owner: "admitted", background: "admitted" });
    } finally { turn(); }
  } finally { await reader.release(); }
}, 120_000);

it("E-f disarm: with the reader released and the J and I terms ended, a background BEGIN at >= 32 MiB uncopied is admitted", async () => {
  const db = await boot({ jobs: 2, index: true });
  listen(db);
  revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 5, pauseMs: 5 });
  const fill = startRevocationIndexBackfill(db, { busy: () => false, retryMs: 5, pauseMs: 5, onSlice: early.startupIndexProgress } as Parameters<typeof startRevocationIndexBackfill>[1]);
  void fill.done.finally(() => early.startupIndexEnded?.());
  expect(await until(() => jobsQueued(db) === 0), "E-f fixture: the start-owed jobs ran").toBe(true);
  expect(await until(() => Number(db.prepare("SELECT ready FROM memory_revocation_index_build WHERE id=1").get()!.ready) === 1), "E-f fixture: the index is built").toBe(true);
  await sleep(50);
  const reader = await holdReader(); // the log pinned a second time, so no copy finishes before the check
  try {
    pressure(db, "E-f");
    expect({ owed: revocation.startupWorkOwed(), write: attempt(background) }, "E-f every term ended: the background write is admitted").toEqual({ owed: false, write: "admitted" });
  } finally { await reader.release(); fill.stop(); }
}, 120_000);

it("E-g one older job plus a Forget queued after listen: once the older job commits, owed() is false while the later job is still queued", async () => {
  const db = await boot({ jobs: 1 });
  listen(db);
  revocation.createRevocationJob(db, { v: 2, id: "fixture-forget-after-listen", phases: [], c: null } as unknown as revocation.RevocationJob);
  let atEnd: { owed: boolean; queued: number } | null = null;
  onLog = line => { if (atEnd === null && line.includes("term J ended")) atEnd = { owed: revocation.startupWorkOwed(), queued: jobsQueued(db) }; };
  revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 5, pauseMs: 5 });
  await until(() => jobsQueued(db) === 0);
  expect(atEnd, "E-g J ends at the older job's commit, the later Forget job still queued").toEqual({ owed: false, queued: 1 });
}, 120_000);

it("E-h1 BOUND: the one start-owed job throws on every step: after its first throw owed() is false", async () => {
  const db = await boot({ jobs: 1 });
  // a fixture seam on its step: every write to the job's own row fails
  db.exec(`CREATE TEMP TRIGGER fixture_step_fails_u BEFORE UPDATE ON memory_scope_bindings WHEN old.subject_id='${revocation.REVOCATION_JOB_SUBJECT}' BEGIN SELECT RAISE(ABORT,'fixture step fails'); END`);
  db.exec(`CREATE TEMP TRIGGER fixture_step_fails_d BEFORE DELETE ON memory_scope_bindings WHEN old.subject_id='${revocation.REVOCATION_JOB_SUBJECT}' BEGIN SELECT RAISE(ABORT,'fixture step fails'); END`);
  listen(db);
  expect(revocation.startupWorkOwed(), "E-h1 owed at listen").toBe(true);
  revocation.resetMemoryRevocationStats();
  revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 5, pauseMs: 5 });
  expect(await until(() => revocation.memoryRevocationStats.errorRetries > 0 || logs.some(line => line.includes("term J ended")), 10_000), "E-h1 fixture: the job threw").toBe(true);
  await sleep(20);
  expect({ owed: revocation.startupWorkOwed(), queued: jobsQueued(db) }, "E-h1 after its first throw the job no longer holds the start").toEqual({ owed: false, queued: 1 });
}, 120_000);

it("E-h2 BOUND: receipts owed at listen with the memory worker never started: owed() true at listen, false once the stall bound passed", async () => {
  const db = await boot({ receipts: 4 });
  early.setStartupArmStallForTest?.(300);
  listen(db);
  expect(revocation.startupWorkOwed(), "E-h2 receipts owed at listen arm the start").toBe(true);
  await sleep(600);
  expect(revocation.startupWorkOwed(), "E-h2 no receipts commit within the stall bound: the term ended").toBe(false);
}, 120_000);

it("E-j after-listen steps: a one-shot step body under the 'startup' source is admitted with E armed and >= 32 MiB uncopied", async () => {
  const db = await boot({ receipts: 4 });
  const reader = await holdReader();
  try {
    pressure(db, "E-j");
    listen(db);
    let step = "not run";
    await runAfterListen([{ name: "fixtureResend", run: () => { step = attempt(() => transaction(insert)); } }], { fallbackMs: 0, first: Promise.resolve() });
    expect({ owed: revocation.startupWorkOwed(), step }, "E-j the after-listen step's write is admitted").toEqual({ owed: true, step: "admitted" });
  } finally { await reader.release(); }
}, 120_000);

it("E-w revoke walk owed at listen only, the runner wake held back: the first background BEGIN meets BgDeferred before the first receipts commit", async () => {
  const db = await boot({});
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(1,'fixture','fixture-root',0,0,'fixture','','active')").run();
  const reader = await holdReader();
  try {
    pressure(db, "E-w");
    listen(db);
    expect({ owed: revocation.startupWorkOwed(), first: attempt(background) }, `E-w ${BEFORE_FIRST}`).toEqual({ owed: true, first: "try later" });
  } finally { await reader.release(); }
}, 120_000);

// E-i (page E4, Opus r6 M1; n2: the wake that is not under "startup", as the keep-all repair's asynchronous completion wakes it): the runner's
// start pass retryQuarantinedAtStart writes through beginBackground; with E armed and >= 32 MiB uncopied it meets BgDeferred, so recall stays
// held (quarantineLowTrust.unproven, read by memory/deny-read.ts) until a retry lands after the copy: held, never a leak, and it clears.
it("E-i a quarantined job at the runner's wake with E armed and >= 32 MiB uncopied: recall is held while the pass is owed and clears after the copy", async () => {
  const db = await boot({ receipts: 4 });
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(7,'fixture','fixture-root',0,0,'fixture','','quarantined')").run();
  const reader = await holdReader();
  let released = false;
  try {
    pressure(db, "E-i");
    listen(db);
    revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 50, pauseMs: 5 });
    expect({ owed: revocation.startupWorkOwed(), held: quarantineLowTrust.unproven }, "E-i the start pass met try later: recall is held, never trusted").toEqual({ owed: true, held: true });
    await reader.release(); released = true;
    expect(await until(() => !quarantineLowTrust.unproven, 20_000), "E-i the pass lands after the copy: the hold clears").toBe(true);
  } finally { if (!released) await reader.release(); }
}, 120_000);

// r17 (open after r16): the bound of the J, I and W terms (b3: STARTUP_ARM_STALL_MS with no COMMIT by its own writer), each term alone and
// its writer never started: owed() is true at listen and false once the bound passed, with the term's own counts-only end line.
const walkOwed = (db: DatabaseSync, n = 1) => {
  const job = db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'fixture','fixture-root',0,0,'fixture','','active')");
  for (let i = 0; i < n; i++) job.run(i + 1);
};
it.each([
  { term: "J", terms: { jobs: 1 } as Terms, walk: false },
  { term: "I", terms: { index: true } as Terms, walk: false },
  { term: "W", terms: {} as Terms, walk: true },
])("E-h3 BOUND term $term owed at listen, its writer never started: owed() true at listen, false once the stall bound passed", async ({ term, terms, walk }) => {
  const db = await boot(terms);
  if (walk) walkOwed(db);
  early.setStartupArmStallForTest?.(300);
  listen(db);
  expect(revocation.startupWorkOwed(), `E-h3 ${term} owed at listen arms the start`).toBe(true);
  await sleep(600);
  expect({ owed: revocation.startupWorkOwed(), ended: logs.filter(line => line.includes(`term ${term} ended (stall`)).length }, `E-h3 ${term} no commit by its writer within the bound: the term ended once`).toEqual({ owed: false, ended: 1 });
}, 120_000);

// r17: N=10 and N=1000 of each counted term (R receipts, J jobs, W walks; I is one row, memory_revocation_index_build id=1, so it has no N):
// the arm is the same one-row read at any N, writes nothing, and the first background BEGIN meets try later.
it.each([10, 1000].flatMap(n => [
  { term: "R", n, terms: { receipts: n } as Terms, walk: 0 },
  { term: "J", n, terms: { jobs: n } as Terms, walk: 0 },
  { term: "W", n, terms: {} as Terms, walk: n },
]))("E-n term $term at N=$n: armed at listen with no write, the first background BEGIN meets BgDeferred before the first receipts commit", async ({ term, n, terms, walk }) => {
  const db = await boot(terms);
  if (walk) walkOwed(db, walk);
  const reader = await holdReader();
  try {
    pressure(db, `E-n ${term} ${n}`);
    const changes = Number(db.prepare("SELECT total_changes() AS n").get()!.n);
    listen(db);
    expect({ owed: revocation.startupWorkOwed(), writes: Number(db.prepare("SELECT total_changes() AS n").get()!.n) - changes, first: attempt(background) }, `E-n ${term} N=${n} ${BEFORE_FIRST}`).toEqual({ owed: true, writes: 0, first: "try later" });
  } finally { await reader.release(); }
}, 120_000);

// r17: E-d's counts. With nothing owed neither listen nor the admitted background write grants a catch-up copy (the C3 refusal and the
// receipts commit are the only sites that grant one, each with its checkpoint request beside it: wal-maintenance.ts startupBackgroundGate).
it("E-d2 no work (guard): listen and the admitted background write grant no catch-up copy", async () => {
  const db = await boot({});
  const reader = await holdReader();
  try {
    pressure(db, "E-d2");
    const grants = vi.spyOn(ioBudget, "grantCatchupCopy");
    listen(db);
    const write = attempt(background);
    expect({ owed: revocation.startupWorkOwed(), write, grants: grants.mock.calls.length }, "E-d2 nothing owed: no grant at listen or at the write").toEqual({ owed: false, write: "admitted", grants: 0 });
  } finally { await reader.release(); }
}, 120_000);

// r17 (E-j on the real step bodies, page :283-285): the pastChats step body is the real flipMemoryOnForUpgrade (index.ts pastChats step) on an
// install upgraded with memory never configured, and the busy-resend settle's write is the real message-db updateMessage (the store patch
// settleBusyResendsAtBoot ends in, message-db.ts updateMessage). Each swallows its own error, so one C3 refusal would drop it for the session.
it("E-j2 the real pastChats flip and the resend settle's message write, run as after-listen steps with E armed and >= 32 MiB uncopied, both land", async () => {
  const db = await boot({ receipts: 4 });
  appendMessage("fixture-thread", { id: "fixture-busy", at: 2, role: "bot", kind: "text", text: "trying again" });
  db.prepare("UPDATE memory_meta SET mode='off',policy_revision=0 WHERE id=1").run();
  db.prepare("DELETE FROM memory_scope_bindings WHERE id IN (?,?)").run(LAST_RUN_MARKER, BACKFILL_NEEDED_MARKER);
  const reader = await holdReader();
  try {
    pressure(db, "E-j2");
    listen(db);
    let flipped: unknown = "not run";
    await runAfterListen([
      { name: "interruptedTurns", run: () => updateMessage("fixture-thread", { id: "fixture-busy", at: 2, role: "bot", kind: "text", text: "settled" } as Parameters<typeof updateMessage>[1]) },
      { name: "pastChats", run: () => { flipped = flipMemoryOnForUpgrade("fixture-version"); } },
    ], { fallbackMs: 0, first: Promise.resolve() });
    const row = db.prepare("SELECT text FROM messages WHERE thread_id='fixture-thread' AND id='fixture-busy'").get();
    const meta = db.prepare("SELECT mode FROM memory_meta WHERE id=1").get();
    const marker = db.prepare("SELECT 1 AS n FROM memory_scope_bindings WHERE id=?").get(BACKFILL_NEEDED_MARKER);
    expect({ owed: revocation.startupWorkOwed(), resend: row?.text, flipped, mode: meta?.mode, backfillOwed: Boolean(marker) }, "E-j2 both after-listen step writes landed")
      .toEqual({ owed: true, resend: "settled", flipped: true, mode: "active", backfillOwed: true });
  } finally { await reader.release(); }
}, 120_000);

// r17 (E-i on the real reader, the deny-read.ts fallback): the quarantine world of scale-quarantine-late-1023 W-QLOW-RETRY built in the
// app's messages.db: scope s-bot past the 256-row read limit, job 7 quarantined with its row at lsn 55 above the record (lsn 50) and no
// stored mark. While E holds the runner's start pass (BgDeferred), the send fence's real refsLookup withholds the record (keyWindows: the
// mark is not proven, everything on the key is held); once the copy lets the pass land, the mark is stored and the record is shown.
const QUARANTINE_LOW = "memory-revoke-quarantine-low";
it("E-i2 a quarantined job's deferred start pass: the real reader withholds the record while the pass is owed and shows it once the pass lands", async () => {
  const db = await boot({ receipts: 4 });
  const f = new WritetimeFixture(db).cert(true).ready("room", true);
  db.exec("BEGIN");
  f.source("src", "s-bot").record("rec", 1, "s-bot", ["src"]);
  db.exec("UPDATE memory_record_lsn SET created_lsn=50 WHERE id='rec'");
  f.reply("room", "parent", 20, { turnLsn: 15 }).reply("room", "late", 40, { turnLsn: 35 }).denyLine("room", 20, 7).job(7, 30);
  db.prepare("UPDATE memory_revoke_jobs SET phase='mark',state='quarantined' WHERE revoke_id=7").run();
  const scope = db.prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES('s-bot',?,?)");
  for (let i = 0; i < 300; i++) scope.run(60 + i, 100000 + i);
  db.prepare("UPDATE memory_lsn SET next=5000 WHERE id=1").run();
  f.pendingScope("s-bot", 55, 7);
  db.exec("COMMIT");
  const ref = { kind: "record" as const, id: "rec", version: 1 }, refs: LineageRef[] = [{ kind: "memory", ref }];
  const mark = () => db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(QUARANTINE_LOW)?.intent;
  const judged = () => {
    const window: PreparedWindow = { reader: CONTENT, generation: denyGeneration(db), identity: preparedWindowIdentity(db), memoryKeys: new Set([memoryRefKey(ref)]), open: true };
    return refsLookup(db, refs, CONTENT, true, window);
  };
  expect(mark(), "E-i2 fixture: no stored mark").toBeUndefined();
  const reader = await holdReader();
  let released = false;
  try {
    pressure(db, "E-i2");
    listen(db);
    revocation.wakeMemoryRevocation(() => db, { busy: () => false, retryMs: 50, pauseMs: 5 });
    expect({ owed: revocation.startupWorkOwed(), mark: mark(), verdict: judged() }, "E-i2 the start pass met try later: the record is withheld, never shown")
      .toMatchObject({ owed: true, mark: undefined, verdict: { state: "withheld", reason: "scope-deny" } });
    await reader.release(); released = true;
    expect(await until(() => mark() !== undefined, 20_000), "E-i2 the pass lands after the copy").toBe(true);
    expect({ mark: mark(), verdict: judged() }, "E-i2 the mark is proven again: the record is shown").toMatchObject({ mark: '{"s":55}', verdict: { state: "shown" } });
  } finally { if (!released) await reader.release(); }
}, 120_000);
