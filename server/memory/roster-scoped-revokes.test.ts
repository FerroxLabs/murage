// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect } from "vitest";
// Copyright 2026 Ferrox Labs
//
// SCOPED-REVOKES (1.0.4): a roster save or a notebook re-import ends only the receipts it withdraws. Creating a bot or a task, and
// re-importing a notebook, used to revoke every receipt on the machine (policy.ts:151, import.ts:192 at d12c102b6), so every warm bot
// started a fresh engine session on its next turn. Removing a thread ends that thread's receipts and nothing else; what other threads
// were shown from it is judged live on their next continuation; an audience change (section, membership, desk, partition) still ends
// everything under a new policy revision.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it, vi } from "vitest";
import { thawRootSetWritesForTest } from "./replay-lineage.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { Store } from "../store.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { assertMemoryAccess, ensureScope, memoryAccess, persistMemoryRoster, reconcileMemoryRoster, revalidateMemoryAccess, type MemoryRoster } from "./policy.ts";
import { memoryState, setMemoryMode } from "./repository.ts";
import { buildMemoryBundle, hydrateDisclosedMemoryRecord } from "./bundle.ts";
import { MemoryDispatchReceipt } from "./dispatch.ts";
import { recordMemorySettlement } from "./settlement.ts";
import { COLD_CHECK_ROWS, continuationMemoryRevoked, deliverMemoryDisclosure, filterDirectReplay, prepareMemoryDisclosure, resetSessionHolds } from "./disclosures.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { markSessionKnown } from "./testing/legacy-file-model.ts";
import { startLiveSession } from "./testing/live-session-fixture.ts";
import { SESSION_PROOF } from "./session-proof.ts";
import { authorityParts } from "./authority-epoch.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { commitMemoryImport, previewMemoryImport } from "./import.ts";
import { ensureWorkspace } from "../workspace.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { resetDataRootsForTest } from "../data-roots.ts";

// Observe real production Worker instances without changing their source,
// messages, or lifecycle. Only search workers are retained for a real kill.
const productionWorkers=vi.hoisted(()=>{vi.resetModules();return new Map<string,import("node:worker_threads").Worker>();});
vi.mock("node:worker_threads",async importOriginal=>{
  const original=await importOriginal<typeof import("node:worker_threads")>();
  return {...original,Worker:class extends original.Worker{
    constructor(source:string,options:import("node:worker_threads").WorkerOptions){
      super(source,options);
      if(options.workerData?.searchFile){
        const token=String(options.workerData.token);productionWorkers.set(token,this);
        this.once("exit",()=>productionWorkers.delete(token));
      }
    }
  }};
});

beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); thawRootSetWritesForTest(true); resetSessionHolds(); });
afterEach(() => { thawRootSetWritesForTest(false); vi.restoreAllMocks(); });

/** Every "memory receipts revoked" line the code under test logs. */
const policyWatermark = () => Number(database().prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='policy_bump_lsn'").get()?.value ?? 0);
function revokeLines() {
  const lines: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { const line = args.map(String).join(" "); if (line.includes("memory receipts revoked")) lines.push(line); });
  return lines;
}
const policyRevision = () => memoryState().policyRevision;
const hard = () => authorityParts()?.hard;
const receiptState = (bundleId: string) => database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundleId)?.state;
const bridge = { search: async () => ({ hits: [], vectorRows: 0 }) };

function drain() {
  for (let n = 0; n < 100; n++) {
    const work = claimMemoryJob("scoped-revokes");
    if (!work) return;
    const result = captureWork(work);
    publishMemoryWork(work, "scoped-revokes", result);
    if (result.status === "complete") refreshMemoryCheckpoint(work.id);
  }
}

/** reset-loop.test.ts world(): the real pipeline (Store messages, settlement, capture, checkpoints, frame receipts) and the same two
 * continuation checks a direct turn makes (index.ts). The Store saves its roster through persistMemoryRoster (memoryReady, store.ts:1606). */
