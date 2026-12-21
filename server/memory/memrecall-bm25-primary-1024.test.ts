// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 q1024-memrecall-fable (MAIN DESIGN RULING 2026-11-28, BM25 primary): the word index's own ranked list is the answer of a memory
// search. The meaning search (the helper) and the scan of records the index has not taken yet are add-ons: they add hits, and when they are
// down, slow or behind they can only fail to add; they never remove a word hit or mark the answer partial, keyword-mode, fallback or incomplete.
// MAIN :22197 (2) also requires a non-owner search to report an unverifiable record as left out.
// On 581a8e1a08 every row below came back flagged (the real-store gate's 0/3: recentFallback + coverageComplete=false,
// and partial + recallMode=keyword when the helper did not answer).
// Entered through the bot's tool route (memoryAgentRoute /api/internal/memory/search, what the mounted memory_search calls) over a real
// index file read by the production reader, with the helper's real answer (answerQuery, the function worker.ts runs) where it answers.
import { openTestIndex, put } from "./testing/open-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { MemoryEligibility } from "./eligibility.ts";
import type { MemoryIndex, IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { answerQuery } from "./worker-query.ts";
import type { MemorySearchInput, MemorySearchResult } from "./worker-protocol.ts";
import { memoryAgentRoute } from "./routes.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { RECALL_TEXT_LIMIT, RecallWorkBudget } from "./recall-view-index.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { searchMemory } from "./search.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const QUERY = "quiet quay boats";
const TEXT = "quiet quay notes about the boats";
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
/** "kept" is in the word index (with a vector); "tail" is saved but the index has not taken it yet (its receipt is pending). With
 * `withIndex=false` there is no index file at all, so the word index cannot answer. */
async function store(withIndex = true): Promise<{ index: MemoryIndex | null; real: MemorySearchBridge }> {
  const scope = ensureScope("bot", "a");
  addRecord("kept", scope, TEXT, true);
  addRecord("tail", scope, TEXT, false);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  if (!withIndex) return { index: null, real: { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) } };
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  await index.sealAndTruncate();
  await put(index, [entry("kept", scope, TEXT)]);
  await index.vector(entry("kept", scope, TEXT), "model", 0, [0.6, 0.8]);
  const real: MemorySearchBridge = { search: async (input: MemorySearchInput) => {
    const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
    try { return answerQuery(index, eligibility, input, [1, 0], "model").result; } finally { eligibility.close(); }
  } };
  return { index, real };
}
/** What the bot is told about the answer, besides the hits: every mark the real-store gate reads as "not a full search". */
const marks = (answer: Record<string, any>) => ({
  ids: (answer.hits ?? []).map((hit: any) => hit.id).sort(), partial: answer.partial ?? false, recallMode: answer.recallMode ?? null,
  missed: answer.missed ?? false, recentFallback: answer.recentFallback ?? false, coverageComplete: answer.coverageComplete ?? null,
  cursor: answer.nextCursor ?? null, note: answer.note ?? null,
});
const FULL = { ids: ["kept", "tail"], partial: false, recallMode: null, missed: false, recentFallback: false, coverageComplete: true, cursor: null, note: null };
const search = (bridge: MemorySearchBridge) => memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 20 }, accessOf(), bridge) as Promise<Record<string, any>>;

it("W1 the meaning search answers: the word hits and the saved-but-unindexed record come back as one full answer", async () => {
  const { index, real } = await store();
  try {
    expect(marks(await search(real))).toEqual(FULL);
  } finally { index!.close(); }
}, 120_000);

it("W2 the meaning search is down: the word index's answer is still full, never partial or keyword-mode", async () => {
  const { index } = await store();
  try {
    expect(marks(await search({ search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) }))).toEqual(FULL);
  } finally { index!.close(); }
}, 120_000);

it("W3 the meaning search never answers (cut off): the word index's answer is still full", async () => {
  const { index } = await store();
  try {
    expect(marks(await search({ search: () => new Promise<MemorySearchResult>(() => {}) }))).toEqual(FULL);
  } finally { index!.close(); }
}, 120_000);

