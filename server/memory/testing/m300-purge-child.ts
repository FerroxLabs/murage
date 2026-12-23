// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Crash fixture of server/memory/m300-purge-wal-1026.test.ts (q1026-memperf M300 W9, W12 (a)): a process that runs the real open (database())
// on the test's data directory and stops at ONE point of the leftover-view purge: right after a term chunk's COMMIT, before anything else
// runs. There it prints `REACHED <state json>` and waits; the test kills it by its exact pid (SIGKILL). The points are read through the
// module's test seams so the base build (which has no checked fold) reaches its own equivalent point:
//   - the fold seam (fix): the first fold that starts with fewer term rows than the open began with;
//   - else the chunk seam (base, a 16 open): its first chunk observer, which runs after that chunk's COMMIT;
//   - else (base, a migrating open) the start-up note's "committing" beat, which runs after the migration's COMMIT and before its copy;
//   - else (base, a 16 open, whose purge is one transaction) the end of the open.
// W14 (counts-hold, counts-throw): the open with its counts thread held; it prints FOLD/ENTERED/RELEASED/OPEN-RETURNED lines with times.
// Usage: m300-purge-child.ts kill-chunk|counts-hold|counts-throw
const dataDir = process.env.MURAGE_DATA_DIR;
if (!dataDir || !process.env.M300_PURGE_CHILD) { process.stderr.write("refusing: not started by the m300 purge test\n"); process.exit(2); }
const { readFileSync, statSync } = await import("node:fs");
const { join } = await import("node:path");
const { DatabaseSync } = await import("node:sqlite");
const database = await import("../../database.ts");
const viewSchema = await import("../recall-view-schema.ts");
const { memoryUpgradeReporter } = await import("../upgrade-status.ts");

const file = join(dataDir, "messages.db"), word = process.env.M300_WORD ?? "";
const walSize = () => { try { return statSync(file + "-wal").size; } catch { return 0; } };
const terms = () => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM memory_recall_view_terms").get() as { n: number }).n); } finally { db.close(); }
};
const startTerms = terms();
let reached = false;
const stop = (point: string): void => {
  if (reached) return;
  reached = true;
  const state = { point, wal: walSize(), terms: terms(), startTerms, wordInMain: readFileSync(file).toString("latin1").split(word).length - 1 };
  process.stdout.write(`REACHED ${JSON.stringify(state)}\n`);
  // held here until the test kills this process by its pid
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
};
const scenario = process.argv[2] ?? "";
if (scenario === "counts-hold" || scenario === "counts-throw") {
  // W14: the open's own counts thread is held inside its read transaction (upgrade-counts.ts `between`, passed as a value in workerData) until
  // the test creates M300_RELEASE (a signal, not a fixed time); counts-throw: its first query throws (the :94 path, nothing published).
  const { Worker } = await import("node:worker_threads");
  const counts = await import("../upgrade-counts.ts") as unknown as { setExactCountsHoldForTest?: (hold?: { shared: SharedArrayBuffer; throwFirst?: boolean }) => void };
  const hold = new SharedArrayBuffer(8), entered = new Int32Array(hold, 0, 2);
  counts.setExactCountsHoldForTest?.({ shared: hold, throwFirst: scenario === "counts-throw" });
  const release = process.env.M300_RELEASE ?? "";
  // a helper thread (the server thread is blocked inside the open): says when the count read holds, and lets it go on the signal file
  new Worker(`const { workerData } = require("node:worker_threads"); const fs = require("node:fs");
    const h = new Int32Array(workerData.hold, 0, 2);
    while (Atomics.load(h, 0) === 0) Atomics.wait(h, 0, 0, 1000);
    fs.writeSync(1, "ENTERED " + Date.now() + "\\n");
    while (!fs.existsSync(workerData.release)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    Atomics.store(h, 1, 1); Atomics.notify(h, 1); fs.writeSync(1, "RELEASED " + Date.now() + "\\n");`, { eval: true, workerData: { hold, release } }).unref();
  const peak = new SharedArrayBuffer(16), peakView = new Float64Array(peak, 0, 1);
  new Worker(`const { workerData } = require("node:worker_threads"); const fs = require("node:fs"); const p = new Float64Array(workerData.peak, 0, 1);
    for (;;) { try { const size = fs.statSync(workerData.path).size; if (size > p[0]) p[0] = size; } catch {} Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); }`, { eval: true, workerData: { peak, path: file + "-wal" } }).unref();
  const fold = viewSchema as unknown as { onRecallPurgeFoldForTest?: (observer?: (event: { at: "before" | "after" }) => void) => void };
  fold.onRecallPurgeFoldForTest?.(event => { if (event.at === "before") process.stdout.write(`FOLD ${Date.now()} entered=${Atomics.load(entered, 0)}\n`); });
  database.database();
  process.stdout.write(`OPEN-RETURNED ${Date.now()} peak=${Math.max(peakView[0]!, walSize())}\n`);
  database.closeDatabase();
  process.exit(0);
}
const seams = viewSchema as unknown as { onRecallPurgeFoldForTest?: (observer?: (event: { at: "before" | "after" }) => void) => void; onRecallPurgeChunkForTest?: (observer?: () => void) => void };
if (seams.onRecallPurgeFoldForTest) seams.onRecallPurgeFoldForTest(event => { if (event.at === "before" && terms() < startTerms) stop("fold-after-term-chunk"); });
else {
  seams.onRecallPurgeChunkForTest?.(() => stop("base-chunk-commit"));
  database.setUpgradeReporterForTest((dir, name) => {
    const real = memoryUpgradeReporter(dir, name);
    return { ...real, blocking: (...args: Parameters<typeof real.blocking>) => { if (args[0] === "committing") stop("base-migration-commit"); return real.blocking(...args); } };
  });
}
database.database();
// no point of the purge was met (the base 16 open purges in one transaction inside the migration): the kill lands at the end of the open
stop("open-returned");
