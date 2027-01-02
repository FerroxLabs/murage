import { learningWaiting } from "./learning-pause.ts";
import { checkpointDebtCount } from "./checkpoint-debt.ts";
import { bumpMessagesVersion } from "../inbox-version.ts";
import { partitionOfScopeKey, executionStore, homeThread, isHomePartition, threadPartition } from "../execution-audience.ts";
import { teamLabel } from "../team-identities.ts";
import { candidateReviewReason } from "./automatic-learning.ts";
import { learningHistory,changeLearningEvent,undoOwnsItsTransactions } from "./learning-history.ts";
import type { LearningConnection } from "./extractor-connections.ts";
import { WORKSPACE_OWNER, humanBindingStatus, isWorkspaceOwner, linkHumanBinding, shareHumanScope, threadHumanPrincipal } from "../human-principals.ts";
import { notifyOwnerSave } from "./jobs.ts";
import { continuityReadSchema, deleteBotIdentity, deletePipRecord, rejectGenericForgetOfPip, identityDeleteSchema, identityReadSchema, identityWriteSchema, readBotIdentity, readContinuity, writeBotIdentity } from "./identity.ts";
import { isPipKind } from "./pip-kinds.ts";
import { confirmPipProposal, dismissPipProposal, keepPipRecord, listProposals, pipDisputes } from "./pip-lived.ts";
import { reflectionStatus, retryReflection, setReflectExcluded } from "./pip-reflect.ts";
import { supportsNativeMemoryModel } from "./embeddings.ts";
import { bundledModelState } from "./model-location.ts";
import { rebuildSearchIndex, semanticIndexStatus } from "./model-adoption.ts";
import { startModelAdoption } from "./recall-producers.ts";
import { archiveMemoryRecord, restoreArchivedMemoryRecord, memoryRetentionStatus } from "./retention.ts";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { open } from "../counted-fs-promises.ts";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { realpathSync } from "node:fs";
import { samePath } from "../../shared/path-identity.mjs";
import { z } from "zod";
import { DATA_DIR } from "../config.ts";
import { diskSpaceError, freeDiskBytes } from "../disk-space.ts";
import { FLOOR_BYTES } from "../read-only-start.ts";
import { offerSimilar, selectedLines, missingNotebookDisk } from "./forget-similar.ts";
import { BUMP_EPOCH_SQL } from "../memcore/note-store.ts";
import { forgottenLineKeys, lineKeyed, phraseLineKey } from "./line-keys.ts";
import { isDatabaseBusy } from "../db-busy.ts";
import { closeNotebookReview, finishProjectCopy, recordEpoch, passProgress, releaseTopics, toolProgress, markNotebooks, notebookPasses, retireNotebook, stillOwed } from "./kept-passes.ts";
import { forgetNotebookLines, workspacesDiskEmpty } from "../workspace.ts";
import { recordLines } from "./word-sequence.ts";
import { keepLineForgetRequester, botLinesCleaned, holdsHeldLine, owedBotLines, requiredBotFiles } from "./restore.ts";
import { OUTSIDE_NOTE_KIND, memcoreEpochsReload, memcoreOn, MEMCORE_OWNER_ACTIONS, memcoreOwnerDoor, memcoreOwnerPhraseForget, memcoreOwnerPhraseStep0, memcoreRemember, openMemcore, type ChatPhraseForget } from "../memcore/door.ts";
import { holdUnkeyedLegacyNotes } from "../memcore/legacy-v14.ts";
import { fluxDeletesOpen, fluxForgetOpen } from "../flux-memory-spaces.ts";
import { beginNotebookRecovery, notebookStartPending, ownerAwareEdit, keepRecordTurns, registerRescue, turnInProgress, finishNoteFiles, endStaleSessions, reportForget, removeCopyForForget, forgetHeldState, forgetByIdWithNotebook, forgetIdsWithNotebook, forgetPhraseStopped, forgetWritesSettled, retryOwedForgets } from "./forget-one.ts";
import { keptRows, noteForgottenPhrases } from "./forgotten-phrases.ts";
/** The chat side of a phrase forget (D2): the live store, when one is serving. The owner's forget reaches every bot, so the phrase goes on
 * every bot's forgotten list, as the owner's words forget puts its words (forget-one.ts): it is not indexed again (C4d; SITES r15, W-C4S).
 * The lists are written first: a write that fails throws before any chat changes, so the forget answers not stored and its retry sweeps
 * the same chats (and counts their bots' note change) again (Astra a58a16da2c High, W-C4F). */
const memcoreChats=():ChatPhraseForget|undefined=>{const store=executionStore();return store?(phrase,botId,committed)=>{for(const bot of botId?[botId]:store.bots.map(entry=>entry.id))noteForgottenPhrases(database(),bot,[phrase]);return store.forgetPhraseInChats(phrase,botId,committed);}:undefined;};
import { checkUpgradeCopies } from "./upgrade-copies.ts";
import { SERVER_ROOT } from "../proxy-paths.ts";
import { database, memoryHoldCode, transaction } from "../database.ts";
import { announceForgetStamp, withForgetStamp } from "./forget-stamp.ts";
import { MEMORY_OPEN_HOLD } from "./open-set-aside.ts";
import { MEMORY_HELD_MESSAGE } from "./memory-gate.ts";
import { connectionHoldCode } from "./integrity-flags.ts";
import { holdMessage } from "./integrity-pass.ts";
import { assertGenericMemoryTarget, assertNotForgotten, requireMemoryOwner, approveMemory, pinMemory, correctMemory, bindMemoryScope, readCorrectionTarget, rememberMemory, untilKept, rememberedStart, REDACTION } from "./authority.ts";
import { LAM_PROVIDERS } from "../../shared/learn-about-me/parse.ts";
import { markNotebookLines, forgetMemory, memoryDeletionStatus, MEMORY_COUNT_CAP } from "./forget.ts";
import { backgroundMemoryScopes, ensureScope, type MemoryRoster } from "./policy.ts";
import { memoryState } from "./repository.ts";
import { memoryCaptures, memoryRecalls } from "./capture-gate.ts";
import { previewMemoryImport, commitMemoryImport, availableMemoryNotebooks, memoryNotebookLinks, stopTrackingMemoryNotebook, migrateDetectedMemoryNotebooks } from "./import.ts";
import { OWNER_LIST_ASSERTIONS, OWNER_LIST_KINDS, ownerLearnedToday, ownerListExtras, ownerMemoryList } from "./owner-list.ts";
import { CREATED_AT_MAX } from "./schema.ts";
import { redactSecretsInText } from "../redact.ts";
import { pastChatsCounters } from "./past-chats-build.ts";
import type { MemoryEvidenceSpeaker, MemoryListRow, MemoryRecord } from "../../shared/memory.ts";
import { prepareMemorySkillReview } from "../skills.ts";
import { LEARNING_CEILING_MAX, learningCeilingSchema, memoryLearningPatchSchema, readMemoryLearning, retrySkippedRequestSchema, updateMemoryLearning } from "./learning-policy.ts";
import { ceilingReached, learningSpendLedgerId, learningSpendMonth, type LearningCeilingStatus } from "../../shared/memory-learning-contract.ts";
import { releaseDeferrals, retrySkippedSlice } from "./consolidate.ts";
import { clearUnseenExcess, unmeteredPause } from "./extract.ts";
import type { MemoryEvolutionRuntime } from "./evolution-runtime.ts";
import type { ProcedureEvaluatorBridge } from "./procedure-evaluator.ts";
import { memoryHealth } from "./health.ts";
import { forgetParkedThreads } from "./park.ts";
import { revokeAllDisclosures } from "./revocation.ts";
import { checkpointFamily } from "./checkpoints.ts";
import { readLater, reviewBack, reviewEdit, reviewKeep, reviewKeepAll, reviewLater, reviewDrop, reviewList, reviewSources, reviewSummary, reviewUndo } from "./review.ts";
import { sealedTurnSummary } from "./reset-watch.ts";
import { inheritEdge } from "./revoke-commit.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { maskFinancialIdentifiers } from "../../shared/financial-ids.ts";

