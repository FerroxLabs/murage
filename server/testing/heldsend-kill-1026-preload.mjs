// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-heldsend (owner: q1026-heldsend; consumer: src/components/ComposerHeldSendAgain-1026.dom.test.ts). Loaded with --import into the
// REAL server so a kill -9 lands at an exact point between a Send again's replacement write and its submission to the engine. It changes no
// result: it only stops the process where it stands. Counting starts at the first statement inserting a send_actions row (the press's own
// transaction); from there every COMMIT whose transaction wrote owner_sends, send_attempts or send_actions is numbered from 0 (0 = the
// press's own commit). Each is reported on stdout as `HELDSEND-COMMIT <n> prompts=<p> <tables>`, p being the session/prompt lines the
// fake engine has logged so far (HELDSEND_RPC_LOG): the press's line has not reached the engine while p is the count before the press.
//   HELDSEND_KILL_AT=after:<n>  COMMIT n is durable, then the process dies before any later statement (`HELDSEND-KILL-POINT after:<n> prompts=<p>`)
//   HELDSEND_KILL_AT=after-steer-requeue  The unanswered steer's requeue is durable, then the process dies before drain.
// With HELDSEND_KILL_AT unset nothing is killed (the commits are only reported).
import { existsSync, readFileSync, writeSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";

const at = /^after:(\d+)$/.exec(process.env.HELDSEND_KILL_AT ?? "");
const afterSteerRequeue = process.env.HELDSEND_KILL_AT === "after-steer-requeue";
const rpcLog = process.env.HELDSEND_RPC_LOG;
const WRITE = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?"?(\w+)/i;
const COUNTED = ["owner_sends", "send_attempts", "send_actions"];
const dbOf = new WeakMap(), written = new Map();
let armed = false, commits = 0;
const prompts = () => (rpcLog && existsSync(rpcLog) ? readFileSync(rpcLog, "utf8").split("\n").filter((line) => line.includes('"session/prompt"')).length : 0);

if (isMainThread) {
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (...args) {
  const statement = Reflect.apply(prepare, this, args);
  dbOf.set(statement, this);
  return statement;
};
for (const method of ["run", "all", "get", "iterate"]) {
  const original = StatementSync.prototype[method];
  StatementSync.prototype[method] = function (...args) {
    const table = WRITE.exec(String(this.sourceSQL))?.[1]?.toLowerCase();
    const db = dbOf.get(this);
    if (table && db) {
      if (!armed && table === "send_actions" && /^\s*INSERT/i.test(String(this.sourceSQL))) armed = true;
      if (armed) { if (!written.has(db)) written.set(db, new Set()); written.get(db).add(table); }
    }
    const result = Reflect.apply(original, this, args);
    if (afterSteerRequeue && method === "run" && Number(result.changes) === 1
      && /^UPDATE owner_sends SET status='queued', dispatched=0, existing_message_id=.*WHERE seq=\? AND status='delivered'$/i.test(this.sourceSQL)) {
      writeSync(1, `HELDSEND-KILL-POINT after-steer-requeue prompts=${prompts()}\n`);
      process.kill(process.pid, "SIGKILL");
    }
    return result;
  };
}
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  const text = String(sql);
  if (/^\s*ROLLBACK\s*;?\s*$/i.test(text)) written.delete(this);
  const commit = /^\s*(COMMIT|END)\b/i.test(text);
  const result = Reflect.apply(exec, this, [sql]);
  if (commit) {
    const tables = written.get(this);
    written.delete(this);
    if (armed && tables && COUNTED.some((name) => tables.has(name))) {
      const p = prompts();
      writeSync(1, `HELDSEND-COMMIT ${commits} prompts=${p} ${[...tables].sort().join(",")}\n`);
      if (at && Number(at[1]) === commits) { writeSync(1, `HELDSEND-KILL-POINT after:${commits} prompts=${p}\n`); process.kill(process.pid, "SIGKILL"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000); }
      commits++;
    }
  }
  return result;
};
}
