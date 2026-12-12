// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate guard LEGACY-FROZEN: the frozen 1.0.24 "live record" text (memcore/legacy-v14.ts) is the legacy layer's own
// CURRENT_MEMORY AND REACHABLE_RECORD while that layer still exists. When the cutover deletes server/memory this row goes with it; the
// frozen text stays. Owner = lane q1025-memraw-migrate.
import { expect, it } from "vitest";
import { CURRENT_MEMORY, REACHABLE_RECORD } from "../memory/eligibility.ts";
import { LEGACY_V14_LIVE_SQL } from "./legacy-v14.ts";

it("LEGACY-FROZEN the frozen 1.0.24 live-record predicate is the legacy layer's own", () => {
  expect(LEGACY_V14_LIVE_SQL).toBe(`${CURRENT_MEMORY} AND ${REACHABLE_RECORD}`);
});

it("PURGE-SECURE-RESTORE the purge runs with secure_delete ON and gives the connection back its own setting (the shared one runs FAST)", async () => {
  const { DatabaseSync } = await import("../testing/sqlite-metered.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { purgeLegacyV14 } = await import("./legacy-v14.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-v14-secure-"));
  try {
    const legacy = new DatabaseSync(join(dir, "messages.db")), core = new DatabaseSync(join(dir, "core.sqlite"));
    legacy.exec("CREATE TABLE memory_meta(id INTEGER PRIMARY KEY); CREATE TABLE memory_records(id TEXT, version INTEGER, text TEXT, PRIMARY KEY(id,version)); INSERT INTO memory_records VALUES('r',1,'The fixture keeps jade spindles.'); PRAGMA secure_delete=FAST");
    const during: number[] = [];
    legacy.function("seen_secure", () => { during.push(Number(legacy.prepare("PRAGMA secure_delete").get()?.secure_delete)); return 1; });
    legacy.exec("CREATE TRIGGER seen AFTER DELETE ON memory_records BEGIN SELECT seen_secure(); END");
    const result = purgeLegacyV14(core, legacy, dir);
    expect({ purged: result.purged, during, after: Number(legacy.prepare("PRAGMA secure_delete").get()?.secure_delete) }).toEqual({ purged: 1, during: [1], after: 2 });
    legacy.close(); core.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
