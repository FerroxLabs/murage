// Settings → Backups. The state hooks below make exactly the bridge calls the
// old General-section panels made, with the same revision checks, locks and credential clearing; the views only arrange them.
import { useFrameDraft } from "@/lib/settings-drafts";
import { settingsCover } from "@/lib/settings-frame";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Cloud, Folder, History, HardDrive, Archive, CircleAlert, CircleCheck, CircleX, Clock, Copy, Info, KeyRound, Package, Power, TriangleAlert, Undo2 } from "lucide-react";
import type { BackupRemoteStatus } from "../../server/backup-remote-host";
import { useCopyFeedback } from "@/lib/copy-text";
import { formatClock, formatClockText } from "@/lib/clock-format";
import type { SettingsMode } from "@/lib/settings-mode";
import { AdvancedSection, HowThisWorks, SetInAdvancedButton, Switch } from "./SettingsPrimitives";
import { SetFold, SetGroup, SetRow } from "./settings/SettingRows";
import { StateBlock } from "./settings/StateBlock";
import { Button } from "./ui/Button";
import { Select } from "./ui/Field";
import { MovingAdvice, OffsiteCleanup, OffsiteDetails, OffsiteRecover, OffsiteRefresh, OffsiteStatus, useBackupRemote } from "./BackupRemoteSettings";
import { backupSwitchPress, enabledSchedule, scheduleCardNotice, scheduleDraft, scheduleError, scheduleNeedsReview, schedulePhase, closedJobLabel, closedResultLabel, type ScheduleDraft } from "./backup-schedule-ui";
import { api, useStore, useStoreIfAny } from "@/state/store";
import { HeldAfterRestore } from "./HeldAfterRestore";
import { RestoreJobCard } from "./RestoreJobCard";
import { openInboxLink } from "@/lib/open-inbox-link";
import { ownerOfThread } from "@/lib/thread-owner";
import { t } from "@/lib/face-last1-words";
import { sw } from "@/lib/settings-words";
import { backupSkippedLines } from "../../shared/backup-skipped.mjs";
import { backupWaitingSentence, type BackupWaitingBot } from "../../shared/backup-waiting";
import { BACKUP_UNAVAILABLE_SENTENCES, backupWaitSentence, captureFailureSentence } from "../../shared/backup-capture-failure.mjs";
import { backupWords } from "./backup-words";
import { localeCode } from "@/lib/i18n";
import { BACKUP_STALE_MS, backupFacts, backupFileName, backupHeadline, backupLeftOutLine, backupLeftOutView, backupRestoreMatch, backupSummary, backupWhen, closedJobBlockedReason, closedJobCanSetUp, closedJobNotice, cloudKeyMoved, cloudKeyNotice, cloudKeyNoticeText, completeBackupSetup, formatBackupSize, recoveryKeyError, recoveryKeyResult, runNowError, setUpClosedJob, settingsCheckWhen, timeZoneChoices, type BackupModeBridge, type BackupScheduleBridge, type BackupSummary } from "./backups-section-ui";

const card = "min-w-0 space-y-3 rounded-xl border border-hairline/40 bg-card p-4";
const scheduleInput = "mt-1 min-h-11 w-full min-w-0 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[13px] text-ink focus:ring-2 focus:ring-accent-border disabled:opacity-50";
const scheduleButton = "min-h-11 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const primaryButton = "min-h-11 rounded-lg bg-accent px-3 py-2 text-[13px] font-medium text-accent-ink hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const switchFocus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border";

/** SIMPLE-COPY 2 and 9 B6: the sentences each Backups card moves behind How this works, word for word, as pure
 *  components so every branch can be rendered on its own. */
