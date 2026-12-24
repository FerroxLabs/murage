// MAIN RULING RULINGS-1019-RECALL-1116 R7-10.
import { checkpointHead, checkpointSnapshot, assertCheckpointRetained } from './testing/checkpoint-head-fixture.ts';
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { afterEach as thawAfterEach, beforeEach as thawBeforeEach } from "vitest";
import { thawRootSetWritesForTest } from "./replay-lineage.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { guardTurnDispatch, RetiredTurnRegistry } from "../turn-dispatch-guard.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { captureSource } from "./capture.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { buildMemoryBundle, supersededThreadCheckpoint } from "./bundle.ts";
import { threadCheckpointId } from "./checkpoints.ts";
import { buildMemoryBundleAfterReset, MemoryDispatchReceipt } from "./dispatch.ts";
import { forgetMemory } from "./forget.ts";
import { drainRevokeMarker, INLINE_REVOCATION } from "./memory-revocation.ts";
import { archiveMemoryRecord, restoreArchivedMemoryRecord } from "./retention.ts";
import { continuationMemoryRevoked, filterMemoryReplay } from "./disclosures.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import type { MemoryAccess } from "./policy.ts";
import { startLiveSession } from "./testing/live-session-fixture.ts";
import { stampFreshSession } from "./testing/writetime-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";
import { testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";
// 1.0.2: the receipt binds its session through the legacy session-root row here (no index.ts turn writes the write-time session row), which the read-time judge reads.
thawBeforeEach(() => thawRootSetWritesForTest(true));
thawAfterEach(() => thawRootSetWritesForTest(false));

const threadId="7f00a32e-17a4-426b-bdc6-910220ba66c9";
const roster={bots:[{id:"bot",threadId}],groups:[]};
const bridge={search:async()=>({hits:[],vectorRows:0})};
beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});reconcileMemoryRoster(roster);setMemoryMode("capture");});
function fixture(){
  const registry=new InternalCapabilities(),generation=registry.begin("bot",threadId);
  const token=registry.mint({botId:"bot",threadId,generation,depth:0,kind:"memory",skillAuthoring:false});
  return {registry,access:memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roster)};
}
// A stored message always has its write-time line row in a running server; the fixtures store messages directly, so they add the row the retained-session proof reads.
function lineRow(thread:string,messageId:string){const db=database();db.prepare("INSERT INTO memory_line_lineage(thread_no,lsn,message_id,turn_lsn,mem_lsn,footprint) VALUES(?,(SELECT coalesce(max(lsn),0)+1 FROM memory_line_lineage),?,NULL,NULL,NULL)").run(testThreadNo(db,thread),messageId);}
function capture(text:string){
  const sourceId=`message:${threadId}:${randomUUID()}`;
  { const anchorId = randomUUID(); storeAnchorMessage(database(), threadId, anchorId, text); lineRow(threadId,anchorId); captureSource(database(),{id:sourceId,threadId,messageId:anchorId,kind:"text",speaker:"owner",outcome:"recorded",text}); }
  const work=claimMemoryJob("dispatch-reset-fixture");
  if(!work)throw Error("No actual capture job");
  publishMemoryWork(work,"dispatch-reset-fixture",captureWork(work));
  return {sourceId,jobId:work.id};
}
function checkpoint(text:string){
  const {sourceId,jobId}=capture(text);
  const result=refreshMemoryCheckpoint(jobId);
  if(result.status!=="updated")throw Error(`Expected actual checkpoint publication: ${JSON.stringify(result)}`);
  return {sourceId,family:threadCheckpointId(ensureScope("conversation",threadId),threadId),id:result.checkpointId,version:result.version};
}

// Until Q1-T5 §4.1 a selected checkpoint that rolled over before receipt
// construction failed preparation with MEMORY_RECORD_UNAVAILABLE. The thread's
// own checkpoint rolls on every captured message in that thread, so that
// supersession is now staleness (bundle.ts supersededThreadCheckpoint): the
// receipt prepares the version it selected and discloses exactly that.
it("prepares a bundle whose own-thread checkpoint rolled over during reset as stale, not revoked",async()=>{
  const f=fixture(),first=checkpoint("Verified initial result.");
  // MAIN RULING 1115-RECALL-R7 (GrokBuild)
  const saved=checkpointSnapshot(threadId);
  const before=await buildMemoryBundle("result",f.access,bridge, {allowance: LineageAllowance.tool()});
  expect(before.recordVersions).toContainEqual({id:first.id,version:first.version});
  const next=await Promise.resolve().then(()=>checkpoint("Verified later result."));
  // Q11: the rollover publishes a new member of the family, never a new version of the selected row.
  expect(next).toMatchObject({id:`${first.family}:2`,version:1});
  expect(next).toMatchObject(checkpointHead(threadId));
  assertCheckpointRetained(saved);
  const receipt=new MemoryDispatchReceipt(before,f.access,"fixture");
  expect(()=>receipt.assertCurrent()).not.toThrow();
  expect(JSON.parse(String(database().prepare("SELECT record_versions FROM memory_disclosures WHERE bundle_id=?").get(before.bundleId)?.record_versions))).toContainEqual({id:first.id,version:first.version});
});

