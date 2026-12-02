import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { isMemoryOverviewQuery, selectMemoryEvidence } from "./relevance.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { searchMemory } from "./search.ts";
import { buildMemoryBundle, hydrateMemoryRecord } from "./bundle.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});});

it("requires an exact opaque reference rather than a nearby topic or identifier prefix",()=>{
  const rows=[{text:"Incident retention_bucket_20 has a recovery note.",similarity:0.99},{text:"The retention policy is thirty days.",similarity:0.9}];
  expect(selectMemoryEvidence("Show retention_bucket_2.",rows)).toEqual([]);
  const exact={text:"retention_bucket_2 is the approved recovery location.",similarity:0.3};
  expect(selectMemoryEvidence("Show retention_bucket_2.",[...rows,exact])).toEqual([exact]);
  expect(selectMemoryEvidence("Find incident INC-431.",[{text:"INC-432 is closed.",similarity:0.99}])).toEqual([]);
});

it("retains multiple supported query facets and discards weak unrelated semantic neighbors",()=>{
  const schedule={text:"Recovery snapshots are made nightly.",similarity:0.92};
  const retention={text:"Snapshots are retained for thirty days.",similarity:0.48};
  const inventory={text:"Office inventory has an ordinary administrative note.",similarity:0.2};
  expect(selectMemoryEvidence("How often are recovery snapshots made and how long are snapshots retained?",[schedule,retention,inventory])).toEqual([schedule,retention]);
});

it("does not treat the existing policy as proof of an approved replacement",()=>{
  const original={text:"Documents require two reviewers.",similarity:0.96};
  expect(selectMemoryEvidence("What approved replacement exists for the document review policy?",[original])).toEqual([]);
  expect(selectMemoryEvidence("Replace the document review policy with one reviewer.",[original])).toEqual([original]);
});

it("keeps real positive counterevidence despite a user's negated premise and keeps source denials attributed",()=>{
  const positive={text:"The board approved a replacement requiring one reviewer.",similarity:0.8};
  const negative={text:"No replacement for the review policy was approved.",similarity:0.78};
  const original={text:"The review policy requires two reviewers.",similarity:0.95};
  expect(selectMemoryEvidence("Nobody approved a new policy. Which replacement did the board approve?",[original,positive])).toEqual([positive]);
  expect(selectMemoryEvidence("What approved replacement exists?",[negative])).toEqual([negative]);
});

it("preserves independent multilingual semantic evidence and honest keyword-only fallback",()=>{
  const semantic={text:"Snapshots run every night.",similarity:0.12};
  expect(selectMemoryEvidence("สำรองข้อมูลเมื่อใด",[semantic])).toEqual([semantic]);
  const lexical={text:"Nightly backup retention is thirty days.",lexical:true};
  expect(selectMemoryEvidence("backup retention",[lexical])).toEqual([lexical]);
});

it("applies the same optional gate to canonical search and bundle while preserving pins and explicit get",async()=>{
  const roster={bots:[{id:"bot",threadId:"thread"}],groups:[]};reconcileMemoryRoster(roster);
  const scope=ensureScope("bot","bot");
  database().prepare("INSERT INTO memory_records VALUES('rule',1,?,'fact','The existing policy requires two reviewers.','owner-statement','active',0,1,NULL,NULL,1)").run(scope);
  const registry=new InternalCapabilities(),generation=registry.begin("bot","thread"),token=registry.mint({botId:"bot",threadId:"thread",generation,depth:0,kind:"memory",skillAuthoring:false});
  const access=memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roster);
  const bridge={search:async()=>({hits:[{id:"rule",version:1,score:0.032,similarity:0.95}],vectorRows:1})};
  const query="What approved replacement exists?";
  expect((await searchMemory(query,access,bridge, {allowance: LineageAllowance.tool(1_000_000_000)})).hits).toEqual([]);
  expect((await buildMemoryBundle(query,access,bridge, {allowance: LineageAllowance.tool()})).evidence).toEqual([]);
  expect(hydrateMemoryRecord("rule",1,access, {allowance: LineageAllowance.tool(1_000_000_000)}).text).toContain("two reviewers");
  database().prepare("UPDATE memory_records SET owner_pinned=1 WHERE id='rule'").run();
  expect((await buildMemoryBundle(query,access,bridge, {allowance: LineageAllowance.tool()})).pinned.map(record=>record.id)).toEqual(["rule"]);
});


it("treats topic-free scope overviews as listings without admitting topical queries",()=>{
  const rule={text:"Operator notes redact account secrets.",similarity:-0.03};
  for(const query of ["List our active constraints", "นโยบายปัจจุบันมีอะไรบ้าง", "当前规则有哪些"]){
    expect(isMemoryOverviewQuery(query)).toBe(true);
    expect(selectMemoryEvidence(query,[rule])).toEqual([rule]);
  }
  for(const query of ["What is the current policy for overseas shipping?", "Show the rules for orbital flight", "Which replacement was approved?"]){expect(isMemoryOverviewQuery(query)).toBe(false);}
});

it("distinguishes rules governing changes from evidence of an adopted replacement",()=>{
  const rule={text:"Database migration requires a recovery checkpoint.",similarity:0.8};
  expect(selectMemoryEvidence("What is the current rule for database migration?",[rule])).toEqual([rule]);
  const conditional={text:"Sessions are reset when account permissions change.",similarity:0.9};
  expect(selectMemoryEvidence("What approved replacement exists?",[conditional])).toEqual([]);
  const approved={text:"The revised policy was adopted as the replacement last week.",similarity:0.7};
  expect(selectMemoryEvidence("What approved replacement exists?",[conditional,approved])).toEqual([approved]);
});

