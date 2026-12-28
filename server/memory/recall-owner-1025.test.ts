// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-recall-owner (BUILD-PLAN-1025 S2). Owners: these witnesses and the hydration fix = q1025-recall-owner; the date rule (relevance.ts) =
// q1024-memtrain, carried here by the q1024-s-memrows merge; the authority epoch (row 7) = QUESTION to MAIN (recall-view.ts is S1's to delete).
// W-HYD enters through the turn's recall (buildMemoryBundle, what index.ts calls for an owner turn, with the owner-turn flag index.ts sets).
// W-DATE enters through memoryAgentRoute("/api/internal/memory/search"), the bot's memory_search, over the helper's own query function
// (worker-query.ts answerQuery) on a real index. Base for both: dev/1025 75b53f31c7.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { fixtureMemoryAccess } from "../testing/recall-access-fixture.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { MemoryEligibility } from "./eligibility.ts";
import { MemoryIndex, type IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryAgentRoute } from "./routes.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { openTestIndex, put } from "./testing/open-index.ts";
import { accessFor, captureAndPublish, freshDataDir, indexPendingRecords } from "./testing/recall-fixture.ts";
import { answerQuery } from "./worker-query.ts";
import { queryClockMs, type MemorySearchInput } from "./worker-protocol.ts";

afterEach(() => { index?.close(); index = undefined; closeMemoryIndexReader(); });

/** Holds this thread for `ms` (another turn, view upkeep, a collection): what Sean's loaded Mac does to a recall in flight. */
const holdThread = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until) { /* held */ } };

// SIMPLIFY-AUDIT row 6 / SEAN-LOG-GUARDS: "cause=MEMORY_RECALL_HYDRATION_LIMIT outcome=empty hits=0 ms=996 index=ready". The hit was found;
// the wall-clock hydration cut threw it away because the thread was busy, not because recall did much work.
const FACT = "The spare house key is under the blue flowerpot by the back door.";
it("W-HYD the owner's own turn keeps a found hit when the thread was held 2.8 s before hydration", async () => {
  freshDataDir("active"); clearMemorySearchCache();
  captureAndPublish(FACT);
  captureAndPublish("The quarterly launch review is on Friday at ten.");
  await indexPendingRecords();
  const row = database().prepare("SELECT id,version FROM memory_records WHERE text LIKE '%blue flowerpot%'").get()!;
  // The helper has its answer at once; the thread is held while it hands it back, so hydration starts 2.8 s after the search did.
  const busyHelper: MemorySearchBridge = { search: async () => {
    const sentAtMs = queryClockMs();
    holdThread(2800);
    return { sentAtMs, hits: [{ id: String(row.id), version: Number(row.version), score: 0.9, similarity: 0.9 }], vectorRows: 1, coverageComplete: true };
  } };
  const bundle = await buildMemoryBundle("where is the spare house key", accessFor().access, busyHelper, { allowance: recallBudget(), ownerTurn: true });
  expect(bundle.evidence.map(record => record.text), "the hit the search found is in the owner's turn frame").toContain(FACT);
}, 60_000);

// MEMBENCH-1025: a yyyy/mm/dd date in the question was read as a path ("/05/23") every hit had to contain, so the answer was empty.
const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
let index: MemoryIndex | undefined;
function routeAccess(): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return fixtureMemoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
const helper = (): MemorySearchBridge => ({ search: async (input: MemorySearchInput) => {
  const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
  try { return answerQuery(index!, eligibility, input, null, "model").result; } finally { eligibility.close(); }
} });
async function saved(id: string, text: string) {
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, ensureScope("bot", "a"), text);
  db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
  if (!index) { for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true }); index = await openTestIndex(INDEX_PATH()); index.prepareModel("model"); }
  const entry: IndexedMemory = { id, version: 1, scopeId: ensureScope("bot", "a"), text, deleted: false };
  await put(index, [entry]);
}
function freshRouteStore() {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
}
for (const ownerTurn of [false, true]) {
  it(`W-DATE memory_search "what did I do on 2023/05/23" answers the dated record (ownerTurn=${ownerTurn})`, async () => {
    freshRouteStore();
    await saved("shed", "On 2023/05/23 I repainted the garden shed green.");
    await saved("other", "The quarterly launch review is on Friday at ten.");
    const answer = await memoryAgentRoute("/api/internal/memory/search", { query: "what did I do on 2023/05/23" }, routeAccess(), helper(), undefined, null, { ownerTurn }) as { hits: Array<{ id: string }> };
    expect(answer.hits.map(hit => hit.id), "the dated record is answered").toContain("shed");
  }, 60_000);
}
