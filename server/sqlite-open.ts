// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING :15169 (q1025-dbgate): this is the ONE server file that loads node:sqlite as a value. Every other file imports only its types
// (`import type`), opens through openSqlite, and evaluated worker sources open through WORKER_OPEN_SQLITE (sqlite-open-contract.test.ts).
import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";
import { win32 } from "node:path";
import { ensureIoMeter } from "./io-meter.ts";
export type * from "node:sqlite";
/** No constructor leaves this file: backup writes a fresh copy, StatementSync cannot be constructed, constants are numbers. */
export { backup, constants, StatementSync } from "node:sqlite";
/** Bootstrap precedes the very first disk open, including constructor writes. */
class MeteredDatabaseSync extends NativeDatabaseSync {
 constructor(...args:ConstructorParameters<typeof NativeDatabaseSync>){ensureIoMeter();super(...args);}
}
/** The busy wait a connection opens with unless its caller names its own: the main store's DEFAULT_BUSY_MS (db-busy.ts; equal, checked by
 * sqlite-open-contract.test.ts). Without one, another writer's lock (the previous process still closing after an update relaunch, a backup
 * child) fails the first statement at once with "database is locked". */
export const OPEN_BUSY_MS = 1000;
/** The one shared opener: the busy wait is set before the handle is returned. A caller that names its own timeout (0 = answer busy at once
 * on purpose) keeps it. */
export function openSqlite(path:ConstructorParameters<typeof NativeDatabaseSync>[0],options:ConstructorParameters<typeof NativeDatabaseSync>[1]={}):NativeDatabaseSync{return new MeteredDatabaseSync(typeof path==="string"?sqliteFilePath(path):path,{timeout:OPEN_BUSY_MS,...options});}
/** SH08: Windows MAX_PATH (259 characters) still binds SQLite's own file calls, which hand CreateFileW the plain path; node's do not.
 * An encrypted backup's private stage sits about 165 characters below the folder that holds the data folder, so past a parent of about
 * 94 characters the copy's journal could not be created and every encrypted backup stopped DATABASE_SNAPSHOT_FAILED. A drive path whose
 * longest side file (the 12-character super-journal suffix) would pass the limit goes to SQLite in its verbatim \\?\ form, which has no
 * such limit; every shorter path, every other form and every path off Windows is passed unchanged. Used for each file SQLite opens: the
 * connection (openSqlite), each VACUUM INTO or ATTACH target and each backup() target. */
export function sqliteFilePath(path:string,platform:string=process.platform):string{
 if(platform!=="win32"||path.length+12<=259||!/^[A-Za-z]:[\\/]/.test(path))return path;
 return `\\\\?\\${win32.resolve(path)}`;
}
/** openSqlite for an evaluated (CommonJS) worker source, which cannot import this file: splice it in and call openSqlite(file, options).
 * A function declaration (hoisted), so a worker whose text a structure test reads as one literal splices it at the end. */
export const WORKER_OPEN_SQLITE = `function openSqlite(file, options) { return new (require("node:sqlite").DatabaseSync)(file, { timeout: ${OPEN_BUSY_MS}, ...options }); }`;
