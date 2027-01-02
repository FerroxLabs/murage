// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Msearch review round 6 (lanes/msearch-review/r6/REPORT.md, BLOCK on d25523046). Every test here failed on that head.
//  P1  denied populations decided hits and coverage: the index ranked and limited records no reader can read;
//  P1  an expired revalidation advanced the revision stamp and returned records it had not read again;
//  P2  the word scan restarted at every write, had no deadline, and an expanding tail could prolong it;
//  P2  the recent fallback cut to 128 matches before authorization.
import { openTestIndex, put, workerTick } from "./testing/open-index.ts";
import { DatabaseSync } from "node:sqlite";
import v8 from "node:v8";
import vm from "node:vm";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { type MemoryIndex, type IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader, lexicalPageSliced } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { readableMemoryRecord } from "./readable.ts";
import { recentMemoryHits } from "./recent.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, searchMemory, setAuthorizeSliceMsForTest, TOOL_SEARCH_BUDGET_MS, type MemorySearchBridge } from "./search.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { enforceBudget } from "../testing/timing.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }, { id: "b", threadId: "thread-b", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const QUERY = "harbour lantern";
const TEXT = "harbour lantern notes for the Friday review of the long quiet quay and its many lights";

beforeEach(() => {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
});
afterEach(() => { closeMemoryIndexReader(); });

function accessOf(bot = "a", thread = "thread-a"): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin(bot, thread);
  const token = registry.mint({ botId: bot, threadId: thread, generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
const entry = (id: string, scopeId: string, text: string): IndexedMemory => ({ id, version: 1, scopeId, text, deleted: false });
function addRecord(id: string, scope: string, text: string, assertion: string, status = "indexed", state = "active") {
  database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,?,?,1,0,NULL,NULL,0)").run(id, scope, text, assertion, state);
  database().prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,?,'indexed',NULL)").run(id, status);
}
const readable = (id: string, scope: string, text = TEXT, status = "indexed") => addRecord(id, scope, text, "owner-statement", status);
/** Derived directly from a record that has since been forgotten: the index query spares it. */
function deniedByAncestry(id: string, scope: string, text = TEXT, status = "indexed") {
  const db = database();
  if (!db.prepare("SELECT 1 FROM memory_records WHERE id='p-forgotten'").get()) {
    db.prepare("INSERT INTO memory_records VALUES('p-forgotten',1,?,'fact','gone','owner-statement','deleted',1,0,NULL,NULL,0)").run(scope);
    db.prepare("INSERT INTO memory_tombstones VALUES('t-p-forgotten','record','p-forgotten',NULL,NULL,1,'owner-forget',0)").run();
  }
  addRecord(id, scope, text, "owner-statement", status);
  db.prepare("INSERT INTO memory_derivations VALUES('p-forgotten',1,?,1)").run(id);
}
/** Derived from a record that is fine, itself derived from one that was forgotten: only the walk (a full read) refuses it. */
function deniedByWalk(id: string, scope: string, text = TEXT, status = "indexed") {
  const db = database();
  if (!db.prepare("SELECT 1 FROM memory_records WHERE id='p-middle'").get()) {
    deniedByAncestry("p-top", scope, "other words");
    readable("p-middle", scope, "other words");
    db.prepare("INSERT INTO memory_derivations VALUES('p-top',1,'p-middle',1)").run();
  }
  addRecord(id, scope, text, "owner-statement", status);
  db.prepare("INSERT INTO memory_derivations VALUES('p-middle',1,?,1)").run(id);
}
async function world(records: IndexedMemory[]) {
  closeMemoryIndexReader(); clearMemorySearchCache();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  await seedRows(index, records);
  return index;
}
/** A complete pre-MEMW corpus, rather than asking the new writer to ingest
 * past its deliberate merge-floor freeze. This is fixture construction only:
 * one closed offline database, then the real checked open before any recall. */
