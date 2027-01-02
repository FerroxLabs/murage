// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 memremove-b R5 (MAIN-RULING simplify, SIMPLIFY.md R5, memint-5 H1): a search the helper stopped short of the store (a readable record
// lies past its cursor: "paged") is partial. On 7ad388774c it carried a cursor but no partial, no missed and no tool note, its log line said
// outcome=full, the turn's status recorded cut:null, and the owner's own turn suppressed the left-out note. Entered through the bot's tool route
// (memoryAgentRoute /api/internal/memory/search) and the turn's recall (buildMemoryBundle, what index.ts calls for a turn), each over the
// helper's real answer (answerQuery, the function worker.ts runs) on a real index whose scan is lowered so 1,500 records stand for a big store.
// q1024-memrecall-fable (MAIN DESIGN RULING 2026-11-28T11:20Z: "BM25 over FTS5 is the PRIMARY path and its hits are ALWAYS returned, never dropped
// for time, coverage or index state ... vector/meaning search is an ADD-ON ... it can only fail to add hits, never remove BM25 hits or mark the
// answer failed ... delete the checks that cut a finished BM25 answer"): the two paged rows keep every assertion they had, now with the word
// index NOT answering (reader blocked), where the helper's list is the only source and a paged one is still partial. With the word index
// answering, the same paged helper no longer marks the answer (the two "BM25" rows): the word list reaches the record past the helper's cursor.
import { openTestIndex, put } from "./testing/open-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { setObserveSink, resetObserveWindows } from "../observe.ts";
import { eligibleLimits, MemoryEligibility } from "./eligibility.ts";
import type { MemoryIndex, IndexedMemory } from "./index.ts";
import { blockMemoryIndexReader, closeMemoryIndexReader, unblockMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { answerQuery, scanLimits } from "./worker-query.ts";
import type { MemorySearchInput } from "./worker-protocol.ts";
import { memoryAgentRoute } from "./routes.ts";
import { buildMemoryBundle, bundleFenceOmissionCount, recallBudget } from "./bundle.ts";
import { semanticIndexStatus } from "./model-adoption.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const QUERY = "quiet quay boats";
const TEXT = "quiet quay notes about the boats";
const lines: string[] = [];
beforeEach(() => {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache(); resetObserveWindows();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
  lines.length = 0; setObserveSink(line => { lines.push(line); });
});
afterEach(() => { unblockMemoryIndexReader(); closeMemoryIndexReader(); setObserveSink(); eligibleLimits.chunk = 12000; scanLimits.chunks = 8; scanLimits.budgetMs = 700; });

function accessOf(): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
const entry = (id: string, scopeId: string, text: string): IndexedMemory => ({ id, version: 1, scopeId, text, deleted: false });
function addRecord(id: string, scope: string, text: string) {
  database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, scope, text);
  database().prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
}
/** An owner statement only a full read refuses: derived, two steps up, from a record the owner forgot. */
function deniedByRead(id: string, scope: string) {
  const db = database();
  if (!db.prepare("SELECT 1 FROM memory_records WHERE id='p-forgotten'").get()) {
    db.prepare("INSERT INTO memory_records VALUES('p-forgotten',1,?,'fact','gone','owner-statement','deleted',0,0,NULL,NULL,0)").run(scope);
    db.prepare("INSERT INTO memory_tombstones VALUES('t-p-forgotten','record','p-forgotten',NULL,NULL,1,'owner-forget',0)").run();
    db.prepare("INSERT INTO memory_records VALUES('p-middle',1,?,'fact','middle','owner-statement','active',0,0,NULL,NULL,0)").run(scope);
    db.prepare("INSERT INTO memory_derivations VALUES('p-forgotten',1,'p-middle',1)").run();
  }
  addRecord(id, scope, "x");
  db.prepare("INSERT INTO memory_derivations VALUES('p-middle',1,?,1)").run(id);
}
async function seedRows(index: MemoryIndex, rows: IndexedMemory[], vectors: Record<string, number[]>) {
  for (let at = 0; at < rows.length;) {
    await index.sealAndTruncate();
    for (let steps = 0; index.segmentCount() > 48; steps++) {
      if (steps === 5000 || index.stopInfo()) throw new Error("fixture segment gate did not clear");
      const step = await index.maintenanceStep();
      if (step.drain) await index.sealAndTruncate();
    }
    const count = Math.min(16, 49 - index.segmentCount());
    const batch = rows.slice(at, at + count);
    await put(index, batch);
    await index.vectors(batch, "model", batch.map(row => vectors[row.id]!));
    at += count;
  }
}
/** A store whose readable record "z-last" lies past the helper's one lowered scan chunk (1,500 refused records come first). */
async function bigStore(paged: boolean) {
  if (paged) { eligibleLimits.chunk = 40; scanLimits.chunks = 1; }
  const scope = ensureScope("bot", "a");
  addRecord("0-kept", scope, TEXT);
  const records = [entry("0-kept", scope, TEXT)];
  const vectors: Record<string, number[]> = { "0-kept": [0.6, 0.8] };
  database().exec("BEGIN");
  for (let n = 0; n < 1500; n++) { const id = `a-denied-${String(n).padStart(4, "0")}`; deniedByRead(id, scope); records.push(entry(id, scope, "x")); vectors[id] = [1, 0]; }
  database().exec("COMMIT");
  addRecord("z-last", scope, TEXT); records.push(entry("z-last", scope, TEXT)); vectors["z-last"] = [0.6, 0.8];
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  await seedRows(index, records, vectors);
  const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
  const bridge: MemorySearchBridge = { search: async (input: MemorySearchInput) => answerQuery(index, eligibility, input, [1, 0], "model").result };
  return { bridge, close: () => { try { eligibility.close(); } finally { index.close(); } } };
}
const recallLine = () => lines.filter(line => line.startsWith("[memory] recall ")).at(-1) ?? "";

