// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 MAIN-RULING :15189 (OPUS q1025-bootwait-check :15184): the start's boot waits share ONE BOOT_LOCK_WAIT_MS budget. A writer that lets go
// (the boot-writer wait passes) and takes messages.db again before the restore-marker step used to be waited out a second full budget, and the
// marker step's SQLITE_BUSY then escaped bootStep as an unhandled error. Both sides are real plain-node processes, as in production: the boot
// child runs the two steps in index.ts order (index.ts:1634 boot-writer-wait, then :1636 restore-marker) through the real bootStep.
// LIMIT: index.ts itself is not spawned (no seam to time the writer's re-take between its two steps); the child uses the same composition.
import { removeTempDirSync } from "../testing/cleanup.ts";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOOT_LOCK_WAIT_MS } from "../read-only-start.ts";
// (line kept: the grant-again check moved to server/boot-double-fault-restart-1025.test.ts)

let dir: string;
const dbPath = () => join(dir, "messages.db");
const seed = () => {
  const db = new DatabaseSync(dbPath());
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE email_bindings (bot_id TEXT PRIMARY KEY, state TEXT NOT NULL, step TEXT, revision INTEGER NOT NULL DEFAULT 0)");
  db.exec("INSERT INTO email_bindings (bot_id, state) VALUES ('b1','removing'), ('b2','active')");
  db.exec("CREATE TABLE restore_pending (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL)");
  db.exec("INSERT INTO restore_pending VALUES ('r1','reset',1)");
  db.close();
};
// a roster with a browser grant On: the marker's scrub drops it (W13), only when the marker commits (MAIN-RULING :15234 H2)
const ROSTER = JSON.stringify([{ id: "b1", threadId: "t1", name: "One", chrome: "on", screenWithBrowser: true }, { id: "b2", threadId: "t2", name: "Two", chrome: "off" }], null, 2);
const writeRoster = () => writeFileSync(join(dir, "bots.json"), ROSTER);
const roster = () => readFileSync(join(dir, "bots.json"), "utf8");
const hasMarker = () => { const db = new DatabaseSync(dbPath()); try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='restore_pending'").get()); } finally { db.close(); } };

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "boot-wait-budget-")); });
afterEach(() => { removeTempDirSync(dir); });

// holds the write lock for argv ms, lets go, and takes it again (held until killed) when told "take"
const HOLDER = `const { DatabaseSync } = require("node:sqlite"); const [file, ms] = process.argv.slice(1); const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout=600000"); const take = () => { db.exec("BEGIN IMMEDIATE"); process.stdout.write("HELD\\n"); };
take(); setTimeout(() => { db.exec("ROLLBACK"); process.stdout.write("RELEASED\\n"); }, Number(ms));
process.stdin.on("data", d => { if (String(d).includes("let")) { db.exec("ROLLBACK"); process.stdout.write("LET\\n"); } else take(); });`;
// the start: "go" runs index.ts:1634, "next" runs index.ts:1636 (the composition on this sha: before :15189 the marker step ran bare)
const BOOT = `const { writeSync } = require("node:fs"); const [ro, bw, mk, dir] = process.argv.slice(1);
Promise.all([import(ro), import(bw), import(mk)]).then(([ro, bw, mk]) => { const guard = run => run(); bw.bootBusyExit?.(); /* the start's one observer (index.ts), DESIGN-BOOTWAIT-1025 rev2a P2 */
writeSync(1, "READY\\n"); process.stdin.once("data", () => { const t0 = Date.now(); process.on("exit", () => writeSync(1, "END " + (Date.now() - t0) + "\\n"));
const release = ro.bootStep("boot-writer-wait", () => bw.waitForBootWriter(dir + "/messages.db"), () => {}); writeSync(1, "WAITED " + (Date.now() - t0) + "\\n");
process.stdin.once("data", () => { const got = ro.bootStep("restore-marker", () => guard(() => mk.consumeRestoreMarker(dir)), false); release();
writeSync(1, "CONSUMED " + got + "\\n"); process.exit(0); }); }); });`;

