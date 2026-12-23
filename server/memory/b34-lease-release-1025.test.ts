// q1025-b34race design rev4 Q-D rule D1 (_small/b34race-DESIGN.md, MAIN-RULING on DESIGN-AMEND :16817) gave a learning run's lease back when the
// pacing gate refused a write after its claim. 918340aea0 (MAIN-RULING :19285, SEAN DIRECT :19284) deleted that gate for background memory work,
// so no real state refuses the commit or the support-check reserve any more (H234, MAIN-RULING :25720 outcome B): the give-back and its
// WL-COMMIT / WL-GROUND rows were deleted together. WL-ERR stays: an error after the claim keeps its lease to its stored end. The run enters
// through the controller's production hand-off (worker-controller.ts completedSource), wired as index.ts onCompletedSource wires it
// (consolidateCompletedMemorySource). The only double is the engine (the extractor).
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
