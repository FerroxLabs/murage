// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync } from "node:fs";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import * as oneindex from "./oneindex.ts";
import { ensureScope, memoryAccess, reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { RECENT_VIEW_SLICE, RECENT_VISIT_ROWS } from "./recent.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, recallHydrationLimitMs, searchMemory } from "./search.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
const roster: MemoryRoster = { memoryRosterRevision: 1, bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
beforeEach(async () => {
  closeMemoryIndexReader(); closeDatabase(); await stopWalMaintenance();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("active"); clearMemorySearchCache();
});
afterEach(async () => { closeMemoryIndexReader(); closeDatabase(); await stopWalMaintenance(); });
it.each([
  [80, 500], [800, 500],
  [80, 0], [800, 0],
])("recent fallback across %i granted scopes at %i ms per page reports incomplete coverage", async (scopes, pageCostMs) => {
  const db = database(); db.exec("BEGIN");
  for (let n = 0; n < scopes; n++) {
    const scope = ensureScope("bot", "extra-" + n);
    db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'bot','a',0,'granted','{}')").run("grant-" + n, scope);
  }
  // MAIN RULING INT-CONFLICT-DEFAULT 2a6ffba1cde2 c87407505e: the admitted reference page replaces
  // the legacy per-scope query; keep every deadline and partial-result assertion.
  const scope = ensureScope("bot", "a");
  const insert = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'continuity-brief','fixture','owner-statement','active',0,1,NULL,NULL,1)");
  for (let n = 0; n < 2048; n++) insert.run(`fixture-${n}`, scope);
  db.exec("COMMIT");

  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  const access = memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  expect(access.scopeIds.length).toBeGreaterThanOrEqual(scopes);
  const pages = vi.spyOn(oneindex, "recentScopePage");
  const start = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => start + pages.mock.calls.length * pageCostMs);
  try {
    const answer = await searchMemory("harbour lantern", access, { search: async () => ({ hits: [], vectorRows: 0, coverageComplete: true }) },
      { allowance: LineageAllowance.tool(1_000_000_000), lexical: null });
    const executed = pages.mock.calls.length;
    const visitCapPages = Math.ceil(RECENT_VISIT_ROWS / RECENT_VIEW_SLICE);
    expect(executed).toBeGreaterThan(0);
    if (pageCostMs) {
      expect(executed).toBeGreaterThanOrEqual(Math.floor(recallHydrationLimitMs("turn") / pageCostMs));
      expect(executed).toBeLessThanOrEqual(Math.ceil(recallHydrationLimitMs("turn") / pageCostMs) + 1);
      expect(executed).toBeLessThan(visitCapPages);
    } else {
      expect(executed).toBe(visitCapPages);
    }
    expect(answer.hits).toEqual([]);
    expect(answer.partial).toBe(true);
    expect(answer.coverageComplete).toBe(false);
  } finally { clock.mockRestore(); pages.mockRestore(); }
});
