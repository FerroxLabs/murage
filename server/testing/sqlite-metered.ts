// SPDX-License-Identifier: AGPL-3.0-or-later
// Test tree only (MAIN-RULING :15169): production opens only through openSqlite (sqlite-open.ts), which no longer exports a constructor.
// Tests that construct their own connections get the native class with the IO meter bootstrapped at EVERY construction (as the old
// sqlite-open.ts DatabaseSync did), no busy wait: a test that points MURAGE_ENGINE_EXCLUSION_PATH at its own meter in beforeAll gets it.
// A construct trap, not a subclass: DatabaseSync.prototype is the native prototype every production handle inherits from, so a spy on it
// still reaches the server's own connections.
import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";
import { ensureIoMeter } from "../io-meter.ts";
export const DatabaseSync: typeof NativeDatabaseSync = new Proxy(NativeDatabaseSync, {
 construct(target, args, newTarget) { ensureIoMeter(); return Reflect.construct(target, args, newTarget); },
});
export type DatabaseSync = NativeDatabaseSync;
