// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: lane q1025-nopace-fable (one index transaction for a batch, and this witness); scperf-p1 owns the checked writer (index-wal.ts)
// and the harness shape this file copies (worker-batch-purpose-real-1025.test.ts); MAIN owns the ruling (MAIN-RULING 2026-12-09T08:48:04Z:
// the index wrote 3 to 5.5 MiB of disk per indexed receipt). OPEN NO-OWNER none.
// W-INDEXWRITE-1025. Entry point: the helper's own message loop (worker.ts process.on("message"), type "index" -> drain -> the real
// MemoryIndex.applyBatch and vectors on a real index file -> the checked writer). The test stands in for the PARENT only: it acknowledges
// the helper's charges, as worker-controller.ts answerCharge does. Every checked index write (a transaction, its marker and its checked
// copy of the log into the index file) sends ONE charge that names the log bytes its copy moves, so the charges between a batch and its
// answer are the batch's index writes and the bytes they copied. Embeddings are a fixture model (one number a text) and the read-side eligible-set cache is a stub; the index and its writer are real.
import { expect, it, vi } from "vitest";
import { mkdtempSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { holdDatabasesUntilExit } from "../testing/left-open-databases.ts";
import { MEMW_C_BYTES } from "./index-wal.ts";

vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class { identity = "fixture"; backend = "native"; embed(texts: string[]) { return Promise.resolve(texts.map(() => [1])); } } }));

// (the eligible-set cache the helper warms after a batch reads the app's own tables, which this fixture authority does not hold: read side only)
vi.mock("./eligibility.ts", async original => ({ ...await original<typeof import("./eligibility.ts")>(), MemoryEligibility: class { warm() {} read() { return { allowed: [], capacity: false }; } } }));

