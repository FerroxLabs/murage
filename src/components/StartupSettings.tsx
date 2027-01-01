import { useEffect,useState } from "react";
import type { StartupBackgroundState } from "@/types/muragebox";
import { t } from "@/lib/i18n";
import { Switch } from "./SettingsPrimitives";

export function StartupSettingsView({state,busy,error,onChange}:{state:StartupBackgroundState;busy:boolean;error?:string;onChange:(patch:{keepRunning?:boolean;startAtLogin?:boolean})=>void}){
  return <section aria-label="Startup and background" className="space-y-4 rounded-xl bg-card p-4">
    <div><h3 className="text-[15px] font-medium text-ink">Startup &amp; background</h3><p className="mt-1 text-[13px] text-ink-secondary">These settings apply to this Murage installation on this computer.</p></div>
    <div className="flex items-center justify-between gap-4"><div className="min-w-0"><div className="text-[14px] font-medium text-ink">Keep running when the window closes</div><p className="mt-1 text-[12px] text-ink-secondary">Reopen Murage from its menu bar, tray or Dock. Quit stops the app.</p></div><Switch data-setting-control="startup-heading" aria-label="Keep running when the window closes" checked={state.keepRunning} disabled={busy||!state.configurable||(!state.canKeepRunning&&!state.keepRunning)} onClick={()=>onChange({keepRunning:!state.keepRunning})}/></div>
    {state.defaultInherited&&state.platform==="darwin"&&<p className="text-[12px] text-ink-secondary">The Mac default keeps Murage open after its last window closes. Turn this off to quit when you close it.</p>}
    {!state.canKeepRunning&&<p role="status" className="text-[12px] text-warning">No usable tray was detected. Closing the last window quits Murage; keep the window open to continue work.</p>}
    {!state.configurable&&<p className="text-[12px] text-ink-secondary">Save these preferences from the installed desktop app.</p>}
    <div className="flex items-center justify-between gap-4"><div className="min-w-0"><div className="text-[14px] font-medium text-ink">Start when I sign in</div><p className="mt-1 text-[12px] text-ink-secondary">{state.login.openAtLogin?"On. Murage opens when you sign in to this computer.":state.loginUndecided&&state.login.supported?t("startup.waiting"):"Off until you choose it."} Your operating system controls sign-in startup.</p>
      {state.loginUnused&&(state.login.openAtLogin||state.login.requiresApproval)&&<p className="mt-1 text-[12px] text-ink-secondary">Nothing needs this right now</p>}</div><Switch aria-label="Start when I sign in" checked={state.login.openAtLogin} disabled={busy||!state.login.supported} onClick={()=>onChange({startAtLogin:!state.login.openAtLogin})}/></div>
    {state.login.reason&&<p className="text-[12px] text-ink-secondary">{state.login.reason}</p>}
    {state.login.requiresApproval&&!state.loginUnused&&<p role="status" className="text-[12px] text-warning">Approve Murage in your system's Login Items settings to finish enabling startup.</p>}
    {state.login.openAtLogin&&<p className="text-[12px] text-ink-secondary">{state.effectiveKeepRunning&&state.trayAvailable?"Sign-in startup opens quietly in the menu bar or tray.":"Sign-in startup opens the window. Quiet startup requires background mode and a working tray."}</p>}
    <p role="status" className="text-[12px] text-ink-secondary">{state.quitting?"Murage is closing.":state.suspended?"This computer is asleep. Work can resume after it wakes.":state.automationsPaused===true?"Schedules and webhooks are paused. Running tasks and direct requests continue.":"Work runs only while Murage is open and this computer is awake. Sleeping or switching it off stops progress."}</p>
    {error&&<p role="alert" className="text-[13px] text-danger">{error}</p>}
  </section>;
}

function useStartup(){
  const [state,setState]=useState<StartupBackgroundState|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<string>();
  const bridge=window.muragebox?.startup;
  useEffect(()=>{
    if(!bridge)return;let alive=true;
    const stop=bridge.onChange(value=>{if(alive)setState(value);});
    void bridge.status().then(value=>{if(alive)setState(value);}).catch(cause=>{if(alive)setError(cause instanceof Error?cause.message:"Startup settings could not be read.");});
    return()=>{alive=false;stop();};
  },[bridge]);
  const update=async(patch:{keepRunning?:boolean;startAtLogin?:boolean;dismissLoginNotice?:true})=>{
    if(!bridge||busy)return;setBusy(true);setError(undefined);
    try{setState(await bridge.update(patch));}catch(cause){setError(cause instanceof Error?cause.message:"Startup settings could not be changed.");try{setState(await bridge.status());}catch{/* Keep last confirmed state. */}}
    finally{setBusy(false);}
  };
  return {state,bridge,busy,error,update};
}

export function StartupNotice(){
  const {state,busy,error,update}=useStartup();
  const notice=state?.loginNotice;
  if(!notice)return null;
  const offer=notice==="offer";
  return <div role="status" className="flex items-center justify-center gap-3 bg-card px-4 py-2 text-[13px] text-ink">
    <span>{error?t("startup.failed"):t(`startup.${notice}`)}</span>
    {notice!=="failed"&&<button type="button" className="font-medium text-accent" disabled={busy}
      onClick={()=>void update({startAtLogin:offer})}>{offer?t("startup.turnOn"):t("ux.l5a.undo")}</button>}
    <button type="button" className="text-ink-secondary" disabled={busy}
      onClick={()=>void update({dismissLoginNotice:true})}>{t("ux.l5a.dismiss")}</button>
  </div>;
}

export function StartupSettings(){
  const {state,bridge,busy,error,update}=useStartup();
  if(!state)return <section aria-label="Startup and background" className="rounded-xl bg-card p-4"><h3 className="text-[15px] font-medium">Startup &amp; background</h3><p role="status" className="mt-1 text-[13px] text-ink-secondary">{error??(bridge?"Checking startup settings…":"Startup settings are available in the installed desktop app.")}</p></section>;
  return <StartupSettingsView state={state} busy={busy} error={error} onChange={patch=>void update(patch)}/>;
}