export function BackupHeadlineHowThisWorks({interrupted}:{interrupted:boolean}) {
  return <>{interrupted&&<><p>The last backup didn't finish; backups are paused until you clear it</p><p>The last backup stopped before Murage could confirm it, so backups are paused. Your workspace was not changed. Clear this to back up again. If it happens again, check that the backup folder and recovery key are still available.</p></>}</>;
}
export function ScheduleSetupHowThisWorks({refsChosen,existingKeyFlow,platform,closedSupported}:{refsChosen:boolean;existingKeyFlow:boolean;platform?:string;closedSupported:boolean}) {
  return <>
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
      <p>{t("settings.backups.idleRestart")}</p>
    </>}
  </>;
}
export function RecoveryKeyHowThisWorks() {
  return <><p>Keep an existing key outside your backup folder too. Murage checks that the key matches your backup settings before saving a copy.</p><p>It is the only thing that can open your backups: without it nobody, including you, can get your work back. Keep a copy somewhere else: a USB drive, another computer, or your password manager.</p></>;
}
export function RestoreHowThisWorks({offsite,sftp,connection,listed,downloaded}:{offsite:boolean;sftp:boolean;connection?:string;listed:boolean;downloaded:boolean}) {
  return <>
    <p>{t("settings.l5.restore.existingHint")}</p>
    <p>Backup mode closes this window and opens a separate recovery screen. There you can restore an encrypted backup into a new installation that stays paused for review, or make a one-off backup. Finish current work first.</p>
    <p>Before you restore, check the list of items the backup left out. A folder name alone does not tell Murage that it can rebuild the folder.</p>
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
  const [busy,setBusy]=useState(false),[stale,setStale]=useState(false);
  const [error,setError]=useState<string|null>(null),[notice,setNotice]=useState<string|null>(null),[area,setArea]=useState<ScheduleArea>("schedule");
  const [closed,setClosed]=useState<BackupClosedStatus|null>(null),[closedStale,setClosedStale]=useState(false),[closedAction,setClosedAction]=useState<string|null>(null);
  const [createdKey,setCreatedKey]=useState<{label:string;publicKey:string|null;folder:string}|null>(null),[confirmRun,setConfirmRun]=useState(false);
  const [keyCopy,setKeyCopy]=useState<string|null>(null);
  const [cloudKey,setCloudKey]=useState<{provider:string;label:string}|null>(null);
  const [closedSetupFailed,setClosedSetupFailed]=useState(false);
  const gate=useRef(false),dirty=useRef(false),mounted=useRef(true),version=useRef(0);
  useFrameDraft(status !== null && dirty.current && JSON.stringify(draft) !== JSON.stringify(scheduleDraft(status.schedule)));
  const bridge=window.muragebox?.backupSchedule as BackupScheduleBridge|undefined;
  const closedBridge=window.muragebox?.backupClosed;
  const modeBridge=window.muragebox?.backup as BackupModeBridge|undefined;
  const apply=(next:BackupScheduleStatus,expected:number)=>{
    if(!mounted.current||expected!==version.current)return;
    setStatus(next);setStale(false);
    if(!dirty.current)setDraft(scheduleDraft(next.revision===0&&!next.refs&&next.preUpgradeSupported?{...next.schedule,preUpgrade:true}:next.schedule));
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
    // The host continues checking after a failure, even with daily backups off.
    if(!status?.pending&&!status?.enabled&&status?.unavailable!=="tool"&&!(status&&!status.supported&&status.checking))return;
    let active=true,inFlight=false;
    const timer=window.setInterval(async()=>{
      if(gate.current||inFlight)return;
      inFlight=true;const expected=version.current;
      try{const next=await bridge?.status();if(active&&next){apply(next,expected);await refreshClosed(expected);}}
      catch{if(active&&mounted.current&&expected===version.current)setStale(true);}
      finally{inFlight=false;}
    },2000);
    return()=>{active=false;window.clearInterval(timer);};
  },[status?.pending,status?.enabled,status?.supported,status?.checking,status?.unavailable,bridge,closedBridge]);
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
  const choices=status&&(!draft.closedApp||closedRegistered)?enabledSchedule(draft,status,true):null;
  const enableClosed=()=>void run("summary",async expected=>{
    if(!closedBridge?.applyDefault||!status)return;
    const next=await closedBridge.applyDefault(status.revision);
    await refresh(expected);
    if(!next.closedApp)throw Error("BACKUP_CLOSED_UNAVAILABLE");
  });
  const undoClosed=()=>void run("summary",async expected=>{
    if(!closedBridge?.undoDefault||!status)return;
    const next=await closedBridge.undoDefault(status.revision);
    await refresh(expected);
    if(mounted.current&&next.state==="disabled-removal-pending")setNotice(closedJobLabel(next.state));
  });
  const lastClosed=closedResultLabel(status?.lastClosedResult??closed?.lastClosedResult);
  const edit=<K extends keyof ScheduleDraft,>(key:K,value:ScheduleDraft[K])=>{dirty.current=true;setDraft(current=>({...current,[key]:value,...(key==="closedApp"?{closedAppSet:true}:{})}));};
  const closedOperation=(action:"stage"|"install"|"disable")=>run("advanced",async expected=>{
    if(!closedBridge)return;setClosedAction(action);
    try{
      const next=await closedBridge[action]();applyClosed(next,expected);
      if(action==="disable"){dirty.current=false;}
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
    apply(next,expected);setCreatedKey(null);setKeyCopy(null);if(mounted.current)setNotice("Backup folder and recovery key chosen. Daily backups are not on yet.");
  });
  /** One act of setup: the folder picker, the key Murage writes itself, one
   * confirmation — the schedule goes on AND the first backup is taken, because
   * a schedule with no backup behind it reads as success and protects nothing.
   * The sequence itself lives in completeBackupSetup so it can be tested
   * without a browser. */
  const setUp=bridge?.setUp?(options?:{existingKey?:boolean})=>void run("schedule",async expected=>{
    const guard=<T,>(apply:(value:T)=>void)=>(value:T)=>{if(mounted.current&&expected===version.current)apply(value);};
    const pending=dirty.current?{preUpgrade:draft.preUpgrade,time:draft.time}:undefined;
    const outcome=await completeBackupSetup(bridge!,options,{
      applyStatus:next=>{dirty.current=false;apply(next,expected);setKeyCopy(null);if(options?.existingKey)setCreatedKey(null);},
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
    if(!status)return;const next=await bridge!.configure(status.revision,{...schedule,allowIdleRestart:true,...(schedule.closedApp===true?{allowClosedApp:true}:{})});dirty.current=false;apply(next,expected);await refreshClosed(expected);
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
    if(!status)return;const next=await bridge!.configure(status.revision,{...status.schedule,enabled:false});dirty.current=false;apply(next,expected);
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
  return {bridge,closedBridge,modeBridge,status,draft,busy,stale,error,notice,area,closed,closedStale,closedAction,closedSetupFailed,createdKey,keyCopy,cloudKey,moveCloudKey,keepCloudKey,confirmRun,setConfirmRun,
    unavailable,locked,editingLocked,closedRegistered,closedAllowed,enableClosed,undoClosed,choices,lastClosed,edit,closedOperation,setClosedApp,selectReferences,setUp,saveKeyCopy,enable,disable,toggleBackups,canRunNow,runNow,canClearReview,clearReview,refreshNow};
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
  const quietOff=pageMode==="simple"&&status?.supported&&!status.enabled&&!status.pending&&status.phase==="idle";
  return <>
    {!quietOff&&<p role="status" className="text-[13px] font-medium text-ink">{status?`Daily backups are ${status.enabled?"on":"off"}. ${schedulePhase(status.phase)}`:bridge?"Checking schedule status…":"Scheduling unavailable in this window"}</p>}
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
  const {createdKey,keyCopy}=s,w=backupWords();
  // Setup now takes the first backup at once, and that backup closes and
  // reopens the window, so the key note made during setup is gone before the
  // person can act on it. The saved key's name survives in the status, and
  // the desktop app still knows where the key is, so the copy stays offered.
  const saved=s.status?.refs?.recoveryLabel;
  if(!createdKey){
    if(!saved||!s.saveKeyCopy)return null;
    return <div role="status" className="min-w-0 space-y-2 rounded-xl border border-warning/40 bg-warning/[0.06] p-4 text-[13px] text-ink">
      <p className="break-words text-[15px] font-medium">{w.saveRecovery}</p>
      <p className="break-words font-medium">{w.nameRecovery} <span data-copy-value="path">{saved}</span>.</p>
      {s.status?.recoveryFolder&&<p className="break-words">{t("settings.backups.recoveryFolder",{folder:s.status.recoveryFolder})}</p>}
      <p className="text-ink-secondary">{piped?w.recoveryHint:"It is the only thing that can open your backups: without it nobody, including you, can get your work back. Keep a copy somewhere else: a USB drive, another computer, or your password manager."}</p>
      {keyCopy&&<p className="break-words text-ink-secondary">{w.saved.replace("{name}",()=>keyCopy)}.</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={scheduleButton} disabled={s.busy} onClick={s.saveKeyCopy}>{w.save}…</button>
      </div>
      {piped&&<HowThisWorks id="backup-key-how-this-works" mode={pageMode}><RecoveryKeyHowThisWorks/></HowThisWorks>}
    </div>;
  }
  return <div role="status" className="min-w-0 space-y-2 rounded-xl border border-warning/40 bg-warning/[0.06] p-4 text-[13px] text-ink">
    <p className="break-words text-[15px] font-medium">{w.saveRecovery}</p>
    <p className="break-words font-medium">{w.nameRecovery} <span data-copy-value="path">{createdKey.label}</span>, saved in <span data-copy-value="path">{createdKey.folder}</span>.</p>
    <p className="text-ink-secondary">{piped?w.recoveryHint:"It is the only thing that can open your backups: without it nobody, including you, can get your work back. Keep a copy somewhere else: a USB drive, another computer, or your password manager."}</p>
    {keyCopy&&<p className="break-words text-ink-secondary">{w.saved.replace("{name}",()=>keyCopy)}.</p>}
    {s.saveKeyCopy&&<div className="flex flex-wrap gap-2">
      <button type="button" className={scheduleButton} disabled={s.busy} onClick={s.saveKeyCopy}>{w.save}…</button>
    </div>}
    {createdKey.publicKey&&<div className="space-y-1"><p className="text-[12px] text-ink">Public key</p><p className="break-all font-mono text-[12px] text-ink-secondary">{createdKey.publicKey}</p></div>}
    {piped&&<HowThisWorks id="backup-key-how-this-works" mode={pageMode}><RecoveryKeyHowThisWorks/></HowThisWorks>}
  </div>;
}

/** Shown while daily backups are off: one button, or — once a folder and key
 * are already chosen — the remaining settings. */
export function ScheduleSetup({s,onSetLimits,attention=[],pageMode}:{s:ScheduleController;onSetLimits:()=>void;attention?:readonly string[];pageMode?:SettingsMode}) {
  const {status,draft,editingLocked,choices,closedBridge,closed,closedRegistered,closedAllowed,closedAction}=s;
  const zones=useMemo(()=>timeZoneChoices(),[]);
  const piped=pageMode!==undefined;
  const platform=typeof window!=="undefined"?window.muragebox?.platform:undefined;
  const closedUnsupported=!closedBridge||closed?.supported===false;
  const w=backupWords();
  const closedReason=closedJobBlockedReason({bridge:Boolean(closedBridge),closed,stale:s.closedStale,setupFailed:s.closedSetupFailed,pageMode},w.appMovedShort);
  if(piped&&status?.supported&&!status.refs&&s.setUp)return <section className="space-y-3 text-[13px]">
    <ScheduleState s={s} attention={attention} pageMode={pageMode}/>
    <RecoveryKeyCloudNotice s={s}/><RecoveryKeyKeepsafe s={s} pageMode={pageMode}/>
    {pageMode==="simple"?<p className="text-ink">{w.createRecovery}</p>:<>
      <h3 className="font-medium text-ink-secondary">{w.first}</h3>
      <ol className="divide-y divide-hairline rounded-2xl bg-card">
        {[w.folder,w.createRecovery,w.confirmSetup].map((step,i)=><li className="flex items-center gap-3 p-4" key={step}><span className="grid size-6 shrink-0 place-items-center rounded-full border border-ink-secondary">{i+1}</span>{step}</li>)}
      </ol>
    </>}
    <button type="button" className={scheduleButton} disabled={editingLocked} onClick={()=>s.setUp?.({existingKey:true})}>{w.existingRecovery}</button>
    <PreUpgradeWarning s={s}/>
    <HowThisWorks id="backup-setup-how-this-works" mode={pageMode}>
      {pageMode==="simple"&&<ol className="list-decimal space-y-1 ps-4"><li>{w.folder}</li><li value={3}>{w.confirmSetup}</li></ol>}
      <ScheduleSetupHowThisWorks refsChosen={false} existingKeyFlow platform={platform} closedSupported={!closedUnsupported}/>
    </HowThisWorks>
  </section>;
  const limitsSet=Boolean(draft.catchup.trim()&&draft.size.trim()&&draft.duration.trim());
  return <section aria-labelledby="backup-setup-title" className={card}>
    <h3 id="backup-setup-title" className="text-[15px] font-medium text-ink">Set up backups</h3>
    {pageMode!=="simple"&&<p className="text-[13px] text-ink-secondary">{piped?"Save a private copy of your chats, files and settings every day.":"Murage can save an encrypted copy of your settings, conversations, files and message history every day."}</p>}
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
            <button type="button" className={scheduleButton} disabled={editingLocked} onClick={()=>s.setUp?.({existingKey:true})}>{w.existingRecovery}</button>
          </div>
        </div>}
      </div>}
      {status.refs&&<ol className="min-w-0 list-none space-y-4 p-0">
        <li className="space-y-2">
          <h4 className="text-[13px] font-medium text-ink">{w.setupWhere}</h4>
          <p className="break-words text-[13px] text-ink-secondary">Backup folder: <span data-copy-value="path">{status.refs.destinationLabel}</span></p>
          <p className="break-words text-[13px] text-ink-secondary">Recovery key: <span data-copy-value="path">{status.refs.recoveryLabel}</span></p>
          {!piped&&<p className="text-[13px] text-ink-secondary">Your recovery key opens your backups. Keep a copy somewhere other than the backup folder: without it nobody, including you, can open them.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={scheduleButton} disabled={editingLocked} onClick={()=>(s.setUp??s.selectReferences)()}>Choose a different folder</button>
            {s.setUp&&<button type="button" className={scheduleButton} disabled={editingLocked} onClick={()=>s.setUp?.({existingKey:true})}>{w.existingRecovery}</button>}
          </div>
        </li>
        <li className="space-y-2">
          <h4 className="text-[13px] font-medium text-ink">2. When</h4>
          <fieldset disabled={editingLocked} className="min-w-0 space-y-3">
            <legend className="sr-only">{w.setupWhen}</legend>
            <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="text-[13px] text-ink-secondary">{w.time}<input type="time" value={draft.time} onChange={event=>s.edit("time",event.target.value)} className={scheduleInput}/></label>
              <label className="text-[13px] text-ink-secondary">{w.zone}<input value={draft.timezone} list="backup-timezones" maxLength={100} spellCheck={false} autoComplete="off" onChange={event=>s.edit("timezone",event.target.value)} className={scheduleInput} aria-describedby="backup-timezone-help"/></label>
              <datalist id="backup-timezones">{zones.map(zone=><option key={zone} value={zone}/>)}</datalist>
            </div>
            <p id="backup-timezone-help" className="text-[12px] text-ink-secondary">{piped?w.timezoneFromComputer:"Your computer's time zone is filled in. Start typing to pick another, such as Asia/Bangkok."}</p>
            {(closedBridge||draft.closedApp)&&<div className="flex min-h-11 items-center justify-between gap-3 py-2 text-[13px] text-ink">
              <span id="backup-closed-label">{w.job}</span>
              <Switch aria-labelledby="backup-closed-label" checked={draft.closedApp} disabled={editingLocked||(!draft.closedApp&&!closedAllowed)} onClick={()=>s.setClosedApp(!draft.closedApp)} className={switchFocus} aria-describedby={closedReason?"backup-closed-help backup-closed-reason":"backup-closed-help"}/>
            </div>}
            {closedReason&&<p id="backup-closed-reason" tabIndex={-1} className="text-[12px] text-warning">{closedReason}{piped&&closed?.blocked==="app-file-shared"&&<> <SetInAdvancedButton anchor="backup-closed-reason" /></>}</p>}
            {!piped&&(closedBridge||draft.closedApp)&&<p id="backup-closed-help" className="text-[12px] text-ink-secondary">Only while you're signed in to this computer; it won't wake a sleeping computer. Turning this on sets up a background job for your user account.</p>}
          </fieldset>
          {closedAction==="setup"&&<p role="status" className="text-[12px] text-ink-secondary">Setting up the background job…</p>}
          {closedUnsupported&&piped&&<p className="text-[12px] text-ink-secondary">{platform==="win32"?w.closedUnsupportedWindows:w.closedUnsupportedComputer}</p>}
          {closedUnsupported&&!piped&&<p className="text-[12px] text-ink-secondary">{typeof window!=="undefined"&&window.muragebox?.platform==="win32"?"Backing up while Murage is closed isn't available on Windows yet. Backups while Murage is open work without it.":"Backing up while Murage is closed needs a supported desktop app, backup tool and your signed-in session. Backups while Murage is open work without it."}</p>}
          {draft.closedApp&&(!closedRegistered||status.closedAppSupported!==true)&&<p className="text-[12px] text-warning">Your choice to back up while Murage is closed is saved, but the background job isn't registered. Untick and tick the box to set it up, or leave it unticked to back up only while Murage is open.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[12px] text-ink-secondary">{limitsSet?w.limitsSetShort:w.limitsMissingShort}</p>
            <button type="button" className={scheduleButton} onClick={onSetLimits}>{limitsSet?"Review limits":"Set limits"}</button>
          </div>
        </li>
      </ol>}
      <PreUpgradeWarning s={s}/>
      {status.refs&&<>
        <p className="text-[13px] text-ink-secondary">{t("settings.backups.idleRestart")}</p>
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
  const w=backupWords();
  const rows:[string,string][]=[
    [w.backupFolder,status.refs?.destinationLabel??w.notChosen],
    [w.recovery,status.refs?.recoveryLabel??w.notChosen],
    [w.when,`${w.daily.replace("{time}",status.schedule.time??"?")} (${status.schedule.timezone??"?"})`],
    [w.closedRun,status.schedule.closedApp===true?`On · ${closedJobLabel(s.closed?.state)}`:"Off"],
  ];
  return <section aria-labelledby="backup-schedule-title" className={card}>
    <h3 id="backup-schedule-title" className="text-[15px] font-medium text-ink">{w.scheduled}</h3>
    <ScheduleState s={s} attention={attention}/>
    {keepsafe&&<><RecoveryKeyCloudNotice s={s}/><RecoveryKeyKeepsafe s={s}/></>}
    <dl className="grid min-w-0 grid-cols-1 gap-x-3 gap-y-1 text-[13px] sm:grid-cols-[max-content_1fr]">
      {rows.map(([label,value])=><div key={label} className="contents"><dt className="text-ink-secondary">{label}</dt><dd className="break-words text-ink">{value}</dd></div>)}
    </dl>
    <PreUpgradeWarning s={s}/>
    <p className="text-[13px] text-ink-secondary">{w.turnOffFirst}</p>
    <button type="button" className={scheduleButton} disabled={locked} onClick={s.disable}>{w.turnOff}</button>
  </section>;
}

/** Limits, pre-upgrade backup and the background job's manual controls. */
function ScheduleAdvanced({s,panel}:{s:ScheduleController;panel:Panel|null}) {
  const platform=typeof window!=="undefined"?window.muragebox?.platform:undefined;
  const {status,draft,editingLocked,locked,closed,closedBridge,closedStale,closedAction,lastClosed}=s;
  if(!status?.supported)return null;
  const w=backupWords();
  return <div className="space-y-4">
    {panel!=="advanced"&&<div className={panel?card:undefined}>
    <fieldset disabled={editingLocked} className="min-w-0 space-y-3">
      <legend className="text-[13px] font-medium text-ink">{w.limitTitle}</legend>
      <label className="block text-[13px] text-ink-secondary">{w.late}<input id="backup-catchup" disabled={editingLocked} type="number" min={1/60} max={168} step="any" value={draft.catchup} onChange={event=>s.edit("catchup",event.target.value)} className={scheduleInput} aria-describedby="backup-catchup-help"/></label>
      <p id="backup-catchup-help" className="text-[12px] text-ink-secondary">{w.lateHelp}</p>
      <label className="block text-[13px] text-ink-secondary">{w.size}<input type="number" min={1/(1024**3)} max={1024} step="any" value={draft.size} onChange={event=>s.edit("size",event.target.value)} className={scheduleInput} aria-describedby="backup-size-help"/></label>
      <p id="backup-size-help" className="text-[12px] text-ink-secondary">{w.sizeHelp}{platform==="win32"?" On Windows each backup must fit within 20 GiB, including its file list.":""}</p>
      <label className="block text-[13px] text-ink-secondary">{w.timeLimit}<input type="number" min={1/60} max={30} step="any" value={draft.duration} onChange={event=>s.edit("duration",event.target.value)} className={scheduleInput} aria-describedby="backup-duration-help"/></label>
      <p id="backup-duration-help" className="text-[12px] text-ink-secondary">{w.timeHelp}</p>
      {status.preUpgradeSupported===true&&<div className="flex min-h-11 items-center justify-between gap-3 py-2 text-[13px] text-ink">
        <span id="backup-pre-upgrade-label">{w.beforeUpdate}</span>
        <Switch aria-labelledby="backup-pre-upgrade-label" checked={draft.preUpgrade} onClick={()=>s.edit("preUpgrade",!draft.preUpgrade)} className={switchFocus}/>
      </div>}
    </fieldset>
    {status.enabled&&<p className="text-[12px] text-ink-secondary">Turn off daily backups before changing these.</p>}
    </div>}
    {panel!=="schedule"&&<div className={panel?card:"space-y-2 border-t border-hairline/40 pt-3"}>
      {panel&&<><h3 className="text-sm font-medium">{w.backupFolder}</h3>
        <p className="text-[13px]">{status.refs?.destinationLabel}</p>
        {status.enabled&&<p className="text-[13px] text-ink-secondary">{w.turnOffFirst}</p>}</>}
      <h4 className="text-[13px] font-medium text-ink">{w.background}</h4>
      <p role="status" className="text-[13px] text-ink">{closedBridge?closedJobLabel(closed?.state):"Closed-app scheduling unavailable in this window"}</p>
      <p className="text-[12px] text-ink-secondary">{panel?w.jobInfo:'For recovery situations. "Also back up when Murage is closed" normally does this for you. Registration alone does not turn on backups, and it does not promise backups while signed out or wake a sleeping computer.'}</p>
      {closed?.supported&&<div className="flex flex-wrap gap-2">
        {closed.state==="unconfigured"&&<button type="button" className={scheduleButton} disabled={locked||closedStale} onClick={()=>void s.closedOperation("stage")}>{closedAction==="stage"?"Preparing job…":"Prepare closed-app job"}</button>}
        {["staged","disabled"].includes(closed.state)&&<button type="button" className={scheduleButton} disabled={locked||closedStale} onClick={()=>void s.closedOperation("install")}>{closedAction==="install"?"Confirming registration…":"Register prepared job"}</button>}
        {["staged","installed","disabled-removal-pending","unavailable"].includes(closed.state)&&<button type="button" className={scheduleButton} disabled={locked} onClick={()=>void s.closedOperation("disable")}>{closedAction==="disable"?"Disabling schedules…":w.removeJob}</button>}
      </div>}
      {closed?.state==="disabled-removal-pending"&&<p className="text-[12px] text-warning">{status.enabled?"Check the current schedule above.":"All scheduled backups are disabled."} Job removal still needs attention. Use the disable-and-remove action again when no backup is running.</p>}
      {lastClosed&&<p className="text-[12px] text-ink-secondary">Last closed-app result: {lastClosed.label} · {settingsCheckWhen(lastClosed.at)}</p>}
      {panel&&closed?.supported&&["staged","installed","disabled-removal-pending","unavailable"].includes(closed.state)&&<p className="text-[13px] text-warning">{w.stopAll}</p>}
    </div>}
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
  // The question names one run: when the next one waits in that chat, it is asked again.
  const runOf=(bot:BackupWaitingBot)=>`${bot.threadId}:${bot.turnStartedAt??""}`;
  const open=(bot:BackupWaitingBot)=>leaveSettingsPage(async()=>{
    setError(null);
    try{await openInboxLink({threadId:bot.threadId,messageId:bot.messageId??""},state,dispatch);dispatch({type:"toggleAppSettings",open:false});}
    catch{
      const message=`${bot.name}'s conversation couldn't be opened. Open it from the sidebar.`;
      // As a page, settings are closed by now: the app says it.
      if(settingsCover(state))dispatch({type:"error",message});else setError(message);
    }
  });
  const end=async(bot:BackupWaitingBot)=>{
    setWorking(true);setError(null);
    try{
      // Only a direct chat's Stop names what may go on: a room's run is stopped by its thread alone.
      const direct=Boolean((await ownerOfThread(state,bot.threadId))?.bot);
      await api(`/api/bots/${encodeURIComponent(bot.botId)}/interrupt`,{method:"POST",body:JSON.stringify({threadId:bot.threadId,...(direct?{queueIds:[]}:{}),turnStartedAt:bot.turnStartedAt})});setConfirmEnd(null);onChanged();}
    catch{setError(`${bot.name}'s run couldn't be ended here. Open the conversation and choose Cancel turn on the card.`);}
    finally{setWorking(false);}
  };
  return <div className="min-w-0 space-y-2 rounded-lg border border-warning/30 bg-warning/[0.06] p-3 text-[13px]">
    {held.occasion==="manual"&&<p role="status" className="text-ink">{backupWaitingSentence(held.bots,"manual")}</p>}
    <ul className="space-y-2" aria-label="Waiting for your answer">
      {bots.map(bot=><li key={bot.threadId} className="flex flex-wrap items-center gap-2">
        <span className="mr-auto min-w-0 break-words text-ink">{bot.name} is waiting for your answer.</span>
        {confirmEnd===runOf(bot)
          ?<><span className="text-ink-secondary">End {bot.name}'s run? It stops what it was doing.</span>
            <button type="button" className={scheduleButton} disabled={working} onClick={()=>setConfirmEnd(null)}>Keep it</button>
            <button type="button" className={scheduleButton} disabled={working} onClick={()=>void end(bot)}>End the run</button></>
          :<><button type="button" className={primaryButton} disabled={working} onClick={()=>open(bot)}>Answer {bot.name}</button>
            <button type="button" className={scheduleButton} disabled={working} onClick={()=>setConfirmEnd(runOf(bot))}>End that run</button></>}
      </li>)}
    </ul>
    {error&&<p role="alert" className="text-danger">{error}</p>}
  </div>;
}

const smallLink = "inline-flex min-h-8 items-center rounded text-[13px] font-medium text-ink underline underline-offset-4 hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";
const headLook = {
  ok: { block: "border-hairline/40 bg-card", sign: "text-success", Icon: CircleCheck },
  neutral: { block: "border-hairline/40 bg-card", sign: "text-ink-secondary", Icon: Info },
  warning: { block: "border-warning/60 bg-warning-soft", sign: "text-warning", Icon: CircleAlert },
  need: { block: "border-accent/60 bg-accent-soft", sign: "text-accent-text", Icon: TriangleAlert },
} as const;

/** A Copy button that says whether it worked. */
function CopyButton({text,label,className=scheduleButton}:{text:string;label:string;className?:string}) {
  const {mark,copy}=useCopyFeedback();
  return <><button type="button" className={className} onClick={()=>void copy(text)}>{mark==="copied"?backupWords().copied:label}</button>{mark==="failed"&&<span role="alert" className="text-[12px] text-danger">{t("copy.failed")}</span>}</>;
}

/** What the last checked backup left out, in three groups by what is known (Show details). `raw` is the list as Murage wrote it. */
export function BackupLeftOutDetails({skipped}:{skipped:unknown}) {
  const state=useStoreIfAny()?.state;
  const raw=backupSkippedLines(skipped,state?[...state.bots,...state.groups]:[]);
  const view=backupLeftOutView(skipped);
  if(!view)return null;
  const icons={unreadable:CircleAlert,other:CircleX,rebuildable:Package};
  return <div className="min-w-0 space-y-3">
    <div className="divide-y divide-hairline/40 rounded-lg bg-card">
      {view.groups.map(group=>{const Icon=icons[group.kind];return <div key={group.kind} data-left-out={group.kind} className="flex min-w-0 gap-3 p-3">
        <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary"><Icon size={17}/></span>
        <div className="min-w-0"><p className="text-[13px] font-medium text-ink">{group.count} · {localeCode()==="en"?group.title:group.kind==="unreadable"?backupWords().read:group.kind==="rebuildable"?backupWords().rebuild:backupWords().otherKind}</p><p className="break-words text-[13px] text-ink-secondary">{group.detail}</p></div>
      </div>;})}
      <div className="flex flex-wrap items-center justify-between gap-3 p-3"><p className="min-w-0 text-[13px] text-ink">{view.total}</p>{raw.length>0&&<CopyButton text={raw.join("\n")} label={backupWords().copyList} className={smallLink}/>}</div>
    </div>
    {raw.length>0&&<div className="max-h-60 overflow-auto rounded-lg bg-inset p-3 font-mono text-[12px] text-ink-secondary" role="region" aria-label={backupWords().raw} tabIndex={0}>{raw.map(line=><p key={line} className="break-words">{line}</p>)}</div>}
  </div>;
}

function DiagnosticsLink() {
  const {dispatch}=useStore();
  return <button type="button" className={scheduleButton} onClick={()=>dispatch({type:"toggleAppSettings",open:true,section:"about",anchor:"diagnostics-heading"})}>{t("ux.face-last1.diagnostics")}</button>;
}

function StorageLink() {
  const {dispatch}=useStore();
  return <button type="button" className={primaryButton} onClick={()=>dispatch({type:"toggleAppSettings",open:true,section:"storage"})}>
    <HardDrive className="mr-2 inline" size={16} aria-hidden/>{backupWords().space}
  </button>;
}

// The page also knows about the background job. A closed result alone does not mean the schedule is paused.
function pageHeadline(s: ScheduleController, simple: boolean) {
  const now=Date.now(), status=s.status, w=backupWords();
  const head=backupHeadline(status,now,{stale:s.stale||s.closedStale,unavailable:!s.bridge&&!status,simple,words:localeCode()==="en"?undefined:w});
  if(!status||!head.verified)return head;
  const age=now-status.lastVerified!.verifiedAt;
  const reason=status.checking?w.checking:status.unavailable?w.unavailable:
    status.lastClosedResult?.status==="needs-review"||s.closed?.lastClosedResult?.status==="needs-review"?w.review:
    age>=BACKUP_STALE_MS?w.twoDays:null;
  if(!reason)return head;
  return {...head,title:reason,verified:false,tone:"warning" as const,lines:[w.last.replace("{when}",localeCode()==="en"?backupWhen(status.lastVerified!.verifiedAt,now):settingsCheckWhen(status.lastVerified!.verifiedAt))]};
}

/** The first card: one sentence with the last checked backup's own time, or what stops backups; what Murage does not know
 * beside it; what was left out; the next step when something needs attention, and Back up now. */
export function BackupHeadline({summary,s,pageMode,desktopRows,remote=null,onSetUpCopy,onRepair}:{summary:BackupSummary;s:ScheduleController;pageMode?:SettingsMode;desktopRows?:boolean;remote?:BackupRemoteStatus|null;onSetUpCopy?:()=>void;onRepair?:()=>void}) {
  const w=backupWords(),head=pageHeadline(s,pageMode==="simple");
  const [details,setDetails]=useState(false);
  const piped=pageMode!==undefined;
  const pending=Boolean(s.status?.pending);
  const look=headLook[head.tone],toned=head.tone==="warning"||head.tone==="need",quiet=toned?"text-ink":"text-ink-secondary";
  // Only beside a sentence that says a backup was made: there the sign would otherwise speak for them.
  const made=head.title.startsWith("Backed up ")&&Boolean(s.status);
  const at=s.status?.lastVerified?.verifiedAt;
  const localized=localeCode()!=="en";
  const plain=made&&head.verified;
  const wait=s.status?.phase==="waiting"?s.status.waiting:null;
  const folderWait=localized&&wait?.cause==="drive"&&head.title.includes("is waiting:");
  const todo=folderWait?w.folderAdvice:head.todo;
  const dated=(ms:number)=>{
    const date=new Date(ms),yesterday=new Date();
    yesterday.setDate(yesterday.getDate()-1);
    const label=date.toDateString()===new Date().toDateString()?w.today:date.toDateString()===yesterday.toDateString()?w.yesterday:null;
    return label?label.replace("{time}",formatClock(date)):w.dated.replace("{when}",settingsCheckWhen(ms));
  };
  const title=folderWait?w.folderWait:localized&&!s.status?.enabled&&s.status?.supported&&head.title.startsWith("Murage is not")?w.notSet:
    localized&&head.title.startsWith("Daily backups are off.")?w.dailyOff:
    localized&&head.title.startsWith("Backups are on.")?w.noReceipt:
    localized&&head.title.startsWith("The last backup didn't finish, so")?w.paused:
    localized&&s.stale?w.refreshFailed:
    localized&&plain&&at!==undefined
    ? dated(at)
    : head.title;
  const lines=folderWait&&wait?[
    ...(Number.isFinite(at)?head.lines.slice(0,1):[]),
    ...(wait.nextAt>Date.now()?[w.againAt.replace("{time}",new Date(wait.nextAt).toLocaleTimeString(localeCode(),{hour:"2-digit",minute:"2-digit"}))]:[]),
  ]:localized&&title===w.notSet?[w.before]:localized&&plain?[w.made+" · "+formatBackupSize(s.status!.lastVerified!.bytes),...(s.status?.lastSkipped?.count?[w.missing.replace("{count}",String(s.status.lastSkipped.count))+" · "+w.rebuild]:[]),w.changes]:head.lines;
  const facts=made?backupFacts({status:s.status!,closed:s.closedStale||s.status?.closedAppSupported===false?null:s.closed,remote,keyCopy:s.keyCopy,canSaveKey:Boolean(s.saveKeyCopy&&s.status!.refs)}):[];
  // Restore can be pressed in every state with a checked backup, so what that backup left out is said in every one.
  const leftOut=s.status?.lastVerified?backupLeftOutView(s.status.lastSkipped):null,leftOutLine=made&&head.verified?null:backupLeftOutLine(s.status);
  // SIMPLE-COPY 10.2: the interrupted-run attention item repeats the headline line, so Simple keeps it only in How this works.
  // What "What to do" already says is not said again below it.
  const failure=s.status?.captureFailure,said=head.todo&&failure&&!failure.path?captureFailureSentence(failure,{folderName:s.status?.refs?.destinationLabel,translate:t}):null;
  const drive=s.status?.waiting?.cause==="drive"?backupWaitSentence(s.status.waiting,t):null;
  const shownAttention=summary.attention.filter(item=>item!==said&&!(head.todo&&item===drive)&&!(piped&&s.canClearReview&&item===schedulePhase("needs-review")));
  const missingJob=s.status?.schedule.closedApp&&(!s.closedRegistered||s.closed?.blocked||s.status.closedAppSupported===false);
  const factsCard = facts.length>0&&<dl className="grid min-w-0 grid-cols-1 overflow-hidden rounded-lg bg-raised/60 @min-[500px]:grid-cols-3">
      {facts.map((fact,index)=><div key={fact.label} className="min-w-0 border-hairline/40 p-3 border-t first:border-t-0 @min-[500px]:border-l @min-[500px]:border-t-0 @min-[500px]:first:border-l-0">
        <dt className="text-[12px] text-ink-secondary">{[w.next,fact.unknown?w.disk:w.elsewhere,w.apart][index]}</dt>
        <dd className="break-words text-[13px] font-medium text-ink">{fact.unknown&&<span aria-hidden="true" className="mr-1.5 inline-block size-2 rounded-full bg-warning"/>}{!localized?fact.value:fact.unknown?w.unknown:index===0?
            [w.daily.replace("{time}",s.status?.schedule.time??"?"),(!s.status?.schedule.closedApp||missingJob||s.closed?.blocked)&&w.openOnly].filter(Boolean).join(" · "):
            index===1?[remote?.label,w.uploaded].filter(Boolean).join(" · "):w.saved.replace("{name}",()=>s.keyCopy??"")}
          {fact.action==="copy"&&onSetUpCopy&&<div><button type="button" className={smallLink} onClick={onSetUpCopy}>{w.setCopy}</button></div>}
          {fact.action==="key"&&<div><button type="button" className={smallLink} disabled={s.busy} onClick={s.saveKeyCopy}>{w.save}</button></div>}</dd>
      </div>)}
    </dl>;
  const actions = (leftOut||(s.bridge?.runNow&&(!piped||s.status?.refs)))&&<div className="flex flex-wrap items-center gap-2">
      {leftOut&&<button type="button" aria-expanded={details} aria-controls="backup-left-out" className={made&&toned&&!details?primaryButton:scheduleButton} onClick={()=>setDetails(open=>!open)}>{details?w.hide:w.show}</button>}
      {s.bridge?.runNow&&(s.confirmRun
        ?<><button type="button" className={primaryButton} disabled={!s.canRunNow} onClick={s.runNow}>{w.continue}</button><button type="button" className={scheduleButton} onClick={()=>s.setConfirmRun(false)}>{backupWords().cancel}</button></>
        :<button type="button" className={(made&&leftOut&&toned)||["changed","key-missing"].includes(s.status?.binding??"")||s.canClearReview||!s.status?.enabled?scheduleButton:primaryButton} disabled={!s.canRunNow} onClick={()=>s.setConfirmRun(true)}>{w.now}</button>)}
      {s.confirmRun?<p className="text-[13px] text-ink">{w.restart}</p>
        :made&&!desktopRows&&s.bridge?.runNow&&<p className={`text-[13px] ${quiet}`}>{w.closes}</p>}
    </div>;
  return <section aria-label={!s.status?.supported?t("settings.r5.backups"):s.status.enabled?w.switch:w.switchOff} data-backup-tone={head.tone} className={`@container min-w-0 space-y-3 ${desktopRows ? "" : `rounded-2xl border p-5 ${look.block} ${piped?"@min-[500px]:[&>*:not(:first-child)]:ml-14":""}`}`}>
    {desktopRows ? <StateBlock icon={look.Icon} title={title} text={lines.join(" · ") || undefined} remedy={todo}
      tone={head.tone==="ok" ? "ok" : head.tone==="need" ? "bad" : toned ? "warn" : undefined}
      primary={actions} toggle={s.status?.supported && s.status.refs ? {
        label: w.switch, word: s.status.enabled ? w.on : w.off, checked: s.status.enabled, disabled: s.locked, onChange: s.toggleBackups, control: "backups-heading",
      } : undefined}>
        {factsCard && <div className="mt-3 w-full">{factsCard}
          <p className={`mt-2 text-[12px] ${quiet}`}>{w.checked}</p>
        </div>}
      </StateBlock> : <div className="flex min-w-0 flex-wrap items-start gap-3 @min-[460px]:flex-nowrap">
      <span aria-hidden="true" className={`flex size-11 shrink-0 items-center justify-center rounded-xl bg-raised ${look.sign}`}><look.Icon size={20}/></span>
      <div role="status" className="min-w-0 flex-1 basis-44 space-y-1">
        <h3 id="backups-title" className="break-words text-[16px] font-semibold text-ink">{title}</h3>
        {lines.map(line=><p key={line} className={`break-words text-[13px] ${quiet}`}>{line}</p>)}
      </div>
      {s.status?.supported&&s.status.refs&&<div className="flex shrink-0 items-center gap-2"><span aria-hidden="true" className={`text-[13px] ${quiet}`}>{s.status.enabled?w.on:w.off}</span><Switch data-setting-control="backups-heading" aria-label={w.switch} checked={Boolean(s.status.enabled)} disabled={s.locked} onClick={s.toggleBackups} className={switchFocus}/></div>}
    </div>}
    {piped&&s.status?.supported&&!s.status.enabled&&!s.status.refs&&s.setUp&&<button type="button" className={primaryButton} disabled={s.editingLocked} onClick={()=>s.setUp?.()}>{w.turnBackups}</button>}
    {!desktopRows&&todo&&<p className="break-words rounded-lg bg-card p-3 text-[13px] text-ink"><span className="font-medium">{w.todo}:</span> {todo}</p>}
    {!s.stale&&failure?.code==="DATABASE_INTEGRITY_FAILED"&&<DiagnosticsLink/>}
    {!desktopRows&&factsCard}
    {leftOutLine&&<p className={`break-words text-[13px] ${quiet}`}>{leftOutLine}</p>}
    {piped&&missingJob&&onRepair&&<button type="button" className={scheduleButton} onClick={onRepair}>{w.repair}</button>}
    {piped&&s.status?.waiting?.cause==="space"&&s.status.waiting.drive==="data"&&<StorageLink/>}
    {!desktopRows&&actions}
    {leftOut&&details&&<div id="backup-left-out"><BackupLeftOutDetails skipped={s.status!.lastSkipped}/></div>}
    {!desktopRows&&made&&<p className={`text-[12px] ${quiet}`}>{w.checked}</p>}
    {s.status?.supported&&s.status.refs&&!s.status.enabled&&(pageMode!=="simple"||pending||s.status.phase!=="idle")&&<p data-backup-consent className={`text-[12px] ${quiet}`}>{w.whileIdle}</p>}
    {pending&&<p role="status" className={`text-[13px] ${quiet}`}>{w.taking}</p>}
    {shownAttention.length>0&&<div role="status" data-fault className={`text-[13px] ${toned?"text-ink":"text-warning"}`}>
      <p className="font-medium">{w.attention}</p>
      <ul className="list-disc pl-5">{shownAttention.map(item=><li key={item}>{item}</li>)}</ul>
    </div>}
    <BackupWaitingActions status={s.status} onChanged={()=>s.refreshNow("summary")}/>
    {s.canClearReview&&<>{s.status?.retryAt===undefined&&<p className="text-[13px] text-ink">{piped?w.resumeHint:"The last backup stopped before Murage could confirm it, so backups are paused. Your workspace was not changed. Clear this to back up again. If it happens again, check that the backup folder and recovery key are still available."}</p>}
      <div><button type="button" className={primaryButton} disabled={s.busy} onClick={s.clearReview}>{w.clear}</button></div></>}
    <ScheduleMessages s={s} area="summary" attention={summary.attention}/>
    {piped&&s.canClearReview&&s.status?.retryAt===undefined&&<HowThisWorks id="backup-headline-how-this-works" mode={pageMode}><BackupHeadlineHowThisWorks interrupted/></HowThisWorks>}
  </section>;
}

/** Restore a whole backup, before the restart: what it does, and the two files the recovery window asks for. */
/** `mismatch` says why today's folder and key are not named (backupRestoreMatch); null when the desktop app says they are the ones. */
export function RestoreExplained({receipt,refs,mismatch,supported,busy,onRestart,onCancel,pageMode}:{receipt:NonNullable<BackupScheduleStatus["lastVerified"]>;refs?:BackupScheduleStatus["refs"];mismatch:string|null;supported:boolean;busy:boolean;onRestart:()=>void;onCancel:()=>void;pageMode?:SettingsMode}) {
  const w=backupWords();
  const when=localeCode()==="en"?backupWhen(receipt.verifiedAt):settingsCheckWhen(receipt.verifiedAt),file=backupFileName(receipt),here=mismatch===null&&Boolean(refs);
  const short=file?`${file.slice(0,8)}…${file.slice(60,64)}${pageMode==="simple"?"":".age"}`:null;
  const row="flex min-w-0 items-start gap-3 p-4",tile="flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary";
  const does=[
    {Icon:Copy,title:w.ownData,text:[w.newFolder]},
    {Icon:Clock,title:w.newer,text:[w.since.replace("{when}",when),w.merge]},
    {Icon:Undo2,title:w.goingBack,text:[w.undo,w.refused,w.stay]},
    {Icon:Power,title:w.staysOff,text:[w.engines,w.signins]},
  ];
  return <div id="backup-restore-explained" role="region" aria-label={w.whole} className="min-w-0 space-y-3">
    <h4 className="text-[13px] font-medium text-ink-secondary">{w.does}</h4>
    <div className="divide-y divide-hairline/50 rounded-2xl bg-card">{does.map(({Icon,title,text})=><div key={title} className={row}><span aria-hidden="true" className={tile}><Icon size={17}/></span><div className="min-w-0"><p className="text-[13px] font-medium text-ink">{title}</p>{text.map(line=><p key={line} className="text-[13px] text-ink-secondary">{line}</p>)}</div></div>)}</div>
    <h4 className="text-[13px] font-medium text-ink-secondary">{w.chooseTwo}</h4>
    {mismatch&&<p className="text-[13px] text-ink">{mismatch}</p>}
    <div className="divide-y divide-hairline/50 rounded-2xl bg-card">
      <div className={`${row} flex-wrap sm:flex-nowrap`}><span aria-hidden="true" className={tile}><Archive size={17}/></span><div className="min-w-0 flex-1">
        <p className="break-words text-[13px] font-medium text-ink">{w.backup}{short&&<>: <span title={pageMode==="simple"?undefined:file!}>{short}</span></>}</p>
        <p className="break-words text-[13px] text-ink-secondary">{here?<>{w.inFolder} <span data-copy-value="path">{refs!.destinationLabel}</span></>:w.formerFolder} · {w.madeWhen.replace("{when}",when)} · {formatBackupSize(receipt.bytes)}</p>
        <p className="text-[13px] text-ink-secondary">{short?w.codes:w.dateOnly}</p>
      </div>{file&&<CopyButton text={file} label={w.copyName}/>}</div>
      <div className={row}><span aria-hidden="true" className={tile}><KeyRound size={17}/></span><div className="min-w-0"><p className="break-words text-[13px] font-medium text-ink">{w.theRecovery}{here&&<>: <span data-copy-value="path">{refs!.recoveryLabel}</span></>}</p><p className="text-[13px] text-ink-secondary">{here?w.currentRecovery:w.oldRecovery}</p></div></div>
    </div>
    <p className="text-[13px] text-ink-secondary">{w.wrong}</p>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={primaryButton} disabled={!supported||busy} onClick={onRestart}>{busy?w.preparing:w.close}</button>
      <button type="button" className={scheduleButton} onClick={onCancel}>{w.cancel}</button>
      <p className="text-[13px] text-ink-secondary">{w.bots}</p>
    </div>
  </div>;
}

const restoreNotice = () => localeCode()==="en" ? "Restore closes this window and opens Backup mode." : backupWords().close;

/** Restore from this computer. The latest checked backup, when there is one,
 * and ALWAYS a way into Backup mode with a backup the person already has: a
 * fresh install, or one replacing a lost computer, has no receipt here yet and
 * is exactly who needs it (Settings L5). */
export function LocalRestore({lastChecked,refs,mismatch=backupRestoreMatch(null),supported,busy,onRestart,pageMode}:{lastChecked?:BackupScheduleStatus["lastVerified"];refs?:BackupScheduleStatus["refs"];mismatch?:string|null;supported:boolean;busy:boolean;onRestart:()=>void;pageMode?:SettingsMode}) {
  const piped=pageMode!==undefined;
  const [open,setOpen]=useState(false);
  return <>
    {lastChecked
      ?<div className="space-y-3 border-t border-hairline/40 pt-3"><div className="flex flex-wrap items-center justify-between gap-3"><p className="text-[14px] text-ink">Last checked {backupWhen(lastChecked.verifiedAt)}</p>
        <button type="button" className={scheduleButton} aria-expanded={open} aria-controls="backup-restore-explained" onClick={()=>setOpen(value=>!value)}>Restore</button></div>
        {open&&<RestoreExplained receipt={lastChecked} refs={refs} mismatch={mismatch} supported={supported} busy={busy} onRestart={onRestart} onCancel={()=>setOpen(false)} pageMode={pageMode}/>}</div>
      :<p className="border-t border-hairline/40 pt-3 text-[13px] text-ink-secondary">Murage doesn't know of a checked backup.</p>}
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline/40 pt-3">
      {!piped&&<p className="min-w-0 text-[13px] text-ink-secondary">{t("settings.l5.restore.existingHint")}</p>}
      <button type="button" className={scheduleButton} disabled={!supported||busy} onClick={onRestart}>{busy?"Preparing Backup mode…":t("settings.l5.restore.existing")}</button>
    </div>
    {piped&&<p className="text-[13px] text-ink-secondary">{restoreNotice()}</p>}
  </>;
}

type Panel = "key" | "restore" | "copy" | "schedule" | "advanced";

function BackupMenu({s, r, mode, open, pageMode, more, onMore}: {s: ScheduleController; mode: ReturnType<typeof useBackupMode>; r: ReturnType<typeof useBackupRemote>; open: (panel: Panel) => void; pageMode: SettingsMode; more:boolean; onMore: (open:boolean)=>void}) {
  const w = backupWords(), status = s.status;
  const keyHint = s.keyCopy ? w.saved.replace("{name}",()=>s.keyCopy!) : w.recoveryHint;
  const row = (panel: Panel, Icon: typeof KeyRound, label: string, detail: string, action?: React.ReactNode) =>
    <div className="flex items-center gap-2 px-4 hover:bg-raised/50">
      <button type="button" id={`backup-open-${panel}`} aria-label={label} aria-describedby={`backup-hint-${panel}`}
        className="flex min-h-16 min-w-0 flex-1 items-center gap-3 rounded-lg py-3 text-start focus-visible:outline-focus" onClick={()=>open(panel)}>
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-raised"><Icon aria-hidden size={17}/></span>
        <span className="min-w-0 break-words"><span className="block font-medium">{label}</span>
          <span id={`backup-hint-${panel}`} className="block text-ink-secondary">{detail}</span></span>
        <ChevronRight className="ml-auto shrink-0 text-ink-secondary" aria-hidden size={15}/>
      </button>
      {action}
    </div>;
  const [contents,setContents]=useState(false);
  const moreId=useId();
  const group = "divide-y divide-hairline/50 overflow-hidden rounded-2xl bg-card text-[13px] text-ink";
  const caption = "mb-2 ml-1 text-[12px] font-medium text-ink-secondary";
  const action = "min-h-8 max-w-[33%] rounded-lg border border-hairline px-3 text-[13px] font-medium hover:bg-raised disabled:opacity-50";
  const whileClosed = status?.schedule.closedApp && s.closedRegistered && !s.closed?.blocked && status.closedAppSupported !== false;
  return <>
    <div><h3 className={caption}>{w.your}</h3>
      <div className={group}>
        {status?.refs && row("key", KeyRound, w.recovery,
          status.recoveryFolder ? `${keyHint} · ${t("settings.backups.recoveryFolder", { folder: status.recoveryFolder })}` : keyHint,
          s.saveKeyCopy && <button type="button" className={action} disabled={s.busy} onClick={s.saveKeyCopy}>{w.save}</button>)}
        {row("restore", History, w.whole, status?.lastVerified ? w.restoreHint : restoreNotice(), status?.lastVerified
          ? <button type="button" className={action} onClick={()=>open("restore")}>{w.restore}</button>
          : <button type="button" className={action} aria-describedby="backup-hint-restore" disabled={!mode.supported||mode.busy} onClick={mode.restart}>{mode.busy?w.preparing:t("settings.l5.restore.existing")}</button>)}
        {mode.error&&<p role="alert" className="px-4 py-2 text-danger">{mode.error}</p>}
        {row("copy", Cloud, w.elsewhere, r.configured ? r.status?.label || w.manage : w.copyHint,
          !r.configured && r.status?.supported && <button type="button" className={action} onClick={()=>open("copy")}>{w.setup}</button>)}
        {status?.supported && row("schedule", Clock, w.limits, status.enabled
          ? [w.daily.replace("{time}", status.schedule.time ?? "?"), whileClosed ? w.closed : w.openOnly].join(" · ") : w.off)}
      </div>
    </div>
    <div><h3 className={caption}>{w.more}</h3>
      <div className={group}>
        <button type="button" aria-expanded={contents} className="flex min-h-11 w-full items-center gap-2 px-4 font-medium hover:bg-raised" onClick={()=>setContents(!contents)}>
          <ChevronRight className={contents?"rotate-90":""} aria-hidden size={15}/>{w.what}
        </button>
        {contents&&<p className="px-4 py-3 text-ink-secondary">{w.contents}</p>}
        {pageMode==="simple"&&<button type="button" className="min-h-11 w-full px-4 text-start font-medium hover:bg-raised" data-settings-more aria-expanded={more} aria-controls={moreId} onClick={()=>onMore(!more)}>
          {more?sw("settings.view.fewer"):t("artifactCard.showMore")}
        </button>}
        <div id={moreId} hidden={pageMode==="simple"&&!more}>{row("advanced", Folder, w.advanced, status?.refs?.destinationLabel || w.status)}</div>
      </div>
    </div>
  </>;
}

function DesktopBackupMenu({ s, r, mode, open, pageMode, more, onMore }: {
  s: ScheduleController; r: ReturnType<typeof useBackupRemote>; mode: ReturnType<typeof useBackupMode>;
  open: (panel: Panel) => void; pageMode: SettingsMode; more: boolean; onMore: (open: boolean) => void;
}) {
  const w = backupWords();
  const status = s.status;
  const last = status?.lastVerified?.verifiedAt;
  const time = status?.schedule.time;
  const times = [...new Set(["01:00", "03:00", "05:00", ...(time ? [time] : [])])].sort();
  const everyDay = sw("settings.r5e.backups.everyDay");
  const keyHint = s.keyCopy ? w.saved.replace("{name}", () => s.keyCopy!) : w.recoveryHint;
  return <>
    <SetGroup title={t("settings.section.backups")} aside={pageMode === "simple" && <Button kind="quiet"
      data-settings-more aria-expanded={more} aria-controls="backup-extra-rows" onClick={() => onMore(!more)}>
      {more ? sw("settings.view.fewer") : t("artifactCard.showMore")}
    </Button>}>
      {s.bridge?.runNow && status?.refs && <SetRow title={w.now}
        text={last === undefined ? undefined : w.last.replace("{when}", settingsCheckWhen(last))} />}
      {status?.refs?.destinationLabel && <SetRow id="backup-location" title={w.your} text={status.refs.destinationLabel} />}
      {status?.supported && <SetRow title={everyDay} actions={
        <Select id="backup-open-schedule" label={everyDay} value={status.enabled ? time ?? "schedule" : ""}
          onChange={event => {
            const selected = event.currentTarget.value;
            if (!s.editingLocked && times.includes(selected)) s.edit("time", selected);
            open("schedule");
          }}>
          <option value="">{w.off}</option>
          {times.map(option => <option key={option} value={option} disabled={s.editingLocked && option !== time}>{formatClockText(option)}</option>)}
          <option value="schedule">{w.limits}</option>
        </Select>
      } />}
      {mode.supported && <SetRow title={sw("settings.r5e.backups.backupMode")} text={sw("settings.r5e.backups.backupModeNote")} actions={
        <Button disabled={mode.busy} onClick={mode.restart}>{mode.busy ? w.preparing : sw("settings.r5e.backups.restartAction")}</Button>
      } />}
      {mode.error && <p role="alert" className="px-4 py-2 text-danger">{mode.error}</p>}
    </SetGroup>
    <SetGroup title={w.restore}>
      <SetRow title={sw("settings.r5e.backups.restoreFrom")} actions={
        <Button id="backup-open-restore" onClick={() => open("restore")}>{w.restore}</Button>
      } />
    </SetGroup>
    <SetGroup title={w.elsewhere}>
      <SetRow title={sw("settings.r5e.backups.copyTitle")} text={r.configured ? r.status?.label || w.manage : sw("settings.r5e.backups.copyNote")} actions={
        <Button id="backup-open-copy" onClick={() => open("copy")}>{r.configured ? w.manage : w.setup}</Button>
      } />
    </SetGroup>
    <div id="backup-extra-rows" hidden={pageMode === "simple" && !more}>
      {(pageMode === "advanced" || more) && <SetGroup title={w.more}>
        {status?.refs && <SetRow title={w.recovery} text={status.recoveryFolder ? `${keyHint} · ${t("settings.backups.recoveryFolder", { folder: status.recoveryFolder })}` : keyHint} actions={
          <><Button id="backup-open-key" onClick={() => open("key")}>{t("settings.l1.open")}</Button>
            {s.saveKeyCopy && <Button disabled={s.busy} onClick={s.saveKeyCopy}>{w.save}</Button>}</>
        } />}
        <SetFold title={w.what}>{w.contents}</SetFold>
        <SetRow title={w.advanced} text={status?.refs?.destinationLabel} actions={
          <Button id="backup-open-advanced" onClick={() => open("advanced")}>{t("settings.l1.open")}</Button>
        } />
      </SetGroup>}
    </div>
  </>;
}

/** The page opens its own panels in either mode. Standalone cards keep the Advanced fold. */
export function BackupSettings({ mode: pageMode, desktopRows }: { mode?: SettingsMode; desktopRows?: boolean } = {}) {
  const mode=useBackupMode(),s=useBackupSchedule(),r=useBackupRemote();
  const [advancedOpen,setAdvancedOpen]=useState(false);
  const [more,setMore]=useState(false);
  const [focus,setFocus]=useState<string|null>(null);
  useEffect(()=>{
    if(!focus)return;const target=document.getElementById(focus);
    if(!target)return;
    target.scrollIntoView?.({block:"start"});target.focus();setFocus(null);
  },[focus,advancedOpen]);
  const w=backupWords();
  const summary=backupSummary({words:localeCode()==="en"?undefined:w,scheduleBridge:Boolean(s.bridge),schedule:s.status,scheduleStale:s.stale,scheduleFailure:s.error,closed:s.closed,closedStale:s.closedStale,remoteBridge:Boolean(r.bridge),remote:r.status,remoteStale:r.stale,remoteFailure:r.error,pageMode});
  const stale=s.stale||s.closedStale||r.stale;
  const lastChecked=s.status?.lastVerified;
  const [restoreCheck,setRestoreCheck]=useState(0);
  const [panel,setPanel]=useState<Panel|null>(null);
  const [other,setOther]=useState(false);
  const open=(next:Panel|null)=>{
    setFocus(next?"backup-panel":`backup-open-${panel}`);
    if(next==="advanced")setMore(true);
    setPanel(next);setOther(!lastChecked);
  };
  const page=Boolean(pageMode);
  const home=!page||!panel;
  if(!home)summary.attention=[]; // Only suppress duplicates when the overview is visible.
  const schedule=!page||panel==="schedule";
  const advanced=!page||panel==="advanced";
  const copy=!page||panel==="copy";
  const restore=!page||panel==="restore";
  const headings={key:w.recovery,restore:w.whole,copy:w.elsewhere,schedule:w.limits,advanced:w.advanced};
  return <div className="@container min-w-0 space-y-4 text-ink [overflow-wrap:anywhere]">
    {panel&&<div id="backup-panel" tabIndex={-1} className="space-y-2 outline-none">
      <button type="button" className="flex min-h-8 items-center gap-1 text-[13px] font-medium text-ink-secondary hover:text-ink" onClick={()=>open(null)}><ArrowLeft size={15} aria-hidden/>{t("settings.r5.backups")}</button>
      <h2 className="[font:var(--lk-t-page)]">{headings[panel]}</h2>
    </div>}
    {page&&home&&<p className="-mt-3 text-ink-secondary [font:var(--lk-t-lead)]">{desktopRows ? sw("settings.r5e.backups.note") : w.subtitle}</p>}
    {home&&<BackupHeadline summary={summary} s={s} pageMode={pageMode} desktopRows={desktopRows} remote={r.stale?null:r.status} onSetUpCopy={()=>{if(page)open("copy");else{setAdvancedOpen(true);setFocus("backup-offsite-details");}}} onRepair={()=>open("advanced")}/>}
    {s.closed?.state==="disabled-removal-pending"&&<p role="status" className="text-[13px] text-warning">{t("settings.backups.removalPending")}</p>}
    {s.status?.enabled&&s.status.schedule.closedApp===undefined&&s.closed?.state==="unconfigured"&&s.closed.supported&&!s.closed.blocked&&
      <button type="button" className={scheduleButton} disabled={s.locked||!s.closedBridge?.applyDefault||s.closedStale} onClick={s.enableClosed}>{t("settings.backups.closedOffer")}</button>}
    {s.status?.enabled&&s.status.schedule.closedApp&&s.closedRegistered&&s.closedBridge?.undoDefault&&
      <p className="text-[13px] text-ink-secondary">{t("settings.backups.closedOn")} <button type="button" className={scheduleButton} disabled={s.locked} onClick={s.undoClosed}>{t("outcome.undo")}</button></p>}
    {stale&&<div><button type="button" className={scheduleButton} disabled={s.busy||Boolean(r.busy)} onClick={()=>{s.refreshNow("summary");r.refreshNow();setRestoreCheck(n=>n+1);}}>{w.again}</button></div>}
    {(home||schedule)&&<>{!s.status?.enabled&&<ScheduleSetup s={s} attention={summary.attention} pageMode={pageMode} onSetLimits={()=>{if(page)setPanel("schedule");else setAdvancedOpen(true);setFocus("backup-catchup");}}/>}</>}
    <RestoreJobCard refreshKey={restoreCheck}/>
    <HeldAfterRestore/>
    {(s.status?.enabled||(!home&&!schedule))&&<RecoveryKeyCloudNotice s={s}/>}
    {!schedule&&(!home||s.status?.enabled)&&<ScheduleMessages s={s} area="schedule" attention={summary.attention}/>}
    {panel==="schedule"&&s.status?.supported&&!s.status.refs&&s.setUp&&<button type="button" className={primaryButton} disabled={s.editingLocked} onClick={()=>s.setUp?.()}>{w.turnBackups}</button>}
    {pageMode&&home&&<>
      {s.status?.enabled&&s.createdKey&&<RecoveryKeyKeepsafe s={s} pageMode={pageMode}/>}
      {(r.stale||r.status?.blocked||r.status?.pending||r.error||r.notice||r.configured)&&<OffsiteStatus r={r} mode={pageMode}/>}
      {desktopRows ? <DesktopBackupMenu s={s} r={r} mode={mode} open={open} pageMode={pageMode} more={more} onMore={setMore} />
        : <BackupMenu s={s} r={r} mode={mode} open={open} pageMode={pageMode} more={more} onMore={setMore}/>}
    </>}
    {((!page&&s.status?.enabled)||panel==="key")&&<>
      <RecoveryKeyKeepsafe s={s} pageMode={pageMode}/>
      {panel==="key"&&<>
        {!s.saveKeyCopy&&<p className={card}>{s.status?.refs?.recoveryLabel}</p>}
        <div className={card}><h3 className="text-sm font-medium">{w.lose}</h3><p className="text-[13px] text-ink-secondary">{w.loseHint}</p></div>
      </>}
    </>}
    {restore&&<section aria-label={page?w.whole:undefined} aria-labelledby={page?undefined:"backup-restore-title"} className={page?"space-y-4":card}>
      {!page&&<div className="flex flex-wrap items-center justify-between gap-2"><h3 id="backup-restore-title" className="text-[16px] font-semibold text-ink">Restore</h3><span className="text-[13px] text-ink-secondary">Switches Murage to the data in a backup. Not for getting one chat or one file back.</span></div>}
      {page?<><p className="text-[13px] text-ink-secondary">{w.restoreHint}</p>
        <MovingAdvice/>
        {lastChecked&&<>{backupLeftOutLine(s.status)&&<p className="text-[13px] text-warning">{backupLeftOutLine(s.status)}</p>}
          <RestoreExplained receipt={lastChecked} refs={s.status?.refs} mismatch={backupRestoreMatch(s.status,s.stale,w.fileMoved)} supported={mode.supported} busy={mode.busy} onRestart={()=>void mode.restart()} onCancel={()=>open(null)} pageMode={pageMode}/></>}
        <div className={card}>
          <button type="button" className="flex min-h-8 w-full items-center justify-between text-start text-sm font-medium" aria-expanded={other} onClick={()=>setOther(!other)}>{w.other}<ChevronRight aria-hidden size={16}/></button>
          {other&&<><p className="text-[13px]">{t("settings.l5.restore.existingHint")}</p><p className="text-[13px] text-warning">{w.older}</p>
            <button type="button" className={scheduleButton} disabled={!mode.supported||mode.busy} onClick={()=>void mode.restart()}>{mode.busy?w.preparing:t("settings.l5.restore.existing")}</button></>}
        </div></>:<LocalRestore lastChecked={lastChecked} refs={s.status?.refs} mismatch={backupRestoreMatch(s.status,s.stale,w.fileMoved)} supported={mode.supported} busy={mode.busy} onRestart={()=>void mode.restart()} pageMode={pageMode}/>}
      <BackupSettingsView supported={mode.supported} busy={mode.busy} error={mode.error} unavailable={mode.unavailable} onRestart={()=>void mode.restart()} hideAction pageMode={pageMode}/>
      <div className="space-y-3 border-t border-hairline/40 pt-3">
        <h4 className="text-[13px] font-medium text-ink">{page?w.elsewhere:"From the off-site copy"}</h4>
        <OffsiteRecover r={r} mode={pageMode}/>
      </div>
      {pageMode&&<HowThisWorks id="backup-restore-how-this-works" mode={pageMode}><RestoreHowThisWorks offsite={r.status?.supported===true&&r.status.configured===true&&!r.editing} sftp={r.status?.kind==="sftp"} listed={Boolean(r.available&&r.available.backups.length>0)} downloaded={Boolean(r.downloaded)}/></HowThisWorks>}
    </section>}
    {copy&&<section aria-label={page?w.elsewhere:undefined} aria-labelledby={page?undefined:"backup-offsite-title"} className={card}>
      {!page&&<div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1"><h3 id="backup-offsite-title" className="text-[16px] font-semibold text-ink">Off-site copy</h3><p className="text-[13px] text-ink-secondary">Also keep backups in your own cloud storage, in case this computer is lost.</p></div>
        {!r.configured&&<button type="button" className={scheduleButton} onClick={()=>{setAdvancedOpen(true);setFocus("backup-offsite-details");}}>Set up</button>}
      </div>}
      <OffsiteStatus r={r} mode={pageMode}/>
    </section>}
    {(advanced||copy||schedule)&&<AdvancedBody pageMode={pageMode} open={advancedOpen} onOpenChange={setAdvancedOpen}>
      {schedule&&s.status?.enabled&&<ScheduleCard s={s} attention={summary.attention} keepsafe={false}/>}
      {(schedule||advanced)&&<ScheduleAdvanced s={s} panel={panel}/>}
      {copy&&<>
        <section id="backup-offsite-details" tabIndex={-1} aria-label={page?w.elsewhere:"Off-site copy details"} className="min-w-0 space-y-3">{!page&&<h4 className="text-[13px] font-medium text-ink">Off-site copy details</h4>}<OffsiteDetails r={r} guided={page}/></section>
        {!page&&<OffsiteCleanup r={r}/>}
      </>}
      <div className="flex flex-wrap gap-2">
        {(advanced||schedule)&&s.bridge&&<button type="button" className={scheduleButton} disabled={s.busy} onClick={()=>s.refreshNow("advanced")}>{w.refreshSchedule}</button>}
        {copy&&<OffsiteRefresh r={r}/>}
      </div>
      <ScheduleMessages s={s} area="advanced"/>
    </AdvancedBody>}
  </div>;
}

/** Only the standalone card has a fold. */
function AdvancedBody({pageMode,open,onOpenChange,children}:{pageMode?:SettingsMode;open:boolean;onOpenChange:(open:boolean)=>void;children:React.ReactNode}){
  if(pageMode)return <div className="min-w-0 space-y-4">{children}</div>;
  return <AdvancedSection section="backups" summary="How often, how long to keep, size limits, backup folder" open={open} onOpenChange={onOpenChange}>{children}</AdvancedSection>;
}
