import { forgottenForEngine } from "../forget-refs.ts";
import { memoryHoldCode } from "../database.ts";
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { authoredTurnPieces } from "../reply-action-guard.ts";
import { isEmailReadToolName, isHighLevelChangeToolName } from "../email/external-marks.ts";
import { threadHumanPrincipal, isWorkspaceOwner } from "../human-principals.ts";
import { notTheOwnersWords } from "../whose-line.ts";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { memoryCaptures, memoryRecalls } from "./capture-gate.ts";
import { memoryGate } from "./memory-gate.ts";
import { turnFirstRowid } from "../transcript-backfill.ts";
import { rowToMessage } from "../transcript-seq.ts";
import type { Message } from "../store.ts";
import { isMurageVoice } from "../murage-voice.ts";
import { sanitizeDisplayTextUnit } from "../transcript-page.ts";
import { reconcilePipStances } from "./pip-stance.ts";
import { applyForgetTombstones } from "./restore.ts";
import { REVOCATION_JOB_SUBJECT } from "./memory-revocation.ts";
import { forgetParkedSource, parkRetiredThreadJobs } from "./park.ts";
import { memoryClaimIndex } from "./claim-index.ts";
import { enqueueProcedureSourceReview } from "./procedure-review.ts";
import { existingCaptureScopeId, threadCaptureScope } from "./capture-scope.ts";
import { withoutImageTags } from "../../src/lib/composer-attachments.ts";
import { scopeRow } from "./scope-id.ts";
import { insertScope } from "./scope-insert.ts";
import { revokeThreadDisclosures } from "./revocation.ts";
import { commitRevoke, inheritEdge, replyHiddenFromBots } from "./revoke-commit.ts";
import { hasWritetime } from "./revoke-marker.ts";
import { FIRST_LSN } from "./lineage-types.ts";
import { writeCaptureLineage } from "./lineage-write.ts";
import { startBranchChange } from "./branch-change.ts";
import { branchOracle, threadKey } from "../branch-index.ts";
import { moveSourceDebt, oweThreadCheckpoint } from "./checkpoint-debt.ts";
import { queueFrontFill, threadIsReady } from "../branch-fill.ts";
import { sourceDenied, threadExcluded, noteThreadDeletion } from "./deny.ts";
import { noteTurnCaptureJob } from "./turn-capture-jobs.ts";
import { requiredIndexRebuildPending } from "./optional-index.ts";
import { looksLikeExport } from "../../shared/learn-about-me/detect.ts";
import { isToolOutcomeWork } from "./jobs.ts";
import { recordMemoryProcessing } from "./health.ts";
import { memcoreOn } from "../memcore/door.ts";
import { cleanSetAside, withDerivedIn, setAsideHeld } from "./set-aside.ts";

/** Whether local memory captures and recalls now. Flux memory follows it: capture only where this captures, inject only where it recalls. */
export function localMemory(db: DatabaseSync): { capture: boolean; recall: boolean } { const mode = db.prepare("SELECT mode FROM memory_meta WHERE id=1").get()?.mode as string | undefined; const hold = memoryGate(db, "capture") === "ok" ? null : "held"; return { capture: memoryCaptures(mode, hold), recall: memoryRecalls(mode, hold) }; }
function enabled(db: DatabaseSync) { return localMemory(db).capture; }
// 1.0.25 core, switch on (memcore/door.ts memcoreOn): PAUSED MEANS NOT INDEXED (DESIGN-MEMRAW-1025 section 6 mode table and D1, MAIN-RULING
// 2026-11-30T10:29Z). Nothing NEW said while paused becomes a source, then or after the owner resumes (the mode is read in the line's own
// write transaction). Only the four new-source doors below ask it; retiring an abandoned branch and revoking a deleted chat's disclosures
// keep running while paused. Switch off: as shipped. Owner: q1025-memraw-forget.
function pausedUnderCore(db: DatabaseSync) { return memcoreOn() && db.prepare("SELECT mode FROM memory_meta WHERE id=1").get()?.mode === "paused"; }
function capturesNew(db: DatabaseSync) { return enabled(db) && !pausedUnderCore(db); }
/** Switch on: a line written now is said while memory is paused or off, and carries the no-memory flag from its own commit (message-db.ts
 * writeMessage), so a later patch (a streamed reply ending after resume, an edit) or a restart's catch-up never captures it (W7B-PATCH-RESUMED). */
// q1026-capture (Astra pre-push High 2, DESIGN-CAPTURECORE section 5 row "a restore review or memory hold counts as paused"): a memory hold reads
// as paused here too, the folded state the recall door reads (repository.ts memoryState), so a line said under a hold is never indexed later
export function saidWithoutMemory(db: DatabaseSync) { if (!memcoreOn()) return false; if (memoryHoldCode()) return true; const mode = db.prepare("SELECT mode FROM memory_meta WHERE id=1").get()?.mode; return mode === "paused" || mode === "off"; }
/** Explicit Flux capture follows the local memory mode, hold, exclusions and deletion denies. */
export function threadMemoryCaptures(db: DatabaseSync, threadId: string): boolean {
  if (!capturesNew(db) || threadExcluded(db, threadId)) return false;
  const scope = existingCaptureScopeId(db, threadId);
  return !db.prepare("SELECT 1 FROM memory_deny WHERE (kind='thread' AND id=?) OR (kind='scope' AND id=?) LIMIT 1").get(threadId, scope ?? "");
}
const threadDenyListeners = new Set<(threadId: string) => void>();
/** Abort a deleted conversation's Flux capture without starting another local revoke. */
export function onThreadMemoryDenied(listener: (threadId: string) => void): () => void {
  threadDenyListeners.add(listener);
  return () => { threadDenyListeners.delete(listener); };
}
/** The scope a thread's sources are captured into: its room's scope for a
 * room or project desk thread, else its own conversation (capture-scope.ts). */
