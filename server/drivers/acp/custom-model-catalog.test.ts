import { removeTempDir } from "../../testing/cleanup.ts";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverAcpModels, resolveCustomAcpModels } from "./custom-model-catalog.ts";
import { resolveKiroModels } from "./kiro.ts";

const scratch: string[] = [];
afterEach(async () => { await Promise.all(scratch.splice(0).map((path) => removeTempDir(path))); });

async function fake(mode = "normal", ids = ["deep", "flash", "silent", "rejected"]) {
  const cwd = await mkdtemp(join(tmpdir(), "murage-catalog-test-"));
  scratch.push(cwd);
  const cli = join(cwd, "fake.mjs");
  const dump = join(cwd, "requests.jsonl");
  await writeFile(cli, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const mode=process.env.CATALOG_MODE;
const modelOptions=${JSON.stringify(ids)}.map(value=>({value,name:value[0].toUpperCase()+value.slice(1)}));
let current=modelOptions[0].value;
function result(){return {sessionId:'fake-session',configOptions:[{id:'model',type:'select',category:'model',currentValue:current,options:modelOptions},...(current==='silent'?[]:[{id:current==='flash'?'thought_level':'reasoning_effort',type:'select',category:'thought_level',currentValue:current==='flash'?'low':'max',options:[{value:current==='flash'?'low':'max',name:current==='flash'?'Low':'Max'}]}])]};}
function emit(value){process.stdout.write(JSON.stringify(value)+'\\n');}
function legacyResult(){const r=result();return {...r,models:{currentModelId:current,availableModels:modelOptions.map(x=>({modelId:x.value,name:x.name}))},configOptions:r.configOptions.filter(x=>x.id!=='model')}}
for await(const line of createInterface({input:process.stdin})){
 const msg=JSON.parse(line); appendFileSync(process.env.CATALOG_DUMP,JSON.stringify({cwd:process.cwd(),...msg})+'\\n');
 if(!msg.method)continue;
 if(msg.method==='initialize'){emit({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:1}});continue;}
 if(msg.method==='session/new'){
  if(mode.startsWith('same-write')){
   const initial=result(); initial.configOptions=initial.configOptions.filter(x=>x.category==='model');
   const update=(sessionId, options)=>({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'config_option_update',configOptions:options}}});
   const thoughts=result().configOptions.filter(x=>x.category!=='model');
   const wanted=mode==='same-write-thoughts'?thoughts:result().configOptions;
   const wrong=thoughts.map(x=>({...x,options:[{value:'wrong',name:'Wrong'}]}));
   process.stdout.write([
    update('fake-session',wrong),
    {jsonrpc:'2.0',id:msg.id,result:initial},
    update('other-session',wrong),
    update('fake-session',wanted),
    update('other-session',wrong),
   ].map(x=>JSON.stringify(x)).join('\\n')+'\\n');continue;
  }
  if(mode==='late'||mode==='one-model'||mode==='late-then-thoughts'){
   const all=result();
   emit({jsonrpc:'2.0',id:msg.id,result:{...all,configOptions:all.configOptions.map(x=>x.id==='model'?{...x,options:x.options.slice(0,1)}:x)}});
   if(mode==='late-then-thoughts'){
    const update=configOptions=>JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fake-session',update:{sessionUpdate:'config_option_update',configOptions}}});
    setTimeout(()=>process.stdout.write(update(all.configOptions)+'\\n'+update(all.configOptions.filter(x=>x.category!=='model'))+'\\n'),300);
   }
   if(mode==='late')setTimeout(()=>emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fake-session',update:{sessionUpdate:'config_option_update',configOptions:all.configOptions}}}),300);
   continue;
  }
  if(mode==='exit'){process.exit(3);}
  if(mode==='legacy'){emit({jsonrpc:'2.0',id:msg.id,result:legacyResult()});continue;}
  if(mode==='no-models'){emit({jsonrpc:'2.0',id:msg.id,result:{sessionId:'fake-session'}});continue;}
  if(mode==='flood'){process.stdout.write('x'.repeat(2*1024*1024));continue;}
  emit({jsonrpc:'2.0',id:900,method:'fs/read_text_file',params:{sessionId:'fake-session',path:'/secret'}});
  emit({jsonrpc:'2.0',id:901,method:'session/request_permission',params:{sessionId:'fake-session'}});
  emit({jsonrpc:'2.0',id:msg.id,result:result()});continue;
 }
 if(msg.method==='session/set_model'){current=msg.params.modelId;emit({jsonrpc:'2.0',id:msg.id,result:legacyResult()});continue;}
 if(msg.method==='session/set_config_option'){
  if(msg.params.value==='rejected'){emit({jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'secret-provider-details'}});continue;}
  if(mode==='stale'&&msg.params.value==='flash'){emit({jsonrpc:'2.0',id:msg.id,result:result()});continue;}
  current=msg.params.value;
  if(mode==='notification'){emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fake-session',update:{sessionUpdate:'config_option_update',configOptions:result().configOptions}}});emit({jsonrpc:'2.0',id:msg.id,result:{}});continue;}
  emit({jsonrpc:'2.0',id:msg.id,result:result()});continue;
 }
 emit({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'unexpected method'}});
}`);
  return {
    config: { cli: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)}` },
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, CATALOG_MODE: mode, CATALOG_DUMP: dump },
    requests: async () => (await readFile(dump, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>),
  };
}