// Recall awaits the worker that captures this very turn's prompt, so the
// thread's checkpoint routinely rolls while the bundle is being built. The
// version the bundle selected stays in it (stale, not revoked); before this it
// was silently dropped and the turn ran without its conversation summary (CI
// 36317693740, group-member-checkpoint-roll-api on every OS).
it("keeps the thread's own checkpoint that rolls while recall runs",async()=>{
  const f=fixture(),first=checkpoint("Verified initial result.");
  // MAIN RULING 1115-RECALL-R7 (GrokBuild)
  const saved=checkpointSnapshot(threadId);
  const rolling={search:async()=>{checkpoint("The turn's own prompt, captured during recall.");return {hits:[],vectorRows:0};}};
  const bundle=await buildMemoryBundle("result",f.access,rolling, {allowance: LineageAllowance.tool()});
  assertCheckpointRetained(saved);
  expect(bundle.recordVersions).toContainEqual(checkpointHead(threadId));
  expect(checkpointHead(threadId).id).not.toBe(first.id);
  expect(bundle.degradedReason).toBeUndefined();
  // Any other loss during recall is still dropped: an archived version with no successor.
  const g=fixture(),second=checkpoint("Another result.");
  const archiving={search:async()=>{database().prepare("UPDATE memory_records SET state='archived' WHERE id=? AND version=?").run(second.id,second.version);return {hits:[],vectorRows:0};}};
  const dropped=await buildMemoryBundle("result",g.access,archiving, {allowance: LineageAllowance.tool()});
  expect(dropped.recordVersions).not.toContainEqual({id:second.id,version:second.version});
  expect(dropped.degradedReason).toBe("MEMORY_OPTIONAL_EVIDENCE_UNAVAILABLE");
});

it("treats the thread's own checkpoint superseded inside the dispatch window as stale: the accepted turn runs and its reply stays replayable",async()=>{
  const f=fixture(),first=checkpoint("Verified initial result.");
  const bundle=await buildMemoryBundleAfterReset("result",f.access,bridge,async()=>{}, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(bundle.recordVersions).toContainEqual({id:first.id,version:first.version});
  const receipt=new MemoryDispatchReceipt(bundle,f.access,"fixture");
  receipt.assertCurrent();
  // MAIN Q7 (a), trainred-b5-cj56: publication is append-only (MAIN RULING 1115-RECALL-R7), so the superseded head is retained whole and
  // is stale by family-head succession, not archived
  const saved=checkpointSnapshot(threadId);
  // The turn's own prompt capture completes in the worker while the provider is still starting.
  const savedFirst=checkpointSnapshot(threadId);
  const nextHead = checkpoint("The turn's own prompt, captured meanwhile.");
  expect(nextHead).toMatchObject({id:`${first.family}:2`,version:1});
  const head = database().prepare("SELECT * FROM memory_checkpoint_heads WHERE thread_id=?").get(threadId)!;
  expect(nextHead).toMatchObject({id:head.record_id,version:1});
  expect(nextHead.id).toBe(`${head.family_id}:${head.sequence}`);
  expect(head.family_id).toBe(threadCheckpointId(String(database().prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(threadId)!.id),threadId));
  expect(database().prepare("SELECT id,version FROM memory_records WHERE id=? AND version=?").get(first.id,first.version)).toEqual({id:first.id,version:first.version});
  assertCheckpointRetained(savedFirst);
  assertCheckpointRetained(saved);
  expect(saved.ref).toEqual({id:first.id,version:first.version});
  expect(supersededThreadCheckpoint(first.id,first.version,f.access)).toBe(true);
  expect(()=>receipt.assertCurrent()).not.toThrow();
  let stopped=false;
  const guarded=await guardTurnDispatch(Promise.resolve({turnId:"accepted-provider"}),()=>false,async()=>{stopped=true;},()=>receipt.accepted());
  expect(guarded).toEqual({value:{turnId:"accepted-provider"},cancelled:false});
  expect(stopped).toBe(false);
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
  receipt.sessionStarted("native",true,startLiveSession(f.access,"fixture","native"));receipt.output("reply-1");receipt.completed(true);
  // index.ts stamps the session a fresh start opens (S6 rule 26); no index.ts turn runs here
  stampFreshSession(database(),threadId,"fixture","native");
  new WritetimeFixture(database()).reply(threadId,"reply-1",Number(database().prepare("SELECT coalesce(max(lsn),0)+1 AS n FROM memory_line_lineage").get()!.n));
  // The reply's own capture rolls the checkpoint again; the next turn still
  // replays this reply and may resume the native session.
  expect(checkpoint("The reply, captured.")).toMatchObject({id:`${first.family}:3`,version:1});
  const next=fixture();
  expect(filterMemoryReplay(LineageAllowance.tool(), threadId,[{id:"reply-1"}],next.access).map(message=>message.id)).toEqual(["reply-1"]);
  expect(continuationMemoryRevoked(LineageAllowance.tool(), threadId,"fixture","native",next.access)).toBe(false);
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
});

it("keeps every other revocation of a disclosed checkpoint fail-closed",async()=>{
  const prepared=async(text:string)=>{
    const f=fixture(),first=checkpoint(text),bundle=await buildMemoryBundle("result",f.access,bridge, {allowance: LineageAllowance.tool()});
    expect(bundle.recordVersions).toContainEqual({id:first.id,version:first.version});
    return {f,first,receipt:new MemoryDispatchReceipt(bundle,f.access,"fixture")};
  };
  // Archived without a successor is not supersession.
  {const {first,receipt}=await prepared("Archived, no successor.");
    database().prepare("UPDATE memory_records SET state='archived' WHERE id=? AND version=?").run(first.id,first.version);
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_RECORD_UNAVAILABLE");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");}
  // A superseded version whose evidence source retired is not disclosable.
  {const {first,receipt}=await prepared("Retired evidence.");checkpoint("Roll.");
    database().prepare("UPDATE memory_sources SET state='retired' WHERE id=?").run(first.sourceId);
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_EVIDENCE_UNAVAILABLE");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");}
  // A tombstoned version stays refused even with a newer active version.
  {const {first,receipt}=await prepared("Tombstoned version.");checkpoint("Roll.");
    database().prepare("INSERT INTO memory_tombstones VALUES(?,'record',?,?,NULL,0,'fixture',?)").run(randomUUID(),first.id,first.version,Date.now());
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_RECORD_UNAVAILABLE");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");}
  // An owner forget moves the deletion epoch: refused before any record check.
  {const {first,receipt}=await prepared("Forgotten evidence.");checkpoint("Roll.");
    forgetMemory(ownerMemoryTicket(),{kind:"source",id:first.sourceId,revision:1});
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
    // The forget's window closes inline within 8 ms, or on the marker's next run on a slow box. The next checkpoint below waits for it.
    drainRevokeMarker(database());}
  // An owner archive refuses the record itself, successor or not. It is a
  // change to one record, not to policy, so the refusal is the record's own.
  {const {first,receipt}=await prepared("Owner-archived.");
    archiveMemoryRecord(ownerMemoryTicket(),first.id,first.version);
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_RECORD_UNAVAILABLE");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");}
});

