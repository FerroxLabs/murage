import { routineServiceFixture } from './testing/service-queue-fixture.ts';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { readRoutinesWithRuns } from "./routine-runs-journal.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RoutineManager, type RoutineRun } from "./routines.ts";
import { resetObserveWindows, setObserveSink } from "./observe.ts";
import { type RoutineRequestMessage, type RoutineRequestOptionCard } from "./routine-requests.ts";
import { createRoutineWatchFileAdapter } from "./routine-watch-file.ts";
import { listRoutineWatchFiles, routineWatchFileScope, selectRoutineWatchFile } from "./routine-watch-integration.ts";
import type { RoutineWatchSource } from "../shared/routine-watch.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "murage-watch-flow-")); roots.push(root);
  const folder = join(root, "work"); mkdirSync(folder); writeFileSync(join(folder, "status.txt"), "first");
  let currentFolder: string | undefined = folder, now = Date.parse("2026-09-10T00:00:00Z"), paused = false;
  const scope = () => routineWatchFileScope("worker", currentFolder);
  const validate = (owner: string, bot: string, source: RoutineWatchSource) => {
    if (owner !== "chief" || bot !== "worker") throw new Error("Wrong watch authority");
    const current = selectRoutineWatchFile(scope(), source.sourceId);
    if (source.scopeId !== current.scopeId) throw new Error("Scope revoked");
  };
  const adapter = createRoutineWatchFileAdapter(id => scope()?.workspaceId === id ? scope() : null);
  const startTurn = vi.fn(async () => {}), createTask = vi.fn(() => ({ threadId: "must-not-create" }));
  const projections: RoutineRun[] = [];
  const read = vi.fn(async (_owner: string, _bot: string, source: RoutineWatchSource, signal: AbortSignal) => {
    const disk = readRoutinesWithRuns(join(root, "routines.json"));
    expect(disk.routines[0].watch.state.checks.at(-1).outcome).toBe("pending");
    return adapter.read(source, signal);
  });
  const options = { file: join(root, "routines.json"), now: () => now, automaticPaused: () => paused,
    botState: () => "ready" as const, createTask, startTurn, validateWatchSource: validate, readWatchSource: read,
    onRunChanged: (run: RoutineRun) => {
      if (run.watch?.outcome === "changed") {
        const disk = readRoutinesWithRuns(join(root, "routines.json"));
        expect(disk.routines[0].watch.state.checks.find((item: { id: string }) => item.id === run.id).outcome).toBe("changed");
      }
      projections.push(run);
    },
  };
  let manager = new RoutineManager(options);
  const messages: RoutineRequestMessage[] = [];
  const store = {
    messagesFor: () => messages,
    appendMessage: (_thread: string, message: { card: RoutineRequestOptionCard }) => { const stored = { id: `m-${messages.length}`, card: message.card }; messages.push(stored); return stored; },
    patchMessage: (_thread: string, id: string, patch: { card: RoutineRequestOptionCard }) => { const message = messages.find(item => item.id === id); if (!message) return null; message.card = patch.card; return message; },
  };
  const service = () => routineServiceFixture({ store, routines: manager, now: () => now, timeZone: () => "UTC",
    validateTarget: (owner, target) => owner === "chief" && target.botId === "worker" ? null : "Wrong target",
    resolveWatchSource: (owner, bot, relativePath) => { const source = selectRoutineWatchFile(scope(), relativePath); validate(owner, bot, source); return source; },
  });
  const propose = (maxChecks = 5, expiresAt = now + 86400000, everyMinutes = 5) => service().propose({ botId: "chief", threadId: "chief-thread", proposal: {
    action: "create", forBot: { botId: "worker", name: "Worker" }, routine: { name: "File status", instructions: "Report changes", schedule: { type: "interval", everyMinutes },
      watch: { relativePath: "status.txt", expiresAt: new Date(expiresAt).toISOString(), maxChecks } },
  } });
  const confirm = (requestId: string) => service().resolve({ botId: "chief", threadId: "chief-thread", requestId, behavior: "allow" });
  return { root, folder, scope, read, startTurn, createTask, projections, messages, propose, confirm,
    get manager() { return manager; }, service,
    advance: (ms = 300000) => { now += ms; }, setPaused: (value: boolean) => { paused = value; }, revoke: () => { currentFolder = undefined; },
    restart: () => { manager.stop(); manager = new RoutineManager(options); return manager; },
  };
}

