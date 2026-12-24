// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owner: q1025-memraw-cutover (this call site and its start); owner of the two riders and of the collector figures: lane H
// (session-proof-schema.ts sessionCollector / collectSessionChecksSlice, session-proof.ts seedSessionChecksSlice).
// The session riders rode the recall-view upkeep (recall-view.ts sessionRiders, started by startRecallViewMaintenance) until the 1.0.25
// recall-view deletion (MAIN-RULING n4:11371) removed that upkeep with no other caller, so orphaned session-check rows and 30-day-old
// checks were never reclaimed. This is the same rider logic on its own wake topic, started on every writable open (the onWakeInstall hook
// below; server/index.ts loads this module), until
// DESIGN-MEMRAW-1025 section 8 bucket e deletes session proofs whole.
import type { DatabaseSync } from "node:sqlite";
import { database, onDatabaseClose } from '../database.ts';
import { ioBudget } from '../io-budget.ts';
import * as sessionProofSchema from './session-proof-schema.ts';
import { collectSessionChecksSlice, onSessionCollectorTouch } from './session-proof-schema.ts';
import { seedSessionChecksSlice } from './session-proof.ts';
import { armDeadline, disarmDeadline, onWake, onWakeInstall, raise, WAKE_PRIORITY, wakeInstalled } from './wake.ts';

export const SESSION_UPKEEP_TOPIC='session-upkeep';
/** How soon the riders are looked at again while they have a named cause to (a slice that moved a figure, a time still due). */
const SESSION_UPKEEP_MS=50,SESSION_UPKEEP_HELD_MS=250;
interface SessionCollectorFigures { checksWrites: number; seedInputs: number; expiryDue: number; lap: { done: boolean; at: number }; gone?: { size: number }; commitMoved?: () => boolean; orphans?: { done: boolean; cycle?: unknown; at?: number }; foreignDueAt?: number; seed?: { holdUntil?: number }; recover?: { done: boolean }; guards?: boolean; degradedAt?: number }
const sessionCollectorOf=(sessionProofSchema as unknown as { sessionCollector: (db: DatabaseSync,now?: number)=>SessionCollectorFigures }).sessionCollector;
const sessionRider=(db: DatabaseSync): void => { collectSessionChecksSlice(db);seedSessionChecksSlice(); };
const sessionSeen=new WeakMap<DatabaseSync,string>();
/** Runs lane H's riders when they have cause; returns when they next need a look (a wall-clock time), or undefined for "when woken".
 *  (recall-view.ts sessionRiders at 55df47ee8c, unchanged.) */