// A forget used to hold everything newer as "checking" until its marker had
// run (8 ms inline; past that a checkpoint was deferred and retried).
// DESIGN-REVOKE-SIMPLE-1026 (P1, P2, D-4; ported by 1cc736932d2): the forget
// hides its source inside the request and nothing reads "checking", so with
// the inline deadline gone (ms 0) the next capture's checkpoint saves at once,
// and the forgotten words are not in it.
it("saves the checkpoint captured right after a forget at once, without the forgotten words",()=>{
  const first=checkpoint("Before the forget."),inline=INLINE_REVOCATION.ms;
  INLINE_REVOCATION.ms=0;
  try {
    forgetMemory(ownerMemoryTicket(),{kind:"source",id:first.sourceId,revision:1});
    const {jobId}=capture("After the forget.");
    // R7-10: append-only publication. The saved checkpoint is the family's next sequence at version 1, and the prior row is retained, not rewritten.
    expect(refreshMemoryCheckpoint(jobId)).toMatchObject({status:"updated",checkpointId:`${first.family}:2`,version:1});
    expect(drainRevokeMarker(database()).pending).toBe(false);
    expect(checkpointHead(threadId).id).toBe(`${first.family}:2`);
    const saved=String(database().prepare("SELECT text FROM memory_records WHERE id=? AND version=1").get(`${first.family}:2`)?.text);
    expect(saved).toContain("After the forget.");
    expect(saved).not.toContain("Before the forget.");
    expect(database().prepare("SELECT count(*) AS n FROM memory_records WHERE id=?").get(first.id)?.n).toBe(1);
  } finally { INLINE_REVOCATION.ms=inline; }
});

// A direct turn reaches every thread its bot owns for recall, but a sibling
// thread's checkpoint is that thread's working state, not this turn's. It was
// disclosed (newest ten checkpoints across all reachable scopes) and, since a
// busy sibling rolls it on every capture, a routine that waited for a thread
// slot was revoked at acceptance: "Context changed; previous attempt may have
// started" (CI Windows, independent-threads-api). Only the dispatched thread's
// own checkpoint is part of its bundle.
it("discloses only the dispatched thread's own checkpoint, so a busy sibling rolling its own cannot revoke the turn",async()=>{
  const sibling="5d3f7c1e-8a2b-4c6d-9e0f-1a2b3c4d5e6f";
  const wider={bots:[{id:"bot",threadId,tasks:[{threadId:sibling}]}],groups:[]};
  reconcileMemoryRoster(wider);
  const own=checkpoint("Verified result in this thread.");
  const siblingCheckpoint=(text:string)=>{
    { const anchorId = randomUUID(); storeAnchorMessage(database(), sibling, anchorId, text); captureSource(database(),{id:`message:${sibling}:${randomUUID()}`,threadId:sibling,messageId:anchorId,kind:"text",speaker:"owner",outcome:"recorded",text}); }
    const work=claimMemoryJob("dispatch-sibling-fixture");if(!work)throw Error("No actual capture job");
    publishMemoryWork(work,"dispatch-sibling-fixture",captureWork(work));
    const result=refreshMemoryCheckpoint(work.id);if(result.status!=="updated")throw Error(`Expected actual checkpoint publication: ${JSON.stringify(result)}`);
    return {family:threadCheckpointId(ensureScope("conversation",sibling),sibling),id:result.checkpointId,version:result.version};
  };
  const other=siblingCheckpoint("The sibling thread's working state.");
  const registry=new InternalCapabilities(),generation=registry.begin("bot",threadId);
  const token=registry.mint({botId:"bot",threadId,generation,depth:0,kind:"memory",skillAuthoring:false});
  const access=memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>wider);
  const bundle=await buildMemoryBundle("result",access,bridge, {allowance: LineageAllowance.tool()});
  expect(bundle.recordVersions).toContainEqual({id:own.id,version:own.version});
  expect(bundle.recordVersions.map(record=>record.id)).not.toContain(other.id);
  const receipt=new MemoryDispatchReceipt(bundle,access,"fixture");
  // The sibling keeps working while this turn waits and starts.
  const next = siblingCheckpoint("The sibling moved on.");
  expect(next).toMatchObject({id:`${other.family}:2`,version:1});
  const head = database().prepare("SELECT * FROM memory_checkpoint_heads WHERE thread_id=?").get(sibling)!;
  expect(next).toMatchObject({id:head.record_id,version:1});
  expect(next.id).toBe(`${head.family_id}:${head.sequence}`);
  expect(head.family_id).toBe(threadCheckpointId(String(database().prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(sibling)!.id),sibling));
  expect(head.family_id).not.toBe(database().prepare("SELECT family_id FROM memory_checkpoint_heads WHERE thread_id=?").get(threadId)!.family_id);
  expect(database().prepare("SELECT id,version FROM memory_records WHERE id=? AND version=?").get(other.id,other.version)).toEqual({id:other.id,version:other.version});
  expect(()=>receipt.accepted()).not.toThrow();
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
});

