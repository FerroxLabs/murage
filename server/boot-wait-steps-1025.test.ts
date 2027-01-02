// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 DESIGN-BOOTWAIT-1025 rev2a rows H3, H5, H7 (MAIN-RULING n4:15381, n4:15437) and H9 (MAIN-RULING n4 heartbeat 03:44 Spain (1)): another program's lock on messages.db that lands on ONE
// named boot step. A real server/index.ts start (spawned, as Electron does) on a data dir a first start made, against a real second node:sqlite
// process that takes the write lock when the start reaches that step. server/testing/boot-step-hold-preload.mjs (--import) only times the take: when
// the start reaches the step's SQLite call it waits until the holder has the lock, then makes the call itself (nothing in the step is replaced).
// The budget is the test seam MURAGE_TEST_BOOT_LOCK_WAIT_MS (read-only-start.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PRELOAD = new URL("./testing/boot-step-hold-preload.mjs", import.meta.url).href;
// H9: the test-only busy observer (boot-wait-harness-1025.test.ts H1) also tags each lock-busy call made under the held step's function
const OBSERVER = new URL("./testing/boot-busy-observer-preload.mjs", import.meta.url).href;
const BUDGET_MS = 6_000;
const LOCKED = /database is locked|SQLITE_BUSY/;
const EXIT_LINE = /another Murage still holds the database|Murage could not open its data because another program is using it/;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const homes: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes) removeTempDirSync(home);
});

type Hold = { sql: string; caller: string; when?: "after"; mark?: string; releaseOnMark?: boolean; observe?: boolean; budgetMs?: number };
function start(home: string, port: number, hold?: Hold & { dir: string }) {
  let out = "", err = "";
  const observe = hold?.observe ? ["--import", OBSERVER] : [];
  const child = spawn(process.execPath, [...(hold ? ["--import", PRELOAD, ...observe] : []), join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(hold?.budgetMs ?? BUDGET_MS), ...(hold ? { BOOT_STEP_HOLD: JSON.stringify(hold) } : {}),
      ...(hold?.observe ? { BOOT_BUSY_LOG: join(hold.dir, "busy.log"), BOOT_BUSY_STEP: hold.caller } : {}) },
  });
  children.push(child);
  child.stdout!.on("data", c => { out += c; }); child.stderr!.on("data", c => { out += c; err += c; });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, exited, out: () => out, err: () => err };
}
async function health(port: number, ms: number, exited: Promise<unknown>): Promise<boolean> {
  let gone = false; void exited.then(() => { gone = true; });
  for (const end = Date.now() + ms; Date.now() < end && !gone;) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* not up yet */ }
    await sleep(50);
  }
  return false;
}

// The other program: with `preHold`, first holds the lock from before the start until `preHold` ms after the start's first boot wait began (so
// the first wait spends that much of the one budget), lets go, and then: waits for the start to reach the step ("go"), takes messages.db's write lock (BEGIN IMMEDIATE, waiting as long as needed), says
// "held", and keeps it until `minHold` ms have passed AND until `pastFirstWait` ms after the start's first boot wait (the budget's start); a "let"
// from the start (its step's own failure line) lets go at once. Then "gone".
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs"); const path = require("node:path");
const [file, dir, minHold, pastFirstWait, preHold] = [process.argv[1], process.argv[2], Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5])];
const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (preHold > 0) { const pre = new DatabaseSync(file); pre.exec("BEGIN IMMEDIATE"); fs.writeFileSync(path.join(dir, "pre"), "");
  const first = path.join(dir, "firstwait"); while (!fs.existsSync(first) || Date.now() < Number(fs.readFileSync(first, "utf8") || Date.now()) + preHold) nap(5);
  pre.exec("ROLLBACK"); pre.close(); process.stdout.write("PRE-LET " + Date.now() + "\\n"); }