const SETTINGS="memory-owner-settings";
type Configuration={excludedThreadIds:string[];extractorInstanceId:string|null};
interface Extractor {instanceId:string;label:string;eligible:boolean;reason?:string}
export interface MemoryOwnerOptions {
  learningConnection?:()=>LearningConnection;
  learningDefaultOn?:()=>boolean;
  /** A learning or ceiling save made these deferred completed-source jobs due (consolidate.ts releaseDeferrals), after its commit. */
  learningReleased?:(jobIds:string[])=>void;
  evolution?:MemoryEvolutionRuntime;
  procedureEvolution?:ProcedureEvaluatorBridge;
  humanBindingChanged?:(bindingId:string)=>Promise<void>;
  extractors?:()=>Extractor[];
  runtimeStatus?:()=>{running?:boolean;ready?:boolean;indexing?:boolean;queryCount?:number;error?:string|null;indexNote?:string};
  onModelReady?:()=>Promise<void>;
  startSkillReview?:(input:{botId:string;record:{id:string;version:number};source:string;request:string})=>Promise<{botId:string;threadId:string;messageId:string}>;
  /** Whether the history upgrade runs now (database.ts backgroundUpgradeRunning): the status then serves its table figures from the last reading. */
  upgradeRunning?:()=>boolean;
}
const id=z.string().min(1).max(180),version=z.number().int().positive();
/** A client-made action id: the key that makes a retried call return the first result. */
const actionId=z.string().regex(/^[\w-]{8,80}$/);
const subject={subjectType:z.enum(["bot","room"]),subjectId:id};
/** A list bound in epoch ms, inside the domain a record's created_at may hold (schema.ts CREATED_AT_MAX), so its age key is a safe integer. */
const listTime=z.number().int().min(0).max(CREATED_AT_MAX);
/** The most scope ids one `scope-labels` call resolves. */
export const MEMORY_SCOPE_LABELS_MAX=50;
const actions=z.discriminatedUnion("action",[
  z.object({action:z.literal("learning-history"),botId:id.optional(),cursor:id.optional(),limit:z.number().int().min(1).max(50).optional()}).strict(),
  z.object({action:z.literal("learning-undo"),eventId:id}).strict(),
  z.object({action:z.literal("learning-keep"),eventId:id}).strict(),
  z.object({action:z.literal("waiting-summary")}).strict(),
  z.object({action:z.literal("waiting-list"),subjectType:z.enum(["bot","room","other"]),subjectId:id,tab:z.enum(["waiting","later"]).optional(),cursor:z.string().max(16).optional()}).strict(),
  z.object({action:z.literal("waiting-sources"),id,version}).strict(),
  z.object({action:z.literal("review-keep"),actionId,id,version,correctionPin:z.enum(["transfer","unpin"]).optional()}).strict(),
  z.object({action:z.literal("review-keep-all"),actionId,items:z.array(z.object({id,version}).strict()).min(1).max(500)}).strict(),
  z.object({action:z.literal("review-later"),actionId,id,version}).strict(),
  z.object({action:z.literal("review-drop"),id,version}).strict(),
  z.object({action:z.literal("review-back"),id,version:version.optional()}).strict(),
  z.object({action:z.literal("review-edit"),actionId,id,version,text:z.string().min(1).max(4096),keep:z.boolean().optional(),correctionPin:z.enum(["transfer","unpin"]).optional()}).strict(),
  z.object({action:z.literal("review-undo"),actionId,keepActionId:actionId,id,version}).strict(),
  z.object({action:z.literal("learning-bot"),botId:id,enabled:z.boolean(),learningRevision:z.number().int().nonnegative()}).strict(),
  z.object({action:z.literal("evolution-authorize-classification")}).strict(),
  z.object({action:z.literal("procedure-evaluation-preview"),reviewId:id}).strict(),
  z.object({action:z.literal("procedure-evaluation-authorize"),previewId:id}).strict(),
  z.object({action:z.literal("procedure-evaluation-retry"),reviewId:id}).strict(),
  z.object({action:z.literal("evolution-retry"),jobId:id}).strict(),
  z.object({action:z.literal("evolution-history")}).strict(),
  z.object({action:z.literal("evolution-rollback"),expectedRevision:id,targetRevision:id}).strict(),
  identityReadSchema, identityWriteSchema, identityDeleteSchema, continuityReadSchema,
  z.object({action:z.literal("pip-proposals"),botId:id}).strict(),
  z.object({action:z.literal("pip-proposal-confirm"),botId:id,id,expectedVersion:z.number().int().positive()}).strict(),
  z.object({action:z.literal("pip-proposal-dismiss"),botId:id,id,expectedVersion:z.number().int().positive()}).strict(),
  z.object({action:z.literal("pip-keep"),botId:id,targetId:id,generation:z.number().int().nonnegative(),counterVersion:z.number().int().positive()}).strict(),
  z.object({action:z.literal("pip-reflect-status"),botId:id}).strict(),
  z.object({action:z.literal("pip-reflect-retry"),botId:id}).strict(),
  z.object({action:z.literal("pip-reflect-exclude"),botId:id,threadId:id,excluded:z.boolean()}).strict(),
  z.object({action:z.literal("humans")}).strict(),
  z.object({action:z.literal("human-share"),personId:id,scopeId:id,granted:z.boolean()}).strict(),
  z.object({action:z.literal("human-link"),bindingId:id,expectedRevision:z.number().int().positive(),as:z.enum(["owner","person","unlink"]),personId:id.optional()}).strict(),
  z.object({action:z.literal("list"),query:z.string().max(4096).optional(),scopeId:id.optional(),botId:id.optional(),state:z.enum(["candidate","active","archived","superseded","deleted"]).optional(),cursor:z.string().max(512).optional(),view:z.enum(["search","important","recent","review"]).optional(),
    // the memory screen's filters (MEMORY-UI-BUILD-SPEC r3 1.1): a kind or an assertion outside these lists is refused, and so is any other field
    kinds:z.array(z.enum(OWNER_LIST_KINDS)).min(1).max(8).refine(kinds=>new Set(kinds).size===kinds.length).optional(),assertion:z.enum(OWNER_LIST_ASSERTIONS).optional(),
    threadId:id.optional(),since:listTime.optional(),until:listTime.optional(),pinned:z.boolean().optional(),pinnedFirst:z.boolean().optional()}).strict(),
  z.object({action:z.literal("learned-today"),since:listTime}).strict(),
  z.object({action:z.literal("scope-labels"),scopeIds:z.array(id).min(1).max(MEMORY_SCOPE_LABELS_MAX)}).strict(),
  z.object({action:z.literal("inspect"),id,version}).strict(),
  z.object({action:z.literal("review-as-skill"),id,version,botId:id}).strict(),
  // correctionPin is the owner's explicit choice when an approved correction
  // replaces a pinned fact; it is never defaulted (decision U-16).
  z.object({action:z.literal("approve"),id,version,correctionPin:z.enum(["transfer","unpin"]).optional()}).strict(),
  z.object({action:z.literal("archive"),id,version}).strict(),
  z.object({action:z.literal("restore-archive"),id,version}).strict(),
  z.object({action:z.literal("pin"),id,version,pinned:z.boolean()}).strict(),
  z.object({action:z.literal("correct"),id,version,text:z.string().min(1).max(4096),correctionPin:z.enum(["transfer","unpin"]).optional()}).strict(),
  // Learn about me: one kept line, the exact words the owner saw, and where they came from (a label only)
  z.object({action:z.literal("remember"),actionId,text:z.string().min(1).max(4096),origin:z.object({provider:z.enum(LAM_PROVIDERS),date:z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/).optional()}).strict().optional(),scopeId:id.optional()}).strict(),
  z.object({action:z.literal("promote"),id,version,scopeId:id}).strict(),
  z.object({action:z.literal("forget"),kind:z.enum(["source","record"]),id,revision:z.number().int().nonnegative().optional(),expectedHead:z.discriminatedUnion("state",[
    z.object({state:z.literal("record"),recordId:id,version:z.number().int().positive()}).strict(),
    z.object({state:z.literal("active"),familyId:id,recordId:id,version:z.number().int().positive()}).strict(),
    z.object({state:z.literal("archived"),familyId:id,sequence:z.number().int().positive(),memberRecordId:id,memberVersion:z.number().int().positive()}).strict(),
  ]).optional()}).strict(),
  z.object({action:z.literal("forget-pip"),id,expectedVersion:z.number().int().positive()}).strict(),
  z.object({action:z.literal("bind"),scopeId:id,...subject}).strict(),
  z.object({action:z.literal("project"),path:z.string().min(1).max(4096),...subject}).strict(),
  z.object({action:z.literal("configure"),mode:z.enum(["off","capture","active","paused"]).optional(),excludedThreadIds:z.array(id).max(1000).optional(),extractorInstanceId:id.nullable().optional(),learning:memoryLearningPatchSchema.optional(),ceiling:learningCeilingSchema.optional(),learningRevision:z.number().int().nonnegative().optional()}).strict(),
  retrySkippedRequestSchema,
  z.object({action:z.literal("import-preview"),selections:z.array(z.discriminatedUnion("kind",[
    z.object({kind:z.literal("bot"),botId:id,topic:z.string().max(220).optional()}).strict(),
    z.object({kind:z.literal("section"),section:z.string().max(60)}).strict(),
  ])).min(1).max(20)}).strict(),
  z.object({action:z.literal("import-commit"),previewId:id,track:z.boolean().optional()}).strict(),
  z.object({action:z.literal("import-inventory")}).strict(),
  z.object({action:z.literal("import-review-list"),botId:id.optional(),cursor:id.optional()}).strict(),
  z.object({action:z.literal("enable-and-import")}).strict(),
  z.object({action:z.literal("import-stop-tracking"),id}).strict(),
  z.object({action:z.literal("model-download"),confirm:z.literal(true)}).strict(),
  z.object({action:z.literal("rebuild-index")}).strict(),
]);
export function memoryExtractorInstanceId(){return configuration().extractorInstanceId;}
function configuration():Configuration {
  const row=database().prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(SETTINGS);
  return row?JSON.parse(String(row.intent)):{excludedThreadIds:[],extractorInstanceId:null};
}
function record(row:Record<string,unknown>):MemoryRecord {
  const reviewReason=row.state==="candidate"?candidateReviewReason(database(),String(row.id),Number(row.version)):undefined;
  return {...(reviewReason?{reviewReason}:{}),id:String(row.id),version:Number(row.version),scopeId:String(row.scope_id),kind:String(row.kind),text:maskFinancialIdentifiers(String(row.text)),assertion:row.assertion as MemoryRecord["assertion"],state:row.state as MemoryRecord["state"],ownerPinned:row.owner_pinned===1,validFrom:Number(row.valid_from),validTo:row.valid_to===null?null:Number(row.valid_to),...(row.created_at!==undefined&&row.created_at!==null?{createdAt:Number(row.created_at)}:{})};
}
function getRecord(id:string,version:number){
  const row=database().prepare("SELECT * FROM memory_records WHERE id=? AND version=?").get(id,version);
  if(!row)throw new Error("MEMORY_NOT_FOUND");
  // Learn about me R5.1 C4: every owner route that answers a record shows a forgotten one (RECORD tombstone) with no words, including
  // a version past the newest 64 that keeps its text until the expand phase, and a replayed Keep.
  return forgottenRecord(id,version)?{...record(row),text:""}:record(row);
}
function forgottenRecord(id:string,version:number){
  return ownerForgottenRecords(database(),[[id,version]]).has(`${id}:${version}`);
}
/** Mask a committed Forget in the owner view while its background cleanup is still pending. */
function ownerForgottenRecords(db:ReturnType<typeof database>,pairs:ReadonlyArray<readonly [string,number]>):Set<string>{
  if(!pairs.length)return new Set();
  const gone=db.prepare(`WITH wanted(id,version) AS (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))
    SELECT w.id,w.version FROM wanted w
    WHERE EXISTS(SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=w.id AND (t.revision IS NULL OR t.revision=w.version))
      OR EXISTS(
        WITH RECURSIVE edits(v) AS (
          SELECT w.version UNION SELECT d.parent_version FROM edits
          CROSS JOIN memory_derivations d INDEXED BY memory_derivations_child
            ON d.child_id=w.id AND d.child_version=edits.v AND d.parent_id=w.id
        )
        SELECT 1 FROM edits CROSS JOIN memory_evidence e ON e.record_id=w.id AND e.record_version=edits.v
        CROSS JOIN memory_tombstones t ON t.target_type='source' AND t.target_id=e.source_id
          AND t.reason='owner-forget' AND (t.revision IS NULL OR t.revision=e.source_revision)
      )`).all(JSON.stringify(pairs));
  return new Set(gone.map(row=>`${row.id}:${row.version}`));
}
/** Every thread of the roster: its bots' chats and tasks, its groups' chats and tasks. */
function rosterThreads(roster:MemoryRoster):Set<string>{
  const threads=new Set<string>();
  for(const bot of roster.bots){threads.add(bot.threadId);for(const task of bot.tasks??[])threads.add(task.threadId);}
  for(const group of roster.groups){threads.add(group.threadId);for(const task of group.tasks??[])threads.add(task.threadId);}
  return threads;
}
/** The bot's home thread as the execution store sees it (Main chat), when the store is there. */
function liveHomeThread(botId:string):string|undefined{
  // read only: homeThread can make a chat when the bot has none, and opening the memory list never makes one (Astra B1 M3). Outside the
  // home partition the label falls back to the roster's oldest task.
  const bot=executionStore()?.bot(botId);
  return bot&&(bot.partitionedAt===undefined||isHomePartition(threadPartition(bot,bot.threadId)))?bot.threadId:undefined;
}
/** Who said the words a memory rests on (r3 1.6): `you` for the owner; `person` for anyone else in the chat, with a name only when an active
 * binding holds a display name; `bot` with the roster name. The raw speaker id never leaves the server. */
function evidenceSpeakers(ticket:object,roster:MemoryRoster,db:ReturnType<typeof database>,id:string,version:number):(speaker:string)=>{who:MemoryEvidenceSpeaker;name?:string}{
  let people:Map<string,string>|undefined;
  let ownBot:string|null|undefined;
  const nameOf=(display:unknown)=>{const value=display as {name?:unknown;username?:unknown}|undefined;return typeof value?.name==="string"&&value.name?value.name:typeof value?.username==="string"&&value.username?value.username:undefined;};
  return speaker=>{
    if(speaker==="owner")return {who:"you"};
    // a file the owner dropped on a project's Memory: someone else's words, never the owner's own nor the bot's (project-memory-drop.ts)
    if(speaker==="owner-drop")return {who:"drop"};
    if(speaker.startsWith("person:")){
      if(!people){
        people=new Map();
        for(const binding of humanBindingStatus(ticket).bindings as Array<{id:string;personId:string|null;active:boolean;display?:unknown}>){
          const name=binding.active?nameOf(binding.display):undefined;
          if(!name)continue;
          if(!people.has(binding.id))people.set(binding.id,name);
          if(binding.personId&&!people.has(binding.personId))people.set(binding.personId,name);
        }
      }
      const name=people.get(speaker.slice("person:".length));
      return name?{who:"person",name}:{who:"person"};
    }
    const named=roster.bots.find(bot=>bot.id===speaker)?.name;
    if(named)return {who:"bot",name:named};
    if(ownBot===undefined)ownBot=ownerListExtras(db,[{id,version}],roster).get(`${id}:${version}`)?.bot?.name??null;
    return ownBot?{who:"bot",name:ownBot}:{who:"bot"};
  };
}
function isPipRecord(id:string):boolean{
  const row=database().prepare("SELECT kind FROM memory_records WHERE id=? LIMIT 1").get(id);
  return Boolean(row)&&isPipKind(row!.kind);
}
function reindex(id:string,version:number){
  // Continuity rows never enter the shared recall index.
  if(isPipRecord(id))return;
  database().prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL) ON CONFLICT(record_id,record_version,index_generation) DO UPDATE SET lexical_status='pending',embedding_status='pending',error=NULL").run(id,version);
  database().exec("UPDATE memory_meta SET data_revision=data_revision+1");
  // q1024-memsearch-fable (MAIN-RULING memint-3 (3), OPUS n4:9283 HIGH-1): every owner action that queues a record here (remember,
  // correct, copy to, approve) is the owner's own save, indexed at save time. The controller only notes the record and reads its
  // pending receipt on a later turn of the loop, so a transaction that rolls back leaves nothing to send.
  notifyOwnerSave(id,version);
}
/** MEMSWEEP-1024 (ASTRA-MEMAUDIT 30): the wording an owner edit replaced leaves the index as replaced, like every other supersede
 * (routes.ts correction, consolidate.ts): its receipt is owed again for the versions below the new one that are no longer current. */
function retireReplaced(id:string,next:number){
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='pending-archive' WHERE record_id=? AND record_version<? AND lexical_status IN ('pending','indexed') AND EXISTS(SELECT 1 FROM memory_records r WHERE r.id=record_id AND r.version=record_version AND r.state='superseded')").run(id,next);
}
/** Re-key a project scope stored under an older, non-canonical spelling of
 * `path` so the memories bound to it keep surfacing.
 *
 * Before the native realpath landed, `~/documents/app` and `~/Documents/app`
 * produced two owner_keys for one folder. Adopting the existing row is what
 * keeps this fix from orphaning the scope a user already has: without it the
 * lookup would miss, a second scope would be created, and their memories would
 * quietly stop appearing. Project scopes are one per bound folder, so the scan
 * is over a handful of rows.
 *
 * If a canonically keyed scope already exists the user has both, and merging
 * two scopes' records is not a rename — leave the older row alone rather than
 * collide on it or silently fold one set of memories into another. */
