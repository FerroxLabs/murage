import "../shared/win-hide-child-process.mjs";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {archiveDigest,runArchiveWorker,sweepScratch} from "../electron/backup-archive.mjs";
import { writeFileSync } from "./counted-fs.ts";
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statfsSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { MAX_BACKUP_BYTES } from "../shared/backup-limits.ts";
import { backupReceiptSchema, backupReferenceSchema, type BackupReceipt } from "../shared/backup-schedule.ts";
import { acquireDataDirLeaseForProcess } from "./data-dir-lease.ts";
import { writeFileAtomic } from "./atomic.ts";
import { resticChildEnvironment,resticS3CredentialsSchema,resticS3Repository,resticS3TargetSchema,resticSftpCredentialsSchema,resticSftpRepository,resticSftpTargetSchema,type ResticS3Credentials,type ResticS3Run,type ResticS3Target,type ResticSftpCredentials,type ResticSftpTarget,type ResticRemoteTarget } from "./backup-restic-target.ts";
import { classifySshFailure,probeSftpFolder,resticSftpCommandOption,scanHostKey,sftpSshArguments,sweepSshMaterial,writeSshMaterial,type SshTools } from "./backup-sftp.ts";
import {trustedBackupResticExecutableAsync} from "../electron/backup-restic-attestation.mjs";
import {pathOverlaps,samePath} from "../shared/path-identity.mjs";
export type { ResticS3Credentials,ResticS3Target,ResticSftpCredentials,ResticSftpTarget,ResticRemoteTarget } from "./backup-restic-target.ts";

export {RESTIC_ORIGINAL_SHA256} from "../shared/backup-restic-pin.mjs";
const digest=(bytes:Uint8Array|string)=>createHash("sha256").update(bytes).digest("hex");
/** Windows lists an account on the password file Murage cannot identify: this refusal keeps its own name to the window, which shows the fix-it sentence. */
const PASSWORD_ACCOUNT_UNKNOWN="BACKUP_REMOTE_PASSWORD_ACCOUNT_UNKNOWN_WINDOWS";
const isAccountUnknown=(error:unknown)=>error instanceof Error&&error.message===PASSWORD_ACCOUNT_UNKNOWN;
const snapshotId=z.string().regex(/^[a-f0-9]{64}$/);
const remoteSnapshotSchema=z.object({id:snapshotId,hostname:z.literal("murage"),time:z.string().max(100),tags:z.array(z.string().max(200)).max(32),paths:z.array(z.string().max(8192)).length(2)});
const repositoryBindingSchema=z.object({kind:z.enum(["s3","sftp"]),remoteRef:z.string().max(120),revision:z.number().int().nonnegative(),targetHash:snapshotId,repositoryId:snapshotId}).strict();
const targetStateSchema=z.object({version:z.literal(1),remoteRef:z.string().max(120),revision:z.number().int().nonnegative(),targetHash:snapshotId,state:z.enum(["initializing","needs-review","connected"]),repositoryId:snapshotId.optional()}).strict();
const journalSchema=z.object({version:z.literal(1),jobId:snapshotId,input:backupReceiptSchema,stage:z.string(),repository:repositoryBindingSchema.optional(),state:z.enum(["uploading","needs-review","verified"]),snapshotId:snapshotId.optional(),error:z.enum(["incomplete","repository-locked","wrong-password","operation-failed","upload-uncertain","snapshot-mismatch","restore-mismatch"]).optional(),lockRelease:z.literal("unconfirmed").optional()}).strict();
const retentionCount=z.number().int().min(1).max(1000);
const retentionKeys=[["keepLast","--keep-last"],["keepDaily","--keep-daily"],["keepWeekly","--keep-weekly"],["keepMonthly","--keep-monthly"],["keepYearly","--keep-yearly"]] as const;
/** Explicit owner-selected counts; there is no default retention. */
export const resticRetentionPolicySchema=z.object({keepLast:retentionCount.optional(),keepDaily:retentionCount.optional(),keepWeekly:retentionCount.optional(),keepMonthly:retentionCount.optional(),keepYearly:retentionCount.optional()}).strict().refine(policy=>retentionKeys.some(([key])=>policy[key]!==undefined));
export type ResticRetentionPolicy=z.infer<typeof resticRetentionPolicySchema>;
const retentionJournalSchema=z.object({version:z.literal(1),previewId:snapshotId,repositoryId:snapshotId,installationRef:backupReferenceSchema,remove:z.array(snapshotId).min(1).max(1000),state:z.enum(["forgetting","pruning","complete","needs-review"]),error:z.enum(["repository-locked","forget-failed","prune-failed","operation-failed"]).optional(),lockRelease:z.literal("unconfirmed").optional()}).strict();
const retentionRowSchema=z.object({id:snapshotId,tags:z.array(z.string().max(200)).max(32)});
const retentionGroupsSchema=z.array(z.object({keep:z.array(retentionRowSchema).max(1000).nullable(),remove:z.array(retentionRowSchema).max(1000).nullable()})).max(1000);
export interface ResticRun { args:string[]; cwd:string; password:Uint8Array; timeoutMs:number;s3?:ResticS3Run;sftp?:boolean }
export interface ResticResult { code:number|null; stdout:string; uncertain?:boolean; lockReleaseUnconfirmed?:boolean; removalUnconfirmed?:boolean; sshFailure?:string }
export type ResticRunner=(input:ResticRun)=>Promise<ResticResult>;
type RemoteCredentials=ResticS3Credentials|ResticSftpCredentials;
export interface BackupResticOptions { executable:string; attestationSignal?:AbortSignal; repository:string|ResticRemoteTarget; workDirectory:string; password:()=>Promise<Uint8Array>; runner?:ResticRunner; timeoutMs?:number; maxBytes?:number;credentials?:(target:Readonly<ResticRemoteTarget>)=>Promise<RemoteCredentials>;authorizeInitialization?:(input:{target:Readonly<ResticS3Target>;credentials:Readonly<ResticS3Credentials>})=>Promise<void>;maintenanceCredentials?:(target:Readonly<ResticS3Target>)=>Promise<ResticS3Credentials>;
  /** SFTP only: absolute ssh and ssh-keyscan paths, resolved by main. */
  sshTools?:SshTools;
  /** SFTP only: the folder probe, replaceable in tests. */
  probeFolder?:typeof probeSftpFolder;
  /** SFTP only: where the per-run SSH key, known_hosts and host-key reads go,
   * and ssh's working folder. Defaults to workDirectory. On Windows main passes
   * the shorter owner-only "remote" folder: OpenSSH for Windows can't open a
   * path past 260 characters, and a restored install's work folder under
   * AppData\Roaming\murage\recovered-installations is already about 235. */
  sshDirectory?:string }
/** A pinned-identity or key refusal seen by the last SFTP run, kept for status. */
const serverCheckSchema=z.object({version:z.literal(1),remoteRef:z.string().max(120),revision:z.number().int().nonnegative(),state:z.enum(["host-key-changed","key-refused"])}).strict();

