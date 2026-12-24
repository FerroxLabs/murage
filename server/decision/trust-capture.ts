// Owners: q1025-trustemit owns this emitter and its call sites (core.ts session answer + child close, index.ts readers,
// observer and bus lines). The capture tap, assembler and case runbook that read these lines: q1024-trustcapture and
// q1025-trustcases. The checker and release.yml trust step: MAIN. Design: _small/TRUST-DESIGN-1024.md rev3 section 3.
//
// P1: inert unless MURAGE_TRUST_CAPTURE_DIR is an absolute path to an existing directory that already holds a file named
// CAPTURE. Read once; when off, every export returns at its first line and nothing is written anywhere.
// Lines never carry message text, tool input, folder contents or keys.
import { appendFileSync, existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { FOLDER_TRUST_CHOSEN_PREFIX, FOLDER_TRUST_LATE_PREFIX, FOLDER_TRUST_PROCESS_NAME } from '../../shared/folder-trust.ts';
import type { DecisionObservation, TurnIdentity } from './types.ts';

export interface TrustReceipt { readonly actor: string; readonly level: string; readonly origin: string }
export interface TrustCaptureReaders {
  /** The generation of THIS answering turn only: undefined when the thread's current generation belongs to another turn. */
  readonly generation: (threadId: string, turnId: string) => string | undefined;
  readonly authority: (identity: TurnIdentity) => TrustReceipt | undefined;
}

const STOP_REASONS: ReadonlySet<string> = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled', 'failed']);
let state: { file: string } | null | undefined;
let readers: TrustCaptureReaders | undefined;

function on(): { file: string } | null {
  if (state !== undefined) return state;
  const dir = process.env.MURAGE_TRUST_CAPTURE_DIR;
  state = null;
  if (!dir) return state;
  let why = '';
  try {
    if (!isAbsolute(dir)) why = 'not an absolute path';
    else if (!statSync(dir).isDirectory()) why = 'not a directory';
    else if (!existsSync(join(dir, 'CAPTURE')) || !statSync(join(dir, 'CAPTURE')).isFile()) why = 'no CAPTURE marker';
  } catch { why = 'directory missing'; }
  if (why) { console.warn(`[trust-capture] off: ${why}`); return state; }
  state = { file: join(dir, `murage-${process.pid}-${Date.now()}.jsonl`) };
  return state;
}

function write(kind: string, fields: Record<string, unknown>): void {
  const s = on(); if (!s) return;
  // A write error never fails a turn: log once and stop writing; the incomplete packet is refused by the checker (P4).
  try { appendFileSync(s.file, JSON.stringify({ at: new Date().toISOString(), kind, ...fields }) + '\n', { mode: 0o600 }); }
  catch (error) { state = null; console.warn(`[trust-capture] write failed, capture stopped: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`); }
}

export function trustCaptureOn(): boolean { return on() !== null; }

/** index.ts: installed next to installDecisionHost; writes the `boot` line. */
export function installTrustCapture(r: TrustCaptureReaders, appVersion: string): void {
  if (!on()) return;
  readers = r;
  write('boot', { appVersion, serverPid: process.pid });
}

/** core.ts: the engine ANSWERED session/new or session/load (never at send). The receipt comes from readTurnAuthority,
 *  the same authority() the decisions use; when either reader has nothing the line is written without `authority`. */
export function trustCaptureProcess(f: { sessionId: string; enginePid?: number; instanceId: string; threadId: string; turnId: string; prewarm: boolean; reused: boolean; cwd: string; method: string;
  key: string; home: string | null; destination: string; providerRouted: boolean; managedDesk: boolean }): void {
  if (!on()) return;
  let generation: string | undefined, receipt: TrustReceipt | undefined;
  try { generation = readers?.generation(f.threadId, f.turnId); } catch { generation = undefined; }
  // Prewarm has no turn authority of its own (design B6): never borrow the earlier turn's receipt.
  if (generation && !f.prewarm) { try { receipt = readers?.authority({ threadId: f.threadId, generation }); } catch { receipt = undefined; } }
  write('process', { ...f, generation: generation ?? null,
    ...(receipt ? { authority: { source: 'decision-host', instanceId: f.instanceId, threadId: f.threadId, generation, turnId: f.turnId, actor: receipt.actor, origin: receipt.origin, level: receipt.level } } : {}) });
}

/** core.ts: the engine child closed. */
export function trustCaptureExit(sessionId: string | null, code: number | null, signal: string | null): void {
  if (!on()) return;
  write('exit', { sessionId, code, signal });
}

/** index.ts decision observer: `registered` and `decided` as they are (never inputHash); the assembler joins them by requestKey.
 *  The outcome is `decision`, never `kind`: the line kind stays 'decided' (MAIN-RULING :14850; read by captureRefusals). */
export function trustCaptureObservation(e: DecisionObservation): void {
  if (!on()) return;
  if (e.type === 'registered') write('registered', { requestKey: e.requestKey, threadId: e.threadId, actor: e.actor, level: e.level });
  else if (e.type === 'decided') write('decided', { requestKey: e.requestKey, decision: e.kind });
}

/** index.ts, E2: the owner's Stop, written only where its interrupt is CONFIRMED (close receipt); a HELD Stop writes nothing (JOINT RULING STOP-VS-REFUSAL). */
export function trustCaptureStop(threadId: string, turnId: string | null): void {
  if (!on()) return;
  write('stop', { threadId, turnId });
}

/** core.ts publishFolderTrustNotice, E2: one line per folder-trust chip. trusted is an allow-list of the success chips; every other
 *  chip (withheld, stored no, passed answer, the "stopped:" chip) is not trusted. The chip text is never written. */
const TRUSTED_NOTICES = [FOLDER_TRUST_LATE_PREFIX, FOLDER_TRUST_CHOSEN_PREFIX, FOLDER_TRUST_PROCESS_NAME];
export function trustCaptureNotice(threadId: string, turnId: string, name: string): void {
  if (!on()) return;
  write('notice', { threadId, turnId, trusted: TRUSTED_NOTICES.some(prefix => name.startsWith(prefix)) });
}

/** folder-trust.ts, E2: the saved folder answers loaded with `authorityReadable` false (the file parsed, its folders did not). */
export function trustCaptureAuthorityRead(path: string, error: 'folders-invalid' | 'record-invalid'): void {
  if (!on()) return;
  write('authority-read', { path, error });
}

/** core.ts, E2: the generation 2 seed projection this turn launched with: complete is the same predicate that lets the seed run. */
export function trustCaptureSeed(threadId: string, turnId: string, complete: boolean, rejectCount: number): void {
  if (!on()) return;
  write('seed', { threadId, turnId, complete, rejectCount });
}

/** index.ts execution bus: `request.opened` (the card the UI shows) and `turn.completed`. */
export function trustCaptureCard(threadId: string, turnId: string, requestId: string): void {
  if (!on()) return;
  write('card', { threadId, turnId, requestId });
}
export function trustCaptureTurnEnd(threadId: string, turnId: string, ok: boolean, stopReason: string | null): void {
  if (!on()) return;
  // stopReason is engine data: only the ACP enum is written, never free text.
  write('turn-end', { threadId, turnId, ok, stopReason: stopReason === null ? null : STOP_REASONS.has(stopReason) ? stopReason : 'other' });
}
