// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank (owner: q1025-forgetblank; consumer: server/memory/forgetblank-1025.test.ts, through server/testing/forgetblank-1025-child.ts).
// Loaded with --import into the child so a kill -9 lands right after a chosen COMMIT of an owner source Forget and its job. It changes no
// result: it only stops the process where it stands. Counting starts when the child sets globalThis.__forgetblankArmed (just before the
// Forget); every COMMIT after that is numbered from 0 (0 = the Forget's own commit).
//   FORGETBLANK_AT=after:<n>  COMMIT n is durable, then the process dies before any later statement
// With FORGETBLANK_AT unset nothing is killed and the count is reported on stdout at exit (`FORGETBLANK-COMMITS <n>`).
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const at = /^after:(\d+)$/.exec(process.env.FORGETBLANK_AT ?? "");
const exec = DatabaseSync.prototype.exec;
let commits = 0;
DatabaseSync.prototype.exec = function (sql) {
  const commit = globalThis.__forgetblankArmed === true && /^\s*COMMIT\b/i.test(String(sql));
  const result = Reflect.apply(exec, this, [sql]);
  if (commit) {
    if (at && commits === Number(at[1])) { writeSync(1, `FORGETBLANK-POINT after:${commits}\n`); process.kill(process.pid, "SIGKILL"); }
    commits++;
  }
  return result;
};
process.on("exit", () => { if (globalThis.__forgetblankArmed === true) writeSync(1, `FORGETBLANK-COMMITS ${commits}\n`); });