function sessionRiders(db: DatabaseSync,now: number): number|undefined {
  // ASTRA+OPUS spec-cand-1021 b2343335b6 (F4): nothing raises the upkeep on another connection's commit, so while the orphan cache is done
  // and a check exists for a foreign delete to orphan, the collector's 30 s foreign look (foreignDueAt, one data_version read) is a time
  // the upkeep arms for. A store with no check (expiryDue Infinity) still arms nothing. Once a look clears the cache, the orphan cycle it
  // reopens is work too: due now while a cycle is open, else at its own pace (orphans.at), so the cycle reaches `done` again by itself.
  const foreignLook=(figures: SessionCollectorFigures)=>{
    const orphans=figures.orphans;
    if(!orphans || figures.foreignDueAt===undefined)return Infinity;
    if(!orphans.done)return orphans.cycle!==undefined?0:orphans.at??Infinity;
    return figures.expiryDue>0 && figures.expiryDue!==Infinity?figures.foreignDueAt:Infinity;
  };
  const due=(figures: SessionCollectorFigures)=>Math.min(figures.expiryDue>0?figures.expiryDue:Infinity,figures.lap.done?Infinity:figures.lap.at,foreignLook(figures));
  // CONTRACT-REQ A memv2-H (r2 amendment): the restart sweep takes one bounded slice a call while `recover.done` is false.
  const recovering=(figures: SessionCollectorFigures)=>figures.recover?.done===false;
  let figures=sessionCollectorOf(db,now);
  const key=`${figures.checksWrites}|${figures.seedInputs}`;
  if(sessionSeen.get(db)!==key || due(figures)<=now || recovering(figures) || (figures.gone?.size??0)>0 || figures.commitMoved?.()===true) {
    sessionRider(db);
    figures=sessionCollectorOf(db,now);
    // The riders take one bounded slice a call: figures that moved while they ran, or a time still due, mean another look.
    const after=`${figures.checksWrites}|${figures.seedInputs}`;
    sessionSeen.set(db,after);
    if(after!==key || due(figures)<=now || recovering(figures))return now+SESSION_UPKEEP_MS;
  }
  if((figures.gone?.size??0)>0)return now+SESSION_UPKEEP_MS;
  // A connection without lane H's guards restarts the sweep every 30 s (sessionCollector moves its figures when asked after degradedAt).
  const hold=figures.seed?.holdUntil??0,degraded=figures.guards===false && (figures.degradedAt??0)>now?figures.degradedAt!:Infinity;
  const next=Math.min(due(figures),hold>now?hold:Infinity,degraded);
  return next===Infinity?undefined:next;
}
const reported=new WeakSet<DatabaseSync>();
let startupHeld=false;
export function holdSessionUpkeepUntil(ready: Promise<void>): void {
  startupHeld=true;
  void ready.then(()=>{startupHeld=false;raise(SESSION_UPKEEP_TOPIC);});
}
function runSessionUpkeep(): void {
  if(startupHeld)return;
  let db: DatabaseSync|undefined,next=Infinity;
  try {
    db=database();
    // No bus on this connection (read-only, or its install failed): nothing here can write, and nothing would wake it. No deadline.
    if(!wakeInstalled(db))return;
    const now=Date.now();
    // Raised from inside a writer's statement: a transaction still open (one held across awaits) is not joined.
    if(db.isTransaction){armDeadline(SESSION_UPKEEP_TOPIC,now+SESSION_UPKEEP_HELD_MS);return;}
    next=sessionRiders(db,now)??Infinity;
  } catch(error) {
    const message=error instanceof Error?error.message:'';
    if(/database is not open|database has been closed/i.test(message))return;
    // fixed text only: never stored text, SQL, filenames or bindings
    if(db && !reported.has(db)){reported.add(db);console.warn('[memory] session upkeep failed; retrying');}
    next=Date.now()+SESSION_UPKEEP_MS;
  }
  if(next!==Infinity)armDeadline(SESSION_UPKEEP_TOPIC,next);
}
let unsubscribe: Array<()=>void>|undefined,closeHooked=false;
/** Subscribes the upkeep (once) and asks for one look now. No timer is created: after this only a raise or an armed deadline runs it. */
export function startSessionUpkeep(): void {
  if(!unsubscribe)unsubscribe=[
    onWake(SESSION_UPKEEP_TOPIC,runSessionUpkeep,{priority:WAKE_PRIORITY.background,name:'session-upkeep'}),
    ioBudget.onActiveMinute(()=>{raise(SESSION_UPKEEP_TOPIC);})];
  if(!closeHooked){closeHooked=true;onDatabaseClose(stopSessionUpkeep);}
  raise(SESSION_UPKEEP_TOPIC);
}
export function stopSessionUpkeep(): void {
  for(const off of unsubscribe??[])off();
  unsubscribe=undefined;
  disarmDeadline(SESSION_UPKEEP_TOPIC);
}
// Every writable open (first start, snapshot swap, restore, quarantine) starts it again: the close hook stopped it with the old handle.
onWakeInstall(()=>{startSessionUpkeep();});
// A check, a check's end or an orphan written on this connection moves a collector figure (its TEMP guards): that is work, so it wakes the
// upkeep even when it rests with nothing armed (Astra a7e4cf4542 High: otherwise the work waited for a reopen or the next active minute).
onSessionCollectorTouch(()=>{raise(SESSION_UPKEEP_TOPIC);});
