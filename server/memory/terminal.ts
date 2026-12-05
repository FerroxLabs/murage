// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-fix-f. Consumer owner: MAIN; native admission owner: scperf-p1.
import type { InternalCapabilities, InternalCapability } from '../internal-capabilities.ts';
import { database, isDatabaseBusy, transaction, writersHeldForIndexBuild } from '../database.ts';
import { ioBudget, isBgDeferred, withPreparedStatementReuse } from '../io-budget.ts';
import { ioGrantSnapshot, ioMeterSqlDeadline, ioMeterWallTime } from '../io-meter.ts';
import { threadMemoryCaptures } from './capture.ts';
import { claimMemoryJob, publishMemoryWork } from './jobs.ts';
import { captureWork } from './chunks.ts';
import { checkpointLanded, refreshMemoryCheckpoint, writetimeSourceState } from './consolidate.ts';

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
  console.error("[b34diag] "+`term msg=${messageId} meter=${Boolean(ioMeterSqlDeadline())} tx=${database().isTransaction} live=${ioGrantSnapshot().live} held=${writersHeldForIndexBuild()} def=${ioBudget.deferredForMs('memory-worker', { requested: true })}`);
  if (!ioMeterSqlDeadline() || database().isTransaction || ioGrantSnapshot().live) return 'pending';
  const deadline = Math.min(ioMeterWallTime() + 25, claim.expiresAt, ioBudget.currentSliceDeadline());
  const current = () => {
    if (!registry.isActive(claim)) throw new Error('MEMORY_UNAUTHORIZED');
    return ioMeterWallTime() < deadline && threadMemoryCaptures(database(), claim.threadId);
  };
  if (writersHeldForIndexBuild() || ioBudget.deferredForMs('memory-worker', { requested: true }) > 0 || !current()) return 'pending';
  const sourceId = `message:${claim.threadId}:${messageId}`;
  const job = database().prepare("SELECT j.id,s.revision,octet_length(v.payload) AS payload_bytes FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.stage_version='1' JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=? AND s.thread_id=? AND s.kind='text' AND s.state='active'").get(sourceId, claim.threadId);
  // SQLite's JSON function is one native instruction: bound its input before parsing it.
  if (!job || Number(job.payload_bytes) > 2 * 65536) return 'pending';
  const sourceCurrent = () => {
    const source = database().prepare('SELECT s.*,octet_length(v.payload) AS payload_bytes FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=?').get(sourceId);
    return source !== undefined && source.revision === job.revision && Number(source.payload_bytes) <= 2 * 65536 && writetimeSourceState(source) === 'shown';
  };
  let published: string[] = [];
  try {
    const outcome = ioBudget.withSyncSource('memory-terminal', () => withPreparedStatementReuse(() => transaction(() => {
      for (let slice = 0; slice < 2 && current(); slice++) {
        if (!sourceCurrent()) return 'pending';
        const work = claimMemoryJob(claim.generation, Date.now(), undefined, { jobId: String(job.id), busyMs: 0 });
        if (!work) {
          const state = database().prepare('SELECT status,source_id,source_revision FROM memory_jobs WHERE id=?').get(job.id);
          if (state?.status !== 'complete' || state.source_id !== sourceId || state.source_revision !== job.revision || !current() || !sourceCurrent()) return 'pending';
          const checkpoint = refreshMemoryCheckpoint(String(job.id), { maxPayloadBytes: 2 * 65536 });
          if (checkpoint.status === 'deferred') return 'pending';
          published = [String(job.id), ...checkpoint.covered ?? []];
          return 'complete';
        }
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
          return 'complete';
        }
      }
      return 'pending';
    }, { op: 'terminal-capture', busyMs: 0 })), deadline);
    console.error("[b34diag] "+`term-out msg=${messageId} out=${outcome} pub=${published.join(',')} left=${deadline-ioMeterWallTime()}`);
    if (outcome === 'complete' && onCompleted) for (const jobId of published) setImmediate(() => onCompleted(jobId));
    return outcome;
  } catch (error) {
    console.error("[b34diag] "+`term-err msg=${messageId} err=${String((error as Error)?.message??error).slice(0,60)}`);
    // q1025-b34fix: the grant counted a refused write after this roll's commit landed (io-budget.ts finishGrant): the jobs are published and
    // their debt is gone, so they are handed on exactly as a clean commit hands them (consolidate.ts refreshMemoryCheckpoint, same case).
    if (isBgDeferred(error) && published.length && !database().isTransaction && checkpointLanded(published)) {
      if (onCompleted) for (const jobId of published) setImmediate(() => onCompleted(jobId));
      return 'complete';
    }
    if (error === pendingCheckpoint || isDatabaseBusy(error) || isBgDeferred(error) || (error as { errcode?: number } | null | undefined)?.errcode === 9) return 'pending';
    throw error;
  }
}
