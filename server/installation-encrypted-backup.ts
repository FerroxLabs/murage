import { WINDOWS_BACKUP_BYTES } from "../shared/backup-max-bytes.mjs";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { basename, dirname, join, sep } from "node:path";
import { MAX_BACKUP_BYTES, MAX_BACKUP_FILES, MAX_BACKUP_MANIFEST_BYTES } from "../shared/backup-limits.ts";
import { classifyDataDirEntry } from "./data-dir-inventory.ts";
import { publishNoReplace } from "./publish-file.ts";
import { createBackupWork, removeBackupWork } from "./backup-local-work.ts";
import { botNames, skippedSummary } from "./backup-skipped-summary.ts";
export { skippedSummary } from "./backup-skipped-summary.ts";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import { ZipFile } from "yazl";
import { fidelityManifestSchema, type BackupSelection, type FidelityManifest } from "../shared/installation-backup.ts";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { InstallationSnapshotError, withOfflineInstallation, type OfflineInstallation } from "./installation-database-snapshot.ts";
import { stageInstallationStateWhileOwned, type StateSnapshotManifest } from "./installation-state-snapshot.ts";
import { inspectArchiveEntries, portableArchivePath, validateArchiveFileList, validateInstallationArchiveManifest, type ArchiveLimits } from "./installation-archive.ts";
import { inventoryFidelity, openFidelitySource } from "./installation-fidelity-snapshot.ts";
import { decryptBackupFile, encryptBackupStream, resolveWindowsBackupRuntime } from "./installation-backup-encryption.ts";
import { runWindowsBackupTransport } from "./installation-windows-backup-transport.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { safeBackupProgress, type BackupProgressReport } from "../shared/backup-progress.mjs";

function fail(code:string):never{throw new InstallationSnapshotError(code);}
/** Where inside the capture a failure happened; read only by the redacted log record. */
type CaptureStep="private-stage"|"offline-open"|"stage"|"inventory"|"manifest"|"encrypt"|"readback"|"flush"|"publish";
function withCaptureStep<T>(error:T,step:CaptureStep):T{if(error&&typeof error==="object"&&!Object.hasOwn(error,"captureStep"))Object.defineProperty(error,"captureStep",{value:step,enumerable:false,configurable:true});return error;}
export interface EncryptedBackupOptions extends ArchiveLimits { ageExecutable:string; identity:string; timeoutMs?:number; closeTimeoutMs?:number; onProgress?:BackupProgressReport }
function unconfirmedClose(error:unknown){return error instanceof InstallationSnapshotError&&error.code==="AGE_PROCESS_CLOSE_UNCONFIRMED";}
function retainFailure(error:unknown){return process.platform==="win32"||unconfirmedClose(error);}
/** A failed capture's staging folder sits in the backup folder, which may be
 * synced or shared, and holds a plaintext copy of the workspace. None of it is
 * kept. Only when an owned tool's exit is unconfirmed does its encrypted output
 * stay, since that process may still hold it. True when the folder is gone. */
function discardFailedStage(scratch:string,keepCiphertext:boolean):boolean{
  try{
    if(!keepCiphertext)rmSync(scratch,{recursive:true,force:true});
    else for(const name of readdirSync(scratch))if(name!=="backup.age")rmSync(join(scratch,name),{recursive:true,force:true});
  }catch{/* Whatever could not be removed is reported as retained. */}
  return !existsSync(scratch);
}
/** A plain filesystem failure inside the capture, named by what the person can
 * do about it. Anything unrecognised stays ENCRYPTED_BACKUP_FAILED; the
 * redacted log record (describeCaptureError) keeps the errno either way. */
function capturedFilesystemError(error:unknown):InstallationSnapshotError{
  const raw=error as {code?:unknown;name?:unknown;ioCause?:{errno?:string}}|undefined;
  const leaseCode=raw?.name==="DataDirLeaseError"&&typeof raw.code==="string"?raw.code:undefined;
  const errno=typeof raw?.ioCause?.errno==="string"?raw.ioCause.errno:!leaseCode&&typeof raw?.code==="string"?raw.code:undefined;
  const code=errno==="EEXIST"&&!leaseCode?"DESTINATION_EXISTS"
    :errno==="ENOSPC"||errno==="EDQUOT"?"BACKUP_DISK_FULL"
    :errno==="EACCES"||errno==="EPERM"||errno==="EROFS"?"BACKUP_FOLDER_NOT_WRITABLE"
    :errno==="EBUSY"?"BACKUP_FILE_IN_USE"
    :leaseCode==="LEASE_BUSY"||leaseCode==="LEASE_CHILD_BUSY"?"RECOVERY_OWNERSHIP_REQUIRED"
    :"ENCRYPTED_BACKUP_FAILED";
  return new InstallationSnapshotError(code,{cause:error});
}
const nativeBudget=(maxBytes:number)=>Math.min(maxBytes,20*1024**3);
/** What one Windows backup can hold: the helper's 20 GiB, less the room the
 * archive's contents list and zip framing take. */
