// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-helperkill-opus (MEMGATE-1024-RC11 start1-helper-forced). Controller owner: scperf-p1 (worker-controller.ts);
// real helper owner: scperf-p1 (worker.ts); save capture step owner: MEMSAVE-1024 (authority.ts); job store owner: memory (jobs.ts);
// ruling owner: MAIN (memory ruling L: the capture worker stops cleanly, no SIGKILL).
//
// MEMGATE-1024-RC11 on 7d1749151b: 2 of 4 real-data runs ended a helper of the first server start on SIGKILL. The kill was the lease
// heartbeat (worker-controller.ts scheduleHeartbeat: `if(!alive)this.killOwn(child)`): the owner's save takes over the capture it cites
// (authority.ts captureCitedSourcesNow, by design: the generation moves), and since rc11 claims a due capture through the background pause
// the helper holds that very lease more often. A lease that moved is not a hung helper. REAL helper process: the controller's own start()
// forks the product's helper; the save enters through the shipped agent route; the edit through the capture writer the message store calls.
// The only fixture is time: the helper's answer for the held job is kept back until the controller's 10 s heartbeat has run (a slow slice).
import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { stopSearchIndex } from "../message-search-index.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { memoryAgentRoute } from "./routes.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetProcessLeaseOwnersForTests } from "./jobs.ts";
const root = mkdtempSync(join(tmpdir(), "helperkill-lease-"));
const prior = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
const realRead = Reflect.get(ioBudget, "read") as () => unknown;
const realAdmissionRead = Reflect.get(ioBudget, "admissionRead") as () => unknown;
const controllers: MemoryWorkerController[] = [];
useOutsideStoreFixture();
beforeAll(() => {
  const binary = join(root, "meter.node");
  execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary; forgetExclusionAddon(); resetIoMeterForTest();
});
beforeEach(async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetProcessLeaseOwnersForTests();
  await stopWalMaintenance(); await stopSearchIndex();
  const t0 = performance.now(), read = () => ({ at: 10_000 + Math.round(performance.now() - t0), fsWriteBlocks: 0, cpuMicros: 0 });
  Reflect.set(ioBudget, "read", read); Reflect.set(ioBudget, "admissionRead", read); ioBudget.resetAdmissionForFixture(); ioBudget.setIsIdle(() => false);
});
afterEach(async () => { for (const c of controllers.splice(0)) await c.stop(); setMemoryCaptureRoster(null); closeDatabase(); Reflect.set(ioBudget, "read", realRead); Reflect.set(ioBudget, "admissionRead", realAdmissionRead); ioBudget.setIsIdle(() => false); ioBudget.resetAdmissionForFixture(); });
afterAll(() => { if (prior === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH; else process.env.MURAGE_ENGINE_EXCLUSION_PATH = prior; forgetExclusionAddon(); resetIoMeterForTest(); rmSync(root, { recursive: true, force: true }); });

type Life = { kills: string[]; exit: { code: number | null; signal: string | null } | null };
/** Every helper the controller forked: the kills sent to it and how it exited. `hold` keeps back the helper's capture answers (the
 * real message, re-emitted unchanged on release) while it is true; `sent` counts the capture jobs the controller handed the helpers. */
function watch(controller: MemoryWorkerController, lives: Life[], gate: { hold: boolean; held: Array<() => void>; sent: number }) {
  const seen = new WeakSet<object>();
  const timer = setInterval(() => {
    const child = Reflect.get(controller, "child") as ChildProcess | null;
    if (!child || seen.has(child)) return; seen.add(child);
    const life: Life = { kills: [], exit: null }; lives.push(life);
    const emit = child.emit.bind(child) as (event: string, ...args: unknown[]) => boolean;
    child.emit = ((event: string, ...args: unknown[]) => {
      if (event === "message" && gate.hold && (args[0] as { type?: string })?.type === "result") { gate.held.push(() => emit(event, ...args)); return true; }
      return emit(event, ...args);
    }) as typeof child.emit;
    const send = child.send.bind(child) as (...a: unknown[]) => boolean;
    child.send = ((m: { type?: unknown; id?: unknown; leaseGeneration?: unknown }, ...rest: unknown[]) => { if (m && m.type === undefined && typeof m.id === "string" && typeof m.leaseGeneration === "number") gate.sent++; return send(m, ...rest); }) as typeof child.send;
    const kill = child.kill.bind(child);
    child.kill = (signal?: NodeJS.Signals | number) => { life.kills.push(String(signal ?? "SIGTERM")); return kill(signal); };
    child.once("exit", (code, signal) => { life.exit = { code, signal }; });
  }, 2);
  return () => clearInterval(timer);
}
function fixture() {
  const roster = { bots: [{ id: "bot", threadId: "thread" }, { id: "other-bot", threadId: "other-thread" }], groups: [] };
  setMemoryCaptureRoster(() => roster); reconcileMemoryRoster(roster); setMemoryMode("active");
  const registry = new InternalCapabilities(); registry.begin("bot", "thread", "generation");
  const token = registry.mint({ botId: "bot", threadId: "thread", generation: "generation", depth: 99, kind: "memory", skillAuthoring: false });
  return { roster, context: memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster), bridge: { search: async () => ({ hits: [], vectorRows: 0 }) } };
}
const ownerSays = (id: string, text: string, threadId = "thread") => captureSource(database(), { id, threadId, origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text });
const job = (sourceId: string) => database().prepare("SELECT status,lease_owner FROM memory_jobs WHERE source_id=? AND stage='capture' ORDER BY rowid DESC LIMIT 1").get(sourceId) as { status: string; lease_owner: string | null } | undefined;
const owner = (c: MemoryWorkerController) => String(Reflect.get(c, "owner"));

