// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests only. A helper program's own code run inside the test process ends with a stand-in for process.exit, so the database files
// it holds stay open; the real program's exit gives them back. Windows does not remove a file somebody holds open.
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { DatabaseSync } from "node:sqlite";

/** Every connection made from now on, closed by the function this returns (the stand-in for the program's exit). */
export function holdDatabasesUntilExit(): () => void {
  const sqlite = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: typeof DatabaseSync };
  const native = sqlite.DatabaseSync, made = new Set<DatabaseSync>();
  sqlite.DatabaseSync = new Proxy(native, { construct(target, args, newTarget) { const db = Reflect.construct(target, args, newTarget) as DatabaseSync; made.add(db); return db; } });
  syncBuiltinESMExports();
  return () => {
    sqlite.DatabaseSync = native;
    syncBuiltinESMExports();
    for (const db of made) if (db.isOpen) try { db.close(); } catch { /* closed meanwhile */ }
  };
}