function adoptRespelledProjectScope(path:string):void {
  const db=database();
  if(db.prepare("SELECT 1 FROM memory_scopes WHERE kind='project' AND owner_key=?").get(path))return;
  for(const row of db.prepare("SELECT id,owner_key FROM memory_scopes WHERE kind='project'").all()){
    const owner=String(row.owner_key);
    if(owner===path)continue;
    if(!sameStoredFolder(owner,path))continue;
    db.prepare("UPDATE memory_scopes SET owner_key=?,revision=revision+1 WHERE id=?").run(path,String(row.id));
    return;
  }
}

/** Whether a stored owner_key names the same folder as the freshly canonical
 * `path`.
 *
 * `samePath` settles what is left of a spelling once BOTH sides have been
 * through `realpathSync.native` — which is the one thing a stored key has not
 * been, because it predates that call. So the filesystem, not the string, is
 * the authority here: resolve the stored key too. That is what answers the
 * case this migration exists for, since `samePath` folds case only on Windows
 * and the macOS re-spelling (`~/documents/app` for `~/Documents/app`) is a
 * case difference on a case-insensitive volume.
 *
 * A stored key whose folder is gone cannot be resolved; fall back to comparing
 * the spelling, which still catches a trailing separator or a Windows re-
 * casing. Resolution never widens the match: two spellings resolve alike only
 * when the filesystem says they are one folder. */
function sameStoredFolder(owner:string,path:string):boolean {
  try{return samePath(realpathSync.native(owner),path);}catch{return samePath(owner,path);}
}

function validSubject(roster:MemoryRoster,type:"bot"|"room",id:string){
  if(!(type==="bot"?roster.bots:roster.groups).some(subject=>subject.id===id))throw new Error("MEMORY_SUBJECT_UNKNOWN");
}
function scopeOmission():number{
  const conversations=Number(database().prepare("SELECT count(*) AS n FROM (SELECT 1 FROM memory_scopes WHERE kind='conversation' LIMIT ?)").get(MEMORY_STATUS_SCOPE_LIMIT+1)?.n??0);
  return conversations>MEMORY_STATUS_SCOPE_LIMIT?Number(database().prepare("SELECT count(*) AS n FROM memory_scopes WHERE kind='conversation'").get()?.n??0):0;
}
/** The status's own scope predicate (scopeRows(scopeOmission()>0)): it lists per-conversation scopes only while they are within the limit.
 * One LIMIT-bounded count, never the full one. */
function statusListsConversations():boolean{
  return Number(database().prepare("SELECT count(*) AS n FROM (SELECT 1 FROM memory_scopes WHERE kind='conversation' LIMIT ?)").get(MEMORY_STATUS_SCOPE_LIMIT+1)?.n??0)<=MEMORY_STATUS_SCOPE_LIMIT;
}
type ScopeRow=Record<string,unknown>;
function scopeAudience(roster:MemoryRoster,row:ScopeRow){
  const part=partitionOfScopeKey(String(row.kind),String(row.owner_key));
  if(part?.botId && part.partition.kind!=="home") {
    const p=part.partition;
    const label=p.kind==="general"?"Notes for every team":p.kind==="team"?`Notes for ${teamLabel(p.teamId) ?? "deleted team"}`:p.kind==="project"||p.kind==="room"?`Notes for ${(roster.groups.find(g=>g.id===p.groupId) as {name?:string}|undefined)?.name?.trim() || (p.kind==="project"?"a removed project":"a removed channel")}`:"Notes";
    return {id:String(row.id),kind:String(row.kind),ownerKey:String(row.owner_key),label};
  }
  const named=(row.kind==="bot"?roster.bots:roster.groups).find(item=>item.id===row.owner_key) as {name?:string}|undefined;
  return {id:String(row.id),kind:String(row.kind),ownerKey:String(row.owner_key),label:named?.name||(row.kind==="bot"?"A removed bot":row.kind==="room"||row.kind==="project"?"A removed channel":String(row.owner_key))||"General"};
}
function scopeRows(omitConversations=false):ScopeRow[]{return database().prepare(omitConversations?"SELECT id,kind,owner_key FROM memory_scopes WHERE kind<>'conversation' ORDER BY kind,owner_key":"SELECT id,kind,owner_key FROM memory_scopes ORDER BY kind,owner_key").all();}
/** The audiences for the given scope ids, by primary key: how a record in a per-conversation scope the status left out still gets its name. */
function scopeLabels(roster:MemoryRoster,ids:readonly string[]){
  const read=database().prepare("SELECT id,kind,owner_key FROM memory_scopes WHERE id=?");
  return {scopes:[...new Set(ids)].flatMap(id=>{const row=read.get(id);return row?[scopeAudience(roster,row)]:[];})};
}
interface Manifest {model:string;revision:string;files:Array<{path:string;bytes:number;sha256:string}>}
function manifest():Manifest {
  const packaged=join(SERVER_ROOT,"memory-model-manifest.json");
  return JSON.parse(readFileSync(existsSync(packaged)?packaged:join(SERVER_ROOT,"..","shared","memory-model-manifest.json"),"utf8"));
}
type ModelState={state:"missing"|"unverified"|"downloading"|"ready"|"failed";bytesDownloaded:number;totalBytes:number;revision:string;model:string;error?:string;/** true when the model ships inside the app: nothing to download */bundled?:boolean};
let download:ModelState|undefined;
function modelStatus():ModelState {
  const spec=manifest(),totalBytes=spec.files.reduce((sum,file)=>sum+file.bytes,0);
  if(!supportsNativeMemoryModel())return {state:"failed",bytesDownloaded:0,totalBytes,revision:spec.revision,model:spec.model,error:"This install is missing the runtime that runs the local semantic model on this Mac, so it uses keyword memory. Reinstall Murage to restore smart search."};
  const shipped=bundledModelState(spec);
  if(shipped==="verified")return {state:"ready",bytesDownloaded:totalBytes,totalBytes,revision:spec.revision,model:spec.model,bundled:true};
  if(shipped==="checking")return {state:"unverified",bytesDownloaded:totalBytes,totalBytes,revision:spec.revision,model:spec.model,bundled:true};
  if(download)return {...download};
  let present=0;
  for(const file of spec.files){const path=join(DATA_DIR,"memory-model",file.path);try{const stat=lstatSync(path);if(stat.isFile()&&!stat.isSymbolicLink()&&stat.size===file.bytes)present+=file.bytes;}catch{/* not installed */}}
  return {state:present===totalBytes?"unverified":"missing",bytesDownloaded:present,totalBytes,revision:spec.revision,model:spec.model};
}
async function fileHash(path:string){const hash=createHash("sha256");for await(const bytes of createReadStream(path))hash.update(bytes);return hash.digest("hex");}
function ownedModelPath(parts:string[]){
  let path=DATA_DIR;
  if(existsSync(path)&&lstatSync(path).isSymbolicLink())throw new Error("MEMORY_MODEL_SYMLINK");
  for(const part of ["memory-model",...parts]){
    if(!part||part===".."||part.includes("/")||part.includes("\\"))throw new Error("MEMORY_MODEL_PATH");
    path=join(path,part);if(existsSync(path)&&lstatSync(path).isSymbolicLink())throw new Error("MEMORY_MODEL_SYMLINK");
  }
  return path;
}
async function downloadModel(options:MemoryOwnerOptions){
  const spec=manifest();download={state:"downloading",bytesDownloaded:0,totalBytes:spec.files.reduce((sum,file)=>sum+file.bytes,0),revision:spec.revision,model:spec.model};
  try {
    for(const asset of spec.files){
      const target=ownedModelPath(asset.path.split("/"));mkdirSync(dirname(target),{recursive:true,mode:0o700});
      if(existsSync(target)&&(await stat(target)).size===asset.bytes&&await fileHash(target)===asset.sha256){download.bytesDownloaded+=asset.bytes;continue;}
      const part=ownedModelPath((asset.path+".part").split("/"));
      let offset=existsSync(part)?(await stat(part)).size:0;
      if(offset>asset.bytes)offset=0;
      if(offset<asset.bytes){
        const response=await fetch(`https://huggingface.co/${spec.model}/resolve/${spec.revision}/${asset.path}`,{headers:offset?{Range:`bytes=${offset}-`}:{},signal:AbortSignal.timeout(180000)});
        if(!response.ok||!response.body)throw new Error("MEMORY_MODEL_DOWNLOAD_FAILED");
        if(response.status===206){if(!response.headers.get("content-range")?.startsWith(`bytes ${offset}-`))throw new Error("MEMORY_MODEL_RANGE_INVALID");}else offset=0;
        const file=await open(part,offset?"a":"w",0o600),reader=response.body.getReader();
        try {while(true){const result=await reader.read();if(result.done)break;offset+=result.value.byteLength;if(offset>asset.bytes){await reader.cancel();throw new Error("MEMORY_MODEL_SIZE_MISMATCH");}await file.writeFile(result.value);}}
        finally{reader.releaseLock();await file.close();}
      }
      if((await stat(part)).size!==asset.bytes||await fileHash(part)!==asset.sha256){rmSync(part,{force:true});throw new Error("MEMORY_MODEL_HASH_MISMATCH");}
      renameSync(part,target);download.bytesDownloaded+=asset.bytes;
    }
    // memv2 lane A (A10): the receipts indexed without a model are owed again in pages of at most 256, each one transaction and one journal
    // range row, the producer waiting for the recall applier between pages; a store of one page is adopted before this returns, a longer one
    // goes on in the background and is finished by the next start if the process dies (recall-producers.ts, marker memory-v2:model-adoption).
    startModelAdoption(database());
    await options.onModelReady?.();download.state="ready";
  } catch(error){download.state="failed";download.error=error instanceof Error&&/^MEMORY_MODEL_/.test(error.message)?error.message:"MEMORY_MODEL_DOWNLOAD_FAILED";}
}

export const MEMORY_OLDEST_QUEUED_SQL="SELECT count(*) AS n,min(at) AS at FROM (SELECT v.created_at AS at FROM memory_jobs j JOIN memory_source_versions v ON v.source_id=j.source_id AND v.revision=j.source_revision WHERE j.status IN ('pending','partial','leased','deferred','failed') LIMIT ?)";
export const MEMORY_STATE_COUNT_SQL="SELECT count(*) AS n FROM (SELECT 1 FROM memory_scopes s CROSS JOIN memory_records r INDEXED BY memory_records_scope WHERE r.scope_id=s.id AND r.state=? LIMIT ?)";
/** Above this many scopes the status lists the audiences people choose (bots, rooms, teams, folders, preferences) and leaves out the per-conversation ones,
 * which are most of a long history and only ever read as a record's label. The count says how many were left out. */
export const MEMORY_STATUS_SCOPE_LIMIT=100;
/** The figures of the status that read the memory tables (record counts, the job backlog, the scope list), as last read on a connection. */
interface TableFigures {counts:Record<"candidate"|"active"|"archived"|"superseded"|"deleted",number>;recordsMore:Record<string,boolean>;backlog:{pending:number;leased:number;deferred:number;failed:number;oldestQueuedAt:number|null;more:Record<string,boolean>};omittedScopes:number;scopeRows:ScopeRow[]}
/** While the history upgrade runs, the status serves these from the last reading of the same connection (rc13 real-data run: the capped counts took
 * 128 to 194 ms a call beside the upgrade's I/O); the first call of a connection, the first after an owner's memory action, and every call when no
 * upgrade runs read them afresh. */
let lastFigures:{db:object;figures:TableFigures}|null=null;
/** `status.learning.ceiling` (r3.4): this server-local month's ledger against the stored ceiling; `paused` is derived on every read, never stored.
 *  Fully reserved interruptions alone do not pause learning. */
export function learningCeilingStatus(db:ReturnType<typeof database>,ceiling:{input:number;output:number},at=Date.now()):LearningCeilingStatus{
  const month=learningSpendMonth(at),row=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(learningSpendLedgerId(month));
  const spend=row?JSON.parse(String(row.intent)):{};
  const used={input:Math.max(0,Number(spend.input)||0),output:Math.max(0,Number(spend.output)||0)};
  const limit=ceilingReached(ceiling,used),paused=limit||unmeteredPause(spend);
  return {month,input:ceiling.input,output:ceiling.output,inputUsed:used.input,outputUsed:used.output,paused,...(paused?{pausedBy:limit?"limit" as const:"unseen" as const}:{})};
}
/** Bumped whenever the last reading is forgotten: a reading that began before then is not kept (it may predate an owner's change). */
let figuresGeneration=0;
function forgetFigures(){lastFigures=null;figuresGeneration++;}
export function resetMemoryStatusFigures(){forgetFigures();}
/** The reading of a connection that is being taken one statement per turn of the loop (primeFigures). */
const priming=new WeakMap<object,Promise<void>>();
/** Take the table figures of `db` one statement per turn of the loop and keep them as the last reading (stall r2 M3: the first status call under
 * the upgrade, of a connection or after an owner's action, read every figure in one hold of the loop beside the upgrade's I/O). */
