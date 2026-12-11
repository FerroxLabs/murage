// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-bootcounter (MAIN-RULING n4:15701 (2), cl-roomsend5/NEXT.md 3; W-A4 from fix/roomsend3 server/roomsend5-boot.test.ts, owner of that file:
// the cl-roomsend lane; owner of the counter loop index.ts memory.openTurnsBoot: the q1025-bootlock family). A real server/index.ts start (spawned,
// as Electron does) on a data dir a first start made, against a real second node:sqlite process that takes messages.db's write lock when the start
// reaches the boot send close (send-store.ts completeUnresolved). server/testing/boot-step-hold-preload.mjs only times the take and the give-up
// line; COUNTER_MARK below only times (and, for the guard row, ends the hold just before) the counter's own try (open-turns.ts bumpOpenTurnsBoot).
// Each hold run is compared with a control run on the same box (the holder takes the lock and lets go at once), so a loaded box moves both.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PRELOAD = join(SERVER_DIR, "testing", "boot-step-hold-preload.mjs");
/** the start's one boot lock budget for these runs (read-only-start.ts MURAGE_TEST_BOOT_LOCK_WAIT_MS): the send close's 1 s spends it */
const BUDGET_MS = 1_000;
/** the counter step's bound (MAIN-RULING n4:15701 (2)): the 1 s floor a spent budget still waited at the counter is gone */
const COUNTER_BOUND_MS = 500;
// the listening callback's time, from the server itself (the health poll only bounds it from above)
const LISTEN_MARK = "data:text/javascript," + encodeURIComponent(`import net from "node:net"; const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) { const i = args.findIndex((a) => typeof a === "function"); if (i >= 0) { const cb = args[i]; const self = this;
args[i] = function (...rest) { process.stdout.write("BC-LISTEN " + (self.address()?.port ?? 0) + " " + Date.now() + String.fromCharCode(10)); return cb.apply(this, rest); }; }
return listen.apply(this, args); };`);
/** a working turn source (open-turns.ts keeps it in memory_open_turns with the start counter of the moment it is written) */
const TURN_INSERT = "INSERT INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,'bc-w','bc-t',NULL,'bc-turn',1,'h','turn','harness','working',NULL,'active')";
// the counter's try: the first BEGIN IMMEDIATE with bumpOpenTurnsBoot on the stack is timed; with BC_LET_AT_COUNTER the holder is told to let go
// first (and has let go) so that try meets a free file after the budget is spent. It calls the original with the original arguments. The caller
// name is joined at run time: this data: URL is itself a frame on every stack, and its text must not carry the name.
const COUNTER_MARK = "data:text/javascript," + encodeURIComponent(`import { DatabaseSync } from "node:sqlite"; import fs from "node:fs"; import path from "node:path"; import { syncBuiltinESMExports } from "node:module";
const dir = process.env.BOOT_STEP_HOLD ? JSON.parse(process.env.BOOT_STEP_HOLD).dir : ""; const exec = DatabaseSync.prototype.exec; let seen = false, tries = 0;
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); const caller = ["bumpOpen", "TurnsBoot"].join("");
// every count that is made prints BC-BUMP after its write (the order against BC-LISTEN on this one stdout is the order in the process); with
// BC_LATE_HOLD (a second holder's dir) the counter's second BEGIN IMMEDIATE, the late count after a refused try, first has that holder take the lock
const late = process.env.BC_LATE_HOLD ?? "", bump = "UPDATE memory_open_turns_build SET boot=boot+1 WHERE id=1";
DatabaseSync.prototype.exec = function (sql, ...rest) {
  const counting = sql === "BEGIN IMMEDIATE" && new Error().stack.includes(caller);
  if (counting && ++tries === 2 && late) { fs.writeFileSync(path.join(late, "go"), ""); for (const end = Date.now() + 10000; Date.now() < end && !fs.existsSync(path.join(late, "held"));) nap(5);
    process.stdout.write((fs.existsSync(path.join(late, "held")) ? "BC-LATEHOLD " : "BC-LATEHOLD-NONE ") + Date.now() + String.fromCharCode(10)); }
  if (sql === bump) { const result = exec.call(this, sql, ...rest); process.stdout.write("BC-BUMP " + Date.now() + String.fromCharCode(10)); return result; }
  if (!seen && counting) { seen = true;
    if (process.env.BC_LET_AT_COUNTER && dir) { fs.writeFileSync(path.join(dir, "let"), ""); for (const end = Date.now() + 10000; Date.now() < end && !fs.existsSync(path.join(dir, "gone"));) nap(5); }
    process.stdout.write("BC-COUNTER " + Date.now() + String.fromCharCode(10)); }
  return exec.call(this, sql, ...rest); };
// with BC_ADMIT_REFUSE, the first WAL admission check (wal-maintenance.ts assertWalWriteAdmission, its statSync of the -wal file) made inside a
// lock-budget wrapper (database.ts) called from index.ts (the counter's spent-budget try) once the lock was taken first tells the holder to let go and waits until it
// has, then fails that stat with EIO, so the admission refuses the counter ("wal-recovery") while the writer lock is free (names joined as above)
if (process.env.BC_ADMIT_REFUSE && dir) { const stat = fs.statSync, budget = ["withBusy", "Budget"].join(""); let refused = false;
  fs.statSync = function (file, ...rest) {
    if (!refused && typeof file === "string" && file.endsWith("-wal") && fs.existsSync(path.join(dir, "held"))) {
      const frames = new Error().stack.split(String.fromCharCode(10)), i = frames.findIndex(f => f.includes(budget));
      if (i > 0 && /index[.]ts:[0-9]+/.test(frames[i + 1] ?? "")) { refused = true;
        fs.writeFileSync(path.join(dir, "let"), ""); for (const end = Date.now() + 10000; Date.now() < end && !fs.existsSync(path.join(dir, "gone"));) nap(5);
        process.stdout.write("BC-ADMIT " + Date.now() + " free=" + fs.existsSync(path.join(dir, "gone")) + String.fromCharCode(10));
        throw Object.assign(new Error("EIO: i/o error, stat"), { code: "EIO" }); } }
    return stat.call(this, file, ...rest); };
  syncBuiltinESMExports(); }
// with BC_OWN_TURN, the start writes a working turn of that id on its own connection right after its rowid read before listen (caller name
// joined at run time as above): a turn of this start that carries the old count, written before the late count
const own = process.env.BC_OWN_TURN, mark = ["openTurns", "HighWater"].join(""), prepare = DatabaseSync.prototype.prepare; let wrote = false;
if (own) DatabaseSync.prototype.prepare = function (sql, ...rest) { const st = prepare.call(this, sql, ...rest);
  if (wrote || !new Error().stack.includes(mark)) return st; const get = st.get, db = this;
  st.get = function (...args) { const row = get.apply(this, args); if (!wrote) { wrote = true; prepare.call(db, ${JSON.stringify(TURN_INSERT)}).run(own); process.stdout.write("BC-OWN " + Date.now() + String.fromCharCode(10)); } return row; };
  return st; };`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const homes: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes) removeTempDirSync(home);
});

