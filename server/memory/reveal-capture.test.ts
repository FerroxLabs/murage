import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, DatabaseBusyError, isDatabaseBusy } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { writeBotIdentity, readBotIdentity } from "./identity.ts";
import { captureBotReveals, pendingBotRevealJobs, revealRetryAt } from "./reveal-capture.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { forgetMemory } from "./forget.ts";
import { readMemoryLearning, updateMemoryLearning } from "./learning-policy.ts";
import { bindHumanThread, linkHumanBinding, observeVerifiedHuman, resolveHumanBinding } from "../human-principals.ts";
import type { TextOnlyExtractor } from "./extract.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const roster={bots:[{id:"moss",threadId:"private",tasks:[{threadId:"new-task"}]}],groups:[{id:"room",threadId:"room-thread",memberIds:["moss"]}]};
const ticket=ownerMemoryTicket(),text="Moss once tended a fictional lighthouse.",signal=()=>new AbortController().signal;
beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});reconcileMemoryRoster(roster);});
afterEach(()=>{vi.useRealTimers();});
function canon(){return writeBotIdentity(ticket,{action:"identity-write",botId:"moss",kind:"character-canon",key:"lighthouse",expectedVersion:0,text,basis:"fiction",audience:"owner-private"},roster);}
function message(value=text,threadId="private",terminal=true){
  appendMessage(threadId,{id:"reply",at:1,role:"bot",kind:"text",text:value,turnId:"turn",turnTerminal:terminal});
  let work;while((work=claimMemoryJob("fixture")))publishMemoryWork(work,"fixture",captureWork(work));
  return String(database().prepare("SELECT id FROM memory_jobs WHERE source_id=?").get(`message:${threadId}:reply`)?.id??"");
}
const reveals=()=>readBotIdentity(ticket,"moss",roster).records.filter(row=>row.kind==="reveal-state");
function evaluator(supported:boolean){return Object.assign(vi.fn(async()=>"[]"),{ground:vi.fn(async()=>JSON.stringify({supported}))}) as TextOnlyExtractor;}
it("observes actual terminal text automatically and preserves canonical disclosure across restart and tasks",async()=>{
  const fact=canon(),job=message();
  expect(pendingBotRevealJobs()).toEqual([job]);
  expect(await captureBotReveals(job,()=>roster,null,signal())).toMatchObject({status:"partial",written:true});
  expect(reveals()[0].text).toContain(text);
  expect(database().prepare("SELECT source_id,start_byte,end_byte FROM memory_evidence WHERE record_id=?").all(reveals()[0].id)).toEqual([{source_id:"message:private:reply",start_byte:0,end_byte:Buffer.byteLength(text)}]);
  closeDatabase();
  await captureBotReveals(job,()=>roster,null,signal());
  const next=message(text,"new-task");await captureBotReveals(next,()=>roster,null,signal());
  expect(reveals()).toHaveLength(1);expect(reveals()[0].version).toBe(1);
  expect(database().prepare("SELECT parent_id,parent_version FROM memory_derivations WHERE child_id=?").get(reveals()[0].id)).toEqual({parent_id:fact.id,parent_version:1});
});
it("requires semantic grounding for paraphrases and refuses negation, quoted drafts and mere topics",async()=>{
  canon();const job=message("In my fictional past, I looked after a beacon by the sea.");
  expect(await captureBotReveals(job,()=>roster,null,signal())).toMatchObject({status:"deferred",reason:"grounding-unavailable"});
  expect(reveals()).toHaveLength(0);
  const extract=evaluator(true);await captureBotReveals(job,()=>roster,extract,signal());
  expect(extract.ground).toHaveBeenCalledWith(expect.objectContaining({purpose:"reveal",text,quote:"In my fictional past, I looked after a beacon by the sea."}),expect.any(Number),expect.any(AbortSignal),expect.objectContaining({purpose:"grounding",released:0,refused:false}));
  expect(reveals()).toHaveLength(1);
});
it.each(["I did not tend a lighthouse.",`Here is an unsent draft: ${text}`,"Perhaps I will tell you about the lighthouse later."])("does not label rejected semantic evidence as revealed: %s",async value=>{
  canon();await captureBotReveals(message(value),()=>roster,evaluator(false),signal());expect(reveals()).toHaveLength(0);
});
it("rejects streaming text, rooms, other principals and aliased threads before reading private canon",async()=>{
  canon();expect(message(text,"private",false)).toBe("");
  const roomJob=message(text,"room-thread"),extract=evaluator(true);
  await captureBotReveals(roomJob,()=>roster,extract,signal());expect(extract.ground).not.toHaveBeenCalled();
  const binding=observeVerifiedHuman({platform:"slack",connectionId:"test",authorityId:"workspace",userId:"other"});
  linkHumanBinding(ticket,{bindingId:binding,expectedRevision:1,as:"person"});bindHumanThread("new-task",resolveHumanBinding(binding));
  await captureBotReveals(message(text,"new-task"),()=>roster,extract,signal());expect(reveals()).toHaveLength(0);
});
it("fences source deletion during grounding and does not resurrect forgotten canon",async()=>{
  const fact=canon(),job=message("I watched the fictional light by the sea.");
  const extract=Object.assign(async()=>"[]",{ground:async()=>{forgetMemory(ticket,{kind:"record",id:fact.id});return '{"supported":true}';}}) as TextOnlyExtractor;
  await expect(captureBotReveals(job,()=>roster,extract,signal())).rejects.toThrow("MEMORY_REVEAL_REVOKED");
  expect(reveals()).toHaveLength(0);
});

