// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-fix-f (terminal); consumer owner: q1026-timingh (window and history cost).
import { expect, it, vi } from 'vitest';
import { closeDatabase, database, transaction } from '../database.ts';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { ioBudget } from '../io-budget.ts';
import * as meter from '../io-meter.ts';
import { stopFileWorkers } from '../shutdown-seal.ts';
import { stopWalMaintenance } from '../wal-maintenance.ts';
import { captureSource } from './capture.ts';
import * as chunks from './chunks.ts';
import { materializeTerminalMemory } from './terminal.ts';
import { storeAnchorMessage } from './testing/anchor-message.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';
import { fullScans, sqlWork } from './testing/sql-work.ts';
import { WritetimeFixture } from './testing/writetime-fixture.ts';

const SLICE = 65536;
const WINDOW = 25;

async function attempt(bytes: number, history: number, expireDuringCapture = false) {
  closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);
  expect(await stopFileWorkers()).toBe(true);
  freshDataDir('active');
  const db = database();
  new WritetimeFixture(db).cert(true).ready(THREAD, true);
  const store = (id: string, text: string) => {
    storeAnchorMessage(db, THREAD, id, text, 'bot');
    captureSource(db, { id: `message:${THREAD}:${id}`, threadId: THREAD, messageId: id, turnId: id, kind: 'text', speaker: 'assistant', outcome: 'recorded', text });
  };
  transaction(() => {
    for (let i = 0; i < history; i++) store(`earlier-${i}`, 'Earlier reply.');
  });
  const sourceId = `message:${THREAD}:terminal`;
  const text = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify({ text: '', kind: 'text', speaker: 'assistant', outcome: 'recorded' })));
  store('terminal', text);
  expect(db.prepare('SELECT count(*) AS n FROM memory_sources WHERE thread_id=?').get(THREAD)!.n).toBe(history + 1);
  expect(db.prepare('SELECT octet_length(payload) AS n FROM memory_source_versions WHERE source_id=?').get(sourceId)!.n).toBe(bytes);

  const registry = new InternalCapabilities(), generation = registry.begin('bot', THREAD);
  registry.bindProviderTurn(THREAD, generation, 'terminal');
  const token = registry.mint({ botId: 'bot', threadId: THREAD, generation, kind: 'memory', depth: 0, skillAuthoring: false });
  const claim = registry.resolve(`Bearer ${token}`)!;
  const wall = meter.ioMeterWallTime, begin = meter.beginBgGrant, start = wall();
  let now = start, ticket: meter.BgTicket | undefined;
  // Drive terminal's clock independently of the runner while executing every real operation. Since a1b7f8acb4a the 25 ms is also a native
  // SQLite deadline on the runner's wall clock, so the same clock drives it too (q1026-wterm, as W-TERM-RACE does): the grant terminal.ts
  // begins runs out on the native clock only once `now` reaches its expiry, never because the runner itself is slow.
  const clock = vi.spyOn(meter, 'ioMeterWallTime').mockImplementation(() => now);
  const nativeGrant = () => begin({ bytes: ticket!.bytes, expiresAt: now >= ticket!.expiresAt ? wall() : wall() + 3_600_000 });
  const grant = vi.spyOn(meter, 'beginBgGrant').mockImplementation(issued => { ticket = issued; nativeGrant(); });
  const capture = chunks.captureWork;
  const slices: { bytes: number; deadline: number }[] = [];
  const captured = vi.spyOn(chunks, 'captureWork').mockImplementation(work => {
    slices.push({ bytes: Buffer.byteLength(work.text), deadline: ioBudget.currentSliceDeadline() - start });
    const result = capture(work);
    now = expireDuringCapture ? start + WINDOW : now + 1;
    if (ticket && meter.ioGrantSnapshot().live) { meter.endBgGrant(); nativeGrant(); }
    return result;
  });
  const exec = vi.spyOn(db, 'exec');
  const measured = sqlWork(db, () => {
    try {
      const result = materializeTerminalMemory(registry, claim, 'terminal');
      return { result, execs: exec.mock.calls.map(([sql]) => sql) };
    }
    finally { exec.mockRestore(); captured.mockRestore(); grant.mockRestore(); clock.mockRestore(); }
  });
  const job = db.prepare('SELECT id,status,cursor,coverage FROM memory_jobs WHERE source_id=?').get(sourceId)!;
  const publications = db.prepare('SELECT count(*) AS n FROM memory_checkpoint_publications WHERE job_id=?').get(String(job.id))!.n;
  const { statements, returned, changed, sqls } = measured.work;
  const { result, execs } = measured.result;
  const { scans } = fullScans(db, [...sqls.keys(), ...execs]);
  return {
    result, job, publications, textBytes: Buffer.byteLength(text), slices,
    cost: { statements, execs: execs.length, returned, changed },
    historyScans: scans.filter(scan => /SCAN (?:messages|memory_(?:sources|source_versions|jobs))\b/.test(scan)),
  };
}

it.each([128, SLICE, 2 * SLICE, 2 * SLICE + 1])('the %i-byte terminal attempt stays bounded as history grows', async bytes => {
  const small = await attempt(bytes, 10), large = await attempt(bytes, 1000);
  console.log(JSON.stringify({ bytes, small: small.cost, large: large.cost, slices: large.slices }));
  expect(large.cost).toEqual(small.cost);
  for (const { result, job, publications, textBytes, slices, historyScans } of [small, large]) {
    expect(historyScans).toEqual([]);
    if (bytes <= 2 * SLICE) {
      expect(result).toBe('complete');
      expect(job.status).toBe('complete');
      expect(publications).toBe(1);
      expect(slices).toEqual(bytes <= SLICE
        ? [{ bytes: textBytes, deadline: WINDOW }]
        : [{ bytes: SLICE, deadline: WINDOW }, { bytes: textBytes - SLICE, deadline: WINDOW }]);
      expect(JSON.parse(String(job.coverage))).toMatchObject({ throughByte: textBytes, totalBytes: textBytes });
    } else {
      expect(result).toBe('pending');
      expect(slices).toEqual([]);
      expect(publications).toBe(0);
      expect(job.status).not.toMatch(/^(complete|failed|cancelled)$/);
    }
  }
});

it('work at the shared 25 ms deadline is left pending without publishing coverage', async () => {
  const { result, job, publications, slices } = await attempt(2 * SLICE, 10, true);
  expect(result).toBe('pending');
  expect(job).toMatchObject({ cursor: 0, coverage: '[]' });
  expect(publications).toBe(0);
  expect(slices).toEqual([{ bytes: SLICE, deadline: WINDOW }]);
});
