// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 MAIN-RULING :15278 H1 (ASTRA :15276): restore-job boot recovery (index.ts runRestoreBootRecovery -> RestoreJobStore.recover -> the effects'
// prepare, email/restore-job-effects.ts) writes messages.db during the start. It waits out another writer only for what is left of the start's ONE
// boot budget, and a lock still held then ends the start with the clean 'another Murage still holds' exit 1, never a 'stuck restore'.
// Both sides are real plain-node processes: a real owner restore (arm, capture, swap) leaves a swapped job, a real node:sqlite writer holds the
// lock, and the boot child runs the index.ts lines in order (the window at index.ts:1592-1593, the boot-writer wait, the store as index.ts builds
// it, runRestoreBootRecovery as index.ts calls it). LIMIT: index.ts itself is not spawned (no seam to place the writer between its boot steps).
import { removeTempDirSync } from "../testing/cleanup.ts";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOOT_LOCK_WAIT_MS } from "../read-only-start.ts";
import { RestoreJobStore } from "./restore-job.ts";
import { archiveIsLocal, captureEmailCarry, sqliteRestoreEffects } from "./restore-job-effects.ts";

let dir: string;
const live = () => join(dir, "messages.db");
const archives = () => join(dir, "restore-archives");
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "restore-boot-lock-")); });
afterEach(() => { removeTempDirSync(dir); });

const BIND = "CREATE TABLE email_bindings (bot_id TEXT PRIMARY KEY, inbox_id TEXT, address TEXT, email_key_ref TEXT, op_id TEXT, state TEXT, step TEXT, revision INTEGER DEFAULT 0)";
const mkdb = (path: string, rows: Array<[string, string, string]>) => {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new DatabaseSync(path); db.exec(BIND);
  for (const [bot, inbox, state] of rows) db.prepare("INSERT INTO email_bindings (bot_id, inbox_id, address, email_key_ref, op_id, state) VALUES (?,?,?,?,?,?)").run(bot, inbox, `${bot}@x.test`, `key_${bot}`, `op_${bot}`, state);
  db.close();
};
/** A real owner restore cut after the swap (the route's own prepare failed): the job is swapped, its preparation owed to boot recovery. */
const swappedJob = () => {
  mkdb(live(), [["b3", "ibx_3", "active"]]); mkdb(join(archives(), "arc1", "messages.db"), [["b1", "ibx_1", "removing"], ["b2", "ibx_2", "active"]]);
  const s = new RestoreJobStore({ dir, isLocalArchive: id => archiveIsLocal(archives(), id), captureCarry: () => captureEmailCarry(live()), effects: sqliteRestoreEffects({ liveDb: live(), archivesDir: archives() }) });
  const arm = { archiveId: "arc1", source: "owner" } as const;
  expect([s.arm(arm).ok, s.capture().ok, s.swap(arm).ok]).toEqual([true, true, true]);
  // the live store runs in WAL, as messages.db does
  const db = new DatabaseSync(live()); db.exec("PRAGMA journal_mode=WAL"); db.close();
};
const marks = () => { const db = new DatabaseSync(live(), { readOnly: true }); try { return (db.prepare("SELECT kind FROM restore_job_marks ORDER BY kind").all() as Array<{ kind: string }>).map(r => r.kind); } finally { db.close(); } };
const prepared = () => marks().includes("prepared");
const journalKept = () => existsSync(join(dir, "restore-job.json"));

