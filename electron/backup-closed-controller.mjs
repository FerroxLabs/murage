import {lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from "node:fs";
import path from "node:path";
import {assertClosedProfileBinding,closedDigest,closedProfileAppFileShared,closedProfileFolderShared,closedProfileId,closedTriggerDigest,readClosedPrivateFile} from "./backup-closed-profile.mjs";
import {disableClosedBackupJob,installClosedBackupJob,readClosedBackupStage,readLegacyClosedBackupStage,removeClosedBackupStage,stageClosedBackupJob} from "./backup-closed-jobs.mjs";
import {recordedPreviousDataRoots} from "./data-root-history.mjs";
import {rebaseStoredPath} from "../shared/stored-root-path.mjs";
import {sentinelWindowsHideFiles} from "./sentinel-windows-hide-stage.mjs";

const refuse=()=>{throw Error("BACKUP_CLOSED_REVIEW_REQUIRED");};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const missing=file=>{try{lstatSync(file);return false;}catch(error){return error.code==="ENOENT";}};
const wontRunError=error=>error?.code==="CLOSED_NATIVE_JOB_WONT_RUN";
export function closedControlDirectory(installation){return path.join(path.dirname(installation),".murage-backup-control",closedDigest(installation));}
function privateDirectory(directory,uid){
  const s=lstatSync(directory);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==uid||(s.mode&0o077)||realpathSync.native(directory)!==directory)refuse();
}
function ensurePrivateDirectory(directory,uid){
  try{privateDirectory(directory,uid);}catch(error){if(error.code!=="ENOENT")throw error;mkdirSync(directory,{mode:0o700});privateDirectory(directory,uid);}
}
export async function assertClosedRegistration(descriptor,descriptorPath,provider){
  assertClosedProfileBinding(descriptor);
  const stage=readClosedBackupStage(path.dirname(descriptorPath));
  if(stage.descriptorPath!==descriptorPath||!same(stage.descriptor,descriptor))refuse();
  const registration=await provider.read(stage);
  if(!registration?.registered||registration.jobId!==stage.jobId||!same(registration.owner,stage.owner)||!same(registration.files,stage.files))refuse();
  return stage;
}

