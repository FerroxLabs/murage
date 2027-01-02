import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
// A resumed turn awaits recall after its continuation check. Thread B's branch
// change can retire a source thread A's session was shown on an earlier turn in
// that window; B revokes only B's receipts, so the receipt-state probe misses it.
// The whole session is rechecked after the await, before the prompt goes out.
import { mkdirSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { afterEach as thawAfterEach, beforeEach as thawBeforeEach } from "vitest";
import { thawRootSetWritesForTest } from "./replay-lineage.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { appendMessage, closeMessageDb } from "../message-db.ts";
import { lineageLive } from "./deny-read.ts";
import { saveMemoryCandidate } from "./authority.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { captureBranchChange, captureSource } from "./capture.ts";
import { continuationMemoryRevoked } from "./disclosures.ts";
import { buildMemoryBundleAfterReset, CONTENT_SESSION_READER, MemoryDispatchReceipt, memorySessionRevoked, retainedSessionInvalid, resumedSessionInvalidAfterRecall } from "./dispatch.ts";
import { memoryAccess, reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { databaseStamp } from "./replay-lineage.ts";
import { setMemoryMode } from "./repository.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { noteSessionFrame } from './session-proof-schema.ts';
import { initializeFreshSessionProof } from './session-proof.ts';
import { WritetimeFixture, stampFreshSession } from "./testing/writetime-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
// 1.0.2: this test models a 1.0.1 file (legacy root-set rows) for the read-time judge, which still decides legacy data until S6.
thawBeforeEach(() => thawRootSetWritesForTest(true));
thawAfterEach(() => { thawRootSetWritesForTest(false); closeMessageDb(); });

const roster: MemoryRoster = { memoryRosterRevision: 1, bots: [{ id: "bot", threadId: "chat", tasks: [{ threadId: "older" }] }], groups: [] };
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("active"); reconcileMemoryRoster(roster); });
const registry = new InternalCapabilities();
function access() {
  registry.begin("bot", "chat", "g");
  return memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "bot", threadId: "chat", generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
}
const empty = { async search() { return { hits: [], vectorRows: 0, coverageComplete: false }; } };

/** Thread A's session s1 was shown a record resting on thread B's ("older") message m1. */
async function shownSession() {
  const text = "The alarm code is 4812.";
  storeAnchorMessage(database(), "older", "m1", text); captureSource(database(), { id: "message:older:m1", threadId: "older", messageId: "m1", kind: "text", speaker: "owner", outcome: "recorded", text });
  // MAIN RULING 1115-RECALL-DESIGN-GROK: a cited message needs the real writer's line row.
  new WritetimeFixture(database()).lineage('older','m1',2,{generated:false,turnLsn:null});
  const turn = access();
  const record = saveMemoryCandidate(text, [{ sourceId: "message:older:m1", revision: 1, startByte: 0, endByte: Buffer.byteLength(text) }], "k", turn);
  database().prepare("UPDATE memory_records SET state='active' WHERE id=?").run(record);
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("", turn, empty, {allowance: LineageAllowance.tool()}), turn, "engine");
  // MAIN RULING 1115-RECALL-DESIGN-GROK: model the fresh provider event's durable state before the receipt binds.
  stampFreshSession(database(), "chat", "engine", "s1");
  noteSessionFrame(database(),{threadId:'chat',driverInstance:'engine',nativeSession:'s1'},false);
  receipt.sessionStarted("s1");
  stampFreshSession(database(), "chat", "engine", "s1"); // a 1.0.3 fresh start leaves its lineage row stamped (S6 rule 26)
  receipt.noteLookup([{ id: record, version: 1, evidence: [{ sourceId: "message:older:m1", revision: 1 }] }], turn);
  receipt.accepted();
  receipt.output("reply-1");
}