async function inheritedWorld(records: IndexedMemory[]) {
  closeMemoryIndexReader(); clearMemorySearchCache();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const db = new DatabaseSync(INDEX_PATH());
  try {
    db.exec(`CREATE TABLE entries(id TEXT NOT NULL,version INTEGER NOT NULL,scope_id TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,version));
      CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61');
      CREATE TABLE vectors(id TEXT NOT NULL,version INTEGER NOT NULL,model TEXT NOT NULL,part INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(id,version,model,part));
      CREATE TABLE index_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE lexical_keys(id TEXT NOT NULL,version INTEGER NOT NULL,fts_rowid INTEGER NOT NULL UNIQUE,PRIMARY KEY(id,version));`);
    const row = db.prepare("INSERT INTO entries VALUES(?,?,?,?)"), word = db.prepare("INSERT INTO lexical(id,version,text) VALUES(?,?,?)"), key = db.prepare("INSERT INTO lexical_keys VALUES(?,?,?)");
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const record of records) {
        row.run(record.id,record.version,record.scopeId,record.text);
        const written = word.run(record.id,record.version,record.text);
        key.run(record.id,record.version,written.lastInsertRowid);
      }
      db.exec("INSERT INTO index_meta VALUES('lexical_keys_complete','1'); COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    expect(db.prepare("SELECT count(*) AS n FROM entries").get()!.n).toBe(records.length);
    expect(db.prepare("SELECT count(*) AS n FROM lexical").get()!.n).toBe(records.length);
  } finally { db.close(); }
  const index = await openTestIndex(INDEX_PATH());
  index.prepareModel("model");
  // An inherited lexical corpus owes the postings backfill. Finish that real
  // checked work before asking an unhurried read to prove complete coverage.
  while (index.postingsOwed()) {
    const step = await index.fillPostings({maxRows:512,maxMs:25});
    if (step.busy) await workerTick(index);
    await index.sealAndTruncate();
    if (index.stopInfo()) throw new Error("inherited recall fixture stopped during postings fill");
  }
  expect(index.postingsOwed()).toBe(false);
  return index;
}
const emptyBridge: MemorySearchBridge = { search: async () => ({ hits: [], vectorRows: 0, coverageComplete: true }) };
function collectGarbage() { v8.setFlagsFromString("--expose-gc"); (vm.runInNewContext("gc") as () => void)(); }
const bulk = (work: () => void) => { database().exec("BEGIN"); try { work(); } finally { database().exec("COMMIT"); } };
/** The event loop while `work` runs: every gap between two 1 ms ticks. */
async function measured<T>(work: () => Promise<T>) {
  const gaps: number[] = [];
  let last = performance.now();
  const ticker = setInterval(() => { const now = performance.now(); gaps.push(now - last); last = now; }, 1);
  last = performance.now();
  const started = performance.now();
  try {
    const value = await work();
    const sorted = [...gaps].sort((a, b) => a - b);
    return { value, longest: sorted.at(-1) ?? 0, p99: sorted[Math.floor(0.99 * (sorted.length - 1))] ?? 0, ms: performance.now() - started };
  } finally { clearInterval(ticker); }
}
/** The loop stays free: the slices are short (p99 under 30 ms on every OS) and no single stall passes the OS's ceiling. Measured on
 * hosted runners (CI 39361520531, 1 ms ticks over the whole search): p99 15.6-16.2 ms Linux, 16.1-21.7 ms macOS, 17.9-22.0 ms
 * Windows; the longest gap 26.6-35.0 ms Linux, 27.0-37.5 ms Windows, and 44-63 ms on the 3-core macOS VM, where one tick in a few
 * hundred lands on a scheduler pause (nightly 39345477364, CI 39357825825) while its p99 matches Linux. */
const LONGEST_STALL_MS = process.platform === "darwin" ? 100 : 50;
/** GitHub-hosted runners share their cores and disk, and the one stall they add is an off-CPU wait inside the cold index open, identical
 * since bc70f1a630 (q1025-nightlyfix2 :14173, MAIN-RULING :14185/:14340): these two bounds go through the shared hosted-runner rule
 * (server/testing/timing.ts enforceBudget). Every other assertion of these tests runs on every runner. */