export function captureScopeId(db: DatabaseSync, threadId: string) {
  const {kind,owner} = threadCaptureScope(threadId,undefined,db);
  const existing = scopeRow(db, kind,owner);
  if (existing) return String(existing.id);
  const id = randomUUID(); insertScope(db,id,kind,owner); return id;
}

export function captureSource(db: DatabaseSync, source: {id: string; threadId: string; messageId?: string; turnId?: string; parentId?: string | null; kind: string; speaker: string; outcome: string; text: string; origin?: {kind:string;channel?:string;connectionId?:string;webhookId?:string;routineId?:string}; engine?: {instanceId:string;model:string;capabilityHash:string}; actionCheck?: Message["actionCheck"]; excluded?: string; externalContent?: "email"; occurredAt?: number; actorId?: string; artifactIds?: string[]; action?: { label: string; reportedOutcome: "completed" | "failed"; detail?: string; verification: "tool-reported" }}, state: "active" | "retired" = "active") {
  if (!capturesNew(db)||threadExcluded(db,source.threadId)) return;
  // Keep failed outcomes as procedure-learning evidence, never recall work.
  const failedTool = (source.kind === "tool-outcome" || source.kind === "activity") && source.outcome === "failed";
  const [text, actionLabel, actionDetail] = sanitizeDisplayTextUnit([source.text, source.action?.label ?? "", source.action?.detail ?? ""]);
  if (deferEvidenceCapture(db, {...source, text, ...(source.action ? {action: {...source.action,
    label: actionLabel, ...(source.action.detail ? {detail: actionDetail} : {})}} : {})})) return;
  // A tool outcome with no text (captureMessage: a row that was only the tool's name) has nothing to capture: its job is born complete.
  const emptyTool = (source.kind === "tool-outcome" || source.kind === "activity") && !text.trim();
  const content = {text,kind:source.kind,speaker:source.speaker,outcome:source.outcome,
    ...(source.occurredAt !== undefined && Number.isSafeInteger(source.occurredAt) && source.occurredAt >= 0 ? {occurredAt:source.occurredAt} : {}),
    actorId: source.actorId || undefined,
    ...(source.artifactIds?.length ? {artifactIds:[...source.artifactIds]} : {}),
    ...(source.action ? {action:{...source.action,label:actionLabel,...(source.action.detail ? {detail:actionDetail} : {})}} : {}),
    ...source.excluded?{excluded:source.excluded}:{}};
  // engine is metadata like origin: kept in the payload, never in the content hash, no column.
  const payload = JSON.stringify({...content,...(source.origin?{origin:source.origin}:{}),...(source.externalContent?{externalContent:source.externalContent}:{}),...(source.engine?{engine:source.engine}:{}),...(source.actionCheck?{actionCheck:source.actionCheck}:{})});
  const contentHash = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const hash = contentHash(content);
  const scope = captureScopeId(db,source.threadId);
  if (db.prepare("SELECT 1 FROM memory_tombstones WHERE (target_type='source' AND target_id=? AND revision IS NULL) OR (target_type='import' AND target_id=? AND content_hash=?)").get(source.id,scope,hash)) return;
  // a deleted conversation or bot takes nothing new (deny.ts)
  if (db.prepare("SELECT 1 FROM memory_deny WHERE (kind='thread' AND id=?) OR (kind='scope' AND id=?)").get(source.threadId,scope)) return;
  const previous = db.prepare("SELECT revision,content_hash,state FROM memory_sources WHERE id=?").get(source.id);
  if (previous?.state === "deleted") return;
  // Idle replay can discover an already captured source has left the branch, even when its content did not change.
  // The flip moves data_revision once (memv2 E5): what is keyed on it judges a source that is no longer active as withdrawn
  // (lineage-backfill.ts citedMemo), so a stale "still active" verdict must not survive the flip.
  const retiring = state === "retired" && previous !== undefined && previous.state !== state;
  if (retiring) {
    db.prepare("UPDATE memory_sources SET state='retired' WHERE id=?").run(source.id);
    db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
    // its job's checkpoint can never roll now: a thread marker it held goes to the thread's next owed job (memv2 E3)
    moveSourceDebt(db, source.id);
  }
  const version = previous && db.prepare("SELECT payload FROM memory_source_versions WHERE source_id=? AND revision=?").get(source.id,previous.revision);
  const stored = JSON.parse(String(version?.payload ?? "{}"));
  // The same words recorded under another identity (an older line whose speaker is now told apart) keep that identity and their evidence. Only
  // their metadata follows, the origin above all: it decides whether they may still be learned from.
  const identity = version && (stored.speaker !== content.speaker || stored.actorId !== content.actorId) ? { speaker: stored.speaker, actorId: stored.actorId } : undefined;
  // Recheck the original hash with the recorded identity. Forget may have blanked words in the stored text.
  if (previous && (previous.content_hash === hash || identity && contentHash({ ...content, ...identity }) === previous.content_hash)) {
    // Metadata changes do not enqueue extraction or duplicate captured text.
    // the stored text stays: the same hash means the same words were captured, and a Forget may since have blanked some of them in the
    // stored copy only (memory-revocation.ts scrubForgottenSpans, restore.ts); the incoming copy would write them back (H207c)
    const merged = JSON.stringify({ ...stored, ...JSON.parse(payload), ...identity, ...(typeof stored.text === "string" ? {text: stored.text} : {}) });
    // A patch that changes nothing in what is stored (a streaming patch, a replay) writes nothing (mem-f6): the same bytes were rewritten per patch.
    if (version && merged === String(version.payload)) return;
    db.prepare("UPDATE memory_source_versions SET payload=? WHERE source_id=? AND revision=?").run(merged,source.id,previous.revision);
    return;
  }
  // Keep evidence captured by the first v4 writer intact too: origin is metadata.
  if (version) {
    const prior = { ...stored };
    delete prior.origin; delete prior.engine; delete prior.actionCheck;
    if (JSON.stringify(prior) === JSON.stringify(content)) return;
  }
  const revision = previous ? Number(previous.revision)+1 : 1;
  // One data_revision bump per commit, and only where what is keyed on it can read differently (design 4.1 E5). A NEW tool outcome is
  // never a record (jobs.ts isToolOutcomeWork) and nothing cites it yet: searches, eligibility and the cited memo read the same; the
  // checkpoint that quotes it bumps when it is rolled. A REVISED source moves on from a revision something may cite (citedMemo marks
  // the old revision bad), so it bumps, a tool outcome too; a flip above in this capture already bumped.
  const toolSource = source.kind === "tool-outcome" || source.kind === "activity";
  if (!retiring && !(toolSource && !previous)) db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
  db.prepare(`INSERT INTO memory_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    revision=excluded.revision,content_hash=excluded.content_hash,outcome=excluded.outcome,kind=excluded.kind,state=excluded.state,branch_id=excluded.branch_id`)
    .run(source.id,scope,source.threadId,source.messageId??null,source.turnId??null,revision,hash,source.kind,source.speaker,source.outcome,source.parentId??null,source.excluded?"retired":state);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,?,?,?,?)").run(source.id,revision,hash,payload,Date.now());
  // the line -> source edge the marker follows when the line is revoked (DESIGN-WRITETIME 2.6)
  if(source.messageId){writeCaptureLineage(db,{threadId:source.threadId,messageId:source.messageId},source.id);
    // a source captured from a denied line is marked at its write (DRAIN-104 2.11): the walk that passed the line may be done
    inheritEdge(db,{kind:"source",id:source.id},{threadId:source.threadId,messageId:source.messageId});}
  db.prepare("UPDATE memory_jobs SET status='cancelled',lease_generation=lease_generation+1 WHERE source_id=? AND status NOT IN ('complete','cancelled')").run(source.id);
  // A checkpoint an earlier revision's job still owes can never be rolled once the source has moved on (the debt driver refuses a marker whose
  // revision is not the source's): it goes with the revision, as that revision's open job does above. The new revision owes its own.
  // A thread marker it held is handed to the thread's next owed job (memv2 E3, checkpoint-debt.ts).
  if (previous) moveSourceDebt(db, source.id);
  forgetParkedSource(db,source.id);
  const meta = db.prepare("SELECT policy_revision,deletion_epoch FROM memory_meta WHERE id=1").get()!;
  // A turn still running (`working`) can never be claimed at this revision: its settlement is a new revision that cancels this
  // job. The job is born closed (claim-settle.ts), so it never sits in the open statuses, and it is not noted as the thread's
  // newest capture job: that is still the prompt's, which a starting turn claims first (worker-controller claimTurnCritical).
  const jobId = randomUUID(), working = source.outcome === "working", bornComplete = Boolean(source.excluded || failedTool || (emptyTool && !working)), jobDone = bornComplete || working;
  // What a tool returned and a turn's own settlement row have nothing for the capture stage to write: publishMemoryWork makes no record for
  // either (jobs.ts isToolOutcomeWork; chunks.ts gives a turn no chunks). Their job is therefore written as that publish would leave it, in
  // this transaction (mem-f6): whole text covered, complete, and owing the thread checkpoint through the same durable marker
  // (worker-controller.ts recoverCheckpoints), with no claim, lease, helper round trip or publish. Only where a publish would be accepted
  // now, by its own fence: the source is on the branch and not denied (the tombstone and place denies were refused above, and the policy
  // revision and deletion epoch are read in this transaction). Anything else keeps the claimable job, which parks, restores and is fenced
  // as before. The checkpoint still judges its evidence when it rolls (consolidate.ts checkpointEvidence): a forget or deny after this
  // write keeps the text out exactly as it does after a publish.
  const derived = source.kind === "turn" || isToolOutcomeWork(source);
  const settled = !jobDone && derived && !source.excluded && state === "active" && !sourceDenied(db, source.id);
  if (settled) {
    const bytes = Number(db.prepare("SELECT length(CAST(json_extract(payload,'$.text') AS BLOB)) AS bytes FROM memory_source_versions WHERE source_id=? AND revision=?").get(source.id,revision)!.bytes);
    db.prepare("INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,cursor,coverage,policy_revision,deletion_epoch) VALUES(?,?,?,'capture','1','complete',?,?,?,?)")
      .run(jobId,source.id,revision,bytes,JSON.stringify({throughByte:bytes,totalBytes:bytes}),meta.policy_revision,meta.deletion_epoch);
    // the thread's one debt marker (memv2 E3): a thread already owed adds no row, its roll covers this job
    oweThreadCheckpoint(db, {jobId, sourceId: source.id, revision, scopeId: scope});
    recordMemoryProcessing(Date.now());
  } else db.prepare("INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,error,policy_revision,deletion_epoch) VALUES(?,?,?,'capture','1',?,?,?,?)")
    .run(jobId,source.id,revision,bornComplete ? "complete" : working ? "cancelled" : "pending",working && !bornComplete ? "settled:working" : null,meta.policy_revision,meta.deletion_epoch);
  if (!jobDone && !settled) noteTurnCaptureJob(source.threadId, jobId); // a starting turn claims its own capture by this id (worker-controller claimTurnCritical)
  enqueueProcedureSourceReview(db,source.id,revision);
  if(previous){
    // a bot's stance rests on its own scope's sources: only that bot is reconciled (the primary-key lookup); a source of another kind of scope reconciles them all, through the index
    const owner=db.prepare("SELECT owner_key FROM memory_scopes WHERE id=? AND kind='bot'").get(scope)?.owner_key;
    reconcilePipStances(db,typeof owner==="string"&&owner?owner.split("#")[0]:undefined);
  }
}