it("thread B retires a source shown to A while A awaits recall: A does not resume with it", async () => {
  await shownSession();
  const turn = access();
  // The dispatch step's check passes and its stamp is taken.
  expect(continuationMemoryRevoked(LineageAllowance.tool(), "chat", "engine", "s1", turn)).toBe(false);
  const checked = databaseStamp();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let searching!: () => void;
  const started = new Promise<void>(resolve => { searching = resolve; });
  const bridge = { async search() { searching(); await gate; return { hits: [], vectorRows: 0, coverageComplete: false }; } };
  const recall = buildMemoryBundle("what is the alarm code", turn, bridge, {allowance: LineageAllowance.tool()});
  await started;
  // Thread B's branch change: its message m1 leaves the branch, B's receipts are revoked, A's are not.
  captureBranchChange(database(), "older", null);
  expect(String(database().prepare("SELECT state FROM memory_sources WHERE id='message:older:m1'").get()!.state)).toBe("retired");
  release();
  const bundle = await recall;
  // The new bundle omits the source and A's receipts are still delivered: the state probe passes.
  expect(JSON.stringify(bundle.sourceVersions)).not.toContain("message:older:m1");
  expect(memorySessionRevoked("chat", "engine", "s1")).toBe(false);
  const why: { reason?: string } = {};
  expect(resumedSessionInvalidAfterRecall(LineageAllowance.tool(), "chat", "engine", "s1", turn, checked, why)).toBe(true);
  // MAIN RULING 1115-RECALL-HELD-REPLACE: an old cite changed in the durable log; the same session is refused.
  expect(why.reason).toMatch(/^(memory-changed|changed:source)/);
});

it("an unmoved database skips the recheck, and a session that still holds resumes", async () => {
  await shownSession();
  const turn = access();
  expect(continuationMemoryRevoked(LineageAllowance.tool(), "chat", "engine", "s1", turn)).toBe(false);
  const checked = databaseStamp();
  expect(resumedSessionInvalidAfterRecall(LineageAllowance.tool(), "chat", "engine", "s1", turn, checked)).toBe(false);
  database().exec("UPDATE memory_meta SET data_revision=data_revision+1");
  expect(resumedSessionInvalidAfterRecall(LineageAllowance.tool(), "chat", "engine", "s1", turn, checked)).toBe(false);
});

it("the dispatch path rechecks after the recall await and before the receipt is made", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  // q1025-recall-owner: the resumed build is waited for like the overlapped one (awaitRecall); the order checked below is unchanged
  const awaitAt = source.indexOf("bundle=await awaitRecall(buildMemoryBundle(query,access,memoryWorker,{...memoryOptions,signal:stop.signal}),stop)");
  const recheckAt = source.indexOf("resumedSessionInvalidAfterRecall(allowance,threadId,instanceId,resumeKey().nativeSession,access,checkedStamp");
  const resetAt = source.indexOf("bundle=await buildMemoryBundleAfterReset(");
  const receiptAt = source.indexOf("memoryReceipt=new MemoryDispatchReceipt(bundle,access,instanceId,turnLineage");
  expect(awaitAt).toBeGreaterThan(0);
  expect(recheckAt).toBeGreaterThan(awaitAt);
  expect(resetAt).toBeGreaterThan(recheckAt);
  expect(receiptAt).toBeGreaterThan(resetAt);
});

it("thread B retires a source shown to A during the image await: the last pre-submit check refuses the stale session", async () => {
  await shownSession();
  const turn = access();
  // A's resumed turn: the after-recall check passed and its receipt resumes s1.
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("", turn, empty, {allowance: LineageAllowance.tool()}), turn, "engine");
  receipt.resumes("s1");
  expect(() => receipt.assertCurrent()).not.toThrow();
  // While A awaits image collection, B's branch change retires m1; A's receipts stay delivered.
  captureBranchChange(database(), "older", null);
  expect(memorySessionRevoked("chat", "engine", "s1")).toBe(false);
  // The check after the image await, and the submission boundary, both run the full validation.
  expect(() => receipt.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(() => receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
  // The refusal is persisted: the once-only re-dispatch finds the session revoked and resets.
  expect(memorySessionRevoked("chat", "engine", "s1")).toBe(true);
});

it("a steer into a running session whose disclosed source was retired is refused", async () => {
  await shownSession();
  const turn = access();
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("", turn, empty, {allowance: LineageAllowance.tool()}), turn, "engine");
  receipt.resumes("s1");
  receipt.sessionStarted("s1");
  expect(receipt.steerable()).toBe(true);
  captureBranchChange(database(), "older", null);
  expect(memorySessionRevoked("chat", "engine", "s1")).toBe(false);
  expect(receipt.steerable()).toBe(false);
});

