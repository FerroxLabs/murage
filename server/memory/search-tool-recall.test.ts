// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's own memory_search (caller "tool") under load (fix/1.0.2-memory-search). Sable reported, two days running,
// that memory_search "came back empty and told me recall isn't available": the turn's 500 ms budget was applied to
// an explicit tool call, a helper that missed it left nothing but MEMORY_RECALL_UNAVAILABLE, and nothing was logged.
// Now a tool search waits TOOL_SEARCH_BUDGET_MS, falls back to keywords marked partial instead of answering empty,
// logs every degraded answer with its cause code (never memory text), and keeps every access check it had.
import { openTestIndex, put } from "./testing/open-index.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { database } from "../database.ts";
import { resetObserveWindows, setObserveSink } from "../observe.ts";
import { pendingProjectionRecords } from "./projection.ts";
import { closeMemoryIndexReader, lexicalPage, RECALL_FIRST_PAGE } from "./index-reader.ts";
import { TOOL_SEARCH_BUDGET_MS, TOOL_SEMANTIC_CUTOFF_MS, searchMemory, type MemorySearchBridge } from "./search.ts";
import { resetWorkerLog } from "./worker-log.ts";
import { accessFor, captureAndPublish, failingBridge, freshDataDir, hangingBridge, indexPendingRecords } from "./testing/recall-fixture.ts";
import { LineageAllowance } from "./lineage-allowance.ts";

let lines: string[];
beforeEach(() => { freshDataDir("active"); resetWorkerLog(); resetObserveWindows(); lines = []; setObserveSink(line => lines.push(line)); });
afterEach(() => { closeMemoryIndexReader(); setObserveSink(); });

const FACTS = ["The quarterly launch review is on Friday at ten.", "Sean prefers concise status reports every Monday.", "Dinner reservations are at the harbour restaurant."];
async function seed(index = false) { for (const text of FACTS) captureAndPublish(text); if (index) await indexPendingRecords(); }
const recordFor = (word: string) => database().prepare("SELECT id,version FROM memory_records WHERE text LIKE ? AND state='active' LIMIT 1").get(`%${word}%`)!;
const block = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* memory work holding the event loop */ } };
const recallLines = () => lines.filter(line => line.startsWith("[memory] recall "));

