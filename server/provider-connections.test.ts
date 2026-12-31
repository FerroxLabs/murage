import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { PROVIDER_PRESETS, mutateProviderBank, parseProviderBank } from "../electron/provider-connections.mjs";
import { normalizeProviderModels, ProviderConnectionsService } from "./provider-connections.ts";
import { parseConfigPatch, stripWorkspaceCredentialEnv } from "./config.ts";
import type { ProviderPreset } from "../shared/provider-connections.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
const roots:string[]=[];afterEach(()=>{roots.splice(0).forEach(root=>removeTempDirSync(root));});
function fixture(preset:ProviderPreset="openai",now?:()=>number) {
 const cacheDir=mkdtempSync(join(tmpdir(),"provider-catalog-"));roots.push(cacheDir);let sequence=0;
 let bank=JSON.stringify(mutateProviderBank("[]",{action:"create",preset,key:preset==="flux"?"sk-flux-fixture-key-private":"fixture-key-private"},()=>`record-${++sequence}`));
 const fetcher=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({data:[{id:preset==="anthropic"?"claude-sonnet-test":"gpt-5-test",name:"Fixture model"}]})));
 const make=()=>new ProviderConnectionsService({readBank:()=>bank,cacheDir,fetch:fetcher,now});const service=make();const id=parseProviderBank(bank)[0]!.id;
 return{cacheDir,service,fetcher,id,make,bank:()=>bank,setBank:(next:string)=>{bank=next;},mutate:async(input:unknown)=>{const before=bank;bank=JSON.stringify(mutateProviderBank(bank,input,()=>`record-${++sequence}`));await service.changed(before,bank);}};
}
it("binds ten presets to fixed issuer endpoints, never arbitrary caller URLs",()=>{
 expect(Object.keys(PROVIDER_PRESETS)).toHaveLength(10);
 expect(PROVIDER_PRESETS.google).toEqual({label:"Google",baseUrl:"https://generativelanguage.googleapis.com/v1beta/openai",catalogUrl:"https://generativelanguage.googleapis.com/v1beta/openai/models",protocol:"openai"});
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"openai",key:`AIza${"k".repeat(35)}`},()=>"fixture")).toThrow("does not match the AI service");
 expect(mutateProviderBank("[]",{action:"create",preset:"google",key:`AIza${"k".repeat(35)}`},()=>"fixture")[0]).toMatchObject({preset:"google",label:"Google"});
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"openai",key:"sk-proj-fixture-key-private",url:"https://untrusted.invalid"},()=>"fixture")).toThrow("Only an AI service");
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"openrouter",key:"sk-proj-fixture-key-private"},()=>"fixture")).toThrow("does not match the AI service");
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"openai",key:"sk-admin-fixture-key-private"},()=>"fixture")).toThrow("not an admin key");
});
it("keeps distinct named accounts and excludes every key from public snapshots",async()=>{
 const f=fixture();await f.mutate({action:"create",preset:"openai",label:"Second account",key:"another-fixture-private-key"});expect(f.service.list()).toHaveLength(2);
 expect(f.service.list()[0]!.id).not.toBe(f.service.list()[1]!.id);expect(JSON.stringify(f.service.list())).not.toContain("private");expect(f.fetcher).not.toHaveBeenCalled();
});
it("requires current revisions, retains native labels and notifies only changed security routes",async()=>{
 const f=fixture(),first=f.service.list()[0]!,listener=vi.fn();f.service.subscribe(listener);
 await f.mutate({action:"update",id:f.id,revision:first.revision,label:"New account label"});expect(f.service.resolve(f.id)?.label).toBe("New account label");expect(f.service.list()[0]!.revision).toBe(first.revision);expect(listener).toHaveBeenLastCalledWith([]);
 await f.mutate({action:"update",id:f.id,revision:first.revision,key:"replacement-private-key"});expect(f.service.isCurrent(f.id,first.revision)).toBe(false);expect(listener).toHaveBeenLastCalledWith([f.id]);
 await expect(f.mutate({action:"remove",id:f.id,revision:first.revision})).rejects.toThrow("changed");
});
it("reads scoped catalog metadata only from the chosen provider with bounded no-redirect requests",async()=>{
 for(const preset of Object.keys(PROVIDER_PRESETS) as (keyof typeof PROVIDER_PRESETS)[]){const f=fixture(preset);await f.service.refresh(f.id);expect(f.fetcher.mock.calls[0]![0]).toBe(PROVIDER_PRESETS[preset].catalogUrl);expect(f.fetcher.mock.calls[0]![1]?.redirect).toBe("error");expect(f.fetcher.mock.calls[0]![1]?.method).toBeUndefined();expect(f.fetcher).toHaveBeenCalledOnce();}
});
it("uses Anthropic auth and safe bounded cursor pagination",async()=>{
 const f=fixture("anthropic");f.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({data:[{id:"claude-first"}],has_more:true,last_id:"first/id"}))).mockResolvedValueOnce(new Response(JSON.stringify({data:[{id:"claude-second"}],has_more:false})));
 const catalog=await f.service.refresh(f.id);expect(catalog.models).toHaveLength(2);expect(f.fetcher.mock.calls[0]![1]?.headers).toMatchObject({"x-api-key":"fixture-key-private","anthropic-version":"2023-06-01"});expect(f.fetcher.mock.calls[1]![0]).toBe("https://api.anthropic.com/v1/models?after_id=first%2Fid");
});
it("retains a last-good provider-specific catalog on auth/network errors without inventing pricing",async()=>{
 const f=fixture();const original=await f.service.refresh(f.id);f.fetcher.mockResolvedValueOnce(new Response("PRIVATE_ERROR_CANARY",{status:401}));const failed=await f.service.refresh(f.id);
 expect(failed.models).toEqual(original.models);expect(failed.stale).toBe(true);expect(failed.error?.code).toBe("unauthorized");expect(JSON.stringify(failed)).not.toContain("PRIVATE_ERROR");expect(failed.models[0]!.pricing).toBeUndefined();expect(f.service.list()[0]!.state).toBe("needs-attention");
 const restarted=f.make();expect(restarted.getCatalog(f.id).models).toEqual(original.models);expect(readFileSync(join(f.cacheDir,f.id+".json"),"utf8")).not.toContain("private");
});
it("preserves credential bank when metadata cache is corrupt",()=>{
 const f=fixture();mkdirSync(f.cacheDir,{recursive:true});writeFileSync(join(f.cacheDir,f.id+".json"),"CORRUPT_CACHE");const bank=f.bank();expect(f.make().getCatalog(f.id).error?.code).toBe("invalid-catalog");expect(f.bank()).toBe(bank);expect(readFileSync(join(f.cacheDir,f.id+".json"),"utf8")).toBe("CORRUPT_CACHE");
});
it("recognizes current DeepSeek Flash and documented vision aliases without broad model guessing",()=>{
 const f=fixture("deepseek"),connection=parseProviderBank(f.bank())[0]!;
 const ids=["deepseek-flash","deepseek-v4-flash","deepseek-v4-flash-vision-exp"];
 const models=normalizeProviderModels(connection,{data:[...ids.map(id=>({id})),{id:"deepseek-v4-pro"},{id:"deepseek-future"},{id:"deepseek-image"}]},1234);
 for(const id of ids)expect(models.find(row=>row.id===id)).toMatchObject({chatEligible:true,capabilities:{chat:true,vision:true}});
 expect(models.find(row=>row.id==="deepseek-v4-pro")?.capabilities.vision).toBeUndefined();
 for(const id of ["deepseek-future","deepseek-image"])expect(models.find(row=>row.id===id)?.chatEligible).toBe(false);
 expect(normalizeProviderModels(connection,{data:[{id:"deepseek-flash",capabilities:{vision:false},architecture:{output_modalities:["image"]}}]},1234)[0]).toMatchObject({chatEligible:false,capabilities:{vision:false}});
});
it("repairs old sparse DeepSeek cache classification without network or credential changes",async()=>{
 const f=fixture("deepseek"),connection=parseProviderBank(f.bank())[0]!,bank=f.bank();
 mkdirSync(f.cacheDir,{recursive:true});
 const cachePath=join(f.cacheDir,f.id+".json");
 const sparse={connectionId:f.id,preset:"deepseek",id:"deepseek-flash",label:"Flash",enabled:true,chatEligible:false,capabilities:{chat:false},outputModalities:["unknown"]};
 const bytes=JSON.stringify({revision:connection.revision,catalog:{connectionId:f.id,models:[sparse,{...sparse,id:"deepseek-future"}],fetchedAt:1234,stale:false,assurance:"catalog-only"}});
 writeFileSync(cachePath,bytes);
 const restarted=f.make();
 expect(restarted.getCatalog(f.id).models[0]).toMatchObject({id:"deepseek-flash",connectionId:f.id,chatEligible:true,capabilities:{chat:true,vision:true},outputModalities:["text"]});
 expect(restarted.getCatalog(f.id).models[1]?.chatEligible).toBe(false);
 expect(f.bank()).toBe(bank);expect(readFileSync(cachePath,"utf8")).toBe(bytes);expect(f.fetcher).not.toHaveBeenCalled();
});
it("normalizes 400 eligible models with route-scoped prices and excludes media/unknown from chat",()=>{
 const f=fixture("openrouter"),connection=parseProviderBank(f.bank())[0]!;
 const rows=Array.from({length:400},(_,index)=>({id:`vendor/text-${index}`,name:`Text ${index}`,architecture:{input_modalities:["text","image"],output_modalities:["text"]},context_length:128000,pricing:{prompt:"0.000001",completion:"0.000005"},supported_parameters:["tools","reasoning"]}));
 const models=normalizeProviderModels(connection,{data:[...rows,{id:"vendor/veo-3",architecture:{output_modalities:["video"]}},{id:"unknown/model"},{id:"text-embedding-3",architecture:{output_modalities:["text"]}}]},1234);
 expect(models.filter(row=>row.chatEligible)).toHaveLength(400);expect(models[0]!.pricing).toEqual({inputPerMillion:1,outputPerMillion:5,source:PROVIDER_PRESETS.openrouter.catalogUrl,updatedAt:1234});expect(models[0]!.capabilities).toEqual({chat:true,vision:true,tools:true,reasoning:true});expect(models[0]!.contextWindow).toBe(128000);
});
it.each(["openai","flux"] as const)("refuses stale %s catalog completion after a key rotation and never retries automatically",async(preset)=>{
 const f=fixture(preset);let resolve!:(response:Response)=>void;f.fetcher.mockImplementationOnce(()=>new Promise(done=>{resolve=done;}));const refreshing=f.service.refresh(f.id);const original=f.service.list()[0]!;
 await f.mutate({action:"update",id:f.id,revision:original.revision,key:preset==="flux"?"sk-flux-changed-private-key":"changed-private-key"});resolve(new Response(JSON.stringify({data:[{id:"gpt-stale"}]})));
 expect((await refreshing).error?.code).toBe("connection-changed");expect(f.service.getCatalog(f.id).models).toEqual([]);expect(f.fetcher).toHaveBeenCalledOnce();
});
it("rejects oversized/model-flood/looping catalogs with typed failures",async()=>{
 const f=fixture();f.fetcher.mockResolvedValueOnce(new Response("{}",{headers:{"content-length":String(5*1024*1024)}}));expect((await f.service.refresh(f.id)).error?.code).toBe("invalid-catalog");
 const loop=fixture("anthropic");loop.fetcher.mockImplementation(async()=>new Response(JSON.stringify({data:[{id:"claude-one"}],has_more:true,last_id:"same"})));expect((await loop.service.refresh(loop.id)).error?.code).toBe("invalid-catalog");expect(loop.fetcher).toHaveBeenCalledTimes(2);
});
it("does not leak the provider credential bank or commit bearer into engine environments",()=>{
 const env={MURAGE_MODEL_PROVIDER_CONNECTIONS:"PRIVATE_BANK",MURAGE_MODEL_PROVIDER_COMMIT_TOKEN:"PRIVATE_COMMIT",PATH:"/fixture"};stripWorkspaceCredentialEnv(env);expect(env).toEqual({PATH:"/fixture"});
 expect(()=>parseConfigPatch({modelProviders:{bank:"[]"}})).toThrow("Models settings");
});
it("lists legacy credentials virtually without copying them into the named bank",()=>{
 const f=fixture();const service=new ProviderConnectionsService({readBank:()=>"[]",cacheDir:f.cacheDir,legacyConnections:()=>[{id:"legacy-flux",preset:"flux",label:"Existing Flux",key:"FAKE_LEGACY_SECRET",enabled:true,revision:"legacy-revision",legacy:true,managedIn:"engines"}]});
 expect(service.list()[0]).toMatchObject({id:"legacy-flux",legacy:true,managedIn:"engines",configured:true});expect(JSON.stringify(service.list())).not.toContain("FAKE_LEGACY");expect(service.isCurrent("legacy-flux","legacy-revision")).toBe(true);
});