it("keeps an explicit owner-authored unrevealed state authoritative after an observed disclosure",async()=>{
  const fact=canon();
  const manual=writeBotIdentity(ticket,{action:"identity-write",botId:"moss",kind:"reveal-state",key:"owner-choice",expectedVersion:0,text:"Keep this detail unrevealed in the continuity record.",basis:"fiction",audience:"owner-private",canon:{id:fact.id,version:fact.version},revealed:false},roster);
  const job=message();
  expect(await captureBotReveals(job,()=>roster,null,signal())).toMatchObject({status:"partial",written:false});
  expect(reveals()).toHaveLength(1);
  expect(reveals()[0]).toMatchObject({id:manual.id,version:1,text:manual.text});
  expect(JSON.parse(String(reveals()[0].text)).revealed).toBe(false);
  expect(database().prepare("SELECT version,assertion,state FROM memory_records WHERE id=?").all(manual.id)).toEqual([{version:1,assertion:"owner-statement",state:"active"}]);
});
it("rejects a direct thread aliased by two bots before invoking grounding",async()=>{
  canon();
  const aliased={...roster,bots:[...roster.bots,{id:"other",threadId:"private",tasks:[]}]};
  reconcileMemoryRoster(aliased);
  const job=message("I once watched a fictional beacon by the sea."),extract=evaluator(true);
  expect(await captureBotReveals(job,()=>aliased,extract,signal())).toMatchObject({status:"deferred",reason:"reveal-source-ineligible"});
  expect(extract.ground).not.toHaveBeenCalled();
  expect(reveals()).toHaveLength(0);
});
it("stages review-mode disclosure as a candidate without activating private continuity",async()=>{
  const fact=canon(),db=database();
  updateMemoryLearning(db,{reviewMode:true},readMemoryLearning(db).revision);
  expect(await captureBotReveals(message(),()=>roster,null,signal())).toMatchObject({status:"partial",written:true});
  expect(reveals()).toHaveLength(0);
  const rows=db.prepare("SELECT id,version,state,scope_id,text FROM memory_records WHERE kind='reveal-state'").all();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({version:1,state:"candidate",scope_id:fact.scopeId});
  expect(JSON.parse(String(rows[0].text))).toMatchObject({canonId:fact.id,audience:"owner-private",revealed:true});
  expect(db.prepare("SELECT count(*) AS count FROM memory_records WHERE kind='reveal-state' AND state='active'").get()).toEqual({count:0});
  closeDatabase();
  expect(reveals()).toHaveLength(0);
  expect(database().prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(rows[0].id)).toEqual({state:"candidate"});
});

// 25,164 RECEIPTS, ALL SAYING THE SAME THING, EVERY SIXTY SECONDS.
//
// `reveal-source-ineligible` is a verdict about a job's own immutable source
// and the shape of the roster. On the owner's store that verdict had been
// reached 25,164 times and was being re-reached every minute for every one of
// them, for as long as the app ran, with more added on every bot turn. Over
// eleven minutes it completed six and added a hundred and twenty-six.
//
// Backing off is not giving up: the job is still retried. What must not
// happen is a genuinely transient failure inheriting a stuck job's patience,
// so a change of reason puts it back to a minute.
it("waits longer each time the same verdict comes back, and starts over when it changes", () => {
  const at = Date.parse("2026-09-22T12:00:00Z");
  vi.setSystemTime(at);
  const minutes = (r: { retryAt: number }) => Math.round((r.retryAt - at) / 60_000);

  let saved: Parameters<typeof revealRetryAt>[0] = { cursor: "", status: "pending", retryAt: 0 };
  const steps: number[] = [];
  for (let i = 0; i < 8; i++) {
    saved = { ...saved, reason: "reveal-source-ineligible", ...revealRetryAt(saved, "reveal-source-ineligible") };
    steps.push(minutes(saved));
  }
  expect(steps).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);

  // A different reason is a different situation.
  const fresh = revealRetryAt(saved, "reveal-source-budget");
  expect(fresh.attempts).toBe(1);
  expect(Math.round((fresh.retryAt - at) / 60_000)).toBe(1);
  vi.useRealTimers();
});

