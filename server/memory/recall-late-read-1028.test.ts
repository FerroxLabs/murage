// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The meaning search's cutoff judges the helper. An answer the helper sent in time, that this process had no turn to read because other
// work held its event loop past the cutoff, is in the reply; one that was not sent is still left out. Entered through the turn's recall
// (buildMemoryBundle) with the answer coming from another process over a real channel, as the helper's does. Then what the log calls it.
import { spawn, type ChildProcess } from "node:child_process";
import { waitForExit } from "../testing/cleanup.ts";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { scopeSetWire } from "./oneindex.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { database } from "../database.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { recallLogLabel } from "./recall-readiness.ts";
import { clearMemorySearchCache, searchMemory, TOOL_SEMANTIC_CUTOFF_MS, type MemorySearchBridge } from "./search.ts";
import { accessFor, captureAndPublish, freshDataDir, indexPendingRecords } from "./testing/recall-fixture.ts";
import type { MemorySearchResult } from "./worker-protocol.ts";

const FACT = "Dinner reservations are at the harbour restaurant.";
let helper: ChildProcess | undefined;
beforeEach(() => { freshDataDir("active"); clearMemorySearchCache(); });
afterEach(async () => {
  await waitForExit(helper, { signal: "SIGTERM" });
  if (helper) expect.soft(helper.exitCode !== null || helper.signalCode !== null, "helper exited before cleanup").toBe(true);
  helper = undefined;
  closeMemoryIndexReader();
});

