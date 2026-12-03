// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memsearch-fable2, MAIN-RULING memint-6 (1) "every eligible owner-scope record is considered and ranked within the turn".
// Owners: this witness, the meaning-list depth and the batched write-time verdict step = q1024-memsearch-fable2; the eligible index and
// its launch = q1024-memsearch; the gate rig = q1024-memgate; rulings = MAIN.
// INVARIANT: records this reader is refused by their own write-time verdict never end the ranked list and never spend the search's
// work budget. On the owner's store about 99 in 100 of the gate reader's best meaning candidates are such records: the helper's list
// stopped at 1,000 names, all refused, and the answer was called cut with the readable records never reached.
// Entered through searchMemory (the search service every turn and tool search calls) over the helper's own query function
// (worker-query.ts answerQuery) on a real index and a real issued MemoryAccess; nothing under test is stubbed.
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
import { RecallWorkBudget } from "./recall-view-index.ts";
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
const WITHHELD = 1200, READABLE = ["keep-1", "keep-2", "keep-3", "keep-4", "keep-5"];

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
/** The helper's real answer (answerQuery: eligibility, scan, lists) over a real index, as the worker gives it. */
function helper(index: MemoryIndex, vector: number[]): MemorySearchBridge {
  return { search: async (input: MemorySearchInput) => {
    const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
    try { return answerQuery(index, eligibility, input, vector, "model").result; } finally { eligibility.close(); }
  } };
}
/** 1,200 owner statements the reader is refused by their own write-time mark (the explicit object row a revoke leaves), every one closer in
 * meaning to the query than the five the reader may read. No record shares a word with the query, so only the meaning list can find them. */
async function fixture(withheldCount = WITHHELD) {
  const scope = ensureScope("bot", "a"), db = database();
  const records: IndexedMemory[] = [], vectors = new Map<string, number[]>();
  const record = db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',1,0,NULL,NULL,0)");
  const receipt = db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)");
  const mark = db.prepare("INSERT INTO memory_deny_object(kind,id,version,revoke_id) VALUES('record',?,0,1)");
  db.exec("BEGIN");
  for (let n = 0; n < withheldCount; n++) {
    const id = `held-${String(n).padStart(4, "0")}`;
    record.run(id, scope, `withdrawn ledger entry ${n}`); receipt.run(id); mark.run(id);
    records.push(entry(id, scope, `withdrawn ledger entry ${n}`)); vectors.set(id, [1, 0]);
  }
  for (const id of READABLE) {
    record.run(id, scope, `kettle preference ${id}`); receipt.run(id);
    records.push(entry(id, scope, `kettle preference ${id}`)); vectors.set(id, [0.8, 0.6]);
  }
  db.exec("COMMIT");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  for (let at = 0; at < records.length;) {
    await index.tick();
    for (let steps = 0; index.segmentCount() > 48; steps++) {
      if (steps === 5000 || index.stopInfo()) throw new Error("fixture segment gate did not clear");
      const step = await index.maintenanceStep();
      if (step.drain) await index.sealAndTruncate();
    }
    const count = Math.min(16, 49 - index.segmentCount());
    await put(index, records.slice(at, at + count));
    at += count;
  }
  for (let at = 0; at < records.length; at++) {
    if (at % 32 === 0) await index.tick();
    await index.vector(records[at]!, "model", 0, vectors.get(records[at]!.id)!);
  }
  return index;
}

it("W-RANK-WITHHELD 1,200 records refused by their own write-time mark, all ranked ahead, do not end the list: the five readable records are all returned and the answer is not called cut", { timeout: 120_000 }, async () => {
  const index = await fixture();
  try {
    const answer = await searchMemory("unrelated question", accessOf(), helper(index, [1, 0]), { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 });
    const shape = { ids: answer.hits.map(hit => hit.id).sort(), cut: answer.degradedReason ?? null, paged: answer.nextCursor !== undefined, missed: answer.missed ?? false };
    expect(shape).toEqual({ ids: READABLE, cut: null, paged: false, missed: false });
    expect(JSON.stringify(answer)).not.toContain("held-");
  } finally { index.close(); }
});

it("W-RANK-BUDGET the refused records ahead are settled in batch and only full reads are charged: a 700-unit work budget still reaches all five", { timeout: 120_000 }, async () => {
  const index = await fixture();
  try {
    const workBudget = new RecallWorkBudget(700);
    const answer = await searchMemory("unrelated question", accessOf(), helper(index, [1, 0]), { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20, workBudget });
    const shape = { ids: answer.hits.map(hit => hit.id).sort(), cut: answer.degradedReason ?? null, missed: answer.missed ?? false };
    expect(shape).toEqual({ ids: READABLE, cut: null, missed: false });
  } finally { index.close(); }
});

// OPUS 132d9ce777 High ("authorization never holds the event loop", msearch review round 5): the batched step settles refused records without a
// sliced read, so the steps themselves must release the loop. The monitor is the one msearch-r5.test.ts uses: per gap between two 1 ms ticks,
// the smaller of the wall time and this thread's own CPU time, so a busy host is not read as a hold while synchronous work counts in full.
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

it("W-RANK-LOOP 10,000 records refused by their own write-time mark, all ranked ahead, never hold the event loop: the five readable records are returned and the median longest stall of five uncached searches is under 50 ms", { timeout: 900_000 }, async () => {
  const index = await fixture(10_000);
  try {
    const bridge = helper(index, [1, 0]);
    // The helper's own scan of 10,005 vectors is the helper process's work in production, not the search service's: it is answered once here,
    // outside the measurement, and handed to each search as the helper's reply, so the stall measured is the service's ranked-list walk alone.
    let reply: Awaited<ReturnType<MemorySearchBridge["search"]>> | undefined;
    const answered: MemorySearchBridge = { search: async (input, signal) => reply ??= await bridge.search(input, signal) };
    const longest: number[] = [], shapes: unknown[] = [];
    for (let run = 0; run < 6; run++) {
      clearMemorySearchCache();
      // the access is issued before the measurement, as msearch-r5.test.ts does: issuing it is not part of a search
      const access = accessOf();
      collectGarbage();
      await new Promise<void>(resolve => setImmediate(resolve));
      const monitor = loopHoldMonitor();
      let answer: Awaited<ReturnType<typeof searchMemory>>;
      try { answer = await searchMemory("unrelated question", access, answered, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 }); }
      finally { if (run > 0) longest.push(monitor.stop()); else monitor.stop(); }
      if (run > 0) shapes.push({ ids: answer.hits.map(hit => hit.id).sort(), cut: answer.degradedReason ?? null, missed: answer.missed ?? false });
    }
    // run 0 fills the helper's reply; the five measured runs each walk all 10,000 refused records in the search service
    expect(shapes).toEqual(Array.from({ length: 5 }, () => ({ ids: READABLE, cut: null, missed: false })));
    const median = [...longest].sort((a, b) => a - b)[2]!;
    expect(median, `per-run longest stall (ms): ${longest.map(ms => ms.toFixed(1)).join(", ")}`).toBeLessThan(50);
  } finally { index.close(); }
});