export { WINDOWS_BACKUP_BYTES } from "../shared/backup-max-bytes.mjs";
/** Windows' helper can't decrypt a backup bigger than it holds, whatever
 * computer made it: say so before it starts (Kimi audit #6). */
export function windowsRestoreRefusal(platform:string,archiveBytes:number){return platform==="win32"&&archiveBytes>20*1024**3?"BACKUP_WINDOWS_SIZE_LIMIT":null;}
/** Recovery copies and the raw copies kept beside them share the helper's cap. */
export function windowsTotalRefusal(platform:string,stagedBytes:number,rawBytes:number){return platform==="win32"&&stagedBytes+rawBytes>WINDOWS_BACKUP_BYTES?"BACKUP_WINDOWS_SIZE_LIMIT":null;}
/** The stage's own size cap on Windows when the owner's limit is larger. */
export function windowsStageCap(platform:string,maxBytes:number){return platform==="win32"&&maxBytes>WINDOWS_BACKUP_BYTES?WINDOWS_BACKUP_BYTES:undefined;}
const combineSignal=(native:AbortSignal,caller?:AbortSignal)=>caller?AbortSignal.any([native,caller]):native;
/** `work` on the picked source drive (a lookup or the copy; a stalled USB stick or share holds it), or Cancel / the time
 * limit, whichever comes first. */
async function untilStopped<T>(work:Promise<T>,signal:AbortSignal):Promise<T>{
  let onAbort=()=>{};
  const stopped=new Promise<never>((_,reject)=>{onAbort=()=>reject(signal.reason);});
  if(signal.aborted)onAbort();else signal.addEventListener("abort",onAbort,{once:true});
  try{return await Promise.race([work,stopped]);}finally{signal.removeEventListener("abort",onAbort);}
}
async function settleWindowsWork(pending:Promise<unknown>|undefined,options:EncryptedBackupOptions){
  if(!pending)return;
  let settled=false,workError:unknown;let timer:ReturnType<typeof setTimeout>|undefined;
  await Promise.race([pending.then(()=>{settled=true;},error=>{settled=true;workError=error;}),new Promise<void>(resolve=>{timer=setTimeout(resolve,2*(options.closeTimeoutMs??5000));})]);
  if(timer)clearTimeout(timer);
  if(!settled||unconfirmedClose(workError))fail("AGE_PROCESS_CLOSE_UNCONFIRMED");
}
async function withWindowsPrivateStage<T>(parent:string,options:EncryptedBackupOptions,work:(directory:string,signal:AbortSignal)=>Promise<T>):Promise<{value:T;directory:string}>{
  const runtime=await resolveWindowsBackupRuntime(options.ageExecutable);
  let pending:Promise<T>|undefined,privateDirectory:string|undefined;
  try{
    const result=await runWindowsBackupTransport({operation:"private-stage",parentDirectory:parent,maxBytes:nativeBudget(budget(options).maxBytes),timeoutMs:options.timeoutMs,closeTimeoutMs:options.closeTimeoutMs,signal:options.signal,
      validate:async context=>{privateDirectory=context.directory;pending=Promise.resolve().then(()=>work(context.directory,combineSignal(context.signal,options.signal)));return{value:await pending};}},
    {verifyHelper:runtime.verifyHelper,spawn: (file, args, options) => spawn(file, [...args], withHideInherit(options))});
    return{value:result.value,directory:result.directory};
  }catch(error){
    // A helper failure aborts context.signal. Wait for the caller's bounded age
    // teardown too; never race the private worker's exit against an age writer.
    let reported=error;
    try{await settleWindowsWork(pending,options);}catch(unsettled){reported=unsettled;}
    if(privateDirectory&&reported&&typeof reported==="object")Object.assign(reported,{retainedDirectory:privateDirectory});
    throw reported;
  }
}
const budget=(options:ArchiveLimits)=>{
  // Defaults are the largest limit a backup may be made at, so inspection and
  // restore accept everything a backup verified (shared/backup-limits.ts).
  const maxBytes=options.maxBytes??MAX_BACKUP_BYTES,maxFiles=options.maxFiles??MAX_BACKUP_FILES;
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>MAX_BACKUP_BYTES||!Number.isSafeInteger(maxFiles)||maxFiles<1||maxFiles>MAX_BACKUP_FILES)fail("INVALID_BACKUP_LIMITS");
  return{maxBytes,maxFiles};
};
async function hashFile(path:string,signal:AbortSignal|undefined,progress:(bytes:number)=>void){
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(path,{signal})){hash.update(chunk);progress(chunk.length);}
  return hash.digest("hex");
}
/** Raw copies a version 2 backup keeps beside the recovery copy: Murage's
 * own records (their recovery copy is projected) and the encrypted-only items. */