function world(engine = "claude") {
  const store = new Store(() => ({ instanceId: engine, model: "fixture" }));
  const bot = store.createBot(); store.patchBot(bot.id, { name: "Sable" });
  setMemoryMode("active");
  const threadId = bot.threadId;
  const roster = (): MemoryRoster => store;
  const registry = new InternalCapabilities();
  const access = () => {
    const generation = registry.begin(bot.id, threadId);
    const token = registry.mint({ botId: bot.id, threadId, generation, depth: 0, kind: "memory", skillAuthoring: false });
    const access=memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, roster);
    return access;
  };
  let session = "S-1", sessions = 1;
  const started = new Set<string>();
  const resets: string[] = [];
  const receipts: string[] = [];
  const turn = async (n: number) => {
    const allowance = LineageAllowance.turn();
    store.appendMessage(threadId, { role: "user", kind: "text", text: `Tell me about item ${n} please.`, origin: "desktop" } as never);
    recordMemorySettlement(threadId, `t${n}`, "working");
    drain();
    const a = access();
    const earlyWhy: { reason?: string } = {};
    const early = n > 1 && continuationMemoryRevoked(allowance, threadId, engine, session, a, earlyWhy);
    const why: { reason?: string } = {};
    const revoked = n > 1 && continuationMemoryRevoked(allowance, threadId, engine, session, a, why);
    if (early || revoked) { resets.push(`${earlyWhy.reason ?? "-"} | ${why.reason ?? "-"}`); session = `S-${++sessions}`; }
    filterDirectReplay(allowance, threadId, store.activePath(threadId) as never, a, new Set());
    const bundle = await buildMemoryBundle(`item ${n}`, a, bridge, { allowance });
    const receipt = new MemoryDispatchReceipt(bundle, a, engine);
    // a new native session starts as index.ts records it (startFreshSession + its fresh-replay confirmation, session-proof.ts
    // initializeFreshSessionProof); a retained session is never re-started. Without the recorded start the proof has no checkpoint
    // and ends every cold check as "cold-withhold-unproven" (session-proof.ts:352, e3bf846f4c), resetting the warm session each turn.
    if (!started.has(session)) { started.add(session); startLiveSession(a, engine, session); }
    receipt.sessionStarted(session); receipt.accepted(); receipts.push(bundle.bundleId);
    markSessionKnown(threadId, engine, session, bot.id);
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "", turnId: `t${n}`, from: { botId: bot.id, name: "Sable", color: "x" } } as never);
    receipt.output(reply.id);
    store.patchMessage(threadId, reply.id, { text: `Item ${n} is a blue widget with ${n} parts.` } as never);
    store.markTerminalAssistantMessage(threadId, `t${n}`, "completed");
    drain();
  };
  /** `count` receipts citing nothing, appended to the current session as its newest rows (what a long session accumulates). */
  const fill = (count: number) => {
    const state = memoryState(), db = database();
    for (let n = 0; n < count; n++) db.prepare("INSERT INTO memory_disclosures VALUES(?,?,?,?,'[]','[]','[]',?,?,0,'delivered',?)").run(`fill-${session}-${fills++}`, threadId, engine, session, state.policyRevision, state.deletionEpoch, Date.now());
  };
  let fills = 0;
  return { store, bot, threadId, turn, resets, receipts, access, fill, session: () => session };
}

it.each(["bot", "task", "other-bot-task"])("a warm session keeps holding when a fresh %s is added (no global revoke, no epoch move)", async kind => {
  const w = world(), lines = revokeLines();
  for (let n = 1; n <= 4; n++) await w.turn(n);
  expect(w.resets).toEqual([]);
  const before = policyRevision(), stamp = hard();
  if (kind === "bot") w.store.createBot();
  if (kind === "task") { w.store.createTask(w.bot.id, "one", false); w.store.createTask(w.bot.id, "two", false); }
  if (kind === "other-bot-task") { const other = w.store.createBot(); w.store.createTask(other.id, "work", false); }
  expect(policyRevision()).toBe(before);
  expect(hard()).toBe(stamp);
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
  await w.turn(5);
  expect(w.resets).toEqual([]);
  for (const id of w.receipts) expect(receiptState(id)).not.toBe("revoked");
});

it("a session past COLD_CHECK_ROWS keeps its hold when the bot gains a task (the hold widens with the reader's scopes)", async () => {
  const w = world();
  for (let n = 1; n <= 3; n++) await w.turn(n);
  // the session grows past the cold-check ceiling, each turn judging only the new ones (a resumed check). A resumed check reads at most
  // SESSION_PROOF.NEW_RECEIPTS_MAX new receipts and resets past that ("new-receipts-overflow", session-proof.ts:274, e3bf846f4c), so each
  // turn adds that many: the fill plus the turn's own receipt
  const batches = Math.ceil(COLD_CHECK_ROWS / SESSION_PROOF.NEW_RECEIPTS_MAX) + 1;
  for (let batch = 0; batch < batches; batch++) { w.fill(SESSION_PROOF.NEW_RECEIPTS_MAX - 1); await w.turn(4 + batch); }
  expect(w.resets).toEqual([]);
  expect(Number(database().prepare("SELECT count(*) AS n FROM memory_disclosures WHERE native_session=?").get(w.session())!.n)).toBeGreaterThan(COLD_CHECK_ROWS);
  const stamp = hard();
  w.store.createTask(w.bot.id, "fresh", false);
  expect(hard()).toBe(stamp);
  await w.turn(4 + batches);
  expect(w.resets).toEqual([]);
});

