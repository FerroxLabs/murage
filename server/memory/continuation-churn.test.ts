// MAIN RULING RULINGS-1019-RECALL-1116 R7-1.
// MAIN RULING 1115-RECALL-R7 (GrokBuild)
import { collectSessionChecksSlice } from "./session-proof-schema.ts";
import { startLiveSession } from './testing/live-session-fixture.ts';
// A warm engine (and its signed-in MCP browser) was dropped on almost every
// message with `memory continuation reset … reason=memory-changed`. Cause: the
// settle-time screenshot of a browser turn lands after the owner's follow-up
// and is spliced in behind it (Store.insertMessageAfter). That splice went
// through mdb.appendMessage, which moved the STORED leaf to the screenshot: a
// branch change to memory (captureBranchChange retires the follow-up and
// revokes every receipt of the thread), and the next ordinary append, parented
// on the real leaf, read as a second one. Nothing the engine was told changed.
// These turns run the real pipeline (Store messages, settlement, capture jobs,
// checkpoint refresh, frame receipts on one native session); every real
// invalidation below still ends the session.
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { afterEach as thawAfterEach, beforeEach as thawBeforeEach } from "vitest";
import { thawRootSetWritesForTest } from "./replay-lineage.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { Store } from "../store.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { MemoryDispatchReceipt } from "./dispatch.ts";
import { recordMemorySettlement } from "./settlement.ts";
import { continuationMemoryRevoked } from "./disclosures.ts";
import { ownerMemoryTicket, correctMemory, pinMemory } from "./authority.ts";
import { forgetMemory } from "./forget.ts";
import type { MemoryBundle } from "../../shared/memory.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
// 1.0.2: this test models a 1.0.1 file (legacy root-set rows) for the read-time judge, which still decides legacy data until S6.
thawBeforeEach(() => thawRootSetWritesForTest(true));
thawAfterEach(() => thawRootSetWritesForTest(false));

// the reset is the same; since S6 its logged reason is the write-time predicate that decided it (deny-read.ts sessionLookup: writetime-deny-session,
// writetime-watermark, ...), where the read-time judge said memory-changed
const WHY_RESET = /^(memory-changed|writetime-)/;
const bridge = { search: async () => ({ hits: [], vectorRows: 0 }) };
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

function drain() {
  for (let n = 0; n < 100; n++) {
    const work = claimMemoryJob("churn");
    if (!work) return;
    const result = captureWork(work);
    publishMemoryWork(work, "churn", result);
    if (result.status === "complete") refreshMemoryCheckpoint(work.id);
  }
}

function world() {
  const store = new Store(() => ({ instanceId: "claude", model: "fixture" }));
  const bot = store.createBot(); store.patchBot(bot.id, { name: "Sable" });
  setMemoryMode("active");
  const threadId = bot.threadId;
  const roster = (): MemoryRoster => ({ bots: store.bots, groups: store.groups } as unknown as MemoryRoster);
  const registry = new InternalCapabilities();
  const access = () => {
    const generation = registry.begin(bot.id, threadId);
    const token = registry.mint({ botId: bot.id, threadId, generation, depth: 0, kind: "memory", skillAuthoring: false });
    return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, roster);
  };
  let pendingScreen: (() => void) | undefined;
  const prompts: string[] = [];
  /** The owner's message, then (late) the previous turn's settle-time screenshot. */
  const send = (n: number) => {
    const prompt = w.store.appendMessage(threadId, { role: "user", kind: "text", text: `Please open item ${n} on the Zoom page.`, origin: "desktop" } as never);
    prompts.push(prompt.id);
    pendingScreen?.(); pendingScreen = undefined;
    recordMemorySettlement(threadId, `t${n}`, "working");
    drain();
  };
  /** Dispatch on `session`: frame receipt, a browser tool, the streamed reply
   * marked terminal, the screenshot captured at settle (landing after the
   * next send when `late`), then the worker's pass. */
  const turn = async (n: number, session: string, late = true): Promise<MemoryBundle> => {
    const a = access();
    const bundle = await buildMemoryBundle(`item ${n}`, a, bridge, {allowance: LineageAllowance.tool()});
    const receipt = new MemoryDispatchReceipt(bundle, a, "claude");
    const confirmation = startLiveSession(a, "claude", session);
    receipt.sessionStarted(session, Boolean(confirmation), confirmation); receipt.accepted();
    // index.ts writes the session's lineage row when the session starts or resumes (write-time privacy, DESIGN-WRITETIME 2.7); without one the
    // session reads "checking" and is reset

    const turnId = `t${n}`;
    const tool = store.appendMessage(threadId, { role: "bot", kind: "activity", turnId, tool: { name: "mcp__browser__browser_click", summary: "click" } } as never);
    store.patchMessage(threadId, tool.id, { tool: { name: "mcp__browser__browser_click", ok: true } } as never);
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "", turnId, from: { botId: bot.id, name: "Sable", color: "x" } } as never);
    receipt.output(reply.id);
    store.patchMessage(threadId, reply.id, { text: `Item ${n} is open.` } as never);
    store.markTerminalAssistantMessage(threadId, turnId, "completed");
    const leaf = store.activePath(threadId).at(-1)?.id;
    const screen = () => { store.insertMessageAfter(threadId, leaf, { role: "bot", kind: "screen", png: "AAAA", mime: "image/png" } as never); };
    if (late) pendingScreen = screen; else screen();
    drain();
    return bundle;
  };
  const revoked = (session: string) => { const why: { reason?: string } = {}; const result = continuationMemoryRevoked(LineageAllowance.tool(), threadId, "claude", session, access(), why); return { result, why: why.reason }; };
  const w = { store, bot, threadId, access, send, turn, revoked, prompts };
  return w;
}