function expectLoopFree(run: { longest: number; p99: number }): void {
  enforceBudget(`msearch-r6 loop p99 ${run.p99.toFixed(1)} ms (bound 30), longest ${run.longest.toFixed(1)} ms (bound ${LONGEST_STALL_MS})`, () => {
    expect(run.p99).toBeLessThan(30);
    expect(run.longest).toBeLessThan(LONGEST_STALL_MS);
  });
}

describe("P1: a population no reader can read decides nothing the reader sees", () => {
  /** 10 readable records, and (with `denied`) 99,990 records refused by state, by a forgotten record, or by scope. Each denied
   * record is still in the word index (the index lags the authoritative tables, as it does after a forget). */
  async function fixture(denied: boolean, count = 99_990) {
    const scope = ensureScope("bot", "a"), foreign = ensureScope("bot", "b");
    const records: IndexedMemory[] = [];
    for (let n = 0; n < 10; n++) { const id = `z-kept-${n}`; readable(id, scope); records.push(entry(id, scope, TEXT)); }
    if (denied) {
      bulk(() => {
        for (let n = 0; n < count; n++) {
          const id = `a-denied-${String(n).padStart(6, "0")}`;
          switch (n % 4) {
            case 0: addRecord(id, scope, TEXT, "owner-statement", "indexed", "deleted"); break;
            case 1: addRecord(id, scope, TEXT, "owner-statement"); database().prepare("INSERT INTO memory_tombstones VALUES(?,'record',?,NULL,NULL,1,'owner-forget',0)").run(`t-${id}`, id); break;
            case 2: addRecord(id, foreign, TEXT, "owner-statement"); break;
            default: deniedByAncestry(id, scope);
          }
          records.push(entry(id, n % 4 === 2 ? foreign : scope, TEXT));
        }
      });
    }
    (await (records.length > 5_000 ? inheritedWorld(records) : world(records))).close();
  }
  const KEPT = Array.from({ length: 10 }, (_, n) => `z-kept-${n}`);
  /** What the crowded search must answer. Stepping 75,000 denied matches newest first takes 0.3 s on a Linux runner and 2.3-2.5 s on
   * the shared 3-core macOS runner, so there the search deadline (TOOL_SEARCH_BUDGET_MS) can end the scan before it reaches the ten
   * (nightly 41762613336, 41803666934). A cut answer must say so: partial, never complete, and only readable records in it. An
   * uncut answer is all ten, with nothing degraded. Returns whether the answer was cut. */
  function expectCrowdedAnswer(answer: Awaited<ReturnType<typeof searchMemory>>): boolean {
    expect(JSON.stringify(answer)).not.toContain("denied");
    if (answer.partial === true) {
      expect(answer.coverageComplete).toBe(false);
      for (const hit of answer.hits) expect(KEPT).toContain(hit.id);
      return true;
    }
    expect(answer.hits.map(hit => hit.id).sort()).toEqual(KEPT);
    expect(answer).not.toHaveProperty("degradedReason");
    return false;
  }

  it("a search the deadline cuts (a fake clock past TOOL_SEARCH_BUDGET_MS) says partial and incomplete; with no deadline the scan keeps exactly the ten", async () => {
    await fixture(true, 2_000);
    const access = accessOf();
    // The search reads its deadline from Date.now() once, then the scan checks it before every chunk: every later reading is past it.
    const realNow = Date.now.bind(Date);
    let readings = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + (readings++ === 0 ? 0 : TOOL_SEARCH_BUDGET_MS + 1));
    let cut: Awaited<ReturnType<typeof searchMemory>>;
    try {
      cut = await searchMemory(QUERY, access, emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 });
    } finally { clock.mockRestore(); }
    expect(readings).toBeGreaterThan(1);
    expect(cut.partial).toBe(true);
    expect(cut.coverageComplete).toBe(false);
    expect(cut.degradedReason).toMatch(/^MEMORY_RECALL_(PARTIAL|UNAVAILABLE)$/);
    expect(expectCrowdedAnswer(cut)).toBe(true);
    // No deadline: the same scan reads every match and keeps exactly the ten readable records, complete; so does an uncut search.
    clearMemorySearchCache();
    const unhurried = await lexicalPageSliced(QUERY, [ensureScope("bot", "a")], 50, 0, undefined, { eligible: true });
    expect(unhurried?.hits.map(hit => hit.id).sort()).toEqual(KEPT);
    expect(unhurried).not.toHaveProperty("partial");
    clearMemorySearchCache();
    const whole = await searchMemory(QUERY, accessOf(), emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 });
    expect(expectCrowdedAnswer(whole)).toBe(false);
  }, 120_000);

  it("99,990 records denied by state, forgetting, scope and a forgotten parent leave all ten readable hits, identical to the corpus without them, with the loop free", { tags: ["nightly"], timeout: 300_000 }, async () => {
    // The checked writer makes fixture construction asynchronous. Finish it
    // before measuring recall; background seeding is not part of a search.
    await fixture(true);
    // Admission (fixtureMemoryAccess builds the reader's recall view over every record, synchronously) is fixture work, done before the
    // settle and the measured search as recall-access-fixture.ts says; production builds that view off the loop (prepareRecallContext).
    const access = accessOf();
    await new Promise(resolve => setTimeout(resolve, 500)); collectGarbage();
    const crowded = await measured(() => searchMemory(QUERY, access, emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 }));
    console.log(`R6-100K-STATE max event-loop stall ${Math.round(crowded.longest * 10) / 10} ms (p99 ${Math.round(crowded.p99 * 10) / 10}), ${Math.round(crowded.ms)} ms, hits ${crowded.value.hits.length}, partial ${String(crowded.value.partial ?? false)}`);
    expectLoopFree(crowded);
    // What the denied population decides is fixed by work, not by the clock: the same scan with no deadline reads every match and
    // keeps exactly the ten readable records, complete. It runs after the search so its cached window cannot answer the search.
    const unhurried = await lexicalPageSliced(QUERY, [ensureScope("bot", "a")], 50, 0, undefined, { eligible: true });
    expect(unhurried?.hits.map(hit => hit.id).sort()).toEqual(KEPT);
    expect(unhurried).not.toHaveProperty("partial");
    if (expectCrowdedAnswer(crowded.value)) return;
    closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
    removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    reconcileMemoryRoster(ROSTER); setMemoryMode("active");
    await fixture(false);
    const alone = await searchMemory(QUERY, accessOf(), emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 });
    const plain = (answer: typeof alone) => JSON.parse(JSON.stringify(answer).replace(/"scopeId":"[^"]*"/g, '"scopeId":"S"'));
    expect(plain(crowded.value)).toEqual(plain(alone));
  });

  it("99,990 records only a two-step ancestry refuses (no query can spare them): the readable hits are all returned inside the limit, or the answer says it is partial", { tags: ["nightly"], timeout: 300_000 }, async () => {
    const scope = ensureScope("bot", "a");
    await (async () => {
      const records: IndexedMemory[] = [];
      for (let n = 0; n < 10; n++) { const id = `z-kept-${n}`; readable(id, scope); records.push(entry(id, scope, TEXT)); }
      bulk(() => { for (let n = 0; n < 99_990; n++) { const id = `a-denied-${String(n).padStart(6, "0")}`; deniedByWalk(id, scope); records.push(entry(id, scope, TEXT)); } });
      (await inheritedWorld(records)).close();
    })();
    const access = accessOf(); // fixture admission, before the settle and the measured search (as above)
    await new Promise(resolve => setTimeout(resolve, 500)); collectGarbage();
    const run = await measured(() => searchMemory(QUERY, access, emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20 }));
    const answer = run.value;
    console.log(`R6-100K-ANCESTRY max event-loop stall ${Math.round(run.longest * 10) / 10} ms (p99 ${Math.round(run.p99 * 10) / 10}), ${Math.round(run.ms)} ms, hits ${answer.hits.length}, partial ${String(answer.partial ?? false)}`);
    expectLoopFree(run);
    expect(run.ms).toBeLessThan(6000);
    expect(JSON.stringify(answer)).not.toContain("denied");
    if (answer.hits.length === 10) expect(answer.hits.map(hit => hit.id).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `z-kept-${n}`));
    // Not all ten: the answer says it is incomplete, cut at its deadline (partial) or past the newest matches it may read (bounded; since the
    // scoped postings, msearch2 r2c, the walk reaches that bound well inside the deadline).
    else { expect(answer.partial === true || answer.note !== undefined).toBe(true); expect(answer.coverageComplete).toBe(false); }
  });

  // q1025-nightlyfix2 r5: the ancestry row's longest stall (51.7-59.2 ms in 3 of 10 runs) was the search's first stretch: its start and its first
  // word page ran straight into the first authorization step with no release in between (the helper and the page answer as promises), and the
  // step's clock started only after the page.
  it("a first word page that leaves the loop held as long as one authorization step may hold it is followed by a release before any record is read", async () => {
    const scope = ensureScope("bot", "a");
    const records: IndexedMemory[] = [];
    for (let n = 0; n < 10; n++) { const id = `z-kept-${n}`; readable(id, scope); records.push(entry(id, scope, TEXT)); }
    (await inheritedWorld(records)).close();
    let released = false;
    const releasedAtRead: boolean[] = [];
    // every record read is timed on the search's allowance (readable.ts readableMemoryRecord): note, at each, whether the loop was released
    const allowance = LineageAllowance.tool(1_000_000_000), timed = allowance.timed.bind(allowance);
    allowance.timed = <T>(work: () => T): T => { releasedAtRead.push(released); return timed(work); };
    const answer = await searchMemory(QUERY, accessOf(), emptyBridge, { allowance, caller: "tool", limit: 20,
      lexical: async (q, _scopes, limit, offset) => {
        const page = await lexicalPageSliced(q, [scope], limit, offset, undefined, { eligible: true });
        // the real page, then the loop held 10 ms more with no release (AUTHORIZE_STEP_MS is 8): what the search's start and a slow first page cost
        const until = performance.now() + 10;
        while (performance.now() < until) { /* held */ }
        setImmediate(() => { released = true; });
        return page;
      } });
    expect(answer.hits.map(hit => hit.id).sort()).toEqual(Array.from({ length: 10 }, (_, n) => `z-kept-${n}`));
    expect(releasedAtRead.length).toBeGreaterThan(0);
    expect(releasedAtRead[0], "the first records were read on a loop the search had held since its start, with no release").toBe(true);
  });

  it("the index query never refuses a record readableMemoryRecord accepts (evidence, sources, tombstones, history), and refuses the ones nobody can read", async () => {
    const db = database(), scope = ensureScope("bot", "a");
    const source = (id: string, state = "active", revisions = 1) => {
      db.prepare("INSERT INTO memory_sources VALUES(?,?,NULL,NULL,NULL,?,'hash','message','user','succeeded',NULL,?)").run(id, scope, revisions, state);
      for (let n = 1; n <= revisions; n++) db.prepare("INSERT INTO memory_source_versions VALUES(?,?,'hash',?,1)").run(id, n, JSON.stringify({ text: "harbour lantern evidence text", occurredAt: 1 }));
    };
    const cited = (id: string, sourceId: string, revision: number, state = "active") => {
      db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'tool-observation',?,1,0,NULL,NULL,0)").run(id, scope, TEXT, state);
      db.prepare("INSERT INTO memory_evidence VALUES(?,1,?,?,0,10)").run(id, sourceId, revision);
    };
    source("s-ok"); cited("good", "s-ok", 1);
    source("s-deleted", "deleted"); cited("deleted-source", "s-deleted", 1);
    source("s-edited", "active", 2); cited("stale-revision", "s-edited", 1);
    source("s-tomb"); cited("tombstoned-source", "s-tomb", 1);
    db.prepare("INSERT INTO memory_tombstones VALUES('t-s','source','s-tomb',NULL,NULL,1,'owner-forget',0)").run();
    source("s-arch"); cited("archived", "s-arch", 1, "archived");
    addRecord("owner", scope, TEXT, "owner-statement");
    addRecord("forgotten", scope, TEXT, "owner-statement");
    db.prepare("INSERT INTO memory_tombstones VALUES('t-f','record','forgotten',NULL,NULL,1,'owner-forget',0)").run();
    addRecord("no-evidence", scope, TEXT, "tool-observation");
    const ids = ["good", "deleted-source", "stale-revision", "tombstoned-source", "archived", "owner", "forgotten", "no-evidence"];
    (await world(ids.map(id => entry(id, scope, TEXT)))).close();
    const access = accessOf();
    for (const mode of ["current", "historical"] as const) {
      const page = await lexicalPageSliced(QUERY, access.scopeIds, 50, 0, undefined, { eligible: true, historical: mode === "historical" });
      const returned = new Set(page!.hits.map(hit => hit.id));
      for (const id of ids) {
        const accepted = typeof readableMemoryRecord(id, 1, access, { allowance: LineageAllowance.tool(1_000_000_000), mode, agent: true }) !== "string";
        if (accepted) expect({ mode, id, returned: returned.has(id) }).toEqual({ mode, id, returned: true });
      }
      expect([...returned].sort()).toEqual(mode === "current" ? ["good", "owner"] : ["archived", "good", "owner", "stale-revision"]);
    }
  });
});

