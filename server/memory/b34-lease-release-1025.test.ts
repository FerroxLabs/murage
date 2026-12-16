// q1025-b34race design rev4 Q-D rule D1 (_small/b34race-DESIGN.md, MAIN-RULING on DESIGN-AMEND :16817): a learning run that the pacing gate
// refuses after its claim gives its lease back. Before D1 the claimed intent stayed "running" for its 65 s lease with no run behind it; the
// controller's kept completion re-ran inside that lease, met its own lease (consolidate.ts "extraction-already-running") and was dropped
// (macOS Q13 :105, q1025-b34race-r15/MAC-R15.md). Each run enters through the controller's production hand-off (worker-controller.ts
// completedSource, what the turn-end roll and the capture publication call: ioBudget.withSource("memory-worker", ...)), wired as index.ts
// onCompletedSource wires it (consolidateCompletedMemorySource); a re-run is the controller's own held completion (flushHeldCompletions, what
// its next tick runs). The REAL gate refuses by its own rule: no background ticket in a minute's last 5 s. The only double is the engine
// (the extractor), which answers once the clock is in that window.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { isBgDeferred } from "../bg-admission.ts";
import { ioBudget } from "../io-budget.ts";
import { captureSource } from "./capture.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { consolidateCompletedMemorySource } from "./consolidate.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import type { TextOnlyExtractor } from "./extract.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

const MINUTE = 60_000;
// the claim falls in the second half of a ledger minute, so the old 65 s lease ends 35 s or more into the next minute
const CLAIM_AT = Date.parse("2026-09-07T12:00:40Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(CLAIM_AT));
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster({ bots: [{ id: "bot", threadId: "thread" }], groups: [] }); setMemoryMode("capture");
});
afterEach(async () => { await controller?.stop().catch(() => {}); controller = undefined; vi.useRealTimers(); });

