// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 q1024-recallhydra (SEANLOGS-1024 row 9: most turn recalls came back EMPTY with cause=MEMORY_RECALL_HYDRATION_LIMIT, next to many
// event-loop stalls). Invariant: when the word index answered, the scan of records it has not indexed yet (an add-on, MAIN DESIGN RULING
// 2026-11-28) never spends the hydration time the word index's own hits need. On 7d1749151b that scan ran BEFORE any word hit was read:
// on a store larger than its newest-first window it walked to its deadline (the hydration limit less 100 ms), one page per turn of the
// event loop, so with the loop held by other work the word hits were reached past the limit and the turn's recall came back empty.
// Entered through the turn's recall (buildMemoryBundle with recallBudget(), what dispatch calls) over a real index file.
import { openTestIndex, put } from "./testing/open-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import type { IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { RECENT_VISIT_ROWS } from "./recent.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const QUERY = "quiet quay boats";
const TEXT = "quiet quay notes about the boats";
/** One hold of the event loop by other work (the owner's 1.0.23 log: 20 stalls of 10 s or more, 16 of 5-10 s; this is far below them). Not a divisor
 * of the scan's deadline (2,500 ms): on the base the scan's last page lands at 2,800 ms, past the 2,600 ms limit, whatever a page costs. */
const STALL_MS = 700;
const DOWN: MemorySearchBridge = { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) };
beforeEach(() => {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
});
afterEach(() => { closeMemoryIndexReader(); });

function accessOf(): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
const entry = (id: string, scopeId: string, text: string): IndexedMemory => ({ id, version: 1, scopeId, text, deleted: false });
function addRecord(id: string, scope: string, text: string, indexed: boolean) {
  database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, scope, text);
  const status = indexed ? "indexed" : "pending";
  database().prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,?,?,NULL)").run(id, status, status);
}
/** Every id the built bundle carries. */
function carriedIds(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) { value.forEach(item => carriedIds(item, into)); return into; }
  if (!value || typeof value !== "object") return into;
  const id = (value as { id?: unknown }).id;
  if (typeof id === "string") into.add(id);
  Object.values(value).forEach(item => carriedIds(item, into));
  return into;
}

// one row per reader of a turn's recall: the owner's own typed turn (bundle.ts ownerTurn, its own read allowance) and every other reader
it.each([{ ownerTurn: true }, { ownerTurn: false }])("a turn's recall answers the word index's hit when the scan of unindexed records cannot finish inside the hydration limit (event loop held between turns), ownerTurn=$ownerTurn", async ({ ownerTurn }) => {
  const scope = ensureScope("bot", "a");
  // the one record the question's words name, in the word index
  addRecord("kept", scope, TEXT, true);
  // a store larger than the newest-first window: every newer record is already indexed (the owner's real store is mostly indexed)
  const db = database();
  db.exec("BEGIN");
  for (let n = 0; n < RECENT_VISIT_ROWS + 64; n++) addRecord(`old-${String(n).padStart(5, "0")}`, scope, `unrelated filler line number ${n}`, true);
  db.exec("COMMIT");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  onTestFinished(() => index.close());
  index.prepareModel("model");
  await index.sealAndTruncate();
  await put(index, [entry("kept", scope, TEXT)]);
  // other work holds the event loop STALL_MS at every turn while the recall runs (the real stall holders: sqlite readers, other turns)
  let holding = true, holds = 0;
  const hold = () => { if (!holding) return; holds++; const until = performance.now() + STALL_MS; while (performance.now() < until) { /* held */ } setImmediate(hold); };
  setImmediate(hold);
  let built: Record<string, any>;
  try { built = await buildMemoryBundle(QUERY, accessOf(), DOWN, { allowance: recallBudget(), ownerTurn }) as Record<string, any>; }
  finally { holding = false; }
  // the hold really ran between the recall's turns (setup, not the behaviour)
  expect(holds).toBeGreaterThan(2);
  expect(carriedIds(built).has("kept")).toBe(true);
}, 60_000);

it("guard: with the loop free, the deferred scan still adds the record the word index has not taken yet (an add-on is never skipped)", async () => {
  const scope = ensureScope("bot", "a");
  addRecord("kept", scope, TEXT, true);
  const db = database();
  db.exec("BEGIN");
  for (let n = 0; n < RECENT_VISIT_ROWS + 64; n++) addRecord(`old-${String(n).padStart(5, "0")}`, scope, `unrelated filler line number ${n}`, true);
  db.exec("COMMIT");
  // saved after everything else and not indexed yet (its receipt is pending): only the unindexed scan can find it
  addRecord("tail", scope, TEXT, false);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  onTestFinished(() => index.close());
  index.prepareModel("model");
  await index.sealAndTruncate();
  await put(index, [entry("kept", scope, TEXT)]);
  const built = await buildMemoryBundle(QUERY, accessOf(), DOWN, { allowance: recallBudget() }) as Record<string, any>;
  const ids = carriedIds(built);
  expect([ids.has("kept"), ids.has("tail")]).toEqual([true, true]);
}, 60_000);