describe("P1: an expired revalidation returns nothing it did not read again", () => {
  it("a record forgotten after it was accepted is not answered when the deadline ends the second read", async () => {
    const scope = ensureScope("bot", "a");
    readable("kept", scope); readable("withdrawn", scope); readable("yet-unread", scope);
    (await world(["kept", "withdrawn", "yet-unread"].map(id => entry(id, scope, TEXT)))).close();
    let skew = 0, forgotten = false, accepted = false;
    const originalNow = performance.now.bind(performance), originalImmediate = globalThis.setImmediate, db = database(), prepare = db.prepare.bind(db);
    // q1024-memsearch D: there is no revalidation round any more (capture moves data_revision with every message; re-reading every
    // accepted record whenever it moved left recall empty). At the first loop release after the search began: a record is forgotten,
    // and the clock jumps past the hydration limit. The answer is read again just before it is given, so it never carries "withdrawn".
    setAuthorizeSliceMsForTest(0);
    (globalThis as { setImmediate: unknown }).setImmediate = ((fn: (...args: unknown[]) => void, ...args: unknown[]) => {
      // q1025-nightlyfix2 r5: after the first record was read (search.ts now releases a loop held since the search began before its first
      // step reads anything; the forget and the jump belong after an acceptance, as the row says). r6: after "withdrawn" itself was accepted,
      // so only the read just before the answer can leave it out; "yet-unread" is cut by the deadline.
      if (!forgotten && accepted) {
        prepare("UPDATE memory_records SET state='deleted' WHERE id='withdrawn'").run();
        prepare("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1").run();
        forgotten = true; skew = 60_000;
      }
      return originalImmediate(fn, ...args);
    }) as typeof setImmediate;
    (performance as { now: () => number }).now = () => originalNow() + skew;
    try {
      const allowance = LineageAllowance.tool(1_000_000_000), timed = allowance.timed.bind(allowance);
      allowance.timed = <T>(work: () => T): T => {
        const read = timed(work) as unknown as { row?: { id?: unknown } };
        if (typeof read === "object" && read?.row?.id === "withdrawn") accepted = true;
        return read as unknown as T;
      };
      const answer = await searchMemory(QUERY, accessOf(), emptyBridge, { allowance, caller: "tool", limit: 20 });
      expect(forgotten).toBe(true);
      expect(answer.hits.map(hit => hit.id)).not.toContain("withdrawn");
      expect(answer.hits.map(hit => hit.id)).not.toContain("yet-unread");
      // q1024-memsearch D (expectation changed, CHANGED-EXPECTATIONS.md): "kept" is readable throughout and is answered; the deadline no
      // longer ends a re-read of everything accepted with an empty answer
      expect(answer.hits.map(hit => hit.id)).toEqual(["kept"]);
      expect(answer.partial).toBe(true);
    } finally {
      (performance as { now: () => number }).now = originalNow;
      (globalThis as { setImmediate: unknown }).setImmediate = originalImmediate;
      setAuthorizeSliceMsForTest(8);
    }
  }, 60_000);
});