function complete(text: string, sourceId = "lease-source", messageId = "lease-message") {
  storeAnchorMessage(database(), "thread", messageId, text);
  captureSource(database(), { id: sourceId, threadId: "thread", messageId, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
  let id = "";
  for (;;) {
    const work = claimMemoryJob("lease-fixture"); if (!work) throw Error("fixture source not captured completely");
    id = work.id; const result = captureWork(work); publishMemoryWork(work, "lease-fixture", result);
    if (result.status === "complete") break;
  }
  return id;
}
const quoted = (text: string) => { const quote = Array.from(text).slice(0, 8).join(""); return JSON.stringify([{ text: quote, quote, startByte: 0, endByte: Buffer.byteLength(quote) }]); };
/** The run's stored intent, read as the B34 adapter reads it (b34-extractor-adapter.ts intentFor). */
const intentOf = (job: string) => { const row = database().prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND json_extract(intent,'$.jobId')=?").get(job); return row ? JSON.parse(String(row.intent)) : undefined; };
/** N other pending intents (fixture state): rows of the same table and subject, due later, never touched by this run. */
function otherIntents(n: number) {
  const insert = database().prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','consolidation-pending',0,'granted',?)");
  const scope = String(database().prepare("SELECT scope_id FROM memory_sources WHERE id='lease-source'").get()!.scope_id);
  for (let i = 0; i < n; i++) insert.run(`consolidation:other-${i}`, scope, JSON.stringify({ jobId: `other-${i}`, sourceId: `other-${i}`, revision: 1, cursor: 0, totalBytes: 10, status: "deferred", reason: "budget-exhausted", retryAfter: CLAIM_AT + 3_600_000, candidateIds: [], candidateCount: 0, updatedAt: CLAIM_AT, queueRevision: 0 }));
}
const others = () => database().prepare("SELECT id,intent FROM memory_scope_bindings WHERE id LIKE 'consolidation:other-%' ORDER BY id").all().map(row => `${String(row.id)}=${String(row.intent)}`);
/** Learned facts (consolidate.ts commit: record ids "candidate:...") that cite the source. */
const citing = (sourceId: string) => Number(database().prepare("SELECT count(DISTINCT record_id) AS n FROM memory_evidence WHERE source_id=? AND record_id LIKE 'candidate:%'").get(sourceId)!.n);
type Outcome = { result?: Awaited<ReturnType<typeof consolidateCompletedMemorySource>>; error?: unknown };
let controller: MemoryWorkerController | undefined, engine: TextOnlyExtractor | undefined, settled: ((outcome: Outcome) => void) | undefined;
const internals = () => controller as unknown as { heldCompletions: Set<string>; consolidationTasks: Set<Promise<void>>; flushHeldCompletions(): void };
/** The controller hand-off (start: completedSource or the held-completion flush); resolves with what the run returned or threw, once the
 * controller's own handling of it has finished (its catch holds a BG_DEFERRED completion for the next tick). */
async function handOff(start: (c: MemoryWorkerController) => void, extractor: TextOnlyExtractor): Promise<Outcome> {
  controller ??= new MemoryWorkerController({ onCompletedSource: (jobId, signal) => {
    const run = consolidateCompletedMemorySource(jobId, engine!, signal); run.then(result => settled?.({ result }), error => settled?.({ error })); return run;
  } });
  engine = extractor;
  const outcome = new Promise<Outcome>(resolve => { settled = resolve; });
  start(controller);
  const done = await Promise.race([outcome, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("fixture: the controller never ran the source")), 30_000))]);
  for (let i = 0; i < 500 && internals().consolidationTasks.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
  return done;
}
const held = (job: string) => internals().heldCompletions.has(job);
const minuteEnd = (at: number) => (Math.floor(at / MINUTE) + 1) * MINUTE;

for (const n of [10, 1000]) it(`WL-COMMIT N=${n}: a commit the gate refuses in a minute's last 5 s leaves no "running" row, and the next run learns the source`, async () => {
  const job = complete("Please schedule my weekly reports for Bangkok morning time.");
  otherIntents(n); const before = others();
  // the engine answers in the claim minute's last 5 s: the real gate (io-budget.ts, BG: reading.at > end-5000) refuses the commit
  const { error: refused } = await handOff(c => c.completedSource(job), async chunk => { vi.setSystemTime(minuteEnd(CLAIM_AT) - 3000); return quoted(chunk); });
  expect(isBgDeferred(refused), `the gate refused the run's write after its claim (${String(refused)})`).toBe(true);
  expect(held(job), "the controller kept the refused completion for its next tick").toBe(true);
  expect(citing("lease-source"), "the refused commit learned nothing").toBe(0);
  const stored = intentOf(job);
  // (1) the refused run's intent no longer claims a run that is gone
  expect(stored?.status, "the refused run's stored intent still says running").not.toBe("running");
  expect({ status: stored?.status, generation: stored?.generation, expiresAt: stored?.expiresAt, due: stored?.retryAfter <= Date.now() }, "released as due work with no lease").toEqual({ status: "partial", generation: undefined, expiresAt: undefined, due: true });
  // (2) the kept completion re-runs (the controller's next tick) 5 s into the next minute, inside the old lease, and learns the source once
  vi.setSystemTime(minuteEnd(CLAIM_AT) + 5000);
  const { result: again, error } = await handOff(() => internals().flushHeldCompletions(), async chunk => quoted(chunk));
  expect(error).toBeUndefined();
  expect(again?.status, "the re-run inside the old lease met the refused run's lease").not.toBe("deferred");
  expect(citing("lease-source"), "one fact cites the source after the re-run").toBe(1);
  // (3) nothing else was written: the N other pending intents are byte-identical
  expect(others()).toEqual(before);
});

// WL-GROUND: the engine answers the extraction (one paid attempt, charged in its reserve) with a candidate that needs a support check, in
// the minute's last 5 s; the support-check reserve (extract.ts reserveExtraction "grounding" from consolidate.ts groundMemoryClaim) is
// refused by the real gate. The stand-in has a support checker (extract.ts groundMemoryClaim needs extractor.ground, else it answers
// "grounding-unavailable" with no reserve); it is never reached because its reserve is refused first.
for (const n of [10, 1000]) it(`WL-GROUND N=${n}: a support-check reserve the gate refuses leaves no "running" row and keeps the paid attempt`, async () => {
  const job = complete("Please schedule my weekly reports for Bangkok morning time.");
  otherIntents(n); const before = others();
  const calls: string[] = [], grounded: string[] = [];
  const needsSupport = (chunk: string) => { const quote = Array.from(chunk).slice(0, 8).join(""); return JSON.stringify([{ text: "The owner wants weekly reports on Bangkok morning time.", quote, claimType: "owner-statement", startByte: 0, endByte: Buffer.byteLength(quote) }]); };
  const stand = Object.assign(async (chunk: string) => { calls.push(chunk); vi.setSystemTime(minuteEnd(CLAIM_AT) - 3000); return needsSupport(chunk); },
    { ground: async (input: { text: string }) => { grounded.push(input.text); return JSON.stringify({ supported: true, entailed: true }); } });
  const { error: refused } = await handOff(c => c.completedSource(job), stand);
  expect(isBgDeferred(refused), `the gate refused the run's write after its claim (${String(refused)})`).toBe(true);
  // the refused write is the support-check reserve (the refusal is raised inside it), not the commit
  expect(String((refused as Error).stack), "refused at the support-check reserve").toMatch(/reserveExtraction[\s\S]*groundMemoryClaim/);
  expect({ extraction: calls.length, grounding: grounded.length }, "only the extraction reached the engine").toEqual({ extraction: 1, grounding: 0 });
  const stored = intentOf(job);
  // (1) as WL-COMMIT (1)
  expect(stored?.status, "the refused run's stored intent still says running").not.toBe("running");
  // (2) the paid extraction stays counted on the released row
  expect(stored?.extractionAttempts, "the paid attempt stays counted").toBe(1);
  expect(others()).toEqual(before);
});

// WL-ERR (guard): any other error after the claim keeps its lease to its stored end, as before D1: the 65 s is the only backoff a run that
// fails every time has. Memory is paused while the engine holds the call, so the commit throws MEMORY_CONSOLIDATION_REVOKED (no gate refusal).
it("WL-ERR: a non-budget error after the claim keeps its lease", async () => {
  const job = complete("Please schedule my weekly reports for Bangkok morning time.");
  const { error: failed } = await handOff(c => c.completedSource(job), async chunk => { ioBudget.withoutSource(() => setMemoryMode("paused")); return quoted(chunk); });
  expect(String(failed), "the commit was revoked, not refused by the gate").toContain("MEMORY_CONSOLIDATION_REVOKED");
  expect(isBgDeferred(failed)).toBe(false);
  const stored = intentOf(job);
  expect({ status: stored?.status, leased: stored?.expiresAt > Date.now() }, "a revoked run keeps its lease").toEqual({ status: "running", leased: true });
});