/** The words of a provider turn as one text. A turn's reply can arrive in
 * several pieces around tool calls, each its own row with the same turnId;
 * the closing row is the one captured, and it carries the whole turn so
 * recall and later admission see all of it, not only the last piece. Pieces
 * join in storage order with a blank line. A removal row's removedText never
 * joins (it is not part of what the engine said to the person). */
export const TURN_WALK_MAX = 512;
export function wholeTurnText(db: DatabaseSync, threadId: string, message: Message): string {
  if (!message.turnId) return message.text ?? "";
  // The parent-link walk reads root to this message only: right for the turn's last piece, which is all capture holds; a
  // message with later pieces of its turn after it (the engine payload's reader) needs the branch read.
  const path = (message.turnTerminal ? turnPath(db, threadId, message) : null) ?? boundedBranchPath(db, threadId, message);
  // a piece said while memory was paused or off (its no-memory flag, message-db.ts writeMessage) is left out of the turn's text (W7B-PIECES),
  // and so is a piece a Forget recorded (forget-refs.ts), as captureMessage leaves out a recorded line: a later save of the turn's closing
  // piece (a reaction) would otherwise write the forgotten words back into the saved copy the Forget blanked (H125 re-save)
  const forgotten = forgottenForEngine(db, threadId);
  return authoredTurnPieces(path, message).filter(piece => !(piece as Partial<Message>).memoryOff && !forgotten.message(piece.id)).map(piece => piece.id === message.id ? message.text : piece.text).filter(Boolean).join("\n\n");
}
/** The rows of the captured message's turn, root to message: walked up the parent links from the message itself until the first row of an
 * earlier turn (a different turnId), so the cost is the turn's length, never the history's. Null (not provable: a missing link, a row that
 * is not held, a loop, or past TURN_WALK_MAX rows) sends the caller to the rowid-bounded branch read. */