// The same sibling checkpoint must not come back in through recall: its text
// matches the turn's query here, so search (or the recent-memory fallback)
// returns it as a hit, and rolling it would revoke the turn just the same.
it("keeps a sibling thread's checkpoint out of recall too, even when it matches the query",async()=>{
  const sibling="6e4f8d2f-9b3c-4d7e-8f10-2b3c4d5e6f70";
  const wider={bots:[{id:"bot",threadId,tasks:[{threadId:sibling}]}],groups:[]};
  reconcileMemoryRoster(wider);
  const own=checkpoint("Verified result in this thread.");
  const siblingCheckpoint=(text:string)=>{
    { const anchorId = randomUUID(); storeAnchorMessage(database(), sibling, anchorId, text); captureSource(database(),{id:`message:${sibling}:${randomUUID()}`,threadId:sibling,messageId:anchorId,kind:"text",speaker:"owner",outcome:"recorded",text}); }
    const work=claimMemoryJob("dispatch-sibling-recall-fixture");if(!work)throw Error("No actual capture job");
    publishMemoryWork(work,"dispatch-sibling-recall-fixture",captureWork(work));
    const result=refreshMemoryCheckpoint(work.id);if(result.status!=="updated")throw Error(`Expected actual checkpoint publication: ${JSON.stringify(result)}`);
    return {family:threadCheckpointId(ensureScope("conversation",sibling),sibling),id:result.checkpointId,version:result.version};
  };
  const other=siblingCheckpoint("The sibling thread's result is its working state.");
  const registry=new InternalCapabilities(),generation=registry.begin("bot",threadId);
  const token=registry.mint({botId:"bot",threadId,generation,depth:0,kind:"memory",skillAuthoring:false});
  const access=memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>wider);
  const bundle=await buildMemoryBundle("result",access,bridge, {allowance: LineageAllowance.tool()});
  expect(bundle.recordVersions).toContainEqual({id:own.id,version:own.version});
  expect(bundle.recordVersions.map(record=>record.id)).not.toContain(other.id);
  const receipt=new MemoryDispatchReceipt(bundle,access,"fixture");
  const next = siblingCheckpoint("The sibling moved on with another result.");
  expect(next).toMatchObject({id:`${other.family}:2`,version:1});
  const head = database().prepare("SELECT * FROM memory_checkpoint_heads WHERE thread_id=?").get(sibling)!;
  expect(next).toMatchObject({id:head.record_id,version:1});
  expect(next.id).toBe(`${head.family_id}:${head.sequence}`);
  expect(head.family_id).toBe(threadCheckpointId(String(database().prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(sibling)!.id),sibling));
  expect(head.family_id).not.toBe(database().prepare("SELECT family_id FROM memory_checkpoint_heads WHERE thread_id=?").get(threadId)!.family_id);
  expect(database().prepare("SELECT id,version FROM memory_records WHERE id=? AND version=?").get(other.id,other.version)).toEqual({id:other.id,version:other.version});
  expect(()=>receipt.accepted()).not.toThrow();
});

it("recognizes only the current thread's own checkpoint as superseded",()=>{
  const otherThread="0c5a7e0e-2f0d-4b7e-9c2a-6d4e1f3a8b90";
  const wider={bots:[{id:"bot",threadId},{id:"other",threadId:otherThread}],groups:[]};
  reconcileMemoryRoster(wider);
  const first=checkpoint("Own thread evidence.");checkpoint("Roll.");
  const registry=new InternalCapabilities();
  const access=(botId:string,thread:string)=>{const generation=registry.begin(botId,thread);const token=registry.mint({botId,threadId:thread,generation,depth:0,kind:"memory",skillAuthoring:false});return memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>wider);};
  expect(supersededThreadCheckpoint(first.id,first.version,access("bot",threadId))).toBe(true);
  expect(supersededThreadCheckpoint(first.id,first.version,access("other",otherThread))).toBe(false);
  expect(supersededThreadCheckpoint(first.id,first.version+1,access("bot",threadId))).toBe(false);
});