function rawRecord(path:string){return !path.includes("/")&&path!=="messages.db"&&classifyDataDirEntry(path)?.backup==="record";}
function parseFidelity(value:unknown,options:ArchiveLimits):FidelityManifest{
  const parsed=fidelityManifestSchema.safeParse(value);if(!parsed.success)fail("INVALID_FIDELITY_MANIFEST");
  const manifest=parsed.data;const maxFiles=budget(options).maxFiles;
  // Raw and recovery copies together: up to twice the item limit.
  validateArchiveFileList(manifest,{...options,maxEntries:2*maxFiles});
  const recovery=validateInstallationArchiveManifest(manifest.recovery,options);
  const rawOnly=(path:string)=>path.startsWith("raw/")&&classifyDataDirEntry(path.slice(4).split("/")[0]!)?.backup==="retained";
  // Version 1 stored every file twice (raw/ and recovery/); version 2 keeps a
  // raw copy only of the records. Both still read.
  const expected=new Set(recovery.files.flatMap(file=>manifest.version===1||rawRecord(file.path)?[`raw/${file.path}`,`recovery/${file.path}`]:[`recovery/${file.path}`]));
  const declared=new Set(manifest.files.map(file=>file.path));
  if([...expected].some(path=>!declared.has(path))||manifest.files.some(file=>!expected.has(file.path)&&!rawOnly(file.path)))fail("FIDELITY_RECOVERY_MISMATCH");
  for(const file of manifest.files)if(rawOnly(file.path)&&!manifest.coverage.components.some(component=>component.path===file.path.slice(4).split("/")[0]&&component.status==="included"))fail("FIDELITY_RECOVERY_MISMATCH");
  const byPath=new Map(manifest.files.map(file=>[file.path,file]));
  for(const file of recovery.files){const copy=byPath.get(`recovery/${file.path}`);if(copy?.bytes!==file.bytes||copy.sha256!==file.sha256)fail("FIDELITY_RECOVERY_MISMATCH");}
  return manifest;
}