function turnPath(db: DatabaseSync, threadId: string, message: Message): Message[] | null {
  const rows: Message[] = [message];
  const seen = new Set<string>([message.id]);
  // The turn's first row is kept as it is written (turn_first): nothing stored before it is of this turn, whatever turn id that row carries (a
  // row with none is not of the turn either), so the walk is bounded by the turn's own rows and not by the history behind it.
  const first = turnFirstRowid(db, threadId, message.turnId!);
  const read = db.prepare("SELECT json, rowid AS position FROM messages WHERE thread_id=? AND id=?");
  let at: string | null | undefined = message.parentId;
  while (at !== null) {
    if (at === undefined || seen.has(at) || rows.length > TURN_WALK_MAX) return null;
    const row = read.get(threadId, at);
    if (!row) return null;
    if (first !== null && Number(row.position) < first) break;
    const parsed = rowToMessage({ json: String(row.json) });
    if (parsed.turnId && parsed.turnId !== message.turnId) break;
    seen.add(at); rows.push(parsed);
    at = parsed.parentId;
  }
  return rows.reverse();
}
function boundedBranchPath(db: DatabaseSync, threadId: string, message: Message): Message[] {
  // Only this turn's own rows matter (authoredTurnPieces), and a parent is
  // always stored before its child, so the walk up the branch stops at the
  // turn's first row instead of climbing to the root of a very long thread.
  // The turn's first row is kept as it is written (turn_first); a turn that began
  // before that table existed is found the long way, once.
  const first = { first: turnFirstRowid(db, threadId, message.turnId!) };
  const rows = db.prepare(`WITH RECURSIVE path(id,parent,json,depth) AS (
    SELECT id,json_extract(json,'$.parentId'),json,0 FROM messages WHERE thread_id=? AND id=(SELECT active_leaf_id FROM thread_state WHERE thread_id=?)
    UNION ALL SELECT m.id,json_extract(m.json,'$.parentId'),m.json,p.depth+1 FROM messages m JOIN path p ON m.id=p.parent WHERE m.thread_id=? AND m.rowid>=? AND p.depth<10000
  ) SELECT json FROM path ORDER BY depth DESC`).all(threadId,threadId,threadId,first.first ?? 0);
  const path = rows.map(row => rowToMessage({ json: String(row.json) }));
  return path;
}

/** An owner's or a person's message that reads like notes exported from another assistant (shared/learn-about-me/detect.ts). Unsure is
 * no, and so is a detector that throws (PASTE-CAPTURE-FIX B9): the message is then captured like any other, with its numbers masked. */
export function isExportPaste(message: Message): boolean {
  if (message.kind !== "text" || message.role !== "user" || message.queued || isMurageVoice(message)) return false;
  try { return looksLikeExport(message.text ?? ""); } catch { return false; }
}
/** Whether the chat marks this message as left out of memory: memory captures in the thread and the paste is an export (3.3). Memory
 * off or held writes no mark (B6). */
export function exportPasteNoted(db: DatabaseSync, threadId: string, message: Message): boolean {
  return isExportPaste(message) && capturesNew(db) && !threadExcluded(db, threadId);
}
/** The bot's answer to a paste left out of memory is left out too (3.2): its prompt is the parent of its turn's first row, read on the
 * turn's own parent links (turnPath). A turn that is not provable (null) is captured as usual. One primary-key read of the prompt's source. */
function answersExportPaste(db: DatabaseSync, threadId: string, message: Message): boolean {
  const path = message.turnId && message.turnTerminal ? turnPath(db, threadId, message) : null;
  const promptId = !message.turnId ? message.parentId : path?.find(row => row.turnId === message.turnId)?.parentId;
  if (!promptId) return false;
  const row = db.prepare("SELECT json_extract(v.payload,'$.excluded') AS excluded FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id=?").get(`message:${threadId}:${promptId}`);
  return row?.excluded === "export-paste";
}