it("deleting another bot's task adds no policy bump, no global revoke and ends no receipt of the warm bot", async () => {
  const w = world(), lines = revokeLines();
  for (let n = 1; n <= 3; n++) await w.turn(n);
  const other = w.store.createBot(), task = w.store.createTask(other.id, "doomed", false)!;
  w.store.appendMessage(task.threadId, { role: "user", kind: "text", text: "a line in the doomed task", origin: "desktop" } as never);
  const before = policyRevision(), policyMark = policyWatermark();
  w.store.deleteTask(other.id, task.threadId);
  expect(policyRevision()).toBe(before);
  expect(policyWatermark()).toBe(policyMark);
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
  for (const id of w.receipts) expect(receiptState(id)).toBe("delivered");
  // the deletion lanes' own contract: the deletion epoch moved (capture.ts captureThreadDeletion) and its watermark with it, which is what
  // the next turn sees (one reset, deny-read.ts "watermark" on deletion_epoch); the roster save added no policy watermark on top
  await w.turn(4);
  expect(w.resets.length).toBeLessThanOrEqual(1);
});

/** p02 shape: a two-bot roster with a room; bot a holds `tasks`. */
function fixture(tasks: string[] = []) {
  const roster: MemoryRoster = { memoryRosterRevision:1, bots: [{ id: "a", threadId: "private-a", section: "alpha", tasks: tasks.map(threadId => ({ threadId })) }, { id: "b", threadId: "private-b", section: "beta" }], groups: [{ id: "room", threadId: "room-thread", memberIds: ["a", "b"] }] };
  reconcileMemoryRoster(roster);
  setMemoryMode("active");
  const access = (thread: string, bot = "a") => {
    const registry = new InternalCapabilities(); registry.begin(bot, thread, `gen-${thread}`);
    const token = registry.mint({ botId: bot, threadId: thread, generation: `gen-${thread}`, depth: 0, kind: "memory", skillAuthoring: false });
    return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  };
  // recall runs only for a non-empty query (bundle.ts `if (query.trim())`): a receipt that must cite a searched record passes one
  const receipt = async (thread: string, search = bridge, bot = "a", query = "") => {
    const a = access(thread, bot);
    const bundle = await buildMemoryBundle(query, a, search, { allowance: LineageAllowance.tool() });
    prepareMemoryDisclosure(bundle, a, "fixture"); deliverMemoryDisclosure(bundle.bundleId, a, `session-${thread}`);
    return { access: a, bundle };
  };
  const save = (next: MemoryRoster) => { const value=persistMemoryRoster(next, () => { roster.bots = next.bots; roster.groups = next.groups; roster.memoryRosterRevision=(roster.memoryRosterRevision??0)+1; });return value;};
  return { roster, access, receipt, save };
}