/** Authenticated decryption finishes before any archive entry is inspected. */
export async function inspectEncryptedInstallationBackup(archive:string,outputParent:string,options:EncryptedBackupOptions&{helperWritten?:boolean;keepArchive?:boolean}){
  const limits=budget(options);
  const timeout=new AbortController();
  const idle=()=>setTimeout(()=>timeout.abort(),options.timeoutMs??900000);
  const stop=combineSignal(timeout.signal,options.signal);
  const stopped=(error:unknown)=>options.signal?.aborted?new InstallationSnapshotError("SNAPSHOT_CANCELLED"):timeout.signal.aborted?new InstallationSnapshotError("AGE_TOOL_TIMEOUT"):error;
  // SP04: the picked file may sit on a USB stick or a share that stalls; its lookups never hold the restore past Cancel or the limit
  const lookup=idle();
  const source=await untilStopped(lstat(archive),stop).catch(error=>{throw stopped(error);}).finally(()=>clearTimeout(lookup));
  const report=safeBackupProgress(options.onProgress);
  let checked=0,digested=0;
  const onRead=(bytes:number)=>report("readback-entries",checked+=bytes,2*source.size+2*limits.maxFiles);
  const hashTotal=process.platform==="win32"?2*source.size:source.size;
  const onHash=(bytes:number)=>report("readback-hash",digested+=bytes,hashTotal);
  if(!source.isFile()||source.isSymbolicLink()||source.nlink!==1)fail("UNSAFE_ARCHIVE_FILE");
  if(source.size>limits.maxBytes+64*1024**2)fail("BACKUP_LIMIT_EXCEEDED");
  {const refusal=windowsRestoreRefusal(process.platform,source.size);if(refusal)fail(refusal);}
  if(process.platform==="win32"){
    const runtime=await resolveWindowsBackupRuntime(options.ageExecutable);
    report("readback");
    // SP04: the helper pins the folder of the file it decrypts with the fixed-NTFS rule of its stage, so a backup picked on a
    // USB stick, a share or an exFAT drive failed. The picked file is copied first into a private folder beside the data
    // folder (the drive the stage is pinned on); the original must not change while it is copied. A backup's own readback
    // decrypts the file the helper just wrote in its pinned folder, in place (no second full-size copy).
    const parentDirectory=dataDirLeasePaths(outputParent).canonicalDataDir;
    const copyDirectory=options.helperWritten?undefined:join(parentDirectory,`.murage-restore-source-${randomUUID()}`);
    const ciphertext=copyDirectory?join(copyDirectory,"backup.age"):archive;
    let copied=source;
    if(copyDirectory){
      // the copy is part of the restore: Cancel and the restore's time limit stop it as they stop the helper
      let copying:Promise<void>|undefined;
      const copyingIdle=idle();
      try{
        mkdirSync(copyDirectory,{mode:0o700});
        const input=createReadStream(archive);
        copying=pipeline(input,createWriteStream(ciphertext,{flags:"wx",mode:0o600}),{signal:stop});
        input.on("data",()=>{copyingIdle.refresh();report("readback",input.bytesRead,2*source.size);});
        // a read pending on a stalled USB stick or share holds the pipeline until it returns: Cancel and the limit answer at once
        await untilStopped(copying,stop);
        copied=lstatSync(ciphertext);
        const original=await untilStopped(lstat(archive),stop);
        if(source.dev!==original.dev||source.ino!==original.ino||source.size!==original.size||source.mtimeMs!==original.mtimeMs||copied.size!==source.size)fail("ARCHIVE_CHANGED");
      }catch(error){
        const remove=()=>{try{rmSync(copyDirectory,{recursive:true,force:true});}catch{/* the refusal below is the one to report */}};
        // removed now, and again once a read still pending on the source drive has returned and closed the copy
        remove();void copying?.then(remove,remove);
        if(error instanceof InstallationSnapshotError)throw error;
        const reported=stopped(error);
        throw reported instanceof InstallationSnapshotError?reported:capturedFilesystemError(reported);
      }finally{clearTimeout(copyingIdle);}
    }
    let privateDirectory:string|undefined;
    let pending:Promise<{value:{directory:string;stateDirectory:string;plaintext:string;archiveHash:string;manifest:FidelityManifest;sha256:string};ciphertextSha256:string}>|undefined;
    try{
    const result=await runWindowsBackupTransport({operation:"decrypt",parentDirectory,ciphertext,identity:options.identity,
      maxBytes:nativeBudget(limits.maxBytes+64*1024**2),signal:options.signal,timeoutMs:options.timeoutMs,closeTimeoutMs:options.closeTimeoutMs,
      onHash:bytes=>report("readback-hash",source.size+bytes,hashTotal),
      onBytes:bytes=>report("readback",bytes+(copyDirectory?source.size:0),copyDirectory?2*source.size:source.size),
      validate:context=>{privateDirectory=context.directory;pending=(async()=>{
        if(!context.plaintext)fail("AGE_PROCESS_FAILED");
        const signal=combineSignal(context.signal,options.signal);
        report("readback-entries");
        const inspected=await inspectArchiveEntries(context.plaintext,context.directory,value=>parseFidelity(value,options),{...options,signal,maxEntries:2*limits.maxFiles,onRead:bytes=>{context.progress?.();onRead(bytes);}});
        const after=lstatSync(ciphertext);
        if(copied.dev!==after.dev||copied.ino!==after.ino||copied.size!==after.size||copied.mtimeMs!==after.mtimeMs)fail("ARCHIVE_CHANGED");
        report("readback-hash");
        const sha256=await hashFile(ciphertext,signal,bytes=>{context.progress?.();onHash(bytes);});
        return{value:{directory:context.directory,plaintext:context.plaintext,archiveHash:inspected.sha256,stateDirectory:join(inspected.directory,"state"),manifest:inspected.manifest,sha256},ciphertextSha256:sha256};
      })();return pending;}},{verifyHelper:runtime.verifyHelper,spawn: (file, args, options) => spawn(file, [...args], withHideInherit(options))});
    return result.value;
    }catch(error){
      let reported=error;
      try{await settleWindowsWork(pending,options);}catch(unsettled){reported=unsettled;}
      // A refused backup (wrong key, damaged file) may have left part of a
      // decrypted archive in the helper's folder. It is removed once the
      // helper and its readers have closed; kept only when that is
      // unconfirmed, never announced as a "retained" plaintext copy (D5).
      // The folder is the helper's own (it may have failed before the work
      // saw it: age rejecting a damaged file mid-way).
      const helperFolder=privateDirectory??(reported as {retainedDirectory?:unknown}|undefined)?.retainedDirectory;
      if(typeof helperFolder==="string"&&reported&&typeof reported==="object"){
        const unconfirmed=unconfirmedClose(reported)||(reported as {helperClosed?:boolean}).helperClosed===false;
        if(!unconfirmed&&discardFailedStage(helperFolder,false))delete (reported as {retainedDirectory?:string}).retainedDirectory;
        else Object.assign(reported,{retainedDirectory:helperFolder});
      }
      throw reported;
    }finally{
      // ciphertext only; a helper whose close is unconfirmed may still hold it, so a failed removal is left for the owner
      if(copyDirectory)try{rmSync(copyDirectory,{recursive:true,force:true});}catch{/* encrypted copy left beside the data folder */}
    }
  }
  const directory=mkdtempSync(join(dataDirLeasePaths(outputParent).canonicalDataDir,".murage-encrypted-inspection-"));
  const plaintext=join(directory,"authenticated.zip");let success=false,retain=false;
  try{
    report("readback",0,source.size);
    await decryptBackupFile(options.ageExecutable,options.identity,archive,plaintext,{maxBytes:limits.maxBytes+64*1024**2,signal:options.signal,timeoutMs:options.timeoutMs,closeTimeoutMs:options.closeTimeoutMs,onBytes:bytes=>report("readback",bytes,source.size)});
    report("readback-entries");
    const inspected=await inspectArchiveEntries(plaintext,directory,value=>parseFidelity(value,options),{...options,maxEntries:2*limits.maxFiles,onRead});
    if(!options.keepArchive)rmSync(plaintext,{force:true});
    const after=lstatSync(archive);
    if(source.dev!==after.dev||source.ino!==after.ino||source.size!==after.size||source.mtimeMs!==after.mtimeMs)fail("ARCHIVE_CHANGED");
    report("readback-hash");
    const sha256=await hashFile(archive,options.signal,onHash);
    success=true;return{directory,plaintext,archiveHash:inspected.sha256,stateDirectory:join(inspected.directory,"state"),manifest:inspected.manifest,sha256};
  }catch(error){retain=unconfirmedClose(error);if(retain)Object.assign(error as Error,{retainedDirectory:directory});throw error;}
  finally{if(!success&&!retain)rmSync(directory,{recursive:true,force:true});}
}