it("requires confirmation and joins durable admission, real file changes, Chief ownership and restart dedupe", async () => {
  const f = fixture(), proposal = await f.propose();
  expect(proposal.detail).toContain("Selected file: status.txt"); expect(proposal.detail).toContain("Maximum checks: 5");
  expect(f.manager.listRoutines()).toHaveLength(0); expect(f.read).not.toHaveBeenCalled();
  expect(f.confirm(proposal.requestId).state).toBe("applied"); expect(f.confirm(proposal.requestId).state).toBe("already_settled");
  expect(f.manager.listRoutines()[0].watch?.ownerBotId).toBe("chief");
  f.advance(); await f.manager.tick(); expect(f.manager.listRuns()[0].watch?.outcome).toBe("baseline");
  f.advance(); await f.manager.tick(); expect(f.manager.listRuns()[0].watch?.outcome).toBe("unchanged");
  writeFileSync(join(f.folder, "status.txt"), "second"); f.advance(); await f.manager.tick();
  expect(f.manager.listRuns()[0].watch?.outcome).toBe("changed");
  expect(f.manager.listRuns()[0].sourceThreadId).toBe("chief-thread");
  const checks = f.read.mock.calls.length; f.restart(); await f.manager.tick(); expect(f.read).toHaveBeenCalledTimes(checks);
  f.advance(); await f.manager.tick(); expect(f.manager.listRuns()[0].watch?.outcome).toBe("unchanged");
  expect(f.startTurn).not.toHaveBeenCalled(); expect(f.createTask).not.toHaveBeenCalled();
  expect(f.manager.listRuns().every(run => run.eventBudget?.closed === true)).toBe(true);
});

it("A10 checks an unchanged file on day seven with no turn or action and stops at expiry", async () => {
  const f = fixture(), interval = 15 * 60_000;
  const proposal = await f.propose(672, Date.parse("2026-09-17T00:00:00Z"), 15);
  expect(f.confirm(proposal.requestId).state).toBe("applied");
  f.advance(interval);
  await f.manager.tick();
  expect(f.manager.listRuns()[0].watch?.outcome).toBe("baseline");
  for (let check = 2; check <= 101; check++) {
    f.advance(interval);
    await f.manager.tick();
  }
  expect(f.read).toHaveBeenCalledTimes(101);
  f.restart();
  f.advance(569 * interval);
  await f.manager.tick();
  f.advance(interval);
  await f.manager.tick();
  const last = f.manager.listRuns()[0];
  expect(last.watch?.outcome).toBe("unchanged");
  expect(last.scheduledFor).toBe(Date.parse("2026-09-16T23:45:00Z"));
  expect(last.eventBudget).toMatchObject({ closed: true, closedReason: "watch", admissions: [] });
  expect(f.startTurn).not.toHaveBeenCalled();
  expect(f.createTask).not.toHaveBeenCalled();
  const reads = f.read.mock.calls.length;
  f.advance(interval);
  await f.manager.tick();
  expect(f.read).toHaveBeenCalledTimes(reads);
  expect(f.manager.listRoutines()[0].enabled).toBe(false);
});

it("A10 a confirmed 100-check ceiling at 15 minutes for seven days survives restart", async () => {
  const f = fixture();
  const proposal = await f.propose(100, Date.parse("2026-09-17T00:00:00Z"), 15);
  expect(proposal.detail).toContain("Maximum checks: 100");
  expect(f.confirm(proposal.requestId).state).toBe("applied");
  f.restart();
  expect(f.manager.listRoutines()[0].watch?.state.definition.maxChecks).toBe(100);
});

it("retains usage/checkpoints across pause and restart, enforces caps on manual checks and refuses source reset", async () => {
  const f = fixture(), p = await f.propose(2); f.confirm(p.requestId); const id = f.manager.listRoutines()[0].id;
  f.advance(); await f.manager.tick(); const checkpoint = f.manager.listRoutines()[0].watch?.state.checkpoint;
  f.manager.update(id, { enabled: false }); f.advance(); await f.manager.tick(); expect(f.read).toHaveBeenCalledTimes(1);
  f.restart(); f.manager.update(id, { enabled: true }); f.advance(); await f.manager.tick();
  expect(f.manager.listRoutines()[0].watch?.state.checkpoint).toBe(checkpoint);
  expect(f.manager.listRoutines()[0].watch?.state.checks).toHaveLength(2);
  expect(() => f.manager.runNow(id)).toThrow(/limit/); expect(() => f.manager.update(id, { enabled: true })).toThrow(/limit/);
  expect(() => f.manager.update(id, { watch: { source: { adapterId: "file", sourceId: "status.txt", scopeId: f.scope()!.workspaceId }, expiresAt: Date.now() + 100000, maxChecks: 999 } })).toThrow(/new file watch/);
  expect(f.startTurn).not.toHaveBeenCalled();
});