/** Two turns on one session, then the third turn's continuation check. */
async function twoTurns(late = true) {
  const w = world();
  w.send(1); await w.turn(1, "S1", late);
  w.send(2); expect(w.revoked("S1")).toEqual({ result: false, why: undefined });
  const second = await w.turn(2, "S1", late);
  w.send(3);
  return { w, second };
}

it("(a) consecutive normal turns keep the session, with the settle-time screenshot landing before or after the next send", async () => {
  for (const late of [false, true]) {
    const { w } = await twoTurns(late);
    expect(w.revoked("S1")).toEqual({ result: false, why: undefined });
    for (let n = 3; n <= 6; n++) { await w.turn(n, "S1", late); w.send(n + 1); expect(w.revoked("S1").result).toBe(false); }
    // nothing on the thread was retired or revoked by a screenshot splice
    expect(database().prepare("SELECT count(*) AS n FROM memory_disclosures WHERE state='revoked'").get()!.n).toBe(0);
    expect(database().prepare("SELECT count(*) AS n FROM memory_sources WHERE kind='text' AND state!='active'").get()!.n).toBe(0);
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  }
});

it("(b) the owner edits a memory the session was shown: reset", async () => {
  const { w, second } = await twoTurns();
  const record = second.recordVersions.find(r => !r.id.startsWith("checkpoint:"))!;
  correctMemory(ownerMemoryTicket(), record.id, record.version, "Item 2 was closed, not opened.");
  // 1.0.26 (DESIGN-REVOKE-SIMPLE-1026 D-1, MAIN-RULING :18060 (3)): the session still resets; no inline walk marks it any more, so the
  // reason is the change log's (session-proof.ts: the shown record or its receipt changed; which row it meets first varies), not a
  // writetime mark
  expect(w.revoked("S1")).toEqual({ result: true, why: expect.stringMatching(/^changed:(receipt|record)$/) });
});

it("(c) the owner forgets a memory the session was shown, or a source it rests on: reset", async () => {
  for (const kind of ["record", "source"] as const) {
    const { w, second } = await twoTurns();
    const target = kind === "record" ? second.recordVersions.find(r => !r.id.startsWith("checkpoint:"))!.id : second.sourceVersions[0].id;
    forgetMemory(ownerMemoryTicket(), { kind, id: target });
    expect(w.revoked("S1")).toEqual({ result: true, why: expect.stringMatching(WHY_RESET) });
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  }
});

it("(c2) a tombstone on one disclosed source revision, with no global counter moving: reset", async () => {
  const { w, second } = await twoTurns();
  const source = second.sourceVersions[0];
  // the revision check itself, not the global revocation that forget also does
  const meta = database().prepare("SELECT deletion_epoch FROM memory_meta").get()!;
  database().prepare("INSERT INTO memory_tombstones VALUES('t-1','source',?,?,NULL,?,'owner-forget',1)").run(source.id, source.revision, meta.deletion_epoch);
  expect(w.revoked("S1")).toEqual({ result: true, why: "changed:source" });
});

