// Settings → Backups. The state hooks below make exactly the bridge calls the
// old General-section panels made, with the same revision checks, consent
// resets, locks and credential clearing; the views only arrange them.
import { useEffect, useMemo, useRef, useState } from "react";
import { setSettingsMode, type SettingsMode } from "@/lib/settings-mode";
import { AdvancedSection, HowThisWorks, SetInAdvancedButton, Switch } from "./SettingsPrimitives";
import { OffsiteCleanup, OffsiteDetails, OffsiteRecover, OffsiteRefresh, OffsiteStatus, useBackupRemote } from "./BackupRemoteSettings";
import { backupSwitchPress, enabledSchedule, scheduleCardNotice, scheduleDraft, scheduleError, scheduleNeedsReview, schedulePhase, closedJobLabel, closedResultLabel, type ScheduleDraft } from "./backup-schedule-ui";
import { api, useStore } from "@/state/store";
import { HeldAfterRestore } from "./HeldAfterRestore";
import { RestoreJobCard } from "./RestoreJobCard";
import { openInboxLink } from "@/lib/open-inbox-link";
import { t } from "@/lib/i18n";
import { backupWaitingSentence, type BackupWaitingBot } from "../../shared/backup-waiting";
import { BACKUP_UNAVAILABLE_SENTENCES } from "../../shared/backup-capture-failure.mjs";
import { backupHeadline, backupSummary, closedJobBlockedReason, closedJobCanSetUp, closedJobNotice, cloudKeyMoved, cloudKeyNotice, cloudKeyNoticeText, completeBackupSetup, recoveryKeyError, recoveryKeyResult, runNowError, setUpClosedJob, timeZoneChoices, type BackupModeBridge, type BackupScheduleBridge, type BackupSummary } from "./backups-section-ui";

const card = "min-w-0 space-y-3 rounded-xl border border-hairline/40 bg-card p-4";
const scheduleInput = "mt-1 min-h-11 w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink focus:ring-2 focus:ring-accent-border disabled:opacity-50";
const scheduleButton = "min-h-11 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const primaryButton = "min-h-11 rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-accent-ink hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const checkbox = "mt-1 size-4 shrink-0 accent-accent focus-visible:ring-2 focus-visible:ring-accent-border";
const switchFocus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border";

/** SIMPLE-COPY 2 and 9 B6: the sentences each Backups card moves behind How this works, word for word, as pure
 *  components so every branch can be rendered on its own. */
