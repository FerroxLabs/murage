// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests only. A helper program's own code run inside the test process ends with a stand-in for process.exit, so the database files
// it holds stay open; the real program's exit gives them back. Windows does not remove a file somebody holds open.
import { DatabaseSync } from "node:sqlite";

/** Every connection used from now on, closed by the function this returns (the stand-in for the program's exit). It is seen at its first
 *  statement, so it does not matter when the code that opens it was loaded. */
export function holdDatabasesUntilExit(): () => void {
  const held = new Set<DatabaseSync>(), { prepare, exec } = DatabaseSync.prototype;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, ...args: Parameters<typeof prepare>) { held.add(this); return prepare.apply(this, args); };
  DatabaseSync.prototype.exec = function (this: DatabaseSync, ...args: Parameters<typeof exec>) { held.add(this); return exec.apply(this, args); };
  return () => {
    Object.assign(DatabaseSync.prototype, { prepare, exec });
    for (const db of held) if (db.isOpen) try { db.close(); } catch { /* closed meanwhile */ }
  };
}
