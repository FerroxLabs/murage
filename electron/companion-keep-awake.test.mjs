// When the computer is held awake for the phones.
//
// The setting reads "Keep this computer awake while a phone is paired", so
// that is the rule: the owner asked, the sidecar is really up, and there is a
// phone to serve. Holding a laptop awake for a fleet of zero is a battery bill
// for nothing, and a sidecar that failed serves nobody.
import { describe, expect, it } from "vitest";

import { companionShouldStayAwake, createWorkKeepAwake } from "./companion-keep-awake.mjs";
import { updateRecoveryWords } from "./update-recovery-copy.mjs";

const phone = { id: "p", name: "Phone", createdAt: 1, lastSeenAt: 1, cloudDesktopAccess: false };
const state = (over = {}) => ({ enabled: true, keepAwake: true, devices: [phone], ...over });

describe("keeping the computer awake", () => {
  it("holds it awake when asked, running, and a phone is paired", () => {
    expect(companionShouldStayAwake(state())).toBe(true);
  });

  it("lets it sleep when the owner has not asked", () => {
    expect(companionShouldStayAwake(state({ keepAwake: false }))).toBe(false);
  });

  it("lets it sleep when no phone is paired", () => {
    expect(companionShouldStayAwake(state({ devices: [] }))).toBe(false);
  });

  it("lets it sleep when the sidecar is off or failed", () => {
    expect(companionShouldStayAwake(state({ enabled: false }))).toBe(false);
    expect(companionShouldStayAwake(state({ error: "sidecar stopped responding" }))).toBe(false);
  });

  it("fails towards sleep on anything it cannot read", () => {
    expect(companionShouldStayAwake(null)).toBe(false);
    expect(companionShouldStayAwake(undefined)).toBe(false);
    expect(companionShouldStayAwake(state({ keepAwake: "yes" }))).toBe(false);
    expect(companionShouldStayAwake(state({ devices: undefined }))).toBe(false);
  });
});

it("A7 automatic wake follows mains, battery, unpair and unavailable power",()=>{
  const auto=state({keepAwakeOnMains:true});
  expect(companionShouldStayAwake(auto,false)).toBe(true);
  expect(companionShouldStayAwake(auto,true)).toBe(false);
  expect(companionShouldStayAwake(auto,undefined)).toBe(false);
  expect(companionShouldStayAwake({...auto,devices:[]},false)).toBe(false);
  expect(companionShouldStayAwake({...auto,devices:[{...phone,removalPending:true}]},false)).toBe(false);
  expect(companionShouldStayAwake(state(),true)).toBe(true);
});

it("A7 desktop releases the actual blocker on battery and unpair",async()=>{
  const {readFileSync}=await import("node:fs");
  const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const slice=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
  const calls=[];
  let battery=false;
  const powerSaveBlocker={start:type=>{calls.push(type);return 4;},isStarted:()=>true,stop:id=>calls.push(id)};
  const observe=new Function("powerSaveBlocker","powerMonitor","companionShouldStayAwake",`
    const backgroundLifecycle=null,desktopShutdownStarted=false,companionRunning=()=>true;
    const publicManagedCompanionState=()=>null,publicRemoteAccessState=()=>null,lanPairingView=()=>null,companionLanPairingAtRest=()=>false;
    ${slice("let companionPowerBlocker", "const desktopMark")}
    ${slice("function decorateDesktopCompanionState(", "function companionLaunchOptions(")}
    return decorateDesktopCompanionState;
  `)(powerSaveBlocker,{isOnBatteryPower:()=>battery},companionShouldStayAwake);
  const paired=state({keepAwakeOnMains:true});
  observe(paired);battery=true;observe(paired);
  expect(calls).toEqual(["prevent-app-suspension",4]);
  battery=false;observe(paired);observe({...paired,devices:[]});
  expect(calls).toEqual(["prevent-app-suspension",4,"prevent-app-suspension",4]);
});