it("the image-await check and the live steer both go through the full session validation", () => {
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const imagesAt = source.indexOf("await collectTurnImages(instance.driverKind, threadId, bot.id, imageText)");
  const afterImages = source.indexOf("memoryReceipt?.assertCurrent();", imagesAt);
  expect(imagesAt).toBeGreaterThan(0);
  expect(afterImages).toBeGreaterThan(imagesAt);
  // the steer gate runs the receipt's full check, or with no receipt the
  // retained session's own (memory off), and the same gate is the steer's
  // write fence, run again right before a late write (round 3)
  // cause23: the receipt's check is steerState() (holds / exactly checking:pending / refused), the door is steer-door.ts steerDoor
  const holdsAt = source.indexOf("const steerSessionState = (): SteerSessionState => {");
  // MAIN RULING 1115-RECALL-HELD-REPLACE: the recall-free steer check uses the unified proof.
  expect(source.slice(holdsAt, holdsAt + 1100)).toMatch(/receipt\.steerState\(\)[\s\S]*proveRetainedSession\(/);
  // (1.0.2: only for an engine that can take the line mid-turn; any other
  // queues it, and that turn's own pre-submit check decides)
  const gateAt = source.indexOf("const memorySessionHolds = steerable && steerDoor({ state: steerSessionState(),");
  const steerAt = source.indexOf("memorySessionHolds, {", gateAt);
  // MAIN RULING INT-CONFLICT-DEFAULT and 1115-SOURCE-PINS (A7): retain the exact owner/command/isolation gate and the integrated refusal checks.
  // The gate only grew stricter: 3a7441e0b2 queues a foreign sender (sameSteerSender) and 50c738b258 (SR03, MAIN-RULING :21288) holds
  // a bot with an unfinished forget (forgetGateState).
  expect(source.slice(gateAt - 700, gateAt)).toContain('const steerable = !isEngineCommand && !unprovenSend && sameSteerSender() && forgetGateState(bot.id) === "open" && (!directRuns.get(threadId)?.isolated || answerTurnLive()) && Boolean(steerAdapter && cardSteeringMode(steerAdapter) === "steer");');
  const door = readFileSync(new URL("./steer-door.ts", import.meta.url), "utf8");
  expect(door).toContain("reason=steer-refused sealed");
  expect(door).toContain("noteContinuationReset(threadId, engine, 'steer-refused session-invalid');");
  expect(source.slice(holdsAt, gateAt)).toContain("const steerSessionHolds = (): boolean => steerStateHolds(steerSessionState(), steerOwnerKeepsPending());");
  expect(gateAt).toBeGreaterThan(holdsAt);
  expect(steerAt).toBeGreaterThan(gateAt);
  expect(source.slice(steerAt, steerAt + 200)).toContain("holds: steerSessionHolds,");
  const lineage = readFileSync(new URL("../steer-lineage.ts", import.meta.url), "utf8");
  expect(lineage).toContain("if (!opts.holds()) throw new Error(\"MEMORY_CONTEXT_REVOKED\");");
  const dispatch = readFileSync(new URL("./dispatch.ts", import.meta.url), "utf8");
  // MAIN RULING 1115-RECALL-GROK-Q1Q2: pin the explicit submission-only waiver switch and retain the ordinary live-access proof assertion.
  expect(dispatch).toMatch(/private assertSessionCurrent\(submission=false\) \{[\s\S]*?proveRetainedSession\(/);
});

it("runs a decided session reset before recall", async () => {
  const order: string[] = [];
  const bridge = { async search() { order.push("recall"); return { hits: [], vectorRows: 0, coverageComplete: false }; } };
  await buildMemoryBundleAfterReset("alarm code", access(), bridge, async () => { order.push("reset"); }, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(order[0]).toBe("reset");
});

useOutsideStoreFixture();

it("a valid held room session needs no direct replay proof, and a later durable denial still refuses its receipt", async () => {
  // Use the real line writer: a legacy file with no lineage rows deliberately
  // uses the legacy predicate and cannot exercise a write-time session denial.
  closeMessageDb();
  appendMessage("chat", { id: "held-owner", role: "user", kind: "text", text: "Fixture held room input.", at: 1 });
  expect(lineageLive(database())).toBe(true);
  const turn = access();
  stampFreshSession(database(), "chat", "engine", "held-room");
  expect(retainedSessionInvalid(LineageAllowance.tool(), "chat", "engine", "held-room", {}, CONTENT_SESSION_READER)).toBe(false);
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle("", turn, empty, { allowance: LineageAllowance.tool() }), turn, "engine");
  // MAIN RULING 1115-RECALL-HELD-REPLACE: live access proves an undisclosed room session.
  // MAIN RULING 1115-RECALL-DESIGN-GROK: a warm recall-free session carries the checkpoint established at its fresh start.
  noteSessionFrame(database(),{threadId:'chat',driverInstance:'engine',nativeSession:'held-room'},false);
  initializeFreshSessionProof({threadId:'chat',driverInstance:'engine',nativeSession:'held-room'},turn);
  receipt.retains("held-room", {access:turn,disclosed:false});
  expect(() => receipt.assertCurrent()).not.toThrow();
  database().prepare("INSERT INTO memory_deny_session(thread_id,driver_instance,native_session,revoke_id) VALUES('chat','engine','held-room',700004)").run();
  database().exec("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'");
  expect(() => receipt.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED");
});

// MAIN RULING 2026-11-17T10:41Z: exercise the shipped room-reset block, including normal resume.
it.each([true,false])('room last-resort=%s resets only the rebuild session',async roomLastResort=>{
 const source=readFileSync(new URL('../index.ts',import.meta.url),'utf8');
 const start=source.indexOf('    if(sessionBad||rootsBad||roomSessionMoved');
 // d9b90a3bea (1.0.22 heldrest C) added if(roomMemoryModeMoved()) inside the block, so the end is the full mode check's line
 const end=source.indexOf('\n    if(roomMemoryMode!=="active"||roomLastResort){',start);
 expect(start).toBeGreaterThan(0);expect(end).toBeGreaterThan(start);
 const run=new Function('roomLastResort',`return (async()=>{
  const sessionBad=false,rootsBad=false,roomSessionMoved=false,sessionWhy={};
  const threadId='thread',instance={instanceId:'engine'};
  const memoryState=()=>({mode:'active'}),allowance={renew(){}},noteContinuationReset=()=>{},console={warn(){}};
  let resets=0;const resetRoomMemberSession=async()=>{resets++;};
  const roomRetainedKey='member',roomRetainedMemory=new Map([['member',{}]]),keptSession='kept-session';
  // the fold kept both harness copies of roomMemoryModeMoved (85e99191e3, 9c47c847c3); this one is the product's (index.ts), with its stored mode
  const roomStoredMemoryMode='active',roomMemoryModeMoved=()=>memoryState().mode!==roomStoredMemoryMode&&!roomLastResort,retained=undefined;
  const memcoreRoomSessionMembers=new Map(),memcoreRoomMembers=[],memcoreSessionGiven=()=>{},memcoreRoomKey=member=>member;
  let roomMemoryReset=false,roomContinuedSession,roomContinuation;
  ${source.slice(start,end)}
  return {resets,roomMemoryReset,roomContinuedSession,retained:roomRetainedMemory.has(roomRetainedKey)};
 })()`);
 expect(await run(roomLastResort)).toEqual(roomLastResort
  ?{resets:1,roomMemoryReset:true,roomContinuedSession:undefined,retained:false}
  :{resets:0,roomMemoryReset:false,roomContinuedSession:'kept-session',retained:true});
});

it('a resumed room retires shell state before resetting its adapter', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('async function runGroupMemberTurnDispatch(');
  expect(start).toBeGreaterThan(0);
  const room = source.slice(start, source.indexOf('\n}\n', start));
  // MAIN RULING 2026-11-17T19:46Z: execute the shipped reset; shell retirement must precede the adapter reset on resume.
  const declaration = "const resetRoomMemberSession = ";
  const resetStart = room.indexOf(declaration);
  expect(resetStart).toBeGreaterThan(0);
  const resetEnd = room.indexOf("\n  };", resetStart);
  expect(resetEnd).toBeGreaterThan(resetStart);
  const events: string[] = [];
  let shellLive = true;
  const reset = new Function('shellSessions', 'instance', 'threadId', 'internalCapabilities', 'internalGeneration',
    'roomMemoryModeMoved', 'roomRetainedMemory', 'roomRetainedKey', 'roomRetainedSession',
    'deleteSessionChecks', 'database', 'sessionKeyOf',
    'return (' + room.slice(resetStart + declaration.length, resetEnd + 4) + ');')(
      { retire(thread: string, engine: string) { expect([thread, engine]).toEqual(['room-thread', 'engine']); shellLive = false; events.push('retire'); } },
      { instanceId: 'engine', adapter: { async resetSession(thread: string) { expect(thread).toBe('room-thread'); expect(shellLive).toBe(false); events.push('reset'); } } },
      'room-thread', { activeGeneration: () => 'generation' }, 'generation', () => false,
      new Map([['retained', 'session']]), 'retained', (value: string) => value,
      (_db: unknown, key: string[]) => { expect(key).toEqual(['room-thread', 'engine', 'session']); events.push('checks'); },
      database, (...parts: string[]) => parts, () => false);
  await buildMemoryBundleAfterReset('alarm code', access(), empty, reset, { allowance: LineageAllowance.tool(1_000_000_000) });
  expect(events).toEqual(['retire', 'reset', 'checks']);
  expect(room).toContain("const bundle=await buildMemoryBundleAfterReset(query,access,memoryWorker,undefined,");
});
