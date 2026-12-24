// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this reader = cl-restoreforget1 (MC63, rv-memgate1o item 4); its callers = restore.ts (the restore's ledger merge, the Undo's
// carry back) and legacy-forget-keys.ts (the pass before the merge).
// Reading a stopped installation's memory deletion ledger (memory_tombstones and its companions) before a restore or an Undo moves a folder.
// Only a file that is really damaged may be passed over as unreadable: then nothing can be read from it however often it is tried, and the
// restore is the owner's way out (audit A-2). Anything else (busy, locked, an I/O error, a file that could not be opened, SQLite's "not an
// error", EBUSY/EPERM from antivirus or a sync app) is a moment, not a verdict: the read is tried again a few times over about 1.5 s and,
// if it still fails, the operation is refused, because going on would install a folder without the Forgets the live one holds.
import { InstallationSnapshotError } from "../installation-snapshot-error.ts";

/** SQLite primary result codes that mean the file itself is damaged: SQLITE_CORRUPT (11), SQLITE_NOTADB (26). */
const DAMAGED_SQLITE = new Set([11, 26]);
/** The memory schema check's own verdicts on a file it can read (schema.ts validateMemorySchema): reading it again gives the same answer. */
const UNREADABLE_LAYOUT = /^(MEMORY_SCHEMA_UNSUPPORTED|MEMORY_SHAPE_MARK_MISSING|INVALID_MEMORY_[A-Z_]+)$/;

export const LEDGER_DAMAGED = Symbol("ledger-damaged");
export const LEDGER_LAYOUT_UNREADABLE = Symbol("ledger-layout-unreadable");

/** The waits between tries (ms): four tries in all over 1.5 s. Mutable for a test only. */
export const LEDGER_READ = { waitsMs: [250, 500, 750] };

/** A memory schema newer than this build reads (schema.ts memorySchemaNewerError): a verdict too, but not damage. MC63 (rv-restoreforget1
 * note 1): it was read again for 1.5 s and refused with the antivirus sentence, which named the wrong cause. It is refused at once, as
 * MEMORY_SCHEMA_NEWER (path messages.db), whose sentence says a newer Murage wrote the file and to update Murage first. */
export function ledgerNewer(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "MEMORY_SCHEMA_NEWER");
}

export function ledgerDamaged(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { errcode, code } = error as { errcode?: unknown; code?: unknown };
  return code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && DAMAGED_SQLITE.has(errcode & 0xff);
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** `read` (open, check and read on its own connection, closed before it returns), tried again while it fails for a passing reason.
 * A physical failure and a rejected layout get separate verdicts. Persistent read errors throw the supplied refusal code.
 * MEMORY_SCHEMA_NEWER (path messages.db), without trying again, when a newer Murage wrote it. */
export function readLedger<T>(read: () => T, code: "RESTORE_PREPARATION_FAILED" | "RESTORE_ROLLBACK_FAILED"): T | typeof LEDGER_DAMAGED | typeof LEDGER_LAYOUT_UNREADABLE {
  for (let attempt = 0; ; attempt++) {
    try { return read(); }
    catch (error) {
      if (ledgerDamaged(error)) return LEDGER_DAMAGED;
      if (error instanceof Error && !("code" in error) && UNREADABLE_LAYOUT.test(error.message)) return LEDGER_LAYOUT_UNREADABLE;
      if (ledgerNewer(error)) throw new InstallationSnapshotError("MEMORY_SCHEMA_NEWER", { path: "messages.db", cause: error });
      const wait = LEDGER_READ.waitsMs[attempt];
      if (wait === undefined) {
        console.error(`[memory] the memory deletion ledger could not be read after ${attempt + 1} tries (${error instanceof Error ? error.message : String(error)}); nothing was changed. Close anything else using Murage's data folder, then try again`);
        throw new InstallationSnapshotError(code, { path: "messages.db", cause: error });
      }
      pause(wait);
    }
  }
}