describe("F29 the computer stays awake while bots work",()=>{
  // main.mjs's own blocker, its phone rule and its quit, around the real work rule; only Electron is a stand-in.
  async function desk(locale = "en"){
    const {readFileSync}=await import("node:fs");
    const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
    const slice=(a,b)=>{const from=source.indexOf(a),to=source.indexOf(b,from);expect(from,a).toBeGreaterThan(0);expect(to,b).toBeGreaterThan(from);return source.slice(from,to);};
    const world={at:0,battery:false,level:1,on:true,held:null,kinds:[],notices:[],phones:null};
    let id=0;
    const powerSaveBlocker={start:kind=>{expect(world.held).toBe(null);world.kinds.push(kind);return world.held=++id;},isStarted:value=>value===world.held,stop:value=>{expect(value).toBe(world.held);world.held=null;}};
    class Notice{static isSupported(){return true;}constructor(words){this.words=words;}show(){world.notices.push(this.words);}}
    const main=new Function("world","powerSaveBlocker","powerMonitor","companionShouldStayAwake","createWorkKeepAwake","Notification","updateRecoveryWords","app",`
      let desktopShutdownStarted=false;const companionRunning=()=>true,setTimeout=()=>({unref(){}});
      const backgroundLifecycle={observePhones(){},status:()=>({awakeForWork:world.on})};
      const mainWindow={isDestroyed:()=>false,webContents:{executeJavaScript:async code=>{if(world.level===null)throw Error("gone");return new Function("navigator","return "+code)({getBattery:async()=>({level:world.level})});}}};
      ${slice("let companionPowerBlocker", "const desktopMark")}
      ${slice("const workKeepAwake", "// End of the work rule")}
      const serverReady=true,desktopSurfaceSecret="fixture",SERVER_PORT=1,companionLaunchGeneration=1,companionState=async()=>world.phones;
      const fetch=async()=>{if(world.answer===undefined)throw Error("gone");return {ok:true,json:async()=>({paused:false,working:world.answer})};};
      ${slice("  const automation=async(paused)=>{", "  let lastNeedsYou=0;")}
      return {beat(){refreshPhones();return automation().catch(()=>{});},phones:value=>syncCompanionKeepAwake(world.phones=value),work:workKeepAwake,quit(){desktopShutdownStarted=true;syncCompanionKeepAwake(false);}};
    `)(world,powerSaveBlocker,{isOnBatteryPower:()=>world.battery,on(){}},companionShouldStayAwake,options=>createWorkKeepAwake({...options,now:()=>world.at}),Notice,updateRecoveryWords,{getLocale:()=>locale});
    const settle=()=>new Promise(done=>setImmediate(done));
    // The five second beat: `answer` is what the server says, undefined when it does not answer.
    const beats=async(seconds,answer)=>{for(let past=0;past<seconds;past+=5){world.at+=5000;world.answer=answer;await main.beat();await settle();}};
    return {world,main,beats,settle};
  }

  it("holds the computer, not the screen, for as long as work runs and lets go within a minute after the last work",async()=>{
    const {world,beats}=await desk();
    await beats(5,false);expect(world.held).toBe(null);
    await beats(3600,true);expect(world.held).not.toBe(null);expect(world.kinds).toEqual(["prevent-app-suspension"]);
    await beats(20,false);expect(world.held).not.toBe(null);
    await beats(35,false);expect(world.held).toBe(null);
  });
  it("one held computer covers the seconds between two turns",async()=>{
    const {world,beats}=await desk();
    await beats(60,true);await beats(10,false);await beats(60,true);
    expect(world.kinds).toHaveLength(1);
  });
  it("lets go within a minute when the server is gone and answers nothing",async()=>{
    const {world,beats}=await desk();
    await beats(60,true);await beats(55);
    expect(world.held).toBe(null);
  });
  it("lets go at quit and never holds again",async()=>{
    const {world,main,beats}=await desk();
    await beats(60,true);main.quit();expect(world.held).toBe(null);
    await beats(30,true);expect(world.held).toBe(null);
  });
  it("the switch lets go at once, and holds again when it is turned on",async()=>{
    const {world,main,beats}=await desk();
    await beats(60,true);world.on=false;main.work.tick();expect(world.held).toBe(null);
    await beats(30,true);expect(world.held).toBe(null);
    world.on=true;main.work.tick();expect(world.held).not.toBe(null);
  });
  it.each([
    ["en", "Battery below 20%", "Murage no longer keeps this computer awake for your bots. If it goes to sleep, their work waits."],
    ["de-AT", "Akku unter 20 %", "Murage hält diesen Computer nicht mehr für deine Bots wach. Wenn er einschläft, wartet ihre Arbeit."],
  ])("below 20 percent on battery it lets go and shows the %s notice once, until the next time on mains",async(locale,title,body)=>{
    const {world,main,beats}=await desk(locale);
    world.battery=true;world.level=0.2;
    await beats(60,true);expect(world.held).not.toBe(null);expect(world.notices).toEqual([]);
    world.level=0.19;await beats(60,true);
    expect(world.held).toBe(null);expect(world.notices).toEqual([{title,body}]);
    world.battery=false;main.work.tick();expect(world.held).not.toBe(null);
    world.battery=true;await beats(60,true);
    expect(world.held).toBe(null);expect(world.notices).toHaveLength(2);
  });
  it("says nothing about the battery while no bot works",async()=>{
    const {world,beats}=await desk();
    world.battery=true;world.level=0.05;await beats(120,false);
    expect(world.notices).toEqual([]);
  });
  it("on battery a level that can no longer be read lets go within a minute",async()=>{
    const {world,beats}=await desk();
    world.battery=true;world.level=0.8;await beats(60,true);expect(world.held).not.toBe(null);
    world.level=null;await beats(55,true);expect(world.held).toBe(null);
  });
  it("a paired phone and work share one blocker; each ends alone",async()=>{
    const {world,main,beats}=await desk();
    main.phones(state());await beats(60,true);expect(world.kinds).toHaveLength(1);
    main.phones(state({devices:[]}));expect(world.held).not.toBe(null);
    main.phones(state());await beats(55,false);expect(world.held).not.toBe(null);
    main.phones(false);expect(world.held).toBe(null);
  });
});
