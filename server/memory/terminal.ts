// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-fix-f. Consumer owner: MAIN; native admission owner: scperf-p1.
import type { InternalCapabilities, InternalCapability } from '../internal-capabilities.ts';
import { database, isDatabaseBusy, transaction, withBusyBudget, writersHeldForIndexBuild } from '../database.ts';
import { ioBudget, isBgDeferred, withPreparedStatementReuse } from '../io-budget.ts';
import { beginBgGrant, endBgGrant, ioGrantSnapshot, ioMeterSqlDeadline, ioMeterWallTime } from '../io-meter.ts';
import { threadMemoryCaptures } from './capture.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { captureWork } from './chunks.ts';
import { refreshMemoryCheckpoint, writetimeSourceState } from './consolidate.ts';

const attempted = new WeakSet<InternalCapability>();
const pendingCheckpoint = new Error('MEMORY_CHECKPOINT_PENDING');

/** One synchronous opportunity on the matched live turn, without allocating a reader view. Every job the roll published (this one and the
 * thread's earlier owed jobs it covered) goes to `onCompleted` after the commit, as recent.ts and precompact-flush.ts do: the roll deletes
 * the thread's checkpoint markers, so a covered job the controller had not reached yet is never handed to it again (q1025-nightlyfix4 (D),
 * B34 Q13 on a slow runner: the owner statement's learning was lost). */
export function materializeTerminalMemory(registry: InternalCapabilities, claim: InternalCapability, messageId: string, onCompleted?: (jobId: string) => void): 'complete' | 'pending' {
  if (claim.kind !== 'memory' || !registry.isActive(claim)) throw new Error('MEMORY_UNAUTHORIZED');
  if (attempted.has(claim)) return 'pending';
  attempted.add(claim);
  if (!ioMeterSqlDeadline() || writersHeldForIndexBuild()) return 'pending';
  const db = database();
  if (db.isTransaction || ioGrantSnapshot().live) return 'pending';
  const deadline = Math.min(ioMeterWallTime() + 25, claim.expiresAt, ioBudget.currentSliceDeadline());
  if (ioMeterWallTime() >= deadline) return 'pending';
  const sqliteDeadline = db.prepare('SELECT murage_grant_deadline(?)');
  const refusedBefore = ioGrantSnapshot().refusedWrites;
  let published: string[] = [];
  sqliteDeadline.get(1);
  try {
    // The optional capture uses native expiry without reserving background bytes or waiting for admission.
    beginBgGrant({ bytes: Number.MAX_SAFE_INTEGER, expiresAt: deadline });
    const outcome = ioBudget.withSyncSource('memory-terminal', () => withPreparedStatementReuse(() => {
      const current = () => {
        if (!registry.isActive(claim)) throw new Error('MEMORY_UNAUTHORIZED');
        return ioMeterWallTime() < deadline && threadMemoryCaptures(db, claim.threadId);
      };
      if (!current()) return 'pending';
      const sourceId = `message:${claim.threadId}:${messageId}`;
      const job = db.prepare("SELECT j.id,s.revision,octet_length(v.payload) AS payload_bytes FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.stage_version='1' JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=? AND s.thread_id=? AND s.kind='text' AND s.state='active'").get(sourceId, claim.threadId);
      // SQLite's JSON function is one native instruction: bound its input before parsing it.
      if (!job || Number(job.payload_bytes) > 2 * 65536) return 'pending';
      const sourceCurrent = () => {
        const source = db.prepare('SELECT s.*,octet_length(v.payload) AS payload_bytes FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=?').get(sourceId);
        return source !== undefined && source.revision === job.revision && Number(source.payload_bytes) <= 2 * 65536 && writetimeSourceState(source) === 'shown';
      };
      // M20 (ASTRA :21513, MAIN-RULING :21526): a job already complete is rolled outside the claim transaction, read first: its roll takes the
      // write lock only when it has rows to change (consolidate.ts rollCheckpoint), so a settled retry takes none. It keeps the claim's zero
      // busy wait (a held lock is 'pending', never a wait at turn end), and a source withdrawn since the check above is 'pending' too.
      const settled = (): 'complete' | 'pending' | undefined => {
        const state = db.prepare('SELECT status,source_id,source_revision FROM memory_jobs WHERE id=?').get(job.id);
        if (state?.status !== 'complete') return undefined;
        if (state.source_id !== sourceId || state.source_revision !== job.revision || !current() || !sourceCurrent()) return 'pending';
        let checkpoint: ReturnType<typeof refreshMemoryCheckpoint>;
        try { checkpoint = withBusyBudget(0, 'terminal-capture', () => refreshMemoryCheckpoint(String(job.id), { maxPayloadBytes: 2 * 65536 })); }
        catch (error) { if (['MEMORY_SOURCE_UNAVAILABLE', 'MEMORY_COMPLETED_SOURCE_REQUIRED'].includes((error as Error | null)?.message ?? '')) return 'pending'; throw error; }
        if (checkpoint.status === 'deferred') return 'pending';
        published = [String(job.id), ...checkpoint.covered ?? []];
        return 'complete';
      };
      const ready = settled();
      if (ready) return ready;
      const claimed = transaction(() => {
        for (let slice = 0; slice < 2 && current(); slice++) {
          if (!sourceCurrent()) return 'pending';
          const work = claimMemoryJob(claim.generation, Date.now(), undefined, { jobId: String(job.id), busyMs: 0 });
          // completed elsewhere since the read above: rolled the same way, after the claim commits
          if (!work) return 'settled';
          if (work.sourceId !== sourceId || work.revision !== job.revision) throw new Error('STALE_MEMORY_SOURCE');
          if (!current()) return 'pending';
          const result = captureWork(work);
          if (!current() || !sourceCurrent()) return 'pending';
          publishMemoryWork(work, claim.generation, result, Date.now(), { busyMs: 0 });
          if (result.status === 'complete') {
            if (!current()) throw pendingCheckpoint;
            const checkpoint = refreshMemoryCheckpoint(work.id, { maxPayloadBytes: 2 * 65536 });
            if (checkpoint.status === 'deferred') throw pendingCheckpoint;
            published = [work.id, ...checkpoint.covered ?? []];
            // the work is done: its COMMIT is not the claim's work, and a deadline that ran out in it would throw all of it away (X13)
            if (current()) endBgGrant();
            return 'complete';
          }
        }
        return 'pending';
      }, { op: 'terminal-capture', busyMs: 0 });
      return claimed === 'settled' ? settled() ?? 'pending' : claimed;
    }), deadline);
    if (outcome === 'complete' && onCompleted) for (const jobId of published) setImmediate(() => onCompleted(jobId));
    return outcome;
  } catch (error) {
    const code = (error as { errcode?: number } | null)?.errcode;
    if (error === pendingCheckpoint || isDatabaseBusy(error) || isBgDeferred(error) || code === 9 ||
        (code !== undefined && (code & 255) === 10 && ioGrantSnapshot().refusedWrites > refusedBefore)) return 'pending';
    throw error;
  } finally {
    if (ioGrantSnapshot().live) endBgGrant();
    sqliteDeadline.get(0);
  }
}
