// @vitest-environment jsdom
import { act,createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect,it,vi } from "vitest";
import * as startup from "./StartupSettings";
import type { StartupBackgroundState } from "@/types/muragebox";

it.each(["enabled","offer"] as const)("A2 %s line acts on the confirmed login setting",async loginNotice=>{
  const enabled=loginNotice==="enabled";
  const state={loginNotice,login:{openAtLogin:enabled,supported:true}} as StartupBackgroundState;
  const update=vi.fn(async()=>({...state,loginNotice:undefined}));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("muragebox",{startup:{status:async()=>state,update,onChange:()=>()=>{}}});
  const container=document.createElement("div"),root=createRoot(container);
  try{
    await act(async()=>root.render(createElement(startup.StartupNotice??startup.StartupSettings)));
    const action=Array.from(container.querySelectorAll("button")).find(b=>b.textContent===(enabled?"Undo":"Turn on"));
    expect(action?.textContent).toBe(enabled?"Undo":"Turn on");
    await act(async()=>action!.click());
    expect(update).toHaveBeenCalledWith({startAtLogin:!enabled});
    expect(container.textContent).toBe("");
  }finally{await act(async()=>root.unmount());vi.unstubAllGlobals();}
});

it("manual Mac startup shows Login Items approval without routines or phones",async()=>{
  const shell="../../electron/";
  const {createBackgroundLifecycle}=await import(shell+"background-lifecycle.mjs");
  const {createBackgroundLogin}=await import(shell+"background-login.mjs");
  let status="not-registered";
  const app={getLoginItemSettings:()=>({status,openAtLogin:false}),
    setLoginItemSettings:({openAtLogin}:{openAtLogin:boolean})=>{if(openAtLogin)status="requires-approval";}};
  const platform="darwin";
  const login=createBackgroundLogin({platform,app,installed:true,primaryProfile:true,profileDir:"/fixture/profile"});
  const lifecycle=createBackgroundLifecycle({platform,login,window:()=>null,loadPreferences:()=>({}),savePreferences:()=>{},
    automationStatus:async()=>({startupRoutine:"none",hasRoutines:false})});
  await lifecycle.refresh();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("muragebox",{startup:{status:async()=>lifecycle.status(),update:lifecycle.update,onChange:()=>()=>{}}});
  const container=document.createElement("div"),root=createRoot(container);
  try{
    await act(async()=>root.render(createElement(startup.StartupSettings)));
    const toggle=container.querySelector<HTMLButtonElement>('[aria-label="Start when I sign in"]')!;
    await act(async()=>toggle.click());
    expect([status,toggle.getAttribute("aria-checked"),container.textContent?.includes("Login Items")])
      .toEqual(["requires-approval","false",true]);
    expect(container.textContent).not.toContain("Nothing needs this right now");
  }finally{await act(async()=>root.unmount());lifecycle.dispose();vi.unstubAllGlobals();}
});
