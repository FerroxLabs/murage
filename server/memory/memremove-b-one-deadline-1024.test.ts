// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 memremove-b R4 (MAIN-RULING simplify, SIMPLIFY.md R4, memint-5 H4): a turn's recall waits for the meaning search as long as a bot's
// memory_search does (one deadline). On 7ad388774c a turn gave the helper 150 ms (SEMANTIC_CUTOFF_MS) once the words were in hand, so a helper
// that answered at 600 ms was dropped and a match that shares no word with the owner's message was absent from the reply's frame. Entered
// through the turn's recall (buildMemoryBundle, what index.ts calls for a turn) over a real captured and indexed record.
import { afterEach, beforeEach, expect, it } from "vitest";
import { database } from "../database.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { accessFor, captureAndPublish, freshDataDir, indexPendingRecords } from "./testing/recall-fixture.ts";

beforeEach(() => { freshDataDir("active"); clearMemorySearchCache(); });
afterEach(() => { closeMemoryIndexReader(); });

const FACT = "Dinner reservations are at the harbour restaurant.";
/** A helper that answers the meaning match after `ms` (a cold or busy helper; a warm one answers in 0.1-0.3 s). */
const helperAt = (ms: number, hit: { id: string; version: number }): MemorySearchBridge => ({
  search: (_input, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ hits: [{ ...hit, score: 0.9, similarity: 0.9 }], vectorRows: 1, coverageComplete: true }), ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("MEMORY_QUERY_DEADLINE")); }, { once: true });
  }),
});

async function frameFor(ms: number) {
  captureAndPublish(FACT);
  captureAndPublish("The quarterly launch review is on Friday at ten.");
  await indexPendingRecords();
  const row = database().prepare("SELECT id,version FROM memory_records WHERE text LIKE '%harbour restaurant%'").get()!;
  // no word of this query is in the fact: only the meaning search can find it
  const bundle = await buildMemoryBundle("where should we eat tonight", accessFor().access, helperAt(ms, { id: String(row.id), version: Number(row.version) }), { allowance: recallBudget() });
  return bundle.evidence.map(record => record.text);
}

it("R4: a meaning-only match the helper answers at 600 ms is in the turn's frame", async () => {
  expect(await frameFor(600), "the turn waited for the meaning search and the match is in the frame").toContain(FACT);
}, 30_000);

it("R4 control: a warm helper (100 ms) is in the frame as before", async () => {
  expect(await frameFor(100)).toContain(FACT);
}, 30_000);
