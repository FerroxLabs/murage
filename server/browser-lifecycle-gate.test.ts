import { SessionGate, assertGateToken } from './browser-session-gate.ts';
import { describe, expect, it } from 'vitest';
import { BrowserLifecycleGate } from './browser-lifecycle-gate.ts';
it('T1/M10 N4 admission leases apply pending work before the next admission', async () => {
  const gate = new BrowserLifecycleGate(); let revision = 0; let pending = false; const snapshots: number[] = [];
  gate.onIdle(async () => { if (pending) { revision++; pending = false; } });
  await gate.admitTurn('a', 'one', async () => { snapshots.push(revision); });
  await gate.run('a', async () => { expect(gate.hasLease('a')).toBe(true); pending = true; });
  const released = gate.releaseTurn('one');
  const next = gate.admitTurn('a', 'two', async () => { snapshots.push(revision); });
  await Promise.all([released, next]); expect(snapshots).toEqual([0, 1]);
  await gate.releaseTurn('two'); expect(gate.size).toBe(0);
});
it('a failed admission does not leave a lease', async () => {
  const gate = new BrowserLifecycleGate();
  await expect(gate.admitTurn('a', 'one', async () => { throw new Error('refused'); })).rejects.toThrow('refused');
  expect(gate.hasLease('a')).toBe(false); expect(gate.size).toBe(0);
});
it('T16 admission recovery precedes lease creation and release enqueues synchronously', async()=>{
  const gate=new BrowserLifecycleGate(),events:string[]=[];
  gate.onAdmission(async id=>{expect(gate.hasLease(id)).toBe(false);events.push('recover');});
  gate.onIdle(async()=>{events.push('pending');});
  await gate.admitTurn('a','t',async()=>{events.push('snapshot');});
  const ending=gate.releaseTurn('t');expect(gate.hasLease('a')).toBe(false);
  const next=gate.admitTurn('a','u',async()=>{events.push('next');});await Promise.all([ending,next]);
  expect(events).toEqual(['recover','snapshot','pending','recover','next']);
});
it('a thread cannot be admitted by two bots while release recovery is waiting',async()=>{
 const gate=new BrowserLifecycleGate();let unblock!:()=>void;let entered!:()=>void;
 const waiting=new Promise<void>(r=>{entered=r;}),hold=new Promise<void>(r=>{unblock=r;});
 gate.onAdmission(async()=>{entered();await hold;});
 const first=gate.admitTurn('a','shared-thread',async()=>{});await waiting;
 const second=gate.admitTurn('b','shared-thread',async()=>{});unblock();
 const result=await Promise.allSettled([first,second]);expect(result.filter(r=>r.status==='fulfilled')).toHaveLength(1);
});
it('Stop during admission recovery prevents a late lease and binding',async()=>{
 const gate=new BrowserLifecycleGate();let unblock!:()=>void;let entered!:()=>void;
 const waiting=new Promise<void>(r=>{entered=r;}),hold=new Promise<void>(r=>{unblock=r;});
 gate.onAdmission(async()=>{entered();await hold;});let bound=false;
 const admission=gate.admitTurn('a','t',async()=>{bound=true;});const rejected=expect(admission).rejects.toThrow('browser_turn_cancelled');await waiting;
 const stopped=gate.releaseTurn('t');unblock();await rejected;await stopped;expect(bound).toBe(false);expect(gate.hasLease('a')).toBe(false);
});

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
describe('S134 session gate', () => {
  it('T8/M40s orders opposite key sets and removes idle mutexes', async () => {
    const gate = new SessionGate();
    for (let i = 0; i < 100; i++) {
      let active = 0;
      await Promise.all([['b', 'a'], ['a', 'b']].map(keys => gate.run(keys, async token => {
        assertGateToken(token, 'a'); assertGateToken(token, 'b');
        expect(++active).toBe(1); await Promise.resolve(); active--;
      })));
    }
    expect(gate.size).toBe(0);
  });
  it('T9/M47s refuses reentry, foreign keys and expired or forged tokens', async () => {
    const gate = new SessionGate(); let saved: unknown;
    await gate.run(['a'], async token => {
      saved = token; assertGateToken(token, 'a');
      expect(() => assertGateToken(token, 'b')).toThrow('gate_token');
      await expect(gate.run(['a'], async () => {})).rejects.toThrow('gate_reentry');
    });
    expect(() => assertGateToken(saved, 'a')).toThrow('gate_token');
    expect(() => assertGateToken({ keys: ['a'], live: true }, 'a')).toThrow('gate_token');
  });
  it('T6 serializes a hold and a selection write without keeping unrelated keys waiting', async () => {
    const gate = new SessionGate(), wait = deferred(), entered = deferred(); const order: string[] = [];
    const hold = gate.run(['a'], async () => { order.push('hold'); entered.resolve(); await wait.promise; });
    await entered.promise;
    const commit = gate.run(['a'], async () => { order.push('commit'); });
    await gate.run(['b'], async () => { order.push('other'); });
    expect(order).toEqual(['hold', 'other']); wait.resolve(); await Promise.all([hold, commit]);
    expect(order).toEqual(['hold', 'other', 'commit']);
  });
});
it('callbacks created by a finished gate may acquire that key again', async () => {
  const gate = new SessionGate(), wake = deferred(); let continuation!: Promise<void>;
  await gate.run(['a'], async () => {
    continuation = wake.promise.then(() => gate.run(['a'], async () => {}));
  });
  wake.resolve(); await expect(continuation).resolves.toBeUndefined();
});
