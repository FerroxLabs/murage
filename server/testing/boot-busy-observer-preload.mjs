// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-BOOTWAIT-1025 rev2a witness row H1 (owner: q1025-bootlock; consumer: server/boot-wait-harness-1025.test.ts, MAIN-RULING n4:15489).
// Loaded into the real server with --import. A test-only observer: it times every node:sqlite call of the main thread that comes back with a
// lock-busy (SQLITE_BUSY, "database is locked"), with the lock wait (busy_timeout) its connection had, so the harness can count the steps that
// waited their 1 s floor past the one deadline (prepare, exec, run, get, all and each iterate step: every node:sqlite call that can meet the
// lock, so the last busy call recorded is the one that ended the start). It dates the first boot wait (the first BEGIN IMMEDIATE of the process, boot-writer-wait.ts takeAndGiveBack). It changes no behaviour: every
// wrapper calls the original with the original arguments and rethrows what it threw; the only extra statement is a read of PRAGMA busy_timeout
// on the connection after its call failed. Lines go to the file BOOT_BUSY_LOG names, not to the server's own output:
// "firstwait <ms>" and "busy <start ms> <end ms> <busy_timeout ms> <at step>", epoch ms; <at step> is 1 when BOOT_BUSY_STEP is set and names a function on
// the failing call's stack (H9: the memory step), else 0. A BEGIN IMMEDIATE that waited for the lock and then got it is a lock wait too (it does
// no other work): "wait <start ms> <end ms> <busy_timeout ms>" when it took 50 ms or more (seed 4 r19: a 1 s floor wait the holder ended early).
// Any other call that came back WITHOUT an error after 50 ms or more: "slow <start ms> <end ms>" (MAIN-RULING n4:15542 (b): the harness checks
// that no such call of a listening start waited out a hold of the other program after the end it measures to).
import { appendFileSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';

const file = process.env.BOOT_BUSY_LOG;
// main thread only: the boot steps run there (a worker's busy on its own database would only widen the allowance)
if (file && isMainThread) {
  process.once("exit", () => appendFileSync(file, `exit ${Date.now()}\n`));
  let firstWait = false;
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const owner = new WeakMap();
  const busy = e => !!e && typeof e === 'object' && ((typeof e.errcode === 'number' && (e.errcode & 0xff) === 5) || /database is locked|SQLITE_BUSY/i.test(String(e.message)));
  const timeoutOf = db => { try { return prepare.call(db, 'PRAGMA busy_timeout').get()?.timeout ?? -1; } catch { return -1; } };
  const step = process.env.BOOT_BUSY_STEP;
  const slow = start => { const end = Date.now(); if (end - start >= 50) appendFileSync(file, `slow ${start} ${end}\n`); };
  const note = (db, start) => appendFileSync(file, `busy ${start} ${Date.now()} ${db ? timeoutOf(db) : -1} ${step && new Error().stack.includes(step) ? 1 : 0}\n`);
  DatabaseSync.prototype.exec = function (sql, ...rest) {
    if (!firstWait && sql === 'BEGIN IMMEDIATE') { firstWait = true; appendFileSync(file, `firstwait ${Date.now()}\n`); }
    const start = Date.now();
    let result;
    try { result = exec.call(this, sql, ...rest); } catch (error) { if (busy(error)) note(this, start); throw error; }
    if (sql === 'BEGIN IMMEDIATE' && Date.now() - start >= 50) appendFileSync(file, `wait ${start} ${Date.now()} ${timeoutOf(this)}\n`);
    else slow(start);
    return result;
  };
  DatabaseSync.prototype.prepare = function (...args) {
    const start = Date.now();
    let statement;
    try { statement = prepare.apply(this, args); } catch (error) { if (busy(error)) note(this, start); throw error; }
    slow(start);
    owner.set(statement, this);
    return statement;
  };
  for (const name of ['run', 'get', 'all']) {
    const original = StatementSync.prototype[name];
    StatementSync.prototype[name] = function (...args) {
      const start = Date.now();
      let result;
      try { result = original.apply(this, args); } catch (error) { if (busy(error)) note(owner.get(this), start); throw error; }
      slow(start);
      return result;
    };
  }
  const iterate = StatementSync.prototype.iterate;
  StatementSync.prototype.iterate = function (...args) {
    const db = owner.get(this); const start = Date.now();
    let it;
    try { it = iterate.apply(this, args); } catch (error) { if (busy(error)) note(db, start); throw error; }
    const next = it.next;
    it.next = function (...rest) {
      const at = Date.now(); let result;
      try { result = next.apply(this, rest); } catch (error) { if (busy(error)) note(db, at); throw error; }
      slow(at);
      return result;
    };
    return it;
  };
}
