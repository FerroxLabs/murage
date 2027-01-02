import { useEffect, useState, type ComponentType } from "react";
import type { StartupBackgroundState } from "@/types/muragebox";
import { t } from "@/lib/i18n";
import type { SetRowProps } from "./settings/SettingRows";
import { Switch } from "./SettingsPrimitives";

type StartupRowProps = Pick<SetRowProps, "title" | "text" | "actions" | "children">;
type StartupRows = { Row: ComponentType<StartupRowProps>; keepRunning: string; startAtLogin: string };

function StartupRow({ title, text, actions, children }: StartupRowProps) {
  return <div className="space-y-2 px-4 py-2.5">
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0"><p className="text-[14px] font-medium text-ink">{title}</p><p className="text-[12px] text-ink-secondary">{text}</p></div>
      {actions}
    </div>
    {children}
  </div>;
}

export function StartupSettingsView({ state, busy, error, onChange, rows }: {
  state: StartupBackgroundState; busy: boolean; error?: string; rows?: StartupRows;
  onChange: (patch: { keepRunning?: boolean; startAtLogin?: boolean }) => void;
}) {
  const { Row = StartupRow, keepRunning: keep = "Keep running when the window closes", startAtLogin: signIn = "Start when I sign in" } = rows ?? {};
  const controls = <>
    <Row title={keep} text="Reopen Murage from its menu bar, tray or Dock. Quit stops the app." actions={
      <Switch data-setting-control="startup-heading" aria-label={keep} checked={state.keepRunning}
        disabled={busy || !state.configurable || (!state.canKeepRunning && !state.keepRunning)}
        onClick={() => onChange({ keepRunning: !state.keepRunning })} />
    }>
      {state.defaultInherited && state.platform === "darwin" && <p className="text-[12px] text-ink-secondary">The Mac default keeps Murage open after its last window closes. Turn this off to quit when you close it.</p>}
      {!state.canKeepRunning && <p role="status" className="text-[12px] text-warning">No usable tray was detected. Closing the last window quits Murage; keep the window open to continue work.</p>}
      {!state.configurable && <p className="text-[12px] text-ink-secondary">Save these preferences from the installed desktop app.</p>}
    </Row>
    <Row title={signIn} text={state.login.openAtLogin ? "On. Murage opens when you sign in to this computer." : state.loginUndecided && state.login.supported ? t("startup.waiting") : "Off until you choose it."} actions={
      <Switch aria-label={signIn} checked={state.login.openAtLogin} disabled={busy || !state.login.supported}
        onClick={() => onChange({ startAtLogin: !state.login.openAtLogin })} />
    }>
      {state.loginUnused && (state.login.openAtLogin || state.login.requiresApproval) && <p className="text-[12px] text-ink-secondary">Nothing needs this right now</p>}
      {state.login.reason && <p className="text-[12px] text-ink-secondary">{state.login.reason}</p>}
      {state.login.requiresApproval && !state.loginUnused && <p role="status" className="text-[12px] text-warning">Approve Murage in your system's Login Items settings to finish enabling startup.</p>}
      {state.login.openAtLogin && <p className="text-[12px] text-ink-secondary">{state.effectiveKeepRunning && state.trayAvailable ? "Sign-in startup opens quietly in the menu bar or tray." : "Sign-in startup opens the window. Quiet startup requires background mode and a working tray."}</p>}
    </Row>
    <div className="px-4 py-2.5">
      <p role="status" className="text-[12px] text-ink-secondary">{state.quitting ? "Murage is closing." : state.suspended ? "This computer is asleep. Work can resume after it wakes." : state.automationsPaused === true ? "Schedules and webhooks are paused. Running tasks and direct requests continue." : "Work runs only while Murage is open and this computer is awake. Sleeping or switching it off stops progress."}</p>
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    </div>
  </>;
  if (rows) return controls;
  return <section aria-label="Startup and background" className="divide-y divide-hairline/40 rounded-xl bg-card">
    <h3 className="px-4 py-2.5 text-[15px] font-medium text-ink">Startup &amp; background</h3>
    {controls}
  </section>;
}

export function useStartup(){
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

export function StartupSettings({ rows }: { rows?: StartupRows } = {}){
  const {state,bridge,busy,error,update}=useStartup();
  if(!state&&rows)return <p role="status" className="px-4 py-2.5 text-[13px] text-ink-secondary">{error??(bridge?"Checking startup settings…":"Startup settings are available in the installed desktop app.")}</p>;
  if(!state)return <section aria-label="Startup and background" className="rounded-xl bg-card p-4"><h3 className="text-[15px] font-medium">Startup &amp; background</h3><p role="status" className="mt-1 text-[13px] text-ink-secondary">{error??(bridge?"Checking startup settings…":"Startup settings are available in the installed desktop app.")}</p></section>;
  return <StartupSettingsView rows={rows} state={state} busy={busy} error={error} onChange={patch=>void update(patch)}/>;
}