it.each(["openai","flux"] as const)("refreshes enabled %s catalogs once due at six hours and preserves keys and last-good rows", async (preset) => {
 let now=1000;const f=fixture(preset,()=>now),bank=f.bank();
 await f.service.refreshDue();expect(f.fetcher).toHaveBeenCalledTimes(1);const first=f.service.getCatalog(f.id);
 now+=6*60*60_000-1;await f.service.refreshDue();expect(f.fetcher).toHaveBeenCalledTimes(1);
 now++;f.fetcher.mockResolvedValueOnce(new Response("private failure",{status:401}));await f.service.refreshDue();
 expect(f.fetcher).toHaveBeenCalledTimes(2);expect(f.service.getCatalog(f.id)).toMatchObject({models:first.models,stale:true,error:{code:"unauthorized"}});
 now+=60_000;await f.service.refreshDue();expect(f.fetcher).toHaveBeenCalledTimes(2);
 await f.service.refresh(f.id);expect(f.fetcher).toHaveBeenCalledTimes(3);expect(f.bank()).toBe(bank);
 expect(f.service.getCatalog(f.id).models[0].pricing).toBeUndefined();
});
it.each(["openai","flux"] as const)("shares scheduled/manual %s requests and refuses disabled connections without fetching",async(preset)=>{
 let now=1000;const f=fixture(preset,()=>now);let finish!:(response:Response)=>void;
 f.fetcher.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 const scheduled=f.service.refreshDue(),manual=f.service.refresh(f.id);expect(f.fetcher).toHaveBeenCalledOnce();
 finish(new Response(JSON.stringify({data:[{id:"gpt-6-new-catalog"},{id:"image-only"}]})));await Promise.all([scheduled,manual]);
 expect(f.service.getCatalog(f.id).models.filter(model=>model.chatEligible).map(model=>model.id)).toEqual(["gpt-6-new-catalog"]);
 const connection=f.service.list()[0];await f.mutate({action:"update",id:f.id,revision:connection.revision,enabled:false});
 now+=24*60*60_000;await f.service.refreshDue();expect(f.fetcher).toHaveBeenCalledOnce();
 await expect(f.service.refresh(f.id)).rejects.toThrow(/Enable/);
});
it("checks again on restart and respects the new deadline",async()=>{
 let now=1000;const f=fixture("openai",()=>now);await f.service.refresh(f.id);now+=60_000;
 const next=f.make();await next.refreshDue();expect(f.fetcher).toHaveBeenCalledTimes(2);
 now+=60_000;await next.refreshDue();expect(f.fetcher).toHaveBeenCalledTimes(2);
 now+=6*60*60_000;await next.refreshDue();expect(f.fetcher).toHaveBeenCalledTimes(3);
});