export function primeMemoryStatusFigures(db:ReturnType<typeof database>):Promise<void>{
  const running=priming.get(db);if(running)return running;
  const generation=figuresGeneration;
  const prime=(async()=>{
    const steps=figureSteps(db);
    for(;;){
      const step=steps.next();
      if(step.done){if(db.isOpen&&generation===figuresGeneration)lastFigures={db,figures:step.value};return;}
      await new Promise<void>(resolve=>setImmediate(resolve));
      if(!db.isOpen||database()!==db||generation!==figuresGeneration)return;
    }
  })().finally(()=>{priming.delete(db);});
  priming.set(db,prime);
  return prime;
}
/** The status, with its table figures taken a statement per turn when the upgrade runs and there is no reading to serve yet. */
async function ownerStatusSliced(ticket:object,roster:MemoryRoster,options:MemoryOwnerOptions){
  const db=database();
  let upgrading=false;
  try{upgrading=options.upgradeRunning?.()??false;}catch{upgrading=false;}
  // a reading dropped part-way by an owner's action starts again in slices (1.0.3 Astra r1: it fell through to one synchronous read); a few
  // tries, then the status reads them itself
  for(let tries=0;upgrading&&lastFigures?.db!==db&&tries<4&&db.isOpen&&database()===db;tries++){try{await primeMemoryStatusFigures(db);}catch{break;}}
  return memoryOwnerStatus(ticket,roster,options);
}
/** Shared by the desktop status and the phone's read-only usage projection. */
function readLearningStatus(db:ReturnType<typeof database>,options:MemoryOwnerOptions){
  const {revision,...settings}=readMemoryLearning(db);
  const resolved=options.learningConnection?.();
  const connection=resolved?{instanceId:resolved.instanceId,label:resolved.label,source:resolved.source,reason:resolved.reason,suggestion:resolved.suggestion}:{instanceId:configuration().extractorInstanceId,label:"No connection",source:"none" as const};
  const ceiling=learningCeilingStatus(db,settings.ceiling);
  return {settings,revision,resolved,connection,ceiling};
}
export function memoryOwnerStatus(ticket:object,roster:MemoryRoster,options:MemoryOwnerOptions={}){
  requireMemoryOwner(ticket);const db=database();
  let upgrading=false;
  try{upgrading=options.upgradeRunning?.()??false;}catch{upgrading=false;}
  // 1.0.22 q1022-startmem (MAIN-RULING 2026-11-25T18:04Z): memory set aside at open (MEMORY_UNREADABLE_AT_OPEN) means the tables behind
  // these figures may be the ones that failed (a torn memory_records page). Each figure that cannot be read then reads as empty, so the
  // page opens held and says why, never a 400 "malformed". Outside that hold a failed read still fails as before.
  const asideAtOpen=memoryHoldCode()===MEMORY_OPEN_HOLD;
  const read=<T,>(value:()=>T,empty:T):T=>{if(!asideAtOpen)return value();try{return value();}catch{return empty;}};
  const figures=upgrading&&lastFigures?.db===db?lastFigures.figures:read(()=>tableFigures(db),EMPTY_FIGURES());
  if(!asideAtOpen)lastFigures={db,figures};
  const {counts,recordsMore,omittedScopes}=figures;
  const debt=read(()=>checkpointDebtCount(db,MEMORY_COUNT_CAP+1),0),totalPending=figures.backlog.pending+debt;
  const backlog={...figures.backlog,pending:Math.min(totalPending,MEMORY_COUNT_CAP),more:{...figures.backlog.more,...(totalPending>MEMORY_COUNT_CAP?{pending:true}:{})},oldestQueuedAt:debt?null:figures.backlog.oldestQueuedAt};
  const runtime=options.runtimeStatus?.();
  const {settings,revision,resolved,connection,ceiling}=readLearningStatus(db,options);
  const learning={settings,revision,connection,...(read(()=>learningWaiting(db,resolved?.extractor?.learningPauseConnection??resolved?.extractor?.learningConnection??connection.instanceId),false)?{waiting:true}:{}),defaultOn:options.learningDefaultOn?.()??false,ceiling};
  const hold=memoryHoldCode(),stored=read(()=>String(db.prepare("SELECT mode FROM memory_meta WHERE id=1").get()?.mode??""),"off");
  const model=modelStatus();
  // what the owner is told about capture and recall comes from the same predicates the capture path uses (capture-gate.ts); a hold switches both off
  const deletion=read(()=>memoryDeletionStatus(),null);
  const forget=forgetHeldState(undefined,deletion===null||deletion.pending>0);
  if(read(()=>notebookPending(db),false))forget.pending.push("notebook");
  return {...memoryState(),forget,hold,held:hold!==null,capture:memoryCaptures(stored,hold)?"on":"off",recall:memoryRecalls(stored,hold)?"on":"off",storedMode:stored,holdMessage:hold?holdMessage(hold):null,learning,classificationEvolution:options.evolution?.status()??null,procedureEvolution:options.procedureEvolution?.status(ticket)??null,health:read(()=>memoryHealth(resolved?(resolved.extractor?resolved.instanceId:null):configuration().extractorInstanceId),null),retention:read(()=>memoryRetentionStatus(),null),configuration:configuration(),scopes:figures.scopeRows.map(row=>scopeAudience(roster,row)),scopesOmitted:omittedScopes,records:counts,recordsMore,backlog,model,semantic:semanticIndexStatus({nativeSupported:supportsNativeMemoryModel(),model:model.state,revision:model.revision}),extractors:options.extractors?.()??[],
    deletion,workerError:runtime?.error??null,runtime:runtime??null,sealedTurns:read(()=>sealedTurnSummary(),{threads:0,turns:0,recent:[]}),pastChats:read(()=>pastChatsCounters(db),null)};
}
const EMPTY_FIGURES=():TableFigures=>({counts:{candidate:0,active:0,archived:0,superseded:0,deleted:0},recordsMore:{},backlog:{pending:0,leased:0,deferred:0,failed:0,oldestQueuedAt:null,more:{}},omittedScopes:0,scopeRows:[]});
function tableFigures(db:ReturnType<typeof database>):TableFigures{
  const steps=figureSteps(db);
  for(;;){const step=steps.next();if(step.done)return step.value;}
}
/** The statements of the table figures, a yield after each (primeMemoryStatusFigures runs one per turn of the loop). */
function* figureSteps(db:ReturnType<typeof database>):Generator<void,TableFigures,void>{
  // Every figure here is exact up to MEMORY_COUNT_CAP and then reads "1,000+": a keyed, limited count (the scope+state index, the job status
  // index), so opening Memory costs the same at any history size. Never a count(*) of a table.
  const counts={candidate:0,active:0,archived:0,superseded:0,deleted:0},recordsMore:Record<string,boolean>={};
  // One global capped count per state: the scopes drive an index seek each and the LIMIT caps the whole walk, not each scope.
  const countState=db.prepare(MEMORY_STATE_COUNT_SQL);
  for(const state of Object.keys(counts)){
    const n=Number(countState.get(state,MEMORY_COUNT_CAP+1)?.n??0);
    counts[state as keyof typeof counts]=Math.min(n,MEMORY_COUNT_CAP);if(n>MEMORY_COUNT_CAP)recordsMore[state]=true;
    yield;
  }
  const backlog={pending:0,leased:0,deferred:0,failed:0,oldestQueuedAt:null as number|null,more:{} as Record<string,boolean>};
  let queued=0;
  for(const row of db.prepare(`WITH st(status) AS (VALUES ('pending'),('partial'),('leased'),('deferred'),('failed'))
    SELECT status,(SELECT count(*) FROM (SELECT 1 FROM memory_jobs j WHERE j.status=st.status LIMIT ?)) AS n FROM st`).all(MEMORY_COUNT_CAP+1)){
    const key=(String(row.status)==="partial"?"pending":String(row.status)) as "pending"|"leased"|"deferred"|"failed",n=Number(row.n);
    const total=backlog[key]+n;backlog[key]=Math.min(total,MEMORY_COUNT_CAP);queued+=n;if(total>MEMORY_COUNT_CAP)backlog.more[key]=true;
  }
  yield;
  if(queued<=MEMORY_COUNT_CAP){
    // bounded on its own (1.0.3 Astra r1): the count above may be a turn old when the figures are read in slices, and jobs reopened since must not
    // turn this into a walk of every queued job. Past the cap the oldest is not shown, as when the count was over it.
    const oldest=db.prepare(MEMORY_OLDEST_QUEUED_SQL).get(MEMORY_COUNT_CAP+1);
    backlog.oldestQueuedAt=Number(oldest?.n??0)>MEMORY_COUNT_CAP||oldest?.at===null?null:Number(oldest?.at??0);
    yield;
  }
  const omittedScopes=scopeOmission();
  yield;
  return {counts,recordsMore,backlog,omittedScopes,scopeRows:scopeRows(omittedScopes>0)};
}

/** Add a memory in a project (DESIGN-PROJECTS-1026-r4 6.3, P16): the scope is a room scope, its room is a project of the roster (not a bot
 * pair room), the project is neither closed nor ended, and the room's chat is the owner's (a room bound to a channel person is not). */
export function liveProjectRoom(db:ReturnType<typeof database>,scopeId:string,roster:MemoryRoster):boolean{
  const scope=db.prepare("SELECT owner_key FROM memory_scopes WHERE id=? AND kind='room'").get(scopeId);
  const group=scope&&roster.groups.find(item=>item.id===String(scope.owner_key));
  if(!group||group.dm)return false;
  if(!db.prepare("SELECT 1 FROM project_settings WHERE group_id=? AND closed_at IS NULL AND ended_at IS NULL").get(group.id))return false;
  return isWorkspaceOwner(threadHumanPrincipal(group.threadId,db));
}

/** Owner edit/restore failures are displayed directly by MemorySettings. */
function plainMemoryEditError<T>(action:()=>T):T{
  try{return action();}catch(error){
    const messages:Record<string,string>={
      MEMORY_SOURCE_UNAVAILABLE:"The source for this memory is no longer available.",
      MEMORY_EVIDENCE_UNAVAILABLE:"The evidence for this memory is no longer available.",
      MEMORY_VERSION_CONFLICT:"This memory changed. Refresh and try again.",
      MEMORY_IDENTITY_WRITE_REQUIRED:"Use identity settings to change this memory.",
      MEMORY_CORRECTION_SCOPE_MISMATCH:"This correction and the current memory have different audiences.",
      MEMORY_CORRECTION_PIN_CHOICE_REQUIRED:"Choose whether to transfer or remove the current memory’s pin.",
      MEMORY_CORRECTION_PIN_CHANGED:"The current memory’s pin changed. Review it and try again.",
    };
    if(error instanceof Error && messages[error.message])error.message=messages[error.message];
    throw error;
  }
}

/** The actions that move the waiting count the Inbox adds to Needs you (a memory kept, put off, brought back, edited, undone, removed). */
/** The owner actions that may still run on the old store with the switch on (D4, SITES.md): reads, settings, and actions that only take an
 * old item away or put it off. Every other action, and any action added later, is refused, so none can make a new or newly active old row. */
const OLD_ACTIONS_WITH_CORE=new Set(["list","inspect","learned-today","learning-history","waiting-summary","waiting-list","waiting-sources","scope-labels","humans",
  "import-inventory","import-review-list","pip-proposals","pip-reflect-status","identity-read","continuity-read","evolution-history","model-download","rebuild-index",
  "configure","learning-bot","remember","forget","forget-pip","archive","identity-delete","pip-proposal-dismiss","review-later","review-drop","review-back","review-undo","import-stop-tracking"]);
/** Allowed only in the direction that takes away: unpin, leave a chat out of reflection. (learning-bot is a setting, as configure, which can set the same pause.) */
const OLD_ACTIONS_OFF_ONLY=new Map<string,[string,unknown]>([["pin",["pinned",false]],["pip-reflect-exclude",["excluded",true]]]);
function oldActionAllowed(body:unknown):boolean{
  const fields=body&&typeof body==="object"?body as Record<string,unknown>:{},action=fields.action;
  if(typeof action!=="string")return false;
  const offOnly=OLD_ACTIONS_OFF_ONLY.get(action);
  return offOnly?fields[offOnly[0]]===offOnly[1]:OLD_ACTIONS_WITH_CORE.has(action);
}
const WAITING_MOVERS=new Set(["forget-similar","review-keep","review-keep-all","review-later","review-drop","review-back","review-edit","review-undo","learning-keep","learning-undo","approve","remember","forget","promote","correct","archive","restore-archive"]);
/** MAIN-RULING :17060 (2): a full disk would lose a bot's write made during the pass (workspace.ts saveNotebookFile copies it back after the
 *  replace), so below the server's write floor (read-only-start.ts) the Forget is refused before anything is written, with the existing disk refusal. */
