// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PROPOSAL-v2 10.2: recall reads the word index from this process, writes nothing, never waits for the
// helper for its words, and is never "unavailable" because the helper is busy.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stopSearchIndex } from "../message-search-index.ts";
import { DATA_DIR } from "../config.ts";
import { database } from "../database.ts";
import { resetObserveWindows, setObserveSink } from "../observe.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { closeMemoryIndexReader, lexicalPage, memoryIndexReaderState, memoryIndexTerms, RECALL_FIRST_PAGE, RECALL_SEARCH_SQL, RECALL_TERM_LIMIT } from "./index-reader.ts";
import { flushMemoryCounters, memoryHealth, recordMemoryRetrieval, resetMemoryCounters } from "./health.ts";
import { TOOL_SEARCH_BUDGET_MS, TOOL_SEMANTIC_CUTOFF_MS, searchMemory } from "./search.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { accessFor, captureAndPublish, changes, emptyBridge, failingBridge, freshDataDir, hangingBridge, indexPendingRecords } from "./testing/recall-fixture.ts";
import { LineageAllowance } from "./lineage-allowance.ts";

let lines: string[];
beforeEach(() => { freshDataDir("active"); resetMemoryCounters(); resetWorkerLog(); resetObserveWindows(); lines = []; setObserveSink(line => lines.push(line)); });
afterEach(() => { closeMemoryIndexReader(); setObserveSink(); });

async function seed() {
  captureAndPublish("The quarterly launch review is on Friday at ten.");
  captureAndPublish("Sean prefers concise status reports every Monday.");
  captureAndPublish("Dinner reservations are at the harbour restaurant.");
  await indexPendingRecords();
}

it("finds words through the persistent read-only handle and orders them by rank, within the caller's scopes only", async () => {
  await seed();
  const scopeId = String(database().prepare("SELECT DISTINCT scope_id FROM memory_records LIMIT 1").get()!.scope_id);
  const page = lexicalPage("launch review Friday", [scopeId], 10)!;
  expect(page.hits.length).toBeGreaterThan(0);
  expect(page.hits[0]).toMatchObject({ lexical: true });
  expect(page.hits[0].score).toBeGreaterThan(page.hits.at(-1)!.score - 1e-9);
  expect(lexicalPage("launch review Friday", ["some-other-scope"], 10)).toEqual({ hits: [], more: false });
  expect(memoryIndexReaderState()).toBe("ready");
  expect(memoryIndexTerms("a b c d e f g h i j k l")).toHaveLength(RECALL_TERM_LIMIT);
});