const child = (args: string[]) => {
  const proc = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = ""; proc.stdout!.on("data", c => { out += c; }); proc.stderr!.on("data", c => { err += c; });
  const exited = new Promise<number | null>(resolve => proc.once("exit", code => resolve(code)));
  const line = (word: string) => new Promise<void>((resolve, reject) => {
    const look = () => { if (out.includes(word)) resolve(); else setTimeout(look, 5); }; look();
    void exited.then(code => { if (!out.includes(word)) reject(new Error(`child exited ${code} before ${word}: ${err}`)); });
  });
  const value = (word: string) => Number(out.split("\n").find(l => l.startsWith(word + " "))?.slice(word.length + 1));
  return { proc, exited, line, value, out: () => out, err: () => err };
};
const start = async (holdMs: number, retake: boolean) => {
  const url = (p: string) => new URL(p, import.meta.url).href;
  const boot = child(["--experimental-strip-types", "--no-warnings", "-e", BOOT, url("../read-only-start.ts"), url("../boot-writer-wait.ts"), url("./restore-marker.ts"), dir]);
  await boot.line("READY");
  const holder = child(["-e", HOLDER, dbPath(), String(holdMs)]);
  await holder.line("HELD");
  boot.proc.stdin!.write("go\n");
  // a start that ends inside the first wait never reaches the marker step: its outcome is still asserted below, not lost here
  const waitedOut = await Promise.race([boot.line("WAITED").then(() => true), boot.exited.then(() => false)]);
  if (!waitedOut) { holder.proc.kill("SIGKILL"); await holder.exited; return { code: await boot.exited, waited: NaN, total: boot.value("END"), out: boot.out(), err: boot.err() }; }
  if (retake) { holder.proc.stdin!.write("take\n"); await holder.line("RELEASED"); await new Promise<void>(r => { const look = () => holder.out().split("HELD").length > 2 ? r() : setTimeout(look, 5); look(); }); }
  boot.proc.stdin!.end("next\n");
  const code = await boot.exited;
  holder.proc.kill("SIGKILL"); await holder.exited;
  return { code, waited: boot.value("WAITED"), total: boot.value("END"), out: boot.out(), err: boot.err() };
};

describe("the start's boot waits share one lock budget (MAIN-RULING :15189)", () => {
  it("BOOTWAIT-1: a writer that lets go after 10 s and takes the lock again before the marker step: one budget in all, then the clean exit 1", async () => {
    seed();
    const run = await start(10_000, true);
    expect(run.waited, "the boot-writer wait waited out the first hold").toBeGreaterThanOrEqual(9_000);
    expect(run.total, `boot lock waits stacked past one ${BOOT_LOCK_WAIT_MS / 1000} s budget`).toBeLessThanOrEqual(BOOT_LOCK_WAIT_MS + 1_000);
    expect({ code: run.code, clean: run.err.includes("another Murage still holds the database"), raw: /database is locked|ERR_SQLITE/.test(run.err) },
      "a lock still held at the deadline ends in the clean exit 1, not an unhandled SQLite error").toEqual({ code: 1, clean: true, raw: false });
    expect(hasMarker(), "nothing changed: the marker stays for the next start").toBe(true);
  }, 200_000);
  it("BOOTWAIT-2: a single long holder (10 s) is still waited out and the marker consumed", async () => {
    seed(); writeRoster();
    const run = await start(10_000, false);
    expect({ code: run.code, consumed: run.out.includes("CONSUMED true"), marker: hasMarker(), waited: run.waited >= 9_000 },
      "a single long holder is waited out, then the marker is consumed").toEqual({ code: 0, consumed: true, marker: false, waited: true });
    expect(JSON.parse(roster()), "the committed marker keeps its grant scrub (W13)").toEqual([{ id: "b1", threadId: "t1", name: "One", browserGrantMigrated: true }, { id: "b2", threadId: "t2", name: "Two", chrome: "off", browserGrantMigrated: true }]);
  }, 60_000);
});

