// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memsearch-fable2, ASTRA f561c47742 High: the step-level release of search authorization (search.ts authorizeAll) is claimed for all five
// of its callers; W-RANK-LOOP (memsearch-rank-withheld-1024.test.ts) drives the ranked lists only. This file drives the other four, one row per
// caller, each with the largest population of records refused by their own write-time mark that one search can hand that caller.
// MEASURED (seat r5, base 132d9ce777 against the fix, median longest hold): those populations are capped per search (512 recent matches, 1,024
// names, 1,024 rows of scan allowance), so three callers alone never held the loop past the 50 ms bar of W-RANK-LOOP even before the fix
// (recent 24 ms, names 26 ms, pending 22 ms; 20, 14 and 11 ms with it). Their rows are GUARDS at that bar, not witnesses. The one case that
// separates is the names followed by the eligible walk (2,000 refused records in one run of steps: 42 ms before, 12 ms with the fix): that
// row is the WITNESS, at a 30 ms limit.
// Owners: this witness and the step release = q1024-memsearch-fable2; the eligible index = q1024-memsearch; rulings = MAIN.
// INVARIANT: no caller of authorizeAll holds the event loop across its steps: a run of steps that settles every candidate in the batched
// statements releases the loop once it has been held AUTHORIZE_STEP_MS, on the recent fallback, the helper's unvectored names, the eligible
// walk past them and the pending projections alike.
// Entered through searchMemory over a real index and a real issued MemoryAccess; the helper's reply is worker-query.ts answerQuery itself, or a
// helper that fails (the production trigger of the pending-projection read).
import { openTestIndex, put } from "./testing/open-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { MemoryEligibility } from "./eligibility.ts";
import { MemoryIndex, type IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, searchMemory, type MemorySearchBridge } from "./search.ts";
import { answerQuery } from "./worker-query.ts";
import type { MemorySearchInput } from "./worker-protocol.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import v8 from "node:v8";
import vm from "node:vm";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const WORDS = "harbour lantern", TEXT = "harbour lantern notes for the Friday review of the long quiet quay";
/** A query with no word of two letters: the newest-first window reads nothing for it, so the whole scan allowance is left for the walks. */
const WORDLESS = "a b";
const KEEP = ["keep-1", "keep-2", "keep-3", "keep-4", "keep-5"];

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
type Row = { id: string; text: string; status: "indexed" | "pending"; refused: boolean; vector?: number[] };
const refused = (count: number, status: Row["status"], text: string): Row[] =>
  Array.from({ length: count }, (_, n) => ({ id: `held-${String(n).padStart(4, "0")}`, text, status, refused: true }));
/** The store: owner statements, the refused ones carrying the explicit object row a revoke leaves; indexed rows are in the real word index,
 * with a vector only where the row names one. */
async function world(rows: Row[]): Promise<MemoryIndex> {
  const scope = ensureScope("bot", "a"), db = database();
  const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',1,0,NULL,NULL,0)");
  const receipt = db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,?,'indexed',NULL)");
  const mark = db.prepare("INSERT INTO memory_deny_object(kind,id,version,revoke_id) VALUES('record',?,0,1)");
  db.exec("BEGIN");
  for (const row of rows) { record.run(row.id, scope, row.text); receipt.run(row.id, row.status); if (row.refused) mark.run(row.id); }
  db.exec("COMMIT");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  const indexed: IndexedMemory[] = rows.filter(row => row.status === "indexed").map(row => ({ id: row.id, version: 1, scopeId: scope, text: row.text, deleted: false }));
  for (let at = 0; at < indexed.length;) {
    await index.tick();
    for (let steps = 0; index.segmentCount() > 48; steps++) {
      if (steps === 5000 || index.stopInfo()) throw new Error("fixture segment gate did not clear");
      const step = await index.maintenanceStep();
      if (step.drain) await index.sealAndTruncate();
    }
    const count = Math.min(16, 49 - index.segmentCount());
    await put(index, indexed.slice(at, at + count));
    at += count;
  }
  let vectored = 0;
  for (const row of rows) {
    if (!row.vector) continue;
    if (vectored++ % 32 === 0) await index.tick();
    await index.vector(indexed.find(entry => entry.id === row.id)!, "model", 0, row.vector);
  }
  return index;
}
/** The helper's real answer (answerQuery: eligibility, scan, lists) over the real index, as the worker gives it. */
function helper(index: MemoryIndex): MemorySearchBridge {
  return { search: async (input: MemorySearchInput) => {
    const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
    try { return answerQuery(index, eligibility, input, [1, 0], "model").result; } finally { eligibility.close(); }
  } };
}
/** The helper is down: the search answers from the word index and reads the reader's pending projections itself. */
const down: MemorySearchBridge = { search: async () => { throw new Error("MEMORY_WORKER_UNAVAILABLE"); } };