it("automatically discovers the complete per-key Flux catalog with explicit capability authority",async()=>{
 const f=fixture("flux",()=>1000);
 f.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({data:[
  ...["flux-auto","flux-fast","flux-standard","flux-reasoning","flux-pinned-glm-5-3","future-vendor-choice"].map(id=>({id,capability:"chat"})),
  {id:"future-visual-arm",capability:"image"},{id:"future-voice-arm",capability:"audio"},
  {id:"flux-pinned-disabled",capability:"chat",active:false},
 ]})));
 await f.service.refreshDue();expect(f.fetcher).toHaveBeenCalledOnce();
 const catalog=f.service.getCatalog(f.id);
 expect(catalog.models.filter(model=>model.enabled&&model.chatEligible).map(model=>model.id)).toEqual(["flux-auto","flux-fast","flux-standard","flux-reasoning","flux-pinned-glm-5-3","future-vendor-choice"]);
 expect(catalog.models.find(model=>model.id==="future-visual-arm")).toMatchObject({chatEligible:false,outputModalities:["image"]});
 expect(catalog.models.find(model=>model.id==="future-voice-arm")).toMatchObject({chatEligible:false,outputModalities:["audio"]});
 expect(f.fetcher.mock.calls[0][0]).toBe(PROVIDER_PRESETS.flux.catalogUrl);
});
it("honors Flux metadata over names and refuses unknown or conflicting media capabilities",()=>{
 const f=fixture("flux"),connection=parseProviderBank(f.bank())[0]!;
 const rows=normalizeProviderModels(connection,{data:[{id:"image-analysis-chat",capability:"chat"},{id:"flux-auto",capability:"image"},{id:"flux-fast",capability:"unknown"},{id:"flux-standard",capability:"chat",output_modalities:["audio"]}]},1000);
 expect(rows.map(row=>row.chatEligible)).toEqual([true,false,false,false]);
});
it("does not automatically refresh a conflicting legacy Flux credential",async()=>{
 const f=fixture("flux");const service=new ProviderConnectionsService({readBank:()=>"[]",cacheDir:f.cacheDir,fetch:f.fetcher,
  legacyConnections:()=>[{id:"legacy-flux",preset:"flux",label:"Flux",enabled:true,key:"fake-only",revision:"r1",legacy:true,managedIn:"connections",legacyError:"Choose the existing connection"}]});
 await service.refreshDue();expect(f.fetcher).not.toHaveBeenCalled();expect(service.list()[0].catalog.error?.code).toBe("unavailable");
});