/** Missing evidence child index: the parent INSERT's implicit FK lookup cannot be capped in SQL.
 * Inspect a fixed recent rowid window instead, and leave capture in a durable queue if evidence exists.
 * Messages remain authoritative; replay reads their current content, so edits/deletions cannot resurrect old text. */
export const EVIDENCE_FALLBACK_CAP = 128;
/** Counts only the bounded degraded reads, for the operation-count verification hook. */
export const evidenceFallbackStats = { lookups: 0, rows: 0 };
const replayingEvidenceCapture = new WeakMap<DatabaseSync, string>();
function evidenceCaptureSequence(db: DatabaseSync, source: Parameters<typeof captureSource>[1]): number {
  const message = source.messageId ? db.prepare("SELECT seq,rowid AS position FROM messages WHERE thread_id=? AND id=?").get(source.threadId, source.messageId) : undefined;
  return message ? Number(message.seq ?? message.position) : Number.MAX_SAFE_INTEGER;
}
function deferEvidenceCapture(db: DatabaseSync, source: Parameters<typeof captureSource>[1]): boolean {
  const missingIndex = requiredIndexRebuildPending(db, "memory_evidence_source_version");
  // Keep a conversation ordered across repair and partial replay, including new messages and patches.
  // Only the entry currently replaying may bypass its own conversation's queue.
  if (!missingIndex && (replayingEvidenceCapture.get(db) === source.id || !db.prepare(
    "SELECT 1 FROM memory_capture_deferred WHERE json_extract(source,'$.threadId')=? LIMIT 1").get(source.threadId))) return false;
  if (missingIndex) {
    const newest = Number(db.prepare("SELECT max(rowid) AS n FROM memory_evidence").get()?.n ?? 0);
    const recent = db.prepare("SELECT rowid FROM memory_evidence WHERE rowid>? AND rowid<=? LIMIT ?")
      .all(Math.max(0, newest - EVIDENCE_FALLBACK_CAP), newest, EVIDENCE_FALLBACK_CAP);
    evidenceFallbackStats.lookups++;evidenceFallbackStats.rows += recent.length;
  }
  db.prepare("INSERT INTO memory_capture_deferred(source_id,source) VALUES(?,?) ON CONFLICT(source_id) DO UPDATE SET source=excluded.source")
    .run(source.id, JSON.stringify({...(source.messageId ? {id: source.id, threadId: source.threadId, messageId: source.messageId} : source),
      sequence: evidenceCaptureSequence(db, source)}));
  return true;
}
/** One bounded idle replay, after the required index exists. Messages are re-read rather than replaying obsolete text.
 * Call only with no live turn: a deferred working settlement then belongs to an interrupted process. */
export function drainDeferredEvidenceCaptures(db: DatabaseSync): number {
  if (!enabled(db) || requiredIndexRebuildPending(db, "memory_evidence_source_version")) return 0;
  // Sequence survives replacement. The queue index delivers just this slice, without probing/sorting the backlog.
  const rows = db.prepare(`SELECT q.source_id,q.source FROM memory_capture_deferred q
    ORDER BY json_extract(q.source,'$.threadId'), json_extract(q.source,'$.sequence'), q.source_id LIMIT 16`).all();
  // Older queues lack sequence metadata. NULL sorts first within each conversation: fill at most this slice,
  // then re-read in order on the next idle pass. No source is replayed ahead of an unsequenced prompt.
  const legacy = rows.filter(row => JSON.parse(String(row.source)).sequence === undefined);
  if (legacy.length) {
    for (const row of legacy) {
      const source = JSON.parse(String(row.source)) as Parameters<typeof captureSource>[1];
      db.prepare("UPDATE memory_capture_deferred SET source=json_set(source,'$.sequence',?) WHERE source_id=?")
        .run(evidenceCaptureSequence(db, source), row.source_id!);
    }
    return 0;
  }
  let done = 0;
  for (const row of rows) {
    const source = JSON.parse(String(row.source)) as Parameters<typeof captureSource>[1];
    beginWrite(db, "evidence_capture_replay");
    try {
      replayingEvidenceCapture.set(db, source.id);
      if (source.messageId) {
        const message = db.prepare("SELECT rowid AS position,seq,json FROM messages WHERE thread_id=? AND id=?").get(source.threadId, source.messageId);
        if (message) {
          // A branch change may have completed while this source was still queued. Judge the CURRENT head before creating it.
          // An unfinished branch index is unknown: keep this and later entries queued until its sliced fill completes.
          if (!threadIsReady(db, source.threadId)) {
            queueFrontFill(db, source.threadId);endWrite(db, "evidence_capture_replay");break;
          }
          const leaf = db.prepare("SELECT m.rowid AS position FROM thread_state t JOIN messages m ON m.thread_id=t.thread_id AND m.id=t.active_leaf_id WHERE t.thread_id=?").get(source.threadId);
          const tk = threadKey(db, source.threadId);
          const state = tk && branchOracle(db, tk, leaf ? Number(leaf.position) : null)(Number(message.position)) ? "active" : "retired";
          captureMessage(db, source.threadId, rowToMessage({ seq: message.seq as number | null, json: String(message.json) }), state);
          if (state === "retired") parkRetiredThreadJobs(db, source.threadId, [source.messageId]);
        }
      } else {
        if (source.kind === "turn" && source.outcome === "working") {
          source.outcome = "interrupted";source.text = "Turn interrupted by process restart.";
        }
        captureSource(db, source);
      }
      db.prepare("DELETE FROM memory_capture_deferred WHERE source_id=?").run(row.source_id!);
      endWrite(db, "evidence_capture_replay");done++;
    } catch (error) { undoWrite(db, "evidence_capture_replay");throw error; }
    finally { replayingEvidenceCapture.delete(db); }
  }
  return done;
}

