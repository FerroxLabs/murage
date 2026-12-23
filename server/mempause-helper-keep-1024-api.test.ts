// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-s-memrows. Route owner: q1024-s-memrows for the pause branch of POST /api/memory/action configure in
// server/index.ts (the resume warm in the same branch = q1024-memspeed); controller and real helper owner: the memory worker lanes
// (worker-controller.ts); ruling owner: MAIN (DEEPDIVE-memory row 5: "Do not stop the helper on pause").
//
// W-HELPER-KEEP, through the shipped HTTP door on a started server with the real forked helper: the owner pauses memory and switches
// it back on. Before, the pause ended the helper process, so the first search after the resume waited for a new process, a new index
// open and a new model load. Now the same helper process is still there after the pause and after the resume, and no second one is
// started. The helper is found the way the operating system shows it: a live process under the server whose command line is the
// memory worker script.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { VerificationServer } from '../scripts/control-murage.ts';
import { launchMemoryVerificationServer } from './testing/memory-verification-fixture.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
function storedMode(): string {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try { db.exec('PRAGMA busy_timeout=10000'); return String((db.prepare('SELECT mode FROM memory_meta WHERE id=1').get() as { mode: string }).mode); } finally { db.close(); }
}
/** Live memory helper processes under the started server (any depth), by pid. A process that has ended has no command line. */
function helpers(): number[] {
  const parent = new Map<number, number>(), worker: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      parent.set(Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      if (readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').some(part => /memory[\\/]worker/.test(part))) worker.push(Number(name));
    } catch { /* the process ended while it was read */ }
  }
  const under = (pid: number) => { for (let at = pid, hops = 0; at > 1 && hops < 64; at = parent.get(at) ?? 0, hops++) if (at === fixture.info.pid) return true; return false; };
  return worker.filter(under).sort((a, b) => a - b);
}
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

beforeAll(async () => {
  const env = { ...process.env }; delete env.MURAGE_MEMORY_MODEL_DIR; delete env.MURAGE_MEMORY_BACKEND;
  fixture = await launchMemoryVerificationServer(env);
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it.skipIf(process.platform !== 'linux')('W-HELPER-KEEP pausing memory and switching it back on keeps the one helper process: it is not ended and no second one starts', async () => {
  // setup (true on every sha): memory is on and its helper is running (switching memory on starts it: q1024-memspeed W6)
  const on = await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' });
  expect(on.status, `setup: switching memory on works: ${JSON.stringify(on.body)}`).toBe(200);
  await expect.poll(() => helpers().length, { timeout: 60_000, interval: 100, message: 'setup: the helper process is running' }).toBe(1);
  await pause(1500);
  const before = helpers();
  expect(before.length, 'setup: one helper is still running just before the pause').toBe(1);
  // behaviour: the pause leaves that process alone
  const paused = await api('POST', '/api/memory/action', { action: 'configure', mode: 'paused' });
  expect(paused.status, `setup: pause works: ${JSON.stringify(paused.body)}`).toBe(200);
  expect(storedMode(), 'setup: memory is paused').toBe('paused');
  await pause(1500);
  expect(helpers(), 'the helper that ran before the pause is still running while memory is paused').toEqual(before);
  // behaviour: the resume finds it and starts no other
  const resumed = await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' });
  expect(resumed.status, `setup: resume works: ${JSON.stringify(resumed.body)}`).toBe(200);
  expect(storedMode(), 'setup: memory is active again').toBe('active');
  await pause(1500);
  expect(helpers(), 'after the resume the same helper is running and no second one was started').toEqual(before);
}, 150_000);

it.skipIf(process.platform !== 'linux')('W-HELPER-OFF control: switching memory off still ends the helper process', async () => {
  const on = await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' });
  expect(on.status, `setup: switching memory on works: ${JSON.stringify(on.body)}`).toBe(200);
  await expect.poll(() => helpers().length, { timeout: 30_000, interval: 100, message: 'setup: the helper process is running' }).toBe(1);
  const off = await api('POST', '/api/memory/action', { action: 'configure', mode: 'off' });
  expect(off.status, `setup: off works: ${JSON.stringify(off.body)}`).toBe(200);
  await expect.poll(() => helpers(), { timeout: 20_000, interval: 100, message: 'off ends the helper' }).toEqual([]);
}, 150_000);
