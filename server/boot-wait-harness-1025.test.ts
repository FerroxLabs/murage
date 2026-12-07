// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 DESIGN-BOOTWAIT-1025 rev2a (MAIN-RULING n4:15381): a start that meets another writer's lock on messages.db waits for it once, then either
// comes up or stops with exit 1 and the plain line; never a raw "database is locked", and a short lock or a slow healthy start never stops it.
// Black box: a real server/index.ts start (spawned, as Electron does) on a data dir a first start made, against a real second node:sqlite process
// that holds and lets go of messages.db's write lock on a schedule. The budget is the test seam MURAGE_TEST_BOOT_LOCK_WAIT_MS (read-only-start.ts).
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const BUDGET_MS = 6_000;
// test-only observer (H1, MAIN-RULING n4:15489): times each lock-busy SQLite call of the start, so the tail past the deadline is counted, not assumed
const OBSERVER = join(SERVER_DIR, "testing", "boot-busy-observer-preload.mjs");
const CLEAN = /another Murage still holds the database|Murage could not open its data because another program is using it/;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const homes: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes) removeTempDirSync(home);
});

function start(home: string, port: number, budgetMs: number | undefined, busyLog?: string) {
  let out = "", err = "";
  const child = spawn(process.execPath, [...(busyLog ? ["--import", OBSERVER] : []), join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", ...(busyLog ? { BOOT_BUSY_LOG: busyLog } : {}), ...(budgetMs === undefined ? {} : { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(budgetMs) }) },
  });
  children.push(child);
  // stderr is kept apart for the raw check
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

// The other program: runs a schedule [[holdMs, gapMs], ...] of write-lock holds (BEGIN IMMEDIATE, waiting for the lock as long as needed) on its own
// thread, from the moment it is spawned. "HELD"/"LET" lines carry epoch ms (the observer's clock).
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout=600000");
const plan = JSON.parse(process.argv[2]); const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (const [hold, gap] of plan) { db.exec("BEGIN IMMEDIATE"); process.stdout.write("HELD " + Date.now() + "\\n"); nap(hold); db.exec("ROLLBACK");
process.stdout.write("LET " + Date.now() + "\\n"); nap(gap); } db.close();`;

let fixture = ""; let launchMs = 0;
beforeAll(async () => {
  // a data dir a first start made (messages.db in WAL, the real schema), N=10 owner messages; its own launch time is the noise floor
  const home = mkdtempSync(join(tmpdir(), "boot-harness-fixture-")); homes.push(home);
  const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const port = await freePortBlock([0, 1], 21_411, 200);
  const t0 = Date.now();
  const first = start(home, port, undefined);
  expect(await health(port, 120_000, first.exited), first.out().slice(-4000)).toBe(true);
  launchMs = Date.now() - t0;
  await waitForExit(first.child, { signal: "SIGTERM" });
  fixture = home;
}, 180_000);

type Plan = Array<[number, number]>;
/** Owner messages the fixture carries (the page's N=10 / N=1000 rows), through the real table a first start made. */
function addMessages(file: string, n: number) {
  const db = new DatabaseSync(file);
  try {
    const insert = db.prepare("INSERT INTO messages (id, thread_id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', ?, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < n; i++) insert.run(`harness-${i}`, "harness-thread", 1_700_000_000_000 + i, `message ${i}`, JSON.stringify({ id: `harness-${i}`, role: "user", text: `message ${i}` }));
    db.exec("COMMIT");
  } finally { db.close(); }
}
/** A restore marker as a Cloud reset leaves it (email/restore-marker.ts reads restore_pending). */
function addMarker(file: string) {
  const db = new DatabaseSync(file);
  try { db.exec("CREATE TABLE IF NOT EXISTS restore_pending (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL); INSERT INTO restore_pending VALUES ('harness-reset','reset',1)"); }
  finally { db.close(); }
}
async function run(name: string, plan: Plan, opts: { budgetMs?: number; prepare?: (db: string) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), `boot-harness-${name}-`)); homes.push(home);
  cpSync(fixture, home, { recursive: true });
  const file = join(home, ".murage", "messages.db");
  opts.prepare?.(file);
  const port = await freePortBlock([0, 1], 21_511, 200);
  const holder = spawn(process.execPath, ["-e", HOLDER, file, JSON.stringify(plan)], { stdio: ["ignore", "pipe", "inherit"] }); children.push(holder);
  let held = ""; holder.stdout!.on("data", c => { held += c; });
  while (!held.includes("HELD") && holder.exitCode === null) await sleep(5);
  const t0 = Date.now(); const busyLog = join(home, "busy.log");
  const server = start(home, port, opts.budgetMs ?? BUDGET_MS, busyLog);
  const listened = await health(port, 120_000, server.exited);
  const endAt = Date.now(); const endMs = endAt - t0;
  if (listened) await waitForExit(server.child, { signal: "SIGTERM" });
  const code = await server.exited;
  if (holder.exitCode === null) await waitForExit(holder, { signal: "SIGKILL" });
  const out = server.out(); const err = server.err();
  const clean = CLEAN.test(err);
  // raw = the start died on the SQLite error itself, or stderr has a line that is only the SQLite text (an uncaught error's own line). A caught,
  // labelled 1.0.24 recovery line that names its step ('send recovery failed Error: database is locked') is not raw (page, BOUND).
  const bare = /^(?:\w*Error: )?database is locked\s*$/m.test(err);
  const raw = bare || (!listened && !(code === 1 && clean));
  // MAIN-RULING n4:15489: the observer's own dates. A floor wait past the deadline is a lock-busy call, ended before the start ended, whose
  // connection waited exactly the 1 s floor (busy_timeout 1000: bootLockWait / defaultBusyMs give the floor only when less than 1 s is left; a
  // stale longer wait, a 50 ms retry or a lowered wait is not one), that lasted at least 900 ms and came back after the deadline; it is credited
  // only the part it waited past the deadline (at most the 1 s of the ruling). When the start ended on exit 1, the LAST lock-busy call of the run
  // is the step that ended it (the "+ 1 s" of the bound), so it is never counted as swallowed. A checkpoint's busy result row is not seen: that
  // can only shrink the credit (H1's fixture never migrates, so its start runs no checkpoint). A floor wait that GOT the lock (a BEGIN IMMEDIATE
  // the holder let go during, the observer's "wait" lines) is the same 1 s floor of option A and is credited the same way: only its part past the
  // deadline, at most 1 s (r19, Astra pass 1: seed 4's 8779 ms = a swallowed floor + a floor the holder ended early + the terminal floor).
  const lines = existsSync(busyLog) ? readFileSync(busyLog, "utf8").split("\n") : [];
  const firstWaitAbs = Number(lines.find(l => l.startsWith("firstwait "))?.split(" ")[1]);
  const deadline = firstWaitAbs + (opts.budgetMs ?? BUDGET_MS);
  const busy = lines.filter(l => l.startsWith("busy ")).map(l => l.split(" ").slice(1).map(Number)).filter(([, end]) => end <= endAt).sort((a, b) => a[1] - b[1]);
  const terminal = !listened && code === 1 ? busy.at(-1) : undefined;
  const floors = busy.filter(c => c !== terminal && c[2] === 1_000 && c[1] - c[0] >= 900 && c[1] > deadline);
  const got = lines.filter(l => l.startsWith("wait ")).map(l => l.split(" ").slice(1).map(Number)).filter(([, end, wait]) => end <= endAt && wait === 1_000 && end > deadline);
  const swallowed = floors.length; const credit = [...floors, ...got].reduce((ms, c) => ms + Math.min(1_000, c[1] - Math.max(c[0], deadline)), 0);
  // MAIN-RULING n4:15542: H1 bounds lock WAITING, not boot speed (G1 gates that). A run that ended on exit 1 is measured to its exit, unchanged; a
  // run that LISTENED is measured to the end of its last lock wait, or to its first boot wait when it never waited. A lock wait is a lock-busy
  // call, a BEGIN IMMEDIATE that waited and got the lock, or any other statement that got the lock after waiting: a "slow" call (50 ms or more,
  // no error) during which the other program let go of a hold (a LET inside the call; r20 seeds 9/12: a 1.3 s wait in a plain statement).
  // (b): a later stacked wait must not sit in the part that is not measured. Every wait the observer sees is inside the measured end by its
  // definition, so the check is made by time, independent of the observer: from the measured end to listen a start does only the rest of its
  // boot, which can take no longer than a whole clean start of the same fixture (launchMs, no lock held); more than that is a lock wait the
  // observer did not see (another thread or process, or a call it does not wrap), HIDDEN.
  const lets = held.split("\n").filter(l => l.startsWith("LET ")).map(l => Number(l.split(" ")[1]));
  const lockWaits = [...lines.filter(l => l.startsWith("busy ") || l.startsWith("wait ")).map(l => l.split(" ").slice(1).map(Number)),
    ...lines.filter(l => l.startsWith("slow ")).map(l => l.split(" ").slice(1).map(Number)).filter(([at, end]) => lets.some(t => t >= at && t <= end))];
  const measuredAt = listened ? Math.max(firstWaitAbs, ...lockWaits.filter(([, end]) => end <= endAt).map(c => c[1])) : endAt;
  const hidden = listened && endAt - measuredAt > launchMs ? endAt - measuredAt : 0;
  // every lock-busy call, as [start, end] ms from the deadline and its busy_timeout (the log only)
  const observed = { waited: measuredAt - firstWaitAbs, swallowed, got: got.length, credit, listenAfterWaits: listened ? endAt - measuredAt : null,
    hidden, busy: busy.map(([at, end, wait]) => [at - deadline, end - deadline, wait]) };
  console.log(`[boot-harness ${name}] listened=${listened} code=${code} end=${endMs} ms launch=${launchMs} ms tail=${endMs - launchMs - (opts.budgetMs ?? BUDGET_MS)} ms clean=${clean} observed=${JSON.stringify(observed)}\n` +
    out.split("\n").filter(l => /startup|locked|SQLITE|open turns|Error/.test(l)).slice(0, 12).join("\n"));
  return { listened, code, endMs, clean, raw, out, observed };
}

/** A seeded schedule: holds 0.2-8 s, gaps 0.2-1.5 s, spanning the budget and at least two retakes after it. */
function seeded(seed: number): Plan {
  let s = seed >>> 0;
  const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const plan: Plan = []; let at = 0; let after = 0;
  while (at < launchMs + BUDGET_MS || after < 2) {
    const hold = 200 + Math.floor(rnd() * 7_800); const gap = 200 + Math.floor(rnd() * 1_300);
    if (at > launchMs + BUDGET_MS) after++;
    plan.push([hold, gap]); at += hold + gap;
  }
  return plan;
}

describe("one boot lock budget, one clean exit (DESIGN-BOOTWAIT-1025 rev2a)", () => {
  it("H1: 20 seeded hold/release/retake schedules: every start listens or ends with exit 1 and the plain line, never a raw SQLite error", async () => {
    const results: string[] = [];
    let worstTail = 0;
    // fixtures by seed: N=10 or N=1000 owner messages, with or without a restore marker
    for (let seed = 1; seed <= 20; seed++) {
      const n = seed % 2 ? 10 : 1000; const marker = seed % 4 < 2;
      const r = await run(`h1-${seed}`, seeded(seed), { prepare: file => { addMessages(file, n); if (marker) addMarker(file); } });
      const { waited, swallowed, credit, hidden } = r.observed;
      worstTail = Math.max(worstTail, waited - BUDGET_MS);
      // MAIN-RULING n4:15381 option A, made proven by n4:15489: past the deadline each swallowing step may still wait its 1 s floor. Wall ms from the
      // first boot wait to the exit, or (n4:15542) for a start that listens to the end of its last lock wait, is held to budget + 1 s (the step that
      // ends the start) + what each swallowed floor wait the observer saw in THIS run waited past the deadline (<= 1 s each) + 300 ms slack; any
      // excess with no swallowed step is OVER. A run the observer did not date is OVER too. A lock wait after the measured end is HIDDEN.
      const over = !Number.isFinite(waited) || waited > BUDGET_MS + 1_000 + credit + 300;
      results.push(`${seed}(N=${n}${marker ? ",marker" : ""}):${r.raw ? `RAW code=${r.code}` : r.listened ? "listen" : "exit1"} waited=${waited} swallowed=${swallowed} got=${r.observed.got}${over ? " OVER" : ""}${hidden ? ` HIDDEN=${hidden}` : ""}`);
    }
    console.log(`[boot-harness H1] ${results.join(" ")} largest tail past the budget=${worstTail} ms`);
    expect(results.filter(r => r.includes("HIDDEN")), results.join(" ")).toEqual([]);
    expect(results.filter(r => r.includes("RAW") || r.includes("OVER")), results.join(" ")).toEqual([]);
  }, 1_800_000);

  it("H2: one 3 s retake just after the first wait: the start listens", async () => {
    // the lock is held 3 s from before the start, let go 300 ms, taken again for 3 s
    const r = await run("h2", [[launchMs + 1_000, 300], [3_000, 0]]);
    expect({ listened: r.listened, clean: r.clean }, r.out.slice(-6000)).toEqual({ listened: true, clean: false });
  }, 300_000);

  it("H4: a slow healthy start (budget already spent) meets 300 ms holds at its writes: it waits each out (1 s floor) and listens", async () => {
    const plan: Plan = Array.from({ length: Math.ceil((launchMs + 20_000) / 350) }, () => [300, 50]);
    const r = await run("h4", plan, { budgetMs: 1 });
    expect({ listened: r.listened, clean: r.clean }, r.out.slice(-6000)).toEqual({ listened: true, clean: false });
  }, 300_000);

  it("H6: a rollback-journal file (a just-restored database) and 200 ms holds at its first open: the WAL pragma is tried again and the start listens", async () => {
    const plan: Plan = Array.from({ length: Math.ceil((launchMs + 15_000) / 230) }, () => [200, 30]);
    const r = await run("h6", plan, { prepare: file => { const db = new DatabaseSync(file); db.exec("PRAGMA journal_mode=DELETE"); db.close(); } });
    expect({ listened: r.listened, clean: r.clean }, r.out.slice(-6000)).toEqual({ listened: true, clean: false });
  }, 300_000);
});