/** Only folded message fields are accepted; raw provider envelopes never enter here. */
export function captureMessage(db: DatabaseSync, threadId: string, message: Message, state: "active" | "retired" = "active") {
  if (!capturesNew(db) || message.memoryOff) return;
  // A Murage-voice row (murage-voice.ts) is never a source: no Murage line reaches memory from 1.0.3 on (LINEAGE-DESIGN-S6 rule 22).
  if (isMurageVoice(message)) return;
  // A widget the bot showed (QW Q4) is a form, not something said; the owner's answer to it is their own message.
  if (message.widget) return;
  // CROSS-CHAT-READ-1019 4: a line the owner shared into a room is never a memory source of the room scope (nor its share request row)
  if (message.sharedFrom || message.roomShareId) return;
  const userText = message.kind === "text" && message.role === "user" && !message.queued;
  const finalText = message.kind === "text" && message.role === "bot" && (message.turnTerminal || !message.turnId);
  if (finalText && message.turnId) {
    const outcome = db.prepare("SELECT outcome FROM memory_sources WHERE id=?").get(`turn:${threadId}:${message.turnId}`)?.outcome;
    if (outcome !== undefined && outcome !== "working" && outcome !== "completed") return;
  }
  // Engine notices and Murage's own status rows (the held queue) are not tool outcomes.
  const tool = message.kind === "activity" && typeof message.tool?.ok === "boolean" && !message.tool.notice && !message.murage && message.actorKind !== "murage";
  if (message.kind === "activity" && (message.tool?.notice || message.murage || message.actorKind === "murage")) return;
  // A tool call still running has no outcome yet: it is captured once, when the row carries one (mem-f6). Before, the running row was written
  // as an excluded source with its own version and job, and every progress patch came back through here. A row that already has a source
  // (written by an earlier build, or an outcome that went back to running) is left to the code below, as before.
  if (message.kind === "activity" && message.tool && !tool && !db.prepare("SELECT 1 FROM memory_sources WHERE id=?").get(`message:${threadId}:${message.id}`)) return;
  // Streaming text waits for the terminal patch; never snapshot each delta.
  if (message.kind === "text" && !userText && !finalText) return;
  // An export pasted into chat is left out of memory, and so is the bot's answer to it (PASTE-CAPTURE-FIX 3.2): the row keeps its metadata
  // and an empty payload, retired, its job born complete. Learn about me is where such notes are kept, a line at a time.
  // Bot email (BOT-EMAIL-MURAGE-109 5.4): what email_read and email_list returned is outside mail, so the row keeps its metadata and an
  // empty payload, never a source text and never a tool-observation. HighLevel's reads, changes and status (HL-S2-RO 1.0.18) answer with
  // HighLevel's own records and are left out the same way.
  const leftOut = userText && isExportPaste(message) ? "export-paste" : finalText && answersExportPaste(db, threadId, message) ? "export-paste-reply"
    : tool && (isEmailReadToolName(message.tool!.name) || isHighLevelChangeToolName(message.tool!.name)) ? "external-mail"
    // CTXREV H2 A-2: a reply kept after an own privacy revoke of what its turn held is hidden from bots (revoke-commit.ts hideReplyLine);
    // its words may carry the revoked detail, so it is never a source to learn from either
    : finalText && replyHiddenFromBots(db, threadId, message.id) ? "withheld-reply"
    // G0 (fenceg1 row 23, Astra High "capture can recreate an unchanged recorded message"): a line a Forget recorded (THE read filter,
    // forget-refs.ts) is never a source text again: not on append, not on a later patch, not on the deferred replay after index repair
    : forgottenForEngine(db, threadId).message(message.id) ? "forgotten" : undefined;
  // A completed tool row that carries nothing but the tool's name (read_file with no text) has nothing to learn from (MEMORY-TOOL-NAME-JUNK):
  // its payload text is empty and its job is born complete (captureSource), so no source text is ever just a tool name. It keeps its
  // metadata and its `action` label and stays active, so what the bot did is still admitted as an action (pip-admission.ts actionRow).
  // A failed one stays as it was (procedure evidence, its job already born complete).
  const nameOnly = !leftOut && tool && message.tool!.ok && !message.text?.trim() && !message.tool!.errorDetails?.trim();
  // SPEAKER-1027: the thread names whose chat it is, the line's own marks whose words these are. Words nobody proved to be the owner's (a phone
  // share, a webhook, an unproven caller) are a person's, never "the owner said".
  const principal = message.role === "user" ? threadHumanPrincipal(threadId,db) : undefined;
  const personId = principal && (isWorkspaceOwner(principal) && notTheOwnersWords(message) ? "unproven" : principal.personId);
  captureSource(db,{id:`message:${threadId}:${message.id}`,threadId,messageId:message.id,turnId:message.turnId,parentId:message.parentId,
    kind:tool?"tool-outcome":message.kind,speaker:principal?(isWorkspaceOwner(principal)&&personId===principal.personId?"owner":"person:"+personId):tool?"tool":message.from?.botId??"assistant",
    outcome:tool?(message.tool!.ok?"completed":"failed"):"recorded",
    // images a turn left out never come back through recall (turn-images.ts)
    text:leftOut||nameOnly?"":userText?withoutImageTags(message.text??"",message.imagesNotSent??[]):finalText?(message.turnTerminal?wholeTurnText(db,threadId,message):message.text??""):tool?[message.tool!.name,message.text,message.tool!.errorDetails].filter(Boolean).join("\n"):"",
    ...(userText?{origin:message.automation??{kind:message.origin==="desktop"||message.origin==="companion"?"attended":message.origin==="unproven"?"unproven":"unknown"}}:{}),
    ...(message.role==="bot"&&message.engine?{engine:{instanceId:message.engine.instanceId,model:message.engine.model,capabilityHash:message.engine.capabilityHash}}:{}),
    actionCheck:message.actionCheck,occurredAt:message.at,actorId:principal?personId:message.from?.botId,artifactIds:message.artifactIds,
    // a reply written after reading mail carries that origin: automatic learning holds it for the owner (5.4)
    ...(message.externalContent==="email"?{externalContent:"email" as const}:{}),
    ...(tool&&!leftOut?{action:{label:message.tool!.name,reportedOutcome:message.tool!.ok?"completed" as const:"failed" as const,detail:message.tool!.errorDetails??message.text,verification:"tool-reported" as const}}:{}),
    ...(leftOut?{excluded:leftOut}:!userText&&!finalText&&!tool?{excluded:`unsupported-${message.kind}`}:{})}, state);
}