const notebookPending=(db:ReturnType<typeof database>)=>!!db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='import' AND reason='notebook-pending' LIMIT 1").get();
function notebookRoom(){const free=freeDiskBytes(DATA_DIR);if(free===null||free<FLOOR_BYTES)throw diskSpaceError(free===null?"disk-unknown":"disk-full");}
/** Committing the Forget writes the pending digests. A failed or interrupted sweep leaves them for the next press. */
function forgetSelectedFiles(db:ReturnType<typeof database>,roster:Pick<MemoryRoster,"bots">, confirmed:ReturnType<typeof selectedLines>["lines"]){
  const keys=new Set(confirmed.map(line=>phraseLineKey(line.text)));
  if(!keys.size)return;
  const files=confirmed.filter(line=>"file" in line.target);
  if(files.length && memcoreOn()){
    const core=openMemcore(DATA_DIR);
    try {
      const bump=core.database.prepare(BUMP_EPOCH_SQL);
      for(const bot of new Set(files.flatMap(({target})=>"file" in target?[target.bot]:[])))bump.run(bot);
    } finally { memcoreEpochsReload(core); }
  }
  const pass=forgetNotebookLines(roster.bots.map(bot=>bot.id),[],{match:(line,file)=>{
    if(!lineKeyed(line,keys))return false;
    return files.some(({target,text})=>"file" in target&&target.file===file&&text===line.replace(/\r$/,""));
  }});
  if(pass.removed!==files.length)throw new Error("MEMORY_NOTEBOOK_NOT_CLEANED");
  if(pass.failed!==undefined||!pass.complete||workspacesDiskEmpty())throw Object.assign(new Error("MEMORY_NOTEBOOK_NOT_CLEANED"),{status:503});
  // Recovery may have no other owed rows. Record the copy check before retiring its last marker.
  reportForget({});
  db.prepare("UPDATE memory_tombstones SET reason='notebook-complete' WHERE target_type='import' AND reason='notebook-pending' AND content_hash IN (SELECT value FROM json_each(?))").run(JSON.stringify([...keys]));
}
function* notebookSteps(db:ReturnType<typeof database>,roster:Pick<MemoryRoster,"bots">,press?:number,retry=false){
  let failed=false;
  const matches=new Map<number,ReturnType<typeof recordLines>>();
  // Keep the desktop sweep order across an interruption. The database index orders the JSON by bot id.
  const order=new Map(roster.bots.map((bot,i)=>[bot.id,i]));
  for(const pass of notebookPasses(db).sort((a,b)=>(order.get(a.bot)??order.size)-(order.get(b.bot)??order.size))){
    if(!pass.epoch)continue;
    if(matches.size)yield;
    // A retry can finish this notebook and allow a newer owner save while we yield.
    if(!stillOwed(db,pass))continue;
    // A turn that began after the press may have read what this retry removes. Its end takes the pass over.
    if(retry&&pass.epoch!==press&&!keptRows(db).some(row=>row.bot===pass.bot&&recordEpoch(row.pass)===pass.epoch))transaction(tx=>keepRecordTurns(tx,[pass.bot],pass.keys,"record-"+pass.epoch));
    const writers=keptRows(db).filter(row=>row.bot===pass.bot);
    if(pass.epoch!==press&&writers.some(row=>recordEpoch(row.pass)===pass.epoch))continue;
    const match=matches.get(pass.epoch)??recordLines(new Set(pass.keys));
    matches.set(pass.epoch,match);
    if(!order.has(pass.bot)||!forgetNotebookLines([pass.bot],[],{...passProgress(db,pass),match:ownerAwareEdit(pass.bot,writers,()=>match.edit)}).complete){
      failed=true;continue;
    }
    try{transaction(tx=>retireNotebook(tx,pass));}
    catch(error){if(!isDatabaseBusy(error))throw error;failed=true;}
  }
  if(failed)throw Object.assign(new Error("MEMORY_NOTEBOOK_NOT_CLEANED"),{status:503});
}
async function forgetInNotebooks(db:ReturnType<typeof database>,roster:Pick<MemoryRoster,"bots">,press?:number,retry=false){
  const steps=notebookSteps(db,roster,press,retry);
  while(!steps.next().done)await new Promise<void>(resolve=>setImmediate(resolve));
}
export function finishNotebookForgetsAtStart(roster:Pick<MemoryRoster,"bots">,retry=false){
  const db=database(),owed=owedBotLines(db,true);
  // File cleanup must still run if the separate recovery copy is locked.
  finishProjectCopy(db,DATA_DIR,true);
  if(!notebookPasses(db).length&&!owed.size)return;
  notebookRoom();
  finishNoteFiles();
  let failed=false;
  for(const [bot,keys] of owed){
    if(keptRows(db).some(row=>row.bot===bot&&row.pass.includes(":tool-"))||(retry&&turnInProgress(bot)))continue;
    if(!roster.bots.some(entry=>entry.id===bot)||!forgetNotebookLines([bot],[],{match:holdsHeldLine(keys),...toolProgress(db,bot,requiredBotFiles(keys))}).complete){failed=true;continue;}
    try { transaction(tx=>{botLinesCleaned(tx,bot,keys);releaseTopics(tx,bot);}); }
    catch(error){if(!isDatabaseBusy(error))throw error;failed=true;}
  }
  if(retry)return forgetInNotebooks(db,roster,undefined,true);
  Array.from(notebookSteps(db,roster));
  if(failed)throw Object.assign(new Error("MEMORY_NOTEBOOK_NOT_CLEANED"),{status:503});
}
/** `fluxOpen` while Flux has not confirmed every delete, with any key: no screen says "Forgotten" then. `since`: the Forget the answer is about
 *  (fluxForgetOpen); without it (the status, Try again) every open delete counts. */
