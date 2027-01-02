// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Consumer owner: recall-scope. 1.0.25 (q1025-del-recallview): every turn's memory access is issued from a computed scope set (ONEINDEX,
// oneindex.ts), so the per-thread recall view had no reader and its build, applier and reclaimer are deleted. What stays is the handle
// type and the checks every reader makes on a scope-set handle. A handle that is not a scope set is refused (fail closed). The
// memory_recall_view* schema objects stay, empty (recall-view-schema.ts; MEMORY_SCHEMA_VERSION 14).
import type { DatabaseSync } from "node:sqlite";
import type { HumanPrincipal } from '../human-principals.ts';
import { RecallPreparationPending } from './recall-recovery.ts';
import { recallScopesHave, scopeSetOf, type RecallScopeSet } from './oneindex.ts';
import type { MemoryAccess } from './policy.ts';

export interface RecallViewHandle { readonly viewId: string; readonly generation: string; readonly digest: string }
export interface RecallViewBinding { readonly botId: string; readonly threadId: string; readonly humanPrincipal: HumanPrincipal; readonly notOwnerAudience: boolean }

const counters = { membershipProbes: 0, candidateVisits: 0, textBytes: 0 };
export function recallViewCounters(): Readonly<typeof counters> { return {...counters}; }
export function noteViewCandidates(n: number): void { counters.candidateVisits += n; }
export function noteViewText(n: number): void { counters.textBytes += n; }

export function recallAuthorityEpoch(db: DatabaseSync): number {
  const row=db.prepare('SELECT epoch FROM memory_recall_epoch WHERE id=1').get();
  if (!row || !Number.isSafeInteger(row.epoch)) throw new RecallPreparationPending();
  return Number(row.epoch);
}
/** A scope-set handle is current while its authority epoch is the live one and the roster policy is granted. */
export function assertRecallView(db: DatabaseSync, view: RecallViewHandle, _binding?: RecallViewBinding): number {
  const held=scopeSetOf(view);
  if(!held || recallAuthorityEpoch(db)!==held.epoch || !db.prepare("SELECT 1 FROM memory_scope_bindings WHERE id='memory-roster-policy' AND state='granted'").get())throw new Error('MEMORY_CONTEXT_REVOKED');
  return held.epoch;
}
/** Only policy.ts calls this after validating the private issued capability. */
export function assertIssuedRecallView(_db: DatabaseSync, view: RecallViewHandle): void {
  if(!scopeSetOf(view))throw new RecallPreparationPending();
}
export function recallViewHasScope(db: DatabaseSync, view: RecallViewHandle, scope: string, lineage = false, personOnly = false): boolean {
  // a scope-set handle computed at a past authority epoch answers for no scope (fail closed): a grant, binding, team or room revoke with the
  // same roster object moves the epoch, and the stale set must not keep the lost scope
  const held=scopeSetOf(view);
  if(!held)return false;
  counters.membershipProbes++;
  if(held.epoch!==recallAuthorityEpoch(db))return false;
  if(personOnly)return recallScopesHave(held.set,scope,lineage,true);
  return held.set.scopes.includes(scope)||lineage&&held.set.lineage.includes(scope)||recallViewLateScope(view,scope);
}
const lateByView = new WeakMap<RecallViewHandle, (scope: string) => boolean>();
export function bindRecallViewLate(view: RecallViewHandle, allows: (scope: string) => boolean): void { lateByView.set(view,allows); }
export function recallViewLateScope(view: RecallViewHandle, scope: string): boolean { return lateByView.get(view)?.(scope)===true; }
/** H218 (q1026-scopememo): whether the access a lineage audience was issued from (policy.ts memoryAccess, lineageReaderAudience; the person
 *  reader of preparationLineageAudience by its roster seat) is still live, by its
 *  view handle: an issued handle is frozen (oneindex.ts scopeSetHandle) and freezeLineageReader keeps a frozen handle as it is, so every
 *  frozen copy of the audience carries the same handle. A plain roster save keeps the epoch, so the issued set alone keeps a thread the
 *  roster took from the bot; the access's own check reads the live roster (policy.ts assertMemoryAccess, rosterSeats). The binding answers
 *  the set the access holds NOW (undefined: none), and the asked scope must be in it: the roster seat alone still passes an active task
 *  that moved, since the bot's own threadId names it (Astra ff31bfe2bf). */
const lineageLive = new WeakMap<RecallViewHandle, () => RecallScopeSet | undefined>();
export function bindLineageView(view: RecallViewHandle, live: () => RecallScopeSet | undefined): void { lineageLive.set(view, live); }
export function lineageViewLive(view: RecallViewHandle, scope: string, lineage = false, personOnly = false): boolean {
  const live=lineageLive.get(view);
  if(!live)return true;
  const set=live();
  return !!set && recallScopesHave(set,scope,lineage,personOnly);
}
/** The handle an in-flight read is served from: the issued scope set while it is current, otherwise refused. */
export function readableRecallView(db: DatabaseSync, view: RecallViewHandle): RecallViewHandle {
  assertRecallView(db,view);return view;
}
export function recallViewRoom(access: MemoryAccess): boolean {
  return scopeSetOf(access.view)?.set.room ?? true;
}
/** Offline subset proof for a continuation hold issued to a previous reader handle. Never used to admit an old capability. */
export function recallViewContains(_db: DatabaseSync, current: RecallViewHandle, prior: RecallViewHandle): boolean {
  return current.digest===prior.digest;
}