/** Runs only on an actual branch change, not every ordinary append. `fromLeafId`
 * is the head it moved from, when known: the sources of the rows that changed
 * sides are updated, not every source of the thread (memory/branch-change.ts:
 * the first rows in this transaction, a long change in slices after it). */
export function captureBranchChange(db: DatabaseSync, threadId: string, leafId: string | null, fromLeafId?: string | null) {
  if (threadExcluded(db,threadId)) return;
  // Paused and Off capture nothing new, but what was captured before still follows the branch: a line edited away or regenerated
  // over while Paused is retired now, never learned from or recalled once memory is On again. A hold changes nothing (as before).
  if (!enabled(db) && (memoryGate(db, "capture") !== "ok" || !db.prepare("SELECT 1 FROM memory_sources WHERE thread_id=? LIMIT 1").get(threadId))) return;
  db.exec("UPDATE memory_meta SET data_revision=data_revision+1 WHERE id=1");
  if (leafId) startBranchChange(db, threadId, fromLeafId ?? null, leafId);
  else {
    // no head at all: nothing of the thread is on a branch
    db.prepare("UPDATE memory_sources SET state='retired' WHERE thread_id=? AND message_id IS NOT NULL AND state!='deleted' AND state!='retired' AND kind IN ('text','tool-outcome')").run(threadId);
    parkRetiredThreadJobs(db,threadId);
  }
  // Sources active again bring their open jobs back: the claim's ready index sweeps for them (review finding 5).
  memoryClaimIndex.reopened();
  revokeThreadDisclosures(db,threadId,"branch-change");
}

/** Deleting a conversation forgets what memory captured from it, whatever
 * the memory mode is now: sources captured while memory was on are still on
 * disk after it is turned off. The rows stay (tombstones, epochs and the
 * evidence graph point at them) but the conversation's words do not.
 * The commit writes one deny row for the conversation (deny.ts: every reader refuses its sources from here on) as a scoped
 * fact; its sources are tombstoned, ended and blanked by the durable job's thread phase, a page at a time. */
export function captureThreadDeletion(db: DatabaseSync, threadId: string, rehearsal = false) {
  // deleteThread's BEGIN IMMEDIATE serializes this check with admission. The deny row and the FIRST_LSN receipt are written in the
  // transaction that admits the deletion's cleanup job (below), and that job row is never parked or dropped: it runs until it ends, an
  // unknown phase or format included (memory-revocation.ts stepJobRow, MEMDEL-SIMPLIFY-109). So both standing means the cleanup is
  // finished or still durably owed: a replay of this deletion (the boot reconcile) writes nothing.
  const committed = Boolean(db.prepare("SELECT 1 FROM memory_deny WHERE kind='thread' AND id=?").get(threadId)) && hasWritetime(db)
    && Boolean(db.prepare("SELECT 1 FROM memory_deny_point WHERE thread_id=? AND lsn=? AND reason='delete-conversation' LIMIT 1").get(threadId, FIRST_LSN));
  if (committed) return;
  // SR07 H2: the place first, before the first write of the deletion (the store's chat deletes clean before their own first change, cleanThreadSetAside)
  if (!rehearsal) cleanThreadSetAside(db, threadId); else if (setAsideHeld()) threadSetAsideKeys(db, [threadId]);
  // The deny row is written whatever memory captured from the conversation (revbound r3 A1, Fable P1-2): a line
  // carried out of it, or a lesson citing one of its messages, has no source row to be refused by, only the conversation's deny.
  noteThreadDeletion(db);
  const epoch = Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch);
  db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('thread',?,?,?)").run(threadId, epoch, Date.now());
  if (!rehearsal) for (const listener of threadDenyListeners) { try { listener(threadId); } catch { /* a listener never blocks a deletion */ } }
  // write-time: the thread's lines denied, its carries out and captures walked by the marker (revoke-commit.ts). One revoke per deletion
  // (DELETION-DRAIN-V2 2.5): a retry of the same deletion (the boot reconcile finishing a delete a crash cut after this transaction,
  // conversation-deletion.ts) found the revoke's own receipt above (revoke-commit.ts commitRevoke: the thread root's line row at FIRST_LSN
  // under the deletion's cause, kept after the job row is pruned and after the thread's range rows coalesce, never merged by restore.ts).
  // A deny row with no receipt (a restore merged it; the owner's deletion record alone, written ahead of the threads by a whole-room or
  // whole-bot deletion, proves nothing here) commits one: never zero.
  const revokeId = commitRevoke(db, { kind: "thread", threadId, cause: "delete-conversation" });
  const tracked = revokeId ? { revokeId } : {};
  if (!db.prepare("SELECT 1 FROM memory_sources WHERE thread_id=? LIMIT 1").get(threadId)) {
    // nothing captured: what was learned from this conversation still goes with it (owner-typed feedback text included). Its cause is the
    // deletion's, not an owner Forget's (forgetJob's default `tombstones`): it owes no words, so an idle minute holds it (q1025-forgetblank
    // r20, MAIN :17860 (4), memory-revocation.ts WORDS_OWED)
    applyForgetTombstones(db, { sources: [], records: [] }, { job: { threads: [threadId], phases: ["learning", "done"], cause: "thread-deletion", ...tracked }, messages: threadId });
    if (enabled(db)) revokeThreadDisclosures(db,threadId,"thread-deletion",{includeRevoked:true});
    return;
  }
  applyForgetTombstones(db, { sources: [], records: [] }, { job: { thread: threadId, threads: [threadId], cause: "thread-deletion", ...tracked }, before: ["thread"], messages: threadId });
}

