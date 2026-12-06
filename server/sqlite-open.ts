// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";
import { ensureIoMeter } from "./io-meter.ts";
import { defaultBusyMs } from "./db-busy.ts";
export * from "node:sqlite";
/** Bootstrap precedes the very first disk open, including constructor writes. */
export class DatabaseSync extends NativeDatabaseSync {
 constructor(...args:ConstructorParameters<typeof NativeDatabaseSync>){ensureIoMeter();super(...args);}
}
/** The busy wait a connection opens with unless its caller names its own: the main store's DEFAULT_BUSY_MS (db-busy.ts; equal, checked by
 * sqlite-open-contract.test.ts). Without one, another writer's lock (the previous process still closing after an update relaunch, a backup
 * child) fails the first statement at once with "database is locked". */
export const OPEN_BUSY_MS = 1000;
/** The one shared opener. Every raw connection in server/ goes through it, sets its own busy wait, or carries an allowlist line with a reason
 * (sqlite-open-contract.test.ts). During the start: the time left of its one boot budget, never under 1 s (db-busy.ts defaultBusyMs,
 * DESIGN-BOOTWAIT-1025 rev2a P1). */
export function openSqlite(path:ConstructorParameters<typeof NativeDatabaseSync>[0],options:ConstructorParameters<typeof NativeDatabaseSync>[1]={}):NativeDatabaseSync{return new DatabaseSync(path,{timeout:defaultBusyMs(),...options});}