/** The turn's recall with a helper that answers at `sentAt` ms while this process is held from 600 ms until past the cutoff. */
async function recallWith(sentAt: number, query = "where should we eat tonight", offset = 0, stamp?: "missing" | "before") {
  captureAndPublish(FACT);
  captureAndPublish("The quarterly launch review is on Friday at ten.");
  await indexPendingRecords();
  const row = database().prepare("SELECT id,version FROM memory_records WHERE text LIKE '%harbour restaurant%'").get()!;
  // Keep the real worker's IPC and send stamp. Stand in for model latency and its single vector match.
  helper = spawn(process.execPath, ["--input-type=module", "-e", `
    Object.defineProperty(performance, "timeOrigin", { value: performance.timeOrigin + ${offset} });
    await import("./server/memory/worker.ts");
    const { MemoryEmbeddings } = await import("./server/memory/embeddings.ts");
    const { MemoryIndex } = await import("./server/memory/index.ts");
    MemoryEmbeddings.prototype.embed = () => new Promise(resolve => setTimeout(() => resolve([[1]]), ${sentAt}));
    const hit = ${JSON.stringify({ id: String(row.id), version: Number(row.version), score: 0.9, similarity: 0.9 })};
    MemoryIndex.prototype.search = () => ({ hits: [hit], vectorRows: 1, vectorRanked: [[hit.id, hit.version, hit.similarity]] });
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  await new Promise<void>((resolve, reject) => {
    helper!.once("exit", () => reject(new Error("helper exited")));
    helper!.on("message", raw => {
      const m = raw as { type: string };
      if (m.type === "ready") helper!.send({ type: "init", indexPath: join(DATA_DIR, "helper.db"), authorityPath: join(DATA_DIR, "messages.db"),
        modelDirectory: DATA_DIR, manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
      if (m.type === "charge") helper!.send({ ...m, type: "charge-ack", granted: true });
      if (m.type === "initialised") resolve();
      if (m.type === "error") reject(new Error("helper rejected request"));
    });
  });
  // the word index is open and read once first, so the words of the recall below are in hand (and its cutoff armed) long before 600 ms
  const { access } = accessFor();
  await buildMemoryBundle("quarterly launch review", access, { search: async () => ({ hits: [], vectorRows: 0 }) }, { allowance: recallBudget() });
  let heldFrom = -1;
  const bridge: MemorySearchBridge = { search: (input, signal) => new Promise((resolve, reject) => {
    helper!.on("message", raw => {
      const { type, result } = raw as { type: string; result: MemorySearchResult };
      if (type !== "query-result") return;
      if (stamp === "missing") delete result.sentAtMs;
      if (stamp === "before") result.sentAtMs = 0;
      resolve(result);
    });
    signal.addEventListener("abort", () => reject(new Error("MEMORY_QUERY_DEADLINE")), { once: true });
    helper!.send({ type: "query", requestId: "search", input: { ...input, scopeSet: scopeSetWire(access.view) } });
    const asked = performance.now();
    // held in a setImmediate callback, as a turn's set-up holds the server (yieldTurnSetup, the drains): the loop then runs its timers
    // before it reads the channel. (After a long TIMER callback it reads first, and the answer was never lost.)
    setTimeout(() => setImmediate(() => { heldFrom = performance.now() - asked; while (performance.now() - asked < TOOL_SEMANTIC_CUTOFF_MS + 300) { /* other work of this process */ } }), 600);
  }) };
  // no word of the default query is in the fact: only the meaning search can find it
  const bundle = await buildMemoryBundle(query, access, bridge, { allowance: recallBudget() });
  expect(heldFrom, "setup: this process was held from before the answer was sent").toBeGreaterThan(0);
  expect(heldFrom, "setup: this process was held from before the answer was sent").toBeLessThan(700);
  return bundle;
}

it.each([0, 60_000])("an answer sent in time and unread because this process was busy is in the turn's recall (origin %i ms)", async offset => {
  const bundle = await recallWith(700, undefined, offset);
  expect(bundle.evidence.map(record => record.text), "the meaning match is in the frame").toContain(FACT);
  expect(bundle.degradedReason).toBeUndefined();
  expect(recallLogLabel("full", bundle)).toBe("full");
}, 30_000);

it.each([0, -60_000])("an answer sent past the cutoff during a stall is left out even when already waiting to be read (origin %i ms)", async offset => {
  const bundle = await recallWith(1100, "launch review", offset);
  expect(bundle.evidence.map(record => record.text), "only the word match remains").toEqual(["The quarterly launch review is on Friday at ten."]);
  expect(bundle.degradedReason).toBe("semantic-skipped");
  expect(recallLogLabel("full", bundle)).toBe("words reason=semantic-skipped");
}, 30_000);

it.each(["missing", "before"] as const)("a stamp %s the request falls back to the late read", async stamp => {
  const bundle = await recallWith(700, "launch review", 0, stamp);
  expect(bundle.evidence.map(record => record.text)).toEqual(["The quarterly launch review is on Friday at ten."]);
  expect(bundle.degradedReason).toBe("semantic-skipped");
}, 30_000);

it("a future stamp uses the early receipt even when the words finish late", async () => {
  captureAndPublish(FACT);
  await indexPendingRecords();
  const { id, version } = database().prepare("SELECT id,version FROM memory_records WHERE text LIKE '%harbour restaurant%'").get()!;
  const result = await searchMemory("where should we eat tonight", accessFor().access, {
    search: async () => ({ hits: [{ id: String(id), version: Number(version), score: 0.9, similarity: 0.9 }], vectorRows: 1, sentAtMs: Number.MAX_SAFE_INTEGER }),
  }, { allowance: recallBudget(), lexical: async () => {
    await new Promise(resolve => setTimeout(resolve, TOOL_SEMANTIC_CUTOFF_MS + 100));
    return { hits: [], more: false };
  } });
  expect(result.hits.map(hit => hit.text)).toContain(FACT);
  expect(result.degradedReason).toBeUndefined();
});

it("an answer not sent by then is still left out, and the log calls the recall words: not full, not partial", async () => {
  const bundle = await recallWith(4000, "launch review");
  expect(bundle.evidence.map(record => record.text), "found by its words").toEqual(["The quarterly launch review is on Friday at ten."]);
  expect(bundle.degradedReason).toBe("semantic-skipped");
  expect(recallLogLabel("full", bundle)).toBe("words reason=semantic-skipped");
}, 30_000);

it("only a missing meaning search is called words: a cut recall keeps partial and empty with its own reason", () => {
  const some = [{ id: "a", version: 1 }];
  expect(recallLogLabel("full", { degradedReason: "semantic-skipped", recordVersions: [] })).toBe("empty reason=semantic-skipped");
  // this reason comes from the helper and does not say that the word index answered (leftout-recall-cut-1023-api)
  expect(recallLogLabel("full", { degradedReason: "local-model-unavailable", recordVersions: some })).toBe("partial reason=local-model-unavailable");
  expect(recallLogLabel("full", { degradedReason: "semantic-skipped", recallPartial: true, recordVersions: some })).toBe("partial reason=semantic-skipped");
  expect(recallLogLabel("full", { degradedReason: "MEMORY_RECALL_PARTIAL", recordVersions: some })).toBe("partial reason=MEMORY_RECALL_PARTIAL");
  expect(recallLogLabel("full", { degradedReason: "MEMORY_RECALL_UNAVAILABLE", recordVersions: [] })).toBe("empty reason=MEMORY_RECALL_UNAVAILABLE");
  expect(recallLogLabel("full", { recordVersions: some })).toBe("full");
});