/** SR07 H2: a chat deletion's place clean: the chat, its sources (and their message ids), the records their evidence names and what messages.db
 * derives from those (set-aside.ts withDerivedIn). */
export function cleanThreadSetAside(db: DatabaseSync, threads: string | readonly string[]): void {
  cleanSetAside(() => threadSetAsideKeys(db, typeof threads === "string" ? [threads] : threads));
}
function threadSetAsideKeys(db: DatabaseSync, threads: readonly string[]): string[] {
  const keys = db.prepare("SELECT id AS k FROM memory_sources WHERE thread_id=? UNION SELECT message_id FROM memory_sources WHERE thread_id=? UNION SELECT e.record_id FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id WHERE s.thread_id=?");
  return withDerivedIn(db, threads.flatMap(threadId => [threadId, ...keys.all(threadId, threadId, threadId).map(row => row.k as string | null)]));
}
/** Every read and write memory makes for this deletion, for a transaction the caller rolls back (store.ts assertCanDelete): it throws what the
 * deletion itself would meet half way. The Set aside place is read for when there is one, never cleaned, and no listener is told. */
export function rehearseDeletion(db: DatabaseSync, threadIds: readonly string[], botId?: string): void {
  if (botId !== undefined) { if (setAsideHeld()) botSetAsideKeys(db, botId, threadIds); captureBotDeletion(db, botId); }
  for (const threadId of threadIds) captureThreadDeletion(db, threadId, true);
}

/** SR07 H2: a bot deletion's place clean, run by Store.deleteBot before its first durable write (the deletion record). Keys: the bot, its scopes,
 * the sources under them, the records in them or their evidence names and what derives from those, the bot's chats with the same keys as a chat deletion, and its lessons (set-aside.ts). */
export function cleanBotSetAside(db: DatabaseSync, botId: string, threadIds: readonly string[]): void {
  cleanSetAside(() => botSetAsideKeys(db, botId, threadIds));
}
function botSetAsideKeys(db: DatabaseSync, botId: string, threadIds: readonly string[]): string[] {
  const keys = (sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Array<{ k: string }>).map(row => row.k);
  const scopes = keys("SELECT id AS k FROM memory_scopes WHERE kind='bot' AND (owner_key=? OR substr(owner_key,1,?)=?)", botId, String(botId.length + 1), botId + "#");
  const list = JSON.stringify([...scopes]), chats = JSON.stringify([...threadIds]);
  const sources = "SELECT id FROM memory_sources WHERE scope_id IN (SELECT value FROM json_each(?1)) OR thread_id IN (SELECT value FROM json_each(?2))";
  // the records in the bot's scopes too, with or without evidence (a promoted copy has none, ASTRA :28610), and what messages.db derives from them
  return withDerivedIn(db, [botId, ...scopes, ...threadIds,
    ...keys(`SELECT id AS k FROM memory_sources WHERE id IN (${sources}) UNION SELECT message_id FROM memory_sources WHERE id IN (${sources}) UNION SELECT record_id FROM memory_evidence WHERE source_id IN (${sources}) UNION SELECT id FROM memory_records WHERE scope_id IN (SELECT value FROM json_each(?1))`, list, chats),
    ...db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_lessons'").get() ? keys("SELECT id AS k FROM memory_lessons WHERE bot_id=?", botId) : []]);
}

const BOT_SCOPES = "SELECT id FROM memory_scopes WHERE kind='bot' AND (owner_key=? OR substr(owner_key,1,?)=?)";
/** captureBotDeletion for a delete that was cut short: nothing when it had committed (its deny rows and its job are one transaction). */
export function repeatBotDeletion(db: DatabaseSync, botId: string): void {
  if (db.prepare(`${BOT_SCOPES} AND id NOT IN (SELECT id FROM memory_deny WHERE kind='scope') LIMIT 1`).get(botId, botId.length + 1, botId + "#")) captureBotDeletion(db, botId);
}

/** Bot notebooks, including every composite partition, share deletion semantics. The commit writes one deny row per scope (every
 * reader refuses its sources and records from here on) and revokes the bindings. The background publication fence advances;
 * foreground watermarks stay current for unrelated readers. The durable scope job blanks the deleted material and ends dependent receipts. */
export function captureBotDeletion(db: DatabaseSync, botId: string): void {
  const scopes = db.prepare(BOT_SCOPES).all(botId,botId.length+1,botId+"#").map(row=>String(row.id));
  if (!scopes.length) return;
  const encoded = JSON.stringify(scopes);
  // The same conservative background fence as conversation deletion, without invalidating unrelated foreground sends.
  noteThreadDeletion(db);
  const epoch = Number(db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get()!.deletion_epoch);
  const deny = db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('scope',?,?,?)");
  for (const scope of scopes) deny.run(scope, epoch, Date.now());
  db.prepare("UPDATE memory_scope_bindings SET state='revoked' WHERE scope_id IN (SELECT value FROM json_each(?)) AND NOT (subject_type='system' AND subject_id=?)").run(encoded, REVOCATION_JOB_SUBJECT);
  // write-time: the bot's scopes' records walked by the marker (its conversations are deleted, each its own thread revoke)
  const revokeId = commitRevoke(db, { kind: "bot", botId, threadIds: [], cause: "delete-bot" });
  applyForgetTombstones(db, { sources: [], records: [] }, { job: { scopes, cause: "bot-deletion", ...(revokeId ? { revokeId } : {}) }, before: ["scope"] });
}