describe("custom ACP catalog discovery (isolated fake CLI)", () => {
  it.each(["normal", "legacy"])("never probes retired models for variants and keeps custom IDs (%s)", async mode => {
    const custom = "custom:claude-sonnet-4-5";
    const replacement = "claude-sonnet-5-5";
    const fixture = await fake(mode, ["claude-sonnet-4-5", "anthropic/claude-opus-4.1", custom, replacement]);
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, []);
    const switches = (await fixture.requests()).filter(r => r.method === "session/set_model" || r.method === "session/set_config_option");
    expect(switches.map(r => r.params.modelId ?? r.params.value)).toEqual([custom, replacement]);
    expect(catalog.default).toBe(replacement);
    expect(catalog.options.map(row => row.id)).toEqual([custom, replacement]);
    expect(catalog.options[1].variants).toEqual([{ id: "max", label: "Max" }]);
  });

  it("reports an empty catalog when every advertised model has retired", async () => {
    const fixture = await fake("normal", ["claude-sonnet-4-5", "claude-opus-4-1"]);
    await expect(discoverAcpModels(fixture.env, fixture.config.cli, [])).rejects.toThrow("did not advertise any models");
    expect((await fixture.requests()).filter(r => r.method).map(r => r.method)).toEqual(["initialize", "session/new"]);
  });

  it("reports the exact session inventory to availability checks but probes only live models", async () => {
    const retired = "anthropic/claude-sonnet-4-5";
    const current = "anthropic/claude-sonnet-5-5";
    const ids = ["flux-auto", retired, current];
    const { env, config, requests } = await fake("legacy", ids);
    const inventory = await discoverAcpModels(env, config.cli, [], { variants: false });
    expect(inventory.options.map(row => row.id)).toEqual(ids);
    await discoverAcpModels(env, config.cli, []);
    expect((await requests()).filter(r => r.method === "session/set_model").map(r => r.params.modelId)).toEqual([current]);
  });

  it("discovers model-specific variants without prompts, tools, MCP or shared config edits", async () => {
    const fixture = await fake();
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog).toEqual({ default: "agent-default", options: [
      { id: "agent-default", label: "Agent default", custom: true },
      { id: "deep", label: "Deep", custom: true, variants: [{ id: "max", label: "Max" }] },
      { id: "flash", label: "Flash", custom: true, variants: [{ id: "low", label: "Low" }] },
      { id: "silent", label: "Silent", custom: true }, { id: "rejected", label: "Rejected", custom: true },
    ] });
    const requests = await fixture.requests();
    expect(requests.filter((r) => r.method).map((r) => r.method)).toEqual([
      "initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/set_config_option",
    ]);
    expect(requests[0].params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(requests.find((r) => r.method === "session/new")?.params.mcpServers).toEqual([]);
    expect(requests.find((r) => r.id === 900)?.error.code).toBe(-32601);
    expect(requests.find((r) => r.id === 901)?.result.outcome.outcome).toBe("cancelled");
    await expect(readFile(requests[0].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["same-write", "same-write-thoughts"])("binds session/new before same-write thinking updates (%s)", async mode => {
    const fixture = await fake(mode);
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find(m => m.id === "deep")?.variants).toEqual([{ id: "max", label: "Max" }]);
    expect(catalog.options.find(m => m.id === "flash")?.variants).toEqual([{ id: "low", label: "Low" }]);
  });

  it("never attaches the previous model's effort when a switch was not confirmed", async () => {
    const fixture = await fake("stale");
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find((m) => m.id === "flash")).toEqual({ id: "flash", label: "Flash", custom: true });
  });

  it("accepts a matching fresh config update when the native setter returns an empty result", async () => {
    const fixture = await fake("notification");
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find((m) => m.id === "flash")?.variants).toEqual([{ id: "low", label: "Low" }]);
  });

  it("discovers legacy catalogs through session/set_model without assuming a config ID", async () => {
    const fixture = await fake("legacy");
    const catalog = await resolveCustomAcpModels(fixture.env, fixture.config);
    expect(catalog.options.find((m) => m.id === "flash")?.variants).toEqual([{ id: "low", label: "Low" }]);
    const requests = await fixture.requests();
    expect(requests.filter((r) => r.method === "session/set_model")).toHaveLength(3);
    expect(requests.some((r) => r.method === "session/set_config_option")).toBe(false);
  });

  it("waits for the full list an agent sends a moment after the session opened", async () => {
    const fixture = await fake("late");
    const catalog = await resolveKiroModels(fixture.env, fixture.config);
    expect(catalog.options.map((m) => m.id)).toEqual(["agent-default", "deep", "flash", "silent", "rejected"]);
    expect(catalog.options[1]?.variants).toEqual([{ id: "max", label: "Max" }]);
  });

  it("keeps the full list when a thinking-only line follows it in the same piece of output", async () => {
    const fixture = await fake("late-then-thoughts");
    const catalog = await resolveKiroModels(fixture.env, fixture.config);
    expect(catalog.options.map((m) => m.id)).toEqual(["agent-default", "deep", "flash", "silent", "rejected"]);
    expect(catalog.options[1]?.variants).toEqual([{ id: "max", label: "Max" }]);
  });

  it("keeps the one model of an agent that has no more, after a bounded wait", async () => {
    const fixture = await fake("one-model");
    const catalog = await discoverAcpModels(fixture.env, fixture.config.cli, [], { lateCatalogMs: 200 });
    expect(catalog.options.map((m) => m.id)).toEqual(["deep"]);
  });

  it("returns a bounded failure and cleans up when the native process exits", async () => {
    const fixture = await fake("exit");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("closed during model discovery");
    const requests = await fixture.requests();
    await expect(readFile(requests[0].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails instead of replacing a previous catalog with an empty response", async () => {
    const fixture = await fake("no-models");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("did not advertise any models");
  });

  it("bounds malformed output and still removes its isolated workspace", async () => {
    const fixture = await fake("flood");
    await expect(resolveCustomAcpModels(fixture.env, fixture.config)).rejects.toThrow("line limit");
    const requests = await fixture.requests();
    await expect(readFile(requests[0].cwd)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
