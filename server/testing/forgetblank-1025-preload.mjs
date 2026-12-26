// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank (owner: q1025-forgetblank; consumer: server/memory/forgetblank-1025.test.ts). Loaded with --import (NODE_OPTIONS) into the
// real server (node server/index.ts) so a kill -9 lands right after a chosen COMMIT of an owner source Forget and its job. It changes no
// result: it only stops the process where it stands. Counting starts at the first tombstone after the server received POST /api/memory/action (r9, MAIN :17330 (1):
// the Forget is the Memory screen's request, not a direct handler call), or DELETE /api/bots/<bot>/tasks/<thread> (r20: the owner's delete of a
// conversation, the chat list's request, counted from the request); every COMMIT after that is numbered from 0.
//   FORGETBLANK_AT=after:<n>  COMMIT n is durable, then the process dies before any later statement
//   FORGETBLANK_OLDER=<row>   a queued job (one memory_scope_bindings row, JSON) put into the Forget's own transaction ahead of the Forget's
//                             job: older by rowid, and no start of the server can have run it before the kill, however slow the box
// With FORGETBLANK_AT unset nothing is killed and the count is reported on stdout at exit (`FORGETBLANK-COMMITS <n>`).
import { writeSync } from "node:fs";
import { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";

const at = /^after:(\d+)$/.exec(process.env.FORGETBLANK_AT ?? "");
const exec = DatabaseSync.prototype.exec;
let commits = 0;
// A Forget is counted from its own transaction (its first tombstone): the forget stamp commits just before it (forget-stamp.ts newForgetStamp).
let forgetAsked = false;
const older = process.env.FORGETBLANK_OLDER ? JSON.parse(process.env.FORGETBLANK_OLDER) : null;
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...rest) {
  if (forgetAsked && /^\s*INSERT\s+(OR\s+\w+\s+)?INTO\s+memory_tombstones\b/i.test(String(sql))) {
    if (older && globalThis.__forgetblankArmed !== true) {
      if (!this.isTransaction) throw new Error("FORGETBLANK_OLDER: the Forget's first tombstone is not in its transaction");
      Reflect.apply(prepare, this, [`INSERT INTO memory_scope_bindings VALUES(${older.map(() => "?").join(",")})`]).run(...older);
    }
    globalThis.__forgetblankArmed = true;
  }
  return Reflect.apply(prepare, this, [sql, ...rest]);
};
const emit = Server.prototype.emit;
Server.prototype.emit = function (event, request, ...rest) {
  if (event === "request" && request?.method === "POST" && request.url === "/api/memory/action") forgetAsked = true;
  if (event === "request" && request?.method === "DELETE" && /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+(\?|$)/.test(request.url ?? "")) globalThis.__forgetblankArmed = true;
  return Reflect.apply(emit, this, [event, request, ...rest]);
};
DatabaseSync.prototype.exec = function (sql) {
  const commit = globalThis.__forgetblankArmed === true && /^\s*COMMIT\b/i.test(String(sql));
  const result = Reflect.apply(exec, this, [sql]);
  if (commit) {
    if (at && commits === Number(at[1])) { writeSync(1, `FORGETBLANK-POINT after:${commits}\n`); process.kill(process.pid, "SIGKILL"); }
    commits++;
    // Windows has no catchable stop signal: the server ends there without its exit event, so the count is told as it grows (the last one stands)
    if (process.platform === "win32") writeSync(1, `FORGETBLANK-COMMITS ${commits}\n`);
  }
  return result;
};
process.on("exit", () => { if (globalThis.__forgetblankArmed === true) writeSync(1, `FORGETBLANK-COMMITS ${commits}\n`); });
