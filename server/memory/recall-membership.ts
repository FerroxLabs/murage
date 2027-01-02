// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: store-patchbot (revisioned roster). Consumer owner: recall-scope (cooperative exact membership).
import type { DatabaseSync } from "node:sqlite";
import { isGroupPrincipal, isWorkspaceOwner, WORKSPACE_OWNER } from '../human-principals.ts';
import { type MemoryRoster } from './policy.ts';
import { scopeRow } from './scope-id.ts';
import { ConstructionBudget, constructionSort } from './recall-construction.ts';
import { recallPartitionSteps } from './recall-partitions.ts';
import { optionalIndexReady } from './optional-index.ts';
import { SCOPE_OWNER_INDEX } from './schema.ts';
import { threadExcluded } from './deny.ts';
import type { ensureScope } from './policy.ts';
import type { RecallViewBinding } from './recall-view.ts';
import type { RecallBearingRoster } from './recall-bearing.ts';

type Row = Record<string, unknown>;
/** Raw rows are paged BEFORE residual classification; no complete binding/scope result is read at once. Without memory_scopes_owner
 * (built after listen, schema.ts ensureScopeOwnerIndex) a linked person's scopes are still read this way: by kind and owner they would
 * be a scan per thread. */
function* scopeRows(db: DatabaseSync): Generator<Row> {
  let after=0;
  for(;;) {
    const page=db.prepare('SELECT rowid AS position,id,kind,owner_key FROM memory_scopes WHERE rowid>? ORDER BY rowid LIMIT 64').all(after);
    if(!page.length)return;
    for(const row of page){after=Number(row.position);yield row;}
  }
}
const BINDING_FIELDS="id,scope_id,subject_type,subject_id,state,CASE WHEN subject_type='human-thread' THEN json_extract(intent,'$.personId') END AS person";
/** Each named thread's human-thread rows in rowid order (the last binding wins), and the grants to one subject. */
function* namedBindings(db: DatabaseSync, threads: readonly string[], grantee: [string,string]): Generator<Row> {
  const human=db.prepare(`SELECT rowid AS position,${BINDING_FIELDS} FROM memory_scope_bindings INDEXED BY memory_bindings_subject WHERE subject_type='human-thread' AND subject_id=? ORDER BY rowid`);
  for(const thread of new Set(threads))for(const row of human.all(thread))yield row;
  const subject=`SELECT rowid AS position,${BINDING_FIELDS} FROM memory_scope_bindings INDEXED BY memory_bindings_subject WHERE subject_type=? AND subject_id=?`;
  if(grantee[0]!=='person') {
    yield* db.prepare(`${subject} AND state='granted' ORDER BY rowid`).all(...grantee);
    return;
  }
  // Take the page before filtering state, so revoked grants cannot hide an unbounded index walk.
  const first=db.prepare(`${subject} ORDER BY rowid LIMIT 64`);
  const next=db.prepare(`${subject} AND rowid>? ORDER BY rowid LIMIT 64`);
  for(let rows=first.all(...grantee);rows.length;rows=next.all(...grantee,Number(rows[rows.length-1].position))) {
    yield* rows;
    if(rows.length<64)return;
  }
}
/** Page the index before classifying the person. Finish a split subject by rowid before seeking later subjects. */
function* humanThreadRows(db: DatabaseSync): Generator<Row> {
  const human="SELECT subject_id,rowid AS position,json_extract(intent,'$.personId') AS person FROM memory_scope_bindings INDEXED BY memory_bindings_subject WHERE subject_type='human-thread'";
  const first=db.prepare(`${human} AND subject_id>=? ORDER BY subject_id,rowid LIMIT 64`);
  const next=db.prepare(`${human} AND subject_id>? ORDER BY subject_id,rowid LIMIT 64`);
  const same=db.prepare(`${human} AND subject_id=? AND rowid>? ORDER BY rowid LIMIT 64`);
  let subject='';
  for(let rows=first.all(subject);rows.length;rows=next.all(subject)) {
    yield* rows;
    if(rows.length<64)return;
    subject=String(rows[rows.length-1].subject_id);
    let position=Number(rows[rows.length-1].position);
    for(;;) {
      const tail=same.all(subject,position);
      yield* tail;
      if(tail.length<64)break;
      position=Number(tail[tail.length-1].position);
    }
  }
}
export interface ConstructedMembership {scopes:string[];lineage:string[];personScopes:Set<string>;room:boolean;threadRecall?:boolean;late?(scope:string):boolean}

