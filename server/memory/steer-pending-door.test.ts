// cause23 (TRIAGE-STOPS-1122 row 3): the owner types mid-turn while the running session is checking:pending.
// Owners: steer door decision (steer-door.ts) and these witnesses: cause23-steerpending. Proof producer: session-proof.ts (memory owners).
// The real receipt and the real proof over a real database decide the state; the door is the one the send route in index.ts calls.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { database, closeDatabase } from '../database.ts';
import { continuationMemoryRevoked, resetSessionHolds } from './disclosures.ts';
import { verdictStore } from './verdict-store.ts';
import { MemoryDispatchReceipt } from './dispatch.ts';
import { buildMemoryBundle } from './bundle.ts';
import { LineageAllowance, recordSessionRoots } from './replay-lineage.ts';
import { commitRevoke } from './revoke-commit.ts';
import { resetRevokeWriteBudget, revokePaceTestHooks } from './revoke-budget.ts';
import { setScopeFlowEdgesRecorded } from './revoke-marker.ts';
import { freshDataDir, accessFor } from './testing/recall-fixture.ts';
import { CONTENT, WritetimeFixture, stampFreshSession } from './testing/writetime-fixture.ts';
import { sessionKeyOf } from './session-incarnation.ts';
import { initializeFreshSessionProof, proveRetainedSession } from './session-proof.ts';
import { noteSessionFrame, sessionHadFrame } from './session-proof-schema.ts';
import { clearResetWatch, continuationResetCounts } from './reset-watch.ts';
import { steerDoor, steerProofState } from './steer-door.ts';
import { openTurnLineage, closeTurnLineage, addTurnParents } from './lineage-write.ts';
import { prepareRetainedFence, assertRetainedFence } from './send-fence.ts';
import { refsLookup } from './deny-read.ts';
import type { LineageRef } from './lineage-types.ts';
import { steerWithQuoteLineage } from '../steer-lineage.ts';
import { preparationLineageAudience } from './policy.ts';
import { OWNER } from '../human-principals.ts';
import { createLedgerRefusal } from '../ledger-refusal.ts';

beforeEach(() => { freshDataDir('active'); resetSessionHolds(); resetRevokeWriteBudget(); setScopeFlowEdgesRecorded(true); revokePaceTestHooks.osUnknown = true; clearResetWatch(); });
afterEach(() => { vi.restoreAllMocks(); revokePaceTestHooks.osUnknown = false; setScopeFlowEdgesRecorded(false); clearResetWatch(); closeDatabase(); });
const key = sessionKeyOf('thread', 'engine', 'fixture-session');
// The proven running session of continuation-settle.test.ts: one delivered frame, its references complete.
function session() {
  const db = database(), f = new WritetimeFixture(db);
  f.cert(true).ready('thread', true).owner('thread', 'shown-owner-line', 20).ready('other', true).owner('other', 'other-owner-line', 25);
  db.exec('UPDATE memory_lsn SET next=100 WHERE id=1');
  stampFreshSession(db, key.threadId, key.driverInstance, key.nativeSession);
  db.prepare('UPDATE memory_session_lineage SET first_lsn=10,last_lsn=90 WHERE thread_id=?').run('thread');
  recordSessionRoots(key.threadId, key.driverInstance, key.nativeSession, { roots: new Set(), over: false });
  noteSessionFrame(db, key, false);
  initializeFreshSessionProof(key, accessFor().access, () => {
    db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,policy_revision,deletion_epoch,token_count,state,created_at) SELECT 'fixture-receipt',?,?,?,'[]','[]',policy_revision,deletion_epoch,0,'delivered',1 FROM memory_meta WHERE id=1").run(key.threadId, key.driverInstance, key.nativeSession);
    noteSessionFrame(db, key, true);
  });
  db.prepare('UPDATE memory_session_checks SET up_to=0 WHERE thread_id=? AND driver_instance=? AND native_session=?').run(key.threadId, key.driverInstance, key.nativeSession);
  return { db, f };
}
// The running turn's receipt, resuming that session (as index.ts builds it for a resumed direct turn).
async function runningReceipt() {
  const access = accessFor().access;
  const receipt = new MemoryDispatchReceipt(await buildMemoryBundle('', access, { async search() { return { hits: [], vectorRows: 0 }; } }, { allowance: LineageAllowance.tool() }), access, key.driverInstance);
  receipt.resumes(key.nativeSession);
  return receipt;
}
const door = (receipt: MemoryDispatchReceipt, ownerKeepsPending: boolean) =>
  steerDoor({ state: receipt.steerState(), tainted: () => false, ownerKeepsPending, threadId: key.threadId, engine: key.driverInstance });