it("removing a task ends its receipts only; the bot's other thread keeps its receipt, access and policy revision", async () => {
  const f = fixture(["private-a", "task-x"]), lines = revokeLines();
  const onX = await f.receipt("task-x"), onA = await f.receipt("private-a");
  const taskScope = ensureScope("conversation", "task-x"), ownScope = ensureScope("conversation", "private-a");
  const before = policyRevision(), stamp = hard();
  const next = structuredClone(f.roster); next.bots[0].tasks = [{ threadId: "private-a" }];
  f.save(next);
  expect(policyRevision()).toBe(before);
  expect(hard()).toBe(stamp);
  expect(receiptState(onX.bundle.bundleId)).toBe("revoked");
  expect(receiptState(onA.bundle.bundleId)).toBe("delivered");
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
  expect(lines.some(line => line.includes("scope=thread cause=roster-removed count=1"))).toBe(true);
  expect(() => assertMemoryAccess(onX.access)).toThrow("MEMORY_SCOPE_DENIED");
  // MAIN RULING 2026-11-17T19:46Z Q3 (recall-adm DECISIONS A2): the removal moved the authority epoch; the other thread's live reader
  // keeps its access by revalidating, with its original scopes minus the removed task's. MAIN-RULING n4:12371 (option B, 2026-12-01):
  // onA is an owner-audience access, which the epoch move alone no longer ends; the removed task's scope is refused on it at once.
  expect(() => assertMemoryAccess(onA.access)).not.toThrow();
  expect(() => assertMemoryAccess(onA.access, taskScope)).toThrow("MEMORY_SCOPE_DENIED");
  const renewedA = revalidateMemoryAccess(onA.access);
  // The renewed scopes are the original ones minus the removed task's conversation; nothing is gained.
  for (const scope of renewedA.scopeIds) expect(onA.access.scopeIds).toContain(scope);
  expect(onA.access.scopeIds).toContain(taskScope);
  expect(renewedA.scopeIds).not.toContain(taskScope);
  expect(renewedA.scopeIds).toContain(ownScope);
  expect(() => assertMemoryAccess(renewedA)).not.toThrow();
  expect(() => assertMemoryAccess(renewedA, taskScope)).toThrow("MEMORY_SCOPE_DENIED");
  expect(database().prepare("SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()?.state).toBe("granted");
});

it.each([false, true])("a receipt citing a removed task is judged live (derived=%s)", async (derived) => {
  const f = fixture(["private-a", "task-x"]);
  const scope = ensureScope("conversation", "task-x"), db = database();
  db.prepare("INSERT INTO memory_records VALUES('fact-x',1,?,'fact','task-x knows the launch date','owner-statement','active',0,?,NULL,NULL,?)").run(scope, 1, 1);
  if (derived) {
    db.prepare("INSERT INTO memory_records VALUES('fact-y',1,?,'fact','derived launch date','owner-statement','active',0,1,NULL,NULL,1)").run(ensureScope("conversation", "private-a"));
    db.prepare("INSERT INTO memory_derivations VALUES('fact-x',1,'fact-y',1)").run();
  }
  const citedId = derived ? "fact-y" : "fact-x";
  const citing = { search: async () => ({ hits: [{ id: citedId, version: 1, score: 1, lexical: true }], vectorRows: 1, coverageComplete: true }) };
  const onA = await f.receipt("private-a", citing as never, "a", "launch date");
  if (derived) db.prepare("UPDATE memory_disclosures SET record_versions=?,source_versions='[]' WHERE bundle_id=?").run(JSON.stringify([{ id: citedId, version: 1 }]), onA.bundle.bundleId);
  expect(JSON.parse(String(db.prepare("SELECT record_versions FROM memory_disclosures WHERE bundle_id=?").get(onA.bundle.bundleId)!.record_versions)).map((r: { id: string }) => r.id)).toContain(citedId);
  markSessionKnown("private-a", "fixture", "session-private-a", "a");
  const allowance = LineageAllowance.turn();
  expect(continuationMemoryRevoked(allowance, "private-a", "fixture", "session-private-a", f.access("private-a"), {})).toBe(false);
  const stamp = hard();
  const next = structuredClone(f.roster); next.bots[0].tasks = [{ threadId: "private-a" }];
  f.save(next);
  expect(hard()).toBe(stamp); // the removed thread is in the soft dependency log
  const fresh = f.access("private-a");
  expect(() => hydrateDisclosedMemoryRecord("fact-x", 1, fresh, { allowance: LineageAllowance.tool() })).toThrow("MEMORY_SCOPE_DENIED");
  // Since the bounded retained-session proof (e3bf846f4c, 2026-11-15) the soft path judges a warm session by what its check recorded:
  // the footprint holds the scope of every record its receipts cite (session-proof.ts:346-347 assertMemoryAccess then footprint.add), and a
  // later check whose view moved asserts each footprint scope against the live reader (session-proof.ts:219-221); a scope the reader lost ends the session
  // as "scope-left-view" (session-proof.ts:91/:292). An unchanged cite is not re-read (the prepare spy on the retired read-time judge's
  // "SELECT * FROM memory_records" text could no longer see it), so the row checks the verdict and the footprint it rests on instead.
  const footprint = () => JSON.parse(String(db.prepare("SELECT footprint FROM memory_session_checks WHERE thread_id='private-a' AND driver_instance='fixture' AND native_session='session-private-a'").get()?.footprint ?? "{}")).s as string[];
  const citedScope = String(db.prepare("SELECT scope_id FROM memory_records WHERE id=? AND version=1").get(citedId)!.scope_id);
  expect(footprint()).toContain(citedScope);
  const why: { reason?: string } = {};
  const answer = continuationMemoryRevoked(LineageAllowance.turn(), "private-a", "fixture", "session-private-a", fresh, why);
  if (derived) {
    // Roster removal alone does not forget an independently scoped derived record.
    // The soft path keeps the session (its footprint holds only the derived record's own scope) and agrees with a cold check.
    expect(() => hydrateDisclosedMemoryRecord("fact-y", 1, fresh, { allowance: LineageAllowance.tool() })).not.toThrow();
    expect(answer).toBe(false);
    resetSessionHolds();
    expect(answer).toBe(continuationMemoryRevoked(LineageAllowance.turn(), "private-a", "fixture", "session-private-a", fresh));
  } else {
    // The cited record's scope (task-x) left the reader's view: the session ends, named by that cause. e3bf846f4c returns before the
    // receipt write for this cause (session-proof.ts:292), so the receipt row is not marked; instead the same session asked again is
    // refused again for the same cause, so it never resumes with the removed task's words.
    expect(answer).toBe(true);
    expect(why.reason).toBe("scope-left-view");
    const again: { reason?: string } = {};
    expect(continuationMemoryRevoked(LineageAllowance.turn(), "private-a", "fixture", "session-private-a", fresh, again)).toBe(true);
    expect(again.reason).toBe("scope-left-view");
  }
});

it("removing a room ends the room threads' receipts; a member's direct access loses the room scope and keeps its own", async () => {
  const f = fixture(), lines = revokeLines();
  const inRoom = await f.receipt("room-thread"), onA = await f.receipt("private-a");
  expect(() => assertMemoryAccess(onA.access, ensureScope("room", "room"))).not.toThrow();
  const before = policyRevision();
  const next = structuredClone(f.roster); next.groups = [];
  f.save(next);
  expect(policyRevision()).toBe(before);
  expect(receiptState(inRoom.bundle.bundleId)).toBe("revoked");
  expect(receiptState(onA.bundle.bundleId)).toBe("delivered");
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
  expect(() => assertMemoryAccess(onA.access, ensureScope("room", "room"))).toThrow("MEMORY_SCOPE_DENIED");
  // MAIN RULING 2026-11-17T19:46Z Q3 (DECISIONS A2): the revalidated reader keeps its own conversation and has lost the room.
  // MAIN-RULING n4:12371 (option B, 2026-12-01): the old owner-audience handle is not ended by the epoch move alone, so it still reads its
  // own conversation; the lost room is refused on it above.
  expect(() => assertMemoryAccess(onA.access, ensureScope("conversation", "private-a"))).not.toThrow();
  const renewedA = revalidateMemoryAccess(onA.access);
  expect(() => assertMemoryAccess(renewedA, ensureScope("conversation", "private-a"))).not.toThrow();
  expect(() => assertMemoryAccess(renewedA, ensureScope("room", "room"))).toThrow("MEMORY_SCOPE_DENIED");
});

it.each(["membership", "dm", "desk-retag", "desk-archived", "shared-work-quarantine", "partitioned", "partitioned-for", "thread-moved", "non-fresh-thread", "reused-bot", "reused-room", "desk-room-added"])(
  "an audience change (%s) still ends every receipt under a new policy revision", async change => {
    const f = fixture(["private-a", "task-x"]);
    f.roster.bots[0].tasks![1] = { threadId: "task-x", channelProjectDesk: { groupId: change === "desk-room-added" ? "proj" : "room" } };
    reconcileMemoryRoster(f.roster);
    const onA = await f.receipt(change === "desk-room-added" ? "task-x" : "private-a");
    if (change === "reused-bot") ensureScope("bot", "ghost");
    if (change === "reused-room") ensureScope("room", "ghost-room");
    if (change === "non-fresh-thread") database().prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('orphan','m1',1,'user','text','x','{}')").run();
    const before = policyRevision();
    const next = structuredClone(f.roster);
    if (change === "membership") next.groups[0].memberIds = ["a"];
    if (change === "dm") next.groups[0].dm = true;
    if (change === "desk-retag") next.bots[0].tasks![1].channelProjectDesk = { groupId: "other" };
    if (change === "desk-archived") next.bots[0].tasks![1].channelProjectDesk = { groupId: "room", archivedAt: 5 };
    if (change === "shared-work-quarantine") { next.bots[0].tasks![1] = { threadId: "task-x", sharedWork: { teamId: "t", quarantined: true } }; }
    if (change === "partitioned") next.bots[0].partitionedAt = 7;
    if (change === "partitioned-for") next.groups[0].partitionedFor = { a: { kind: "team", teamId: "t" } };
    if (change === "thread-moved") { next.bots[0].tasks = [{ threadId: "private-a" }]; next.bots[1].tasks = [{ threadId: "task-x" }]; }
    if (change === "non-fresh-thread") next.bots[1].tasks = [{ threadId: "orphan" }];
    if (change === "reused-bot") next.bots.push({ id: "ghost", threadId: "ghost-thread" });
    if (change === "reused-room") next.groups.push({ id: "ghost-room", threadId: "ghost-room-thread", memberIds: ["a"] });
    // a fresh project room an existing desk already names: that desk thread's recall narrows to the project (policy.ts eligibleScopes)
    if (change === "desk-room-added") next.groups.push({ id: "proj", threadId: "proj-thread", memberIds: ["a"], channelProject: true });
    f.save(next);
    expect(policyRevision()).toBeGreaterThan(before);
    expect(receiptState(onA.bundle.bundleId)).toBe("revoked");
    expect(() => assertMemoryAccess(onA.access)).toThrow("MEMORY_CONTEXT_REVOKED");
  },
);

// 1020 ROSTER (Sean-reported, lane roster-1020): a bot's section or partition move is no longer a global audience change. It ends the moved
// bot's own threads (this receipt is on its own thread) and its rooms, without a policy revision or a global revoke. A partition move stays
// global (the "partitioned" row above; Astra 1020 fail-closed).
it.each(["section"])("a bot %s move ends the moved bot's own receipt without a policy revision or a global revoke", async change => {
  const lines = revokeLinesFor1020();
  const f = fixture(["private-a", "task-x"]);
  const onA = await f.receipt("private-a");
  const before = policyRevision();
  const next = structuredClone(f.roster);
  next.bots[0].section = change === "section" ? "beta" : "";
  f.save(next);
  expect(policyRevision()).toBe(before);
  expect(receiptState(onA.bundle.bundleId)).toBe("revoked");
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
});
function revokeLinesFor1020() {
  const out: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { const line = args.map(String).join(" "); if (line.includes("memory receipts revoked")) out.push(line); });
  return out;
}

it("a crash between the removal's transaction and the file write fails closed at boot; after the file write it settles without a revoke", async () => {
  const f = fixture(["private-a", "task-x"]);
  const onX = await f.receipt("task-x"), onA = await f.receipt("private-a");
  const before = policyRevision();
  const next = structuredClone(f.roster); next.bots[0].tasks = [{ threadId: "private-a" }];
  expect(() => persistMemoryRoster(next, () => { throw new Error("disk failure"); })).toThrow("disk failure");
  expect(database().prepare("SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()?.state).toBe("pending");
  expect(receiptState(onX.bundle.bundleId)).toBe("revoked");
  expect(policyRevision()).toBe(before);
  expect(() => assertMemoryAccess(onA.access)).toThrow("MEMORY_CONTEXT_REVOKED");
  // X1: the file still holds task-x; the restart reconciles the old roster against the pending intent: task-x is not fresh → one global
  closeDatabase(); reconcileMemoryRoster(f.roster);
  expect(policyRevision()).toBe(before + 1);
  expect(database().prepare("SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()?.state).toBe("granted");
  expect(receiptState(onA.bundle.bundleId)).toBe("revoked");
  // X2: the same removal again, this time the file was written; the restart finds the intent and the file equal: no revoke
  const onA2 = await f.receipt("private-a");
  const revision = policyRevision();
  expect(() => persistMemoryRoster(next, () => { f.roster.bots = next.bots; throw new Error("after the write"); })).toThrow("after the write");
  closeDatabase(); reconcileMemoryRoster(f.roster);
  expect(policyRevision()).toBe(revision);
  expect(database().prepare("SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()?.state).toBe("granted");
  expect(receiptState(onA2.bundle.bundleId)).toBe("delivered");
});

it("X3: a save over a pending binding takes the audience path once, then the binding is granted again", async () => {
  const f = fixture(["private-a", "task-x"]);
  const next = structuredClone(f.roster); next.bots[0].tasks = [{ threadId: "private-a" }];
  expect(() => persistMemoryRoster(next, () => { throw new Error("disk failure"); })).toThrow("disk failure");
  const before = policyRevision();
  f.save(next);
  expect(policyRevision()).toBe(before + 1);
  expect(database().prepare("SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()?.state).toBe("granted");
  const again = structuredClone(next);
  const revision = policyRevision();
  f.save(again);
  expect(policyRevision()).toBe(revision);
});

it("a 1.0.3 binding (no partition facts) cannot vouch for desks or partitions: the first change after the upgrade ends everything once, then v2 holds", async () => {
  const f = fixture(["private-a", "task-x"]);
  f.roster.bots[0].tasks![1] = { threadId: "task-x", channelProjectDesk: { groupId: "room" } };
  reconcileMemoryRoster(f.roster);
  const db = database();
  // the v1 shape (policy.ts:36-43 at d12c102b6): ids, sections, members and threads only
  const v1 = { bots: f.roster.bots.map(b => ({ id: b.id, section: b.section?.trim() || "", threads: [...new Set([b.threadId, ...(b.tasks ?? []).map(t => t.threadId)])].sort() })).sort((a, b) => a.id.localeCompare(b.id)),
    groups: f.roster.groups.map(g => ({ id: g.id, section: g.section?.trim() || "", members: [...g.memberIds].sort(), threads: [...new Set([g.threadId, ...(g.tasks ?? []).map(t => t.threadId)])].sort() })) };
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(JSON.stringify(v1)).digest("hex");
  db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id='memory-roster-policy'").run(JSON.stringify({ hash, snapshot: v1 }));
  const onA = await f.receipt("private-a");
  const before = policyRevision();
  const retag = structuredClone(f.roster); retag.bots[0].tasks![1].channelProjectDesk = { groupId: "other" };
  f.save(retag);
  expect(policyRevision()).toBe(before + 1);
  expect(receiptState(onA.bundle.bundleId)).toBe("revoked");
  expect(JSON.parse(String(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()!.intent)).snapshot.v).toBe(2);
  // from the v2 binding on, a fresh task is scoped again
  const onA2 = await f.receipt("private-a");
  const fresh = structuredClone(f.roster); fresh.bots[0].tasks!.push({ threadId: "task-y" });
  f.save(fresh);
  expect(policyRevision()).toBe(before + 1);
  expect(receiptState(onA2.bundle.bundleId)).toBe("delivered");
});

it("a first notebook import ends no receipt and moves no hold; a changed one ends only the receipts citing what it withdrew", async () => {
  const roster: MemoryRoster = { memoryRosterRevision:1, bots: [{ id: "a", threadId: "thread-a" }, { id: "b", threadId: "thread-b" }], groups: [] };
  reconcileMemoryRoster(roster); database().exec("UPDATE memory_meta SET mode='active'");
  const lines = revokeLines();
  const access = (bot: string, thread: string) => {
    const registry = new InternalCapabilities(), generation = registry.begin(bot, thread);
    const token = registry.mint({ botId: bot, threadId: thread, generation, depth: 0, kind: "memory", skillAuthoring: false });
    return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  };
  const receipt = async (bot: string, thread: string, session: string) => {
    const a = access(bot, thread);
    const bundle = await buildMemoryBundle("", a, bridge, { allowance: LineageAllowance.tool() });
    prepareMemoryDisclosure(bundle, a, "fixture"); deliverMemoryDisclosure(bundle.bundleId, a, session);
    markSessionKnown(thread, "fixture", session, bot);
    return bundle.bundleId;
  };
  const judge = (bot: string, thread: string, session: string) => continuationMemoryRevoked(LineageAllowance.turn(), thread, "fixture", session, access(bot, thread), {});
  const unrelated = await receipt("b", "thread-b", "session-b");
  expect(judge("b", "thread-b", "session-b")).toBe(false);
  const before = policyRevision(), stamp = hard();
  const root = ensureWorkspace("a"), path = join(root, "MEMORY.md"), ticket = ownerMemoryTicket();
  writeFileSync(path, "The launch is on the first Tuesday.");
  commitMemoryImport(ticket, previewMemoryImport(ticket, [{ kind: "bot", botId: "a" }], roster).previewId, roster, true);
  expect(lines).toEqual([]);
  expect(hard()).toBe(stamp);
  expect(policyRevision()).toBe(before);
  expect(receiptState(unrelated)).toBe("delivered");
  expect(judge("b", "thread-b", "session-b")).toBe(false);
  // 1.0.20 T5 (hunt-turnerr; this block asserted the old global revoke, `scope=global cause=import` and the unrelated receipt revoked, which
  // is the defect: one changed notebook reset every warm session on the machine). A receipt that cites the notebook's chunk ends; the
  // unrelated one holds, and so does its session.
  const chunks = (database().prepare("SELECT id,version FROM memory_records WHERE id LIKE '%:chunk:%' AND state='active'").all() as Array<{ id: string; version: number }>);
  expect(chunks.length).toBeGreaterThan(0);
  const citing = "notebook-citing";
  database().prepare("INSERT INTO memory_disclosures SELECT ?,'thread-a','fixture','session-a',?,'[]','[]',policy_revision,deletion_epoch,0,'delivered',? FROM memory_meta WHERE id=1")
    .run(citing, JSON.stringify(chunks.map(chunk => ({ id: chunk.id, version: Number(chunk.version) }))), Date.now());
  markSessionKnown("thread-a", "fixture", "session-a", "a");
  // the live check a receipt's continuation runs on each record it cites (disclosures.ts revokedReason): null = still as shown
  const shownStill = (id: string, version: number) => { try { hydrateDisclosedMemoryRecord(id, version, access("a", "thread-a"), { allowance: LineageAllowance.tool() }); return null; } catch (error) { return String((error as Error).message || error); } };
  for (const chunk of chunks) expect(shownStill(chunk.id, Number(chunk.version))).toBe(null);
  writeFileSync(path, "The launch moved to the second Thursday.");
  commitMemoryImport(ticket, previewMemoryImport(ticket, [{ kind: "bot", botId: "a" }], roster).previewId, roster, true);
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(line).toMatch(/scope=records cause=import/);
  expect(receiptState(citing)).toBe("revoked");
  expect(receiptState(unrelated)).toBe("delivered");
  expect(judge("b", "thread-b", "session-b")).toBe(false);
  // the write-time revoke names each chunk's EARLIER version, never every version (no version), so the replacement chunks, which share the
  // id, are not withdrawn with it
  const roots = (database().prepare("SELECT root FROM memory_revoke_jobs WHERE kind='memory'").all() as Array<{ root: string }>).map(row => JSON.parse(row.root))
    .filter(root => root.ref?.kind === "record" && chunks.some(chunk => chunk.id === root.ref.id));
  expect(roots.map(root => [root.ref.id, root.ref.version]).sort()).toEqual(chunks.map(chunk => [chunk.id, Number(chunk.version)]).sort());
  expect(database().prepare("SELECT id,version FROM memory_records WHERE id LIKE '%:chunk:%' AND state='active'").all().length).toBeGreaterThan(0);
  // fableclose T5 (b): the session that was shown the earlier chunk starts fresh at its next turn; the replacement chunk has the same id at
  // a LATER version, and no write-time revoke names that version or every version (0 / none) of it, so the new text is not denied
  expect(judge("a", "thread-a", "session-a")).toBe(true);
  const chunkRoots = () => (database().prepare("SELECT root FROM memory_revoke_jobs WHERE kind='memory'").all() as Array<{ root: string }>).map(row => JSON.parse(row.root))
    .filter(root => root.ref?.kind === "record" && String(root.ref.id).includes(":chunk:")).map(root => [root.ref.id, root.ref.version] as [string, number | undefined]);
  const active = () => database().prepare("SELECT id,version FROM memory_records WHERE id LIKE '%:chunk:%' AND state='active'").all() as Array<{ id: string; version: number }>;
  const replaced = active();
  for (const chunk of chunks) expect(replaced.find(row => row.id === chunk.id)?.version).toBeGreaterThan(Number(chunk.version));
  // the earlier version no longer reads as shown (so a receipt a deferred job has not reached yet still ends); the replacement does
  for (const chunk of chunks) expect(shownStill(chunk.id, Number(chunk.version))).not.toBe(null);
  for (const row of replaced) expect(shownStill(row.id, Number(row.version))).toBe(null);
  for (const row of replaced) expect(chunkRoots().filter(([id, version]) => id === row.id && (!version || version === Number(row.version)))).toEqual([]);
  // a third text: the revoke names the version withdrawn NOW (the second), never an older one in its place and never the new one
  // (1.0.20 checkwin: an import revokes only a chunk something was shown, so a receipt is shown the second version first)
  database().prepare("INSERT INTO memory_disclosures SELECT ?,'thread-a','fixture','session-a2',?,'[]','[]',policy_revision,deletion_epoch,0,'delivered',? FROM memory_meta WHERE id=1")
    .run("notebook-citing-2", JSON.stringify(replaced.map(row => ({ id: row.id, version: Number(row.version) }))), Date.now());
  writeFileSync(path, "The launch moved again, to the third Friday.");
  commitMemoryImport(ticket, previewMemoryImport(ticket, [{ kind: "bot", botId: "a" }], roster).previewId, roster, true);
  for (const row of replaced) {
    expect(chunkRoots().filter(([id]) => id === row.id).map(([, version]) => version).sort()).toEqual(chunks.filter(chunk => chunk.id === row.id).map(chunk => Number(chunk.version)).concat(Number(row.version)).sort());
    expect(active().find(next => next.id === row.id)?.version).toBeGreaterThan(Number(row.version));
  }
  expect(lines.filter(line => line.includes("scope=global"))).toEqual([]);
  expect(receiptState(unrelated)).toBe("delivered");
});

it("1.0.20 checkwin: a changed notebook no session was shown opens no checking window; one that was shown still withdraws", async () => {
  const roster: MemoryRoster = { memoryRosterRevision:1, bots: [{ id: "a", threadId: "thread-a" }, { id: "b", threadId: "thread-b" }], groups: [] };
  reconcileMemoryRoster(roster); database().exec("UPDATE memory_meta SET mode='active'");
  const lines = revokeLines();
  const root = ensureWorkspace("a"), path = join(root, "MEMORY.md"), ticket = ownerMemoryTicket();
  const sync = (text: string) => { writeFileSync(path, text); commitMemoryImport(ticket, previewMemoryImport(ticket, [{ kind: "bot", botId: "a" }], roster).previewId, roster, true); };
  const chunkJobs = () => (database().prepare("SELECT revoke_id,root FROM memory_revoke_jobs WHERE kind='memory'").all() as Array<{ revoke_id: number; root: string }>)
    .filter(row => String(JSON.parse(row.root).ref?.id).includes(":chunk:"));
  // the "checking" window every thread reads (deny-read.ts pendingWindows): the '*' rows a revoke opens until its marker closes it
  const allThreadsWindow = (ids: number[]) => ids.length ? Number(database().prepare(`SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='*' AND revoke_id IN (${ids.join(",")})`).get()!.n)
    + Number(database().prepare(`SELECT count(*) AS n FROM memory_deny_pending_scope WHERE scope_id='*' AND revoke_id IN (${ids.join(",")})`).get()!.n) : 0;
  sync("The launch is on the first Tuesday.");
  // the storm: the notebook changes again and again and nothing ever cited it (count=0 every time)
  for (const text of ["second Thursday", "third Friday", "fourth Monday"]) sync(`The launch moved to the ${text}.`);
  for (const line of lines) expect(line).toMatch(/scope=records cause=import count=0/);
  expect(chunkJobs()).toEqual([]);
  expect(allThreadsWindow(chunkJobs().map(row => row.revoke_id))).toBe(0);
  // a real revoke of a shown chunk still withdraws it: its write-time revoke is committed and the receipt ends
  const chunks = database().prepare("SELECT id,version FROM memory_records WHERE id LIKE '%:chunk:%' AND state='active'").all() as Array<{ id: string; version: number }>;
  expect(chunks.length).toBeGreaterThan(0);
  database().prepare("INSERT INTO memory_disclosures SELECT 'shown-chunk','thread-a','fixture','session-a',?,'[]','[]',policy_revision,deletion_epoch,0,'delivered',? FROM memory_meta WHERE id=1")
    .run(JSON.stringify(chunks.map(chunk => ({ id: chunk.id, version: Number(chunk.version) }))), Date.now());
  sync("The launch moved to the fifth Wednesday.");
  expect(receiptState("shown-chunk")).toBe("revoked");
  expect(chunkJobs().map(row => JSON.parse(row.root).ref.id).sort()).toEqual(chunks.map(chunk => chunk.id).sort());
  // and after that the receipt's hold keeps it "shown" (fail closed): the next change revokes it again
  const before = chunkJobs().length;
  sync("The launch moved to the sixth Saturday.");
  expect(chunkJobs().length).toBeGreaterThanOrEqual(before);
});