it("the ranked word query streams from the index in rank order: no sort, no scan of the word table", async () => {
  await seed();
  const db = new DatabaseSync(join(DATA_DIR, "memory-index.db"), { readOnly: true });
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${RECALL_SEARCH_SQL}`).all("\"launch\"", "[\"s\"]", 51, 0).map(row => String(row.detail)).join(" | ");
  db.close();
  expect(plan).toMatch(/VIRTUAL TABLE INDEX/);
  expect(plan).not.toMatch(/TEMP B-TREE FOR ORDER BY/);
  expect(plan).toMatch(/SEARCH e USING (COVERING )?INDEX sqlite_autoindex_entries_1/);
});

// memremove-b R4 (MAIN-RULING simplify): the turn waits the one semantic cutoff (1 s) for a helper that never answers, not 150 ms; 5 rounds
// (was 50) keep the test inside its time while asserting the same thing each round.
it("answers from the words alone when the helper never answers: not unavailable, 5 of 5, each inside the budget", async () => {
  await seed();
  const { access } = accessFor();
  let unavailable = 0, slowest = 0;
  for (let n = 0; n < 5; n++) {
    const started = performance.now();
    const result = await searchMemory("launch review Friday", access, hangingBridge, {allowance: LineageAllowance.tool(1_000_000_000)});
    slowest = Math.max(slowest, performance.now() - started);
    if (result.degradedReason === "MEMORY_RECALL_UNAVAILABLE" || !result.hits.length) unavailable++;
    expect(result.degradedReason).toBe("semantic-skipped");
    expect(result.hits[0].text).toContain("launch review");
  }
  expect(unavailable).toBe(0);
  expect(slowest).toBeLessThan(TOOL_SEMANTIC_CUTOFF_MS + 250);
  expect(TOOL_SEMANTIC_CUTOFF_MS).toBeLessThan(TOOL_SEARCH_BUDGET_MS);
});

it("a failing helper is logged with its cause and recall still answers from the words", async () => {
  await seed();
  const result = await searchMemory("launch review", accessFor().access, failingBridge("MEMORY_WORKER_EXITED"), {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(result.hits.length).toBeGreaterThan(0);
  expect(result.degradedReason).toBe("semantic-skipped");
  expect(lines.some(line => line.includes("subsystem=recall cause=MEMORY_WORKER_EXITED"))).toBe(true);
});

// q1024-memrecall-fable (changed expectation, MAIN DESIGN RULING 2026-11-28T11:20Z ("BM25 over FTS5 is the PRIMARY path ... vector/meaning search is an ADD-ON ... when it is not ready it can only fail to add hits, never remove BM25 hits or mark the answer failed ... delete the checks that cut a finished BM25 answer")): the word index
// answered (with nothing), so a meaning search that is down does not mark that answer unavailable, partial or incomplete; the log still
// carries the cause (the row above). The old marks stay on the path with no word index (search-tool-recall "nothing found by any path").
it("a ready word index with no matching hits is the answer: a meaning search that is down does not mark it unavailable or partial", async () => {
  await seed();
  const result = await searchMemory("absent_fixture_token", accessFor().access, failingBridge(), {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(result.hits).toEqual([]);
  expect({ degradedReason: result.degradedReason, partial: result.partial ?? false, coverageComplete: result.coverageComplete }).toEqual({ degradedReason: "semantic-skipped", partial: false, coverageComplete: true });
});

it("the helper's fused hits and the words are merged without duplicates", async () => {
  await seed();
  const record = database().prepare("SELECT id,version FROM memory_records WHERE text LIKE '%harbour%'").get()!;
  const bridge = { search: async () => ({ hits: [{ id: String(record.id), version: Number(record.version), score: 0.5, similarity: 0.9 }], vectorRows: 3, coverageComplete: true }) };
  let seen = -1;
  const result = await searchMemory("harbour restaurant", accessFor().access, bridge, { allowance: LineageAllowance.tool(1_000_000_000), telemetry: facts => { seen = facts.vectorRows; } });
  expect(result.hits.filter(hit => hit.id === record.id)).toHaveLength(1);
  expect(seen).toBe(3);
  expect(result).not.toHaveProperty("vectorRows");
  expect(result.degradedReason).toBeUndefined();
});

it("recall and bundle assembly write nothing at all", async () => {
  await seed();
  const { access } = accessFor();
  await searchMemory("launch review", access, emptyBridge, {allowance: LineageAllowance.tool(1_000_000_000)});  // warm anything lazy (the per-connection temp tables are made on first use)
  await buildMemoryBundle("launch review", access, emptyBridge, {allowance: LineageAllowance.tool()});
  // The independent message-search worker may insert its startup reset marker
  // across these awaits (5d5a791f19). Join it before measuring memory reads.
  await stopSearchIndex();
  const before = changes();
  await searchMemory("launch review Friday", access, emptyBridge, {allowance: LineageAllowance.tool(1_000_000_000)});
  await searchMemory("weekly reports", access, hangingBridge, {allowance: LineageAllowance.tool(1_000_000_000)});
  await buildMemoryBundle("launch review Friday", access, emptyBridge, {allowance: LineageAllowance.tool()});
  await buildMemoryBundle("anything else", access, hangingBridge, {allowance: LineageAllowance.tool()});
  expect(changes()).toBe(before);
});

it("retrieval counters are held in memory and written by the idle sweep, and the Details figures still count them", async () => {
  await seed();
  const { access } = accessFor();
  flushMemoryCounters(Date.now(), true);  // creates the counter row
  await searchMemory("launch review", access, emptyBridge, {allowance: LineageAllowance.tool(1_000_000_000)});  // (the per-connection temp tables the dispatch checks use are made on first use)
  await buildMemoryBundle("launch review", access, emptyBridge, {allowance: LineageAllowance.tool()});
  const queries = () => Number(memoryHealth(null).retrieved.queries);
  const base = queries();
  // The independent message-search worker may insert its startup reset marker
  // across these awaits (5d5a791f19). Join it before measuring memory reads.
  await stopSearchIndex();
  const before = changes();
  await searchMemory("launch review", access, emptyBridge, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(changes()).toBe(before);
  expect(queries()).toBe(base + 1);
  expect(flushMemoryCounters(Date.now() + 1000)).toBe(false);          // within a minute of the last write
  expect(flushMemoryCounters(Date.now() + 61_000)).toBe(true);
  expect(changes()).toBeGreaterThan(before);
  expect(queries()).toBe(base + 1);
  recordMemoryRetrieval(2);
  expect(queries()).toBe(base + 2);
});

it("fewer survivors than asked for reads one more page, up to 200 ranked hits", async () => {
  captureAndPublish("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega alpha one two three four five six seven eight nine ten");
  // 60 shorter documents that rank above it for the word, none of them current
  const scope = String(database().prepare("SELECT scope_id FROM memory_records LIMIT 1").get()!.scope_id);
  const insert = database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','archived',0,0,NULL,NULL,0)");
  const receipt = database().prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'pending','pending',NULL)");
  for (let n = 0; n < 60; n++) { insert.run(`junk-${n}`, scope, "alpha alpha alpha"); receipt.run(`junk-${n}`); }
  await indexPendingRecords();
  const page = lexicalPage("alpha", [scope], RECALL_FIRST_PAGE)!;
  expect(page.hits).toHaveLength(RECALL_FIRST_PAGE);
  expect(page.more).toBe(true);
  expect(page.hits.every(hit => hit.id.startsWith("junk-"))).toBe(true);
  const result = await searchMemory("alpha", accessFor().access, emptyBridge, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(result.hits).toHaveLength(1);
  expect(result.hits[0].text).toContain("omega");
});

it("a missing or damaged index is logged, the helper answers, and a rebuilding index is not reported complete", async () => {
  await seed();
  const record = database().prepare("SELECT id,version FROM memory_records WHERE text LIKE '%launch%' LIMIT 1").get()!;
  const bridge = { search: async () => ({ hits: [{ id: String(record.id), version: Number(record.version), score: 1 }], vectorRows: 1, coverageComplete: true }) };
  closeMemoryIndexReader();
  writeFileSync(join(DATA_DIR, "memory-index.db"), "this is not a database");
  const damaged = await searchMemory("launch", accessFor().access, bridge, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(damaged.hits.length).toBe(1);
  expect(damaged.coverageComplete).toBe(false);
  expect(memoryIndexReaderState()).toBe("unreadable");
  expect(lines.some(line => line.includes("subsystem=recall"))).toBe(true);
});

// q1024-memrecall-fable (changed expectation, MAIN DESIGN RULING 2026-11-28T11:20Z ("BM25 over FTS5 is the PRIMARY path ... vector/meaning search is an ADD-ON ... when it is not ready it can only fail to add hits, never remove BM25 hits or mark the answer failed ... delete the checks that cut a finished BM25 answer")): the word index's
// answer is complete whether or not the meaning search ran and whether or not records are still waiting for the index (the scan of those
// only adds hits). Both expectations below were false (the second since q1022 recallperf item 4).
it("words only over a ready word index is reported complete, with records waiting for the index or not", async () => {
  captureAndPublish("The launch review is on Friday.");
  await indexPendingRecords();
  captureAndPublish("A new launch fact the index has not seen.");
  const { access } = accessFor();
  const waiting = await searchMemory("launch", access, failingBridge(), {allowance: LineageAllowance.tool(1_000_000_000)});
  // the record the index has not taken yet is added by the scan of what is not indexed
  expect({ complete: waiting.coverageComplete, fresh: waiting.hits.some(hit => hit.text.includes("index has not seen")) }).toEqual({ complete: true, fresh: true });
  await indexPendingRecords();
  expect((await searchMemory("launch", access, failingBridge(), {allowance: LineageAllowance.tool(1_000_000_000)})).coverageComplete).toBe(true);
});

it("a turn that was stopped still stops the search, and access that went away still refuses it", async () => {
  await seed();
  const { access, registry } = accessFor();
  const stop = new AbortController(); stop.abort();
  await expect(searchMemory("launch", access, emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), signal: stop.signal })).rejects.toThrow();
  registry.revokeThread("thread");
  await expect(searchMemory("launch", access, emptyBridge, {allowance: LineageAllowance.tool(1_000_000_000)})).rejects.toThrow();
});