/** Same offline epoch for original fidelity bytes and the safe recovery projection. */
export async function writeEncryptedInstallationBackup(dataDir:string,destination:string,options:EncryptedBackupOptions&{recipient:string;selection:BackupSelection}){
  const limits=budget(options);
  if(!portableArchivePath(basename(destination)))fail("INVALID_DESTINATION");
  const parent=dataDirLeasePaths(dirname(destination)).canonicalDataDir,target=join(parent,basename(destination));
  const sourceRoot=dataDirLeasePaths(dataDir).canonicalDataDir;
  if(parent===sourceRoot||parent.startsWith(sourceRoot+sep))fail("DESTINATION_INSIDE_INSTALLATION");
  try{lstatSync(target);fail("DESTINATION_EXISTS");}catch(error){
    if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error instanceof InstallationSnapshotError?error:withCaptureStep(capturedFilesystemError(error),"private-stage");
  }
  const execute=async(scratch:string,options:EncryptedBackupOptions&{recipient:string;selection:BackupSelection},held?:OfflineInstallation)=>{
  const ciphertext=join(scratch,"backup.age");
  // Plaintext (the stage, the database snapshot, the readback's decrypted
  // archive) never goes into the backup folder, which may be a USB stick
  // or a synced folder: only `ciphertext` is written there. That holds on
  // Windows too (0.1.60 Windows re-test 3 D4): the helper's private folder
  // in the backup folder receives only backup.age; everything else goes to
  // the owner-only .murage-backup-work beside the data folder.
  let work;
  try{work=createBackupWork(sourceRoot);}
  catch(error){throw withCaptureStep(error instanceof InstallationSnapshotError?error:capturedFilesystemError(error),"stage");}
  let retain=false,step:CaptureStep="offline-open",failure:unknown;
  let bots:Record<string,string>={};
  const report=safeBackupProgress(options.onProgress);
  try{
    const offline=<T,>(work:(installation:OfflineInstallation)=>Promise<T>)=>held?work(held):withOfflineInstallation(dataDir,work);
    const manifest=await offline(async installation=>{
      if(parent===installation.dataDir||parent.startsWith(installation.dataDir+sep))fail("DESTINATION_INSIDE_INSTALLATION");
      step="stage";
      report("records");
      // Windows' backup helper holds at most 20 GiB (native/backup-age,
      // byteLimit). Past that the owner's own, larger limit can't help, so the
      // stage stops at the helper's size with its own sentence and the file
      // that crossed it, before anything is encrypted.
      const windowsCap=windowsStageCap(process.platform,limits.maxBytes);
      const stage=await stageInstallationStateWhileOwned(installation,work,windowsCap?{...options,maxBytes:windowsCap}:options).catch(error=>{
        if(windowsCap&&error instanceof InstallationSnapshotError&&error.code==="SNAPSHOT_LIMIT_EXCEEDED")throw new InstallationSnapshotError("BACKUP_WINDOWS_SIZE_LIMIT",error.path?{path:error.path}:undefined);
        throw error;
      });
      if(stage.manifest.skippedCount)bots=botNames(join(stage.directory,"state","bots.json"));
      const streams=new Set<Readable>();let writer:ZipFile|undefined;
      try{
        stage.assertSourceUnchanged();
        step="inventory";
        report("inventory");
        const fidelity=await inventoryFidelity(installation,stage,options.selection,options);
        {const refusal=windowsTotalRefusal(process.platform,stage.manifest.files.reduce((total,file)=>total+file.bytes,0),fidelity.sources.reduce((total,file)=>total+file.bytes,0));if(refusal)fail(refusal);}
        step="manifest";
        const recovery=validateInstallationArchiveManifest({...stage.manifest,format:"murage.installation",files:stage.manifest.files.map(file=>({...file,path:file.path.replaceAll("\\","/")}))},options);
        const files=[...fidelity.sources.map(file=>({path:`raw/${file.path}`,bytes:file.bytes,sha256:file.sha256})),...recovery.files.map(file=>({...file,path:`recovery/${file.path}`}))];
        const manifest=parseFidelity({format:"murage.installation-fidelity",version:2,snapshotId:recovery.snapshotId,createdAt:recovery.createdAt,sourceInstallation:installation.dataDir,restorePolicy:"paused-review-required",database:{status:"absent"},files,coverage:fidelity.coverage,recovery},options);
        writer=new ZipFile();
        const manifestBytes=Buffer.from(JSON.stringify(manifest)+"\n");
        if(manifestBytes.length>MAX_BACKUP_MANIFEST_BYTES)fail("BACKUP_MANIFEST_TOO_LARGE");
        writer.addBuffer(manifestBytes,"manifest.json",{compress:false,mode:0o100600});
        for(const file of fidelity.sources)writer.addReadStreamLazy(`state/raw/${file.path}`,{size:file.bytes,compress:false,mode:0o100600},callback=>{
          try{const stream=openFidelitySource(file);streams.add(stream);stream.once("close",()=>streams.delete(stream));callback(null,stream);}catch(error){callback(error,Readable.from([]));}
        });
        // Records and the database come from the stage; owner files stream
        // straight from where they are, refused if they changed since hashing.
        for(const file of recovery.files)writer.addReadStreamLazy(`state/recovery/${file.path}`,{size:file.bytes,compress:false,mode:0o100600},callback=>{
          try{const stream=stage.openFile(file.path);streams.add(stream);stream.once("close",()=>streams.delete(stream));callback(null,stream);}catch(error){callback(error,Readable.from([]));}
        });
        writer.once("error",error=>(writer!.outputStream as Readable).destroy(error));
        // Count the ZIP bytes entering age, including headers on both sides of the fraction.
        let archiveBytes:number|undefined, sent=0;
        writer.end(undefined,(size?:number)=>{archiveBytes=size;});
        step="encrypt";
        report("encrypt",0,archiveBytes);
        writer.outputStream.pause().on("data",(chunk:Buffer)=>report("encrypt",sent+=chunk.length,archiveBytes));
        await encryptBackupStream(options.ageExecutable,options.recipient,writer.outputStream as Readable,ciphertext,{maxBytes:limits.maxBytes+64*1024**2,signal:options.signal,timeoutMs:options.timeoutMs,closeTimeoutMs:options.closeTimeoutMs});
        fidelity.assertUnchanged();
        stage.assertSourceUnchanged();
        return manifest;
      }catch(error){retain=retainFailure(error);throw error;}
      finally{for(const stream of streams)stream.destroy();(writer?.outputStream as Readable|undefined)?.destroy();if(!retain)rmSync(stage.directory,{recursive:true,force:true});}
    });
    step="readback";
    const inspection=await inspectEncryptedInstallationBackup(ciphertext,work,{...options,durable:false,extract:false,helperWritten:true});
    if(inspection.manifest.snapshotId!==manifest.snapshotId)fail("FIDELITY_READBACK_MISMATCH");
    const sha256=inspection.sha256;rmSync(inspection.directory,{recursive:true,force:true});
    step="flush";
    report("flush");
    const fd=openSync(ciphertext,"r+");try{fsyncSync(fd);}finally{closeSync(fd);}
    step="publish";
    report("publish");
    if(process.platform!=="win32")publishNoReplace(ciphertext,target);
    report("done");
    return{path:target,sha256,snapshotId:manifest.snapshotId,coverage:manifest.coverage,restorePolicy:manifest.restorePolicy,...skippedSummary(manifest.recovery as StateSnapshotManifest,bots)};
  }catch(error){failure=error;retain=retainFailure(error);const reported=error instanceof InstallationSnapshotError?error:capturedFilesystemError(error);withCaptureStep(reported,step);if(retain)Object.assign(reported,{retainedDirectory:scratch});throw reported;}
  finally{if(process.platform!=="win32"){if(!retain)rmSync(scratch,{recursive:true,force:true});else discardFailedStage(scratch,true);
    // An unconfirmed age exit may still hold a file in `work`; its run folder
    // is then swept once this process has gone.
    if(!retain)removeBackupWork(work);}
    // Windows: the plaintext work never outlives the backup, failed or not,
    // unless a tool's exit is unconfirmed (it may still hold a file); then
    // the run folder, owner-only, is swept once this process has gone.
    else if(!unconfirmedClose(failure))try{removeBackupWork(work);}catch{/* swept at the next backup or start */}}
  };
  if(process.platform!=="win32"){
    let scratch:string;
    try{scratch=mkdtempSync(join(parent,".murage-encrypted-write-"));}
    catch(error){throw withCaptureStep(capturedFilesystemError(error),"private-stage");}
    return execute(scratch,options);
  }
  let scratch:string|undefined,success=false;
  try{
    // The data-folder lease is taken before the native helper starts and let
    // go only after it has closed. The helper pins every folder above the
    // backup folder against change (share-read only), and the lease records
    // are published by hard link into the folder that holds the data folder:
    // by default the same C:\Users\<name> that sits above "Murage Backups".
    // Taken the other way round, that link failed with EBUSY and every
    // Windows backup stopped with ENCRYPTED_BACKUP_FAILED.
    let result:{value:Awaited<ReturnType<typeof execute>>;directory:string};
    try{
      result=await withOfflineInstallation(dataDir,installation=>withWindowsPrivateStage(parent,options,async(directory,signal)=>{scratch=directory;return execute(directory,{...options,signal},installation);}));
    }catch(error){
      if(error instanceof InstallationSnapshotError)throw error;
      throw withCaptureStep(capturedFilesystemError(error),(error as {name?:string}|undefined)?.name==="DataDirLeaseError"?"offline-open":"private-stage");
    }
    // Publish only after the native private-stage lease and all age writers close.
    try{linkSync(join(result.directory,"backup.age"),target);}
    catch(error){throw withCaptureStep(capturedFilesystemError(error),"publish");}
    success=true;return result.value;
  }catch(caught){
    let error=caught;
    if(error&&typeof error==="object"&&!(error as {captureStep?:string}).captureStep)withCaptureStep(error,"private-stage");
    // The helper refused before it had a private folder to offer: it could
    // not create or pin one inside the backup folder (not writable by this
    // account, not an NTFS folder on this computer's own drive, or a link).
    // That is about the folder, never the recovery key, which is only read
    // later to check the finished file.
    const tool=(error as {toolDiagnostic?:{tool?:string;toolStep?:string}}|undefined)?.toolDiagnostic;
    if(error instanceof InstallationSnapshotError&&error.code==="AGE_PROCESS_FAILED"&&(error as {captureStep?:string}).captureStep==="private-stage"&&tool?.tool==="murage-backup-age"&&(tool.toolStep==="request"||tool.toolStep==="prepare")){
      const {toolDiagnostic,retainedDirectory,helperClosed}=error as unknown as {toolDiagnostic:object;retainedDirectory?:string;helperClosed?:boolean};
      // CreateDirectoryW gets the ordinary path including the helper's private leaf. Only diagnose length on refusal.
      const code=retainedDirectory && retainedDirectory.length>=248 ? "BACKUP_FOLDER_TOO_LONG" : "BACKUP_FOLDER_UNUSABLE";
      error=withCaptureStep(Object.assign(new InstallationSnapshotError(code,{cause:error}),{toolDiagnostic,...(retainedDirectory?{retainedDirectory}:{}),...(helperClosed===undefined?{}:{helperClosed})}),"private-stage");
    }
    // The private stage and its age writers have closed unless their exit is unconfirmed.
    if(scratch&&error&&typeof error==="object"){
      const unconfirmed=unconfirmedClose(error)||(error as {helperClosed?:boolean}).helperClosed===false;
      if(discardFailedStage(scratch,unconfirmed))delete (error as {retainedDirectory?:string}).retainedDirectory;
      else Object.assign(error,{retainedDirectory:scratch});
    }
    throw error;
  }
  finally{if(success&&scratch)rmSync(scratch,{recursive:true,force:true});}
}