describe("P2: the word scan reads one snapshot and stops at its deadline", () => {
  const ids = Array.from({ length: 6000 }, (_, n) => `d-${String(n).padStart(4, "0")}`);
  const same = "harbour lantern notes for the Friday review";

  it("a writer that commits at every yield cannot restart or starve the scan, and the page is the snapshot's", async () => {
    const index = await world(ids.map(id => entry(id, "s", same)));
    // Give the concurrent writer a compact, sealed starting index. A snapshot
    // intentionally cannot admit an unrelated mandatory reader drain; the test
    // still requires a real commit at every yield and one unchanged snapshot.
    await index.finishRewrite();
    for(let step=0;index.maintenanceOwed();step++){
      if(step>10000)throw new Error("snapshot fixture did not settle");
      await workerTick(index);
    }
    await index.sealAndTruncate();
    const expected = (await lexicalPageSliced(QUERY, ["s"], 50, 0))!.hits.map(hit => hit.id);
    closeMemoryIndexReader();
    let yields = 0;
    // Since 1.0.2 a scan steps only the matches it needs, which a fast machine does inside one slice: the clock runs fast here
    // (7 ms for every 20 reads), so the scan releases the loop many times whatever the machine, and a writer commits at each.
    const originalNow = performance.now.bind(performance);
    let reads = 0;
    (performance as { now: () => number }).now = () => originalNow() + Math.floor(reads++ / 20) * 7;
    let page, writerFailure:unknown;
    try {
      page = await lexicalPageSliced(QUERY, ["s"], 50, 0, async () => {
        try { await put(index, [entry(`a-late-${yields++}`, "s", same)]); }
        catch(error) { writerFailure=error;throw error; }
        await new Promise<void>(resolve => setImmediate(resolve));
      });
    } finally { (performance as { now: () => number }).now = originalNow; }
    index.close();
    expect(writerFailure).toBeUndefined();
    expect(yields).toBeGreaterThan(1);
    expect(page).not.toBeNull();
    expect(page!.hits.map(hit => hit.id)).toEqual(expected);
    expect(page).not.toHaveProperty("partial");
  }, 120_000);

  it("at its deadline the scan answers what it read, flagged partial, with no further windows read", async () => {
    const index = await world(ids.map(id => entry(id, "s", same)));
    let yields = 0;
    const page = await lexicalPageSliced(QUERY, ["s"], 50, 0, async () => { yields++; await new Promise<void>(resolve => setTimeout(resolve, 25)); }, { deadlineAt: Date.now() + 5 });
    const late = await lexicalPageSliced(QUERY, ["s"], 50, 0, undefined, { deadlineAt: Date.now() - 1 });
    index.close();
    expect(page?.partial).toBe(true);
    expect(page?.more).toBe(false);
    expect(yields).toBeLessThanOrEqual(2);
    expect(late?.partial).toBe(true);
    expect(late?.hits).toEqual([]);
  }, 120_000);

  it("a search whose scan hit its deadline reports partial, never complete", async () => {
    const scope = ensureScope("bot", "a");
    const records: IndexedMemory[] = [];
    bulk(() => { for (let n = 0; n < 3000; n++) { const id = `r-${String(n).padStart(4, "0")}`; readable(id, scope); records.push(entry(id, scope, TEXT)); } });
    (await world(records)).close();
    // The search hands its injected word list no scopes (it reads the reader's own through the view); this one names the reader's scope itself.
    const answer = await searchMemory(QUERY, accessOf(), emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20, lexical: (q, _scopes, limit, offset) => lexicalPageSliced(q, [scope], limit, offset, undefined, { eligible: true, deadlineAt: Date.now() - 1 }) });
    expect(answer.partial).toBe(true);
    expect(answer.coverageComplete).toBe(false);
  }, 120_000);
});