it("H145 H3: plan recovery refresh is coalesced and bounded per Flux connection", async () => {
  let now = 1000;
  const { service, id, fetcher } = fixture("flux", () => now);
  service.refreshPlanCatalog(id);
  service.refreshPlanCatalog(id);
  await service.refresh(id);
  expect(fetcher).toHaveBeenCalledOnce();
  now += 59_999;
  service.refreshPlanCatalog(id);
  expect(fetcher).toHaveBeenCalledOnce();
  now++;
  service.refreshPlanCatalog(id);
  await service.refresh(id);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("never ships a raw model id as a label when the provider's catalog omits names",()=>{
 // Sean, 2026-09-18: the picker showed the SAME model twice — "Flux Auto"
 // from the engine catalog (server/flux-routing.ts:227) and the literal
 // `flux-auto` from this connection, because Flux's /v1/models carries no
 // `name` and the fallback chain ended at row.id.
 const f=fixture("flux"),connection=parseProviderBank(f.bank())[0]!;
 const models=normalizeProviderModels(connection,{data:[
  {id:"flux-auto",capability:"chat"},
  {id:"flux-reasoning",capability:"chat"},
  {id:"flux-pinned-deepseek-flash-max",capability:"chat"},
  {id:"claude-opus-5",capability:"chat",name:"Claude Opus 5"},
 ]},1);
 expect(models.map(model=>model.label)).toEqual(["Flux Auto","Flux Reasoning","Flux Pinned DeepSeek Flash Max","Claude Opus 5"]);
});
it("still prefers a name the provider actually supplied over the Flux table",()=>{
 const f=fixture("flux"),connection=parseProviderBank(f.bank())[0]!;
 const [model]=normalizeProviderModels(connection,{data:[{id:"flux-auto",capability:"chat",name:"Flux Automatic"}]},1);
 expect(model!.label).toBe("Flux Automatic");
});

it("publishes the new named pins only for the Flux account that lists them", async () => {
 const f = fixture("flux");
 const rows = [
  { id: "flux-auto", label: "Flux Auto" },
  { id: "flux-pinned-gemini-4-neon", label: "Gemini 4 Neon" },
  { id: "flux-pinned-gpt-6-2-sol", label: "GPT-6.2 Sol" },
  { id: "flux-pinned-gpt-6-2-astra", label: "GPT-6.2 Astra" },
 ];
 f.fetcher.mockResolvedValueOnce(Response.json({ data: rows.map(({ id }) => ({ id, capability: "chat" })) }));
 expect((await f.service.refresh(f.id)).models.map(({ id, label }) => ({ id, label }))).toEqual(rows);

 const cachePath = join(f.cacheDir, f.id + ".json");
 const oldLabels = readFileSync(cachePath, "utf8")
  .replace('"Gemini 4 Neon"', '"Flux Pinned Gemini 4 Neon"')
  .replace('"GPT-6.2 Sol"', '"Flux Pinned GPT 6.2 Sol"')
  .replace('"GPT-6.2 Astra"', '"Flux Pinned GPT 6.2 Astra"');
 writeFileSync(cachePath, oldLabels);
 expect(f.make().getCatalog(f.id).models.map(({ id, label, chatEligible }) => ({ id, label, chatEligible })))
  .toEqual(rows.map(row => ({ ...row, chatEligible: true })));
 expect(readFileSync(cachePath, "utf8")).toBe(oldLabels);

 const limited = fixture("flux");
 limited.fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: "flux-auto" }, { id: "flux-fast" }] }));
 expect((await limited.service.refresh(limited.id)).models.map(({ id }) => id)).toEqual(["flux-auto", "flux-fast"]);
});