// Pinned restic 0.20.0 unlock-failure text. Raw stderr never leaves the runner;
// only this boolean does, so exit 0 is never reported as confirmed lock cleanup.
const UNLOCK_FAILURE=/error while unlocking/;
// Pinned text for an object deletion restic reported yet still exited 0 (observed for prune).
const REMOVAL_FAILURE=/unable to remove .{1,300} from the repository/;
// ssh's own words for a pinned-identity mismatch or a refused key (see classifySshFailure).
const SSH_REFUSAL=/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|no matching host key type found|No [A-Z0-9]+ host key is known|Permission denied \(/;
/** Password uses restic's documented-source non-TTY stdin branch. */
export function resticRunner(executable:string,signal?:AbortSignal):ResticRunner {
  return async input=>{
    try {
      if(signal?.aborted||!await trustedBackupResticExecutableAsync(executable,{signal})||signal?.aborted)throw Error();
    }catch{throw new Error("RESTIC_TOOL_UNVERIFIED");}
    return new Promise((resolveResult,reject)=>{
    let env:Record<string,string>;try{env=resticChildEnvironment(input.cwd,input.s3);}catch{reject(Error("RESTIC_S3_CREDENTIALS_INVALID"));return;}
    const transfer=input.args.includes("backup")||input.args.includes("restore");
    if(transfer)env.RESTIC_PROGRESS_FPS="1";
    const child=spawn(executable,[...input.args],withHideInherit({cwd:input.cwd,env,stdio:["pipe","pipe","pipe"],windowsHide:true}));
    let stdout="",overflow=false,timedOut=false,closed=false;let escalation:ReturnType<typeof setTimeout>|undefined;
    const stop=()=>{if(closed||escalation)return;child.kill("SIGTERM");escalation=setTimeout(()=>{if(!closed)child.kill("SIGKILL");},1000);};
    const interrupt=()=>{timedOut=true;stop();};
    const timer=setTimeout(interrupt,input.timeoutMs);
    signal?.addEventListener("abort",interrupt,{once:true});
    const finish=()=>{closed=true;signal?.removeEventListener("abort",interrupt);clearTimeout(timer);if(escalation)clearTimeout(escalation);};
    let partial="",bytes=0;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",(chunk:string)=>{
      if(overflow||timedOut)return;
      // Status records can outgrow the result budget. Only advancing counters renew the idle timer.
      if(transfer){
        const lines=(partial+chunk).split("\n");partial=lines.pop()!;
        for(const line of lines){
          let row;try{row=JSON.parse(line);}catch{/* keep non-status output within the result limit */}
          if(row?.message_type==="status"){
            const next=row.bytes_done??row.bytes_restored;
            if(Number.isSafeInteger(next)&&next>bytes){bytes=next;timer.refresh();}
          }else stdout+=line+"\n";
        }
      }else stdout+=chunk;
      if(stdout.length+partial.length>2*1024*1024){overflow=true;stop();}
    });
    let stderrTail="",unlockFailed=false,removalFailed=false,sshFailure:string|undefined;child.stderr.on("data",chunk=>{stderrTail=(stderrTail+chunk).slice(-65536);unlockFailed||=UNLOCK_FAILURE.test(stderrTail);removalFailed||=REMOVAL_FAILURE.test(stderrTail);if(input.sftp&&!sshFailure&&SSH_REFUSAL.test(stderrTail))sshFailure=classifySshFailure(stderrTail);});child.stdin.on("error",()=>{});
    child.once("error",()=>{finish();reject(new Error("RESTIC_PROCESS_FAILED"));});
    child.once("close",code=>{finish();resolveResult({code,stdout:overflow?"":stdout+partial,uncertain:timedOut||overflow,...(unlockFailed?{lockReleaseUnconfirmed:true}:{}),...(removalFailed?{removalUnconfirmed:true}:{}),...(sshFailure?{sshFailure}:{})});});
    child.stdin.end(Buffer.concat([input.password,Buffer.from("\n")]));
    });
  };
}

/** The canonical spelling of a path that may not exist yet — workDirectory is
 * created lazily by lock(), so neither side is guaranteed to be on disk here.
 * Resolve the deepest ancestor that does exist with the native realpath, which
 * settles links, casing and 8.3 aliases, then re-append the components below
 * it. Resolving only the whole path would give up on links the moment a leaf
 * was missing, and `<symlink to workDirectory>/repo` would read as a separate
 * tree. */
const canonical=(path:string)=>{
  let head=resolve(path);const tail:string[]=[];
  for(;;){
    try{const real=realpathSync.native(head);return tail.length?join(real,...tail):real;}catch{/* not there yet: try its parent */}
    const parent=dirname(head);
    if(parent===head)return resolve(path);
    tail.unshift(basename(head));head=parent;
  }
};