function withFluxOpen<T>(answer:T,since?:number):T{
  let open=false;
  try{if(since!==undefined)open=fluxForgetOpen(database(),since);else{const {current,other}=fluxDeletesOpen(database(),null);open=current+other>0;}}catch{/* the ledger cannot be read: the Flux card says so by itself */}
  return open&&answer&&typeof answer==="object"?{...answer,fluxOpen:true}:answer;
}
/** When the owner first forgot this memory or message; undefined when it was not. */
function forgottenSince(kind:unknown,id:unknown):number|undefined{
  const at=typeof id==="string"?database().prepare("SELECT min(created_at) AS at FROM memory_tombstones WHERE target_type=? AND target_id=?").get(kind==="source"?"source":"record",id)?.at:null;
  return at===null||at===undefined?undefined:Number(at);
}
export async function memoryOwnerRoute(path:string,body:unknown,ticket:object,roster:MemoryRoster,options:MemoryOwnerOptions={}){
  const action=body&&typeof body==="object"?(body as {action?:unknown}).action:undefined;
  // H211 (b2) S4: every Settings Forget writes a fresh Forget stamp before its first delete (memory/forget-stamp.ts)
  const forgets=path==="/api/memory/action"&&typeof action==="string"&&FORGET_STAMP_ACTIONS.has(action);
  const run=()=>memoryOwnerRouteInner(path,body,ticket,roster,options);
  const started=Date.now();
  const result=forgets?await withForgetStamp(database,run,announceForgetStamp):await run();
  if(path==="/api/memory/action"&&typeof action==="string"&&WAITING_MOVERS.has(action))bumpMessagesVersion();
  if(path==="/api/memory/action" && (action==="notes-forget" || action==="lines-forget" || action==="forget-similar" || action==="forget" || action==="forget-pip")) {
    // a second press makes no new delete: what the first one left open is still this Forget's
    const {kind,id}=body as {kind?:unknown;id?:unknown};
    const answer=reportForget(result);
    const {finished,pending}=forgetHeldState(answer);
    const reported=finished?{...answer,finished}:{...answer,finished,derivedCleanup:"pending",...action==="forget"?{
      stored:false,pending:[...new Set([...((answer as {pending?:string[]}).pending??[]),...pending])]
    }:{}};
    return withFluxOpen(reported,Math.min(started,forgottenSince(kind,id)??started));
  }
  if(action==="inspect")return (result as {record:{state:unknown}}).record.state==="deleted"?withFluxOpen(result,forgottenSince("record",(body as {id?:unknown}).id)):result;
  return path==="/api/memory/status"||action==="forget-retry"?withFluxOpen(result):result;
}
const FORGET_STAMP_ACTIONS=new Set(["forget-similar","notes-forget","lines-forget","forget","forget-pip","forget-retry"]);
/** M18d F3: the owner actions that still run while memory is set aside at the open. */
const OPEN_HOLD_ACTIONS=new Set(["configure","model-download","forget","forget-pip","notes-forget","lines-forget","forget-retry"]);
async function memoryOwnerRouteInner(path:string,body:unknown,ticket:object,roster:MemoryRoster,options:MemoryOwnerOptions={}){
  requireMemoryOwner(ticket);
  if(path==="/api/memory/learning-usage"){
    const {ceiling,connection}=readLearningStatus(database(),options);
    return {learning:{ceiling,connection:{label:connection.label,source:connection.source}}};
  }
  if(path==="/api/memory/status")return ownerStatusSliced(ticket,roster,options);
  if(path!=="/api/memory/action")throw Object.assign(new Error("MEMORY_ROUTE_UNAVAILABLE"),{status:404});
  // SR07 (DESIGN-MEMHOLD-1026 section 2): the owner's Set aside request. MAIN-RULING 2026-12-15T23:54:44Z (q1026-cutreview-r2 BLOCK H1, H3, H5):
  // refused with 409 until SR07 is finished; nothing is read or written, so no pass is asked for (integrity-state.ts requestSetAside has no other
  // caller) and the mover never runs. q1026-memhold-build turns it back on with H1-H5 closed (server/testing/sr07-set-aside.ts).
  if(body&&typeof body==="object"&&(body as {action?:unknown}).action==="set-aside-damaged"){
    if(Object.keys(body).some(key=>key!=="action"))throw Object.assign(new Error("INVALID_MEMORY_ARGUMENTS"),{status:400});
    throw Object.assign(new Error("MEMORY_SET_ASIDE_UNAVAILABLE"),{status:409,code:"MEMORY_SET_ASIDE_UNAVAILABLE"});
  }
  // M18d F3 (DESIGN-M18d v5.2, Sean D5 :33222): memory set aside at this open (open-set-aside.ts MEMORY_OPEN_HOLD) refuses every owner action
  // that reads or keeps memory with the existing words: list and inspect would hand back a forgotten line's copy's record and source, which
  // only the set-aside open protects. Settings and the owner's forgets (they only hide more) still run. The connection's own code is read: a
  // persisted integrity hold read first by memoryHoldCode() would hide it.
  if(connectionHoldCode(database())===MEMORY_OPEN_HOLD&&!(typeof (body as {action?:unknown}|null)?.action==="string"&&OPEN_HOLD_ACTIONS.has((body as {action:string}).action)))throw Object.assign(new Error(MEMORY_HELD_MESSAGE),{status:409,code:"MEMORY_HELD"});
  // 1.0.25 core (server/memcore/door.ts memcoreOwnerDoor): with the switch on, the owner's list of saved notes and the owner's forget of a
  // note are answered there, in every memory mode. With the switch off these two actions do not exist (the line below refuses them).
  const coreAction=body&&typeof body==="object"?(body as {action?:unknown}).action:undefined;
  // DESIGN-FORGETSTART-1026 rev 1 (d): Try again on the card runs the start's pass in this server (409 memory_busy while a forget runs)
  // N1 (MAIN-RULING n4:26298): a Settings forget or Try again sent while a forget VACUUM runs (the start's owed one) waits for it, and for the
  // scrub of its log by the start, before its first write (forget-one.ts forgetWritesSettled; a forget by id has no Stop to wait in)
  if(coreAction==="notes-forget"||coreAction==="forget-retry"||coreAction==="forget-similar")await forgetWritesSettled();
  if(notebookStartPending() && coreAction!=="forget-retry" && typeof coreAction==="string" && FORGET_STAMP_ACTIONS.has(coreAction))
    throw Object.assign(new Error("memory_busy"),{status:409});
  if(coreAction==="forget-similar"){
    const input=z.object({action:z.literal("forget-similar"),ids:z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(10)}).strict().safeParse(body);
    if(!input.success)throw Object.assign(new Error("INVALID_MEMORY_ARGUMENTS"),{status:400});
    if(missingNotebookDisk())return {removed:[],diskMissing:true};
    notebookRoom();
    const ids=[...new Set(input.data.ids)], {lines,stillThere}=selectedLines(roster,ids);
    if(!lines.length)return {removed:[],changed:true,stillThere};
    const db=database(), removed=new Set<string>(), pending=new Set<string>();
    const before=lines.map(({id,text})=>({text,gone:()=>removed.has(id)}));
    return forgetByIdWithNotebook(()=>{
      let stored=true, derivedCleanup="complete";
      const notes=lines.flatMap(({id,target})=>"note" in target?[{id,note:target.note}]:[]);
      for(let i=0;i<notes.length;i+=50){
        const part=notes.slice(i,i+50);
        const result=memcoreOwnerDoor({action:"notes-forget",noteIds:part.map(row=>row.note)},openMemcore(DATA_DIR),memcoreChats());
        if(!("notes" in result)||result.notes!==part.length||!("stored" in result)||!("pending" in result)||!Array.isArray(result.pending))throw new Error("MEMORY_CHANGED");
        for(const row of part)removed.add(row.id);
        for(const item of result.pending)pending.add(item);
        if(!result.stored)stored=false;
      }
      for(const {target,id} of lines)if("record" in target){
        const {record,version}=target;
        const result=forgetMemory(ticket,{kind:"record",id:record,revision:version,expectedHead:{state:"record",recordId:record,version}},"selected");
        if(result.derivedCleanup==="pending")derivedCleanup="pending";
        removed.add(id);
      }
      transaction(tx=>{
        const extra=lines.filter(line=>!("record" in line.target)).map(line=>phraseLineKey(line.text));
        if(extra.length){
          const scope=ensureScope("preferences","person:"+WORKSPACE_OWNER);
          const epoch=Number(tx.prepare("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1 WHERE id=1 RETURNING deletion_epoch").get()!.deletion_epoch);
          markNotebookLines(tx,scope,extra,epoch,true);
        }
        keepLineForgetRequester(tx,lines.map(line=>phraseLineKey(line.text)),"");
        // Only 1.0.26 restore needs the normalized key. Keep it local to the selected notebook's bot.
        for(const {target,text} of lines)if("file" in target)keepLineForgetRequester(tx,forgottenLineKeys(text),target.bot,false,true);
      });
      for(const line of lines)removed.add(line.id);
      return {removed:ids.filter(id=>removed.has(id)),changed:lines.length!==ids.length,stillThere,stored,pending:[...pending],derivedCleanup};
    },before,null,false,()=>{
      forgetSelectedFiles(db,roster,lines);
      return {complete:true};
    });
  }
  if(coreAction==="forget-retry"){
    if((body as {closeNotebookReview?:unknown}).closeNotebookReview===true){
      transaction(closeNotebookReview);
      return {forget:forgetHeldState()};
    }
    if(!beginNotebookRecovery())return {forget:forgetHeldState()};
    try{await finishNotebookForgetsAtStart(roster,true);}catch(error){if((error as Error).message!=="MEMORY_NOTEBOOK_NOT_CLEANED")throw error;}
    await endStaleSessions();
    return {forget:retryOwedForgets()};
  }
  if(memcoreOn()&&typeof coreAction==="string"&&MEMCORE_OWNER_ACTIONS.has(coreAction)){
    const door=(notebook?:()=>void)=>memcoreOwnerDoor(body,openMemcore(DATA_DIR),memcoreChats(),notebook);
    // a phrase sweeps every chat: every turn of every bot is stopped (confirmed) first, as a words forget does, so no running turn writes the
    // words back (Astra :13402/:13438/:13484, door.ts phrase path); a Stop that is not confirmed refuses it (409 MEMORY_FORGET_TURN_RUNNING)
    if(memcoreOwnerPhraseForget(body))return forgetPhraseStopped(door,"owner",(body as {phrase:string}).phrase,()=>memcoreOwnerPhraseStep0(body,openMemcore(DATA_DIR)));
    // The Settings Forget removes the matching lines from every bot's notebook, as well as our stored copies.
    if(coreAction!=="notes-forget")return door();
    const ids=body as {noteIds?:string[]}, core=openMemcore(DATA_DIR).database;
    const seed=Array.isArray(ids.noteIds)&&ids.noteIds.length===1&&typeof ids.noteIds[0]==="string"
      ?core.prepare("SELECT text FROM notes WHERE id=? AND place NOT LIKE 'guest:%' AND coalesce(idem,'') NOT LIKE 'stepback:%' AND kind<>? AND record NOT LIKE 'legacy:%'").get(ids.noteIds[0],OUTSIDE_NOTE_KIND)?.text:undefined;
    const answer=await forgetIdsWithNotebook(door,core,ids,null);
    return offerSimilar(answer,typeof seed==="string"?seed:undefined,roster);
  }
  // D4 (lane q1025-memraw-cutover): with the switch on, no owner action makes a new or newly active record in the old store. Only the actions of
  // OLD_ACTIONS_WITH_CORE run; approving, keeping, editing, correcting, promoting, importing, undoing a learned change (it brings the replaced
  // item back) and every other action are refused before anything is read or written. Approval of a held save is held-approve in the new core.
  if(memcoreOn()&&!oldActionAllowed(body))throw Object.assign(new Error("MEMORY_MOVED_TO_CORE: saves are kept in the new memory now; this old item cannot be kept or changed"),{status:409,code:"MEMORY_MOVED_TO_CORE"});
  const parsed=actions.safeParse(body);if(!parsed.success)throw Object.assign(new Error("INVALID_MEMORY_ARGUMENTS"),{status:400});
  const input=parsed.data,db=database();
  // an owner's action may change the figures: the next status reads them afresh, upgrade or not
  forgetFigures();
  if(input.action==="learning-history")return learningHistory(db,roster,input);
  if(input.action==="learning-undo"||input.action==="learning-keep"){const action=input.action==="learning-undo"?"undo" as const:"keep" as const;return undoOwnsItsTransactions(db,input.eventId,action)?changeLearningEvent(db,input.eventId,action):transaction(()=>changeLearningEvent(db,input.eventId,action));}
  if(input.action==="waiting-summary")return reviewSummary(ticket,roster);
  if(input.action==="waiting-list")return reviewList(ticket,roster,input);
  if(input.action==="waiting-sources")return reviewSources(ticket,roster,input);
  if(input.action==="review-keep")return reviewKeep(ticket,roster,input);
  if(input.action==="review-keep-all")return reviewKeepAll(ticket,roster,input);
  if(input.action==="review-later")return reviewLater(ticket,roster,input);
  if(input.action==="review-drop")return reviewDrop(ticket,roster,input);
  if(input.action==="review-back")return reviewBack(ticket,roster,input);
  if(input.action==="review-edit")return reviewEdit(ticket,roster,input);
  if(input.action==="review-undo")return reviewUndo(ticket,roster,input);
  if(input.action==="learning-bot"){
    validSubject(roster,"bot",input.botId);
    transaction(()=>{const current=readMemoryLearning(db),paused=new Set(current.botsPaused);if(input.enabled)paused.delete(input.botId);else paused.add(input.botId);updateMemoryLearning(db,{botsPaused:[...paused]},input.learningRevision);});
    return memoryOwnerStatus(ticket,roster,options);
  }
  if(input.action.startsWith("evolution-")){
    if(!options.evolution)throw Error("MEMORY_EVOLUTION_RUNTIME_UNAVAILABLE");
    if(input.action==="evolution-authorize-classification")return options.evolution.authorize(ticket);
    if(input.action==="evolution-retry")return options.evolution.retry(ticket,input.jobId);
    if(input.action==="evolution-history")return options.evolution.history(ticket);
    if(input.action==="evolution-rollback"){
      try{return options.evolution.rollback(ticket,input.expectedRevision,input.targetRevision);}
      catch(error){if(error instanceof Error&&error.message==="MEMORY_EVOLUTION_CONFLICT")throw Object.assign(error,{status:409});throw error;}
    }
  }
  if(input.action.startsWith("procedure-evaluation-")){
    if(!options.procedureEvolution)throw Error("PROCEDURE_EVALUATOR_UNAVAILABLE");
    if(input.action==="procedure-evaluation-preview")return options.procedureEvolution.preview(ticket,input.reviewId);
    if(input.action==="procedure-evaluation-authorize")return options.procedureEvolution.authorize(ticket,input.previewId);
    if(input.action==="procedure-evaluation-retry")return options.procedureEvolution.retry(ticket,input.reviewId);
  }
  if(input.action==="scope-labels")return scopeLabels(roster,input.scopeIds);
  if(input.action==="humans")return humanBindingStatus(ticket);
  if(input.action==="human-share")return shareHumanScope(ticket,input);
  if(input.action==="human-link"){const result=linkHumanBinding(ticket,input);await options.humanBindingChanged?.(input.bindingId);return result;}
  if(input.action==="promote"){
    const details=db.prepare("SELECT partition FROM memory_record_details WHERE record_id=? AND record_version=?").get(input.id,input.version);
    if(details?.partition==="identity")throw new Error("MEMORY_IDENTITY_WRITE_REQUIRED");
  }
  // Owner-authored continuity changes only through its own actions (PIP): the
  // generic record controls would bump installation revisions, skip the
  // per-kind cap, or hand its text to another dispatch path.
  if(("id" in input)&&("version" in input)&&["review-as-skill","archive","restore-archive","approve","correct"].includes(input.action)&&isPipRecord(String(input.id)))
    throw new Error(input.action==="review-as-skill"?"MEMORY_IDENTITY_PIP_NOT_SKILL":"MEMORY_IDENTITY_PIP_USE_CONTINUITY");
  if(input.action==="forget")rejectGenericForgetOfPip(ticket,input);
  if(input.action==="identity-read")return readBotIdentity(ticket,input.botId,roster,input.cursor);
  if(input.action==="identity-write")return writeBotIdentity(ticket,input,roster);
  if(input.action==="identity-delete")return deleteBotIdentity(ticket,input,roster);
  if(input.action==="continuity-read")return readContinuity(ticket,input.botId,roster);
  if(input.action==="pip-proposals")return {proposals:listProposals(ticket,input.botId,roster),counters:pipDisputes(ticket,input.botId,roster)};
  if(input.action==="pip-proposal-confirm")return confirmPipProposal(ticket,input,roster);
  if(input.action==="pip-proposal-dismiss")return dismissPipProposal(ticket,input,roster);
  if(input.action==="pip-keep")return keepPipRecord(ticket,input,roster);
  if(input.action==="pip-reflect-exclude"){
    requireMemoryOwner(ticket);
    const bot=roster.bots.find(b=>b.id===input.botId);
    if(!bot||![bot.threadId,...(bot.tasks??[]).map(t=>t.threadId)].includes(input.threadId))throw new Error("MEMORY_SUBJECT_UNKNOWN");
    setReflectExcluded(input.botId,input.threadId,input.excluded);return {ok:true};
  }
  if(input.action==="pip-reflect-status"){requireMemoryOwner(ticket);return reflectionStatus(input.botId);}
  if(input.action==="pip-reflect-retry"){requireMemoryOwner(ticket);retryReflection(input.botId);return {ok:true};}
  // a record kept from a file dropped on a project's Memory names that file (MAIN-RULING on :21158): one point read of its own evidence
  const withDroppedFrom=<T extends {id:string;version:number}>(item:T):T&{droppedFrom?:string}=>{
    const file=(db.prepare("SELECT json_extract(v.payload,'$.file') AS file FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id JOIN memory_source_versions v ON v.source_id=e.source_id AND v.revision=e.source_revision WHERE e.record_id=? AND e.record_version=? AND s.kind='memory-drop' AND s.speaker='owner-drop' LIMIT 1").get(item.id,item.version) as {file?:unknown}|undefined)?.file;
    return typeof file==="string"&&file?{...item,droppedFrom:file}:item;
  };
  if(input.action==="list"){
    // a chat filter names a thread of the roster, never an arbitrary id
    if(input.threadId&&!rosterThreads(roster).has(input.threadId))throw Object.assign(new Error("INVALID_MEMORY_ARGUMENTS"),{status:400});
    const {rows:page,...result}=await ownerMemoryList({...input,screen:!input.view},roster);
    // Export reads the shared page to detect and reject a Forget racing with its snapshot.
    const forgotten=ownerForgottenRecords(db,page.map(row=>[String(row.id),Number(row.version)]));
    const rows=forgotten.size?page.filter(row=>!forgotten.has(`${row.id}:${row.version}`)):page;
    const extras=ownerListExtras(db,rows,roster,liveHomeThread);
    return {...result,records:rows.map(row=>{const extra=extras.get(`${row.id}:${row.version}`);return {...withDroppedFrom(record(row)),chat:extra?.chat??null,bot:extra?.bot??null,scopeKind:(extra?.scopeKind??null) as MemoryListRow["scopeKind"]};})};
  }
  if(input.action==="learned-today")return ownerLearnedToday(input,roster);
  if(input.action==="inspect"){
    const current=getRecord(input.id,input.version);let remaining=32768;
    // Learn about me R5.1 C4: a forgotten record (RECORD tombstone) shows no words, even a version past the newest 64 that keeps its
    // text until the expand phase.
    // A deleted record (a project copy a Forget ended with its source kept for a sibling memory) shows no evidence either (MAIN :17234 (1)).
    if(forgottenRecord(input.id,input.version)||current.state==="deleted")return {forgotten:true,record:{...current,state:"deleted" as const,text:""},evidence:[],earlier:[],lineage:[],correction:null};
    // tool rows are not shown as where a memory came from (r3 1.6); the speaker is judged on the record's first 64 evidence rows, so a record
    // resting on many tool rows costs one bounded read, not its whole evidence (Astra B1 H2)
    const evidence=db.prepare("SELECT e.*,s.speaker,v.payload,v.content_hash FROM (SELECT * FROM memory_evidence WHERE record_id=? AND record_version=? LIMIT 64) e JOIN memory_sources s ON s.id=e.source_id JOIN memory_source_versions v ON v.source_id=e.source_id AND v.revision=e.source_revision WHERE s.speaker<>'tool' LIMIT 21").all(input.id,input.version);
    if(evidence.length>20)throw new Error("MEMORY_RESPONSE_LIMIT");
    const speakers=evidenceSpeakers(ticket,roster,db,input.id,input.version);
    const evidenceTail = Boolean(db.prepare("SELECT 1 FROM memory_evidence WHERE record_id=? AND record_version=? LIMIT 1 OFFSET 64").get(input.id,input.version));
    const historyTail = Boolean(db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version<? ORDER BY version DESC LIMIT 1 OFFSET 64").get(input.id,input.version));
    const lineage = db.prepare("SELECT parent_id AS id,parent_version AS version FROM memory_derivations WHERE child_id=? AND child_version=? LIMIT 101").all(input.id,input.version);

    // earlier versions: the replaced wordings below this one, newest first; a version forgotten on its own is left out. The state is judged on
    // the 64 versions below this one, so a record with a long run of archived versions (checkpoint rollovers) is one bounded read (Astra B1 H2)
    const earlierWindow=db.prepare("SELECT version,text,valid_to FROM (SELECT version,text,valid_to,state FROM memory_records WHERE id=? AND version<? ORDER BY version DESC LIMIT 64) WHERE state='superseded' ORDER BY version DESC LIMIT 21").all(input.id,input.version) as Array<Record<string,unknown>>;
    const earlier=earlierWindow.filter(row=>!forgottenRecord(input.id,Number(row.version))).map(row=>({version:Number(row.version),text:maskFinancialIdentifiers(String(row.text)),replacedAt:row.valid_to===null?null:Number(row.valid_to)}));
    const incomplete = evidenceTail || historyTail || earlierWindow.length > 20 || lineage.length > 100;
    earlier.length = Math.min(20, earlier.length); lineage.length = Math.min(100, lineage.length);
    // A stale member must never confirm the newer member which replaced it.
    const family=current.kind==="checkpoint"?checkpointFamily(db,input.id,input.version):undefined;
    const expectedHead=family?.state==="archived"&&current.state==="archived"
      ? {state:"archived",familyId:family.family_id,sequence:family.sequence,memberRecordId:input.id,memberVersion:input.version}
      : family?{state:"active",familyId:family.family_id,recordId:input.id,version:input.version}:undefined;
    return {record:withDroppedFrom(current),...expectedHead?{expectedHead}:{},...current.state==="candidate"?{later:!!readLater(db)[input.id]}:{},evidence:evidence.map(row=>{const payload=JSON.parse(String(row.payload)),bytes=Buffer.from(payload.text??"").subarray(Number(row.start_byte),Number(row.end_byte));if(bytes.length>remaining)throw new Error("MEMORY_RESPONSE_LIMIT");remaining-=bytes.length;
      const said=speakers(String(row.speaker));
      // a drop is named by its file, as its source line says ("From <file>, dropped by you")
      if(said.who==="drop"&&typeof payload.file==="string"&&payload.file)said.name=payload.file;
      return {sourceId:String(row.source_id),revision:Number(row.source_revision),startByte:Number(row.start_byte),endByte:Number(row.end_byte),text:redactSecretsInText(bytes.toString("utf8")),path:typeof payload.path==="string"?payload.path:undefined,hash:String(row.content_hash),
        ...(typeof payload.occurredAt==="number"||typeof payload.occurredAt==="string"?{at:payload.occurredAt}:{}),who:said.who,...(said.name?{name:said.name}:{}),
        // the 1.0.15 inspect view reads `speaker`: a role word only, never the raw id (removed with that view, MEM-UI-B4)
        speaker:said.who==="you"?"owner":said.who==="person"?"person:":said.who==="drop"?"drop":"bot"};}),earlier,lineage,...incomplete?{incomplete:true}:{},
      correction:current.state==="candidate"?readCorrectionTarget(db,input.id,input.version):null};
  }
  if(input.action==="review-as-skill"){
    const bot=roster.bots.find(item=>item.id===input.botId);
    if(!bot)throw new Error("MEMORY_SUBJECT_UNKNOWN");
    if(!options.startSkillReview)throw new Error("MEMORY_SKILL_REVIEW_UNAVAILABLE");
    const current=getRecord(input.id,input.version);
    // The owner may inspect everything, but dispatching into another audience
    // is a disclosure. Require existing bot/private-thread access, not implicit sharing.
    const allowed=db.prepare(`SELECT id FROM memory_scopes WHERE
      (kind='bot' AND owner_key=?) OR (kind='conversation' AND owner_key=?) OR (kind='team' AND owner_key=?)
      UNION SELECT scope_id AS id FROM memory_scope_bindings WHERE subject_type='bot' AND subject_id=? AND state='granted'`).all(bot.id,bot.threadId,bot.section?.trim()||"",bot.id);
    const liveBot=executionStore()?.bot(bot.id);
    if(liveBot?.partitionedAt!==undefined && !backgroundMemoryScopes(bot.id,homeThread(liveBot).threadId,roster).includes(current.scopeId))throw new Error("MEMORY_SKILL_AUDIENCE_DENIED");
    if(!allowed.some(scope=>scope.id===current.scopeId))throw new Error("MEMORY_SKILL_AUDIENCE_DENIED");
    const review=prepareMemorySkillReview(ticket,bot.id,input.id,input.version);
    try {return {workflow:"learn",...await options.startSkillReview(review),source:review.source,record:review.record};}
    catch(error){db.prepare("UPDATE memory_scope_bindings SET state='revoked' WHERE id=?").run(review.source.replace("learn:memory-review:","memory-skill-review:"));throw error;}
  }
  if(input.action==="archive"){archiveMemoryRecord(ticket,input.id,input.version);return {record:getRecord(input.id,input.version)};}
  if(input.action==="restore-archive"){plainMemoryEditError(()=>restoreArchivedMemoryRecord(ticket,input.id,input.version));return {record:getRecord(input.id,input.version)};}
  if(input.action==="approve"){approveMemory(ticket,input.id,input.version,input.correctionPin?{correctionPin:input.correctionPin}:{});reindex(input.id,input.version);return {record:getRecord(input.id,input.version)};}
  // MEMSWEEP-1024 (ASTRA-MEMAUDIT 30): an owner remember or edit and its index receipt are ONE transaction, so a failure between them
  // leaves neither (the owner's retry then does both), never a current memory that search was not told about. Approve gets its receipt
  // inside the approval itself (q1024-memrecall, authority.ts).
  // D4 (lane q1025-memraw-cutover): with the switch on the owner's line is a note in the new core and the old store gets no row
  if(input.action==="remember"&&memcoreOn()){
    // P16 with the core on: memcoreRemember keeps the owner's lines in one place and has no project, so a project Add is refused with nothing written
    if(input.scopeId)throw Object.assign(new Error("MEMORY_SCOPE_DENIED"),{status:403});
    if(memoryState().mode!=="active")throw Object.assign(new Error("Turn memory on to keep lines."),{status:409,code:"MEMORY_NOT_ACTIVE"});
    const safe=redactSecretsInText(input.text).trim();
    if(!safe.replace(REDACTION,"").replace(/[\s\p{P}\p{S}]/gu,""))throw Object.assign(new Error("That line looked like a key or password, so it was not kept."),{status:400,code:"MEMORY_TEXT_REDACTED"});
    return memcoreRemember(openMemcore(DATA_DIR),{actionId:input.actionId,text:safe,at:rememberedStart(input.origin?.date).at});
  }
  if(input.action==="remember"){const kept=transaction(()=>{const done=rememberMemory(ticket,input,scopeId=>liveProjectRoom(db,scopeId,roster));if(done.fresh)reindex(done.id,done.version);return done;});return {record:getRecord(kept.id,kept.version),...(kept.duplicate?{duplicate:true as const}:{})};}
  if(input.action==="pin"){pinMemory(ticket,input.id,input.version,input.pinned,roster);return {record:getRecord(input.id,input.version)};}
  if(input.action==="correct"){const next=plainMemoryEditError(()=>transaction(()=>{const made=correctMemory(ticket,input.id,input.version,input.text,{correctionPin:input.correctionPin});reindex(input.id,made);retireReplaced(input.id,made);return made;}));return {record:getRecord(input.id,next)};}
  if(input.action==="promote"){
    // Copy to (spec r3 3): never a continuity or identity row, never a forgotten one, only an active original, and only to another
    // audience the status itself lists (scopeRows: every scope, or no per-conversation scope once those pass the status limit).
    return transaction(()=>{assertGenericMemoryTarget(db,input.id,input.version);assertNotForgotten(db,input.id,input.version);
      const original=getRecord(input.id,input.version);if(original.state!=="active")throw new Error("MEMORY_VERSION_CONFLICT");
      if(input.scopeId===original.scopeId||!db.prepare("SELECT 1 FROM memory_scopes WHERE id=? AND (kind<>'conversation' OR ?)").get(input.scopeId,statusListsConversations()?1:0))throw new Error("MEMORY_SCOPE_DENIED");
      const copy=randomUUID();insertMemoryRecord(db,{id:copy,version:1,scopeId:String(input.scopeId),kind:String(original.kind),text:String(original.text),assertion:"owner-statement",state:"active",validFrom:Date.now(),validTo:untilKept({valid_to:original.validTo}),createdAt:Date.now()});db.prepare("INSERT INTO memory_derivations VALUES(?,?,?,1)").run(original.id,original.version,copy);inheritEdge(db,{kind:"record",id:copy,version:1},{kind:"record",id:original.id,version:original.version});
      db.exec("UPDATE memory_meta SET policy_revision=policy_revision+1");reindex(copy,1);return {record:getRecord(copy,1)};});
  }
  if(input.action==="forget"){
    // B2 (spec r3 2.1): a second tap on a record already forgotten whole (or, the screen's press, at the version it names) makes no second forget (NULL revisions are distinct in the
    // UNIQUE index, so the insert alone would not stop it). A confirmation naming a head (M0) is checked by the fence instead, which
    // refuses a head already forgotten (MEMORY_CHANGED) before any write.
    // MAIN-RULING :32584 (Sean's sentence :16940, ":17234 (1)" withdrawn on this point): the forgotten words also leave every bot's notebook
    // files, in one pass right after the commit; a second press runs the pass again, so it also finishes what a failed or cut-short pass left
    // A notebook failure after deletion skips the normal response.
    registerRescue();
    if(input.kind==="record")notebookRoom();
    let press:number|undefined;
    if(input.kind==="record"&&input.expectedHead===undefined){
      const prior=db.prepare("SELECT id,content_hash FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS ? LIMIT 1").get(input.id,input.revision??null);
      if(prior){
        checkUpgradeCopies(DATA_DIR);
        // Only the first explicit press on a separately saved copy owes another pass.
        if(typeof prior.content_hash==="string"&&/^(?:text|line):/.test(prior.content_hash))transaction(()=>{
          db.exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1 WHERE id=1");
          db.prepare(`INSERT INTO memory_tombstones SELECT ?,'import',scope_id,NULL,?,deletion_epoch,'notebook-pending',?
            FROM memory_records,memory_meta WHERE memory_records.id=? AND version=? AND memory_meta.id=1`).run(randomUUID(),prior.content_hash,Date.now(),input.id,input.revision??null);
          const keys=[String(prior.content_hash)], bots=roster.bots.map(bot=>bot.id);
          const epoch=Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch);
          press=epoch;
          keepRecordTurns(db,bots,keys,"record-"+epoch);
          markNotebooks(db,bots,keys,epoch);
          db.prepare("UPDATE memory_tombstones SET content_hash=NULL WHERE id=?").run(prior.id);
        });
        await forgetInNotebooks(db,roster,press,true);
        return {status:"excluded" as const,already:true as const,derivedCleanup:"complete" as const};
      }
    }
    // FORGET-DESIGN-1222 A15 + B8 (W16): a source Forget names the records its words became, as exact (id, version) pairs (evidence on the
    // forgotten revision and on the bring-in copies that cite it, the same copy rule as forget.ts's place step, then derivation children version by version; a chunk id is shared across source revisions, import.ts:267), read
    // before the commit blanks them. A pin the core bring-over made of one (`legacy:<id>:<v>`, legacy-v14.ts) leaves every bot right before the
    // commit, even worded otherwise; a failure answers an error and is not hidden
    const migrated=input.kind==="source"&&memcoreOn()?(db.prepare(`WITH RECURSIVE candidates(id) AS (
        SELECT bring_in_id FROM memory_source_origins WHERE origin_id=$source
        UNION SELECT c.id FROM memory_sources s JOIN memory_sources c ON c.thread_id=s.thread_id AND c.message_id=s.message_id
          WHERE s.id=$source AND s.kind<>'bring-in' AND c.kind='bring-in'
      ), copies(id,hit) AS (
        SELECT c.id, CASE WHEN c.state='deleted' THEN $rev IS NULL ELSE (
          SELECT max($rev IS NULL OR json_extract(ref.value,'$.revision')=$rev)
          FROM memory_source_versions v, json_each(v.payload,'$.broughtFrom.sources') ref
          WHERE v.source_id=c.id AND v.revision=c.revision AND ref.type='object'
            AND json_extract(ref.value,'$.id')=$source AND json_type(ref.value,'$.revision')='integer'
        ) END FROM candidates JOIN memory_sources c ON c.id=candidates.id
      ), r(id,v) AS (SELECT record_id,record_version FROM memory_evidence WHERE source_id=$source AND ($rev IS NULL OR source_revision=$rev)
        UNION SELECT record_id,record_version FROM memory_evidence WHERE source_id IN (SELECT id FROM copies WHERE hit IS NOT 0)
        UNION SELECT d.child_id,d.child_version FROM memory_derivations d JOIN r ON d.parent_id=r.id AND d.parent_version=r.v) SELECT id,v FROM r`).all({$source:input.id,$rev:input.revision??null})).map(row=>`legacy:${String(row.id)}:${Number(row.v)}`):[];
    // design-forgetpins D2: after the purge emptied that evidence, the word-free keys and reach pairs its purge kept (legacy-v14.ts keepForgetKeys) name the
    // same pins; always the union, as links made after a purge live only in the evidence until the next purge
    if(input.kind==="source"&&memcoreOn()){const core=openMemcore(DATA_DIR).database;
      for(const table of ["legacy_forget_keys","legacy_forget_reach"])if(core.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))for(const row of core.prepare(`SELECT DISTINCT record_id,record_version FROM ${table} WHERE source_id=$source AND ($rev IS NULL OR source_revision=$rev)`).all({$source:input.id,$rev:input.revision??null})){
        const key=`legacy:${String(row.record_id)}:${Number(row.record_version)}`;if(!migrated.includes(key))migrated.push(key);}}
    // the pins go BEFORE the legacy Forget commits, which blanks the evidence naming them: a stop or failure in between leaves the source to
    // forget again with its pins already gone, never a forgotten source whose pins nothing can find (Astra 602079d1b2 High; W16(b))
    if(migrated.length){const index=openMemcore(DATA_DIR);try{const done=index.forget(migrated);if(done.left>0)throw Object.assign(new Error("MEMORY_FORGET_CORE_LEFT"),{status:500});}finally{memcoreEpochsReload(index);}}
    // design-forgetpins D4: where the purge ran before any key was kept, the brought-over notes no key names are set aside (archived) before
    // the legacy Forget commits, and the answer stays pending: Murage can no longer tell which of them rest on this source
    let held:number|null=null;
    if(input.kind==="source"&&memcoreOn()){const index=openMemcore(DATA_DIR);try{held=holdUnkeyedLegacyNotes(index.database);}finally{memcoreEpochsReload(index);}}
    const seed=input.kind==="record"&&input.revision&&!memoryHoldCode()
      ?db.prepare(`SELECT text FROM memory_records r WHERE id=? AND version=? AND state<>'deleted' AND id NOT LIKE 'legacy:%'
        AND NOT EXISTS(SELECT 1 FROM memory_evidence e LEFT JOIN memory_sources s ON s.id=e.source_id
          WHERE e.record_id=r.id AND e.record_version=r.version AND (s.speaker IS NOT 'owner' OR s.id NOT LIKE 'message:%'))`).get(input.id,input.revision)?.text:undefined;
    const forgotten=forgetMemory(ticket,input,input.kind==="record"&&((tx,keys,epoch)=>{
      const bots=roster.bots.map(bot=>bot.id);
      press=epoch;
      keepRecordTurns(tx,bots,keys,"record-"+epoch);
      markNotebooks(tx,bots,keys,epoch);
    }));
    if(input.kind==="record")await forgetInNotebooks(db,roster,press,true);
    return held===null?offerSimilar(forgotten,typeof seed==="string"?seed:undefined,roster):{...forgotten,derivedCleanup:"pending" as const,pending:["legacy-notes-held"],legacyNotesHeld:held};
  }
  if(input.action==="forget-pip"){
    // B2 (spec r3 2.2): the screen's Forget for a continuity row, through the one version-fenced PIP delete. Read by id at any version, so a
    // stale version reaches the fence and answers MEMORY_VERSION_CONFLICT.
    requireMemoryOwner(ticket);
    const row=db.prepare("SELECT scope_id,kind,version FROM memory_records WHERE id=? AND state='active' LIMIT 1").get(input.id);
    if(!row||!isPipKind(row.kind))throw new Error("MEMORY_NOT_FOUND");
    return deletePipRecord(input.id,String(row.scope_id),input.expectedVersion,{committed:removeCopyForForget});
  }
  if(input.action==="bind"){validSubject(roster,input.subjectType,input.subjectId);bindMemoryScope(ticket,input.scopeId,input.subjectType,input.subjectId);return {ok:true};}
  if(input.action==="project"){
    validSubject(roster,input.subjectType,input.subjectId);if(!isAbsolute(input.path))throw new Error("MEMORY_PROJECT_PATH_REQUIRED");
    // Native realpath: the JavaScript one follows links but keeps the spelling
    // it was given, so on Windows and on a case-insensitive macOS volume the
    // same folder produced a different owner_key per spelling — two project
    // scopes for one folder, and memories that silently stopped surfacing.
    const path=realpathSync.native(input.path);if(!lstatSync(path).isDirectory())throw new Error("MEMORY_PROJECT_DIRECTORY_REQUIRED");
    adoptRespelledProjectScope(path);
    const scopeId=ensureScope("project",path);bindMemoryScope(ticket,scopeId,input.subjectType,input.subjectId);return {scopeId,path};
  }
  if(input.action==="configure"){
    const current=configuration();
    if(input.extractorInstanceId && !options.extractors?.().some(engine=>engine.instanceId===input.extractorInstanceId&&engine.eligible))throw new Error("MEMORY_EXTRACTOR_UNAVAILABLE");
    if(input.excludedThreadIds){const threads=new Set([...roster.bots.flatMap(bot=>[bot.threadId,...(bot.tasks??[]).map(task=>task.threadId)]),...roster.groups.flatMap(group=>[group.threadId,...(group.tasks??[]).map(task=>task.threadId)])]);if(input.excludedThreadIds.some(thread=>!threads.has(thread)))throw new Error("MEMORY_THREAD_UNKNOWN");}
    const released:string[]=[];
    transaction(()=>{const updated={excludedThreadIds:input.excludedThreadIds??current.excludedThreadIds,extractorInstanceId:input.extractorInstanceId===undefined?current.extractorInstanceId:input.extractorInstanceId};const scope=ensureScope("workspace",memoryState().installationId);
      if(input.learning||input.ceiling){
        const before=readMemoryLearning(db).ceiling;
        const next=updateMemoryLearning(db,{...input.learning,...input.ceiling?{ceiling:input.ceiling}:{}},input.learningRevision);
        // An explicit ceiling save accepts unseen usage on each raised or maximum side.
        const acceptsUnseen = (next.ceiling.input > before.input || (input.ceiling !== undefined && next.ceiling.input === LEARNING_CEILING_MAX))
          && (next.ceiling.output > before.output || (input.ceiling !== undefined && next.ceiling.output === LEARNING_CEILING_MAX));
        if (acceptsUnseen) clearUnseenExcess(db);
        // Accepted unseen usage also frees sources held until next month.
        if (acceptsUnseen || next.ceiling.input > before.input || next.ceiling.output > before.output) released.push(...releaseDeferrals(db, "spend-ceiling"));
        // A learning save can restore the pace (calls per minute, output per call): what it deferred is due now, not next minute.
        if (input.learning) released.push(...releaseDeferrals(db, "budget-exhausted"));
      }
      db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','owner-settings',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent").run(SETTINGS,scope,JSON.stringify(updated));
      const was=memoryState().mode;
      if(input.mode)db.prepare("UPDATE memory_meta SET mode=?").run(input.mode);
      // Pause and resume write the mode and nothing else: reads are refused while memory is not active (routes.ts MEMORY_NOT_ACTIVE), so
      // nothing shown is withdrawn and no recall view has to be built again on resume. Every change that narrows what memory may read
      // (off, excluded chats, the extractor, learning) still moves both revisions and ends every disclosure.
      const pauseOnly=(input.mode==="paused"||input.mode==="active")&&(was==="paused"||was==="active")&&input.excludedThreadIds===undefined&&input.extractorInstanceId===undefined&&!input.learning&&!input.ceiling;
      if(pauseOnly)return;
      db.exec("UPDATE memory_meta SET policy_revision=policy_revision+1,data_revision=data_revision+1");revokeAllDisclosures(db,"memory-settings");
      db.prepare("UPDATE memory_sources SET state='retired' WHERE thread_id IN (SELECT value FROM json_each(?)) AND state='active'").run(JSON.stringify(updated.excludedThreadIds));
      db.prepare("UPDATE memory_jobs SET status='cancelled',lease_generation=lease_generation+1 WHERE source_id IN (SELECT id FROM memory_sources WHERE thread_id IN (SELECT value FROM json_each(?))) AND status NOT IN ('complete','cancelled')").run(JSON.stringify(updated.excludedThreadIds));
      forgetParkedThreads(db,updated.excludedThreadIds);
    });
    // committed: the sources the save made due go to the caller, which runs them as the owner's request
    if(released.length)options.learningReleased?.(released);
    return ownerStatusSliced(ticket,roster,options);
  }
  // the answer says what the press did ({status:"queued"|"already-queued"|"done"}); only a cursor never skipped is a 404
  if(input.action==="retry-skipped"){const retry=transaction(()=>retrySkippedSlice(db,input.sourceId,input.cursor));return {...memoryOwnerStatus(ticket,roster,options),retry};}
  if(input.action==="import-preview")return previewMemoryImport(ticket,input.selections,roster);
  if(input.action==="import-commit")return commitMemoryImport(ticket,input.previewId,roster,input.track);
  if(input.action==="import-inventory")return {...availableMemoryNotebooks(ticket,roster),links:memoryNotebookLinks()};
  if(input.action==="import-review-list"){
    if(input.botId&&!roster.bots.some(bot=>bot.id===input.botId))throw new Error("MEMORY_SUBJECT_UNKNOWN");
    const rows=db.prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='notebook-link' AND state='granted' AND json_extract(intent,'$.status')='needs-review' AND (? IS NULL OR json_extract(intent,'$.selection.botId')=?) AND id>? ORDER BY id LIMIT 51").all(input.botId??null,input.botId??null,input.cursor??"");
    return {links:rows.slice(0,50).map(row=>({id:String(row.id),...JSON.parse(String(row.intent))})),...rows.length>50?{nextCursor:String(rows[49].id)}:{}};
  }
  if(input.action==="enable-and-import"){
    await memoryOwnerRoute(path,{action:"configure",mode:"active"},ticket,roster,options);
    const migrated=migrateDetectedMemoryNotebooks(roster);
    // the nested configure kept a reading taken before the import (stall r2, Astra): the status after it reads the imported figures
    forgetFigures();
    return {...migrated,status:await ownerStatusSliced(ticket,roster,options)};
  }
  if(input.action==="import-stop-tracking")return stopTrackingMemoryNotebook(ticket,input.id);
  if(input.action==="model-download"){if(modelStatus().bundled)return {model:modelStatus()};if(!supportsNativeMemoryModel())throw Object.assign(new Error("This install is missing the runtime that runs the local semantic model, so it uses keyword memory and a model download would not help. Reinstall Murage to restore smart search."),{status:409});if(download?.state!=="downloading")void downloadModel(options);return {model:modelStatus()};}
  if(input.action==="rebuild-index"){
    const model=modelStatus();
    if(String(database().prepare("SELECT mode FROM memory_meta WHERE id=1").get()?.mode??"")==="off")throw Object.assign(new Error("Memory is off. Turn it on to rebuild the search index."),{status:409});
    if(model.state!=="ready")throw Object.assign(new Error("The search model is not ready yet. Rebuild the search index once it has finished downloading and checking."),{status:409});
    const run=rebuildSearchIndex({revision:model.revision});
    return {running:true,started:run.started};
  }
  throw new Error("MEMORY_ROUTE_UNAVAILABLE");
}