it("keeps flux-voice out of the chat picker even when Flux states no capability",async()=>{
 // The whole defect: `flux-image` was excluded by MEDIA's `image`, `flux-voice`
 // by nothing, so the only thing keeping a voice model out of the chat list was
 // Flux always populating an OPTIONAL `capability` field. These rows carry none.
 const f=fixture("flux"),connection=parseProviderBank(f.bank())[0]!;
 // Text output declared and no `capability`: this is the shape that makes
 // MEDIA the ONLY thing standing between flux-voice and the chat list, because
 // a declared `output` short-circuits knownChat's own alias test.
 const text={architecture:{output_modalities:["text"]}};
 const models=normalizeProviderModels(connection,{data:[
  {id:"flux-voice",...text},{id:"flux-image",...text},
  {id:"flux-auto",...text},{id:"flux-fast",...text},{id:"flux-reasoning",...text},{id:"flux-standard",...text},
  {id:"flux-pinned-claude-opus-5",...text},
 ]},1);
 const chat=models.filter(model=>model.chatEligible).map(model=>model.id);
 expect(chat).toEqual(["flux-auto","flux-fast","flux-reasoning","flux-standard","flux-pinned-claude-opus-5"]);
 expect(models.find(model=>model.id==="flux-voice")!.chatEligible).toBe(false);
 expect(models.find(model=>model.id==="flux-image")!.chatEligible).toBe(false);
 // With nothing declared at all, knownChat's flux alias test is a second
 // defence — but it is the only one MEDIA does not back up, which is why the
 // case above exists.
 const bare=normalizeProviderModels(connection,{data:[{id:"flux-voice"},{id:"flux-auto"}]},1);
 expect(bare.filter(model=>model.chatEligible).map(model=>model.id)).toEqual(["flux-auto"]);
});
it("excludes rerankers by id, and still admits the chat model named Musica",()=>{
 // `rerank` was added with `voice`; `music` was rejected because it would have
 // excluded gemma-4-26b-a4b-it-musica, which is a chat model.
 const f=fixture("openrouter"),connection=parseProviderBank(f.bank())[0]!;
 const models=normalizeProviderModels(connection,{data:[
  // text output declared on all three, so MEDIA's id test is what decides
  {id:"cohere/rerank-v4-pro",architecture:{output_modalities:["text"]}},
  {id:"voyage/rerank-2.5",architecture:{output_modalities:["text"]}},
  {id:"gemma-4-26b-a4b-it-musica",architecture:{output_modalities:["text"]}},
 ]},1);
 expect(models.filter(model=>model.chatEligible).map(model=>model.id)).toEqual(["gemma-4-26b-a4b-it-musica"]);
});
it("offers Requesty as an OpenAI-compatible router with its fixed endpoint and chat rows",()=>{
 expect(PROVIDER_PRESETS.requesty).toEqual({label:"Requesty",baseUrl:"https://router.requesty.ai/v1",catalogUrl:"https://router.requesty.ai/v1/models",protocol:"openai"});
 const bank=parseProviderBank(JSON.stringify(mutateProviderBank("[]",{action:"create",preset:"requesty",key:"fixture-requesty-key"},()=>"requesty-1")));
 const models=normalizeProviderModels(bank[0]!,{data:[{id:"openai/gpt-5-mini"},{id:"anthropic/claude-sonnet-4-5"},{id:"openai/text-embedding-3-small"},{id:"openai/dall-e-3"},{id:"mystery/unknown-thing"}]},1);
 expect(models.filter(model=>model.chatEligible).map(model=>model.id)).toEqual(["openai/gpt-5-mini","anthropic/claude-sonnet-4-5"]);
});
it("reads Google's OpenAI-compatible catalog as bare ids and keeps only its chat families",()=>{
 const connection={id:"g",preset:"google" as const,label:"Google",enabled:true,key:`AIza${"k".repeat(35)}`,revision:"r"};
 const ids=["models/gemini-3.8-flash","models/gemini-3.1-pro-preview","models/gemma-4-26b-it","models/gemini-3.1-flash-image","models/gemini-3.8-live","models/gemini-3.8-flash-tts","models/gemini-embedding-001","models/gemini-robotics-er-2-preview","models/gemini-omni-flash","models/gemini-2.5-computer-use-preview-10-2025","models/veo-3.1-generate-preview","models/lyria-3.5"];
 const models=normalizeProviderModels(connection,{object:"list",data:ids.map(id=>({id,object:"model",owned_by:"google"}))},1);
 expect(models.filter(model=>model.chatEligible).map(model=>model.id)).toEqual(["gemini-3.8-flash","gemini-3.1-pro-preview","gemma-4-26b-it"]);
 expect(models.every(model=>!model.id.startsWith("models/"))).toBe(true);
});
it("checks the trimmed key against its provider at every door, and never takes a key as a label",()=>{
 const google=`AIza${"k".repeat(35)}`;
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"openai",key:`  ${google}  `},()=>"fixture")).toThrow("does not match the AI service");
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"openai",key:" sk-admin-fixture-key-private"},()=>"fixture")).toThrow("not an admin key");
 expect(()=>mutateProviderBank("[]",{action:"create",preset:"google",label:`Mine ${google}`,key:google},()=>"fixture")).toThrow("not its key");
 const bank=JSON.stringify(mutateProviderBank("[]",{action:"create",preset:"google",key:google},()=>"fixture"));
 expect(()=>mutateProviderBank(bank,{action:"update",id:"fixture",revision:"fixture",label:google},()=>"next")).toThrow("not its key");
 for(const patch of [{imageGen:{key:google}},{imageGen:{key:"xai-fixture-key-private-000"}},{xai:{key:"sk-proj-fixture-key-private"}},{xai:{key:` ${google}`}}] as Parameters<typeof parseConfigPatch>[0][])expect(()=>parseConfigPatch(patch)).toThrow("does not match the AI service");
 expect(parseConfigPatch({imageGen:{key:"sk-proj-fixture-key-private"},xai:{key:"xai-fixture-key-private-000"}})).toBeTruthy();
});
it.each([["key_blocked","forbidden"],["key_expired","unauthorized"]])("a Flux model list refused with %s is %s: only an expired key counts as signed out",async(code,expected)=>{
 const f=fixture("flux");f.fetcher.mockResolvedValueOnce(new Response("no",{status:401,headers:{"X-Flux-Error":code}}));
 expect((await f.service.refresh(f.id)).error?.code).toBe(expected);
});
it("another provider's X-Flux-Error header is not read",async()=>{
 const f=fixture("openai");f.fetcher.mockResolvedValueOnce(new Response("no",{status:401,headers:{"X-Flux-Error":"key_blocked"}}));
 expect((await f.service.refresh(f.id)).error?.code).toBe("unauthorized");
});

