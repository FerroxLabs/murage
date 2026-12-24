// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: final-reply busy handling = q1025-releasebusy (index.ts handleRequest outer catch); release writer = release-transaction.ts.
//
// 1.0.25 q1025-releasebusy (MAIN-RULING :14481 on ASTRA :14470, repro q1025-relprep-r29 logs/tip3.log:22), on a booted server: a consuming
// (internal) request whose route fails with the Stop's 503 durable_stop_failed answers through handleRequest's outer catch. That answer's
// release opens the writer (release-transaction.ts BEGIN IMMEDIATE at the serving thread's 50 ms). Another writer holds the lock.
// Base 7ef7ad8279: the SQLITE_BUSY left the catch, the listener's promise rejected and the server exited (unhandledRejection), so the
// request got no answer. Fixed: the answer waits the lock out in the owner write line and is then given unchanged (RB1); a lock held past
// the owner budget gets the fixed busy control instead (RB2); a binding revoked while the answer waits gets the writer's own terminal
// denial (RB3). Either way the server keeps serving, during the wait too (the wait is off the event loop).
// Only the request's binding and the route failure are injected; the outer catch, the consuming writer, the release transaction, the
// HTTP callback and the SQLite lock (a second connection) are the production ones.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { launchVerificationServer } from '../scripts/control-murage.ts';

const ROUTE = '/api/internal/fixture-release-busy';
async function boot() {
  const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  return launchVerificationServer(process.env, undefined, {
    instrumentationSource: `
      const { registerHooks } = await import('node:module');
      const { existsSync, writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const { WritetimeFixture, MEMBER } = await import(${moduleUrl('./memory/testing/writetime-fixture.ts')});
      const { openTurnLineage } = await import(${moduleUrl('./memory/lineage-write.ts')});
      const { prepareRetainedFence } = await import(${moduleUrl('./memory/send-fence.ts')});
      const { bindConsumingTurn } = await import(${moduleUrl('./consuming-turn-response.ts')});
      const f = new WritetimeFixture();
      const turn = openTurnLineage(f.db, { threadId: 'fixture-thread', turnId: 'fixture-turn' });
      prepareRetainedFence(turn, MEMBER, () => {}, f.db);
      // a live binding until the test drops the 'revoked' file (RB3): before that nothing is refused, so the only thing between the answer
      // and the client is the writer lock
      const revoked = join(process.env.MURAGE_DATA_DIR, 'revoked');
      globalThis[Symbol.for('fixture.release-busy')] = bindConsumingTurn({
        identity: { botId: 'fixture-bot', threadId: turn.threadId, dispatchGeneration: turn.turnId,
          lineageTurnIds: [turn.turnId], adapterLeaseId: turn.turnId },
        turn, db: f.db, isCurrent: () => !existsSync(revoked),
        onLedgerRefused: verdict => writeFileSync(join(process.env.MURAGE_DATA_DIR, 'refused.json'), JSON.stringify(verdict)),
      });
      writeFileSync(join(process.env.MURAGE_DATA_DIR, 'release-db.txt'), String(f.db.prepare('PRAGMA database_list').get().file));
      registerHooks({ load(url, context, next) {
        const result = next(url, context);
        if (url !== ${moduleUrl('./index.ts')}) return result;
        let source = String(result.source);
        const admission = 'const requestBinding = requestClaim ?';
        const route = 'await gateWriteRequest(method, path);\\n    // loopback-host';
        if (!source.includes(admission) || !source.includes(route)) throw new Error('release busy seam missing');
        source = source.replace(admission, "const requestBinding = path === '${ROUTE}' ? globalThis[Symbol.for('fixture.release-busy')] : requestClaim ?");
        // the Stop's own failure (index.ts revokeInternalGeneration: durable_stop_failed, 503), thrown inside the route's try
        source = source.replace(route, route.replace('\\n', " if (path === '${ROUTE}') throw Object.assign(new Error('durable_stop_failed'), { status: 503, code: 'durable_stop_failed' });\\n"));
        return { ...result, source };
      }});
    `,
  });
}
/** Another writer (a second connection) holds the release database's write lock until the returned release(). */
function holdLock(path: string) {
  const holder = new DatabaseSync(path);
  holder.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  let open = true;
  return () => { if (open) { open = false; holder.exec('ROLLBACK'); holder.close(); } };
}
/** The request's answer, or what the client saw instead (the server gone mid-request, or no answer at all). */
async function ask(url: string) {
  try {
    const response = await fetch(url + ROUTE, { method: 'POST', signal: AbortSignal.timeout(20_000) });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text stays text */ }
    return { status: response.status, body };
  } catch (error) { return { status: 'no answer', body: String((error as { cause?: unknown })?.cause ?? error) }; }
}

// RB1: the lock is let go well inside the owner budget (OWNER_BUSY_MS 5 s): the answer waited, then went out unchanged.
// RB2: the lock outlasts the owner budget: the fixed busy control (no writer), retryable.
// RB3: the binding is revoked while the answer waits (lock held 2 s, revoked at 600 ms): the next try is refused before any write and the
// writer's terminal denial (409, the fixed refusal line, no writer) is the answer; the revocation reaches the ledger (refused.json).
const REFUSED = { status: 409, body: 'I stopped this turn because some of its context is no longer available.' };
it.each([
  ['RB1', 600, 0, { status: 503, body: { error: 'durable_stop_failed' } }, false],
  ['RB2', 7_000, 0, { status: 503, body: { error: 'Busy for a moment, try again', code: 'DATABASE_BUSY', retryable: true, retryAfterSeconds: 1 } }, false],
  ['RB3', 2_000, 600, REFUSED, true],
] as const)('%s a final reply whose release meets another writer\'s lock is answered and the server keeps serving (held %i ms)', async (_row, heldMs, revokeAtMs, expected, refused) => {
  const fixture = await boot();
  try {
    const dataDir = 'file://' + fixture.info.dataDir + '/';
    const release = holdLock(readFileSync(new URL('release-db.txt', dataDir), 'utf8'));
    let answer: Promise<{ status: number | string; body: unknown }>;
    let healthDuringHold: number | string;
    try {
      answer = ask(fixture.info.url);
      await new Promise(resolve => setTimeout(resolve, 300));
      healthDuringHold = await fetch(fixture.info.url + '/api/health', { signal: AbortSignal.timeout(5_000) }).then(r => r.status, () => 'gone');
      if (revokeAtMs) { await new Promise(resolve => setTimeout(resolve, revokeAtMs - 300)); writeFileSync(new URL('revoked', dataDir), ''); }
      await new Promise(resolve => setTimeout(resolve, heldMs - Math.max(300, revokeAtMs)));
    } finally { release(); }
    const answered = await answer;
    const health = await fetch(fixture.info.url + '/api/health', { signal: AbortSignal.timeout(5_000) }).then(r => r.status, () => 'gone');
    const ledgerRefused = existsSync(new URL('refused.json', dataDir));
    expect({ answered, healthDuringHold, health, ledgerRefused }).toEqual({ answered: expected, healthDuringHold: 200, health: 200, ledgerRefused: refused });
  } finally { await fixture.close(); }
}, 60_000);