// RED2E: a room member's turn is claimed for the room thread (server/index.ts
// runGroupMemberTurn → turnMemoryAccess(bot.id, threadId, …)), so the room
// thread's checkpoint is that turn's own. It rolls on every captured message
// in the room — the member's prompt and reply included — and that roll inside
// the member's dispatch window is the same self-inflicted cancel as in a bot's
// own thread. Recognition is keyed by the dispatched thread, never by the
// member: another room's checkpoint and the member's own-thread checkpoint
// are not recognized, and owner forget/archive still revoke.
const roomThread="1d2e3f40-6b1c-4d8e-9f0a-2b3c4d5e6f70", roomTaskThread="3f405162-8d3e-4fa0-b12c-4d5e6f708192", otherRoomThread="2e3f4051-7c2d-4e9f-a01b-3c4d5e6f7081", otherBotThread="0c5a7e0e-2f0d-4b7e-9c2a-6d4e1f3a8b90";
const roomRoster={bots:[{id:"bot",threadId},{id:"other",threadId:otherBotThread}],groups:[{id:"room",threadId:roomThread,memberIds:["bot","other"],tasks:[{threadId:roomTaskThread}]},{id:"other-room",threadId:otherRoomThread,memberIds:["other"]}]};
function roomFixture(botId:string,thread:string){
  const registry=new InternalCapabilities(),generation=registry.begin(botId,thread);
  const token=registry.mint({botId,threadId:thread,generation,depth:0,kind:"memory",skillAuthoring:false});
  return {registry,access:memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roomRoster)};
}
function roomCheckpoint(thread:string,text:string,speaker="owner"){
  const sourceId=`message:${thread}:${randomUUID()}`;
  { const anchorId = randomUUID(); storeAnchorMessage(database(), thread, anchorId, text); lineRow(thread,anchorId); captureSource(database(),{id:sourceId,threadId:thread,messageId:anchorId,kind:"text",speaker,outcome:"recorded",text}); }
  const work=claimMemoryJob("dispatch-reset-fixture");
  if(!work)throw Error("No actual capture job");
  publishMemoryWork(work,"dispatch-reset-fixture",captureWork(work));
  const result=refreshMemoryCheckpoint(work.id);
  if(result.status!=="updated")throw Error(`Expected actual checkpoint publication: ${JSON.stringify(result)}`);
  return {sourceId,family:threadCheckpointId(String(database().prepare("SELECT scope_id FROM memory_sources WHERE id=?").get(sourceId)!.scope_id),thread),id:result.checkpointId,version:result.version};
}