while (!fs.existsSync(path.join(dir, "go"))) nap(5);
const go = JSON.parse(fs.readFileSync(path.join(dir, "go"), "utf8"));
const db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=600000"); db.exec("BEGIN IMMEDIATE");
const heldAt = Date.now(); fs.writeFileSync(path.join(dir, "held"), String(heldAt)); process.stdout.write("HELD " + heldAt + "\\n");
const until = Math.max(heldAt + minHold, go.firstWaitAt ? go.firstWaitAt + pastFirstWait : 0);
while (Date.now() < until && !fs.existsSync(path.join(dir, "let"))) nap(5);
db.exec("ROLLBACK"); db.close(); fs.writeFileSync(path.join(dir, "gone"), ""); process.stdout.write("GONE " + Date.now() + "\\n");`;

let fixture = "";
beforeAll(async () => {
  // a data dir a first start made (messages.db in WAL, the real schema)
  const home = mkdtempSync(join(tmpdir(), "boot-steps-fixture-")); homes.push(home);
  const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const port = await freePortBlock([0, 1], 21_611, 200);
  const first = start(home, port);
  expect(await health(port, 120_000, first.exited), first.out().slice(-4000)).toBe(true);
  await waitForExit(first.child, { signal: "SIGTERM" });
  fixture = data;
}, 180_000);

function sql<T>(file: string, run: (db: DatabaseSync) => T): T { const db = new DatabaseSync(file); try { return run(db); } finally { db.close(); } }
/** N owner messages through the real table a first start made (the page's N=10 row). */
function addMessages(db: DatabaseSync, n: number) {
  const insert = db.prepare("INSERT INTO messages (id, thread_id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', ?, ?)");
  for (let i = 0; i < n; i++) insert.run(`steps-${i}`, "steps-thread", 1_700_000_000_000 + i, `message ${i}`, JSON.stringify({ id: `steps-${i}`, role: "user", text: `message ${i}` }));
}
const at = (out: string, what: string) => Number(new RegExp(`STEP-HOLD ${what} (\\d+)`).exec(out)?.[1] ?? NaN);

async function run(name: string, hold: Hold, holder: { minHold: number; pastFirstWait: number; preHold?: number }, prepare?: (file: string) => void) {
  const home = mkdtempSync(join(tmpdir(), `boot-steps-${name}-`)); homes.push(home);
  cpSync(fixture, join(home, ".murage"), { recursive: true });
  const file = join(home, ".murage", "messages.db");
  prepare?.(file);
  const dir = join(home, "hold"); mkdirSync(dir);
  const port = await freePortBlock([0, 1], 21_711, 200);
  const lock = spawn(process.execPath, ["-e", HOLDER, file, dir, String(holder.minHold), String(holder.pastFirstWait), String(holder.preHold ?? 0)], { stdio: ["ignore", "pipe", "inherit"] }); children.push(lock);
  while (holder.preHold && !existsSync(join(dir, "pre")) && lock.exitCode === null) await sleep(5);
  let held = ""; lock.stdout!.on("data", c => { held += c; });
  const server = start(home, port, { ...hold, dir });
  const listened = await health(port, 120_000, server.exited);
  const listenAt = Date.now();
  if (listened) await waitForExit(server.child, { signal: "SIGTERM" });
  const code = await server.exited;
  if (lock.exitCode === null) await waitForExit(lock, { signal: "SIGKILL" });
  const out = server.out();
  const r = { listened, code, out, err: server.err(), home, file, firstWaitAt: at(out, "firstwait"), heldAt: at(out, "held"), markAt: at(out, "mark"), listenAt,
    exitLine: EXIT_LINE.test(server.err()), locked: LOCKED.test(out) };
  console.log(`[boot-steps ${name}] listened=${listened} code=${code} held=${r.heldAt - r.firstWaitAt} ms mark=${r.markAt - r.firstWaitAt} ms listen=${listenAt - r.firstWaitAt} ms` +
    ` exitLine=${r.exitLine} locked=${r.locked} holder=${held.trim().replace(/\n/g, " ")}\n` +
    out.split("\n").filter(l => /STEP-HOLD|locked|SQLITE|busy|open turns|recovery failed|restore-marker|owed set|Error|startup\]/.test(l)).slice(0, 20).join("\n"));
  return r;
}

describe("a lock on one named boot step (DESIGN-BOOTWAIT-1025 rev2a H3/H5/H7, q1025-cut3 rows A/C)", () => {
  it("H7: the open-turns counter meets a lock held past the deadline: one wait to the deadline, a plain 'busy' line, no more tries; then the start listens", async () => {
    // taken just before the counter's write transaction (memory/open-turns.ts bumpOpenTurnsBoot, index.ts open-turns loop), held until 6 s past the
    // deadline, or until the counter's own line (the start then goes on): 5 floor waits would end about 5 s past the deadline
    const r = await run("h7", { sql: "BEGIN IMMEDIATE", caller: "bumpOpenTurnsBoot", mark: "[memory] open turns", releaseOnMark: true, observe: true },
      { minHold: 1_000, pastFirstWait: BUDGET_MS + 6_000 }, file => sql(file, db => addMessages(db, 10)));
    expect({ held: r.heldAt > 0, counted: r.markAt > 0, firstWait: Number.isFinite(r.firstWaitAt) }, r.out.slice(-6000)).toEqual({ held: true, counted: true, firstWait: true });
    const busy = readFileSync(join(r.home, "hold", "busy.log"), "utf8").split("\n").filter(l => l.startsWith("busy ")).map(l => l.split(" ").slice(1).map(Number));
    const counterWaits = busy.filter(([, , , step]) => step === 1);
    expect(counterWaits.length).toBeGreaterThan(0);
    // The health probe runs after the other process acknowledges release. Check the waits on the actual counter instead of timing that probe.
    const deadline = r.firstWaitAt + BUDGET_MS;
    expect(counterWaits.filter(([start, , wait]) => start! >= deadline && wait! > 0), JSON.stringify(counterWaits)).toEqual([]);
    const line = /\[memory\] open turns: [^\n]*/.exec(r.out)?.[0] ?? "";
    // the counter's line comes at most 1 s past the deadline (budget from the first boot wait) and names no SQLite text
    expect({ line, late: r.markAt - (r.firstWaitAt + BUDGET_MS) > 1_000 }, `counter line ${r.markAt - r.firstWaitAt} ms after first wait: ${JSON.stringify({ line, heldAtMs: r.heldAt - r.firstWaitAt, waits: counterWaits.map(([start, done, wait]) => [start! - r.firstWaitAt, done! - r.firstWaitAt, wait]) })}`)
      .toEqual({ line: "[memory] open turns: busy; the next start settles this one's turns too", late: false });
    expect({ listened: r.listened, exitLine: r.exitLine, locked: r.locked }, r.out.slice(-6000)).toEqual({ listened: true, exitLine: false, locked: false });
  }, 300_000);

  // CUT3-W rows A and C (q1025-cut3, MAIN-RULING SWARM 2026-12-07T06:58Z, _small/fd-deleteaudit-1025.md row 3): the start waits for another writer
  // ONCE (boot-writer-wait.ts, before its first write); the old server has exited by then (electron/main.mjs awaits its exit). A lock that lands on a
  // later boot statement is met with the plain 1 s wait and the start ends the clean way at once, not silent for the rest of a 30 s boot budget.
  const CUT3_BUDGET_MS = 30_000;
  // one assertion per row: how the start ended and how long it sat on the held lock (a start that waits the lock out ends late or listens)
  const cut3Ended = (r: Awaited<ReturnType<typeof run>>) => ({ held: r.heldAt > 0, listened: r.listened, code: r.code, exitLine: r.exitLine, withinSeconds: r.listenAt - r.heldAt <= 10_000 });
  const CUT3_CLEAN_EXIT = { held: true, listened: false, code: 1, exitLine: true, withinSeconds: true };
  it("CUT3-W row A: a lock taken at the main store's first open (the memory schema step) and kept: the start ends the clean way within seconds", async () => {
    const r = await run("cut3a", { sql: "", caller: "migrateMemorySchema", budgetMs: CUT3_BUDGET_MS }, { minHold: 1_000, pastFirstWait: CUT3_BUDGET_MS + 5_000 });
    expect(cut3Ended(r), `the open waited ${r.listenAt - r.heldAt} ms on the held lock\n${r.out.slice(-6000)}`).toEqual(CUT3_CLEAN_EXIT);
  }, 300_000);
  it("CUT3-W row C: a just-restored rollback-journal file, a lock taken at the start's WAL pragma and kept: the start ends the clean way within seconds", async () => {
    const r = await run("cut3c", { sql: "PRAGMA journal_mode=WAL", caller: "database.ts", budgetMs: CUT3_BUDGET_MS }, { minHold: 1_000, pastFirstWait: CUT3_BUDGET_MS + 5_000 },
      file => sql(file, db => db.exec("PRAGMA journal_mode=DELETE")));
    expect(cut3Ended(r), `the WAL pragma sat ${r.listenAt - r.heldAt} ms on the held lock\n${r.out.slice(-6000)}`).toEqual(CUT3_CLEAN_EXIT);
  }, 300_000);

  it("H9: a lock held across the memory step (and past the deadline): the start ends the one clean way by budget + 1 s, memory is not set aside, no rescue copy is made", async () => {
    // taken at the memory step's first SQLite call (database.ts migrateMemorySchema) and held until 6 s past the deadline; v5-candidate (3fe191c480)
    // classed the busy as a memory failure (open-set-aside.ts setsMemoryAside): memory off for the run plus a byte copy of the data folder, and the
    // start then ended at a later step anyway
    const r = await run("h9", { sql: "", caller: "migrateMemorySchema", observe: true }, { minHold: 1_000, pastFirstWait: BUDGET_MS + 6_000 },
      file => sql(file, db => addMessages(db, 10)));
    expect({ held: r.heldAt > 0, firstWait: Number.isFinite(r.firstWaitAt) }, r.out.slice(-6000)).toEqual({ held: true, firstWait: true });
    const data = join(r.home, ".murage");
    const busy = readFileSync(join(r.home, "hold", "busy.log"), "utf8").split("\n").filter(l => l.startsWith("busy ")).map(l => l.split(" ").slice(1).map(Number));
    const end = r.listenAt - r.firstWaitAt;
    // one expect: the step that ended the start (the last lock-busy call) is the memory step, nothing set aside or copied, exit 1 with the plain line
    expect({ endedAtMemoryStep: busy.at(-1)?.[3] === 1, setAside: /memory set aside/.test(r.out), rescueMarker: existsSync(join(data, "memory-rescue.json")),
      rescueFolder: readdirSync(r.home).some(name => name.startsWith(".murage-rescue-")), code: r.code, exitLine: r.exitLine, late: end > BUDGET_MS + 1_000 },
      `start ended ${end} ms after the first wait; busy=${JSON.stringify(busy.map(([a, b, w, at]) => [a - r.firstWaitAt, b - r.firstWaitAt, w, at]))}\n${r.out.slice(-4000)}`)
      .toEqual({ endedAtMemoryStep: true, setAside: false, rescueMarker: false, rescueFolder: false, code: 1, exitLine: true, late: false });
  }, 300_000);

  it("H3: a 3 s retake inside the marker step (after the marker read, before its write transaction), time left: the step waits it out, the marker is consumed once", async () => {
    const r = await run("h3", { sql: "BEGIN IMMEDIATE", caller: "consumeRestoreMarker" }, { minHold: 3_000, pastFirstWait: 0 },
      file => sql(file, db => db.exec("CREATE TABLE IF NOT EXISTS restore_pending (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL); INSERT INTO restore_pending VALUES ('steps-reset','reset',1)")));
    const marker = sql(r.file, db => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='restore_pending'").get()));
    expect({ held: r.heldAt > 0 }, r.out.slice(-6000)).toEqual({ held: true });
    expect({ listened: r.listened, exitLine: r.exitLine, locked: r.locked, marker }, r.out.slice(-6000)).toEqual({ listened: true, exitLine: false, locked: false, marker: false });
  }, 300_000);

  it("H5: a lock held only across the send recovery step: its 1.0.24 catch is kept, the start listens, the unresolved send stays for the next start", async () => {
    const row = (file: string) => sql(file, db => db.prepare("SELECT status FROM owner_sends WHERE queue_id='steps-q1'").get()?.status ?? null);
    const r = await run("h5", { sql: "owner_sends", caller: "recoverOwnerSends", mark: "send recovery failed", releaseOnMark: true }, { minHold: 0, pastFirstWait: BUDGET_MS + 3_000 },
      file => sql(file, db => db.prepare("INSERT INTO owner_sends (kind, owner_id, thread_id, queue_id, fingerprint, text, status, dispatched, created_at, updated_at) VALUES ('bot','steps-owner','steps-gone-thread','steps-q1','fp','hello','dispatched',1,1,1)").run()));
    expect({ held: r.heldAt > 0 }, r.out.slice(-6000)).toEqual({ held: true });
    // the step's own catch logged the busy and the start went on: it listened, no exit line, the row untouched by this start
    expect({ recoveryFailed: r.markAt > 0, listened: r.listened, exitLine: r.exitLine, row: row(r.file) }, r.out.slice(-6000)).toEqual({ recoveryFailed: true, listened: true, exitLine: false, row: "dispatched" });
    // the next start (no other writer) runs the same recovery and settles the row: completeUnresolved gives the dispatched send its line
    const port = await freePortBlock([0, 1], 21_811, 200);
    const next = start(r.home, port);
    const up = await health(port, 120_000, next.exited);
    if (up) await waitForExit(next.child, { signal: "SIGTERM" });
    expect({ up, row: row(r.file) }, next.out().slice(-4000)).toEqual({ up: true, row: "unconfirmed" });
  }, 300_000);

  it("H3b: the first wait spends 4.5 s of the 6 s budget, then a 3 s retake inside the marker step: the step waits only what is left, the start ends by budget + 1 s", async () => {
    // MAIN-RELAY n4:15312 bound (wall ms from the first boot wait to the end of the start): v4's marker step started its own fresh 120 s wait
    // (the stacked second wait the page names as the one INTRODUCED fault) and listened at about 7.5 s + its boot, past budget + 1 s
    const r = await run("h3b", { sql: "BEGIN IMMEDIATE", caller: "consumeRestoreMarker" }, { minHold: 3_000, pastFirstWait: 0, preHold: 4_500 },
      file => sql(file, db => db.exec("CREATE TABLE IF NOT EXISTS restore_pending (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL); INSERT INTO restore_pending VALUES ('steps-reset','reset',1)")));
    expect({ held: r.heldAt > 0, firstWaitSpent: r.heldAt - r.firstWaitAt >= 4_000 }, r.out.slice(-6000)).toEqual({ held: true, firstWaitSpent: true });
    const end = r.listenAt - r.firstWaitAt;
    expect({ overrun: end > BUDGET_MS + 1_000, raw: !r.listened && !(r.code === 1 && r.exitLine) }, `start ended ${end} ms after the first wait\n${r.out.slice(-4000)}`)
      .toEqual({ overrun: false, raw: false });
  }, 300_000);

  it("H9b: a lock held across the other set-aside step (a Forget an older build left queued, database.ts writeLegacyForgetKeys): the same one clean way, nothing set aside or copied", async () => {
    // the second caller of setsMemoryAside: the start keys the queued Forget in its own write transaction; the lock is taken at that BEGIN IMMEDIATE
    const job = "memory-revocation:steps-forget";
    const r = await run("h9b", { sql: "BEGIN IMMEDIATE", caller: "writeLegacyForgetKeys", observe: true }, { minHold: 1_000, pastFirstWait: BUDGET_MS + 6_000 },
      file => sql(file, db => { addMessages(db, 10); db.prepare("INSERT INTO memory_scope_bindings VALUES (?, (SELECT id FROM memory_scopes ORDER BY rowid LIMIT 1), 'system', 'memory-revocation', 0, 'granted', ?)")
        .run(job, JSON.stringify({ id: job, phases: ["supporting"], record: { id: "steps-record" } })); }));
    expect({ held: r.heldAt > 0, firstWait: Number.isFinite(r.firstWaitAt) }, r.out.slice(-6000)).toEqual({ held: true, firstWait: true });
    const data = join(r.home, ".murage");
    const busy = readFileSync(join(r.home, "hold", "busy.log"), "utf8").split("\n").filter(l => l.startsWith("busy ")).map(l => l.split(" ").slice(1).map(Number));
    const end = r.listenAt - r.firstWaitAt;
    expect({ endedAtForgetStep: busy.at(-1)?.[3] === 1, setAside: /memory set aside/.test(r.out), rescueMarker: existsSync(join(data, "memory-rescue.json")),
      rescueFolder: readdirSync(r.home).some(name => name.startsWith(".murage-rescue-")), code: r.code, exitLine: r.exitLine, late: end > BUDGET_MS + 1_000 },
      `start ended ${end} ms after the first wait; busy=${JSON.stringify(busy.map(([a, b, w, at]) => [a - r.firstWaitAt, b - r.firstWaitAt, w, at]))}\n${r.out.slice(-4000)}`)
      .toEqual({ endedAtForgetStep: true, setAside: false, rescueMarker: false, rescueFolder: false, code: 1, exitLine: true, late: false });
  }, 300_000);
});