/** Verified ciphertext storage; S3 requires explicit host-owned connection. */
export class BackupRestic {
  private options:BackupResticOptions;
  private run:ResticRunner;
  private target?:Readonly<ResticRemoteTarget>;
  private lockReleaseWarnings=0;
  private removalWarnings=0;
  constructor(options:BackupResticOptions){
    if(!isAbsolute(options.workDirectory)||options.workDirectory.startsWith("\\\\"))throw new Error("RESTIC_LOCAL_PATH_REQUIRED");
    if(typeof options.repository==="string"){
      if(!isAbsolute(options.repository)||options.repository.startsWith("\\\\"))throw new Error("RESTIC_LOCAL_PATH_REQUIRED");
      // Not just "different strings": either nesting ruins the repository.
      // Murage writes receipts, restic-target.json and mkdtemp'd restore trees
      // into workDirectory, so a repository beneath it collects Murage's
      // scratch as repository content, and a workDirectory beneath the
      // repository drops that scratch inside a live restic repository. The old
      // check compared two resolve()d strings, so `<workDirectory>/repo`
      // passed cleanly — and so did a symlink, a differing case on Windows or
      // macOS, or an 8.3 alias, none of which resolve() settles.
      if(pathOverlaps(canonical(options.repository),canonical(options.workDirectory)))throw new Error("RESTIC_SEPARATE_DIRECTORIES_REQUIRED");
    }else{
      const sftp=(options.repository as {kind?:unknown}).kind==="sftp";
      try{this.target=Object.freeze(sftp?resticSftpTargetSchema.parse(options.repository):resticS3TargetSchema.parse(options.repository));}catch{throw Error(sftp?"RESTIC_SFTP_TARGET_INVALID":"RESTIC_S3_TARGET_INVALID");}
    }
    this.options={...options,repository:this.target??options.repository};this.run=options.runner??resticRunner(options.executable,options.attestationSignal);
  }
  private async resolveCredentials():Promise<Readonly<RemoteCredentials>>{
    const sftp=this.target?.kind==="sftp";
    try{if(!this.target||typeof this.options.credentials!=="function")throw Error();const raw=await this.options.credentials(this.target);return Object.freeze(sftp?resticSftpCredentialsSchema.parse(raw):resticS3CredentialsSchema.parse(raw));}
    catch{throw Error(sftp?"RESTIC_SFTP_KEY_UNAVAILABLE":"RESTIC_S3_CREDENTIALS_UNAVAILABLE");}
  }
  private sshTools():SshTools{
    const tools=this.options.sshTools;
    if(!tools||[tools.ssh,tools.keyscan].some(file=>typeof file!=="string"||!isAbsolute(file)||/["\x00-\x1f\x7f]/.test(file)))throw Error(process.platform==="win32"?"RESTIC_SFTP_SSH_MISSING_WINDOWS":"RESTIC_SFTP_SSH_MISSING");
    return tools;
  }
  private targetKind(){if(!this.target)throw Error("RESTIC_S3_TARGET_REQUIRED");return this.target.kind;}
  private serverCheckFile(){return join(this.options.workDirectory,"sftp-server-check.json");}
  private recordServerCheck(code:string){
    if(this.target?.kind!=="sftp")return;const state=code==="RESTIC_SFTP_HOST_KEY_CHANGED"?"host-key-changed":code==="RESTIC_SFTP_KEY_REFUSED"?"key-refused":undefined;if(!state)return;
    try{mkdirSync(this.options.workDirectory,{recursive:true,mode:0o700});writeFileAtomic(this.serverCheckFile(),JSON.stringify(serverCheckSchema.parse({version:1,remoteRef:this.target.remoteRef,revision:this.target.revision,state})),{mode:0o600});}catch{/* status simply omits it */}
  }
  private readServerCheck(){
    if(this.target?.kind!=="sftp")return;
    try{const stat=lstatSync(this.serverCheckFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)return;const value=serverCheckSchema.parse(JSON.parse(readFileSync(this.serverCheckFile(),"utf8")));return value.remoteRef===this.target.remoteRef&&value.revision===this.target.revision?value.state:undefined;}catch{return;}
  }
  private clearServerCheck(){try{rmSync(this.serverCheckFile(),{force:true});}catch{/* a stale line is replaced by the next result */}}
  /** One SFTP restic run: Murage's key and pinned identity on disk only for its duration. */
  private async executeSftp(args:string[],cwd:string,prepared?:Readonly<RemoteCredentials>){
    const target=this.target as Readonly<ResticSftpTarget>,tools=this.sshTools();
    const credentials=resticSftpCredentialsSchema.parse(prepared??await this.resolveCredentials());
    const password=await this.readPassword();let material:ReturnType<typeof writeSshMaterial>|undefined;
    try{
      if(!password.length||password.length>4096||password.includes(10)||password.includes(13)||password.includes(0))throw new Error("RESTIC_PASSWORD_INVALID");
      material=writeSshMaterial(this.sshScratch(),target,credentials);
      const option=resticSftpCommandOption(tools.ssh,sftpSshArguments(target,material));
      const result=await this.run({args:["--repo",resticSftpRepository(target),"-o",option,"--json","--no-cache",...args],cwd,password,timeoutMs:this.options.timeoutMs??60000,sftp:true});
      if(result.lockReleaseUnconfirmed)this.lockReleaseWarnings++;
      if(result.removalUnconfirmed)this.removalWarnings++;
      if(result.sshFailure){this.recordServerCheck(result.sshFailure);throw Error(result.sshFailure);}
      if(typeof result.stdout!=="string"||Buffer.byteLength(result.stdout)>2*1024*1024)throw Error("RESTIC_RESULT_INVALID");return result;
    }catch(error){if(error instanceof Error&&["RESTIC_SFTP_HOST_KEY_CHANGED","RESTIC_SFTP_KEY_REFUSED","RESTIC_TOOL_UNVERIFIED","RESTIC_PASSWORD_INVALID"].includes(error.message))throw error;throw Error("RESTIC_REMOTE_OPERATION_FAILED");
    }finally{password.fill(0);material?.cleanup();}
  }
  private async readPassword(){try{return Buffer.from(await this.options.password());}catch(error){if(isAccountUnknown(error))throw Error(PASSWORD_ACCOUNT_UNKNOWN);if(this.target)throw Error("RESTIC_PASSWORD_UNAVAILABLE");throw error;}}
  private async execute(args:string[],cwd:string,preparedCredentials?:Readonly<RemoteCredentials>){
    if(this.target?.kind==="sftp")return this.executeSftp(args,cwd,preparedCredentials);
    const s3=this.target?{repository:resticS3Repository(this.target),region:this.target.region,bucketLookup:this.target.bucketLookup,credentials:(preparedCredentials??await this.resolveCredentials()) as Readonly<ResticS3Credentials>}:undefined;
    const password=await this.readPassword();
    try{
      if(!password.length||password.length>4096||password.includes(10)||password.includes(13)||password.includes(0))throw new Error("RESTIC_PASSWORD_INVALID");
      const result=await this.run({args:s3?["--json","--no-cache","-o",`s3.bucket-lookup=${s3.bucketLookup}`,...args]:["--repo",this.options.repository as string,"--json","--no-cache",...args],cwd,password,timeoutMs:this.options.timeoutMs??60000,...(s3?{s3}:{})});
      if(result.lockReleaseUnconfirmed)this.lockReleaseWarnings++;
      if(result.removalUnconfirmed)this.removalWarnings++;
      if(s3&&(typeof result.stdout!=="string"||Buffer.byteLength(result.stdout)>2*1024*1024))throw Error("RESTIC_RESULT_INVALID");return result;
    }catch(error){if(s3&&!(error instanceof Error&&["RESTIC_TOOL_UNVERIFIED","RESTIC_PASSWORD_INVALID",PASSWORD_ACCOUNT_UNKNOWN].includes(error.message)))throw Error("RESTIC_REMOTE_OPERATION_FAILED");throw error;
    }finally{password.fill(0);}
  }
  private lock(){mkdirSync(this.options.workDirectory,{recursive:true,mode:0o700});const lease=acquireDataDirLeaseForProcess(this.options.workDirectory);if(this.target?.kind==="sftp")sweepSshMaterial(this.sshScratch());return lease;}
  private sshScratch(){const directory=this.options.sshDirectory??this.options.workDirectory;if(!isAbsolute(directory)||directory.startsWith("\\\\"))throw new Error("RESTIC_LOCAL_PATH_REQUIRED");return directory;}
  private targetIdentity(){if(!this.target)throw Error("RESTIC_S3_TARGET_REQUIRED");return{remoteRef:this.target.remoteRef,revision:this.target.revision,targetHash:digest(JSON.stringify(this.target))};}
  private targetFile(){return join(this.options.workDirectory,"restic-target.json");}
  private readTarget(){
    try{const stat=lstatSync(this.targetFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>32768)throw Error();const value=targetStateSchema.parse(JSON.parse(readFileSync(this.targetFile(),"utf8"))),identity=this.targetIdentity();if(value.remoteRef!==identity.remoteRef||value.revision!==identity.revision||value.targetHash!==identity.targetHash)throw Error();return value;}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return;throw Error("RESTIC_TARGET_REVIEW_REQUIRED");}
  }
  private saveTarget(value:z.infer<typeof targetStateSchema>){writeFileAtomic(this.targetFile(),JSON.stringify(targetStateSchema.parse(value)),{mode:0o600});}
  /** Read saved connection evidence only. Never opens credentials or a process. */
  connectionStatus(){
    if(!this.target)throw Error("RESTIC_S3_TARGET_REQUIRED");
    const state=this.readTarget();
    const serverCheck=this.readServerCheck();
    return {remoteRef:this.target.remoteRef,revision:this.target.revision,state:state?.state??"disconnected",...(state?.state==="connected"&&state.repositoryId?{repositoryId:state.repositoryId}:{}),...(serverCheck?{serverCheck}:{})};
  }
  private readStoredJournal(rawReceipt:BackupReceipt){
    const receipt=backupReceiptSchema.parse(rawReceipt),file=join(this.options.workDirectory,receipt.jobId+".json");
    let fd:number|undefined;
    try{
      const before=lstatSync(file,{bigint:true});if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size<1n||before.size>32768n)throw Error();
      const same=(s:BigIntStats)=>(["dev","ino","size","mode","mtimeNs","ctimeNs","nlink"]as const).every(key=>s[key]===before[key]);
      fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);if(!same(fstatSync(fd,{bigint:true})))throw Error();const bytes=Buffer.alloc(Number(before.size));let offset=0;
      while(offset<bytes.length){const n=readSync(fd,bytes,offset,bytes.length-offset,offset);if(!n)throw Error();offset+=n;}
      if(!same(fstatSync(fd,{bigint:true}))||!same(lstatSync(file,{bigint:true})))throw Error();
      const prior=journalSchema.parse(JSON.parse(bytes.toString("utf8"))),target=this.readTarget();
      if(!target||target.state!=="connected"||!target.repositoryId||JSON.stringify(prior.input)!==JSON.stringify(receipt)||JSON.stringify(prior.repository)!==JSON.stringify(repositoryBindingSchema.parse({kind:this.targetKind(),...this.targetIdentity(),repositoryId:target.repositoryId})))throw Error();
      if(prior.state==="verified"&&!prior.snapshotId)throw Error();
      return prior;
    }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw Error("RESTIC_JOB_REVIEW_REQUIRED");}
    finally{if(fd!==undefined)closeSync(fd);}
  }
  storedBackupStatus(rawReceipt:BackupReceipt):{state:"not-uploaded"|"needs-review"|"verified";jobId:string;snapshotId?:string;lockRelease?:"unconfirmed"}{
    const receipt=backupReceiptSchema.parse(rawReceipt),prior=this.readStoredJournal(receipt);
    return{state:!prior?"not-uploaded":prior.state==="verified"?"verified":"needs-review",jobId:receipt.jobId,...(prior?.snapshotId?{snapshotId:prior.snapshotId}:{}),...(prior?.lockRelease?{lockRelease:prior.lockRelease}:{})};
  }
  get interrupted(){return this.options.attestationSignal?.aborted===true;}
  private digestArchive(path:string,bytes:number,destination?:string){
    return this.target?runArchiveWorker({path,bytes,destination},this.options.attestationSignal):archiveDigest(path,bytes,destination);
  }
  private requireSpace(bytes:number){
    const fs=statfsSync(this.options.workDirectory);
    if(!(fs.bavail*fs.bsize>=bytes+256*1024**2))throw Error("RESTIC_SPACE_REQUIRED");
  }
  cleanInterruptedCopies(){
    const lease=this.lock();
    try{
      const latest=this.uploadJournals().filter(job=>job.state!=="verified").sort((a,b)=>b.input.verifiedAt-a.input.verifiedAt)[0];
      sweepScratch(this.options.workDirectory,latest&&basename(latest.stage));
    }finally{lease.release();}
  }
  private async verifySnapshot(id:string,receipt:BackupReceipt,stage:string,options?:{expectedPaths?:string[];onVerified?:(directory:string)=>void}):Promise<"snapshot-mismatch"|"restore-mismatch"|undefined>{
    const listed=await this.execute(["snapshots",id],stage);if(listed.code!==0||listed.uncertain)return "snapshot-mismatch";
    const snapshots=JSON.parse(listed.stdout),expectedPaths=[...(options?.expectedPaths??[join(stage,"backup.age"),join(stage,"receipt.json")])].sort();
    if(!Array.isArray(snapshots)||snapshots.length!==1||snapshots[0].id!==id||!snapshots[0].tags?.includes(`murage-job:${receipt.jobId}`)||JSON.stringify([...snapshots[0].paths].sort())!==JSON.stringify(expectedPaths))return "snapshot-mismatch";
    // The verification copy is a full second copy of the archive: it goes once checked, unless the caller (a download) keeps it.
    this.requireSpace(receipt.bytes);
    const restore=mkdtempSync(join(this.options.workDirectory,"restore-"));let kept=false;
    try{
      const restored=await this.execute(["restore",id,"--target",restore,"--verify"],stage);if(restored.code!==0||restored.uncertain)return "restore-mismatch";
      if(JSON.stringify(readdirSync(restore).sort())!==JSON.stringify(["backup.age","receipt.json"]))return "restore-mismatch";
      const receiptText=JSON.stringify(receipt);
      const restoredPath=(name:"backup.age"|"receipt.json",bytes:number)=>{const path=join(restore,name),stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size!==bytes)throw Error();return path;};
      if(await this.digestArchive(restoredPath("backup.age",receipt.bytes),receipt.bytes)!==receipt.sha256||readFileSync(restoredPath("receipt.json",Buffer.byteLength(receiptText)),"utf8")!==receiptText)return "restore-mismatch";
      options?.onVerified?.(restore);
      kept=Boolean(options?.onVerified);
    }finally{if(!kept)rmSync(restore,{recursive:true,force:true});}
  }
  async reconcile(rawReceipt:BackupReceipt,retryMissing=false){
    const receipt=backupReceiptSchema.parse(rawReceipt),lease=this.lock();
    try{
      const repository=await this.connectedRepository(),prior=this.readStoredJournal(receipt);
      if(!prior||JSON.stringify(prior.repository)!==JSON.stringify(repository))throw Error("RESTIC_JOB_REVIEW_REQUIRED");
      if(prior.state==="verified")return{state:"verified",jobId:receipt.jobId,snapshotId:prior.snapshotId};
      const file=join(this.options.workDirectory,receipt.jobId+".json");
      const save=()=>writeFileAtomic(file,JSON.stringify(journalSchema.parse(prior)),{mode:0o600});
      const failed=()=>{prior.state="needs-review";prior.error="snapshot-mismatch";save();return{state:"needs-review",jobId:receipt.jobId};};
      // Stage is private host state, never a caller-supplied working directory.
      if(!isAbsolute(prior.stage)||!samePath(realpathSync.native(this.options.workDirectory),dirname(prior.stage))||!/^capture-[A-Za-z0-9]{6}$/.test(basename(prior.stage))||!samePath(realpathSync.native(prior.stage),prior.stage)||!lstatSync(prior.stage).isDirectory())throw Error("RESTIC_JOB_REVIEW_REQUIRED");
      try{
        const listed=await this.execute(["snapshots","--tag",`murage-job:${receipt.jobId}`],prior.stage);
        if(listed.code!==0||listed.uncertain)return failed();const rows=JSON.parse(listed.stdout);
        if(retryMissing&&Array.isArray(rows)&&!rows.length&&!prior.snapshotId){
          // Reuse only the exact staged ciphertext and receipt, under the same lease.
          const text=JSON.stringify(receipt);
          if(receipt.bytes>(this.options.maxBytes??MAX_BACKUP_BYTES)||await this.digestArchive(join(prior.stage,"backup.age"),receipt.bytes)!==receipt.sha256||
             archiveDigest(join(prior.stage,"receipt.json"),Buffer.byteLength(text))!==digest(text)||
             await this.repositoryId()!==repository.repositoryId)return failed();
          this.requireSpace(receipt.bytes);
          prior.state="uploading";delete prior.error;
          return {...await this.upload(prior,this.lockReleaseWarnings),jobId:receipt.jobId};
        }
        if(!Array.isArray(rows)||rows.length!==1||!snapshotId.safeParse(rows[0]?.id).success||!rows[0]?.tags?.includes(`murage-job:${receipt.jobId}`))return failed();
        const id=rows[0].id as string;
        if(prior.snapshotId&&prior.snapshotId!==id)return failed();
        prior.snapshotId=id;save();
        if(await this.verifySnapshot(id,receipt,prior.stage)||await this.repositoryId()!==repository.repositoryId)return failed();
        prior.state="verified";delete prior.error;save();try{rmSync(prior.stage,{recursive:true,force:true});}catch{/* a verified record stands without its copy */}return{state:"verified",jobId:receipt.jobId,snapshotId:id};
      }catch{return failed();}
    }finally{lease.release();}
  }
  private async repositoryId(credentials?:Readonly<RemoteCredentials>){
    const result=await this.execute(["--no-lock","cat","config"],this.options.workDirectory,credentials);
    if(result.uncertain)throw Error("RESTIC_CONNECT_UNCONFIRMED");if(result.code===10)throw Error("RESTIC_REPOSITORY_MISSING");if(result.code===12)throw Error("RESTIC_WRONG_PASSWORD");if(result.code!==0)throw Error("RESTIC_CONNECT_UNCONFIRMED");
    try{const value=JSON.parse(result.stdout);if(!value||![1,2].includes(value.version))throw Error();return snapshotId.parse(value.id);}catch{throw Error("RESTIC_REPOSITORY_ID_INVALID");}
  }
  private async connectedRepository(){
    const state=this.readTarget();if(!state||state.state!=="connected"||!state.repositoryId)throw Error("RESTIC_CONNECTION_REQUIRED");if(await this.repositoryId()!==state.repositoryId)throw Error("RESTIC_REPOSITORY_CHANGED");return repositoryBindingSchema.parse({kind:this.targetKind(),...this.targetIdentity(),repositoryId:state.repositoryId});
  }
  async connect(){
    if(!this.target)throw Error("RESTIC_S3_TARGET_REQUIRED");const lease=this.lock();try{const prior=this.readTarget(),repositoryId=await this.repositoryId();if(prior?.repositoryId&&prior.repositoryId!==repositoryId)throw Error("RESTIC_REPOSITORY_CHANGED");this.saveTarget({version:1,...this.targetIdentity(),state:"connected",repositoryId});return{connected:true,remoteRef:this.target.remoteRef,revision:this.target.revision,repositoryId};}finally{lease.release();}
  }
  async listBackups(){
    const lease=this.lock();try{
      const repository=await this.connectedRepository();
      const result=await this.execute(["snapshots","--host","murage"],this.options.workDirectory);
      if(result.code!==0||result.uncertain)throw Error("RESTIC_CATALOG_UNCONFIRMED");
      let rows:unknown;try{rows=JSON.parse(result.stdout);}catch{throw Error("RESTIC_CATALOG_INVALID");}
      if(!Array.isArray(rows)||rows.length>1000)throw Error("RESTIC_CATALOG_INVALID");
      const backups:{snapshotId:string;jobId:string;createdAt:number;verified:false}[]=[],seen=new Set<string>();let ignored=0;
      for(const row of rows){
        const parsed=remoteSnapshotSchema.safeParse(row);if(!parsed.success){ignored++;continue;}const value=parsed.data;
        const tags=value.tags.filter(tag=>/^murage-job:[a-f0-9]{64}$/.test(tag));const createdAt=Date.parse(value.time);
        if(tags.length!==1||!Number.isFinite(createdAt)||createdAt<0||JSON.stringify(value.paths.map(file=>basename(file)).sort())!==JSON.stringify(["backup.age","receipt.json"])){ignored++;continue;}
        if(seen.has(value.id))throw Error("RESTIC_CATALOG_INVALID");seen.add(value.id);
        backups.push({snapshotId:value.id,jobId:tags[0].slice("murage-job:".length),createdAt,verified:false});
      }
      if(await this.repositoryId()!==repository.repositoryId)throw Error("RESTIC_REPOSITORY_CHANGED");
      backups.sort((a,b)=>b.createdAt-a.createdAt||a.snapshotId.localeCompare(b.snapshotId));
      return{repositoryId:repository.repositoryId,backups,ignored};
    }finally{lease.release();}
  }
  async downloadBackup(requestedId:string){
    const id=snapshotId.parse(requestedId),lease=this.lock();
    try{
      const repository=await this.connectedRepository();
      const listed=await this.execute(["snapshots",id],this.options.workDirectory);
      if(listed.code!==0||listed.uncertain)throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");
      const rows=JSON.parse(listed.stdout);if(!Array.isArray(rows)||rows.length!==1)throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");
      const summary=remoteSnapshotSchema.parse(rows[0]),tags=summary.tags.filter(tag=>/^murage-job:[a-f0-9]{64}$/.test(tag));
      if(summary.id!==id||tags.length!==1||JSON.stringify(summary.paths.map(file=>basename(file)).sort())!==JSON.stringify(["backup.age","receipt.json"]))throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");
      const dumped=await this.execute(["dump",id,"/receipt.json"],this.options.workDirectory);
      if(dumped.code!==0||dumped.uncertain||Buffer.byteLength(dumped.stdout)>32768)throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");
      const receipt=backupReceiptSchema.parse(JSON.parse(dumped.stdout));
      if(tags[0]!==`murage-job:${receipt.jobId}`||receipt.bytes>(this.options.maxBytes??MAX_BACKUP_BYTES))throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");
      let directory:string|undefined;
      const mismatch=await this.verifySnapshot(id,receipt,this.options.workDirectory,{expectedPaths:summary.paths,onVerified:value=>{directory=value;}});
      if(mismatch||!directory||await this.repositoryId()!==repository.repositoryId)throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");
      return{state:"downloaded-verified" as const,snapshotId:id,repositoryId:repository.repositoryId,archivePath:join(directory,"backup.age"),receiptPath:join(directory,"receipt.json"),receipt};
    }catch{throw Error("RESTIC_DOWNLOAD_UNCONFIRMED");}finally{lease.release();}
  }
  private async maintenanceCredentials(){
    if(!this.target)throw Error("RESTIC_S3_TARGET_REQUIRED");
    // One SFTP key both writes and removes: the server has no narrower grant to separate.
    if(this.target.kind==="sftp")return this.resolveCredentials();
    let maintenance:Readonly<ResticS3Credentials>;
    try{if(typeof this.options.maintenanceCredentials!=="function")throw Error();maintenance=Object.freeze(resticS3CredentialsSchema.parse(await this.options.maintenanceCredentials(this.target)));}catch{throw Error("RESTIC_MAINTENANCE_CREDENTIALS_UNAVAILABLE");}
    if(maintenance.accessKeyId===(await this.resolveCredentials() as Readonly<ResticS3Credentials>).accessKeyId)throw Error("RESTIC_MAINTENANCE_CREDENTIALS_NOT_SEPARATE");
    return maintenance;
  }
  private retentionFile(){return join(this.options.workDirectory,"restic-retention.json");}
  private readRetention(){
    try{const stat=lstatSync(this.retentionFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>128*1024)throw Error();return retentionJournalSchema.parse(JSON.parse(readFileSync(this.retentionFile(),"utf8")));}
    catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");}
  }
  /** Saved maintenance evidence only. Never opens credentials or a process. */
  retentionStatus(){
    const value=this.readRetention();if(!value)return{state:"none" as const};
    return{state:value.state,previewId:value.previewId,removed:value.remove.length,...(value.error?{error:value.error}:{}),...(value.lockRelease?{lockRelease:value.lockRelease}:{})};
  }
  // The host creates a random remoteRef. Bind it to the private control directory outside
  // the archive so even a copy of the settings and journals gets a different mark.
  private installationTag(reference:string){
    const {ino,birthtimeNs}=lstatSync(this.options.workDirectory,{bigint:true});
    const mark=digest([this.target?.remoteRef,reference,ino,birthtimeNs].join(":"));
    return `murage-installation:v2:${mark}`;
  }
  private uploadJournals(){
    mkdirSync(this.options.workDirectory,{recursive:true,mode:0o700});
    return readdirSync(this.options.workDirectory).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).map(name=>{
      try{const file=join(this.options.workDirectory,name),stat=lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>32768)throw Error();const journal=journalSchema.parse(JSON.parse(readFileSync(file,"utf8")));if(name!==journal.jobId+".json"||journal.jobId!==journal.input.jobId)throw Error();return journal;}
      catch{throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");}
    });
  }
  private async retentionPlan(rawPolicy:unknown,rawInput:unknown){
    const value=(rawInput??{}) as {installationRef?:unknown;protectedJobId?:unknown};
    const policy=resticRetentionPolicySchema.safeParse(rawPolicy),installationRef=backupReferenceSchema.safeParse(value.installationRef),protectedJobId=snapshotId.safeParse(value.protectedJobId);
    if(!policy.success||!installationRef.success||!protectedJobId.success)throw Error("RESTIC_RETENTION_POLICY_INVALID");
    const prior=this.readRetention();if(prior&&prior.state!=="complete")throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");
    const journals=this.uploadJournals(),credentials=await this.maintenanceCredentials(),saved=this.readTarget();
    if(!saved||saved.state!=="connected"||!saved.repositoryId)throw Error("RESTIC_CONNECTION_REQUIRED");
    if(await this.repositoryId(credentials)!==saved.repositoryId)throw Error("RESTIC_REPOSITORY_CHANGED");
    const repository=repositoryBindingSchema.parse({kind:this.targetKind(),...this.targetIdentity(),repositoryId:saved.repositoryId});
    const protectedCopy=journals.find(journal=>journal.jobId===protectedJobId.data),protectedSnapshot=protectedCopy?.snapshotId;
    if(protectedCopy?.state!=="verified"||!protectedSnapshot||JSON.stringify(protectedCopy.repository)!==JSON.stringify(repository)||protectedCopy.input.installationRef!==installationRef.data)throw Error("RESTIC_RETENTION_VERIFIED_COPY_REQUIRED");
    const tag=this.installationTag(installationRef.data),protectedTag=`murage-job:${protectedJobId.data}`;
    // Legacy copies contribute only to the displayed total, never to the retention policy.
    const legacy=`murage-installation:${installationRef.data}`,root=realpathSync.native(this.options.workDirectory);
    const older=await this.execute(["--no-lock","snapshots","--host","murage","--tag",legacy],root,credentials);
    if(older.code!==0||older.uncertain)throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");
    const preserved=new Set<string>();
    try{
      for(const row of z.array(retentionRowSchema).parse(JSON.parse(older.stdout)))if(row.tags.includes(legacy))preserved.add(row.id);
    }catch{throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");}
    const verified=new Map<string,string>();
    for(const job of journals){
      if(job.snapshotId&&preserved.has(job.snapshotId))continue;
      if(JSON.stringify(job.repository)!==JSON.stringify(repository))throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");
      if(job.state!=="verified"||!job.snapshotId){
        if(job.input.verifiedAt>=protectedCopy.input.verifiedAt)throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");
      }else if(job.input.installationRef===installationRef.data&&samePath(dirname(job.stage),root)){
        verified.set(job.snapshotId,`murage-job:${job.jobId}`);
      }
    }
    const tags=["--tag",tag];
    const flags=retentionKeys.flatMap(([key,flag])=>policy.data[key]===undefined?[]:[flag,String(policy.data[key])]);
    const listed=await this.execute(["forget","--dry-run","--group-by","host","--host","murage",...tags,"--keep-tag",protectedTag,...flags],this.options.workDirectory,credentials);
    if(listed.code===11)throw Error("RESTIC_REPOSITORY_LOCKED");
    if(listed.code!==0||listed.uncertain)throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");
    let groups:z.infer<typeof retentionGroupsSchema>;
    // Restic prints nothing when no snapshot matches this installation.
    try{groups=listed.stdout.trim()?retentionGroupsSchema.parse(JSON.parse(listed.stdout)):[];}catch{throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");}
    const keep=new Set<string>(),remove=new Set<string>();
    const proven=(item:z.infer<typeof retentionRowSchema>)=>{
      const job=verified.get(item.id);
      return job&&item.tags.length===2&&item.tags.includes(job)&&item.tags.includes(tag);
    };
    for(const group of groups){
      for(const item of group.keep??[]){
        // Restic already counted these rows. Any unproven one could have displaced a verified copy.
        if(!proven(item))throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");
        keep.add(item.id);
      }
      for(const item of group.remove??[]){
        if(item.tags.includes(protectedTag))throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");
        if(proven(item))remove.add(item.id);
        else keep.add(item.id);
      }
    }
    if(remove.size&&!keep.has(protectedSnapshot))throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");
    for(const id of preserved)keep.add(id);
    if(!keep.has(protectedSnapshot)||[...remove].some(id=>keep.has(id)))throw Error("RESTIC_RETENTION_PREVIEW_UNCONFIRMED");
    if(await this.repositoryId(credentials)!==repository.repositoryId)throw Error("RESTIC_REPOSITORY_CHANGED");
    const ids=[...remove].sort(),canonical=Object.fromEntries(retentionKeys.flatMap(([key])=>policy.data[key]===undefined?[]:[[key,policy.data[key]]]));
    const previewId=digest(JSON.stringify({repository,installationRef:installationRef.data,protectedJobId:protectedJobId.data,policy:canonical,remove:ids}));
    return{credentials,repository,installationRef:installationRef.data,tags,previewId,remove:ids,keep:keep.size};
  }
  /** Read-only removal preview using separate maintenance credentials. */
  async previewRetention(policy:unknown,input:unknown){
    const lease=this.lock();
    try{
      const warnings=this.lockReleaseWarnings,plan=await this.retentionPlan(policy,input);
      return{previewId:plan.previewId,repositoryId:plan.repository.repositoryId,remove:plan.remove,keep:plan.keep,...(this.lockReleaseWarnings>warnings?{lockRelease:"unconfirmed" as const}:{})};
    }finally{lease.release();}
  }
  /** Removes exactly an owner-approved preview. Drift deletes nothing; any failure needs review without retry. */
  async applyRetention(policy:unknown,input:unknown,approvedPreviewId:unknown){
    if(!snapshotId.safeParse(approvedPreviewId).success)throw Error("RESTIC_RETENTION_PREVIEW_CHANGED");
    const lease=this.lock();
    try{
      const warnings=this.lockReleaseWarnings,removals=this.removalWarnings,plan=await this.retentionPlan(policy,input);
      if(plan.previewId!==approvedPreviewId)throw Error("RESTIC_RETENTION_PREVIEW_CHANGED");
      if(!plan.remove.length)return{state:"nothing-to-remove" as const,previewId:plan.previewId,removed:0};
      const journal:z.infer<typeof retentionJournalSchema>={version:1,previewId:plan.previewId,repositoryId:plan.repository.repositoryId,installationRef:plan.installationRef,remove:plan.remove,state:"forgetting"};
      const save=()=>{if(this.lockReleaseWarnings>warnings)journal.lockRelease="unconfirmed";writeFileAtomic(this.retentionFile(),JSON.stringify(retentionJournalSchema.parse(journal)),{mode:0o600});};
      const project=()=>({state:journal.state,previewId:journal.previewId,removed:journal.remove.length,...(journal.error?{error:journal.error}:{}),...(journal.lockRelease?{lockRelease:journal.lockRelease}:{})});
      const fail=(error:NonNullable<typeof journal.error>)=>{journal.state="needs-review";journal.error=error;save();return project();};
      save();
      try{
        const forgot=await this.execute(["forget",...plan.remove],this.options.workDirectory,plan.credentials);
        if(forgot.code===11)return fail("repository-locked");
        if(forgot.code!==0||forgot.uncertain||this.removalWarnings>removals)return fail("forget-failed");
        const listed=await this.execute(["snapshots","--host","murage",...plan.tags],this.options.workDirectory,plan.credentials);
        const rows:unknown=listed.code===0&&!listed.uncertain?JSON.parse(listed.stdout):undefined;
        if(!Array.isArray(rows)||rows.some(row=>plan.remove.includes((row as {id?:string})?.id??"")))return fail("forget-failed");
        journal.state="pruning";save();
        const pruned=await this.execute(["prune"],this.options.workDirectory,plan.credentials);
        if(pruned.code===11)return fail("repository-locked");
        if(pruned.code!==0||pruned.uncertain||this.removalWarnings>removals)return fail("prune-failed");
        journal.state="complete";save();return project();
      }catch{return fail("operation-failed");}
    }finally{lease.release();}
  }
  /** Explicit owner acknowledgement of failed or interrupted maintenance.
   * Holding the operation lease proves an unfinished journal is not active;
   * preserve its original phase in the archive and never replay its commands. */
  clearRetentionReview(previewId:unknown){
    const lease=this.lock();
    try{
      const prior=this.readRetention();if(!prior||!["needs-review","forgetting","pruning"].includes(prior.state)||prior.previewId!==previewId)throw Error("RESTIC_RETENTION_REVIEW_REQUIRED");
      renameSync(this.retentionFile(),join(this.options.workDirectory,`restic-retention-reviewed-${Date.now()}.json`));return{state:"none" as const};
    }finally{lease.release();}
  }
  /** Reads the SFTP server's host key for the owner to compare. Trusts nothing. */
  async scanServerIdentity(){
    if(this.target?.kind!=="sftp")throw Error("RESTIC_SFTP_TARGET_REQUIRED");const tools=this.sshTools(),lease=this.lock();
    try{return await scanHostKey(tools,this.target,this.sshScratch());}finally{lease.release();}
  }
  /** "Test connection": opens the repository, or creates it when there is none.
   * SFTP first proves the pinned identity, the key and a writable folder, and
   * creates a repository only in an empty folder. S3 creates one only through
   * the host's initialization guard. Nothing is uploaded. */
  async prepareRepository(){
    if(!this.target)throw Error("RESTIC_S3_TARGET_REQUIRED");const target=this.target,lease=this.lock();
    try{
      const prior=this.readTarget(),credentials=await this.resolveCredentials();let folder:Awaited<ReturnType<typeof probeSftpFolder>>|undefined;
      if(target.kind==="sftp"){
        const tools=this.sshTools(),material=writeSshMaterial(this.sshScratch(),target,resticSftpCredentialsSchema.parse(credentials));
        try{folder=await (this.options.probeFolder??probeSftpFolder)({ssh:tools.ssh,args:sftpSshArguments(target,material),folder:target.folder,cwd:this.sshScratch(),timeoutMs:this.options.timeoutMs??60000});}
        catch(error){if(error instanceof Error)this.recordServerCheck(error.message);throw error;}
        finally{material.cleanup();}
        if(folder==="other-files")throw Error("RESTIC_SFTP_FOLDER_NOT_EMPTY");
      }
      let repositoryId:string,created=false;
      try{repositoryId=await this.repositoryId(credentials);}
      catch(error){
        if(!(error instanceof Error)||error.message!=="RESTIC_REPOSITORY_MISSING")throw error;
        if(target.kind==="s3"){
          if(typeof this.options.authorizeInitialization!=="function")throw Error("RESTIC_INITIALIZATION_GUARD_REQUIRED");
          try{await this.options.authorizeInitialization({target,credentials:credentials as Readonly<ResticS3Credentials>});}catch{throw Error("RESTIC_INITIALIZATION_REFUSED");}
        }else if(folder!=="empty")throw Error("RESTIC_SFTP_FOLDER_NOT_EMPTY");
        const state:z.infer<typeof targetStateSchema>={version:1,...this.targetIdentity(),state:"initializing"};this.saveTarget(state);
        try{const result=await this.execute(["init","--repository-version","2"],this.options.workDirectory,credentials);if(result.code!==0||result.uncertain)throw Error();repositoryId=await this.repositoryId(credentials);}
        catch(failure){this.saveTarget({...state,state:"needs-review"});if(failure instanceof Error&&(failure.message.startsWith("RESTIC_SFTP_")||failure.message===PASSWORD_ACCOUNT_UNKNOWN))throw failure;throw Error("RESTIC_INIT_UNCONFIRMED");}
        created=true;
      }
      if(prior?.repositoryId&&prior.repositoryId!==repositoryId)throw Error("RESTIC_REPOSITORY_CHANGED");
      this.saveTarget({version:1,...this.targetIdentity(),state:"connected",repositoryId});this.clearServerCheck();
      return{connected:true as const,created,remoteRef:target.remoteRef,revision:target.revision,repositoryId};
    }finally{lease.release();}
  }
  async initialize(){const lease=this.lock();try{
    if(!this.target){try{lstatSync(this.options.repository as string);throw new Error("RESTIC_REPOSITORY_EXISTS");}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}const result=await this.execute(["init","--repository-version","2"],this.options.workDirectory);if(result.code!==0||result.uncertain)throw new Error("RESTIC_INIT_UNCONFIRMED");return {initialized:true};}
    if(this.target.kind!=="s3")throw Error("RESTIC_S3_TARGET_REQUIRED");
    if(typeof this.options.authorizeInitialization!=="function")throw Error("RESTIC_INITIALIZATION_GUARD_REQUIRED");
    if(this.readTarget())throw Error("RESTIC_TARGET_REVIEW_REQUIRED");const credentials=await this.resolveCredentials();
    // This host function must establish existing bucket/restricted credentials.
    // Its availability is not evidence that a real provider guard is deployed.
    try{await this.options.authorizeInitialization({target:this.target,credentials:credentials as Readonly<ResticS3Credentials>});}catch{throw Error("RESTIC_INITIALIZATION_REFUSED");}
    try{await this.repositoryId(credentials);throw Error("RESTIC_REPOSITORY_EXISTS");}catch(error){if(!(error instanceof Error)||error.message!=="RESTIC_REPOSITORY_MISSING")throw error;}
    const state:z.infer<typeof targetStateSchema>={version:1,...this.targetIdentity(),state:"initializing"};this.saveTarget(state);
    try{const result=await this.execute(["init","--repository-version","2"],this.options.workDirectory,credentials);if(result.code!==0||result.uncertain)throw Error();const repositoryId=await this.repositoryId(credentials);this.saveTarget({...state,state:"connected",repositoryId});return{initialized:true,remoteRef:this.target.remoteRef,revision:this.target.revision,repositoryId};}catch(failure){this.saveTarget({...state,state:"needs-review"});if(isAccountUnknown(failure))throw Error(PASSWORD_ACCOUNT_UNKNOWN);throw Error("RESTIC_INIT_UNCONFIRMED");}
  }finally{lease.release();}}
  async store(archivePath:string,rawReceipt:BackupReceipt){
    const receipt=backupReceiptSchema.parse(rawReceipt),lease=this.lock();
    const journal=join(this.options.workDirectory,receipt.jobId+".json"),warnings=this.lockReleaseWarnings;
    try{
      const repository=this.target?await this.connectedRepository():undefined;
      const publicIdentity=repository?{remoteRef:repository.remoteRef,revision:repository.revision,repositoryId:repository.repositoryId,jobId:receipt.jobId,archiveSha256:receipt.sha256}:{};
      try{
        const stat=lstatSync(journal);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>32768)throw Error();
        const prior=journalSchema.parse(JSON.parse(readFileSync(journal,"utf8")));if(JSON.stringify(prior.input)!==JSON.stringify(receipt)||JSON.stringify(prior.repository)!==JSON.stringify(repository))throw Error();
        if(prior.state==="uploading"){prior.state="needs-review";prior.error="upload-uncertain";writeFileAtomic(journal,JSON.stringify(prior),{mode:0o600});}
        return {state:prior.state,snapshotId:prior.snapshotId,error:prior.error,...(prior.lockRelease?{lockRelease:prior.lockRelease}:{}),...publicIdentity};
      }catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw new Error("RESTIC_JOB_REVIEW_REQUIRED");}
      if(!isAbsolute(archivePath)||!basename(archivePath).endsWith(".age"))throw new Error("RESTIC_VERIFIED_ARCHIVE_REQUIRED");
      const before=lstatSync(archivePath);if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size!==receipt.bytes||before.size>(this.options.maxBytes??MAX_BACKUP_BYTES))throw new Error("RESTIC_VERIFIED_ARCHIVE_REQUIRED");
      if(this.target)sweepScratch(this.options.workDirectory);
      this.requireSpace(2*receipt.bytes);
      const stage=realpathSync.native(mkdtempSync(join(this.options.workDirectory,"capture-")));
      try{
        if(await this.digestArchive(archivePath,receipt.bytes,join(stage,"backup.age"))!==receipt.sha256)throw Error("RESTIC_ARCHIVE_CHANGED");
        writeFileSync(join(stage,"receipt.json"),JSON.stringify(receipt),{flag:"wx",mode:0o600});
      }catch{rmSync(stage,{recursive:true,force:true});throw Error("RESTIC_ARCHIVE_CHANGED");}
      const state:z.infer<typeof journalSchema>={version:1,jobId:receipt.jobId,input:receipt,stage,state:"uploading",...(repository?{repository}:{})};
      try{return await this.upload(state,warnings);}
      catch(error){rmSync(stage,{recursive:true,force:true});throw error;}
    }finally{lease.release();}
  }
  private async upload(state:z.infer<typeof journalSchema>,warnings:number){
      const {input:receipt,stage,repository}=state,journal=join(this.options.workDirectory,receipt.jobId+".json");
      const publicIdentity=repository?{remoteRef:repository.remoteRef,revision:repository.revision,repositoryId:repository.repositoryId,jobId:receipt.jobId,archiveSha256:receipt.sha256}:{};
      const save=()=>writeFileAtomic(journal,JSON.stringify(journalSchema.parse(state)),{mode:0o600});save();
      const released=()=>{if(this.lockReleaseWarnings>warnings)state.lockRelease="unconfirmed";return state.lockRelease?{lockRelease:state.lockRelease}:{};};
      const fail=(error:NonNullable<typeof state.error>)=>{state.state="needs-review";state.error=error;const lock=released();save();return {state:state.state,snapshotId:state.snapshotId,error,...lock,...publicIdentity};};
      try{
        const uploaded=await this.execute(["backup","--host","murage","--tag",`murage-job:${receipt.jobId}`,"--tag",this.installationTag(receipt.installationRef),"backup.age","receipt.json"],stage);
        if(uploaded.code!==0||uploaded.uncertain)return fail(uploaded.code===3?"incomplete":uploaded.code===11?"repository-locked":uploaded.code===12?"wrong-password":"upload-uncertain");
        const summaries=uploaded.stdout.trim().split("\n").flatMap(line=>{try{const row=JSON.parse(line);return row.message_type==="summary"?[row]:[];}catch{return [];}});
        const id=snapshotId.safeParse(summaries.at(-1)?.snapshot_id);if(!id.success)return fail("upload-uncertain");state.snapshotId=id.data;save();
        const mismatch=await this.verifySnapshot(id.data,receipt,stage);if(mismatch)return fail(mismatch);
        if(repository&&await this.repositoryId()!==repository.repositoryId)return fail("snapshot-mismatch");
        state.state="verified";const lock=released();save();
        // The upload stage is a full second copy of the archive: once the snapshot is verified it has no further use.
        try{rmSync(stage,{recursive:true,force:true});}catch{/* the verified record stands without a copy removal */}
        return {state:state.state,snapshotId:id.data,...lock,...publicIdentity};
      }catch{return fail("operation-failed");}
  }
}
export {runArchiveWorker};
export { resolveSshTools } from "./backup-sftp.ts";