it("R5 tool: a paged memory_search says partial, may have missed a record, and tells the bot; its log line says partial", async () => {
  const { close, bridge } = await bigStore(true);
  blockMemoryIndexReader();
  try {
    const answer = await memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 20 }, accessOf(), bridge) as Record<string, any>;
    expect(answer.nextCursor, "setup: the helper stopped short of the store (a cursor is issued)").toBeTruthy();
    expect({ partial: answer.partial, missed: answer.missed, note: typeof answer.note, coverageComplete: answer.coverageComplete, logOutcome: /outcome=(\w+)/.exec(recallLine())?.[1] ?? "none" },
      "the paged answer is partial to the bot and in the log").toEqual({ partial: true, missed: true, note: "string", coverageComplete: false, logOutcome: "partial" });
  } finally { close(); }
}, 120_000);

it("R5 turn: a paged turn recall is recorded on the memory status as cut and counts for the left-out note", async () => {
  const { close, bridge } = await bigStore(true);
  blockMemoryIndexReader();
  try {
    const built = await buildMemoryBundle(QUERY, accessOf(), bridge, { allowance: recallBudget() });
    const bundle = built as unknown as Record<string, any>;
    const status = semanticIndexStatus({ nativeSupported: true, model: "ready", revision: "fixture" }) as Record<string, any>;
    expect({ cut: status.lastRecall?.cut ?? null, logOutcome: /outcome=(\w+)/.exec(recallLine())?.[1] ?? "none", partial: bundle.recallPartial ?? bundle.partial ?? null, leftOut: bundleFenceOmissionCount(built) > 0 },
      "the turn's paged recall is cut on the status, partial in the log, and counted for the left-out note").toEqual({ cut: "partial", logOutcome: "partial", partial: true, leftOut: true });
  } finally { close(); }
}, 120_000);

it("R5 control: a search that covered the store is still full, with no cursor and no partial", async () => {
  const { close, bridge } = await bigStore(false);
  try {
    const answer = await memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 20 }, accessOf(), bridge) as Record<string, any>;
    expect({ cursor: answer.nextCursor ?? null, partial: answer.partial ?? false, missed: answer.missed ?? false, ids: (answer.hits ?? []).map((hit: any) => hit.id).sort() })
      .toEqual({ cursor: null, partial: false, missed: false, ids: ["0-kept", "z-last"] });
  } finally { close(); }
}, 120_000);

it("R5 BM25 tool: the word index answered, so a paged helper does not mark the answer; the record past its cursor is in it", async () => {
  const { close, bridge } = await bigStore(true);
  try {
    const answer = await memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 20 }, accessOf(), bridge) as Record<string, any>;
    expect({ cursor: answer.nextCursor ?? null, partial: answer.partial ?? false, missed: answer.missed ?? false, coverageComplete: answer.coverageComplete ?? null, ids: (answer.hits ?? []).map((hit: any) => hit.id).sort() })
      .toEqual({ cursor: null, partial: false, missed: false, coverageComplete: true, ids: ["0-kept", "z-last"] });
  } finally { close(); }
}, 120_000);

it("R5 BM25 turn: the word index answered, so a paged helper does not cut the turn's recall", async () => {
  const { close, bridge } = await bigStore(true);
  try {
    const built = await buildMemoryBundle(QUERY, accessOf(), bridge, { allowance: recallBudget() });
    const bundle = built as unknown as Record<string, any>;
    const status = semanticIndexStatus({ nativeSupported: true, model: "ready", revision: "fixture" }) as Record<string, any>;
    expect({ cut: status.lastRecall?.cut ?? null, partial: bundle.recallPartial ?? bundle.partial ?? null, leftOut: bundleFenceOmissionCount(built) > 0 })
      .toEqual({ cut: null, partial: null, leftOut: false });
  } finally { close(); }
}, 120_000);