it("lets the proposing Chief confirm pause and resume for a watch of another bot's file", async () => {
  const f = fixture(), p = await f.propose(); f.confirm(p.requestId); const id = f.manager.listRoutines()[0].id;
  for (const action of ["pause", "resume"] as const) {
    const proposed = await f.service().propose({ botId: "chief", threadId: "chief-thread", proposal: { action, routineId: id } });
    expect(f.confirm(proposed.requestId).state).toBe("applied");
    expect(f.manager.listRoutines()[0].enabled).toBe(action === "resume");
  }
  await expect(f.service().propose({ botId: "worker", threadId: "worker-thread", proposal: { action: "pause", routineId: id } })).rejects.toThrow(/does not exist/);
});

it("global automatic pause and expiry prevent scheduled reads; revocation before confirmation prevents creation", async () => {
  const f = fixture(), p = await f.propose(10, Date.parse("2026-09-10T00:12:00Z")); f.confirm(p.requestId);
  f.setPaused(true); f.advance(); await f.manager.tick(); expect(f.read).not.toHaveBeenCalled();
  f.setPaused(false); await f.manager.tick(); expect(f.read).toHaveBeenCalledTimes(1);
  f.advance(8 * 60000); await f.manager.tick(); expect(f.read).toHaveBeenCalledTimes(1); expect(f.manager.listRoutines()[0].enabled).toBe(false);
  const other = fixture(), pending = await other.propose(); other.revoke(); expect(other.confirm(pending.requestId).state).toBe("invalid"); expect(other.manager.listRoutines()).toHaveLength(0);
});

it("charges failed reads while preserving the checkpoint and never dispatches a provider after source revocation", async () => {
  const f = fixture(), p = await f.propose(); f.confirm(p.requestId); f.advance(); await f.manager.tick();
  const baseline = f.manager.listRoutines()[0].watch?.state.checkpoint;
  f.revoke(); f.advance(); await f.manager.tick();
  expect(f.manager.listRuns()[0].watch?.outcome).toBe("failed");
  expect(f.manager.listRoutines()[0].watch?.state.checkpoint).toBe(baseline);
  expect(f.manager.listRoutines()[0].watch?.state.checks).toHaveLength(2); expect(f.startTurn).not.toHaveBeenCalled();
});

it("fences an in-flight result on pause and abandons restart reservations without resetting the cap", async () => {
  const f = fixture(), p = await f.propose(); f.confirm(p.requestId); const id = f.manager.listRoutines()[0].id;
  let release: (() => void) | undefined;
  f.read.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { fingerprint: "a".repeat(64) }; });
  f.advance(); const ticking = f.manager.tick(); await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  f.manager.update(id, { enabled: false }); release!(); await ticking;
  expect(f.manager.listRuns()[0].status).toBe("cancelled"); expect(f.manager.listRoutines()[0].watch?.state.checkpoint).toBeUndefined();
  f.manager.update(id, { enabled: true });
  f.read.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { fingerprint: "b".repeat(64) }; });
  release = undefined; f.advance(); const oldManager = f.manager, pending = oldManager.tick(); await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  const stranded = readFileSync(join(f.root, "routines.json"));
  const runsDir = join(f.root, "events", "routine-runs"), strandedRuns = new Map(readdirSync(runsDir).map(name => [name, readFileSync(join(runsDir, name))] as const));
  oldManager.stop(); release!(); await pending;
  // A real restart cannot leave an old process writing the same state file.
  // Restore the exact durable in-flight snapshot only after that writer ends.
  writeFileSync(join(f.root, "routines.json"), stranded);
  for (const [name, bytes] of strandedRuns) writeFileSync(join(runsDir, name), bytes);
  f.restart();
  expect(f.manager.listRoutines()[0].watch?.state.checks.map(check => check.outcome)).toEqual(["abandoned", "abandoned"]);
  expect(f.manager.listRoutines()[0].watch?.state.checkpoint).toBeUndefined(); expect(f.startTurn).not.toHaveBeenCalled();
});