it("W4 control: with no word index and no meaning search the keyword fallback still says what it is (partial, keyword, fallback)", async () => {
  const { real } = await store(false);
  const told = marks(await search(real));
  expect({ partial: told.partial, recallMode: told.recallMode, recentFallback: told.recentFallback, coverageComplete: told.coverageComplete })
    .toEqual({ partial: true, recallMode: "keyword", recentFallback: true, coverageComplete: false });
}, 120_000);

it("W5 an add-on never takes the place of a word hit: with more word hits than the limit, records the index has not taken yet stay out of the answer", async () => {
  // ASTRA/FABLE 86122dd4b3 (ranking High): that sha ranked the unindexed matches one-for-one with the BM25 list, so under the limit they
  // displaced word hits. Green on 581a8e1a08 (the base appends them too); RED on 86122dd4b3, the sha that introduced it.
  const { index } = await store();
  try {
    const scope = ensureScope("bot", "a"), crowd: IndexedMemory[] = [];
    for (let n = 0; n < 30; n++) { const id = `crowd-${String(n).padStart(2, "0")}`; addRecord(id, scope, `quiet boats ${n}`, true); crowd.push(entry(id, scope, `quiet boats ${n}`)); }
    await put(index!, crowd);
    for (let n = 0; n < 6; n++) addRecord(`fresh-${n}`, scope, TEXT, false);
    const down: MemorySearchBridge = { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) };
    const ask = async (): Promise<string[]> => ((await memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 10 }, accessOf(), down) as Record<string, any>).hits ?? []).map((hit: any) => String(hit.id));
    const withAddOns = await ask();
    // the same store with nothing unindexed: the word index's own top ten
    database().prepare("DELETE FROM memory_projection_receipts WHERE record_id='tail' OR record_id LIKE 'fresh-%'").run();
    database().prepare("DELETE FROM memory_record_lsn WHERE id='tail' OR id LIKE 'fresh-%'").run();
    database().prepare("UPDATE memory_records SET state='superseded' WHERE id='tail' OR id LIKE 'fresh-%'").run();
    clearMemorySearchCache();
    const wordsOnly = await ask();
    expect({ hits: wordsOnly.length, unindexedAnswered: wordsOnly.filter(id => id === "tail" || id.startsWith("fresh-")) }).toEqual({ hits: 10, unindexedAnswered: [] });
    expect(withAddOns).toEqual(wordsOnly);
  } finally { index!.close(); }
}, 120_000);

it("W6 a non-owner search reports an unverifiable add-on record and still returns a full word answer", async () => {
  // "tail" (unindexed, found by the scan of what the index has not taken) was written inside a revoke window still being walked on its
  // scope, so its read cannot be proven now (readable.ts MEMORY_REPLAY_LIMIT); "kept" (the word hit) was written before the window.
  // The meaning search is down here, so "tail" reaches the answer through the add-on scan alone.
  const { index } = await store();
  const down: MemorySearchBridge = { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) };
  try {
    const scope = ensureScope("bot", "a");
    database().prepare("INSERT OR REPLACE INTO memory_record_lsn(id,version,created_lsn) VALUES('kept',1,10)").run();
    database().prepare("INSERT OR REPLACE INTO memory_record_lsn(id,version,created_lsn) VALUES('tail',1,60)").run();
    database().prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,50,777)").run(scope);
    const answer = await search(down);
    expect({ ...marks(answer), unproven: answer.unproven ?? false }).toEqual({ ...FULL, ids: ["kept"], missed: true, unproven: false });
    // The same window over the word hit itself: until MAIN-RULING 2026-11-28T17:46:44Z (2) this was asserted as the word list's own cut
    // (ids [], partial, unproven). The ruling: "an unverifiable record is LEFT OUT (fail closed for that record only) and the search stays
    // FULL. One record that can't be checked may never mark the whole answer partial." Rows W9 below hold the new behaviour per site.
  } finally { index!.close(); }
}, 120_000);