export function indexedRecallRoster(roster: MemoryRoster): roster is MemoryRoster & RecallBearingRoster & Required<Pick<MemoryRoster,
  'taskByThread' | 'deskTaskByThread' | 'groupByThread' | 'groupsHoldingThread' | 'threadHolder'>> {
  return !!(roster.taskByThread && roster.deskTaskByThread && roster.groupByThread && roster.groupsHoldingThread && roster.threadHolder
    && roster.setRecallBearing && roster.noteRecallBearing && roster.recallBearingForBot && roster.recallBearingForRoom);
}
/** The legacy oracle's complete rules, including partition-added scopes and the separate S(P) lineage union.
 * Every roster item, authority row, membership lookup, sort move and output copy is a resumable step. */
export function* recallMembershipSteps(db: DatabaseSync,binding: RecallViewBinding,roster: MemoryRoster,budget = new ConstructionBudget(),ensure?: typeof ensureScope,nominated=false): Generator<void,ConstructedMembership> {
  const {botId,threadId,humanPrincipal:principal,notOwnerAudience}=binding;
  const owner=isWorkspaceOwner(principal)&&!notOwnerAudience;
  let bot:MemoryRoster['bots'][number]|undefined,group:MemoryRoster['groups'][number]|undefined;
  let owns=false,deskId:string|undefined,deskSeen=false;
  const foreign=new Set<string>(),ownThreads=new Set<string>(),roomThreads=new Map<MemoryRoster['groups'][number],Set<string>>(),roomMembers=new Map<MemoryRoster['groups'][number],boolean>();
  const foreignThread=(thread:string)=>{
    if(!roster.threadHolder)return foreign.has(thread);
    const holder=roster.threadHolder(thread);
    return holder!==null&&(holder.kind!=='bot'||holder.id!==botId);
  };
  const indexed=nominated && indexedRecallRoster(roster) ? roster : undefined;
  const scopeHigh=indexed ? Number(db.prepare('SELECT max(rowid) AS high FROM memory_scopes').get()!.high) : 0;
  const indexedRoom=roster.threadHolder && roster.groupByThread?.(threadId);
  if(indexed) {
    group=indexed.groupByThread(threadId);
    bot=indexed.bots.find(candidate=>candidate.id===botId);
    owns=!!bot&&(bot.threadId===threadId||!!indexed.taskByThread(botId,threadId));
    if(!group && owns) for(const candidate of indexed.bots) {
      const desk=indexed.deskTaskByThread(candidate.id,threadId)?.channelProjectDesk;
      if(desk){deskId=desk.groupId;break;}
      yield;
    }
    if(bot) {
      for(const room of group?[group]:indexed.groups) {
        roomMembers.set(room,room.memberIds.includes(botId));
        yield;
      }
    }
  } else if(indexedRoom && roster.threadIdsForBot && roster.roomThreadIds) {
    group=indexedRoom;
    bot=roster.bots.find(candidate=>candidate.id===botId);
    roomMembers.set(group,group.memberIds.includes(botId));
    if(bot && roomMembers.get(group)) {
      for(const thread of roster.threadIdsForBot(botId)) {budget.add(thread);ownThreads.add(thread);yield;}
      const threads=new Set<string>();
      for(const thread of roster.roomThreadIds(threadId)) {budget.add(thread);threads.add(thread);yield;}
      roomThreads.set(group,threads);
    }
  } else {
    for(const candidate of roster.bots) {
      budget.add(candidate.id,candidate.threadId);
      const selected=candidate.id===botId && !bot;
      if(selected){bot=candidate;ownThreads.add(candidate.threadId);owns=candidate.threadId===threadId;}
      if(candidate.id!==botId)foreign.add(candidate.threadId);yield;
      if(roster.threadHolder && candidate.id!==botId)continue;
      for(const task of candidate.tasks??[]) {
        budget.add(task.threadId);
        if(selected){ownThreads.add(task.threadId);if(task.threadId===threadId)owns=true;}
        if(candidate.id!==botId)foreign.add(task.threadId);
        if(!deskSeen && task.threadId===threadId && task.channelProjectDesk){deskSeen=true;deskId=task.channelProjectDesk.groupId;}
        yield;
      }
    }
    for(const room of roster.groups) {
      budget.add(room.id,room.threadId);
      const threads=new Set<string>([room.threadId]);foreign.add(room.threadId);
      if(!group && room.threadId===threadId)group=room;yield;
      for(const task of room.tasks??[]){budget.add(task.threadId);threads.add(task.threadId);foreign.add(task.threadId);if(!group&&task.threadId===threadId)group=room;yield;}
      roomThreads.set(room,threads);let member=false;
      for(const id of room.memberIds){budget.add(id);if(id===botId)member=true;yield;}
      roomMembers.set(room,member);
    }
  }
  const empty:ConstructedMembership={scopes:[],lineage:[],personScopes:new Set(),room:false};
  if(!bot || group&&!roomMembers.get(group) || !group&&(!owns||foreignThread(threadId)))return empty;
  let desk:MemoryRoster['groups'][number]|undefined;
  if(!group&&deskId)for(const room of roster.groups){if(!desk&&room.id===deskId&&!room.dm&&room.channelProject&&roomMembers.get(room))desk=room;yield;}
  const result:ConstructedMembership={scopes:[],lineage:[],personScopes:new Set(),room:!!group||!!desk};
  const personThreads=new Set<string>();
  const scopes=new Set<string>(),persons=new Map<string,string|null>(),grants:Array<{scope:string;type:string;id:string}>=[];
  function* add(kind:string,key:string): Generator<void> {const row=scopeRow(db,kind,key);if(row)scopes.add(String(row.id));yield;}
  yield* add('conversation',threadId);
  if(isGroupPrincipal(principal)){for(const scope of scopes){result.scopes.push(scope);yield;}return result;}
  const hidden=new Set<MemoryRoster['groups'][number]>();
  if(indexed) {
    if(group?owner:!(notOwnerAudience&&isWorkspaceOwner(principal))) {
      ownThreads.add(bot.threadId);
      if(owns)ownThreads.add(threadId);
      for(const candidate of indexed.recallBearingForBot(botId)?.threads??[]) {budget.add(candidate);ownThreads.add(candidate);yield;}
    }
    if(owner&&!group&&!desk) {
      const latest=new Map<string,unknown>();
      for(const row of humanThreadRows(db)) {latest.set(String(row.subject_id),row.person);yield;}
      for(const [thread,person] of latest) {
        if(person!==undefined&&person!==null&&String(person)!==WORKSPACE_OWNER) {
          for(const room of indexed.groupsHoldingThread(thread))hidden.add(room);
        }
        yield;
      }
    }
    if(owner)for(const room of group?[group]:desk?[desk]:indexed.groups) {
      if(roomMembers.get(room)&&(!room.dm||room===group)&&!hidden.has(room)) {
        const threads=new Set([room.threadId]);
        for(const candidate of indexed.recallBearingForRoom(room.id)?.threads??[]) {budget.add(candidate);threads.add(candidate);yield;}
        roomThreads.set(room,threads);
      }
      yield;
    }
  }
  // 1020 CTXSTOP-ROSTER B: only the bindings of the threads this view can name (its own, the rooms') and the grants to its own bot or
  // room (the workspace owner) or to its person (anyone else) are read, by memory_bindings_subject. A full page walk of every binding per
  // view (system, pip and checkpoint rows included) made a rebuild of 1167 views after one roster change read 158k-285k pages a minute and
  // held the admission ledger lock past its deadline. S(P) needs the human-thread range too, in cooperative raw pages.
  const named=[threadId,...ownThreads,...[...roomThreads.values()].flatMap(threads=>[...threads])];
  const bindings=namedBindings(db,named,isWorkspaceOwner(principal)?group?['room',group.id]:['bot',botId]:['person',principal.personId]);
  if(!isWorkspaceOwner(principal))for(const row of humanThreadRows(db)) {
    const thread=String(row.subject_id);
    if(row.person===principal.personId&&!personThreads.has(thread)){budget.add(thread);personThreads.add(thread);}
    yield;
  }
  for(const row of bindings) {
    if(row.subject_type==='person'&&row.state!=='granted'){yield;continue;}
    budget.add(String(row.id),String(row.scope_id),String(row.subject_id));
    if(row.subject_type==='human-thread') {
      const person=row.person;
      if(person===principal.personId)personThreads.add(String(row.subject_id));
      persons.set(String(row.subject_id),person===null||person===undefined?null:String(person));
    }
    if(row.state==='granted' && ['bot','room','person'].includes(String(row.subject_type)))grants.push({scope:String(row.scope_id),type:String(row.subject_type),id:String(row.subject_id)});
    yield;
  }
  const excluded=(thread:string)=>threadExcluded(db,thread);
  const sameAudience=(thread:string)=>(persons.has(thread)?persons.get(thread):WORKSPACE_OWNER)===principal.personId;
  let ownReached=false;
  const roomsReached=new Map<string,boolean>();
  function* own():Generator<void> {ownReached=true;for(const thread of ownThreads){if(!foreignThread(thread)&&!excluded(thread)&&sameAudience(thread))yield* add('conversation',thread);yield;}}
  function* reach(room:MemoryRoster['groups'][number],same=false):Generator<void> {
    roomsReached.set(room.id,same);
    yield* add('room',room.id);
    for(const thread of roomThreads.get(room)??[]) {
      const person=persons.get(thread);
      if(!excluded(thread) && (same?thread!==threadId&&sameAudience(thread):person===undefined||person===null||person===WORKSPACE_OWNER))yield* add('conversation',thread);
      yield;
    }
  }
  if(group) {
    yield* add('room',group.id);
    if(owner){yield* reach(group,true);yield* add('bot',botId);yield* add('team',bot.section?.trim()||'');yield* own();}
  } else {
    if(owner){yield* add('bot',botId);yield* add('team',bot.section?.trim()||'');}
    if(owner&&desk)yield* reach(desk);
    if(owner&&!desk)for(const room of roster.groups) {
      let personThread=false;
      if(indexed)personThread=hidden.has(room);
      else for(const thread of roomThreads.get(room)??[]) {const p=persons.get(thread);if(p!==undefined&&p!==null&&p!==WORKSPACE_OWNER)personThread=true;yield;}
      if(!room.dm&&roomMembers.get(room)&&!personThread)yield* reach(room);yield;
    }
    if(!(notOwnerAudience&&isWorkspaceOwner(principal))){yield* add('preferences','person:'+principal.personId);yield* own();}
  }
  if(!(notOwnerAudience&&isWorkspaceOwner(principal))) {
    const type=isWorkspaceOwner(principal)?group?'room':'bot':'person',id=isWorkspaceOwner(principal)?group?.id??botId:principal.personId;
    for(const grant of grants) {
      if(grant.type===type&&grant.id===id) {
        const kind=db.prepare('SELECT kind FROM memory_scopes WHERE id=?').get(grant.scope)?.kind;
        if(kind!==undefined && (type!=='person'||['room','project','team','workspace'].includes(String(kind))))scopes.add(grant.scope);
      }
      yield;
    }
  }
  const filtered=new Set<string>();
  const partition=yield* recallPartitionSteps(db,botId,threadId,owner,principal.personId,budget,ensure,indexed!==undefined);
  for(const scope of partition.base){filtered.add(scope);yield;}
  for(const scope of scopes){if(partition.allows(scope))filtered.add(scope);yield;}
  if(indexed)result.late=(scope:string)=>{
    const row=db.prepare("SELECT owner_key FROM memory_scopes WHERE id=? AND kind='conversation' AND rowid<=?").get(scope,scopeHigh);
    if(!row)return false;
    const thread=String(row.owner_key), holder=indexed.threadHolder(thread);
    const ownThread=ownReached&&holder?.kind==='bot'&&holder.id===botId;
    let roomThread=false,sameRoom=false;
    for(const room of indexed.groupsHoldingThread(thread)) {
      const same=roomsReached.get(room.id);
      if(same===false)roomThread=true;
      if(same===true&&thread!==threadId)sameRoom=true;
    }
    if(!(ownThread||roomThread||sameRoom)||!partition.allowsConversation(thread)||excluded(thread))return false;
    const bound=db.prepare("SELECT json_extract(intent,'$.personId') AS person FROM memory_scope_bindings WHERE subject_type='human-thread' AND subject_id=? ORDER BY rowid DESC LIMIT 1").get(thread);
    const person=bound?.person==null?null:String(bound.person);
    return ((ownThread||sameRoom)&&(bound?person:WORKSPACE_OWNER)===principal.personId
      || roomThread&&(person===null||person===WORKSPACE_OWNER)) && scopeRow(db,'conversation',thread)?.id===scope;
  };
  if(!indexed && owner && !group && owns && !foreignThread(threadId)) {
    result.threadRecall=false;
    for(const thread of ownThreads){
      const scope=scopeRow(db,'conversation',thread);
      if(scope&&!foreignThread(thread)&&!excluded(thread)&&sameAudience(thread)&&partition.allows(String(scope.id)))result.threadRecall=true;
      yield;
    }
  }
  if(!isWorkspaceOwner(principal)) {
    try {
      // 1021 RECALLWALK: by (kind, owner_key) when memory_scopes_owner exists, every scope of a person thread and the person's preferences
      // (all rows of each key, as the walk kept); without it the paged walk below.
      if(optionalIndexReady(db,SCOPE_OWNER_INDEX)) {
        const byOwner=db.prepare(`SELECT id FROM memory_scopes INDEXED BY ${SCOPE_OWNER_INDEX} WHERE kind=? AND owner_key=?`);
        for(const [kind,key] of [...[...personThreads].map(thread=>['conversation',thread]),['preferences','person:'+principal.personId]]) {
          for(const row of byOwner.all(kind,key)){budget.add(String(row.id),key);result.personScopes.add(String(row.id));}
          yield;
        }
      } else for(const row of scopeRows(db)) {
        budget.add(String(row.id),String(row.owner_key));
        const kind=String(row.kind),key=String(row.owner_key);
        if(kind==='conversation'&&personThreads.has(key) || kind==='preferences'&&key==='person:'+principal.personId)result.personScopes.add(String(row.id));yield;
      }
      for(const grant of grants){if(grant.type==='person'&&grant.id===principal.personId){const kind=db.prepare('SELECT kind FROM memory_scopes WHERE id=?').get(grant.scope)?.kind;if(['room','project','team','workspace'].includes(String(kind)))result.personScopes.add(grant.scope);}yield;}
    } catch(error) {if(error instanceof Error && error.message==='MEMORY_RECALL_STORAGE_LIMIT')throw error;result.personScopes.clear();}
  }
  for(const scope of filtered){result.scopes.push(scope);yield;}
  for(const scope of result.personScopes){if(!filtered.has(scope)&&!result.late?.(scope))result.lineage.push(scope);yield;}
  const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
  result.scopes=yield* constructionSort(result.scopes,compare);result.lineage=yield* constructionSort(result.lineage,compare);
  return result;
}