it("does not use missing-decision audit annotations as procedural evidence",()=>{
  const note={text:"Warehouse stocktake entry 42. No approval decision was documented.",similarity:0.96};
  const rule={text:"Compare earlier decisions with the active requirements before acting.",similarity:0.8};
  expect(selectMemoryEvidence("How do we compare earlier decisions with active requirements?",[note,rule])).toEqual([rule]);
  expect(selectMemoryEvidence("Was any approval decision documented?",[note])).toEqual([note]);
  const negative={text:"Do not grant access without approval.",similarity:0.8};
  expect(selectMemoryEvidence("What approval is required to grant access?",[negative])).toEqual([negative]);
});

// A date is a date, never a file path: "/05/23" inside 2023/05/23 must not become a reference every hit has to contain.
const DATE_QUERIES=["What did I say on 2026/11/20?","What did I say on 20/11/2026?","What did I say on 11/20/26?","What did I say on 2026-11-20 or 2026/11/20, about shipping?"];
it("never treats a calendar date in the query as a path reference (selection)",()=>{
  const hit={text:"I told the team the shipping review is on Friday.",similarity:0.8};
  for(const query of DATE_QUERIES)expect(selectMemoryEvidence(query+" shipping review",[hit]),query).toEqual([hit]);
  // real path references still bind
  expect(selectMemoryEvidence("Show /srv/data/config.",[hit])).toEqual([]);
  expect(selectMemoryEvidence("Show /srv/data/config on 2026/11/20.",[hit])).toEqual([]);
  const withPath={text:"The config lives at /srv/data/config for shipping review.",similarity:0.3};
  expect(selectMemoryEvidence("Show /srv/data/config on 2026/11/20.",[hit,withPath])).toEqual([withPath]);
});

// Each (hit kind x surface) is its own test so an early failure cannot hide a later surface. A hit with no similarity is a words-only (BM25) hit.
for(const kind of ["vector","bm25"] as const)for(const surface of ["searchMemory","buildMemoryBundle"] as const){
  it(`a dated recall query still returns the ${kind} hit through ${surface} (real search path)`,async()=>{
    const roster={bots:[{id:"bot",threadId:"thread"}],groups:[]};reconcileMemoryRoster(roster);
    const scope=ensureScope("bot","bot");
    database().prepare("INSERT INTO memory_records VALUES('said',1,?,'fact','I told the team the shipping review is on Friday.','owner-statement','active',0,1,NULL,NULL,1)").run(scope);
    const registry=new InternalCapabilities(),generation=registry.begin("bot","thread"),token=registry.mint({botId:"bot",threadId:"thread",generation,depth:0,kind:"memory",skillAuthoring:false});
    const access=memoryAccess(registry,registry.resolve(`Bearer ${token}`)!,()=>roster);
    const bridge={search:async()=>({hits:[{id:"said",version:1,score:0.032,...kind==="vector"?{similarity:0.9}:{}}],vectorRows:kind==="vector"?1:0})};
    for(const query of DATE_QUERIES){
      const text=query+" shipping review";
      const ids=surface==="searchMemory"
        ?(await searchMemory(text,access,bridge,{allowance:LineageAllowance.tool(1_000_000_000)})).hits.map(hit=>hit.id)
        :(await buildMemoryBundle(text,access,bridge,{allowance:LineageAllowance.tool()})).evidence.map(hit=>hit.id);
      expect(ids,query).toEqual(["said"]);
      // ASTRA :10221: the ids above can also come from the recent-scan fallback, which finds this record by its words. A historical search skips
      // that scan, so the hit can only have come through the bridge's list: its retention by the date-query rules is what is asserted here.
      if(surface==="buildMemoryBundle"&&kind==="vector"){
        // buildMemoryBundle takes no historical switch, so its bridge-only case is a record the recent scan cannot find: its text shares no word
        // with the question, so only the bridge's list (the meaning search) can bring it, and the date-query rules must keep it.
        database().prepare("INSERT OR REPLACE INTO memory_records VALUES('idea',1,?,'fact','Quarterly crew planning call is set for Friday.','owner-statement','active',0,1,NULL,NULL,1)").run(scope);
        const ideaBridge={search:async()=>({hits:[{id:"idea",version:1,score:0.032,similarity:0.9}],vectorRows:1})};
        const only=(await buildMemoryBundle(text,access,ideaBridge,{allowance:LineageAllowance.tool()})).evidence.map(hit=>hit.id);
        expect(only,`${query} (bundle, bridge only)`).toContain("idea");
        database().prepare("DELETE FROM memory_records WHERE id='idea'").run();
      }
      if(surface==="buildMemoryBundle"&&kind==="bm25"){
        // ASTRA :10459: the recent scan finds "said" by its words, so the ids above prove nothing about the bridge's word hit. A record the word
        // index has taken (an indexed receipt) is not the scan's to find, so here only the bridge's list can bring it: the date-query rules must keep it.
        database().prepare("INSERT INTO memory_projection_receipts VALUES('said',1,1,'indexed','unavailable',NULL)").run();
        try{
          const only=(await buildMemoryBundle(text,access,bridge,{allowance:LineageAllowance.tool()})).evidence.map(hit=>hit.id);
          expect(only,`${query} (bundle, bm25 bridge only)`).toEqual(["said"]);
        }finally{database().prepare("DELETE FROM memory_projection_receipts WHERE record_id='said'").run();}
      }
      if(surface==="searchMemory"){
        const bridged=(await searchMemory(text,access,bridge,{allowance:LineageAllowance.tool(1_000_000_000),historical:true})).hits;
        expect(bridged.map(hit=>hit.id),`${query} (bridge only)`).toEqual(["said"]);
        if(kind==="vector")expect(bridged[0].similarity,`${query} (bridge only)`).toBe(0.9);
      }
    }
  });
}
