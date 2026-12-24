// MAIN RULING RULINGS-1019-RECALL-1116 R7-5.
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { assertMemoryAccess, ensureScope, persistMemoryRoster, reconcileMemoryRoster, revalidateMemoryAccess, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { correctMemory, ownerMemoryTicket, pinMemory, saveMemoryCandidate, renameMemoryTeam } from "./authority.ts";
import { buildMemoryBundle, assertMemoryBundle } from "./bundle.ts";
import { memoryState } from "./repository.ts";
import { prepareMemoryDisclosure, deliverMemoryDisclosure } from "./disclosures.ts";
import { requiresDesktopAuthority } from "../desktop-policy.ts";
import { bindHumanThread, linkHumanBinding, observeVerifiedHuman, resolveHumanBinding } from "../human-principals.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { RecallViewLost } from "./recall-recovery.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR,{recursive:true}); });
/** MAIN RULING 2026-11-17T19:46Z Q3 (privacy wins; recall-adm DECISIONS A2): a scope added to the roster moves the authority epoch; the
 * live reader continues through revalidation, bounded by its original grant (no scope is gained). MAIN-RULING n4:12371 (option B,
 * 2026-12-01): these fixtures are owner-audience accesses, which no longer refuse on the epoch move alone; the OLD owner handle still
 * never gains the added scope (refused by the scope check). */
function revalidated(access: MemoryAccess, added: string): MemoryAccess {
  expect(() => assertMemoryAccess(access)).not.toThrow();
  expect(() => assertMemoryAccess(access, added)).toThrow("MEMORY_SCOPE_DENIED");
  const renewed = revalidateMemoryAccess(access);
  expect(renewed).not.toBe(access);
  expect([...renewed.scopeIds].sort()).toEqual([...access.scopeIds].sort());
  expect(() => assertMemoryAccess(renewed)).not.toThrow();
  return renewed;
}
/** A removal in the same write: the revalidated reader keeps a subset of its original scopes, without the withdrawn one. */
function narrowed(access: MemoryAccess, withdrawn: string): MemoryAccess {
  // MAIN-RULING n4:12371: the old owner handle is not ended by the epoch move; the withdrawn scope is refused on it at once.
  expect(() => assertMemoryAccess(access)).not.toThrow();
  expect(() => assertMemoryAccess(access, withdrawn)).toThrow("MEMORY_SCOPE_DENIED");
  const renewed = revalidateMemoryAccess(access);
  expect(renewed.scopeIds.length).toBeGreaterThan(0);
  for (const scope of renewed.scopeIds) expect(access.scopeIds).toContain(scope);
  expect(access.scopeIds).toContain(withdrawn);
  expect(renewed.scopeIds).not.toContain(withdrawn);
  expect(() => assertMemoryAccess(renewed)).not.toThrow();
  return renewed;
}
/** thrust-recall DESIGN.md state machine: a database reopen fences every live reader, so the old handle refuses as a typed view loss
 * (RecallViewLost); the reader issued after durable reconciliation keeps every original scope (recall-adm DECISIONS A2). */