import { FLUX_KEY_ANSWERS } from "./testing/flux-key-refusals.ts";
it.each([["flux","forbidden"],["openai","unavailable"]] as const)("a blocked answer on a %s catalog",async(preset,code)=>{
 const f=fixture(preset);f.fetcher.mockResolvedValueOnce(Response.json(FLUX_KEY_ANSWERS.blocked.body,{status:500}));
 const onCatalogOutcome=vi.fn();
 const service=new ProviderConnectionsService({readBank:f.bank,cacheDir:f.cacheDir,fetch:f.fetcher,onCatalogOutcome});
 expect((await service.refresh(f.id)).error?.code).toBe(code);
 expect(onCatalogOutcome).not.toHaveBeenCalled();
 expect(service.resolve(f.id)?.enabled).toBe(true);
});

import { pickerModels } from "../src/lib/provider-model-picker.ts";
import { modelPriceLabel } from "../src/lib/provider-model-picker-dialog.ts";

it.each(["openai", "flux"] as const)("shows a new sparse %s chat model without guessing facts or losing rows on refresh", async preset => {
 const f = fixture(preset);
 const engine = { instanceId: "fixture", driverKind: "openai-compat", displayName: "Fixture", snapshot: { state: "available" as const }, models: { default: "", options: [] } };
 const read = () => pickerModels(engine, f.service.list());
 const id = preset === "flux" ? "future-choice" : "gpt-8-next";
 const answer = async (data: unknown[]) => {
  f.fetcher.mockResolvedValueOnce(Response.json({ data }));
  await f.service.refresh(f.id);
 };
 await answer([{id, ...(preset === "flux" ? {capability:"chat"} : {})}, {id:"gpt-8-tts"}, {id:"claude-3-opus-20240229"}]);
 const rows = read();
 expect(rows.map(row => row.selection.model)).toContain(id);
 const fresh = rows.find(row => row.selection.model === id)!;
 expect(fresh.label).not.toBe(id);
 expect(modelPriceLabel(fresh)).toBe("Price unavailable");
 expect(fresh.contextWindow).toBeUndefined();
 expect(fresh.capabilities?.vision).toBeUndefined();
 expect(rows.some(row => ["gpt-8-tts","claude-3-opus-20240229"].includes(row.selection.model))).toBe(false);
 if (preset === "flux") expect(rows.some(row => row.selection.model === "flux-auto")).toBe(true);
 await answer([{id:"gpt-6-other"}]);
 expect(read().map(row => row.selection.model)).toEqual(expect.arrayContaining([id,"gpt-6-other"]));
 await answer([]);
 expect(read().map(row => row.selection.model)).toEqual(expect.arrayContaining([id,"gpt-6-other"]));
 expect(f.fetcher.mock.calls.every(([url,init]) => String(url) === PROVIDER_PRESETS[preset].catalogUrl && (init?.method ?? "GET") === "GET")).toBe(true);
});

