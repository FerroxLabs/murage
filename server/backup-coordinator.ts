import "../shared/win-hide-child-process.mjs";
import { liveBackupBytes } from "./backup-live-size.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, accessSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { acquireDataDirLeaseForProcess } from "./data-dir-lease.ts";
import { syncParentDirectory, writeFileAtomic } from "./atomic.ts";
import { canonicalUpdateDescriptor, parseUpdateCandidate, type UpdateCandidate } from "../shared/update-candidate.mjs";
import { BACKUP_CAPTURE_CODES, BACKUP_CAPTURE_STAGES, delayForStops, captureFailureObject, captureFailurePath, reviewCaptureFailure, skippedDisplayPath } from "../shared/backup-capture-failure.mjs";
import { BACKUP_SKIP_REASONS } from "../shared/backup-limits.ts";
import { RECOVERED_ROWS } from "../shared/backup-skipped.mjs";
import { backupScheduleSchema, backupReceiptSchema, backupReferenceSchema, backupHandoffSchema, backupClosedResultSchema, latestBackupOccurrence, nextBackupOccurrence, type BackupClosedResult, type BackupHandoff, type BackupSchedule, type BackupReceipt } from "../shared/backup-schedule.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Closed sets, shared with the desktop host and both pages that show them. */
const captureStages = new Set<string>([...BACKUP_CAPTURE_STAGES, "unknown"]);
const captureCodes = new Set<string>([...BACKUP_CAPTURE_CODES, "UNKNOWN_CAPTURE_FAILURE"]);
const captureFailureSchema = z.object({
  stage: z.string().refine(value => captureStages.has(value)),
  code: z.string().refine(value => captureCodes.has(value)),
  /** The item inside the data folder the refusal is about (audit A-01). */
  path: z.string().max(1024).refine(value => captureFailurePath(value) === value).optional(),
  object: z.object({ type: z.string(), name: z.string() }).strict().refine(value => !!captureFailureObject("DATABASE_SCHEMA_UNSUPPORTED", value)).optional(),
  at: z.number().int().nonnegative().optional(),
  /** A daily backup that waited its whole day and was replaced unrun (H10-3). */
  job: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
const handoffFailureSchema = captureFailureSchema.pick({stage:true,code:true}).extend({
  job: z.string().regex(/^[a-f0-9]{64}$/),
  handoff: backupHandoffSchema.shape.id,
}).strict();
const failureMarkerPhases = new Set(["handoff-armed","offline-claimed","capturing","needs-review"]);
/** What the last verified backup left out (audit A-01), in its own file for
 * the same reason as the failure note: an older build never opens it. */
const skippedSchema = z.object({
  jobId: z.string().regex(/^[a-f0-9]{64}$/),
  // 0 is an answer: the worker said that nothing was left out. No file means that nobody knows.
  count: z.number().int().nonnegative(),
  ownerCount: z.number().int().nonnegative().optional(),
  items: z.array(z.object({ path: z.string().min(1).max(1024).refine(value => skippedDisplayPath(value) === value), reason: z.enum([...BACKUP_SKIP_REASONS, RECOVERED_ROWS, "vm-workspace"]) }).strict()).max(50),
  bots: z.record(z.string().max(160), z.string().max(80)),
}).strict().refine(value => value.count > 0 || value.items.length === 0);
export type BackupSkipped = z.infer<typeof skippedSchema>;
/** How the first run's backup step ended (Settings L5): a checked backup, or
 * the person's own choice to keep backups off. Written by the desktop host
 * only, in its own file for the same reason as the failure note. It is never
 * an answer by itself: "verified" is re-derived from the current receipt and
 * the current folder and key every time it is read. A "verified" record names the receipt and the
 * folder and key it was checked against. */
const firstRunSchema = z.discriminatedUnion("state", [
  z.object({ version: z.literal(1), state: z.literal("verified"), at: z.number().int().nonnegative(), jobId: z.string().regex(/^[a-f0-9]{64}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/), installationRef: backupReferenceSchema, destinationRef: backupReferenceSchema, recoveryRef: backupReferenceSchema }).strict(),
  z.object({ version: z.literal(1), state: z.literal("off"), at: z.number().int().nonnegative() }).strict(),
]);
export type BackupFirstRun = z.infer<typeof firstRunSchema>;
/** Started, by whom when no backup job came of it yet; or succeeded, with the file. `n` only counts up; no clock is compared. */
const attemptN = { version: z.literal(1), n: z.number().int().positive() }, jobId = z.string().regex(/^[a-f0-9]{64}$/);
const attemptSchema = z.discriminatedUnion("state", [
  z.object({ ...attemptN, state: z.literal("started"), job: jobId.optional(), closed: z.literal(true).optional() }).strict(),
  z.object({ ...attemptN, state: z.literal("succeeded"), job: jobId, bytes: z.number().int().positive(), sha256: jobId, occurrence: z.string().max(200) }).strict(),
]);
type Attempt = z.infer<typeof attemptSchema>;
const jobSchema = z.object({ id:z.string().regex(/^[a-f0-9]{64}$/), occurrence:z.string().max(200), revision:z.number().int().nonnegative(), scheduledAt:z.number().int().nonnegative(),
  phase:z.enum(["due","waiting-idle","waiting-backup-mode","claiming","capturing","local-verified","skipped","needs-review","handoff-prepared","handoff-armed","offline-claimed","return-pending","returned","install-requested","upgrade-complete","upgrade-cancelled"]),
  handoff:backupHandoffSchema.optional(),
  attemptAt:z.number().int().nonnegative().optional(), error:z.enum(["interrupted","capture-unconfirmed","receipt-mismatch","cancelled","duration-exceeded","catchup-expired","idle-release-unconfirmed","references-unavailable"]).optional(), receipt:backupReceiptSchema.optional(),
}).strict();
const candidateIdSchema = z.string().regex(/^update-[a-f0-9]{64}$/);
const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);
const installerOfferSchema = z.object({handoffId:backupHandoffSchema.shape.id,candidateId:candidateIdSchema,version:versionSchema,reason:z.literal("install-requested"),at:z.number().int().nonnegative()}).strict();
const landedHopSchema = z.object({version:versionSchema,automaticSpent:z.boolean(),explicitCount:z.number().int().nonnegative().safe(),explicitActionIds:z.array(z.uuid())}).strict().refine(hop => hop.explicitActionIds.length === hop.explicitCount && new Set(hop.explicitActionIds).size === hop.explicitCount);
const landedHopsSchema = z.record(candidateIdSchema,landedHopSchema);
/** HB (settings v10): the schedule changes this coordinator committed, newest last. They live in their own file, written BEFORE the state save and counted only up to
 *  the saved revision, so a build older than this one still reads the strict state file (a new key there made v1.0.20 answer BACKUP_COORDINATOR_STATE_INVALID after a rollback). */
const CHANGE_RECEIPTS_MAX=32;
const changeIdSchema=z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const changeReceiptSchema=z.object({changeId:changeIdSchema,revision:z.number().int().nonnegative(),at:z.number().int().nonnegative(),input:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
const changeReceiptsFileSchema=z.object({version:z.literal(1),receipts:z.array(changeReceiptSchema).max(CHANGE_RECEIPTS_MAX)}).strict();
const stateSchema = z.object({ version:z.literal(1),revision:z.number().int().nonnegative(),configuredAt:z.number().int().nonnegative(),schedule:backupScheduleSchema,
  installerOffer:installerOfferSchema.optional(),landedHops:landedHopsSchema.optional(),
  job:jobSchema.optional(),seen:z.array(z.string().max(200)).max(256),watermark:z.number().int().nonnegative(),lastVerified:backupReceiptSchema.optional(),lastClosedResult:backupClosedResultSchema.optional(),
}).strict();
type State = z.infer<typeof stateSchema> & {offerInvalid?:true;hopsInvalid?:true};
/** The coordinator state exactly as last written durably (1.0.9 Sentinel: health/backup-status.ts projects it). */
export type BackupCommittedState = Readonly<State>;
type Job = z.infer<typeof jobSchema>;
const waitingPhases:Job["phase"][]=["due","waiting-idle","waiting-backup-mode"];
/** Phases in which a capture is under way or about to take the installation offline (a restore must not arm). */
const busyPhases=new Set<string>(["claiming","capturing","handoff-prepared","handoff-armed","offline-claimed"]);
const settledPhases:Job["phase"][]=["local-verified","skipped","returned","upgrade-complete","upgrade-cancelled"];
/** A user-requested backup is named by its revision, so a changed schedule
 * never inherits one. It is only ever started by the request that made it. */
const manualJob=(s:State,job=s.job)=>Boolean(job&&job.revision===s.revision&&job.occurrence.startsWith(`${s.revision}:manual:`));
/** Manual runs do not need the daily time, but they need every reference and
 * budget an enabled schedule must name. */
const manualReady=(schedule:BackupSchedule)=>backupScheduleSchema.safeParse({...schedule,enabled:true}).success;
export interface BackupCaptureRequest { jobId:string; installationRef:string; destinationRef:string; recoveryRef:string; selectionHash:string; selection:NonNullable<BackupSchedule["selection"]>; maxBytes:number; maxDurationMs:number }
// Recognize only the complete historical file format; malformed history blocks admission.
const historicalWaitSchema=z.object({
  version:z.literal(1),jobId:z.string().regex(/^[a-f0-9]{64}$/),waiting:z.boolean(),
  wait:z.object({cause:z.enum(["space","drive","busy","interrupted"]),code:z.string().refine(value=>captureCodes.has(value)),
    requiredBytes:z.number().int().positive().optional(),neededBytes:z.number().int().positive().optional(),
    since:z.number().int().nonnegative(),nextAt:z.number().int().nonnegative(),attempts:z.number().int().nonnegative().max(100000),
  }).strict(),
}).strict();
const count = z.number().finite().nonnegative();
const retries = (job:Job) => Number(/:retry:([1-9][0-9]*)$/.exec(job.occurrence)?.[1]??0);
const baseOf = (occurrence:string) => occurrence.replace(/:retry:[1-9][0-9]*$/, "");
const waitSchema=z.object({jobId:z.string().regex(/^[a-f0-9]{64}$/),base:z.string().min(1).max(200),cause:z.enum(["space","drive","busy","interrupted"]),code:z.string().min(1).max(80),drive:z.enum(["backup","data"]).nullable(),nextAt:count}).strict();
const historySchema=z.object({installationRef:backupReferenceSchema,revision:z.number().int().nonnegative(),base:z.string().min(1).max(200),since:count,stops:z.number().int().nonnegative(),lastStoppedJobId:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
const roomSchema=z.object({destinationRef:backupReferenceSchema,at:count,layout:z.enum(["shared","split","unknown"]),mode:z.enum(["pinned","either"]),floors:z.object({backup:count.nullable().optional(),data:count.nullable().optional(),shared:count.nullable().optional()}).strict().refine(v=>Object.keys(v).length>0)}).strict();
const sideSchema=z.object({version:z.literal(2),wait:waitSchema.optional(),history:historySchema.optional(),room:roomSchema.optional()}).strict().refine(v=>!v.wait||(!!v.history&&v.wait.base===v.history.base));
type Side = z.infer<typeof sideSchema>;
type WaitInput = Pick<z.infer<typeof waitSchema>,"cause"|"code"|"drive">;
type SideRead = {kind:"valid";value:Side}|{kind:"missing"|"ignoredHistorical"|"invalid"|"unavailable"};
type EffectiveJob = Omit<Job,"phase"> & {phase:Job["phase"]|"waiting"};
export type SideWriteOutcome = "not-replaced"|"replaced-sync-pending"|"durable";
interface Lease { release(): void }
interface Options {
  stateDirectory:string; now?:()=>number; acquire?:()=>Lease;
  onSideWritten?:()=>void;
  sideSync?:(file:string)=>void;
  sideWrite?:typeof writeFileAtomic;
  /** True while a restore job is open: a manual backup is refused restore_finishing. */
  restoreWindow?:()=>boolean;
  claimIdle?:(request:BackupCaptureRequest,signal:AbortSignal)=>Promise<{state:"busy"|"backup-mode-required"}|{state:"claimed";release:()=>Promise<void>}>;
  captureOffline?:(request:BackupCaptureRequest,signal:AbortSignal)=>Promise<BackupReceipt>;
  /** Told after each durable save, with what was saved (1.0.9 Sentinel's backup status manifest). Its result and any
   *  throw are ignored: an observer never changes a backup. */
  onCommitted?:(state:BackupCommittedState)=>void;
}
/** Local coordination only. No scheduling timer, OS task, restic or production idle gate. */
export class BackupCoordinator {
  private options:Options;
  private running?:Promise<ReturnType<BackupCoordinator["status"]>>;
  private controller?:AbortController;
  constructor(options:Options){this.options=options;}
  liveBackupBytes = liveBackupBytes;
  private now(){return this.options.now?.()??Date.now();}
  private file(){return join(this.options.stateDirectory,"backup-coordinator.json");}
  private readRaw():State {
    try {
      const stat=lstatSync(this.file());if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>128*1024)throw Error();
      const raw=JSON.parse(readFileSync(this.file(),"utf8"));
      const full=stateSchema.safeParse(raw);if(full.success)return full.data;
      if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error();
      const projection={...raw};let offerInvalid:true|undefined,hopsInvalid:true|undefined;
      if(Object.hasOwn(raw,"installerOffer")&&!installerOfferSchema.safeParse(raw.installerOffer).success){delete projection.installerOffer;offerInvalid=true;}
      if(Object.hasOwn(raw,"landedHops")&&!landedHopsSchema.safeParse(raw.landedHops).success){delete projection.landedHops;hopsInvalid=true;}
      return {...stateSchema.parse(projection),...(offerInvalid?{offerInvalid}:{}),...(hopsInvalid?{hopsInvalid}:{})};
    } catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return {version:1,revision:0,configuredAt:0,schedule:backupScheduleSchema.parse({}),seen:[],watermark:0};throw new Error("BACKUP_COORDINATOR_STATE_INVALID");}
  }
  /** SR08: a state file this build cannot read (a newer build's key or phase after a step back, or damage) never traps every start in Backup mode.
   *  It is kept beside as backup-coordinator.unreadable-<time>.json; each top-level field this build can read is kept, and a job it cannot use is
   *  shown as needing review. When the file cannot be kept beside, the start stays blocked.
   *  `moved`: an earlier start moved the path beside and was killed before its save; only the review is saved now. */
  private setAsideState(moved=false){
    let raw:Record<string,unknown>={},regular=false;
    try{
      // Read only what readRaw would read: a FIFO, link, device or oversized file is never parsed (a FIFO read would block the start).
      const stat=lstatSync(this.file());regular=stat.isFile();
      if(regular&&stat.nlink===1&&stat.size<=128*1024){const value=JSON.parse(readFileSync(this.file(),"utf8"));if(value&&typeof value==="object"&&!Array.isArray(value))raw=value;}
    }catch{/* Nothing readable to keep. */}
    const aside=moved?undefined:this.asideName("backup-coordinator");
    // A regular file is copied beside and then replaced by the save: a crash or a failed save leaves it in place for the next start.
    // Anything else (a FIFO, a link, a directory) holds no state to copy and is moved beside unread.
    if(aside&&regular)copyFileSync(this.file(),aside,fsConstants.COPYFILE_EXCL);else if(aside)renameSync(this.file(),aside);
    const kept:Record<string,unknown>={version:1,revision:0,configuredAt:0,schedule:backupScheduleSchema.parse({}),seen:[],watermark:0};
    for(const [key,field] of Object.entries(stateSchema.shape))if(key!=="job"&&key!=="version"&&Object.hasOwn(raw,key)&&field.safeParse(raw[key]).success)kept[key]=raw[key];
    const job=raw.job&&typeof raw.job==="object"?jobSchema.safeParse({...raw.job,phase:"needs-review",error:"interrupted",handoff:undefined}):undefined;
    kept.job=job?.success?job.data:this.reviewJob(kept.revision as number);
    try{this.save(stateSchema.parse(kept),true);}
    catch(error){
      // A moved path goes back when the save wrote nothing in its place, so the next start sets it aside again; a copy is always kept.
      if(aside&&!regular&&!existsSync(this.file()))try{renameSync(aside,this.file());}catch{/* The start stays blocked either way. */}
      throw error;
    }
  }
  /** SR08 (ASTRA n4:21404): a save always leaves the state file in place and a regular file is only ever copied beside, so a missing state
   *  file next to a moved path (FIFO, link, directory) means a start was killed between that move and its save. */
  private setAsideInterrupted(){
    try{lstatSync(this.file());return false;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")return false;}
    return readdirSync(this.options.stateDirectory).some(name=>/^backup-coordinator\.unreadable-\d+(-\d+)?\.json$/.test(name)&&!lstatSync(join(this.options.stateDirectory,name)).isFile());
  }
  /** SR08: what the owner sees after a file was set aside and no job of its own could be kept: a backup that needs review. */
  private reviewJob(revision:number):Job{const at=this.now();return {id:hash(["set-aside",at]),occurrence:`set-aside:${at}`,revision,scheduledAt:at,phase:"needs-review",error:"interrupted"};}
  /** SR08 (MAIN-RULING n4:21291): at the start only, a backup-wait.json this build cannot use is moved beside unread as
   *  backup-wait.unreadable-<time>.json and the job is shown as needing review; it never continues a wait, a handoff or a run.
   *  When the file cannot be moved, or reading it failed (EIO, EACCES), the start stays blocked. Other entry points keep refusing it. */
  private setAsideWait(){renameSync(this.sideFile(),this.asideName("backup-wait"));}
  /** A name no earlier set-aside used (a kept copy from a failed start, or two starts in one clock tick, is never overwritten). */
  private asideName(stem:string){
    const at=this.now();let name=join(this.options.stateDirectory,`${stem}.unreadable-${at}.json`);
    for(let n=1;existsSync(name);n++)name=join(this.options.stateDirectory,`${stem}.unreadable-${at}-${n}.json`);
    return name;
  }
  private requireWritable(s:State){if(s.offerInvalid||s.hopsInvalid)throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");}
  private sideFile(){return join(this.options.stateDirectory,"backup-wait.json");}
  private readSide():SideRead {
    try{
      const stat=lstatSync(this.sideFile());
      if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>128*1024)return {kind:"invalid"};
      const text=readFileSync(this.sideFile(),"utf8");let value;
      try{value=JSON.parse(text);}catch{return {kind:"invalid"};}
      if(historicalWaitSchema.safeParse(value).success)return {kind:"ignoredHistorical"};
      const parsed=sideSchema.safeParse(value);return parsed.success?{kind:"valid",value:parsed.data}:{kind:"invalid"};
    }catch(error){return {kind:(error as NodeJS.ErrnoException).code==="ENOENT"?"missing":"unavailable"};}
  }
  private readContext(){
    const raw=this.readRaw(),read=this.readSide();
    if(read.kind==="invalid"||read.kind==="unavailable")throw Error("BACKUP_WAIT_STATE_UNAVAILABLE");
    const side:Side=read.kind==="valid"?read.value:{version:2};
    const h=side.history,j=raw.job;
    const matches=!!h&&!!j&&h.installationRef===raw.schedule.installationRef&&h.revision===raw.revision&&h.base===baseOf(j.occurrence);
    // This is the sole applicability predicate, including torn pre-run states.
    const wait=matches&&side.wait?.jobId===j?.id&&side.wait?.base===baseOf(j!.occurrence)&&j!.phase!=="needs-review"?side.wait:undefined;
    // A drive check or timed retry written under a future clock must not wait for that year.
    if(wait&&wait.nextAt>this.now()+delayForStops(h!.stops))wait.nextAt=0;
    const history=matches&&(!!wait||["due","waiting-idle","waiting-backup-mode","handoff-prepared","handoff-armed","offline-claimed","claiming","capturing"].includes(j!.phase))?h:undefined;
    const room=side.room&&side.room.destinationRef===raw.schedule.destinationRef&&!(raw.lastVerified?.destinationRef===side.room.destinationRef&&raw.lastVerified.verifiedAt>=side.room.at)?side.room:undefined;
    const effective:EffectiveJob|undefined=j?{...structuredClone(j),...(wait?{phase:"waiting" as const,handoff:undefined,error:undefined}:{})}:undefined;
    return {raw,side,wait,history,room,effective,live:!!(wait||history||room)};
  }
  private read(){return this.readContext().raw;}
  private settle(raw:State){if(raw.job){raw.job.phase="skipped";raw.job.error="catchup-expired";delete raw.job.handoff;}}
  private synchronize(){const c=this.readContext();if(c.live)try{(this.options.sideSync??syncParentDirectory)(this.sideFile());}catch(error){throw Object.assign(Error("BACKUP_WAIT_STATE_UNAVAILABLE"),{cause:error});}return c;}
  private commitWait(raw:State,side:Side){
    let outcome:SideWriteOutcome="not-replaced";
    try{(this.options.sideWrite??writeFileAtomic)(this.sideFile(),JSON.stringify(sideSchema.parse(side)),{mode:0o600,syncDir:false});}
    catch(error){throw Object.assign(Error("BACKUP_WAIT_NOT_REPLACED"),{outcome,cause:error});}
    outcome="replaced-sync-pending";
    try{(this.options.sideSync??syncParentDirectory)(this.sideFile());outcome="durable";}catch{/* Installed record owns the wait; admission must synchronize it. */}
    this.options.onSideWritten?.();
    if(outcome==="durable")try{this.settle(raw);this.save(raw);}catch{/* A complete side record remains authoritative. */}
    return {outcome,committed:true as const};
  }
  private waitWrite(jobId:string,input:WaitInput,stopped:boolean,room?:z.infer<typeof roomSchema>){
    const lease=this.lease();try{
      const c=this.readContext(),s=c.raw,j=s.job;
      if(j?.id!==jobId||j.revision!==s.revision)throw Error("BACKUP_HANDOFF_CHANGED");
      if(c.wait&&(stopped||(c.wait.cause===input.cause&&c.wait.code===input.code&&c.wait.drive===input.drive)))return {outcome:"durable" as const,committed:true as const};
      if(!c.wait&&!(stopped?["handoff-prepared","handoff-armed","offline-claimed","capturing"]:waitingPhases).includes(j.phase))throw Error("BACKUP_HANDOFF_CHANGED");
      if(stopped&&(!j.handoff||j.handoff.upgrade))throw Error("BACKUP_HANDOFF_REJECTED");
      const base=baseOf(j.occurrence),history=c.history??{installationRef:s.schedule.installationRef!,revision:s.revision,base,since:this.now(),stops:0};
      if(stopped&&history.lastStoppedJobId!==j.id){
        // A previous timeout may have used the review path before this wait.
        history.stops=Math.max(history.stops+1,j.occurrence.includes(":daily:")?retries(j)+1:0);
        history.lastStoppedJobId=j.id;
      }
      const wait={jobId:j.id,base,...input,nextAt:c.wait?.nextAt??this.now()+delayForStops(history.stops)};
      return this.commitWait(s,{version:2,wait,history,...(room??c.room?{room:room??c.room}:{})});
    }finally{lease.release();}
  }
  waitJob(jobId:string,input:WaitInput){return this.waitWrite(jobId,input,false);}
  waitHandoff(jobId:string,input:WaitInput,room?:z.infer<typeof roomSchema>){return this.waitWrite(jobId,input,true,room);}
  claimClosedCheck(jobId:string,nextAt:number){
    const lease=this.lease();try{
      const c=this.readContext();
      if(!c.wait||!c.history||c.wait.jobId!==jobId||c.wait.nextAt!==nextAt||nextAt>this.now())throw Error("BACKUP_HANDOFF_CHANGED");
      const result=this.commitWait(c.raw,{version:2,wait:{...c.wait,nextAt:this.now()+delayForStops(c.history.stops)},history:c.history,...(c.room?{room:c.room}:{})});
      return {...result,jobId,previousNextAt:nextAt};
    }finally{lease.release();}
  }
  reconcileStartup():{blocked:boolean;phase?:string;consumedNonUpgradeHandoff:boolean;offerInvalid?:true;hopsInvalid?:true}{
    let lease:Lease;try{lease=this.lease(true);}catch{return {blocked:true,consumedNonUpgradeHandoff:false};}
    try{
      const c=this.readContext(),s=c.raw,j=s.job;
      const nonUpgrade=!!j&&!j.occurrence.includes(":upgrade:")&&!j.handoff?.upgrade;
      let consumedNonUpgradeHandoff=nonUpgrade&&j?.phase==="needs-review"&&(!!j.handoff||j.error==="interrupted");
      if(c.wait){
        // Settling an applicable wait is terminal like the recovery below: save the projection
        // without invalid optional metadata, and hand the invalid bits to startup so it pauses for review.
        const invalid={...(s.offerInvalid?{offerInvalid:true as const}:{}),...(s.hopsInvalid?{hopsInvalid:true as const}:{})};
        this.settle(s);delete s.offerInvalid;delete s.hopsInvalid;this.save(s);
        return {blocked:false,phase:"waiting",consumedNonUpgradeHandoff:nonUpgrade,...invalid};
      }
      const marker=this.handoffFailure(j);
      if(j&&(["claiming","capturing","handoff-prepared","offline-claimed"].includes(j.phase)||(j.phase==="handoff-armed"&&marker))){
        j.phase="needs-review";j.error=marker?"capture-unconfirmed":"interrupted";
        if(marker)this.recordCaptureFailure(marker);
        // The same terminal recovery exception as interruptIncompleteState.
        delete s.offerInvalid;delete s.hopsInvalid;
        this.save(s);consumedNonUpgradeHandoff=nonUpgrade;
      }
      return {blocked:false,phase:j?.phase??"idle",consumedNonUpgradeHandoff};
    }catch{return {blocked:true,consumedNonUpgradeHandoff:false};}finally{lease.release();}
  }
  /** `setAside`: only the start's set-aside (SR08), which saves a job that needs review while the file it replaces, or the wait file
   *  it is about to move beside, cannot be read; no wait can apply to a job that needs review. */
  private save(state:State,setAside=false){
    this.requireWritable(state);
    const context=setAside?undefined:this.readContext();
    if(context?.wait&&state.job&&state.job.id===context.raw.job?.id&&state.job.phase!=="needs-review")this.settle(state);
    const checked=stateSchema.parse(state),bytes=JSON.stringify(checked);
    if(Buffer.byteLength(bytes)>128*1024)throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
    mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});writeFileAtomic(this.file(),bytes,{mode:0o600,syncDir:true});
    if(!checked.job||!failureMarkerPhases.has(checked.job.phase))this.clearHandoffFailure();
    if(checked.job?.receipt)this.finishAttempt(checked,checked.job.receipt);
    // After the commit, never before: a published verification always has its receipt on disk.
    if(this.options.onCommitted)try{this.options.onCommitted(structuredClone(checked));}catch{/* An observer never changes a backup. */}
  }
  private lease(setAside=false){
    mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});let lease:Lease;
    try{lease=this.options.acquire?.()??acquireDataDirLeaseForProcess(this.options.stateDirectory);}catch{throw Error("BACKUP_COORDINATOR_BUSY");}
    try{
      if(setAside){
        // A read error (EIO, EACCES) on a wait file that may be valid is not set aside: it keeps today's block (fail closed).
        const waitUnusable=this.readSide().kind==="invalid";
        // The review is saved before the wait file is moved: a crash or a failed save in between repeats both at the next start
        // (still blocked until then); the job is never resumed from a moved wait.
        let state:State|undefined;try{state=this.readRaw();}catch{this.setAsideState();}
        if(state&&this.setAsideInterrupted()){this.setAsideState(true);state=undefined;}
        if(state&&waitUnusable){
          state.job=state.job?{...state.job,phase:"needs-review",error:"interrupted",handoff:undefined}:this.reviewJob(state.revision);delete state.job.handoff;
          // The same terminal recovery exception as reconcileStartup: the job already needs review, so invalid optional metadata is not saved.
          delete state.offerInvalid;delete state.hopsInvalid;this.save(state,true);
        }
        if(waitUnusable)this.setAsideWait();
      }
      this.synchronize();return lease;
    }catch(error){lease.release();throw error;}
  }
  private async releaseIdle(claimed:{release:()=>Promise<void>}|undefined){
    try{await claimed?.release();}catch{
      const s=this.read();if(s.job){s.job.phase="needs-review";s.job.error="idle-release-unconfirmed";this.save(s);}
      throw new Error("BACKUP_IDLE_RELEASE_UNCONFIRMED");
    }
  }
  /** Why the last backup stopped, kept in its OWN small file beside the
   * coordinator state rather than inside it. The state schema is strict, so
   * a new field there would make this file unreadable to an older build;
   * a separate file is simply not opened by one. Stage and code only —
   * never a path, a filename or anything the failure said. */
  private failureFile(){return join(this.options.stateDirectory,"backup-capture-failure.json");}
  private handoffFailureFile(){return join(this.options.stateDirectory,"backup-handoff-failure.json");}
  private handoffFailureCache?:{stamp:string;value:z.infer<typeof handoffFailureSchema>|undefined};
  /** Independent of coordinator saves and log retention; only this job can use it. */
  recordHandoffFailure(input:unknown){
    const marker=handoffFailureSchema.parse(input);
    mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});
    writeFileAtomic(this.handoffFailureFile(),JSON.stringify(marker),{mode:0o600});
    this.handoffFailureCache=undefined;
  }
  private clearHandoffFailure(){
    this.handoffFailureCache=undefined;
    try{rmSync(this.handoffFailureFile(),{force:true});}catch{/* A resolved job never consults a retained marker. */}
  }
  private handoffFailure(job:Job|undefined){
    if(!job?.handoff||!failureMarkerPhases.has(job.phase))return undefined;
    try{
      const stat=lstatSync(this.handoffFailureFile());
      if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>1024)return undefined;
      const stamp=[stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join(":");
      if(this.handoffFailureCache?.stamp!==stamp){
        const contents=readFileSync(this.handoffFailureFile(),"utf8");
        let value;try{value=JSON.parse(contents);}catch{/* Cache malformed contents until the file changes. */}
        const parsed=handoffFailureSchema.safeParse(value);
        this.handoffFailureCache={stamp,value:parsed.success?parsed.data:undefined};
      }
      const marker=this.handoffFailureCache?.value;
      return marker?.job===job.id&&marker.handoff===job.handoff.id?{stage:marker.stage,code:marker.code}:undefined;
    }catch{return undefined;}
  }
  private skippedFile(){return join(this.options.stateDirectory,"backup-last-skipped.json");}
  /** What the backup just verified left out, a count of 0 when it left nothing out. Without an answer no file is kept. */
  recordSkipped(jobId:string,input:unknown){
    try{
      const value=input&&typeof input==="object"?{jobId,...input as object}:null;
      const parsed=value?skippedSchema.safeParse(value):null;
      if(!parsed?.success){rmSync(this.skippedFile(),{force:true});return;}
      mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});
      writeFileAtomic(this.skippedFile(),JSON.stringify(parsed.data),{mode:0o600});
    }catch{/* A note is never worth failing a verified backup over. */}
  }
  private lastSkipped(jobId:string|undefined){
    if(!jobId)return undefined;
    try{
      const stat=lstatSync(this.skippedFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.size>256*1024)return undefined;
      const parsed=skippedSchema.safeParse(JSON.parse(readFileSync(this.skippedFile(),"utf8")));
      return parsed.success&&parsed.data.jobId===jobId?parsed.data:undefined;
    }catch{return undefined;}
  }
  recordCaptureFailure(input:unknown){
    const parsed=captureFailureSchema.safeParse(input);if(!parsed.success)return;
    mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});
    writeFileAtomic(this.failureFile(),JSON.stringify({...parsed.data,at:this.now()}),{mode:0o600});
  }
  private firstRunFile(){return join(this.options.stateDirectory,"backup-first-run.json");}
  /** The first run's recorded ending, or undefined when it has none yet. An
   * unreadable record throws: the caller treats that as "already decided". */
  firstRunRecord():BackupFirstRun|undefined{
    let stat;try{stat=lstatSync(this.firstRunFile());}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw new Error("BACKUP_FIRST_RUN_STATE_INVALID");}
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4*1024)throw new Error("BACKUP_FIRST_RUN_STATE_INVALID");
    const parsed=firstRunSchema.safeParse((()=>{try{return JSON.parse(readFileSync(this.firstRunFile(),"utf8"));}catch{return null;}})());
    if(!parsed.success)throw new Error("BACKUP_FIRST_RUN_STATE_INVALID");
    return parsed.data;
  }
  /** Records how the first run's backup step ended. The first record stands
   * unless the caller (the desktop host, acting on the person's own request)
   * asks to replace it. A record that cannot be read never traps the step: it
   * is moved aside, kept for review, and the new record takes its place. */
  recordFirstRun(input:unknown,options:{replace?:boolean}={}){
    let existing:BackupFirstRun|undefined;
    try{existing=this.firstRunRecord();}catch{
      const aside=join(this.options.stateDirectory,`backup-first-run.unreadable-${this.now()}.json`);
      try{renameSync(this.firstRunFile(),aside);}catch{rmSync(this.firstRunFile(),{force:true});}
    }
    if(existing&&!options.replace)return existing;
    const record=firstRunSchema.parse({...(input&&typeof input==="object"?input:{}),version:1,at:this.now()});
    mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});
    writeFileAtomic(this.firstRunFile(),JSON.stringify(record),{mode:0o600});
    return record;
  }
  clearCaptureFailure(){try{rmSync(this.failureFile(),{force:true});}catch{/* A retained note never blocks a backup. */}}
  /** THE record of the newest attempt, of any kind: "N started" before anything else, "N succeeded" with its file only at the end. The
   * green sign needs that second line, so an attempt that failed, was refused or died needs no line of its own. In its own file,
   * because the strict state file must stay readable for an older build. */
  private attemptFile(){return join(this.options.stateDirectory,"backup-last-attempt.json");}
  private readAttempt():Attempt|"missing"|"unreadable"{
    try{
      const stat=lstatSync(this.attemptFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>4*1024)return "unreadable";
      const parsed=attemptSchema.safeParse(JSON.parse(readFileSync(this.attemptFile(),"utf8")));return parsed.success?parsed.data:"unreadable";
    }catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT"?"missing":"unreadable";}
  }
  private writeAttempt(attempt:Attempt){writeFileAtomic(this.attemptFile(),JSON.stringify(attemptSchema.parse(attempt)),{mode:0o600,syncDir:true});}
  /** Needs the lease. An attempt that can't be counted doesn't start, and what the record said before no longer stands. */
  private startAttempt(who:{job?:string;closed?:true}={}){
    try{const last=this.readAttempt();mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});this.writeAttempt({version:1,n:(typeof last==="string"?0:last.n)+1,state:"started",...who});}
    catch(cause){this.voidAttempt();throw Object.assign(Error("BACKUP_RECORD_UNWRITABLE"),{cause});}
  }
  /** Emptied in place, which a full disk or a folder that takes no new files still allows. An empty record is not a success.
   * A link, or a file with a second name, is left alone: its contents are not ours, and it doesn't count as a record either. Backup mode
   * calls this for a backup made there: that one goes to a place of the owner's choice, so only the next checked one makes green again. */
  voidAttempt(){try{const stat=lstatSync(this.attemptFile());if(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1)truncateSync(this.attemptFile());}catch{/* None there, or nothing can be written here at all: lastAttempt then says "unknown". */}}
  /** A version that keeps no record ran since: as on a computer that never had one. */
  forgetAttempt(){try{rmSync(this.attemptFile(),{force:true});}catch{this.voidAttempt();}}
  /** Every attempt calls this first (Back up now, a backup before an update, the closed-app job); a daily one is counted when its job
   * is made. While a backup is on its way through the restart, one more press joins it: that backup's end is the newest answer. */
  beginAttempt(closed?:true){
    try{mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});accessSync(this.options.stateDirectory,fsConstants.W_OK);}
    catch(cause){this.voidAttempt();throw Object.assign(Error("BACKUP_RECORD_UNWRITABLE"),{cause});}
    // Another Murage process (the closed-app job, the open app) holds the lease for a moment only: its line is waited for, not emptied.
    let lease:Lease;for(let left=5;;left--)try{lease=this.lease();break;}catch(error){
      if(left===0||(error as Error).message!=="BACKUP_COORDINATOR_BUSY"){this.voidAttempt();throw error;}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
    }
    try{
      const job=this.read().job,last=this.readAttempt();
      if(job&&busyPhases.has(job.phase)&&typeof last!=="string"&&last.state==="started"&&last.job===job.id)return;
      this.startAttempt(closed?{closed}:{});
    }finally{lease.release();}
  }
  /** From the save that committed the receipt, so "succeeded" is never there before it. A later save repeats one that was cut off. */
  private finishAttempt(s:State,receipt:BackupReceipt){
    const last=this.readAttempt();
    // Not this backup's own line: a newer attempt was counted, and that one has not ended well.
    if(typeof last==="string"||last.state!=="started"||last.job!==receipt.jobId)return;
    try{this.writeAttempt({version:1,n:last.n,state:"succeeded",job:receipt.jobId,bytes:receipt.bytes,sha256:receipt.sha256,occurrence:s.seen.at(-1)!});}catch{/* The backup is good; the sign waits for the next one. */}
  }
  /** "succeeded" only for the receipt and the last job of this very state: a build before this record (1.0.26, after a step back) makes
   * its jobs without counting them, and then the record is not about the last attempt ("none"). */
  private lastAttempt(s:State):"succeeded"|"failed"|"refused"|"closed"|"none"|"unknown"{
    const last=this.readAttempt();
    if(last==="missing")return "none";
    try{accessSync(this.options.stateDirectory,fsConstants.W_OK);accessSync(this.attemptFile(),fsConstants.W_OK);}catch{return "unknown";}
    if(last==="unreadable")return "unknown";
    if(last.state==="started")return last.job?"failed":last.closed?"closed":"refused";
    const r=s.lastVerified;
    return r&&r.jobId===last.job&&r.sha256===last.sha256&&r.bytes===last.bytes&&s.seen.at(-1)===last.occurrence?"succeeded":"none";
  }
  /** Until when the last checked backup is recent enough: the next daily time after it, with the time Murage has to catch up. */
  dueBy():number|undefined{
    const s=this.read(),next=s.lastVerified?nextBackupOccurrence(s.schedule,s.lastVerified.verifiedAt):null;
    return next===null?undefined:Math.min(next+s.schedule.catchupMs!,s.lastVerified!.verifiedAt+86400000);
  }
  private failureNote(){
    try{
      const stat=lstatSync(this.failureFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4*1024)return undefined;
      const parsed=captureFailureSchema.safeParse(JSON.parse(readFileSync(this.failureFile(),"utf8")));
      return parsed.success?parsed.data:undefined;
    }catch{return undefined;}
  }
  /** The note about THIS job. One written before its attempt began is about an
   * earlier backup: it stays on disk until a backup succeeds, so it must not
   * explain a later crash. */
  private captureFailure(job:Job){
    const note=this.failureNote();
    // A replaced day's note (H10-3) is about that job only, even at the same instant.
    if(!note||(note.job!==undefined&&note.job!==job.id)||(note.at!==undefined&&note.at<(job.attemptAt??job.scheduledAt)))return undefined;
    const {at: _at, job: _job, ...failure} = note;
    return failure;
  }
  /** A stop the owner cleared while nothing has been backed up since (BACKUP-SILENT-STOP).
   * The note lives until a backup succeeds. A failed reopen ("return") comes
   * after the receipt, so it never means no backup. */
  private retainedFailure(s:State){
    if(s.job?.phase==="needs-review")return undefined;
    const note=this.failureNote();
    if(!note||note.at===undefined||note.stage==="return"||(s.lastVerified&&note.at<=s.lastVerified.verifiedAt))return undefined;
    const {at: _at, ...failure} = note;
    // Match the retry notice by daily occurrence without changing the saved note format.
    const occurrence=note.job&&s.seen.findLast(id=>hash([s.schedule.installationRef,baseOf(id)])===note.job);
    return occurrence?{...failure,base:baseOf(occurrence)}:failure;
  }
  /** A scheduled backup waits while a restore job is open; the owner is told (restoreDeferred) rather than left with a silent "not due". An unreadable window counts as open. */
  private restoreOpen(){try{return this.options.restoreWindow?.()===true;}catch{return true;}}
  /** The committed state as it is on disk (a copy), for an observer that republishes it at startup. */
  committedState():BackupCommittedState{return structuredClone(this.readRaw());}
  private retry(s:State){
    const j=s.job;
    if(!s.schedule.enabled||!j||j.revision!==s.revision||j.phase!=="needs-review"||j.receipt||(!j.handoff&&j.attemptAt===undefined))return;
    // A failed update keeps its own retry and skip choices until the owner decides.
    if(j.handoff?.upgrade||j.occurrence.includes(":upgrade:"))return;
    if(!["interrupted","duration-exceeded","capture-unconfirmed"].includes(j.error??""))return;
    const note=this.captureFailure(j),failure=note??this.handoffFailure(j);
    if(failure&&!["RECOVERY_OPERATION_FAILED","RECOVERY_WORKER_TIMEOUT","RECOVERY_INPUT_TIMEOUT","SOURCE_CHANGED"].includes(failure.code))return;
    const attempts=retries(j)+1,at=(note&&this.failureNote()?.at)??j.attemptAt??j.scheduledAt;
    const nextAt=attempts>=3&&j.scheduledAt<=this.now()?nextBackupOccurrence(s.schedule,j.scheduledAt):null;
    const timedOut=failure?.code==="RECOVERY_WORKER_TIMEOUT"||failure?.code==="RECOVERY_INPUT_TIMEOUT";
    return {base:baseOf(j.occurrence),attempts,nextAt:nextAt??(at>this.now()?this.now():at+delayForStops(attempts)),
      lastRunMs:timedOut&&j.attemptAt!==undefined?Math.max(s.schedule.maxDurationMs!,at-j.attemptAt):undefined};
  }
  status(){const c=this.readContext(),s=c.raw;
    const waiting=c.wait&&c.history?{...c.wait,since:c.history.since,attempts:c.history.stops}:undefined;
    const retry=this.retry(s);
    return {configuredAt:s.configuredAt,retry,installerOffer:s.installerOffer,landedHops:s.landedHops,offerInvalid:s.offerInvalid,hopsInvalid:s.hopsInvalid,waiting,room:c.room,enabled:s.schedule.enabled,revision:s.revision,schedule:s.schedule,phase:c.effective?.phase??"idle",job:c.effective,lastVerified:s.lastVerified,lastClosedResult:s.lastClosedResult,reviewReason:s.job?.phase==="needs-review"?s.job.error:undefined,
    captureFailure:waiting?undefined:s.job?.phase==="needs-review"?this.captureFailure(s.job)??this.handoffFailure(s.job)??reviewCaptureFailure(s.job.error):this.handoffFailure(s.job),
    retainedFailure:this.retainedFailure(s),
    lastAttempt:this.lastAttempt(s),
    restoreDeferred:s.schedule.enabled&&this.restoreOpen(),
    lastSkipped:this.lastSkipped(s.lastVerified?.jobId),
    message:s.job?.phase==="waiting-backup-mode"?"Due, waiting for Backup mode":s.job?.phase==="waiting-idle"?"Due, waiting for idle":retry?"Interrupted backup will retry automatically":s.job?.phase==="needs-review"?"Interrupted backup needs review; it will not run again automatically":undefined};}
  /** The committed schedule changes, newest last (at most 32). Read by the host's journal log; a lookup by `changeId` never reads a display list. */
  changeReceipts(){const s=this.read();return this.appliedReceipts(s);}
  private receiptsFile(){return join(this.options.stateDirectory,"backup-change-receipts.json");}
  private storedReceipts(){
    try{const stat=lstatSync(this.receiptsFile());if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>128*1024)return [];
      const parsed=changeReceiptsFileSchema.safeParse(JSON.parse(readFileSync(this.receiptsFile(),"utf8")));return parsed.success?parsed.data.receipts:[];}catch{return [];}
  }
  /** A receipt counts only for a change the state has really saved: below the saved revision, or at it with the same time stamp the save wrote. */
  private appliedReceipts(s:State){return this.storedReceipts().filter(r=>r.revision<s.revision||(r.revision===s.revision&&r.at===s.configuredAt));}
  private writeReceipts(receipts:z.infer<typeof changeReceiptSchema>[]){mkdirSync(this.options.stateDirectory,{recursive:true,mode:0o700});writeFileAtomic(this.receiptsFile(),JSON.stringify({version:1,receipts}),{mode:0o600,syncDir:true});}
  // Revoking only the system job keeps the revision that owns a pending daily copy and its wait file.
  revokeClosed(expectedRevision:number){
    const lease=this.lease();try{
      const {raw:s,effective}=this.readContext();
      if(s.revision!==expectedRevision||!s.schedule.enabled||!s.schedule.closedApp||
        (effective&&!["waiting","needs-review",...waitingPhases,...settledPhases].includes(effective.phase)))throw Error("BACKUP_SCHEDULE_CHANGED");
      s.schedule.closedApp=false;
      this.save(s);
    }finally{lease.release();}
  }
  configure(expectedRevision:number,input:unknown,changeId?:string){
    const id=changeId===undefined?undefined:changeIdSchema.parse(changeId);
    const lease=this.lease();try{const s=this.read();
      // A change this coordinator already committed is answered from its stored receipt, before the revision check: its reply or log row was lost, not the change.
      const known=id===undefined?undefined:this.appliedReceipts(s).find(r=>r.changeId===id);
      // The same id with other input is a client bug, not a retry: it is refused, never answered as if that input had been applied.
      if(known){if(known.input!==undefined&&known.input!==hash([input]))throw new Error("BACKUP_CHANGE_ID_REUSED");return this.status();}
      if(s.revision!==expectedRevision)throw new Error("BACKUP_SCHEDULE_CHANGED");
      const schedule=backupScheduleSchema.parse(input);const unresolved=!this.readContext().wait&&s.job&&["claiming","capturing","needs-review","handoff-prepared","handoff-armed","offline-claimed","return-pending","install-requested"].includes(s.job.phase);
      if(unresolved&&(schedule.enabled||hash({...schedule,enabled:false})!==hash({...s.schedule,enabled:false})))throw new Error("BACKUP_REVIEW_REQUIRED");
      // A receipt proves a backup of THIS folder with THIS key. A schedule
      // pointed at another folder or key starts unverified until its own
      // checked backup lands; turning backups off keeps the refs, and the receipt.
      const {lastVerified,...rest}=s;
      const receiptCurrent=Boolean(lastVerified&&lastVerified.installationRef===schedule.installationRef&&lastVerified.destinationRef===schedule.destinationRef&&s.schedule.recoveryRef===schedule.recoveryRef);
      const revision=s.revision+1,at=this.now();
      // The id is durable before the revision is: a death between the two leaves a receipt above the saved revision, which no reader counts and the next change prunes.
      // Receipts above the saved revision belong to a change that never saved: they go before any commit, with or without an id, so no later change inherits their revision.
      const kept=this.appliedReceipts(s);
      if(id!==undefined)this.writeReceipts([...kept.filter(r=>r.changeId!==id),{changeId:id,revision,at,input:hash([input])}].slice(-CHANGE_RECEIPTS_MAX));
      else if(this.storedReceipts().length!==kept.length)this.writeReceipts(kept);
      this.save({...rest,revision,configuredAt:at,schedule,job:unresolved?s.job:undefined,...(receiptCurrent?{lastVerified}:{})});return this.status();
    }finally{lease.release();}
  }
  /** H3 (J4): a backup is under way, scheduled or manual, in this process or in another one (the desktop host's coordinator is not the server's), or died mid-capture
   *  and has not been reconciled yet. A restore arms only when this is false. The committed state answers for every process; an unreadable state counts as busy. */
  busy():boolean{
    if(this.running!==undefined)return true;
    try{return busyPhases.has(this.status().phase);}catch{return true;}
  }
  tick(upgradeId?:string,firstRevision?:number){if(this.running)return this.running;
    // r3.4d J2: a SCHEDULED tick starts nothing while a restore job is open (the manual path is gated in requestManual); the committed state is returned unchanged.
    if(this.options.restoreWindow?.())return Promise.resolve(this.status());this.running=this.work(upgradeId,firstRevision).finally(()=>{this.running=undefined;});return this.running;}
  /** Read-only wake eligibility. Final owner admission and due selection remain
   * mandatory after the GUI job acquires its installation lease. */
  closedEligibility():{status:"disabled"|"not-due"|"due"|"needs-review"}{
    if(this.options.restoreWindow?.())return {status:"not-due"};
    const c=this.readContext(),s=c.raw;
    if(c.wait){
      if(!s.schedule.enabled||s.schedule.closedApp!==true)return {status:"disabled"};
      if(this.newerDaily(s,true))return {status:"due"};
      if(c.history!.stops>=3)return {status:"not-due"};
      return {status:!manualJob(s)&&this.now()>=c.wait.nextAt?"due":"not-due"};
    }
    const job=manualJob(s)&&waitingPhases.includes(s.job!.phase)?undefined:s.job;
    if(!s.schedule.enabled||s.schedule.closedApp!==true)return {status:"disabled"};
    const retry=this.retry(s);
    if(retry)return {status:this.now()>=retry.nextAt?"due":"not-due"};
    if(job&&!settledPhases.includes(job.phase)&&!waitingPhases.includes(job.phase)){
      // The lightweight trigger cannot reconcile a dead owner. Wake the GUI to acquire ownership first.
      if(job.occurrence.includes(":daily:")&&["capturing","claiming","offline-claimed","handoff-prepared"].includes(job.phase))return {status:"due"};
      return {status:"needs-review"};
    }
    if(job&&waitingPhases.includes(job.phase)){
      if(!job.occurrence.includes(":daily:"))return {status:"needs-review"};
      if(this.now()-job.scheduledAt<=s.schedule.catchupMs!)return {status:"due"};
    }
    return {status:this.daily(s)?"due":"not-due"};
  }
  recordClosedResult(input:Pick<BackupClosedResult,"status"|"reason">){
    const lease=this.lease();try{
      const s=this.read();s.lastClosedResult=backupClosedResultSchema.parse({...input,at:this.now(),revision:s.revision,...(s.job?{jobId:s.job.id}:{})});
      this.save(s);return s.lastClosedResult;
    }finally{lease.release();}
  }
  /** One immediate backup through the same prepared and armed handoff as a
   * daily run. A daily job already waiting is handed off instead of a second
   * one, so the two never both run. */
  requestManual(expectedRevision:number,requestId:string,expected?:{jobId:string|undefined}){
    if(this.options.restoreWindow?.())throw new Error("restore_finishing");
    const lease=this.lease();try{
      const s=this.read();if(s.revision!==expectedRevision)throw new Error("BACKUP_SCHEDULE_CHANGED");
      const request=backupReferenceSchema.safeParse(requestId);if(!request.success)throw new Error("BACKUP_HANDOFF_REJECTED");
      if(!manualReady(s.schedule))throw new Error("BACKUP_SCHEDULE_CONSENT_REQUIRED");
      const job=s.job;
      if(expected&&job?.id!==expected.jobId)throw Error("BACKUP_BUSY");
      const waiting=!!this.readContext().wait;
      if(!waiting&&job&&waitingPhases.includes(job.phase)){
        if(s.schedule.enabled&&job.revision===s.revision&&job.occurrence.includes(":daily:")&&this.now()-job.scheduledAt<=s.schedule.catchupMs!)return this.status();
        if(!manualJob(s)&&!job.occurrence.includes(":daily:"))throw new Error("BACKUP_BUSY");
        job.phase="skipped";job.error=manualJob(s)?"cancelled":"catchup-expired";
      }else if(!waiting&&job&&["handoff-armed","return-pending","install-requested"].includes(job.phase))throw new Error("BACKUP_BUSY");
      else if(!waiting&&job&&!settledPhases.includes(job.phase))throw new Error("BACKUP_REVIEW_REQUIRED");
      const occurrence=`${s.revision}:manual:${request.data}`;
      if(s.seen.includes(occurrence))throw new Error("BACKUP_HANDOFF_CHANGED");
      s.job={id:hash([s.schedule.installationRef,occurrence]),occurrence,revision:s.revision,scheduledAt:this.now(),phase:"due"};
      s.seen=[...s.seen,occurrence].slice(-256);this.save(s);return this.status();
    }finally{lease.release();}
  }
  /** The person's way out of a backup that stopped without a confirmed
   * result. Only a settled review is cleared: the workspace is running again,
   * so no capture is in flight. The occurrence stays seen, so that run is not
   * repeated; the next daily time or Back up now starts a fresh one. */
  clearReview(expectedRevision:number){
    const lease=this.lease();try{
      const s=this.read();if(s.revision!==expectedRevision)throw new Error("BACKUP_SCHEDULE_CHANGED");
      if(s.job?.phase!=="needs-review")throw new Error("BACKUP_HANDOFF_CHANGED");
      this.save({...s,job:undefined});return this.status();
    }finally{lease.release();}
  }
  /** Withdraws a manual request that never reached the handoff. */
  cancelManual(jobId:string){
    const lease=this.lease();try{
      const s=this.read();if(s.job?.id!==jobId||!manualJob(s)||!waitingPhases.includes(s.job.phase))throw new Error("BACKUP_HANDOFF_CHANGED");
      s.job.phase="skipped";s.job.error="cancelled";this.save(s);return this.status();
    }finally{lease.release();}
  }
  private checkedCandidate(input:unknown){const candidate=parseUpdateCandidate(input);if(candidate.candidateId!=="update-"+createHash("sha256").update(canonicalUpdateDescriptor(candidate)).digest("hex"))throw Error("BACKUP_UPDATE_CANDIDATE_INVALID");return candidate;}
  prepareUpgrade(input:UpdateCandidate,intent:BackupHandoff,retryJob?:string){
    const lease=this.lease();try{
      const s=this.read(),candidate=this.checkedCandidate(input),handoff=backupHandoffSchema.parse({...intent,upgrade:candidate});
      if(!s.schedule.enabled||!s.schedule.preUpgrade||handoff.expiresAt<=this.now()||handoff.expiresAt>this.now()+30*60000)throw Error("BACKUP_HANDOFF_REJECTED");
      const retry=s.job&&s.job.id===retryJob&&(s.job.phase==="needs-review"||
        (waitingPhases.includes(s.job.phase)&&s.job.occurrence.includes(":daily:")));
      if(!this.readContext().wait&&s.job&&!settledPhases.includes(s.job.phase)&&!retry)throw Error("BACKUP_REVIEW_REQUIRED");
      const occurrence=`${s.revision}:upgrade:${candidate.candidateId}:${handoff.id}`;
      if(s.seen.includes(occurrence))throw Error("BACKUP_HANDOFF_CHANGED");
      this.startAttempt({job:hash([s.schedule.installationRef,occurrence])});
      s.job={id:hash([s.schedule.installationRef,occurrence]),occurrence,revision:s.revision,scheduledAt:this.now(),phase:"handoff-prepared",handoff};
      s.seen=[...s.seen,occurrence].slice(-256);this.save(s);return this.status();
    }finally{lease.release();}
  }
  withdrawUpgrade(id:string,previous:BackupCommittedState){
    const lease=this.lease();try{
      const s=this.read();
      if(s.job?.phase!=="handoff-prepared"||s.job.handoff?.id!==id||!s.job.handoff.upgrade||s.revision!==previous.revision)throw Error("BACKUP_HANDOFF_CHANGED");
      this.save({...s,job:previous.job,seen:previous.seen});
    }finally{lease.release();}
  }
  private checkUpgrade(s:State,id:string,input:UpdateCandidate,bindingRevision:string,installationIdentity:string){
    const candidate=this.checkedCandidate(input),job=s.job,intent=job?.handoff,r=job?.receipt;
    if(!job||intent?.id!==id||!intent.upgrade||this.checkedCandidate(intent.upgrade).candidateId!==candidate.candidateId
      ||canonicalUpdateDescriptor(intent.upgrade)!==canonicalUpdateDescriptor(candidate)
      ||!s.schedule.enabled||!s.schedule.preUpgrade||job.revision!==s.revision
      ||intent.bindingRevision!==bindingRevision||intent.installationIdentity!==installationIdentity
      ||!r||r.candidateId!==candidate.candidateId||r.jobId!==job.id||r.artifactRef!==job.id
      ||r.installationRef!==s.schedule.installationRef||r.destinationRef!==s.schedule.destinationRef||r.selectionHash!==hash(s.schedule.selection)
      ||r.bytes>s.schedule.maxBytes!||job.attemptAt===undefined||r.verifiedAt<job.attemptAt||(job.phase!=="install-requested"&&r.verifiedAt>this.now()))throw Error("BACKUP_UPGRADE_REJECTED");
  }
  validateUpgrade(id:string,candidate:UpdateCandidate,bindingRevision:string,installationIdentity:string){
    const s=this.read();if(!["return-pending","install-requested"].includes(s.job?.phase??""))throw Error("BACKUP_UPGRADE_REJECTED");
    this.checkUpgrade(s,id,candidate,bindingRevision,installationIdentity);return this.status();
  }
  requestUpgradeInstall(id:string,candidate:UpdateCandidate,bindingRevision:string,installationIdentity:string){return this.transitionHandoff(id,"return-pending","install-requested",s=>{this.requireWritable(s);this.checkUpgrade(s,id,candidate,bindingRevision,installationIdentity);
    s.installerOffer={handoffId:id,candidateId:candidate.candidateId,version:candidate.version,reason:"install-requested",at:this.now()};
    s.landedHops??={};s.landedHops[candidate.candidateId]??={version:candidate.version,automaticSpent:false,explicitCount:0,explicitActionIds:[]};
  });}
  completeUpgrade(id:string,currentVersion:string,candidate:UpdateCandidate,bindingRevision:string,installationIdentity:string){return this.transitionHandoff(id,"install-requested","upgrade-complete",s=>{this.checkUpgrade(s,id,candidate,bindingRevision,installationIdentity);if(currentVersion!==candidate.version)throw Error("BACKUP_UPGRADE_VERSION_MISMATCH");if(s.landedHops)delete s.landedHops[candidate.candidateId];if(s.installerOffer?.candidateId===candidate.candidateId)delete s.installerOffer;});}
  refuseUpgrade(id:string){return this.transitionHandoff(id,"handoff-prepared","upgrade-cancelled",s=>{if(!s.job!.handoff!.upgrade)throw Error("BACKUP_UPGRADE_REJECTED");});}
  cancelUpgrade(id:string){return this.transitionHandoff(id,"return-pending","upgrade-cancelled",s=>{if(!s.job!.handoff!.upgrade)throw Error("BACKUP_UPGRADE_REJECTED");});}
  /** Called only by the next start's gate; keep the receipt for the cancelled attempt. */
  abandonUpgradeInstall(id:string,runningVersion:string,expectedCandidateId?:string){return this.transitionHandoff(id,"install-requested","upgrade-cancelled",s=>{const upgrade=s.job!.handoff!.upgrade;if(!upgrade)throw Error("BACKUP_UPGRADE_REJECTED");if(expectedCandidateId!==undefined&&upgrade.candidateId!==expectedCandidateId)throw Error("BACKUP_HANDOFF_CHANGED");if(runningVersion===upgrade.version)throw Error("BACKUP_UPGRADE_INSTALLED");});}
  peekInstallerOffer(){return this.read().installerOffer;}
  acknowledgeInstallerOffer(identity:{handoffId:string;candidateId:string;at:number}){
    const lease=this.lease();try{const s=this.read();this.requireWritable(s);const offer=s.installerOffer;
      if(offer&&offer.handoffId===identity.handoffId&&offer.candidateId===identity.candidateId&&offer.at===identity.at){delete s.installerOffer;this.save(s);return true;}return false;
    }finally{lease.release();}
  }
  ensureRequestedInstallMetadata(id:string,candidateId:string){
    const lease=this.lease();try{const s=this.read();this.requireWritable(s);const candidate=this.requestedCandidate(s,id,candidateId);let changed=false;
      if(!s.installerOffer){s.installerOffer={handoffId:id,candidateId,version:candidate.version,reason:"install-requested",at:this.now()};changed=true;}
      s.landedHops??={};if(!s.landedHops[candidateId]){s.landedHops[candidateId]={version:candidate.version,automaticSpent:true,explicitCount:0,explicitActionIds:[]};changed=true;}
      if(changed)this.save(s);return this.status();
    }finally{lease.release();}
  }
  private requestedCandidate(s:State,id:string,candidateId:string){
    this.requireWritable(s);if(s.job?.handoff?.id!==id||s.job.phase!=="install-requested")throw Error("BACKUP_HANDOFF_CHANGED");
    const candidate=this.checkedCandidate(s.job.handoff.upgrade);if(candidate.candidateId!==candidateId)throw Error("BACKUP_HANDOFF_CHANGED");return candidate;
  }
  spendLandedHop(id:string,candidateId:string,kind:"automatic"|"explicit",actionId?:string){
    const lease=this.lease();try{const s=this.read();const candidate=this.requestedCandidate(s,id,candidateId),hop=s.landedHops?.[candidateId];
      if(!hop||hop.version!==candidate.version)throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
      if(kind==="automatic"){if(hop.automaticSpent)return false;hop.automaticSpent=true;}
      else if(kind==="explicit"){
        const action=z.uuid().parse(actionId);if(hop.explicitActionIds.includes(action))return false;
        if(hop.explicitCount===Number.MAX_SAFE_INTEGER)throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
        hop.automaticSpent=true;hop.explicitCount++;hop.explicitActionIds.push(action);
      }else throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
      this.save(s);return true;
    }finally{lease.release();}
  }
  prepareHandoff(jobId:string,input:BackupHandoff){const lease=this.lease();try{
    const c=this.readContext(),s=c.raw,handoff=backupHandoffSchema.parse(input);
    if(!(s.schedule.enabled||(manualJob(s)&&manualReady(s.schedule)))||s.job?.id!==jobId||s.job.revision!==s.revision||(!c.wait&&!waitingPhases.includes(s.job.phase))||handoff.expiresAt<=this.now()||handoff.expiresAt>this.now()+30*60000)throw Error("BACKUP_HANDOFF_REJECTED");
    if(c.wait){const occurrence=`${baseOf(s.job.occurrence)}:retry:${retries(s.job)+1}`;
      s.job={id:hash([s.schedule.installationRef,occurrence]),occurrence,revision:s.revision,scheduledAt:this.now(),phase:"handoff-prepared",handoff};
    }else{s.job.phase="handoff-prepared";s.job.handoff=handoff;}
    this.startAttempt({job:s.job.id});
    this.save(s);return this.status();
  }finally{lease.release();}}
  private transitionHandoff(id:string,from:string,to:z.infer<typeof jobSchema>["phase"],check?:(s:State)=>void){const lease=this.lease();try{const s=this.read();if(this.readContext().wait||s.job?.handoff?.id!==id||s.job.phase!==from)throw new Error("BACKUP_HANDOFF_CHANGED");check?.(s);s.job.phase=to;this.save(s);return this.status();}finally{lease.release();}}
  armHandoff(id:string){return this.transitionHandoff(id,"handoff-prepared","handoff-armed");}
  claimHandoff(id:string,bindingRevision:string,installationIdentity:string){return this.transitionHandoff(id,"handoff-armed","offline-claimed",s=>{if(!(s.schedule.enabled||(manualJob(s)&&manualReady(s.schedule)))||s.job!.revision!==s.revision||s.job!.handoff!.expiresAt<=this.now()||s.job!.handoff!.bindingRevision!==bindingRevision||s.job!.handoff!.installationIdentity!==installationIdentity)throw new Error("BACKUP_HANDOFF_REJECTED");if(s.job!.handoff!.upgrade)this.checkedCandidate(s.job!.handoff!.upgrade);});}
  beginHandoffCapture(id:string){return this.transitionHandoff(id,"offline-claimed","capturing",s=>{s.job!.attemptAt=this.now();});}
  completeHandoff(id:string,input:BackupReceipt){return this.transitionHandoff(id,"capturing","return-pending",s=>{const r=backupReceiptSchema.parse(input),job=s.job!;if(r.jobId!==job.id||r.installationRef!==s.schedule.installationRef||r.destinationRef!==s.schedule.destinationRef||r.selectionHash!==hash(s.schedule.selection)||r.bytes>s.schedule.maxBytes!||r.verifiedAt<job.attemptAt!||r.verifiedAt>this.now()||r.candidateId!==job.handoff?.upgrade?.candidateId||(job.handoff?.upgrade&&r.artifactRef!==job.id))throw new Error("BACKUP_RECEIPT_MISMATCH");job.receipt=r;s.lastVerified=r;});}
  completeReturn(id:string){return this.transitionHandoff(id,"return-pending","returned",s=>{if(s.job!.handoff!.upgrade)throw Error("BACKUP_UPGRADE_PENDING");});}
  /** A due or requested backup whose folder or recovery key can't be found
   * never gets as far as a handoff. It stops here, for review, so the page,
   * the Inbox and a notification say why instead of the job waiting silently
   * (0.1.60 Windows re-test 3 D3). */
  failWaiting(jobId:string){const lease=this.lease();try{const s=this.read();if(s.job?.id!==jobId||(!this.readContext().wait&&!waitingPhases.includes(s.job.phase)))throw new Error("BACKUP_HANDOFF_CHANGED");s.job.phase="needs-review";s.job.error="references-unavailable";this.save(s);return this.status();}finally{lease.release();}}
  failHandoff(id:string){const lease=this.lease();try{const s=this.read();if(s.job?.handoff?.id!==id)throw new Error("BACKUP_HANDOFF_CHANGED");s.job.phase="needs-review";s.job.error="capture-unconfirmed";this.save(s);return this.status();}finally{lease.release();}}
  /** Recover an interrupted owner before startup decides whether an upgrade can continue. */
  interruptIncomplete(){const lease=this.lease();try{const s=this.read();if(!this.interruptIncompleteState(s))this.requireWritable(s);return this.status();}finally{lease.release();}}
  private interruptIncompleteState(s:State){
    if(this.readContext().wait)return false;
    if(s.job&&["claiming","capturing","handoff-prepared","offline-claimed"].includes(s.job.phase)){s.job.phase="needs-review";s.job.error="interrupted";
      // read() already removed invalid optional metadata. Only this terminal
      // recovery may save that projection; normal upgrade writes stay guarded.
      delete s.offerInvalid;delete s.hopsInvalid;
      this.save(s);return true;}
    return false;
  }
  private createJob(s:State,occurrence:string,at:number,upgrade=false){
    const job:Job={id:hash([s.schedule.installationRef,occurrence]),occurrence,revision:s.revision,scheduledAt:at,phase:"due"};
    this.startAttempt();
    s.job=job;s.seen=[...s.seen,occurrence].slice(-256);if(!upgrade)s.watermark=at;this.save(s);return job;
  }
  private newerDaily(s:State,catchUp=false){
    // A computer that opens only in the evening can miss every catch-up window.
    const now=this.now(),daily=latestBackupOccurrence(catchUp?{...s.schedule,catchupMs:26*3600000}:s.schedule,now);
    if(!daily||(s.configuredAt<=now&&daily.at<s.configuredAt)||(daily.at<=s.watermark&&s.watermark<=now))return null;
    const verified=s.lastVerified?.verifiedAt;
    if(verified!==undefined&&verified<=now&&daily.at<=verified)return null;
    if(s.job&&s.job.scheduledAt<=now&&daily.at<=s.job.scheduledAt)return null;
    const occurrence=`${s.revision}:daily:${daily.day}`;
    const at=now-daily.at>s.schedule.catchupMs! ? now : daily.at;
    return s.seen.includes(occurrence)?null:{occurrence,at};
  }
  private daily(s:State){
    const preferred=this.newerDaily(s);
    if(preferred)return preferred;
    const now=this.now(),last=s.lastVerified?.verifiedAt??Math.max(s.configuredAt,s.watermark<=now?s.watermark:0);
    if(last<=now&&(now-last<=86400000||(nextBackupOccurrence(s.schedule,last)??0)>now))return null;
    // Calendar dates can recur after a clock correction. Never reuse an archive name.
    return {occurrence:`${s.revision}:daily:late:${randomUUID()}`,at:now};
  }
  private async work(upgradeId?:string,firstRevision?:number){
    const lease=this.lease();let claimed:{release:()=>Promise<void>}|undefined;let timer:ReturnType<typeof setTimeout>|undefined;
    const controller=new AbortController();this.controller=controller;
    try{
      const {raw:s,wait,history}=this.readContext();
      if(wait){
        const daily=this.newerDaily(s,true);
        if(!daily)return this.status();
        // H10-3 (MAIN-RULING :20079): a daily backup that waited its whole day
        // (drive, space, a busy file) never ran: it is told as a missed one
        // (deadline-passed), and the note keeps the row until a backup succeeds.
        // A note never blocks a backup: one that cannot be written is skipped.
        if(wait.base.includes(":daily:"))try{
          const missing=wait.code==="BACKUP_RECOVERY_KEY_MISSING";
          const interrupted=history!.stops>=2&&(wait.cause==="busy"||wait.cause==="interrupted");
          this.recordCaptureFailure({job:hash([s.schedule.installationRef,wait.base]),
            stage:missing?"references":interrupted?"capture":"precondition",
            code:missing||interrupted?wait.code:"UNKNOWN_CAPTURE_FAILURE"});
        }catch{/* the next day's backup comes first */}
        this.createJob(s,daily.occurrence,daily.at);
      }
      if(this.interruptIncompleteState(s))return this.status();
      if(s.job&&["handoff-armed","return-pending","install-requested"].includes(s.job.phase))return this.status();
      // Only the request that created a manual job hands it off; a leftover
      // one is withdrawn rather than run later without the user.
      if(manualJob(s)&&waitingPhases.includes(s.job!.phase)){s.job!.phase="skipped";s.job!.error="cancelled";this.save(s);}
      if(!s.schedule.enabled)return this.status();
      if(s.job?.phase==="needs-review"){
        const retry=this.retry(s);
        if(!retry||this.now()<retry.nextAt)return this.status();
        const daily=this.newerDaily(s,true);
        if(!daily&&retry.attempts>=3)return this.status();
        // A power loss can leave the job itself as the only record of a missed backup.
        if(s.job.error==="interrupted"&&!this.captureFailure(s.job))
          this.recordCaptureFailure({job:hash([s.schedule.installationRef,retry.base]),...reviewCaptureFailure(s.job.error)});
        if(daily)this.createJob(s,daily.occurrence,daily.at);
        else{
          const base=s.job.occurrence.includes(":daily:")?retry.base:`${s.revision}:daily:${randomUUID()}`;
          this.createJob(s,`${base}:retry:${retry.attempts}`,this.now());
        }
      }
      if(firstRevision===s.revision&&!upgradeId&&(!s.job||(manualJob(s)&&s.job.phase==="skipped"))&&!s.lastVerified&&!this.newerDaily(s))
        this.createJob(s,`${s.revision}:daily:first:${randomUUID()}`,this.now());
      let job=s.job;
      if(job&&["due","waiting-idle","waiting-backup-mode"].includes(job.phase)&&job.occurrence.includes(":daily:")){
        if(this.newerDaily(s))job=undefined;
        else if(this.now()-job.scheduledAt>s.schedule.catchupMs!){job.phase="skipped";job.error="catchup-expired";this.save(s);return this.status();}
      }
      if(!job||settledPhases.includes(job.phase)){
        const upgrade=upgradeId&&s.schedule.preUpgrade?backupReferenceSchema.parse(upgradeId):undefined;
        const due=upgrade?{occurrence:`${s.revision}:upgrade:${upgrade}`,at:this.now()}:this.daily(s);
        if(!due||s.seen.includes(due.occurrence))return this.status();
        job=this.createJob(s,due.occurrence,due.at,!!upgrade);
      }
      if(!this.options.claimIdle||!this.options.captureOffline){job.phase="waiting-backup-mode";this.save(s);return this.status();}
      const request:BackupCaptureRequest={jobId:job.id,installationRef:s.schedule.installationRef!,destinationRef:s.schedule.destinationRef!,recoveryRef:s.schedule.recoveryRef!,selectionHash:hash(s.schedule.selection),selection:s.schedule.selection!,maxBytes:s.schedule.maxBytes!,maxDurationMs:s.schedule.maxDurationMs!};
      this.startAttempt({job:job.id});
      job.phase="claiming";job.attemptAt=this.now();this.save(s);
      const claim=await this.options.claimIdle(request,controller.signal);
      if(claim.state!=="claimed"){job.phase=claim.state==="busy"?"waiting-idle":"waiting-backup-mode";this.save(s);return this.status();}
      claimed=claim;
      if(controller.signal.aborted){job.phase="needs-review";job.error="cancelled";this.save(s);return this.status();}
      job.phase="capturing";this.save(s);
      timer=setTimeout(()=>controller.abort("duration-exceeded"),request.maxDurationMs);timer.unref?.();
      const receipt=backupReceiptSchema.parse(await this.options.captureOffline(request,controller.signal));
      if(controller.signal.aborted){job.phase="needs-review";job.error=controller.signal.reason==="duration-exceeded"?"duration-exceeded":"cancelled";this.save(s);return this.status();}
      if(receipt.jobId!==request.jobId||receipt.installationRef!==request.installationRef||receipt.destinationRef!==request.destinationRef||receipt.selectionHash!==request.selectionHash||receipt.bytes>request.maxBytes||receipt.verifiedAt<job.attemptAt!||receipt.verifiedAt>this.now()){
        job.phase="needs-review";job.error="receipt-mismatch";this.save(s);return this.status();
      }
      job.phase="local-verified";job.receipt=receipt;s.lastVerified=receipt;this.save(s);return this.status();
    }catch(error){
      const s=this.read();if(s.job&&["claiming","capturing"].includes(s.job.phase)){s.job.phase="needs-review";s.job.error=controller.signal.aborted?(controller.signal.reason==="duration-exceeded"?"duration-exceeded":"cancelled"):"capture-unconfirmed";this.save(s);return this.status();}throw error;
    }finally{
      if(timer)clearTimeout(timer);
      if(!claimed){this.controller=undefined;lease.release();}
      else try{await this.releaseIdle(claimed);}finally{this.controller=undefined;lease.release();}
    }
  }
  /** Cancellation requests do not release executor ownership before callbacks settle. */
  async stop(){this.controller?.abort();await this.running;}
}
