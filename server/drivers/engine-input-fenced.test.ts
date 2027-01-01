// SPDX-License-Identifier: AGPL-3.0-or-later
import { ReleaseCommitFailed } from '../memory/release-transaction.ts';
import { describe, expect, it } from 'vitest';
import { EngineInputRevoked, isMemoryRefusal, recordFencedRefusal, refuseFencedNative, releaseNativeWire, releasingEngineInput, fencedOf, fencedRefusals, refusalFor, refusalForVerdict, unawaitedTeardowns, type FencedRefusal, type RefusalLease } from './engine-input.ts';

const refusal = () => new EngineInputRevoked({ state: 'checking', reason: 'not-built' });
let seq = 0;
const ctx = (extra: Record<string, unknown> = {}) => {
  const g = `gen-${++seq}-${Math.random()}`;
  return { engine: 'fake', threadId: `t-${seq}`, binding: { identity: { dispatchGeneration: g } } as never, owner: { teardowns: [] as Promise<unknown>[] } as { fenced?: FencedRefusal; teardowns: Promise<unknown>[] }, generation: 1, target: { id: 'proc' }, ...extra };
};

describe('G0-R refusalFor', () => {
  it('the same error twice is one R and the second site joins', () => {
    const e = refusal(); const c = ctx();
    const a = refusalFor(e, 'fake.ask.one', c)!;
    const b = refusalFor(e, 'fake.ask.two', c)!;
    expect(b).toBe(a);
    expect(a.site).toBe('fake.ask.one');
    expect(a.joins).toEqual(['fake.ask.two']);
    expect(fencedRefusals().filter(r => r === a)).toHaveLength(1);
  });
  it('a verdict R joins a later driver claim by dispatch generation', () => {
    const c = ctx();
    const lease: RefusalLease = {};
    const v = refusalForVerdict({ state: 'checking', reason: 'not-built' }, 'lease.ledger', { lease, binding: c.binding, engine: 'fake', threadId: c.threadId })!;
    const d = refusalFor(refusal(), 'fake.ask.late', c)!;
    expect(d).toBe(v);
    expect(v.lease).toBe(lease);
    expect(v.joins).toEqual(['fake.ask.late']);
  });
  it('a non-refusal is undefined; an unrelated Error is not registered', () => {
    const before = fencedRefusals().length;
    expect(refusalFor(new Error('boom'), 'fake.x', ctx())).toBeUndefined();
    expect(refusalFor(undefined, 'fake.x', ctx())).toBeUndefined();
    expect(fencedRefusals().length).toBe(before);
  });
  it('claims the owner and registers the teardown (first claim wins)', () => {
    const c = ctx(); const R = refusalFor(refusal(), 'fake.a', c)!;
    expect(c.owner.fenced).toBe(R);
    expect(c.owner.teardowns).toHaveLength(1);
    expect(fencedOf({ fenced: undefined, releaseBinding: c.binding } as never)).toBe(R);
  });
});

describe('G0-R one closer and one writer', () => {
  it('takeClose is a sync CAS: one winner, a late driver is an exclusion', async () => {
    const c = ctx(); const R = refusalFor(refusal(), 'fake.a', c)!;
    expect(R.closer).toBe('driver');
    expect(R.takeClose('lease')).toBe(false);
    let calls = 0;
    const r = await R.close(async () => { calls++; return { confirmed: true }; });
    expect(r).toEqual({ confirmed: true });
    expect(await R.teardown).toEqual({ confirmed: true });
    expect(calls).toBe(1);
    expect(R.outcome).toBe('closed');
    expect((await R.close(async () => { calls++; return { confirmed: true }; }))).toEqual({ confirmed: true });
    expect(calls).toBe(1);
  });
  it('a throwing close never rejects and reports stop-failed', async () => {
    const R = refusalFor(refusal(), 'fake.a', ctx())!;
    expect(await R.close(async () => { throw new Error('x'); })).toEqual({ confirmed: false, reason: 'stop-failed' });
    expect(R.outcome).toBe('termination-failed');
  });
  it('a claim with no target hands the close to the lease at once', async () => {
    const R = refusalFor(refusal(), 'fake.direct', ctx({ target: null }))!;
    expect(R.closer).toBe('lease');
    expect(await R.closeOwner).toBe('lease');
  });
  it('write latches only after the sink commits; a failing sink can be retried', async () => {
    const R = refusalFor(refusal(), 'fake.a', ctx())!;
    let n = 0;
    await expect(R.write(() => { n++; throw new Error('busy'); })).rejects.toThrow('busy');
    expect(R.written).toBe(false);
    await R.write(() => { n++; });
    await R.write(() => { n++; });
    expect([n, R.written]).toEqual([2, true]);
  });
  it('reserveWrite returns the promise that resolves when write commits', async () => {
    const R = refusalFor(refusal(), 'fake.a', ctx())!;
    const done = R.reserveWrite(); let resolved = false; void done.then(() => { resolved = true; });
    await Promise.resolve(); expect(resolved).toBe(false);
    await R.write(() => {}); await done; expect(resolved).toBe(true);
  });
  it('an un-awaited teardown is listed until someone reads it', async () => {
    const R = refusalFor(refusal(), 'fake.a', ctx({ owner: null }))!;
    expect(unawaitedTeardowns()).toContain(R);
    void R.teardown;
    expect(unawaitedTeardowns()).not.toContain(R);
  });
});