it.each(["openai","flux"] as const)("keeps %s rows on an empty answer and isolates the next key",async preset=>{
 const f=fixture(preset);
 await f.service.refresh(f.id);
 f.fetcher.mockResolvedValueOnce(Response.json({data:[]}));
 await f.service.refresh(f.id);
 expect(f.service.list()[0].catalog.models.map(row=>row.id)).toContain("gpt-5-test");
 const current=f.service.list()[0];
 await f.mutate({action:"update",id:f.id,revision:current.revision,enabled:false});
 expect(f.service.list()[0].catalog.models).toEqual([]);
});

it.each(["openai","flux"] as const)("checks a fresh persisted %s catalog at service start, then exactly once per six hours",async preset=>{
 let now=1000;
 const f=fixture(preset,()=>now);
 await f.service.refresh(f.id);
 const service=f.make();
 await service.refreshDue();
 expect(f.fetcher).toHaveBeenCalledTimes(2);
 now+=6*60*60_000-1;
 await service.refreshDue();
 expect(f.fetcher).toHaveBeenCalledTimes(2);
 now++;
 await service.refreshDue();
 expect(f.fetcher).toHaveBeenCalledTimes(3);
});

it("retained Flux names are not evidence of a paid entitlement",async()=>{
 const f=fixture("flux");
 f.fetcher.mockResolvedValueOnce(Response.json({data:[{id:"fixture-choice",capability:"chat"}]}));
 await f.service.refresh(f.id);
 f.fetcher.mockResolvedValueOnce(Response.json({data:[{id:"flux-fast",capability:"chat"}]}));
 await f.service.refresh(f.id);
 expect(f.service.getCatalog(f.id).models.map(row=>row.id)).toEqual(["flux-fast"]);
 expect(f.service.list()[0].catalog.models.map(row=>row.id)).toContain("fixture-choice");
});

it("catalog repair isolates omitted names after a failed legacy key change", async () => {
 const f = fixture();
 let revision = "first";
 const service = new ProviderConnectionsService({ readBank: () => "[]", cacheDir: f.cacheDir, fetch: f.fetcher,
  legacyConnections: () => [{ id: "legacy-xai", preset: "xai", label: "Existing", key: revision, enabled: true, revision, legacy: true, managedIn: "engines" }] });
 f.fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: "grok-example" }] }));
 await service.refreshDue();
 f.fetcher.mockResolvedValueOnce(Response.json({ data: [] }));
 await service.refresh("legacy-xai");
 expect(service.list()[0].catalog.models.map(row => row.id)).toEqual(["grok-example"]);
 revision = "second";
 f.fetcher.mockRejectedValueOnce(new Error("offline"));
 await service.refreshDue();
 expect(service.list()[0].catalog.models).toEqual([]);
});

it("catalog repair keeps omitted choices across a second restart", async () => {
 const f = fixture();
 await f.service.refreshDue();
 f.fetcher.mockResolvedValueOnce(Response.json({data: []}));
 await f.make().refreshDue();
 expect(f.make().list()[0].catalog.models.map(row => row.id)).toContain("gpt-5-test");
});

it("keeps the strict 1.0.27 cache readable after same-revision disappearance", async () => {
 const f = fixture();
 await f.service.refreshDue();
 const read = () => JSON.parse(readFileSync(join(f.cacheDir, f.id + ".json"), "utf8"));
 const original = read();
 f.fetcher.mockResolvedValueOnce(Response.json({data: [{id:"gpt-8-next"}]}));
 const catalog = await f.service.refresh(f.id);
 expect(catalog.models.map(row => row.id)).toEqual(["gpt-8-next"]);
 const models = normalizeProviderModels(parseProviderBank(f.bank())[0]!, { data: [{ id: "gpt-8-next" }] }, catalog.fetchedAt!);
 expect(read()).toEqual({revision: original.revision, catalog: {...catalog, models}});
 const reopened = f.make();
 expect(reopened.getCatalog(f.id).models).toEqual(catalog.models);
 expect(reopened.getCatalog(f.id,"selection").models.map(row => row.id).sort()).toEqual(["gpt-5-test","gpt-8-next"]);
});