const logged = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map(call => String(call[0])).join("\n");

it('C23-W3 an owner steer while the session is checking:pending is steered: no reset line, no reset counted, the continuation kept', async () => {
  const w = session();
  w.f.pending('thread', 1);
  const receipt = await runningReceipt();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const lose = vi.spyOn(verdictStore, 'loseHold');
  expect(receipt.steerState()).toBe('pending');
  expect(door(receipt, true)).toBe(true);
  expect(continuationResetCounts()).toEqual([]);
  expect(logged(warn)).not.toMatch(/continuation reset|steer-refused session-invalid/);
  expect(logged(warn)).toContain('memory steer kept thread=thread engine=engine reason=checking:pending');
  // the session's hold is not consumed
  expect(lose).not.toHaveBeenCalled();
  // FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-26T20:15:28Z "owner turns use the last settled view"): the next owner turn's own
  // check asserted { reason: 'checking:pending', kept: true } here (resumed with nothing remembered added). That turn now reads no pending
  // window: its check proves the session, and nothing is "kept".
  const why: { reason?: string; kept?: boolean } = {};
  expect(continuationMemoryRevoked(LineageAllowance.turn(), key.threadId, key.driverInstance, key.nativeSession, accessFor().access, why, true)).toBe(false);
  expect(why).toEqual({});
});

// 1.0.23 q1023-denyfable: the running receipt of the owner's OWN turn (index.ts marks it: memoryReceipt.ownersTurn() when ownerMayKeepPending)
// reads the last settled view, so under the same pending window it holds and the steer needs no owner rule; a receipt not so marked (any
// other turn in the owner's chat: outside input, a hand-off) still reads pending and is deferred without the rule (C23-W3b below, unchanged).
it('C23-W3o the owner turn\'s own receipt holds under a pending window: steered with or without the owner rule, no kept line, no reset', async () => {
  const w = session();
  w.f.pending('thread', 1);
  const plain = await runningReceipt();
  expect(plain.steerState()).toBe('pending');
  const receipt = await runningReceipt();
  // (optional call: on a tree without the method the row fails at its own assertion below, not on a missing method)
  (receipt as unknown as { ownersTurn?: () => void }).ownersTurn?.();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(receipt.steerState()).toBe('holds');
  expect(door(receipt, false)).toBe(true);
  expect(door(receipt, true)).toBe(true);
  expect(continuationResetCounts()).toEqual([]);
  expect(logged(warn)).not.toMatch(/continuation reset|steer-refused|memory steer kept|memory steer deferred/);
});

it('C23-W3b a steer under checking:pending that the owner rule does not cover (not an owner turn, or a quote) is deferred, never counted as a reset', async () => {
  const w = session();
  w.f.pending('thread', 1);
  const receipt = await runningReceipt();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(door(receipt, false)).toBe(false);
  expect(continuationResetCounts()).toEqual([]);
  expect(logged(warn)).toContain('memory steer deferred thread=thread engine=engine reason=checking-pending');
  expect(logged(warn)).not.toMatch(/continuation reset/);
});

it('C23-W3c a settled revoke of a line the session held still refuses the owner steer and resets: nothing crosses the boundary', async () => {
  const w = session();
  commitRevoke(w.db, { kind: 'line', threadId: 'thread', messageIds: ['shown-owner-line'], cause: 'edit' }, { inline: false });
  // the turn's own check finishes the revoke's walk: a settled deny, which the owner rule never keeps
  const settled: { reason?: string; kept?: boolean } = {};
  expect(continuationMemoryRevoked(LineageAllowance.turn(), key.threadId, key.driverInstance, key.nativeSession, accessFor().access, settled, true)).toBe(true);
  expect(settled.kept).toBeUndefined();
  const receipt = await runningReceipt();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(receipt.steerState()).toBe('refused');
  expect(door(receipt, true)).toBe(false);
  expect(continuationResetCounts()).toMatchObject([{ threadId: 'thread', count: 1, reasons: ['steer-refused session-invalid'] }]);
  expect(logged(warn)).toContain('memory continuation reset thread=thread engine=engine reason=steer-refused session-invalid');
});