// One row per site that moves a lease the live helper holds (SITES.md): the owner's save takes it over, an edit of the line cancels it.
// The third column: how many source records cite revision 1 of the line at the end (the save's own capture, or none after an edit), so a
// late answer of the helper that landed anyway (a lost fence) shows as one more.
const MOVERS: Array<[string, (f: ReturnType<typeof fixture>, text: string) => Promise<void>, number]> = [
  ["the owner's save takes over the capture it cites (authority.ts captureCitedSourcesNow)", async (f, text) => {
    const answer = await memoryAgentRoute("/api/internal/memory/save", { text, evidence: [{ sourceId: "owner-line", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], claimType: "owner-statement", idempotencyKey: "owner-line" }, f.context, f.bridge);
    expect(answer, "fixture: the save landed").toMatchObject({ state: "active" });
    expect(job("owner-line")?.status, "fixture: the save captured the line itself").toBe("complete");
  }, 1],
  ["an edit of the line cancels the capture the helper holds (capture.ts captureSource, a new revision)", async () => {
    ownerSays("owner-line", "I prefer green tea.");
    expect(database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE source_id='owner-line' AND status='cancelled'").get()!.n, "fixture: the held job was cancelled").toBe(1);
  }, 0],
  ["the owner excludes the chat in memory settings, which cancels its captures (settings.ts configure)", async f => {
    await memoryOwnerRoute("/api/memory/action", { action: "configure", excludedThreadIds: ["thread"] }, ownerMemoryTicket(), f.roster);
    expect(job("owner-line")?.status, "fixture: the held job was cancelled").toBe("cancelled");
    // and takes it back, so the next line is captured again
    await memoryOwnerRoute("/api/memory/action", { action: "configure", excludedThreadIds: [] }, ownerMemoryTicket(), f.roster);
  }, 0],
];
it.each(MOVERS)("W-HK1 %s: the helper holding that lease is not killed, its late answer is fenced, and the same helper works on", async (_name, move, revisionOne) => {
  const f = fixture(), text = "I prefer tea.";
  ownerSays("owner-line", text);
  const lives: Life[] = [], gate = { hold: true, held: [] as Array<() => void>, sent: 0 };
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller);
  const unwatch = watch(controller, lives, gate);
  controller.start();
  // the real helper holds the line's capture lease, and its answer is not in yet
  await vi.waitFor(() => expect({ status: job("owner-line")?.status, mine: job("owner-line")?.lease_owner === owner(controller), held: gate.held.length > 0 }, JSON.stringify({ lives, error: controller.error })).toEqual({ status: "leased", mine: true, held: true }), { timeout: 120_000, interval: 20 });
  // another owner line (another bot's chat, which no mover touches) is owed meanwhile: the helper still owes its answer, so it is
  // handed nothing else until that answer is in
  ownerSays("bystander-line", "Another owner line.", "other-thread");
  await move(f, text);
  // past the controller's 10 s lease heartbeat, which now finds the lease moved
  await new Promise(done => setTimeout(done, 12_000));
  expect({ helpers: lives.length, kills: lives.flatMap(l => l.kills), exit: lives[0]?.exit ?? null, jobsSent: gate.sent }, "a helper whose lease moved is alive, was sent no kill and no second job before it answered").toEqual({ helpers: 1, kills: [], exit: null, jobsSent: 1 });
  // its answer arrives late: fenced as stale (nothing it wrote lands), and the same helper takes the next capture
  gate.hold = false; for (const deliver of gate.held.splice(0)) deliver();
  ownerSays("after-line", "A later owner line.");
  await vi.waitFor(() => expect([job("bystander-line")?.status, job("after-line")?.status], JSON.stringify({ lives, error: controller.error })).toEqual(["complete", "complete"]), { timeout: 60_000, interval: 50 });
  expect({ helpers: lives.length, kills: lives.flatMap(l => l.kills), exit: lives[0]?.exit ?? null, owed: database().prepare("SELECT count(*) AS n FROM memory_jobs WHERE status IN ('pending','partial','deferred','leased')").get()!.n,
    revisionOne: database().prepare("SELECT count(DISTINCT r.id) AS n FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version WHERE e.source_id='owner-line' AND e.source_revision=1 AND r.kind='source'").get()!.n },
  "the same helper captured the next line, its late answer wrote nothing, nothing is left owed").toEqual({ helpers: 1, kills: [], exit: null, owed: 0, revisionOne });
  unwatch();
}, 240_000);