import { engineBilling } from "./limit-backup.ts";
import { providerEngineProtocol } from "../shared/provider-engine.ts";

it.each([...Object.keys(PROVIDER_PRESETS), "chatgpt", "supergrok"] as ProviderPreset[])(
 "preserves the engine, account, endpoint and payer for %s across a refresh", async preset => {
  const plan = preset === "chatgpt" || preset === "supergrok";
  const f = fixture(plan ? "openai" : preset);
  const service = plan ? new ProviderConnectionsService({
   cacheDir: f.cacheDir, fetch: f.fetcher, readBank: () => "[]",
   signIns: {
    records: () => [{ id: f.id, preset, label: "Plan", revision: "first", enabled: true, key: "" }],
    info: () => undefined, bearer: () => ({ accessToken: "fixture" }),
   },
  }) : f.service;
  const refresh = async (id: string) => {
   f.fetcher.mockResolvedValueOnce(Response.json({ data: [{ id, output_modalities: ["text"] }] }));
   expect((await service.refresh(f.id)).error).toBeUndefined();
  };
  const routes = () => {
   const connection = service.resolve(f.id)!;
   return ["claudeAgent", "codex", "fuigoAgent", "openai-compat", "grok", "grokAgent", "hermesAgent", "qwenAgent"].flatMap(driverKind => {
    const engine = { instanceId: driverKind, driverKind, displayName: "Engine", snapshot: { state: "available" as const }, models: { default: "", options: [] } };
    return pickerModels(engine, service.list()).map(({ selection }) => ({
     ...selection, revision: connection.revision, endpoint: connection.baseUrl,
     protocol: providerEngineProtocol(driverKind, preset, connection.protocol),
     payer: engineBilling(selection, { driverKind, preset }),
    }));
   });
  };
  await refresh("model-before");
  const before = routes();
  expect(before.some(row => row.model === "model-before")).toBe(true);
  expect(before.every(row => row.connectionId === f.id && row.protocol && row.payer === (plan ? "own-subscription" : preset === "flux" ? "flux" : "own-key"))).toBe(true);
  await refresh("model-after");
  const after = routes();
  expect(after.filter(row => row.model !== "model-after")).toEqual(before);
  expect(after.filter(row => row.model === "model-after")).toEqual(before.filter(row => row.model === "model-before").map(row => ({ ...row, model: "model-after" })));
 });

it.each(["count", "bytes"])("refreshes past the history %s limit and keeps the newest omissions after restart", async limit => {
 const { service, fetcher, id, make, cacheDir } = fixture("openrouter");
 const batch = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({
  id: prefix + i.toString().padStart(limit === "count" ? 4 : 190, "0"),
  name: limit === "count" ? "Example" : "語".repeat(160),
  pricing: { prompt: "0.001", completion: "0.002" },
 }));
 const refresh = async (rows: ReturnType<typeof batch>) => {
  fetcher.mockResolvedValueOnce(Response.json({ data: rows }));
  const result = await service.refresh(id);
  expect([result.error?.code, result.models.length, result.models.some(m => m.id === rows[0]!.id)]).toEqual([undefined, rows.length, true]);
 };
 const count = limit === "count" ? 2500 : 2450;
 const old = batch("old", count), recent = batch("recent", count);
 await refresh(old);
 await refresh(recent);
 await refresh(batch("new", 1));
 const kept = (s: ProviderConnectionsService) => s.getCatalog(id, "selection").models.map(m => m.id).sort();
 const live = kept(service);
 if (limit === "count") expect(live).toHaveLength(5000);
 expect(live).toContain(recent.at(-1)!.id);
 expect(live).toContain(old[0]!.id);
 expect(live).not.toContain(old.at(-1)!.id);
 expect(readFileSync(join(cacheDir, id + ".previous.json")).length).toBeLessThanOrEqual(4 * 1024 * 1024);
 expect(kept(make())).toEqual(live);
 await refresh(batch("latest", 1));
 expect(kept(make())).toEqual(kept(service));
 if (limit === "count") {
  const full = batch("full", 5000);
  await refresh(full);
  expect(kept(make())).toEqual(full.map(row => row.id));
  fetcher.mockResolvedValueOnce(Response.json({ data: batch("oversized", 5001) }));
  expect((await service.refresh(id)).error?.code).toBe("invalid-catalog");
  expect(kept(make())).toEqual(full.map(row => row.id));
 }
});

it("retains a returning model if a refresh stops between the two catalog writes", async () => {
 const { service, fetcher, id, make, cacheDir } = fixture();
 const refresh = async (name: string) => {
  fetcher.mockResolvedValueOnce(Response.json({ data: [{ id: name }] }));
  expect((await service.refresh(id)).error).toBeUndefined();
 };
 await refresh("first");
 await refresh("second");
 const primary = join(cacheDir, id + ".json");
 const before = readFileSync(primary);
 await refresh("first");
 writeFileSync(primary, before);
 expect(make().getCatalog(id, "selection").models.map(m => m.id).sort()).toEqual(["first", "second"]);
});
