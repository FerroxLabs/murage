// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ALL.eld250 (design ELD250-KEEPALL-R3 r3.1, the wiring half of tests 6.8, 6.9 and 6.10): where index.ts makes, holds, wakes behind and joins
// the keep-all repair gate. The behaviour of each piece is tested in memory/keepall-repair-sliced.test.ts; this pins the sites in the server
// entry, which a unit test cannot import. Each check names the mutation it rejects.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(process.cwd(), "server", "index.ts"), "utf8");
const at = (needle: string) => { const i = source.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
const block = (start: string, end: string) => { const i = at(start); const j = source.indexOf(end, i); expect(j, end).toBeGreaterThan(i); return source.slice(i, j); };

describe("the keep-all repair gate in index.ts (ALL.eld250)", () => {
  it("6.8 the gate is made once at module top level, right after the Store's first database open and before listen", () => {
    // rejects: a gate made at the after-listen step (r2 A4), and a gate made after listen
    expect(source.split("createKeepAllRepairGate(").length - 1).toBe(1); // the one call
    const made = at("const keepAllRepair = createKeepAllRepairGate(");
    // R15G (q1026-gg-server-am): the Store is now typed at its declaration (const store: Store = new Store(...)).
    expect(made).toBeGreaterThan(at("const store: Store = new Store("));
    expect(made).toBeLessThan(at("server.listen(PORT"));
    expect(made).toBeLessThan(at("async function startTurnAdmitting("));
  });

  it("6.8 one barrier, at the top of startTurnAdmitting, before the writer-gate line and not inside it", () => {
    // rejects: a barrier nested in writersHeldForIndexBuild(), a second site, and two ceilings per admission
    const body = block("async function startTurnAdmitting(", "const rebuildOf = opts?.rebuildOf;");
    const barrier = body.indexOf("await keepAllRepairBarrier(keepAllRepair);");
    expect(barrier).toBeGreaterThan(-1);
    expect(barrier).toBeLessThan(body.indexOf("if (writersHeldForIndexBuild()) await awaitWriterGateForeground();"));
    expect(source.split("keepAllRepairBarrier(").length - 1).toBe(1); // the one site
  });

  it("6.9 the runner wakes only after the repair ends (at once for a repaired file), never while stopping", () => {
    // rejects: a wake before the repair
    // the behaviour of both helpers runs through the real runAfterListen in memory/keepall-repair-sliced.test.ts (6.9); here: the step
    // calls the runner ONLY from inside wakeAfterKeepAllRepair's callback (one call, and that callback is the step's only statement)
    const step = block(`{ name: "memoryRevocation", run: () => {`, `{ name: "heldReplies"`);
    const wakeAt = step.indexOf("wakeAfterKeepAllRepair(keepAllRepair, () => {");
    expect(wakeAt).toBeGreaterThan(-1);
    const after = step.slice(wakeAt);
    expect(after.indexOf("wakeMemoryRevocation(")).toBeGreaterThan(-1);
    // nothing before the helper call but the step opener (the tip no longer carries a planned-bytes line here: the revoke drain is paced on its own bytes)
    expect(step.slice(0, wakeAt).split("\n").filter(line => line.trim() && !line.trim().startsWith("//")).length).toBe(1);
    expect(after.split("\n").filter(line => line.trim() && !line.trim().startsWith("//")).map(line => line.trim()).slice(0, 6)).toEqual([
      "wakeAfterKeepAllRepair(keepAllRepair, () => {",
      // R15G: 1.0.24 q1024-walreads (READGATE-1024) marks the catch-up walk before the wake (its comment lines are skipped)
      "setRevokeCatchupWalking(revokeCatchupStats);",
      // 1.0.24 q1024-revokecatchup: the start at listen arms the catch-up of what this start owes (memory/revoke-catchup-1024.test.ts, this options shape)
      "try { wakeMemoryRevocation(database, { admit: awaitWriterGate, busy: () => workAdmission.liveTurns({}).length > 0, catchup: true }); }",
      "catch (error) { console.warn(`[memory] revocation jobs: ${error instanceof Error ? error.message : String(error)}; the next start carries on`); }",
      "});",
      "} },",
    ]);
    const repair = block(`{ name: "keepallUnwedge", run: () => launchKeepAllRepair(keepAllRepair, () => {`, `{ name: "memoryRevocation"`);
    expect(repair).toContain("return startKeepAllRepair(db, DATA_DIR, keepAllRepair, {");
    expect(repair).not.toContain("startRecovery(");
    expect(repair).toContain("drainRevokeMarkerBounded(file, { rows: 4096, ms: 250 }, { background: true })");
    // R15G (q1026-gg-server-am): index.ts has three wake sites since 1.0.25 (fc7a048161 schedulePendingFenceCheck, fa4cb76449
    // hurryDelegatedReplyCheck). Two wake from inside wakeAfterKeepAllRepair's callback (same line, or the callback opened a few lines up).
    // The third, hurryDelegatedReplyCheck, is reached only from a delegated worker turn that finished (finalizeDelegationWatch with
    // succeeded), so after that turn's startTurnAdmitting barrier, and it returns while stopping before it wakes. Any other site fails here.
    const lines = source.split("\n");
    const sites = lines.flatMap((line, i) => line.includes("wakeMemoryRevocation(")
      ? [{ line: i + 1, gated: lines.slice(Math.max(0, i - 4), i + 1).some(l => l.includes("wakeAfterKeepAllRepair(keepAllRepair, () => {")) }] : []);
    expect(sites).toHaveLength(3);
    const hurry = block("function hurryDelegatedReplyCheck(threadId: string): void {", "\n}\n");
    expect(hurry.indexOf("if (delegatedReplyChecks.stopped) return;")).toBeGreaterThan(-1);
    expect(hurry.indexOf("if (delegatedReplyChecks.stopped) return;")).toBeLessThan(hurry.indexOf("wakeMemoryRevocation("));
    expect(source.split("hurryDelegatedReplyCheck(").length - 1, "one definition and one caller").toBe(2);
    expect(source).toContain("if (succeeded && !stopped && recordedReply.trim()) hurryDelegatedReplyCheck(threadId);");
    const hurryLine = lines.findIndex(line => line.startsWith("function hurryDelegatedReplyCheck(")) + 1;
    expect(sites.filter(site => !site.gated && !(site.line > hurryLine && site.line < hurryLine + 8)), "a revocation wake outside the keep-all repair gate").toEqual([]);
  });

  it("6.10 the stop latch is set at shutdown entry, and the join runs inside the data-writer stop before anything closes", () => {
    // rejects: a join outside the writer stop (r2 item 9), and a latch only inside a cleanup job
    const shutdown = block("const gracefulShutdown = createGracefulShutdown({", "cleanup: [");
    // c9f99951c2 also stops the connector subscriptions at shutdown entry.
    // Execute the actual callback: the repair latch must still be set synchronously.
    const onStart = shutdown.match(/onStart: \(\) => \{([^{}]+)\},/);
    expect(onStart).not.toBeNull();
    let stops = 0;
    // R15G (q1026-gg-server-am): onStart also records its shutdown step first (shutdownStep("graceful-started")).
    new Function("keepAllRepair", "stopConnectorHealthMonitor", "stopConnectorRecovery", "stopConnectorChanges", "shutdownStep", "engineManager", onStart![1]!)({ stop: () => { stops++; } }, () => {}, () => {}, () => {}, () => {}, { shutdown() {} });
    expect(stops).toBe(1);
    const writers = block("const dataWriterGate = createDataWriterGate(", "const gracefulShutdown");
    // R15G (q1026-gg-server-am): the memory helper now halts between the reader close and the writers' stop; the join still opens the callback.
    expect(writers).toMatch(/async \(\) => \{ await joinKeepAllRepair\(keepAllRepair\); await transcriptReader\.close\(\);[^\n]*? return \(await stopDataWriters\(/);
  });
});
