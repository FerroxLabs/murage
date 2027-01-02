import { settingsPath } from "../shared/setting-ref.ts";
import { clearAlarmConsent } from "./phones/alarm-consent.ts";
import { dropSessionProofSchema } from './memory/session-proof-schema.ts';
import { channelLedgerStores, exportChannelLedgersForDowngrade } from "./channels/delivery-ledger-store.ts";
import { writeSignalFileAtomic } from "./channels/signal/private-writer.ts";
import { snapshotChannelLedgerWhileOwned } from "./installation-database-snapshot.ts";
import { downgradeInboxProjectionToV4 } from "./inbox.ts";
import { dropRecallViewSchema } from "./memory/recall-view-schema.ts";
import { dropForgetStores, FORGET_CORE_IDS, FORGET_OWED, forgetRows, hasForgetRows, keepCoreIdsAsTombstones } from "./memory/forgotten-phrases.ts";
import { beginWrite, endWrite, undoWrite } from "./write-tx.ts";
import { syncDirectory } from "./atomic.ts";
import { projectForgetCut, readProjectForgetCutFile, saveProjectForgetCutForDowngrade } from "./project-forget.ts";
import { initializeImageLibrary, savePromptBlockSavesForDowngrade } from "./image-operations-schema.ts";
import { hideForgottenPromptBlockSaves } from "./image-library-shown.ts";
import { assertEmptyMailboxCustodyForDowngrade, assertNoOpenMailboxSendsForDowngrade, DOWNGRADE_WORK_PENDING, assertEmptyOwnerLimitStorageForDowngrade, assertEmptySendAttemptTablesForDowngrade, assertNoFluxMemoryForDowngrade, assertSendReceiptsMayLeave, downgradeEmptyOwnerLimitStorage, downgradeFluxMemoryTables, downgradeMailboxCustody } from "./installation-app-schema-downgrade.ts";
import { createBackupWork, removeBackupWork } from "./backup-local-work.ts";
import { assertNoDecisionContinuations, DATA_DIR_NAMES_AFTER_118, downgradeDecisionTables, preservePost118Data, removePost118Data } from "./installation-decision-downgrade.ts";
import { preserveSignalForDowngrade } from "./channels/signal/park-downgrade.ts";
import type { ParkOptions } from "./channels/signal/park.ts";
import { downgradeChatsPreviewTables } from "./thread-summary.ts";
import { downgradeTranscriptSeqTo102 } from "./transcript-seq.ts";
import { constants, copyFileSync } from "./counted-fs.ts";
import { chmodSync, closeSync, fsyncSync, mkdtempSync, openSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { downgradePushPhoneUsedTo102, downgradePushRetentionIndexesTo102 } from "./mobile-push-store.ts";
import { assertNoAppResultsOwedForDowngrade, downgradeAppTriggers, downgradeL5hObjects } from "./app-trigger-store.ts";
import { downgradeBotCallsTo108 } from "./bot-calls-schema.ts";
import { downgradeMessageIdIndexTo102 } from "./message-id-index.ts";
import { downgradeOutputPublicationTurnTo102 } from "./artifacts.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type DatabaseSync, openSqlite } from "./sqlite-open.ts";
import { checkedTruncate } from "./wal-maintenance.ts";
import { acquireDataDirLeaseForProcess, dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { downgradeWorkPendingMessage } from "../electron/prepare-work-pending.mjs";
import { BOT_CREATE_JOURNAL_NAME } from "./data-dir-inventory.ts";
import { queueFolderConfirmed } from "./narrow-denials.ts";
import { settleRefusedSendsForStepBack } from "./refused-sends.ts";
import { SendStore } from "./send-store.ts";
import { cancelNotedRoomSends, closeClaimedOwnerSendsForStepBack } from "./room-requests.ts";
import { rescueReport } from "./memory/rescue-copies.ts";
import { projectRemovalOwed, finishCutOffNotebookForgets, owedNotebooksReachable, notebookReviewNeeded, retireSweptPasses } from "./memory/kept-passes.ts";
import { parseSwitchMetadata } from "./skill-switch-bounds.ts";
import { newForgetStamp } from "./memory/forget-stamp.ts";
import { copyRemovable, removeProjectUpdateCopy } from "./project-update-copy.ts";
import { hasFolderForgetEvidence } from "./folder-trust.ts";
import { projectUpdateCopyPlaces } from "./project-update-copy.ts";
import { PersistedStateRecoveryError } from "./persisted-state.ts";
import { assertNoLateMemoryWork, downgradeMemorySchema, dropIndexOverrun, suffixedSessionKeys, validateMemorySchema, type MemoryDowngradeTarget } from "./memory/schema.ts";
import { assertCheckpointDowngradeSafe } from "./memory/checkpoint-schema.ts";
import { askTombstonePathFor, readAskTombstone, readTombstone, tombstonePathFor } from "./phones/revocation-tombstone.ts";
import { downgradeMemoryIndexFile } from "./memory/age-index.ts";
import { assertNoOpenRoutineSendsForDowngrade, downgradeEmailSendSource, downgradeEmptySendAttemptTables, downgradeRoomRequestPark, downgradeRoutineMessageLinks, downgradeTurnIndexTo117, assertNoHeldVenuePosts, assertNoRestoreWindowOpen, assertNoOwedWorkForDowngrade, assertNoPendingPhoneWork, assertNoSendRecordsOlderBuildsLose, assertNoSpeechHeld, downgradeApplicationSchemaTo101, downgradeMessageSearch, finishBranchChangeForDowngrade, downgradeCardTablesTo117, downgradeDelegationPacks, downgradePhoneAskOptIns, downgradePhoneObjectsTo108, downgradeOwnerSendAskProof, downgradeSpeechTablesTo117, markInFlightSpeechInterrupted } from "./installation-app-schema-downgrade.ts";
import { writeFileAtomic } from "./atomic.ts";
import { RESCUE_MARKER } from "./memory/open-set-aside.ts";
import { foldBotTurnStateForDowngrade } from "./bot-turn-state.ts";
import { foldRoutineStateForDowngrade } from "./routine-runs-journal.ts";
import { deleteFtsOrphans, removeMessageSearchFiles, expectPragma, ftsProbeBoth, ftsSettled, optimizeUntilSettled } from "./settle-copy.ts";

function fail(code: string): never { throw Object.assign(new Error(code), { code }); }

function failPreservation(cause?: unknown): never {
  throw Object.assign(new Error("Downgrade stopped before removing newer data. Your newer data is still in place. Keep using this version and keep any preserved copies before trying again."), { code: "DOWNGRADE_PRESERVATION_FAILED", cause });
}

const RESCUE_NOTES = [RESCUE_MARKER, `${RESCUE_MARKER}.next`];

/** The schema objects of messages.db as type:name (a trigger may share a name with a table, so both parts are the key; sqlite's own sqlite_* objects left out). */
function schemaObjectKeys(db: DatabaseSync): string[] {
  return (db.prepare("SELECT type||':'||name AS k FROM sqlite_schema WHERE substr(name,1,7)<>'sqlite_'").all() as Array<{ k: string }>).map(row => row.k);
}

/** Whether the root-set reclaim (memory/root-set-reclaim.ts) has run any step on this file, partly or fully: its marker is written in the transaction of
 * every batch. A v10 file whose marker cannot be read counts as reclaimed (the safe answer). */
function reclaimHasRun(db: DatabaseSync): boolean {
  try {
    const version = Number((db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get() as { schema_version?: unknown } | undefined)?.schema_version);
    if (!(version >= 10)) return false;
    return Number((db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='root_sets_dropped'").get() as { value?: unknown } | undefined)?.value ?? 0) === 1;
  } catch { return true; }
}
/** After a reclaim the older build cannot prove what a retained provider session was shown (the session's root-set row is gone, and 1.0.1 reads "no row and
 * no receipts" as valid). Every retained provider session cursor (bots.json and groups.json: the bot's and each task's resumeCursors) is cleared, so 1.0.1
 * starts fresh sessions and replays only what it may show. No message is lost; an engine starts a new context. Idempotent; a file that does not parse is left. */
export function resetRetainedSessionCursors(root: string): number {
  let cleared = 0;
  const nonEmpty = (value: unknown) => Boolean(value) && typeof value === "object" && Object.keys(value as object).length > 0;
  for (const name of ["bots.json", "groups.json"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    let records: unknown;
    try { records = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (!Array.isArray(records)) continue;
    let changed = false;
    const clear = (holder: Record<string, unknown>) => {
      if (Object.hasOwn(holder, "resumeCursors") && nonEmpty(holder.resumeCursors)) { holder.resumeCursors = {}; cleared++; changed = true; }
      for (const field of ["resumePolicies", "replayPending", "effortTouch"]) if (Object.hasOwn(holder, field)) { delete holder[field]; changed = true; }
      if (Object.hasOwn(holder, "resumeSeals")) { delete holder.resumeSeals; changed = true; }
    };
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      clear(record as Record<string, unknown>);
      const tasks = (record as { tasks?: unknown }).tasks;
      if (Array.isArray(tasks)) for (const task of tasks) if (task && typeof task === "object") clear(task as Record<string, unknown>);
    }
    if (changed) writeFileAtomic(path, JSON.stringify(records), { mode: 0o600 });
  }
  return cleared;
}

/** PROVISIONAL INTERFACE: R3 assigns this exact export to A1's
 * send-attempt-compat.ts, which is absent on the frozen base. Kept in this
 * Slice I file until that producer lands; replace with its named import.
 * Only durable facts are read, so crash recovery need not have run first.
 * The caller owns the offline installation (or an unpublished archive stage).
 */
export function clearRetainedContextForAmbiguousAttempts(root: string, db: DatabaseSync): { ambiguous: number; cleared: number } {
  if (!hasTable(db, "send_attempts")) return { ambiguous: 0, cleared: 0 };
  const exclusions = hasTable(db, "send_replay_exclusions")
    ? " OR EXISTS (SELECT 1 FROM send_replay_exclusions e WHERE e.attempt_id=a.attempt_id AND a.delivery<>'not_submitted')" : "";
  const ambiguous = Number((db.prepare(`SELECT COUNT(*) AS n FROM send_attempts a
    WHERE a.delivery='uncertain' OR a.phase<>'terminal' OR a.terminal_outcome='abandoned_uncertain'${exclusions}`).get() as {n:number}).n);
  if (!ambiguous) return { ambiguous, cleared: 0 };
  return { ambiguous, cleared: clearRetainedContext(root) };
}

/** Clear every holder before an older reader loses the proof for its native session. */
function clearRetainedContext(root: string): number {
  let cleared = 0;
  const writes: Array<{ path: string; data: string }> = [];
  for (const name of ["bots.json", "groups.json"]) {
    const path = join(root, name);
    let records: unknown;
    try { records = JSON.parse(readFileSync(path, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!Array.isArray(records)) throw new Error(`Invalid retained context: ${name} must be an array`);
    let changed = false;
    const clear = (holder: unknown) => {
      if (!holder || typeof holder !== "object" || Array.isArray(holder)) throw new Error(`Invalid retained context holder: ${name}`);
      const row = holder as Record<string, unknown>;
      let touched = false;
      for (const field of ["resumeCursors", "resumePolicies", "replayPending", "effortTouch", "resumeSeals", "resumeIncarnations"]) {
        if (Object.hasOwn(row, field)) { delete row[field]; touched = true; }
      }
      if (touched) { cleared++; changed = true; }
    };
    for (const record of records) {
      clear(record);
      const tasks = (record as {tasks?:unknown}).tasks;
      if (tasks !== undefined && !Array.isArray(tasks)) throw new Error(`Invalid retained tasks: ${name}`);
      if (Array.isArray(tasks)) for (const task of tasks) clear(task);
    }
    if (changed) writes.push({path, data:JSON.stringify(records)});
  }
  // Parse every holder before modifying any file. Each rename and parent
  // directory are durable; a failed write aborts the caller before its stamp.
  for (const {path,data} of writes) writeFileAtomic(path,data,{mode:0o600,syncDir:true});
  return cleared;
}

/** Replay receipt producer: tri3-g2-e. Downgrade consumer: c4-misc-c2.
 * Older readers do not recognize these positive proof tables. Clear all retained
 * cursors durably before removing their proof; keep negative replay exclusions
 * and send custody intact. A crash can only force a fresh context. */
export function downgradeReplaySessionsTo117(root: string, db: DatabaseSync): void {
  if (!hasTable(db, "send_replay_sessions") && !hasTable(db, "send_replay_session_nodes")) return;
  clearRetainedContext(root);
  beginWrite(db, "downgrade_replay_sessions");
  try {
    db.exec("DROP TABLE IF EXISTS send_replay_session_nodes; DROP TABLE IF EXISTS send_replay_sessions");
    endWrite(db, "downgrade_replay_sessions");
  } catch (error) {
    try { undoWrite(db, "downgrade_replay_sessions"); } catch { /* original failure wins */ }
    throw error;
  }
}

/** Lineage S6 rule 27 on the way down: from incarnation 2 on a native session id is judged under `${id}#${n}`, but every build before memory
 * schema 12 keys a resumed session by the raw cursor, which is incarnation 1's row. A cursor whose session has a later incarnation (the
 * allocator or any per-session table names `${id}#${n}`, or the task records n >= 2) would be judged by the earlier, possibly clean,
 * session while the engine holds the later one, possibly revoked: each such cursor is cleared (and its incarnation with it), so the older
 * build starts a fresh session. A cursor with no later incarnation is kept (every cursor goes when the keys cannot be read). Idempotent; a
 * file that does not parse is left. */
export function resetIncarnatedSessionCursors(root: string, db: DatabaseSync): number {
  const later = new Set<string>();
  const pair = (instance: string, cursor: string) => JSON.stringify([instance, cursor]);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_session_incarnation'").get()) {
      for (const row of db.prepare("SELECT DISTINCT driver_instance,native_id FROM memory_session_incarnation WHERE n>=2").all()) later.add(pair(String(row.driver_instance), String(row.native_id)));
    }
    for (const key of suffixedSessionKeys(db)) later.add(pair(key.driverInstance, key.nativeId));
  } catch { return resetRetainedSessionCursors(root); } // the keys cannot be read: no retained session is left to judge by its raw cursor
  let cleared = 0;
  for (const name of ["bots.json", "groups.json"]) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    let records: unknown;
    try { records = JSON.parse(readFileSync(path, "utf8")); } catch { continue; }
    if (!Array.isArray(records)) continue;
    let changed = false;
    const clear = (holder: Record<string, unknown>) => {
      const cursors = holder.resumeCursors, incarnations = holder.resumeIncarnations;
      if (!cursors || typeof cursors !== "object") return;
      const counted = incarnations && typeof incarnations === "object" ? incarnations as Record<string, unknown> : undefined;
      for (const [instance, cursor] of Object.entries(cursors as Record<string, unknown>)) {
        if (cursor === undefined || cursor === null) continue;
        const n = Number(counted?.[instance]);
        if (!later.has(pair(instance, String(cursor))) && !(n >= 2)) continue;
        delete (cursors as Record<string, unknown>)[instance];
        if (counted) delete counted[instance];
        for (const field of ["resumePolicies", "replayPending", "effortTouch"]) if (holder[field] && typeof holder[field] === "object") delete (holder[field] as Record<string, unknown>)[instance];
        if (holder.resumeSeals && typeof holder.resumeSeals === "object") delete (holder.resumeSeals as Record<string, unknown>)[instance];
        cleared++; changed = true;
      }
    };
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      clear(record as Record<string, unknown>);
      const tasks = (record as { tasks?: unknown }).tasks;
      if (Array.isArray(tasks)) for (const task of tasks) if (task && typeof task === "object") clear(task as Record<string, unknown>);
    }
    if (changed) writeFileAtomic(path, JSON.stringify(records), { mode: 0o600 });
  }
  return cleared;
}

/** The top-level data-folder names a 1.0.3 desktop writes that 1.0.2's backup does not classify: it refuses any name it does not know
 * (BACKUP_UNCLASSIFIED_COMPONENT), so after "Prepare to reinstall" 1.0.2 could take no backup. Each is a derived note or a cache that 1.0.3
 * writes again (data-dir-inventory.ts says why each is never restored): the repairs note and its unfinished write (the repairs run again and change nothing), the
 * model catch-up marker (re-queues only records still owed), this month's "Leave paused" choice (the item is asked again), the kept login-shell
 * environment (the next capture writes it), approvals still waiting for their answer (asked again; none was ever a grant), the
 * first-run backup record (missing means not owed), a Claude turn's settings overlays (claude-private/: only a crash leaves one, and 1.0.2
 * has no turn that reads it), the Claude sign-in card's remembered answers (claude-signin-answers.json: 1.0.2 has no such card, and the card simply asks again) and the frozen-replies recovery cursor (a later 1.0.3 start reads again from the start and
 * changes nothing a second time), and the cloud computer prompt record and its set-aside unreadable copy (cloud-computer-turns.ts: 1.0.2
 * has no such record, and a later 1.0.6 start begins a fresh one), and the health metadata folder (health/, 1.0.9 Sentinel's producer
 * input root: minute counters, sealed statistics and the backup status manifest, all rebuilt from fresh observations by a later 1.0.9
 * start; 1.0.2 never reads it), and the health token key next to it (health-key: the key Sentinel's opaque tokens are made with,
 * made again by a later 1.0.9 start), and the power-guard line note (power-guard-notice.json: a later start may show that one line once
 * more), and the feedback id (feedback-install-id: random, names nothing but this install's notes, made again by the next feedback sent),
 * and the HighLevel folder (highlevel/, 1.0.18: the connection record with ids, the location name and a token fingerprint, never the
 * token, and the change journal; 1.0.2 has no HighLevel, and a later upgrade asks the owner to check the location again, as after a restore).
 * The Windows Signal bootstrap marker is derived permission-check state, rebuilt on the next start.
 * The data-version marker (data-version.json, 1.0.20) names the newest Murage that wrote the folder; the folder this prepares is for 1.0.2, so
 * it leaves, and the next 1.0.20 or later start writes it again.
 * The start-up note (boot-progress.json, 1.0.20: the step before listen a start is in, removed at listen) names no data; 1.0.2 never reads it.
 * The saved ChatGPT plan refusals (chatgpt-refused-models.json, 1.0.22: models the plan refused for the current sign-in) are runtime state; 1.0.2 never reads them.
 * The day-watch note (day-watch.json, 1.0.26 day-watch.ts: whether the install predates "Keep an eye on my day") is never restored and a
 * missing note is decided again from setup.json; 1.0.2 never reads it.
 * The automation ancestry ledger (automation-ancestry.json, 1.0.21 automation-ancestry.ts: which recent turns descended from a routine) is
 * never restored and a missing ledger fails closed; 1.0.2 never reads it.
 * The hand-offs of a stopped turn still to be removed (handoff-removals.json, 1.0.27 delegations.ts) are never restored; 1.0.2 never reads it.
 * The pre-upgrade copies note (memory-upgrade-copies.json and its unfinished write, 1.0.22 memory/upgrade-copies.ts: clean opens counted
 * since each messages.pre-memory-v*.db copy appeared) is never restored and a missing note starts the count again; 1.0.2 never reads it.
 * The last-boot note (last-boot.json, 1.0.26 owed-reboot.ts: the boot Murage last started on) is never restored; a missing note holds a
 * crash-stuck chat until the next restart of the computer; 1.0.2 never reads it.
 * The running engines note (running-engines.json and its unfinished write, 1.0.27 earlier-engines.ts: folder, pid and start time) is never restored
 * and a missing note only means no engine of an earlier run is known; 1.0.2 never reads it.
 * The Flux route success record (flux-model-access.json, 1.0.26 flux-model-access.ts: which Flux routes last answered) is never restored and a
 * missing record only means no success is known, so a plan-lock hold waits for the next one; 1.0.2 never reads it.
 * The Grok plan card's press and "Not now" (grok-plan-move.json, grok-plan-later, 1.0.29 grok-plan-move.ts) are never restored; without them
 * the card asks again; 1.0.2 never reads them.
 * The engine index pass mark (engine-index-pass-1026, conversation-deletion.ts INDEX_PASS_MARK) is never restored and a missing mark means the
 * next 1.0.26 start runs that pass once more; 1.0.2 never reads it.
 * The Cloud-only names are never on a desktop that reinstalls 1.0.2. */
export const DATA_DIR_NAMES_AFTER_102 = ["browser-window", "model-catalogs", "claude-private", "claude-signin-answers.json", "data-version.json", "draft-only-cwd", "email-capabilities.json", "email-capabilities.json.tmp", "env", "feedback-install-id", "frozen-replies-recovery.json", "learning-paused-left.json", "memory-model-adopted.json", "memory-model-adopted.json.tmp", "memory-repairs.json", "memory-repairs.json.tmp", "memory-repairs-selfheal.json", "pending-grants.json", "setup-backup.json", "cloud-computer-turns.json", "cloud-computer-turns.json.unreadable", "news-signup.json", "health", "health-key", "sentinel-delivery.json", "power-guard-notice.json", "highlevel", ".signal-owner-only.json", "sentinel-io", "memory-index.db-walstop", "memory-index.db-walok", "memory-index.db-walattempt", "boot-progress.json", "automation-ancestry.json", "handoff-removals.json", "memory-upgrade-copies.json", "memory-upgrade-copies.json.tmp", "chatgpt-refused-models.json", "day-watch.json", "last-boot.json", "running-engines.json", "running-engines.json.tmp", "backup-runs.json", "engine-compaction-marks.json", "hosted-custody.jsonl", "memory-rescue.json", "memory-rescue.json.next", "no-limits-move.json", "flux-model-access.json", "flux-memory-choice", "grok-plan-move.json", "grok-plan-later", "project-exports", "run", "settings-journal.json", "skill-first-seen.db", "skills-bulk", "engine-index-pass-1026"] as const;
/** Owner-kept notes written after 1.0.2 (backed up, so they are not in the derived list above), that 1.0.2's backup does not classify
 * either. The follow-model marker (thread-follow-model.ts) only records that the one-time chat model cleanup ran; 1.0.2 never reads
 * it. Removing it lets 1.0.2 take a backup; a later upgrade runs the cleanup once more, which drops only pins proved equal to the
 * bot's model and keeps every different pick. The owner's cross-device prefs (owner-prefs.json, 1.0.17 owner-prefs.ts) hold the
 * Approve all caution's "Don't show this again" and (1.0.18) Today's Calm | Detailed choice; 1.0.2 has neither and never reads the file.
 * Removing it lets 1.0.2 take a backup, and a later upgrade reads the missing file as the defaults: the caution shows once more and
 * Today opens Calm, and nothing else changes.
 * 1.0.18 adds outside-state.jsonl (the No limits marks, backed up as the owner's file): 1.0.2 has no marks and never reads it, so the downgrade takes it away too. */
export const DATA_DIR_OWNER_NOTES_AFTER_102 = [".threads-follow-model-v1", "owner-prefs.json", "outside-state.jsonl"] as const;
/** Phone history and its sidecars cannot live in the legacy data directory. Downgrade
 * first refuses unfinished calls and preserves a private, durable copy in a sibling folder. */
export const DATA_DIR_DATABASES_AFTER_102 = ["phone-calls.db", "phone-calls.db-journal", "phone-calls.db-shm", "phone-calls.db-wal"] as const;
/** Under the offline lease, fail closed on unreadable or unfinished calls. Keep a durable,
 * private raw family outside the legacy directory before removing anything. */
/** The check half (read-only, the preflight): PHONE_CALLS_UNREADABLE or PHONE_CALLS_PENDING, else the names of the family present. */
export function checkPhoneCallsForDowngrade(root: string): string[] {
  const family = DATA_DIR_DATABASES_AFTER_102.filter(name => existsSync(join(root, name)));
  if (!family.length) return family;
  const file = join(root, "phone-calls.db");
  for (const name of family) if (!lstatSync(join(root, name)).isFile() || lstatSync(join(root, name)).isSymbolicLink()) fail("PHONE_CALLS_UNREADABLE");
  // Empty database files contain no records. Any other unreadable shape blocks the downgrade.
  if (!existsSync(file)) fail("PHONE_CALLS_UNREADABLE");
  if (lstatSync(file).size === 0 && family.some(name => name !== "phone-calls.db" && lstatSync(join(root, name)).size > 0)) fail("PHONE_CALLS_UNREADABLE");
  if (lstatSync(file).size > 0) {
    let probe: DatabaseSync | undefined;
    try {
      probe = openSqlite(file, { readOnly: true });
      if (probe.prepare("SELECT 1 FROM phone_calls WHERE status NOT IN ('ended', 'cancelled', 'abandoned') LIMIT 1").get()) fail("PHONE_CALLS_PENDING");
    } catch (error) {
      if ((error as { code?: string }).code === "PHONE_CALLS_PENDING") throw error;
      fail("PHONE_CALLS_UNREADABLE");
    } finally { probe?.close(); }
  }
  return family;
}
/** The copy half: checks (unless the preflight already did) and keeps the private copy. */
export function preservePhoneCallsForDowngrade(root: string, family: string[] = checkPhoneCallsForDowngrade(root)): string | undefined {
  if (!family.length) return;
  // A log that still holds committed rows is folded into the main file first, checked (busy 0, every frame checkpointed), else the downgrade
  // refuses with nothing removed and the log kept (a reader that blocks the fold may still let part of it reach the main file, so the claim is nothing removed, not every byte as it was): from here the main file alone holds every committed call, so the order the family leaves in no longer matters
  // and the private copy is the whole history (a call the log marked ended is ended in the copy and in a re-run).
  const wal = join(root, "phone-calls.db-wal");
  if (existsSync(wal) && lstatSync(wal).size > 0) {
    const calls = openSqlite(join(root, "phone-calls.db"));
    try { calls.exec("PRAGMA busy_timeout=1000"); checkedTruncate(calls); } finally { calls.close(); }
    family = DATA_DIR_DATABASES_AFTER_102.filter(name => existsSync(join(root, name)));
  }
  const backup = mkdtempSync(join(dirname(root), ".murage-phone-calls-preserved-"));
  for (const name of family) {
    const destination = join(backup, name);
    copyFileSync(join(root, name), destination);
    chmodSync(destination, 0o600);
    const fd = openSync(destination, "r+"); try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  for (const directory of [backup, dirname(root)]) {
    syncDirectory(directory);
  }
  return backup;
}

/** 1.0.18 records 1.0.2's backup does not classify (backed up and restored by 1.0.18, so in neither list above). The root record
 * (.murage-root.json, S5 data-roots.ts) names this folder's canonical root, its previous roots and any linked roots; 1.0.2 never reads
 * it. Removing it lets 1.0.2 take a backup, and a later 1.0.18 start reads the missing record as a first sight: the same as an upgrade
 * from 1.0.17, which had no record (each linked root is recorded silently, no card, nothing under any root is touched). */
export const DATA_DIR_RECORDS_AFTER_102 = ["browser-modes.json", ".murage-root.json"] as const;
/** 1.0.22 to 1.0.26 owner data 1.0.2's backup does not classify: the memory core and the set-aside memory rows (with their sidecars), the
 * Chief handover and remote pause records, the project update record, the Library proposals, the sealed mail media and the backups folder.
 * Any of them may be the owner's only copy, so the downgrade copies them to the preserved sibling folder (preservePost118Data) before it removes
 * them. NOT carried over: the 1.0.26 project update's own copy in backups/ (project-update-copy.ts). Nothing outside the home remembers a Forget
 * or a delete, so that copy never outlives one (MAIN-RULING :41623 (3)) and a sibling folder no Forget reaches must not hold it; it leaves with backups/. */
export const DATA_DIR_OWNER_DATA_AFTER_102 = ["memcore.db", "memcore.db-wal", "memcore.db-shm", "memcore.db-journal", "memory-set-aside.db", "memory-set-aside.db-wal", "memory-set-aside.db-shm", "memory-set-aside.db-journal", "chief-transfer.json", "remote-control.json", "project-updates.json", "library-proposals", "mailbox-sealed-media", "backups"] as const;
/** Removes those names from the data folder (a link is removed, never followed). Idempotent; returns the names removed. */
export function removeDataDirNamesAfter102(root: string, alreadyPreserved = false): string[] {
  if (!alreadyPreserved) { preservePhoneCallsForDowngrade(root); preservePost118Data(root, DATA_DIR_OWNER_DATA_AFTER_102, projectUpdateCopyPlaces(root)); }
  const removed: string[] = [];
  // The phone family leaves sidecars first, the main file last: a stop part way then leaves a family whose main file is still there, which the
  // preflight reads and a re-run finishes. The other order leaves sidecars with no main file, and the re-run refuses (PHONE_CALLS_UNREADABLE).
  for (const name of [...DATA_DIR_NAMES_AFTER_102, ...DATA_DIR_OWNER_NOTES_AFTER_102, ...[...DATA_DIR_DATABASES_AFTER_102].reverse(), ...DATA_DIR_RECORDS_AFTER_102, ...DATA_DIR_OWNER_DATA_AFTER_102, ...DATA_DIR_NAMES_AFTER_118]) {
    const path = join(root, name);
    let stat;
    try { stat = lstatSync(path); } catch { continue; }
    if (stat.isDirectory() && !RESCUE_NOTES.includes(name)) rmSync(path, { recursive: true, force: true });
    else unlinkSync(path);
    removed.push(name);
  }
  return removed;
}

/** One-shot maintenance for reinstalling an older build on a data dir that a
 * later Murage already migrated to a newer memory schema. Takes the same
 * exclusive lease as the running app (so it refuses while Murage is open),
 * rewrites the memory objects to the frozen shape of `to` (the command refuses 6 and below, refuseStepBefore102; 1: 0.1.53 and
 * older; 2: 0.1.54 to 0.1.60; 3 and 4: development builds; 5: before the 1.0 lineage tables; 6: 1.0.0 and 1.0.1; 7: before the 1.0.2 revocation index; 8: before the 1.0.2 cold-lineage indexes; 9: the 1.0.2 RC; 10: 1.0.2, which refuses the derived objects 1.0.3 adds; 11: 1.0.3 before the lineage door epoch; 12: 1.0.3 to 1.0.6, before the 1.0.7 source stamps) and folds the WAL so the file stands alone.
 * Chat history and memory rows are kept; only derived or learning-only
 * objects are dropped. The pre-upgrade copies are left untouched. Routine
 * state lines are folded into routines.json first (foldRoutineStateForDowngrade),
 * also when there is no memory database yet. */
/** Where a test stops the downgrade, as a crash there would (each point is after a committed step). */
export type DowngradeSearchPoint = "optimized" | "config-restored" | "index-file-removed" | "names-removed" | "checkpointed" | "marker-deleted";

const hasTable = (db: DatabaseSync, name: string) => db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

function refuseLocalDowngradeWork(reason: "folder-forget" | "bot-create-open"): never {
  throw Object.assign(new Error(downgradeWorkPendingMessage("en", reason)), { code: DOWNGRADE_WORK_PENDING, reason });
}

function assertFolderForgetMayLeave(root: string, db?: DatabaseSync): void {
  // Early versions of this activity table did not yet record the destination.
  const sent = db?.prepare("PRAGMA table_info(thread_folder_trust_activity)").all().some(column => column.name === "destination") ? db.prepare("SELECT DISTINCT key_digest FROM thread_folder_trust_activity WHERE kind='saved-choice-sent' AND destination='own-local-home'")
    .all().map(row => String(row.key_digest)) : [];
  let evidence: boolean;
  try { evidence = hasFolderForgetEvidence(join(root, "folder-trust.json"), sent); }
  catch (error) {
    if (!(error instanceof PersistedStateRecoveryError)) throw error;
    evidence = sent.length > 0;
  }
  if (evidence) refuseLocalDowngradeWork("folder-forget");
}

function assertNoBotCreateJournal(root: string): void {
  if (readdirSync(root).some(name => BOT_CREATE_JOURNAL_NAME.test(name))) refuseLocalDowngradeWork("bot-create-open");
}

function assertLocalDowngradeWorkSettled(root: string, db: DatabaseSync, to: MemoryDowngradeTarget): void {
  assertFolderForgetMayLeave(root, db);
  if (to <= 10) assertEmptySendAttemptTablesForDowngrade(db);
  else assertSendReceiptsMayLeave(db);
  assertNoBotCreateJournal(root);
}

// Preflight can finish just the interrupted project's cleanup. Before dropping any store the check is unconditional.
function assertNoUnpreservedState(db: DatabaseSync, preflightDir?: string): void {
  if (hasForgetRows(db, "forgotten_phrases")) failPreservation();
  if (!hasForgetRows(db, FORGET_OWED)) return;
  if (!preflightDir || hasForgetRows(db, FORGET_OWED, "bot_id<>'' OR digest<>'rescue-copy'") ||
      !projectRemovalOwed(db) || !copyRemovable(preflightDir) || rescueReport(preflightDir, false)) failPreservation();
}

/** Recovery of a committed WAL or hot rollback journal belongs to the private copy, even when the probe refuses: the refusals that read
 * rows a crash may have left there (words Forget, send custody before 1.0.2, an open limit card) run on it before anything opens the live
 * file, and keep their own code. Returns the project Forget cut the copy holds for a step to 1.0.2 or older (-1: none, or a newer target). */
function assertPreservableDatabase(file: string, to: MemoryDowngradeTarget): number {
  let scratch: string | undefined;
  try {
    scratch = createBackupWork(dirname(file));
    const copy = join(scratch, "messages.db");
    for (const suffix of ["", "-wal", "-journal"]) {
      const source = file + suffix;
      const stat = lstatSync(source, { throwIfNoEntry: false });
      if (!stat && suffix) continue;
      if (!stat?.isFile() || stat.nlink !== 1) failPreservation();
      copyFileSync(source, copy + suffix, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    }
    const probe = openSqlite(copy);
    try {
      assertNoUnpreservedState(probe, dirname(file));
      assertLocalDowngradeWorkSettled(dirname(file), probe, to);
      if (to !== 13) assertEmptyOwnerLimitStorageForDowngrade(probe);
      return to <= 10 ? projectForgetCut(probe) : -1;
    } finally { probe.close(); }
  } catch (error) {
    if ((error as { code?: unknown }).code === DOWNGRADE_WORK_PENDING) throw error;
    return failPreservation(error);
  } finally {
    if (scratch) removeBackupWork(scratch);
  }
}

/** The live file's search index settles before the older build sees it (SMOOTH-FTS-MERGE R6 section 4): after every
 * `DELETE FROM messages_fts` of this command (trimUnfinishedSearchFill inside downgradeApplicationSchemaTo101, already committed).
 * secure_delete read back; orphans out; optimize until settled (3 rounds, else fail: the earlier commit stays and rerunning the
 * command is the recovery); one VACUUM, the one place the live file is vacuumed, offline under the lease; the probe again. The older
 * build's merge defaults (automerge 4, deletemerge 10, literals) are written back on the success path and on the failure path. */
function settleSearchIndexForDowngrade(db: DatabaseSync, at: (point: DowngradeSearchPoint) => void) {
  expectPragma(db, "PRAGMA secure_delete=ON", 1);
  const fts = hasTable(db, "messages_fts");
  let failure: unknown;
  try { if (fts) { payDownInheritedSearchPile(db); deleteFtsOrphans(db); optimizeUntilSettled(db); } }
  catch (error) { failure = error; }
  if (failure === undefined) {
    at("optimized");
    try {
      db.exec("VACUUM");
      if (ftsSettled(db) !== "settled") fail("SEARCH_INDEX_NOT_SETTLED");
    } catch (error) { failure = error; }
  }
  if (fts) {
    try {
      db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 4)");
      db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('deletemerge', 10)");
    } catch (error) { if (failure === undefined) failure = error; }
  }
  if (failure !== undefined) {
    const code = (failure as { code?: unknown }).code;
    if (typeof code === "string" && code !== "FTS_COPY_NOT_SETTLED" && /^[A-Z][A-Z0-9_]{0,100}$/.test(code)) throw failure;
    throw Object.assign(new Error("SEARCH_INDEX_NOT_SETTLED"), { code: "SEARCH_INDEX_NOT_SETTLED", cause: failure });
  }
  at("config-restored");
}

/** Both phone revocation files are parsed with the readers that later read them back (phones/revocation-tombstone.ts). A file that cannot be read
 * stops the downgrade in the preflight with nothing written, because the step that merges into it would otherwise fail halfway. A missing file is fine. */
function assertTombstonesReadable(db: DatabaseSync): void {
  try {
    const path = tombstonePathFor(db);
    const askPath = askTombstonePathFor(db);
    if (path !== null) readTombstone(path);
    if (askPath !== null) readAskTombstone(askPath);
  } catch (error) {
    throw Object.assign(new Error("PHONE_REVOCATIONS_UNREADABLE"), { code: "PHONE_REVOCATIONS_UNREADABLE", cause: error });
  }
}

/** MC63 n2: where the ids in forgotten_core_ids (memcore/restore-forgets.ts: a core forget's note and record ids, kept in messages.db while the
 * folder had no core file) can live once the downgrade drops that table: as tombstones in messages.db (memory/forgotten-phrases.ts
 * CORE_ID_TOMBSTONE; every older build keeps memory_tombstones and its restores carry it), and in the core file's forgotten_ids when there is
 * one (an older build leaves memcore.db alone). This build reads both back, so a backup restored later that still holds the note does not bring
 * it back. `unkept`: ids and neither place. */
function forgottenCoreIdsPlace(db: DatabaseSync, root: string): { rows: Array<{ kind: string; id: string }>; tombstones: boolean; core: string | null; unkept: boolean } {
  const rows = db.prepare(`SELECT kind,id FROM ${forgetRows(db, FORGET_CORE_IDS)}`).all() as Array<{ kind: string; id: string }>;
  const path = join(root, "memcore.db"), stat = rows.length && existsSync(path) ? lstatSync(path) : null;
  let core: string | null = null;
  if (stat?.isFile() && !stat.isSymbolicLink()) {
    try {
      // a normal connection held to reading, as the probe above: a read-only open of a WAL file would leave -wal and -shm behind
      const probe = openSqlite(path);
      try { probe.exec("PRAGMA busy_timeout=5000; PRAGMA query_only=ON"); if (hasTable(probe, "forgotten_ids")) core = path; } finally { probe.close(); }
    } catch { core = null; } // a core file that cannot be read is no place to keep them
  }
  const tombstones = hasTable(db, "memory_tombstones");
  return { rows, tombstones, core, unkept: rows.length > 0 && !tombstones && !core };
}
const FORGOTTEN_CORE_IDS_UNKEPT = "Murage cannot go back to the older version: it would lose its list of memories you asked it to forget, and they could come back. Nothing was changed. Contact support.";
function refuseForgottenCoreIdsUnkept(): never { throw Object.assign(new Error(FORGOTTEN_CORE_IDS_UNKEPT), { code: "MEMORY_FORGOTTEN_IDS_UNKEPT" }); }
/** MAIN-RULING 2026-12-18T10:06:20Z (:35525): 1.0.2 has no place for a project Forget cut its backup keeps (it refuses the root file), so a step to
 * 1.0.2 or older refuses, before the first data write, while the cut logic sees one: owed (Infinity), kept, or an unreadable cut file. The
 * database's cut is read on the private copy (assertPreservableDatabase), so a crash-left WAL, -shm or hot journal stays as it was. */
function assertNoProjectForgetCutForStep102(root: string, cutInDatabase: number): void {
  const saved = readProjectForgetCutFile(root);
  const cut = saved === "unreadable" ? Infinity : Math.max(saved ?? -1, cutInDatabase);
  if (cut >= 0) throw Object.assign(new Error(FORGOTTEN_CORE_IDS_UNKEPT), { code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT" });
}
/** Keeps forgotten_core_ids's ids (forgottenCoreIdsPlace) before `drop` removes the forget tables: the core file's forgotten_ids first (its own
 * transaction), then the tombstones and `drop` in one frame of messages.db. A stop in between runs again whole (both writes add nothing twice). */
function keepForgottenCoreIds(db: DatabaseSync, root: string, drop: () => void): void {
  const place = forgottenCoreIdsPlace(db, root);
  if (place.unkept) refuseForgottenCoreIdsUnkept();
  if (place.core) {
    const core = openSqlite(place.core);
    try {
      core.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
      beginWrite(core, "keep_forgotten_core_ids");
      try {
        const keep = core.prepare("INSERT OR IGNORE INTO forgotten_ids(kind,id) VALUES(?,?)");
        for (const row of place.rows) keep.run(row.kind === "record" ? "record" : "note", String(row.id));
        endWrite(core, "keep_forgotten_core_ids");
      } catch (error) { try { undoWrite(core, "keep_forgotten_core_ids"); } catch { /* the error below is the one that counts */ } throw error; }
    } finally { core.close(); }
  }
  beginWrite(db, "downgrade_forget_tables");
  try {
    if (place.rows.length && place.tombstones) keepCoreIdsAsTombstones(db);
    drop();
    endWrite(db, "downgrade_forget_tables");
  } catch (error) {
    try { undoWrite(db, "downgrade_forget_tables"); } catch { /* original failure wins */ }
    throw error;
  }
}

/** The memory schema versions `memory-downgrade --to` recognizes. 7 to 13 run (10: 1.0.2; 11: 1.0.3 before the lineage door epoch; 12: 1.0.3 to 1.0.6;
 * 13: 1.0.17, the same version, where only the 1.0.18 optional memory indexes leave and the source stamps stay);
 * a 1.0.23 file (schema 14) asked for 13 or lower first takes the 14 -> 13 deny-rule step (downgradeMemorySchema, deny-rule-migrate.ts: the
 * 1.0.22 mark tables rebuilt with every implied mark, one transaction, the file stays at 14 on any failure), then the step asked for;
 * 1 to 6, like no target at all, get the one sentence below. */
export const MEMORY_DOWNGRADE_TARGETS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] as const satisfies readonly MemoryDowngradeTarget[];
/** MAIN-RULING 2026-12-23T15:27:49Z (3)(a), r306 (2): 1.0.25 knows neither a Forget still owed nor a kept turn's notebook pass, and would send
 * the notebook to the model. An owed Forget needs a start of this version, so it refuses here, before any change; the rows with no bot (the log
 * and rescue-copy rows) hold nobody and stop nothing. A notebook pass needs only the files, so finishNotebookForgets runs it below. */
const forgetUnfinished = (why: string) => Object.assign(new Error(`MEMORY_FORGET_UNFINISHED: ${why}`), { code: "MEMORY_FORGET_UNFINISHED" });
function assertNoForgetOwed(db: DatabaseSync): void {
  if (hasForgetRows(db, FORGET_OWED, "bot_id<>''")) throw forgetUnfinished("a forget is not finished yet. Start Murage once so it finishes, then step back again. Nothing was changed.");
}
/** Before the first write of every step back: a notebook that cannot be reached is not a cleaned one. */
function assertOwedNotebooksReachable(db: DatabaseSync, dataDir: string): void {
  if (notebookReviewNeeded(db)) throw forgetUnfinished(`Review the earlier request in ${settingsPath("Memory")} before stepping back. Nothing was changed.`);
  if (!owedNotebooksReachable(db, dataDir)) throw Object.assign(forgetUnfinished("a bot's notebook could not be opened, so forgotten words may still be in it. If the workspaces folder is on another disk, connect it, then step back again. Nothing was changed."), { reason: "notebook-unreachable" });
}
function commitSweptPasses(db: DatabaseSync, keepTurns = false) {
  beginWrite(db, "finish_notebook_passes");
  try { retireSweptPasses(db, keepTurns); endWrite(db, "finish_notebook_passes"); }
  catch (error) { try { undoWrite(db, "finish_notebook_passes"); } catch { /* original failure wins */ } throw error; }
}
/** Every step back runs a notebook pass a Forget still owes (kept-passes.ts finishCutOffNotebookForgets), which no older release's start does. */
function finishNotebookForgets(db: DatabaseSync, dataDir: string): void {
  if (!finishCutOffNotebookForgets(db, dataDir)) throw forgetUnfinished("a bot's notebook could not be read or saved, so forgotten words may still be in it. Start Murage once so it finishes, then step back again.");
}
/** The one place that decides a folder's messages are ready for an older release. 1.0.27 keeps some refusals beside the database (refused-sends.ts) and
 * holds a waiting Send again at its start; an older start knows neither and would send the words. So this version's own start rule holds them first,
 * in one transaction and before any other change of the step back: if that cannot be done, or the refusals cannot be read, nothing is changed.
 * A second message sent while the bot was working is settled in the same transaction, and this version's record of it leaves (holdForStepBack).
 * A room message taken out of its queue without its line is closed first by the start's rule too: an older start puts it back and sends it. */
export const STEP_BACK_NOT_SENT = "STEP_BACK_NOT_SENT";
function holdRefusedSends(db: DatabaseSync, dataDir: string): void {
  if (!hasTable(db, "owner_sends")) return;
  try {
    const sends = new SendStore(() => db);
    settleRefusedSendsForStepBack(dataDir, ids => sends.within(() => {
      if (hasTable(db, "room_requests")) {
        cancelNotedRoomSends(db, ids);
        closeClaimedOwnerSendsForStepBack(db);
      }
      sends.holdForStepBack(ids, {
        line: row => db.prepare("SELECT text FROM messages WHERE thread_id=? AND id=?").get(row.threadId, row.messageId!) as { text: string } | undefined,
        markUncertain: (row, lineId) => { db.prepare("UPDATE messages SET json=json_set(json,'$.steerUnconfirmed',json('true')) WHERE thread_id=? AND id=?").run(row.threadId, lineId); },
        appendLine: () => { throw new Error("the older version's start writes a missing line"); },
      });
    }));
  }
  catch (cause) {
    throw Object.assign(new Error("Step back stopped before any change: Murage could not make sure that messages shown as Not sent stay unsent in the older version. Free up some disk space, open this version again, then run this command again.", { cause }), { code: STEP_BACK_NOT_SENT });
  }
}
/** Windows only: 1.0.27 is the first release that saves a bot's skill change there, and an older one refuses every write of the skill queue while
 * it holds one, answered or not: no skill card can be answered and no Forget of its words goes through. So the answered ones leave the queue
 * (their cards and skills stay as they are). An open one is the owner's to answer first, and one Murage could not confirm (it may have been made or
 * not) keeps the only record of that: both refuse here, before any change. So does an answered one whose last folder flush never went through
 * (narrow-denials.ts confirmedAccepts): on disk it reads "accepted", so the flush is asked again now. Answers the removal. */
export const STEP_BACK_SKILL_CARD_OPEN = "STEP_BACK_SKILL_CARD_OPEN", STEP_BACK_SKILL_CHANGE_UNCONFIRMED = "STEP_BACK_SKILL_CHANGE_UNCONFIRMED", STEP_BACK_SKILL_RECORD_UNSAVED = "STEP_BACK_SKILL_RECORD_UNSAVED";
function skillChangesToDrop(dataDir: string): () => void {
  const file = join(dataDir, "decision-queues", "skill.json");
  if (process.platform !== "win32" || !existsSync(file)) return () => {};
  const queue = parseSwitchMetadata(file) as { version: number; entries: Array<{ state: string; item: { call: { tool: string } } }> };
  const changes = queue.entries.filter(entry => entry.item.call.tool === "switch_skill");
  if (changes.some(entry => ["waiting", "pending-before-effect"].includes(entry.state)))
    throw Object.assign(new Error("Step back stopped before any change: a bot asked to change a skill and its card is not answered. Answer it in this version, then run this command again."), { code: STEP_BACK_SKILL_CARD_OPEN });
  if (changes.some(entry => !["accepted", "cancelled", "cancelled-before-effect", "not-run"].includes(entry.state)))
    throw Object.assign(new Error("Step back stopped before any change: Murage could not confirm whether a skill change was made, and the older version can't keep that record."), { code: STEP_BACK_SKILL_CHANGE_UNCONFIRMED });
  if (changes.length && !queueFolderConfirmed(file))
    throw Object.assign(new Error("Step back stopped before any change: Murage could not confirm that its record of a skill change is saved on disk. Close other programs that use Murage's data folder, then run this command again."), { code: STEP_BACK_SKILL_RECORD_UNSAVED });
  return () => {
    if (!changes.length) return;
    const before = readFileSync(file);
    writeFileAtomic(file, JSON.stringify({ ...queue, entries: queue.entries.filter(entry => !changes.includes(entry)) }), { mode: 0o600, syncDir: true });
    if (queueFolderConfirmed(file)) return;
    // not known to be on disk: the changes go back, so this step back says so now and the next run asks for the flush again
    try { writeFileAtomic(file, before, { mode: 0o600, syncDir: true }); } catch { /* the refusal below stands either way */ }
    throw Object.assign(new Error("Step back stopped: Murage could not confirm that its record of a skill change is saved on disk. Close other programs that use Murage's data folder, then run this command again."), { code: STEP_BACK_SKILL_RECORD_UNSAVED });
  };
}
/** --to 16: the step back from 1.0.27 to 1.0.26. Both write memory format 16 and the same tables, and 1.0.26 finishes by itself what a stop left
 * open (an owed Forget's rows, a kept turn's pass, queued messages), so everything stays as it is, except what 1.0.26 cannot do: the pass, the refused sends above and, on Windows, the skill changes. */
export function stepBackTo1026(dataDir: string): { memoryFormat: { from: number | null; to: number | null } } {
  const dropSkillChanges = skillChangesToDrop(dataDir), file = join(dataDir, "messages.db");
  if (!existsSync(file)) { dropSkillChanges(); return { memoryFormat: { from: null, to: null } }; }
  const db = openSqlite(file);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const format = hasTable(db, "memory_meta") ? Number(db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()?.v) : null;
    // 1.0.26 opens nothing newer: a later format needs its own step here first
    if (format !== null && format > 16) fail("MEMORY_SCHEMA_NEWER");
    assertOwedNotebooksReachable(db, dataDir);
    holdRefusedSends(db, dataDir);
    finishNotebookForgets(db, dataDir);
    dropSkillChanges();
    commitSweptPasses(db, true);
    clearAlarmConsent(db);
    if (hasTable(db, "messages")) db.exec("UPDATE messages SET json=json_remove(json, '$.ownerTurnHelpers') WHERE CASE WHEN json_valid(json) THEN json_type(json, '$.ownerTurnHelpers') IS NOT NULL END");
    return { memoryFormat: { from: format, to: format } };
  } finally { db.close(); }
}
/** --to 15 (and first in --to 14): the step back from 1.0.26 to 1.0.25, memory format 16 -> 15 (MAIN-RULING :33312; the command 1.0.25's
 * MEMORY_SCHEMA_NEWER names). Only the format step runs (downgradeMemorySchema 16 -> 15, one transaction of its own, proven with the v15 proof
 * before it commits): the v15 refs triggers come back and the refs rows v15 does not hold leave; every other row and object stays, because
 * 1.0.25 has them, except the two 1.0.25 refuses (below). A file already at 15 or below has its format left as it is; no messages.db, nothing.
 * The caller holds the data folder's lease. */
export const STEP_BACK_MAILBOX_CONNECTED = "STEP_BACK_MAILBOX_CONNECTED";
export function stepBackMemoryFormatTo15(dataDir: string): { memoryFormat: { from: number | null; to: number | null } } {
  const dropSkillChanges = skillChangesToDrop(dataDir), file = join(dataDir, "messages.db");
  if (!existsSync(file)) { dropSkillChanges(); return { memoryFormat: { from: null, to: null } }; }
  const db = openSqlite(file);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    assertNoForgetOwed(db);
    assertOwedNotebooksReachable(db, dataDir);
    assertNoOpenRoutineSendsForDowngrade(db);
    // DESIGN-M300-FIRSTOPEN-WAL-1026 (iii): a purge a 1.0.26 start left in the log is folded under check before any change, so no step back
    // goes on with zeroed pages still only in the -wal (a reader that holds the log: WAL_CHECKPOINT_INCOMPLETE, nothing changed)
    checkedTruncate(db);
    const version = () => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get() ? Number(db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()?.v) : null;
    const from = version();
    // A connected bot mailbox (mailbox/accounts.ts, 1.0.26) is in two tables 1.0.25 refuses at its backup and restore. They are not dropped
    // here, which would end the connection unasked: the step back stops before any change, and disconnecting the last mailbox drops both.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('mail_accounts','mail_send_commits')").get()) {
      throw Object.assign(new Error("Step back stopped before any change: a bot mailbox is connected, and Murage 1.0.25 cannot keep it. Disconnect each bot's mailbox in this version, then run this command again."), { code: STEP_BACK_MAILBOX_CONNECTED });
    }
    holdRefusedSends(db, dataDir);
    finishNotebookForgets(db, dataDir);
    dropSkillChanges();
    // (same ruling (b), (c)) 1.0.25 writes no Forget stamp, so an automatic retry from before the step back would still match after a Forget
    // there and a new upgrade: the stamp changes first. A chat deleted there leaves words in the engine index files, and a Forget there does
    // not reach the 1.0.26 project update's copy, so the index pass's mark (conversation-deletion.ts INDEX_PASS_MARK) and the copy go: the
    // next 1.0.26 start runs the pass again and makes the copy it needs.
    clearAlarmConsent(db);
    newForgetStamp(db);
    rmSync(join(dataDir, "engine-index-pass-1026"), { force: true });
    removeProjectUpdateCopy(dataDir);
    // (H100 q1026-stepback25) the two objects of this build 1.0.25 refuses at its backup and restore (DATABASE_SCHEMA_UNSUPPORTED): the project
    // Forget clock, its cut saved first as the full step back does (MAIN :32095; the next start takes it back, initializeProjectForgetClock),
    // and the open-attempts index, made again by the next start (initializeSendAttempts)
    saveProjectForgetCutForDowngrade(dataDir, projectForgetCut(db));
    // (MAIN q1026-stepback25 round 8) the prompt block save keys, which 1.0.25 refuses too: every reply Forget is applied to the versions its
    // turn saved first (on this format, before the step below), then the keys are kept as transcript_index_state rows for the next start (initializeImageLibrary) and dropped.
    // The keys an earlier step back saved go back first: the next start puts them back only when the library opens, so a reply forgotten
    // before that would otherwise find no key here (Astra e194809e93 High).
    initializeImageLibrary(db);
    savePromptBlockSavesForDowngrade(db);
    hideForgottenPromptBlockSaves(db);
    if (from === 16) downgradeMemorySchema(db, 15);
    downgradeEmailSendSource(db);
    // each drop is whole on its own and a rerun repeats it (IF EXISTS)
    db.exec("DROP TABLE IF EXISTS project_forget_clock; DROP INDEX IF EXISTS send_attempts_open; DROP TABLE IF EXISTS image_prompt_block_saves");
    return { memoryFormat: { from, to: version() } };
  } finally { db.close(); }
}
/** (MAIN-RULING r306 (2)) The last act of a step back that went through (--to 15, or --to 14 after its core step): the rows of the passes it
 * ran go. 1.0.25's editor writes no owner row, so a pass carried over the step back would take a line the owner types there at the next 1.0.26
 * start (Astra dd780b0518 High). A step back that refuses or stops keeps every row. The caller holds the data folder's lease. */
export function endSweptPasses(dataDir: string): void {
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return;
  const db = openSqlite(file);
  try { db.exec("PRAGMA busy_timeout=5000"); commitSweptPasses(db); } finally { db.close(); }
}
/** The search index file did not finish going back (a stop it keeps, or a bound step): nothing after it ran, a rerun resumes it. */
export const MEMORY_INDEX_NOT_READY = "MEMORY_INDEX_NOT_READY";
export const MEMORY_DOWNGRADE_GO_THROUGH_102 = "MEMORY_DOWNGRADE_GO_THROUGH_102";
export const MEMORY_DOWNGRADE_GO_THROUGH_102_LINE = "To go back to Murage 1.0.1 or older, first go through Murage 1.0.2: create a backup in this version, run this command with --to 10, install 1.0.2, then go back further from there. Murage 1.0.1's backup and restore tools can't read your data after these steps. Your backup from this version restores in this version.";
/** A step to 1.0.1's shape or older belongs to 1.0.2's own command: this build's files hold objects that shape does not name, so 1.0.1's inspector would not
 * accept the result. Thrown before the lease, the routine folding and any open of the file. */
export function refuseStepBefore102(): never {
  throw Object.assign(new Error(MEMORY_DOWNGRADE_GO_THROUGH_102_LINE), { code: MEMORY_DOWNGRADE_GO_THROUGH_102 });
}
/** `testOnlyBefore102` is the tests' route to a target of 6 or below, for the rewind code and the checks against the real 1.0.1: only test files pass it
 * (installation-recovery-command.test.ts scans for that), and the command takes strings, so neither the hand-run command nor the app can set it. */
export async function downgradeInstallationMemorySchema(dataDir: string, to: MemoryDowngradeTarget, testing: { at?: (point: DowngradeSearchPoint) => void; testOnlyBefore102?: true; turnIndexBeforeEnd?: () => void; signal?: ParkOptions } = {}) {
  if (to <= 6 && !testing.testOnlyBefore102) refuseStepBefore102();
  const at = testing.at ?? (() => {});
  const root = dataDirLeasePaths(dataDir).canonicalDataDir;
  const file = join(root, "messages.db");
  const stat = existsSync(file) ? lstatSync(file) : null;
  const hasDatabase = Boolean(stat?.isFile() && !stat.isSymbolicLink());
  const routines = join(root, "routines.json");
  const lease = acquireDataDirLeaseForProcess(root);
  // --to 13 is the step back to 1.0.17, the same memory version: only what 1.0.18 adds leaves (the chats preview, card and spoken-reply
  // tables, the 1.0.18 optional memory indexes). Every object 1.0.17 knows stays as it is: its phone, bot-call, trigger and push objects,
  // the transcript sequence and the root notes (phone-calls.db among them), which the steps below take only on the way to an older build.
  // ONE read-only PREFLIGHT runs on EVERY target before anything is written: every refusal for owner state comes from it and leaves every byte as it was.
  // Only the REMOVAL steps after it depend on the target (design PIPPERF-DOWNGRADE13-rule.md). On 13 phone-calls.db stays in place (1.0.17
  // does not know the name and leaves it out of its backup, it does not refuse it) and a private copy is kept beside the folder, as on every other target.
  const to117 = to === 13;
  try {
    // A directory where the derived rescue note belongs may hold the owner's files. Check under the lease, before opening messages.db or changing any data.
    if (!to117 && RESCUE_NOTES.some(name => lstatSync(join(root, name), { throwIfNoEntry: false })?.isDirectory())) failPreservation();
    // RESTORE WINDOW (read-only, before the first write): an owner restore that has not finished leaves its preparation owed to the next start of THIS build,
    // and an older build opened in between would write into that database, so the step back refuses until this build has finished the recovery.
    assertNoRestoreWindowOpen(root);
    if (!hasDatabase) {
      if (existsSync(root)) {
        assertFolderForgetMayLeave(root);
        assertNoBotCreateJournal(root);
      }
      if (!existsSync(routines)) fail("MEMORY_DATABASE_MISSING");
    }
    const cutInDatabase = hasDatabase ? assertPreservableDatabase(file, to) : -1;
    if (to <= 10) assertNoProjectForgetCutForStep102(root, cutInDatabase);
    if (hasDatabase) {
      // The offline lease fences this check. Read an existing journal rather than ignoring it; on a clean file avoid creating WAL sidecars.
      const source = existsSync(file + "-wal") || existsSync(file + "-journal") ? file : pathToFileURL(file).href + "?immutable=1";
      const probe = openSqlite(source, { readOnly: true, timeout: 5000 });
      // Check held sends, folder Forget and bot recovery before the voice-reply mark can write.
      try { assertLocalDowngradeWorkSettled(root, probe, to); } finally { probe.close(); }
    }
    // PREP: an attempt a crash left reserved or streaming is marked interrupted (the one write before the preflight, so its refusal ends)
    if (hasDatabase) {
      // An attempt a crash left reserved or streaming is marked interrupted and its account held ten minutes first, durably, exactly as a start does, so the refusal below ends
      // ten minutes later instead of repeating forever (installation-app-schema-downgrade.ts markInFlightSpeechInterrupted).
      const marker = openSqlite(file);
      try {
        marker.exec("PRAGMA busy_timeout=5000");
        if (to117) assertNoDecisionContinuations(marker, true);
        markInFlightSpeechInterrupted(marker);
      } finally { marker.close(); }
    }
    // PREFLIGHT (read-only, every target): an unfinished or unreadable phone call; a phone line still waiting to send, a held Post in… post, a voice reply
    // still held or inside its rate window; a send or restore hold, an owed card delivery, a held hand-off, an owed hand-off reply (once 1.0.1's alone);
    // a memory schema the step cannot read; a search index in a state the settle cannot read. Nothing below may have run when the owner is told.
    const phoneFamily = checkPhoneCallsForDowngrade(root);
    let projectCut = -1;
    if (hasDatabase) {
      // a normal connection held to reading (query_only): a read-only open of a WAL file leaves -wal and -shm behind, a normal close folds and removes
      // them, so a refusal leaves every byte as it was
      const probe = openSqlite(file);
      // the same wait the main connection gets: a connection still leaving the file holds it for a moment, and the probe waits it out rather than failing
      try {
        probe.exec("PRAGMA busy_timeout=5000");
        probe.exec("PRAGMA query_only=ON");
        assertTombstonesReadable(probe);
        assertNoPendingPhoneWork(probe); assertNoHeldVenuePosts(probe); assertNoSpeechHeld(probe);
        // imgCHS5: a send re-run after a sign-in or turned down late refuses here, before anything is written (downgradeOwnerSendAskProof drops both flags)
        assertNoSendRecordsOlderBuildsLose(probe);
        assertNoDecisionContinuations(probe);
        // every target but 13, which ran it above on the marker: an open limit card or approval refuses, a settled one does not
        if (!to117) assertEmptyOwnerLimitStorageForDowngrade(probe);
        assertEmptyMailboxCustodyForDowngrade(probe);
        assertNoOpenMailboxSendsForDowngrade(probe);
        assertNoOpenRoutineSendsForDowngrade(probe);
        assertNoFluxMemoryForDowngrade(probe);
        // WARM C-R4 [R3.4-M3]: unfinished late-attach work refuses here, on the read-only probe, before the real downgrade changes any file
        assertNoLateMemoryWork(probe);
        // an applying reviewed change refuses in here, coded (DOWNGRADE_WORK_PENDING), with the owed work it sits beside
        assertNoOwedWorkForDowngrade(probe, root);
        // L5H: an unfinished connected-app run or a result still owed or held refuses here, on every target, before anything is written
        assertNoAppResultsOwedForDowngrade(probe);
        // MC63 n2: forgotten core ids this step drops with no place to keep them refuse here, before anything is written
        if (forgottenCoreIdsPlace(probe, root).unkept) refuseForgottenCoreIdsUnkept();
        if (!probe.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get()) fail("MEMORY_SCHEMA_UNSUPPORTED");
        validateMemorySchema(probe);
        // checkpoint metadata an older build cannot rebuild refuses here, before any write (memory/schema.ts downgradeMemorySchema checks it again)
        assertCheckpointDowngradeSafe(probe);
        if (ftsProbeBoth(probe) === "unknown") fail("SEARCH_INDEX_NOT_SETTLED");
        assertOwedNotebooksReachable(probe, root);
        projectCut = projectForgetCut(probe);
      } finally { probe.close(); }
    }
    // PREFLIGHT, channel receipts: each delivery store is copied into private scratch (the source is never opened) and every row parsed there.
    // A refusal leaves the source untouched, so a store with an unflushed -wal keeps it.
    let ledgerStores: string[];
    try { ledgerStores = channelLedgerStores(root); } catch { fail("CHANNEL_RECEIPTS_UNREADABLE"); }
    if (ledgerStores.length) {
      const scratch = mkdtempSync(join(tmpdir(), "murage-ledger-preflight-"));
      try {
        for (const [index, relative] of ledgerStores.entries()) {
          try { await snapshotChannelLedgerWhileOwned(root, relative, join(scratch, `${index}.db`)); } catch { fail("CHANNEL_RECEIPTS_UNREADABLE"); }
        }
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    }
    // PRESERVE, the project Forget cut (MAIN :32095): written before anything changes, because project_forget_clock leaves below
    try { saveProjectForgetCutForDowngrade(root, projectCut); }
    catch (cause) {
      throw Object.assign(new Error("Downgrade stopped before removing newer data. Your newer data is still in place. Keep using this version and keep any preserved copies before trying again."), { code: "DOWNGRADE_PRESERVATION_FAILED", cause });
    }
    // PRESERVE, channel receipts: the v1 files an older build reads, written before Signal's custody moves its folder.
    try { await exportChannelLedgersForDowngrade(root, dir => dir.startsWith("channels/signal") ? writeSignalFileAtomic : undefined); }
    catch (cause) {
      failPreservation(cause);
    }
    // Signal and connector custody is completed on every supported target, including 13, before removal/stamp.
    const signalPreservation = preserveSignalForDowngrade(root,testing.signal);
    // PRESERVE: the private copy of the phone history, then the routines (1.0.2 bgwork): an older release reads only routines.json and plain journal
    // lines, so every cursor a routine state line moved is folded in before it can see the schedule (no occurrence runs twice).
    let phoneCallsPreservedAt: string | undefined, applicationDataPreservedAt: string | undefined;
    try {
      phoneCallsPreservedAt = preservePhoneCallsForDowngrade(root, phoneFamily);
      applicationDataPreservedAt = preservePost118Data(root, to117 ? [] : DATA_DIR_OWNER_DATA_AFTER_102, projectUpdateCopyPlaces(root));
    } catch (cause) {
      failPreservation(cause);
    }
    foldRoutineStateForDowngrade(routines);
    foldBotTurnStateForDowngrade(root);
    if (!hasDatabase) fail("MEMORY_DATABASE_MISSING");
    const db = openSqlite(file);
    try {
      // the wait first (as database.ts does): a connection still leaving the file holds it for a moment, and journal_mode reads it
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
      finishNotebookForgets(db, root);
      // --to 12 and 13 report what they took away ("removed", additive): the schema objects, then the data-folder names
      const objectsBefore = to >= 12 ? schemaObjectKeys(db) : [];
      // R3: every target, including 1.0.17. Must precede schema removal,
      // search settlement and stamp; failures leave the installation fenced.
      clearRetainedContextForAmbiguousAttempts(root, db);
      downgradeReplaySessionsTo117(root, db);
      downgradeTurnIndexTo117(db, { beforeEnd: testing.turnIndexBeforeEnd });
      if (to <= 10) downgradeEmptyOwnerLimitStorage(db);
      // FINISH (to 1.0.1 only, before any removal): a branch switch a crash cut short is finished, or the owner is told with nothing removed
      if (to <= 6) finishBranchChangeForDowngrade(db);
      // Going back to a build before 1.0.2: its waiting handoffs return to delegations.json (the file it reads), the ones whose turn was taken are
      // receipted as interrupted, and every application object 1.0.1 does not know leaves (installation-app-schema-downgrade.ts), all before the memory step.
      // every build before 1.0.3 lacks messages.seq and its index (transcript-seq.ts), and every build before 1.0.9 the bot call tables, their
      // trigger on messages and push_bindings.rings_for_calls (bot-calls-schema.ts): they leave on the way to such a build
      // every older build lacks the 1.0.18 chats preview tables: they leave, whatever the target (thread-summary.ts)
      downgradeRoutineMessageLinks(db);
      downgradeEmptySendAttemptTables(db);
      downgradeDecisionTables(db, to117);
      downgradeOwnerSendAskProof(db);
      // every older build lacks the spend-park column on room_requests: the park returns to its earlier form and the column leaves, whatever the target
      downgradeRoomRequestPark(db);
      downgradeEmailSendSource(db);
      downgradeChatsPreviewTables(db);
      if (!to117) downgradeBotCallsTo108(db);
      // every older build lacks the L5H lineage and results objects (1.0.17 included): they leave first, whatever the target (app-trigger-store.ts)
      downgradeL5hObjects(db);
      // every build before 1.0.12 lacks the connected-app trigger tables: they leave first on the way to one (app-trigger-store.ts)
      if (!to117) downgradeAppTriggers(db);
      // every older build lacks the 1.0.18 card tables (venue_posts, room_shares): they leave first, whatever the target (installation-app-schema-downgrade.ts)
      downgradeCardTablesTo117(db);
      downgradeInboxProjectionToV4(db);
      dropIndexOverrun(db);
      downgradeFluxMemoryTables(db);
      // Delegation packs are newer than every supported downgrade target.
      downgradeDelegationPacks(db);
      db.exec("DROP TRIGGER IF EXISTS own_writer_card_insert; DROP TRIGGER IF EXISTS own_writer_card_update; DROP TABLE IF EXISTS own_write_holds");
      // HighLevel marks are newer than every supported downgrade target.
      // DROP TABLE also removes its primary-key index before the legacy stamp.
      db.exec("DROP TABLE IF EXISTS highlevel_thread_marks");
      // Removal receipts (settings v10 P1) are newer than every supported downgrade target; DROP TABLE takes its indexes with it.
      db.exec("DROP TABLE IF EXISTS push_removal_receipts");
      // sealed mail custody (1.0.26, message-tables.ts) is newer than every supported downgrade target; a row refuses (checked again here)
      downgradeMailboxCustody(db);
      // an own mailbox (1.0.26, mailbox/accounts.ts) is newer than every supported downgrade target: its account row and SMTP commit marks leave
      // (an unfinished mailbox email refused the downgrade in the preflight); the password stays in the credential store, as a bot email key does
      db.exec("DROP TABLE IF EXISTS mail_send_commits; DROP TABLE IF EXISTS mail_accounts");
      // the notebook clean-up owed after a Forget (1.0.24, memory/notebook-forget-owed.ts) is newer than every supported downgrade target
      db.exec("DROP TABLE IF EXISTS notebook_forget_owed");
      // a words forget's phrase list and call rows (1.0.26, memory/forgotten-phrases.ts) are newer than every supported downgrade target
      // (MC63 n2) the ids a core forget took out that only forgotten_core_ids holds are kept first (keepForgottenCoreIds), in the same frame
      // A populated phrase list or owed cleanup refuses inside that frame (MAIN :27231): without it, background learning keeps forgotten words again.
      keepForgottenCoreIds(db, root, () => { assertNoUnpreservedState(db); retireSweptPasses(db); dropForgetStores(db); });
      // the project Forget clock (1.0.26, project-forget.ts) leaves with them; its cut was saved above and initializeProjectForgetClock reads it on the next upgrade
      db.exec("DROP TABLE IF EXISTS project_forget_clock");
      // the turn that saved a prompt block version (1.0.26, image-library-shown.ts M21) is newer than every supported downgrade target:
      // as on the --to 15 step back, each reply Forget is applied to the versions it links and the keys are kept for the next upgrade first.
      // A file whose image library was never made has no version to hide: the library is not made here (1.0.2 refuses its tables).
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='image_prompt_blocks'").get()) initializeImageLibrary(db);
      savePromptBlockSavesForDowngrade(db);
      hideForgottenPromptBlockSaves(db);
      db.exec("DROP TABLE IF EXISTS image_prompt_block_saves");
      // The device-id disclosure choice is 1.0.19 state. Every supported
      // downgrade target predates it, including 1.0.17 which keeps phone registrations.
      downgradePhoneAskOptIns(db);
      // Older targets remove all phone columns below; 1.0.17 keeps those rows
      // and columns, but its strict inspector cannot accept 1.0.19 ask proof.
      // every older build lacks the 1.0.18 spoken-reply tables (speech_*): they leave first, whatever the target (installation-app-schema-downgrade.ts)
      downgradeSpeechTablesTo117(db);
      // the objects of 1.0.3 to 1.0.12 below leave on the way to a build before them, and stay on the step back to 1.0.17 (to117), which has them
      if (!to117) {
        downgradeTranscriptSeqTo102(db);
        // every build before 1.0.3 lacks the push retention indexes (mobile-push-store.ts)
        downgradePushRetentionIndexesTo102(db);
        // every build before 1.0.9 lacks push_events.phone_used: the column leaves with the retention indexes (mobile-push-store.ts)
        downgradePushPhoneUsedTo102(db);
        // every build before 1.0.3 lacks the message-id index (message-id-index.ts)
        downgradeMessageIdIndexTo102(db);
        // every build before 1.0.3 holds output_publications to its text without turn_id (artifacts.ts)
        downgradeOutputPublicationTurnTo102(db);
        // every build before 1.0.9 lacks the phone tables and owner_sends's phone columns (installation-app-schema-downgrade.ts)
        downgradePhoneObjectsTo108(db);
      }
      const app = to <= 6 ? downgradeApplicationSchemaTo101(db, dirname(file)) : { exported: 0, interrupted: 0, dropped: 0, rebuilt: 0 };
      // before the memory step, so a stopped run finds the marker again and does it again
      if (to < 10 && reclaimHasRun(db)) resetRetainedSessionCursors(dirname(file));
      // every build before memory schema 12 resumes by the raw cursor (rule 27): a session with a later incarnation never resumes there
      if (to < 12) resetIncarnatedSessionCursors(dirname(file), db);
      downgradeMessageSearch(db);
      {
        // Remove the derived AUTOINCREMENT view log before the existing offline
        // VACUUM. Both legacy inventories reject the stray sqlite_sequence table.
        // The memory version stamp is still newer, so interruption stays closed.
        // q1026-stepsettled: every target, 13 included (downgradeMemorySchema drops both after the VACUUM, leaving sqlite_sequence for 1.0.17/1.0.18 to refuse)
        beginWrite(db, "downgrade_recall_before_compaction");
        try {
          dropSessionProofSchema(db);
          dropRecallViewSchema(db);
          // The two preflights guard Forget evidence and on-disk recovery before this transaction, including 13-to-13.
          db.exec("DROP TABLE IF EXISTS thread_folder_trust_activity");
          clearAlarmConsent(db);
          db.exec("DROP TABLE IF EXISTS bot_create_commits");
          endWrite(db, "downgrade_recall_before_compaction");
        } catch (error) { undoWrite(db, "downgrade_recall_before_compaction"); throw error; }
      }
      removeMessageSearchFiles(root);
      settleSearchIndexForDowngrade(db, at);
      // STAMP LAST: the memory schema stamp is what tells 1.0.17 a folder is done, so every step that leaves a file or a name goes BEFORE it
      // (to 12 and below; 13 has no stamp change and leaves memory-index.db alone). A stopped run leaves the stamp up, 1.0.17 refuses the folder, and
      // running the command again finishes it. Each step below is idempotent.
      // 1.0.3 lane 2: the search index file goes back to what 1.0.2 wrote (its second word table and the lane's markers leave; a renamed
      // word table with age rowids stays, 1.0.2 reads it by rowid and by rank and is correct either way).
      let removedNames: string[] = [];
      if (!to117) {
        // awaited: a stopped or unfinished index keeps its debt and the whole downgrade says not ready (a rerun resumes it); no file is a pass
        const indexFile = join(root, "memory-index.db");
        if (!(await downgradeMemoryIndexFile(indexFile)) && existsSync(indexFile)) fail(MEMORY_INDEX_NOT_READY);
        at("index-file-removed");
        // 1.0.3's own notes at the root leave once the database holds nothing more to export (a stopped run does this again)
        removedNames = removeDataDirNamesAfter102(root, true);
        at("names-removed");
      }
      const result = { ...downgradeMemorySchema(db, to), ...signalPreservation, ...(phoneCallsPreservedAt ? { phoneCallsPreservedAt } : {}) };
      checkedTruncate(db);
      at("checkpointed");
      // The live merge marker (search-merge-runner) leaves only after that checkpoint, and only while its table is still there
      // (to>=10 keeps it, memory/schema.ts DERIVED_TABLES_KEPT_FOR_102). A failed checkpoint keeps it, in either state, and the next
      // start of a build that knows it pays it. By name only.
      if (hasTable(db, "transcript_index_state") && Number(db.prepare("DELETE FROM transcript_index_state WHERE name='search_merge'").run().changes) > 0) {
        at("marker-deleted");
        // the file stands alone again only when that one row's frame folded: checked like the first, a held log fails the downgrade
        // (the marker is gone and every step before it reruns as a no-op, so the rerun's first checked TRUNCATE folds it)
        checkedTruncate(db);
      }
      if (to117) removedNames.push(...removePost118Data(root));
      const objectsAfter = new Set(to >= 12 ? schemaObjectKeys(db) : []);
      const gone = [...new Set(objectsBefore.filter(key => !objectsAfter.has(key)).map(key => key.slice(key.indexOf(":") + 1)))].sort();
      const reported = { ...(to >= 12 ? { ...result, removed: [...gone, ...removedNames] } : result), ...(applicationDataPreservedAt ? {applicationDataPreservedAt} : {}) };
      return app.exported || app.interrupted ? { ...reported, handoffs: app.exported, handoffsStarted: app.interrupted } : reported;
    } finally { db.close(); }
  } finally { lease.release(); }
}

/** Offline: pays the inherited 1.0.1 index's owed merges down in separate bounded steps before the downgrade settles it (moved here
 * whole from legacy-search-merge.ts, its only caller). */
function payDownInheritedSearchPile(db: DatabaseSync): void {
  const changes = db.prepare("SELECT total_changes() AS n");
  for (let steps = 0; steps < 1_000_000; steps++) {
    const before = Number(changes.get()!.n);
    db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('merge', 16)");
    if (Number(changes.get()!.n) - before < 2) return;
  }
  throw new Error("inherited search merge did not settle");
}