// cl-steerleak1 (rv-recallleak1g item 10): the send route's no-receipt branch (index.ts steerSessionState: a kept owner turn deletes its
// receipt, a refused turn's settle deletes it before the turn ends) proves the cursor with a plain reader, not the owner's settled view.
// The same settled revoke refuses there too, and the owner rule never keeps it.
it('C23-W3f a settled revoke of a held line refuses the no-receipt steer proof as well: never checking:pending, the owner steer is refused', () => {
  const w = session();
  commitRevoke(w.db, { kind: 'line', threadId: 'thread', messageIds: ['shown-owner-line'], cause: 'edit' }, { inline: false });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const proof = proveRetainedSession(LineageAllowance.steer(), key, { access: undefined, reader: { audience: null }, disclosed: true });
  expect(proof).toMatchObject({ kind: 'fresh', cause: 'denied' });
  expect(steerProofState(proof)).toBe('refused');
  expect(steerDoor({ state: steerProofState(proof), tainted: () => false, ownerKeepsPending: true, threadId: key.threadId, engine: key.driverInstance })).toBe(false);
  expect(logged(warn)).not.toMatch(/memory steer kept/);
});

// cl-steerleak1o-r2b (arev-steerleak1o-1215 item 2): the no-receipt branch as the send route runs it. A memory-off owner turn keeps no
// receipt (index.ts sets memoryDispatches only on the active path) and is still an owner-keep turn (ownerKeepsPending is set from
// ownerMayKeepPending whatever the memory mode). Its steer proof reads the audience preparationLineageAudience returns for the owner: an
// object ({ owner: false, scopeIds: [] }, policy.ts), never audience null, so the deny reader takes its audience branch (content false).
// The route's own steerSessionState is taken from index.ts and run over the real proof, audience and database.
function routeSteerState(audiences: unknown[]) {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const at = source.indexOf('const sameSteerSender = () =>');
  const end = source.indexOf('\n            };\n', at);
  expect(at).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(at);
  const code = ts.transpileModule(source.slice(at, end) + '\n};\nreturn steerSessionState;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const deps = {
    steerSessionTainted: () => false, answer: undefined, answerTurnLive: () => true, directRuns: new Map(), row: { senderSubject: undefined }, memoryDispatches: new Map(), threadId: key.threadId,
    currentAtStart: { id: 'bot', modelSelection: { instanceId: key.driverInstance } },
    store: { taskByThread: () => ({ resumeCursors: { [key.driverInstance]: key.nativeSession } }) },
    steerProofState, proveRetainedSession, LineageAllowance, sessionKeyOf, sessionHadFrame, database,
    preparationLineageAudience: (...args: Parameters<typeof preparationLineageAudience>) => { const audience = preparationLineageAudience(...args); audiences.push(audience); return audience; },
    threadHumanPrincipal: () => OWNER, turnAudienceIsOwner: () => true,
  };
  return new Function(...Object.keys(deps), code)(...Object.values(deps)) as () => ReturnType<typeof steerProofState>;
}

it('C23-W3g the route\'s no-receipt owner steer reads a real owner audience: a pending window alone is kept, a settled revoke of a held line refuses it', () => {
  const w = session();
  const audiences: unknown[] = [];
  const state = routeSteerState(audiences);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  // control: a pending window that holds no line of this session's is read as pending under the owner audience, and the owner rule keeps it
  w.f.pending('thread', 1);
  expect(state()).toBe('pending');
  expect(audiences.at(-1)).toEqual({ owner: false, scopeIds: [] });
  expect(steerDoor({ state: state(), tainted: () => false, ownerKeepsPending: true, threadId: key.threadId, engine: key.driverInstance })).toBe(true);
  // the revoke of a line the session held, committed with its walk still pending: the same route now refuses, and nothing is kept
  commitRevoke(w.db, { kind: 'line', threadId: 'thread', messageIds: ['shown-owner-line'], cause: 'edit' }, { inline: false });
  expect(w.db.prepare('SELECT count(*) AS n FROM memory_deny_pending').get()).not.toEqual({ n: 0 });
  warn.mockClear();
  expect(state()).toBe('refused');
  expect(audiences.at(-1)).not.toBeNull();
  expect(steerDoor({ state: state(), tainted: () => false, ownerKeepsPending: true, threadId: key.threadId, engine: key.driverInstance })).toBe(false);
  expect(logged(warn)).not.toMatch(/memory steer kept/);
  expect(logged(warn)).toContain('memory continuation reset thread=thread engine=engine reason=steer-refused session-invalid');
});