it("treats the room checkpoint superseded inside a member's dispatch window as stale: the member turn runs and its reply stays replayable for the next member",async()=>{
  reconcileMemoryRoster(roomRoster);
  const member=roomFixture("bot",roomThread),first=roomCheckpoint(roomThread,"Room evidence.");
  const head = database().prepare("SELECT * FROM memory_checkpoint_heads WHERE thread_id=?").get(roomThread)!;
  expect(head.family_id).toBe(threadCheckpointId(String(database().prepare("SELECT id FROM memory_scopes WHERE kind='conversation' AND owner_key=?").get(roomThread)!.id),roomThread));
  expect(first).toMatchObject({id:head.record_id,version:1});
  expect(first.id).toBe(`${threadCheckpointId(ensureScope("conversation",roomThread),roomThread)}:1`);
  expect(first.id).toBe(`${head.family_id}:${head.sequence}`);
  const bundle=await buildMemoryBundleAfterReset("evidence",member.access,bridge,async()=>{}, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(bundle.recordVersions).toContainEqual({id:first.id,version:first.version});
  const receipt=new MemoryDispatchReceipt(bundle,member.access,"fixture");
  receipt.assertCurrent();
  // MAIN Q7 (a), trainred-b5-cj56: the superseded room head is retained whole (append-only publication) and stale by succession
  const saved=checkpointSnapshot(roomThread);
  // The member's own prompt capture completes in the worker while the provider is still starting.
  const savedRoomFirst=checkpointSnapshot(roomThread);
  const nextHead = roomCheckpoint(roomThread,"The member's prompt, captured meanwhile.");
  expect(nextHead).toMatchObject({id:`${first.family}:2`,version:1});
  const rolled = database().prepare("SELECT * FROM memory_checkpoint_heads WHERE thread_id=?").get(roomThread)!;
  expect(nextHead).toMatchObject({id:rolled.record_id,version:1});
  expect(nextHead.id).toBe(`${rolled.family_id}:${rolled.sequence}`);
  expect(rolled.family_id).toBe(head.family_id);
  assertCheckpointRetained(savedRoomFirst);
  assertCheckpointRetained(saved);
  expect(saved.ref).toEqual({id:first.id,version:first.version});
  expect(supersededThreadCheckpoint(first.id,first.version,member.access)).toBe(true);
  expect(()=>receipt.assertCurrent()).not.toThrow();
  let stopped=false;
  const guarded=await guardTurnDispatch(Promise.resolve({turnId:"accepted-provider"}),()=>false,async()=>{stopped=true;},()=>receipt.accepted());
  expect(guarded).toEqual({value:{turnId:"accepted-provider"},cancelled:false});
  expect(stopped).toBe(false);
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
  receipt.sessionStarted("native",true,startLiveSession(member.access,"fixture","native"));receipt.output("member-reply");receipt.completed(true);
  // index.ts stamps the session a fresh start opens (S6 rule 26); no index.ts turn runs here
  stampFreshSession(database(),roomThread,"fixture","native");
  new WritetimeFixture(database()).reply(roomThread,"member-reply",Number(database().prepare("SELECT coalesce(max(lsn),0)+1 AS n FROM memory_line_lineage").get()!.n));
  // The reply's capture rolls the room checkpoint again; the next turn in the
  // room — by this member or by the other one — still replays that reply.
  expect(roomCheckpoint(roomThread,"The member's reply, captured.","bot")).toMatchObject({id:`${first.family}:3`,version:1});
  for(const botId of ["bot","other"]){
    const next=roomFixture(botId,roomThread);
    expect(filterMemoryReplay(LineageAllowance.tool(), roomThread,[{id:"member-reply"}],next.access).map(message=>message.id)).toEqual(["member-reply"]);
  }
  expect(continuationMemoryRevoked(LineageAllowance.tool(), roomThread,"fixture","native",roomFixture("bot",roomThread).access)).toBe(false);
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
});

it("recognizes exactly the dispatched room's checkpoint for a member turn",()=>{
  reconcileMemoryRoster(roomRoster);
  const room=roomCheckpoint(roomThread,"Room evidence.");roomCheckpoint(roomThread,"Roll.");
  const own=roomCheckpoint(threadId,"Own-thread evidence.");roomCheckpoint(threadId,"Roll.");
  const elsewhere=roomCheckpoint(otherRoomThread,"Other room evidence.");roomCheckpoint(otherRoomThread,"Roll.");
  expect(supersededThreadCheckpoint(room.id,room.version,roomFixture("bot",roomThread).access)).toBe(true);
  expect(supersededThreadCheckpoint(room.id,room.version,roomFixture("other",roomThread).access)).toBe(true);
  // The member's own-thread checkpoint is not the room turn's, and the room's
  // is not the member's own-thread turn's.
  expect(supersededThreadCheckpoint(own.id,own.version,roomFixture("bot",roomThread).access)).toBe(false);
  expect(supersededThreadCheckpoint(room.id,room.version,roomFixture("bot",threadId).access)).toBe(false);
  // Another room's checkpoint is never recognized, whoever is dispatched.
  expect(supersededThreadCheckpoint(elsewhere.id,elsewhere.version,roomFixture("bot",roomThread).access)).toBe(false);
  expect(supersededThreadCheckpoint(elsewhere.id,elsewhere.version,roomFixture("other",roomThread).access)).toBe(false);
  expect(supersededThreadCheckpoint(room.id,room.version,roomFixture("other",otherRoomThread).access)).toBe(false);
  // The current version is not superseded.
  expect(supersededThreadCheckpoint(room.id,room.version+1,roomFixture("bot",roomThread).access)).toBe(false);
  // A room task thread is its own dispatched group thread: a member turn in
  // the task recognizes the task's checkpoint, not the room's main-thread
  // checkpoint, and a main-thread member turn does not recognize the task's.
  const task=roomCheckpoint(roomTaskThread,"Room task evidence.");roomCheckpoint(roomTaskThread,"Roll.");
  expect(task.id).not.toBe(room.id);
  expect(supersededThreadCheckpoint(task.id,task.version,roomFixture("bot",roomTaskThread).access)).toBe(true);
  expect(supersededThreadCheckpoint(task.id,task.version,roomFixture("other",roomTaskThread).access)).toBe(true);
  expect(supersededThreadCheckpoint(room.id,room.version,roomFixture("bot",roomTaskThread).access)).toBe(false);
  expect(supersededThreadCheckpoint(task.id,task.version,roomFixture("bot",roomThread).access)).toBe(false);
});

it("keeps owner revocation of a disclosed room checkpoint fail-closed for the member turn",async()=>{
  reconcileMemoryRoster(roomRoster);
  // MAIN RULING 1115-RECALL-R7 (GrokBuild)
  const prepared=async(text:string,thread:string=roomThread)=>{
    const member=roomFixture("bot",thread),first=roomCheckpoint(thread,text),bundle=await buildMemoryBundle("evidence",member.access,bridge, {allowance: LineageAllowance.tool()});
    expect(bundle.recordVersions).toContainEqual(checkpointHead(thread));
    return {first,receipt:new MemoryDispatchReceipt(bundle,member.access,"fixture")};
  };
  // An owner forget of the room evidence moves the deletion epoch.
  {const {first,receipt}=await prepared("Forgotten room evidence.");roomCheckpoint(roomThread,"Roll.");
    forgetMemory(ownerMemoryTicket(),{kind:"source",id:first.sourceId,revision:1});
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
    drainRevokeMarker(database());}
  // An owner archive of the room checkpoint refuses that record (a record
  // change, not a policy change).
  {const {first,receipt}=await prepared("Owner-archived room checkpoint.");
    archiveMemoryRecord(ownerMemoryTicket(),first.id,first.version);
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_RECORD_UNAVAILABLE");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");
    // Restore through the owner action before the independent no-successor scenario.
    drainRevokeMarker(database());
    restoreArchivedMemoryRecord(ownerMemoryTicket(),first.id,first.version);}
  // Archived without a successor is not supersession.
  {const {first,receipt}=await prepared("Archived room checkpoint, no successor.",roomTaskThread);
    database().prepare("UPDATE memory_records SET state='archived' WHERE id=? AND version=?").run(first.id,first.version);
    expect(()=>receipt.assertCurrent()).toThrow("MEMORY_RECORD_UNAVAILABLE");
    expect(()=>receipt.accepted()).toThrow("MEMORY_CONTEXT_REVOKED");}
});

