// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owners: MAIN (terminal dispatch), recall-fix-i (capture); consumer owner: recall-fix-h (native bounds).
import { beforeEach, expect, it, vi } from 'vitest';
import { database } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { ioBudget } from '../io-budget.ts';
import * as native from '../io-meter.ts';
import * as chunks from './chunks.ts';
import { captureSource } from './capture.ts';
import { materializeTerminalMemory } from './terminal.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

beforeEach(() => {
  freshDataDir('active');
  new WritetimeFixture(database()).cert(true).ready(THREAD, true);
});

const WINDOW = 25;

// 'clock': terminal's clock reaches the deadline during capture while the native grant stays open; 'native': the native grant runs out
// while the clock has not. Each layer is witnessed alone, since either one masks the other.
function attempt(bytes: number, expire?: 'clock' | 'native') {
  const db = database(), messageId = 'terminal', sourceId = `message:${THREAD}:${messageId}`;
  // The bound includes JSON metadata; put the payload exactly on either side of it.
  const metadataBytes = Buffer.byteLength(JSON.stringify({ text: '', kind: 'text', speaker: 'assistant', outcome: 'recorded' }));
  const text = 'x'.repeat(bytes - metadataBytes);
  storeAnchorMessage(db, THREAD, messageId, text, 'bot');
  captureSource(db, { id: sourceId, threadId: THREAD, messageId, turnId: 'turn', kind: 'text', speaker: 'assistant', outcome: 'recorded', text });
  expect(db.prepare('SELECT octet_length(payload) AS n FROM memory_source_versions WHERE source_id=?').get(sourceId)!.n).toBe(bytes);
  const registry = new InternalCapabilities(), generation = registry.begin('bot', THREAD);
  registry.bindProviderTurn(THREAD, generation, 'turn');
  const token = registry.mint({ botId: 'bot', threadId: THREAD, generation, kind: 'memory', depth: 0, skillAuthoring: false });
  const claim = registry.resolve(`Bearer ${token}`)!;
  // cl-nbounds1: terminal.ts's 25 ms is read from ioMeterWallTime and enforced natively through the grant it begins. Drive both from `now`
  // (as recall-fix-h-terminal-window.test.ts does) so 'complete' vs 'pending' follows the input, never the runner's load: the native grant
  // runs out on the runner's clock only when the case expires it. A 128-byte case took 22-27 ms on loaded pool boxes, on every side.
  const wall = native.ioMeterWallTime, begin = native.beginBgGrant, start = wall();
  let now = start, nativeExpired = false, ticket: native.BgTicket | undefined;
  const nativeGrant = () => begin({ bytes: ticket!.bytes, expiresAt: nativeExpired ? wall() : wall() + 3_600_000 });
  const slices: number[] = [];
  const prepare = db.prepare.bind(db), exec = db.exec.bind(db), capture = chunks.captureWork;
  const nativeMs: number[] = [], payloads: number[] = [];
  const measure = <T>(work: () => T): T => {
    const start = performance.now();
    try { return work(); } finally { nativeMs.push(performance.now() - start); }
  };
  const measured = new WeakSet<ReturnType<typeof prepare>>();
  const prepared = vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql);
    if (measured.has(statement)) return statement;
    measured.add(statement);
    for (const method of ['get', 'all', 'run'] as const) {
      const original = statement[method].bind(statement);
      Reflect.set(statement, method, (...args: unknown[]) => measure(() => Reflect.apply(original, statement, args)));
    }
    return statement;
  });
  const executed = vi.spyOn(db, 'exec').mockImplementation(sql => measure(() => exec(sql)));
  const captured = vi.spyOn(chunks, 'captureWork').mockImplementation(work => {
    payloads.push(Buffer.byteLength(work.text));
    slices.push(ioBudget.currentSliceDeadline() - start);
    const result = capture(work);
    now = expire === 'clock' ? start + WINDOW : now + 1;
    nativeExpired = expire === 'native';
    if (ticket && native.ioGrantSnapshot().live) { native.endBgGrant(); nativeGrant(); }
    return result;
  });
  const clock = vi.spyOn(native, 'ioMeterWallTime').mockImplementation(() => now);
  const grant = vi.spyOn(native, 'beginBgGrant').mockImplementation(issued => { ticket = issued; nativeGrant(); });
  // MAIN :25310, 918340aea0: native grants were removed. Meter the actual physical writes instead.
  const beforeWrites = native.ioMeterTotal();
  expect(beforeWrites).not.toBeNull();
  let result: ReturnType<typeof materializeTerminalMemory>, elapsed = 0;
  const started = performance.now();
  try { result = materializeTerminalMemory(registry, claim, messageId); }
  finally { elapsed = performance.now() - started; prepared.mockRestore(); executed.mockRestore(); captured.mockRestore(); grant.mockRestore(); clock.mockRestore(); }
  const afterWrites = native.ioMeterTotal();
  expect(afterWrites).not.toBeNull();
  const written = afterWrites! - beforeWrites!;
  const job = db.prepare('SELECT status,cursor,coverage FROM memory_jobs WHERE source_id=?').get(sourceId)!;
  // Runner wall times are logged only: under load they measure the box, not the bound (the window and its native expiry are asserted below).
  console.log(JSON.stringify({ bytes, expire, elapsed, nativeOperations: nativeMs.length, maxNativeMs: Math.max(...nativeMs), payloads, written, result: result! }));
  expect(nativeMs.length).toBeGreaterThan(0);
  if (bytes <= 2 * 65536) {
    expect(ticket?.expiresAt, 'each native operation runs under the existing 25 ms native expiry').toBe(start + WINDOW);
    expect(slices, 'claim, capture, publication and checkpoint share one 25 ms window').toEqual(payloads.map(() => WINDOW));
  }
  expect(payloads.length).toBeLessThanOrEqual(2);
  for (const payload of payloads) expect(payload).toBeLessThanOrEqual(65536);
  expect(payloads.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(2 * 65536);
  expect(written).toBeGreaterThanOrEqual(0);
  expect(written).toBeLessThanOrEqual(1024 * 1024);
  expect(native.ioGrantSnapshot().live).toBe(false);
  expect(ioBudget.admissionState().reserved).toBe(0);
  if (expire) {
    expect(result!).toBe('pending');
    expect(payloads).toEqual([Buffer.byteLength(text)]);
    expect(job).toMatchObject({ cursor: 0, coverage: '[]' });
    expect(db.prepare('SELECT count(*) AS n FROM memory_checkpoint_publications').get()!.n).toBe(0);
  } else if (bytes <= 2 * 65536) {
    expect(result!).toBe('complete');
    expect(job.status).toBe('complete');
  }
  if (bytes === 128 && !expire) {
    expect(written).toBeGreaterThan(0);
    expect(db.prepare('SELECT count(*) AS n FROM memory_checkpoint_publications').get()!.n).toBe(1);
  }
  if (bytes > 2 * 65536) {
    expect(result!).toBe('pending');
    expect(payloads).toEqual([]);
    expect(written).toBe(0);
    expect(job).toMatchObject({ status: 'pending', cursor: 0 });
  }
  if (result! === 'complete') {
    const coverage = JSON.parse(String(job.coverage));
    expect(coverage.throughByte).toBe(coverage.totalBytes);
    expect(coverage.totalBytes).toBe(Buffer.byteLength(text));
  } else expect(job.status).not.toMatch(/^(complete|failed|cancelled)$/);
  registry.completeProviderTurn(THREAD, 'turn');
  expect(() => materializeTerminalMemory(registry, claim, messageId)).toThrow('MEMORY_UNAUTHORIZED');
}

it.each([128, 65536, 2 * 65536, 2 * 65536 + 1])('native terminal input of %i bytes retains the shared time, slice and physical ceilings', bytes => attempt(bytes));

it.each(['clock', 'native'] as const)('128-byte work whose %s deadline passes during capture is left pending without publishing coverage', expire => attempt(128, expire));