// cl-steerleak1o-r2b (arev-steerleak1o-1215 item 3): the window "a refused turn's settle deletes the receipt (index.ts settle port) before
// the turn's roots are cleared" does not open in this order. The refusal seals first (ledger-refusal.ts onLedgerRefused), and the route's
// seal port clears the turn's roots (revokeInternalGeneration), ownerKeepsPending with them, before any settlement deletes the receipt. Run
// on the real latch over every interrupt outcome: at no port call is the receipt gone while the owner-keep flag is still set. A seal that
// throws is the one way the two are seen apart; the steer proof then reads with no receipt (C23-W3f, C23-W3g refuse it).
it('C23-W3r a refused turn clears its owner-keep roots before its settlement deletes the receipt, on every interrupt outcome', async () => {
  const outcomes = ['confirmed', 'unconfirmed', 'rejected', 'throws', 'silent'] as const;
  for (const outcome of outcomes) for (const sealThrows of [false, true]) {
    vi.useFakeTimers();
    try {
      const roots = new Map([['thread', { generation: 'g1', ownerKeepsPending: true }]]);
      const receipts = new Map([['thread', 'receipt']]);
      const order: string[] = [];
      const open = () => !receipts.has('thread') && roots.get('thread')?.ownerKeepsPending === true;
      const seen = (port: string) => { order.push(port); if (open()) order.push(`OPEN@${port}`); };
      const refusal = createLedgerRefusal({ botId: 'bot', threadId: 'thread', dispatchGeneration: 'g1', lineageTurnIds: ['turn'], adapterLeaseId: 'g1' }, {
        seal() {
          seen('seal');
          if (sealThrows) throw new Error('seal failed');
          // index.ts seal port: revokeInternalGeneration(threadId, generation, ...) -> turnOutputRoots.delete(threadId) for that generation
          if (roots.get('thread')?.generation === 'g1') roots.delete('thread');
        },
        interrupt() {
          seen('interrupt');
          if (outcome === 'throws') throw new Error('interrupt failed');
          return outcome === 'confirmed' ? Promise.resolve(true) : outcome === 'unconfirmed' ? Promise.resolve(false) : outcome === 'rejected' ? Promise.reject(new Error('no')) : new Promise<boolean>(() => {});
        },
        // index.ts settle port: if (refusedReceipt && memoryDispatches.get(threadId) === refusedReceipt) memoryDispatches.delete(threadId)
        settle() { seen('settle'); receipts.delete('thread'); seen('settled'); },
        present() { seen('present'); },
        quarantine() { seen('quarantine'); },
        confirmed() { seen('confirmed'); },
        unconfirmed() { seen('unconfirmed'); },
      });
      refusal.onLedgerRefused({ state: 'withheld', reason: 'deny-session' });
      await vi.advanceTimersByTimeAsync(6000);
      const label = `${outcome} seal${sealThrows ? ' throws' : ''}: ${order.join(' ')}`;
      expect(order.indexOf('seal'), label).toBe(0);
      expect(order.indexOf('settle'), label).toBeGreaterThan(0);
      expect(receipts.has('thread'), label).toBe(false);
      if (sealThrows) expect(order, label).toContain('OPEN@settled');
      else expect(order.filter(step => step.startsWith('OPEN@')), label).toEqual([]);
    } finally { vi.useRealTimers(); }
  }
  // the ports above are the route's: its seal port retires the generation (which clears that generation's roots), its settle port deletes the receipt
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const seal = source.slice(source.indexOf('    seal() {\n      stopConfirmedAtFreeze = confirmedStopGenerations.has(generation);'));
  expect(seal.slice(0, seal.indexOf('\n    },\n'))).toContain('revokeInternalGeneration(threadId, generation, false, true);');
  const retire = source.slice(source.indexOf('function revokeInternalGeneration('));
  expect(retire.slice(0, retire.indexOf('\n}\n'))).toContain('if (turnOutputRoots.get(threadId)?.generation === generation) turnOutputRoots.delete(threadId);');
  const settle = seal.slice(seal.indexOf('    settle(reason, verdict) {'));
  expect(settle.slice(0, settle.indexOf('\n    },\n'))).toContain('if (refusedReceipt && memoryDispatches.get(threadId) === refusedReceipt) memoryDispatches.delete(threadId);');
});

it('C23-W3d a proven session steers with no line at all, and a sealed one is refused as sealed, not as a reset', async () => {
  session();
  const receipt = await runningReceipt();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(receipt.steerState()).toBe('holds');
  expect(receipt.steerable()).toBe(true);
  expect(door(receipt, false)).toBe(true);
  expect(warn).not.toHaveBeenCalled();
  expect(steerDoor({ state: 'refused', tainted: () => true, ownerKeepsPending: true, threadId: key.threadId, engine: key.driverInstance })).toBe(false);
  expect(logged(warn)).toContain('reason=steer-refused sealed');
  expect(continuationResetCounts()).toEqual([]);
});