// memremove-b R4 (MAIN-RULING simplify): one deadline; the turn's recall now waits for the helper like the tool (it gave up, partial, at 150 ms).
it("under worker load a turn's recall and a tool search both wait for the helper and return full results inside the one budget", async () => {
  await seed();
  const record = recordFor("launch");
  // The helper is behind a backlog: it answers after 1.2 s, and the event loop stalls 0.8 s on the way (perf102 measured 0.4-0.9 s p90).
  const busy = (): MemorySearchBridge => ({ search: () => new Promise(resolve => {
    setTimeout(() => block(800), 50);
    setTimeout(() => resolve({ hits: [{ id: String(record.id), version: Number(record.version), score: 1 }], vectorRows: 3, coverageComplete: true }), 1200);
  }) });
  const { access } = accessFor();
  const turn = await searchMemory("launch review", access, busy(), { allowance: LineageAllowance.tool(1_000_000_000), lexical: null });
  expect(turn.hits.some(hit => hit.id === record.id)).toBe(true);
  expect([turn.partial, turn.degradedReason]).toEqual([undefined, undefined]);
  let slowest = 0, full = 0;
  for (let n = 0; n < 5; n++) {
    const started = performance.now();
    const tool = await searchMemory("launch review", access, busy(), { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" });
    slowest = Math.max(slowest, performance.now() - started);
    if (tool.hits.some(hit => hit.id === record.id) && tool.degradedReason === undefined && !tool.partial) full++;
  }
  expect(full).toBe(5);
  expect(slowest).toBeLessThan(TOOL_SEARCH_BUDGET_MS);
}, 30_000);

it("a semantic timeout with no word index returns keyword hits marked partial, with a note the bot can read", async () => {
  await seed();
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const search = searchMemory("harbour restaurant", accessFor().access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" });
  const budgetCalls = [...timer.mock.calls];
  timer.mockRestore();
  deadline.abort();
  const result = await search;
  expect(budgetCalls).toContainEqual([TOOL_SEARCH_BUDGET_MS]);
  expect(result.hits.map(hit => hit.text)).toEqual(["Dinner reservations are at the harbour restaurant."]);
  expect(result).toMatchObject({ partial: true, recallMode: "keyword", degradedReason: "MEMORY_RECALL_PARTIAL", coverageComplete: false });
  expect(result.note).toMatch(/^Partial results/);
  expect(result.note).not.toMatch(/\u2014|\bsafe/i);
}, 15_000);

// q1024-memrecall-fable (changed expectation, MAIN DESIGN RULING 2026-11-28T11:20Z ("BM25 over FTS5 is the PRIMARY path ... vector/meaning search is an ADD-ON ... when it is not ready it can only fail to add hits, never remove BM25 hits or mark the answer failed ... delete the checks that cut a finished BM25 answer")): the answer from
// the words is no longer marked partial or keyword-mode when the meaning search timed out; the timing bound and the cause stay.
it("a semantic timeout with the word index ready answers from the words, not marked partial, within the tool's semantic cutoff", async () => {
  await seed(true);
  const started = performance.now();
  const result = await searchMemory("launch review Friday", accessFor().access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool" });
  expect(performance.now() - started).toBeLessThan(TOOL_SEMANTIC_CUTOFF_MS + 400);
  expect(result.hits[0].text).toContain("launch review");
  expect({ partial: result.partial ?? false, recallMode: result.recallMode ?? null, degradedReason: result.degradedReason }).toEqual({ partial: false, recallMode: null, degradedReason: "semantic-skipped" });
});

it("nothing found by any path is still reported unavailable, and the note says memory could not be searched", async () => {
  const result = await searchMemory("zebra", accessFor().access, failingBridge("MEMORY_WORKER_NOT_READY"), { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" });
  expect(result.hits).toEqual([]);
  expect(result.degradedReason).toBe("MEMORY_RECALL_UNAVAILABLE");
  expect(result.note).toMatch(/could not be searched/);
});

it("each failure cause is logged with its code, the caller and the outcome, and never the memory text", async () => {
  await seed();
  const { access } = accessFor();
  await searchMemory("harbour", access, failingBridge("MEMORY_WORKER_NOT_READY"), { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" });
  await searchMemory("harbour", access, failingBridge("MEMORY_WORKER_START_BACKOFF"), { allowance: LineageAllowance.tool(1_000_000_000), lexical: null });
  await searchMemory("harbour", access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), lexical: null });
  const record = recordFor("harbour");
  await searchMemory("harbour", access, { search: async () => ({ hits: [{ id: String(record.id), version: Number(record.version), score: 1 }], vectorRows: 0, degradedReason: "local-model-unavailable" }) }, { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" });
  // Hydration that starts past its limit: the helper holds the loop past the 2.6 s hydration limit, then hands back
  // three hits. No hit is exempt from the limit (msearch review P1), so the search answers at once, empty and partial.
  const many = database().prepare("SELECT id,version FROM memory_records WHERE state='active' ORDER BY text LIKE '%reports%' DESC").all().map(row => ({ id: String(row.id), version: Number(row.version), score: 1 }));
  const late = await searchMemory("reports", access, { search: () => { block(3600); return Promise.resolve({ hits: many, vectorRows: 3, coverageComplete: true }); } }, { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, limit: 1, caller: "tool" });
  expect(late.hits).toHaveLength(0);
  expect(late).toMatchObject({ degradedReason: "MEMORY_RECALL_UNAVAILABLE", partial: true });
  await seed(true);
  await searchMemory("launch", access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool" });
  const logged = recallLines();
  for (const [caller, cause, outcome] of [["tool", "MEMORY_WORKER_NOT_READY", "partial"], ["turn", "MEMORY_WORKER_START_BACKOFF", "partial"], ["turn", "MEMORY_QUERY_DEADLINE", "partial"],
    ["tool", "local-model-unavailable", "full"], ["tool", "MEMORY_RECALL_HYDRATION_LIMIT", "empty"],
    // MAIN DESIGN RULING 2026-11-28 (BM25 primary, search.ts): the word index answered, so the meaning search that was cut off is an add-on
    // that never marks the answer partial. The cause is still logged with its code; the outcome is words: every word hit, no meaning search
    // (was full, which the turn's own dispatch line contradicted; cl-1028-recallwarm).
    // Same ruling, own witness: memrecall-bm25-primary-1024.test.ts W3.
    ["tool", "SEMANTIC_CUTOFF", "words"]])
    expect(logged.some(line => line.includes(`caller=${caller} cause=${cause} outcome=${outcome}`)), `${caller} ${cause}\n${logged.join("\n")}`).toBe(true);
  for (const word of ["harbour", "launch", "Sean", "reports", "restaurant"]) expect(logged.join("\n")).not.toContain(word);
}, 30_000);

it("the keyword fallback keeps every access check: other audiences, records waiting for review, and revoked access", async () => {
  await seed();
  const db = database();
  const other = randomUUID();
  db.prepare("INSERT INTO memory_scopes VALUES(?,'conversation',?,'[]',0)").run(other, "other-thread");
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run("other-audience", other, "harbour restaurant OTHER_CANARY");
  const own = String(db.prepare("SELECT scope_id FROM memory_records WHERE text LIKE '%harbour%'").get()!.scope_id);
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'assistant-inference','candidate',0,0,NULL,NULL,0)").run("waiting-review", own, "harbour restaurant PENDING_CANARY");
  const { access, registry } = accessFor();
  const result = await searchMemory("harbour restaurant", access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" });
  expect(result.hits.length).toBeGreaterThan(0);
  expect(JSON.stringify(result)).not.toMatch(/OTHER_CANARY|PENDING_CANARY/);
  expect(result.hits.every(hit => hit.scopeId === own)).toBe(true);
  registry.revokeThread("thread");
  await expect(searchMemory("harbour", access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), lexical: null, caller: "tool" })).rejects.toThrow();
});

it("old versions of a long thread's checkpoint no longer crowd the word page: they leave the index, and current recall finds the facts", async () => {
  await seed(true);
  const db = database();
  const scope = String(db.prepare("SELECT scope_id FROM memory_records LIMIT 1").get()!.scope_id);
  const id = `checkpoint:${randomUUID()}`, versions = 300;
  const insert = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at) VALUES(?,?,?,'checkpoint',?,'assistant-inference',?,0,0,0)");
  const rows = [];
  for (let version = 1; version <= versions; version++) {
    const text = `Thread checkpoint ${version}: the launch review status and the reports.`;
    insert.run(id, version, scope, text, version === versions ? "active" : "archived");
    rows.push({ id, version, scopeId: scope, text, deleted: false, archived: version !== versions });
  }
  // An index an earlier build wrote: every version is in it, and they fill the first page.
  closeMemoryIndexReader();
  let index = await openTestIndex(join(DATA_DIR, "memory-index.db"));
  try { await put(index, rows); } finally { index.close(); }
  expect(lexicalPage("launch review reports", [scope], RECALL_FIRST_PAGE)!.hits.filter(hit => hit.id === id).length).toBe(RECALL_FIRST_PAGE);
  // The helper removes them in slices when it opens the index (worker.ts); the newest version stays.
  closeMemoryIndexReader();
  index = await openTestIndex(join(DATA_DIR, "memory-index.db"));
  try { while (!(await index.purgeRolledCheckpoints({ maxExamined: 100 })).done) { /* steps */ } } finally { index.close(); }
  expect(lexicalPage("launch review reports", [scope], RECALL_FIRST_PAGE)!.hits.filter(hit => hit.id === id).map(hit => hit.version)).toEqual([versions]);
  const result = await searchMemory("launch review reports", accessFor().access, hangingBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool" });
  expect(result.hits.some(hit => hit.text.includes("quarterly launch review"))).toBe(true);
  expect(result.hits.some(hit => hit.text.includes("concise status reports"))).toBe(true);
  // New archived versions are never written: the projection sends them as deleted (projection.ts rolledCheckpointSql).
  db.prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending-archive','pending',NULL)").run(id, 1);
  expect(pendingProjectionRecords(db, 16).find(row => row.id === id && Number(row.version) === 1)).toMatchObject({ state: "deleted", text: "" });
}, 15_000);
