// When the computer is held awake for the phones.
//
// The setting reads "Keep this computer awake while a phone is paired", so
// that is the rule: the owner asked, the sidecar is really up, and there is a
// phone to serve. Holding a laptop awake for a fleet of zero is a battery bill
// for nothing, and a sidecar that failed serves nobody.
import { describe, expect, it } from "vitest";

import { companionShouldStayAwake } from "./companion-keep-awake.mjs";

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