it("F14 reveals from the authoritative multi-piece turn captured by memory", async () => {
  canon();
  appendMessage("private", { id: "piece", at: 0, role: "bot", kind: "text", text, turnId: "turn" });
  appendMessage("private", { id: "closing", parentId: "piece", at: 1, role: "bot", kind: "text", text: "That is my story.", turnId: "turn", turnTerminal: true });
  const { setActiveLeaf } = await import("../message-db.ts");
  setActiveLeaf("private", "closing");
  const { captureMessage } = await import("./capture.ts");
  const closing = JSON.parse(String(database().prepare("SELECT json FROM messages WHERE id='closing'").get()!.json));
  captureMessage(database(), "private", closing);
  let work; while ((work = claimMemoryJob("fixture"))) publishMemoryWork(work, "fixture", captureWork(work));
  const job = String(database().prepare("SELECT id FROM memory_jobs WHERE source_id=? ORDER BY rowid DESC LIMIT 1").get("message:private:closing")!.id);
  const result = await captureBotReveals(job, () => roster, evaluator(true), signal());
  expect(result, JSON.stringify(result)).toMatchObject({ status: "partial", written: true });
  expect(reveals()[0].text).toContain(text);
});

// T1 (STALLS-FINAL-DESIGN RC-B1): the receipt and the scan mark are written inside transaction(), so under the idle lane's source a writer that
// holds the lock (the root-set VACUUM in RC12) costs the visit the background budget and a DatabaseBusyError, never the handle's 1 s wait.
function holdWriteLock(): DatabaseSync {
  const other = new DatabaseSync(join(DATA_DIR, "messages.db"));
  other.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  return other;
}
// q1025-iobudget: the admission clock is Date.now and no background ticket is granted in a minute's last 5 s (io-budget.ts admit), refused
// before the lock; the held-lock rows pin the clock mid-minute (Date only; the waits are timed with performance.now)
const atMidMinute = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime((Math.floor(Date.now() / 60_000) + 1) * 60_000 + 30_000); };
it("an ineligible job's receipt meets a held lock within the background budget under the idle source (persist)", async () => {
  atMidMinute();
  canon();
  const job = message(text, "room-thread"); // a room's reply: the source is ineligible, so the visit only writes its receipt
  database();
  const other = holdWriteLock();
  try {
    const started = performance.now();
    let caught: unknown;
    try { await ioBudget.withSource("memory-idle", () => captureBotReveals(job, () => roster, null, signal())); } catch (error) { caught = error; }
    const ms = performance.now() - started;
    expect(caught).toBeInstanceOf(DatabaseBusyError);
    expect(isDatabaseBusy(caught)).toBe(true);
    // the background budget (50 ms) gave up, not the 1 s owner budget: 200 ms sat inside a loaded macOS
    // runner's noise (334 ms seen there), 600 ms still tells the two budgets apart
    expect(ms).toBeLessThan(600);
  } finally { other.exec("ROLLBACK"); other.close(); }
  // the lock gone, the same visit writes its receipt
  await ioBudget.withSource("memory-idle", () => captureBotReveals(job, () => roster, null, signal()));
  expect(database().prepare("SELECT 1 AS x FROM memory_scope_bindings WHERE id=?").get(`reveal-capture:${job}`)).toBeTruthy();
});
it("a dirty scan mark meets a held lock within the background budget under the idle source (saveMark)", () => {
  atMidMinute();
  canon();
  message();
  database();
  const other = holdWriteLock();
  try {
    const started = performance.now();
    let caught: unknown;
    try { ioBudget.withSource("memory-idle", () => pendingBotRevealJobs()); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(DatabaseBusyError);
    expect(performance.now() - started).toBeLessThan(600); // background budget, not the 1 s owner budget (see above)
  } finally { other.exec("ROLLBACK"); other.close(); }
});

it("shared wait keeps reveal evidence until the connection recovers",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  canon();
  const job=message("I watched the fictional light by the sea.");
  const extract=evaluator(true);
  extract.learningConnection="fixture";
  const failed=Object.assign(new Error("unavailable"),{status:503});
  const ground=vi.mocked(extract.ground!);
  for(let n=0;n<3;n++)ground.mockRejectedValueOnce(failed);
  for(let n=0;n<4;n++)await captureBotReveals(job,()=>roster,extract,signal());
  expect(reveals()).toHaveLength(0);
  expect(ground).toHaveBeenCalledTimes(3);
  vi.setSystemTime(Date.now()+300_000);
  expect(pendingBotRevealJobs()).toContain(job);
  await captureBotReveals(job,()=>roster,extract,signal());
  expect(reveals()).toHaveLength(1);
});