// ASTRA b7a7aa2ecb High (restore-marker.ts COMMIT): the commit waits too. On a rollback-journal file a reader that takes its shared lock while the
// marker transaction prepares makes COMMIT wait for it; that wait gets only what is left of the one budget, not the allowance taken at BEGIN.
// The slow preparation (10 s, the real prepareRestoredEmail then a pause) stands in for a large restore, so the reader can arrive inside it.
// "unwritable" (BOOTWAIT-4) takes bots.json's permissions away once the scrub is written, so the undo after the rollback fails as well (the double fault)
const BOOT_SLOW = `const { writeSync, chmodSync } = require("node:fs"); const [ro, bw, mk, rs, dir, fault] = process.argv.slice(1);
Promise.all([import(ro), import(bw), import(mk), import(rs)]).then(([ro, bw, mk, rs]) => { const guard = run => run(); bw.bootBusyExit?.(); /* the start's one observer (index.ts), DESIGN-BOOTWAIT-1025 rev2a P2 */
const prepare = db => { rs.prepareRestoredEmail(db); if (fault === "unwritable") chmodSync(dir + "/bots.json", 0); writeSync(1, "PREPARING\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); };
writeSync(1, "READY\\n"); process.stdin.once("data", () => { const t0 = Date.now(); process.on("exit", () => writeSync(1, "END " + (Date.now() - t0) + "\\n"));
const release = ro.bootStep("boot-writer-wait", () => bw.waitForBootWriter(dir + "/messages.db"), () => {}); writeSync(1, "WAITED " + (Date.now() - t0) + "\\n");
const got = ro.bootStep("restore-marker", () => guard(() => mk.consumeRestoreMarker(dir, { prepare })), false); release();
writeSync(1, "CONSUMED " + got + "\\n"); process.exit(0); }); });`;
// takes a shared (read) lock when told "read" and keeps it until killed
const READER = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
process.stdin.on("data", () => { db.exec("BEGIN"); db.prepare("SELECT count(*) FROM email_bindings").get(); process.stdout.write("READING\\n"); });`;

const commitTimeout = async (fault?: string) => {
  const url = (p: string) => new URL(p, import.meta.url).href;
  const boot = child(["--experimental-strip-types", "--no-warnings", "-e", BOOT_SLOW, url("../read-only-start.ts"), url("../boot-writer-wait.ts"), url("./restore-marker.ts"), url("./restore.ts"), dir, ...(fault ? [fault] : [])]);
  await boot.line("READY");
  const holder = child(["-e", HOLDER, dbPath(), String(BOOT_LOCK_WAIT_MS - 15_000)]);
  const reader = child(["-e", READER, dbPath()]);
  await holder.line("HELD");
  boot.proc.stdin!.end("go\n");
  const preparing = await Promise.race([boot.line("PREPARING").then(() => true), boot.exited.then(() => false)]);
  if (preparing) { reader.proc.stdin!.write("read\n"); await reader.line("READING"); }
  const code = await boot.exited;
  for (const proc of [holder, reader]) { proc.proc.kill("SIGKILL"); await proc.exited; }
  return { preparing, code, total: boot.value("END"), err: boot.err() };
};
const SCRUBBED = [{ id: "b1", threadId: "t1", name: "One", browserGrantMigrated: true }, { id: "b2", threadId: "t2", name: "Two", chrome: "off", browserGrantMigrated: true }];

it("BOOTWAIT-3: a rollback-journal reader arriving while the marker transaction prepares: the COMMIT waits only what is left, then the clean exit 1", async () => {
  seed(); writeRoster();
  { const db = new DatabaseSync(dbPath()); db.exec("PRAGMA journal_mode=DELETE"); db.close(); }
  const { preparing, code, total, err } = await commitTimeout();
  expect(total, `the commit waited past the one ${BOOT_LOCK_WAIT_MS / 1000} s budget`).toBeLessThanOrEqual(BOOT_LOCK_WAIT_MS + 1_000);
  expect({ preparing, code, clean: err.includes("another Murage still holds the database"), raw: /database is locked|ERR_SQLITE/.test(err) },
    "a commit still blocked at the deadline ends in the clean exit 1").toEqual({ preparing: true, code: 1, clean: true, raw: false });
  expect(hasMarker(), "the commit never happened: the marker stays for the next start").toBe(true);
  expect(roster(), "MAIN-RULING :15234 H2: the COMMIT timed out, so bots.json is byte-identical (grants not scrubbed)").toBe(ROSTER);
}, 300_000);

// MAIN-RULING :15278 H2: the COMMIT times out AND putting bots.json back fails as well (a double fault). Accepted fail-closed: the scrub stays (grants only
// removed, never added, no owner data lost), the start says so in one plain line, and the next start finishes the restore; the grant can be given again.
it("BOOTWAIT-4: COMMIT timeout and a failed undo: one plain line names it, the next start finishes the restore and the grant can be given again", async () => {
  seed(); writeRoster();
  { const db = new DatabaseSync(dbPath()); db.exec("PRAGMA journal_mode=DELETE"); db.close(); }
  const first = await commitTimeout("unwritable");
  chmodSync(join(dir, "bots.json"), 0o600);
  expect({ preparing: first.preparing, code: first.code, clean: first.err.includes("another Murage still holds the database"), marker: hasMarker() },
    "the double fault still ends in the clean exit 1 with the marker kept").toEqual({ preparing: true, code: 1, clean: true, marker: true });
  expect(first.err, "the failed undo is named in one plain line").toMatch(/\[restore-marker\] the restore did not finish and putting bots\.json back failed too \(.*\): browser access stays off for the restored bots until it is given again; the next start finishes the restore/);
  expect(JSON.parse(roster()), "fail closed: the scrub stays (grants only removed)").toEqual(SCRUBBED);
  // the next start: no other writer, the app still starts and the marker is consumed
  const next = await start(0, false);
  expect({ code: next.code, consumed: next.out.includes("CONSUMED true"), marker: hasMarker() }, "the next start finishes the restore").toEqual({ code: 0, consumed: true, marker: false });
  // the grant given again through the real route, on a real restart: server/boot-double-fault-restart-1025.test.ts BOOTWAIT-5 (MAIN-RULING :15306 b;
  // the data-level tail that wrote bots.json here itself is removed, ASTRA :15301)
}, 300_000);

// DESIGN-BOOTWAIT-1025 rev2a H3 lives in server/boot-wait-steps-1025.test.ts: a real spawned server start whose lock is retaken inside the marker step
// (ASTRA n4:15425: the child composition that stood here drove the marker step outside a real start, so it was removed, not kept as a second H3).