it('classifies only errors carrying code MEMORY_CONTEXT_REVOKED as a refusal', () => {
  expect(isMemoryRefusal(new EngineInputRevoked({ state: 'checking', reason: 'not-built' }))).toBe(true);
  expect(isMemoryRefusal(Object.assign(new Error('x'), { code: 'MEMORY_CONTEXT_REVOKED' }))).toBe(true);
  expect(isMemoryRefusal({ code: 'MEMORY_CONTEXT_REVOKED' })).toBe(true);
});

it('does not classify by message text, class, name or unrelated codes', () => {
  expect(isMemoryRefusal(new Error('MEMORY_CONTEXT_REVOKED'))).toBe(false);
  expect(isMemoryRefusal(Object.assign(new Error('x'), { name: 'EngineInputRevoked' }))).toBe(false);
  expect(isMemoryRefusal(Object.assign(new Error('MEMORY_CONTEXT_REVOKED'), { code: 'ERR_STREAM_DESTROYED' }))).toBe(false);
  expect(isMemoryRefusal(new Error('boom'))).toBe(false);
  for (const v of [undefined, null, 'MEMORY_CONTEXT_REVOKED', 0, true, { code: 'other' }, { code: undefined }]) expect(isMemoryRefusal(v)).toBe(false);
});

it('does not classify a write-started failure as a refusal', () => {
  const failed = Object.create(ReleaseCommitFailed.prototype) as Error;
  expect(isMemoryRefusal(failed)).toBe(false);
  expect(isMemoryRefusal(Object.assign(new Error('x'), { code: 'ASYNC_RELEASE_TRANSACTION' }))).toBe(false);
});

const rec = () => recordFencedRefusal({ engine: 'codex', sink: 'codex:protocol', threadId: 'unit', turnId: null, requestId: 1, method: 'm', generation: null, active: true, termination: 'T-FIX' });

it('refuseFencedNative settles the record from the termination and returns its promise', async () => {
  const refusal = Object.assign(new Error('x'), { code: 'MEMORY_CONTEXT_REVOKED' });
  const r = rec();
  await refuseFencedNative(refusal, r, async () => 'discharged', async () => { throw new Error('unused'); });
  expect(r.outcome).toBe('discharged');
  expect(fencedRefusals()).toContain(r);
});

it('refuseFencedNative falls back to the close when the termination fails and never rejects', async () => {
  const refusal = Object.assign(new Error('x'), { code: 'MEMORY_CONTEXT_REVOKED' });
  const closed = rec(); let fellBack = false;
  await refuseFencedNative(refusal, closed, async () => { throw new Error('teardown failed'); }, async () => { fellBack = true; });
  expect([fellBack, closed.outcome]).toEqual([true, 'closed']);
  const failed = rec();
  await refuseFencedNative(refusal, failed, async () => { throw new Error('a'); }, async () => { throw new Error('b'); });
  expect(failed.outcome).toBe('termination-failed');
});

it('refuseFencedNative rethrows an unrelated error synchronously with the same identity and never terminates', () => {
  const unrelated = new Error('boom'); let terminated = false;
  const stop = async () => { terminated = true; return 'closed' as const; };
  expect(() => refuseFencedNative(unrelated, rec(), stop, async () => { terminated = true; })).toThrow(unrelated);
  const started = Object.create(ReleaseCommitFailed.prototype) as Error;
  expect(() => refuseFencedNative(started, rec(), stop, async () => { terminated = true; })).toThrow(started);
  expect(terminated).toBe(false);
});

function binding(generation: string, onRefused: () => void): any {
  return { identity: { botId: "b", threadId: "t", dispatchGeneration: generation, lineageTurnIds: [], adapterLeaseId: generation }, onLedgerRefused: onRefused };
}

describe("releasingEngineInput is scoped to the lease", () => {
  it("is true only for the generation whose release is on the stack", () => {
    const seen: Record<string, boolean> = {};
    const a = binding("gen-a", () => { seen.a = releasingEngineInput("gen-a"); seen.b = releasingEngineInput("gen-b"); });
    expect(() => releaseNativeWire(a, "no-such-sink", "x", () => undefined)).toThrow(EngineInputRevoked);
    expect(seen).toEqual({ a: true, b: false });
    expect(releasingEngineInput("gen-a")).toBe(false);
  });

  it("a refusal of lease B raised inside lease A's release is not an engine-input refusal for B", () => {
    let bSaw: boolean | undefined;
    const b = binding("gen-b", () => { bSaw = releasingEngineInput("gen-b"); });
    const a = binding("gen-a", () => b.onLedgerRefused({}));
    expect(() => releaseNativeWire(a, "no-such-sink", "x", () => undefined)).toThrow(EngineInputRevoked);
    expect(bSaw).toBe(false);
  });

  it("nested releases of one generation keep it marked until the outermost ends", () => {
    const seen: boolean[] = [];
    const inner = binding("gen-a", () => { seen.push(releasingEngineInput("gen-a")); });
    const outer = binding("gen-a", () => { try { releaseNativeWire(inner, "no-such-sink", "x", () => undefined); } catch { /* refused */ } seen.push(releasingEngineInput("gen-a")); });
    expect(() => releaseNativeWire(outer, "no-such-sink", "x", () => undefined)).toThrow(EngineInputRevoked);
    expect(seen).toEqual([true, true]);
    expect(releasingEngineInput("gen-a")).toBe(false);
  });
});
