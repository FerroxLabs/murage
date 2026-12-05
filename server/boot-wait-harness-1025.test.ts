// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 DESIGN-BOOTWAIT-1025 rev2a (MAIN-RULING n4:15381): a start that meets another writer's lock on messages.db waits for it once, then either
// comes up or stops with exit 1 and the plain line; never a raw "database is locked", and a short lock or a slow healthy start never stops it.
// Black box: a real server/index.ts start (spawned, as Electron does) on a data dir a first start made, against a real second node:sqlite process
// that holds and lets go of messages.db's write lock on a schedule. The budget is the test seam MURAGE_TEST_BOOT_LOCK_WAIT_MS (read-only-start.ts).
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
const BUDGET_MS = 6_000;
const CLEAN = /another Murage still holds the database|Murage could not open its data because another program is using it/;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const homes: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes) removeTempDirSync(home);
});

function start(home: string, port: number, budgetMs: number | undefined) {
  let out = "", err = "", noteAt = 0; const t0 = Date.now();
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", ...(budgetMs === undefined ? {} : { MURAGE_TEST_BOOT_LOCK_WAIT_MS: String(budgetMs) }) },
  });
  children.push(child);
  // the 2 s note of the first boot wait (boot-writer-wait.ts BOOT_LOCK_NOTE_MS) dates that wait; stderr is kept apart for the raw check
  const note = (c: unknown) => { if (!noteAt && String(c).includes("waiting for another Murage to close")) noteAt = Date.now() - t0 - 2_000; };
  child.stdout!.on("data", c => { out += c; note(c); }); child.stderr!.on("data", c => { out += c; err += c; note(c); });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, exited, out: () => out, err: () => err, firstWaitAt: () => noteAt || undefined };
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
// thread, from the moment it is spawned. "HELD"/"LET" lines carry ms since its start.
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout=600000");
const plan = JSON.parse(process.argv[2]); const t0 = Date.now(); const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (const [hold, gap] of plan) { db.exec("BEGIN IMMEDIATE"); process.stdout.write("HELD " + (Date.now() - t0) + "\\n"); nap(hold); db.exec("ROLLBACK");
process.stdout.write("LET " + (Date.now() - t0) + "\\n"); nap(gap); } db.close();`;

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
  const t0 = Date.now();
  const server = start(home, port, opts.budgetMs ?? BUDGET_MS);
  const listened = await health(port, 120_000, server.exited);
  const endMs = Date.now() - t0;
  if (listened) await waitForExit(server.child, { signal: "SIGTERM" });
  const code = await server.exited;
  if (holder.exitCode === null) await waitForExit(holder, { signal: "SIGKILL" });
  const out = server.out(); const err = server.err();
  const clean = CLEAN.test(err);
  // raw = the start died on the SQLite error itself, or stderr has a line that is only the SQLite text (an uncaught error's own line). A caught,
  // labelled 1.0.24 recovery line that names its step ('send recovery failed Error: database is locked') is not raw (page, BOUND).
  const bare = /^(?:\w*Error: )?database is locked\s*$/m.test(err);
  const raw = bare || (!listened && !(code === 1 && clean));
  // lock-wait time from the first boot wait (its note, else the fixture's own launch time) to the exit or to listen
  const waited = endMs - (server.firstWaitAt() ?? launchMs);
  console.log(`[boot-harness ${name}] listened=${listened} code=${code} end=${endMs} ms launch=${launchMs} ms tail=${endMs - launchMs - (opts.budgetMs ?? BUDGET_MS)} ms clean=${clean}\n` +
    out.split("\n").filter(l => /startup|locked|SQLITE|open turns|Error/.test(l)).slice(0, 12).join("\n"));
  return { listened, code, endMs, waited, clean, raw, out };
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
      worstTail = Math.max(worstTail, r.waited - BUDGET_MS);
      // MAIN-RULING n4:15381 option A: past the deadline each swallowing step may still wait its 1 s floor; the bound held here is budget + 1 s for
      // the step that ends the start plus two such floors (the page's own worst schedule), to the exit AND to listen
      const over = r.waited > BUDGET_MS + 3_000;
      results.push(`${seed}(N=${n}${marker ? ",marker" : ""}):${r.raw ? `RAW code=${r.code}` : r.listened ? "listen" : "exit1"} waited=${r.waited}${over ? " OVER" : ""}`);
    }
    console.log(`[boot-harness H1] ${results.join(" ")} largest tail past the budget=${worstTail} ms`);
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
