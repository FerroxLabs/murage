// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-BOOTWAIT-1025 rev2a witness rows H3/H5/H7/H8 (owner: q1025-bootlock; consumer: server/boot-wait-steps-1025.test.ts). Loaded into the real
// server with --import. It makes another program's lock land on ONE named boot step: when the start reaches the SQLite call that BOOT_STEP_HOLD
// names (statement text + a function on the call stack), it asks the holder process (a separate node:sqlite process in the test) to take messages.db's
// write lock and waits until it has, then makes the call itself, so the production step meets a real held lock. It changes no behaviour: every
// wrapper calls the original with the original arguments. It also prints when the start's first boot wait began (the one budget's start) and when a
// named log line was written, so the test can time the step against the deadline.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const spec = process.env.BOOT_STEP_HOLD ? JSON.parse(process.env.BOOT_STEP_HOLD) : undefined;
if (isMainThread && spec) {
  const nap = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const say = line => process.stdout.write(`STEP-HOLD ${line}\n`);
  const waitFile = (name, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { if (existsSync(join(spec.dir, name))) return true; nap(5); } return false; };
  let firstWaitAt = 0, fired = false, released = false;
  const matches = sql => !fired && typeof sql === 'string' && sql.includes(spec.sql) && new Error().stack.includes(spec.caller);
  // the holder takes the lock and writes "held"; the step runs only after that (a holder that cannot take it within 10 s is reported, not hidden)
  const take = sql => {
    fired = true;
    writeFileSync(join(spec.dir, 'go'), JSON.stringify({ at: Date.now(), firstWaitAt }));
    say(`go ${Date.now()} ${spec.caller} ${sql.slice(0, 60)}`);
    say(waitFile('held', 10_000) ? `held ${Date.now()}` : 'no-hold');
  };
  const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.exec = function (sql, ...rest) {
    // the first BEGIN IMMEDIATE of the process is the first boot wait (boot-writer-wait.ts takeAndGiveBack), which starts the one budget
    if (!firstWaitAt && sql === 'BEGIN IMMEDIATE') { firstWaitAt = Date.now(); say(`firstwait ${firstWaitAt}`); writeFileSync(join(spec.dir, 'firstwait'), String(firstWaitAt)); }
    if (spec.when !== 'after' && matches(sql)) take(sql);
    const result = exec.call(this, sql, ...rest);
    if (spec.when === 'after' && matches(sql)) take(sql);
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (spec.when !== 'after' && matches(sql)) take(sql);
    return prepare.call(this, sql, ...rest);
  };
  // a named log line (the step's own failure line) is timed, and may tell the holder to let go so the hold spans only that step
  for (const level of ['warn', 'error']) {
    const original = console[level];
    console[level] = (...args) => {
      const text = args.map(a => (a instanceof Error ? a.message : String(a))).join(' ');
      if (spec.mark && text.includes(spec.mark)) {
        say(`mark ${Date.now()}`);
        if (spec.releaseOnMark && fired && !released) { released = true; writeFileSync(join(spec.dir, 'let'), ''); say(waitFile('gone', 10_000) ? `let ${Date.now()}` : 'no-let'); }
      }
      return original.apply(console, args);
    };
  }
}
