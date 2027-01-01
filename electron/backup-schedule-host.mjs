import { WINDOWS_BACKUP_BYTES } from "../shared/backup-max-bytes.mjs";
import {spaceRequirement, volumeLayout, floorFor, implicatedVolumes} from "../shared/backup-space.mjs";
import { normalizeBackupAgeDiagnostic } from "./backup-age-attestation.mjs";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, statfsSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { readBackupIdentity } from "./backup-mode.mjs";
import { pathWithin, samePath } from "../shared/path-identity.mjs";
import { parseUpdateCandidate, canonicalUpdateDescriptor } from "../shared/update-candidate.mjs";
import { BACKUP_CAPTURE_CODES, BACKUP_CAPTURE_STAGES, backupWaitCause, captureFailureObject, captureFailurePath, normalizeCaptureCause } from "../shared/backup-capture-failure.mjs";
import { createBackupStepLog } from "../shared/backup-progress.mjs";
import { MAX_BACKUP_DURATION_MS, backupBudgetArgument, decideBackupBudget, readBackupBudgetArgument, validStoredDuration } from "../shared/backup-budget.mjs";
import { waitingOnYouFrom } from "./backup-waiting.mjs";
import { offlineCeilingFor } from "./backup-offline-return.mjs";
import { readSetupBackupRecord } from "../shared/setup-backup-record.mjs";
import { compareVersions } from "../shared/rings-manifest.mjs";

export const BACKUP_SCHEDULE_BINDINGS_KEY = "backupScheduleBindings";
/** The record of the last attempt speaks only while every version that ran here keeps it. After a step back to one before 1.0.28 and
 * forward again it ends: a press refused there left no trace. The file is written by every version once its window is up. */
export function forgetAttemptOfOlderVersion(coordinator,{userData,appVersion}){
  try{const last=readFileSync(path.join(userData,"last-started-version"),"utf8").trim();if(last!==appVersion&&/^\d+\.\d+\.\d+$/.test(last)&&compareVersions(last,"1.0.28")<0)coordinator.forgetAttempt();}catch{/* No version on record: nothing else ran here. */}
}
/** Settings L5: where the first run's backup step stands when the backup
 * host itself could not start. Nothing can be verified without it, but a
 * step the harness says is owed is still reported, so the card keeps its
 * way out ("Keep backups off") instead of vanishing. Only "off" stands on
 * its own: a saved "verified" holds only while a receipt of the current
 * folder and key exists (server/setup-backup.ts deriveSetupBackup), and
 * without a host no receipt can be checked, so that step is still owed. */
export function firstRunWithoutHost(dataDir){
  let server;try{server=readSetupBackupRecord(dataDir);}catch{server={kind:"unreadable"};}
  const ending=server.kind==="record"?server.record.ending:null;
  return {eligible:false,completed:ending==="off"?"off":null,owed:server.kind==="unreadable"||(server.kind==="record"&&server.record.owed&&ending!=="off")};
}
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const keyStat=file=>{const s=lstatSync(file);if(s.isSymbolicLink())throw Error("BACKUP_REFERENCE_CHANGED");return s;};
const fingerprint=file=>{const s=keyStat(file);return [s.dev,s.ino,s.size,s.mtimeMs];};
const folderStat=root=>{const actual=realpathSync(root),s=lstatSync(actual);if(!s.isDirectory())throw Error("BACKUP_REFERENCE_CHANGED");return [actual,s];};
const installationIdentity=root=>{const [actual,s]=folderStat(root);return hash([actual,s.dev,s.ino]);};
// SWEEP-1210 SP15: a USB or network drive plugged in again mounts under a new device number, and on Linux FAT/exFAT its
// files get new inode numbers too, so the identities above read as "has moved". They stay exactly as earlier releases
// write and check them (a step back keeps working); stableIdentity adds what a re-plug keeps: the path and the birth
// time (the inode only where the filesystem keeps no birth time). Either one matching is the same folder or key.
const born=s=>s.birthtimeMs>0?["born",s.birthtimeMs]:["ino",s.ino];
const folderStable=root=>{const [actual,s]=folderStat(root);return hash([actual,born(s)]);};
const keyStable=file=>{const s=keyStat(file);return hash([file,s.size,s.mtimeMs,born(s)]);};
const stableIdentity=(installation,destination,keyFile)=>({installation:folderStable(installation),destination:folderStable(destination),key:keyStable(keyFile)});
/** The saved identity while `root` is still that folder, else the one `root` has now (which then fails every compare). */
const currentIdentity=(saved,stable,root)=>{const now=installationIdentity(root);return now===saved||(typeof stable==="string"&&stable===folderStable(root))?saved:now;};
const keyCurrent=b=>hash(fingerprint(b.keyFile))===b.keyFingerprint||(typeof b.stableIdentity?.key==="string"&&b.stableIdentity.key===keyStable(b.keyFile));
const activePhases=new Set(["handoff-prepared","handoff-armed","offline-claimed","capturing","return-pending","install-requested"]);
const checkedCandidate=input=>{const c=parseUpdateCandidate(input);if(c.candidateId!=="update-"+createHash("sha256").update(canonicalUpdateDescriptor(c)).digest("hex"))throw Error("BACKUP_UPDATE_CANDIDATE_INVALID");return c;};
async function verifiedArtifact(output,maxBytes,run){
  const before=await lstat(output);if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>maxBytes)throw Error("BACKUP_RECEIPT_MISMATCH");
  const fd=await open(output,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const opened=await fd.stat();if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size||opened.mtimeMs!==before.mtimeMs)throw Error("BACKUP_RECEIPT_MISMATCH");
    const hasher=createHash("sha256"),chunk=Buffer.alloc(1024*1024);let offset=0;
    while(offset<before.size){
      if(run?.stopped||run?.abandoned)throw Error("BACKUP_HANDOFF_REJECTED");
      const {bytesRead}=await fd.read(chunk,0,Math.min(chunk.length,before.size-offset),offset);
      if(!bytesRead)throw Error("BACKUP_RECEIPT_MISMATCH");
      hasher.update(chunk.subarray(0,bytesRead));offset+=bytesRead;
    }
    const after=await fd.stat(),named=await lstat(output);if([after,named].some(s=>s.dev!==opened.dev||s.ino!==opened.ino||s.size!==opened.size||s.mtimeMs!==opened.mtimeMs||s.ctimeMs!==opened.ctimeMs||s.nlink!==1))throw Error("BACKUP_RECEIPT_MISMATCH");
    return {sha256:hasher.digest("hex"),bytes:before.size};
  }finally{await fd.close();}
}

// The two closed sets live in shared/backup-capture-failure.mjs, next to the
// plain-English sentence built from them, so the Backups page, the Backup
// mode page and this host all name a failure the same way.
// One log line when a verified backup left something out, so a leftover file in
// the data folder (Sean's config.json.bak-20260918-openaicompat, 1.0.4) is named
// once in the log as well as on the Backups page. The worker's list is untrusted:
// only top-level names (never a path inside a folder) and the kind and plain
// name of a messages.db object Murage did not make (GitHub #50: this is the only
// line that carries it to the log), at most 10, and only plain reason words are
// written.
const LEFT_OUT_OBJECT=/^messages\.db\/(?:table|index|trigger|view) (?:[A-Za-z_][A-Za-z0-9_$]{0,127}|\(unnamed\))$/;
export function skippedOutcomeLine(job,skipped){
  if(!skipped||typeof skipped!=="object"||!Number.isSafeInteger(skipped.count)||skipped.count<1)return null;
  const reasons=Object.create(null),names=[];
  for(const item of Array.isArray(skipped.items)?skipped.items:[]){
    if(!item||typeof item.path!=="string"||typeof item.reason!=="string"||!/^[a-z][a-z-]{0,31}$/.test(item.reason))continue;
    reasons[item.reason]=(reasons[item.reason]??0)+1;
    const object=LEFT_OUT_OBJECT.test(item.path);
    if(names.length<10&&item.path.length>0&&(object||!/[\\/]/.test(item.path)))names.push(item.path.slice(0,object?160:120));
  }
  return `backup skipped ${JSON.stringify({job,count:skipped.count,reasons,names})}`;
}
const captureFailureStages=new Set(BACKUP_CAPTURE_STAGES);
const captureFailureCodes=new Set(BACKUP_CAPTURE_CODES);
const ownedCaptureWaits=new Map([
  ["Desktop startup has not settled","OWNED_STARTUP_UNSETTLED"],["Owned writers have not exited","OWNED_WRITERS_UNSETTLED"],
  ["Credential writes have not settled","OWNED_CREDENTIALS_UNSETTLED"],["Companion startup has not settled","OWNED_COMPANION_START_UNSETTLED"],
  ["Companion has not stopped","OWNED_COMPANION_STOP_UNSETTLED"],["Browser cleanup has not settled","OWNED_BROWSER_CLEANUP_UNSETTLED"],
  ["Browser host has not stopped","OWNED_BROWSER_STOP_UNSETTLED"],["Computer-use startup has not settled","OWNED_CUA_START_UNSETTLED"],
  ["Computer-use cleanup has not completed","OWNED_CUA_STOP_UNSETTLED"],
].map(([label,code])=>[label+"; Murage kept installation ownership. Wait and retry Quit.",code]));
/** Local diagnostic only: never retain arbitrary error fields, messages or paths. */
/** The arguments of a "backup-schedule:set-up" request, or null when they are
 * malformed. The preload bridge always forwards its one options slot, so the
 * ordinary "Turn on backups" call arrives as [undefined]; that is the plain
 * road, not a malformed request. */
export function setUpBackupsRequest(args){
  if(!Array.isArray(args)||args.length>1)return null;
  const options=args[0];
  if(options===undefined)return {existingKey:false};
  if(typeof options!=="object"||options===null||Array.isArray(options))return null;
  // First run: the default folder, no picker, no confirmation dialog. It is
  // the only option in that request; it never rides along with another.
  if("firstRun" in options){
    if(options.firstRun!==true||Object.keys(options).length!==1)return null;
    return {existingKey:false,firstRun:true};
  }
  if(Object.keys(options).some(key=>key!=="existingKey")||!["boolean","undefined"].includes(typeof options.existingKey))return null;
  return {existingKey:options.existingKey===true};
}
export function captureFailureDiagnostic(stage,error){
  const candidate=captureFailureCodes.has(error?.code)?error.code:captureFailureCodes.has(error?.message)?error.message:null;
  let backupAgeAttestation=null;try{if(candidate==="AGE_TOOL_UNVERIFIED")backupAgeAttestation=normalizeBackupAgeDiagnostic(error?.backupAgeAttestation);}catch{/* Diagnostic properties are not trusted. */}
  // The item inside the data folder the refusal is about, when it names one.
  let path;try{path=captureFailurePath(error?.path);}catch{/* Diagnostic properties are not trusted. */}
  let object;try{object=captureFailureObject(candidate,error?.object);}catch{/* Diagnostic properties are not trusted. */}
  return{stage:captureFailureStages.has(stage)?stage:"unknown",code:candidate??ownedCaptureWaits.get(error?.message)??"UNKNOWN_CAPTURE_FAILURE",...(path?{path}:{}),...(object?{object}:{}),...(backupAgeAttestation?{backupAgeAttestation}:{})};
}