/** Main chooses all paths and callbacks. The renderer gets only safe state. */
export function createClosedBackupController({profile,triggerSource,backupSupported,provider,backup,confirmInstall,volumeProblem=()=>null}){
  // wontRun: the last registration's proving run failed (the job was taken
  // down again). rebuildFailed: the job named another app file ("app-moved")
  // or was written by an older Murage ("job-outdated") and could not be
  // rebuilt for this one. Both are said on the Backups page until fixed.
  let running=false,lastState=null,wontRun=false,rebuildFailed=null;
  const location=()=>closedControlDirectory(profile().installation);
  const pointer=()=>path.join(location(),"closed-job-pointer.json");
  /** The staged job for this profile, or null.
   *
   * `forRemoval`: the job may name another app file than the one running now.
   * That happens when a person downloads a new AppImage by hand (its file name
   * carries the version) and opens it: the job still names the old file. Such
   * a stage is returned marked `moved`, and without checking the old file,
   * which may be gone: taking a job down or moving it needs only the stage's
   * own integrity, never the app file it used to run. */
  function readStage({forRemoval=false}={}){
    const p=profile(),previous=recordedPreviousDataRoots(p.installation,p.platform);
    const controls=[location(),...(forRemoval?previous.map(closedControlDirectory):[])];
    let value,control;
    // Only bounded, constructor-built private control folders are inspected. No prior data folder is opened.
    for(const candidate of [...new Set(controls)]){
      try{value=JSON.parse(readClosedPrivateFile(path.join(candidate,"closed-job-pointer.json")));control=candidate;break;}
      catch(error){if(error.code!=="ENOENT")throw error;}
    }
    if(!control)return null;
    if(!value||Object.keys(value).sort().join()!=="directory,version"||value.version!==1||typeof value.directory!=="string"||!/^closed-[a-f0-9]{64}$/.test(value.directory))refuse();
    let stage;
    // A pointer whose stage was taken down (a move that could not finish) is
    // nothing staged: the person can set the job up again.
    try{stage=readClosedBackupStage(path.join(control,value.directory));}catch(error){
      if(missing(path.join(control,value.directory)))return null;
      // Written by an older Murage with a different job definition: it can
      // only be taken down (and rebuilt), so only removal may read it.
      if(!forRemoval)throw error;stage=readLegacyClosedBackupStage(path.join(control,value.directory));
    }
    if(value.directory!==`closed-${closedProfileId(stage.descriptor)}`||control!==closedControlDirectory(stage.descriptor.installation))refuse();
    const context={dataDir:p.installation,previous,platform:p.platform};
    const installed=rebaseStoredPath(stage.descriptor.installation,root=>[root],context);
    const rootMoved='path' in installed&&installed.path===p.installation;
    let moved=control!==location();
    for(const key of Object.keys(p))if(!same(stage.descriptor[key],p[key])){
      if(forRemoval&&key==="executable"){moved=true;continue;}
      if(forRemoval&&rootMoved&&["installation","requestedRoot"].includes(key)){
        const next=rebaseStoredPath(stage.descriptor[key],root=>[root],context);
        if('path' in next&&next.path===p[key]){moved=true;continue;}
      }
      // The same folder plugged in again (a removable drive on Linux) or
      // moved with the root answers a new device number or inode. Murage is
      // open on that folder now, so the job is rebuilt for it, never run.
      if(forRemoval&&key==="installationIdentity"){moved=true;continue;}
      refuse();
    }
    if(moved)return{...stage,moved:true};
    if(!forRemoval)assertClosedProfileBinding(stage.descriptor);return stage;
  }
  const supported=()=>Boolean(backupSupported()&&provider.supported);
  async function status(){
    const schedule=backup()?.internalStatus();
    const common={supported:supported(),closedApp:schedule?.enabled===true&&schedule?.schedule.closedApp===true,lastClosedResult:schedule?.lastClosedResult};
    if(!common.supported)return{...common,state:"unavailable"};
    if(closedProfileFolderShared(profile()))return{...common,state:"unavailable",blocked:"data-folder-shared"};
    // The app file itself (an AppImage made executable under umask 002): the
    // page names it and says the one command that fixes it.
    const appFile=closedProfileAppFileShared(profile());if(appFile)return{...common,state:"unavailable",blocked:"app-file-shared",appFile};
    // A background job cannot read files on another volume (backup-closed-volume.mjs).
    const volume=volumeProblem();if(volume)return{...common,state:"unavailable",blocked:`volume-${volume}`};
    try{
      const stage=readStage({forRemoval:true});
      if(!stage)return{...common,state:"unconfigured",...(rebuildFailed?{blocked:rebuildFailed}:wontRun?{blocked:"job-wont-run"}:{})};
      // Still naming the app file Murage ran from before, or written by an
      // older Murage, and not rebuilt yet: ticking the box again takes the
      // old job down and sets this one up.
      if(stage.moved)return{...common,state:"unconfigured",blocked:"app-moved"};
      if(stage.legacy)return{...common,state:"unconfigured",blocked:"job-outdated"};
      assertClosedProfileBinding(stage.descriptor);
      const current=await provider.read(stage);
      if(current&&(!same(current.files,stage.files)||current.jobId!==stage.jobId||!same(current.owner,stage.owner)))refuse();
      // Registered but its command did not run last time: not "installed".
      // Reported as prepared, so ticking the box again re-registers and
      // proves it (installClosedBackupJob takes a failing job down first).
      if(current?.registered&&current.failing)return{...common,state:"staged",blocked:"job-wont-run"};
      const state=lastState==="disabled-removal-pending"?lastState:current?.registered?"installed":lastState==="disabled"?"disabled":"staged";
      return{...common,state,...(state!=="installed"&&wontRun?{blocked:"job-wont-run"}:{})};
    }catch{return{...common,state:"unavailable"};}
  }
  async function exclusive(fn){if(running)throw Error("BACKUP_BUSY");running=true;try{return await fn();}finally{running=false;}}
  /** The bundled trigger as it is staged. Its first line imports a file beside
   * it in the package; copied alone it could not start, so that file goes with
   * it and the digest is of the bytes that really run. */
  function bundledTrigger(){
    const digest=closedTriggerDigest(triggerSource),bytes=readFileSync(triggerSource);if(closedDigest(bytes)!==digest)refuse();
    const {entry,files}=sentinelWindowsHideFiles(triggerSource,bytes,"./shared/win-hide-child-process.mjs");
    return{entry,files,digest:closedDigest(entry)};
  }
  const holds=(file,bytes)=>{try{return readFileSync(file).equals(bytes);}catch{return false;}};
  /** A superseded trigger and the files staged with it are this app's litter. */
  function dropTrigger(entry){
    try{
      rmSync(entry,{force:true});const directory=path.dirname(entry);
      for(const name of readdirSync(directory))if(/^win-hide-[a-f0-9]{64}\.[cm]js$/.test(name))rmSync(path.join(directory,name),{force:true});
    }catch{/* A trigger left behind never blocks the new job. */}
  }
  /** Write the bundled trigger into the private control folder and stage the
   * job definition that runs it. Shared by staging and by re-staging after an
   * upgrade, so both write exactly the same thing. */
  function stageCurrent(){
    if(!supported())refuse();if(volumeProblem())throw Error("BACKUP_CLOSED_VOLUME_UNREADABLE");const p=profile(),uid=p.owner.uid,control=location();
    ensurePrivateDirectory(path.dirname(control),uid);ensurePrivateDirectory(control,uid);
    const {entry,files,digest}=bundledTrigger(),triggerEntry=path.join(control,`closed-trigger-${digest}.mjs`);
    for(const file of files){
      const target=path.join(control,file.name);if(holds(target,file.bytes))continue;
      rmSync(target,{force:true});writeFileSync(target,file.bytes,{flag:"wx",mode:0o600,flush:true});
    }
    try{if(closedTriggerDigest(triggerEntry)!==digest)refuse();}catch(error){
      if(error.code!=="ENOENT")throw error;
      writeFileSync(triggerEntry,entry,{flag:"wx",mode:0o600,flush:true});
      if(closedTriggerDigest(triggerEntry)!==digest)refuse();
    }
    const staged=stageClosedBackupJob({...p,triggerEntry,triggerSha256:digest},{stagingRoot:control,backupSupported:true});
    const payload=JSON.stringify({version:1,directory:path.basename(staged.directory)});
    try{if(readClosedPrivateFile(pointer())!==payload)refuse();}catch(error){if(error.code!=="ENOENT")throw error;writeFileSync(pointer(),payload,{flag:"wx",mode:0o600,flush:true});}
    lastState="staged";return staged;
  }
  /** A stage left naming an app file Murage no longer runs from is taken
   * down (its job first, if registered) so the current app can be staged. */
  async function dropMovedStage(){
    const prior=readStage({forRemoval:true});if(!prior?.moved&&!prior?.legacy)return;
    if((await provider.read(prior))!==null&&(await disableClosedBackupJob(prior,{disableSchedule:async()=>{},...provider})).state!=="disabled")refuse();
    removeClosedBackupStage(prior.directory,{legacy:prior.legacy===true});
    dropTrigger(prior.descriptor.triggerEntry);// Rewritten by the next stage when it is the same trigger.
  }
  async function stage(){return exclusive(async()=>{await dropMovedStage();stageCurrent();return status();});}
  // A prepared job may have been declined, even if an old schedule has no closedApp field.
  async function defaultForSchedule(revision){
    const host=backup(),s=host?.internalStatus();
    if(!s?.enabled||s.schedule.closedApp!==undefined||s.restoreDeferred||
      !["idle","returned","local-verified","skipped","upgrade-complete","upgrade-cancelled"].includes(s.phase))return status();
    if(revision!==undefined&&revision!==s.revision)refuse();
    if((await status()).state!=="unconfigured"||readStage({forRemoval:true}))return status();
    const staged=stageCurrent();
    try{
      await installClosedBackupJob(staged,provider);
      await host.changeClosed(s.revision,true);
      lastState="installed";
    }catch(error){
      if(wontRunError(error))wontRun=true;
      lastState=(await disableClosedBackupJob(staged,{disableSchedule:async()=>{},...provider})).state;
    }
    return status();
  }
  async function undoDefault(revision){return exclusive(async()=>{
    await backup().changeClosed(revision,false);
    return removeJob();
  });}
  /** Carry existing registrations across upgrades. A missing closedApp on a saved schedule means off. */
  async function restageForUpgrade(){return exclusive(async()=>{
    if(!supported())return status();
    let current;
    try{current=readStage({forRemoval:true});}catch{return status();}
    if(!current)return status();
    // Registered earlier from a volume a background job can't read (or moved
    // there since): every run would hang, so take the job down now. The
    // Backups page then says what to move where.
    if(volumeProblem()){
      if((await provider.read(current).catch(()=>null))?.registered){
        const result=await disableClosedBackupJob(current,{disableSchedule:async()=>{},...provider});
        lastState=result.state==="disabled"?"disabled":"disabled-removal-pending";
      }
      return status();
    }
    let bundled;
    try{bundled=bundledTrigger();}catch{return status();}
    const beside=path.dirname(current.descriptor.triggerEntry);
    const complete=current.descriptor.triggerSha256===bundled.digest&&bundled.files.every(file=>holds(path.join(beside,file.name),file.bytes));
    // Reasons to rebuild the job: a new trigger (an upgrade), one staged
    // without a file it needs, a new app file (an AppImage downloaded by hand
    // has a new versioned name; the job follows the copy of Murage the person
    // now opens), a registered job whose command no longer runs, or no job at
    // all where the schedule still says on. Linux takes a job down when its
    // first run fails, for a passing reason too, and only a confirmed job could
    // make the schedule say on: it is tried again here, once per start. null is
    // "no such job". A job that could not be read may still run the staged
    // files, so they stay as they are and the next start tries again.
    const registration=await provider.read(current).catch(()=>undefined),schedule=backup()?.internalStatus();
    if(schedule?.schedule?.closedApp===false&&registration!==null)return removeJob();
    if(registration===undefined)return status();
    const on=schedule?.enabled===true&&schedule.schedule?.closedApp===true;
    if(!current.moved&&!current.legacy&&complete&&!registration?.failing&&!(registration===null&&on))return status();
    const registered=Boolean(registration?.registered),wanted=registered||on;
    if(registered){
      // The authoritative schedule is NOT touched: this is the same job, not a
      // withdrawal of consent.
      const result=await disableClosedBackupJob(current,{disableSchedule:async()=>{},...provider});
      if(result.state!=="disabled"){lastState="disabled-removal-pending";return status();}
    }
    removeClosedBackupStage(current.directory,{legacy:current.legacy===true});
    // The superseded trigger file is this app's litter, and the data folder is
    // not allowed to hold files Murage cannot account for.
    dropTrigger(current.descriptor.triggerEntry);
    try{
      const staged=stageCurrent();
      if(wanted){await installClosedBackupJob(staged,provider);lastState="installed";}
      wontRun=false;rebuildFailed=null;
    }catch(error){
      // Never a silent stop: the old job is down, so say why on the page.
      if(wontRunError(error))wontRun=true;else if(current.moved)rebuildFailed="app-moved";else if(current.legacy)rebuildFailed="job-outdated";
    }
    return status();
  });}
  async function install(){return exclusive(async()=>{
    if(!supported())refuse();if(volumeProblem())throw Error("BACKUP_CLOSED_VOLUME_UNREADABLE");const selected=readStage();if(!selected)refuse();
    if(await confirmInstall()!==true)return{...(await status()),cancelled:true};
    const current=readStage();if(!current||current.definitionDigest!==selected.definitionDigest)refuse();
    try{await installClosedBackupJob(current,provider);}catch(error){if(wontRunError(error)){wontRun=true;throw Error("BACKUP_CLOSED_JOB_WONT_RUN");}throw error;}
    lastState="installed";wontRun=false;rebuildFailed=null;return status();
  });}
  async function disable(){return exclusive(async()=>{
    const host=backup();if(!host)refuse();
    const disableSchedule=async()=>{const s=host.internalStatus();await host.configure(s.revision,{...s.schedule,enabled:false});};
    // Disable even if the registration pointer itself is missing or changed.
    await disableSchedule();
    return removeJob();
  });}
  async function removeJob(){
    try{
      const staged=readStage({forRemoval:true});if(!staged){lastState="disabled";return status();}
      const result=await disableClosedBackupJob(staged,{disableSchedule:async()=>{},...provider});lastState=result.state;
      // A job for an app file Murage no longer runs from is not kept prepared.
      if((staged.moved||staged.legacy)&&result.state==="disabled"){await dropMovedStage();rebuildFailed=null;}
      return status();
    }catch{lastState="disabled-removal-pending";return{supported:supported(),closedApp:false,state:lastState};}
  }
  return{status,stage,install,disable,restageForUpgrade,undoDefault,applyDefault:revision=>exclusive(()=>defaultForSchedule(revision)),
    async assertInstalled(){const staged=readStage();if(!staged||!supported())refuse();return assertClosedRegistration(staged.descriptor,staged.descriptorPath,provider);},
    async assertInvocation(descriptor,descriptorPath){const staged=await this.assertInstalled();if(staged.descriptorPath!==descriptorPath||!same(staged.descriptor,descriptor))refuse();},
  };
}