it("(d) a message the session was shown is edited, or withheld by a real branch change: reset", async () => {
  {
    const { w } = await twoTurns();
    // the owner edits the first prompt in place: its captured source gets a new revision
    w.store.patchMessage(w.threadId, w.prompts[0], { text: "Never mind item 1." } as never);
    expect(w.revoked("S1")).toEqual({ result: true, why: expect.stringMatching(WHY_RESET) });
  }
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  {
    const { w } = await twoTurns();
    // a real edit-and-resend: branchMessage forks the first prompt, so the later turns leave the active path
    const before = w.store.activePath(w.threadId).map(m => m.id);
    expect(before).toContain(w.prompts[1]);
    const fork = w.store.branchMessage(w.threadId, w.prompts[0], "A different first question.", "desktop");
    expect(fork).not.toBeNull();
    const after = w.store.activePath(w.threadId).map(m => m.id);
    expect(after).toContain(fork!.id);
    expect(after).not.toContain(w.prompts[0]);
    expect(after).not.toContain(w.prompts[1]);
    expect(w.revoked("S1")).toEqual({ result: true, why: "changed:source" });
  }
});

it("(e) a policy revision or deletion epoch move: reset", async () => {
  {
    const { w, second } = await twoTurns();
    const record = second.recordVersions.find(r => !r.id.startsWith("checkpoint:"))!;
    // lane 106: pinning withdraws nothing and keeps the session (memory-changed-reset-106.test.ts); unpinning can take the mark away
    pinMemory(ownerMemoryTicket(), record.id, record.version, true);
    expect(w.revoked("S1")).toEqual({ result: false, why: undefined });
    pinMemory(ownerMemoryTicket(), record.id, record.version, false);
    expect(w.revoked("S1")).toEqual({ result: true, why: "changed:receipt" });
  }
});

it("a live non-forgotten session independently resets on the deletion epoch", async () => {
  const { w } = await twoTurns();
  // AP-5: real checkpoint expiry reaches the uncached, non-forgotten epoch arm.
  expect(collectSessionChecksSlice(database(), Date.now() + 31 * 24 * 60 * 60 * 1000)).toBeGreaterThan(0);
  database().exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1 WHERE id=1");
  expect(w.revoked("S1")).toEqual({ result: true, why: "memory-changed (deletion-epoch)" });
});

it("(c3) the tombstone reads changed:source whether the checkpoint or only the newest receipt cites the source", async () => {
  for (const cited of ["checkpoint", "newest receipt only"] as const) {
    const w = world();
    w.send(1); const first = await w.turn(1, "S1");
    w.send(2); expect(w.revoked("S1")).toEqual({ result: false, why: undefined });
    const second = await w.turn(2, "S1");
    w.send(3);
    const before = new Set(first.sourceVersions.map(s => s.id));
    const source = second.sourceVersions.find(s => before.has(s.id) === (cited === "checkpoint"));
    expect(source, cited).toBeDefined();
    const meta = database().prepare("SELECT deletion_epoch FROM memory_meta").get()!;
    database().prepare("INSERT INTO memory_tombstones VALUES('t-1','source',?,?,NULL,?,'owner-forget',1)").run(source!.id, source!.revision, meta.deletion_epoch);
    expect(w.revoked("S1"), cited).toEqual({ result: true, why: "changed:source" });
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  }
});

it("the watermark keeps its name for a session that still has a checkpoint, and for a policy move with none", async () => {
  {
    const { w } = await twoTurns();
    database().exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1 WHERE id=1");
    expect(w.revoked("S1")).toEqual({ result: true, why: "writetime-watermark" });
  }
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  {
    const { w } = await twoTurns();
    expect(collectSessionChecksSlice(database(), Date.now() + 31 * 24 * 60 * 60 * 1000)).toBeGreaterThan(0);
    database().exec("UPDATE memory_meta SET policy_revision=policy_revision+1 WHERE id=1");
    expect(w.revoked("S1")).toEqual({ result: true, why: "writetime-watermark" });
  }
});
