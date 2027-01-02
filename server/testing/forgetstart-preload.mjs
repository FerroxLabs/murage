// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded with --import into a real server (server/memory/forgetstart-api.test.ts): it stops the process inside an owner Forget and changes no result.
//   FORGETSTART_AT=saved     dies right after the Forget's own commit (the first COMMIT after a row was put into memory_tombstones)
//   FORGETSTART_AT=notebook  dies right after the first notebook of that Forget is replaced
import fs, { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";

const at = process.env.FORGETSTART_AT;
let notebooks = 0;
let core = false, forgetting = false, saved = false, busy = at === "busy";
const die = point => { writeSync(1, `FORGETSTART-STOPPED ${point}\n`); process.kill(process.pid, "SIGKILL"); };
if (at) {
  const { prepare, exec } = DatabaseSync.prototype, rename = fs.renameSync;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    if (at === "core" && /DELETE FROM notes WHERE record /i.test(sql)) core = true;
    if (busy && /UPDATE transcript_index_state SET skipped=0 WHERE name=/i.test(String(sql))) {
      busy = false;
      writeSync(1, "FORGETSTART-BUSY\n");
      throw Object.assign(new Error("database is locked"), { errcode: 5 });
    }
    if (/^\s*INSERT\s+(OR\s+\w+\s+)?INTO\s+memory_tombstones\b/i.test(String(sql))) forgetting = true;
    return Reflect.apply(prepare, this, [sql, ...rest]);
  };
  DatabaseSync.prototype.exec = function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (core && /^COMMIT/i.test(sql)) die("core");
    if (forgetting && /^\s*COMMIT\b/i.test(String(sql))) { if (at === "saved") die("saved"); saved = true; }
    return result;
  };
  fs.renameSync = function (from, to) {
    rename(from, to);
    if (at === "notebook" && saved && /[\\/]MEMORY\.md$/.test(String(to))) die("notebook");
    if (at === "yield" && saved && /[\\/]MEMORY\.md$/.test(String(to)) && ++notebooks === 1)
      setImmediate(() => writeSync(1, `FORGETSTART-YIELD ${notebooks}\n`));
  };
  syncBuiltinESMExports();
}