// "hold" takes the write lock, "let" gives it back
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout=600000");
process.stdin.setEncoding("utf8"); process.stdin.on("data", d => { for (const w of d.split("\\n")) { if (w === "hold") { db.exec("BEGIN IMMEDIATE"); process.stdout.write("HELD\\n"); }
if (w === "let") { db.exec("ROLLBACK"); process.stdout.write("LET\\n"); } } });`;
// the start, index.ts order: "go" opens the window (index.ts:1592-1593) and runs the boot-writer wait (the first boot wait starts the one budget; END is
// measured from it), then "next" builds the restore store as index.ts does and runs its boot recovery
const BOOT = `const { writeSync } = require("node:fs"); const [ro, busy, bw, rj, fx, dir] = process.argv.slice(1);
Promise.all([import(ro), import(busy), import(bw), import(rj), import(fx)]).then(([ro, busy, bw, rj, fx]) => {
const live = dir + "/messages.db", archives = dir + "/restore-archives";
writeSync(1, "READY\\n"); process.stdin.once("data", () => { const t0 = Date.now(); process.on("exit", () => writeSync(1, "END " + (Date.now() - t0) + "\\n"));
busy.bootBusyWindow(ro.bootLockWaitLeft); bw.bootBusyExit();
const release = ro.bootStep("boot-writer-wait", () => bw.waitForBootWriter(live), () => {}); release(); writeSync(1, "WAITED " + (Date.now() - t0) + "\\n");
process.stdin.once("data", () => {
const jobs = new rj.RestoreJobStore({ dir, isLocalArchive: id => fx.archiveIsLocal(archives, id), captureCarry: () => fx.captureEmailCarry(live), effects: fx.sqliteRestoreEffects({ liveDb: live, archivesDir: archives }) });
const { stuck } = rj.runRestoreBootRecovery(jobs, () => writeSync(1, "STUCK-SPOOLED\\n"));
writeSync(1, "RECOVERED stuck=" + stuck + "\\n"); process.exit(0); }); }); });`;

const child = (args: string[]) => {
  const proc = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = ""; proc.stdout!.on("data", c => { out += c; }); proc.stderr!.on("data", c => { err += c; });
  const exited = new Promise<number | null>(resolve => proc.once("exit", code => resolve(code)));
  const line = (word: string, n = 1) => new Promise<void>((resolve, reject) => {
    const look = () => { if (out.split(word).length - 1 >= n) resolve(); else setTimeout(look, 5); }; look();
    void exited.then(code => { if (out.split(word).length - 1 < n) reject(new Error(`child exited ${code} before ${word}: ${err}`)); });
  });
  const value = (word: string) => Number(out.split("\n").find(l => l.startsWith(word + " "))?.slice(word.length + 1));
  return { proc, exited, line, value, out: () => out, err: () => err };
};
/** The writer holds messages.db `firstMs` into the boot-writer wait (spending that much of the one budget), lets go so the wait passes, takes it
 * again before boot recovery and keeps it `holdMs` (Infinity: until killed) while recovery runs. */
const recoverUnder = async (holdMs: number, firstMs = 0) => {
  const url = (p: string) => new URL(p, import.meta.url).href;
  const boot = child(["--experimental-strip-types", "--no-warnings", "-e", BOOT, url("../read-only-start.ts"), url("../db-busy.ts"), url("../boot-writer-wait.ts"), url("./restore-job.ts"), url("./restore-job-effects.ts"), dir]);
  await boot.line("READY");
  const holder = child(["-e", HOLDER, live()]);
  if (firstMs > 0) { holder.proc.stdin!.write("hold\n"); await holder.line("HELD"); setTimeout(() => holder.proc.stdin!.write("let\n"), firstMs); }
  boot.proc.stdin!.write("go\n");
  await boot.line("WAITED");
  holder.proc.stdin!.write("hold\n"); await holder.line("HELD", firstMs > 0 ? 2 : 1);
  boot.proc.stdin!.end("next\n");
  const letGo = Number.isFinite(holdMs) ? setTimeout(() => holder.proc.stdin!.write("let\n"), holdMs) : undefined;
  const code = await boot.exited;
  clearTimeout(letGo); holder.proc.kill("SIGKILL"); await holder.exited;
  const out = boot.out(), err = boot.err();
  return { code, waited: boot.value("WAITED"), total: boot.value("END"), spooled: out.includes("STUCK-SPOOLED"), stuck: /RECOVERED stuck=true/.test(out), clean: err.includes("another Murage still holds the database"), raw: /database is locked|ERR_SQLITE/.test(err), err };
};

describe("restore-job boot recovery shares the one boot lock budget and its clean exit (MAIN-RULING :15278 H1)", () => {
  it("RJ-1: a writer holding messages.db 5 s while boot recovery prepares a swapped job is waited out: prepared, no stuck restore", async () => {
    swappedJob();
    const run = await recoverUnder(5_000);
    expect({ code: run.code, stuck: run.stuck, spooled: run.spooled, prepared: prepared() },
      "the prepare waits what is left of the boot budget, not a separate 1 s, and finishes the job").toEqual({ code: 0, stuck: false, spooled: false, prepared: true });
  }, 60_000);
  it("RJ-2: 30 s of the budget spent in the boot-writer wait, then a writer still holding at the deadline: the clean exit 1 within the ONE budget, never a stuck restore; the job stays swapped", async () => {
    swappedJob();
    const run = await recoverUnder(Infinity, 30_000);
    expect(run.waited, "the boot-writer wait spent 30 s of the budget first").toBeGreaterThanOrEqual(29_000);
    expect({ code: run.code, clean: run.clean, raw: run.raw, spooled: run.spooled },
      "a lock still held when the boot budget runs out is the plain exit 1, not 'stuck restore'").toEqual({ code: 1, clean: true, raw: false, spooled: false });
    expect(run.total, `boot wait + recovery waited past the one ${BOOT_LOCK_WAIT_MS / 1000} s budget counted from the first boot wait (a fresh timeout at recovery ends ~${(30_000 + BOOT_LOCK_WAIT_MS) / 1000} s)`).toBeLessThanOrEqual(BOOT_LOCK_WAIT_MS + 2_000);
    expect({ journal: journalKept(), marks: marks() }, "nothing changed: the job stays swapped (journal kept, swapped mark, no prepared mark) for the next start").toEqual({ journal: true, marks: ["swapped"] });
  }, 200_000);
});
