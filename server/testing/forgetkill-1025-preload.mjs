// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetkill (owner: q1025-forgetkill; consumer: server/memory/forgetkill-1025.test.ts, through server/testing/forgetkill-1025-child.ts).
// Loaded with --import into the child so a kill -9 lands at a chosen COMMIT of an owner Forget and the work it leaves. It changes no result:
// it only stops the process where it stands. Counting starts at the Forget's first tombstone (see FORGETKILL_ARM; the child is armed the same way);
// every COMMIT on any connection after that is numbered from 0 (0 = the Forget's own commit).
//   FORGETKILL_AT=before:<n>  the process dies at COMMIT n, before it runs: nothing of that transaction is durable
//   FORGETKILL_AT=after:<n>   COMMIT n is durable, then the process dies before any later statement
// With FORGETKILL_AT unset nothing is killed and the count is reported on stdout at exit (`FORGETKILL-COMMITS <n>`).
// FORGETKILL_ARM=tombstone (the booted server, started with this file in NODE_OPTIONS; q1025-forgetblank r26): there is no child; the flag
// is set by the Forget itself, at its first statement writing memory_tombstones (forget.ts, inside its own transaction): COMMIT 0 is then
// the Forget's own commit, as in the child.
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const at = /^(before|after):(\d+)$/.exec(process.env.FORGETKILL_AT ?? "");
const exec = DatabaseSync.prototype.exec;
let commits = 0;
if (process.env.FORGETKILL_ARM === "tombstone") {
  // the field state on a busy machine, as the child sets it (forget-atomic-1021.test.ts `busy`): the Forget's inline job slice is spent
  // before its first step, so every step after its commit is the runner's (same module instance as the server's: same URL)
  const { INLINE_REVOCATION } = await import(new URL("../memory/memory-revocation.ts", import.meta.url).href);
  Object.assign(INLINE_REVOCATION, { rows: 0, ms: 0 });
}
if (process.env.FORGETKILL_ARM === "tombstone" || process.env.FORGETKILL_1025_CHILD) {
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (/^\s*INSERT\s+(OR\s+\w+\s+)?INTO\s+memory_tombstones\b/i.test(String(sql))) globalThis.__forgetkillArmed = true;
    return Reflect.apply(prepare, this, [sql, ...rest]);
  };
}
const die = (point) => { writeSync(1, `FORGETKILL-POINT ${point}\n`); process.kill(process.pid, "SIGKILL"); };
DatabaseSync.prototype.exec = function (sql) {
  const commit = globalThis.__forgetkillArmed === true && /^\s*COMMIT\b/i.test(String(sql));
  if (commit && at && at[1] === "before" && commits === Number(at[2])) die(`before:${commits}`);
  const result = Reflect.apply(exec, this, [sql]);
  if (commit) {
    if (at && at[1] === "after" && commits === Number(at[2])) die(`after:${commits}`);
    commits++;
  }
  return result;
};
process.on("exit", () => { if (globalThis.__forgetkillArmed === true) writeSync(1, `FORGETKILL-COMMITS ${commits}\n`); });