// The monitor of W-RANK-LOOP and msearch-r5.test.ts: per gap between two 1 ms ticks, the smaller of the wall time and this thread's own CPU
// time, so a busy host is not read as a hold while synchronous work counts in full.
function collectGarbage() { v8.setFlagsFromString("--expose-gc"); (vm.runInNewContext("gc") as () => void)(); }
const threadCpuMs = () => { const usage = process.threadCpuUsage(); return (usage.user + usage.system) / 1000; };
function loopHoldMonitor() {
  let longest = 0, wall = performance.now(), cpu = threadCpuMs();
  const sample = () => {
    const nowWall = performance.now(), nowCpu = threadCpuMs();
    longest = Math.max(longest, Math.min(nowWall - wall, nowCpu - cpu));
    wall = nowWall; cpu = nowCpu;
  };
  const ticker = setInterval(sample, 1);
  return { stop: () => { clearInterval(ticker); sample(); return longest; } };
}

type Site = { name: string; site: string; query: string; rows: () => Row[]; bridge: (index: MemoryIndex) => MemorySearchBridge; shape: Record<string, unknown>; limitMs: number };
const kept = (status: Row["status"], text: string, vector?: number[]): Row[] => KEEP.map(id => ({ id, text, status, refused: false, ...vector ? { vector } : {} }));
const SITES: Site[] = [
  // search.ts recent fallback: every match the newest-first window read (at most RECENT_TEXT_ROWS 512), refused ones first
  { name: "W-STEP-RECENT", site: "recent fallback", query: WORDS, bridge: helper,
    rows: () => [...kept("pending", TEXT), ...refused(500, "pending", TEXT)],
    shape: { ids: KEEP, missed: false }, limitMs: 50 },
  // search.ts unvectored names: the helper names every eligible record with no vector (at most UNVECTORED_LIMIT 1,024)
  { name: "W-STEP-UNVECTORED", site: "unvectored names", query: "unrelated question", bridge: helper,
    rows: () => [...refused(1000, "indexed", "withdrawn ledger entry"), ...kept("indexed", "kettle preference", [0.8, 0.6])],
    shape: { ids: KEEP, missed: false }, limitMs: 50 },
  // search.ts readableAfter: 1,024 names all refused, then the walk through the reader's eligible records past the last of them
  { name: "W-STEP-WALK", site: "eligible walk past the names", query: WORDLESS, bridge: helper,
    rows: () => [...refused(2000, "indexed", "withdrawn ledger entry"), ...kept("indexed", "kettle preference", [0.8, 0.6])],
    shape: { ids: KEEP, missed: false }, limitMs: 30 },
  // search.ts pending projections: the helper did not answer, the reader's own pending projections are read to the first readable one
  { name: "W-STEP-PENDING", site: "pending projections", query: WORDLESS, bridge: () => down,
    rows: () => [...refused(1000, "pending", "withdrawn ledger entry"), { id: "zz-keep", text: "kettle preference", status: "pending", refused: false }],
    shape: { ids: [], missed: false }, limitMs: 50 },
];

it.each(SITES)("$name ($site): a caller whose candidates are all refused by their own write-time mark holds the event loop under $limitMs ms", { timeout: 900_000 }, async site => {
  const index = await world(site.rows());
  try {
    const bridge = site.bridge(index);
    // as in W-RANK-LOOP: the helper's own scan is the helper process's work, answered once outside the measurement
    let reply: Awaited<ReturnType<MemorySearchBridge["search"]>> | undefined;
    const answered: MemorySearchBridge = { search: async (input, signal) => reply ??= await bridge.search(input, signal) };
    const longest: number[] = [], shapes: unknown[] = [];
    for (let run = 0; run < 6; run++) {
      clearMemorySearchCache();
      const access = accessOf();
      collectGarbage();
      await new Promise<void>(resolve => setImmediate(resolve));
      const monitor = loopHoldMonitor();
      let answer: Awaited<ReturnType<typeof searchMemory>>;
      try { answer = await searchMemory(site.query, access, answered, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 }); }
      finally { if (run > 0) longest.push(monitor.stop()); else monitor.stop(); }
      if (run > 0) shapes.push({ ids: answer.hits.map(hit => hit.id).sort(), missed: answer.missed ?? false });
      if (run === 5) console.log(`STEP-LOOP ${site.name} cut=${answer.degradedReason ?? null} coverage=${answer.coverageComplete} partial=${answer.partial ?? false} stalls=${longest.map(ms => ms.toFixed(1)).join(",")}`);
    }
    expect(shapes).toEqual(Array.from({ length: 5 }, () => site.shape));
    const median = [...longest].sort((a, b) => a - b)[2]!;
    expect(median, `per-run longest stall (ms): ${longest.map(ms => ms.toFixed(1)).join(", ")}`).toBeLessThan(site.limitMs);
  } finally { index.close(); }
});
