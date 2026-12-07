// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 MAIN-RULING :15234 H1 (ASTRA :15220, FABLE :15222): after the boot-writer wait every boot-time opener of messages.db (the first main-store
// open at new Store, database.ts, and every write the start makes before it listens) waits out another writer only for what is left of the start's
// ONE boot budget, and a lock still held then ends the start with the clean 'another Murage still holds' exit 1, never a raw SQLITE_BUSY.
// Real path: a real server/index.ts start (spawned, as Electron does) on a data dir a first start made, and a real second node:sqlite writer that
// holds messages.db's write lock, lets go so the boot-writer wait passes, and takes it again a moment later, while the start is past that wait.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { BOOT_LOCK_WAIT_MS } from "./read-only-start.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const homes: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes) removeTempDirSync(home);
});

function start(home: string, port: number) {
  let out = "";
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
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
// the other writer: "hold" takes the write lock (waiting for it as long as needed), "let" gives it back
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout=600000");
process.stdin.setEncoding("utf8"); process.stdin.on("data", d => { for (const w of d.split("\\n")) { if (w === "hold") { db.exec("BEGIN IMMEDIATE"); process.stdout.write("HELD\\n"); }
if (w === "let") { db.exec("ROLLBACK"); process.stdout.write("LET\\n"); } } });`;

/** A data dir a first start made (messages.db in WAL, the real schema), then the start under test against a writer that holds 10 s, lets go,
 * takes the lock again 300 ms later (the start is past its boot-writer wait by then) and keeps it `retakeMs`. */
async function retakeRun(name: string, retakeMs: number) {
  const home = mkdtempSync(join(tmpdir(), `boot-openers-${name}-`)); homes.push(home);
  const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const port = await freePortBlock([0, 1], 21_311, 200);
  const first = start(home, port);
  expect(await health(port, 90_000, first.exited), first.out().slice(-4000)).toBe(true);
  await waitForExit(first.child, { signal: "SIGTERM" });
  const holder = spawn(process.execPath, ["-e", HOLDER, join(data, "messages.db")], { stdio: ["pipe", "pipe", "inherit"] }); children.push(holder);
  let held = ""; holder.stdout!.on("data", c => { held += c; });
  const said = async (word: string, n: number) => { while (held.split(word).length - 1 < n) await sleep(5); };
  holder.stdin!.write("hold\n"); await said("HELD", 1);
  const t0 = Date.now();
  const run = start(home, port);
  while (!run.out().includes("waiting for another Murage to close") && run.child.exitCode === null) await sleep(5);
  const firstWaitAt = Date.now() - t0 - 2_000; // the note comes 2 s (boot-writer-wait.ts BOOT_LOCK_NOTE_MS) into the start's first boot wait
  await sleep(10_000);
  holder.stdin!.write("let\n"); await said("LET", 1);
  await sleep(300);
  holder.stdin!.write("hold\n"); await said("HELD", 2);
  const retakenAt = Date.now() - t0;
  const letGo = setTimeout(() => holder.stdin!.write("let\n"), retakeMs);
  const listened = await health(port, BOOT_LOCK_WAIT_MS + 30_000, run.exited);
  const exitAt = Date.now() - t0;
  if (listened) await waitForExit(run.child, { signal: "SIGTERM" });
  const code = await run.exited;
  clearTimeout(letGo); holder.kill("SIGKILL");
  const out = run.out();
  console.log(`[boot-openers ${name}] retaken at ${retakenAt} ms, listened=${listened} end=${exitAt} ms waited=${exitAt - firstWaitAt} ms code=${code}\n${out.split("\n").filter(l => /startup|locked|SQLITE|Error|^\s+at /.test(l)).slice(0, 30).join("\n")}`);
  return { listened, code, exitAt, waited: exitAt - firstWaitAt, retakenAt, out, clean: out.includes("another Murage still holds the database"), raw: /database is locked|ERR_SQLITE|SQLITE_BUSY/.test(out) };
}

describe("every boot-time opener shares the one boot lock budget and its clean exit (MAIN-RULING :15234 H1)", () => {
  it("OPENERS-1: the writer takes the lock again for 20 s after the boot-writer wait: the start waits it out and listens", async () => {
    const run = await retakeRun("wait", 20_000);
    expect({ listened: run.listened, raw: run.raw }, run.out.slice(-6000)).toEqual({ listened: true, raw: false });
  }, 400_000);
  it("OPENERS-2: the writer takes the lock again and keeps it: one budget in all, then the clean exit 1", async () => {
    const run = await retakeRun("hold", 600_000);
    expect({ listened: run.listened, code: run.code, clean: run.clean, raw: run.raw }, run.out.slice(-6000)).toEqual({ listened: false, code: 1, clean: true, raw: false });
    expect(run.exitAt, `boot lock waits went past the one ${BOOT_LOCK_WAIT_MS / 1000} s budget`).toBeLessThanOrEqual(BOOT_LOCK_WAIT_MS + 5_000);
    expect(run.waited, `MAIN-RELAY :15312: from the first boot wait to the exit, all waits, retries and the steps between them stay within ${BOOT_LOCK_WAIT_MS / 1000} s + 1 s`).toBeLessThanOrEqual(BOOT_LOCK_WAIT_MS + 1_000);
  }, 400_000);
});

// OPENERS-3: the first main-store open itself (database.ts database(), the open new Store makes at index.ts:6633), not a later write. In WAL a
// writer's lock never blocks the open's own statements, so the other Murage here holds messages.db in EXCLUSIVE locking mode (as an old process
// mid-checkpoint does): the open's first statement waits for it. The child is the real database() under the start's boot window (index.ts opens
// it before the first boot wait); a build without the window opens with its own 1 s.
const OPEN = `const { writeSync } = require("node:fs"); const [busy, database] = process.argv.slice(1);
Promise.all([import(busy), import(database)]).then(([busy, database]) => { busy.bootBusyWindow?.(() => 30_000); writeSync(1, "READY\\n");
process.stdin.once("data", () => { const t0 = Date.now(); try { database.database(); writeSync(1, "OPENED " + (Date.now() - t0) + "\\n"); }
catch (e) { writeSync(1, "FAILED " + (Date.now() - t0) + " " + String(e && e.message) + "\\n"); } process.exit(0); }); });`;
const EXCLUSIVE = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA locking_mode=EXCLUSIVE");
db.exec("BEGIN EXCLUSIVE"); db.exec("COMMIT"); process.stdout.write("HELD\\n"); setTimeout(() => { db.close(); process.exit(0); }, 3000);`;
it("OPENERS-3: the first main-store open meets another Murage's exclusive hold for 3 s: it waits what is left of the boot budget and opens", async () => {
  const data = mkdtempSync(join(tmpdir(), "boot-openers-open-")); homes.push(data);
  { const { DatabaseSync } = await import("node:sqlite"); const db = new DatabaseSync(join(data, "messages.db")); db.exec("PRAGMA journal_mode=WAL; CREATE TABLE seed (x)"); db.close(); }
  const url = (p: string) => new URL(p, import.meta.url).href;
  const opener = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "-e", OPEN, url("./db-busy.ts"), url("./database.ts")], {
    stdio: ["pipe", "pipe", "pipe"], env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: data, MURAGE_DATA_DIR: data },
  }); children.push(opener);
  let out = ""; opener.stdout!.on("data", c => { out += c; }); opener.stderr!.on("data", c => { out += c; });
  const exited = new Promise(resolve => opener.once("exit", resolve));
  while (!out.includes("READY") && opener.exitCode === null) await sleep(20);
  const holder = spawn(process.execPath, ["-e", EXCLUSIVE, join(data, "messages.db")], { stdio: ["ignore", "pipe", "inherit"] }); children.push(holder);
  let held = ""; holder.stdout!.on("data", c => { held += c; });
  while (!held.includes("HELD") && holder.exitCode === null) await sleep(5);
  opener.stdin!.end("go\n");
  await exited;
  const line = out.split("\n").find(l => /^(OPENED|FAILED) /.test(l)) ?? "";
  console.log(`[boot-openers open] ${line}`);
  expect({ opened: line.startsWith("OPENED"), waitedOut: Number(line.split(" ")[1]) >= 2_000 }, out.slice(-4000)).toEqual({ opened: true, waitedOut: true });
}, 120_000);