/** A tick never rejects (1.0.2 revocation: callers fire it with `void`, and a rejection would end the server): a failed save is logged and the tick runs again. */
async function tickFailing(manager: { tick(): Promise<void> }): Promise<void> {
  const lines: string[] = [];
  resetObserveWindows(); setObserveSink(line => lines.push(line));
  try { await manager.tick(); expect(lines.some(line => line.startsWith("routine: tick failed"))).toBe(true); } finally { setObserveSink(); }
}
it("a tick that keeps failing logs once a minute and reports the scheduler as stalled after five in a row; a good tick clears it", async () => {
  const f = fixture(), p = await f.propose(); f.confirm(p.requestId);
  const file = join(f.root, "routines.json"), preserved = join(f.root, "preserved-routines.json");
  f.advance(); renameSync(file, preserved); mkdirSync(file);
  const lines: string[] = [];
  resetObserveWindows(); setObserveSink(line => lines.push(line));
  try {
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(f.manager.schedulerStatus().stalled).toBe(false);
      await f.manager.tick(); f.advance();
      expect(f.manager.schedulerStatus().consecutiveFailures).toBe(attempt);
    }
    expect(f.manager.schedulerStatus()).toEqual({ stalled: true, consecutiveFailures: 5, saveFaults: 0 });
    expect(lines.filter(line => line.startsWith("routine: tick failed"))).toHaveLength(1);
  } finally { setObserveSink(); }
  removeTempDirSync(file); renameSync(preserved, file);
  f.restart(); await f.manager.tick();
  expect(f.manager.schedulerStatus()).toEqual({ stalled: false, consecutiveFailures: 0, saveFaults: 0 });
});
it("never reads before a failed atomic reservation save and never publishes a failed completion save", async () => {
  const f = fixture(), p = await f.propose(); f.confirm(p.requestId);
  const file = join(f.root, "routines.json"), preserved = join(f.root, "preserved-routines.json");
  f.advance(); renameSync(file, preserved); mkdirSync(file);
  await tickFailing(f.manager); expect(f.read).not.toHaveBeenCalled();
  removeTempDirSync(file); renameSync(preserved, file);
  f.restart(); await f.manager.tick(); writeFileSync(join(f.folder, "status.txt"), "changed");
  const normalRead = f.read.getMockImplementation()!;
  f.read.mockImplementationOnce(async (...args) => { const result = await normalRead(...args); renameSync(file, preserved); mkdirSync(file); return result; });
  f.advance(); await tickFailing(f.manager);
  expect(f.projections.some(run => run.watch?.outcome === "changed")).toBe(false);
  removeTempDirSync(file); renameSync(preserved, file);
});

it("lists only bounded safe sources and refuses missing working folders or absolute paths", () => {
  const f = fixture(); writeFileSync(join(f.folder, "secret-token.txt"), "never list"); mkdirSync(join(f.folder, "reports"));
  expect(listRoutineWatchFiles(f.scope()).entries.map(entry => entry.name)).toEqual(["reports", "status.txt"]);
  expect(() => selectRoutineWatchFile(f.scope(), join(f.folder, "status.txt"))).toThrow();
  expect(() => selectRoutineWatchFile(f.scope(), "../status.txt")).toThrow();
  f.revoke(); expect(() => listRoutineWatchFiles(f.scope())).toThrow(/existing working folder/);
});

it("keeps malformed saved watch runs out of ordinary provider dispatch", async () => {
  const f = fixture(), p = await f.propose(); f.confirm(p.requestId);
  const file = join(f.root, "routines.json"), disk = readRoutinesWithRuns(file);
  const routine = f.manager.listRoutines()[0];
  disk.runs = [{ id: "corrupt-run", routineId: routine.id, routineName: routine.name, botId: "worker", target: "bot", runOn: "ember", scheduledFor: routine.createdAt, createdAt: routine.createdAt, manual: true, status: "queued" }];
  writeFileSync(file, JSON.stringify(disk));
  f.restart(); await f.manager.tick(); expect(f.startTurn).not.toHaveBeenCalled(); expect(f.read).not.toHaveBeenCalled();
  expect(f.manager.listRuns()[0].status).toBe("failed");
});

// The duplicate-proposal guard compares instructions and schedule. Two file
// watches deliberately share both: what makes them different work is the file
// they watch, so the guard must compare the source as well or a second watch
// over a different file would be refused as a copy of the first.
it("treats two file watches as duplicates only when they watch the same source", async () => {
  const f = fixture(); writeFileSync(join(f.folder, "notes.txt"), "first");
  const watchProposal = (relativePath: string) => f.service().propose({ botId: "chief", threadId: "chief-thread", proposal: {
    action: "create" as const, forBot: { botId: "worker", name: "Worker" },
    routine: { name: "File status", instructions: "Report changes", schedule: { type: "interval" as const, everyMinutes: 5 },
      watch: { relativePath, expiresAt: "2026-09-11T00:00:00Z", maxChecks: 5 } },
  } });
  const first = await watchProposal("status.txt");
  expect(f.confirm(first.requestId).state).toBe("applied");

  const other = await watchProposal("notes.txt");
  expect(f.confirm(other.requestId).state).toBe("applied");
  expect(f.manager.listRoutines().map(routine => routine.watch?.state.definition.source.sourceId).sort())
    .toEqual(["notes.txt", "status.txt"]);

  await expect(watchProposal("status.txt")).rejects.toThrow(/already exists/);
  expect(f.manager.listRoutines()).toHaveLength(2);
});

it("1.0.18 U6 F38: a file watch's routine details carry the watch's end time", async () => {
  const f = fixture(), expiresAt = Date.parse("2026-09-11T00:00:00Z"), p = await f.propose(5, expiresAt); f.confirm(p.requestId);
  const [detail] = f.manager.listRoutineDetails("worker");
  expect(detail.expiresAt).toBe(expiresAt);
});
