// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-bootlock (MAIN-RULING :14873): Murage starts while another writer still holds messages.db (the previous process still closing after an
// update relaunch, a backup step). The real server/index.ts boots through the verification fixture; the other writer is a separate plain node
// process holding BEGIN IMMEDIATE, so the lock is a real file lock the booting process meets. The start waits for it once, before its first write,
// and comes up; a writer that holds on past the 120 s wait ends the start with a plain message, not an unhandled 'database is locked'.
import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { JOURNAL_SIZE_LIMIT_BYTES } from "./database.ts";

const HOLDER = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA busy_timeout=20000");
db.exec("BEGIN IMMEDIATE");
db.exec("CREATE TABLE IF NOT EXISTS bootlock_holder (v TEXT)");
db.exec("INSERT INTO bootlock_holder VALUES ('held')");
process.stdout.write("held\\n");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]));
db.exec("COMMIT");
db.close();
process.stdout.write("released\\n");
`;

function holdLock(file: string, ms: number) {
  const child = spawn(process.execPath, ["-e", HOLDER, file, String(ms)], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  const held = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", () => { if (out.includes("held\n")) resolve(); });
    child.once("exit", code => reject(new Error(`holder exited ${code} before holding the lock`)));
  });
  const exited = new Promise<number | null>(resolve => { if (child.exitCode !== null) resolve(child.exitCode); else child.once("exit", resolve); });
  return { held, exited, output: () => out, kill: () => child.kill("SIGKILL") };
}

const readLog = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

it("W-BOOTSTART-REAL a start under another writer's 20 s hold on messages.db waits for it and comes up, it does not exit on 'database is locked'", async () => {
  const HOLD_MS = 20_000;
  const fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000 });
  try {
    const file = join(fixture.info.dataDir, "messages.db");
    await fixture.stop(); // the previous process is gone; only the other writer holds the file
    const holder = holdLock(file, HOLD_MS);
    await holder.held;
    const at = Date.now();
    const restart = await fixture.restart().then(() => "up", (error: Error) => `exited: ${error.message}`);
    const log = readLog(fixture.info.logPath);
    expect(restart, log.slice(-4000)).toBe("up");
    expect(log).toContain("waiting for another Murage to close");
    expect(Date.now() - at).toBeGreaterThanOrEqual(HOLD_MS - 1_000);
    expect(fixture.child.exitCode).toBeNull();
    expect((await fetch(fixture.info.url + "/api/desktop-secret")).status).toBe(200);
    expect(await holder.exited).toBe(0);
    expect(holder.output()).toContain("released");
    const db = new DatabaseSync(file, { readOnly: true });
    try { expect(db.prepare("SELECT v FROM bootlock_holder").all().map(r => r.v)).toEqual(["held"]); } finally { db.close(); }
  } finally {
    await fixture.close();
  }
}, 180_000);

it("W-BOOTSTART-TIMEOUT a writer that holds messages.db past the 120 s wait ends the start with a plain message and exit 1, not an unhandled error", async () => {
  const HOLD_MS = 130_000;
  const fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 200_000 });
  const file = join(fixture.info.dataDir, "messages.db");
  await fixture.stop();
  const holder = holdLock(file, HOLD_MS);
  try {
    await holder.held;
    const at = Date.now();
    const restart = await fixture.restart().then(() => "up", (error: Error) => `exited: ${error.message}`);
    const waited = Date.now() - at;
    const log = readLog(fixture.info.logPath);
    expect(log, log.slice(-4000)).toContain("another Murage still holds the database after 120 s");
    expect(log).not.toMatch(/unhandledRejection|uncaughtException|database is locked/);
    expect(restart).toMatch(/^exited: verification server exited before it was ready/);
    expect(fixture.child.exitCode).toBe(1);
    expect(waited).toBeGreaterThanOrEqual(119_000);
  } finally {
    holder.kill();
    await fixture.close().catch(() => undefined);
  }
}, 260_000);

const WAL_WRITER = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA busy_timeout=20000; PRAGMA wal_autocheckpoint=0");
db.exec("CREATE TABLE IF NOT EXISTS bootlock_wal (v BLOB)");
const add = db.prepare("INSERT INTO bootlock_wal VALUES (randomblob(1048576))");
for (let i = 0; i < 24; i++) add.run();
process.stdout.write("written\\n");
setInterval(() => {}, 60_000);
`;

it("W-BOOTSTART-WAL an unlocked start after a forced stop leaves the retained write-ahead log to the main store: the boot wait's own connection does not checkpoint it before listen", async () => {
  const LOG_BYTES = 24 * 1048576;
  const fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000 });
  try {
    const file = join(fixture.info.dataDir, "messages.db");
    await fixture.stop();
    // a writer killed before any checkpoint (a forced stop) leaves its committed frames in messages.db-wal
    const writer = spawn(process.execPath, ["-e", WAL_WRITER, file], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      writer.stdout.on("data", chunk => { if (String(chunk).includes("written")) resolve(); });
      writer.once("exit", code => reject(new Error(`writer exited ${code} before it wrote`)));
    });
    writer.kill("SIGKILL");
    await new Promise(resolve => writer.once("exit", resolve));
    expect(statSync(file + "-wal").size).toBeGreaterThanOrEqual(LOG_BYTES);
    const restart = await fixture.restart().then(() => "up", (error: Error) => `exited: ${error.message}`);
    expect(restart, readLog(fixture.info.logPath).slice(-4000)).toBe("up");
    // The main store received the log: since M300 A1 (f9e09a17ffa) its own open copies the log and its next commit cuts the file to the journal
    // size limit, and no further. Closed first by the boot wait's connection, the log would be copied and DELETED, and only this start's few
    // writes would be in a new one.
    expect(statSync(file + "-wal").size).toBeGreaterThanOrEqual(JOURNAL_SIZE_LIMIT_BYTES);
  } finally {
    await fixture.close();
  }
}, 180_000);
