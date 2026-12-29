import { createHash } from "node:crypto";
import { browserOwnerId } from "./browser-owner-api.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedBrowserController } from "./browser-control.ts";
import { fixture as decisionFixture, d } from "./decision/fixture.ts";
import type { NativeBrowser, BrowserFrame } from "./browser-native-relay.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) removeTempDirSync(path); });
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),"murage-control-test-"));directories.push(dir);
  let frame: (f:BrowserFrame)=>void = ()=>{};
  let disconnect=()=>{};
  let protectedInput=false;
  let called=0;
  const opened:string[]=[];
  let gate: Promise<unknown>|undefined;
  const native:NativeBrowser={ protected:async()=>protectedInput, request:async(method,call)=>{
    if(method==="tools/list") return {tools:[{name:"agent_browser_snapshot"},{name:"agent_browser_open"}]};
    called++; if(call?.name==="agent_browser_open") opened.push(String((call.arguments as {url?:string}).url));
    return gate??{content:[{type:"text",text:"fixture observation"}]};},command:async(args)=>args[0]==="eval"?{result:protectedInput}:{},connect:async(f,_u,d)=>{frame=f;disconnect=d;return "fixture-stream";},input:()=>{},resetStream:()=>{},close:async()=>{} };
  const stateFile=join(dir,"control.json");
  const controller=new UnifiedBrowserController({stateFile,createNative:()=>native});
  const spec={command:"fixture",args:[],env:{}};
  controller.register("shared",spec);
  return {controller,stateFile,spec,native,opened,frame:(seq:number)=>frame({seq,data:"fixture",width:1280,height:800}),disconnect:()=>disconnect(),protect:(value=true)=>{protectedInput=value;},called:()=>called,setGate:(value:Promise<unknown>)=>{gate=value;}};
}
describe("unified browser ownership boundary",()=>{
  it("refuses both bots using a human-owned shared profile and another owner session",async()=>{
    const f=fixture();const status=await f.controller.take("shared","owner-a");
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_snapshot"},()=>true)).rejects.toThrow();
    await expect(f.controller.take("shared","owner-b")).rejects.toThrow("Another owner");
    await expect(f.controller.release("shared","owner-b",status.generation)).rejects.toThrow();
    expect(f.called()).toBe(0);
  });
  it("drains admitted work but discards its observation on takeover and never queues another action",async()=>{
    const f=fixture();let finish!:(value:unknown)=>void;
    f.setGate(new Promise(resolve=>{finish=resolve;}));
    const action=f.controller.dispatch("shared","tools/call",{name:"agent_browser_snapshot"},()=>true);
    await Promise.resolve();
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_snapshot"},()=>true)).rejects.toThrow("in progress");
    const taking=f.controller.take("shared","owner");
    finish({content:[{type:"text",text:"stale secret"}]});
    await expect(action).rejects.toThrow();await taking;
  });
  it("discards results when takeover lands during the final guard disarm",async()=>{
    const f=fixture();let release!:()=>void;let entered!:()=>void;
    const disarming=new Promise<void>(resolve=>{entered=resolve;});
    f.native.protected=async(armed=true)=>{if(!armed){entered();await new Promise<void>(resolve=>{release=resolve;});}return false;};
    const action=f.controller.dispatch("shared","tools/call",{name:"agent_browser_snapshot"},()=>true);
    await disarming;
    const taking=f.controller.take("shared","owner");
    release();
    await expect(action).rejects.toThrow();await taking;
  });
  it("allows an explicitly authorized desktop reclaim without clearing protected-document state",async()=>{
    const f=fixture();const first=await f.controller.take("shared","phone");
    await f.controller.input("shared","phone",first.generation,{type:"input_keyboard",eventType:"char",text:"fake"});
    const next=await f.controller.reclaim("shared","desktop");
    expect(next).toMatchObject({held:true,owner:"desktop",protectedDocument:true});
    expect(()=>f.controller.input("shared","phone",first.generation,{type:"input_keyboard",eventType:"char",text:"old"})).toThrow();
  });
  it("refuses stale frames and input across ownership changes",async()=>{
    const f=fixture();await f.controller.connect("shared");f.frame(1);
    const previous=f.controller.status("shared");const held=await f.controller.take("shared","owner");
    expect(()=>f.controller.frame("shared",previous.generation)).toThrow();
    expect(()=>f.controller.input("shared","owner",previous.generation,{type:"input_keyboard",eventType:"keyDown",key:"x"})).toThrow();
    expect(f.controller.frame("shared",held.generation)).toBeNull();
    f.frame(1);expect(f.controller.frame("shared",held.generation)).toBeNull();
    f.frame(3);f.frame(2);expect(f.controller.frame("shared",held.generation)?.seq).toBe(3);
  });
  it("keeps ownership and human document taint across disconnect and server restart",async()=>{
    const f=fixture();const held=await f.controller.take("shared","owner");
    await f.controller.input("shared","owner",held.generation,{type:"input_keyboard",eventType:"keyDown",key:"x"});
    f.disconnect();expect(f.controller.status("shared").held).toBe(true);
    const restored=new UnifiedBrowserController({stateFile:f.stateFile,createNative:()=>f.native});restored.register("shared",f.spec);
    expect(restored.status("shared")).toMatchObject({held:true,protectedDocument:true,connected:false});
  });
  it("withholds protected pages before native observations and retains taint after return",async()=>{
    const f=fixture();f.protect();
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_snapshot"},()=>true)).rejects.toThrow();expect(f.called()).toBe(0);
    const held=await f.controller.take("shared","owner");await f.controller.release("shared","owner",held.generation);
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_get_text",arguments:{selector:"body"}},()=>true)).rejects.toThrow();
  });
  it("requires current owner reopen to clear taint and never authorizes revoked turns",async()=>{
    const f=fixture();let held=await f.controller.take("shared","owner");
    await f.controller.input("shared","owner",held.generation,{type:"input_keyboard",eventType:"keyDown",key:"x"});
    held=await f.controller.reopen("shared","owner",held.generation);expect(held.protectedDocument).toBe(false);
    await f.controller.release("shared","owner",held.generation);
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_snapshot"},()=>false)).rejects.toThrow();expect(f.called()).toBe(0);
  });
});
describe("a live view that connects but shows nothing",()=>{
  afterEach(()=>{vi.useRealTimers();});
  const viewed=async()=>{
    vi.useFakeTimers();
    const f=fixture();const connect=vi.spyOn(f.native,"connect");
    const look=async(after:number)=>{await vi.advanceTimersByTimeAsync(after);await f.controller.refresh("shared");await vi.advanceTimersByTimeAsync(0);return f.controller.status("shared");};
    await look(0);expect(connect).toHaveBeenCalledTimes(1);
    return {f,connect,look};
  };
  it("is connected once more, and the picture that comes then is shown",async()=>{
    const {f,connect,look}=await viewed();
    await look(9_000);expect(connect).toHaveBeenCalledTimes(1);
    const again=await look(1_000);expect(connect).toHaveBeenCalledTimes(2);
    expect(again.connected).toBe(true);
    f.frame(1);expect(f.controller.frame("shared",again.generation)?.seq).toBe(1);
    await look(60_000);expect(connect).toHaveBeenCalledTimes(2);
  });
  it("is not connected over and over while it stays silent, and one with a picture is left alone",async()=>{
    const silent=await viewed();
    for(let i=0;i<5;i++)await silent.look(10_000);
    expect(silent.connect).toHaveBeenCalledTimes(2);
    const shown=await viewed();shown.f.frame(1);
    for(let i=0;i<5;i++)await shown.look(10_000);
    expect(shown.connect).toHaveBeenCalledTimes(1);
  });
  it("never asks the owner's own Chrome a second time",async()=>{
    vi.useFakeTimers();
    const f=fixture();const connect=vi.spyOn(f.native,"connect");
    f.controller.register("chrome",{...f.spec,env:{AGENT_BROWSER_CDP:"ws://127.0.0.1:1/fixture"}});
    for(let i=0;i<4;i++){await f.controller.refresh("chrome");await vi.advanceTimersByTimeAsync(10_000);}
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
// A protected page is a privacy barrier, not a broken browser: the tools stay
// listed so the bot can say what is wrong, and every refusal names its cause.
describe("a protected browser explains itself",()=>{
  const snapshot={name:"agent_browser_snapshot"};
  const refusalOf=async(promise:Promise<unknown>)=>{try{await promise;}catch(error){return error as Error&{code?:string;status?:number};}throw new Error("expected a refusal");};
  it("keeps listing tools after the owner typed in the page, and refuses reads with the owner's way out",async()=>{
    const f=fixture();const held=await f.controller.take("shared","owner");
    await f.controller.input("shared","owner",held.generation,{type:"input_keyboard",eventType:"char",text:"x"});
    await f.controller.release("shared","owner",(f.controller.status("shared")).generation);
    const listed=await f.controller.dispatch("shared","tools/list",{},()=>true) as {tools:Array<{name:string}>};
    expect(listed.tools.map(tool=>tool.name)).toEqual(["agent_browser_snapshot","agent_browser_open","agent_browser_upload"]);
    expect(f.controller.status("shared")).toMatchObject({protectedDocument:true,protectedReason:"owner-input"});
    const refused=await refusalOf(f.controller.dispatch("shared","tools/call",snapshot,()=>true));
    expect(refused.code).toBe("browser_protected_owner_input");
    expect(refused.message).toContain("the owner typed or clicked in it");
    // Sean 1.0.20 ruling: the owner is never asked to hand a browser back; the bot is told it gets a new blank tab of its own.
    expect(refused.message).toContain("your next browser call opens a new blank tab of your own");
    expect(refused.message).not.toContain("Reopen blank page");
    expect(refused.message).toContain("Do not switch to another browser");
    expect(f.called()).toBe(0);
  });
  it("does not let the bot navigate away from a page the owner typed in",async()=>{
    const f=fixture();const held=await f.controller.take("shared","owner");
    await f.controller.input("shared","owner",held.generation,{type:"input_mouse",eventType:"mousePressed",x:1,y:1});
    await f.controller.release("shared","owner",f.controller.status("shared").generation);
    const refused=await refusalOf(f.controller.dispatch("shared","tools/call",{name:"agent_browser_open",arguments:{url:"https://example.com/"}},()=>true));
    expect(refused.code).toBe("browser_protected_owner_input");
    expect(f.opened).toEqual([]);expect(f.controller.status("shared").protectedDocument).toBe(true);
  });
  it("names a sensitive page as the cause and lets the bot leave it for an unprotected address",async()=>{
    const f=fixture();f.protect();
    const refused=await refusalOf(f.controller.dispatch("shared","tools/call",snapshot,()=>true));
    expect(refused.code).toBe("browser_protected_sensitive_page");
    expect(refused.message).toContain("password, one-time-code or payment field, an embedded frame");
    expect(refused.message).toContain("agent_browser_open");
    expect(f.controller.status("shared")).toMatchObject({protectedDocument:true,protectedReason:"sensitive-page"});
    // Still sensitive after the navigation: the result is withheld, the lock stays.
    const still=await refusalOf(f.controller.dispatch("shared","tools/call",{name:"agent_browser_open",arguments:{url:"https://still.example/"}},()=>true));
    expect(still.code).toBe("browser_protected_sensitive_page");
    expect(f.controller.status("shared").protectedDocument).toBe(true);
    // Reads stay refused before the bot leaves.
    await expect(f.controller.dispatch("shared","tools/call",snapshot,()=>true)).rejects.toMatchObject({code:"browser_protected_sensitive_page"});
    f.protect(false);
    await expect(f.controller.dispatch("shared","tools/call",snapshot,()=>true)).rejects.toMatchObject({code:"browser_protected_sensitive_page"});
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_open",arguments:{url:"https://example.com/"}},()=>true)).resolves.toMatchObject({content:[{text:"fixture observation"}]});
    expect(f.opened).toEqual(["https://still.example/","https://example.com/"]);
    expect(f.controller.status("shared")).toMatchObject({protectedDocument:false,protectedReason:null});
    await expect(f.controller.dispatch("shared","tools/call",snapshot,()=>true)).resolves.toBeTruthy();
  });
  it("an owner keystroke on a sensitive page makes it an owner lock the bot cannot leave by itself",async()=>{
    const f=fixture();f.protect();
    await expect(f.controller.dispatch("shared","tools/call",snapshot,()=>true)).rejects.toMatchObject({code:"browser_protected_sensitive_page"});
    const held=await f.controller.take("shared","owner");
    await f.controller.input("shared","owner",held.generation,{type:"input_keyboard",eventType:"char",text:"x"});
    await f.controller.release("shared","owner",f.controller.status("shared").generation);
    f.protect(false);
    await expect(f.controller.dispatch("shared","tools/call",{name:"agent_browser_open",arguments:{url:"https://example.com/"}},()=>true)).rejects.toMatchObject({code:"browser_protected_owner_input"});
    expect(f.opened).toEqual([]);
  });
  it("treats a lock saved before causes were recorded as the owner's, and keeps the cause across a restart",async()=>{
    const f=fixture();writeFileSync(f.stateFile,JSON.stringify([["shared",{generation:3,held:false,owner:null,protectedDocument:true}]]));
    const legacy=new UnifiedBrowserController({stateFile:f.stateFile,createNative:()=>f.native});legacy.register("shared",f.spec);
    expect(legacy.status("shared")).toMatchObject({protectedDocument:true,protectedReason:"owner-input"});
    f.protect();const page=fixture();page.protect();
    await expect(page.controller.dispatch("shared","tools/call",snapshot,()=>true)).rejects.toThrow();
    const restored=new UnifiedBrowserController({stateFile:page.stateFile,createNative:()=>page.native});restored.register("shared",page.spec);
    expect(restored.status("shared")).toMatchObject({protectedDocument:true,protectedReason:"sensitive-page"});
  });
  it("keeps listing tools while the owner holds control, and says the owner has it",async()=>{
    const f=fixture();await f.controller.take("shared","owner");
    const listed=await f.controller.dispatch("shared","tools/list",{},()=>true) as {tools:unknown[]};
    expect(listed.tools).toHaveLength(3); // the engine's two and Murage's own upload
    const refused=await refusalOf(f.controller.dispatch("shared","tools/call",snapshot,()=>true));
    expect(refused.code).toBe("browser_held");
    expect(refused.message).toContain("The owner has taken control of this browser");
    await expect(f.controller.dispatch("shared","tools/list",{},()=>false)).rejects.toMatchObject({code:"browser_not_authorized"});
  });
});


describe("persisted person hold migration", () => {
  for (const cloudHome of [false, true]) for (const kind of ["desktop", "companion", "unknown"]) it(`migrates ${kind} with cloudHome=${cloudHome} without ending a hold`, async () => {
    const f = fixture(); const realm = "fixture-realm";
    const legacy = createHash("sha256").update(`${realm}:${kind}`).digest("hex").slice(0,32);
    writeFileSync(f.stateFile, JSON.stringify([["shared", {generation:7,held:true,owner:legacy,protectedDocument:true}]]));
    const controller = new UnifiedBrowserController({stateFile:f.stateFile,createNative:()=>f.native,ownerMigration:{realm,cloudHome}});
    const migrated = kind === "desktop" || (!cloudHome && kind === "companion");
    expect(JSON.parse(readFileSync(f.stateFile,"utf8"))[0][1]).toMatchObject({held:true,owner:migrated?browserOwnerId(realm):legacy});
    controller.register("shared",f.spec);
    expect(controller.status("shared")).toMatchObject({held:true,protectedDocument:true,owner:migrated?browserOwnerId(realm):legacy});
    if (!migrated) {
      await expect(controller.release("shared",browserOwnerId(realm),8,0)).rejects.toThrow();
      await controller.reclaim("shared",browserOwnerId(realm));
    }
    const status = controller.status("shared");
    await expect(controller.release("shared",browserOwnerId(realm),status.generation,(status.control ?? 0)-1)).rejects.toThrow();
    await controller.release("shared",browserOwnerId(realm),status.generation,status.control);
    expect(controller.status("shared").held).toBe(false);
    await controller.close();
  });
});

it("never times out a person's hold, even after a year without a view", async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    await f.controller.take("shared", "owner");
    f.disconnect();
    await vi.advanceTimersByTimeAsync(365 * 24 * 60 * 60 * 1000);
    expect(f.controller.status("shared").held).toBe(true);
    await expect(f.controller.dispatch("shared", "tools/call", {name:"agent_browser_snapshot"}, () => true)).rejects.toMatchObject({code:"browser_held"});
  } finally { await f.controller.close(); vi.useRealTimers(); }
});

describe("an address with a user name and password in it",()=>{
  it.each(["unlimited","full","ask"] as const)("at %s",async level=>{
    const owner=decisionFixture(level);
    d.installProvenanceReader({turnGenerationFor:()=>"g",provenance:()=>({generation:"g",botId:"bot",threadId:"thread",principal:"owner",roomOwnerOnly:true,at:1,initiator:{k:"owner-typed"}}),live:()=>({botId:"bot",turnId:"turn",providerInstanceId:"p",principal:"owner",owner:true,level})});
    const proof={botId:"bot",threadId:"thread",generation:"g"};
    const claim=d.installClaimVerifier(value=>value===proof?proof:undefined)(proof)!;
    const f=fixture();const url="https://user:pass@example.com/";
    try{
      const opening=f.controller.dispatch("shared","tools/call",{name:"agent_browser_open",arguments:{url}},()=>true,{authority:{claim,proof,identity:{threadId:"thread",generation:"g"}}} as never);
      // No limits: only a wipe stops a bot, so the page opens as it did before.
      if(level==="unlimited"){await opening;expect(f.opened).toEqual([url]);}
      else{await expect(opening).rejects.toThrow("must not hold a user name or password");expect(f.opened).toEqual([]);}
    }finally{owner.dispose();}
  });
});
