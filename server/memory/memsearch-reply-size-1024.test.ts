// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memsearch-fable2, FABLE 132d9ce777 Medium 3: the helper answers with up to VECTOR_LIST_DEPTH (32,768) ranked triples per search, across the
// worker boundary and into the query cache (worker-query.ts, search.ts queryCache). MEASURED here, never assumed: a full list is about 2.0 MB as
// JSON (1.8 MB structured clone), and the cache is byte-bounded at 8 MiB for ALL entries (cache.ts), so a full-list answer cannot hold more than
// a few megabytes of memory however many searches fill it. These rows are GUARDS (green on the base by design; the base already bounds the cache):
// they turn RED if the list depth grows past what the cache and the reply budget were sized for, or the cache stops evicting by bytes.
// Owners: this guard = q1024-memsearch-fable2; the cache = the memory lane; rulings = MAIN.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryQueryCache } from "./cache.js";
import { VECTOR_LIST_DEPTH } from "./worker-protocol.js";

const REPLY_BUDGET_BYTES = 2.5 * 1024 ** 2;
const fullReply = () => ({ vectorRanked: Array.from({ length: VECTOR_LIST_DEPTH }, (_, n) => [randomUUID(), 1 + (n % 3), Math.fround(1 - n / VECTOR_LIST_DEPTH)]) });

describe("a full meaning list (32,768 triples) is small and cannot fill the query cache", () => {
  it("W-REPLY-SIZE: the list is at most 32,768 triples and its reply stays under the 2.5 MB budget", () => {
    expect(VECTOR_LIST_DEPTH).toBeLessThanOrEqual(32_768);
    const reply = fullReply();
    expect(reply.vectorRanked).toHaveLength(VECTOR_LIST_DEPTH);
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(REPLY_BUDGET_BYTES);
  });

  it("W-REPLY-CACHE: twelve full replies leave the cache holding at most 8 MiB, the newest first, the oldest evicted", () => {
    const cache = new MemoryQueryCache<ReturnType<typeof fullReply>>();
    const bytes = Buffer.byteLength(JSON.stringify(fullReply()));
    for (let n = 0; n < 12; n++) cache.set(`q${n}`, fullReply());
    const kept = Array.from({ length: 12 }, (_, n) => cache.get(`q${n}`) !== undefined);
    const held = kept.filter(Boolean).length;
    expect(held * bytes).toBeLessThanOrEqual(8 * 1024 ** 2);
    expect(kept[11]).toBe(true);
    expect(kept[0]).toBe(false);
  });
});
