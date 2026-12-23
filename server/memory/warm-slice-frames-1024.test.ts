// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-warmmem M3: every marker slice of the revoke drain writes the same WAL frames as the 1.0.23 drain did. The v15 draft's indexes
// memory_deny_pending_written and memory_revoke_jobs_live_started (no query names either) each added one leaf frame to every slice, which
// put the idle drain's first minute (flip + paced drain) over the io watchdog's 1 MiB budget (io-budget-revoke-pace.test.ts M3).
// The witness drains a real storm file through the production bounded drain (drainRevokeMarkerBounded) and counts the WAL frames it wrote.
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { drainRevokeMarkerBounded, stopMemoryRevocation } from "../memory/memory-revocation.ts";
import { resetRevokeWriteBudget, revokeWriteMeter, setRevokeBudgetClock } from "./revoke-budget.ts";
import { downgradeMemorySchema, migrateMemorySchema, validateMemorySchema } from "./schema.ts";
import { MESSAGES_SQL } from "./testing/writetime-fixture.ts";
import { flipAll, storm } from "./testing/revoke-storm-fixture.ts";

const MINUTE = 60_000;

afterEach(() => { setRevokeBudgetClock(); resetRevokeWriteBudget(); stopMemoryRevocation(); });

describe("q1024-warmmem M3: the v15 marker slice adds no WAL frame over the 1.0.23 slice", () => {
  it("a 150-receipt storm drained slice by slice measures at most MEASURED_CEILING bytes, and the two unqueried v15 indexes are not made", () => {
    const fx = storm(150);
    try {
      let now = 1_000_000;
      setRevokeBudgetClock(() => now); resetRevokeWriteBudget();
      fx.db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0");
      flipAll(fx);
      let slices = 0, pending = true;
      while (pending && slices < 400) {
        pending = drainRevokeMarkerBounded(fx.db, { rows: 150, ms: 1_000_000 }); slices++; now += MINUTE + 1;
      }
      const measured = Number(revokeWriteMeter.paceMeasured); // the bytes the drain's own commits measured (log frames + their copy), summed over the slices
      console.log(`WARMSLICE slices=${slices} pending=${pending} measured=${measured}`);
      expect(pending).toBe(false); // M3-DONE
      expect(measured).toBeGreaterThan(100_000); // M3-FLOOR: a drain that measured nothing is not a pass
      expect(measured).toBeLessThanOrEqual(MEASURED_CEILING); // M3-FRAMES
      // DESIGN-REVOKE-SIMPLE-1026 RECEIPTS R-2: the drain writes each flipped receipt's own rows and no walk (dev/1024's walk drain: 1.70e6)
      expect(measured).toBeLessThan(SIMPLE_CEILING); // M3-SIMPLE
      const names = (fx.db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_pending_written','memory_revoke_jobs_live_started')").all() as Array<{ name: string }>).length;
      expect(names).toBe(0); // M3-INDEXES
    } finally { fx.close(); }
  });
});
const OLD_INDEXES = [
  "CREATE INDEX IF NOT EXISTS memory_deny_pending_written ON memory_deny_pending(thread_id,written_lsn)",
  "CREATE INDEX IF NOT EXISTS memory_revoke_jobs_live_started ON memory_revoke_jobs(started_lsn) WHERE state NOT IN ('done','undone')",
];
const SIMPLE_CEILING = 1_000_000; // the SIMPLE drain of this storm measures 0.55e6 (fix/1026-fpfixC, q1026-portmem 1cc736932d2)
const MEASURED_CEILING = 1_760_000; // dev/1024 (no v15 index on the slice path) measures 1.70e6 here; each of the two dropped indexes adds about 0.107e6

describe("q1024-warmmem M3: a v15 file the earlier draft made (both dropped indexes present) still opens, and the open drops them", () => {
  it("migrateMemorySchema accepts the file, validates it, and leaves neither index; the down step also takes it", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(MESSAGES_SQL);
      migrateMemorySchema(db, "active");
      for (const sql of OLD_INDEXES) db.exec(sql);
      expect(() => migrateMemorySchema(db, "active")).not.toThrow(); // M3-OLD-OPEN: the real open path of an existing v15 file
      expect(() => validateMemorySchema(db)).not.toThrow(); // M3-OLD-VALID
      const left = (db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_pending_written','memory_revoke_jobs_live_started')").all() as Array<{ name: string }>).length;
      expect(left).toBe(0); // M3-OLD-DROPPED
      for (const sql of OLD_INDEXES) db.exec(sql);
      expect(downgradeMemorySchema(db, 14).status).toBe("downgraded"); // M3-OLD-DOWN: the down step on a draft file
      const afterDown = (db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_pending_written','memory_revoke_jobs_live_started')").all() as Array<{ name: string }>).length;
      expect(afterDown).toBe(0); // M3-OLD-DOWN-GONE: the down step leaves neither draft index
    } finally { db.close(); }
  });
});