it("W7 add-on reads never spend what the final read of a word hit needs: the word hit is still answered, full, when the add-on cannot afford its own read", async () => {
  // ASTRA :10110 (46d6829921): the scan of records the index has not taken yet reads "tail" on the same byte budget (and allowance) the final
  // read of "kept" pays from. "tail" is sized to leave less than one read of "kept" in the request's 8 MiB text budget: on 0b45c4cb2d its read
  // fit, the final read of "kept" then ran out of budget and the word hit was dropped, the answer partial and unproven. The add-on may spend
  // only half of what the word list's own final read leaves, so "tail" is cut (it only fails to be added) and "kept" stands.
  const { index } = await store();
  const down: MemorySearchBridge = { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) };
  try {
    const keptBytes = (database().prepare("SELECT octet_length(text) AS n FROM memory_records WHERE id='kept'").get() as { n: number }).n;
    // The scan of what the index has not taken reads "tail" once (T bytes), the add-on read of the ranked pass a second time, and the word hit
    // costs k: the add-on read fits (2T + k <= limit) and leaves less than one read of "kept" for the final pass (limit - 2T - k < k).
    const tailBytes = Math.floor(RECALL_TEXT_LIMIT / 2) - keptBytes + Math.floor(keptBytes / 4);
    const pad = " ".repeat(tailBytes - Buffer.byteLength(TEXT));
    database().prepare("UPDATE memory_records SET text=? WHERE id='tail'").run(`${TEXT}${pad}`);
    const answer = await search(down);
    expect({ ...marks(answer), unproven: answer.unproven ?? false }).toEqual({ ...FULL, ids: ["kept"], missed: true, unproven: false });
  } finally { index!.close(); }
}, 120_000);

it("W11 a meaning-only hit never takes the place of a word hit: with the limit filled by word hits, hits only the meaning search found stay out", async () => {
  // ASTRA :10199 / FABLE :10188 / OPUS :10192 (search.ts fused sort): a meaning-only hit ranked first by the helper scored 1/61 and outranked the
  // word list's second hit (1/62), so under the limit it pushed a BM25 hit out of the answer. BM25 primary: the word list stands; meaning-only
  // hits come after it and fill only what it leaves under the limit. Entered through the bot's tool route with the helper's real answer.
  const { index, real } = await store();
  try {
    const scope = ensureScope("bot", "a"), words: IndexedMemory[] = [], meaning: IndexedMemory[] = [];
    for (let n = 0; n < 4; n++) { const id = `word-${n}`; addRecord(id, scope, `quiet quay boats ${n}`, true); words.push(entry(id, scope, `quiet quay boats ${n}`)); }
    for (let n = 0; n < 4; n++) { const id = `idea-${n}`; addRecord(id, scope, `harbour vessels number ${n}`, true); meaning.push(entry(id, scope, `harbour vessels number ${n}`)); }
    // a fifth word hit, ranked below the limit by BM25 (long text), that the meaning search ranks first: boosting it by its meaning rank would
    // lift it over a word hit BM25 ranked above it, and the limit would then cut that one
    const late = entry("word-late", scope, `quiet quay boats ${"filler ".repeat(60)}`);
    addRecord("word-late", scope, late.text, true); words.push(late);
    await put(index!, [...words, ...meaning]);
    await index!.vector(late, "model", 0, [1, 0]);
    for (const w of words.filter(w => w.id !== "word-late")) await index!.vector(w, "model", 0, [0, 1]);
    for (const m of meaning) await index!.vector(m, "model", 0, [1, 0]);
    // the word list holds six records (kept, word-0..3, word-late); limit 4 is filled by word hits alone, so the answer must be the word list's own top four
    const ask = async (bridge: MemorySearchBridge) => ((await memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 4 }, accessOf(), bridge) as Record<string, any>).hits ?? []).map((hit: any) => String(hit.id));
    const down: MemorySearchBridge = { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) };
    const wordsOnly = await ask(down);
    clearMemorySearchCache();
    const withMeaning = await ask(real);
    expect({ words: wordsOnly.length, meaningOnly: wordsOnly.filter((id: string) => id.startsWith("idea-")).length }).toEqual({ words: 4, meaningOnly: 0 });
    expect(withMeaning).toEqual(wordsOnly);
  } finally { index!.close(); }
}, 120_000);