it("builds after checkpoint rollover during reset and prepares the current version without a provider retry",async()=>{
  const f=fixture(),first=checkpoint("Verified initial result.");
  // MAIN RULING 1115-RECALL-R7 (GrokBuild)
  const saved=checkpointSnapshot(threadId);let resets=0;
  const bundle=await buildMemoryBundleAfterReset("result",f.access,bridge,async()=>{
    resets++;await Promise.resolve();checkpoint("Verified later result.");
  }, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(resets).toBe(1);
  assertCheckpointRetained(saved);
  expect(bundle.recordVersions).toContainEqual(checkpointHead(threadId));
  expect(checkpointHead(threadId)).not.toEqual(first);
  expect(bundle.recordVersions).not.toContainEqual({id:first.id,version:first.version});
  const receipt=new MemoryDispatchReceipt(bundle,f.access,"fixture");
  expect(()=>receipt.assertCurrent()).not.toThrow();
  expect(database().prepare("SELECT count(*) AS n FROM memory_disclosures").get()?.n).toBe(1);
});

it("retains original authority when the turn is revoked during session reset",async()=>{
  const f=fixture();checkpoint("Retain evidence.");
  await expect(buildMemoryBundleAfterReset("result",f.access,bridge,async()=>{
    f.registry.revokeThread(threadId);
  }, {allowance: LineageAllowance.tool(1_000_000_000)})).rejects.toThrow("MEMORY_UNAUTHORIZED");
  expect(database().prepare("SELECT count(*) AS n FROM memory_disclosures").get()?.n).toBe(0);
});

it("refuses forgotten evidence during reset through the original deletion epoch",async()=>{
  const f=fixture(),first=checkpoint("Forget this evidence.");
  await expect(buildMemoryBundleAfterReset("result",f.access,bridge,async()=>{
    forgetMemory(ownerMemoryTicket(),{kind:"source",id:first.sourceId,revision:1});
  }, {allowance: LineageAllowance.tool(1_000_000_000)})).rejects.toThrow("MEMORY_CONTEXT_REVOKED");
});

it("never drops a mandatory pin whose supporting evidence retires during reset",async()=>{
  const f=fixture(),first=checkpoint("Mandatory backed-up constraint.");
  database().prepare("UPDATE memory_records SET owner_pinned=1 WHERE id=? AND version=?").run(first.id,first.version);
  await expect(buildMemoryBundleAfterReset("result",f.access,bridge,async()=>{
    database().prepare("UPDATE memory_sources SET state='retired' WHERE id=?").run(first.sourceId);
  }, {allowance: LineageAllowance.tool(1_000_000_000)})).rejects.toThrow("MEMORY_PIN_UNAVAILABLE");
});

it("uses post-reset bundle preparation in both real dispatch paths before receipt construction",()=>{
  const source=readFileSync(new URL("../index.ts",import.meta.url),"utf8");
  const direct=source.slice(source.indexOf("      let memoryReceipt: MemoryDispatchReceipt | undefined;"),source.indexOf("      if (!markDirectTurnDispatching"));
  const roomStart=source.indexOf("  const prepareRoomMemory=async()=>{");
  const room=source.slice(roomStart,source.indexOf("  let providerTurnId",roomStart));
  expect(direct).toContain("bundle=await buildMemoryBundleAfterReset(query,access,memoryWorker");
  expect(room).toContain("const bundle=await buildMemoryBundleAfterReset(query,access,memoryWorker");
  for(const block of [direct,room]){
    const reset=block.indexOf("buildMemoryBundleAfterReset(");
    expect(reset).toBeGreaterThan(-1);
    // the room path reads its transcript through room-transcript.ts, which
    // keeps filterMemoryReplay for every turn that is not an owner audience;
    // the direct path through filterDirectReplay (its replay window)
    expect(Math.max(block.lastIndexOf("filterDirectReplay("),block.lastIndexOf("roomTranscriptForTurn("))).toBeGreaterThan(reset);
    expect(block.indexOf("new MemoryDispatchReceipt(")).toBeGreaterThan(reset);
  }
});

// #1705: an ACP engine whose session/load fails replays the turn's
// transcript into a new session, so a resumed direct turn must carry the
// filtered history too, not only a turn that rebuilds its prompt.
it("filters the transcript of a resumed direct turn before dispatch, not only a rebuilt one",()=>{
  const source=readFileSync(new URL("../index.ts",import.meta.url),"utf8");
  const direct=source.slice(source.indexOf("      let memoryReceipt: MemoryDispatchReceipt | undefined;"),source.indexOf("      if (!markDirectTurnDispatching"));
  const replay=direct.indexOf("if(needsReplay) {");
  const resumed=direct.indexOf("} else {",replay);
  const bundle=direct.indexOf("const query=",replay);
  expect(replay).toBeGreaterThan(-1);
  expect(resumed).toBeGreaterThan(replay);
  expect(resumed).toBeLessThan(bundle);
  const branch=direct.slice(resumed,bundle);
  expect(branch).toContain("filterDirectReplay(allowance,threadId,activeMessages,access,skipTranscript,replayOptions)");
  expect(branch).toMatch(/transcript=await replayLinesInSlices\(botViewer\(bot\.id\),activeMessages,replayed,/);
});

it("retires an accepted provider and awaits interruption when true forgetting invalidates its memory receipt",async()=>{
  const f=fixture(),source=checkpoint("Evidence that the owner may forget.");
  const bundle=await buildMemoryBundle("result",f.access,bridge, {allowance: LineageAllowance.tool()}),receipt=new MemoryDispatchReceipt(bundle,f.access,"fixture");
  let acceptProvider!:(value:{turnId:string})=>void;
  const provider=new Promise<{turnId:string}>(resolve=>{acceptProvider=resolve;});
  let finishStop!:()=>void;
  const stop=new Promise<void>(resolve=>{finishStop=resolve;});
  const retired=new RetiredTurnRegistry();let released=false;
  const guarded=guardTurnDispatch(provider,()=>false,async accepted=>{
    retired.retire(accepted.turnId);await stop;
  },()=>receipt.accepted()).catch(error=>{released=true;throw error;});
  const failure=expect(guarded).rejects.toThrow("MEMORY_CONTEXT_REVOKED");
  forgetMemory(ownerMemoryTicket(),{kind:"source",id:source.sourceId,revision:1});
  acceptProvider({turnId:"accepted-provider"});
  await Promise.resolve();await Promise.resolve();
  expect(retired.has("accepted-provider")).toBe(true);expect(released).toBe(false);
  finishStop();await failure;expect(released).toBe(true);
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).not.toBe("delivered");
});

// A thread's own checkpoint roll is not a revocation, but everything the owner can withdraw still revokes the same live session.
// A running server stores each message with its write-time line row and opens a native session through its live birth; the fixtures do both.
async function rolledSession(thread:string,access:()=>MemoryAccess,publish:(text:string)=>{sourceId:string;id:string;version:number},reply:string){
  const held=access(),first=publish("Evidence."),bundle=await buildMemoryBundleAfterReset("evidence",held,bridge,async()=>{}, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(bundle.recordVersions).toContainEqual({id:first.id,version:first.version});
  const receipt=new MemoryDispatchReceipt(bundle,held,"fixture");
  receipt.assertCurrent();publish("The turn's own prompt, captured meanwhile.");receipt.accepted();
  receipt.sessionStarted("native",true,startLiveSession(held,"fixture","native"));receipt.output(reply);receipt.completed(true);
  new WritetimeFixture(database()).reply(thread,reply,Number(database().prepare("SELECT coalesce(max(lsn),0)+1 AS n FROM memory_line_lineage").get()!.n));
  publish("The reply, captured.");
  const revoked=()=>continuationMemoryRevoked(LineageAllowance.tool(),thread,"fixture","native",access());
  expect(revoked()).toBe(false);
  return {first,bundle,revoked};
}
const directSession=()=>rolledSession(threadId,()=>fixture().access,checkpoint,"reply-1");
const roomSession=(botId="bot")=>rolledSession(roomThread,()=>roomFixture(botId,roomThread).access,text=>roomCheckpoint(roomThread,text,"bot"),"member-reply");
it("still revokes the session after its own checkpoint rolled when the owner forgets the evidence",async()=>{
  const {first,revoked}=await directSession();
  forgetMemory(ownerMemoryTicket(),{kind:"source",id:first.sourceId,revision:1});drainRevokeMarker(database());
  expect(revoked()).toBe(true);
});
it("still revokes the session after its own checkpoint rolled when the live head is archived with no successor",async()=>{
  const {revoked}=await directSession();
  const head=checkpointHead(threadId);
  archiveMemoryRecord(ownerMemoryTicket(),head.id,head.version);
  expect(revoked()).toBe(true);
});
it("still revokes a room member session that cites another room's rolled checkpoint",async()=>{
  reconcileMemoryRoster(roomRoster);
  const {bundle,revoked}=await roomSession();
  const elsewhere=roomCheckpoint(otherRoomThread,"Other room evidence.");roomCheckpoint(otherRoomThread,"Roll.");
  // A second receipt of the same live session, as the session's next turn would record it, citing the other room's version.
  const columns=(database().prepare("PRAGMA table_info(memory_disclosures)").all() as Array<{name:string}>).map(column=>column.name).filter(name=>name!=="rowid");
  const values=columns.map(name=>name==="bundle_id"?"?1":name==="record_versions"?"?2":name);
  database().prepare(`INSERT INTO memory_disclosures(${columns.join(",")}) SELECT ${values.join(",")} FROM memory_disclosures WHERE bundle_id=?3`).run(randomUUID(),JSON.stringify([{id:elsewhere.id,version:elsewhere.version}]),bundle.bundleId);
  expect(revoked()).toBe(true);
});
it("never treats the live head of the thread's checkpoint family as superseded",async()=>{
  const {first}=await directSession();
  const head=checkpointHead(threadId),access=fixture().access;
  expect(supersededThreadCheckpoint(first.id,first.version,access)).toBe(true);
  expect(supersededThreadCheckpoint(head.id,head.version,access)).toBe(false);
});