type Sent = Record<string, unknown> & { type?: string };
const KiB = 1024;
const WORDS = ["amber", "basalt", "cedar", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper", "kelp", "lagoon", "meadow", "nimbus", "onyx", "pebble"];
/** The owed receipts' shape (the 12-08 catch-up, neutral words): a note of 90 words from a small vocabulary. `wide`: every word its own term. */
function receipts(count: number, wide = false) {
  return Array.from({ length: count }, (_, n) => {
    let text = `Session note ${n}:`;
    for (let k = 0; k < 90; k++) text += wide ? ` w${n}x${k}${WORDS[k % WORDS.length]}` : ` ${WORDS[(n * 7 + k * 13) % WORDS.length]}${(n + k) % 97}`;
    return { id: `rec-sim-${n}`, version: 1, scopeId: "fixture-scope", text, deleted: false, archived: false, ageKey: null };
  });
}

async function helper(run: (h: { dir: string; sent: Sent[]; receive(event: unknown): unknown; acked(requestId: string): Sent | undefined; errors(): string[] }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "indexwrite-1025-"));
  const authority = new DatabaseSync(join(dir, "authority.db"));
  authority.exec("PRAGMA journal_mode=WAL; CREATE TABLE memory_meta(id INTEGER PRIMARY KEY, policy_revision INTEGER, deletion_epoch INTEGER, data_revision INTEGER); INSERT INTO memory_meta VALUES(1,1,1,1); CREATE TABLE memory_records(scope_id TEXT, id TEXT, version INTEGER, state TEXT)");
  vi.resetModules();
  const realProcess = process, listeners = new Map<string, (message: unknown) => unknown>(), sent: Sent[] = [];
  const receive = (event: unknown) => listeners.get("message")?.(event);
  const workerProcess = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, listener: (message: unknown) => unknown) => { if (event === "message" || event === "disconnect" || event === "error") listeners.set(event, listener); return workerProcess; } },
    send: { value: (message: Sent, cb?: (e: Error | null) => void) => {
      if (typeof cb === "function") cb(null);
      sent.push(message);
      if (message.type === "charge") queueMicrotask(() => receive({ type: "charge-ack", helperRunId: message.helperRunId, fileId: message.fileId, attempt: message.attempt, granted: true }));
      // the parent holds readers off for a log drain and says so (worker-controller.ts answers every wal-drain; worker.ts:157-162, :636)
      if (message.type === "wal-drain") queueMicrotask(() => receive({ type: "wal-drain-ack", requestId: message.requestId }));
      return true;
    } },
    exit: { value: vi.fn() },
  });
  vi.stubGlobal("process", workerProcess);
  const exited = holdDatabasesUntilExit();
  const logged: string[] = [];
  const errors = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  try {
    await import("./worker.ts");
    receive({ type: "init", indexPath: join(dir, "memory-index.db"), authorityPath: join(dir, "authority.db"), modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
    await vi.waitFor(() => expect(sent.some(message => message.type === "initialised" || message.type === "error")).toBe(true), { timeout: 20_000 });
    expect(sent.filter(message => message.type === "error"), "fixture: the real index opened").toEqual([]);
    await run({ dir, sent, receive, acked: requestId => sent.find(message => message.type === "index-result" && message.requestId === requestId), errors: () => logged });
  } finally {
    try { await listeners.get("disconnect")?.(undefined); } catch { /* the helper is ending */ }
    errors.mockRestore(); vi.unstubAllGlobals(); vi.resetModules(); exited(); authority.close(); removeTempDirSync(dir);
  }
}
/** What the index file holds once the batch is answered: its entries, their words (a word every fixture note carries) and their vectors. */
function held(dir: string) {
  const db = new DatabaseSync(join(dir, "memory-index.db"), { readOnly: true });
  try {
    const n = (sql: string) => Number(Object.values(db.prepare(sql).get()!)[0]);
    return { entries: n("SELECT count(*) FROM entries"), words: n("SELECT count(*) FROM lexical WHERE lexical MATCH 'session'"), vectors: n("SELECT count(*) FROM vectors") };
  } finally { db.close(); }
}
/** The batch's index writes: the charges the helper sent from the batch to its answer, and the log bytes their checked copies moved. */
function writesOf(sent: Sent[], from: number, answer: Sent) {
  const charges = sent.slice(from, sent.indexOf(answer) + 1).filter(message => message.type === "charge");
  return { writes: charges.length, bytes: charges.reduce((n, message) => n + Number(message.bytes), 0) };
}

it("W-INDEXWRITE-1025 R1: a batch of 256 owed receipts is a handful of index writes (its words one transaction, its vectors one), not one write per few receipts", async () => {
  await helper(async h => {
    const batch = receipts(256), from = h.sent.length;
    h.receive({ type: "index", requestId: "batch", records: batch });
    await vi.waitFor(() => expect(h.acked("batch") ?? h.sent.find(message => message.type === "index-error")).toBeTruthy(), { timeout: 100_000, interval: 50 });
    const answer = h.acked("batch")!;
    expect({ failed: answer?.failed ?? null, records: (answer?.records as unknown[] | undefined)?.length, embeddingStatus: answer?.embeddingStatus }, `fixture: the batch is written whole: ${h.errors().join(" | ")}`).toEqual({ failed: null, records: 256, embeddingStatus: "indexed" });
    expect(held(h.dir), "the index holds every receipt of the batch: entry, words and vector").toEqual({ entries: 256, words: 256, vectors: 256 });
    const w = writesOf(h.sent, from, answer);
    console.log(`[W-INDEXWRITE-1025 R1] receipts=256 indexWrites=${w.writes} copiedKiBPerReceipt=${(w.bytes / 256 / KiB).toFixed(1)}`);
    expect(w.writes, "index writes (checked transactions) for 256 receipts").toBeLessThanOrEqual(8);
    expect(Math.round(w.bytes / 256 / KiB), "log KiB copied into the index file per receipt").toBeLessThanOrEqual(16);
  });
}, 150_000);

it("W-INDEXWRITE-1025 R2: a batch of 5,000 receipts whose one transaction takes the log past C is written and answered whole, the writer is not stopped, and the next batch is written after it", async () => {
  await helper(async h => {
    const batch = receipts(5000, true), from = h.sent.length;
    h.receive({ type: "index", requestId: "big", records: batch });
    // (answered, refused, failed, or the writer stopped: each ends the wait, so a build that cannot write the batch fails at the assertion below)
    await vi.waitFor(() => expect(h.acked("big") ?? h.sent.slice(from).find(message => message.type === "index-error" || message.type === "error") ?? h.errors().find(line => line.includes("MEMORY_INDEX_WAL_OVER"))).toBeTruthy(), { timeout: 200_000, interval: 50 });
    const answer = h.acked("big");
    // the largest checked copy of the batch: the log bytes its one transaction left to copy
    const peak = Math.max(0, ...h.sent.slice(from).filter(message => message.type === "charge").map(message => Number(message.bytes)));
    console.log(`[W-INDEXWRITE-1025 R2] receipts=5000 peakLogMiB=${(peak / KiB / KiB).toFixed(1)} answer=${JSON.stringify({ failed: answer?.failed ?? null, records: (answer?.records as unknown[] | undefined)?.length })} stops=${h.errors().filter(line => line.includes("MEMORY_INDEX_WAL_OVER")).length} errors=${JSON.stringify(h.errors().slice(0, 4).map(line => line.slice(0, 200)))} last=${JSON.stringify(h.sent.slice(-3).map(message => `${message.type}:${String(message.reason ?? "")}`))}`);
    expect({ failed: answer?.failed ?? null, records: (answer?.records as unknown[] | undefined)?.length, stops: h.errors().filter(line => line.includes("MEMORY_INDEX_WAL_OVER")) }, "the 5,000 receipts are written and answered whole, with no stop").toEqual({ failed: null, records: 5000, stops: [] });
    expect(held(h.dir), "the index holds every receipt of the batch: entry, words and vector").toEqual({ entries: 5000, words: 5000, vectors: 5000 });
    expect(peak, "fixture: the one transaction took the log past C").toBeGreaterThan(MEMW_C_BYTES);
    const segments = (() => { const db = new DatabaseSync(join(h.dir, "memory-index.db"), { readOnly: true }); try { return Number(db.prepare("SELECT count(DISTINCT segid) AS n FROM lexical_idx").get()!.n); } finally { db.close(); } })();
    expect(segments, "word-index segments the batch of 5,000 left (one a megabyte of words was eight)").toBeLessThanOrEqual(2);
    const w = writesOf(h.sent, from, answer!);
    expect(w.writes, "index writes (checked transactions) for 5,000 receipts").toBeLessThanOrEqual(8);
    // the writer goes on: the next batch is written and answered (its log was sealed and truncated first)
    h.receive({ type: "index", requestId: "next", records: receipts(8).map(r => ({ ...r, id: `next-${r.id}` })) });
    await vi.waitFor(() => expect(h.acked("next") ?? h.sent.find(message => message.type === "index-error")).toBeTruthy(), { timeout: 100_000, interval: 50 });
    expect({ failed: h.acked("next")?.failed ?? null, records: (h.acked("next")?.records as unknown[] | undefined)?.length }, "the batch after it is written").toEqual({ failed: null, records: 8 });
    expect(statSync(join(h.dir, "memory-index.db-wal")).size, "the log is back under C before the next batch's transaction").toBeLessThanOrEqual(MEMW_C_BYTES);
  });
}, 400_000);

// R3 re-pinned to the realred4 contract (b169f6ee9c via q1026-gapquit 138c0d7dac; ASTRA plan B, q1026-fpfixC r6): past the segment gate the
// helper hands a batch back as failed "segment-gate" with a receipt for its checked committed prefix only (worker.ts:295-310; index.ts:638,
// :748-760), and the parent holds the rest until the helper says "gate-clear" (worker.ts:211-214; worker-controller.ts:2349). The old pin
// (never handed back) was q1025-nopace's in-helper retry, which gg-mem3 :25439 found dropped the committed prefix's receipt. What stays
// pinned: every record of every batch is written and acknowledged exactly once, a hand-back acknowledges no record it did not commit, the
// resend goes only after a fresh gate-clear, and each logical batch ends inside the old 280 s.
it("W-INDEXWRITE-1025 R3: batch after batch past the segment gate, a batch handed back at the gate acknowledges only what it committed, is sent again after gate-clear, and every batch is written and answered whole", async () => {
  await helper(async h => {
    const segments = () => { const db = new DatabaseSync(join(h.dir, "memory-index.db"), { readOnly: true }); try { return Number(db.prepare("SELECT count(DISTINCT segid) AS n FROM lexical_idx").get()!.n); } finally { db.close(); } };
    const clears = () => h.sent.filter(message => message.type === "gate-clear").length;
    const answers: Array<{ batch: number; failed: unknown; status: unknown; acked: number; exact: boolean }> = [];
    let most = 0, handedBack = 0;
    for (let batch = 0; batch < 52; batch++) { // 256 notes of 360 words of their own a batch: a segment too large for the gate's own 5 s of merges to clear 49 of
      const records = receipts(256, true).map(r => ({ ...r, id: `b${batch}-${r.id}`, text: [0, 1, 2, 3].map(c => r.text.replace(/ w/g, ` b${batch}c${c}w`)).join(" ") }));
      const start = Date.now(), left = () => Math.max(1, 280_000 - (Date.now() - start));
      const acked: string[] = [];
      let rest = records, answer: Sent | undefined;
      for (let attempt = 0; ; attempt++) {
        const requestId = `gate-${batch}-${attempt}`, clears0 = clears();
        h.receive({ type: "index", requestId, records: rest });
        await vi.waitFor(() => expect(h.acked(requestId) ?? h.sent.find(message => message.type === "index-error")).toBeTruthy(), { timeout: left(), interval: 50 });
        answer = h.acked(requestId);
        most = Math.max(most, segments());
        const got = ((answer?.records as Array<{ id: string }> | undefined) ?? []).map(r => r.id);
        acked.push(...got);
        if (answer?.failed !== "segment-gate") break;
        handedBack++;
        const committed = Number(answer.committed);
        expect(got, "a batch handed back at the gate acknowledges exactly its committed prefix").toEqual(rest.slice(0, committed).map(r => r.id));
        rest = rest.slice(committed);
        await vi.waitFor(() => expect(clears(), "the helper says gate-clear before the batch is sent again").toBeGreaterThan(clears0), { timeout: left(), interval: 50 });
      }
      answers.push({ batch, failed: answer?.failed ?? null, status: answer?.embeddingStatus, acked: acked.length, exact: acked.join() === records.map(r => r.id).join() });
      if (answer?.failed !== undefined || !answer) break;
    }
    console.log(`[W-INDEXWRITE-1025 R3] mostSegments=${most} handedBack=${handedBack} answers=${JSON.stringify(answers.filter(a => a.failed !== null || a.acked !== 256).slice(0, 3))} errors=${JSON.stringify(h.errors().slice(0, 3).map(line => line.slice(0, 160)))}`);
    expect(most, "fixture: the batches took the word index past the segment gate (48)").toBeGreaterThan(48);
    expect(handedBack, "fixture: a batch was handed back at the segment gate").toBeGreaterThan(0);
    expect(answers.filter(a => a.failed !== null || a.status !== "indexed" || a.acked !== 256 || !a.exact), "every batch is written and acknowledged whole, each record once").toEqual([]);
    expect(answers.length, "every batch was answered").toBe(52);
    expect(held(h.dir), "the index holds every receipt of every batch").toEqual({ entries: 52 * 256, words: 52 * 256, vectors: 52 * 256 });
  });
}, 900_000);