it("W8 a word hit the meaning search scored low stays in the answer: a stronger meaning score on another record never removes it", async () => {
  // MEMADVISOR-1024 cause 3 / MAIN seat line r5: on 0b45c4cb2d a word hit was protected from the meaning band only while it had no vector.
  // "kept" has one (0.6 against the query); "near" shares no word with the query and scores 1.0, so 0.6 falls under the band (0.8 of the
  // best) and, its words being shared with "tail", the base dropped the word index's own hit from the answer.
  const { index, real } = await store();
  try {
    const scope = ensureScope("bot", "a");
    addRecord("near", scope, "calm harbour vessels", true);
    await put(index!, [entry("near", scope, "calm harbour vessels")]);
    await index!.vector(entry("near", scope, "calm harbour vessels"), "model", 0, [1, 0]);
    const answer = await search(real);
    const scored = Object.fromEntries((answer.hits ?? []).map((hit: any) => [hit.id, typeof hit.similarity === "number" ? Math.round(hit.similarity * 10) / 10 : null]));
    expect({ ...marks(answer), scored }).toEqual({ ...FULL, ids: ["kept", "near", "tail"], scored: { kept: 0.6, near: 1, tail: null } });
  } finally { index!.close(); }
}, 120_000);

it("W8b the same on the turn's own recall (buildMemoryBundle, what index.ts calls for a turn): the low-scored word hit is in the bundle", async () => {
  const { index, real } = await store();
  try {
    const scope = ensureScope("bot", "a");
    addRecord("near", scope, "calm harbour vessels", true);
    await put(index!, [entry("near", scope, "calm harbour vessels")]);
    await index!.vector(entry("near", scope, "calm harbour vessels"), "model", 0, [1, 0]);
    const built = await buildMemoryBundle(QUERY, accessOf(), real, { allowance: recallBudget() });
    const carried = new Set<string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (!value || typeof value !== "object") return;
      const id = (value as { id?: unknown }).id;
      if (typeof id === "string" && ["kept", "near", "tail"].includes(id)) carried.add(id);
      Object.values(value).forEach(walk);
    };
    walk(built);
    expect([...carried].sort()).toEqual(["kept", "near", "tail"]);
  } finally { index!.close(); }
}, 120_000);