type Hold = { sql: string; caller: string; mark?: string; releaseOnMark?: boolean };
function start(home: string, port: number, hold?: Hold & { dir: string }, env: Record<string, string> = {}) {
  let out = "";
  const child = spawn(process.execPath, ["--import", LISTEN_MARK, "--import", COUNTER_MARK, ...(hold ? ["--import", PRELOAD] : []), join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", ...env, ...(hold ? { BOOT_STEP_HOLD: JSON.stringify(hold) } : {}) },
  });
  children.push(child);
  child.stdout!.on("data", c => { out += c; }); child.stderr!.on("data", c => { out += c; });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, exited, out: () => out };
}
async function health(port: number, ms: number, exited: Promise<unknown>): Promise<boolean> {
  let gone = false; void exited.then(() => { gone = true; });
  for (const end = Date.now() + ms; Date.now() < end && !gone;) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* not up yet */ }
    await sleep(50);
  }
  return false;
}

// The other program: waits for the start to reach the step ("go"), takes the write lock (BEGIN IMMEDIATE, waiting as long as needed), says "held",
// keeps it `minHold` ms or until a "let" from the start, then lets go and says "gone".
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs"); const path = require("node:path");
const [file, dir, minHold] = [process.argv[1], process.argv[2], Number(process.argv[3])];
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
while (!fs.existsSync(path.join(dir, "go"))) nap(5);
const db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=600000"); db.exec("BEGIN IMMEDIATE");
const heldAt = Date.now(); fs.writeFileSync(path.join(dir, "held"), String(heldAt));
while (Date.now() < heldAt + minHold && !fs.existsSync(path.join(dir, "let"))) nap(5);
db.exec("ROLLBACK"); db.close(); fs.writeFileSync(path.join(dir, "gone"), ""); process.stdout.write("GONE " + Date.now() + "\\n");`;

let fixture = "";
beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "bootcounter-fixture-")); homes.push(home);
  const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const port = await freePortBlock([0, 1], 22_811, 200);
  const first = start(home, port);
  expect(await health(port, 120_000, first.exited), first.out().slice(-4000)).toBe(true);
  await waitForExit(first.child, { signal: "SIGTERM" });
  fixture = home;
}, 180_000);

function sql<T>(file: string, run: (db: DatabaseSync) => T): T { const db = new DatabaseSync(file); try { return run(db); } finally { db.close(); } }
/** a send the last run left dispatched with no line, so the boot send close has a row to close (the step the lock lands on) */
const addDispatched = (file: string) => sql(file, db => db.prepare("INSERT INTO owner_sends (kind, owner_id, thread_id, queue_id, fingerprint, text, status, dispatched, created_at, updated_at) VALUES ('bot','bc-owner','bc-thread','bc-q1','fp','hello bc','dispatched',1,1,1)").run());
/** the start counter (open-turns.ts bumpOpenTurnsBoot) */
const bootCount = (file: string) => sql(file, db => Number((db.prepare("SELECT boot FROM memory_open_turns_build WHERE id=1").get() as { boot: number } | undefined)?.boot ?? NaN));
const at = (out: string, what: RegExp) => Number(what.exec(out)?.[1] ?? NaN);
const GIVE_UP = "[memory] open turns";
/** an earlier start's working turn (W-A5, W-A5b) and a turn's outcome now */
const seed = (file: string) => sql(file, db => { db.exec("INSERT INTO memory_scopes VALUES('bc-w','workspace','owner','[]',0)"); db.prepare(TURN_INSERT).run("turn:bc-earlier"); });
const outcome = (file: string, id: string) => sql(file, db => String((db.prepare("SELECT outcome FROM memory_sources WHERE id=?").get(id) as { outcome?: string } | undefined)?.outcome));

/** One start with the lock landing on the boot send close. */
async function run(name: string, minHold: number, opts: { mark?: string; env?: Record<string, string>; caller?: string; seed?: (file: string) => void; whileUp?: (file: string) => Promise<Record<string, string>>; lateHold?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), `bootcounter-${name}-`)); homes.push(home);
  cpSync(fixture, home, { recursive: true });
  const file = join(home, ".murage", "messages.db");
  addDispatched(file); opts.seed?.(file);
  const bootBefore = bootCount(file);
  const dir = join(home, "hold"); mkdirSync(dir);
  const port = await freePortBlock([0, 1], 22_911, 200);
  const lock = spawn(process.execPath, ["-e", HOLDER, file, dir, String(minHold)], { stdio: ["ignore", "pipe", "inherit"] }); children.push(lock);
  // a second holder for the late count (W-A5c): takes the lock when the late count first tries and keeps it `lateHold` ms
  const late = join(home, "hold2"); mkdirSync(late);
  const lock2 = opts.lateHold === undefined ? undefined : spawn(process.execPath, ["-e", HOLDER, file, late, String(opts.lateHold)], { stdio: ["ignore", "pipe", "inherit"] });
  if (lock2) children.push(lock2);
  const server = start(home, port, { sql: "BEGIN IMMEDIATE", caller: opts.caller ?? "completeUnresolved", dir, mark: GIVE_UP, ...(opts.mark ? { releaseOnMark: true } : {}) },
    { ...opts.env, ...(lock2 ? { BC_LATE_HOLD: late } : {}) });
  const listened = await health(port, 120_000, server.exited);
  const listenAt = at(server.out(), new RegExp(`BC-LISTEN ${port} (\\d+)`));
  const up = listened && opts.whileUp ? await opts.whileUp(file) : undefined;
  if (listened) await waitForExit(server.child, { signal: "SIGTERM" });
  const code = await server.exited;
  for (const holder of [lock, lock2]) if (holder && holder.exitCode === null) await waitForExit(holder, { signal: "SIGKILL" });
  const out = server.out();
  const heldAt = at(out, /STEP-HOLD held (\d+)/), markAt = at(out, /STEP-HOLD mark (\d+)/), counterAt = at(out, /BC-COUNTER (\d+)/);
  const r = { up, listened, code, out, heldAt, counterAt, markAt, listenAt, bootBefore, bootAfter: bootCount(file),
    toListen: listenAt - heldAt, toMark: markAt - heldAt, counterMs: markAt - counterAt, gaveUp: out.includes(GIVE_UP),
    // the counts made (BC-BUMP lines) and where the first one stands against this server's listen line and the late holder's take
    bumps: out.split("BC-BUMP ").length - 1, bumpAfterListen: out.indexOf(`BC-LISTEN ${port} `) >= 0 && out.indexOf("BC-BUMP ") > out.indexOf(`BC-LISTEN ${port} `),
    bumpAfterLateHold: out.indexOf("BC-LATEHOLD ") >= 0 && out.indexOf("BC-BUMP ") > out.indexOf("BC-LATEHOLD ") };
  console.log(`[bootcounter ${name}] listened=${listened} code=${code} held->counter try=${counterAt - heldAt} ms counter try->give-up=${r.counterMs} ms held->listen=${r.toListen} ms boot ${bootBefore}->${r.bootAfter}\n` +
    out.split("\n").filter(l => /STEP-HOLD|BC-COUNTER|BC-ADMIT|BC-BUMP|BC-LATEHOLD|BC-LISTEN|open turns|SQLITE|busy/.test(l)).slice(0, 30).join("\n"));
  return r;
}

describe("q1025-bootcounter W-A4 on a real boot: a start whose one lock budget is spent does not wait at the open-turns counter", () => {
  it("W-A4: the lock spends the budget at the send close and stays through the counter: the counter's one try gives up within 500 ms and the start listens (the count is made after listen, W-A5)", async () => {
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(BUDGET_MS) };
    const control = await run("a4-control", 0, { env });
    const r = await run("a4", 20_000, { mark: GIVE_UP, env });
    expect({ controlListened: control.listened, controlCounted: control.bootAfter === control.bootBefore + 1, held: r.heldAt > 0, counterTry: r.counterAt > r.heldAt,
      gaveUp: r.markAt >= r.counterAt, listened: r.listened }, r.out.slice(-6000))
      .toEqual({ controlListened: true, controlCounted: true, held: true, counterTry: true, gaveUp: true, listened: true });
    // the counter's try under a spent budget: base waits the plain 1 s (db-busy.ts DEFAULT_BUSY_MS) at open-turns.ts BEGIN IMMEDIATE before it gives up
    // (the count itself is made after listen since r3, MAIN-RULING n4:15745 (2): W-A5 asserts it; this row may stop the start before that)
    expect({ counterLate: !(r.counterMs < COUNTER_BOUND_MS) },
      `counter try->give-up ${r.counterMs} ms, held->counter line ${r.toMark} ms, held->listen ${r.toListen} ms, clean held->listen ${control.toListen} ms`)
      .toEqual({ counterLate: false });
  }, 300_000);

  it("W-A4b guard: the budget is spent but the lock is gone when the counter tries: the start is still counted, once, with no give-up line", async () => {
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(BUDGET_MS), BC_LET_AT_COUNTER: "1" };
    // the holder lets go at the counter's try at the latest (BC_LET_AT_COUNTER), and by itself half a second after the budget is spent, so a start
    // that never tries still gets past the later boot steps to this row's assertions
    const r = await run("a4b", BUDGET_MS + 500, { env });
    expect({ held: r.heldAt > 0, listened: r.listened }, r.out.slice(-6000)).toEqual({ held: true, listened: true });
    // the counter still tries once the budget is spent (the send close's 1 s), before listen, meets the free file and counts this start exactly
    // once (a count left to after listen, r3, is only for a refused try)
    expect({ triedSpent: r.counterAt - r.heldAt >= BUDGET_MS, beforeListen: r.counterAt < r.listenAt, counted: r.bootAfter - r.bootBefore, gaveUp: r.gaveUp },
      `held->counter try ${r.counterAt - r.heldAt} ms, counter try->listen ${r.listenAt - r.counterAt} ms, boot ${r.bootBefore}->${r.bootAfter}`).toEqual({ triedSpent: true, beforeListen: true, counted: 1, gaveUp: false });
  }, 300_000);

  it("W-A4c guard: with budget left, a lock on the counter itself that outlasts the old tries' naps is waited out: the start is counted, once, with no give-up line", async () => {
    // the lock lands on the counter's own BEGIN IMMEDIATE and is held 1.5 s: a counter that never waited would spend its five tries (naps 0.1-0.4 s)
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: "60000" };
    const r = await run("a4c", 1_500, { env, caller: ["bumpOpen", "TurnsBoot"].join("") });
    expect({ held: r.heldAt > 0, listened: r.listened }, r.out.slice(-6000)).toEqual({ held: true, listened: true });
    expect({ counted: r.bootAfter - r.bootBefore, gaveUp: r.gaveUp }, `held->listen ${r.toListen} ms, boot ${r.bootBefore}->${r.bootAfter}`).toEqual({ counted: 1, gaveUp: false });
  }, 300_000);

  it("CUT3-W row B (q1025-cut3): with budget left, a lock held 60 s on the counter itself is not waited out of the boot budget: the counter gives up within seconds and the start listens", async () => {
    // the counter reaches the main store through a reused database() handle after its first open: base set that handle's wait to the boot budget's
    // time left on each use (db-busy.ts refreshBootBusy), so the start sat at the counter until the lock went; now each try waits the plain 1 s
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: "120000" };
    const r = await run("cut3b", 60_000, { env, caller: ["bumpOpen", "TurnsBoot"].join(""), mark: GIVE_UP });
    expect({ held: r.heldAt > 0, listened: r.listened }, r.out.slice(-6000)).toEqual({ held: true, listened: true });
    expect(r.toListen, `held->listen ${r.toListen} ms: the counter waited the lock out of the boot budget`).toBeLessThanOrEqual(20_000);
  }, 300_000);

  it("W-A5: the counter's one try is refused before listen: the count is made once after listen and an earlier start's working turn is settled in the same run, while a turn this start wrote before that count stays working", async () => {
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(BUDGET_MS) };
    // the lock spends the budget at the send close and is let go at the counter's give-up line (as W-A4); the start then writes a turn of its
    // own (BC_OWN_TURN) right after its rowid read, still under the old count
    const r = await run("a5", 20_000, { mark: GIVE_UP, env: { ...env, BC_OWN_TURN: "turn:bc-own" }, seed, whileUp: async file => {
      let earlier = "working";
      for (const end = Date.now() + 30_000; Date.now() < end && earlier === "working"; await sleep(100)) earlier = outcome(file, "turn:bc-earlier");
      await sleep(1_500);
      return { earlier, own: outcome(file, "turn:bc-own") };
    } });
    expect({ held: r.heldAt > 0, gaveUp: r.gaveUp, listened: r.listened }, r.out.slice(-6000)).toEqual({ held: true, gaveUp: true, listened: true });
    // base: the refused count is left for the next start and nothing is reconciled in this run (the earlier turn stays working)
    expect({ earlier: r.up?.earlier, counted: r.bootAfter - r.bootBefore }, `boot ${r.bootBefore}->${r.bootAfter}\n${r.out.slice(-3000)}`).toEqual({ earlier: "interrupted", counted: 1 });
    // the start's own turn took the late count with it (open-turns.ts bumpOpenTurnsBoot ownAbove): never settled as an earlier start's
    expect({ own: r.up?.own, wrote: r.out.includes("BC-OWN ") }, `boot ${r.bootBefore}->${r.bootAfter}`).toEqual({ own: "working", wrote: true });
    // MAIN-RULING n4:15745 (2): the refused count is made AFTER listen (the first reconcile tick, open-turns.ts:213), once: no count before the listen line
    expect({ counts: r.bumps, afterListen: r.bumpAfterListen }, r.out.split("\n").filter(l => /BC-BUMP|BC-LISTEN|BC-COUNTER/.test(l)).join("\n")).toEqual({ counts: 1, afterListen: true });
  }, 300_000);

  it("W-A5b: the counter's one try is refused before listen by the WAL admission check while the writer lock is free: the count is made once after listen and an earlier start's working turn is settled in the same run", async () => {
    // the lock spends the budget at the send close and stays until the counter's admission check (BC_ADMIT_REFUSE), which lets it go and is then
    // refused (ASTRA n4:15738); a start whose counter makes no admission check meets the held lock instead and is let go at its give-up line
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(BUDGET_MS), BC_ADMIT_REFUSE: "1" };
    const r = await run("a5b", 20_000, { mark: GIVE_UP, env, seed, whileUp: async file => {
      let earlier = "working";
      for (const end = Date.now() + 30_000; Date.now() < end && earlier === "working"; await sleep(100)) earlier = outcome(file, "turn:bc-earlier");
      return { earlier };
    } });
    expect({ held: r.heldAt > 0, gaveUp: r.gaveUp, listened: r.listened }, r.out.slice(-6000)).toEqual({ held: true, gaveUp: true, listened: true });
    // 865d2bb34e: no count in this run (the counter's lock refusal, it makes no admission check) and nothing reconciled; 2e398384d4: the admission
    // refusal leaves the count for the next start, the earlier turn stays working
    expect({ earlier: r.up?.earlier, counted: r.bootAfter - r.bootBefore }, `boot ${r.bootBefore}->${r.bootAfter}\n${r.out.slice(-3000)}`).toEqual({ earlier: "interrupted", counted: 1 });
    // the refusal this row is for: the counter's admission check, made with the writer lock already let go
    expect({ admission: /BC-ADMIT \d+ free=true/.test(r.out) }, r.out.slice(-3000)).toEqual({ admission: true });
    // MAIN-RULING n4:15745 (2): the refused count is made AFTER listen (the first reconcile tick, open-turns.ts:213), once: no count before the listen line
    expect({ counts: r.bumps, afterListen: r.bumpAfterListen }, r.out.split("\n").filter(l => /BC-BUMP|BC-LISTEN|BC-COUNTER/.test(l)).join("\n")).toEqual({ counts: 1, afterListen: true });
  }, 300_000);

  it("W-A5c: the late count after listen meets a writer that still holds the lock: it is tried again and made once when the lock is let go, and the earlier start's working turn is settled in the same run", async () => {
    // as W-A5 (the lock spends the budget and is let go at the give-up line); a second holder takes the lock at the late count's first try after
    // listen and keeps it 2.5 s, past two of the reconcile's 1 s lock retries (open-turns.ts OPEN_TURNS_LOCKED_RETRY_MS)
    const env = { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(BUDGET_MS) };
    const r = await run("a5c", 20_000, { mark: GIVE_UP, env, seed, lateHold: 2_500, whileUp: async file => {
      let earlier = "working";
      for (const end = Date.now() + 30_000; Date.now() < end && earlier === "working"; await sleep(100)) earlier = outcome(file, "turn:bc-earlier");
      return { earlier };
    } });
    expect({ held: r.heldAt > 0, gaveUp: r.gaveUp, listened: r.listened }, r.out.slice(-6000)).toEqual({ held: true, gaveUp: true, listened: true });
    // base: no count after listen at all; a late count dropped at its first refusal (no retry) leaves this start uncounted and the earlier turn working
    expect({ earlier: r.up?.earlier, counted: r.bootAfter - r.bootBefore }, `boot ${r.bootBefore}->${r.bootAfter}\n${r.out.slice(-3000)}`).toEqual({ earlier: "interrupted", counted: 1 });
    expect({ counts: r.bumps, afterListen: r.bumpAfterListen, afterLateHold: r.bumpAfterLateHold }, r.out.split("\n").filter(l => /BC-BUMP|BC-LISTEN|BC-LATEHOLD/.test(l)).join("\n"))
      .toEqual({ counts: 1, afterListen: true, afterLateHold: true }); // afterLateHold: the late holder did take the lock at the late count's first try
  }, 300_000);
});
