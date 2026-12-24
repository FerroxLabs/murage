// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-memspeed. Route owner: q1024-memspeed (server/index.ts POST /api/memory/action configure); controller and real
// helper owner: q1024-memspeed (worker-controller.ts warmForIntent, worker.ts "warm"); ruling owner: MAIN (MAIN-RULING memint-5 H4).
//
// W6, through the shipped HTTP door on a started server: the owner pauses memory, then switches it back on and asks at once. On Sean's
// indexed copy that first answer was keyword-first for 9 s, because the helper started (and loaded its model) only when the turn began.
// Switching memory on is the owner's intent: the server starts the real helper and has it load its model then, before any turn. The
// fixture mounts no model, so the helper's load fails and it says so ("model warm-up failed", forwarded to the server log); that line is
// the helper acting on the warm. No turn is sent here, so nothing else asks for it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { VerificationServer } from '../scripts/control-murage.ts';
import { launchMemoryVerificationServer } from './testing/memory-verification-fixture.ts';

/** worker-controller.ts MEMORY_BOOT_WARM_MS: the start's own boot warm runs this long after start(). */
const MEMORY_BOOT_WARM_MS = 5_000;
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
const log = () => readFileSync(fixture.info.logPath, 'utf8');
const warmAnswered = (from: number) => log().slice(from).split('\n').some(line => line.includes('[memory-worker] stderr') && line.includes('model warm-up failed'));

beforeAll(async () => {
  const env = { ...process.env }; delete env.MURAGE_MEMORY_MODEL_DIR; delete env.MURAGE_MEMORY_BACKEND;
  fixture = await launchMemoryVerificationServer(env);
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('W6 switching memory back on starts the real helper and has it load its model before any turn', async () => {
  // setup (true on every sha): the owner pauses memory and the paused start's boot warm has passed (it does nothing while paused)
  const paused = await api('POST', '/api/memory/action', { action: 'configure', mode: 'paused' });
  expect(paused.status, `setup: pause works: ${JSON.stringify(paused.body)}`).toBe(200);
  await new Promise(done => setTimeout(done, MEMORY_BOOT_WARM_MS + 1500));
  const from = log().length;
  const resumed = await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' });
  expect(resumed.status, `setup: resume works: ${JSON.stringify(resumed.body)}`).toBe(200);
  expect(storedMode(), 'setup: memory is active again').toBe('active');
  // behaviour: with no turn and no search, the helper is started and acts on the warm the resume owes
  await expect.poll(() => warmAnswered(from), { timeout: 30_000, interval: 100, message: 'the helper answered the resume warm' }).toBe(true);
}, 90_000);