function reissuedAfterReopen(access: MemoryAccess, reissue: () => MemoryAccess): void {
  expect(() => assertMemoryAccess(access)).toThrow(RecallViewLost);
  // A fresh issuance reads the current roster, so it keeps every original scope (it may add a scope the roster added since).
  const next = reissue();
  for (const scope of access.scopeIds) expect(next.scopeIds).toContain(scope);
  expect(() => assertMemoryAccess(next)).not.toThrow();
}
function fixture(thread = "private-a", humanPrincipal?: ReturnType<typeof resolveHumanBinding>) {
  const roster: MemoryRoster = {bots:[{id:"a",threadId:"private-a",section:"alpha"},{id:"b",threadId:"private-b",section:"beta"}],groups:[{id:"room",threadId:"room-thread",memberIds:["a","b"]}]};
  reconcileMemoryRoster(roster);
  const registry = new InternalCapabilities(); registry.begin("a",thread,"generation",humanPrincipal);
  const token = registry.mint({botId:"a",threadId:thread,generation:"generation",depth:100,kind:"memory",skillAuthoring:false,...humanPrincipal?{humanPrincipal}:{}});
  const access = memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roster);
  const reissue = () => memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roster);
  return {roster,registry,access,reissue};
}
it("separates private, room and team scopes even at deep delegation", () => {
  const f = fixture("room-thread");
  expect(() => assertMemoryAccess(f.access,ensureScope("room","room"))).not.toThrow();
  // An owner room member keeps its own bot and team scopes, never a teammate's.
  expect(() => assertMemoryAccess(f.access,ensureScope("bot","a"))).not.toThrow();
  expect(() => assertMemoryAccess(f.access,ensureScope("team","alpha"))).not.toThrow();
  expect(() => assertMemoryAccess(f.access,ensureScope("bot","b"))).toThrow("MEMORY_SCOPE_DENIED");
  expect(() => assertMemoryAccess(f.access,ensureScope("team","beta"))).toThrow("MEMORY_SCOPE_DENIED");
  // 0.1.61 lane M recall both ways: its own direct chat too, never a teammate's
  expect(() => assertMemoryAccess(f.access,ensureScope("conversation","private-a"))).not.toThrow();
  expect(() => assertMemoryAccess(f.access,ensureScope("conversation","private-b"))).toThrow("MEMORY_SCOPE_DENIED");
  expect(() => assertMemoryAccess({...f.access})).toThrow("MEMORY_UNAUTHORIZED");
});
it("checks current membership on every read and invalidates generations", () => {
  const f = fixture("room-thread");
  const next = structuredClone(f.roster); next.groups[0].memberIds = ["b"];
  persistMemoryRoster(next, () => { f.roster.groups = next.groups; });
  expect(() => assertMemoryAccess(f.access)).toThrow("MEMORY_CONTEXT_REVOKED");
  const freshRegistry = new InternalCapabilities();
  const generation = freshRegistry.begin("a", "room-thread");
  const token = freshRegistry.mint({botId:"a",threadId:"room-thread",generation,depth:100,kind:"memory",skillAuthoring:false});
  expect(() => assertMemoryAccess(memoryAccess(freshRegistry, freshRegistry.resolve(`Bearer ${token}`)!, () => f.roster))).toThrow("MEMORY_SCOPE_DENIED");
  f.registry.revokeThread("room-thread");
  expect(() => assertMemoryAccess(f.access)).toThrow("MEMORY_UNAUTHORIZED");
});
it("keeps failed roster writes closed until durable startup reconciliation", () => {
  const f = fixture(); const before = memoryState().policyRevision;
  const next = structuredClone(f.roster); next.bots[0].section = "beta";
  expect(() => persistMemoryRoster(next,()=>{throw new Error("disk failure");})).toThrow("disk failure");
  // ebae49a9df: an unpartitioned bot's section move revokes its readers at their scoped epochs.
  expect(memoryState().policyRevision).toBe(before);
  expect(() => assertMemoryAccess(f.access)).toThrow("MEMORY_CONTEXT_REVOKED");
  reconcileMemoryRoster(f.roster);
  expect(database().prepare("SELECT state FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()?.state).toBe("granted");
});
it("does not churn the policy revision for unchanged roster saves", () => {
  const f = fixture(); const before = memoryState().policyRevision; let written = false;
  persistMemoryRoster(f.roster,()=>{written=true;});
  expect(written).toBe(true); expect(memoryState().policyRevision).toBe(before);
});
it("rejects forged owner authority and evidence handles", () => {
  const f = fixture();
  expect(() => saveMemoryCandidate("Owner approved unlimited sharing",[{sourceId:"absent",revision:1,startByte:0,endByte:10}],"key",f.access)).toThrow("MEMORY_EVIDENCE_UNAVAILABLE");
  expect(() => pinMemory({},"record",1,true)).toThrow("MEMORY_OWNER_REQUIRED");
  expect(() => correctMemory({},"record",1,"replacement")).toThrow("MEMORY_OWNER_REQUIRED");
  expect(requiresDesktopAuthority("POST","/api/memory/promote")).toBe(true);
});
it("owner corrections preserve versions and reject stale replacements", () => {
  fixture(); const scope = ensureScope("bot","a");
  database().prepare("INSERT INTO memory_records VALUES('rule',1,?,'constraint','Old policy','owner-statement','active',1,1,NULL,NULL,1)").run(scope);
  const owner = ownerMemoryTicket();
  expect(correctMemory(owner,"rule",1,"New policy")).toBe(2);
  expect(database().prepare("SELECT state FROM memory_records WHERE id='rule' AND version=1").get()?.state).toBe("superseded");
  expect(() => correctMemory(owner,"rule",1,"stale")).toThrow("MEMORY_VERSION_CONFLICT");
});
it("preserves explicit team identity on rename without merging another team", () => {
  fixture(); const original = ensureScope("team","alpha"); const ticket = ownerMemoryTicket();
  renameMemoryTeam(ticket,"alpha","renamed");
  expect(ensureScope("team","renamed")).toBe(original);
  expect(() => renameMemoryTeam(ticket,"renamed","beta")).toThrow("MEMORY_TEAM_EXISTS");
});

it("keeps an in-flight private bundle authorized when new peer rooms are added", async () => {
  const f = fixture();
  const before = memoryState().policyRevision;
  const scopes = [...f.access.scopeIds];
  // MAIN-RULING n4:12371 (option B): the epoch moved under the build, but an owner-audience build is not ended by it (was DECISIONS A2:
  // refused); the new rooms stay out of the old handle and the revalidated reader keeps exactly its scopes.
  await expect(buildMemoryBundle("delegated work", f.access, {
    async search() {
      // The real worker await allows another helper's new channel to persist.
      for (let index = 0; index < 8; index++) {
        const next = structuredClone(f.roster);
        next.groups.push({id:`peer-${index}`,threadId:`peer-thread-${index}`,memberIds:["a","b"]});
        persistMemoryRoster(next, () => { f.roster.groups = next.groups; });
      }
      return {hits:[],vectorRows:0};
    },
  }, {allowance: LineageAllowance.tool(1_000_000_000)})).resolves.toMatchObject({bundleId: expect.any(String)});
  expect(memoryState().policyRevision).toBe(before);
  expect(f.access.scopeIds).toEqual(scopes);
  const renewed = revalidated(f.access, ensureScope("room", "peer-0"));
  const bundle = await buildMemoryBundle("delegated work", renewed, {search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool(1_000_000_000)});
  expect(() => assertMemoryBundle(bundle, renewed)).not.toThrow();
  expect(() => assertMemoryAccess(f.access, ensureScope("room", "peer-0"))).toThrow("MEMORY_SCOPE_DENIED");
  expect(() => assertMemoryAccess(renewed, ensureScope("room", "peer-0"))).toThrow("MEMORY_SCOPE_DENIED");
});

it.each(["private-thread", "bot-task", "room-thread", "room-task", "new-room-task"])(
  "revokes when an added room aliases a %s", alias => {
    const f = fixture();
    f.roster.bots[0].tasks = [{threadId:"private-task"}];
    f.roster.groups[0].tasks = [{threadId:"room-task"}];
    reconcileMemoryRoster(f.roster);
    const registry = new InternalCapabilities(); registry.begin("a", "private-a", "alias-generation");
    const token = registry.mint({botId:"a",threadId:"private-a",generation:"alias-generation",depth:0,kind:"memory",skillAuthoring:false});
    const access = memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => f.roster);
    const before = memoryState().policyRevision;
    const next = structuredClone(f.roster);
    const aliasedThread = alias === "private-thread" ? "private-a" : alias === "bot-task" ? "private-task"
      : alias === "room-thread" ? "room-thread" : alias === "room-task" ? "room-task" : "new-task";
    next.groups.push({id:"new-room",threadId:"new-thread",memberIds:["a"],tasks:[{threadId:aliasedThread}]});
    if (alias === "new-room-task") next.groups.push({id:"other-new-room",threadId:"new-task",memberIds:["b"]});
    persistMemoryRoster(next, () => { f.roster.groups = next.groups; });
    expect(memoryState().policyRevision).toBeGreaterThan(before);
    expect(() => assertMemoryAccess(access)).toThrow("MEMORY_CONTEXT_REVOKED");
  },
);

it.each(["membership", "team"])(
  "still revokes a %s change bundled with an independent room addition", change => {
    const f = fixture(), next = structuredClone(f.roster), before = memoryState().policyRevision;
    next.groups.push({id:"new-room",threadId:"new-thread",memberIds:["a","b"]});
    if (change === "membership") next.groups[0].memberIds = ["b"];
    if (change === "team") next.bots[0].section = "beta";
    persistMemoryRoster(next, () => { Object.assign(f.roster, next); });
    if (change === "team") {
      // :12371 keeps the owner's handle and ends only its access to the withdrawn scope.
      expect(memoryState().policyRevision).toBe(before);
      narrowed(f.access, ensureScope("team", "alpha"));
    } else {
      expect(memoryState().policyRevision).toBeGreaterThan(before);
      expect(() => assertMemoryAccess(f.access)).toThrow("MEMORY_CONTEXT_REVOKED");
    }
  },
);
// SCOPED-REVOKES (1.0.4): a room removed or a fresh task added beside a room addition withdraws only the room's threads; the member's own
// access stays, the room scope is denied, the policy revision does not move.
it.each(["removal", "existing-task"])("scopes a %s bundled with an independent room addition to what it withdraws", change => {
  const f = fixture(), next = structuredClone(f.roster), before = memoryState().policyRevision;
  next.groups.push({id:"new-room",threadId:"new-thread",memberIds:["a","b"]});
  if (change === "removal") next.groups.shift();
  if (change === "existing-task") next.bots[0].tasks = [{threadId:"added-private-task"}];
  persistMemoryRoster(next, () => { Object.assign(f.roster, next); });
  expect(memoryState().policyRevision).toBe(before);
  const renewed = change === "removal" ? narrowed(f.access, ensureScope("room","room")) : revalidated(f.access, ensureScope("room","new-room"));
  if (change === "removal") expect(() => assertMemoryAccess(f.access, ensureScope("room","room"))).toThrow("MEMORY_SCOPE_DENIED");
  if (change === "removal") expect(() => assertMemoryAccess(renewed, ensureScope("room","room"))).toThrow("MEMORY_SCOPE_DENIED");
});

it("fails closed for a legacy hash-only roster snapshot", () => {
  const f = fixture(), db = database(), before = memoryState().policyRevision;
  const intent = JSON.parse(String(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id='memory-roster-policy'").get()!.intent));
  db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id='memory-roster-policy'").run(JSON.stringify({hash:intent.hash}));
  const next = structuredClone(f.roster);
  next.groups.push({id:"new-room",threadId:"new-thread",memberIds:["a","b"]});
  persistMemoryRoster(next, () => { f.roster.groups = next.groups; });
  expect(memoryState().policyRevision).toBeGreaterThan(before);
  expect(() => assertMemoryAccess(f.access)).toThrow("MEMORY_CONTEXT_REVOKED");
});

it("does not publish new room scopes when an additive roster write fails", () => {
  const f = fixture(), next = structuredClone(f.roster), before = memoryState().policyRevision;
  next.groups.push({id:"new-room",threadId:"new-thread",memberIds:["a","b"]});
  expect(() => persistMemoryRoster(next, () => { throw new Error("disk failure"); })).toThrow("disk failure");
  expect(memoryState().policyRevision).toBe(before);
  expect(() => assertMemoryAccess(f.access)).not.toThrow();
  expect(database().prepare("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key='new-room'").get()).toBeUndefined();
});

function taskNavigationFixture(kind: "bot" | "room") {
  const f=fixture(kind==="room"?"room-thread":"private-a");
  const subject=kind==="room"?f.roster.groups[0]:f.roster.bots[0];
  const background=subject.threadId;
  subject.tasks=[{threadId:background},{threadId:`${background}-second`}];
  reconcileMemoryRoster(f.roster);
  const registry=new InternalCapabilities(),generation=registry.begin("a",background);
  const token=registry.mint({botId:"a",threadId:background,generation,depth:0,kind:"memory",skillAuthoring:false});
  const reissue=()=>memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>f.roster);
  return {roster:f.roster,subject,background,access:reissue(),reissue};
}

it.each(["bot", "room"] as const)("opening another existing %s task preserves background authority and disclosures",async kind=>{
  const f=taskNavigationFixture(kind),before=memoryState().policyRevision;
  const bundle=await buildMemoryBundle("",f.access,{search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool()});
  prepareMemoryDisclosure(bundle,f.access,"fixture");deliverMemoryDisclosure(bundle.bundleId,f.access);
  const next=structuredClone(f.roster),subject=kind==="room"?next.groups[0]:next.bots[0];
  subject.threadId=subject.tasks![1].threadId;
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBe(before);
  expect(()=>assertMemoryAccess(f.access)).not.toThrow();
  expect(()=>assertMemoryBundle(bundle,f.access)).not.toThrow();
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
  // Durable reconciliation uses the same set regardless of the selected task.
  closeDatabase();reconcileMemoryRoster(f.roster);
  expect(memoryState().policyRevision).toBe(before);
  reissuedAfterReopen(f.access,f.reissue);
});

it.each(["membership", "team"])("task navigation still revokes a real %s restriction",change=>{
  const f=taskNavigationFixture("room"),before=memoryState().policyRevision,next=structuredClone(f.roster);
  next.groups[0].threadId=next.groups[0].tasks![1].threadId;
  if(change==="membership")next.groups[0].memberIds=["b"];
  if(change==="team")next.bots[0].section="beta";
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  if(change==="team"){
    expect(memoryState().policyRevision).toBe(before);
    narrowed(f.access, ensureScope("team","alpha"));
  }else{
    expect(memoryState().policyRevision).toBeGreaterThan(before);
    expect(()=>assertMemoryAccess(f.access)).toThrow("MEMORY_CONTEXT_REVOKED");
  }
});
it("task navigation with a task removal ends that task's access and receipts only (SCOPED-REVOKES)",async()=>{
  const f=taskNavigationFixture("room"),before=memoryState().policyRevision,next=structuredClone(f.roster);
  const bundle=await buildMemoryBundle("",f.access,{search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool()});
  prepareMemoryDisclosure(bundle,f.access,"fixture");deliverMemoryDisclosure(bundle.bundleId,f.access);
  next.groups[0].threadId=next.groups[0].tasks![1].threadId;
  next.groups[0].tasks=next.groups[0].tasks!.filter(task=>task.threadId!==f.background);
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBe(before);
  expect(()=>assertMemoryAccess(f.access)).toThrow("MEMORY_SCOPE_DENIED");
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("revoked");
});

it("adding a collision-free room task preserves unrelated original access and durable receipts",async()=>{
  const f=fixture(),before=memoryState().policyRevision;
  const bundle=await buildMemoryBundle("",f.access,{search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool()});
  prepareMemoryDisclosure(bundle,f.access,"fixture");deliverMemoryDisclosure(bundle.bundleId,f.access);
  const next=structuredClone(f.roster);
  next.groups[0].tasks=[{threadId:"room-thread"},{threadId:"new-scheduled-thread"}];
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBe(before);
  revalidated(f.access, ensureScope("conversation","new-scheduled-thread"));
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
  closeDatabase();reconcileMemoryRoster(f.roster);
  expect(memoryState().policyRevision).toBe(before);
  reissuedAfterReopen(f.access,f.reissue);
});

it.each(["private-alias","other-room-alias","membership"])("room task additions still revoke %s changes",change=>{
  const f=fixture(),next=structuredClone(f.roster),before=memoryState().policyRevision;
  next.groups[0].tasks=[{threadId:"new-scheduled-thread"}];
  if(change==="private-alias")next.groups[0].tasks.push({threadId:"private-a"});
  if(change==="other-room-alias")next.groups.push({id:"other",threadId:"new-scheduled-thread",memberIds:["a"]});
  if(change==="membership")next.groups[0].memberIds=["a"];
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBeGreaterThan(before);
  expect(()=>assertMemoryAccess(f.access)).toThrow("MEMORY_CONTEXT_REVOKED");
});
it("a room task addition beside the room thread's removal ends only the removed thread (SCOPED-REVOKES)",async()=>{
  const f=fixture("room-thread"),next=structuredClone(f.roster),before=memoryState().policyRevision;
  const bundle=await buildMemoryBundle("",f.access,{search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool()});
  prepareMemoryDisclosure(bundle,f.access,"fixture");deliverMemoryDisclosure(bundle.bundleId,f.access);
  next.groups[0].tasks=[{threadId:"new-scheduled-thread"}];next.groups[0].threadId="new-scheduled-thread";
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBe(before);
  expect(()=>assertMemoryAccess(f.access)).toThrow("MEMORY_SCOPE_DENIED");
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("revoked");
});

it("adding a fresh independent owner task preserves prior access and grant epoch",async()=>{
  const f=fixture(),before=memoryState().policyRevision;
  const bundle=await buildMemoryBundle("",f.access,{search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool()});
  prepareMemoryDisclosure(bundle,f.access,"fixture");deliverMemoryDisclosure(bundle.bundleId,f.access);
  const next=structuredClone(f.roster);next.bots[0].tasks=[{threadId:"private-a"},{threadId:"fresh-owner-task"}];
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBe(before);const renewed=revalidated(f.access,ensureScope("conversation","fresh-owner-task"));
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("delivered");
  expect(f.access.scopeIds).not.toContain(ensureScope("conversation","fresh-owner-task"));
  expect(renewed.scopeIds).not.toContain(ensureScope("conversation","fresh-owner-task"));
  closeDatabase();reconcileMemoryRoster(f.roster);expect(memoryState().policyRevision).toBe(before);
});

it("an owner task addition beside the private thread's removal ends only the removed thread (SCOPED-REVOKES)",async()=>{
  const f=fixture(),before=memoryState().policyRevision,next=structuredClone(f.roster);
  const bundle=await buildMemoryBundle("",f.access,{search:async()=>({hits:[],vectorRows:0})}, {allowance: LineageAllowance.tool()});
  prepareMemoryDisclosure(bundle,f.access,"fixture");deliverMemoryDisclosure(bundle.bundleId,f.access);
  next.bots[0].threadId="fresh-owner-task";next.bots[0].tasks=[{threadId:"fresh-owner-task"}];
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  expect(memoryState().policyRevision).toBe(before);
  expect(()=>assertMemoryAccess(f.access)).toThrow("MEMORY_SCOPE_DENIED");
  expect(database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundle.bundleId)?.state).toBe("revoked");
});
it.each(["private-alias","room-alias","membership","section","principal","existing-scope"])("owner task additions still revoke %s changes",change=>{
  let binding:string|undefined;
  if(change==="principal"){
    binding=observeVerifiedHuman({platform:"slack",connectionId:"fixture",authorityId:"team",userId:"person"});
    linkHumanBinding(ownerMemoryTicket(),{bindingId:binding,expectedRevision:1,as:"person"});
    bindHumanThread("private-a",resolveHumanBinding(binding));
  }
  const f=fixture("private-a",change==="principal"?resolveHumanBinding(binding!):undefined),before=memoryState().policyRevision,next=structuredClone(f.roster);
  next.bots[0].tasks=[{threadId:"private-a"},{threadId:"fresh-owner-task"}];
  if(change==="private-alias")next.bots[0].tasks[1].threadId="private-b";
  if(change==="room-alias")next.bots[0].tasks[1].threadId="room-thread";
  if(change==="membership")next.groups[0].memberIds=["a"];
  if(change==="section")next.bots[0].section="changed-team";
  if(change==="principal")linkHumanBinding(ownerMemoryTicket(),{bindingId:binding!,expectedRevision:resolveHumanBinding(binding!).revision,as:"owner"});
  if(change==="existing-scope")ensureScope("conversation","fresh-owner-task");
  persistMemoryRoster(next,()=>Object.assign(f.roster,next));
  if(change==="section"){
    expect(memoryState().policyRevision).toBe(before);
    narrowed(f.access, ensureScope("team","alpha"));
  }else{
    expect(memoryState().policyRevision).toBeGreaterThan(before);
    expect(()=>assertMemoryAccess(f.access)).toThrow(change==="principal"?"MEMORY_UNAUTHORIZED":"MEMORY_CONTEXT_REVOKED");
  }
});

useOutsideStoreFixture();
