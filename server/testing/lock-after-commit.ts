// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test seam (DESIGN-BUSYQUEUE-1025 section 6): a REAL write lock that lands right after a chosen commit of the server's own database.
// The source below goes into a verification server's `instrumentationSource` (loaded with --import before index.ts opens messages.db),
// so the wrap on the node:sqlite prototypes is in place before any handle exists (io-budget binds what the prototype holds at open).
//
// Arm it with armLockAfterCommit(dataDir, pattern, holdMs): once a statement whose SQL matches `pattern` has run and the transaction that
// holds it has committed (the statement ran outside a transaction, or a later statement/exec on that handle leaves none open), a second
// connection to the same file takes BEGIN IMMEDIATE and keeps it for holdMs. The server's next write meets a real SQLITE_BUSY. Each arming
// fires once; lockAfterCommitLog(dataDir) lists "taken <id>" / "released <id>" so a witness proves the lock really landed.
// holdMs < 0 kills the server there instead (SIGKILL after that commit), logged "killed <id>" first.
// stackPattern (optional): the statement counts only when the call stack that runs it matches too (e.g. the owner write line, db-busy.ts), so a
// background writer that commits first does not use up the arming.
// holdMs 0: the lock is held by a worker thread until releaseLockAfterCommit(dataDir, id), so a witness can release it while the server's
// main thread is blocked in a busy wait (a main-thread timer cannot fire then; the waiter, not some later timer, takes the freed lock).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CONTROL = "lock-after-commit.json";
const LOG = "lock-after-commit.log";

export function armLockAfterCommit(dataDir: string, pattern: string, holdMs: number, id: string, stackPattern?: string): void {
  const tmp = join(dataDir, `${CONTROL}.tmp`);
  writeFileSync(tmp, JSON.stringify({ id, pattern, holdMs, stackPattern }));
  renameSync(tmp, join(dataDir, CONTROL));
}

export function releaseLockAfterCommit(dataDir: string, id: string): void {
  writeFileSync(join(dataDir, `${CONTROL}.release-${id}`), "");
}

export function lockAfterCommitLog(dataDir: string): string[] {
  const file = join(dataDir, LOG);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

export const LOCK_AFTER_COMMIT_SOURCE = `
import { DatabaseSync as __lacDb, StatementSync as __lacSt } from "node:sqlite";
import { appendFileSync as __lacAppend, readFileSync as __lacRead, statSync as __lacStat } from "node:fs";
import { isMainThread as __lacMain, Worker as __lacWorker } from "node:worker_threads";
import { join as __lacJoin } from "node:path";
if (__lacMain) {
  const dir = process.env.MURAGE_DATA_DIR;
  const control = __lacJoin(dir, ${JSON.stringify(CONTROL)}), log = __lacJoin(dir, ${JSON.stringify(LOG)});
  const fired = new Set();
  let armed = null, seenMtime = 0, pending = null;
  const refresh = () => {
    try {
      const m = __lacStat(control).mtimeMs;
      if (m !== seenMtime) { seenMtime = m; const c = JSON.parse(__lacRead(control, "utf8")); armed = fired.has(c.id) ? null : { ...c, re: new RegExp(c.pattern), stackRe: c.stackPattern ? new RegExp(c.stackPattern) : null }; }
    } catch { /* no control file */ }
  };
  setInterval(refresh, 20).unref();
  const sqlOf = new WeakMap();
  let worker = null;
  const takeInWorker = (db, c) => {
    const flag = new Int32Array(new SharedArrayBuffer(4));
    worker ??= new __lacWorker(\`
      const { parentPort } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite"); const fs = require("node:fs");
      parentPort.on("message", ({ location, flag, release, log, id }) => {
        const holder = new DatabaseSync(location); holder.exec("PRAGMA busy_timeout=5000"); holder.exec("BEGIN IMMEDIATE");
        fs.appendFileSync(log, "taken " + id + "\\\\n"); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0);
        const poll = setInterval(() => { if (fs.existsSync(release)) { clearInterval(poll); holder.exec("COMMIT"); holder.close(); fs.appendFileSync(log, "released " + id + "\\\\n"); } }, 5);
      });\`, { eval: true, execArgv: [] });
    worker.unref();
    worker.postMessage({ location: db.location(), flag, release: control + ".release-" + c.id, log, id: c.id });
    // the server goes on only once the lock is really held, as with the in-thread holder
    if (Atomics.wait(flag, 0, 0, 10000) === "timed-out") __lacAppend(log, "take-timeout " + c.id + "\\n");
  };
  const take = (db) => {
    const c = armed; armed = null; pending = null; fired.add(c.id);
    // holdMs < 0: the process is killed right there, after the commit and before the next statement (a kill between two writes)
    if (c.holdMs < 0) { __lacAppend(log, "killed " + c.id + "\\n"); process.kill(process.pid, "SIGKILL"); }
    if (c.holdMs === 0) return takeInWorker(db, c);
    const holder = new __lacDb(db.location());
    holder.exec("PRAGMA busy_timeout=5000");
    holder.exec("BEGIN IMMEDIATE");
    __lacAppend(log, "taken " + c.id + "\\n");
    setTimeout(() => { try { holder.exec("COMMIT"); holder.close(); } catch {} __lacAppend(log, "released " + c.id + "\\n"); }, c.holdMs);
  };
  const stackNow = () => { const limit = Error.stackTraceLimit; Error.stackTraceLimit = 64; try { return String(new Error().stack); } finally { Error.stackTraceLimit = limit; } };
  const after = (db, sql) => {
    if (!armed) return;
    if (pending === null && sql !== undefined && armed.re.test(sql) && (!armed.stackRe || armed.stackRe.test(stackNow()))) pending = db;
    if (pending === db && !db.isTransaction) take(db);
  };
  const prepare = __lacDb.prototype.prepare;
  __lacDb.prototype.prepare = function (sql, ...rest) { const st = prepare.call(this, sql, ...rest); sqlOf.set(st, { db: this, sql: String(sql) }); return st; };
  const exec = __lacDb.prototype.exec;
  __lacDb.prototype.exec = function (sql, ...rest) { const out = exec.call(this, sql, ...rest); after(this, String(sql)); return out; };
  for (const name of ["run", "get", "all"]) {
    const original = __lacSt.prototype[name];
    __lacSt.prototype[name] = function (...args) { const out = original.apply(this, args); const at = sqlOf.get(this); if (at) after(at.db, at.sql); return out; };
  }
}
`;