/** Never activates raw fidelity/session/credential bytes; only the verified projection. */
export async function restoreEncryptedInstallationNew(dataDir:string,archive:string,expectedSha256:string,options:EncryptedBackupOptions){
  if(!/^[a-f0-9]{64}$/.test(expectedSha256))fail("ARCHIVE_HASH_REQUIRED");
  const parent=dataDirLeasePaths(dirname(dataDir)).canonicalDataDir;
  const inspected=await inspectEncryptedInstallationBackup(archive,parent,{...options,extract:false,keepArchive:true});
  let restoredSuccessfully=false;
  try{
    if(inspected.sha256!==expectedSha256)fail("ARCHIVE_HASH_CHANGED");
    const target=dataDirLeasePaths(dataDir).canonicalDataDir;
    if(target===inspected.manifest.sourceInstallation||target.startsWith(inspected.manifest.sourceInstallation+sep))fail("RESTORE_SOURCE_TARGET_REFUSED");
    const recovery=validateInstallationArchiveManifest(inspected.manifest.recovery,options);
    // Reuse the authenticated archive. Preparation still rechecks the digest and every entry under the target lease.
    const report=safeBackupProgress(options.onProgress);
    let read=0;
    const total=2*lstatSync(inspected.plaintext).size+inspected.manifest.files.length;
    const restored=await restoreInstallation(target,inspected.plaintext,inspected.archiveHash,{
      requireNew:true,preparationParent:inspected.directory,
      projection:{files:inspected.manifest.files,recovery,signal:options.signal,onRead:bytes=>report("readback-entries",read+=bytes,total)},
    });
    restoredSuccessfully=true;
    return{...restored,encryptedSha256:inspected.sha256,coverage:inspected.manifest.coverage,rawFidelityActivated:false as const};
  }catch(error){
    // Windows: the decrypted copy is removed after a refusal too (D5); kept
    // only if it can't be removed, and then reported.
    if(process.platform==="win32"&&error&&typeof error==="object"&&!discardFailedStage(inspected.directory,false))Object.assign(error,{retainedDirectory:inspected.directory});
    throw error;}
  finally{if(process.platform!=="win32"||restoredSuccessfully)rmSync(inspected.directory,{recursive:true,force:true});}
}