export function BackupHeadlineHowThisWorks({interrupted,tryRestore=false}:{interrupted:boolean;tryRestore?:boolean}) {
  return <>{tryRestore&&<p>To be sure a restore works, try one from Restore.</p>}{interrupted&&<><p>The last backup didn't finish; backups are paused until you clear it</p><p>The last backup stopped before Murage could confirm it, so backups are paused. Your workspace was not changed. Clear this to back up again. If it happens again, check that the backup folder and recovery key are still available.</p></>}</>;
}
export function ScheduleSetupHowThisWorks({refsChosen,existingKeyFlow,platform,closedSupported}:{refsChosen:boolean;existingKeyFlow:boolean;platform?:string;closedSupported:boolean}) {
  return <>
    <p>Set a time and limits, then tick the box.</p>
    <p>Murage can save an encrypted copy of your settings, conversations, files and message history every day.</p>
    {!refsChosen&&<p>{existingKeyFlow
      ? "Pick a folder to keep your backups in. Murage makes your recovery key for you, keeps it somewhere outside that folder, and asks you once before switching daily backups on."
      : "Choose the folder to keep your backups in, and the recovery key that opens them. Murage doesn't create that key yet: choose a key file you already have. No recovery key is created or exported here."}</p>}
    {!refsChosen&&existingKeyFlow&&<p>Murage can use a key file you already keep instead of making a new one. You pick the folder, then the key file. Murage never shows or keeps the secret part.</p>}
    {refsChosen&&<>
      <p>Your recovery key opens your backups. Keep a copy somewhere other than the backup folder: without it nobody, including you, can open them.</p>
      <p>Your computer's time zone is filled in. Start typing to pick another, such as Asia/Bangkok.</p>
      <p>Only while you're signed in to this computer; it won't wake a sleeping computer. Turning this on sets up a background job for your user account.</p>
      {!closedSupported&&<p>{platform==="win32"?"Backing up while Murage is closed isn't available on Windows yet. Backups while Murage is open work without it.":"Backing up while Murage is closed needs a supported desktop app, backup tool and your signed-in session. Backups while Murage is open work without it."}</p>}
      <p>Allow Murage to close and reopen its own window when it's idle, so it can take the backup. Murage does that itself, so you never need to quit it.</p>
      <p>To turn on, set a time and the backup limits, then tick the box above.</p>
    </>}
  </>;
}
export function RecoveryKeyHowThisWorks() {
  return <p>It is the only thing that can open your backups: without it nobody, including you, can get your work back. Keep a copy somewhere else: a USB drive, another computer, or your password manager.</p>;
}
export function RestoreHowThisWorks({offsite,sftp,connection,listed,downloaded}:{offsite:boolean;sftp:boolean;connection?:string;listed:boolean;downloaded:boolean}) {
  return <>
    <p>{t("settings.l5.restore.existingHint")}</p>
    <p>Backup mode closes this window and opens a separate recovery screen. There you can restore an encrypted backup into a new installation that stays paused for review, or make a one-off backup. Finish current work first.</p>
    <p>Backups keep your settings, conversations, files and message history. Anything stored outside Murage, such as your own folders, is not included. Older recovery files still work but hold a smaller copy.</p>
    {offsite&&<p>You can recover an off-site copy even if the original local backup is gone{sftp?", or on a new computer: add the SFTP destination there, add its new key to the server, choose the same off-site password file and test the connection":""}. Finding and downloading use your {connection??(sftp?"SFTP connection":"storage connection")}. Your current Murage data stays unchanged.</p>}
    {listed&&<p>Listed copies are not verified yet. Download checks the selected copy and saves it in a new private folder.</p>}
    {downloaded&&<p>Finish current work, then open Backup mode. Choose this backup.age file and your recovery key. It is restored into a new folder for you to review, and your current data stays as it is.</p>}
  </>;
}

/** Restore from a backup on this computer (Backup mode). */
export function BackupSettingsView({supported,busy,error,unavailable,onRestart,hideAction=false,pageMode}:{supported:boolean;busy:boolean;error?:string;unavailable?:"tool"|"closing";onRestart:()=>void;hideAction?:boolean;pageMode?:SettingsMode}) {
  const piped=pageMode!==undefined;
  return <div className="space-y-3">
    {!piped&&<><h4 className="text-[13px] font-medium text-ink">From a backup on this computer</h4>
    <p className="text-[13px] text-ink-secondary">Backup mode closes this window and opens a separate recovery screen. There you can restore an encrypted backup into a new installation that stays paused for review, or make a one-off backup. Finish current work first.</p>
    <p className="text-[13px] text-ink-secondary">Backups keep your settings, conversations, files and message history. Anything stored outside Murage, such as your own folders, is not included. Older recovery files still work but hold a smaller copy.</p></>}
    {!supported&&<p role="status" className="text-[13px] text-ink-secondary">{unavailable?BACKUP_UNAVAILABLE_SENTENCES[unavailable]:"Encrypted backups work in the Murage desktop app."}</p>}
    {error&&<p role="alert" className="text-[13px] text-danger">{error}</p>}
    {!hideAction&&<button type="button" disabled={!supported||busy} onClick={onRestart} className={scheduleButton}>{busy?"Preparing Backup mode…":"Restart into Backup mode"}</button>}
  </div>;
}

function useBackupMode() {
  const [supported,setSupported]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState<string>(),[unavailable,setUnavailable]=useState<"tool"|"closing">();
  useEffect(()=>{
    let active=true,timer:number|undefined;
    // Backup mode needs the same checked tool; keep asking until it is ready.
    const read=()=>void window.muragebox?.backup?.status().then(value=>{if(!active)return;setSupported(value.supported);setUnavailable(value.unavailable);if(!value.supported)timer=window.setTimeout(read,3000);}).catch(()=>{});
    read();
    return()=>{active=false;if(timer!==undefined)window.clearTimeout(timer);};
  },[]);
  const restart=async()=>{
    if(busy)return;setBusy(true);setError(undefined);
    try{await window.muragebox?.backup?.restart();}
    catch(cause){setError(cause instanceof Error&&cause.message.includes("BACKUP_WORK_ACTIVE")?"Work is still active. Finish or stop it before restarting into Backup mode.":"Backup mode could not open. Your data is preserved; check that work is idle and try again.");}
    finally{setBusy(false);}
  };
  return {supported,busy,error,unavailable,restart};
}

export type ScheduleArea = "summary" | "schedule" | "advanced";

export function useBackupSchedule() {
  const [status,setStatus]=useState<BackupScheduleStatus|null>(null);
  const [draft,setDraft]=useState<ScheduleDraft>(()=>scheduleDraft({enabled:false,preUpgrade:false}));
  const [consent,setConsent]=useState(false),[busy,setBusy]=useState(false),[stale,setStale]=useState(false);
  const [error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null),[area,setArea]=useState<ScheduleArea>("schedule");
  const [closed,setClosed]=useState<BackupClosedStatus|null>(null),[closedStale,setClosedStale]=useState(false),[closedAction,setClosedAction]=useState<string|null>(null);
  const [createdKey,setCreatedKey]=useState<{label:string;publicKey:string|null;folder:string}|null>(null),[confirmRun,setConfirmRun]=useState(false);
  const [keyCopy,setKeyCopy]=useState<string|null>(null);
  const [cloudKey,setCloudKey]=useState<{provider:string;label:string}|null>(null);
  const [closedSetupFailed,setClosedSetupFailed]=useState(false);
  const gate=useRef(false),dirty=useRef(false),mounted=useRef(true),version=useRef(0);
  const bridge=window.muragebox?.backupSchedule as BackupScheduleBridge|undefined;
  const closedBridge=window.muragebox?.backupClosed;
  const modeBridge=window.muragebox?.backup as BackupModeBridge|undefined;
  const apply=(next:BackupScheduleStatus,expected:number)=>{
    if(!mounted.current||expected!==version.current)return;
    setStatus(next);setStale(false);
    if(!dirty.current)setDraft(scheduleDraft(next.schedule));
  };
  const applyClosed=(next:BackupClosedStatus,expected:number)=>{if(mounted.current&&version.current===expected){setClosed(next);setClosedStale(false);}};
  const refreshClosed=async(expected:number)=>{if(closedBridge)try{applyClosed(await closedBridge.status(),expected);}catch{if(mounted.current&&version.current===expected)setClosedStale(true);}};
  // A key an earlier release left in a folder that syncs to the cloud.
  const refreshCloudKey=async(expected:number)=>{if(!modeBridge?.recoveryKeyCloudNotice)return;let next=null;try{next=cloudKeyNotice(await modeBridge.recoveryKeyCloudNotice());}catch{/* no notice */}if(mounted.current&&expected===version.current)setCloudKey(next);};
  const refresh=async(expected:number)=>{let next:BackupScheduleStatus|null=null;if(bridge){next=await bridge.status();apply(next,expected);}await refreshClosed(expected);await refreshCloudKey(expected);return next;};
  useEffect(()=>{
    mounted.current=true;const expected=++version.current;
    void refresh(expected).catch(()=>{if(mounted.current&&expected===version.current)setStale(true);});
    return()=>{mounted.current=false;version.current++;};
  },[]);
  useEffect(()=>{
    // Also while the backup tool is still being checked after a start, so
    // the page turns ready without being reopened.
    if(!status?.pending&&!status?.enabled&&!(status&&!status.supported&&status.checking))return;
    let active=true,inFlight=false;
    const timer=window.setInterval(async()=>{
      if(gate.current||inFlight)return;
      inFlight=true;const expected=version.current;
      try{const next=await bridge?.status();if(active&&next){apply(next,expected);await refreshClosed(expected);}}
      catch{if(active&&mounted.current&&expected===version.current)setStale(true);}
      finally{inFlight=false;}
    },2000);
    return()=>{active=false;window.clearInterval(timer);};
  },[status?.pending,status?.enabled,status?.supported,status?.checking,bridge,closedBridge]);
  const run=async(where:ScheduleArea,work:(expected:number)=>Promise<void>,describe:(cause:unknown)=>string=scheduleError)=>{
    if(gate.current||!bridge)return;
    gate.current=true;const expected=++version.current;setBusy(true);setError(null);setNotice(null);setArea(where);
    try{await work(expected);}
    catch(cause){if(mounted.current&&expected===version.current){setError(describe(cause));try{await refresh(expected);}catch{setStale(true);}}}
    finally{gate.current=false;if(mounted.current)setBusy(false);}
  };
  const unavailable=!bridge||!status?.supported;
  const locked=unavailable||busy||stale||Boolean(status?.pending);
  const editingLocked=locked||Boolean(status?.relaunchBlocked)||Boolean(status?.enabled)||Boolean(status&&scheduleNeedsReview(status.phase))||Boolean(status?.schedule.preUpgrade&&status.preUpgradeSupported!==true);
  const closedRegistered=Boolean(closedBridge&&closed?.supported&&closed.state==="installed"&&!closedStale);
  const choices=status&&(!draft.closedApp||closedRegistered)?enabledSchedule(draft,status,consent):null;
  const lastClosed=closedResultLabel(status?.lastClosedResult??closed?.lastClosedResult);
  const edit=<K extends keyof ScheduleDraft,>(key:K,value:ScheduleDraft[K])=>{dirty.current=true;setDraft(current=>({...current,[key]:value}));setConsent(false);};
  const closedOperation=(action:"stage"|"install"|"disable")=>run("advanced",async expected=>{
    if(!closedBridge)return;setClosedAction(action);
    try{
      const next=await closedBridge[action]();applyClosed(next,expected);
      if(action==="disable"){dirty.current=false;setConsent(false);}
      await refresh(expected);
      if(mounted.current&&expected===version.current)setNotice(closedJobNotice(action,next));
    }finally{if(mounted.current)setClosedAction(null);}
  });
  /** Ticking "Also back up when Murage is closed" sets up the background job
   * with the same prepare → register calls, then records the choice only once
   * registration and capability are confirmed. Unticking only clears the choice. */
  const closedAllowed=Boolean(closedBridge&&closed?.supported&&!closedStale&&closedJobCanSetUp(closed.state)&&(!closedRegistered||status?.closedAppSupported===true));
  const setClosedApp=(checked:boolean)=>{
    if(!checked){edit("closedApp",false);return;}
    if(closedRegistered){edit("closedApp",true);return;}
    const from=closed?.state;
    void run("schedule",async expected=>{
      if(!closedBridge)return;setClosedAction("setup");
      try{
        const last=await setUpClosedJob(closedBridge,from,next=>applyClosed(next,expected));
        const fresh=await refresh(expected);
        if(!mounted.current||expected!==version.current)return;
        if(last)setNotice(closedJobNotice(last.action,last.next));
        const registered=(last?last.next.state:from)==="installed";
        // A cancel is the person's choice, not the system's refusal.
        setClosedSetupFailed(!registered&&!last?.next.cancelled);
        if(registered&&!(last?.next.cancelled)&&fresh?.closedAppSupported===true)edit("closedApp",true);
      }catch(cause){if(mounted.current&&expected===version.current)setClosedSetupFailed(true);throw cause;}
      finally{if(mounted.current)setClosedAction(null);}
    });
  };
  const selectReferences=()=>void run("schedule",async expected=>{
    const next=await bridge!.selectReferences();if("cancelled"in next){if(mounted.current)setNotice("Selection cancelled. Schedule unchanged.");return;}
    apply(next,expected);setConsent(false);if(mounted.current)setNotice("Backup folder and recovery key chosen. Daily backups are not on yet.");
  });
  /** One act of setup: the folder picker, the key Murage writes itself, one
   * confirmation — the schedule goes on AND the first backup is taken, because
   * a schedule with no backup behind it reads as success and protects nothing.
   * The sequence itself lives in completeBackupSetup so it can be tested
   * without a browser. */
  const setUp=bridge?.setUp?(options?:{existingKey?:boolean})=>void run("schedule",async expected=>{
    const guard=<T,>(apply:(value:T)=>void)=>(value:T)=>{if(mounted.current&&expected===version.current)apply(value);};
    // A pre-update backup ticked under Advanced before setup is kept.
    const pending=dirty.current?{preUpgrade:draft.preUpgrade}:undefined;
    const outcome=await completeBackupSetup(bridge!,options,{
      applyStatus:next=>{dirty.current=false;apply(next,expected);setConsent(false);},
      createdKey:guard(setCreatedKey),
      notice:guard(setNotice),
    },pending);
    if(!mounted.current||expected!==version.current)return;
    if(outcome.state==="first-backup-failed"){setNotice(null);setError(outcome.message);}
  },cause=>recoveryKeyError(cause,scheduleError(cause))):undefined;
  /** A second copy of the key, somewhere other than the backup folder. The
   * secret is read and written in the desktop process; this only learns a name. */
  const saveKeyCopy=modeBridge?.saveRecoveryKeyCopy?()=>void run("schedule",async expected=>{
    let result:ReturnType<typeof recoveryKeyResult>;
    try{result=recoveryKeyResult(await modeBridge.saveRecoveryKeyCopy!());}
    catch(cause){if(mounted.current&&expected===version.current)setError(recoveryKeyError(cause,"The copy could not be saved. Your recovery key is unchanged. Try again."));return;}
    if(!mounted.current||expected!==version.current)return;
    if("cancelled"in result){setNotice("No copy was saved. Your recovery key is unchanged.");return;}
    setKeyCopy(result.label);setNotice(`A copy of your recovery key was saved as ${result.label}.`);
  }):undefined;
  /** Moves the key off the synced folder, backups and all; the page learns names only. */
  const moveCloudKey=modeBridge?.moveRecoveryKey?()=>void run("schedule",async expected=>{
    let message:string;
    try{message=cloudKeyMoved(await modeBridge.moveRecoveryKey!());}
    catch(cause){if(mounted.current&&expected===version.current)setError(recoveryKeyError(cause,"Your recovery key was not moved. It is where it was, and your backups still use it. Try again."));return;}
    if(!mounted.current||expected!==version.current)return;
    setCloudKey(null);setNotice(message);await refresh(expected);
  }):undefined;
  const keepCloudKey=modeBridge?.keepRecoveryKeyHere?()=>void run("schedule",async expected=>{
    await modeBridge.keepRecoveryKeyHere!();
    if(mounted.current&&expected===version.current)setCloudKey(null);
  }):undefined;
  const turnOn=async(expected:number,schedule:NonNullable<typeof choices>)=>{
    if(!status)return;const next=await bridge!.configure(status.revision,{...schedule,allowIdleRestart:true,...(schedule.closedApp===true?{allowClosedApp:true}:{})});dirty.current=false;apply(next,expected);setConsent(false);await refreshClosed(expected);
    if(mounted.current)setNotice(next.enabled?next.schedule.closedApp===true?"Daily backups are on, including while Murage is closed and you are signed in.":"Daily backups are on. Backups while Murage is closed are off.":"Settings saved; daily backups are still off.");
  };
  const enable=()=>void run("schedule",async expected=>{if(choices)await turnOn(expected,choices);});
  /** The Backups on/off switch on the summary card. A press always does
   * something: turns backups on or off, or says in words why it can't. */
  const toggleBackups=()=>{
    if(!status)return;const press=backupSwitchPress(draft,status);
    if(press.action==="disable"){disable();return;}
    if(press.action==="enable"){const schedule=press.schedule;void run("summary",async expected=>{await turnOn(expected,schedule);});return;}
    setArea("summary");setNotice(null);setError(press.message);
  };
  const disable=()=>void run("schedule",async expected=>{
    if(!status)return;const next=await bridge!.configure(status.revision,{...status.schedule,enabled:false});dirty.current=false;apply(next,expected);setConsent(false);
    if(mounted.current)setNotice("Daily backups are off for future backups. An existing transfer is not cancelled.");
  });
  const canRunNow=Boolean(bridge?.runNow&&status?.supported&&status.refs&&!locked&&!scheduleNeedsReview(status.phase));
  const runNow=()=>void run("summary",async expected=>{
    setConfirmRun(false);if(!status||!bridge?.runNow)return;
    // Said while the start is under way, so Continue is never followed by nothing.
    if(mounted.current)setNotice("Getting ready. Murage will close and reopen this window to take the backup.");
    let next:BackupScheduleStatus;try{next=await bridge.runNow(status.revision);}catch(cause){if(mounted.current)setNotice(null);throw cause;}apply(next,expected);
    if(mounted.current&&expected===version.current)setNotice("Backup requested. Murage will close and reopen this window to take it.");
  // Waiting on a person: the status (refreshed by run) names who, with the
  // ways out, just above; saying it here again would be the same line twice.
  },cause=>String(cause instanceof Error?cause.message:cause).includes("BACKUP_WAITING_ON_YOU")?"":runNowError(cause,{folderName:status?.refs?.destinationLabel}));
  const canClearReview=Boolean(bridge?.clearReview&&status?.phase==="needs-review"&&!status.pending);
  const clearReview=()=>void run("summary",async expected=>{
    if(!status||!bridge?.clearReview)return;
    const next=await bridge.clearReview(status.revision);apply(next,expected);
    if(mounted.current&&expected===version.current)setNotice("Cleared. Back up now or the next daily backup will try again.");
  });
  const refreshNow=(where:ScheduleArea="advanced")=>void run(where,async expected=>{await refresh(expected);});
  return {bridge,closedBridge,modeBridge,status,draft,consent,setConsent,busy,stale,error,notice,area,closed,closedStale,closedAction,closedSetupFailed,createdKey,keyCopy,cloudKey,moveCloudKey,keepCloudKey,confirmRun,setConfirmRun,
    unavailable,locked,editingLocked,closedRegistered,closedAllowed,choices,lastClosed,edit,closedOperation,setClosedApp,selectReferences,setUp,saveKeyCopy,enable,disable,toggleBackups,canRunNow,runNow,canClearReview,clearReview,refreshNow};
}
export type ScheduleController=ReturnType<typeof useBackupSchedule>;

function ScheduleMessages({s,area,attention=[]}:{s:ScheduleController;area:ScheduleArea;attention?:readonly string[]}) {
  if(s.area!==area)return null;
  // A failed Back up now says the same sentence as the Needs attention list
  // above it (the missing folder, 0.1.60 Windows final 2 L1): said once.
  const error=s.error&&!attention.some(line=>line.includes(s.error!))?s.error:null;
  return <>{error&&<p role="alert" className="text-[13px] text-danger">{error}</p>}{s.notice&&<p role="status" className="text-[13px] text-ink-secondary">{s.notice}</p>}</>;
}
/** Status, lock and failure lines for the schedule, shown on whichever of
 * the setup or schedule card is visible so they are never folded away. */
function ScheduleState({s,attention,pageMode}:{s:ScheduleController;attention:readonly string[];pageMode?:SettingsMode}) {
  const {status,bridge,unavailable,stale,closedStale}=s;
  const local=s.area==="schedule"?s.error:null;
  const notice=scheduleCardNotice(local,status?.error,attention,status?.refs?.destinationLabel);
  const compactOff=pageMode==="simple"&&status?.supported&&status.refs&&!status.enabled&&!status.pending&&status.phase==="idle";
  return <>
    <p role="status" className="text-[13px] font-medium text-ink">{status?<>{!compactOff&&`Daily backups are ${status.enabled?"on":"off"}. `}{schedulePhase(status.phase)}</>:bridge?"Checking schedule status…":"Scheduling unavailable in this window"}</p>
    {unavailable&&(!bridge||status)&&!status?.unavailable&&<p className="text-[13px] text-ink-secondary">Scheduled backups work in the Murage desktop app.</p>}
    {status?.pending&&<p role="status" className="text-[13px] text-ink-secondary">Backup work is pending. Settings are locked; status updates automatically.</p>}
    {stale&&<p role="alert" className="text-[13px] text-warning">Status refresh failed. The last confirmed state is shown; changes are locked. Refresh schedule status to try again.</p>}
    {closedStale&&<p role="alert" className="text-[12px] text-warning">Background job status could not be refreshed. The last confirmed state is shown; backing up while Murage is closed is blocked. Refresh schedule status to try again.</p>}
    {notice&&<p role="alert" className="text-[13px] text-danger">{notice}</p>}
    {s.area==="schedule"&&s.notice&&<p role="status" className="text-[13px] text-ink-secondary">{s.notice}</p>}
  </>;
}
function PreUpgradeWarning({s}:{s:ScheduleController}) {
  const {status,draft}=s;
  return status&&(status.schedule.preUpgrade||draft.preUpgrade)&&status.preUpgradeSupported!==true?<p className="text-[13px] text-warning">Pre-upgrade backups are unavailable in this app. Your saved choices are preserved. Use a supported updater before enabling this option.</p>:null;
}

/** A recovery key an earlier release left in a folder that syncs to the
 * cloud, said once: Move takes it, and the backups with it, to this computer
 * only; Keep here leaves it. */
export function RecoveryKeyCloudNotice({s}:{s:ScheduleController}) {
  if(!s.cloudKey||!s.moveCloudKey||!s.keepCloudKey)return null;
  const text=cloudKeyNoticeText(s.cloudKey);
  return <div role="status" className="min-w-0 space-y-2 rounded-lg border border-hairline/40 p-3 text-[13px] text-ink">
    <p className="break-words font-medium">{text.title}</p>
    <p className="break-words text-ink-secondary">{text.detail}</p>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={primaryButton} disabled={s.busy} onClick={s.moveCloudKey}>Move</button>
      <button type="button" className={scheduleButton} disabled={s.busy} onClick={s.keepCloudKey}>Keep here</button>
    </div>
  </div>;
}

/** The key Murage just made, and the one thing left to do with it. Shown while
 * setup is still on screen AND after backups are on, because the key matters
 * far more than the schedule does. */
export function RecoveryKeyKeepsafe({s,pageMode}:{s:ScheduleController;pageMode?:SettingsMode}) {
  const piped=pageMode!==undefined;
  const {createdKey,keyCopy}=s;
  // Setup now takes the first backup at once, and that backup closes and
  // reopens the window, so the key note made during setup is gone before the
  // person can act on it. The saved key's name survives in the status, and
  // the desktop app still knows where the key is, so the copy stays offered.
  const saved=s.status?.refs?.recoveryLabel;
  if(!createdKey){
    if(!saved||!s.saveKeyCopy)return null;
    return <div role="status" className="min-w-0 space-y-2 rounded-xl border border-warning/40 bg-warning/[0.06] p-4 text-[13px] text-ink">
      <p className="break-words text-[15px] font-medium">Save your recovery key</p>
      <p className="break-words font-medium">Your recovery key is <span data-copy-value="path">{saved}</span>.</p>
      <p className="text-ink-secondary">{piped?"Without this key, nobody can open your backups. Keep a copy somewhere else.":"It is the only thing that can open your backups: without it nobody, including you, can get your work back. Keep a copy somewhere else: a USB drive, another computer, or your password manager."}</p>
      {keyCopy&&<p className="break-words text-ink-secondary">A copy was saved as {keyCopy}.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={scheduleButton} disabled={s.busy} onClick={s.saveKeyCopy}>Save a copy…</button>
      </div>
      {piped&&<HowThisWorks id="backup-key-how-this-works" mode={pageMode}><RecoveryKeyHowThisWorks/></HowThisWorks>}
    </div>;
  }
  return <div role="status" className="min-w-0 space-y-2 rounded-xl border border-warning/40 bg-warning/[0.06] p-4 text-[13px] text-ink">
    <p className="break-words text-[15px] font-medium">Save your recovery key</p>
    <p className="break-words font-medium">Your recovery key is <span data-copy-value="path">{createdKey.label}</span>, saved in <span data-copy-value="path">{createdKey.folder}</span>.</p>
    <p className="text-ink-secondary">{piped?"Without this key, nobody can open your backups. Keep a copy somewhere else.":"It is the only thing that can open your backups: without it nobody, including you, can get your work back. Keep a copy somewhere else: a USB drive, another computer, or your password manager."}</p>
    {keyCopy&&<p className="break-words text-ink-secondary">A copy was saved as {keyCopy}.</p>}
    {s.saveKeyCopy&&<div className="flex flex-wrap gap-2">
      <button type="button" className={scheduleButton} disabled={s.busy} onClick={s.saveKeyCopy}>Save a copy…</button>
    </div>}
    {createdKey.publicKey&&<div className="space-y-1"><p className="text-[12px] text-ink">Public key</p><p className="break-all font-mono text-[12px] text-ink-secondary">{createdKey.publicKey}</p></div>}
    {piped&&<HowThisWorks id="backup-key-how-this-works" mode={pageMode}><RecoveryKeyHowThisWorks/></HowThisWorks>}
  </div>;
}

/** Shown while daily backups are off: one button, or — once a folder and key
 * are already chosen — the remaining settings. */
export function ScheduleSetup({s,onSetLimits,attention=[],pageMode}:{s:ScheduleController;onSetLimits:()=>void;attention?:readonly string[];pageMode?:SettingsMode}) {
  const {status,draft,editingLocked,consent,setConsent,choices,closedBridge,closed,closedRegistered,closedAllowed,closedAction}=s;
  const zones=useMemo(()=>timeZoneChoices(),[]);
  const piped=pageMode!==undefined;
  const platform=typeof window!=="undefined"?window.muragebox?.platform:undefined;
  const closedUnsupported=!closedBridge||closed?.supported===false;
  const closedReason=closedJobBlockedReason({bridge:Boolean(closedBridge),closed,stale:s.closedStale,setupFailed:s.closedSetupFailed,pageMode});
  const limitsSet=Boolean(draft.catchup.trim()&&draft.size.trim()&&draft.duration.trim());
  return <section aria-labelledby="backup-setup-title" className={card}>
    <h3 id="backup-setup-title" className="text-[15px] font-medium text-ink">Set up backups</h3>
    <p className="text-[13px] text-ink-secondary">{piped?"Save a private copy of your chats, files and settings every day.":"Murage can save an encrypted copy of your settings, conversations, files and message history every day."}</p>
    <ScheduleState s={s} attention={attention} pageMode={pageMode}/>
    {status?.supported&&<>
      <RecoveryKeyCloudNotice s={s}/><RecoveryKeyKeepsafe s={s} pageMode={pageMode}/>
      {!status.refs&&<div className="min-w-0 space-y-3">
        {!piped&&<p className="text-[13px] text-ink-secondary">{s.setUp
          ? "Pick a folder to keep your backups in. Murage makes your recovery key for you, keeps it somewhere outside that folder, and asks you once before switching daily backups on."
          : "Choose the folder to keep your backups in, and the recovery key that opens them. Murage doesn't create that key yet: choose a key file you already have. No recovery key is created or exported here."}</p>}
        <div className="flex flex-wrap gap-2">
          {s.setUp
            ?<button type="button" className={primaryButton} disabled={editingLocked} onClick={()=>s.setUp?.()}>Turn on backups</button>
            :<button type="button" className={primaryButton} disabled={editingLocked} onClick={s.selectReferences}>Choose backup folder and recovery key</button>}
        </div>
        {s.setUp&&<div className="space-y-2 text-[13px]">
          {!piped&&<h4 className="font-medium text-ink">I already have a recovery key</h4>}
          <div className="space-y-2 pt-1">
            {!piped&&<p className="text-ink-secondary">Murage can use a key file you already keep instead of making a new one. You pick the folder, then the key file. Murage never shows or keeps the secret part.</p>}
            <button type="button" className={scheduleButton} disabled={editingLocked} onClick={()=>s.setUp?.({existingKey:true})}>Use a key I already have</button>
          </div>
        </div>}
      </div>}
      {status.refs&&<ol className="min-w-0 list-none space-y-4 p-0">
        <li className="space-y-2">
          <h4 className="text-[13px] font-medium text-ink">1. Where your backups go</h4>
          <p className="break-words text-[13px] text-ink-secondary">Backup folder: <span data-copy-value="path">{status.refs.destinationLabel}</span></p>
          <p className="break-words text-[13px] text-ink-secondary">Recovery key: <span data-copy-value="path">{status.refs.recoveryLabel}</span></p>
          {!piped&&<p className="text-[13px] text-ink-secondary">Your recovery key opens your backups. Keep a copy somewhere other than the backup folder: without it nobody, including you, can open them.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={scheduleButton} disabled={editingLocked} onClick={()=>(s.setUp??s.selectReferences)()}>Choose a different folder</button>
          </div>
        </li>
        <li className="space-y-2">
          <h4 className="text-[13px] font-medium text-ink">2. When</h4>
          <fieldset disabled={editingLocked} className="min-w-0 space-y-3">
            <legend className="sr-only">When to back up</legend>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="text-[13px] text-ink-secondary">Time each day<input type="time" value={draft.time} onChange={event=>s.edit("time",event.target.value)} className={scheduleInput}/></label>
              <label className="text-[13px] text-ink-secondary">Time zone<input value={draft.timezone} list="backup-timezones" maxLength={100} spellCheck={false} autoComplete="off" onChange={event=>s.edit("timezone",event.target.value)} className={scheduleInput} aria-describedby="backup-timezone-help"/></label>
              <datalist id="backup-timezones">{zones.map(zone=><option key={zone} value={zone}/>)}</datalist>
            </div>
            <p id="backup-timezone-help" className="text-[12px] text-ink-secondary">{piped?"Filled in from your computer.":"Your computer's time zone is filled in. Start typing to pick another, such as Asia/Bangkok."}</p>
            {(closedBridge||draft.closedApp)&&<div className="flex min-h-11 items-center justify-between gap-3 py-2 text-[13px] text-ink">
              <span id="backup-closed-label">Also back up when Murage is closed</span>
              <Switch aria-labelledby="backup-closed-label" checked={draft.closedApp} disabled={editingLocked||(!draft.closedApp&&!closedAllowed)} onClick={()=>s.setClosedApp(!draft.closedApp)} className={switchFocus} aria-describedby={closedReason?"backup-closed-help backup-closed-reason":"backup-closed-help"}/>
            </div>}
            {closedReason&&<p id="backup-closed-reason" tabIndex={-1} className="text-[12px] text-warning">{closedReason}{piped&&closed?.blocked==="app-file-shared"&&<> <SetInAdvancedButton anchor="backup-closed-reason" /></>}</p>}
            {!piped&&(closedBridge||draft.closedApp)&&<p id="backup-closed-help" className="text-[12px] text-ink-secondary">Only while you're signed in to this computer; it won't wake a sleeping computer. Turning this on sets up a background job for your user account.</p>}
          </fieldset>
          {closedAction==="setup"&&<p role="status" className="text-[12px] text-ink-secondary">Setting up the background job…</p>}
          {closedUnsupported&&piped&&<p className="text-[12px] text-ink-secondary">{platform==="win32"?"Not available on Windows yet. Backups while Murage is open work without it.":"Not available on this computer yet. Backups while Murage is open work without it."}</p>}
          {closedUnsupported&&!piped&&<p className="text-[12px] text-ink-secondary">{typeof window!=="undefined"&&window.muragebox?.platform==="win32"?"Backing up while Murage is closed isn't available on Windows yet. Backups while Murage is open work without it.":"Backing up while Murage is closed needs a supported desktop app, backup tool and your signed-in session. Backups while Murage is open work without it."}</p>}
          {draft.closedApp&&(!closedRegistered||status.closedAppSupported!==true)&&<p className="text-[12px] text-warning">Your choice to back up while Murage is closed is saved, but the background job isn't registered. Untick and tick the box to set it up, or leave it unticked to back up only while Murage is open.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[12px] text-ink-secondary">{limitsSet?"Backup limits are set. You can change them under Advanced.":"Backup limits aren't set yet. They are required the first time."}</p>
            <button type="button" className={scheduleButton} onClick={onSetLimits}>{limitsSet?"Review limits":"Set limits"}</button>
          </div>
        </li>
      </ol>}
      <PreUpgradeWarning s={s}/>
      {status.refs&&<>
        <label className="flex min-h-11 items-start gap-3 py-2 text-[13px] text-ink">
          <input type="checkbox" checked={consent} disabled={editingLocked} onChange={event=>setConsent(event.target.checked)} className={checkbox}/>
          <span>{piped?"Let Murage close and reopen itself when idle to take the backup.":"Allow Murage to close and reopen its own window when it's idle, so it can take the backup. Murage does that itself, so you never need to quit it."}</span>
        </label>
        {!choices&&!piped&&<p className="text-[12px] text-ink-secondary">To turn on, set a time and the backup limits, then tick the box above.</p>}
        <button type="button" className={primaryButton} disabled={editingLocked||!choices} onClick={s.enable}>Turn on daily backups</button>
      </>}
    </>}
    {piped&&<HowThisWorks id="backup-setup-how-this-works" mode={pageMode}><ScheduleSetupHowThisWorks refsChosen={Boolean(status?.refs)} existingKeyFlow={Boolean(s.setUp)} platform={platform} closedSupported={!closedUnsupported}/></HowThisWorks>}
  </section>;
}

/** Shown once daily backups are on: the saved settings and "Turn off". */
export function ScheduleCard({s,attention=[],keepsafe=true}:{s:ScheduleController;attention?:readonly string[];keepsafe?:boolean}) {
  const {status,locked}=s;
  if(!status)return null;
  const rows:[string,string][]=[
    ["Backup folder",status.refs?.destinationLabel??"Not chosen"],
    ["Recovery key",status.refs?.recoveryLabel??"Not chosen"],
    ["When",`Daily at ${status.schedule.time??"?"} (${status.schedule.timezone??"?"})`],
    ["While Murage is closed",status.schedule.closedApp===true?`On · ${closedJobLabel(s.closed?.state)}`:"Off"],
  ];
  return <section aria-labelledby="backup-schedule-title" className={card}>
    <h3 id="backup-schedule-title" className="text-[15px] font-medium text-ink">Schedule</h3>
    <ScheduleState s={s} attention={attention}/>
    {keepsafe&&<><RecoveryKeyCloudNotice s={s}/><RecoveryKeyKeepsafe s={s}/></>}
    <dl className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-1 text-[13px] sm:grid-cols-[max-content_1fr]">
      {rows.map(([label,value])=><div key={label} className="contents"><dt className="text-ink-secondary">{label}</dt><dd className="break-words text-ink">{value}</dd></div>)}
    </dl>
    <PreUpgradeWarning s={s}/>
    <p className="text-[13px] text-ink-secondary">Turn off daily backups before changing the time, folder, recovery key or limits.</p>
    <button type="button" className={scheduleButton} disabled={locked} onClick={s.disable}>Turn off</button>
  </section>;
}

/** Limits, pre-upgrade backup and the background job's manual controls. */
function ScheduleAdvanced({s}:{s:ScheduleController}) {
  const {status,draft,editingLocked,locked,closed,closedBridge,closedStale,closedAction,lastClosed}=s;
  if(!status?.supported)return null;
  return <div className="space-y-4">
    <fieldset disabled={editingLocked} className="min-w-0 space-y-3">
      <legend className="text-[13px] font-medium text-ink">Backup limits</legend>
      <label className="block text-[13px] text-ink-secondary">Late start allowed (hours)<input id="backup-catchup" type="number" min={1/60} max={168} step="any" value={draft.catchup} onChange={event=>s.edit("catchup",event.target.value)} className={scheduleInput} aria-describedby="backup-catchup-help"/></label>
      <p id="backup-catchup-help" className="text-[12px] text-ink-secondary">If Murage is busy or closed at backup time, how late the backup may still start: 1 minute to 168 hours.</p>
      <label className="block text-[13px] text-ink-secondary">Maximum backup size (GiB)<input type="number" min={1/(1024**3)} max={1024} step="any" value={draft.size} onChange={event=>s.edit("size",event.target.value)} className={scheduleInput} aria-describedby="backup-size-help"/></label>
      <p id="backup-size-help" className="text-[12px] text-ink-secondary">1 GiB is about 1.07 GB. More than zero and up to 1,024 GiB.</p>
      <label className="block text-[13px] text-ink-secondary">Minimum time allowed (minutes)<input type="number" min={1/60} max={30} step="any" value={draft.duration} onChange={event=>s.edit("duration",event.target.value)} className={scheduleInput} aria-describedby="backup-duration-help"/></label>
      <p id="backup-duration-help" className="text-[12px] text-ink-secondary">1 second to 30 minutes. Larger workspaces get more time, up to 4 hours.</p>
      {status.preUpgradeSupported===true&&<div className="flex min-h-11 items-center justify-between gap-3 py-2 text-[13px] text-ink">
        <span id="backup-pre-upgrade-label">Back up before installing an in-app update.</span>
        <Switch aria-labelledby="backup-pre-upgrade-label" checked={draft.preUpgrade} onClick={()=>s.edit("preUpgrade",!draft.preUpgrade)} className={switchFocus}/>
      </div>}
    </fieldset>
    {status.enabled&&<p className="text-[12px] text-ink-secondary">Turn off daily backups before changing these.</p>}
    <div className="space-y-2 border-t border-hairline/40 pt-3">
      <h4 className="text-[13px] font-medium text-ink">Background job for closed-app backups</h4>
      <p role="status" className="text-[13px] text-ink">{closedBridge?closedJobLabel(closed?.state):"Closed-app scheduling unavailable in this window"}</p>
      <p className="text-[12px] text-ink-secondary">For recovery situations. "Also back up when Murage is closed" normally does this for you. Registration alone does not turn on backups, and it does not promise backups while signed out or wake a sleeping computer.</p>
      {closed?.supported&&<div className="flex flex-wrap gap-2">
        {closed.state==="unconfigured"&&<button type="button" className={scheduleButton} disabled={locked||closedStale} onClick={()=>void s.closedOperation("stage")}>{closedAction==="stage"?"Preparing job…":"Prepare closed-app job"}</button>}
        {["staged","disabled"].includes(closed.state)&&<button type="button" className={scheduleButton} disabled={locked||closedStale} onClick={()=>void s.closedOperation("install")}>{closedAction==="install"?"Confirming registration…":"Register prepared job"}</button>}
        {["staged","installed","disabled-removal-pending","unavailable"].includes(closed.state)&&<button type="button" className={scheduleButton} disabled={locked} onClick={()=>void s.closedOperation("disable")}>{closedAction==="disable"?"Disabling schedules…":"Disable all scheduled backups and remove job"}</button>}
      </div>}
      {closed?.state==="disabled-removal-pending"&&<p className="text-[12px] text-warning">{status.enabled?"Check the current schedule above.":"All scheduled backups are disabled."} Job removal still needs attention. Use the disable-and-remove action again when no backup is running.</p>}
      {lastClosed&&<p className="text-[12px] text-ink-secondary">Last closed-app result: {lastClosed.label} · {new Date(lastClosed.at).toLocaleString()}</p>}
    </div>
  </div>;
}

/** A backup held up by a bot waiting for the person's answer: who, and the
 * two ways out, answering it in its conversation or ending that run. A daily
 * backup that waits starts by itself once nobody is waiting (0.1.60 Linux D6). */
export function BackupWaitingActions({status,onChanged}:{status:BackupScheduleStatus|null;onChanged:()=>void}) {
  const held=status?.heldBy;
  if(!held?.bots.length||(held.occasion==="daily"&&!status?.enabled))return null;
  return <WaitingActions held={held} onChanged={onChanged}/>;
}
function WaitingActions({held,onChanged}:{held:NonNullable<BackupScheduleStatus["heldBy"]>;onChanged:()=>void}) {
  const {state,dispatch}=useStore();
  const [error,setError]=useState<string|null>(null),[confirmEnd,setConfirmEnd]=useState<string|null>(null),[working,setWorking]=useState(false);
  const bots=held.bots.filter((bot,index)=>held.bots.findIndex(other=>other.threadId===bot.threadId)===index);
  const open=async(bot:BackupWaitingBot)=>{
    setError(null);
    try{await openInboxLink({threadId:bot.threadId,messageId:bot.messageId??""},state,dispatch);dispatch({type:"toggleAppSettings",open:false});}
    catch{setError(`${bot.name}'s conversation couldn't be opened. Open it from the sidebar.`);}
  };
  const end=async(bot:BackupWaitingBot)=>{
    setWorking(true);setError(null);
    try{await api(`/api/bots/${encodeURIComponent(bot.botId)}/interrupt`,{method:"POST",body:JSON.stringify({threadId:bot.threadId})});setConfirmEnd(null);onChanged();}
    catch{setError(`${bot.name}'s run couldn't be ended here. Open the conversation and choose Cancel turn on the card.`);}
    finally{setWorking(false);}
  };
  return <div className="min-w-0 space-y-2 rounded-lg border border-warning/30 bg-warning/[0.06] p-3 text-[13px]">
    {held.occasion==="manual"&&<p role="status" className="text-ink">{backupWaitingSentence(held.bots,"manual")}</p>}
    <ul className="space-y-2" aria-label="Waiting for your answer">
      {bots.map(bot=><li key={bot.threadId} className="flex flex-wrap items-center gap-2">
        <span className="mr-auto min-w-0 break-words text-ink">{bot.name} is waiting for your answer.</span>
        {confirmEnd===bot.threadId
          ?<><span className="text-ink-secondary">End {bot.name}'s run? It stops what it was doing.</span>
            <button type="button" className={scheduleButton} disabled={working} onClick={()=>setConfirmEnd(null)}>Keep it</button>
            <button type="button" className={scheduleButton} disabled={working} onClick={()=>void end(bot)}>End the run</button></>
          :<><button type="button" className={primaryButton} disabled={working} onClick={()=>void open(bot)}>Answer {bot.name}</button>
            <button type="button" className={scheduleButton} disabled={working} onClick={()=>setConfirmEnd(bot.threadId)}>End that run</button></>}
      </li>)}
    </ul>
    {error&&<p role="alert" className="text-danger">{error}</p>}
  </div>;
}

/** The first card: whether backups are on, the last one that was checked, the
 * next step when something needs attention, and Back up now. */
export function BackupHeadline({summary,s,pageMode}:{summary:BackupSummary;s:ScheduleController;pageMode?:SettingsMode}) {
  const head=backupHeadline(s.status);
  const piped=pageMode!==undefined;
  const pending=Boolean(s.status?.pending);
  // SIMPLE-COPY 10.2: the interrupted-run attention item repeats the headline line, so Simple keeps it only in How this works.
  const shownAttention=piped&&s.canClearReview?summary.attention.filter(item=>item!==schedulePhase("needs-review")):summary.attention;
  return <section aria-labelledby="backups-title" className={card}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <h3 id="backups-title" className="text-[16px] font-semibold text-ink">{head.title}</h3>
        {head.lines.map((line,index)=><p key={line} role={index===0?"status":undefined} className={`break-words text-[13px] ${index===0&&head.tone==="warning"?"text-warning":"text-ink-secondary"}`}>{index===0&&head.tone!=="neutral"&&<span aria-hidden="true" className={`mr-1 ${head.tone==="warning"?"text-warning":"text-success"}`}>●</span>}{line}</p>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {s.bridge?.runNow&&(s.confirmRun
          ?<><button type="button" className={primaryButton} disabled={!s.canRunNow} onClick={s.runNow}>Continue</button><button type="button" className={scheduleButton} onClick={()=>s.setConfirmRun(false)}>Cancel</button></>
          :<button type="button" className={scheduleButton} disabled={!s.canRunNow} onClick={()=>s.setConfirmRun(true)}>Back up now</button>)}
        {s.status?.supported&&s.status.refs&&<Switch data-setting-control="backups-heading" aria-label="Backups on" checked={Boolean(s.status.enabled)} disabled={s.locked} onClick={s.toggleBackups} className={switchFocus}/>}
      </div>
    </div>
    {s.status?.supported&&s.status.refs&&!s.status.enabled&&(pageMode!=="simple"||pending||s.status.phase!=="idle")&&<p data-backup-consent className="text-[12px] text-ink-secondary">Murage briefly restarts when idle to take the daily backup.</p>}
    {s.confirmRun&&<p className="text-[13px] text-ink">Murage will close and reopen this window to take the backup.</p>}
    {s.status?.supported&&s.status.enabled&&!piped&&<p className="text-[12px] text-ink-secondary">To be sure a restore works, try one from Restore.</p>}
    {pending&&<p role="status" className="text-[13px] text-ink-secondary">Taking a backup. This page updates when it has been checked.</p>}
    {(summary.skipped?.length??0)>0&&<div className="text-[12px] text-ink-secondary">{summary.skipped!.map(line=><p key={line} className="break-words">{line}</p>)}</div>}
    {shownAttention.length>0&&<div role="status" data-fault className="text-[13px] text-warning">
      <p className="font-medium">Needs attention</p>
      <ul className="list-disc pl-5">{shownAttention.map(item=><li key={item}>{item}</li>)}</ul>
    </div>}
    <BackupWaitingActions status={s.status} onChanged={()=>s.refreshNow("summary")}/>
    {s.canClearReview&&<><p className="text-[13px] text-ink">{piped?"Backups are paused: the last backup did not finish. Clear this to back up again.":"The last backup stopped before Murage could confirm it, so backups are paused. Your workspace was not changed. Clear this to back up again. If it happens again, check that the backup folder and recovery key are still available."}</p>
      <div><button type="button" className={primaryButton} disabled={s.busy} onClick={s.clearReview}>Clear and try again</button></div></>}
    <ScheduleMessages s={s} area="summary" attention={summary.attention}/>
    {piped&&(s.canClearReview||Boolean(s.status?.supported&&s.status.enabled))&&<HowThisWorks id="backup-headline-how-this-works" mode={pageMode}><BackupHeadlineHowThisWorks interrupted={s.canClearReview} tryRestore={Boolean(s.status?.supported&&s.status.enabled)}/></HowThisWorks>}
  </section>;
}

/** Restore from this computer. The latest checked backup, when there is one,
 * and ALWAYS a way into Backup mode with a backup the person already has: a
 * fresh install, or one replacing a lost computer, has no receipt here yet and
 * is exactly who needs it (Settings L5). */
export function LocalRestore({lastChecked,supported,busy,onRestart,pageMode}:{lastChecked?:{verifiedAt:number};supported:boolean;busy:boolean;onRestart:()=>void;pageMode?:SettingsMode}) {
  const piped=pageMode!==undefined;
  return <>
    {lastChecked
      ?<div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline/40 pt-3"><p className="text-[14px] text-ink">{new Date(lastChecked.verifiedAt).toLocaleString()} <span className="text-ink-secondary">· checked</span></p>
        <button type="button" className={scheduleButton} disabled={!supported||busy} onClick={onRestart}>{busy?"Preparing Backup mode…":"Restore"}</button></div>
      :<p className="border-t border-hairline/40 pt-3 text-[13px] text-ink-secondary">Restore points appear here once a backup has been taken and checked.</p>}
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline/40 pt-3">
      {!piped&&<p className="min-w-0 text-[13px] text-ink-secondary">{t("settings.l5.restore.existingHint")}</p>}
      <button type="button" className={scheduleButton} disabled={!supported||busy} onClick={onRestart}>{busy?"Preparing Backup mode…":t("settings.l5.restore.existing")}</button>
    </div>
    {piped&&<p className="text-[13px] text-ink-secondary">Restore closes this window and opens Backup mode.</p>}
  </>;
}

/** Settings → Backups. */
/** `mode` is the page's Simple or Advanced (settings/pages/BackupsPage). Without it the card keeps its own Advanced fold. In Simple the
 *  schedule, limits, off-site details and cleanup stay out and the "Set limits" and "Set up" buttons turn Advanced mode on. */
export function BackupSettings({ mode: pageMode }: { mode?: SettingsMode } = {}) {
  const mode=useBackupMode(),s=useBackupSchedule(),r=useBackupRemote();
  const [foldOpen,setFoldOpen]=useState(false);
  const advancedOpen=pageMode?pageMode==="advanced":foldOpen;
  const setAdvancedOpen=(open:boolean)=>{ if(pageMode){ if(open)setSettingsMode("advanced"); } else setFoldOpen(open); };
  const [focus,setFocus]=useState<string|null>(null);
  useEffect(()=>{
    if(!focus)return;const target=document.getElementById(focus);
    if(!target)return;
    target.scrollIntoView?.({block:"start"});target.focus();setFocus(null);
  },[focus,advancedOpen]);
  const summary=backupSummary({scheduleBridge:Boolean(s.bridge),schedule:s.status,scheduleStale:s.stale,scheduleFailure:s.error,closed:s.closed,closedStale:s.closedStale,remoteBridge:Boolean(r.bridge),remote:r.status,remoteStale:r.stale,remoteFailure:r.error,pageMode});
  const stale=s.stale||s.closedStale||r.stale;
  const lastChecked=s.status?.lastVerified;
  const [restoreCheck,setRestoreCheck]=useState(0);
  return <div className="min-w-0 space-y-4">
    <BackupHeadline summary={summary} s={s} pageMode={pageMode}/>
    {stale&&<div><button type="button" className={scheduleButton} disabled={s.busy||Boolean(r.busy)} onClick={()=>{s.refreshNow("summary");r.refreshNow();setRestoreCheck(n=>n+1);}}>Check again</button></div>}
    {!s.status?.enabled&&<ScheduleSetup s={s} attention={summary.attention} pageMode={pageMode} onSetLimits={()=>{setAdvancedOpen(true);setFocus("backup-catchup");}}/>}
    <RestoreJobCard refreshKey={restoreCheck}/>
    <RecoveryKeyCloudNotice s={s}/>
    {s.status?.enabled&&<RecoveryKeyKeepsafe s={s} pageMode={pageMode}/>}
    <section aria-labelledby="backup-restore-title" className={card}>
      <div className="flex flex-wrap items-center justify-between gap-2"><h3 id="backup-restore-title" className="text-[16px] font-semibold text-ink">Restore</h3><span className="text-[13px] text-ink-secondary">Pick a point in time</span></div>
      <LocalRestore lastChecked={lastChecked} supported={mode.supported} busy={mode.busy} onRestart={()=>void mode.restart()} pageMode={pageMode}/>
      <BackupSettingsView supported={mode.supported} busy={mode.busy} error={mode.error} unavailable={mode.unavailable} onRestart={()=>void mode.restart()} hideAction pageMode={pageMode}/>
      <div className="space-y-3 border-t border-hairline/40 pt-3">
        <h4 className="text-[13px] font-medium text-ink">From the off-site copy</h4>
        <OffsiteRecover r={r} mode={pageMode}/>
      </div>
      <HeldAfterRestore/>
      {pageMode&&<HowThisWorks id="backup-restore-how-this-works" mode={pageMode}><RestoreHowThisWorks offsite={r.status?.supported===true&&r.status.configured===true&&!r.editing} sftp={r.status?.kind==="sftp"} listed={Boolean(r.available&&r.available.backups.length>0)} downloaded={Boolean(r.downloaded)}/></HowThisWorks>}
    </section>
    <section aria-labelledby="backup-offsite-title" className={card}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1"><h3 id="backup-offsite-title" className="text-[16px] font-semibold text-ink">Off-site copy</h3><p className="text-[13px] text-ink-secondary">Also keep backups in your own cloud storage, in case this computer is lost.</p></div>
        {!r.configured&&<button type="button" className={scheduleButton} onClick={()=>{setAdvancedOpen(true);setFocus("backup-offsite-details");}}>Set up</button>}
      </div>
      <OffsiteStatus r={r} mode={pageMode}/>
    </section>
    {pageMode&&!advancedOpen?null:<AdvancedBody pageMode={pageMode} open={advancedOpen} onOpenChange={setAdvancedOpen}>
      {s.status?.enabled&&<ScheduleCard s={s} attention={summary.attention} keepsafe={false}/>}
      <ScheduleAdvanced s={s}/>
      <section id="backup-offsite-details" tabIndex={-1} aria-label="Off-site copy details" className="min-w-0 space-y-3"><h4 className="text-[13px] font-medium text-ink">Off-site copy details</h4><OffsiteDetails r={r}/></section>
      <OffsiteCleanup r={r}/>
      <div className="flex flex-wrap gap-2 border-t border-hairline/40 pt-3">
        {s.bridge&&<button type="button" className={scheduleButton} disabled={s.busy} onClick={()=>s.refreshNow("advanced")}>Refresh schedule status</button>}
        <OffsiteRefresh r={r}/>
      </div>
      <ScheduleMessages s={s} area="advanced"/>
    </AdvancedBody>}
  </div>;
}

/** The fold on its own; the page's Advanced mode shows the same content open and with no fold. */
function AdvancedBody({pageMode,open,onOpenChange,children}:{pageMode?:SettingsMode;open:boolean;onOpenChange:(open:boolean)=>void;children:React.ReactNode}){
  if(pageMode)return <div className="min-w-0 space-y-4">{children}</div>;
  return <AdvancedSection section="backups" summary="How often, how long to keep, size limits, backup folder" open={open} onOpenChange={onOpenChange}>{children}</AdvancedSection>;
}