// MAIN-RULING 2026-11-28T17:46:44Z (2): "an unverifiable record is LEFT OUT (fail closed for that record only) and the search stays FULL.
// One record that can't be checked may never mark the whole answer partial." One row per place a record's own read gives up
// (readable.ts MEMORY_REPLAY_LIMIT, caught at search.ts hydrate): "kept" is the word hit that cannot be checked, "sib" a word hit that can.
// On 09df7139e6 every row answered partial + missed + unproven (the gate's forgotten / corrected rows: "record check could not finish").
// Each row first shows "kept" answered (after `ready`, the row's fixture while it can still be read), then makes only its check unable to finish.
const UNVERIFIABLE: Array<[string, (scope: string) => void, ((scope: string) => void)?]> = [
  ["a revoke walk still pending over the record (readable.ts: a refusal reached with the allowance used up)", scope => {
    database().prepare("INSERT OR REPLACE INTO memory_record_lsn(id,version,created_lsn) VALUES('kept',1,60)").run();
    database().prepare("INSERT OR REPLACE INTO memory_record_lsn(id,version,created_lsn) VALUES('sib',1,10)").run();
    database().prepare("INSERT OR REPLACE INTO memory_record_lsn(id,version,created_lsn) VALUES('tail',1,10)").run();
    database().prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES(?,50,777)").run(scope);
  }],
  ["the record's own text is larger than one request may read (readable.ts: the text read is not paid for)", () => {
    database().prepare("UPDATE memory_records SET text=? WHERE id='kept'").run(`${TEXT}${" ".repeat(RECALL_TEXT_LIMIT)}`);
  }],
  ["a line the record rests on is larger than one request may read (readable.ts: the source read is not paid for)", () => {
    database().prepare("UPDATE memory_source_versions SET payload=? WHERE source_id='big-source'").run(JSON.stringify({ text: `${TEXT}${" ".repeat(RECALL_TEXT_LIMIT)}` }));
  }, scope => {
    database().prepare("INSERT INTO memory_sources VALUES('big-source',?,NULL,NULL,NULL,1,'h','text','owner','recorded',NULL,'active')").run(scope);
    database().prepare("INSERT INTO memory_source_versions VALUES('big-source',1,'h',?,1)").run(JSON.stringify({ text: TEXT }));
    database().prepare("INSERT INTO memory_evidence VALUES('kept',1,'big-source',1,0,5)").run();
  }],
];
const DOWN: MemorySearchBridge = { search: () => Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")) };
async function unverifiable(arrange: (scope: string) => void, ready?: (scope: string) => void) {
  const made = await store();
  const scope = ensureScope("bot", "a");
  addRecord("sib", scope, "quiet quay boats in the harbour", true);
  await put(made.index!, [entry("sib", scope, "quiet quay boats in the harbour")]);
  ready?.(scope);
  // setup check, the same on every sha: while its check can finish, "kept" is answered
  expect(marks(await search(DOWN)).ids).toEqual(["kept", "sib", "tail"]);
  clearMemorySearchCache();
  arrange(scope);
  return made;
}

it.each(UNVERIFIABLE)("W9 a word hit that cannot be checked is left out and the search stays full (memory_search): %s", async (_site, arrange, ready) => {
  const { index } = await unverifiable(arrange, ready);
  try {
    const answer = await search(DOWN);
    expect({ ...marks(answer), unproven: answer.unproven ?? false, degradedReason: answer.degradedReason ?? null })
      .toEqual({ ...FULL, ids: ["sib", "tail"], missed: true, unproven: false, degradedReason: "semantic-skipped" });
  } finally { index!.close(); }
}, 120_000);

it.each(UNVERIFIABLE)("W9b the same on the turn's own recall (buildMemoryBundle): the turn is not told its recall was cut: %s", async (_site, arrange, ready) => {
  const { index } = await unverifiable(arrange, ready);
  try {
    const built = await buildMemoryBundle(QUERY, accessOf(), DOWN, { allowance: recallBudget() }) as Record<string, any>;
    const carried = (built.recordVersions as Array<{ id: string }>).map(record => record.id).filter(id => ["kept", "sib", "tail"].includes(id)).sort();
    expect({ carried, recallPartial: built.recallPartial ?? false }).toEqual({ carried: ["sib", "tail"], recallPartial: false });
  } finally { index!.close(); }
}, 120_000);

/** 30 more word hits than "kept" (so the word list alone fills any answer here) and "near", which only the meaning search finds, with the best score. */
async function crowded() {
  const made = await store();
  const scope = ensureScope("bot", "a"), crowd: IndexedMemory[] = [];
  for (let n = 0; n < 30; n++) { const id = `crowd-${String(n).padStart(2, "0")}`; addRecord(id, scope, `quiet boats ${n}`, true); crowd.push(entry(id, scope, `quiet boats ${n}`)); }
  await put(made.index!, crowd);
  addRecord("near", scope, "calm harbour vessels", true);
  await put(made.index!, [entry("near", scope, "calm harbour vessels")]);
  await made.index!.vector(entry("near", scope, "calm harbour vessels"), "model", 0, [1, 0]);
  database().prepare("DELETE FROM memory_projection_receipts WHERE record_id='tail'").run();
  database().prepare("UPDATE memory_records SET state='superseded' WHERE id='tail'").run();
  return made;
}

it("W10 a hit only the meaning search found never takes the place of a word hit: with more word hits than the limit the answer is the word index's own", async () => {
  // Carried High on 09df7139e6 (FIXR :10291 (1), OPUS :10299, FABLE :10300; owner of the ranking = this lane): the meaning list was sorted
  // into the word list by fused position, so "near" (first of the meaning list, not a word hit) took a place among the first ten and the
  // tenth word hit was not answered. W8 holds the other half: with room under the limit the meaning-only hit IS added.
  const { index, real } = await crowded();
  try {
    const ask = async (bridge: MemorySearchBridge): Promise<string[]> => ((await memoryAgentRoute("/api/internal/memory/search", { query: QUERY, limit: 10 }, accessOf(), bridge) as Record<string, any>).hits ?? []).map((hit: any) => String(hit.id));
    const wordsOnly = await ask(DOWN);
    clearMemorySearchCache();
    const withMeaning = await ask(real);
    expect(wordsOnly).toHaveLength(10);
    expect(withMeaning.slice().sort()).toEqual(wordsOnly.slice().sort());
  } finally { index!.close(); }
}, 120_000);

it("W10b the same on the turn's own recall (buildMemoryBundle, limit 20): the meaning-only hit takes no word hit's place", async () => {
  const { index, real } = await crowded();
  try {
    const carriedBy = async (bridge: MemorySearchBridge): Promise<string[]> => {
      const built = await buildMemoryBundle(QUERY, accessOf(), bridge, { allowance: recallBudget() }) as Record<string, any>;
      return (built.recordVersions as Array<{ id: string }>).map(record => record.id).sort();
    };
    const wordsOnly = await carriedBy(DOWN);
    clearMemorySearchCache();
    const withMeaning = await carriedBy(real);
    expect(wordsOnly.length).toBeGreaterThanOrEqual(10);
    expect(withMeaning).toEqual(wordsOnly);
  } finally { index!.close(); }
}, 120_000);

it("W12 when the request's allowance is used up, the records it could not read are a cut of the search and the answer says partial (ASTRA :10391)", async () => {
  // The other side of W9: one record that cannot be checked is left out and the search stays full, but once the request itself has no room
  // every later read refuses the same way, and that answer must not read as full. One node pays for one record's first evidence page here.
  // Called on searchMemory because memory_search builds its own allowance (routes.ts) and a test cannot make that one small.
  const { index } = await crowded();
  try {
    const answer = await searchMemory(QUERY, accessOf(), DOWN, { allowance: LineageAllowance.tool(1), caller: "tool", limit: 10 }) as Record<string, any>;
    expect({ fewer: (answer.hits ?? []).length < 10, partial: answer.partial ?? false, missed: answer.missed ?? false }).toEqual({ fewer: true, partial: true, missed: true });
  } finally { index!.close(); }
}, 120_000);

it("W12b the same when the request's byte budget is used up: the records it could not read are a cut of the search and the answer says partial (ASTRA :10391)", async () => {
  // readable.ts:128 refuses every text read once the request's 8 MiB are spent. Unlike W9's one oversized record, no later record can be read.
  const { index } = await crowded();
  try {
    const spent = new RecallWorkBudget(8192);
    spent.bytes = RECALL_TEXT_LIMIT;
    const answer = await searchMemory(QUERY, accessOf(), DOWN, { allowance: recallBudget(), workBudget: spent, caller: "tool", limit: 10 }) as Record<string, any>;
    expect({ fewer: (answer.hits ?? []).length < 10, partial: answer.partial ?? false, missed: answer.missed ?? false }).toEqual({ fewer: true, partial: true, missed: true });
  } finally { index!.close(); }
}, 120_000);

// q1024-memfinal, MAIN-RULING 2026-11-29T00:45:02Z (1) over MAIN-RULING local-memory-budget: in the owner's OWN turn the request allowance and
// the byte budget never drop or hide a found hit. W12 / W12b above stay as they are for every other reader (no ownerTurn: the caps hold).
// Called on searchMemory for W12's reason: memory_search builds its own allowance (routes.ts) and a test cannot make that one small.
it("W13 the owner's own turn: a request allowance that is used up drops no found hit, and the answer is a full one", async () => {
  const { index } = await crowded();
  try {
    const answer = await searchMemory(QUERY, accessOf(), DOWN, { allowance: LineageAllowance.tool(1), caller: "tool", limit: 10, ownerTurn: true }) as Record<string, any>;
    expect({ hits: (answer.hits ?? []).length, partial: answer.partial ?? false, missed: answer.missed ?? false }).toEqual({ hits: 10, partial: false, missed: false });
  } finally { index!.close(); }
}, 120_000);

it("W13b the owner's own turn: a request byte budget that is used up drops no found hit, and the answer is a full one", async () => {
  const { index } = await crowded();
  try {
    const spent = new RecallWorkBudget(8192);
    spent.bytes = RECALL_TEXT_LIMIT;
    const answer = await searchMemory(QUERY, accessOf(), DOWN, { allowance: recallBudget(), workBudget: spent, caller: "tool", limit: 10, ownerTurn: true }) as Record<string, any>;
    expect({ hits: (answer.hits ?? []).length, partial: answer.partial ?? false, missed: answer.missed ?? false }).toEqual({ hits: 10, partial: false, missed: false });
  } finally { index!.close(); }
}, 120_000);

it("W13c the owner's own turn: a request with no reads left to count (the work budget) drops no found hit either", async () => {
  const { index } = await crowded();
  try {
    const answer = await searchMemory(QUERY, accessOf(), DOWN, { allowance: recallBudget(), workBudget: new RecallWorkBudget(4), caller: "tool", limit: 10, ownerTurn: true }) as Record<string, any>;
    expect({ hits: (answer.hits ?? []).length, partial: answer.partial ?? false, missed: answer.missed ?? false }).toEqual({ hits: 10, partial: false, missed: false });
  } finally { index!.close(); }
}, 120_000);

it("W13d the owner's own turn, the turn's own recall frame (buildMemoryBundle): a proof allowance or frame byte budget that is used up leaves no found hit out", async () => {
  // ASTRA pre-check pass 1 on f0cbe3513c: the frame read the search's hits again on ONE shared allowance and byte budget (bundle.ts), so a
  // hit the search found was left out of the frame once earlier hits had spent it. One node pays for one record's first evidence page.
  const { index } = await crowded();
  try {
    const carriedBy = async (options: Record<string, unknown>): Promise<string[]> => {
      clearMemorySearchCache();
      const built = await buildMemoryBundle(QUERY, accessOf(), DOWN, { allowance: recallBudget(), ownerTurn: true, ...options } as Parameters<typeof buildMemoryBundle>[3]) as Record<string, any>;
      return (built.recordVersions as Array<{ id: string }>).map(record => record.id).sort();
    };
    const roomy = await carriedBy({});
    expect(roomy.length, "setup: the frame carries the word hits when nothing is spent").toBeGreaterThanOrEqual(10);
    expect(await carriedBy({ recallProofAllowance: LineageAllowance.tool(1) })).toEqual(roomy);
  } finally { index!.close(); }
}, 120_000);

it("W13e control: for a reader that is not in the owner's own turn the frame's proof allowance still cuts (the caps stay for shared audiences)", async () => {
  const { index } = await crowded();
  try {
    const carriedBy = async (options: Record<string, unknown>): Promise<string[]> => {
      clearMemorySearchCache();
      const built = await buildMemoryBundle(QUERY, accessOf(), DOWN, { allowance: recallBudget(), ...options } as Parameters<typeof buildMemoryBundle>[3]) as Record<string, any>;
      return (built.recordVersions as Array<{ id: string }>).map(record => record.id).sort();
    };
    const roomy = await carriedBy({});
    expect((await carriedBy({ recallProofAllowance: LineageAllowance.tool(1) })).length).toBeLessThan(roomy.length);
  } finally { index!.close(); }
}, 120_000);
