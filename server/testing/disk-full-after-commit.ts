// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test seam: a full disk that begins right after a chosen commit of the server's own database and lasts until freeDisk. The source goes into a
// verification server's `instrumentationSource` (loaded before index.ts opens messages.db).
//
// It fails where a real full disk fails: a transaction opens and its statements run, the COMMIT of one that changed a row reports SQLITE_FULL (errcode 13), and SQLite has then
// already rolled the whole transaction back, so no transaction is open when the error arrives. A write outside a transaction fails by itself. Reads go on.
// armDiskFull(dataDir, pattern, id): full once a statement matching `pattern` has run and its transaction has committed.
// With `during` it is full at that statement itself, inside its transaction: SQLite ends the whole transaction there, as it does when a page cannot be written.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CONTROL = "disk-full-seam.json", LOG = "disk-full-seam.log";
const seen = () => new Promise(resolve => setTimeout(resolve, 100)); // the server reads the control file every 20 ms

// With `during` "each" only the statements that match find no room, each time, and everything else is written: a disk with a little space left.
// `stack` (a pattern) counts the statement only when the call stack that runs it matches too.
export async function armDiskFull(dataDir: string, pattern: string, id: string, during: boolean | "each" = false, stack?: string): Promise<void> {
  const file = join(dataDir, CONTROL);
  writeFileSync(file + ".tmp", JSON.stringify({ id, pattern, during, stack })); renameSync(file + ".tmp", file);
  await seen();
}
export async function freeDisk(dataDir: string): Promise<void> { rmSync(join(dataDir, CONTROL), { force: true }); await seen(); }
/** "full <id>" when the disk became full, "refused <id>" for each write it refused. */
export function diskFullLog(dataDir: string): string[] {
  const file = join(dataDir, LOG);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

export const DISK_FULL_SEAM_SOURCE = `
{
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const fs = await import("node:fs"); const path = await import("node:path");
  const { isMainThread } = await import("node:worker_threads");
  if (isMainThread) {
  const control = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(CONTROL)}), log = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(LOG)});
  let armed = null, pending = null, full = false;
  const readControl = () => {
    let next = null;
    try { next = JSON.parse(fs.readFileSync(control, "utf8")); } catch {}
    if (!next) { armed = null; pending = null; full = false; } else if (armed?.id !== next.id) { armed = { id: next.id, re: new RegExp(next.pattern), during: next.during, stack: next.stack ? new RegExp(next.stack) : null }; pending = null; full = false; }
  };
  readControl(); setInterval(readControl, 20).unref();
  const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare, get = StatementSync.prototype.get;
  const writes = /^\\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)/i;
  // a commit that changed no row needs no space and succeeds on a full disk too
  const changesAt = new WeakMap(), changes = (db) => Number(get.call(prepare.call(db, "SELECT total_changes() AS n")).n);
  const stackNow = () => { const limit = Error.stackTraceLimit; Error.stackTraceLimit = 64; try { return String(new Error().stack); } finally { Error.stackTraceLimit = limit; } };
  const before = (db, sql) => {
    if (/^\\s*BEGIN/i.test(sql)) { changesAt.set(db, changes(db)); return; }
    if (armed?.during && !full && db.isTransaction && armed.re.test(sql) && (!armed.stack || armed.stack.test(stackNow()))) { full = armed.during !== "each"; fs.appendFileSync(log, "full " + armed.id + "\\n"); }
    else if (!full) return;
    else if (db.isTransaction ? !/^\\s*COMMIT/i.test(sql) || changes(db) === changesAt.get(db) : !writes.test(sql)) return;
    if (db.isTransaction) exec.call(db, "ROLLBACK");
    fs.appendFileSync(log, "refused " + armed?.id + "\\n");
    throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" });
  };
  const after = (db, sql) => {
    if (!armed || armed.during || full) return;
    if (pending === null && armed.re.test(sql)) pending = db;
    if (pending === db && !db.isTransaction) { full = true; pending = null; fs.appendFileSync(log, "full " + armed.id + "\\n"); }
  };
  const sqlOf = new WeakMap();
  DatabaseSync.prototype.prepare = function (sql, ...rest) { const st = prepare.call(this, sql, ...rest); sqlOf.set(st, { db: this, sql: String(sql) }); return st; };
  DatabaseSync.prototype.exec = function (sql, ...rest) { before(this, String(sql)); const out = exec.call(this, sql, ...rest); after(this, String(sql)); return out; };
  for (const name of ["run", "get", "all"]) {
    const original = StatementSync.prototype[name];
    StatementSync.prototype[name] = function (...args) { const at = sqlOf.get(this); if (at) before(at.db, at.sql); const out = original.apply(this, args); if (at) after(at.db, at.sql); return out; };
  }
  }
}
`;
