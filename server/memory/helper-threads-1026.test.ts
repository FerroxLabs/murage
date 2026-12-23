// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-catchupwrites M08/M13 (ledger): during a catch-up the owner's searches ran 3-4 s and turns started 13 s late, against 1.7 s and
// 4 s with the same store idle. The helper's native runtime ran its default pool, one thread per physical core of the computer (47 here)
// whatever the process may use; in a 6-CPU container the server's main thread got about a 48th of it and waited behind the pool (a pool
// of 6 was throttled as often and met both bars: the count is the cost). The helper keeps half the computer, at most 4. Entry point: the helper's
// own MemoryEmbeddings (embeddings.ts, what worker.ts embeds with) on the native runtime, real inference on the tiny fixture model; the
// witness counts the threads that runtime adds to the process.
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MemoryEmbeddings } from "./embeddings.ts";
import { writeTinyModel } from "./tiny-model-fixture.ts";
import type { ModelManifest } from "./embeddings.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

let root = "", manifest: ModelManifest;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), "murage-helper-threads-")); manifest = writeTinyModel(join(root, "model")); });
afterAll(() => removeTempDirSync(root));
const threads = () => readdirSync("/proc/self/task").length;

// The bound is the fix's promise (4), not its constant, so the identical witness runs on a build without NATIVE_THREADS.
const MOST = 4;
it.runIf(process.platform === "linux")("W-HELPERTHREADS-1026: the native memory runtime adds at most 4 threads, never one per core", async () => {
  const embeddings = new MemoryEmbeddings(join(root, "model"), manifest);
  try {
    // the runtime module, its own start threads and the fixture texts' first pass are paid before the count starts
    await embeddings.embed(["warm the module"]);
    await embeddings.close();
    const before = threads();
    const native = new MemoryEmbeddings(join(root, "model"), manifest);
    try {
      // a catch-up batch is embedded 16 texts a call (MEMORY_EMBEDDING_BATCH_LIMIT)
      for (let call = 0; call < 4; call++) expect(await native.embed(Array.from({ length: 16 }, (_, n) => `catch-up record ${call}-${n} database backups every night`))).toHaveLength(16);
      expect(native.backend).toBe("native");
      const added = threads() - before;
      // the session's intra-op pool is NATIVE_THREADS - 1 (at most 3) workers beside the caller, plus at most one of the runtime's own
      expect(added, `the native runtime added ${added} threads`).toBeLessThanOrEqual(MOST);
      console.log(`W-HELPERTHREADS-1026 added ${added}`);
    } finally { await native.close(); }
  } finally { await embeddings.close().catch(() => {}); }
}, 120_000);