it('C23-W3e the send route keeps a pending steer only for the running owner-keep turn and only for the words alone; the flag is set only by an owner-keep dispatch', () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  expect(source).toContain('if (ownerMayKeepPending) turnOutputRoots.get(threadId)!.ownerKeepsPending = true;');
  // the route's own predicate, taken from index.ts and run against a running-turn map
  const at = source.indexOf('const steerOwnerKeepsPending = (): boolean =>');
  expect(at).toBeGreaterThan(0);
  const code = ts.transpileModule(source.slice(at, source.indexOf('\n', at)) + '\nreturn steerOwnerKeepsPending;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const keeps = (running: object | undefined, replyTo: object | undefined) =>
    (new Function('replyTo', 'turnOutputRoots', 'threadId', code)(replyTo, new Map(running ? [['thread', running]] : []), 'thread') as () => boolean)();
  expect(keeps({ ownerKeepsPending: true }, undefined)).toBe(true);
  expect(keeps({ ownerKeepsPending: true }, { id: 'quoted-reply' })).toBe(false);
  expect(keeps({}, undefined)).toBe(false);
  expect(keeps(undefined, undefined)).toBe(false);
  expect(source).toContain('steerDoor({ state: steerSessionState(), tainted: steerSessionTainted, ownerKeepsPending: steerOwnerKeepsPending(),');
});

// cause23 r2 (ASTRA + FABLE BLOCK High on e9df209076): the door keeps the owner's steer, then the steer's real write must not refuse it.
// The running turn holds context the engine already has; a revoke walk over its thread is still pending. Real retained ledger, real
// send fence, real deny reader, the real steer write (steerWithQuoteLineage -> steerBusyDesk -> steerBuilt); only the engine is a recorder.
const heldRef = (): LineageRef => ({ kind: 'prefix', threadId: 'T', headLsn: 90, held: 80, shown: ['safe'] });
const writes: WritetimeFixture[] = [];
afterEach(() => { for (const f of writes.splice(0)) f.close(); });
function runningTurn(continuePending?: () => boolean) {
  const f = new WritetimeFixture(); writes.push(f);
  f.cert(true).ready('T', true).reply('T', 'safe', 85, { turnLsn: 70 });
  const refused = vi.fn();
  const turn = openTurnLineage(f.db, { threadId: 'T', turnId: `running-${writes.length}` });
  prepareRetainedFence(turn, CONTENT, refused, f.db, continuePending);
  addTurnParents(turn, [heldRef()]);
  expect(() => assertRetainedFence(turn, f.db)).not.toThrow();
  f.job(1, 50).pending('*', 1);
  expect(refsLookup(f.db, [heldRef()], CONTENT)).toMatchObject({ state: 'checking', reason: 'pending' });
  const sent: unknown[] = [];
  const engine = { capabilities: { queueing: true }, steer: async (_thread: string, text: unknown, beforeWrite?: () => void) => { beforeWrite?.(); sent.push(text); return true; } };
  const steer = () => steerWithQuoteLineage(engine, 'T', 'and use the side door', true, { holds: () => true, steerId: 'owner-steer', lineage: undefined, turn, reader: CONTENT });
  return { f, turn, refused, sent, steer, close: () => closeTurnLineage(turn) };
}

it('C23-W4 an owner steer while the held context is checking:pending is written: steered, no fence refusal, no reset, the turn keeps running', async () => {
  const told = vi.fn(() => true);
  const w = runningTurn(told);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const held = structuredClone(w.turn.parents);
    const delivery = await w.steer().catch((error: unknown) => error);
    expect(delivery).toBe('steer');
    // the steer's own write consulted the owner hook (the A-5 continue at the engine-input fence), before any later release
    expect(told).toHaveBeenCalled();
    expect(w.refused).not.toHaveBeenCalled();
    expect(JSON.stringify(w.sent)).toContain('and use the side door');
    // the held context is unchanged and the running turn is still open: its next release continues under A-5 as before
    expect(w.turn.parents).toEqual(held);
    expect(() => assertRetainedFence(w.turn, w.f.db)).not.toThrow();
    expect(continuationResetCounts()).toEqual([]);
    expect(logged(warn)).not.toMatch(/continuation reset|retained fence refused/);
  } finally { w.close(); }
});

it('C23-W4b guard: the same steer on a turn with no owner hook (any other audience) is still refused at the write, the engine gets nothing', async () => {
  const w = runningTurn();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const delivery = await w.steer().catch((error: unknown) => error);
    expect(delivery).not.toBe('steer');
    expect(w.sent).toEqual([]);
    expect(w.refused).toHaveBeenCalledTimes(1);
  } finally { w.close(); }
});