/** Existing coordinator and native ownership/worker are injected, never duplicated. */
/** How long Back up now may take to reach the restart before the window is
 * told it did not start. The tool check alone may retry for about 10 s. */
export const BACKUP_RUN_NOW_START_MS=120000;
export function createBackupScheduleHost(host) {
  const coordinator=host.coordinator;
  let running=false,timer=null,lastError=null,upgradeRequest=null,upgradeCandidateId=null,operation=null,reconciled=false;
  const internalStatus=()=>({...coordinator.status(),error:lastError});
  // Who the last refused backup was waiting on, when it was a person's
  // answer (electron/backup-waiting.mjs). A due daily backup keeps trying
  // every minute, so `since` is when it first had to wait.
  let heldBy=null, newBinding;
  const holdFor=(error,occasion)=>{
    if(error?.message!=="BACKUP_WAITING_ON_YOU"||!Array.isArray(error.waitingOnYou)||!error.waitingOnYou.length)return false;
    heldBy={occasion,since:heldBy?.occasion===occasion?heldBy.since:now(),bots:error.waitingOnYou};return true;
  };
  const now=()=>host.now?.()??Date.now();
  const outcome=line=>{try{host.reportOutcome?.(line);}catch{/* Logging never changes a backup. */}};
  const refusalCode=error=>{const code=typeof error?.code==="string"?error.code:error?.message;return typeof code==="string"&&/^[A-Z][A-Z0-9_]{1,63}$/.test(code)?code:"UNKNOWN";};
  // 1.0.9 Sentinel: tell the health publisher (server/health/backup-status.ts, bundled by the shell) about a backup
  // outcome, always AFTER the coordinator committed it, so a published verification always has its receipt on disk.
  // The hook reads the committed coordinator state itself; nothing here waits on it or changes because of it.
  const publishBackupStatus=(result,code)=>{try{void Promise.resolve(host.publishBackupStatus?.({result,code:code??result})).catch(()=>{});}catch{/* Health metadata never changes a backup. */}};
  const verifyIdentityAccess=async()=>{
    const installation=host.installation();
    await host.verifyEncrypted?.();
    if(!host.supported()||installation!==host.installation())throw Error("BACKUP_UNAVAILABLE");
  };
  const read=async()=>{
    const encoded=await host.readProtected(BACKUP_SCHEDULE_BINDINGS_KEY);
    if(!encoded)return null;
    let b;try{b=JSON.parse(encoded);}catch{throw Error("BACKUP_BINDINGS_INVALID");}
    if(b?.version!==1||![b.installationRef,b.destinationRef,b.recoveryRef].every(value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,120}$/.test(value))||![b.destination,b.keyFile].every(value=>typeof value==="string"&&value.length<8192&&path.isAbsolute(value))||typeof b.allowIdleRestart!=="boolean"||typeof b.recipient!=="string")throw Error("BACKUP_BINDINGS_INVALID");
    return b;
  };
  // A backup folder or key that is simply gone (unplugged drive, renamed
  // folder) is named, not folded into "settings could not be updated".
  const present=(file,code)=>{try{lstatSync(file);}catch(error){if(["ENOENT","ENOTDIR"].includes(error?.code))throw Error(code);throw Error("BACKUP_REFERENCE_CHANGED");}};
  const checked=async()=>{
    const b=await read(),s=coordinator.status();
    if(b){present(b.destination,"BACKUP_FOLDER_MISSING");present(b.keyFile,"BACKUP_RECOVERY_KEY_MISSING");}
    if(!b||!b.allowIdleRestart||b.installationIdentity!==currentIdentity(b.installationIdentity,b.stableIdentity?.installation,host.installation())||s.schedule.installationRef!==b.installationRef||s.schedule.destinationRef!==b.destinationRef||s.schedule.recoveryRef!==b.recoveryRef||!keyCurrent(b)||!lstatSync(b.destination).isDirectory()||realpathSync(b.destination)!==b.destination||currentIdentity(b.destinationIdentity,b.stableIdentity?.destination,b.destination)!==b.destinationIdentity)throw Error("BACKUP_REFERENCE_CHANGED");
    // A binding saved before 1.0.26 has no stableIdentity: record it while the saved identities still hold (same drive, same
    // device number), and never while a handoff holds hash(b) as its bindingRevision.
    if(!activePhases.has(s.phase)&&b.installationIdentity===installationIdentity(host.installation())&&b.destinationIdentity===installationIdentity(b.destination)&&hash(fingerprint(b.keyFile))===b.keyFingerprint){
      const stable=stableIdentity(host.installation(),b.destination,b.keyFile);
      if(JSON.stringify(stable)!==JSON.stringify(b.stableIdentity)){const next={...b,stableIdentity:stable};await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify(next));return next;}
    }
    return b;
  };
  // Settings L5. ONE state, owned by this host and the harness together:
  //  - this host owns the facts: the coordinator's schedule and receipt, the
  //    saved folder and key, and its first-run record (backup-first-run.json);
  //  - the harness owns setup-backup.json in the data folder: whether this
  //    folder owes the first-run backup at all (written once, when setup
  //    starts on a folder that has never had backups) and how it ended.
  // Nothing the renderer sends is a claim: "verified" is derived here, every
  // time, from a receipt that matches the folder and key in use NOW, and the
  // harness derives it the same way from this host's files. The first run may
  // set backups up without a dialog only when BOTH records say it is still
  // owed and nothing was ever set up. An unreadable record counts as decided.
  const firstRunRecord=()=>{try{return coordinator.firstRunRecord?.()??null;}catch{return {state:"unreadable"};}};
  const setupRecord=()=>{try{return readSetupBackupRecord(host.installation());}catch{return {kind:"unreadable"};}};
  /** The receipt was checked against the folder and key backups use now. */
  const receiptCurrent=(s,b)=>Boolean(s.lastVerified&&b&&s.lastVerified.installationRef===b.installationRef&&s.lastVerified.destinationRef===b.destinationRef&&s.schedule.installationRef===b.installationRef&&s.schedule.destinationRef===b.destinationRef&&s.schedule.recoveryRef===b.recoveryRef);
  /** Are the folder, the key file and Murage's data folder still the ones of set-up? The same checks as a backup run.
   * "unknown" when a check fails for another reason. */
  function bindingState(b){
    const missing=file=>{try{lstatSync(file);return false;}catch(error){if(["ENOENT","ENOTDIR"].includes(error?.code))return true;throw error;}};
    try{
      if(b.installationIdentity!==currentIdentity(b.installationIdentity,b.stableIdentity?.installation,host.installation()))return "changed";
      if(missing(b.destination))return "folder-missing";
      if(missing(b.keyFile))return "key-missing";
      if(!keyCurrent(b)||!lstatSync(b.destination).isDirectory()||realpathSync(b.destination)!==b.destination||currentIdentity(b.destinationIdentity,b.stableIdentity?.destination,b.destination)!==b.destinationIdentity)return "changed";
      return "current";
    }catch(error){return ["ENOENT","ENOTDIR"].includes(error?.code)||error?.message==="BACKUP_REFERENCE_CHANGED"?"changed":"unknown";}
  }
  // Do not close a first-time workspace again after a crash without an idle check.
  const canRetryHere=s=>s.lastVerified||s.reviewReason!=="interrupted"||typeof host.idleSeconds==="function";
  async function firstRunState(){
    const s=coordinator.status(),record=firstRunRecord(),server=setupRecord();
    let b=null,bindingsKnown=true;try{b=await read();}catch{bindingsKnown=false;}
    let keyKnown=false;try{keyKnown=Boolean(host.recoveryKeyKnown?.());}catch{keyKnown=true;}
    const serverEnding=server.kind==="record"?server.record.ending:null;
    // A past opt-out cannot describe a schedule the owner has since enabled.
    const completed=s.enabled?(receiptCurrent(s,b)?"verified":null):record?.state==="off"||serverEnding==="off"?"off":null;
    const owedByServer=server.kind==="unreadable"||(server.kind==="record"&&server.record.owed);
    const eligible=server.kind==="record"&&server.record.owed&&server.record.ending===null&&!record&&bindingsKnown&&!b&&s.revision===0&&!s.lastVerified&&!s.job&&!keyKnown;
    // Owed: setup still waits on this step, so the card keeps its way out.
    return {eligible,completed,owed:completed===null&&owedByServer};
  }
  /** Asks the harness to re-derive the step from these files now. A request,
   * never a claim: it carries no state. */
  const firstRunChanged=async()=>{try{await host.firstRunChanged?.();}catch{/* the harness re-derives on its next read */}};
  async function spaceInputs(s,b){
    const data=path.dirname(realpathSync(host.installation())),backup=b.destination;
    const free=async file=>{try{if(host.freeBytes)return await host.freeBytes(file);const fs=statfsSync(file);const value=Number(fs.bavail)*Number(fs.bsize);return fs.blocks>0&&Number.isFinite(value)&&value>=0?value:undefined;}catch{return undefined;}};
    const device=async file=>{try{return host.volumeId?await host.volumeId(file):lstatSync(file).dev;}catch{return undefined;}};
    const [backupFree,dataFree,backupId,dataId]=await Promise.all([free(backup),free(data),device(backup),device(data)]);
    const layout=volumeLayout(backupId,dataId);
    let live;try{const size=(name,optional)=>{try{return lstatSync(path.join(host.installation(),name)).size;}catch(error){if(optional&&error.code==="ENOENT")return 0;throw error;}};live=size("messages.db",false)+size("messages.db-wal",true)+size("memory-index.db",true);}catch{/* A first backup with unknown size can still try. */}
    const prior=s.lastVerified?.destinationRef===s.schedule.destinationRef?s.lastVerified.bytes:undefined;
    const archive=Math.max(live??0,prior??0),estimate=Math.ceil(1.2*archive);
    return {layout,estimates:{backup:estimate,data:estimate},room:s.room,free:{backup:backupFree,data:dataFree,shared:backupFree===undefined?dataFree:dataFree===undefined?backupFree:Math.min(backupFree,dataFree)}};
  }
  async function measuredRoom(s,b,step){
    const inputs=await spaceInputs(s,b);let leftover=0;
    const bytes=file=>{try{const st=lstatSync(file);return st.isFile()&&!st.isSymbolicLink()?st.size:0;}catch{return 0;}};
    leftover+=bytes(path.join(b.destination,s.job.id+".age"));
    try{for(const entry of readdirSync(b.destination,{withFileTypes:true}))if(entry.isDirectory()&&!entry.isSymbolicLink()&&entry.name.startsWith(".murage-backup-"))leftover+=bytes(path.join(b.destination,entry.name,"backup.age"));}catch{/* No artifact is deleted to measure room. */}
    const kinds=inputs.layout==="shared"?["shared"]:implicatedVolumes(step,host.platform??process.platform);
    return {destinationRef:s.schedule.destinationRef,at:now(),layout:inputs.layout,mode:kinds.length===1?"pinned":"either",floors:Object.fromEntries(kinds.map(kind=>[kind,floorFor(inputs.free[kind],kind==="data"?0:leftover)]))};
  }
  function reconcileStartup(){const decision=coordinator.reconcileStartup?.()??{blocked:false};reconciled=!decision.blocked;return decision;}
  const stopped=token=>token?.cancelled||(!token?.internalCleanup&&host.shutdownStarted?.());
  const checkStop=token=>{if(stopped(token))throw Error("BACKUP_ADMISSION_STOPPED");};
  function noteStop({quit=false}={}){
    if(operation){operation.cancelled=true;operation.cancelQueued?.();}
    if(quit&&offline){
      offline.quitting=true;
      if(offline.stage==="capture")return;
    }
    if(offline)offline.stopped=true;
    host.stopCapture?.();
  }
  /** Is the last checked backup's file in the chosen folder now, with its size? Only a look: nothing is read or decrypted. */
  const fileState=(b,receipt)=>{try{const s=lstatSync(path.join(b.destination,receipt.jobId+".age"));return s.isFile()&&s.size===receipt.bytes?"there":"changed";}catch(error){return error?.code==="ENOENT"?"gone":"unknown";}};
  const publicStatus=async()=>{
    const s=internalStatus();let refs,recoveryFolder,binding,file,bindingError=null;try{const b=await read();if(b){binding=bindingState(b);if(s.lastVerified)file=fileState(b,s.lastVerified);refs={installationRef:b.installationRef,destinationRef:b.destinationRef,recoveryRef:b.recoveryRef,destinationLabel:path.basename(b.destination),recoveryLabel:path.basename(b.keyFile)};recoveryFolder=path.basename(path.dirname(b.keyFile));}}catch{binding="unknown";bindingError="BACKUP_BINDINGS_UNAVAILABLE";}
    let preUpgradeSupported=false,closedAppSupported=false;
    if(host.supported()){
      try{await host.assertUpgradeAllowed();preUpgradeSupported=true;}catch{/* Static capability refusal is not a schedule failure. */}
      try{await host.assertClosedAllowed();closedAppSupported=true;}catch{/* Static capability refusal is not a schedule failure. */}
    }
    const supported=host.supported(),checking=!supported&&Boolean(host.checking?.());
    // Why backups can't run from this window, when it is not just the tool
    // still being checked: the page says so in words, with what to do.
    let unavailable=null;if(!supported&&!checking)try{const reason=host.unavailableReason?.();unavailable=["tool","closing"].includes(reason)?reason:null;}catch{/* a probe failure keeps the plain label */}
    // An answered card stops being named now, not at the next backup.
    if(heldBy&&typeof host.waitingNow==="function")try{
      const now=await host.waitingNow();
      if(Array.isArray(now)){const still=waitingOnYouFrom(now).filter(bot=>heldBy.bots.some(other=>other.botId===bot.botId&&other.threadId===bot.threadId));heldBy=still.length?{...heldBy,bots:still}:null;}
    }catch{/* keep the last known answer when the harness can't say */}
    // Said before setup starts, so daily backups are never switched on on a
    // computer where no backup could ever run.
    let restartBlocked=null;try{restartBlocked=captureBlocked();}catch{/* A probe failure is not a refusal. */}
    let firstRun;try{firstRun=await firstRunState();}catch{firstRun={eligible:false,completed:null,owed:false};}
    let waiting=s.waiting;
    if(waiting)try{const b=await read();if(b)waiting={...waiting,...spaceRequirement(await spaceInputs(s,b))};}catch{/* Preserve the wait when its folder is unreadable. */}
    const firstIdle=s.enabled&&!s.lastVerified&&typeof host.setupView==="function"&&typeof host.idleSeconds==="function";
    return {supported,firstRun,firstIdle,...(s.retry&&canRetryHere(s)?{retryAt:s.retry.nextAt}:{}),...(waiting?{waiting}:{}),...(restartBlocked?{relaunchBlocked:restartBlocked}:{}),...(heldBy?{heldBy}:{}),...(checking?{checking:true}:{}),...(unavailable?{unavailable}:{}),preUpgradeSupported,closedAppSupported,pending:running,enabled:s.enabled,restoreDeferred:s.restoreDeferred,revision:s.revision,phase:s.phase,schedule:s.schedule,lastVerified:s.lastVerified,lastClosedResult:s.lastClosedResult,...(s.reviewReason?{reviewReason:s.reviewReason}:{}),...(s.captureFailure?{captureFailure:s.captureFailure}:{}),...(s.lastSkipped?{lastSkipped:s.lastSkipped}:{}),...(binding?{binding}:{}),...(file?{file}:{}),lastAttempt:s.lastAttempt,dueBy:coordinator.dueBy?.(),refs,...(recoveryFolder?{recoveryFolder}:{}),error:bindingError??lastError};
  };
  let warning=null;
  function clearWarning(){
    if(!warning)return;
    clearTimeout(warning.timer);
    warning=null;
    void host.firstNotice({kind:"clear"});
  }
  const stopPolling=()=>{clearWarning();if(timer)clearInterval(timer);timer=null;};
  const start=(immediate=true)=>{stopPolling();let s;try{s=coordinator.status();}catch{return;}
    if(!s.enabled&&s.phase!=="waiting")return;timer=setInterval(()=>{void tick();},60000);timer.unref?.();if(immediate&&(s.lastVerified||!host.setupView))void tick();};
  /** How long this run may take, decided before anything closes. `before` is
   * the status from before a new job replaced the last one, the only place
   * the last run's length still shows. Never written down (shared/backup-budget.mjs). */
  async function chooseBudget(s,before,token){
    const storedMs=s.schedule.maxDurationMs;
    if(!validStoredDuration(storedMs))throw Error("INVALID_BACKUP_BUDGET");
    try{
      const job=before.job,timeoutMs=before.retry?.lastRunMs;
      let lastRunMs=timeoutMs===undefined?undefined:Math.min(MAX_BACKUP_DURATION_MS,timeoutMs);
      if(job?.receipt&&job.attemptAt!==undefined)lastRunMs=job.receipt.verifiedAt-job.attemptAt;
      const database=path.join(host.installation(),"messages.db");
      // An absent file has no size; any other failure is a wrong input, and the catch below answers.
      const size=file=>{try{return lstatSync(file).size;}catch(error){if(error?.code==="ENOENT")return undefined;throw error;}};
      const main=size(database),databaseBytes=main===undefined?undefined:main+(size(database+"-wal")??0);
      const windows=(host.platform??process.platform)==="win32";
      const liveBytes=await coordinator.liveBackupBytes(host.installation(),databaseBytes,()=>checkStop(token),windows);
      if(windows&&liveBytes>WINDOWS_BACKUP_BYTES)outcome("backup size warning BACKUP_WINDOWS_SIZE_LIMIT");
      return decideBackupBudget({storedMs,lastBytes:s.lastVerified?.bytes,liveBytes,lastRunMs});
    }catch{return storedMs;}
  }
  const carriedBudget=s=>readBackupBudgetArgument(host.argv?.()??[],s.job?.handoff?.id,s.schedule.maxDurationMs);
  const assertUpgradeAllowed=async(candidate,bypass=false)=>{
    if(typeof host.assertUpgradeAllowed!=="function")throw Error("BACKUP_PREUPGRADE_UNAVAILABLE");
    await host.assertUpgradeAllowed(candidate);
    if(!bypass&&!host.supported())try{await verifyIdentityAccess();}catch{throw Error("BACKUP_TOOL_UNAVAILABLE");}
  };
  // Every in-app backup restarts Murage; refuse before closing anything where
  // that restart would crash instead of coming back.
  // The Windows backup helper refuses an elevated Murage by design; say so
  // before anything closes instead of failing inside Backup mode.
  // relaunchBlocked answers with a refusal code (an AppImage whose file was
  // moved has its own words) or, from older hosts, just true.
  const relaunchRefusal=()=>{const blocked=host.relaunchBlocked?.();return !blocked?null:typeof blocked==="string"&&/^BACKUP_RELAUNCH_[A-Z_]{1,40}$/.test(blocked)?blocked:"BACKUP_RELAUNCH_BLOCKED";};
  const captureBlocked=()=>relaunchRefusal()??(host.elevated?.()?"BACKUP_ELEVATED":null);
  const assertRelaunchPossible=()=>{const blocked=captureBlocked();if(blocked)throw Error(blocked);};
  const assertClosedAllowed=async()=>{
    if(typeof host.assertClosedAllowed!=="function")throw Error("BACKUP_CLOSED_UNAVAILABLE");
    if(!host.supported())await verifyIdentityAccess();
    await host.assertClosedAllowed();
  };
  function pendingUpgrade(){const s=coordinator.status(),candidate=s.job?.handoff?.upgrade;return candidate&&!["needs-review","upgrade-complete","upgrade-cancelled"].includes(s.phase)?{candidate,handoffId:s.job.handoff.id,phase:s.phase,offerInvalid:s.offerInvalid,hopsInvalid:s.hopsInvalid,hop:s.landedHops?.[candidate.candidateId]}:null;}
  async function verifyUpgrade(candidate,settling=false){
    candidate=checkedCandidate(candidate);
    if(!settling)await assertUpgradeAllowed(candidate);
    const b=settling?await read():await checked(),s=coordinator.status(),intent=s.job?.handoff;
    if(!b||!intent||(settling&&s.phase!=="install-requested"))throw Error("BACKUP_UPGRADE_REJECTED");
    coordinator.validateUpgrade(intent.id,candidate,hash(b),currentIdentity(b.installationIdentity,b.stableIdentity?.installation,host.installation()));
    const file=path.join(b.destination,s.job.id+".age");
    // A landed update needs no removable media. Still reject a changed archive when present.
    if(!settling||lstatSync(file,{throwIfNoEntry:false})){
      if(settling&&(realpathSync(b.destination)!==b.destination||currentIdentity(b.destinationIdentity,b.stableIdentity?.destination,b.destination)!==b.destinationIdentity))throw Error("BACKUP_REFERENCE_CHANGED");
      const r=s.job.receipt,artifact=await verifiedArtifact(file,s.schedule.maxBytes);
      if(artifact.sha256!==r.sha256||artifact.bytes!==r.bytes)throw Error("BACKUP_RECEIPT_MISMATCH");
    }
    return {candidate,handoffId:intent.id,phase:s.phase,bindingRevision:hash(b),installationIdentity:b.installationIdentity};
  }
  function requestUpgrade(input,choice){
    const current=coordinator.status();
    if(!upgradeRequest&&pendingUpgrade())return Promise.reject(Error("BACKUP_UPGRADE_PENDING"));
    if(!current.enabled||!current.schedule.preUpgrade){
      // An explicit retry is still a request to back up after the schedule is turned off.
      if(choice?.proceed===false)return Promise.resolve({status:"backup-failed",revision:current.revision,jobId:current.job?.id});
      return Promise.resolve({status:"continue"});
    }
    const candidate=checkedCandidate(input);
    if(upgradeRequest){if(upgradeCandidateId!==candidate.candidateId)return Promise.reject(Error("BACKUP_UPGRADE_PENDING"));return upgradeRequest;}
    upgradeCandidateId=candidate.candidateId;
    upgradeRequest=(async()=>{
      const s=coordinator.status();
      if(pendingUpgrade())throw Error("BACKUP_UPGRADE_PENDING");
      if(running)throw Error("BACKUP_BUSY");
      running=true;let intent,attemptingBackup=false;
      const token={cancelled:false,internalCleanup:false,committed:false,upgrade:true};operation=token;
      try{
        const retry=choice?.candidateId===candidate.candidateId&&choice.revision===s.revision&&choice.jobId===s.job?.id;
        const bypass=retry&&choice.proceed&&!activePhases.has(s.phase)&&s.phase!=="claiming"&&!s.restoreDeferred;
        checkStop(token);await assertUpgradeAllowed(candidate,bypass);checkStop(token);
        if(bypass){
          if(s.phase==="needs-review"&&s.job.handoff?.upgrade?.candidateId===candidate.candidateId)coordinator.clearReview(s.revision);
          return {status:"continue"};
        }
        attemptingBackup=true;
        let b;
        try{assertRelaunchPossible();b=await checked();}
        catch(error){coordinator.beginAttempt?.();throw error;}
        checkStop(token);
        if(s.job&&!["waiting","local-verified","skipped","returned","upgrade-complete","upgrade-cancelled"].includes(s.phase)&&!(retry&&["needs-review","due","waiting-idle","waiting-backup-mode"].includes(s.phase)))throw Error("BACKUP_REVIEW_REQUIRED");
        const age=now()-s.lastVerified?.verifiedAt;
        if(age>=0&&age<=86400000&&receiptCurrent(s,b)){
          let verified;
          try{verified=await currentArtifact();}catch{/* Missing or changed archive needs a new copy. */}
          checkStop(token);
          if(verified?.receipt.jobId===s.lastVerified.jobId)return {status:"continue"};
        }
        coordinator.beginAttempt?.();
        // Do not displace a pending daily copy if the workspace refuses to close.
        if(s.job?.occurrence.includes(":daily:")&&(duePhases.includes(s.phase)||s.phase==="needs-review")){
          token.release=await host.prepare("manual",token);checkStop(token);
        }
        const budgetMs=await chooseBudget(s,s,token);checkStop(token);
        intent={version:1,id:randomUUID(),bindingRevision:hash(b),installationIdentity:b.installationIdentity,expiresAt:now()+30*60000,upgrade:candidate};
        // D5a: preserving the old wait ends at the durable upgrade commit.
        token.intent=intent;checkStop(token);
        const previous=coordinator.committedState();
        const prepared=coordinator.prepareUpgrade(candidate,intent,retry?s.job?.id:undefined);
        token.committed=true;token.jobId=prepared.job.id;
        checkStop(token);
        try{
          const requirement=spaceRequirement(await spaceInputs(s,b));checkStop(token);
          if(requirement.short){coordinator.recordCaptureFailure?.({stage:"precondition",code:"BACKUP_DISK_FULL"});throw Error("BACKUP_DISK_FULL");}
          token.release??=await host.prepare("manual",token);checkStop(token);
        }catch(error){
          // A refused start did not capture anything. Stop still owns its durable interruption marker.
          const manualSpaceFailure=error?.message==="BACKUP_DISK_FULL"&&s.waiting&&s.job?.occurrence.includes(":manual:");
          if(!stopped(token)&&!manualSpaceFailure){coordinator.withdrawUpgrade(intent.id,previous);token.committed=false;}
          throw error;
        }
        stopPolling();
        const exit=await armBackup(intent,budgetMs,token.release,token);if(exit?.status==="stopped")return exit;
        return {status:"deferred",message:"Backup restart prepared before installing this update."};
      }catch(error){
        if(error?.stopped)throw error;
        lastError="BACKUP_UPGRADE_DEFERRED";
        if(stopped(token))await retireAdmission(token);
        else{
          if(token.committed)try{
            if(!token.release&&["BACKUP_WORK_ACTIVE","BACKUP_WAITING_ON_YOU","BACKUP_ACTIVITY_UNAVAILABLE"].includes(error?.message))coordinator.refuseUpgrade(intent.id);
            else coordinator.failHandoff(intent.id);
          }catch{/* Preserve authoritative state. */}
          if(token.release)try{await token.release();}catch{lastError="BACKUP_RELEASE_UNCONFIRMED";}
          if(attemptingBackup)throw Object.assign(error,{backupFailed:true});
        }
        throw error;
      }finally{if(operation===token)operation=null;running=false;}
    })().finally(()=>{upgradeRequest=null;upgradeCandidateId=null;});return upgradeRequest;
  }
  async function armBackup(intent,budgetMs,release,token){
    const arm=()=>{checkStop(token);coordinator.armHandoff(intent.id);checkStop(token);return backupBudgetArgument(intent.id,budgetMs);};
    checkStop(token);token.internalCleanup=true;
    const result=host.restartForBackup ? await host.restartForBackup(arm,token) : await (async()=>{await host.cleanupIdle(token);checkStop(token);return host.relaunch("backup",arm(),token);})();
    if(result?.status==="stopped"){
      // A cancelled stop retires its admission even when the release rejects (BW-B9 Low).
      try{await (stopped(token)?release?.cancel??release:release)?.();}catch(cause){lastError="BACKUP_RELEASE_UNCONFIRMED";throw Object.assign(Error(lastError),{code:lastError,cause,stopped:true});}
      finally{if(stopped(token))await retireAdmission({...token,release:undefined});}
      return result;
    }
    checkStop(token);
    lastError=null;
    return result;
  }
  const REFERENCE_FAILURES=new Set(["BACKUP_FOLDER_MISSING","BACKUP_RECOVERY_KEY_MISSING","BACKUP_REFERENCE_CHANGED"]);
  /** Stops a job whose folder or key can't be used: needs review, the reason
   * recorded, and the desktop told so it can post the Inbox row and one
   * notification (D3). Returns the code, or null for any other error. */
  function stopForReferences(jobId,error){
    const code=error instanceof Error&&REFERENCE_FAILURES.has(error.message)?error.message:null;if(!code||!jobId)return code;
    try{coordinator.failWaiting(jobId);}catch{return code;}
    try{coordinator.recordCaptureFailure?.({stage:"references",code});}catch{/* the phase alone still says it needs review */}
    try{host.reportCaptureFailure?.({stage:"references",code});}catch{/* log only */}
    try{void Promise.resolve(host.announceFailure?.()).catch(()=>{});}catch{/* never worth a failed tick */}
    return code;
  }
  const duePhases=["due","waiting-idle","waiting-backup-mode","waiting"];
  async function retireAdmission(token){
    if(token.release)try{await (token.release.cancel??token.release)();}catch{lastError="BACKUP_RELEASE_UNCONFIRMED";}
    if(token.committed){
      if(!token.upgrade&&["needs-review","return-pending","returned","waiting"].includes(coordinator.status().phase))return;
      const diagnostic={stage:"precondition",code:"SNAPSHOT_CANCELLED"};
      try{coordinator.recordHandoffFailure({job:token.jobId,handoff:token.intent.id,...diagnostic});coordinator.recordCaptureFailure?.(diagnostic);}catch{/* Keep ownership blocked if the record cannot be saved. */}
      try{coordinator.failHandoff(token.intent.id);}catch{/* Marker prevents a later armed capture. */}
    }else if(token.manualId)try{coordinator.cancelManual(token.manualId);}catch{/* A stale or refused cancellation never grants capture authority. */}
  }
  let zeroSince,hasIdleClock=false;
  function idle(){
    if(host.hasWindow?.()===false)return true;
    const seconds=host.idleSeconds();
    if(seconds>0)hasIdleClock=true;
    if(host.hasWindow?.()&&(seconds==null||seconds===0&&!hasIdleClock))return null;
    if(host.recentInput?.())return false;
    if(seconds==null)return true;
    if(seconds!==0||hasIdleClock||(host.platform??process.platform)!=="linux")return seconds>=120;
    // Wayland without an idle provider returns zero even on an unattended desktop.
    zeroSince??=now();
    return now()-zeroSince>=120000;
  }
  async function admit(entry,expectedRevision,upgradeId,onStage=()=>{},onStep=()=>{}){
    const token={cancelled:false,internalCleanup:false,committed:false};operation=token;
    try{
      const before=coordinator.status();let s=before,b,referenceError;
      if(entry==="automatic"&&before.retry&&!canRetryHere(before))return {kind:"no-work"};
      const automatic=entry==="automatic"&&!upgradeId&&typeof host.idleSeconds==="function";
      const first=automatic&&before.enabled&&!before.lastVerified&&typeof host.setupView==="function";
      const background=automatic&&host.hasWindow?.()===false;
      const quiet=automatic?idle():true;
      if(quiet===false)return {kind:"no-work"};
      // The welcome card can stay in the thread forever. Bound the hold across restarts.
      const age=now()-before.configuredAt;
      if(first&&age>=0&&age<2*3600000){
        const view=await host.setupView();checkStop(token);
        if(view?.firstRun!==false&&view?.next!==null&&view?.conversationLive!==false)return {kind:"no-work"};
      }
      if(entry==="manual"){
        if(!host.supported()){await verifyIdentityAccess();checkStop(token);}
        if(before.revision!==expectedRevision)throw Error("BACKUP_SCHEDULE_CHANGED");
        const binding=await read();checkStop(token);
        if(!binding?.allowIdleRestart||["installationRef","destinationRef","recoveryRef"].some(key=>before.schedule[key]!==binding[key]))throw Error("BACKUP_SCHEDULE_CONSENT_REQUIRED");
        try{b=await checked();}catch(error){if(!REFERENCE_FAILURES.has(error?.message))throw error;referenceError=error;}
        checkStop(token);
        const current=coordinator.status();
        if(current.revision!==before.revision)throw Error("BACKUP_SCHEDULE_CHANGED");
        if(current.job?.id!==before.job?.id)throw Error("BACKUP_BUSY");
        if(referenceError?.message==="BACKUP_REFERENCE_CHANGED"&&before.phase!=="waiting")throw referenceError;
        if(!referenceError||before.phase!=="waiting"){
          s=coordinator.requestManual(expectedRevision,randomUUID(),{jobId:before.job?.id});
          // A manual commit transfers ownership before any asynchronous preparation.
          if(s.job?.id!==before.job?.id&&s.job?.occurrence.startsWith(s.revision+":manual:"))token.manualId=s.job.id;
        }
      }else{s=await coordinator.tick(upgradeId,first&&!background?before.revision:undefined);checkStop(token);}
      checkStop(token);
      if(!duePhases.includes(s.phase))return {kind:"no-work"};
      // Closing during the warning leaves an early job until the daily occurrence replaces it.
      if(background&&s.job.occurrence.includes(":daily:first"))return {kind:"no-work"};
      token.jobId=s.job.id;token.revision=s.revision;
      if(s.waiting?.attempts>=3&&entry!=="manual")return {kind:"still-waiting"};
      if(entry==="closed"&&s.phase==="waiting"){
        checkStop(token);const claim=coordinator.claimClosedCheck(s.job.id,s.waiting.nextAt);
        if(claim.outcome!=="durable")return {kind:"waited"};token.closedClaim=claim;
      }
      if(s.phase==="waiting"&&["busy","interrupted"].includes(s.waiting.cause)&&now()<s.waiting.nextAt&&!token.closedClaim)return {kind:"still-waiting"};
      if(!host.supported()){
        try{await verifyIdentityAccess();}
        catch(error){
          if(entry!=="automatic")throw error;
          if(!host.checking?.())try{const reason=host.unavailableReason?.();if(reason)void Promise.resolve(host.announceUnavailable?.(reason)).catch(()=>{});}catch{/* Notice only. */}
          return {kind:"no-work"};
        }
        checkStop(token);
      }
      assertRelaunchPossible();onStep("references");
      if(!b&&!referenceError)try{b=await checked();}catch(error){referenceError=error;}
      checkStop(token);
      if(referenceError){
        const code=referenceError?.message;
        if(backupWaitCause(code)==="drive"){
          coordinator.waitJob(s.job.id,{cause:"drive",code,drive:"backup"});
          if(code==="BACKUP_RECOVERY_KEY_MISSING"&&s.waiting?.code!==code)try{await host.announceFailure?.();}catch{/* Startup also reads the durable wait. */}
          lastError=null;return {kind:"waited"};
        }
        if(REFERENCE_FAILURES.has(code)){stopForReferences(s.job.id,referenceError);lastError=code;return {kind:"review"};}
        throw referenceError;
      }
      if(entry==="closed"&&b.allowClosedApp!==true)throw Error("BACKUP_CLOSED_CONSENT_REQUIRED");
      if(entry==="manual")onStage("inventory");
      const budgetMs=await (host.chooseBudget?.(s,before)??chooseBudget(s,before,token));checkStop(token);
      if(entry==="manual")onStage("measured");
      const requirement=spaceRequirement(await spaceInputs(s,b));checkStop(token);
      if(requirement.short){coordinator.waitJob(s.job.id,{cause:"space",code:"BACKUP_DISK_FULL",drive:requirement.drive});lastError=null;return {kind:"waited"};}
      if(quiet===null){
        if(!warning?.waiting){
          clearWarning();
          if(await host.firstNotice({kind:"waiting"})!==false)warning={waiting:true};
        }
        return {kind:"warned"};
      }
      if(first&&!background&&host.firstNotice){
        if(warning?.jobId!==s.job.id){
          const id=randomUUID();
          if(await host.firstNotice({kind:"warning",id})!==false){
            const timer=setTimeout(()=>void tick(),60000);
            timer.unref?.();
            warning={id,jobId:s.job.id,at:now(),timer};
          }
          return {kind:"warned"};
        }
        if(now()-warning.at<60000)return {kind:"warned"};
        clearWarning();
      }
      onStep("prepare");if(entry!=="closed"){token.release=await host.prepare(entry==="manual"?"manual":"daily",token);checkStop(token);heldBy=null;}
      if(!host.supported()){await verifyIdentityAccess();checkStop(token);}
      const current=coordinator.status();if(current.revision!==s.revision||current.job?.id!==s.job.id)throw Error("BACKUP_HANDOFF_CHANGED");
      if(automatic&&(!idle()||background&&host.hasWindow())){await retireAdmission(token);return {kind:"no-work"};}
      const intent={version:1,id:randomUUID(),bindingRevision:hash(b),installationIdentity:b.installationIdentity,expiresAt:now()+30*60000};token.intent=intent;
      checkStop(token);const prepared=coordinator.prepareHandoff(s.job.id,intent);token.committed=true;token.jobId=prepared.job.id;
      if(entry==="closed"){checkStop(token);coordinator.armHandoff(intent.id);checkStop(token);onStage("capture");await captureArmed(true,budgetMs);}
      else {stopPolling();onStep("restart");const exit=await armBackup(intent,budgetMs,token.release,token);if(exit?.status==="stopped")return {kind:"stopped",...exit};}
      checkStop(token);lastError=null;return {kind:"prepared"};
    }catch(error){if(!error?.stopped&&error?.message!=="BACKUP_WAITING")await retireAdmission(token);throw error;}
    finally{if(operation===token)operation=null;}
  }
  async function tick(upgradeId){
    if(running)return;
    running=true;
    try{
      if(!reconciled&&reconcileStartup().blocked)return;
      const before=coordinator.status();if(!before.enabled&&before.phase!=="waiting"){stopPolling();return;}
      const result=await admit("automatic",undefined,upgradeId);
      if(result.kind!=="warned")clearWarning();
      if(result.kind==="stopped")return {status:"stopped"};
    }catch(error){clearWarning();if(error?.stopped)return {status:"stopped",error:error.code};lastError=holdFor(error,"daily")?"BACKUP_WAITING_ON_YOU":error?.message??"BACKUP_HANDOFF_DEFERRED";}
    finally{running=false;}
  }
  /** Clears a backup that stopped without a confirmed result, so backups can
   * run again. Never while this window is preparing one. */
  async function clearReview(expectedRevision){
    if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw Error("INVALID_BACKUP_REQUEST");
    if(running)throw Error("BACKUP_BUSY");
    // Clearing lets the schedule run again; it doesn't make a backup. The reason
    // stays in the failure note until one succeeds. The notice comes down on
    // that success, not on this press, so a note that can't be saved keeps the
    // job in review: the note is the only record once the job is gone.
    const {phase,captureFailure}=coordinator.status();
    if(phase==="needs-review"&&captureFailure)try{coordinator.recordCaptureFailure?.(captureFailure);}catch{
      lastError="BACKUP_STATE_SAVE_FAILED";
      throw Object.assign(new Error(lastError),{code:lastError});
    }
    coordinator.clearReview(expectedRevision);lastError=null;
    return publicStatus();
  }
  /** User-requested backup through the same handoff a due daily run takes.
   * Every precondition is proven before the workspace is asked to close. */
  async function runNow(expectedRevision,refused=false){
    if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw Error("INVALID_BACKUP_REQUEST");
    // 1.0.20 (Mac): Continue used to leave no trace when the start never
    // settled. Every press now logs, and so does every refusal.
    outcome("backup run-now requested");
    try{coordinator.beginAttempt?.();if(refused)throw Error("BACKUP_UNAVAILABLE");return await runNowAdmitted(expectedRevision);}
    catch(error){
      outcome(`backup run-now refused ${JSON.stringify({code:refusalCode(error)})}`);
      throw error;
    }
  }
  async function runNowAdmitted(expectedRevision){
    if(running)throw Error("BACKUP_BUSY");assertRelaunchPossible();
    running=true;let result,step="admission";
    // The window waits on this answer. A start that never settles is said in
    // plain words after the deadline instead of a page that just sits there.
    // Only a start still before the workspace close is cancelled; one already
    // closing is left to finish or fail on its own path, and `running` stays
    // set until it does, so a second press never starts a second backup.
    let timer,started,remaining=host.runNowStartMs??BACKUP_RUN_NOW_START_MS;
    const {promise:deadline,reject}=Promise.withResolvers();
    const stalled=()=>{
      outcome(`backup run-now stalled ${JSON.stringify({step})}`);
      const token=operation;if(token&&!token.internalCleanup){token.cancelled=true;try{token.cancelQueued?.();}catch{/* the admission retires itself */}}
      lastError="BACKUP_START_STALLED";reject(Object.assign(Error(lastError),{code:lastError}));
    };
    // Inventory is proportional to the workspace. Only charge admission and restart to the start deadline.
    const resume=()=>{started=performance.now();timer=setTimeout(stalled,remaining);timer.unref?.();};
    const inventory=stage=>{
      if(stage==="inventory"){clearTimeout(timer);remaining-=performance.now()-started;}
      else resume();
    };
    resume();
    const admission=admit("manual",expectedRevision,undefined,inventory,name=>{step=name;outcome(`backup run-now step ${name}`);});
    const settled=admission.finally(()=>{running=false;});
    try{result=await Promise.race([settled,deadline]);}
    catch(error){holdFor(error,"manual");throw error;}
    finally{clearTimeout(timer);settled.catch(()=>{});}
    if(result.kind==="stopped")return {status:"stopped"};
    if(result.kind==="review")throw Error(lastError);
    if(result.kind==="waited"||result.kind==="still-waiting")start();
    return publicStatus();
  }
  // The backup-mode capture under way, so a run past its ceiling can be
  // recorded as failed while the capture itself is still stuck (abandonOffline).
  let offline=null,offlineGivenUp=false;
  let captureWork;
  function captureArmed(closed=false,closedBudgetMs,recovering=false){
    captureWork=capture(closed,closedBudgetMs,recovering);
    return captureWork;
  }
  async function capture(closed,closedBudgetMs,recovering){
    const s=coordinator.status(),intent=s.job?.handoff;let claimed=false,committed=false,captureStage="precondition";
    const run={stage:"precondition",abandoned:false,stopped:false};offline=run;
    const captureStopped=()=>run.abandoned||run.stopped||host.shutdownStarted?.();
    try{
      if(!intent||s.phase!=="handoff-armed")throw Error("BACKUP_HANDOFF_REJECTED");
      const note=line=>{try{host.reportOutcome?.(line);}catch{/* Logging never changes the backup. */}};
      const stage=name=>{run.stage=name;try{host.reportProgress?.(name);}catch{/* A progress screen never changes the backup. */}};
      note(`backup started ${JSON.stringify({job:String(s.job?.id??"").slice(0,8),closed})}`);
      const budgetMs=closed||recovering?closedBudgetMs:carriedBudget(s);
      note(`backup budget ${JSON.stringify({job:String(s.job?.id??"").slice(0,8),ms:budgetMs,stored:s.schedule.maxDurationMs})}`);
      stage("references");captureStage="references";const b=await checked();
      if(!host.supported()){
        await verifyIdentityAccess();
        if(captureStopped())throw Error("BACKUP_HANDOFF_REJECTED");
      }
      captureStage="claim";coordinator.claimHandoff(intent.id,hash(b),currentIdentity(b.installationIdentity,b.stableIdentity?.installation,host.installation()));
      claimed=true;
      const output=path.join(b.destination,s.job.id+".age");
      const readIdentity=async()=>{await checked();await verifyIdentityAccess();const key=readBackupIdentity(b.keyFile,host.installation());if(key.recipient!==b.recipient)throw Error("BACKUP_REFERENCE_CHANGED");return key.identity;};
      // Before the commit that starts the capture, which is what publishes its deadline.
      try{host.noteBudget?.({handoffId:intent.id,budgetMs});}catch{/* Health metadata never changes a backup. */}
      coordinator.beginHandoffCapture(intent.id);
      const stepLog=createBackupStepLog({job:String(s.job?.id??"").slice(0,8),log:note});
      const onProgress=progress=>{try{stepLog(progress);host.reportWorkerProgress?.(progress);}catch{/* A progress note never changes the backup. */}};
      stage("capture");captureStage="capture";
      const deadline=now()+budgetMs;
      let result,remaining=budgetMs;
      for(let attempt=1;;attempt++){
        try{
          result=await host.capture({output,recipient:b.recipient,readIdentity,maxBytes:s.schedule.maxBytes,maxDurationMs:remaining,onProgress});
          break;
        }catch(error){
          const code=captureFailureDiagnostic("capture",error).code;
          if(intent.upgrade||attempt===3||captureStopped()||!["SOURCE_CHANGED","BACKUP_REFERENCE_CHANGED"].includes(code)||deadline-now()<=250)throw error;
          await (host.pause?.(250)??new Promise(resolve=>setTimeout(resolve,250)));
          // The same claim may retry a fresh snapshot, never a new destination or recovery key.
          if(captureStopped())throw error;
          if(hash(await checked())!==hash(b))throw Error("BACKUP_REFERENCE_CHANGED");
          remaining=Math.min(remaining,deadline-now());
          if(captureStopped()||remaining<=0)throw error;
        }
      }
      stage("artifact-readback");captureStage="artifact-readback";
      // The worker reports the archive in its canonical spelling, which on
      // Windows is lower case; the file checked below is always our own path.
      if(result?.ok!==true||result.operation!=="backup-encrypted"||!samePath(result.path,output)||result.coverage?.fullInstallation!==false||result.coverage?.scope!=="application-data")throw Error("BACKUP_RECEIPT_MISMATCH");
      const {sha256,bytes}=await verifiedArtifact(output,s.schedule.maxBytes,run);
      note(`backup local written ${JSON.stringify({job:s.job.id.slice(0,8),bytes})}`);
      if(sha256!==result.sha256)throw Error("BACKUP_RECEIPT_MISMATCH");
      note(`backup local verified ${JSON.stringify({job:s.job.id.slice(0,8),bytes,how:"file re-read and its sha256 matched the encrypting worker's"})}`);
      {let line=null;try{line=skippedOutcomeLine(s.job.id.slice(0,8),result.skipped);}catch{/* Logging never changes the backup. */}if(line)note(line);}
      // Given up at the ceiling while the worker finished: the timeout stands.
      if(run.abandoned||run.stopped||(!run.quitting&&host.shutdownStarted?.()))throw Error("BACKUP_HANDOFF_REJECTED");
      captureStage="receipt-commit";coordinator.clearCaptureFailure?.();coordinator.recordSkipped?.(s.job.id,result.skipped);coordinator.completeHandoff(intent.id,{jobId:s.job.id,installationRef:b.installationRef,destinationRef:b.destinationRef,selectionHash:hash(s.schedule.selection),snapshotId:result.snapshotId,artifactRef:s.job.id,sha256,bytes,verifiedAt:now(),...(intent.upgrade?{candidateId:intent.upgrade.candidateId}:{})});
      committed=true;
      publishBackupStatus("verified");
      // Durable receipt precedes relaunch. A failed return never recaptures.
      stage("return");captureStage="return";if(closed)coordinator.completeReturn(intent.id);
      else if(!recovering&&!run.quitting){const result=await host.relaunch("normal");if(result?.status==="stopped")return result;}
      return {verified:true};
    }catch(error){
      if(committed){
        if(error?.code==="BACKUP_UPGRADE_CLEANUP_FAILED")throw error;
        throw Object.assign(new Error(error?.message??"Cleanup failed",{cause:error}),{code:"BACKUP_UPGRADE_CLEANUP_FAILED",handoffId:intent.id});
      }
      const diagnostic=captureFailureDiagnostic(captureStage,error);
      // The log alone also gets the redacted cause behind the code; the
      // durable record below uses the validated diagnostic for the window.
      let cause=null;try{cause=normalizeCaptureCause(error?.captureCause);}catch{/* Diagnostic properties are not trusted. */}
      // A run already given up at its ceiling keeps that reason: what the
      // stuck capture throws once the workspace closes is only the shutdown.
      const waitCause=backupWaitCause(diagnostic.code);
      if(waitCause&&intent&&!intent.upgrade&&!captureStopped()){
        let room,committed=false;
        try{
          if(waitCause==="space"){const b=await read();if(b)room=await measuredRoom(s,b,error?.captureStep);}
          for(let attempt=0;attempt<5;attempt++){
            if(captureStopped())break;
            try{const result=coordinator.waitHandoff(s.job.id,{cause:waitCause,code:diagnostic.code,drive:waitCause==="space"?(room?.mode==="pinned"&&Object.hasOwn(room.floors,"data")?"data":"backup"):waitCause==="drive"?"backup":null},room);committed=result.committed;break;}
            catch(failure){if(failure?.message!=="BACKUP_COORDINATOR_BUSY"||attempt===4)break;await (host.pause?.(250)??new Promise(resolve=>setTimeout(resolve,250)));}
          }
        }catch{/* An uncommitted wait follows the existing marker/review path. */}
        if(committed){
          try{host.reportCaptureFailure?.(cause?{...diagnostic,cause}:diagnostic,{job:s.job.id,handoff:intent.id});}catch{/* Logging never changes the wait. */}
          lastError=null;if(!closed)await host.relaunch("normal");throw Error("BACKUP_WAITING");
        }
      }
      if(!run.abandoned){
        if(intent&&["handoff-armed","offline-claimed","capturing"].includes(coordinator.status().phase))try{
          coordinator.recordHandoffFailure({job:s.job.id,handoff:intent.id,stage:diagnostic.stage,code:diagnostic.code});
        }catch{/* lastError still reports the failure if the marker cannot be written. */}
        try{host.reportOutcome?.(`backup local failed ${JSON.stringify({stage:diagnostic.stage,code:diagnostic.code})}`);}catch{/* Logging never changes the result. */}
        try{host.reportCaptureFailure?.(cause?{...diagnostic,cause}:diagnostic,{job:s.job?.id,handoff:intent?.id});}catch{/* Diagnostic failure never changes the handoff result. */}
        // Durable, so the reason survives the return to the workspace and the
        // Backups page can say what happened instead of only that it failed.
        try{coordinator.recordCaptureFailure?.(diagnostic);}catch{/* A note is never worth losing the authoritative state over. */}
      }
      if(intent&&coordinator.status().phase!=="return-pending"&&(claimed||(s.phase==="handoff-armed"&&coordinator.status().phase==="handoff-armed")))try{coordinator.failHandoff(intent.id);}catch{/* Preserve evidence. */}
      if(coordinator.status().phase==="needs-review")publishBackupStatus("failed");
      lastError="BACKUP_SCHEDULE_REVIEW_REQUIRED";
      // As in abandonOffline, an armed job must stay on the Backup mode page
      // when its failure could not be saved; reopening would run it again.
      if(coordinator.status().phase==="handoff-armed")throw new Error(lastError);
      // Only the SUCCESS path used to reopen the workspace, so a failed
      // backup left the person stranded on the Backup mode page with no way
      // back but a button they had no reason to trust. The durable state is
      // already written above, so reopening now changes nothing except where
      // they are standing. A closed-app run has no window to return to.
      if(!closed&&!recovering&&!run.quitting)try{await host.relaunch("normal");}catch{/* Falling back to the Backup mode page is better than no window at all. */}
      throw Error(lastError);
    }
  }
  async function resumeOffline(){
    if(running)throw Error("BACKUP_BUSY");
    // Given up before it started (a tool check that never settled): never start it after all.
    if(offlineGivenUp)throw Error("BACKUP_SCHEDULE_REVIEW_REQUIRED");
    const previous=internalStatus();
    if(previous.phase==="waiting")throw Error("BACKUP_WAITING");
    if(previous.phase==="handoff-armed"&&previous.captureFailure){
      // On the next open, show the marked failure instead of capturing again.
      // If writes have recovered, also let Return to workspace leave this job.
      try{coordinator.recordCaptureFailure?.(previous.captureFailure);}catch{/* The marker still carries the reason. */}
      try{coordinator.failHandoff(previous.job.handoff.id);}catch{/* Keep the armed job on the Backup mode page. */}
      lastError="BACKUP_SCHEDULE_REVIEW_REQUIRED";throw new Error(lastError);
    }
    running=true;
    try{return await captureArmed();}finally{running=false;}
  }
  /** Return cannot relaunch into an armed handoff. Retire it before cleanup. */
  function prepareWorkspaceReturn(){
    try{
      const s=internalStatus();
      if(s.phase!=="handoff-armed")return;
      if(s.captureFailure)try{coordinator.recordCaptureFailure?.(s.captureFailure);}catch{/* The marker retains the reason. */}
      coordinator.failHandoff(s.job.handoff.id);
    }catch{
      lastError="BACKUP_STATE_SAVE_FAILED";
      throw Object.assign(new Error(lastError),{code:lastError});
    }
  }
  /** 1.0.7 RC6: the backup-mode run passed its ceiling (backup-offline-return.mjs).
   * Record it as a failed backup that took too long, so the reopened workspace
   * says so and the next start does not arm the same backup again. A receipt
   * already written (return-pending) is a finished backup and is left alone.
   * Throws when the job could not be marked for review. */
  function abandonOffline(){
    const s=coordinator.status(),intent=s.job?.handoff;
    if(!intent||["return-pending","returned","needs-review"].includes(s.phase))return false;
    const stage=offline?.stage??"precondition";offlineGivenUp=true;if(offline)offline.abandoned=true;
    try{coordinator.recordHandoffFailure({job:s.job.id,handoff:intent.id,stage,code:"RECOVERY_WORKER_TIMEOUT"});}catch{/* The page still reports lastError. */}
    try{host.reportOutcome?.(`backup local failed ${JSON.stringify({stage,code:"RECOVERY_WORKER_TIMEOUT",ceiling:true})}`);}catch{/* Logging never changes the result. */}
    try{coordinator.recordCaptureFailure?.({stage,code:"RECOVERY_WORKER_TIMEOUT"});}catch{/* The phase below still stops a re-run. */}
    // Thrown when the job could not be set aside: reopening would arm the
    // same backup again, so the caller shows the Backup mode page instead.
    lastError="BACKUP_SCHEDULE_REVIEW_REQUIRED";
    coordinator.failHandoff(intent.id);
    // failHandoff commits the job error capture-unconfirmed, which the health status maps to capture-failed.
    publishBackupStatus("failed","capture-failed");
    return true;
  }
  const closedResult=(status,reason)=>{
    try{return coordinator.recordClosedResult({status,...(reason?{reason}:{})});}
    catch{return {status:"unavailable",reason:"state-unavailable"};}
  };
  async function runClosedDue(){
    if(running)return closedResult("busy");running=true;let stage="state";
    try{
      const initial=coordinator.closedEligibility();
      if(["disabled","not-due"].includes(initial.status))return closedResult(initial.status);
      stage="owner";host.traceClosed?.(stage);if(typeof host.assertClosedStartup!=="function")throw Error("BACKUP_CLOSED_OWNER_UNAVAILABLE");await host.assertClosedStartup();
      stage="state";if(reconcileStartup().blocked)return {status:"unavailable",reason:"state-unavailable"};
      const eligibility=coordinator.closedEligibility();if(eligibility.status!=="due")return closedResult(eligibility.status,eligibility.status==="needs-review"?"pending-work":undefined);
      stage="capability";host.traceClosed?.(stage);await assertClosedAllowed();stage="references";host.traceClosed?.(stage);
      const result=await admit("closed",undefined,undefined,value=>{stage=value;});
      return closedResult(result.kind==="prepared"?"verified":result.kind==="review"?"needs-review":"not-due",result.kind==="review"?"references-unavailable":undefined);
    }catch(error){
      if(error?.message==="BACKUP_WAITING")return closedResult("not-due");
      if(error?.message?.includes("STATE_UNAVAILABLE"))return {status:"unavailable",reason:"state-unavailable"};
      return closedResult(stage==="owner"&&error?.code==="BACKUP_CLOSED_BUSY"?"busy":error?.message==="BACKUP_SCHEDULE_REVIEW_REQUIRED"?"needs-review":"unavailable",stage==="owner"?"owner-unavailable":stage==="capability"?"capability-unavailable":stage==="capture"?"capture-unconfirmed":"references-unavailable");
    }finally{running=false;}
  }
  async function currentArtifact(forUpload=false){
      const receipt=coordinator.status().lastVerified;if(!receipt)return null;
      const binding=await read();
      if(!binding||binding.installationIdentity!==currentIdentity(binding.installationIdentity,binding.stableIdentity?.installation,host.installation())||receipt.installationRef!==binding.installationRef||receipt.destinationRef!==binding.destinationRef||!/^[a-f0-9]{64}$/.test(receipt.jobId)||receipt.artifactRef!==receipt.jobId||currentIdentity(binding.destinationIdentity,binding.stableIdentity?.destination,binding.destination)!==binding.destinationIdentity||realpathSync(binding.destination)!==binding.destination)throw Error("BACKUP_REFERENCE_CHANGED");
      const archivePath=path.join(binding.destination,receipt.jobId+".age");
      // Upload checks the digest while copying into private staging, after connecting.
      if(forUpload)return{archivePath,receipt};
      const actual=await verifiedArtifact(archivePath,receipt.bytes);
      if(actual.sha256!==receipt.sha256||actual.bytes!==receipt.bytes)throw Error("BACKUP_RECEIPT_MISMATCH");
      return{archivePath,receipt};
  }
  return {
    /** The whole-run ceiling for the armed backup-mode run. */
    offlineCeilingMs(){try{return offlineCeilingFor(carriedBudget(coordinator.status()));}catch{return offlineCeilingFor();}},
    deferFirst(id){if(warning?.id===id)clearWarning();},
    async changeClosed(revision,enabled){
      if(running)throw Error("BACKUP_BUSY");
      running=true;try{
        const s=coordinator.status();
        if(s.revision!==revision||!s.enabled||s.restoreDeferred||s.schedule.closedApp!==(enabled?undefined:true)||
          (enabled?!["idle","returned","local-verified","skipped","upgrade-complete","upgrade-cancelled"].includes(s.phase):activePhases.has(s.phase)||s.phase==="claiming"))throw Error("BACKUP_SCHEDULE_CHANGED");
        if(enabled)await assertClosedAllowed();
        const b=enabled?await checked():await read();
        if(!b||!b.allowIdleRestart||["installationRef","destinationRef","recoveryRef"].some(key=>s.schedule[key]!==b[key]))throw Error("BACKUP_SCHEDULE_CONSENT_REQUIRED");
        await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify({...b,allowClosedApp:enabled}));
        try{
          if(enabled)coordinator.configure(revision,{...s.schedule,closedApp:true});
          else coordinator.revokeClosed(revision);
        }
        catch(error){await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify(b));throw error;}
      }finally{running=false;}
    },
    captureSettled:()=>offline?.quitting?captureWork?.catch(()=>{}):undefined,
    status:publicStatus,internalStatus,reconcileStartup,noteStop,publishCommitted:()=>host.publishCommitted?.(),isPreparing:()=>running,start,stopPolling,tick,runNow,clearReview,resumeOffline,prepareWorkspaceReturn,abandonOffline,runClosedDue,requestUpgrade,pendingUpgrade,verifyUpgrade,
    interruptIncomplete:()=>coordinator.interruptIncomplete(),
    /** Folder the saved references back up into, for recovery-key placement checks. */
    async selectedDestination(){const b=await read();return b?b.destination:null;},
    /** The recovery key file the saved references read, or null. */
    async boundKeyFile(){const b=await read();return b?b.keyFile:null;},
    async keyForCopy(){
      const b=await read(),s=internalStatus();
      if(!b||!b.recipient||(s.lastVerified&&!receiptCurrent(s,b)))throw Error("BACKUP_BINDINGS_UNAVAILABLE");
      return {file:b.keyFile,recipient:b.recipient,destination:b.destination};
    },
    /** Points the saved references at a verified copy of the SAME recovery key
     * (a 0.1.60 key moved off a folder that syncs to the cloud). Nothing else
     * in them changes; a file that holds another key is refused. */
    async rebindKeyFile(file){
      if(running||activePhases.has(coordinator.status().phase))throw Error("BACKUP_BUSY");
      running=true;try{
        const b=await read();if(!b)throw Error("BACKUP_BINDINGS_UNAVAILABLE");
        if(typeof file!=="string"||!path.isAbsolute(file))throw Error("BACKUP_REFERENCE_CHANGED");
        const key=readBackupIdentity(file,realpathSync.native(host.installation()));
        if(!key.recipient||key.recipient!==b.recipient)throw Error("BACKUP_REFERENCE_CHANGED");
        const resolved=realpathSync(file);
        await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify({...b,keyFile:resolved,keyFingerprint:hash(fingerprint(resolved))}));
      }finally{running=false;}
    },
    /** The backup folder's own name (never its path), for the Inbox sentence. */
    async destinationLabel(){const b=await read();return b?path.basename(b.destination):null;},
    /** 1.0.9 Sentinel (S01): is the latest verification's folder and key the
     * one backups use NOW? The same references and file checks as a backup
     * run. true or false when it can be checked (a missing or replaced folder
     * or key is false); null only when it cannot be: the saved choice is
     * unreadable or a file check fails for another reason. Never throws. */
    async bindingCurrent(){
      let b;try{b=await read();}catch{return null;}
      if(!b)return false;
      let s;try{s=coordinator.status();}catch{return null;}
      if(!receiptCurrent(s,b))return false;
      const state=bindingState(b);return state==="unknown"?null:state==="current";
    },
    async latestVerifiedArtifact({forUpload=false}={}){
      if(running||activePhases.has(coordinator.status().phase))throw Error("BACKUP_BUSY");
      return currentArtifact(forUpload);
    },
    /** The person's request to end the first run's backup step. "verified"
     * is honoured only when the current receipt matches the folder and key in
     * use AND its archive re-reads to the same hash; it refreshes an earlier
     * check made for another folder or key. "off" turns the schedule off and
     * is recorded in the coordinator too (its revision moves), so losing the
     * first-run record never makes this folder look new. A step already
     * verified now stays verified. An unreadable record is replaced: the
     * person's explicit choice is the way out of it. */
    async finishFirstRun(choice){
      if(choice!=="verified"&&choice!=="off")throw Error("INVALID_BACKUP_REQUEST");
      if(running||activePhases.has(coordinator.status().phase))throw Error("BACKUP_BUSY");
      running=true;try{
        const record=firstRunRecord(),state=await firstRunState();
        if(choice==="verified"){
          const s=coordinator.status(),b=await read();
          if(!s.enabled||!receiptCurrent(s,b))throw Error("BACKUP_FIRST_RUN_UNVERIFIED");
          const artifact=await currentArtifact();if(!artifact)throw Error("BACKUP_FIRST_RUN_UNVERIFIED");
          const r=artifact.receipt;
          if(state.completed!=="off"){
            const same=record?.state==="verified"&&record.jobId===r.jobId&&record.sha256===r.sha256&&record.installationRef===b.installationRef&&record.destinationRef===b.destinationRef&&record.recoveryRef===b.recoveryRef;
            if(!same)coordinator.recordFirstRun({state:"verified",jobId:r.jobId,sha256:r.sha256,installationRef:b.installationRef,destinationRef:b.destinationRef,recoveryRef:b.recoveryRef},{replace:true});
          }
        }else if(state.completed!=="verified"){
          const s=coordinator.status();
          if(s.enabled||s.revision===0){coordinator.configure(s.revision,{...s.schedule,enabled:false});stopPolling();}
          if(record?.state!=="off")coordinator.recordFirstRun({state:"off"},{replace:true});
        }
      }finally{running=false;}
      await firstRunChanged();
      return publicStatus();
    },
    peekInstallerOffer:()=>coordinator.peekInstallerOffer(),
    acknowledgeInstallerOffer:offer=>coordinator.acknowledgeInstallerOffer(offer),
    spendLandedHop(kind,actionId,expected){const p=pendingUpgrade();if(!p)throw Error("BACKUP_HANDOFF_CHANGED");return coordinator.spendLandedHop(expected?.handoffId??p.handoffId,expected?.candidateId??p.candidate.candidateId,kind,actionId);},
    settleRequestedInstall({runningVersion,observe,decide,argv=[]}){
      let p=pendingUpgrade();
      if(!p||p.phase!=="install-requested")return {kind:"none"};
      if(p.offerInvalid||p.hopsInvalid)return {kind:"review",reason:"metadata-invalid"};
      if(p.candidate.version===runningVersion)return {kind:"review",reason:"completion-required"};
      const legacyHop=!p.hop;
      coordinator.ensureRequestedInstallMetadata(p.handoffId,p.candidate.candidateId);
      if(legacyHop)return {kind:"review",reason:"legacy-hop"};
      p=pendingUpgrade();
      const facts=observe();
      const verdict=decide({facts,runningVersion,candidate:p.candidate,hop:p.hop,argv});
      if(verdict.kind==="cancel")coordinator.abandonUpgradeInstall(p.handoffId,runningVersion,p.candidate.candidateId);
      return {...verdict,handoffId:p.handoffId,candidateId:p.candidate.candidateId,version:p.candidate.version};
    },
    // Recovery already owns the offline workspace. A retry gets a fresh job and archive.
    async retryUpgradeOffline(failed){
      if(running)throw Error("BACKUP_BUSY");
      running=true;
      try{
        const candidate=checkedCandidate(failed.job.handoff.upgrade);
        await assertUpgradeAllowed(candidate);
        const b=await checked();
        const requirement=spaceRequirement(await spaceInputs(coordinator.status(),b));
        const measured=coordinator.status(),budgetMs=await chooseBudget(measured,measured);
        const s=coordinator.status();
        if(s.phase!=="needs-review"||s.job.id!==failed.job.id||s.revision!==failed.revision||s.restoreDeferred||host.shutdownStarted?.())throw Error("BACKUP_HANDOFF_CHANGED");
        const intent={version:1,id:randomUUID(),bindingRevision:hash(b),installationIdentity:b.installationIdentity,expiresAt:now()+30*60000,upgrade:candidate};
        if(requirement.short)throw Error("BACKUP_DISK_FULL");
        coordinator.prepareUpgrade(candidate,intent,s.job.id);
        coordinator.armHandoff(intent.id);
        await captureArmed(false,budgetMs,true);
      }finally{running=false;}
    },
    dismissFailedUpgrade(failed){
      const s=coordinator.status();
      if(running||s.phase!=="needs-review"||s.job.id!==failed.job.id||!s.job.handoff?.upgrade||s.restoreDeferred)throw Error("BACKUP_HANDOFF_CHANGED");
      coordinator.clearReview(failed.revision);
    },
    async markUpgradeInstallRequested(candidate){const v=await verifyUpgrade(candidate);coordinator.requestUpgradeInstall(v.handoffId,v.candidate,v.bindingRevision,v.installationIdentity);return {status:"continue"};},
    abandonRequestedInstall(version,p){coordinator.abandonUpgradeInstall(p.handoffId,version,p.candidate.candidateId);},
    async completeUpgrade(currentVersion){
      const v=await verifyUpgrade(pendingUpgrade()?.candidate,true);
      coordinator.completeUpgrade(v.handoffId,currentVersion,v.candidate,v.bindingRevision,v.installationIdentity);
    },
    returnUpgradeToWorkspace(){const p=pendingUpgrade();if(!p)throw Error("BACKUP_UPGRADE_REJECTED");coordinator.cancelUpgrade(p.handoffId);},
    completeReturn(){const s=coordinator.status();if(s.phase==="return-pending"&&s.job?.handoff)coordinator.completeReturn(s.job.handoff.id);},
    /** One act of setup. Before this, turning on backups cost four native
     * dialogs — create the key, choose the folder, choose the key file the app
     * had just written, confirm — and the person then had to find a separate
     * switch. The app already knew everything after the folder was chosen, so
     * it now creates the key itself and asks once.
     *
     * Every check selectReferences makes is made here, in the same order:
     * the destination is refused inside the installation on natively resolved
     * paths, verifyIdentityAccess() runs before anything is bound, the key's
     * recipient header is required, and the binding is still written with
     * allowIdleRestart false so configure() alone can turn the schedule on.
     * `existingKey` keeps the old key picker for people who already have an
     * age key; it is not on the ordinary road. */
    async setUpBackups(options){
      if(running||coordinator.status().enabled||activePhases.has(coordinator.status().phase))throw Error("BACKUP_BUSY");
      // Every backup restarts Murage. Where that cannot work, refuse before a
      // folder is chosen or a key is written, not after daily backups are on.
      assertRelaunchPossible();
      const existingKey=options?.existingKey===true;
      // First run uses the app's default backup folder: no folder picker and
      // no confirmation dialog, because nobody has been asked anything yet and
      // the first screen already explains backups and keeps the recovery key
      // warning. Anything after this point is the same checked path.
      const firstRun=options?.firstRun===true&&!existingKey;
      if(firstRun&&typeof host.defaultDestination!=="function")throw Error("BACKUP_UNAVAILABLE");
      if(!existingKey&&typeof host.createRecoveryKey!=="function")throw Error("BACKUP_UNAVAILABLE");
      let setUpNote=null;
      running=true;try{
      if(!host.supported())await verifyIdentityAccess();
      // The flag alone never skips the confirmation: only a data folder that
      // has never had backups may (Settings L5). Anything else is refused
      // before a folder is made or a key is written.
      if(firstRun&&!(await firstRunState()).eligible)throw Error("BACKUP_FIRST_RUN_DONE");
      const destination=firstRun?await host.defaultDestination():await host.chooseDestination();if(!destination)return {cancelled:true};
      if(firstRun)mkdirSync(destination,{recursive:true,mode:0o700});
      const installation=realpathSync.native(host.installation()),target=realpathSync.native(destination);
      if(pathWithin(installation,target)||!lstatSync(target).isDirectory())throw Error("BACKUP_DESTINATION_INVALID");
      // A folder the backup can't use is refused now, before any key is made
      // or Murage restarts for a first backup that would fail (audit W-A2).
      {const refusal=host.backupFolderRefusal?.(target);if(refusal)throw Error(refusal);}
      await verifyIdentityAccess();
      if(!samePath(installation,realpathSync.native(host.installation())))throw Error("BACKUP_REFERENCE_CHANGED");
      const bound=realpathSync(host.installation());
      let keyFile,created=null;
      if(existingKey){keyFile=await host.chooseKey();if(!keyFile)return {cancelled:true};}
      else{
        // The key is written by the host, outside the installation and outside
        // the backup folder; createRecoveryKeyIn enforces both.
        created=await host.createRecoveryKey(target);
        if(typeof created?.file!=="string")throw Error("BACKUP_RECOVERY_KEY_UNVERIFIED");
        keyFile=created.file;
      }
      // A key made for this setup opens nothing until the binding below is
      // written. If the setup stops first, take it back (host.discardRecoveryKey
      // removes only that exact, unchanged file) so a retry does not leave
      // murage-recovery-key.txt, -2, -3 beside each other; if it cannot be
      // removed, say where it was left.
      const takeBack=()=>{if(!created)return null;let gone=false;try{gone=host.discardRecoveryKey?.(created.file)===true;}catch{gone=false;}return gone?null:{label:path.basename(created.file),publicKey:created.publicKey,folder:path.basename(path.dirname(created.file))};};
      let settled=false;
      try{
      const key=readBackupIdentity(keyFile,installation,target);if(!key.recipient)throw Error("BACKUP_IDENTITY_HEADER_REQUIRED");
      // The one confirmation. It names the folder, the key and where the key
      // was put, and it is where the person consents to Murage closing and
      // reopening its own window for a backup.
      const resolvedKey=realpathSync(keyFile);
      const keyNote=created?{label:path.basename(resolvedKey),publicKey:created.publicKey,folder:path.basename(path.dirname(resolvedKey))}:null;
      if(!firstRun&&!await host.confirmReferences({destination:path.basename(target),recoveryKey:path.basename(resolvedKey),recoveryKeyFolder:path.dirname(resolvedKey),createdKey:Boolean(created)})){const left=takeBack();settled=true;return {cancelled:true,...(left?{created:left}:{})};}
      const b={version:1,installationIdentity:installationIdentity(bound),installationRef:"installation-"+hash(bound).slice(0,24),destinationRef:randomUUID(),recoveryRef:randomUUID(),destination:target,destinationIdentity:installationIdentity(target),keyFile:resolvedKey,keyFingerprint:hash(fingerprint(keyFile)),stableIdentity:stableIdentity(bound,target,resolvedKey),recipient:key.recipient,allowIdleRestart:false,allowClosedApp:false};
      const fresh=coordinator.status().revision===0&&!await read();
      await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify(b));
      newBinding=fresh?b.recoveryRef:undefined;
      settled=true;
      if(existingKey)host.rememberKeyFile?.(b.keyFile);
      setUpNote=keyNote;
      }finally{if(!settled)takeBack();}
      }finally{running=false;}
      // Read only after the setup's own "preparing" flag is released: status
      // read inside it said pending:true, and the page refuses to switch on a
      // schedule that is pending, so "Back up every day" left daily backups off.
      const status=await publicStatus();
      return setUpNote?{...status,created:setUpNote}:status;
    },
    async selectReferences(){
      if(running||coordinator.status().enabled||activePhases.has(coordinator.status().phase))throw Error("BACKUP_BUSY");
      assertRelaunchPossible();
      running=true;try{
      if(!host.supported())await verifyIdentityAccess();
      const destination=await host.chooseDestination();if(!destination)return {cancelled:true};
      const keyFile=await host.chooseKey();if(!keyFile)return {cancelled:true};
      // A destination inside the installation makes the backup consume itself.
      // Resolve natively so a differently cased or 8.3-aliased pick cannot
      // read as outside; the plain realpath keeps the spelling it was given.
      const installation=realpathSync.native(host.installation()),target=realpathSync.native(destination);
      if(pathWithin(installation,target)||!lstatSync(target).isDirectory())throw Error("BACKUP_DESTINATION_INVALID");
      {const refusal=host.backupFolderRefusal?.(target);if(refusal)throw Error(refusal);}
      await verifyIdentityAccess();
      // Recheck with the resolver that produced `installation`: the plain one
      // keeps Windows' lowercased spelling and never matches the native one.
      if(!samePath(installation,realpathSync.native(host.installation())))throw Error("BACKUP_REFERENCE_CHANGED");
      // Bind the installation in the spelling every later check recomputes
      // (installationIdentity(host.installation())) and earlier releases
      // stored, so their bindings and remote reference stay valid.
      const bound=realpathSync(host.installation());
      const key=readBackupIdentity(keyFile,installation,target);if(!key.recipient)throw Error("BACKUP_IDENTITY_HEADER_REQUIRED");
      if(!await host.confirmReferences())return {cancelled:true};
      const b={version:1,installationIdentity:installationIdentity(bound),installationRef:"installation-"+hash(bound).slice(0,24),destinationRef:randomUUID(),recoveryRef:randomUUID(),destination:target,destinationIdentity:installationIdentity(target),keyFile:realpathSync(keyFile),keyFingerprint:hash(fingerprint(keyFile)),stableIdentity:stableIdentity(bound,target,realpathSync(keyFile)),recipient:key.recipient,allowIdleRestart:false,allowClosedApp:false};
      const fresh=coordinator.status().revision===0&&!await read();
      await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify(b));
      host.rememberKeyFile?.(b.keyFile);
      newBinding=fresh?b.recoveryRef:undefined;
      }finally{running=false;}
      // As in setUpBackups: a status read while still preparing reports pending:true.
      return publicStatus();
    },
    /** HB: the committed schedule changes after this revision, newest last. Read from the coordinator's own state, so a change whose reply was lost is still listed. */
    changeLog(afterRevision){if(!Number.isSafeInteger(afterRevision)||afterRevision<0)throw Error("INVALID_BACKUP_REQUEST");return coordinator.changeReceipts().filter(r=>r.revision>afterRevision);},
    async configure(expectedRevision,input,changeId){
      // A change the coordinator already committed is answered from its receipt before anything else runs: no consent record is rewritten and no first-run
      // row recorded from a retried (possibly stale) input.
      if(changeId!==undefined&&coordinator.changeReceipts().some(r=>r.changeId===changeId)){coordinator.configure(expectedRevision,input&&typeof input==="object"&&!Array.isArray(input)?(({allowIdleRestart,allowClosedApp,...rest})=>rest)(input):input,changeId);return publicStatus();}
      if(running)throw Error("BACKUP_BUSY");if(!input||typeof input!=="object"||Array.isArray(input))throw Error("INVALID_BACKUP_SCHEDULE");
      running=true;try{
      const {allowIdleRestart,allowClosedApp,...schedule}=input;
      // Turning daily backups on where no backup can run would read as
      // protection that never happens. Turning them off is always allowed.
      if(schedule.enabled)assertRelaunchPossible();
      if(schedule.enabled&&schedule.preUpgrade)await assertUpgradeAllowed();
      if(schedule.enabled&&schedule.closedApp===true){await assertClosedAllowed();if(allowClosedApp!==true)throw Error("BACKUP_CLOSED_CONSENT_REQUIRED");}
      if(schedule.enabled){const b=await read();if(!b||allowIdleRestart!==true||schedule.installationRef!==b.installationRef||schedule.destinationRef!==b.destinationRef||schedule.recoveryRef!==b.recoveryRef)throw Error("BACKUP_SCHEDULE_CONSENT_REQUIRED");await host.writeProtected(BACKUP_SCHEDULE_BINDINGS_KEY,JSON.stringify({...b,allowIdleRestart:true,allowClosedApp:schedule.closedApp===true}));}
      const wasEnabled=coordinator.status().enabled;
      coordinator.configure(expectedRevision,schedule,changeId);
      // Turning daily backups off is the person's own choice: it also ends a
      // first run that has no recorded ending yet, as "backups off".
      if(wasEnabled&&!schedule.enabled&&!firstRunRecord()){try{coordinator.recordFirstRun?.({state:"off"});}catch{/* the harness re-derives from the schedule */}}
      void firstRunChanged();
      }finally{running=false;}
      if(input.enabled&&expectedRevision===0&&newBinding&&input.recoveryRef===newBinding&&input.closedApp===undefined&&changeId===undefined)
        try{await host.applyClosedDefault?.();}catch{/* The daily schedule works independently of the OS job. */}
      // Changing settings is activity. Wait for the next idle check.
      start(false);return publicStatus();
    },
  };
}