describe("P2: the recent fallback authorizes before it selects", () => {
  it("128 refused equal-score matches in one scope do not exclude another scope's readable match", async () => {
    const busy = ensureScope("bot", "a"), quiet = ensureScope("conversation", "thread-a");
    bulk(() => {
      for (let n = 0; n < 128; n++) deniedByWalk(`a-denied-${String(n).padStart(3, "0")}`, busy, TEXT, "pending");
      readable("z-match", quiet, TEXT, "pending");
    });
    expect(recentMemoryHits(QUERY, accessOf()).map(hit => hit.id)).toContain("z-match");
    const answer = await searchMemory(QUERY, accessOf(), emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", limit: 20, lexical: null });
    expect(answer.hits.map(hit => hit.id)).toEqual(["z-match"]);
    expect(answer.recentFallback).toBe(true);
  });

  it("matches nobody can read (forgotten, resting on nothing) are not candidates at all", () => {
    const scope = ensureScope("bot", "a");
    bulk(() => {
      for (let n = 0; n < 200; n++) { const id = `a-gone-${String(n).padStart(3, "0")}`; addRecord(id, scope, TEXT, "owner-statement", "pending"); database().prepare("INSERT INTO memory_tombstones VALUES(?,'record',?,NULL,NULL,1,'owner-forget',0)").run(`t-${id}`, id); }
      addRecord("no-evidence", scope, TEXT, "tool-observation", "pending");
      readable("z-ok", scope, TEXT, "pending");
    });
    expect(recentMemoryHits(QUERY, accessOf()).map(hit => hit.id)).toEqual(["z-ok"]);
  });
});

/** Seed in small groups, servicing the checked writer before the next group. */
async function seedRows(index: MemoryIndex, rows: Parameters<MemoryIndex["applyBatch"]>[0]) {
  for (let at = 0; at < rows.length;) {
    await index.sealAndTruncate();
    for (let steps = 0; index.segmentCount() > 48; steps++) {
      if (steps === 5000 || index.stopInfo()) throw new Error("fixture segment gate did not clear");
      const step = await index.maintenanceStep();
      if (step.drain) await index.sealAndTruncate();
    }
    // Each inserted row can flush a segment. Leave the next gate check between batches.
    const count = Math.min(16, 49 - index.segmentCount());
    await put(index, rows.slice(at, at + count));
    at += count;
  }
}

it("a history search reports incomplete coverage when the index cannot return the wider page", async () => {
  const scope = ensureScope("bot", "a");
  readable("older", scope, QUERY);
  const lexical = vi.fn().mockResolvedValueOnce({ hits: [{ id: "older", version: 1, score: 1 }], more: true }).mockResolvedValue(null);
  const answer = await searchMemory(QUERY, accessOf(), emptyBridge, {
    allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", historical: true, lexical,
  });
  expect(lexical).toHaveBeenCalledTimes(2);
  expect(answer).toMatchObject({ hits: [expect.objectContaining({ id: "older" })], partial: true, coverageComplete: false });
});

// M02p: a search with a time range reads on until its range is met. Reading on ranks more records, and those the wider read adds may stand first.
it.each(["early-", "prior-"])("a search with a time range finds the oldest matches the first time, wherever their names sort (%s)", async prefix => {
  const scope = ensureScope("bot", "a");
  const rows = Array.from({ length: 10 }, (_, n) => entry(prefix + n, scope, QUERY));
  const ids = rows.map(row => row.id);
  bulk(() => {
    for (const row of rows) readable(row.id, scope, QUERY);
    for (let n = 0; n < 990; n++) { const row = entry(`late-${n}`, scope, QUERY); readable(row.id, scope, QUERY); rows.push(row); }
    expect(database().prepare("UPDATE memory_records SET created_at=100 WHERE id LIKE 'late-%'").run().changes).toBe(990);
  });
  const index = await inheritedWorld(rows);
  try {
    const search = () => searchMemory(QUERY, accessOf(), emptyBridge, { allowance: LineageAllowance.tool(1_000_000_000), caller: "tool", historical: true, limit: 20, keep: hit => hit.recordedAt < 100 });
    // Compare both page orders at the same instant. Deadline expiry is exercised separately above.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
    try {
      const first = await search(), again = await search();
      expect(again.partial).toBeUndefined();
      expect(first.partial).toBeUndefined();
      expect(first.hits.map(hit => hit.id).sort()).toEqual(ids);
      expect(again.hits.map(hit => hit.id)).toEqual(first.hits.map(hit => hit.id));
    } finally { timer.mockRestore(); }
  } finally { vi.useRealTimers(); await index.close(); }
}, 60_000);
