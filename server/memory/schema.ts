import { isReadOnly, schemaStep } from '../read-only-start.ts';
import { denyRuleSchemaText } from "./deny-rule-schema.ts";
import { denyRuleDowngrade14to13, denyRuleUpgradeRows } from "./deny-rule-migrate.ts";
import { fullMarksForStepBack } from "./deleted-chat-reply.ts";
import { ensureCheckpointSchema, checkpointSchemaObjects, assertCheckpointDowngradeSafe, dropEmptyCheckpointSchema } from './checkpoint-schema.ts';
import { ensureSessionProofSchema, dropSessionProofSchema, sessionProofSchemaObjects, sessionProofOptionalGroups, sessionChecksCandidateSql } from './session-proof-schema.ts';
import { ensureRecallViewSchema, dropRecallViewSchema, dropRecallViewsAtSchema14, recallSchemaObjects, recallExternalObjects, RECALL_PENDING_OBJECTS } from './recall-view-schema.ts';
import { beginWrite, endWrite, undoWrite } from "../write-tx.ts";
import { beginIntegrityPass } from "./integrity-state.ts";
import { seedScrubPassDone } from "./scrub-state.ts";
import { APP_WRITE_REVISION_TABLE, DIRECT_TURN_INFLIGHT_TABLE, LEGACY_UPGRADE_TABLES, UPGRADE_104_TABLES, UPGRADE_108_TABLES, UPGRADE_APP_TABLES } from "./upgrade-app-tables.ts";
import { dropWriteRevisionTriggers } from "../app-write-revision.ts";
import { dropSenderSubjectTriggers } from "../sender-subject-store.ts";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdtempSync, openSync, renameSync, rmSync, statfsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type DatabaseSync, type StatementSync, openSqlite, sqliteFilePath } from "../sqlite-open.ts";
import type { BlockingHeartbeat, BlockingStep } from "./blocking-heartbeat.ts";
import { LEARNING_EVENT_KINDS_V4, LEARNING_EVENT_KINDS_V5 } from "./learning-kinds.ts";
import { startupMark } from "../startup-trace.ts";
import { revocationIndexReady } from "./revocation.ts";
import { lineageDowngradeMarked, lineageDowngradeSlice } from "./lineage-backfill.ts";
import { type OptionalIndex, REQUIRED_INDEXES, registerRequiredIndex, OPTIONAL_INDEXES, buildOptionalIndexOffThread, dropOptionalIndexes, optionalIndexReady, optionalIndexText, registerOptionalIndex } from "./optional-index.ts";
import { ROOT_SET_RECLAIM_TABLES } from "./root-set-reclaim.ts";
import { DEFAULT_MEMORY_LEARNING, DEFAULT_MEMORY_LEARNING_V2, memoryLearningSchema, memoryLearningV1Schema, memoryLearningV2Schema, upgradeMemoryLearning, downgradeMemoryLearning, upgradeMemoryLearningV3, downgradeMemoryLearningV3, learningSpendSeed, seedLearningSpend } from "./learning-policy.ts";
import { CONSOLIDATION_V11_FIELDS, learningSpendMonth } from "../../shared/memory-learning-contract.ts";
import { PIP_ALL_KINDS_SQL } from "./pip-kinds.ts";
import { foldMapLost, repairFoldMap } from "./revoke-fold.ts";
import { SQLITE_SIDECARS, SETTLE_INTO_SUFFIX, settledCopyKept, settleFtsCopy } from "../settle-copy.ts";
import { noteWrittenFile } from "../io-written.ts";
import { SETTLE_SEEDING_FOLD_PREDICATE } from "./settle-queries.ts";
export { SETTLE_SEEDING_FOLD_PREDICATE } from "./settle-queries.ts";

/** GH18 operations are app recovery metadata, not memory visibility authority.
 * The application namespace is deliberate: 1.0.18 rejects every unknown
 * memory_* object. See docs/verification/gh18-owner-action.md for the explicit
 * namespace amendment and frozen-validator proof. Audit and P1 deletion remain
 * in the SAME database transaction; preview/startup never create the table. */
export const GH18_SCHEMA_DOWNGRADE_COMPATIBLE = true;
export const GH18_OPERATIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS gh18_operations (
 operation_id TEXT PRIMARY KEY NOT NULL, installation TEXT NOT NULL, owner TEXT NOT NULL, bot_id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL, request_digest TEXT NOT NULL, policy_version TEXT NOT NULL, snapshot_digest TEXT NOT NULL,
 created_at INTEGER NOT NULL, completed_at INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('done','nothing-to-do','blocked','applying')), reason TEXT,
 cleared_blocks INTEGER NOT NULL CHECK(cleared_blocks BETWEEN 0 AND 5000),
 cursor_clears_json TEXT NOT NULL CHECK(json_valid(cursor_clears_json)),
 cursors_applied INTEGER NOT NULL CHECK(cursors_applied IN (0,1)),
 visibility_changed INTEGER NOT NULL CHECK(visibility_changed=0), outcome_json TEXT NOT NULL CHECK(json_valid(outcome_json)),
 UNIQUE(installation,owner,bot_id,idempotency_key));
CREATE INDEX IF NOT EXISTS gh18_operations_pending ON gh18_operations(installation,cursors_applied,operation_id);
`;
export function ensureGH18Operations(db: DatabaseSync): void { db.exec(GH18_OPERATIONS_SCHEMA); }
let gh18SchemaRows: Map<string, SchemaRow> | undefined;
function gh18ExpectedRows(): Map<string, SchemaRow> {
  if (gh18SchemaRows) return gh18SchemaRows;
  const db = openSqlite(":memory:");
  try { db.exec(GH18_OPERATIONS_SCHEMA); return gh18SchemaRows = new Map((db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all() as SchemaRow[]).map(row => [row.name,row])); }
  finally { db.close(); }
}

/** Ordinary authoritative tables only. Search indexes are rebuilt separately. */
export const MEMORY_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS memory_meta (
 id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL CHECK(schema_version=1),
 installation_id TEXT NOT NULL, policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(policy_revision>=0),
 deletion_epoch INTEGER NOT NULL DEFAULT 0 CHECK(deletion_epoch>=0),
 data_revision INTEGER NOT NULL DEFAULT 0 CHECK(data_revision>=0),
 mode TEXT NOT NULL DEFAULT 'off' CHECK(mode IN ('off','capture','active','paused')));
CREATE TABLE IF NOT EXISTS memory_scopes (
 id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('conversation','bot','room','team','project','workspace','preferences')),
 owner_key TEXT NOT NULL, audience TEXT NOT NULL CHECK(json_valid(audience)), revision INTEGER NOT NULL CHECK(revision>=0));
CREATE TABLE IF NOT EXISTS memory_scope_bindings (
 id TEXT PRIMARY KEY NOT NULL, scope_id TEXT NOT NULL REFERENCES memory_scopes(id), subject_type TEXT NOT NULL,
 subject_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0), state TEXT NOT NULL CHECK(state IN ('granted','pending','revoked')),
 intent TEXT NOT NULL CHECK(json_valid(intent)));
CREATE INDEX IF NOT EXISTS memory_bindings_subject ON memory_scope_bindings(subject_type,subject_id);
CREATE TABLE IF NOT EXISTS memory_sources (
 id TEXT PRIMARY KEY NOT NULL, scope_id TEXT NOT NULL REFERENCES memory_scopes(id), thread_id TEXT,
 message_id TEXT, turn_id TEXT, revision INTEGER NOT NULL CHECK(revision>=0), content_hash TEXT NOT NULL,
 kind TEXT NOT NULL, speaker TEXT NOT NULL, outcome TEXT NOT NULL, branch_id TEXT,
 state TEXT NOT NULL CHECK(state IN ('active','retired','deleted')));
CREATE INDEX IF NOT EXISTS memory_sources_thread ON memory_sources(thread_id,message_id);
CREATE TABLE IF NOT EXISTS memory_source_versions (
 source_id TEXT NOT NULL REFERENCES memory_sources(id), revision INTEGER NOT NULL CHECK(revision>=0),
 content_hash TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), created_at INTEGER NOT NULL CHECK(created_at>=0),
 PRIMARY KEY(source_id,revision));
CREATE TABLE IF NOT EXISTS memory_jobs (
 id TEXT PRIMARY KEY NOT NULL, source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, stage TEXT NOT NULL,
 stage_version TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','leased','partial','deferred','complete','failed','cancelled')),
 cursor INTEGER NOT NULL DEFAULT 0 CHECK(cursor>=0), coverage TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(coverage)),
 retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
 lease_owner TEXT, lease_generation INTEGER NOT NULL DEFAULT 0 CHECK(lease_generation>=0), lease_until INTEGER NOT NULL DEFAULT 0,
 policy_revision INTEGER NOT NULL, deletion_epoch INTEGER NOT NULL, error TEXT,
 FOREIGN KEY(source_id,source_revision) REFERENCES memory_source_versions(source_id,revision),
 UNIQUE(source_id,source_revision,stage,stage_version));
CREATE INDEX IF NOT EXISTS memory_jobs_pending ON memory_jobs(status,retry_at);
CREATE TABLE IF NOT EXISTS memory_records (
 id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>=1), scope_id TEXT NOT NULL REFERENCES memory_scopes(id),
 kind TEXT NOT NULL, text TEXT NOT NULL, assertion TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('candidate','active','superseded','archived','deleted')),
 owner_pinned INTEGER NOT NULL DEFAULT 0 CHECK(owner_pinned IN (0,1)), valid_from INTEGER NOT NULL,
 valid_to INTEGER, supersedes_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(id,version));
CREATE INDEX IF NOT EXISTS memory_records_scope ON memory_records(scope_id,state);
CREATE TABLE IF NOT EXISTS memory_evidence (
 record_id TEXT NOT NULL, record_version INTEGER NOT NULL, source_id TEXT NOT NULL, source_revision INTEGER NOT NULL,
 start_byte INTEGER NOT NULL CHECK(start_byte>=0), end_byte INTEGER NOT NULL CHECK(end_byte>=start_byte),
 PRIMARY KEY(record_id,record_version,source_id,source_revision,start_byte),
 FOREIGN KEY(record_id,record_version) REFERENCES memory_records(id,version),
 FOREIGN KEY(source_id,source_revision) REFERENCES memory_source_versions(source_id,revision));
CREATE TABLE IF NOT EXISTS memory_derivations (
 parent_id TEXT NOT NULL, parent_version INTEGER NOT NULL, child_id TEXT NOT NULL, child_version INTEGER NOT NULL,
 PRIMARY KEY(parent_id,parent_version,child_id,child_version),
 FOREIGN KEY(parent_id,parent_version) REFERENCES memory_records(id,version),
 FOREIGN KEY(child_id,child_version) REFERENCES memory_records(id,version));
CREATE TABLE IF NOT EXISTS memory_tombstones (
 id TEXT PRIMARY KEY NOT NULL, target_type TEXT NOT NULL CHECK(target_type IN ('source','record','import')),
 target_id TEXT NOT NULL, revision INTEGER, content_hash TEXT, epoch INTEGER NOT NULL CHECK(epoch>=0), reason TEXT NOT NULL,
 created_at INTEGER NOT NULL, UNIQUE(target_type,target_id,revision));
CREATE TABLE IF NOT EXISTS memory_projection_receipts (
 record_id TEXT NOT NULL, record_version INTEGER NOT NULL, index_generation INTEGER NOT NULL,
 lexical_status TEXT NOT NULL, embedding_status TEXT NOT NULL, error TEXT,
 PRIMARY KEY(record_id,record_version,index_generation), FOREIGN KEY(record_id,record_version) REFERENCES memory_records(id,version));
CREATE TABLE IF NOT EXISTS memory_disclosures (
 bundle_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, driver_instance TEXT NOT NULL, native_session TEXT,
 record_versions TEXT NOT NULL CHECK(json_valid(record_versions)), source_versions TEXT NOT NULL CHECK(json_valid(source_versions)),
 output_message_ids TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(output_message_ids)),
 policy_revision INTEGER NOT NULL, deletion_epoch INTEGER NOT NULL, token_count INTEGER NOT NULL CHECK(token_count>=0),
 state TEXT NOT NULL CHECK(state IN ('prepared','delivered','revoked')), created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memory_projection_pending ON memory_projection_receipts(lexical_status,record_id,record_version);
CREATE INDEX IF NOT EXISTS memory_disclosures_thread ON memory_disclosures(thread_id,driver_instance,native_session);
CREATE INDEX IF NOT EXISTS memory_derivations_child ON memory_derivations(child_id,child_version);
`;

const LEARNING_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_record_details (
 record_id TEXT NOT NULL, record_version INTEGER NOT NULL,
 partition TEXT NOT NULL CHECK(partition IN ('working','episodic','semantic','procedural','identity')),
 attention TEXT NOT NULL CHECK(attention IN ('current','useful','historical')),
 claim_status TEXT NOT NULL CHECK(claim_status IN ('provisional','current','disputed')),
 entities TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(entities) AND json_type(entities)='array'),
 confidence REAL CHECK(confidence IS NULL OR (confidence>=0 AND confidence<=1)),
 confidence_basis TEXT, observed_at INTEGER CHECK(observed_at IS NULL OR observed_at>=0),
 PRIMARY KEY(record_id,record_version), FOREIGN KEY(record_id,record_version) REFERENCES memory_records(id,version) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS memory_learning_config (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0),
 settings TEXT NOT NULL CHECK(json_valid(settings) AND json_type(settings)='object'));
CREATE TRIGGER IF NOT EXISTS memory_record_details_insert AFTER INSERT ON memory_records BEGIN
 INSERT INTO memory_record_details(record_id,record_version,partition,attention,claim_status,observed_at)
 VALUES(NEW.id,NEW.version,CASE NEW.kind WHEN 'source' THEN 'episodic' WHEN 'checkpoint' THEN 'working'
 WHEN 'procedure' THEN 'procedural' WHEN 'identity' THEN 'identity' ELSE 'semantic' END,
 CASE WHEN NEW.state IN ('archived','superseded','deleted') THEN 'historical' ELSE 'useful' END,
 CASE WHEN NEW.state='candidate' THEN 'provisional' ELSE 'current' END,NULL);
END;
CREATE TRIGGER IF NOT EXISTS memory_record_details_state AFTER UPDATE OF state ON memory_records BEGIN
 UPDATE memory_record_details SET
 attention=CASE WHEN NEW.state IN ('archived','superseded','deleted') THEN 'historical' ELSE 'useful' END,
 claim_status=CASE WHEN NEW.state='candidate' THEN 'provisional' WHEN OLD.state='candidate' AND NEW.state='active' THEN 'current' ELSE claim_status END,
 entities=CASE WHEN NEW.state='deleted' THEN '[]' ELSE entities END,
 confidence=CASE WHEN NEW.state='deleted' THEN NULL ELSE confidence END,
 confidence_basis=CASE WHEN NEW.state='deleted' THEN NULL ELSE confidence_basis END,
 observed_at=CASE WHEN NEW.state='deleted' THEN NULL ELSE observed_at END
 WHERE record_id=NEW.id AND record_version=NEW.version;
END;
`;
/** v3 (0.1.61 lane M): one row per (receipt, generated message it produced),
 * kept by triggers from memory_disclosures.output_message_ids, so "which
 * receipts produced this message" is an index lookup instead of a scan of
 * every receipt's JSON in the thread (replay-lineage.ts; 0.1.61 T2 R2-12:
 * ~9 ms at 2,049 receipts, ~660 ms at 100k for 30 lines). Replay reads only
 * this table since 0.1.61.1 (memreplay), so it is the authority for which
 * receipts produced a message: the triggers keep it equal to the JSON
 * column, the migration backfills it, and archive, restore and merge prove
 * the two equal before use. */
const OUTPUT_INDEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_disclosure_outputs (
 bundle_id TEXT NOT NULL, thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
 PRIMARY KEY(bundle_id,message_id));
CREATE INDEX IF NOT EXISTS memory_disclosure_outputs_message ON memory_disclosure_outputs(thread_id,message_id);
CREATE TRIGGER IF NOT EXISTS memory_disclosure_outputs_insert AFTER INSERT ON memory_disclosures BEGIN
 INSERT OR IGNORE INTO memory_disclosure_outputs(bundle_id,thread_id,message_id)
 SELECT NEW.bundle_id,NEW.thread_id,value FROM json_each(NEW.output_message_ids) WHERE type='text';
END;
CREATE TRIGGER IF NOT EXISTS memory_disclosure_outputs_update AFTER UPDATE OF output_message_ids,thread_id,bundle_id ON memory_disclosures BEGIN
 DELETE FROM memory_disclosure_outputs WHERE bundle_id=OLD.bundle_id AND (bundle_id!=NEW.bundle_id OR thread_id!=NEW.thread_id
  OR message_id NOT IN (SELECT value FROM json_each(NEW.output_message_ids) WHERE type='text'));
 INSERT OR IGNORE INTO memory_disclosure_outputs(bundle_id,thread_id,message_id)
 SELECT NEW.bundle_id,NEW.thread_id,value FROM json_each(NEW.output_message_ids) WHERE type='text';
END;
CREATE TRIGGER IF NOT EXISTS memory_disclosure_outputs_delete AFTER DELETE ON memory_disclosures BEGIN
 DELETE FROM memory_disclosure_outputs WHERE bundle_id=OLD.bundle_id;
END;
`;
/** v9 (1.0.2 cold lineage): the turns still working, as a table of their own. Start-up used to find them by reading the sources by kind
 * and outcome (a full read of the sources, or an index built in one statement that holds the writers off for as long as it runs), and
 * every settlement scanned the thread's sources. Now memory_open_turns holds exactly the sources with kind='turn' AND outcome='working',
 * kept by triggers on memory_sources (their bodies name tables without a schema prefix: SQLite refuses a qualified name inside a trigger),
 * so the set that start-up and a settlement need is read from a table as small as the turns in flight, however many the history holds.
 * Everything is created empty inside the schema transaction (constant time). The turns that were already working when the file was upgraded
 * are found by open-turns.ts in short resumable slices (memory_open_turns_build holds the cursor and the ready flag); until it is ready
 * nothing reads the table for anything but the turns it already holds. `boot` counts server starts: a row stamped with an earlier start
 * belongs to a process that is gone. A downgrade drops the tables and triggers; they are derived from rows already held. */
export const OPEN_TURNS_TABLE = "memory_open_turns";
const OPEN_TURNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_open_turns (
 source_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT, turn_id TEXT, boot INTEGER NOT NULL) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_open_turns_thread ON memory_open_turns(thread_id);
CREATE INDEX IF NOT EXISTS memory_open_turns_boot ON memory_open_turns(boot);
CREATE TABLE IF NOT EXISTS memory_open_turns_build (
 id INTEGER PRIMARY KEY CHECK(id=1), boot INTEGER NOT NULL DEFAULT 0 CHECK(boot>=0), ready INTEGER NOT NULL CHECK(ready IN (0,1)), cursor TEXT,
 done INTEGER NOT NULL DEFAULT 0 CHECK(done>=0), started_at INTEGER, finished_at INTEGER);
CREATE TRIGGER IF NOT EXISTS memory_open_turns_insert AFTER INSERT ON memory_sources WHEN NEW.kind='turn' AND NEW.outcome='working' BEGIN
 INSERT OR REPLACE INTO memory_open_turns(source_id,thread_id,turn_id,boot) VALUES(NEW.id,NEW.thread_id,NEW.turn_id,COALESCE((SELECT boot FROM memory_open_turns_build WHERE id=1),0));
END;
CREATE TRIGGER IF NOT EXISTS memory_open_turns_keep AFTER UPDATE OF id,kind,outcome,thread_id,turn_id ON memory_sources WHEN NEW.kind='turn' AND NEW.outcome='working' BEGIN
 DELETE FROM memory_open_turns WHERE source_id=OLD.id AND OLD.id IS NOT NEW.id;
 INSERT INTO memory_open_turns(source_id,thread_id,turn_id,boot) VALUES(NEW.id,NEW.thread_id,NEW.turn_id,COALESCE((SELECT boot FROM memory_open_turns_build WHERE id=1),0))
  ON CONFLICT(source_id) DO UPDATE SET thread_id=excluded.thread_id, turn_id=excluded.turn_id;
END;
CREATE TRIGGER IF NOT EXISTS memory_open_turns_close AFTER UPDATE OF id,kind,outcome ON memory_sources WHEN NOT (NEW.kind='turn' AND NEW.outcome='working') BEGIN
 DELETE FROM memory_open_turns WHERE source_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS memory_open_turns_delete AFTER DELETE ON memory_sources BEGIN
 DELETE FROM memory_open_turns WHERE source_id=OLD.id;
END;
`;
/** The carry table. Its key includes the child's thread: a turn's child_ref is its turn_lsn, which two threads' open turns at the same head
 * share, and a session's is the driver and native session, which two threads can share; with the thread outside the key the second
 * destination's carry was dropped (Astra audit P1 1) and a forget never reached it. child_thread_no 0 = the child names no thread (a record,
 * a note, a card: child_ref is its memoryRefKey); thread numbers start at 1. */
const LINEAGE_CARRY_SQL = `CREATE TABLE IF NOT EXISTS memory_lineage_carry (
 parent_thread_no INTEGER NOT NULL, to_lsn INTEGER NOT NULL, from_lsn INTEGER NOT NULL, child_kind INTEGER NOT NULL CHECK(child_kind BETWEEN 0 AND 3),
 child_ref TEXT NOT NULL, child_thread_no INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no)) WITHOUT ROWID;`;
/** v10 (1.0.2 write-time privacy, DESIGN-WRITETIME.md section 1): the line lineage, carries, flow, captures, session lineage, interned
 * scope footprints, the deny marks, the revoke job tables, the per-thread ready flags and the upgrade certificate. Every object is created
 * empty inside the schema transaction (constant time). The design's table names carry the `memory_` prefix here, as every memory object in
 * messages.db does (the validator, the archive inspector and the restore paths recognise memory objects by it). WRITETIME_TABLES maps the
 * design names to these. memory_deny_memory.version is NOT NULL (a WITHOUT ROWID key column cannot be NULL): 0 means every version. */
const WRITETIME_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_lsn (id INTEGER PRIMARY KEY CHECK(id=1), next INTEGER NOT NULL CHECK(next>=1));
CREATE TABLE IF NOT EXISTS memory_lineage_lsn_meta (
 key TEXT PRIMARY KEY NOT NULL CHECK(key IN ('policy_bump_lsn','epoch_bump_lsn','deny_generation','lineage_upgrade_lsn','root_sets_dropped')), value INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_thread_no (thread_id TEXT PRIMARY KEY NOT NULL, no INTEGER NOT NULL UNIQUE) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_line_lineage (
 thread_no INTEGER NOT NULL, lsn INTEGER NOT NULL, message_id TEXT NOT NULL, turn_lsn INTEGER, mem_lsn INTEGER, footprint INTEGER,
 PRIMARY KEY(thread_no,lsn)) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS memory_line_lineage_msg ON memory_line_lineage(thread_no,message_id);
${LINEAGE_CARRY_SQL}
CREATE TABLE IF NOT EXISTS memory_thread_flow (from_thread TEXT NOT NULL, to_thread TEXT NOT NULL, first_lsn INTEGER NOT NULL,
 PRIMARY KEY(from_thread,to_thread)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_line_capture (thread_no INTEGER NOT NULL, lsn INTEGER NOT NULL, source_id TEXT NOT NULL,
 PRIMARY KEY(thread_no,lsn,source_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_session_lineage (thread_id TEXT NOT NULL, driver_instance TEXT NOT NULL, native_session TEXT NOT NULL,
 first_lsn INTEGER NOT NULL, last_lsn INTEGER NOT NULL, PRIMARY KEY(thread_id,driver_instance,native_session)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_scope_sets (set_id INTEGER NOT NULL, scope_id TEXT NOT NULL, PRIMARY KEY(set_id,scope_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_scope_set_keys (hash TEXT PRIMARY KEY NOT NULL, set_id INTEGER NOT NULL UNIQUE) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_deny_line (thread_id TEXT NOT NULL, lsn INTEGER NOT NULL, revoke_id INTEGER NOT NULL, mark_lsn INTEGER NOT NULL,
 reason TEXT NOT NULL, PRIMARY KEY(thread_id,lsn,revoke_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_deny_line_revoke ON memory_deny_line(revoke_id);
CREATE TABLE IF NOT EXISTS memory_deny_range (thread_id TEXT NOT NULL, from_lsn INTEGER NOT NULL, until_turn_lsn INTEGER NOT NULL,
 revoke_id INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(thread_id,from_lsn,revoke_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_deny_range_revoke ON memory_deny_range(revoke_id);
CREATE TABLE IF NOT EXISTS memory_deny_session (thread_id TEXT NOT NULL, driver_instance TEXT NOT NULL, native_session TEXT NOT NULL,
 revoke_id INTEGER NOT NULL, PRIMARY KEY(thread_id,driver_instance,native_session,revoke_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_deny_session_revoke ON memory_deny_session(revoke_id);
CREATE TABLE IF NOT EXISTS memory_deny_memory (kind TEXT NOT NULL CHECK(kind IN ('record','source','lesson','claim','note','card','summary','skill','file')), id TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0), revoke_id INTEGER NOT NULL, PRIMARY KEY(kind,id,version,revoke_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_deny_memory_revoke ON memory_deny_memory(revoke_id);
CREATE TABLE IF NOT EXISTS memory_deny_pending (thread_id TEXT NOT NULL, since_lsn INTEGER NOT NULL, revoke_id INTEGER NOT NULL,
 PRIMARY KEY(thread_id,since_lsn,revoke_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_deny_pending_revoke ON memory_deny_pending(revoke_id);
CREATE TABLE IF NOT EXISTS memory_deny_pending_scope (scope_id TEXT NOT NULL, since_lsn INTEGER NOT NULL, revoke_id INTEGER NOT NULL,
 PRIMARY KEY(scope_id,since_lsn,revoke_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_deny_pending_scope_revoke ON memory_deny_pending_scope(revoke_id);
CREATE TABLE IF NOT EXISTS memory_revoke_jobs (revoke_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, root TEXT NOT NULL, root_lsn INTEGER NOT NULL,
 started_lsn INTEGER NOT NULL, phase TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '', state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_revoke_frontier (revoke_id INTEGER NOT NULL, seq INTEGER NOT NULL, node TEXT NOT NULL,
 PRIMARY KEY(revoke_id,seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_revoke_reached (revoke_id INTEGER NOT NULL, thread_id TEXT NOT NULL, from_lsn INTEGER NOT NULL,
 PRIMARY KEY(revoke_id,thread_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_lineage_thread_ready (thread_id TEXT PRIMARY KEY NOT NULL, ready INTEGER NOT NULL CHECK(ready IN (0,1))) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_lineage_cert (id INTEGER PRIMARY KEY CHECK(id=1), phase TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '',
 done INTEGER NOT NULL DEFAULT 0 CHECK(done>=0), total INTEGER NOT NULL DEFAULT 0 CHECK(total>=0), ready INTEGER NOT NULL CHECK(ready IN (0,1)));
CREATE TABLE IF NOT EXISTS memory_session_no (thread_id TEXT NOT NULL, driver_instance TEXT NOT NULL, native_session TEXT NOT NULL, no INTEGER NOT NULL UNIQUE,
 PRIMARY KEY(thread_id,driver_instance,native_session)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_revoke_audience (revoke_id INTEGER PRIMARY KEY NOT NULL);
CREATE TABLE IF NOT EXISTS memory_receipt_lines (bundle_id TEXT PRIMARY KEY NOT NULL, thread_no INTEGER NOT NULL, first_lsn INTEGER NOT NULL, session_no INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_receipt_flips (thread_no INTEGER NOT NULL, first_lsn INTEGER NOT NULL, bundle_id TEXT NOT NULL,
 PRIMARY KEY(thread_no,first_lsn,bundle_id)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS memory_receipt_flip AFTER UPDATE OF state ON memory_disclosures WHEN NEW.state='revoked' AND OLD.state IS NOT 'revoked' BEGIN
 INSERT OR IGNORE INTO memory_receipt_flips(thread_no,first_lsn,bundle_id) SELECT thread_no,first_lsn,bundle_id FROM memory_receipt_lines WHERE bundle_id=NEW.bundle_id;
END;
CREATE TABLE IF NOT EXISTS memory_record_lsn (id TEXT NOT NULL, version INTEGER NOT NULL, created_lsn INTEGER NOT NULL, PRIMARY KEY(id,version)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS memory_record_lsn_insert AFTER INSERT ON memory_records BEGIN
 INSERT OR IGNORE INTO memory_record_lsn(id,version,created_lsn) SELECT NEW.id,NEW.version,next FROM memory_lsn WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS memory_watermark_bump AFTER UPDATE OF policy_revision,deletion_epoch ON memory_meta
 WHEN NEW.policy_revision IS NOT OLD.policy_revision OR NEW.deletion_epoch IS NOT OLD.deletion_epoch BEGIN
 UPDATE memory_lsn SET next=next+1 WHERE id=1;
 UPDATE memory_lineage_lsn_meta SET value=max(value,coalesce((SELECT next FROM memory_lsn WHERE id=1),0))
  WHERE (key='policy_bump_lsn' AND NEW.policy_revision IS NOT OLD.policy_revision) OR (key='epoch_bump_lsn' AND NEW.deletion_epoch IS NOT OLD.deletion_epoch);
 UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation';
END;
CREATE TRIGGER IF NOT EXISTS memory_flow_capture AFTER INSERT ON memory_sources WHEN NEW.thread_id IS NOT NULL BEGIN
 INSERT OR IGNORE INTO memory_thread_flow(from_thread,to_thread,first_lsn) VALUES(NEW.thread_id,'scope:'||NEW.scope_id,coalesce((SELECT next FROM memory_lsn WHERE id=1),0));
END;
CREATE TRIGGER IF NOT EXISTS memory_flow_source_scope AFTER UPDATE OF scope_id ON memory_sources WHEN OLD.scope_id<>NEW.scope_id BEGIN
 INSERT OR IGNORE INTO memory_thread_flow(from_thread,to_thread,first_lsn) VALUES('scope:'||OLD.scope_id,'scope:'||NEW.scope_id,coalesce((SELECT next FROM memory_lsn WHERE id=1),0));
END;
CREATE TRIGGER IF NOT EXISTS memory_flow_brought AFTER INSERT ON memory_source_versions WHEN json_type(NEW.payload,'$.broughtFrom.sources')='array' BEGIN
 INSERT OR IGNORE INTO memory_thread_flow(from_thread,to_thread,first_lsn) SELECT 'scope:'||o.scope_id,'scope:'||n.scope_id,coalesce((SELECT next FROM memory_lsn WHERE id=1),0)
  FROM json_each(NEW.payload,'$.broughtFrom.sources') j JOIN memory_sources o ON o.id=json_extract(j.value,'$.id') JOIN memory_sources n ON n.id=NEW.source_id
  WHERE json_type(j.value,'$.id')='text' AND o.scope_id<>n.scope_id;
END;
CREATE TRIGGER IF NOT EXISTS memory_flow_evidence AFTER INSERT ON memory_evidence BEGIN
 INSERT OR IGNORE INTO memory_thread_flow(from_thread,to_thread,first_lsn) SELECT 'scope:'||s.scope_id,'scope:'||r.scope_id,coalesce((SELECT next FROM memory_lsn WHERE id=1),0)
  FROM memory_sources s, memory_records r WHERE s.id=NEW.source_id AND r.id=NEW.record_id AND r.version=NEW.record_version AND s.scope_id<>r.scope_id;
END;
CREATE TRIGGER IF NOT EXISTS memory_flow_derivation AFTER INSERT ON memory_derivations BEGIN
 INSERT OR IGNORE INTO memory_thread_flow(from_thread,to_thread,first_lsn) SELECT 'scope:'||p.scope_id,'scope:'||c.scope_id,coalesce((SELECT next FROM memory_lsn WHERE id=1),0)
  FROM memory_records p, memory_records c WHERE p.id=NEW.parent_id AND p.version=NEW.parent_version AND c.id=NEW.child_id AND c.version=NEW.child_version AND p.scope_id<>c.scope_id;
END;
CREATE TRIGGER IF NOT EXISTS memory_flow_record_scope AFTER UPDATE OF scope_id ON memory_records WHEN OLD.scope_id<>NEW.scope_id BEGIN
 INSERT OR IGNORE INTO memory_thread_flow(from_thread,to_thread,first_lsn) VALUES('scope:'||OLD.scope_id,'scope:'||NEW.scope_id,coalesce((SELECT next FROM memory_lsn WHERE id=1),0));
END;
`;
/** v12 (1.0.3, lineage S6 rules 25 and 27): the door epoch. memory_lineage_lsn_meta takes the reader_door_epoch key (seeded to memory_lsn.next:
 * every session retained from before reads withheld("door-epoch") once and resets), memory_session_lineage takes door_epoch (NULL on every
 * row an older build wrote; the fresh session.started stamp only), and memory_session_incarnation is the append-only allocator of the n
 * a native session id is started under. Both tables are made from this text on a new file and rebuilt from it on an upgrade, so the stored
 * sql of the two paths is one text. */
const DOOR_EPOCH_SESSION_V10 = " first_lsn INTEGER NOT NULL, last_lsn INTEGER NOT NULL, PRIMARY KEY(thread_id,driver_instance,native_session)) WITHOUT ROWID;";
const DOOR_EPOCH_KEYS_V10 = "'lineage_upgrade_lsn','root_sets_dropped')), value";
export const DOOR_EPOCH_INCARNATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_session_incarnation (thread_id TEXT NOT NULL, driver_instance TEXT NOT NULL, native_id TEXT NOT NULL, n INTEGER NOT NULL CHECK(n>=1),
 PRIMARY KEY(thread_id,driver_instance,native_id,n)) WITHOUT ROWID;
`;
const WRITETIME_SCHEMA_V12 = (() => {
  const text = WRITETIME_SCHEMA.replace(DOOR_EPOCH_KEYS_V10, "'lineage_upgrade_lsn','root_sets_dropped','reader_door_epoch')), value")
    .replace(DOOR_EPOCH_SESSION_V10, " first_lsn INTEGER NOT NULL, last_lsn INTEGER NOT NULL, door_epoch INTEGER, PRIMARY KEY(thread_id,driver_instance,native_session)) WITHOUT ROWID;");
  if (text === WRITETIME_SCHEMA || !text.includes("'reader_door_epoch'") || !text.includes("door_epoch INTEGER,")) throw new Error("MEMORY_SCHEMA_V12_TEXT");
  return text + DOOR_EPOCH_INCARNATION_SCHEMA;
})();
/** v10/v11 -> v12, before the memory_meta swap: memory_watermark_bump (ON memory_meta, UPDATE memory_lineage_lsn_meta) leaves first, because
 * a RENAME rewrites trigger bodies and CREATE TRIGGER IF NOT EXISTS would then skip it; the schema text makes it again on the new tables. */
const DOOR_EPOCH_UP_PRE = `DROP TRIGGER IF EXISTS memory_watermark_bump;
 ALTER TABLE memory_lineage_lsn_meta RENAME TO memory_lineage_lsn_meta_v11; ALTER TABLE memory_session_lineage RENAME TO memory_session_lineage_v11;`;
/** v10/v11 -> v12, after the schema text: the rows come over (door_epoch NULL), and the door epoch starts at the lsn counter. */
const DOOR_EPOCH_UP_COPY = `INSERT INTO memory_lineage_lsn_meta(key,value) SELECT key,value FROM memory_lineage_lsn_meta_v11;
 INSERT INTO memory_lineage_lsn_meta(key,value) SELECT 'reader_door_epoch',next FROM memory_lsn WHERE id=1;
 INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn) SELECT thread_id,driver_instance,native_session,first_lsn,last_lsn FROM memory_session_lineage_v11;
 DROP TABLE memory_lineage_lsn_meta_v11; DROP TABLE memory_session_lineage_v11;`;
/** v12 -> v11, before the older text: the allocator goes, the two tables step aside (the trigger first, as above). */
const DOOR_EPOCH_DOWN_PRE = `DROP TRIGGER IF EXISTS memory_watermark_bump; DROP TABLE memory_session_incarnation;
 ALTER TABLE memory_lineage_lsn_meta RENAME TO memory_lineage_lsn_meta_v12; ALTER TABLE memory_session_lineage RENAME TO memory_session_lineage_v12;`;
/** v12 -> v11, after the older text: every row but the door epoch key and column comes back. */
const DOOR_EPOCH_DOWN_COPY = `INSERT INTO memory_lineage_lsn_meta(key,value) SELECT key,value FROM memory_lineage_lsn_meta_v12 WHERE key<>'reader_door_epoch';
 INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn) SELECT thread_id,driver_instance,native_session,first_lsn,last_lsn FROM memory_session_lineage_v12;
 DROP TABLE memory_lineage_lsn_meta_v12; DROP TABLE memory_session_lineage_v12;`;
/** The per-session tables a memory session key (`${nativeId}#${n}` from incarnation 2 on) is written to. */
const SESSION_KEYED_TABLES = ["memory_session_lineage", "memory_session_no", "memory_session_roots", "memory_deny_session", "memory_session_checks", "memory_session_check_cites", "memory_session_state", "memory_session_check_messages"] as const;
/** The later incarnations (n >= 2) whose keys a file still holds, parsed from its per-session tables: what is left of the allocator after a
 * downgrade (12 -> 11 or lower drops memory_session_incarnation and keeps the keys). Read only on an upgrade and a downgrade, never per turn;
 * each table holds one row per session (deny_session one per session per revoke). */
export function suffixedSessionKeys(db: DatabaseSync): Array<{ threadId: string; driverInstance: string; nativeId: string; n: number }> {
  const found = new Map<string, { threadId: string; driverInstance: string; nativeId: string; n: number }>();
  for (const table of SESSION_KEYED_TABLES) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) continue;
    for (const row of db.prepare(`SELECT DISTINCT thread_id,driver_instance,native_session FROM ${table} WHERE native_session LIKE '%#%'`).all()) {
      const match = /^(.+)#([1-9][0-9]*)$/.exec(String(row.native_session));
      const n = match ? Number(match[2]) : 0;
      if (!match || !Number.isSafeInteger(n) || n < 2) continue;
      const entry = { threadId: String(row.thread_id), driverInstance: String(row.driver_instance), nativeId: match[1]!, n };
      found.set(JSON.stringify([entry.threadId, entry.driverInstance, entry.nativeId, n]), entry);
    }
  }
  return [...found.values()];
}
/** On every upgrade to v12: the allocator takes back each incarnation whose key the file holds (rule 27), so a 12 -> 11 -> 12 (or deeper)
 * round trip never hands out an n again. A key's rows stay where they are; only the allocator learns of them. */
function seedSessionIncarnations(db: DatabaseSync): void {
  const insert = db.prepare("INSERT OR IGNORE INTO memory_session_incarnation(thread_id,driver_instance,native_id,n) VALUES(?,?,?,?)");
  for (const key of suffixedSessionKeys(db)) insert.run(key.threadId, key.driverInstance, key.nativeId, key.n);
}
/** Design name (DESIGN-WRITETIME.md) -> table in messages.db. */
export const WRITETIME_TABLES = {
  memory_lsn: "memory_lsn", memory_meta_keys: "memory_lineage_lsn_meta", thread_no: "memory_thread_no", line_lineage: "memory_line_lineage", lineage_carry: "memory_lineage_carry",
  thread_flow: "memory_thread_flow", line_capture: "memory_line_capture", session_lineage: "memory_session_lineage", scope_sets: "memory_scope_sets",
  scope_set_keys: "memory_scope_set_keys", deny_line: "memory_deny_line", deny_range: "memory_deny_range", deny_session: "memory_deny_session",
  deny_memory: "memory_deny_memory", deny_pending: "memory_deny_pending", deny_pending_scope: "memory_deny_pending_scope",
  revoke_jobs: "memory_revoke_jobs", revoke_frontier: "memory_revoke_frontier", revoke_reached: "memory_revoke_reached",
  lineage_thread_ready: "memory_lineage_thread_ready", lineage_cert: "memory_lineage_cert", record_created_lsn: "memory_record_lsn",
  receipt_lines: "memory_receipt_lines", receipt_flips: "memory_receipt_flips", session_no: "memory_session_no",
  revoke_audience: "memory_revoke_audience",
} as const;
/** Triggers v10 adds on tables older versions keep (dropping the v10 tables does not drop them). The memory_flow_* triggers write the
 * memory_thread_flow edges every memory writer makes (promote, approve into a scope, consolidation, evidence, derivations, bring-in, capture),
 * whoever the writer is: thread -> scope:<S> when a line is captured into S, scope:<A> -> scope:<B> when a record or source of B rests on or is
 * brought from one of A, or moves from A to B. With them the flow closure reaches every scope a revoke can taint, so the '*' window closes at
 * the end of the flow phase (revoke-marker.ts setScopeFlowEdgesRecorded). memory_watermark_bump moves the watermark keys on EVERY policy
 * revision or deletion epoch bump, whoever makes it (policy, authority, settings, restore, forget, capture): it takes an lsn of its own, so a
 * receipt folded before the bump (lsn <= the old next) is below the new watermark and one folded after it is not; deny_generation moves too.
 * memory_receipt_flip queues every receipt any path turns 'revoked' (settings, restore, bookkeeping, the dispatch checks): readers hold its lines
 * "checking" from its first output on until the marker commits it as a receipt root (receipt-outputs.ts drainReceiptFlips). memory_record_lsn_insert stamps each new
 * memory_records version with the lsn counter at its insert (S3, DESIGN-WRITETIME 1: "deny_pending_scope with since <= created lsn"): a
 * record whose created lsn is below a pending scope's since predates everything that revoke can have tainted. A version with no row (made
 * before v10) is bounded by lineage_upgrade_lsn (deny-read.ts recordCreated, 1.0.7). */
export const WRITETIME_TRIGGERS = ["memory_record_lsn_insert", "memory_watermark_bump", "memory_receipt_flip", "memory_flow_capture", "memory_flow_source_scope", "memory_flow_brought", "memory_flow_evidence",
  "memory_flow_derivation", "memory_flow_record_scope"] as const;
/** v13 (1.0.7 memory-recall-hydration D2): the created lsn of each new memory_source_versions row, stamped at its insert with the lsn counter
 * (the shape of memory_record_lsn_insert). A pending window holds a source version "checking" only when since <= that lsn (deny-read.ts
 * sourceCreated); a version with no row was made before the migration (or before the last re-upgrade: a downgrade drops the table, the
 * re-upgrade makes it empty) and is bounded by the first stamp. Created empty (constant time, no backfill). NOT in WRITETIME_TABLES /
 * WRITETIME_TRIGGERS: those are the v10 objects the v10 -> v9 step drops; these are v13's own, dropped by the v13 -> v12 step.
 * memory_thread_flow_last (murage#18 a, REVOKE-NARROW-18-107 r2): the lsn counter at the LAST flow over each memory_thread_flow edge, stamped
 * by a BEFORE INSERT trigger (it runs for every row an INSERT OR IGNORE attempts, also one then ignored as a duplicate) from memory_lsn.next,
 * never from the writer's own lsn (some pass an old line lsn, currentLsn-1 or a backfill sentinel). Two statements that cannot conflict (no
 * UPSERT: an outer OR IGNORE would take over its conflict policy). No counter row: no stamp, so the edge stays unknown (followed). The flow
 * phase (revoke-marker.ts flowStep) skips an edge only when its stamp is strictly below the walked node's since. */
export const SOURCE_LSN_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_source_lsn (source_id TEXT NOT NULL, revision INTEGER NOT NULL, created_lsn INTEGER NOT NULL, PRIMARY KEY(source_id,revision)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS memory_source_lsn_insert AFTER INSERT ON memory_source_versions BEGIN
 INSERT OR IGNORE INTO memory_source_lsn(source_id,revision,created_lsn) SELECT NEW.source_id,NEW.revision,next FROM memory_lsn WHERE id=1;
END;
CREATE TABLE IF NOT EXISTS memory_thread_flow_last (from_thread TEXT NOT NULL, to_thread TEXT NOT NULL, last_lsn INTEGER NOT NULL, PRIMARY KEY(from_thread,to_thread)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS memory_thread_flow_last_insert BEFORE INSERT ON memory_thread_flow WHEN EXISTS (SELECT 1 FROM memory_lsn WHERE id=1) BEGIN
 UPDATE memory_thread_flow_last SET last_lsn=max(last_lsn,(SELECT next FROM memory_lsn WHERE id=1)) WHERE from_thread=NEW.from_thread AND to_thread=NEW.to_thread;
 INSERT INTO memory_thread_flow_last(from_thread,to_thread,last_lsn) SELECT NEW.from_thread,NEW.to_thread,next FROM memory_lsn WHERE id=1 AND NOT EXISTS (SELECT 1 FROM memory_thread_flow_last WHERE from_thread=NEW.from_thread AND to_thread=NEW.to_thread);
END;
`;
/** v13 -> v12: each trigger, then its table. */
const SOURCE_LSN_DROP = "DROP TRIGGER IF EXISTS memory_source_lsn_insert; DROP TABLE IF EXISTS memory_source_lsn; DROP TRIGGER IF EXISTS memory_thread_flow_last_insert; DROP TABLE IF EXISTS memory_thread_flow_last;";
/** The keys of memory_lineage_lsn_meta (the design's memory_meta keys). */
export const LINEAGE_META_KEYS = ["policy_bump_lsn", "epoch_bump_lsn", "deny_generation", "lineage_upgrade_lsn", "root_sets_dropped"] as const;
/** v12 adds the door epoch key (rule 25); v10 and v11 files hold the five above. */
export const LINEAGE_META_KEYS_V12 = [...LINEAGE_META_KEYS, "reader_door_epoch"] as const;
/** The rows v10 starts with: the lsn counter, the four meta keys (lineage_upgrade_lsn = the first lsn written by 1.0.2) and the certificate,
 * ready on a new file (nothing to backfill) and not ready on an upgraded one (lineage-backfill.ts fills it). */
function seedWritetime(db: DatabaseSync, fresh: boolean) {
  db.exec("INSERT OR IGNORE INTO memory_lsn(id,next) VALUES(1,1)");
  const meta = db.prepare("INSERT OR IGNORE INTO memory_lineage_lsn_meta(key,value) VALUES(?,?)");
  for (const key of LINEAGE_META_KEYS) meta.run(key, key === "lineage_upgrade_lsn" ? 1 : 0);
  // v12: the door epoch starts at the lsn counter (rule 25)
  db.exec("INSERT OR IGNORE INTO memory_lineage_lsn_meta(key,value) SELECT 'reader_door_epoch',next FROM memory_lsn WHERE id=1");
  db.prepare("INSERT OR IGNORE INTO memory_lineage_cert(id,phase,cursor,done,total,ready) VALUES(1,?,'',0,0,?)").run(fresh ? "done" : "u1", fresh ? 1 : 0);
}
const OPEN_TURNS_DROP = `DROP TRIGGER memory_open_turns_insert; DROP TRIGGER memory_open_turns_keep; DROP TRIGGER memory_open_turns_close; DROP TRIGGER memory_open_turns_delete;
 DROP TABLE memory_open_turns; DROP TABLE memory_open_turns_build;`;
/** Whether the open-turns table holds every working turn (the backfill of open-turns.ts finished). False below v9. */
export function openTurnsReady(db: DatabaseSync): boolean {
  try { return Number(db.prepare("SELECT ready FROM memory_open_turns_build WHERE id=1").get()?.ready ?? 0) === 1; }
  catch { return false; }
}
const OUTPUT_INDEX_BACKFILL = `DELETE FROM memory_disclosure_outputs;
 INSERT OR IGNORE INTO memory_disclosure_outputs(bundle_id,thread_id,message_id)
 SELECT d.bundle_id,d.thread_id,j.value FROM memory_disclosures d, json_each(d.output_message_ids) j WHERE j.type='text';`;
const quoteKinds = (kinds: readonly string[]) => kinds.map(kind => `'${kind}'`).join(",");
/** Event ledger text; the kind list is the only part that differs between versions. */
const ledgerSchema = (kinds: readonly string[]) => `
CREATE TABLE IF NOT EXISTS memory_learning_events (
 id TEXT PRIMARY KEY NOT NULL, run_id TEXT, bot_id TEXT, scope_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN (${quoteKinds(kinds)})),
 record_id TEXT, record_version INTEGER, prior_id TEXT, prior_version INTEGER,
 source_id TEXT, source_revision INTEGER,
 procedure_review_id TEXT, receipt_id TEXT, count INTEGER CHECK(count IS NULL OR count>=0),
 detail TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail) AND json_type(detail)='object'),
 created_at INTEGER NOT NULL CHECK(created_at>=0), undone_at INTEGER, kept_at INTEGER, digest_day TEXT);
CREATE INDEX IF NOT EXISTS memory_learning_events_created ON memory_learning_events(created_at);
CREATE INDEX IF NOT EXISTS memory_learning_events_record ON memory_learning_events(record_id,record_version);
CREATE INDEX IF NOT EXISTS memory_learning_events_source ON memory_learning_events(source_id);
`;
/** Frozen v4 text, byte for byte: a development file already at v4 is recognised by it. */
const LEDGER_SCHEMA_V4 = `
CREATE TABLE IF NOT EXISTS memory_learning_events (
 id TEXT PRIMARY KEY NOT NULL, run_id TEXT, bot_id TEXT, scope_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('activated','superseded','merged','retired-stale','retired-time','archived-contradicted',
 'procedure-proposed','procedure-published','pruned-batch','connection-defaulted','settings-migrated','owner-undo','owner-keep')),
 record_id TEXT, record_version INTEGER, prior_id TEXT, prior_version INTEGER,
 source_id TEXT, source_revision INTEGER,
 procedure_review_id TEXT, receipt_id TEXT, count INTEGER CHECK(count IS NULL OR count>=0),
 detail TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail) AND json_type(detail)='object'),
 created_at INTEGER NOT NULL CHECK(created_at>=0), undone_at INTEGER, kept_at INTEGER, digest_day TEXT);
CREATE INDEX IF NOT EXISTS memory_learning_events_created ON memory_learning_events(created_at);
CREATE INDEX IF NOT EXISTS memory_learning_events_record ON memory_learning_events(record_id,record_version);
CREATE INDEX IF NOT EXISTS memory_learning_events_source ON memory_learning_events(source_id);
`;
const LEDGER_SCHEMA = ledgerSchema(LEARNING_EVENT_KINDS_V5);
const LEDGER_INDEXES = ["memory_learning_events_created", "memory_learning_events_record", "memory_learning_events_source"];
/** v5 (0.1.63, bot learning): what the owner marked, said and taught, in the
 * same messages.db so one backup, restore, forget and downgrade covers it.
 * No foreign keys: bots live in bots.json, and lessons point at the event
 * ledger by id so the existing undo path serves them. */
const BOT_LEARNING_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_outcomes (
 id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL, thread_id TEXT, episode_id TEXT,
 kind TEXT NOT NULL CHECK(kind IN ('won','lost','good','bad','open','metric')),
 label TEXT, reason TEXT, value_num REAL, currency TEXT, metric_key TEXT, metric_window TEXT,
 proposed_by TEXT NOT NULL CHECK(proposed_by IN ('owner','bot','app')),
 confirmed_by TEXT CHECK(confirmed_by IS NULL OR confirmed_by='owner'),
 source_event_key TEXT UNIQUE, guide_revision INTEGER, superseded_by TEXT, expires_at INTEGER,
 created_at INTEGER NOT NULL CHECK(created_at>=0), revoked_at INTEGER);
CREATE INDEX IF NOT EXISTS memory_outcomes_bot_created ON memory_outcomes(bot_id,created_at);
CREATE TABLE IF NOT EXISTS memory_feedback (
 id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL, thread_id TEXT, message_id TEXT, target_message_id TEXT,
 target_turn_id TEXT, target_action TEXT,
 polarity TEXT NOT NULL CHECK(polarity IN ('+','-')), strength INTEGER NOT NULL CHECK(strength IN (1,2,3)),
 correction TEXT, confidence REAL,
 state TEXT NOT NULL CHECK(state IN ('detected','lesson','ignored','unsure','expired')),
 scope TEXT NOT NULL CHECK(scope IN ('chat','bot')),
 acknowledged_at INTEGER, created_at INTEGER NOT NULL CHECK(created_at>=0),
 source_on_path_rev TEXT);
CREATE INDEX IF NOT EXISTS memory_feedback_bot_created ON memory_feedback(bot_id,created_at);
CREATE TABLE IF NOT EXISTS memory_lessons (
 id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>=1), parent_id TEXT, bot_id TEXT NOT NULL,
 scope TEXT NOT NULL CHECK(scope IN ('thread','owner','bot','bots','team')),
 recipients TEXT CHECK(recipients IS NULL OR json_valid(recipients)),
 kind TEXT NOT NULL CHECK(kind IN ('style','note')),
 text TEXT NOT NULL CHECK(length(text)<=280),
 origin TEXT NOT NULL CHECK(origin IN ('feedback','edit','mark','typed','suggested')),
 state TEXT NOT NULL CHECK(state IN ('active','suggested','undone','retired','unsupported','stale')),
 evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence)),
 prospect_derived INTEGER NOT NULL DEFAULT 0 CHECK(prospect_derived IN (0,1)), learning_event_id TEXT,
 created_at INTEGER NOT NULL CHECK(created_at>=0), decided_at INTEGER,
 spec TEXT CHECK(spec IS NULL OR json_valid(spec)),
 where_ TEXT CHECK(where_ IS NULL OR where_ IN ('everywhere','with-me','with-others')),
 thread_id TEXT, source_message_id TEXT, target_message_id TEXT,
 CHECK((kind='style')=(spec IS NOT NULL)),
 PRIMARY KEY(id,version));
CREATE INDEX IF NOT EXISTS memory_lessons_bot_state ON memory_lessons(bot_id,state);
CREATE TABLE IF NOT EXISTS memory_episodes (
 id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL, thread_id TEXT, start_message_id TEXT, end_message_id TEXT,
 kind TEXT, leakage_group TEXT, person_id TEXT, week TEXT,
 classification TEXT NOT NULL CHECK(classification IN ('owner','prospect')),
 eligible INTEGER NOT NULL DEFAULT 0 CHECK(eligible IN (0,1)), excluded_at INTEGER,
 source_revisions TEXT CHECK(source_revisions IS NULL OR json_valid(source_revisions)));
CREATE INDEX IF NOT EXISTS memory_episodes_bot_group_week ON memory_episodes(bot_id,leakage_group,week);
CREATE TABLE IF NOT EXISTS memory_learning_runs (
 id TEXT PRIMARY KEY NOT NULL, bot_id TEXT NOT NULL, target TEXT CHECK(target IS NULL OR json_valid(target)),
 state TEXT NOT NULL, corpus_digest TEXT, holdout_digest TEXT,
 holdout_groups TEXT CHECK(holdout_groups IS NULL OR json_valid(holdout_groups)),
 definition_revision INTEGER, rubric_version TEXT, connection TEXT,
 usage TEXT CHECK(usage IS NULL OR json_valid(usage)), receipt_id TEXT, reason TEXT,
 created_at INTEGER NOT NULL CHECK(created_at>=0), finished_at INTEGER);
CREATE TABLE IF NOT EXISTS memory_backfill_cursors (
 bot_id TEXT NOT NULL, thread_id TEXT NOT NULL, cursor_message_id TEXT, snapshot_message_id TEXT,
 pages INTEGER NOT NULL DEFAULT 0 CHECK(pages>=0), last_examined_at INTEGER,
 PRIMARY KEY(bot_id,thread_id));
`;
const BOT_LEARNING_TABLES = ["memory_outcomes", "memory_feedback", "memory_lessons", "memory_episodes", "memory_learning_runs", "memory_backfill_cursors"];
/** v6 (1.0, memory-revocation round 3): output lineage in every memory mode.
 * A reply made without a receipt (memory off, capture, paused) still rests on
 * the replies its context carried. Its ROOTS are the replies made under a
 * receipt that its context carried, copied flat (depth 1), held as a
 * DEDUPLICATED ROOT SET: memory_root_sets and memory_root_set_members store
 * each distinct set once, content-addressed by the digest of its sorted
 * members (rootSetId), and memory_output_roots points each reply at one set
 * id; an empty set id is the unprovable marker. A set's member rows are
 * written before its memory_root_sets row, so a set row always means a
 * complete set. memory_session_roots points each retained engine session at
 * the set it was shown (every v6 session has a row, an empty set included:
 * a session with receipts and no row predates lineage). memory_lineage_meta
 * keeps when lineage began (dispatch.ts retainedSessionInvalid). */
const LINEAGE_SCHEMA_V6 = `
CREATE TABLE IF NOT EXISTS memory_root_sets (
 set_id TEXT PRIMARY KEY NOT NULL, size INTEGER NOT NULL CHECK(size>=0));
CREATE TABLE IF NOT EXISTS memory_root_set_members (
 set_id TEXT NOT NULL, root_thread_id TEXT NOT NULL, root_message_id TEXT NOT NULL,
 PRIMARY KEY(set_id,root_thread_id,root_message_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_root_set_members_root ON memory_root_set_members(root_thread_id,root_message_id);
CREATE TABLE IF NOT EXISTS memory_output_roots (
 thread_id TEXT NOT NULL, message_id TEXT NOT NULL, set_id TEXT NOT NULL,
 PRIMARY KEY(thread_id,message_id));
CREATE INDEX IF NOT EXISTS memory_output_roots_set ON memory_output_roots(set_id);
CREATE TABLE IF NOT EXISTS memory_session_roots (
 thread_id TEXT NOT NULL, driver_instance TEXT NOT NULL, native_session TEXT NOT NULL, set_id TEXT NOT NULL,
 PRIMARY KEY(thread_id,driver_instance,native_session));
CREATE TABLE IF NOT EXISTS memory_lineage_meta (
 id INTEGER PRIMARY KEY CHECK(id=1), since INTEGER NOT NULL CHECK(since>=0));
`;
/** v7 (1.0.2): root sets grow linearly. In a long thread every reply's set is
 * the previous reply's set plus the newest receipt output, and v6 stored each
 * one in full (O(n^2) member rows per thread: 10.9 million rows, 3.5 GB, on a
 * real install). A v7 set may name a PARENT set that is a proper subset of
 * it; its member rows then hold only what it adds to the parent, and its
 * members are the union along the chain (rootSetMembers). A set with no
 * parent row holds every member, exactly as in v6, so every v6 set is a valid
 * v7 set and the upgrade itself writes nothing but two empty tables: the
 * conversion of the old full sets runs afterwards in bounded steps
 * (root-set-compaction.ts), recorded in memory_root_set_compaction. A chain is
 * proven on every read: each link strictly smaller than its child, the root
 * of the chain present, and each set's own rows exactly its size minus its
 * parent's; anything else is unprovable and fails closed. */
const MEMBER_ROOT_INDEX = "CREATE INDEX IF NOT EXISTS memory_root_set_members_root ON memory_root_set_members(root_thread_id,root_message_id);\n";
// v7 drops the member index (it only served v6's which-set-holds-this-root
// lookup; v7 judges sets along their chains) and adds the chain tables.
const LINEAGE_SCHEMA = LINEAGE_SCHEMA_V6.replace(MEMBER_ROOT_INDEX, "") + `
CREATE TABLE IF NOT EXISTS memory_root_set_parents (
 set_id TEXT PRIMARY KEY NOT NULL, parent_id TEXT NOT NULL CHECK(parent_id<>set_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_root_set_parents_parent ON memory_root_set_parents(parent_id);
CREATE INDEX IF NOT EXISTS memory_session_roots_set ON memory_session_roots(set_id);
CREATE TABLE IF NOT EXISTS memory_root_set_compaction (
 id INTEGER PRIMARY KEY CHECK(id=1), total INTEGER NOT NULL CHECK(total>=0), done INTEGER NOT NULL CHECK(done>=0),
 cursor TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, finished_at INTEGER, reclaimed_at INTEGER);
`;
const LINEAGE_TABLES_V6 = ["memory_output_roots", "memory_session_roots", "memory_root_set_members", "memory_root_sets", "memory_lineage_meta"];
const LINEAGE_TABLES_V7 = ["memory_root_set_parents", "memory_root_set_compaction"];
/** The (bundle, kind, id, version) rows a receipt cites, extracted from its JSON columns with exactly the
 * expressions revocation used to scan them with (json_extract of '$.id', and '$.version' or '$.revision').
 * `row` is a table alias or NEW; `live` limits it to receipts not yet revoked. */
const disclosureRefs = (row: string, live: string) =>
  `SELECT ${row}.bundle_id,'record',json_extract(j.value,'$.id'),json_extract(j.value,'$.version') FROM json_each(${row}.record_versions) j WHERE ${live} AND json_extract(j.value,'$.id') IS NOT NULL
 UNION ALL SELECT ${row}.bundle_id,'source',json_extract(j.value,'$.id'),json_extract(j.value,'$.revision') FROM json_each(${row}.source_versions) j WHERE ${live} AND json_extract(j.value,'$.id') IS NOT NULL`;
/** v8 (1.0.2 lane D): which live receipts cite which record or source, so a revocation
 * touches only the receipts that cite what changed instead of parsing the JSON of every
 * receipt ever written (scale finding F6). Kept by triggers from memory_disclosures in the
 * writer's own statement, so it can never lag a receipt: a receipt that is not revoked has
 * exactly the rows its JSON names, and a revoked one has none (revocation is final, and
 * keeping them would only make every later lookup walk dead receipts). ref_id and
 * ref_version have no declared type, so they hold the extracted value unconverted (a JSON
 * number stays a number, a string a string). A column with no declared type has BLOB
 * affinity, which json_extract's result does not have, so the revocation statements never
 * compare the bare columns: they compare `+x.ref_id` and `+x.ref_version` (no affinity,
 * exactly like the json_extract they replace) and reach the candidate rows through the
 * expression index on CAST(ref_id AS TEXT), which is what every id comparison against a
 * TEXT id column reduces to (revocation.ts). Ids only, never memory content.
 *
 * An upgrade does not fill it inside the schema transaction: memory_revocation_index_build
 * records how far a resumable, sliced backfill has come (revocation-index.ts, at start-up,
 * under the upgrade note), and until its `ready` flag is set every revocation reads the
 * receipts' JSON as 1.0.1 did, so correctness never rests on a half-built table. Archive,
 * restore, merge and downgrade prove a ready index equal to the JSON (validateMemorySchema,
 * slice by slice); a downgrade drops both tables and the next newer start rebuilds them. */
/** The lookup index. It exists from the moment the table does (empty, so created at once) and every
 * write keeps it: the triggers for new receipts, the backfill's short slices for the older ones
 * (revocation-index.ts). Until the ready flag is set nothing reads it. */
export const REVOCATION_REF_INDEX = "memory_disclosure_refs_ref";
/** 1.0.2 revoke-bounded: which evidence rests on a source, so a forget reaches the records resting on what it ended by a seek
 * instead of a scan of every evidence row. Not part of any schema version's text: it is made after listen, in one background
 * step (memory-revocation.ts ensureEvidenceSourceIndex), and validation accepts a v8 file with or without it (LATE_INDEXES).
 * Until it exists the forget leaves that part to its durable job, which reads the evidence in short rowid slices. A downgrade
 * drops it. Integrator: lane upgui owns v8 and lincold2 v9; keep this entry in LATE_INDEXES for every version from 8 on. */
export const EVIDENCE_SOURCE_INDEX = "memory_evidence_source";
export const EVIDENCE_SOURCE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${EVIDENCE_SOURCE_INDEX} ON memory_evidence(source_id)`;
/** Indexes a file from schema 8 on may hold or not, each with the exact text SQLite stores for it. (Superseded by
 * REVOKE_LATE_OBJECTS: never created any more, still accepted and dropped, for a development file that has it.) */
/** Direct settlement requires these access paths. The existing optional-index worker builds
 * them; absent indexes refuse classification, so opening a file never adds a foreground scan. */
export const SETTLE_SEEDING_FOLD = registerOptionalIndex({ name: "memory_revoke_jobs_seeding_fold", table: "memory_revoke_jobs", minSchemaVersion: 10,
  sql: `CREATE INDEX IF NOT EXISTS memory_revoke_jobs_seeding_fold ON memory_revoke_jobs(revoke_id) WHERE ${SETTLE_SEEDING_FOLD_PREDICATE}` });
export const SETTLE_ACTIVE_FLOW = registerOptionalIndex({ name: "memory_revoke_jobs_active_flow", table: "memory_revoke_jobs", minSchemaVersion: 10,
  sql: "CREATE INDEX IF NOT EXISTS memory_revoke_jobs_active_flow ON memory_revoke_jobs(revoke_id) WHERE state='active' AND phase='flow'" });
/** Bounded raw candidates; eligibility and audience probes happen only after this cap. */
export const REVOKE_MARK_CAP = registerOptionalIndex({ name: "memory_revoke_jobs_mark_cap", table: "memory_revoke_jobs", minSchemaVersion: 10,
  sql: "CREATE INDEX IF NOT EXISTS memory_revoke_jobs_mark_cap ON memory_revoke_jobs(started_lsn DESC, revoke_id) WHERE state='active' AND phase='mark'" });
/** 1.0.2 rc3f: the live-receipts partial index (revokeAllDisclosures and the sliced receipt passes use it when present, and read the same
 * rows by the state index or the key range without it). Building it reads every receipt, so it is NOT made at open: ensureDisclosuresLiveIndex
 * builds it through the idle-gated worker (buildOptionalIndexesWhenIdle). Validation accepts a file with or without it, with this exact text. */
export const DISCLOSURES_LIVE_INDEX = "memory_disclosures_live";
export const DISCLOSURES_LIVE = registerOptionalIndex({ name: DISCLOSURES_LIVE_INDEX, table: "memory_disclosures", minSchemaVersion: 9,
  sql: `CREATE INDEX IF NOT EXISTS ${DISCLOSURES_LIVE_INDEX} ON memory_disclosures(bundle_id) WHERE state!='revoked'` });
/** The pin reader refuses dispatch without this index. Build it before listen even when ordinary background work is closed. */
export const OWNER_PIN_INDEX = "memory_records_pinned";
export const OWNER_PIN = registerRequiredIndex({ name: OWNER_PIN_INDEX, table: "memory_records", minSchemaVersion: 9, preListen: true,
  sql: `CREATE INDEX IF NOT EXISTS ${OWNER_PIN_INDEX} ON memory_records(scope_id) WHERE owner_pinned=1 AND state='active'` });
/** 1.0.2 rc4 identity: the two partial indexes the identity set is read through (provenance-stamp.ts), so that a read of every identity record
 * costs the identity records, not the store (187k records on the owner's data), and an in-place promotion by another connection is seen on the
 * next check without a pass over the records. Registered optional indexes: built off the main thread by the idle-gated sweep, accepted by validation
 * only with their exact text, dropped by the downgrade; until they exist the read makes one plain pass over each table. */
export const IDENTITY_CANON_INDEX = "memory_records_canon";
export const IDENTITY_CANON = registerOptionalIndex({ name: IDENTITY_CANON_INDEX, table: "memory_records", minSchemaVersion: 9, eager: true,
  sql: `CREATE INDEX IF NOT EXISTS ${IDENTITY_CANON_INDEX} ON memory_records(id,version) WHERE kind='character-canon'` });
export const IDENTITY_PARTITION_INDEX = "memory_details_identity";
export const IDENTITY_PARTITION = registerOptionalIndex({ name: IDENTITY_PARTITION_INDEX, table: "memory_record_details", minSchemaVersion: 9, eager: true,
  sql: `CREATE INDEX IF NOT EXISTS ${IDENTITY_PARTITION_INDEX} ON memory_record_details(record_id,record_version) WHERE partition='identity'` });
/** Inbox review reads visit only waiting records. Built by the existing worker, outside request handling. */
export const WAITING_REVIEW_INDEX = "memory_records_waiting_review";
export const WAITING_REVIEW = registerOptionalIndex({ name: WAITING_REVIEW_INDEX, table: "memory_records", minSchemaVersion: 9, eager: true,
  sql: `CREATE INDEX IF NOT EXISTS ${WAITING_REVIEW_INDEX} ON memory_records(scope_id,created_at,id) WHERE state='candidate' AND kind NOT IN ${PIP_ALL_KINDS_SQL}` });
/** 1.0.4 U29: the bindings of a scope, read by scope (a bot deletion revokes every binding of the bot's scopes, captureBotDeletion). Without it
 * that statement read every binding of the install. A registered optional index: accepted by validation only with its exact text, dropped by
 * the downgrade; until it exists the statement makes the one plain pass it always did.
 * 1.0.19 R12 T4: it is also the child-key index of memory_scope_bindings.scope_id -> memory_scopes(id). An insert into memory_scopes (whose
 * recall triggers make it a multi-row write) plans a check of every child table, a SCAN of the bindings without it. So it is made before
 * listen on every launch where it is missing (preListen, the owner-pin pattern) and with the empty tables of a new file (FK_CHILD_INDEXES). */
export const BINDINGS_SCOPE_INDEX = "memory_bindings_scope";
export const BINDINGS_SCOPE = registerOptionalIndex({ name: BINDINGS_SCOPE_INDEX, table: "memory_scope_bindings", minSchemaVersion: 9, preListen: true, requiredBeforeListen: true, logTag: "fk-child-index",
  sql: `CREATE INDEX IF NOT EXISTS ${BINDINGS_SCOPE_INDEX} ON memory_scope_bindings(scope_id)` });
/** 1.0.19 R12 T4: the child-key index of memory_sources.scope_id -> memory_scopes(id), for the same check (a SCAN of every source without it,
 * deny.ts noteThreadDeletion). Registered like the bindings index above: preListen on a file that lacks it, made with a new file's empty
 * tables, accepted by validation only with this exact text, dropped by every downgrade (no earlier release registers it). */
export const SOURCES_SCOPE_INDEX = "memory_sources_scope";
export const SOURCES_SCOPE = registerOptionalIndex({ name: SOURCES_SCOPE_INDEX, table: "memory_sources", minSchemaVersion: 9, preListen: true, requiredBeforeListen: true, logTag: "fk-child-index",
  sql: `CREATE INDEX IF NOT EXISTS ${SOURCES_SCOPE_INDEX} ON memory_sources(scope_id)` });
/** The child-key indexes of every table that references memory_scopes(id) (memory_records is served by memory_records_scope).
 * A failed build logs `[fk-child-index] index build ms=<n> ok=0` and stops startup: bot deletion has no bounded fallback without them.
 * The next launch retries the build; validation still accepts a file before the indexes have been built. */
export const FK_CHILD_INDEXES: readonly OptionalIndex[] = [BINDINGS_SCOPE, SOURCES_SCOPE];
/** 1.0.18 TURNCACHE-FAILOPEN r4: the owner's forgets of message lines, the only tombstones a thread's forget list reads (replay-lineage.ts
 * threadForgets). A partial index, so it holds the forgets only and a thread's list is one bounded range seek whatever else the thread's
 * tombstones hold. A registered optional index (built by the idle-gated sweep, eager: it is small; accepted by validation with this exact text,
 * dropped by the downgrade); until it exists the list is read by a bounded scan of the thread's tombstones that answers "many" past its bound. */
export const TOMBSTONE_FORGETS_INDEX = "memory_tombstones_forgets";
export const TOMBSTONE_FORGETS = registerOptionalIndex({ name: TOMBSTONE_FORGETS_INDEX, table: "memory_tombstones", minSchemaVersion: 9, eager: true,
  sql: `CREATE INDEX IF NOT EXISTS ${TOMBSTONE_FORGETS_INDEX} ON memory_tombstones(target_id,created_at) WHERE target_type='source' AND reason IN ('owner-forget','forgotten-supporting-source')` });
/** 1.0.18 PIP-PERF (Astra Medium, MurageMain ruling 11-07): the floor of the source stamps, min(created_lsn) of memory_source_lsn (deny-read.ts
 * SOURCE_FLOOR_SQL), read for a source version with no stamp under a pending window. The table's key is (source_id,revision), so without
 * this index that read visited every stamp, a cost that grows with history on a cold handle or after any schema change; with it the read is
 * one seek at the low end of the index (SQLite's min() optimisation), the same at 1k and 1M stamps. A registered optional index made before
 * listen on every launch where it is missing (preListen: one pass over the stamps, once per install, the owner-pin pattern), accepted by
 * validation only with this exact text, dropped by the downgrade (and with its table by v13 -> v12). Until it exists the read takes the one
 * pass it always did, kept per handle. */
export const SOURCE_LSN_FLOOR_INDEX = "memory_source_lsn_created";
export const SOURCE_LSN_FLOOR = registerOptionalIndex({ name: SOURCE_LSN_FLOOR_INDEX, table: "memory_source_lsn", minSchemaVersion: 13, preListen: true,
  sql: `CREATE INDEX IF NOT EXISTS ${SOURCE_LSN_FLOOR_INDEX} ON memory_source_lsn(created_lsn)` });
// SQLite checks child keys even when inserting a parent source version. Without
// this index the owner's insert scans all evidence. Build once before listen,
// keep a bounded fallback on failure, retry while idle and on start, and drop on downgrade.
export const EVIDENCE_VERSION = registerRequiredIndex({ name: "memory_evidence_source_version", table: "memory_evidence", minSchemaVersion: 9, preListen: true,
  sql: "CREATE INDEX IF NOT EXISTS memory_evidence_source_version ON memory_evidence(source_id,source_revision)" });
export const REVOKE_JOB_STATE = registerOptionalIndex({ name: "memory_revoke_jobs_state_kind_phase", table: "memory_revoke_jobs", minSchemaVersion: 13, preListen: true,
  sql: "CREATE INDEX IF NOT EXISTS memory_revoke_jobs_state_kind_phase ON memory_revoke_jobs(state,kind,phase,revoke_id)" });
/** 1.0.16 memory screen B1 (MEMORY-UI-BUILD-SPEC r3 1.2): a bot's memories of one kind, newest first, as an equality prefix of the key table,
 * so a group page of a sparse kind reads at most one page of keys per scope and kind. A registered optional index: never made at open, built
 * off the main thread by the idle-gated sweep, accepted by validation only with its exact text, dropped by the downgrade like every index not
 * in OPTIONAL_INDEXES_KEPT_FOR_102 (and with the key table itself). Until it exists the owner list walks the scope prefix with kind as a residual. */
export const OWNER_SCOPE_KIND_INDEX = "memory_record_keys_scope_kind";
export const OWNER_SCOPE_KIND = registerOptionalIndex({ name: OWNER_SCOPE_KIND_INDEX, table: "memory_record_keys", minSchemaVersion: 13,
  sql: `CREATE INDEX IF NOT EXISTS ${OWNER_SCOPE_KIND_INDEX} ON memory_record_keys(scope_id,kind,state,age_key)` });
/** MAIN-RULING memint-4: the helper's eligible walk (oneindex.ts eligibleScopePage) reads the reader's own live rows in (id, version) order, one
 * seek per scope, so a full search never steps other readers' rows and its cost no longer grows with the store. MAIN-RULING memint-6 (2): made on
 * the opening connection before listen on EVERY launch where it is missing (preListen: an upgrade launch, an ordinary start of a v14 file and a
 * fresh install alike; 4.1 s cold / 0.35 s warm and 22 MiB on the owner's 210,710-record copy), one CREATE INDEX statement, so a start killed
 * during it keeps nothing and the next start builds it again; after two such deaths (the 1.0.20 T1 markers) it is left to the eager idle-gated
 * sweep after listen. Accepted by validation only with its exact text, dropped by the downgrade. Until it exists the walk steps raw rows under
 * the 8,192-row budget as before. */
export const ELIGIBLE_SCOPE_KEY_INDEX = "memory_records_scope_key";
export const ELIGIBLE_SCOPE_KEY = registerOptionalIndex({ name: ELIGIBLE_SCOPE_KEY_INDEX, table: "memory_records", minSchemaVersion: 9, eager: true, preListen: true,
  sql: `CREATE INDEX IF NOT EXISTS ${ELIGIBLE_SCOPE_KEY_INDEX} ON memory_records(scope_id,id,version) WHERE state<>'deleted'` });
/** Inheritance seeks pre-revoke generated turns and owner lines separately. Build
 * before listen; a failed build leaves the bounded conservative reader active. */
export const LINEAGE_TURN = registerRequiredIndex({ name: "memory_line_lineage_turn", table: "memory_line_lineage", minSchemaVersion: 10, preListen: true,
  sql: "CREATE INDEX IF NOT EXISTS memory_line_lineage_turn ON memory_line_lineage(thread_no,turn_lsn,lsn)" });
/** MAIN ruling CJ-4: a resumed session asks whether any receipt line names it (session-proof.ts); keyed by session it is one seek, not a
 * scan of every receipt line. Built before listen like the lineage index, with the same bounded fallback and downgrade. */
export const RECEIPT_LINE_SESSION = registerRequiredIndex({ name: "memory_receipt_lines_session", table: "memory_receipt_lines", minSchemaVersion: 13, preListen: true,
  sql: "CREATE INDEX IF NOT EXISTS memory_receipt_lines_session ON memory_receipt_lines(session_no)" });
const LATE_INDEXES = new Map([
  [EVIDENCE_SOURCE_INDEX, { tbl: "memory_evidence", sql: EVIDENCE_SOURCE_INDEX_SQL.replace(" IF NOT EXISTS", "") }],
  ...[...REQUIRED_INDEXES, ...OPTIONAL_INDEXES].map(index => [index.name, { tbl: index.table, sql: optionalIndexText(index) }] as const),
]);
/** Starts the live-receipts index on a worker thread (the idle-gated sweep; tests call it directly). Readers check optionalIndexReady(db, DISCLOSURES_LIVE_INDEX). */
export function ensureDisclosuresLiveIndex(db: DatabaseSync, options: { inline?: boolean } = {}): Promise<boolean> {
  return buildOptionalIndexOffThread(db, DISCLOSURES_LIVE, options);
}
/** Builds the owner-pin index on a worker thread (tests; production builds it through the idle-gated sweep). */
export function ensureOwnerPinIndex(db: DatabaseSync, options: { inline?: boolean } = {}): Promise<boolean> {
  return buildOptionalIndexOffThread(db, OWNER_PIN, options).then(ok => { pinIndexSeen = null; return ok; });
}
let pinIndexSeen: { db: DatabaseSync; at: number } | null = null;
/** Whether the owner-pin index exists (true is remembered for the connection; false is asked again at most every 5 s). */
export function ownerPinIndexPresent(db: DatabaseSync): boolean {
  if (pinIndexSeen?.db === db) { if (pinIndexSeen.at === Infinity) return true; if (performance.now() - pinIndexSeen.at < 5000) return false; }
  const present = optionalIndexReady(db, OWNER_PIN_INDEX);
  pinIndexSeen = { db, at: present ? Infinity : performance.now() };
  return present;
}
/** 1.0.2 revoke-bounded r3: ONE list of the objects forgetting relies on, created empty at every open from v8 on (O(1), no data
 * read), accepted by validation with their exact text (from v8 on, for a development file), dropped by the downgrade out of v9
 * (again, IF EXISTS, out of v8), and carried by restore and merge (memory_deny rows). Integrated with lincold2's v9: made from v9
 * on, kept beside the versioned text rather than in it, so a v9 file an RC build made without them still validates and gets them
 * at its next open, and a downgrade to v8 leaves exactly the v8 text the 1.0.1 inspector reads.
 *  - memory_deny: one row per deleted conversation (thread) or deleted bot scope (scope); every reader denies a source in one.
 *  - memory_revocation_targets: the ids a durable revocation job works through, paged by key (never re-serialised in the job row).
 *  - memory_evidence_by_source: which records rest on a source, kept by triggers on memory_evidence and filled for older rows by a
 *    sliced backfill (memory_late_build 'evidence'); replaces a CREATE INDEX on the main connection.
 *  - memory_source_origins: which bring-in copies were brought from a source, kept by a trigger on memory_source_versions and
 *    backfilled the same way (memory_late_build 'origins').
 *  - memory_late_build: each backfill's primary-key cursor and ready flag.
 *  - memory_revoke_fold: the 1.0.3 revoke fold's map (revoke-fold.ts), one row per folded revoke id to the fold bulk that took it over,
 *    permanent (old marks keep their ids); bulk_id is how a fold bulk is recognised after its job row is pruned or recreated. */
export const REVOKE_LATE_SQL = `
CREATE TABLE IF NOT EXISTS memory_capture_deferred (
 source_id TEXT PRIMARY KEY NOT NULL, source TEXT NOT NULL CHECK(json_valid(source))) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS memory_capture_deferred_order ON memory_capture_deferred(
 json_extract(source,'$.threadId'),json_extract(source,'$.sequence'),source_id);
CREATE TABLE IF NOT EXISTS memory_deny (
 kind TEXT NOT NULL CHECK(kind IN ('thread','scope')), id TEXT NOT NULL, epoch INTEGER NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(kind,id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_revocation_targets (
 job_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, PRIMARY KEY(job_id,kind,id,rev)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_evidence_by_source (
 source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, start_byte INTEGER NOT NULL,
 PRIMARY KEY(source_id,source_revision,record_id,record_version,start_byte)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS memory_evidence_by_source_insert AFTER INSERT ON memory_evidence BEGIN
 INSERT OR IGNORE INTO memory_evidence_by_source VALUES(NEW.source_id,NEW.source_revision,NEW.record_id,NEW.record_version,NEW.start_byte);
END;
CREATE TRIGGER IF NOT EXISTS memory_evidence_by_source_delete AFTER DELETE ON memory_evidence BEGIN
 DELETE FROM memory_evidence_by_source WHERE source_id=OLD.source_id AND source_revision=OLD.source_revision AND record_id=OLD.record_id AND record_version=OLD.record_version AND start_byte=OLD.start_byte;
END;
CREATE TABLE IF NOT EXISTS memory_source_origins (
 origin_id TEXT NOT NULL, bring_in_id TEXT NOT NULL, PRIMARY KEY(origin_id,bring_in_id)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS memory_source_origins_insert AFTER INSERT ON memory_source_versions WHEN json_type(NEW.payload,'$.broughtFrom.sources')='array' BEGIN
 INSERT OR IGNORE INTO memory_source_origins SELECT json_extract(j.value,'$.id'),NEW.source_id FROM json_each(NEW.payload,'$.broughtFrom.sources') j WHERE json_type(j.value,'$.id')='text';
END;
CREATE TABLE IF NOT EXISTS memory_late_build (
 name TEXT NOT NULL PRIMARY KEY CHECK(name IN ('evidence','origins')), ready INTEGER NOT NULL CHECK(ready IN (0,1)), cursor TEXT) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS memory_revoke_fold (old_id INTEGER PRIMARY KEY NOT NULL, bulk_id INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS memory_revoke_fold_bulk ON memory_revoke_fold(bulk_id);
`;
/** The late objects 1.0.3 added beside 1.0.2's list (the revoke fold map and its index): 1.0.2's validator knows only the objects it makes
 * itself and refuses these (MEMORY_SCHEMA_UNSUPPORTED), so the step to v10 drops them; the next 1.0.3 open makes them again (ensureRevokeLateObjects)
 * and rebuilds the map's rows from the fold bulks' job rows, which stay (revoke-fold.ts repairFoldMap). */
export const REVOKE_LATE_103_NAMES = ["memory_revoke_fold_bulk", "memory_revoke_fold"] as const;
const REVOKE_LATE_103_DROP = "DROP TABLE IF EXISTS memory_capture_deferred; DROP INDEX IF EXISTS memory_revoke_fold_bulk; DROP TABLE IF EXISTS memory_revoke_fold;";
const REVOKE_LATE_DROP = `DROP TABLE IF EXISTS memory_capture_deferred; DROP TRIGGER IF EXISTS memory_evidence_by_source_insert; DROP TRIGGER IF EXISTS memory_evidence_by_source_delete;
 DROP TRIGGER IF EXISTS memory_source_origins_insert; DROP TABLE IF EXISTS memory_evidence_by_source; DROP TABLE IF EXISTS memory_source_origins;
 DROP INDEX IF EXISTS memory_disclosures_live; DROP TABLE IF EXISTS memory_late_build; DROP TABLE IF EXISTS memory_revocation_targets; DROP TABLE IF EXISTS memory_deny; DROP TABLE IF EXISTS memory_revoke_fold;`;
let revokeLateExpected: Map<string, { type: string; tbl_name: string; sql: string | null }> | null = null;
/** The late objects as SQLite stores them (name -> row). */
function revokeLateObjects() {
  if (revokeLateExpected) return revokeLateExpected;
  const db = openSqlite(":memory:");
  try {
    db.exec(MEMORY_SCHEMA);
    const before = new Set((db.prepare("SELECT name FROM sqlite_schema").all() as Array<{ name: string }>).map(row => row.name));
    db.exec(REVOKE_LATE_SQL);
    revokeLateExpected = new Map((db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all() as SchemaRow[]).filter(row => !before.has(row.name)).map(row => [row.name, { type: row.type, tbl_name: row.tbl_name, sql: row.sql }]));
    return revokeLateExpected;
  } finally { db.close(); }
}
/** 1.0.3 Reply withheld, Revision 3b (lanes/release103/REPLY-WITHHELD-CONTRACT.md): run only inside the v10 to v12 upgrade transaction
 * (migrateMemorySchema's `from < 11` step), never on a current-version open. Every file 1.0.2 has written to reaches 1.0.3 through that step
 * (1.0.2 writes v10; a downgrade below v10 drops every job). A revoke still active there can hold a cap older than lines 1.0.2 wrote, and
 * 1.0.2 folded their inherit holds into older pending rows of the same revoke (it folds by revoke id, with no commit side). Every active job,
 * of every kind, is moved to one fresh commit slot S taken here: every stored lsn is at most S, so each of its pending rows is capped at S
 * and holds every stored line under it, exactly as 1.0.2's uncapped read did, and its walk caps at S (revoke-marker.ts rangeNode, session
 * stage). Seeding bulks keep no cap (activateBulkRevoke takes their own slot); undoing, done and undone jobs are left alone. No active job:
 * nothing is written. The job table has no index on state: one scan of it, once per v10 to v12 open. */
export function activateRevokesAtUpgrade(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE type='table' AND name='memory_revoke_jobs'").get()) return;
  // a fold bulk back from 1.0.2 (1.0.3 FOLD-MEMBER-CAP), whatever its state: 1.0.2 ran turns above its cohort's hi, so its walk caps at its
  // started_lsn again (revoke-marker.ts walkCap), as before the member cap
  db.prepare("UPDATE memory_revoke_jobs SET root=json_set(root,'$.reupgraded',1) WHERE kind='bulk' AND json_valid(root) AND json_extract(root,'$.cause')='fold'").run();
  if (!db.prepare("SELECT 1 AS x FROM memory_revoke_jobs WHERE state='active' LIMIT 1").get()) return;
  // the commit slot, as takeCommitLsn takes it (lineage-write.ts; not imported here: lineage-write.ts depends on this module)
  const slot = Number(db.prepare("UPDATE memory_lsn SET next=next+1 WHERE id=1 RETURNING next-1 AS lsn").get()!.lsn);
  db.prepare("UPDATE memory_revoke_jobs SET started_lsn=? WHERE state='active'").run(slot);
  // a verdict cached against an old cap is not reused (deny-read.ts denyGeneration)
  db.prepare("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'").run();
}
/** Creates the late objects (empty, in one short transaction) on a current-version file and records whether each backfill has
 * anything to do. Never reads a table whole: "anything to do" is one LIMIT 1 probe each. */
export function ensureRevokeLateObjects(db: DatabaseSync): void {
  const meta = db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get();
  // from v9 on (made at every open; a v8 file is the 1.0.1-inspectable text exactly: the v9 -> v8 step drops them)
  if (Number(meta?.schema_version) < 9) return;
  const names = [...revokeLateObjects().keys()];
  const present = Number(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name IN (SELECT value FROM json_each(?))").get(JSON.stringify(names))?.n);
  if (present === names.length && Number(db.prepare("SELECT count(*) AS n FROM memory_late_build").get()?.n) === 2 && !foldMapLost(db)) return;
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(REVOKE_LATE_SQL);
    const evidence = db.prepare("SELECT 1 FROM memory_evidence LIMIT 1").get() ? 0 : 1;
    const origins = db.prepare("SELECT 1 FROM memory_sources WHERE id>'bring-in:' AND id<'bring-in;' LIMIT 1").get() ? 0 : 1;
    db.prepare("INSERT OR IGNORE INTO memory_late_build(name,ready,cursor) VALUES('evidence',?,NULL),('origins',?,NULL)").run(evidence, origins);
    // a file back from 1.0.2 (the step to v10 dropped the fold map): the map comes back from the fold bulks' cohorts, with what 1.0.2 left under
    // a folded id, in this same transaction (revoke-fold.ts repairFoldMap; a no-op once the map holds a row)
    repairFoldMap(db);
    if (own) db.exec("COMMIT");
  } catch (error) { if (own && db.isTransaction) { try { db.exec("ROLLBACK"); } catch { /* rolled back */ } } throw error; }
}
export const REVOCATION_REF_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${REVOCATION_REF_INDEX} ON memory_disclosure_refs(kind,CAST(ref_id AS TEXT))`;
/** The lookup of a scope by (kind, owner): every conversation, bot and room has one, and the start looks up one per thread. Optional like the receipts-state
 * index (an upgrade does not build it inside the schema step; ensureScopeOwnerIndex builds it after the server listens), and exact when present. */
export const SCOPE_OWNER_INDEX = "memory_scopes_owner";
const SCOPE_OWNER_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${SCOPE_OWNER_INDEX} ON memory_scopes(kind,owner_key)`;
export function ensureScopeOwnerIndex(db: DatabaseSync): void {
  // only a file at the current schema may carry it (an older file's structure check accepts no extra object)
  if (Number(db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()?.v) !== MEMORY_SCHEMA_VERSION) return;
  db.exec(SCOPE_OWNER_INDEX_SQL);
}
const REVOCATION_INDEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_disclosure_refs (
 bundle_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('record','source')), ref_id NOT NULL, ref_version);
${REVOCATION_REF_INDEX_SQL};
CREATE INDEX IF NOT EXISTS memory_disclosure_refs_bundle ON memory_disclosure_refs(bundle_id);
CREATE INDEX IF NOT EXISTS memory_disclosures_state ON memory_disclosures(state);
${SCOPE_OWNER_INDEX_SQL};
CREATE TABLE IF NOT EXISTS memory_revocation_index_build (
 id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL CHECK(ready IN (0,1)), cursor TEXT,
 done INTEGER NOT NULL DEFAULT 0 CHECK(done>=0), total INTEGER NOT NULL DEFAULT 0 CHECK(total>=0), started_at INTEGER, finished_at INTEGER);
CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_insert AFTER INSERT ON memory_disclosures WHEN NEW.state!='revoked' BEGIN
 INSERT INTO memory_disclosure_refs(bundle_id,kind,ref_id,ref_version) ${disclosureRefs("NEW", "NEW.state!='revoked'")};
END;
CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_update AFTER UPDATE OF bundle_id,state,record_versions,source_versions ON memory_disclosures
 WHEN OLD.bundle_id IS NOT NEW.bundle_id OR (OLD.state='revoked') IS NOT (NEW.state='revoked') OR OLD.record_versions IS NOT NEW.record_versions OR OLD.source_versions IS NOT NEW.source_versions BEGIN
 DELETE FROM memory_disclosure_refs WHERE bundle_id=OLD.bundle_id;
 INSERT INTO memory_disclosure_refs(bundle_id,kind,ref_id,ref_version) ${disclosureRefs("NEW", "NEW.state!='revoked'")};
END;
CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_delete AFTER DELETE ON memory_disclosures BEGIN
 DELETE FROM memory_disclosure_refs WHERE bundle_id=OLD.bundle_id;
END;
`;
/** v16 (1.0.26, MAIN-RULING :33312 OPTION A): the refs rows of a receipt in any state, so an owner Forget finds a receipt already revoked by
 * index instead of reading every revoked receipt's JSON in its write transaction. Live rows are the v8 rows (an entry that is not an object
 * gives none, as before, instead of failing the statement); a list holding an entry that is not an object, or an object whose id is not text,
 * also gets one MALFORMED_REF row of its kind (a blob, which no text id ever equals): the Forget counts such a revoked receipt as citing
 * whatever it forgets, exactly as the JSON read did (withholds more, never less). Every live reader compares CAST(ref_id AS TEXT) with a
 * text id, which the blob never equals, and filters to live receipts itself. */
export const MALFORMED_REF = "X'FF'";
const objectValue = "CASE WHEN j.type='object' THEN j.value END";
/** `from` is "" in a trigger (row NEW) or "memory_disclosures d, " for the expected rows, with `where` ("" or "<condition> AND "). */
const disclosureRefsV16 = (row: string, from: string, where: string) => [["record", "version"], ["source", "revision"]].map(([kind, version]) =>
  `SELECT ${row}.bundle_id,'${kind}',json_extract(${objectValue},'$.id'),json_extract(${objectValue},'$.${version}') FROM ${from}json_each(${row}.${kind}_versions) j WHERE ${where}json_extract(${objectValue},'$.id') IS NOT NULL
 UNION ALL SELECT ${row}.bundle_id,'${kind}',${MALFORMED_REF},NULL${from ? ` FROM ${from.replace(/, $/, "")}` : ""} WHERE ${where}EXISTS(SELECT 1 FROM json_each(${row}.${kind}_versions) j WHERE json_type(${objectValue},'$.id') IS NOT 'text')`).join("\n UNION ALL ");
const V16_REFS_TRIGGERS = `CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_insert AFTER INSERT ON memory_disclosures BEGIN
 INSERT INTO memory_disclosure_refs(bundle_id,kind,ref_id,ref_version) ${disclosureRefsV16("NEW", "", "")};
END;
CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_update AFTER UPDATE OF bundle_id,record_versions,source_versions ON memory_disclosures
 WHEN OLD.bundle_id IS NOT NEW.bundle_id OR OLD.record_versions IS NOT NEW.record_versions OR OLD.source_versions IS NOT NEW.source_versions BEGIN
 DELETE FROM memory_disclosure_refs WHERE bundle_id=OLD.bundle_id;
 INSERT INTO memory_disclosure_refs(bundle_id,kind,ref_id,ref_version) ${disclosureRefsV16("NEW", "", "")};
END;`;
/** The v8..v15 text of the two refs triggers (frozen: 1.0.25's validator compares it exactly), replaced by V16_REFS_TRIGGERS in v16. */
const V15_REFS_TRIGGERS = REVOCATION_INDEX_SCHEMA.slice(REVOCATION_INDEX_SCHEMA.indexOf("CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_insert"), REVOCATION_INDEX_SCHEMA.indexOf("CREATE TRIGGER IF NOT EXISTS memory_disclosure_refs_delete")).trimEnd();
/** One slice of receipts by bundle id: (lo, hi], an end open when null. Bundle ids, unlike rowids,
 * survive a VACUUM, so a cursor over them stays true across starts. */
export type BundleRange = { lo: string | null; hi: string | null };
/** The slice as a condition on `column`, bound as ?1 (lo) and ?2 (hi); both are always bound. */
export const bundleInRange = (column: string, range: BundleRange) =>
  `(${range.lo === null ? "?1 IS NULL" : `${column}>?1`}) AND (${range.hi === null ? "?2 IS NULL" : `${column}<=?2`})`;
/** What the refs table must hold for the receipts in `range`, from their JSON (bound: lo, hi). */
export const revocationRefsExpectedSql = (range: BundleRange, version: number = MEMORY_SCHEMA_VERSION) => version >= 16
  ? disclosureRefsV16("d", "memory_disclosures d, ", `${bundleInRange("d.bundle_id", range)} AND `)
  : disclosureRefs("d", `d.state!='revoked' AND ${bundleInRange("d.bundle_id", range)}`)
    .replace(/json_each\(d\.(record|source)_versions\) j/g, "memory_disclosures d, json_each(d.$1_versions) j");
/** True when the refs held for `range` differ, either way, from what those receipts' JSON names. */
export function revocationRefsDiffer(db: DatabaseSync, range: BundleRange, version: number = MEMORY_SCHEMA_VERSION): boolean {
  const expected = revocationRefsExpectedSql(range, version);
  const held = `SELECT bundle_id,kind,ref_id,ref_version FROM memory_disclosure_refs WHERE ${bundleInRange("bundle_id", range)}`;
  return Boolean(db.prepare(`SELECT 1 FROM (${expected} EXCEPT ${held}) UNION ALL SELECT 1 FROM (${held} EXCEPT SELECT * FROM (${expected})) LIMIT 1`).get(range.lo, range.hi));
}
/** The bundle id that ends a slice of `size` receipts after `lo`, or null when fewer remain. */
export function nextBundleBound(db: DatabaseSync, lo: string | null, size: number): string | null {
  const row = lo === null
    ? db.prepare("SELECT bundle_id FROM memory_disclosures ORDER BY bundle_id LIMIT 1 OFFSET ?").get(size - 1)
    : db.prepare("SELECT bundle_id FROM memory_disclosures WHERE bundle_id>? ORDER BY bundle_id LIMIT 1 OFFSET ?").get(lo, size - 1);
  return row ? row.bundle_id as string : null;
}
/** Receipts per slice when the full sweep proves a ready index: bounded temp space, not one sort of millions of rows. */
const VALIDATE_SLICE = 20_000;
const REVOCATION_INDEX_DROP = `DROP INDEX IF EXISTS ${EVIDENCE_SOURCE_INDEX}; DROP INDEX IF EXISTS ${OWNER_PIN_INDEX}; DROP TRIGGER memory_disclosure_refs_insert; DROP TRIGGER memory_disclosure_refs_update; DROP TRIGGER memory_disclosure_refs_delete;
 DROP INDEX IF EXISTS memory_disclosures_state; DROP INDEX IF EXISTS memory_scopes_owner; DROP TABLE memory_disclosure_refs; DROP TABLE memory_revocation_index_build;`;
/** A root key: `thread\u0000message`. */
const ROOT_KEY_SEP = "\u0000";
/** The content address of a root set: the digest of its sorted, distinct members. */
export function rootSetId(keys: Iterable<string>): string {
  const sorted = [...new Set(keys)].sort();
  return `rs1:${createHash("sha256").update(sorted.join("\n")).digest("hex")}`;
}
/** Stores a root set once (a set already held is reused) and returns its id.
 * `base` names a stored set the caller took whole into `keys` (the largest it
 * carried): when it is still held and a proper subset, the new set is written
 * as that parent plus the members it adds, so a thread's growing sets cost one
 * row per new root instead of a full copy each (v7). Members first, then the
 * set row, inside one savepoint: a set row is only ever there for a complete
 * set. */
export function storeRootSet(db: DatabaseSync, keys: Iterable<string>, base?: string, baseMembers?: ReadonlySet<string>): string {
  return storeSortedRootSet(db, [...new Set(keys)].sort(), base, baseMembers);
}
/** storeRootSet for a caller that already holds the members sorted and distinct (the lineage repair keeps one growing
 * sorted list and never re-sorts or copies it per set). `added`, when the caller knows it, is exactly the members of
 * `sorted` that `baseMembers` lacks, so the subset proof and the difference are not recomputed over the whole set. */
function storeSortedRootSet(db: DatabaseSync, sorted: readonly string[], base?: string, baseMembers?: ReadonlySet<string>, added?: readonly string[]): string {
  const id = `rs1:${createHash("sha256").update(sorted.join("\n")).digest("hex")}`;
  if (db.prepare("SELECT 1 FROM memory_root_sets WHERE set_id=?").get(id)) return id;
  let parent: string | undefined, delta: readonly string[] = sorted;
  if (base && base !== id) {
    // the caller may hand over the members it already holds (the upgrade backfill); otherwise they are read and proven
    const stored = baseMembers && Number(db.prepare("SELECT size FROM memory_root_sets WHERE set_id=?").get(base)?.size ?? -1) === baseMembers.size;
    const held = stored ? baseMembers : rootSetMembers(db, base);
    if (held && held.size < sorted.length) {
      if (added && stored && held.size + added.length === sorted.length) { parent = base; delta = added; }
      else {
        const all = new Set(sorted);
        let subset = true;
        for (const key of held) if (!all.has(key)) { subset = false; break; }
        if (subset) { parent = base; delta = sorted.filter(key => !held.has(key)); }
      }
    }
  }
  beginWrite(db, "memory_root_set");
  try {
    // one statement for all members
    const pairs = delta.map(key => { const at = key.indexOf(ROOT_KEY_SEP); return [key.slice(0, at), key.slice(at + 1)]; });
    db.prepare("INSERT OR IGNORE INTO memory_root_set_members(set_id,root_thread_id,root_message_id) SELECT ?,value->>0,value->>1 FROM json_each(?)").run(id, JSON.stringify(pairs));
    if (parent) db.prepare("INSERT OR REPLACE INTO memory_root_set_parents(set_id,parent_id) VALUES(?,?)").run(id, parent);
    db.prepare("INSERT OR IGNORE INTO memory_root_sets(set_id,size) VALUES(?,?)").run(id, sorted.length);
    endWrite(db, "memory_root_set");
  } catch (error) { undoWrite(db, "memory_root_set"); throw error; }
  return id;
}
/** The stored sets `ids` and every set their chains rest on: each set's size,
 * parent, and own member rows. One recursive read: a chain only ever steps to
 * a strictly smaller set, so it ends. */
export interface RootSetForest { nodes: Map<string, { size: number; parent: string | null }>; own: Map<string, Array<[string, string]>>;
  /** Roots of a chain whose own rows were left in the file (larger than `lazyAbove`): the caller counts them and looks them up in place. */
  lazy?: Set<string> }
export function loadRootSetForest(db: DatabaseSync, ids: readonly string[], options: { lazyAbove?: number } = {}): RootSetForest {
  const nodes: RootSetForest["nodes"] = new Map(), own: RootSetForest["own"] = new Map();
  if (!ids.length) return { nodes, own };
  const chained = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_root_set_parents'").get());
  const rows = chained ? db.prepare(`WITH RECURSIVE chain(id,size,parent) AS (
      SELECT r.set_id,r.size,p.parent_id FROM memory_root_sets r LEFT JOIN memory_root_set_parents p ON p.set_id=r.set_id WHERE r.set_id IN (SELECT value FROM json_each(?))
      UNION SELECT r.set_id,r.size,p.parent_id FROM chain c JOIN memory_root_sets r ON r.set_id=c.parent LEFT JOIN memory_root_set_parents p ON p.set_id=r.set_id WHERE r.size<c.size)
    SELECT id,size,parent FROM chain`).all(JSON.stringify([...new Set(ids)]))
    : db.prepare("SELECT set_id AS id,size,NULL AS parent FROM memory_root_sets WHERE set_id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...new Set(ids)]));
  for (const row of rows) nodes.set(String(row.id), { size: Number(row.size), parent: row.parent === null || row.parent === undefined ? null : String(row.parent) });
  const lazy = new Set<string>();
  // a set with no parent, or one whose own rows (its size beyond its parent's) are that many, is left in the file
  if (options.lazyAbove !== undefined) for (const [id, node] of nodes) {
    const parent = node.parent === null ? undefined : nodes.get(node.parent);
    if (node.size - (node.parent === null ? 0 : parent?.size ?? node.size) > options.lazyAbove) lazy.add(id);
  }
  for (const row of db.prepare("SELECT set_id,root_thread_id,root_message_id FROM memory_root_set_members WHERE set_id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...nodes.keys()].filter(id => !lazy.has(id))))) {
    const id = String(row.set_id);
    let list = own.get(id);
    if (!list) own.set(id, list = []);
    list.push([String(row.root_thread_id), String(row.root_message_id)]);
  }
  return lazy.size ? { nodes, own, lazy } : { nodes, own };
}
/** Whether each of `ids` is a provable set in `forest`: present, its chain
 * ending at a set with no parent, every link strictly smaller, and every set's
 * own rows exactly its size minus its parent's. Iterative: a chain can be as
 * long as the set is large. */
export function provenRootSets(forest: RootSetForest, ids: Iterable<string>, memo = new Map<string, boolean>()): Map<string, boolean> {
  for (const start of ids) {
    const path: string[] = [], seen = new Set<string>();
    let at: string | null = start, below = true;
    while (at !== null) {
      const known = memo.get(at);
      if (known !== undefined) { below = known; break; }
      if (seen.has(at)) { below = false; break; }
      seen.add(at); path.push(at);
      const node = forest.nodes.get(at);
      if (!node) { below = false; break; }
      at = node.parent;
    }
    // from the bottom up: a set holds only when the set below it does
    for (let index = path.length - 1; index >= 0; index--) {
      below = below && ownRowsHold(forest, path[index]!);
      memo.set(path[index]!, below);
    }
  }
  return memo;
}
function ownRowsHold(forest: RootSetForest, id: string): boolean {
  const node = forest.nodes.get(id);
  if (!node) return false;
  if (forest.lazy?.has(id)) return true; // counted in place by the caller (root-set-handles.ts lazyBase)
  const count = forest.own.get(id)?.length ?? 0;
  if (node.parent === null) return count === node.size;
  const parent = forest.nodes.get(node.parent);
  return Boolean(parent) && parent!.size < node.size && count === node.size - parent!.size;
}
/** Every member of one stored set (`thread\u0000message` keys), or null when
 * it is not held or its chain cannot be proven (fail closed). */
export function rootSetMembers(db: DatabaseSync, setId: string): Set<string> | null {
  if (!setId) return null;
  const forest = loadRootSetForest(db, [setId]);
  if (!provenRootSets(forest, [setId]).get(setId)) return null;
  const out = new Set<string>();
  for (let at: string | null = setId; at !== null; at = forest.nodes.get(at)!.parent) {
    for (const [thread, message] of forest.own.get(at) ?? []) out.add(`${thread}${ROOT_KEY_SEP}${message}`);
  }
  return out.size === forest.nodes.get(setId)!.size ? out : null;
}
/** Pre-v6 replies: in each thread, a bot text reply rests on the receipt outputs that are its ANCESTORS, by the message's own parentId
 * chain, which a stored message keeps whatever happens to its row or its clock (a message stored again takes a new rowid, a clock can
 * go back, so neither position nor time proves anything). Additive and fail closed: it writes only the lineage tables (an OFF reply of
 * the old format carried no lineage, so whatever came before it may be what it repeats). No marker is written for valid memory: a set
 * is never truncated.
 *
 * A reply whose chain is not provable (it, or an ancestor, names no parent where one is due, names a message the thread does not hold,
 * or loops) rests on every receipt output of the thread but itself, and past LEGACY_OUTPUT_SETS_MAX outputs a reply that is itself an
 * output is unprovable (the empty set id), which withholds it. */
const LEGACY_OUTPUT_SETS_MAX = 64;
/** Per bot text reply of one thread that needs a lineage row, its set id ("" = withheld). */
export function legacyReplyRoots(db: DatabaseSync, thread: string, options: { tick?: () => void; checkpoint?: () => void; stats?: { peakRetained: number }; context?: LineageContext } = {}): Map<string, string> {
  const steps = legacyReplyRootsSteps(db, thread, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (step.value === "tick") options.tick?.(); else if (step.value === "checkpoint") options.checkpoint?.();
  }
}
/** What a long walk hands back to whoever drives it: a progress tick, a point where the work done so far may be committed, or a plain
 * point where it may be paused. The walk keeps its whole state between the points, so the driver may do anything in between. */
export type LineageYield = "tick" | "checkpoint" | "pulse";
export function* legacyReplyRootsSteps(db: DatabaseSync, thread: string, options: { stats?: { peakRetained: number }; context?: LineageContext } = {}): Generator<LineageYield, Map<string, string>> {
  const result = new Map<string, string>();
  const stats = options.stats;
  let built = 0;
  // The thread's outputs, distinct and in order, straight off the index in a stretch that may be paused between rows: a heavy thread's list is never
  // read and sorted whole before the first pause (r8 Astra #4).
  const outputList: string[] = [];
  for (const row of db.prepare("SELECT DISTINCT message_id FROM memory_disclosure_outputs WHERE thread_id=? ORDER BY message_id").iterate(thread)) {
    outputList.push(String(row.message_id));
    if (outputList.length % LINEAGE_LOAD_ROWS === 0) yield "pulse";
  }
  if (options.context) options.context.outputs = outputList.length;
  if (!outputList.length) return result;
  const outputs = new Set(outputList);
  const rows: Array<Record<string, unknown>> = [];
  // read in a stretch that may be paused between rows: a thread of a million messages is not one blocking read
  for (const row of db.prepare("SELECT id,role,kind,json_type(json,'$.parentId') AS pt, json_extract(json,'$.parentId') AS parent FROM messages WHERE thread_id=? ORDER BY rowid").iterate(thread)) {
    rows.push(row);
    if (rows.length % LINEAGE_LOAD_ROWS === 0) yield "pulse";
  }
  const byId = new Map<string, { role: string; pt: string | null; parent: string | null }>();
  for (const row of rows) byId.set(String(row.id), { role: String(row.role), pt: row.pt === null || row.pt === undefined ? null : String(row.pt), parent: typeof row.parent === "string" ? row.parent : null });
  // up(id): is the chain from id to its root provable, and which receipt output is the nearest above it
  const up = new Map<string, { ok: boolean; nearest: string | null }>();
  const resolve = (start: string): { ok: boolean; nearest: string | null } => {
    const path: string[] = [], onPath = new Set<string>();
    let at: string | null = start, tail: { ok: boolean; nearest: string | null } | undefined;
    while (at !== null) {
      const known = up.get(at);
      if (known) { tail = known; break; }
      if (onPath.has(at)) { tail = { ok: false, nearest: null }; break; }
      const node = byId.get(at);
      if (!node) { tail = { ok: false, nearest: null }; break; }
      path.push(at); onPath.add(at);
      // Only an explicit null parent is a proven root. A row naming no parent at all (any role) is chained by the loader to whatever row
      // precedes it in stored order, which a replaced row or a clock can shuffle: its ancestry is not provable here (conservative fallback).
      if (node.pt === "null") { tail = { ok: true, nearest: null }; break; }
      if (node.pt !== "text" || node.parent === null) { tail = { ok: false, nearest: null }; break; }
      at = node.parent;
    }
    // walk back down the path: each node's nearest output above is its parent when that is an output, else the parent's nearest
    let below = tail ?? { ok: false, nearest: null };
    for (let n = path.length - 1; n >= 0; n--) {
      const id = path[n]!, node = byId.get(id)!;
      const isRoot = node.pt === "null";
      if (isRoot) { below = { ok: true, nearest: null }; up.set(id, below); continue; }
      const parent = node.parent!;
      below = !below.ok ? { ok: false, nearest: null } : { ok: true, nearest: outputs.has(parent) ? parent : below.nearest };
      up.set(id, below);
    }
    return up.get(start) ?? { ok: false, nearest: null };
  };
  const keyOf = (id: string) => `${thread}${ROOT_KEY_SEP}${id}`;
  // The set of an output is its parent set (the set of the nearest output above it) plus that one output: a stored chain whose
  // id is derived from (parent id, the added member). No set is ever copied, sorted or hashed whole, so building the sets of a
  // thread of N outputs costs N small steps however long the thread, and a restarted repair derives the same ids and finds the
  // sets already stored. An output is never a member of the set above it (a descendant is not its own ancestor), so no
  // membership test is needed to add it.
  const setIds = new Map<string, string>(), sizes = new Map<string, number>(), outputOfSet = new Map<string, string>();
  const store = chainStore(db);
  const setOf = function* (output: string): Generator<LineageYield, string> {
    const known = setIds.get(output);
    if (known !== undefined) return known;
    const chain: string[] = [output];
    let at = resolve(output).nearest;
    while (at !== null && !setIds.has(at)) { chain.push(at); at = resolve(at).nearest; }
    let baseId: string | null = at === null ? null : setIds.get(at)!;
    for (let n = chain.length - 1; n >= 0; n--) {
      const size = (baseId === null ? 0 : sizes.get(baseId)!) + 1;
      baseId = store(baseId, size - 1, [keyOf(chain[n]!)]);
      sizes.set(baseId, size); outputOfSet.set(baseId, chain[n]!); setIds.set(chain[n]!, baseId);
      if (stats) stats.peakRetained = Math.max(stats.peakRetained, setIds.size + sizes.size + byId.size);
      if (++built % 256 === 0) yield "tick";
      if (built % LINEAGE_BATCH === 0) yield "checkpoint";
    }
    return setIds.get(output)!;
  };
  // Membership of a key in a set this call named, without reading the set: for a chain set, "is that output the set's output or
  // above it" is a test on the thread's output tree (entry and exit numbers of one walk, taken on first use).
  let tin: Map<string, number> | undefined, tout: Map<string, number> | undefined;
  const numbering = () => {
    if (tin && tout) return { tin, tout };
    const entry = new Map<string, number>(), exit = new Map<string, number>();
    const children = new Map<string | null, string[]>();
    for (const output of outputList) {
      const above = resolve(output);
      if (!above.ok) continue;
      const list = children.get(above.nearest);
      if (list) list.push(output); else children.set(above.nearest, [output]);
    }
    let clock = 0;
    const walk: Array<[string, number]> = [];
    for (const top of children.get(null) ?? []) {
      walk.push([top, 0]);
      while (walk.length) {
        const frame = walk[walk.length - 1]!, [node, next] = frame;
        if (next === 0) entry.set(node, ++clock);
        const kids = children.get(node) ?? [];
        if (next < kids.length) { frame[1] = next + 1; walk.push([kids[next]!, 0]); } else { exit.set(node, ++clock); walk.pop(); }
      }
    }
    return { tin: tin = entry, tout: tout = exit };
  };
  const within = (output: string, ofOutput: string) => {
    const { tin: entry, tout: exit } = numbering();
    const a = entry.get(output), b = entry.get(ofOutput);
    return a !== undefined && b !== undefined && a <= b && exit.get(ofOutput)! <= exit.get(output)!;
  };
  const custom = new Map<string, (message: string) => boolean>();
  const context = options.context;
  if (context) {
    context.contains = (set, key) => {
      if (!key.startsWith(`${thread}${ROOT_KEY_SEP}`)) return outputOfSet.has(set) || custom.has(set) ? false : undefined;
      const message = key.slice(thread.length + 1), top = outputOfSet.get(set);
      if (top !== undefined) return within(message, top);
      return custom.get(set)?.(message);
    };
    context.nodeInside = (node, set) => {
      const top = outputOfSet.get(set), inner = outputOfSet.get(node);
      return top !== undefined && inner !== undefined && within(inner, top);
    };
    context.size = set => sizes.get(set);
    context.tree = {
      slot: key => {
        if (!key.startsWith(`${thread}${ROOT_KEY_SEP}`)) return undefined;
        const message = key.slice(thread.length + 1), { tin: entry, tout: exit } = numbering(), a = entry.get(message);
        return a === undefined ? undefined : { tin: a, tout: exit.get(message)! };
      },
      topSlot: set => {
        const top = outputOfSet.get(set);
        if (top === undefined) return undefined;
        const { tin: entry, tout: exit } = numbering(), a = entry.get(top);
        return a === undefined ? undefined : { tin: a, tout: exit.get(top)! };
      },
      isOutputKey: key => key.startsWith(`${thread}${ROOT_KEY_SEP}`) && outputs.has(key.slice(thread.length + 1)),
      isAll: set => all !== undefined && set === all,
    };
  }
  const keys = outputList.map(keyOf);
  let all: string | undefined;
  for (const row of rows) {
    if (row.role !== "bot" || row.kind !== "text") continue;
    const id = String(row.id), chain = resolve(id);
    if (chain.ok) { if (chain.nearest !== null) result.set(id, yield* setOf(chain.nearest)); continue; }
    if (!outputs.has(id)) {
      if (all === undefined) { all = storeRootSet(db, keys); sizes.set(all, outputList.length); custom.set(all, message => outputs.has(message)); }
      result.set(id, all); continue;
    }
    if (outputList.length === 1) continue;
    if (outputList.length > LEGACY_OUTPUT_SETS_MAX) { result.set(id, ""); continue; }
    const without = storeRootSet(db, keys.filter(key => key !== keyOf(id)));
    sizes.set(without, outputList.length - 1); custom.set(without, message => message !== id && outputs.has(message));
    result.set(id, without);
  }
  return result;
}
/** Outputs between two checkpoints of a long thread's repair. */
const LINEAGE_BATCH = 500;
/** The most members one link of a repaired set adds (one write between two points where the repair may pause). */
export const CHAIN_PIECE = 2_000;
/** Rows of a thread's messages read between two points where the repair may pause. */
const LINEAGE_LOAD_ROWS = 4096;
/** Links of an older set's ancestry between two progress notes (reading it into the cache, or walking it). */
const LINEAGE_PULSE = 256;
/** A key's place in the thread's output tree (entry and exit numbers of one walk). */
export interface TreeSlot { tin: number; tout: number }
/** What one set's own row, and the ancestry above it, say about the thread's output tree. Read once per thread, however many
 * replies' older sets chain through it. */
interface LineageNode {
  size: number; parent: string | null; own: string[];
  /** Whether the tree members of this set and everything below it lie on one root-to-leaf path, and the deepest of them. */
  chain: boolean; top: TreeSlot | undefined;
  /** Every member of the ancestry is an output of the thread (whatever its place in the tree). */
  onlyOutputs: boolean;
  /** This node, or the nearest node below it, that holds a member outside the tree (null: none). */
  nearestStray: string | null; strays: string[];
}
const isAbove = (a: TreeSlot, b: TreeSlot) => a.tin <= b.tin && b.tout <= a.tout;
/** What a repair may ask about the sets one legacyReplyRoots call named (filled by that call). */
export interface LineageContext {
  /** How many distinct outputs the thread has (set once the walk has read them: the repair's progress note). */
  outputs?: number;
  /** Whether `key` is a member of `set`: undefined when this call did not build the set. */
  contains?: (set: string, key: string) => boolean | undefined;
  /** Whether every member of `node` (a set this call built) is a member of `set`. */
  nodeInside?: (node: string, set: string) => boolean;
  /** The size of a set this call named. */
  size?: (set: string) => number | undefined;
  /** The thread's output tree: a key's place (undefined when it is not in the tree), a chain set's top output's place, and the
   * two shapes of custom set this call names. */
  tree?: {
    slot: (key: string) => TreeSlot | undefined;
    topSlot: (set: string) => TreeSlot | undefined;
    isOutputKey: (key: string) => boolean;
    isAll: (set: string) => boolean;
  };
  /** Older sets already read for this thread (filled by missingFrom); null: proven unreadable. */
  nodes?: Map<string, LineageNode | null>;
  /** Test hook: links of ancestry and members looked at by missingFrom. */
  stats?: { links: number; members: number };
}
/** The id of the set that is `parent` plus `added` (sorted, none already in it): derived from the two, so it is the same
 * wherever and whenever it is built. Sets stored before this scheme keep their ids; an id is an opaque key to every reader. */
export function chainedRootSetId(parent: string | null, added: readonly string[]): string {
  return `rs2:${createHash("sha256").update(`${parent ?? ""}\n`).update(added.join("\n")).digest("hex")}`;
}
/** A writer of chained sets: (parent id, parent size, added members) -> the stored set's id. A set already held is reused;
 * members, parent link and set row go in one savepoint, so a set row is only ever there for a complete set. */
export function chainStore(db: DatabaseSync): (parent: string | null, parentSize: number, added: readonly string[]) => string {
  const held = db.prepare("SELECT 1 FROM memory_root_sets WHERE set_id=?");
  const member = db.prepare("INSERT OR IGNORE INTO memory_root_set_members(set_id,root_thread_id,root_message_id) VALUES(?,?,?)");
  const link = db.prepare("INSERT OR REPLACE INTO memory_root_set_parents(set_id,parent_id) VALUES(?,?)");
  const row = db.prepare("INSERT OR IGNORE INTO memory_root_sets(set_id,size) VALUES(?,?)");
  return (parent, parentSize, added) => {
    const id = chainedRootSetId(parent, added);
    if (held.get(id)) return id;
    beginWrite(db, "memory_root_chain");
    try {
      for (const key of added) { const at = key.indexOf(ROOT_KEY_SEP); member.run(id, key.slice(0, at), key.slice(at + 1)); }
      if (parent !== null) link.run(id, parent);
      row.run(id, parentSize + added.length);
      endWrite(db, "memory_root_chain");
    } catch (error) { undoWrite(db, "memory_root_chain"); throw error; }
    return id;
  };
}
/** The threads that hold receipt outputs, in order: one index probe per thread (a skip-scan of the output index), never a pass over the
 * table (SELECT DISTINCT read every pair: 17 s at start on the scale rig, where a thread lists 100,000 of them). */
function outputThreads(db: DatabaseSync): string[] {
  const next = db.prepare("SELECT thread_id FROM memory_disclosure_outputs WHERE thread_id>? ORDER BY thread_id LIMIT 1");
  const threads: string[] = [];
  for (let at = ""; ;) {
    const row = next.get(at);
    if (!row) return threads;
    at = String(row.thread_id);
    threads.push(at);
  }
}
export function backfillOutputRoots(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get()) return;
  const insert = db.prepare("INSERT OR IGNORE INTO memory_output_roots(thread_id,message_id,set_id) VALUES(?,?,?)");
  const threads = outputThreads(db);
  for (const thread of threads) for (const [id, setId] of legacyReplyRoots(db, thread)) insert.run(thread, id, setId);
}
const LINEAGE_REPAIR_MARKER = "memory-lineage-backfill-v3";
/** Earlier builds of this branch backfilled legacy replies by the order of the thread's rows, which a replaced row or a clock can
 * shuffle (a reply could end up with no dependency on an output it rests on). Once per file, every legacy reply's set is made the union of
 * what it holds and what its parent chain proves (never smaller than before; a reply that cannot be proven becomes withheld). Resumable: the
 * marker is written last, and the union is idempotent. */
const repairedThreads = new WeakMap<object, Set<string>>();
/** One progress row per finished thread, in the messages.db table the transcript backfills keep their cursors in. A thread's row is
 * written in the same transaction as its repair, so an interrupted repair resumes after the last finished thread instead of from the
 * start, and a restarted server trusts the threads already repaired. Removed once the file's marker is written. */
const REPAIR_THREAD_PREFIX = "lineage_repair:";
function ensureRepairProgressTable(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID");
}
function threadRepairRecorded(db: DatabaseSync, thread: string): boolean {
  try { return Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=? AND done=1").get(`${REPAIR_THREAD_PREFIX}${thread}`)); } catch { return false; }
}
/** The completion of a file with NO memory scope, kept beside the per-thread rows: nothing can hold the marker there (it rides on a
 * scope), so without this a later start would list the file's receipts again and announce repair work that is done. Once a scope exists the
 * marker is the record again, so this row is read only while there is none. */
const REPAIR_FILE_DONE = "lineage_repair_file";
function fileRepairRecorded(db: DatabaseSync): boolean {
  try {
    if (db.prepare("SELECT 1 FROM memory_scopes LIMIT 1").get()) return false;
    return Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=? AND done=1").get(REPAIR_FILE_DONE));
  } catch { return false; }
}
/** Whether this connection's repair has finished `thread` (or the file's repair marker is present). Until it has, a thread with receipt
 * outputs is not trusted for replay (database.ts withholds it when the repair failed). */
export function ancestryThreadRepaired(db: DatabaseSync, thread: string): boolean {
  if (repairedThreads.get(db)?.has(thread)) return true;
  try { if (db.prepare("SELECT 1 FROM memory_scope_bindings WHERE id=?").get(LINEAGE_REPAIR_MARKER)) return true; } catch { return false; }
  return fileRepairRecorded(db) || threadRepairRecorded(db, thread);
}
/** True while this file still has threads to repair: a cheap check (a marker lookup and one index probe) so a start can say so before it begins. */
export function lineageRepairPending(db: DatabaseSync): boolean {
  // v10: the output-root repair writes root sets, which nothing writes any more; the write-time backfill (lineage-backfill.ts) reads the
  // receipts and the old sets directly, so a v10 file never has this work
  try { if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_lineage_cert'").get()) return false; } catch { return false; }
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get()) return false;
    if (db.prepare("SELECT 1 FROM memory_scope_bindings WHERE id=?").get(LINEAGE_REPAIR_MARKER)) return false;
    if (fileRepairRecorded(db)) return false;
    return Boolean(db.prepare("SELECT 1 FROM memory_disclosure_outputs LIMIT 1").get());
  } catch { return false; }
}
interface LineageReaders { sizeOf: StatementSync; parentOf: StatementSync; ownOf: StatementSync }
const lineageReaders = (db: DatabaseSync): LineageReaders => ({
  sizeOf: db.prepare("SELECT size FROM memory_root_sets WHERE set_id=?"), parentOf: db.prepare("SELECT parent_id FROM memory_root_set_parents WHERE set_id=?"),
  ownOf: db.prepare("SELECT root_thread_id,root_message_id FROM memory_root_set_members WHERE set_id=?"),
});
/** Reads one older set and the ancestry under it into `cache`, each set's row and own members at most once per thread (a
 * chain shared by many replies is expanded once). null: the set, or something under it, cannot be proven. Iterative. */
function* lineageNode(read: LineageReaders, start: string, context: LineageContext, cache: Map<string, LineageNode | null>): Generator<LineageYield, LineageNode | null> {
  const { sizeOf, parentOf, ownOf } = read;
  const path: Array<{ id: string; size: number; parent: string | null }> = [], onPath = new Set<string>();
  let at: string | null = start, base: LineageNode | null = null, bad = false;
  while (at !== null) {
    if (path.length % LINEAGE_PULSE === LINEAGE_PULSE - 1) yield "pulse";
    const known = cache.get(at);
    if (known !== undefined) { if (known === null) bad = true; else base = known; break; }
    if (onPath.has(at)) { bad = true; break; }
    const row = sizeOf.get(at);
    if (!row) { bad = true; break; }
    const link = parentOf.get(at) as { parent_id: unknown } | undefined;
    onPath.add(at);
    path.push({ id: at, size: Number(row.size), parent: link ? String(link.parent_id) : null });
    at = link ? String(link.parent_id) : null;
  }
  if (bad) { for (const step of path) cache.set(step.id, null); return null; }
  const tree = context.tree;
  let below: LineageNode | null = base;
  for (let n = path.length - 1; n >= 0; n--) {
    if ((path.length - n) % LINEAGE_PULSE === 0) yield "pulse";
    const step = path[n]!, parentSize = below ? below.size : 0;
    if (step.parent !== null && !below) { cache.set(step.id, null); for (let m = n - 1; m >= 0; m--) cache.set(path[m]!.id, null); return null; }
    const own = ownOf.all(step.id).map(member => `${String(member.root_thread_id)}${ROOT_KEY_SEP}${String(member.root_message_id)}`);
    if ((step.parent !== null && !(parentSize < step.size)) || own.length !== step.size - parentSize) {
      for (let m = n; m >= 0; m--) cache.set(path[m]!.id, null);
      return null;
    }
    const strays: string[] = [], inTree: TreeSlot[] = [];
    let onlyOutputs = below ? below.onlyOutputs : true;
    for (const key of own) {
      const slot = tree?.slot(key);
      if (slot) inTree.push(slot); else strays.push(key);
      if (!tree?.isOutputKey(key)) onlyOutputs = false;
    }
    inTree.sort((x, y) => x.tin - y.tin);
    let chain = below ? below.chain : true, top = below?.top;
    for (let i = 1; i < inTree.length && chain; i++) if (!isAbove(inTree[i - 1]!, inTree[i]!)) chain = false;
    if (chain && inTree.length) {
      const deep = inTree[inTree.length - 1]!;
      // every member below lies on the root path of `top`, so the union stays on one path exactly when the new deepest member is
      // above `top` (the set below is deeper: its top stays) or below it (the new deepest becomes the top); how the new members
      // interleave with the old ones does not matter
      if (!top) top = deep;
      else if (isAbove(deep, top)) { /* the set below is deeper: its top stays */ }
      else if (isAbove(top, deep)) top = deep;
      else chain = false;
    }
    const node: LineageNode = { size: step.size, parent: step.parent, own, chain, top, onlyOutputs, strays, nearestStray: strays.length ? step.id : below?.nearestStray ?? null };
    cache.set(step.id, node);
    below = node;
  }
  return cache.get(start) ?? null;
}
/** The union of the set `have` and the set `wanted`, as `wanted` plus what `have` holds that it lacks. `have`'s chain is read once
 * per thread (shared ancestry is never read or judged twice), and the walk ends at the first link whose whole ancestry is already
 * inside `wanted` (one comparison on the thread's output tree), so a thread of N replies costs O(N) reads however its older sets
 * are chained. It yields a pulse every few hundred links of a long walk. null: `have` cannot be proven. undefined: `wanted` is not
 * a set the call can answer for. */
function* missingFrom(read: LineageReaders, have: string, wanted: string, context: LineageContext): Generator<LineageYield, Set<string> | null | undefined> {
  const cache = context.nodes ??= new Map();
  const topSlot = context.tree?.topSlot(wanted), wantsAll = context.tree?.isAll(wanted) === true;
  const missing = new Set<string>();
  for (let node: string | null = have, steps = 0; node !== null;) {
    if (++steps % LINEAGE_PULSE === 0) yield "pulse";
    if (context.stats) context.stats.links++;
    if (context.nodeInside?.(node, wanted)) return missing;
    const info: LineageNode | null = yield* lineageNode(read, node, context, cache);
    if (!info) return null;
    if (wantsAll && info.onlyOutputs) return missing;
    if (topSlot && info.chain && (!info.top || isAbove(info.top, topSlot))) {
      // every tree member of what remains is inside `wanted`: only members outside the tree can be missing
      for (let stray: string | null = info.nearestStray, walked = 0; stray !== null;) {
        if (++walked % LINEAGE_PULSE === 0) yield "pulse";
        const held = cache.get(stray)!;
        if (context.stats) { context.stats.links++; context.stats.members += held.strays.length; }
        for (const key of held.strays) {
          const inside = context.contains?.(wanted, key);
          if (inside === undefined) return undefined;
          if (!inside) missing.add(key);
        }
        stray = held.parent === null ? null : cache.get(held.parent)?.nearestStray ?? null;
      }
      return missing;
    }
    if (context.stats) context.stats.members += info.own.length;
    for (const key of info.own) {
      const inside = context.contains?.(wanted, key);
      if (inside === undefined) return undefined;
      if (!inside) missing.add(key);
    }
    node = info.parent;
  }
  return missing;
}
/** The longest a long thread's repair works before committing what it has (checked at every batch of LINEAGE_BATCH items): a repair
 * that is killed loses at most this much work, and the commits stay a small share of the run however large the file grows. */
const LINEAGE_CHECKPOINT_MS = 2_000;
export function repairOutputRootBackfill(db: DatabaseSync, options: { onProgress?: (progress: { done: number; total: number }) => void; checkpointMs?: number; stats?: { links: number; members: number }; deadline?: number; now?: () => number } = {}): { threads: number; widened: number; unfinished?: boolean } {
  const steps = repairOutputRootBackfillSteps(db, { onProgress: options.onProgress, deadline: options.deadline, now: options.now, sliceMs: options.checkpointMs ?? LINEAGE_CHECKPOINT_MS, stats: options.stats, waitBusy: false });
  for (;;) { const step = steps.next(); if (step.done) return step.value; }
}
const lockedForRepair = (error: unknown) => { const e = error as { errcode?: unknown; message?: unknown } | null; return typeof e?.errcode === "number" ? (e.errcode & 0xff) === 5 : /database is locked|SQLITE_BUSY/i.test(String(e?.message ?? "")); };
/** The repair as a walk that hands control back at every commit: `"commit"` means the work so far is committed and nothing is open, so the
 * caller may wait as long as it likes before calling next(); `"busy"` means the next transaction could not start because another connection
 * holds the lock (only with `waitBusy`), and the caller should wait and call next() to try again. `sliceMs` is how long it works between
 * commits (50 ms in the background, so the event loop and the writer lock are never held for long). Every commit leaves a state a killed
 * process resumes from. */
export function* repairOutputRootBackfillSteps(db: DatabaseSync, options: { onProgress?: (progress: { done: number; total: number }) => void; sliceMs?: number; stats?: { links: number; members: number }; waitBusy?: boolean;
  /** When to stop (1.0.2 lineage-cold r3): no thread is begun past it, and the run reports `unfinished`. The threads not yet repaired stay
   * withheld (replay-lineage.ts ancestryWithheld) until a later run reaches them. */
  deadline?: number; now?: () => number } = {}): Generator<"commit" | "busy", { threads: number; widened: number; unfinished?: boolean }> {
  const done: { threads: number; widened: number; unfinished?: boolean } = { threads: 0, widened: 0 };
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='messages'").get()) return done;
  if (db.prepare("SELECT 1 FROM memory_scope_bindings WHERE id=?").get(LINEAGE_REPAIR_MARKER)) return done;
  ensureRepairProgressTable(db);
  // a finished file (recorded without a scope to hold the marker) is not enumerated again
  if (fileRepairRecorded(db)) return done;
  // one index seek per thread (a skip-scan): SELECT DISTINCT over every output of a heavy history took 85 s
  const threads: string[] = [];
  for (let after = ""; ;) {
    const next = db.prepare("SELECT thread_id FROM memory_disclosure_outputs WHERE thread_id>? ORDER BY thread_id LIMIT 1").get(after);
    if (!next) break;
    after = String(next.thread_id);
    threads.push(after);
    if (threads.length % 512 === 0 && options.waitBusy) yield "commit";
  }
  const merged = new Map<string, string>();
  const storeChain = chainStore(db);
  const held = db.prepare("SELECT set_id FROM memory_output_roots WHERE thread_id=? AND message_id=?");
  const addRoot = db.prepare("INSERT INTO memory_output_roots(thread_id,message_id,set_id) VALUES(?,?,?)");
  const setRoot = db.prepare("UPDATE memory_output_roots SET set_id=? WHERE thread_id=? AND message_id=?");
  let finished = repairedThreads.get(db);
  if (!finished) repairedThreads.set(db, finished = new Set());
  let handled = 0;
  // threads finished by an earlier, interrupted run count as done from the first report
  for (const thread of threads) if (threadRepairRecorded(db, thread)) { finished.add(thread); handled++; }
  // `fraction` (0..1) is how far into the current thread the work is: a thread that is one long conversation still moves the note
  const report = (fraction = 0) => { try { options.onProgress?.({ done: handled + Math.min(0.999, Math.max(0, fraction)), total: threads.length }); } catch { /* a status write never stops the repair */ } };
  if (threads.length) report();
  const sliceMs = options.sliceMs ?? LINEAGE_CHECKPOINT_MS;
  for (const thread of threads) {
    if (threadRepairRecorded(db, thread)) continue;
    if (options.deadline !== undefined && (options.now ?? Date.now)() >= options.deadline) { done.unfinished = true; return done; }
    // starting the transaction can meet another connection's lock; in the background that is waited out, not raised
    const begin = function* (): Generator<"commit" | "busy", void> {
      for (;;) {
        try { db.exec("BEGIN IMMEDIATE"); return; }
        catch (error) { if (!options.waitBusy || !lockedForRepair(error)) throw error; yield "busy"; }
      }
    };
    yield* begin();
    // Every bounded batch of a long thread (a batch of items, once enough time has passed) is committed: the sets and the replies' rows written so far are idempotent (a set's id is
    // derived from its parent and its member, a reply row only ever widens to the same target), so a repair killed mid-thread resumes
    // by finding them in place. The thread's own finished-row is written only with the last batch.
    let committedAt = Date.now();
    const cycle = function* (): Generator<"commit" | "busy", void> {
      if (Date.now() - committedAt < sliceMs) return;
      db.exec("COMMIT");
      yield "commit";
      yield* begin();
      committedAt = Date.now();
    };
    try {
      const context: LineageContext = options.stats ? { stats: options.stats } : {};
      // the thread's size for the note comes from the walk's own read of its outputs, not from a count over them first
      const outputsInThread = () => context.outputs || 1;
      let built = 0, index = 0, wantedSize = 1, building = true;
      const roots = legacyReplyRootsSteps(db, thread, { context });
      let wanted: Map<string, string>;
      for (;;) {
        const step = roots.next();
        if (step.done) { wanted = step.value; break; }
        if (step.value === "tick") report(0.5 * Math.min(1, (built += 256) / outputsInThread()));
        yield* cycle();
      }
      building = false; wantedSize = wanted.size;
      const readers = lineageReaders(db);
      for (const [id, target] of wanted) {
        const row = held.get(thread, id);
        if (!row) { addRoot.run(thread, id, target); done.widened++; }
        else {
          const have = String(row.set_id);
          if (have !== target && have !== "") {
            let next = target;
            if (target !== "") {
              const cached = merged.get(`${have}\u0000${target}`);
              if (cached !== undefined) next = cached;
              else {
                const size = context.size?.(target);
                let missing: Set<string> | null | undefined;
                if (size === undefined) missing = undefined;
                else {
                  const walk = missingFrom(readers, have, target, context);
                  for (;;) {
                    const step = walk.next();
                    if (step.done) { missing = step.value; break; }
                    report(0.5 + 0.5 * index / wantedSize);
                    yield* cycle();
                  }
                }
                if (missing === undefined) {
                  // not a set this call built: the two are read and joined (bounded by the legacy forms that reach here)
                  const a = rootSetMembers(db, have), b = rootSetMembers(db, target);
                  // a set that cannot be read is unprovable: the reply is withheld
                  next = a && b ? storeRootSet(db, new Set([...a, ...b])) : "";
                } else if (missing === null) next = "";
                else if (!missing.size) next = target;
                else {
                  // what the reply held beyond its proven chain, stored as links of at most CHAIN_PIECE members each, with the loop handed back
                  // between links: one link is one small write, never a whole set in one savepoint (r8 Fable #4)
                  const added = [...missing].sort();
                  let base = target, baseSize = size!;
                  for (let at = 0; at < added.length; at += CHAIN_PIECE) {
                    const piece = added.slice(at, at + CHAIN_PIECE);
                    base = storeChain(base, baseSize, piece); baseSize += piece.length;
                    if (at + CHAIN_PIECE < added.length) yield* cycle();
                  }
                  next = base;
                }
                merged.set(`${have}\u0000${target}`, next);
              }
            }
            if (next !== have) { setRoot.run(next, thread, id); done.widened++; }
          }
        }
        if (++index % 256 === 0) report(0.5 + 0.5 * index / wantedSize);
        if (index % LINEAGE_BATCH === 0) yield* cycle();
      }
      void building;
      db.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 0, 0)").run(`${REPAIR_THREAD_PREFIX}${thread}`);
      db.exec("COMMIT");
    } catch (error) { if (db.isTransaction) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } } throw error; }
    done.threads++; handled++;
    finished.add(thread);
    report();
    // a thread is a natural place to hand the loop back
    if (options.waitBusy) yield "commit";
  }
  // Finished: the marker when a scope can hold it, else the file's own record (a scope-less file has nowhere to put the marker).
  const scope = db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()?.id;
  if (scope) db.prepare("INSERT OR IGNORE INTO memory_scope_bindings VALUES(?,?,'system','lineage-backfill',0,'granted',?)").run(LINEAGE_REPAIR_MARKER, scope, JSON.stringify({ done: true }));
  else db.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES (?, 1, 0, 0)").run(REPAIR_FILE_DONE);
  db.prepare("DELETE FROM transcript_index_state WHERE name LIKE ?").run(`${REPAIR_THREAD_PREFIX}%`);
  return done;
}
export const MEMORY_SCHEMA_VERSION = 16;
const SHAPE_MARKER = "memory-shape-check";
/** The frozen v2 text (0.1.54 to 0.1.60), for validation and the v3 -> v2 inverse. */
export const MEMORY_SCHEMA_V2 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=2)") + LEARNING_SCHEMA;
export const MEMORY_SCHEMA_V3 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=3)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA;
/** The frozen v4 text (0.1.62 development), for validation and the v5 -> v4 inverse. */
export const MEMORY_SCHEMA_V4 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=4)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA_V4;
/** The frozen v5 text (0.1.62 to the 1.0 merge), for validation and the v6 -> v5 inverse. */
export const MEMORY_SCHEMA_V5 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=5)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA;
/** The frozen v6 text (1.0.0 and 1.0.1), for validation and the v7 -> v6 inverse. */
export const MEMORY_SCHEMA_V6 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=6)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA + LINEAGE_SCHEMA_V6;
/** The frozen v7 text (1.0.2 development before lane D), for validation and the v8 -> v7 inverse. */
export const MEMORY_SCHEMA_V7 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=7)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA + LINEAGE_SCHEMA;
/** The frozen v8 text (1.0.2 development before the open-turns table), for validation and the v9 -> v8 inverse. */
export const MEMORY_SCHEMA_V8 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=8)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA + LINEAGE_SCHEMA + REVOCATION_INDEX_SCHEMA;
/** The frozen v9 text (the 1.0.2 RC before write-time lineage), for validation and the v10 -> v9 inverse. */
export const MEMORY_SCHEMA_V9 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=9)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA + LINEAGE_SCHEMA + REVOCATION_INDEX_SCHEMA + OPEN_TURNS_SCHEMA;
/** The frozen v10 text (1.0.2), for validation and the v11 -> v10 inverse. */
export const MEMORY_SCHEMA_V10 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=10)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA + LINEAGE_SCHEMA + REVOCATION_INDEX_SCHEMA + OPEN_TURNS_SCHEMA + WRITETIME_SCHEMA;
/** v11 (1.0.3, int/1.0.3 efe026b90) changes no table: the learning settings move to v3 there. Frozen here for the v12 -> v11 inverse. */
export const MEMORY_SCHEMA_V11 = MEMORY_SCHEMA_V10.replace("CHECK(schema_version=10)", "CHECK(schema_version=11)");
/** v12 (1.0.3 lineage S6): the door epoch (rules 25, 27). Frozen here (1.0.3 to 1.0.6) for the v13 -> v12 inverse. */
export const MEMORY_SCHEMA_V12 = MEMORY_SCHEMA_V1.replace("CHECK(schema_version=1)", "CHECK(schema_version=12)") + LEARNING_SCHEMA + OUTPUT_INDEX_SCHEMA + LEDGER_SCHEMA + BOT_LEARNING_SCHEMA + LINEAGE_SCHEMA + REVOCATION_INDEX_SCHEMA + OPEN_TURNS_SCHEMA + WRITETIME_SCHEMA_V12;
/** v13 (1.0.7 memory-recall-hydration): the source created-lsn stamps (SOURCE_LSN_SCHEMA). */
export const MEMORY_SCHEMA_V13 = MEMORY_SCHEMA_V12.replace("CHECK(schema_version=12)", "CHECK(schema_version=13)") + SOURCE_LSN_SCHEMA;
/** v14 (1.0.23, frozen here for the v15 -> v14 inverse): the deny rule's explicit-mark and seed tables replace the four 1.0.22 mark and queue tables (deny-rule-schema.ts). */
export const MEMORY_SCHEMA_V14 = denyRuleSchemaText(MEMORY_SCHEMA_V13).replace("CHECK(schema_version=13)", "CHECK(schema_version=14)");
/** v15 (1.0.24 warm engine, stacked on the shared 1.0.23 v14, WARM r3.5 SCHEMA FINAL, design :1646): memory_deny_pending takes written_lsn (the one slot of the transaction that
 * wrote the row; NULL on every row an older build wrote, stamped at the next writable open), late_attach (C-R7 ORIGIN row), origin_lsn (the
 * origin's W, NULL unless origin) and late_hold (C-R7 CLOSURE row, F2); and four indexes: the slot index (C-R2b K1 and probe i), the
 * partial unstamped index (C-R4), the partial live-job index (C-R2b K2) and the partial late index (P)/(b')(2). REMOVED (r5, MAIN "redesign
 * that removes" after 3 review rounds; FABLE/OPUS H2): memory_deny_pending_scope.late_hold, memory_thread_no.last_owner_turn_at and the
 * memory_revoke_late_walk table had no production writer (their SCOPE writers wait on the open design question), so v15 does not ship
 * them: memory_deny_pending_scope and memory_thread_no keep the shared v14 text and are not rebuilt.
 * Made from this text on a new file and rebuilt from it on an upgrade (V15_UP_PRE / V15_UP_COPY), so the stored sql of the two paths is one
 * text; the down step drops every one of them (V15_DOWN_PRE / V15_DOWN_COPY). */
const V14_PENDING = `CREATE TABLE IF NOT EXISTS memory_deny_pending (thread_id TEXT NOT NULL, since_lsn INTEGER NOT NULL, revoke_id INTEGER NOT NULL,
 PRIMARY KEY(thread_id,since_lsn,revoke_id)) WITHOUT ROWID;`;
const V15_PENDING = `CREATE TABLE IF NOT EXISTS memory_deny_pending (thread_id TEXT NOT NULL, since_lsn INTEGER NOT NULL, revoke_id INTEGER NOT NULL,
 written_lsn INTEGER, late_attach INTEGER NOT NULL DEFAULT 0 CHECK(late_attach IN (0,1)), origin_lsn INTEGER,
 late_hold INTEGER NOT NULL DEFAULT 0 CHECK(late_hold IN (0,1)), PRIMARY KEY(thread_id,since_lsn,revoke_id)) WITHOUT ROWID;`;
export const V15_INDEXES = ["memory_deny_pending_unstamped", "memory_deny_pending_late"] as const;
/** Indexes an earlier v15 draft made (no production query names them; each cost one WAL frame in every marker slice, which put the idle drain's
 * first minute over the io watchdog's budget: io-budget-revoke-pace M3). No path makes them; the down step still drops them from a draft file. */
export const V15_DROPPED_INDEXES = ["memory_deny_pending_written", "memory_revoke_jobs_live_started"] as const;
/** @deprecated name kept for the round-1 witnesses: the v14 index list. */
export const V15_PENDING_INDEXES = V15_INDEXES;
/** Every v14 column a v13 file does not have, by table (W-C8 (3') asserts each one gone after the down step). */
export const V15_COLUMNS = { memory_deny_pending: ["written_lsn", "late_attach", "origin_lsn", "late_hold"] } as const;
/** The v15 objects r5 removed (no production writer): absent from every v15 file, made by no path. */
export const V15_REMOVED = { columns: { memory_deny_pending_scope: ["late_hold"], memory_thread_no: ["last_owner_turn_at"] }, objects: ["memory_revoke_late_walk", "memory_thread_no_owner_turn"] } as const;
const V15_SCHEMA = `
CREATE INDEX IF NOT EXISTS memory_deny_pending_unstamped ON memory_deny_pending(written_lsn) WHERE written_lsn IS NULL;
CREATE INDEX IF NOT EXISTS memory_deny_pending_late ON memory_deny_pending(thread_id,revoke_id,since_lsn) WHERE late_attach = 1 OR late_hold = 1;
`;
/** Drops the V15_DROPPED_INDEXES a draft v15 file still holds (one read of the schema table; a drop only when one is there). */
function dropDraftIndexes(db: DatabaseSync): void {
  for (const name of V15_DROPPED_INDEXES) if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?").get(name)) db.exec(`DROP INDEX IF EXISTS ${name};`);
}
/** The frozen v15 text (1.0.24 and 1.0.25, 685e4130ed), for validation and the v16 -> v15 inverse. */
export const MEMORY_SCHEMA_V15 = (() => {
  let text = MEMORY_SCHEMA_V14.replace("CHECK(schema_version=14)", "CHECK(schema_version=15)");
  for (const [from, to] of [[V14_PENDING, V15_PENDING]] as const) {
    if (text.split(from).length !== 2) throw new Error("MEMORY_SCHEMA_V15_TEXT");
    text = text.replace(from, to);
  }
  if (!text.includes("CHECK(schema_version=15)")) throw new Error("MEMORY_SCHEMA_V15_TEXT");
  return text + V15_SCHEMA;
})();
/** v16 (1.0.26, MAIN-RULING :33312): only the two refs triggers change (V16_REFS_TRIGGERS: a receipt keeps its refs rows when it is revoked,
 * plus the MALFORMED_REF rows); no table changes. An upgrade drops and makes the two triggers and rebuilds the refs in the background
 * (revocation-index.ts); the down step puts the v15 triggers back and removes the rows v15 does not hold. */
export const MEMORY_SCHEMA = (() => {
  const text = MEMORY_SCHEMA_V15.replace("CHECK(schema_version=15)", "CHECK(schema_version=16)");
  if (text.split(V15_REFS_TRIGGERS).length !== 2 || !text.includes("CHECK(schema_version=16)")) throw new Error("MEMORY_SCHEMA_V16_TEXT");
  return text.replace(V15_REFS_TRIGGERS, V16_REFS_TRIGGERS);
})();
const V16_REFS_TRIGGER_NAMES = ["memory_disclosure_refs_insert", "memory_disclosure_refs_update"] as const;
const dropRefsTriggers = (db: DatabaseSync) => db.exec(V16_REFS_TRIGGER_NAMES.map(name => `DROP TRIGGER IF EXISTS ${name};`).join(" "));
/** The rebuilt table, with the indexes the older text makes on them (an index keeps its name across a RENAME, so CREATE INDEX IF
 * NOT EXISTS would skip it: they are dropped first and made again by the schema text). */
const V15_REBUILT = [
  { table: "memory_deny_pending", columns: "thread_id,since_lsn,revoke_id", indexes: ["memory_deny_pending_revoke"] },
] as const;
/** v10..v14 -> v15, before the schema text: the rebuilt table steps aside. */
const V15_UP_PRE = V15_REBUILT.map(({ table, indexes }) => `${indexes.map(name => `DROP INDEX IF EXISTS ${name};`).join(" ")} ALTER TABLE ${table} RENAME TO ${table}_v13;`).join("\n");
/** v10..v13 -> v14, after the schema text: every row comes over with the v14 defaults (written_lsn NULL = unstamped, late flags 0, no owner
 * turn time); stampUnwrittenPending runs next. */
const V15_UP_COPY = V15_REBUILT.map(({ table, columns }) => `INSERT INTO ${table}(${columns}) SELECT ${columns} FROM ${table}_v13; DROP TABLE ${table}_v13;`).join("\n");
/** v15 -> v14, before the older text: the four v15 indexes go and the rebuilt table steps aside (WARM C-R4: the slots
 * are dropped, so the next v14 open stamps every row an older build may have re-written with one fresh slot). */
const V15_DOWN_PRE = `${[...V15_INDEXES, ...V15_DROPPED_INDEXES].map(name => `DROP INDEX IF EXISTS ${name};`).join(" ")}
${V15_REBUILT.map(({ table, indexes }) => `${indexes.map(name => `DROP INDEX IF EXISTS ${name};`).join(" ")} ALTER TABLE ${table} RENAME TO ${table}_v14;`).join("\n")}`;
/** Before a v14 step renames a rebuilt table: this handle's TEMP triggers that name it go first. SQLite rewrites a TEMP trigger's text to
 * the renamed table, so one ON another table (window-summary.ts mem_c_ws_job_i reads memory_deny_pending in its WHEN) keeps naming the
 * _v13/_v14 copy after the copy step drops it, and the next ALTER of the step fails on it. Every owner re-arms its own triggers or fails
 * closed on a missing one (window-summary.ts armed, revoke-wake.ts pinned), so dropping them here never widens what a reader sees. */
function dropTempTriggersNamingRebuilt(db: DatabaseSync): void {
  const names = V15_REBUILT.map(({ table }) => table);
  const rows = db.prepare("SELECT name, sql FROM temp.sqlite_master WHERE type='trigger'").all() as Array<{ name: string; sql: string | null }>;
  for (const { name, sql } of rows) {
    const text = String(sql ?? "").toLowerCase();
    if (names.some(table => new RegExp(`\\b${table}\\b`).test(text))) db.exec(`DROP TRIGGER IF EXISTS temp."${name.replaceAll('"', '""')}";`);
  }
}
const V15_DOWN_COPY = V15_REBUILT.map(({ table, columns }) => `INSERT INTO ${table}(${columns}) SELECT ${columns} FROM ${table}_v14; DROP TABLE ${table}_v14;`).join("\n");
/** WARM C-R4 [R3.3-A4] UNFINISHED LATE WORK ON DOWNGRADE: the late work a v13 file cannot carry (a late_attach or late_hold row on the
 * pending table, a frontier node or flow item carrying lateCap / late, or a V13_GATE row). Read-only, on
 * the v14 objects only (a v13 file has none: false). The downgrade preflight and downgradeMemorySchema refuse with DOWNGRADE_WORK_PENDING
 * while it is true. */
export const V13_GATE_REVOKE_ID = -3;
export function lateWorkPending(db: DatabaseSync): boolean {
  const has = (sql: string) => Boolean(db.prepare(sql).get());
  const column = (table: string, name: string) => db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === name);
  if (column("memory_deny_pending", "late_attach") && has("SELECT 1 FROM memory_deny_pending WHERE late_attach=1 OR late_hold=1 OR revoke_id=" + V13_GATE_REVOKE_ID + " LIMIT 1")) return true;
  if (column("memory_deny_pending", "late_attach") && has("SELECT 1 FROM memory_deny_pending_scope WHERE revoke_id=" + V13_GATE_REVOKE_ID + " LIMIT 1")) return true;
  if (has("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_revoke_frontier'")
    && has("SELECT 1 FROM memory_revoke_frontier WHERE json_valid(node) AND (json_type(node,'$.node.lateCap') IS NOT NULL OR json_type(node,'$.lateCap') IS NOT NULL OR json_type(node,'$.late') IS NOT NULL) LIMIT 1")) return true;
  return false;
}
/** The DOWNGRADE_WORK_PENDING refusal of [R3.3-A4]/[R3.4-M3] (installation-app-schema-downgrade.ts DOWNGRADE_WORK_PENDING, the same code and
 * shape as its precedents): the owner sees the existing sentence for that code; the file stays v14 and its marker drains the late work. */
export function assertNoLateMemoryWork(db: DatabaseSync): void {
  if (lateWorkPending(db)) throw Object.assign(new Error("DOWNGRADE_WORK_PENDING"), { code: "DOWNGRADE_WORK_PENDING" });
}
/** WARM C-R4 START-UP STAMP: at a writable open, in the caller's transaction, after activateRevokesAtUpgrade: one probe on the partial
 * unstamped index; only when an unstamped row exists, ONE slot is taken and every unstamped row gets it (the partial index drives the
 * update). Every such row was written before the slot, so it is an upper bound of its write. No scan and no slot on a clean open. */
export function stampUnwrittenPending(db: DatabaseSync): number | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_lsn'").get()) return null;
  if (!db.prepare("SELECT 1 FROM memory_deny_pending WHERE written_lsn IS NULL LIMIT 1").get()) return null;
  const row = db.prepare("UPDATE memory_lsn SET next=next+1 WHERE id=1 RETURNING next-1 AS lsn").get();
  if (!row) throw new Error("INVALID_MEMORY_LINEAGE_META: memory_lsn has no counter");
  const slot = Number(row.lsn);
  db.prepare("UPDATE memory_deny_pending SET written_lsn=? WHERE written_lsn IS NULL").run(slot);
  return slot;
}
const SCHEMA_TEXT: Record<number, string> = { 1: MEMORY_SCHEMA_V1, 2: MEMORY_SCHEMA_V2, 3: MEMORY_SCHEMA_V3, 4: MEMORY_SCHEMA_V4, 5: MEMORY_SCHEMA_V5, 6: MEMORY_SCHEMA_V6, 7: MEMORY_SCHEMA_V7, 8: MEMORY_SCHEMA_V8, 9: MEMORY_SCHEMA_V9, 10: MEMORY_SCHEMA_V10, 11: MEMORY_SCHEMA_V11, 12: MEMORY_SCHEMA_V12, 13: MEMORY_SCHEMA_V13, 14: MEMORY_SCHEMA_V14, 15: MEMORY_SCHEMA_V15, 16: MEMORY_SCHEMA };
/** The kinds the search index never holds (the PIP kinds, pip-kinds.ts, frozen here because an index definition cannot follow a list
 * that changes: owner-tail.test.ts proves the two equal), and the checkpoint versions that are no longer the live one. */
export const OWNER_TAIL_KIND_LIST = ["continuity-brief", "commitment", "self-trait", "relation", "pip-proposal", "pip-counter", "concern", "episode"] as const;
const ownerTailKinds = (row: string) => `(${row}kind IN (${OWNER_TAIL_KIND_LIST.map(kind => `'${kind}'`).join(",")}) OR (${row}kind='checkpoint' AND ${row}state!='active'))`;
export const OWNER_TAIL_KINDS_SQL = ownerTailKinds("");
/** 1.0.2 msearch2: owner search reads the rows the search index never holds (the PIP kinds and the rolled checkpoint versions) through
 * this small derived table, newest first, however many ordinary records the memory holds, so whether it saw all of them is a bounded
 * count and not a guess from the size of the table. Triggers keep it for every record written, changed or deleted from the moment it
 * exists; the records already there are added by a sliced background backfill (owner-tail-index.ts) that never holds the writers, and
 * `memory_owner_tail_build` says how far it got (ready, or the record key it continues after). Making the table and its triggers reads
 * no record, so it is cheap at any size. It is derived: a v8 file may lack it (the validator accepts all of it or none of it, and the
 * search falls back to the newest records and says so until the backfill is ready), and a downgrade drops it. */
export const OWNER_TAIL_TABLE = "memory_owner_tail";
export const OWNER_TAIL_BUILD = "memory_owner_tail_build";
export const OWNER_TAIL_SCHEMA = `CREATE TABLE IF NOT EXISTS ${OWNER_TAIL_TABLE} (created_at INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL,
 PRIMARY KEY(created_at,record_id,record_version)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS ${OWNER_TAIL_BUILD} (id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL CHECK(ready IN (0,1)), cursor_id TEXT, cursor_version INTEGER);
CREATE TRIGGER IF NOT EXISTS memory_owner_tail_insert AFTER INSERT ON memory_records WHEN ${ownerTailKinds("NEW.")} BEGIN
 INSERT OR IGNORE INTO ${OWNER_TAIL_TABLE} VALUES(NEW.created_at,NEW.id,NEW.version); END;
CREATE TRIGGER IF NOT EXISTS memory_owner_tail_update AFTER UPDATE ON memory_records BEGIN
 DELETE FROM ${OWNER_TAIL_TABLE} WHERE created_at=OLD.created_at AND record_id=OLD.id AND record_version=OLD.version;
 INSERT OR IGNORE INTO ${OWNER_TAIL_TABLE} SELECT NEW.created_at,NEW.id,NEW.version WHERE ${ownerTailKinds("NEW.")}; END;
CREATE TRIGGER IF NOT EXISTS memory_owner_tail_delete AFTER DELETE ON memory_records BEGIN
 DELETE FROM ${OWNER_TAIL_TABLE} WHERE created_at=OLD.created_at AND record_id=OLD.id AND record_version=OLD.version; END;`;
const OWNER_TAIL_NAMES = [OWNER_TAIL_TABLE, OWNER_TAIL_BUILD, "memory_owner_tail_insert", "memory_owner_tail_update", "memory_owner_tail_delete"];
const OWNER_TAIL_DROP = `DROP TRIGGER IF EXISTS memory_owner_tail_insert; DROP TRIGGER IF EXISTS memory_owner_tail_update; DROP TRIGGER IF EXISTS memory_owner_tail_delete;
 DROP TABLE IF EXISTS ${OWNER_TAIL_TABLE}; DROP TABLE IF EXISTS ${OWNER_TAIL_BUILD};`;
/** The partial index an earlier 1.0.2 development build made instead (built under the writer gate). Accepted as found, dropped by the
 * backfill once the table is ready, and by a downgrade. */
export const LEGACY_OWNER_TAIL_INDEX = "memory_records_owner_tail";
export const LEGACY_OWNER_TAIL_INDEX_SQL = `CREATE INDEX ${LEGACY_OWNER_TAIL_INDEX} ON memory_records(created_at) WHERE ${OWNER_TAIL_KINDS_SQL}`;
/** Drops the owner-tail table, its triggers and its build row (a downgrade does the same; tests use it to stand for a file made before it). */
export function dropOwnerTail(db: DatabaseSync): void { db.exec(OWNER_TAIL_DROP); }
/** Whether the owner-tail table is there and its backfill is done (owner search reads it only then). */
export function ownerTailReady(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name=?").get(OWNER_TAIL_BUILD)) return false;
  return Number(db.prepare(`SELECT ready FROM ${OWNER_TAIL_BUILD} WHERE id=1`).get()?.ready ?? 0) === 1;
}
/** Whether the owner-tail table and its triggers are there (built or still filling). */
export function ownerTailPresent(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name=?").get(OWNER_TAIL_BUILD) !== undefined;
}
let ownerTailRows: Map<string, SchemaRow> | undefined;
function expectedOwnerTailRows(): Map<string, SchemaRow> {
  if (ownerTailRows) return ownerTailRows;
  const db = openSqlite(":memory:");
  try {
    db.exec(MEMORY_SCHEMA); db.exec(OWNER_TAIL_SCHEMA); db.exec(LEGACY_OWNER_TAIL_INDEX_SQL);
    const rows = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all() as SchemaRow[];
    return ownerTailRows = new Map(rows.filter(row => OWNER_TAIL_NAMES.includes(row.name) || row.name === LEGACY_OWNER_TAIL_INDEX).map(row => [row.name, row]));
  } finally { db.close(); }
}

/** 1.0.3 lane 2 (LANE2-MEMORY-DESIGN r3, 2.6): one integer age key per record, `created_at * 2048 + ordinal`, held by a derived
 * table beside memory_records (whose SQL does not change: the 19 positional inserts stay as they are). Newest first is `age_key DESC`
 * everywhere (browse, search, every view), and the search index stores each record's FTS row at `rowid = age_key`, so the index walks
 * in age order natively. Made empty at open (a schema change of a few pages, no record read), kept by triggers from then on, filled
 * for the records already there by a sliced background backfill (record-keys.ts) that records its place in `memory_record_keys_build`.
 * Derived: accepted by the validator all-or-none with its exact text on a v10 file, never carried by a backup, dropped by the
 * "prepare for an older version" step (downgradeMemorySchema to 10), rebuilt at the next open.
 *
 * Allocation (r3.1): base = created_at*2048, top = base+2047, span = base+131072. The first rule that applies:
 *  1. the own window has room: max(age_key)+1 over [base, top] when that max is below top;
 *  2. the own window is empty: base;
 *  3. the own window is full: a free key above top inside the span: top+1 when free, else one above the span's highest key while
 *     that is below the span's end (one probe: a flood of records in one millisecond is keyed in time proportional to its length, not
 *     its square, and sorts after the records of the next 64 ms that were already there, the imprecision r2.2 states), else the
 *     first gap, found by an ordered walk that stops at it; none free raises MEMORY_AGE_KEY_WINDOW (131,072 records inside one
 *     64 ms span).
 * The backfill uses rules 1 to 3 with rule 3 as the gap walk alone, unbounded above (never one above the highest key of the file,
 * which would put an old record after the newest), so history always completes; record-keys.ts keys a same-millisecond run in a
 * line by taking the next key up when it is free. Domain: created_at in
 * [0, 4398046511040] ((created_at+64)*2048 <= 2^53, so every key of the span is a safe JS integer); outside it the insert raises
 * MEMORY_CREATED_AT_RANGE. A record whose created_at changes (only tests backdate one) is keyed again at its new place. */
export const RECORD_KEYS_TABLE = "memory_record_keys";
export const RECORD_KEYS_BUILD = "memory_record_keys_build";
export const AGE_KEY_WINDOW = 2048;
export const AGE_KEY_SPAN = AGE_KEY_WINDOW * 64;
export const CREATED_AT_MAX = 4398046511040;
export const AGE_KEY_MAX = Number.MAX_SAFE_INTEGER;
/** The SQL expression that allocates the age key of a record whose created_at is `at` (an expression), by the rules above. */
export function ageKeyAllocationSql(at: string, bounded: boolean): string {
  const base = `(CAST(${at} AS INTEGER)*${AGE_KEY_WINDOW})`, top = `(${base}+${AGE_KEY_WINDOW - 1})`, span = `(${base}+${AGE_KEY_SPAN})`;
  const K = RECORD_KEYS_TABLE;
  return `CASE WHEN NOT EXISTS(SELECT 1 FROM ${K} WHERE age_key BETWEEN ${base} AND ${top}) THEN ${base}
 WHEN NOT EXISTS(SELECT 1 FROM ${K} WHERE age_key=${top}) THEN (SELECT max(age_key)+1 FROM ${K} WHERE age_key BETWEEN ${base} AND ${top})
 WHEN NOT EXISTS(SELECT 1 FROM ${K} WHERE age_key=${top}+1) THEN ${top}+1${bounded ? `
 WHEN (SELECT max(age_key) FROM ${K} WHERE age_key>${top} AND age_key<${span}) < ${span}-1 THEN (SELECT max(age_key)+1 FROM ${K} WHERE age_key>${top} AND age_key<${span})` : ""}
 ELSE (SELECT a.age_key+1 FROM ${K} a WHERE a.age_key>${top}${bounded ? ` AND a.age_key<${span}-1` : ""} AND NOT EXISTS(SELECT 1 FROM ${K} b WHERE b.age_key=a.age_key+1) ORDER BY a.age_key LIMIT 1) END`;
}
const keyColumns = (row: string) => `${row}id,${row}version,${row}scope_id,${row}state,${row}owner_pinned,${row}kind`;
export const RECORD_KEYS_SCHEMA = `CREATE TABLE IF NOT EXISTS ${RECORD_KEYS_TABLE} (record_id TEXT NOT NULL, record_version INTEGER NOT NULL, scope_id TEXT NOT NULL,
 state TEXT NOT NULL, owner_pinned INTEGER NOT NULL, kind TEXT NOT NULL, age_key INTEGER NOT NULL CHECK(age_key BETWEEN 0 AND ${AGE_KEY_MAX}),
 PRIMARY KEY(record_id,record_version)) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS memory_record_keys_age ON ${RECORD_KEYS_TABLE}(age_key);
CREATE INDEX IF NOT EXISTS memory_record_keys_scope ON ${RECORD_KEYS_TABLE}(scope_id,state,age_key);
CREATE INDEX IF NOT EXISTS memory_record_keys_state ON ${RECORD_KEYS_TABLE}(state,age_key);
CREATE INDEX IF NOT EXISTS memory_record_keys_kind ON ${RECORD_KEYS_TABLE}(kind,state,age_key);
CREATE INDEX IF NOT EXISTS memory_record_keys_pinned ON ${RECORD_KEYS_TABLE}(owner_pinned,state,age_key);
CREATE TABLE IF NOT EXISTS ${RECORD_KEYS_BUILD} (id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL CHECK(ready IN (0,1)), cursor_rowid INTEGER NOT NULL DEFAULT 0);
CREATE TRIGGER IF NOT EXISTS memory_record_keys_insert AFTER INSERT ON memory_records BEGIN
 SELECT RAISE(ABORT,'MEMORY_CREATED_AT_RANGE') WHERE NEW.created_at<0 OR NEW.created_at>${CREATED_AT_MAX};
 INSERT INTO ${RECORD_KEYS_TABLE} VALUES(${keyColumns("NEW.")},COALESCE(${ageKeyAllocationSql("NEW.created_at", true)},(SELECT RAISE(ABORT,'MEMORY_AGE_KEY_WINDOW')))); END;
CREATE TRIGGER IF NOT EXISTS memory_record_keys_update AFTER UPDATE ON memory_records WHEN NEW.created_at IS OLD.created_at BEGIN
 UPDATE ${RECORD_KEYS_TABLE} SET scope_id=NEW.scope_id,state=NEW.state,owner_pinned=NEW.owner_pinned,kind=NEW.kind WHERE record_id=NEW.id AND record_version=NEW.version; END;
CREATE TRIGGER IF NOT EXISTS memory_record_keys_rekey AFTER UPDATE OF created_at ON memory_records WHEN NEW.created_at IS NOT OLD.created_at BEGIN
 SELECT RAISE(ABORT,'MEMORY_CREATED_AT_RANGE') WHERE NEW.created_at<0 OR NEW.created_at>${CREATED_AT_MAX};
 DELETE FROM ${RECORD_KEYS_TABLE} WHERE record_id=OLD.id AND record_version=OLD.version;
 INSERT INTO ${RECORD_KEYS_TABLE} VALUES(${keyColumns("NEW.")},COALESCE(${ageKeyAllocationSql("NEW.created_at", true)},(SELECT RAISE(ABORT,'MEMORY_AGE_KEY_WINDOW')))); END;
CREATE TRIGGER IF NOT EXISTS memory_record_keys_delete AFTER DELETE ON memory_records BEGIN
 DELETE FROM ${RECORD_KEYS_TABLE} WHERE record_id=OLD.id AND record_version=OLD.version; END;`;
export const RECORD_KEYS_NAMES = [RECORD_KEYS_TABLE, RECORD_KEYS_BUILD, "memory_record_keys_age", "memory_record_keys_scope", "memory_record_keys_state", "memory_record_keys_kind", "memory_record_keys_pinned",
  "memory_record_keys_insert", "memory_record_keys_update", "memory_record_keys_rekey", "memory_record_keys_delete"];
/** The progress table of the past-chats build (2.1, M2): one row per thread listed, in the main database beside the key table. */
export const BACKFILL_THREADS_TABLE = "memory_backfill_threads";
export const BACKFILL_THREADS_SCHEMA = `CREATE TABLE IF NOT EXISTS ${BACKFILL_THREADS_TABLE} (thread_id TEXT PRIMARY KEY NOT NULL, last_message_id TEXT, listed INTEGER NOT NULL DEFAULT 0,
 queued INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;`;
/** 1.0.3 lane 2, item 2.3 (LANE2-MEMORY-DESIGN r2.7): a durable mirror of the identity counter of provenance-stamp.ts. The temp counter there
 * is per connection, so a fresh process (or another connection's commit) could not tell whether the identity set it last computed still
 * holds, and every procedural skill was withheld (PROCEDURE_EVIDENCE_REVOKED) while the set was recomputed off thread with the identity
 * indexes deferred at startup. These permanent triggers move `memory_identity_stamp.n` on exactly the writes the temp triggers count
 * (an identity record, its details or its evidence: a primary-key probe each), from any connection; `memory_identity_allow` keeps the
 * last computed set with the `n` it was computed under, so a start, or a check after an unrelated commit, serves it as long as `n`
 * has not moved. Derived, with the key table: dropped by the downgrade step, made again at the next open (n starts at 0, no set). */
export const IDENTITY_STAMP_TABLE = "memory_identity_stamp";
export const IDENTITY_ALLOW_TABLE = "memory_identity_allow";
const identityStampBump = `UPDATE ${IDENTITY_STAMP_TABLE} SET n=n+1`;
const isIdentityRow = (id: string, version: string) => `(EXISTS(SELECT 1 FROM memory_records WHERE id=${id} AND version=${version} AND kind='character-canon') OR EXISTS(SELECT 1 FROM memory_record_details WHERE record_id=${id} AND record_version=${version} AND partition='identity'))`;
export const IDENTITY_STAMP_SCHEMA = `CREATE TABLE IF NOT EXISTS ${IDENTITY_STAMP_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ${IDENTITY_ALLOW_TABLE} (id INTEGER PRIMARY KEY CHECK(id=1), stamp INTEGER NOT NULL, ids_json TEXT NOT NULL, computed_at INTEGER NOT NULL);
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_records_i AFTER INSERT ON memory_records
 WHEN NEW.kind='character-canon' OR ${isIdentityRow("NEW.id", "NEW.version")} BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_records_u AFTER UPDATE ON memory_records
 WHEN OLD.kind='character-canon' OR NEW.kind='character-canon' OR ${isIdentityRow("OLD.id", "OLD.version")} OR ${isIdentityRow("NEW.id", "NEW.version")} BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_records_d AFTER DELETE ON memory_records
 WHEN OLD.kind='character-canon' OR ${isIdentityRow("OLD.id", "OLD.version")} BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_details_i AFTER INSERT ON memory_record_details
 WHEN NEW.partition='identity' BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_details_u AFTER UPDATE ON memory_record_details
 WHEN OLD.partition='identity' OR NEW.partition='identity' OR OLD.record_id IS NOT NEW.record_id OR OLD.record_version IS NOT NEW.record_version BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_details_d AFTER DELETE ON memory_record_details
 WHEN OLD.partition='identity' BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_evidence_i AFTER INSERT ON memory_evidence
 WHEN ${isIdentityRow("NEW.record_id", "NEW.record_version")} BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_evidence_u AFTER UPDATE ON memory_evidence
 WHEN ${isIdentityRow("OLD.record_id", "OLD.record_version")} OR ${isIdentityRow("NEW.record_id", "NEW.record_version")} BEGIN ${identityStampBump}; END;
CREATE TRIGGER IF NOT EXISTS memory_identity_stamp_evidence_d AFTER DELETE ON memory_evidence
 WHEN ${isIdentityRow("OLD.record_id", "OLD.record_version")} BEGIN ${identityStampBump}; END;`;
export const IDENTITY_STAMP_NAMES = [IDENTITY_STAMP_TABLE, IDENTITY_ALLOW_TABLE, "memory_identity_stamp_records_i", "memory_identity_stamp_records_u", "memory_identity_stamp_records_d",
  "memory_identity_stamp_details_i", "memory_identity_stamp_details_u", "memory_identity_stamp_details_d", "memory_identity_stamp_evidence_i", "memory_identity_stamp_evidence_u", "memory_identity_stamp_evidence_d"];
/** Everything 1.0.3 derives beside the v10 text: dropped by the step that prepares the file for 1.0.2 (which refuses an object it does not know). */
export const LANE2_DERIVED_NAMES = [...RECORD_KEYS_NAMES, BACKFILL_THREADS_TABLE, ...IDENTITY_STAMP_NAMES];
const RECORD_KEYS_DROP = `DROP TRIGGER IF EXISTS memory_record_keys_insert; DROP TRIGGER IF EXISTS memory_record_keys_update; DROP TRIGGER IF EXISTS memory_record_keys_rekey;
 DROP TRIGGER IF EXISTS memory_record_keys_delete; DROP TABLE IF EXISTS ${RECORD_KEYS_TABLE}; DROP TABLE IF EXISTS ${RECORD_KEYS_BUILD}; DROP TABLE IF EXISTS ${BACKFILL_THREADS_TABLE};
 ${IDENTITY_STAMP_NAMES.slice(2).map(name => `DROP TRIGGER IF EXISTS ${name};`).join(" ")} DROP TABLE IF EXISTS ${IDENTITY_ALLOW_TABLE}; DROP TABLE IF EXISTS ${IDENTITY_STAMP_TABLE};`;
/** Drops the key table, its build row, its triggers and the lane's other derived objects (the downgrade step; tests use it to stand for a file an older build left). */
export function dropRecordKeys(db: DatabaseSync): void { db.exec(RECORD_KEYS_DROP); }
/** Whether the key table and its triggers are there (built or still filling). */
export function recordKeysPresent(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name=?").get(RECORD_KEYS_BUILD) !== undefined;
}
/** Whether every record has its key (the backfill is done): owner search and browse read the key table only then. */
export function recordKeysReady(db: DatabaseSync): boolean {
  if (!recordKeysPresent(db)) return false;
  return Number(db.prepare(`SELECT ready FROM ${RECORD_KEYS_BUILD} WHERE id=1`).get()?.ready ?? 0) === 1;
}
/** Makes the key table, its indexes and triggers, and the progress table, when they are not there (no record is read; one short
 * transaction of schema pages), on a file at the current version. A file with no records is complete at once. */
export function ensureRecordKeys(db: DatabaseSync): void {
  if (Number(db.prepare("SELECT schema_version AS v FROM memory_meta WHERE id=1").get()?.v) !== MEMORY_SCHEMA_VERSION) return;
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if (recordKeysPresent(db) && table.get(BACKFILL_THREADS_TABLE) && table.get(IDENTITY_STAMP_TABLE)) return;
  const own = !db.isTransaction;
  if (own) db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(RECORD_KEYS_SCHEMA);
    db.exec(BACKFILL_THREADS_SCHEMA);
    db.exec(IDENTITY_STAMP_SCHEMA);
    db.prepare(`INSERT OR IGNORE INTO ${IDENTITY_STAMP_TABLE}(id,n) VALUES(1,0)`).run();
    const empty = !db.prepare("SELECT 1 FROM memory_records LIMIT 1").get();
    db.prepare(`INSERT OR IGNORE INTO ${RECORD_KEYS_BUILD}(id,ready,cursor_rowid) VALUES(1,?,0)`).run(empty ? 1 : 0);
    if (own) db.exec("COMMIT");
  } catch (error) { if (own && db.isTransaction) { try { db.exec("ROLLBACK"); } catch { /* rolled back */ } } throw error; }
}
let recordKeysRows: Map<string, SchemaRow> | undefined;
function expectedRecordKeysRows(): Map<string, SchemaRow> {
  if (recordKeysRows) return recordKeysRows;
  const db = openSqlite(":memory:");
  try {
    db.exec(MEMORY_SCHEMA); db.exec(RECORD_KEYS_SCHEMA); db.exec(BACKFILL_THREADS_SCHEMA); db.exec(IDENTITY_STAMP_SCHEMA);
    const rows = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all() as SchemaRow[];
    return recordKeysRows = new Map(rows.filter(row => LANE2_DERIVED_NAMES.includes(row.name)).map(row => [row.name, row]));
  } finally { db.close(); }
}

type SchemaRow = {type: string; name: string; tbl_name: string; sql: string | null};
const expected = new Map<number, Map<string, SchemaRow>>();
function expectedSchema(version: number) {
  const cached = expected.get(version);
  if (cached) return cached;
  const db = openSqlite(":memory:");
  try {
    db.exec(SCHEMA_TEXT[version]!);
    const schema = new Map((db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all() as SchemaRow[]).map(row => [row.name,row]));
    expected.set(version, schema);
    return schema;
  } finally { db.close(); }
}

/** Read-only archive validation. Never executes schema supplied by an archive.
 *
 * `references` controls the FULL-FILE foreign key sweep. It is the one check
 * here that is not proportional to the schema: `PRAGMA foreign_key_check`
 * walks every reference in the database, measured at 1.86s on a real 312MB
 * store, while every other check in this function costs single-digit
 * milliseconds. It ran on EVERY database open, including the overwhelmingly
 * common one where the schema is already current and nothing is going to be
 * rewritten — around two seconds of every app start, spent re-proving what
 * `PRAGMA foreign_keys=ON` (set in database()) already enforces on every
 * write this installation makes.
 *
 * So it is spent where it can still buy something: a schema rewrite, and any
 * file that came from outside this installation — restore, merge, archive,
 * downgrade. Those keep the sweep, and it defaults to on, so a new caller
 * gets the strict behaviour unless it opts out on purpose. A boolean is
 * evaluated lazily as a callback when the decision depends on the meta row,
 * which this function only trusts after it has validated its shape. */
/** A shapes check that has to read at least this many rows of one table is worth a start-up note; a smaller one is over in milliseconds. */
const FULL_READ_NOTE_ROWS = 5_000;
/** Rowids per slice of a validation read between two progress notes. */
const VALIDATE_ROWS = 50_000;
/** Rowids per slice of one table's reference check. */
export const REFERENCE_SLICE = 20_000;
const quoteName = (name: string) => `"${name.replace(/"/g, '""')}"`;
/** Whether any row of `table` names a parent row that is not there, checked in slices of REFERENCE_SLICE rows with `between`
 * called after each, so the start-up note keeps moving through a table of any size (PRAGMA foreign_key_check is one statement per
 * table and cannot report). SQLite's own rule: a key with a NULL column is not checked; the parent key is the named columns, or
 * the parent's primary key; the child's value is compared as the parent column's affinity would store it (and nothing else's).
 * Slices are cut by key, not by number: the table's rows are walked in rowid order (or primary key order for a WITHOUT ROWID table)
 * and each slice ends at the key REFERENCE_SLICE rows on, found by a seek, so sparse keys cost nothing and no statement reads the
 * whole table to find its ends. A table that cannot be sliced (every name for the rowid is a column, or a parent the query cannot
 * name) falls back to the whole-table pragma, which gives the same answer in one step; `hold` wraps that one indivisible statement
 * (the caller keeps the start-up note moving while it runs). */
export function referencesBroken(db: DatabaseSync, table: string, between: () => void, hold: <T>(run: () => T) => T = run => run()): boolean {
  return referencesBrokenFrom(db, table, null, { between, hold }).broken;
}
/** The same check as a walk that can stop after any slice and carry on later: `cursor` is the key the next slice starts at (null: the
 * start of the table), and the result's `next` is the key to resume from (`finished` when the table is done). `stop` is asked after
 * each slice; `slice` sets the rows per slice (REFERENCE_SLICE by default). A table that cannot be sliced is checked whole in one step. */
export function referencesBrokenFrom(db: DatabaseSync, table: string, cursor: unknown[] | null, options: { between?: () => void; hold?: <T>(run: () => T) => T; stop?: () => boolean; slice?: number } = {}): { broken: boolean; finished: boolean; next: unknown[] | null; rows?: (limit: number) => number[] } {
  const between = options.between ?? (() => {}), hold = options.hold ?? (<T>(run: () => T) => run()), sliceRows = Math.max(1, Math.trunc(options.slice ?? REFERENCE_SLICE));
  // the whole table is this walk's one slice: its failing rows are the pragma's (SR07; a WITHOUT ROWID table names none)
  const whole = () => {
    const failures = hold(() => db.prepare(`PRAGMA foreign_key_check(${JSON.stringify(table)})`).all());
    return { broken: failures.length > 0, finished: true, next: null,
      rows: (limit: number) => failures.slice(0, limit).filter(row => row.rowid !== null).map(row => Number(row.rowid)) };
  };
  let checks: Array<{ failure: (lo: unknown[], hi: unknown[] | null) => unknown[] | undefined; rows: (lo: unknown[], hi: unknown[] | null, limit: number) => number[] }>, order: string[], first: StatementSync, next: StatementSync, rowKey: (row: Record<string, unknown>) => unknown[];
  try {
    const keys = new Map<number, { parent: string; from: string[]; to: Array<string | null> }>();
    for (const row of db.prepare('SELECT id,seq,"table" AS parent,"from" AS child,"to" AS key FROM pragma_foreign_key_list(?) ORDER BY id,seq').all(table)) {
      const id = Number(row.id), key = keys.get(id) ?? { parent: String(row.parent), from: [], to: [] };
      key.from.push(String(row.child)); key.to.push(row.key === null ? null : String(row.key));
      keys.set(id, key);
    }
    if (!keys.size) return whole();
    const columns = db.prepare("SELECT name,pk FROM pragma_table_xinfo(?)").all(table) as Array<{ name: string; pk: number }>;
    const without = /WITHOUT\s+ROWID/i.test(String(db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(table)?.sql ?? ""));
    if (without) order = columns.filter(column => Number(column.pk) > 0).sort((x, y) => Number(x.pk) - Number(y.pk)).map(column => quoteName(column.name));
    else {
      // a column may be named rowid: take the first of the three names that is not one of the table's columns
      const taken = new Set(columns.map(column => column.name.toLowerCase()));
      const alias = ["rowid", "_rowid_", "oid"].find(name => !taken.has(name));
      order = alias ? [alias] : [];
    }
    if (!order.length) return whole();
    const list = order.map(column => `c.${column}`).join(","), tuple = (n: number) => `(${Array.from({ length: n }, () => "?").join(",")})`, width = order.length;
    const sorted = `ORDER BY ${list}`;
    const named = order.map((column, at) => `c.${column} AS k${at}`).join(",");
    first = db.prepare(`SELECT ${named} FROM ${quoteName(table)} c ${sorted} LIMIT 1`);
    next = db.prepare(`SELECT ${named} FROM ${quoteName(table)} c WHERE (${list})>=${tuple(width)} ${sorted} LIMIT 1 OFFSET ${sliceRows}`);
    first.setReadBigInts(true); next.setReadBigInts(true);
    rowKey = row => order.map((_, at) => row[`k${at}`]);
    checks = [...keys.values()].map(key => {
      const parentKey = key.to.every(column => column !== null) ? key.to as string[]
        : db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk").all(key.parent).map(row => String(row.name));
      if (parentKey.length !== key.from.length) throw new Error("unsliceable");
      // `+c.x` carries no affinity, so the parent column's affinity alone is applied to the child's value (the pragma's rule)
      const missing = `${key.from.map(column => `c.${quoteName(column)} IS NOT NULL`).join(" AND ")}
        AND NOT EXISTS (SELECT 1 FROM ${quoteName(key.parent)} p WHERE ${parentKey.map((column, at) => `p.${quoteName(column)}=+c.${quoteName(key.from[at]!)}`).join(" AND ")})`;
      const range = (closedRange: boolean) => `FROM ${quoteName(table)} c WHERE (${list})>=${tuple(width)}${closedRange ? ` AND (${list})<${tuple(width)}` : ""} AND ${missing}`;
      const open = db.prepare(`SELECT ${named} ${range(false)} ${sorted} LIMIT 1`), closed = db.prepare(`SELECT ${named} ${range(true)} ${sorted} LIMIT 1`);
      open.setReadBigInts(true); closed.setReadBigInts(true);
      const args = (lo: unknown[], hi: unknown[] | null) => (hi ? [...lo, ...hi] : lo) as never[];
      return {
        failure: (lo: unknown[], hi: unknown[] | null) => {
          const row = (hi ? closed : open).get(...args(lo, hi));
          return row && rowKey(row);
        },
        // A WITHOUT ROWID table names none and keeps the plain hold.
        rows: (lo: unknown[], hi: unknown[] | null, limit: number) => without ? []
          : (db.prepare(`SELECT c.${order[0]} AS r ${range(hi !== null)} LIMIT ?`).all(...args(lo, hi), limit as never) as Array<{ r: unknown }>).map(row => Number(row.r)),
      };
    });
  } catch { return whole(); }
  const start = cursor ?? (() => { const row = first.get(); return row ? rowKey(row) : null; })();
  if (!start) return { broken: false, finished: true, next: null };
  for (let lo: unknown[] = start, hi: unknown[] | null; ; lo = hi) {
    const stop = next.get(...lo as never[]);
    hi = stop ? rowKey(stop) : null;
    for (const check of checks) {
      const bad = check.failure(lo, hi);
      if (bad) {
        // Resume naming at the first failing key, leaving the persisted window cursor alone.
        const to = hi;
        return { broken: true, finished: false, next: lo, rows: limit => check.rows(bad, to, limit) };
      }
    }
    between();
    if (!hi) return { broken: false, finished: true, next: null };
    if (options.stop?.()) return { broken: false, finished: false, next: hi };
  }
}
// The second direction of the output-index proof, as two linear counts. The first check proves every
// JSON entry has its row (thread included); the index's key is (bundle_id, message_id), so equal counts
// of rows and distinct JSON entries leave no room for a row the JSON does not name. Checking each row
// against its receipt's JSON instead walks the whole output list once per row, which is quadratic in a
// long list (a heavy 1.0.1 history held lists thousands long and took over ten minutes per slice).
/** True when the output index differs, either way, from the receipts' JSON for the receipts in `slice` (the first query: a JSON entry with no
 * row, thread included; the counts: no row the JSON does not name). */
export function outputIndexDiffers(db: DatabaseSync, slice: BundleRange): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM memory_disclosures d, json_each(d.output_message_ids) j WHERE j.type='text'
        AND NOT EXISTS (SELECT 1 FROM memory_disclosure_outputs o WHERE o.bundle_id=d.bundle_id AND o.thread_id=d.thread_id AND o.message_id=j.value) AND ${bundleInRange("d.bundle_id", slice)} LIMIT 1`).get(slice.lo, slice.hi))
    || outputRowsInSlice(db, slice) !== outputEntriesInSlice(db, slice);
}
/** A receipt whose stored output list is longer than this (bytes) is proven in pieces (receiptOutputsPiece), never in one statement: one receipt of a
 * heavy history can list hundreds of thousands of replies. octet_length reads the stored size without the text. */
export const LONG_RECEIPT_BYTES = 256 * 1024;
/** The first receipt in `slice` whose output list is long, or null. */
export function firstLongReceipt(db: DatabaseSync, slice: BundleRange): string | null {
  const row = db.prepare(`SELECT bundle_id FROM memory_disclosures WHERE ${bundleInRange("bundle_id", slice)} AND octet_length(output_message_ids)>?3 ORDER BY bundle_id LIMIT 1`).get(slice.lo, slice.hi, LONG_RECEIPT_BYTES);
  return row ? String(row.bundle_id) : null;
}
/** The last receipt after `lo` and before `before`, or null when there is none. */
export function receiptBefore(db: DatabaseSync, lo: string | null, before: string): string | null {
  const row = lo === null
    ? db.prepare("SELECT bundle_id FROM memory_disclosures WHERE bundle_id<? ORDER BY bundle_id DESC LIMIT 1").get(before)
    : db.prepare("SELECT bundle_id FROM memory_disclosures WHERE bundle_id>? AND bundle_id<? ORDER BY bundle_id DESC LIMIT 1").get(lo, before);
  return row ? String(row.bundle_id) : null;
}
const LONG_RECEIPT_SEEN = "integrity_receipt_outputs";
/** Where the scan of a long receipt's stored output list has got to: the next byte to read, and the scanner's state at that point (inside a string
 * or not, after a backslash, the nesting depth, the text of the element being read). Kept by the caller between pieces. */
export interface ReceiptScan { bundle: string; thread: string; at: number; decoder: TextDecoder; depth: number; inString: boolean; escape: boolean; capture: string | null; done: boolean }
export function startReceiptScan(db: DatabaseSync, bundle: string): ReceiptScan | null {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${LONG_RECEIPT_SEEN}(message_id TEXT PRIMARY KEY) WITHOUT ROWID`);
  db.exec(`DELETE FROM temp.${LONG_RECEIPT_SEEN}`);
  watchReceipt(db, bundle);
  const row = db.prepare("SELECT thread_id FROM memory_disclosures WHERE bundle_id=?").get(bundle);
  if (!row) return null;
  return { bundle, thread: String(row.thread_id), at: 0, decoder: new TextDecoder("utf-8", { fatal: true }), depth: 0, inString: false, escape: false, capture: null, done: false };
}
/** One piece of a long receipt's output-index proof: the next `bytes` of its stored JSON list, scanned as it comes (never parsed whole, so a piece
 * costs its own bytes however long the list). Each text element of the list must have its index row (thread included), and the distinct ones are
 * tallied in a TEMP table. The receipt's index equals its JSON when no element missed its row and the tally equals the receipt's index rows
 * (receiptOutputRowsPage). Elements that are not text (and anything nested) are passed over, as the index does (json_each type 'text'). */
export function receiptOutputsPiece(db: DatabaseSync, scan: ReceiptScan, bytes: number): { elements: number; missing: boolean; added: number } {
  const chunk = db.prepare("SELECT substr(CAST(output_message_ids AS BLOB),?,?) AS bytes FROM memory_disclosures WHERE bundle_id=?").get(scan.at + 1, bytes, scan.bundle)?.bytes as Uint8Array | undefined;
  const got = chunk?.length ?? 0;
  scan.at += got;
  const last = got < bytes;
  const text = scan.decoder.decode(chunk ?? new Uint8Array(), { stream: !last });
  const values: string[] = [];
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (scan.inString) {
      if (scan.escape) { scan.escape = false; continue; }
      if (ch === "\\") { scan.escape = true; continue; }
      if (ch !== '"') continue;
      scan.inString = false;
      if (scan.capture === null) continue;
      // the element's text, with its escapes: from where it began in this piece (or what an earlier piece held of it) to here
      const raw = scan.capture + text.slice(run, i);
      scan.capture = null;
      values.push(JSON.parse(`"${raw}"`) as string);
      continue;
    }
    if (ch === '"') { scan.inString = true; if (scan.depth === 1) { scan.capture = ""; run = i + 1; } }
    else if (ch === "[" || ch === "{") scan.depth++;
    else if (ch === "]" || ch === "}") scan.depth--;
  }
  // an element still open at the end of the piece carries what it has to the next
  if (scan.inString && scan.capture !== null) scan.capture += text.slice(run);
  if (last) scan.done = true;
  if (!values.length) return { elements: 0, missing: false, added: 0 };
  // the piece's elements are checked and tallied by two statements, whatever their number
  const list = JSON.stringify(values);
  const missing = Boolean(db.prepare("SELECT 1 FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM memory_disclosure_outputs o WHERE o.bundle_id=?2 AND o.thread_id=?3 AND o.message_id=j.value) LIMIT 1").get(list, scan.bundle, scan.thread));
  const added = Number(db.prepare(`INSERT OR IGNORE INTO temp.${LONG_RECEIPT_SEEN}(message_id) SELECT value FROM json_each(?)`).run(list).changes);
  return { elements: values.length, missing, added };
}
/** One page of a receipt's index rows after `after` (message id order): how many, and the last one. */
export function receiptOutputRowsPage(db: DatabaseSync, bundle: string, after: string | null, limit: number): { rows: number; last: string | null } {
  const rows = (after === null
    ? db.prepare("SELECT message_id FROM memory_disclosure_outputs WHERE bundle_id=? ORDER BY message_id LIMIT ?").all(bundle, limit)
    : db.prepare("SELECT message_id FROM memory_disclosure_outputs WHERE bundle_id=? AND message_id>? ORDER BY message_id LIMIT ?").all(bundle, after, limit));
  return { rows: rows.length, last: rows.length ? String(rows[rows.length - 1]!.message_id) : after };
}
/** The receipt a long proof (and its rewrite) is working on is watched in this connection: a write to that receipt while the proof spans slices
 * (its list grown, its thread moved, the receipt deleted) marks it changed, and the proof begins that receipt again instead of judging a list it
 * read half before and half after the write. TEMP objects: never part of the file. */
const RECEIPT_WATCH = "integrity_receipt_watch";
function watchReceipt(db: DatabaseSync, bundle: string): void {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${RECEIPT_WATCH}(bundle_id TEXT PRIMARY KEY, changed INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TEMP TRIGGER IF NOT EXISTS integrity_receipt_watch_u AFTER UPDATE OF output_message_ids,thread_id,bundle_id ON main.memory_disclosures
      WHEN OLD.bundle_id IN (SELECT bundle_id FROM ${RECEIPT_WATCH}) BEGIN UPDATE ${RECEIPT_WATCH} SET changed=1 WHERE bundle_id=OLD.bundle_id; END;
    CREATE TEMP TRIGGER IF NOT EXISTS integrity_receipt_watch_d AFTER DELETE ON main.memory_disclosures
      WHEN OLD.bundle_id IN (SELECT bundle_id FROM ${RECEIPT_WATCH}) BEGIN UPDATE ${RECEIPT_WATCH} SET changed=1 WHERE bundle_id=OLD.bundle_id; END;`);
  db.exec(`DELETE FROM temp.${RECEIPT_WATCH}`);
  db.prepare(`INSERT INTO temp.${RECEIPT_WATCH}(bundle_id, changed) VALUES (?, 0)`).run(bundle);
}
/** True when the watched receipt was written since its scan began (or the watch is gone: a closed and reopened connection). */
export function receiptChangedSinceScan(db: DatabaseSync, bundle: string): boolean {
  try { return Number(db.prepare(`SELECT changed FROM temp.${RECEIPT_WATCH} WHERE bundle_id=?`).get(bundle)?.changed ?? 1) !== 0; } catch { return true; }
}
/** One page of the sliced rewrite of a long receipt's index (after its proof found the index differs; the proof's TEMP tally holds every text
 * element of the receipt's JSON list): the next `limit` index rows of the receipt, in message id order, and of them the ones the JSON does not name
 * (or that name another thread) are deleted. The caller owns the transaction. */
export function pruneReceiptIndexPage(db: DatabaseSync, bundle: string, thread: string, after: string | null, limit: number): { rows: number; removed: number; last: string | null } {
  const page = db.prepare("SELECT message_id FROM memory_disclosure_outputs WHERE bundle_id=?1 AND (?2 IS NULL OR message_id>?2) ORDER BY message_id LIMIT ?3").all(bundle, after, limit);
  if (!page.length) return { rows: 0, removed: 0, last: after };
  const last = String(page[page.length - 1]!.message_id);
  const removed = Number(db.prepare(`DELETE FROM memory_disclosure_outputs WHERE bundle_id=?1 AND (?2 IS NULL OR message_id>?2) AND message_id<=?3
    AND (thread_id!=?4 OR NOT EXISTS (SELECT 1 FROM temp.${LONG_RECEIPT_SEEN} s WHERE s.message_id=memory_disclosure_outputs.message_id))`).run(bundle, after, last, thread).changes);
  return { rows: page.length, removed, last };
}
/** The other half of that rewrite: the next `limit` elements of the receipt's JSON list (from the proof's tally, in message id order) are given their
 * index rows where they lack them. The caller owns the transaction. */
export function fillReceiptIndexPage(db: DatabaseSync, bundle: string, thread: string, after: string | null, limit: number): { rows: number; added: number; last: string | null } {
  const page = db.prepare(`SELECT message_id FROM temp.${LONG_RECEIPT_SEEN} WHERE (?1 IS NULL OR message_id>?1) ORDER BY message_id LIMIT ?2`).all(after, limit);
  if (!page.length) return { rows: 0, added: 0, last: after };
  const last = String(page[page.length - 1]!.message_id);
  const added = Number(db.prepare(`INSERT OR IGNORE INTO memory_disclosure_outputs(bundle_id,thread_id,message_id)
    SELECT ?1,?2,message_id FROM temp.${LONG_RECEIPT_SEEN} WHERE (?3 IS NULL OR message_id>?3) AND message_id<=?4`).run(bundle, thread, after, last).changes);
  return { rows: page.length, added, last };
}
/** Writes the output index of the receipts in `slice` again from their JSON (the index is derived: the JSON is the authority). The caller owns the transaction. */
export function rebuildOutputIndexSlice(db: DatabaseSync, slice: BundleRange): number {
  db.prepare(`DELETE FROM memory_disclosure_outputs WHERE ${bundleInRange("bundle_id", slice)}`).run(slice.lo, slice.hi);
  return Number(db.prepare(`INSERT OR IGNORE INTO memory_disclosure_outputs(bundle_id,thread_id,message_id)
    SELECT d.bundle_id,d.thread_id,j.value FROM memory_disclosures d, json_each(d.output_message_ids) j WHERE j.type='text' AND ${bundleInRange("d.bundle_id", slice)}`).run(slice.lo, slice.hi).changes);
}
function outputRowsInSlice(db: DatabaseSync, slice: BundleRange): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM memory_disclosure_outputs o WHERE ${bundleInRange("o.bundle_id", slice)}`).get(slice.lo, slice.hi)?.n ?? 0);
}
function outputEntriesInSlice(db: DatabaseSync, slice: BundleRange): number {
  return Number(db.prepare(`SELECT count(*) AS n FROM (SELECT DISTINCT d.bundle_id, j.value FROM memory_disclosures d, json_each(d.output_message_ids) j
    WHERE j.type='text' AND ${bundleInRange("d.bundle_id", slice)})`).get(slice.lo, slice.hi)?.n ?? 0);
}
/** The JSON columns whose shape is proven, and the revision of that list (a marker taken against another revision is not trusted). */
const SHAPES: Array<[string,string,string]> = [
  ["memory_scopes","audience","array"], ["memory_scope_bindings","intent","object"],
  ["memory_source_versions","payload","object"], ["memory_disclosures","record_versions","array"],
  ["memory_disclosures","source_versions","array"], ["memory_disclosures","output_message_ids","array"],
];
/** The row-reading checks the structure check leaves to the background pass, in the order the pass runs them: the shape of each JSON column,
 * the assertion column, and every record's details row. Each is a test over a range of rowids, so a check of any table is read in slices. */
export interface RowCheck { table: string; code: string; label: string; bad(db: DatabaseSync, lo: number, hi: number): boolean;
  /** SR07: the rowids of `table` in (lo, hi] that fail the same test, at most `limit` (the owner's Set aside step names them). */
  rows(db: DatabaseSync, lo: number, hi: number, limit: number): number[] }
export function rowChecks(version: number): RowCheck[] {
  const check = (table: string, code: string, label: string, sql: string, ...extra: string[]): RowCheck => ({ table, code, label,
    bad: (db, lo, hi) => Boolean(db.prepare(`SELECT 1 ${sql} LIMIT 1`).get(lo, hi, ...extra)),
    rows: (db, lo, hi, limit) => db.prepare(`SELECT ${table === "memory_records" ? "r" : "t"}.rowid AS r ${sql} LIMIT ?`).all(lo, hi, ...extra, limit).map(row => Number(row.r)) });
  const checks: RowCheck[] = SHAPES.map(([table, column, kind]) => check(table, "INVALID_MEMORY_JSON_SHAPE", `${table}.${column}`,
    `FROM ${table} t WHERE t.rowid>? AND t.rowid<=? AND json_type(t.${column})!=?`, kind));
  checks.push(check("memory_records", "INVALID_MEMORY_ASSERTION", "memory_records.assertion",
    "FROM memory_records r WHERE r.rowid>? AND r.rowid<=? AND r.assertion NOT IN ('owner-statement','tool-observation','assistant-inference','unverified-import')"));
  if (version >= 2) checks.push(check("memory_records", "INVALID_MEMORY_RECORD_DETAILS", "memory_records.details",
    "FROM memory_records r LEFT JOIN memory_record_details d ON r.id=d.record_id AND r.version=d.record_version WHERE r.rowid>? AND r.rowid<=? AND d.record_id IS NULL"));
  return checks;
}
const SHAPES_REVISION = createHash("sha256").update(JSON.stringify(SHAPES)).digest("hex").slice(0, 12);
/** The shape marker, taken at the schema version `from`, rewritten at the current version. The upgrade steps from v6 on change no row
 * of any shaped column or checked table (they add tables and indexes, one metadata row, and drop one index), so a proof taken against
 * the rows before the step holds after it, and the next open reads only the rows added since. A marker that is absent, of another
 * schema version or of another shapes revision is left alone: the next open reads in full once, as before. */
export function carryShapeMarkerForward(db: DatabaseSync, from: number): boolean {
  try {
    const saved = JSON.parse(String(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(SHAPE_MARKER)?.intent ?? "null"));
    if (!saved || saved.schema !== from || saved.shapes !== SHAPES_REVISION || !saved.marks || typeof saved.marks !== "object") return false;
    db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify({ schema: MEMORY_SCHEMA_VERSION, shapes: SHAPES_REVISION, marks: saved.marks }), SHAPE_MARKER);
    return true;
  } catch { return false; }
}
/** The v6 index over the members of root sets by (thread, message): v7 does not create it and the owner's space hand-back drops it. */
export const LEGACY_MEMBER_INDEX = "memory_root_set_members_root";
/** Indexes a v8 file may lack (see validateMemorySchema). */
export const OPTIONAL_V8_INDEXES = ["memory_disclosures_state", SCOPE_OWNER_INDEX] as const;
const DISCLOSURE_STATE_INDEX = "CREATE INDEX IF NOT EXISTS memory_disclosures_state ON memory_disclosures(state);\n";
/** The turn-source id that ends a slice of `size` keys after `lo` (the `turn:` range of the sources), or null when fewer remain. */
export function openTurnsBound(db: DatabaseSync, lo: string | null, size: number): string | null {
  const row = db.prepare("SELECT id FROM memory_sources WHERE id>? AND id<? ORDER BY id LIMIT 1 OFFSET ?").get(lo ?? TURN_SOURCE_LOW, TURN_SOURCE_HIGH, size - 1);
  return row ? row.id as string : null;
}
/** The first key at or after which turn sources live: `turn:` itself sorts before every id `turn:<thread>:<turn>`. */
export const TURN_SOURCE_LOW = "turn:";
/** The first key after the turn sources (';' follows ':'). */
export const TURN_SOURCE_HIGH = "turn;";
/** Whether the open-turns table differs, either way, from the working turn sources in (lo, hi] (an end open when null). */
export function openTurnsDiffer(db: DatabaseSync, lo: string | null, hi: string | null): boolean {
  const from = lo ?? TURN_SOURCE_LOW, upTo = hi ?? TURN_SOURCE_HIGH;
  const cmp = lo === null ? ">=" : ">", end = hi === null ? "<" : "<=";
  const sources = `SELECT id,thread_id,turn_id FROM memory_sources WHERE id${cmp}?1 AND id${end}?2 AND kind='turn' AND outcome='working'`;
  const held = `SELECT source_id,thread_id,turn_id FROM memory_open_turns WHERE source_id${cmp}?1 AND source_id${end}?2`;
  return Boolean(db.prepare(`SELECT 1 FROM (${sources} EXCEPT ${held}) UNION ALL SELECT 1 FROM (${held} EXCEPT ${sources}) LIMIT 1`).get(from, upTo));
}
/** The learning settings shape each memory schema version stores: v3 from 11 (1.0.3), v2 from 4, v1 before. */
const learningSettingsSchemaFor = (version: number) => version >= 11 ? memoryLearningSchema : version >= 4 ? memoryLearningV2Schema : memoryLearningV1Schema;
export function validateMemorySchema(db: DatabaseSync, options: { references?: boolean | (() => boolean); structuralOnly?: boolean; incrementalShapes?: boolean; tailRows?: number; onFullRead?: () => void; onProgress?: () => void; hold?: <T>(run: () => T) => T } = {}): Set<string> {
  // A v15 file an earlier draft made may still hold the two dropped indexes (V15_DROPPED_INDEXES): they are not part of the shape any more, and the open drops them.
  const rows = (db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema").all() as SchemaRow[]).filter(row => !(row.type === "index" && (V15_DROPPED_INDEXES as readonly string[]).includes(row.name)));
  const gh18 = rows.filter(row => row.tbl_name === "gh18_operations");
  if (gh18.length) {
    const wanted = gh18ExpectedRows();
    if (gh18.length !== wanted.size || gh18.some(row => { const expected = wanted.get(row.name); return !expected || row.type !== expected.type || row.tbl_name !== expected.tbl_name || row.sql !== expected.sql; })) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  const recallObjects = recallSchemaObjects();
  const recallRows = rows.filter(row => row.name.startsWith('memory_recall_') || row.tbl_name.startsWith('memory_recall_'));
  const externalRecall=recallExternalObjects(),externalRows=recallRows.filter(row=>externalRecall.has(row.name));
  if(externalRows.length && (externalRows.length!==externalRecall.size || externalRows.some(row=>{const expected=externalRecall.get(row.name)!;return row.type!==expected.type || row.tbl_name!==expected.tbl_name || row.sql!==expected.sql;})))throw new Error('MEMORY_SCHEMA_UNSUPPORTED');
  const coreRecallRows=recallRows.filter(row=>!externalRecall.has(row.name));
  // A 1.0.20 candidate build dropped the pending table: all four of its objects gone, everything else exact. ensureRecallViewSchema puts it back.
  const pendingDropped=!coreRecallRows.some(row=>(RECALL_PENDING_OBJECTS as readonly string[]).includes(row.name));
  if (recallRows.length && (coreRecallRows.length !== recallObjects.size-(pendingDropped?RECALL_PENDING_OBJECTS.length:0) || coreRecallRows.some(row => {
    const expected = recallObjects.get(row.name);
    return !expected || row.type !== expected.type || row.tbl_name !== expected.tbl_name || row.sql !== expected.sql;
  }))) throw new Error('MEMORY_SCHEMA_UNSUPPORTED');
  const proofObjects = sessionProofSchemaObjects();
  const proofRows = rows.filter(row => proofObjects.has(row.name));
  for (const row of proofRows) {
    const expected = proofObjects.get(row.name)!;
    // The 1.0.20 candidate's table (one added column) is accepted with its exact text only; ensureSessionProofSchema hands the column back.
    if(row.type!==expected.type || row.tbl_name!==expected.tbl_name || (row.sql!==expected.sql && !(row.name==='memory_session_checks' && row.sql===sessionChecksCandidateSql())))throw new Error('MEMORY_SCHEMA_UNSUPPORTED');
  }
  // Only a marked root-set hand-back excuses its two triggers; every remaining proof object must still match exactly.
  const rootless = !rows.some(row => row.type === 'table' && row.name === 'memory_session_roots')
    && rows.some(row => row.type === 'table' && row.name === 'memory_lineage_lsn_meta')
    && Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='root_sets_dropped'").get()?.value ?? 0) === 1;
  const optional = sessionProofOptionalGroups().flat();
  // MAIN 10:04Z High 2 permits only the late deny-generation trigger to be absent before ensureSchema recreates it.
  const proofWanted = [...proofObjects.values()].filter(object => !(object.name === 'memory_session_proof_deny_generation' && !proofRows.some(row => row.name === object.name))).filter(object => object.type !== 'trigger'
    || !(object.tbl_name === 'memory_session_roots' ? rootless
      : optional.includes(object.name) && !rows.some(row => row.type === 'table' && row.name === object.tbl_name)));
  if(proofRows.length && (proofRows.length!==proofWanted.length || proofWanted.some(object=>!proofRows.some(row=>row.name===object.name))))throw new Error('MEMORY_SCHEMA_UNSUPPORTED');
  const checkpointObjects=checkpointSchemaObjects();
  const checkpointRows=rows.filter(row=>row.name.startsWith('memory_checkpoint_')||row.tbl_name.startsWith('memory_checkpoint_'));
  if(checkpointRows.length && (checkpointRows.length!==checkpointObjects.size || checkpointRows.some(row=>{const expected=checkpointObjects.get(row.name);return !expected||row.type!==expected.type||row.tbl_name!==expected.tbl_name||row.sql!==expected.sql;})))throw new Error('MEMORY_SCHEMA_UNSUPPORTED');
  const allMemoryRows = rows.filter(row => !checkpointRows.includes(row) && !proofRows.includes(row) && !recallRows.includes(row) && (row.name.startsWith("memory_") || row.tbl_name.startsWith("memory_")) && !gh18.includes(row));
  if (!allMemoryRows.length) return new Set(); // private.7 legacy archive
  // a late index (made after listen) is accepted from v8 on, only with its exact text; checked once the version is known
  const late = allMemoryRows.filter(row => row.type === "index" && LATE_INDEXES.has(row.name));
  const lateObjects = revokeLateObjects();
  const revokeLate = allMemoryRows.filter(row => lateObjects.has(row.name));
  const memoryRows = allMemoryRows.filter(row => !late.includes(row) && !revokeLate.includes(row));
  // Recognize only an exact known meta table before reading its version field.
  const metaSchema = memoryRows.find(row => row.name === "memory_meta");
  const version = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].find(value => metaSchema?.sql === expectedSchema(value).get("memory_meta")?.sql);
  if (!version) {
    // A newer Murage wrote this file: say so, and name the way out, instead of
    // the bare unsupported-schema code an older build prints.
    const newer = /^CREATE TABLE memory_meta\b[^;]*CHECK\(schema_version=(\d+)\)/.exec(metaSchema?.sql ?? "");
    if (newer && Number(newer[1]) > MEMORY_SCHEMA_VERSION) throw memorySchemaNewerError(Number(newer[1]));
    throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  const schema = expectedSchema(version);
  for (const row of late) if (version < 8 || row.tbl_name !== LATE_INDEXES.get(row.name)!.tbl || row.sql !== LATE_INDEXES.get(row.name)!.sql) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  for (const row of revokeLate) {
    const wanted = lateObjects.get(row.name)!;
    if (version < 8 || row.type !== wanted.type || row.tbl_name !== wanted.tbl_name || row.sql !== wanted.sql) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  // A file an earlier build of this lane left mid-backfill has no lookup index yet (it was created with the
  // last slice); the backfill makes it. A ready index must have it.
  const building = version >= 8 && !memoryRows.some(row => row.name === REVOCATION_REF_INDEX) && !revocationIndexReady(db);
  // From v7 on a file taken over from v6 may still carry the v6 member index, exactly as v6 defined it: it is dropped by the owner's space hand-back.
  const legacy = version >= 7 ? expectedSchema(6).get(LEGACY_MEMBER_INDEX) : undefined;
  const hasLegacy = Boolean(legacy) && memoryRows.some(row => row.name === LEGACY_MEMBER_INDEX);
  // The index on the receipts' state is optional from v8: building it reads every receipt row through its overflow pages (the JSON columns come first),
  // which measured tens of seconds on a real history, so an upgrade does not build it. Nothing depends on it (it can only make a sweep of all
  // receipts faster). A file that has it must have it exactly as defined.
  const absentOptional = version >= 8 ? OPTIONAL_V8_INDEXES.filter(name => !memoryRows.some(row => row.name === name)).length : 0;
  // v10: the root-set objects the 1.0.2 reclaim drops (root-set-reclaim.ts), each in its own transaction, may be gone, any of them
  const reclaimTables = new Set<string>(ROOT_SET_RECLAIM_TABLES);
  const reclaimed = version >= 10 ? [...schema.entries()].filter(([name, object]) => reclaimTables.has(object.tbl_name) && !memoryRows.some(row => row.name === name)).length : 0;
  // The owner-tail table is derived and optional on v8: all of it, exactly ours, or none of it (it is made after start). The partial
  // index an earlier development build made in its place is accepted as found, exactly.
  const tailWanted = expectedOwnerTailRows();
  const tail = new Set(memoryRows.filter(row => tailWanted.has(row.name)));
  for (const row of tail) {
    const wanted = tailWanted.get(row.name)!;
    if (version < 8 || row.type !== wanted.type || row.tbl_name !== wanted.tbl_name || row.sql !== wanted.sql) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  const tailObjects = [...tail].filter(row => row.name !== LEGACY_OWNER_TAIL_INDEX).length;
  if (tailObjects !== 0 && tailObjects !== OWNER_TAIL_NAMES.length) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  // 1.0.3: the record-key table and the lane's other derived objects, on a v10 file: all of them, exactly ours, or none of them.
  const keysWanted = expectedRecordKeysRows();
  const keys = new Set(memoryRows.filter(row => keysWanted.has(row.name)));
  for (const row of keys) {
    const wanted = keysWanted.get(row.name)!;
    if (version < 10 || row.type !== wanted.type || row.tbl_name !== wanted.tbl_name || row.sql !== wanted.sql) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  if (keys.size !== 0 && keys.size !== LANE2_DERIVED_NAMES.length) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  if (memoryRows.length - tail.size - keys.size !== schema.size - (building ? 1 : 0) + (hasLegacy ? 1 : 0) - absentOptional - reclaimed) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  for (const row of memoryRows) {
    if (tail.has(row) || keys.has(row)) continue;
    const wanted = schema.get(row.name) ?? (hasLegacy && row.name === LEGACY_MEMBER_INDEX ? legacy : undefined);
    if (!wanted || row.type !== wanted.type || row.tbl_name !== wanted.tbl_name || row.sql !== wanted.sql) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  }
  const meta = db.prepare("SELECT * FROM memory_meta").all();
  if (meta.length !== 1 || meta[0].schema_version !== version || !/^[a-f0-9-]{36}$/.test(String(meta[0].installation_id))) throw new Error("INVALID_MEMORY_META");
  // v10: exactly one lsn counter, the four lineage meta keys and one certificate row (constant time: three tiny tables)
  if (version >= 10) {
    const counter = db.prepare("SELECT count(*) AS n, min(next) AS next FROM memory_lsn").get();
    const keys = db.prepare("SELECT key FROM memory_lineage_lsn_meta ORDER BY key").all().map(row => String(row.key)).join(",");
    const cert = Number(db.prepare("SELECT count(*) AS n FROM memory_lineage_cert").get()?.n);
    if (Number(counter?.n) !== 1 || !(Number(counter?.next) >= 1) || keys !== [...(version >= 12 ? LINEAGE_META_KEYS_V12 : LINEAGE_META_KEYS)].sort().join(",") || cert !== 1) throw new Error("INVALID_MEMORY_LINEAGE_META");
  }
  // structuralOnly: the schema text, the meta row and the learning settings are the whole check. Every proof that reads rows (the
  // reference sweep, both index proofs, the JSON shapes, the assertion and details checks, the ledger and lesson checks) is left to the
  // background integrity pass (integrity-pass.ts), which holds the features that depend on a proof until that proof has passed.
  const structural = options.structuralOnly === true;
  const sweep = options.references ?? true;
  const full = !structural && (typeof sweep === "function" ? sweep() : sweep);
  // Said once, before the first read that covers a whole table (the reference sweep, or a shapes check with no usable mark), so the
  // start-up note is up before the long part, not after it.
  let announced = false;
  const fullRead = () => { if (announced) return; announced = true; try { options.onFullRead?.(); } catch { /* a status write never stops validation */ } };
  // Said again between the steps of every long read, so the note keeps moving for as long as the work does (the shell treats a note
  // that stops changing as a stalled start). Each step below is a bounded slice of a table, or one table; a single table is the smallest
  // unit SQLite's reference check offers.
  const touch = () => { try { options.onProgress?.(); } catch { /* a status write never stops validation */ } };
  if (full) fullRead();
  if (full) {
    for (const table of db.prepare("SELECT m.name AS name FROM sqlite_schema m WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%' AND EXISTS (SELECT 1 FROM pragma_foreign_key_list(m.name)) ORDER BY m.name").all()) {
      if (referencesBroken(db, String(table.name), touch, options.hold)) throw new Error("INVALID_MEMORY_REFERENCE");
      touch();
    }
  }
  // The output index is derived: a file from outside this installation (an
  // archive, a merge) whose index lost a row would hide a receipt from the
  // per-message replay check, so the full sweep proves it matches the JSON.
  if (full && version >= 3) {
    // one slice of receipts (by bundle id) at a time
    for (let lo: string | null = null; ;) {
      const hi: string | null = nextBundleBound(db, lo, VALIDATE_SLICE), slice: BundleRange = { lo, hi };
      if (outputIndexDiffers(db, slice)) throw new Error("INVALID_MEMORY_OUTPUT_INDEX");
      touch();
      if (hi === null) break;
      lo = hi;
    }
  }
  // The revocation index is derived the same way: a file whose index lost a row would let a
  // revocation miss a receipt that cites what was forgotten, so the full sweep proves it equal,
  // one slice of receipts at a time. An index still being built is not read by anything
  // (revocationIndexReady), so only a ready one is held to the JSON.
  if (full && version >= 8 && revocationIndexReady(db)) {
    for (let lo: string | null = null; ;) {
      const hi = nextBundleBound(db, lo, VALIDATE_SLICE);
      if (revocationRefsDiffer(db, { lo, hi }, version)) throw new Error("INVALID_MEMORY_REVOCATION_INDEX");
      touch();
      if (hi === null) break;
      lo = hi;
    }
  }
  // The open-turns table is derived from the sources the same way: a ready one is held to them, one slice of the turn sources at a time
  // (a table still being filled is read by nothing but the turns it already holds, so only a ready one is proven).
  if (full && version >= 9 && openTurnsReady(db)) {
    for (let lo: string | null = null; ;) {
      const hi: string | null = openTurnsBound(db, lo, VALIDATE_SLICE);
      if (openTurnsDiffer(db, lo, hi)) throw new Error("INVALID_MEMORY_OPEN_TURNS");
      touch();
      if (hi === null) break;
      lo = hi;
    }
  }
  if (structural) {
    if (version >= 2) {
      const settings = db.prepare("SELECT settings FROM memory_learning_config WHERE id=1").get();
      if (!settings || !learningSettingsSchemaFor(version).safeParse(JSON.parse(String(settings.settings))).success) throw new Error("INVALID_MEMORY_LEARNING_CONFIG");
    }
    // the late objects were checked above with their exact text here too (GitHub #50: the backup copy's schema-only inspection skips them)
    return new Set([...memoryRows, ...late, ...revokeLate, ...recallRows, ...checkpointRows, ...proofRows].map(row => row.name));
  }
  // The shape of the JSON columns. A file from outside this installation is always read in full. This
  // installation's own file, on a plain open, is read in full only when the memory schema version or the
  // revision of the shapes list below differs from the last open's (a marker beside the other cursors);
  // otherwise only the rows added since the last open (a rowid seek past the recorded high-water mark) are read.
  // The marker is deliberately NOT keyed on the app version: rows below a mark were already validated against
  // this same shapes list, and the columns carry CHECK(json_valid) and are written as JSON.stringify of an
  // object or array, so a row below the mark cannot have changed shape. Rows written by any other build,
  // including older ones that keep no marks, land above the mark or make a table's newest rowid fall below it
  // (rows deleted, rowids reused), and that table is then read in full. So an app update alone needs no full
  // read (on a large messages.db it blocked startup for minutes); a change to the shapes list or the schema
  // version still forces one.
  // A read of rows past `from` (every row when null) up to `newest`, in slices of VALIDATE_ROWS rowids with a progress note between them.
  // It is announced when the range is substantial: a file with no usable mark, or one whose tail since the last launch is large
  // (a heavy user's file can add that much between two launches), would otherwise read for a long time with no note up.
  const announceIfLarge = (from: number | null, newest: number) => { if (newest - (from ?? 0) > FULL_READ_NOTE_ROWS) fullRead(); };
  // Every read is bounded on both sides: rowids in (lo, hi], in slices of VALIDATE_ROWS (a range that fits one slice is one slice). Nothing reads past `newest`,
  // so a row written after the range was fixed (or past a capped tail) is never read, and never fails a slice it is not in.
  const anyInChunks = (table: string, from: number | null, newest: number, bad: (lowExclusive: number, highInclusive: number, fromStart: boolean) => boolean): boolean => {
    // fromStart: the slice begins at the table's first row (a read with no usable mark): it is bounded above only, the lower bound would be the table's start
    let lo = from ?? Number(db.prepare(`SELECT min(rowid) AS n FROM ${table}`).get()?.n ?? 1) - 1;
    const startedAt = lo, fresh = from === null;
    // at least one bounded read, even for an empty range (one seek that finds nothing: the check always looked)
    do {
      const hi = Math.max(lo, Math.min(newest, lo + VALIDATE_ROWS));
      if (bad(lo, hi, fresh && lo === startedAt)) return true;
      lo = hi;
      if (lo < newest) touch();
    } while (lo < newest);
    return false;
  };
  const shapes = SHAPES, shapesRevision = SHAPES_REVISION;
  const track = Boolean(options.incrementalShapes);
  // The idle sweep reads at most `tailRows` rowids past each mark per call (the marks are its cursor) and never reads a table with no usable mark: a start does that.
  const tailEnd = (table: string, from: number | null): number => {
    const newest = Number(db.prepare(`SELECT max(rowid) AS n FROM ${table}`).get()?.n ?? 0);
    if (options.tailRows === undefined) return newest;
    if (from === null) throw new Error("MEMORY_SHAPE_MARK_MISSING");
    return Math.min(newest, from + options.tailRows);
  };
  let marks: Record<string,number> | null = null, legacyMarker = false;
  if (track) {
    try {
      const saved = JSON.parse(String(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(SHAPE_MARKER)?.intent ?? "null"));
      if (saved && saved.schema === version && saved.marks && typeof saved.marks === "object") {
        // Markers written before the revision field ({schema, app, marks}) were taken against exactly this
        // shapes list (unchanged since that format landed in fc88150b0), so they are accepted and upgraded.
        if (saved.shapes === shapesRevision) marks = saved.marks;
        else if (saved.shapes === undefined && "app" in saved) { marks = saved.marks; legacyMarker = true; }
      }
    } catch { /* checked in full */ }
  }
  const next: Record<string,number> = {};
  for (const [table,column,kind] of shapes) {
    const key = `${table}.${column}`, mark = marks?.[key];
    const from = typeof mark === "number" && Number.isSafeInteger(mark) && Number(db.prepare(`SELECT max(rowid) AS n FROM ${table}`).get()?.n ?? 0) >= mark ? mark : null;
    const newest = tailEnd(table, from);
    announceIfLarge(from, newest);
    if (anyInChunks(table, from, newest,
      (lo, hi, start) => Boolean(start ? db.prepare(`SELECT 1 FROM ${table} WHERE rowid<=? AND json_type(${column})!=? LIMIT 1`).get(hi, kind) : db.prepare(`SELECT 1 FROM ${table} WHERE rowid>? AND rowid<=? AND json_type(${column})!=? LIMIT 1`).get(lo, hi, kind)))) throw new Error("INVALID_MEMORY_JSON_SHAPE");
    next[key] = newest;
  }
  // Column value checks keep their marks in the same marker but are NOT part of the shapes list above: the
  // shapes revision is unchanged, so markers written before this check stay valid for the JSON shapes. A marker
  // without an entry for a check reads that column in full once and records it.
  const key = "memory_records.assertion", table = "memory_records";
  const mark = marks?.[key], rawNewest = Number(db.prepare(`SELECT max(rowid) AS n FROM ${table}`).get()?.n ?? 0);
  const from = typeof mark === "number" && Number.isSafeInteger(mark) && rawNewest >= mark ? mark : null;
  const newest = tailEnd(table, from);
  announceIfLarge(from, newest);
  const BAD_ASSERTION = "assertion NOT IN ('owner-statement','tool-observation','assistant-inference','unverified-import')";
  if (anyInChunks(table, from, newest,
    (lo, hi, start) => Boolean(start ? db.prepare(`SELECT 1 FROM ${table} WHERE rowid<=? AND ${BAD_ASSERTION} LIMIT 1`).get(hi) : db.prepare(`SELECT 1 FROM ${table} WHERE rowid>? AND rowid<=? AND ${BAD_ASSERTION} LIMIT 1`).get(lo, hi)))) throw new Error("INVALID_MEMORY_ASSERTION");
  next[key] = newest;
  if (version >= 2) {
    const settings = db.prepare("SELECT settings FROM memory_learning_config WHERE id=1").get();
    if (!settings || !learningSettingsSchemaFor(version).safeParse(JSON.parse(String(settings.settings))).success) throw new Error("INVALID_MEMORY_LEARNING_CONFIG");
    // The record-details anti-join keeps its newest-rowid mark in the same marker, like the assertion check
    // above: a marker without the key, or a table whose newest rowid fell below the mark, reads in full once.
    const detailsKey = "memory_records.details", detailsMark = marks?.[detailsKey];
    const detailsFrom = typeof detailsMark === "number" && Number.isSafeInteger(detailsMark) && rawNewest >= detailsMark ? detailsMark : null;
    const detailsNewest = tailEnd(table, detailsFrom);
    announceIfLarge(detailsFrom, detailsNewest);
    const noDetails = "SELECT 1 FROM memory_records r LEFT JOIN memory_record_details d ON r.id=d.record_id AND r.version=d.record_version WHERE d.record_id IS NULL";
    if (anyInChunks("memory_records", detailsFrom, detailsNewest,
      (lo, hi, start) => Boolean(start ? db.prepare(`${noDetails} AND r.rowid<=? LIMIT 1`).get(hi) : db.prepare(`${noDetails} AND r.rowid>? AND r.rowid<=? LIMIT 1`).get(lo, hi)))) throw new Error("INVALID_MEMORY_RECORD_DETAILS");
    next[detailsKey] = detailsNewest;
  }
  // Written last, so a refused check never records a mark past rows it did not accept.
  // a read-only start only reads: the marker is a cache of what was already checked, so leaving it stale costs one re-check at the next normal start
  if (track && !isReadOnly() && (legacyMarker || JSON.stringify(next) !== JSON.stringify(marks))) {
    // The marker rides on the workspace scope, which is never retired. An unordered LIMIT 1 picked whichever scope
    // the index returned first (a team or room scope), and that scope could then not be removed or renamed away.
    const scope = db.prepare("SELECT id FROM memory_scopes ORDER BY kind='workspace' DESC, rowid LIMIT 1").get()?.id;
    if (scope != null) db.prepare("INSERT INTO memory_scope_bindings VALUES(?,?,'system','memory-shape-check',0,'granted',?) ON CONFLICT(id) DO UPDATE SET intent=excluded.intent,scope_id=excluded.scope_id")
      .run(SHAPE_MARKER, scope, JSON.stringify({ schema: version, shapes: shapesRevision, marks: next }));
  }
  if(full && version>=4 && db.prepare(`SELECT 1 FROM memory_learning_events e WHERE
    NOT EXISTS(SELECT 1 FROM memory_scopes s WHERE s.id=e.scope_id)
    OR (e.record_id IS NOT NULL AND e.record_version IS NOT NULL AND NOT EXISTS(SELECT 1 FROM memory_records r WHERE r.id=e.record_id AND r.version=e.record_version)) LIMIT 1`).get())throw new Error("INVALID_MEMORY_LEARNING_EVENT");
  // Every active lesson is served by the event ledger's undo path (design 15).
  if (full && version >= 5 && db.prepare(`SELECT 1 FROM memory_lessons l WHERE l.state='active'
    AND (l.learning_event_id IS NULL OR NOT EXISTS(SELECT 1 FROM memory_learning_events e WHERE e.id=l.learning_event_id)) LIMIT 1`).get()) throw new Error("INVALID_MEMORY_LESSON_EVENT");
  // the late objects were checked above with their exact text: they are memory's own objects too (the installation snapshot skips them)
  return new Set([...memoryRows, ...late, ...revokeLate, ...recallRows, ...checkpointRows, ...proofRows].map(row => row.name));
}

/** Consistent single-file copy of a v1 messages.db, taken before the one-way
 * v1 -> v2 memory migration so a 0.1.53 install can be restored by hand.
 * Lives beside messages.db in the data dir; backup sweeps classify it as
 * excluded so it is never archived twice or restored as live data. */
export const MEMORY_PRE_V2_SNAPSHOT = "messages.pre-memory-v2.db";
/** The same, taken before the v2 -> v3 migration (0.1.61), so a 0.1.60
 * reinstall can use the file as it was. */
export const MEMORY_PRE_V3_SNAPSHOT = "messages.pre-memory-v3.db";

export const MEMORY_PRE_V4_SNAPSHOT = "messages.pre-memory-v4.db";

/** Why an upgrade did not run or did not finish, for the app to show a person.
 * `code` comes from a closed set; the message is plain sentences. */
export type MemoryMigrationCode = "MEMORY_MIGRATION_DISK_SPACE" | "MEMORY_SCHEMA_NEWER";
export class MemoryMigrationError extends Error {
  readonly code: MemoryMigrationCode;
  readonly needBytes?: number;
  readonly freeBytes?: number | null;
  readonly shortBytes?: number;
  readonly newerVersion?: number;
  constructor(code: MemoryMigrationCode, message: string, detail: { needBytes?: number; freeBytes?: number | null; shortBytes?: number; newerVersion?: number } = {}) {
    super(message);
    this.name = "MemoryMigrationError";
    this.code = code;
    Object.assign(this, detail);
  }
}

/** "1.3 GB" / "640 MB", rounded up so a person who frees exactly that much has enough. */
export function describeBytes(bytes: number): string {
  const mb = Math.max(1, Math.ceil(bytes / 1048576));
  return mb >= 1024 ? `${(Math.ceil(bytes / 107374182.4) / 10).toFixed(1)} GB` : `${mb} MB`;
}

function diskSpaceError(needBytes: number, freeBytes: number | null, happened: "before" | "during"): MemoryMigrationError {
  // "During": the check passed (or the volume could not say), so the free figure
  // already proved wrong; never ask for less than one more working margin.
  const shortBytes = happened === "before"
    ? Math.max(0, needBytes - (freeBytes ?? 0))
    : Math.max(needBytes - (freeBytes ?? 0), MIN_HEADROOM_BYTES);
  const message = happened === "before"
    ? `MEMORY_MIGRATION_DISK_SPACE: Murage needs about ${describeBytes(needBytes)} of free disk space to upgrade your memory and only ${describeBytes(freeBytes ?? 0)} is free. Free up at least ${describeBytes(shortBytes)} (empty the Trash or remove files you no longer need), then open Murage again. Nothing has been changed.`
    : `MEMORY_MIGRATION_DISK_SPACE: The disk filled up while Murage was upgrading your memory. Nothing was changed and the partial copy was removed. Free up at least ${describeBytes(shortBytes)}, then open Murage again.`;
  return new MemoryMigrationError("MEMORY_MIGRATION_DISK_SPACE", message, { needBytes, freeBytes, shortBytes });
}

function memorySchemaNewerError(newerVersion: number): MemoryMigrationError {
  return new MemoryMigrationError("MEMORY_SCHEMA_NEWER",
    `MEMORY_SCHEMA_NEWER: Your data was last opened by a newer version of Murage (memory format ${newerVersion}; this version reads up to ${MEMORY_SCHEMA_VERSION}). Install the latest version of Murage to open it. To keep using this version instead, quit Murage and run the newer version's downgrade step: installation-recovery memory-downgrade --data-dir <your Murage data folder> --to ${MEMORY_SCHEMA_VERSION}.`,
    { newerVersion });
}

/** SQLITE_FULL (errcode 13), ENOSPC, or their messages, whichever layer reported it. */
export function isDiskFullError(error: unknown): boolean {
  const e = error as { errcode?: number; code?: string; message?: string } | null;
  if (!e) return false;
  return e.errcode === 13 || e.code === "ENOSPC" || /disk is full|SQLITE_FULL|ENOSPC|no space left/i.test(String(e.message ?? ""));
}

export type MemoryMigrationPhase = { phase: "checking" | "copying" | "migrating"; from: number; dbBytes: number; copyBytes: number; needBytes: number; freeBytes: number | null; partialPath?: string };

export interface MigrateMemoryOptions {
  snapshotV3Path?: string;
  /** Where to write the pre-migration copy of a v1 file. Omitted: no copy (restore/merge paths, tests). */
  snapshotPath?: string;
  /** Where to write the pre-migration copy of a v2 file. Omitted: no copy. */
  snapshotV2Path?: string;
  /** Free bytes on the volume that holds the copy. Default: statfs of the copy's folder; no copy path, no check. */
  freeBytes?: () => number | null;
  /** Writes the consistent copy to the given path. Default: VACUUM INTO. A test injects a failing disk here. */
  copy?: (db: DatabaseSync, path: string) => void;
  /** Called when the upgrade enters its blocking stretch (one transaction whose statements, such as a DROP INDEX over a multi-GB
   * table or the commit, cannot be cut into slices): returns a heartbeat that keeps the start-up note moving while the server thread
   * is blocked. `end()` is always called. Never throws into the upgrade. */
  onBlocking?: (first: BlockingStep, from?: number) => BlockingHeartbeat;
  /** Called as each step starts, for the start-up screen. Never throws into the upgrade. */
  onPhase?: (event: MemoryMigrationPhase) => void;
  /** Called before validation reads a substantial range (a changed schema or shape list, the upgrade's reference sweep, or a large
   * tail of rows added since the last launch), and again between the slices of that read, so the start-up note is up before the long
   * part and keeps moving through it. Never throws into the upgrade. */
  onValidating?: () => void;
}

/** The copy is written beside its final name and renamed into place, so a file
 * at the final name is always complete (an app quit or killed mid-copy leaves
 * only the `.partial` name, which the next start discards). */
export const MEMORY_SNAPSHOT_PARTIAL_SUFFIX = ".partial";

/** The copy must open, pass SQLite's quick check and carry the version being left, or it is not a way back. */
function verifySnapshot(path: string, version: number) {
  let copy: DatabaseSync | undefined;
  try {
    copy = openSqlite(path, { readOnly: true });
    const check = copy.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    if (Object.values(check ?? {})[0] !== "ok") throw new Error("the copy failed SQLite's quick check");
    const found = Number(copy.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version);
    if (found !== version) throw new Error(`the copy is version ${found}, expected ${version}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`MEMORY_SCHEMA_SNAPSHOT_FAILED: ${reason}`), { code: "MEMORY_SCHEMA_SNAPSHOT_FAILED", cause: error });
  } finally { try { copy?.close(); } catch { /* never opened */ } }
}

function snapshotBeforeMigration(db: DatabaseSync, path: string, options: MigrateMemoryOptions, plan: { needBytes: number }, version: number) {
  const partial = `${path}${MEMORY_SNAPSHOT_PARTIAL_SUFFIX}`;
  removePartial(partial); // a killed earlier attempt
  if (existsSync(path)) {
    // an earlier attempt already preserved the older file; it is checked, not trusted
    verifySnapshot(path, version);
    if (settledCopyKept(path)) return;
  }
  if (db.isTransaction) throw new Error("MEMORY_SCHEMA_SNAPSHOT_FAILED: VACUUM INTO cannot run inside a transaction");
  try {
    (options.copy ?? ((handle, target) => { handle.prepare("VACUUM INTO ?").run(sqliteFilePath(target)); }))(db, partial);
    noteWrittenFile("database-copy", partial); // its logical size: the only count of it on win32 (io-written.ts)
    try { chmodSync(partial, 0o600); } catch { /* matches messages.db handling on platforms without POSIX modes */ }
    // the copy settles itself before it is verified and named (settle-copy.ts): no deleted conversation stays in its search index
    settleFtsCopy(partial, { check: false });
    // VACUUM INTO never fsyncs its output, and the upgrade that follows commits
    // with synchronous=FULL: flush the copy before it gets its final name, and
    // the folder after, so a power cut cannot leave a v4 messages.db beside a
    // copy whose pages never reached the disk.
    flushFile(partial);
    verifySnapshot(partial, version);
    // A previous snapshot may be the only copy of a chat. Keep it where Forget lists rescue folders.
    const earlier = [...SQLITE_SIDECARS, ""].map(suffix => path + suffix).filter(file => existsSync(file));
    if (earlier.length) {
      const saved = mkdtempSync(`${dirname(path)}-rescue-${new Date().toISOString().replace(/[:.]/g, "-")}-`);
      flushFolder(dirname(saved));
      for (const file of earlier) renameWithRetry(file, join(saved, basename(file)));
      flushFolder(saved);
    }
    renameWithRetry(partial, path);
    flushFolder(dirname(path));
  } catch (error) {
    try { removePartial(partial); } catch { /* partial output already absent */ }
    if (isDiskFullError(error)) {
      let free: number | null = null;
      try { free = options.freeBytes ? options.freeBytes() : freeBytesFor(path); } catch { /* unknown */ }
      throw Object.assign(diskSpaceError(plan.needBytes, free, "during"), { cause: error });
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw Object.assign(new Error(`MEMORY_SCHEMA_SNAPSHOT_FAILED: ${reason}`), { code: "MEMORY_SCHEMA_SNAPSHOT_FAILED", cause: error });
  }
}

/** The file calls that make the copy durable, as one object so a test can
 * observe their order (vi.mock cannot reach node:fs here). */
export const memorySnapshotIo = { fsyncSync, renameSync };
/** The copy and the side files SQLite writes beside it: VACUUM INTO keeps a
 * rollback journal for its output, and a real full disk leaves
 * `<name>.partial-journal` behind (seen on a 48 MB tmpfs). */
function removePartial(partial: string) {
  // and the settle's own VACUUM INTO file beside it (settle-copy.ts, SMOOTH-FTS-MERGE R6.1)
  for (const base of [partial, `${partial}${SETTLE_INTO_SUFFIX}`]) for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${base}${suffix}`, { force: true });
}
function flushFile(path: string) {
  const fd = openSync(path, "r+");
  try { memorySnapshotIo.fsyncSync(fd); } finally { closeSync(fd); }
}
function flushFolder(path: string) {
  if (process.platform === "win32") return; // NTFS commits the rename itself; a folder cannot be opened for fsync
  let fd: number | undefined;
  try { fd = openSync(path, "r"); memorySnapshotIo.fsyncSync(fd); } catch { /* some file systems refuse a folder fsync */ } finally { if (fd !== undefined) closeSync(fd); }
}
/** Windows: a virus scanner or indexer can hold a just-written file for a
 * moment, failing the rename with EPERM/EBUSY/EACCES. Retry for about 2 s. */
function renameWithRetry(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try { memorySnapshotIo.renameSync(from, to); return; } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 20 || !(code === "EPERM" || code === "EBUSY" || code === "EACCES")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/** Free bytes from a statfs result, or null when the volume does not report a
 * usable size (some network and FUSE mounts answer all zeros): unknown, not full. */
export function freeBytesFromStatfs(stats: { blocks: number | bigint; bavail: number | bigint; bsize: number | bigint }): number | null {
  const blocks = Number(stats.blocks), bavail = Number(stats.bavail), bsize = Number(stats.bsize);
  if (!Number.isFinite(blocks) || !Number.isFinite(bavail) || !Number.isFinite(bsize) || blocks <= 0 || bsize <= 0 || bavail < 0) return null;
  return bavail * bsize;
}
function freeBytesFor(path: string): number | null {
  return freeBytesFromStatfs(statfsSync(dirname(path)));
}

/** Bytes the pre-migration copy will take (VACUUM INTO writes live pages only). */
function liveBytes(db: DatabaseSync): { dbBytes: number; copyBytes: number } {
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size ?? 4096);
  const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count ?? 0);
  const free = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);
  return { dbBytes: pages * pageSize, copyBytes: Math.max(0, pages - free) * pageSize };
}
/** Room the upgrade transaction itself needs in the write-ahead log. */
const MIN_HEADROOM_BYTES = 64 * 1048576;
const migrationHeadroom = (copyBytes: number) => Math.max(MIN_HEADROOM_BYTES, Math.ceil(copyBytes * 0.1));

/** Tier 1 amended v5 in place (design note D5: no published release carries v5, the published and draft releases carry 2). A development
 * build that ran the earlier v5 holds memory_lessons and memory_feedback in the old shape. Rebuild just those two tables, in one
 * transaction, before anything validates: old free-text lessons become notes for the owner's chats (a shared copy keeps its scope). */
export function upgradeDevelopmentV5(db: DatabaseSync): boolean {
  const lessons = db.prepare("SELECT sql FROM sqlite_schema WHERE name='memory_lessons'").get();
  if (!lessons || String(lessons.sql).includes("where_")) return false;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get() || Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version) !== 5) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`DROP INDEX IF EXISTS memory_lessons_bot_state; DROP INDEX IF EXISTS memory_feedback_bot_created;
      ALTER TABLE memory_lessons RENAME TO memory_lessons_dev; ALTER TABLE memory_feedback RENAME TO memory_feedback_dev;`);
    db.exec(BOT_LEARNING_SCHEMA);
    db.exec(`INSERT INTO memory_feedback(id,bot_id,thread_id,message_id,target_message_id,target_turn_id,target_action,polarity,strength,correction,confidence,state,scope,acknowledged_at,created_at)
        SELECT id,bot_id,thread_id,message_id,target_message_id,target_turn_id,target_action,polarity,strength,correction,confidence,state,scope,acknowledged_at,created_at FROM memory_feedback_dev;
      INSERT INTO memory_lessons(id,version,parent_id,bot_id,scope,recipients,kind,text,origin,state,evidence,prospect_derived,learning_event_id,created_at,decided_at)
        SELECT id,version,parent_id,bot_id,CASE WHEN scope='bot' AND parent_id IS NULL THEN 'owner' ELSE scope END,recipients,'note',text,origin,state,evidence,prospect_derived,learning_event_id,created_at,decided_at FROM memory_lessons_dev;
      DROP TABLE memory_lessons_dev; DROP TABLE memory_feedback_dev;`);
    db.exec("COMMIT");
    return true;
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
}

/** The first memory schema version whose upgrade steps leave every row a proof reads as it was. */
export const DEFERRED_PROOFS_FROM = 6;
/** A v9 file written by an earlier build of the 1.0.2 lineage-cold lane (its two cold-lineage indexes, no open-turns table: the scale
 * rig and development installs) is brought to the v9 this build validates, in constant time: the two indexes are dropped and the
 * open-turns tables and triggers are created empty and not ready, exactly as the v8 -> v9 step leaves them (open-turns.ts fills
 * them in slices after listen). A file of any other shape is left alone. */
export function upgradeDevelopmentV9(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get() || Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version) !== 9) return false;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(OPEN_TURNS_TABLE)) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`DROP INDEX IF EXISTS memory_disclosure_outputs_cover; DROP INDEX IF EXISTS memory_sources_kind_outcome;`);
    db.exec(OPEN_TURNS_SCHEMA);
    db.prepare("INSERT OR IGNORE INTO memory_open_turns_build(id,boot,ready,cursor,done,started_at) VALUES(1,0,0,NULL,0,?)").run(Date.now());
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  return true;
}

/** A v10 file an earlier build of the 1.0.2 write-time lane wrote holds the carry table with its old key (no child thread, a NULL thread for
 * a record child). Rebuilt in one transaction before anything validates, every row kept: the old key could not hold two rows that differ
 * only by the child's thread, so no row was ever merged away by the new one. */
export function upgradeDevelopmentV10Carry(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get() || Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version) !== 10) return false;
  const held = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='memory_lineage_carry'").get();
  if (!held || String(held.sql).includes("child_ref,child_thread_no)")) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("ALTER TABLE memory_lineage_carry RENAME TO memory_lineage_carry_old");
    db.exec(LINEAGE_CARRY_SQL);
    db.exec("INSERT OR IGNORE INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) SELECT parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,coalesce(child_thread_no,0) FROM memory_lineage_carry_old");
    db.exec("DROP TABLE memory_lineage_carry_old");
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  return true;
}
/** The checks table's text once a deny_generation column (any declaration) is dropped, or undefined (no such column, or it cannot go). */
function checksWithoutDenyGeneration(sql: string): string | undefined {
  const scratch = openSqlite(":memory:");
  try {
    scratch.exec(sql);
    if (!scratch.prepare("SELECT 1 FROM pragma_table_info('memory_session_checks') WHERE name='deny_generation'").get()) return undefined;
    scratch.exec("ALTER TABLE memory_session_checks DROP COLUMN deny_generation");
    return String(scratch.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='memory_session_checks'").get()?.sql);
  } catch { return undefined; } finally { scratch.close(); }
}
/** MAIN-RULING :6822 (q1026-mem1019): two derived objects a 1.0.19 home can hold out of shape are repaired before anything validates,
 * never refused. Anything else out of shape is still refused. A read-only start changes nothing. One transaction.
 *  - The pending group (RECALL_PENDING_OBJECTS) not whole or not the 1.0.19 text: the table is derived (RECALL_DERIVED_TABLES; ids only,
 *    no words; this build builds no view and purges any leftover row at every open), so the group goes with its storage charge. That is
 *    the 1.0.20 candidate's state: ensureRecallViewSchema puts it back empty and moves the epoch, so every view is stale.
 *  - The checks table with a deny_generation column under other text than the candidate's: the column goes, every row stays (it carried
 *    only the footprint's dg, session-proof-schema.ts), and only when what is left is exactly the 1.0.19 table. */
export function repairDerivedAtOpen(db: DatabaseSync): boolean {
  if (Number(db.prepare("PRAGMA query_only").get()?.query_only) === 1) return false;
  // only a file at this build's memory version or older: a newer release's file is never rewritten here (the start ends MEMORY_SCHEMA_NEWER)
  let version = NaN;
  try { version = Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version); } catch { /* no or unreadable meta: validation decides */ }
  if (!(version <= MEMORY_SCHEMA_VERSION)) return false;
  const names = RECALL_PENDING_OBJECTS as readonly string[], shipped = recallSchemaObjects();
  const pending = (db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name IN (?,?,?,?) OR tbl_name='memory_recall_view_pending'").all(...names) as SchemaRow[]);
  const pendingOff = pending.length > 0 && !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_epoch'").get()
    && (pending.length !== names.length || pending.some(row => { const want = shipped.get(row.name); return !names.includes(row.name) || !want || row.type !== want.type || row.tbl_name !== want.tbl_name || row.sql !== want.sql; }));
  const checks = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='memory_session_checks'").get()?.sql as string | undefined;
  const checksWanted = sessionProofSchemaObjects().get("memory_session_checks")!.sql;
  const checksOff = checks !== undefined && checks !== checksWanted && checks !== sessionChecksCandidateSql() && checksWithoutDenyGeneration(checks) === checksWanted;
  if (!pendingOff && !checksOff) return false;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (pendingOff) {
      // DROP TABLE fires no delete trigger: the rows' charge comes off the meter here (derived too; a leftover purge zeroes it)
      if (pending.some(row => row.type === "table" && row.name === "memory_recall_view_pending") && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_recall_storage'").get())
        db.prepare("UPDATE memory_recall_storage SET bytes=max(0,bytes-512*(SELECT count(*) FROM memory_recall_view_pending)) WHERE id=1").run();
      for (const row of pending) if ((row.type === "trigger" || row.type === "index") && !row.name.startsWith("sqlite_")) db.exec(`DROP ${row.type.toUpperCase()} IF EXISTS "${row.name.replaceAll('"', '""')}"`);
      db.exec("DROP TABLE IF EXISTS memory_recall_view_pending");
    }
    if (checksOff) db.exec("ALTER TABLE memory_session_checks DROP COLUMN deny_generation");
    db.exec("COMMIT");
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
  return true;
}
/** WARM C-R4 on a current-version (v14) open: the probe, and only when it hits, the stamp in one transaction of its own. */
function stampAtOpen(db: DatabaseSync): void {
  // a read-only connection never writes: its unstamped rows read today's rule (Infinity), fail closed
  if (Number(db.prepare("PRAGMA query_only").get()?.query_only) === 1) return;
  if (!db.prepare("SELECT 1 FROM memory_deny_pending WHERE written_lsn IS NULL LIMIT 1").get()) return;
  db.exec("BEGIN IMMEDIATE");
  try { stampUnwrittenPending(db); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function migrateMemorySchema(db: DatabaseSync, initialMode: "off" | "active" = "off", options: MigrateMemoryOptions = {}) {
  upgradeDevelopmentV5(db);
  upgradeDevelopmentV9(db);
  upgradeDevelopmentV10Carry(db);
  repairDerivedAtOpen(db);
  // Validation is cut into slices that report; the one statement it cannot cut (a table's whole-table reference check) runs under a
  // heartbeat of its own, started just before it and ended just after, so the note keeps moving while the server thread is blocked.
  const heldByHeartbeat = <T>(run: () => T): T => {
    let beat: BlockingHeartbeat | undefined;
    try { beat = options.onBlocking?.("validating"); } catch { /* a status write never stops validation */ }
    try { return run(); } finally { try { beat?.end(); } catch { /* as above */ } }
  };
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get();
  // Structure, meta and row shapes on every open; the whole-file reference sweep only when this open is actually going to rewrite the
  // schema AND the step changes rows: from memory v6 on no step changes a row that a proof reads, so the sweep and the index proofs are
  // done by the background integrity pass (integrity-pass.ts) after the server listens, and the file is not read in full here.
  if (exists) validateMemorySchema(db, { incrementalShapes: true, onFullRead: options.onValidating, onProgress: options.onValidating, hold: heldByHeartbeat, references: () => { const version = Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version); return version !== MEMORY_SCHEMA_VERSION && version < DEFERRED_PROOFS_FROM; } });
  if (exists) startupMark("validateMemorySchema");
  const from = exists ? Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version) : 0;
  const plan: { needBytes: number; probe: () => number | null } = { needBytes: 0, probe: () => null };
  if (exists) {
    // WARM C-R4 PLACEMENT [R2.2-A4]: a v14 file returns early from this branch, so the start-up stamp runs here, before the return
    if (from === MEMORY_SCHEMA_VERSION) { dropDraftIndexes(db); stampAtOpen(db); ensureRevokeLateObjects(db); ensureRecordKeys(db); schemaStep(db, "memory_recall_epoch", local => ensureRecallViewSchema(local, { purge: false })); schemaStep(db, "memory_session_checks", ensureSessionProofSchema); schemaStep(db, "memory_checkpoint_heads", ensureCheckpointSchema); return; }
    // One copy per upgrade, chosen by the version being left: a 0.1.61 (v2)
    // file goes straight to v4 with a single pre-v3 copy. The pre-v4 copy
    // exists only for a development build that stopped at v3.
    // Fail closed: without the copy the upgrade would be irreversible for a 0.1.53 (v1) or 0.1.61 (v2) reinstall.
    const snapshot = from === 1 ? options.snapshotPath : from === 2 ? options.snapshotV2Path : from === 3 ? options.snapshotV3Path : undefined;
    const sizes = liveBytes(db);
    const copying = Boolean(snapshot) && !existsSync(snapshot!);
    // a copy is made once and settled once: the settle's VACUUM INTO needs about the copy's size again (settle-copy.ts, R6.1)
    const needBytes = (copying ? 2 * sizes.copyBytes : 0) + migrationHeadroom(sizes.copyBytes);
    plan.needBytes = needBytes;
    plan.probe = () => options.freeBytes ? options.freeBytes() : snapshot ? freeBytesFor(snapshot) : null;
    const emit = (phase: MemoryMigrationPhase["phase"], free: number | null) => {
      try { options.onPhase?.({ phase, from, ...sizes, needBytes, freeBytes: free, ...(snapshot ? { partialPath: `${snapshot}${MEMORY_SNAPSHOT_PARTIAL_SUFFIX}` } : {}) }); } catch { /* a status write never stops an upgrade */ }
    };
    let free: number | null = null;
    emit("checking", null);
    if (snapshot || options.freeBytes) {
      try { free = options.freeBytes ? options.freeBytes() : freeBytesFor(snapshot!); } catch { free = null; /* unknown volume: do not block */ }
      // Checked BEFORE anything is written: a short disk leaves messages.db untouched at its old version.
      if (free !== null && free < needBytes) throw diskSpaceError(needBytes, free, "before");
    }
    if (snapshot) { emit("copying", free); snapshotBeforeMigration(db, snapshot, options, { needBytes }, from); }
    emit("migrating", free);
  }
  db.exec("BEGIN IMMEDIATE");
  if (exists) startupMark("migrate.begin");
  let blocking: BlockingHeartbeat | undefined;
  try { if (exists) blocking = options.onBlocking?.("tables", from); } catch { /* a status write never stops an upgrade */ }
  const stepTo = (step: BlockingStep) => { try { blocking?.step(step); } catch { /* as above */ } };
  try {
    if (exists) {
      // v4 -> v5 widens the ledger's kind CHECK, which SQLite only allows by rebuilding the table.
      if (from === 4) db.exec(`${LEDGER_INDEXES.map(name => `DROP INDEX ${name};`).join("")} ALTER TABLE memory_learning_events RENAME TO memory_learning_events_v4;`);
      if (from === 10 || from === 11) db.exec(DOOR_EPOCH_UP_PRE);
      // 1.0.18's reclaim (root-set-reclaim.ts, a v13 file) handed the root-set tables back: the schema text below makes them again (IF NOT
      // EXISTS), empty, so the ones it handed back leave again in this transaction and the file stays reclaimed, start after start.
      const handedBack = from >= 13 && from <= 15 && Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='root_sets_dropped'").get()?.value ?? 0) === 1
        ? ROOT_SET_RECLAIM_TABLES.filter(name => !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)) : [];
      if (from >= 10 && from <= 14) { dropTempTriggersNamingRebuilt(db); db.exec(V15_UP_PRE); }
      // v16: the two refs triggers are made again with their v16 text below (CREATE ... IF NOT EXISTS would keep the old one)
      if (from >= 8) dropRefsTriggers(db);
      db.exec("ALTER TABLE memory_meta RENAME TO memory_meta_previous;");
      startupMark("migrate.rename");
      // v9 adds the open-turns table and its triggers, all created empty (constant time, whatever the history holds); the turns already
      // working are found afterwards in short slices (open-turns.ts), so no statement here reads a whole table.
      // (also without the optional receipts-state and scope-owner indexes, which would each read a whole table: see validateMemorySchema)
      db.exec(MEMORY_SCHEMA.replace(DISCLOSURE_STATE_INDEX, "").replace(`${SCOPE_OWNER_INDEX_SQL};\n`, ""));
      startupMark("migrate.schema");
      if (from === 4) db.exec("INSERT INTO memory_learning_events SELECT * FROM memory_learning_events_v4; DROP TABLE memory_learning_events_v4;");
      db.exec(`INSERT INTO memory_meta SELECT id,${MEMORY_SCHEMA_VERSION},installation_id,policy_revision,deletion_epoch,data_revision,mode FROM memory_meta_previous;
        DROP TABLE memory_meta_previous;`);
      // A trigger ON memory_meta (v10 memory_watermark_bump) moved with the rename, so the CREATE ... IF NOT EXISTS above skipped it and the
      // DROP just took it: made again here (only objects that are missing are created; from a v10 file on this is that trigger).
      db.exec(MEMORY_SCHEMA.replace(DISCLOSURE_STATE_INDEX, "").replace(`${SCOPE_OWNER_INDEX_SQL};\n`, ""));
      if (from === 10 || from === 11) db.exec(DOOR_EPOCH_UP_COPY);
      if (from >= 10 && from <= 14) db.exec(V15_UP_COPY);
      for (const name of handedBack) db.exec(`DROP TABLE IF EXISTS ${name}`);
      seedSessionIncarnations(db);
      // v14 (1.0.23 deny rule): the 1.0.22 marks the read-time rule does not imply become explicit rows, the two old mark tables go (deny-rule-migrate.ts)
      if (from >= 10 && from < 14) denyRuleUpgradeRows(db);
      // v14 (1.0.23 oneindex, same transaction): every per-view recall copy goes, forget work owed or not (recall-view-schema.ts)
      if (from < 14) dropRecallViewsAtSchema14(db, 0);
      if (from === 1) db.exec(`INSERT INTO memory_record_details(record_id,record_version,partition,attention,claim_status,observed_at)
        SELECT id,version,CASE kind WHEN 'source' THEN 'episodic' WHEN 'checkpoint' THEN 'working' WHEN 'procedure' THEN 'procedural' WHEN 'identity' THEN 'identity' ELSE 'semantic' END,
          CASE WHEN state IN ('archived','superseded','deleted') THEN 'historical' ELSE 'useful' END,
          CASE WHEN state='candidate' THEN 'provisional' ELSE 'current' END,NULL FROM memory_records;`);
      // A v6 file keeps its output index and lineage: v7 adds two empty
      // tables, and its full root sets are converted right after this
      // transaction, before the server takes traffic, one small transaction
      // per set (root-set-compaction.ts finishLineageStorageAtStartup).
      // v8: the revocation index starts empty and not ready; the triggers keep every receipt
      // written from here on, and the start-up backfill (revocation-index.ts) fills the rest in
      // resumable slices before the flag is set. Until then revocation reads the JSON.
      if (from < 9) db.prepare("INSERT INTO memory_open_turns_build(id,boot,ready,cursor,done,started_at) VALUES(1,0,0,NULL,0,?)").run(Date.now());
      // v10: the write-time lineage tables are created empty and not ready; lineage-backfill.ts fills them after listen (DESIGN-WRITETIME 4).
      if (from < 10) seedWritetime(db, false);
      // v16: the refs of receipts revoked before this step (and their MALFORMED_REF rows) are not held yet: the index is not ready, and the
      // start-up backfill (revocation-index.ts) rebuilds it in budgeted slices from the first bundle; until then a Forget reads the JSON.
      // M19 S2-REST (s2rest-repair.ts REPAIR_CURSOR, MAIN-RULING :20811): every step up to v16 owes the repair from the first chat, so a
      // file 1.0.25 wrote to while rolled back is visited again; one row, deleted when the repair ends
      if (from < 16) db.exec("CREATE TABLE IF NOT EXISTS transcript_index_state(name TEXT PRIMARY KEY, done INTEGER NOT NULL, cursor INTEGER NOT NULL, skipped INTEGER NOT NULL) WITHOUT ROWID; INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('revoke_repair_cursor',0,0,0);");
      if (from >= 8) db.prepare("UPDATE memory_revocation_index_build SET ready=0,cursor=NULL,done=0,total=(SELECT count(*) FROM memory_disclosures),started_at=?,finished_at=NULL WHERE id=1").run(Date.now());
      if (from < 8) {
        stepTo("indexes");
        db.prepare("INSERT INTO memory_revocation_index_build(id,ready,cursor,done,total,started_at) VALUES(1,0,NULL,0,(SELECT count(*) FROM memory_disclosures),?)").run(Date.now());
        startupMark("migrate.revocationRow");
      }
      if (from < 6) {
        stepTo("backfill");
        db.exec(OUTPUT_INDEX_BACKFILL);
        // (no root sets are made: an upgrade converts into none, STORAGE-AUDIT 2; the write-time backfill reads the receipts themselves)
      }
      if (from === 6) {
        stepTo("indexes");
        // The v6 member index (memory_root_set_members_root) is NOT dropped here. Freeing it is one statement over a multi-gigabyte index that
        // measured 153 s on a real 48 GB history, and it blocked the server. A v7/v8 file may carry it (validateMemorySchema accepts exactly that
        // definition); nothing reads it, and the owner's space hand-back (reclaimLineageSpace) drops it just before the VACUUM that returns its pages.
      }
      // (a v6 file's root sets are not converted to v7 chains any more: v10 never writes a root set, and the write-time backfill reads the v6
      // sets as they are, STORAGE-AUDIT 2)
    } else {
      db.exec(MEMORY_SCHEMA);
      // No scopes, sources or bindings yet: the child-key indexes cost nothing now (a file that lacks them gets them before listen).
      for (const index of FK_CHILD_INDEXES) db.exec(index.sql);
      // No records yet: the owner-tail table is complete now, and its triggers keep it so from the first record.
      db.exec(OWNER_TAIL_SCHEMA);
      db.prepare(`INSERT INTO ${OWNER_TAIL_BUILD}(id,ready) VALUES(1,1)`).run();
      db.prepare("INSERT INTO memory_meta(id,schema_version,installation_id,mode) VALUES(1,?,?,?)").run(MEMORY_SCHEMA_VERSION,randomUUID(),initialMode);
      // No records yet: every record gets its age key from its insert trigger (1.0.3 lane 2).
      ensureRecordKeys(db);
      // No receipts yet: the triggers keep the index complete from the first one.
      db.prepare("INSERT INTO memory_revocation_index_build(id,ready,cursor,done,total,started_at,finished_at) VALUES(1,1,NULL,0,0,?1,?1)").run(Date.now());
      // No sources yet: the triggers keep the open turns complete from the first one.
      db.prepare("INSERT INTO memory_open_turns_build(id,boot,ready,cursor,done,started_at,finished_at) VALUES(1,0,1,NULL,0,?1,?1)").run(Date.now());
      // No messages yet: every line gets its lineage at write from the first one.
      seedWritetime(db, true);
      // No memory yet: nothing for the 1.0.4 number scrub to rewrite (scrub-state.ts).
      seedScrubPassDone(db);
    }
    // When output lineage began (v6).
    db.prepare("INSERT OR IGNORE INTO memory_lineage_meta(id,since) VALUES(1,?)").run(Date.now());
    if (from < 2) {
      // a fresh install starts on the current (v3) settings and has no ledger to seed; an older file starts on v2 in Review mode and is moved to v3 below
      const learning = exists ? { ...DEFAULT_MEMORY_LEARNING_V2, reviewMode: true } : DEFAULT_MEMORY_LEARNING;
      db.prepare("INSERT INTO memory_learning_config VALUES(1,0,?)").run(JSON.stringify(learning));
    } else if (from < 4) {
      // Settings change shape only on the way to v4; a v4 file already holds the current shape.
      const row=db.prepare("SELECT revision,settings FROM memory_learning_config WHERE id=1").get()!;
      const old=memoryLearningV1Schema.parse(JSON.parse(String(row.settings)));
      db.prepare("UPDATE memory_learning_config SET settings=? WHERE id=1").run(JSON.stringify(upgradeMemoryLearning(old,Number(row.revision))));
      if(Number(row.revision)>0 && old.dailyCostUsd!==null){
        const meta=db.prepare("SELECT installation_id FROM memory_meta").get()!;
        let scope=db.prepare("SELECT id FROM memory_scopes WHERE kind='workspace' AND owner_key=?").get(meta.installation_id)?.id;
        if(!scope){scope=randomUUID();db.prepare("INSERT INTO memory_scopes VALUES(?,'workspace',?,'[]',0)").run(scope,meta.installation_id);}
        db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,detail,created_at) VALUES(?,?,'settings-migrated',?,?)").run(randomUUID(),scope,JSON.stringify({retired:"daily-ceiling"}),Date.now());
      }
    }
    const preserved=db.prepare("SELECT intent FROM memory_scope_bindings WHERE id='memory-learning-v4-preserved' AND subject_type='system' AND subject_id='learning-v4-preserved' AND state='granted'").get();
    if(preserved){
      const value=JSON.parse(String(preserved.intent));
      const current=JSON.parse(String(db.prepare("SELECT settings FROM memory_learning_config WHERE id=1").get()!.settings));
      const restored=memoryLearningV2Schema.parse({...current,botsPaused:value.botsPaused,learnFrom:value.learnFrom});
      db.prepare("UPDATE memory_learning_config SET settings=? WHERE id=1").run(JSON.stringify(restored));
      db.exec("DELETE FROM memory_scope_bindings WHERE id='memory-learning-v4-preserved'");
    }
    if(from>=2&&from<=3)for(const row of db.prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_id='extract-budget'").all()){
      const budget=JSON.parse(String(row.intent));if(typeof budget.input!=="number")continue;
      budget.input=Math.ceil(budget.input/3.5);db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify(budget),row.id);
    }
    // v11 (1.0.3, SETTINGS-REDESIGN r3.3, r4.2): the v2 daily caps become one monthly ceiling (a zero cap stays a zero ceiling), and this
    // server-local month's ledger starts from the day ledgers already charged in it, so an upgrade mid-month does not reset the spend.
    // After every older settings step above, so it always reads v2.
    if (exists && from < 11) {
      const row=db.prepare("SELECT settings FROM memory_learning_config WHERE id=1").get()!;
      db.prepare("UPDATE memory_learning_config SET settings=? WHERE id=1").run(JSON.stringify(upgradeMemoryLearningV3(JSON.parse(String(row.settings)))));
      // the workspace scope is found, or made only when there is spend to seed (no day rows: nothing is written, the ledger reads 0)
      const month=learningSpendMonth(),seed=learningSpendSeed(db,month);
      if(seed.input>0||seed.output>0){
        const meta=db.prepare("SELECT installation_id FROM memory_meta").get()!;
        let scope=db.prepare("SELECT id FROM memory_scopes WHERE kind='workspace' AND owner_key=?").get(meta.installation_id)?.id;
        if(!scope){scope=randomUUID();db.prepare("INSERT INTO memory_scopes VALUES(?,'workspace',?,'[]',0)").run(scope,meta.installation_id);}
        seedLearningSpend(db,month,String(scope));
      }
      // 1.0.3 Reply withheld (Revision 3b): every revoke active in a file 1.0.2 wrote moves to one fresh slot, in this transaction
      activateRevokesAtUpgrade(db);
    }
    stampUnwrittenPending(db); // WARM C-R4: at the end of the upgrade path (after activateRevokesAtUpgrade), in this transaction
    ensureRevokeLateObjects(db);
    ensureRecordKeys(db);
    ensureRecallViewSchema(db, { purge: false }); ensureSessionProofSchema(db); ensureCheckpointSchema(db); // D-A1: the open purges (finishRecallPurge)
    stepTo("validating");
    // From v6 on the step wrote no row a proof reads: the structure of the result is checked here, the marks of the shape proof are
    // carried to the new version (the next open reads only rows added since), and the row proofs move to the background pass, which is
    // recorded as unfinished in the same transaction. Older files (and every restore, merge and downgrade, which call
    // validateMemorySchema themselves) still prove everything before the commit.
    if (exists && from >= DEFERRED_PROOFS_FROM) {
      carryShapeMarkerForward(db, from);
      beginIntegrityPass(db);
      startupMark("migrate.passRecorded");
      validateMemorySchema(db, { structuralOnly: true });
      startupMark("migrate.structural");
    } else validateMemorySchema(db);
    stepTo("committing");
    startupMark("migrate.commit.begin");
    db.exec("COMMIT");
    if (exists) startupMark("migrate.commit.end");
  } catch (error) {
    // SQLite rolls a transaction back by itself on SQLITE_FULL; a second ROLLBACK
    // would throw and hide the real error. The whole upgrade is this one
    // transaction, so messages.db is at its old version or fully at the new one.
    if (db.isTransaction) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } }
    if (isDiskFullError(error) && !(error instanceof MemoryMigrationError)) {
      // The rolled-back frames still occupy the write-ahead log, and the server
      // exits on this error without closing the database: hand that space back
      // now, so the free figure below and the next start's check are real.
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* best effort */ }
      let free: number | null = null;
      try { free = plan.probe(); } catch { /* unknown */ }
      throw Object.assign(diskSpaceError(plan.needBytes, free, "during"), { cause: error });
    }
    throw error;
  } finally {
    // no beat lands after this: the next note (the repair's, or the removal when the upgrade is done) is never overwritten
    try { blocking?.end(); } catch { /* as above */ }
  }
}

/** Exact inverse of the migrations above, one version at a time, for
 * reinstalling an older build: to 2 (0.1.54 to 0.1.60) drops the derived
 * output index and its triggers; to 1 (0.1.53 and older) also drops the two
 * learning tables and their triggers. Each step restores the frozen
 * memory_meta text of its version. Chats and memory rows written after the
 * upgrade survive; what is dropped is derived or learning-only, and the next
 * newer start re-runs the same migration. Caller owns no transaction. */
/** The branch, line and keyed indexes of the working context (branch-index.ts, keyed-cards.ts): derived from messages, filled per thread. */
const TURNCTX_DERIVED_TABLES = ["thread_key", "seg", "msg_branch", "fill_pending", "line", "branch_change", "message_image", "attachment_name", "keyed_card"] as const;
/** The tables of messages.db that only 1.0.2 writes, all derived from other rows or holding the place of derived work (so a downgrade loses nothing). */
export const UPGRADE_DERIVED_TABLES = ["upgrade_integrity_pass", "browser_check_pending", "open_card", "turn_first", ...TURNCTX_DERIVED_TABLES, "transcript_index_state", ...UPGRADE_APP_TABLES, ...UPGRADE_104_TABLES, ...UPGRADE_108_TABLES, ...LEGACY_UPGRADE_TABLES.keys()] as const;
/** What a file going back to 1.0.2 or later (to >= 10) keeps of the above: the tables 1.0.2 itself makes on every open (message-tables.ts
 * initializeMessageTables, branch-index.ts, upgrade-app-tables.ts), with their rows, their indexes and their fill places in
 * transcript_index_state (1.0.3 keeps them with the same code; its one own place, the seq walk's row, leaves with the seq column:
 * transcript-seq.ts). Dropped, 1.0.2 made them again empty and read every thread of the history again to fill them, the search index's
 * fill included, while its readers took their slower paths. The integrity pass's place, the root-set worklist and the legacy tables
 * still leave: a fresh 1.0.2 has none of them, and 1.0.2 starts each again when it has work for it. */
const DERIVED_TABLES_KEPT_FOR_102: ReadonlySet<string> = new Set(["browser_check_pending", "open_card", "turn_first", ...TURNCTX_DERIVED_TABLES, "transcript_index_state", APP_WRITE_REVISION_TABLE, DIRECT_TURN_INFLIGHT_TABLE]);
/** The optional indexes 1.0.2 registers with this exact text (its schema.ts), kept by a downgrade to 10 or later. 1.0.3's own two
 * (messages_thread_seq, messages_id) leave first, in downgradeInstallationMemorySchema, and again below. */
const OPTIONAL_INDEXES_KEPT_FOR_102: ReadonlySet<string> = new Set([DISCLOSURES_LIVE_INDEX, OWNER_PIN_INDEX, IDENTITY_CANON_INDEX, IDENTITY_PARTITION_INDEX, WAITING_REVIEW_INDEX]);
/** The memory-table optional indexes 1.0.17 registers (its schema.ts), with this exact text. 1.0.17 is v13 too, and its validator refuses a memory
 * index it does not register (one outside its late-index list counts as an unknown object), so the step to 1.0.17 (v13 -> v13) takes every
 * other optional index on a memory table away and keeps these. */
const OPTIONAL_INDEXES_KNOWN_TO_117: ReadonlySet<string> = new Set([DISCLOSURES_LIVE_INDEX, OWNER_PIN_INDEX, IDENTITY_CANON_INDEX, IDENTITY_PARTITION_INDEX, WAITING_REVIEW_INDEX, BINDINGS_SCOPE_INDEX]);
export type MemoryDowngradeTarget = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;
export function downgradeMemorySchema(db: DatabaseSync, to: MemoryDowngradeTarget = 1): { status: "downgraded" | "already-v1" | "already-v2" | "already-v3" | "already-v4" | "already-v5" | "already-v6" | "already-v7" | "already-v8" | "already-v9" | "already-v10" | "already-v11" | "already-v12" | "already-v13" | "already-v14"; from: number; to: MemoryDowngradeTarget } {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_meta'").get()) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  // WARM C-R4 [R3.3-A4] atomic belt for any caller: unfinished late work refuses before any change (the preflight already refused it)
  assertNoLateMemoryWork(db);
  validateMemorySchema(db);
  const from = Number(db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version);
  if (from > MEMORY_SCHEMA_VERSION) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
  // (16 -> 15 keeps the checkpoint tables: 1.0.25 has them; a deeper target is checked on its own step from 15)
  if(from>=to&&!(from===16&&to===15))assertCheckpointDowngradeSafe(db);
  // v14 -> v13 (1.0.23 -> 1.0.22) first, in one transaction of its own: the 1.0.22 mark tables come back with every mark the deny rule implies
  // (deny-rule-migrate.ts); a failure leaves the file at 14. The step to `to` then runs from 13 exactly as 1.0.22's own command runs it.
  if (from === 16 && to <= 14) { downgradeMemorySchema(db, 15); return { ...downgradeMemorySchema(db, to), status: "downgraded", from }; }
  // 1.0.26 -> 1.0.25 is v16 -> v15: the v15 refs triggers come back and the refs rows v15 does not hold (revoked receipts', MALFORMED_REF) leave,
  // so the refs are again exactly the live receipts' rows that 1.0.25's ready proof reads. One transaction; every other row stays.
  if (from === 16 && to === 15) {
    // a file whose root-set tables were handed back (root-set-reclaim.ts) stays so: the v15 text makes memory_session_roots again, as on 15 -> 14
    const reclaimed = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_session_roots'").get()
      && Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='root_sets_dropped'").get()?.value ?? 0) === 1;
    db.exec("BEGIN IMMEDIATE");
    try {
      fullMarksForStepBack(db); // a deleted chat's marks on kept replies bind every bot on the older build too
      dropRefsTriggers(db);
      db.exec(`DELETE FROM memory_disclosure_refs WHERE typeof(ref_id)='blob' OR bundle_id IN (SELECT bundle_id FROM memory_disclosures WHERE state='revoked');`);
      const metaTriggers = (db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='memory_meta' AND name!='memory_watermark_bump'").all() as Array<{ sql: string }>).map(row => row.sql);
      db.exec("ALTER TABLE memory_meta RENAME TO memory_meta_newer;");
      db.exec(SCHEMA_TEXT[15]!); // only what is missing is made: the two v15 refs triggers and memory_meta
      db.exec(`INSERT INTO memory_meta SELECT id,15,installation_id,policy_revision,deletion_epoch,data_revision,mode FROM memory_meta_newer;
        DROP TABLE memory_meta_newer;`);
      db.exec(SCHEMA_TEXT[15]!); // memory_watermark_bump left with memory_meta_newer: made again
      for (const sql of metaTriggers) db.exec(sql);
      if (reclaimed) db.exec("DROP TABLE IF EXISTS memory_session_roots;");
      validateMemorySchema(db);
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
    return { status: "downgraded", from, to };
  }
  if (from === 15 && to <= 13) { downgradeMemorySchema(db, 14); return { ...downgradeMemorySchema(db, to), status: "downgraded", from }; }
  if (from === 14 && to <= 13) { denyRuleDowngrade14to13(db); return { ...downgradeMemorySchema(db, to), status: "downgraded", from }; }
  // 1.0.3 -> 1.0.2 is v10 -> v10: the 1.0.2 validator refuses an object it does not know, so the lane-2 derived objects (the key table, its
  // indexes, triggers and build row, the past-chats progress table) leave in one transaction; the next 1.0.3 open makes and fills them again.
  // The same objects leave first on every deeper downgrade. (The search index file is prepared by its own step, age-index.ts.)
  // 1.0.18 -> 1.0.17 is v13 -> v13 (PIP-PERF): the optional indexes 1.0.18 adds on memory tables (the source-stamp floor index) leave, in one
  // transaction, and nothing else does: the stamps (memory_source_lsn), memory_thread_flow_last and every row stay, so 1.0.17 reads the
  // same file and the next 1.0.18 start makes the indexes again before listen.
  // 1.0.24 -> 1.0.23 is v15 -> v14 (called first for every deeper target, see the top of this function): ONLY the warm v15 step runs (the
  // SCHEMA FINAL objects leave, every row stays; WARM C-R4); the file is then the shared 1.0.23 v14 and 1.0.23's own steps take it lower.
  if (from === 15 && to === 14) {
    const reclaimed = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_session_roots'").get()
      && Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='root_sets_dropped'").get()?.value ?? 0) === 1;
    db.exec("BEGIN IMMEDIATE");
    try {
      dropTempTriggersNamingRebuilt(db);
      db.exec(V15_DOWN_PRE);
      // every other trigger ON memory_meta (the recall view's memory_recall_meta) leaves with the renamed table: made again below with its own text
      const metaTriggers = (db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='memory_meta' AND name!='memory_watermark_bump'").all() as Array<{ sql: string }>).map(row => row.sql);
      db.exec("ALTER TABLE memory_meta RENAME TO memory_meta_newer;");
      db.exec(SCHEMA_TEXT[14]!); // only what is missing is made: the v14 pending table, its revoke index, memory_meta and its trigger
      db.exec(V15_DOWN_COPY);
      db.exec(`INSERT INTO memory_meta SELECT id,14,installation_id,policy_revision,deletion_epoch,data_revision,mode FROM memory_meta_newer;
        DROP TABLE memory_meta_newer;`);
      db.exec(SCHEMA_TEXT[14]!); // memory_watermark_bump left with memory_meta_newer (it kept its name, so the first run skipped it): made again
      for (const sql of metaTriggers) db.exec(sql);
      if (reclaimed) db.exec("DROP TABLE IF EXISTS memory_session_roots;");
      validateMemorySchema(db);
      db.exec("COMMIT");
    } catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
    return { status: "downgraded", from, to };
  }
  if (from === 13 && to === 13) {
    const present = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name=?");
    const extra = [...REQUIRED_INDEXES, ...OPTIONAL_INDEXES].filter(index => index.table.startsWith("memory_") && !OPTIONAL_INDEXES_KNOWN_TO_117.has(index.name) && present.get(index.name));
    const deferred = db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('memory_capture_deferred','memory_recall_epoch','memory_checkpoint_heads')").get();
    if (!extra.length && !deferred) return { status: "already-v13", from, to };
    db.exec("BEGIN IMMEDIATE");
    try { dropEmptyCheckpointSchema(db); dropSessionProofSchema(db); dropRecallViewSchema(db); for (const index of extra) db.exec(`DROP INDEX IF EXISTS ${index.name}`); db.exec("DROP TABLE IF EXISTS memory_capture_deferred"); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
    return { status: "downgraded", from, to };
  }
  if (from === 10 && to === 10) {
    const present = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?");
    // (a file an earlier 1.0.3 downgrade left at v10 may still hold the fold map: it goes here too)
    if (!recordKeysPresent(db) && !present.get(BACKFILL_THREADS_TABLE) && !present.get(IDENTITY_STAMP_TABLE) && !REVOKE_LATE_103_NAMES.some(name => present.get(name))) return { status: "already-v10", from, to };
    db.exec("BEGIN IMMEDIATE");
    try { dropRecordKeys(db); db.exec(REVOKE_LATE_103_DROP); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
    return { status: "downgraded", from, to };
  }
  // (a file below v13 asked for 13 is already in a shape 1.0.17 opens: it says so by its own version)
  if (to === 13 && from < 13) return { status: `already-v${from}` as "already-v1", from, to };
  if (from <= to) return { status: `already-v${to}` as "already-v1", from, to };
  // v10 -> v9 marks first, in slices of their own (lineage-backfill.ts): every generated line 1.0.2 wrote gets the unprovable root set and
  // every line a deny mark covers gets withheldFromBots, so 1.0.1 and the RC withhold all that 1.0.2 withheld. A stopped downgrade resumes
  // from its place in memory_lineage_cert; it never skips.
  if (from >= 10 && to < 10) {
    // the root sets were handed back (root-set-reclaim.ts): v9 has the tables again, empty, and EVERY generated line is marked unprovable
    // (the older build can no longer prove an old line it showed; it withholds it)
    const dropped = Number(db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='root_sets_dropped'").get()?.value ?? 0) === 1;
    if (dropped) db.exec(LINEAGE_SCHEMA);
    while (!lineageDowngradeSlice(db, { everyLine: dropped }).done) { /* each slice commits its own marks */ }
    // a partial reclaim leaves session rows pointing at sets that lost some members, and 1.0.1 trusts a set row as complete: every retained session
    // resets once in the older build (conservative and cheap)
    if (dropped) db.exec("UPDATE memory_session_roots SET set_id='' WHERE set_id<>''");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    // The derived tables and the markers of unfinished or finished background work (the integrity pass, the open-card index, the first rows of turns, the
    // branch walks, the pending browser checks and the places of the fills) exist only from 1.0.2 on. An older build's archive inspector accepts no object it
    // does not write itself, and an older writer would not keep them: they go, with their completion state, and the next newer start builds them again.
    // every optional index leaves first: an older build's inspector accepts none of them (1.0.2 and later make and keep their own)
    dropEmptyCheckpointSchema(db); dropSessionProofSchema(db); dropRecallViewSchema(db);
    db.exec("DROP TABLE IF EXISTS memory_capture_deferred");
    // The 1.0.19 bot create marker (bot-create-rollback.ts): no older inspector knows it. Empty, it holds nothing; a row is a committed create whose
    // journal is still on disk, and dropping it would make the next start roll that bot back, so a non-empty table stays and the file is refused.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='bot_create_commits'").get() && !db.prepare("SELECT 1 FROM bot_create_commits LIMIT 1").get()) db.exec("DROP TABLE bot_create_commits");
    if (to >= 10) { for (const index of [...REQUIRED_INDEXES, ...OPTIONAL_INDEXES]) if (!OPTIONAL_INDEXES_KEPT_FOR_102.has(index.name)) db.exec(`DROP INDEX IF EXISTS ${index.name}`); }
    else dropOptionalIndexes(db);
    if (from >= 10) dropRecordKeys(db); // the 1.0.3 derived objects (above): no older build knows them
    // The claim's settle sweep and the park reconciliation key their done markers on the app version, and a round trip through
    // 1.0.1 can come back on the same version: the markers go, so the next newer start runs both passes from the start over
    // whatever 1.0.1 wrote (blocked jobs left pending, parked jobs whose source it re-activated). park.ts, claim-settle.ts.
    db.exec("DELETE FROM memory_scope_bindings WHERE id IN ('memory-claim-settle-sweep','memory-parked-reconcile')");
    dropWriteRevisionTriggers(db); // this connection's counter triggers write to a table that is about to go
    dropSenderSubjectTriggers(db); // so do the sender context delete fences (transcript_index_state), as on the app downgrade
    for (const table of UPGRADE_DERIVED_TABLES) if (to < 10 || !DERIVED_TABLES_KEPT_FOR_102.has(table)) db.exec(`DROP TABLE IF EXISTS ${table};`);
    for (let version = from; version > to; version--) {
      // v13 -> v12: the source stamps leave (the trigger first); a re-upgrade makes the table again empty (memory_source_lsn)
      if (version === 13) db.exec(SOURCE_LSN_DROP);
      // v12 -> v11: the door epoch leaves (the key, the column, the allocator); every session row and its lsns stay (rule 25)
      if (version === 12) db.exec(DOOR_EPOCH_DOWN_PRE);
      // The revocation index is derived from the receipts' JSON; the next newer start backfills it again.
      // The open-turns table is derived from the sources; the next newer start finds the working turns again.
      // v10 -> v9: the write-time tables go, only once the marking above finished and nothing was written since it began (checked
      // inside this transaction); otherwise the downgrade refuses and the next run marks again.
      // v11 -> v10: the settings go back to v2 (a zero ceiling to zero daily caps, any other ceiling to the v2 defaults); the month ledger goes
      // (the next 1.0.3 start seeds it again from the day rows, which stay); the per-slice counters and the retry queue leave the consolidation intents, and a
      // source waiting for next month's ceiling is due now (1.0.2 paces by the day ledgers).
      if (version === 11) {
        db.exec(REVOKE_LATE_103_DROP); // 1.0.2 refuses the fold map it never made (1.0.3 rebuilds it from the fold bulks' cohorts: repairFoldMap)
        const settings=JSON.parse(String(db.prepare("SELECT settings FROM memory_learning_config WHERE id=1").get()!.settings));
        db.prepare("UPDATE memory_learning_config SET settings=? WHERE id=1").run(JSON.stringify(downgradeMemoryLearningV3(settings)));
        db.exec("DELETE FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='learning-spend'");
        const paths=CONSOLIDATION_V11_FIELDS.map(field=>`'$.${field}'`).join(","),present=CONSOLIDATION_V11_FIELDS.map(field=>`json_type(intent,'$.${field}') IS NOT NULL`).join(" OR ");
        db.prepare(`UPDATE memory_scope_bindings SET intent=CASE WHEN json_extract(intent,'$.reason')='spend-ceiling' AND json_extract(intent,'$.status')='deferred'
            THEN json_set(json_remove(intent,${paths}),'$.retryAfter',?) ELSE json_remove(intent,${paths}) END
          WHERE subject_type='system' AND subject_id IN ('consolidation','consolidation-pending') AND (${present} OR json_extract(intent,'$.reason')='spend-ceiling')`).run(Date.now());
      }
      if (version === 10) {
        if (!lineageDowngradeMarked(db)) throw new Error("MEMORY_DOWNGRADE_LINEAGE_UNMARKED");
        for (const trigger of WRITETIME_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${trigger};`);
        for (const table of Object.values(WRITETIME_TABLES)) db.exec(`DROP TABLE ${table};`);
        // the live-receipts index is newer than the RC's validator (its known-object list does not name it): the file goes back with the objects the RC knows;
        // the next 1.0.2 open makes it again (ensureRevokeLateObjects)
        db.exec("DROP INDEX IF EXISTS memory_disclosures_live;");
      }
      if (version === 9) db.exec(OPEN_TURNS_DROP + REVOKE_LATE_DROP);
      if (version === 8) db.exec(REVOKE_LATE_DROP + REVOCATION_INDEX_DROP + `; ${OWNER_TAIL_DROP} DROP INDEX IF EXISTS ${LEGACY_OWNER_TAIL_INDEX};`);
      // v6 reads every set in full: each chained set gets the members it
      // inherits written out again (the v6 size), then the v7 tables go.
      if (version === 7) {
        // Bounded memory: one set is expanded, written and dropped at a time. Writing a set's
        // inherited members gives it full own rows, which a chain proof reads as unprovable
        // (own rows must equal size minus parent's), so a set must be processed BEFORE every set
        // it is the parent of is left unprocessed: deepest first. Writing a set never changes
        // what an ancestor proves (an ancestor's chain and own rows are untouched), and a
        // descendant is already finished by then, so each set sees exactly the state the
        // all-at-once code saw.
        const parentOf = new Map<string, string>();
        for (const row of db.prepare("SELECT set_id,parent_id FROM memory_root_set_parents").all()) parentOf.set(String(row.set_id), String(row.parent_id));
        const depthOf = new Map<string, number>();
        const depth = (start: string): number => {
          const path: string[] = [], seen = new Set<string>();
          let at: string | undefined = start, base = 0;
          while (at !== undefined) {
            const known = depthOf.get(at);
            if (known !== undefined) { base = known; break; }
            if (seen.has(at)) break; // a cycle is unprovable whatever its order
            seen.add(at); path.push(at);
            at = parentOf.get(at);
          }
          for (let index = path.length - 1; index >= 0; index--) depthOf.set(path[index]!, ++base);
          return depthOf.get(start)!;
        };
        const chained = [...parentOf.keys()].map(id => ({ id, depth: depth(id) })).sort((x, y) => y.depth - x.depth || (x.id < y.id ? -1 : 1));
        const write = db.prepare("INSERT OR IGNORE INTO memory_root_set_members(set_id,root_thread_id,root_message_id) SELECT ?,value->>0,value->>1 FROM json_each(?)");
        for (const { id } of chained) {
          const members = rootSetMembers(db, id);
          if (members) {
            let chunk: string[][] = [];
            for (const key of members) {
              const at = key.indexOf(ROOT_KEY_SEP);
              chunk.push([key.slice(0, at), key.slice(at + 1)]);
              if (chunk.length >= 2000) { write.run(id, JSON.stringify(chunk)); chunk = []; }
            }
            if (chunk.length) write.run(id, JSON.stringify(chunk));
          } else {
            // an unprovable set becomes the unprovable marker: v6 withholds what rests on it
            db.prepare("UPDATE memory_output_roots SET set_id='' WHERE set_id=?").run(id);
            db.prepare("UPDATE memory_session_roots SET set_id='' WHERE set_id=?").run(id);
          }
        }
        db.exec(`DROP INDEX memory_session_roots_set; ${LINEAGE_TABLES_V7.map(table => `DROP TABLE ${table};`).join(" ")}`);
      }
      // Output lineage is derived from replies already kept; the next newer start backfills it again.
      if (version === 6) for (const table of LINEAGE_TABLES_V6) db.exec(`DROP TABLE ${table};`);
      if (version === 5) {
        // Bot-learning rows are learning-only; the next newer start migrates again. Ledger rows of the new kinds go with them.
        for (const table of BOT_LEARNING_TABLES) db.exec(`DROP TABLE ${table};`);
        db.exec(`DELETE FROM memory_learning_events WHERE kind NOT IN (${quoteKinds(LEARNING_EVENT_KINDS_V4)});
          ${LEDGER_INDEXES.map(name => `DROP INDEX ${name};`).join("")} ALTER TABLE memory_learning_events RENAME TO memory_learning_events_v5;`);
        db.exec(LEDGER_SCHEMA_V4);
        db.exec("INSERT INTO memory_learning_events SELECT * FROM memory_learning_events_v5; DROP TABLE memory_learning_events_v5;");
      }
      if (version === 4) {
        const settings=JSON.parse(String(db.prepare("SELECT settings FROM memory_learning_config WHERE id=1").get()!.settings));
        // Older validators accept opaque object-valued system bindings. Preserve only fields they cannot edit.
        const installation=db.prepare("SELECT installation_id FROM memory_meta WHERE id=1").get()!.installation_id;
        let scope=db.prepare("SELECT id FROM memory_scopes WHERE kind='workspace' AND owner_key=?").get(installation)?.id;
        if(!scope){scope=randomUUID();db.prepare("INSERT INTO memory_scopes VALUES(?,'workspace',?,'[]',0)").run(scope,installation);}
        db.prepare("INSERT INTO memory_scope_bindings VALUES('memory-learning-v4-preserved',?,'system','learning-v4-preserved',0,'granted',?) ON CONFLICT(id) DO UPDATE SET scope_id=excluded.scope_id,subject_type=excluded.subject_type,subject_id=excluded.subject_id,state=excluded.state,intent=excluded.intent")
          .run(scope,JSON.stringify({botsPaused:settings.botsPaused,learnFrom:settings.learnFrom}));
        db.prepare("UPDATE memory_learning_config SET settings=? WHERE id=1").run(JSON.stringify(downgradeMemoryLearning(settings)));
        for(const row of db.prepare("SELECT id,intent FROM memory_scope_bindings WHERE subject_id='extract-budget'").all()){
          const budget=JSON.parse(String(row.intent));if(typeof budget.input!=="number")continue;
          budget.input*=4;db.prepare("UPDATE memory_scope_bindings SET intent=? WHERE id=?").run(JSON.stringify(budget),row.id);
        }
        db.exec("DROP TABLE memory_learning_events");
      }
      if (version === 3) db.exec(`DROP TRIGGER memory_disclosure_outputs_insert; DROP TRIGGER memory_disclosure_outputs_update;
        DROP TRIGGER memory_disclosure_outputs_delete; DROP TABLE memory_disclosure_outputs;`);
      if (version === 2) db.exec(`DROP TRIGGER memory_record_details_insert; DROP TRIGGER memory_record_details_state;
        DROP TABLE memory_record_details; DROP TABLE memory_learning_config;`);
      db.exec("ALTER TABLE memory_meta RENAME TO memory_meta_newer;");
      db.exec(SCHEMA_TEXT[version - 1]!); // CREATE IF NOT EXISTS: only memory_meta (older text) is recreated
      db.exec(`INSERT INTO memory_meta SELECT id,${version - 1},installation_id,policy_revision,deletion_epoch,data_revision,mode FROM memory_meta_newer;
        DROP TABLE memory_meta_newer;`);
      // a trigger ON memory_meta of the older text (v10 memory_watermark_bump) left with memory_meta_newer: made again (a no-op below v10)
      db.exec(SCHEMA_TEXT[version - 1]!);
      if (version === 12) db.exec(DOOR_EPOCH_DOWN_COPY);
      if (db.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()?.schema_version !== version - 1) throw new Error("MEMORY_SCHEMA_UNSUPPORTED");
    }
    validateMemorySchema(db);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { status: "downgraded", from, to };
}

/** Moves the row-shape marks forward over the rows written since the last open (the idle sweep calls it), so the tail the next start has to read stays
 * short whatever one session wrote. Exactly the incremental check a start runs, minus the structure it already proved; a row it refuses is left for
 * the start and the background pass to report. True when the marks are current. */
export function advanceMemoryShapeMarks(db: DatabaseSync, tailRows: number = IDLE_SHAPE_TAIL_ROWS): boolean {
  // references off and a capped tail: only rows written since the marks are read, never the whole-table reference and index proofs
  try { validateMemorySchema(db, { incrementalShapes: true, references: false, tailRows }); return true; } catch { return false; }
}
/** Rowids past each mark the idle sweep validates per call. */
export const IDLE_SHAPE_TAIL_ROWS = 4_000;

/** MEMW 1.13: the memory index's durable stop and its reset, one row (worker-controller.ts noteIndexStop). Not a memory_* name:
 * validateMemorySchema counts every memory_* object, so one more would fail 1.0.17's check. Registered with the installation snapshot
 * (APP_SCHEMA_102_ADDITIONS) and dropped by the downgrade like the other 1.0.18 tables: the stop itself is durable in the index file
 * (-walstop, wal_over_stop), so the next 1.0.18 start sees it again and resets at once. */
export const INDEX_OVERRUN_TABLE = "index_overrun";
export const INDEX_OVERRUN_SCHEMA = `CREATE TABLE IF NOT EXISTS index_overrun (id INTEGER PRIMARY KEY CHECK(id=1), resets INTEGER NOT NULL, reset_id INTEGER, state TEXT CHECK(state IN ('none','waiting','requested','complete')), due_at INTEGER, kind TEXT, stop_file_id TEXT, stop_seq INTEGER, last_stop_at INTEGER)`;
export const INDEX_OVERRUN_LEGACY_SCHEMA = INDEX_OVERRUN_SCHEMA.replace("stop_file_id TEXT", "stop_file_id INTEGER");
export function ensureIndexOverrun(db: DatabaseSync): void {
  // memcapture (1.0.24): a current table is read, never re-created: the CREATE ... IF NOT EXISTS is metered as a background write, and
  // refused on every spent minute it held the index's batches for ever (worker-controller.ts settleOverrun fails closed on its error).
  const current = db.prepare("PRAGMA table_info(index_overrun)").all().find(row => row.name === "stop_file_id");
  if (String(current?.type).toUpperCase() === "TEXT") return;
  db.exec(INDEX_OVERRUN_SCHEMA);
  const column = db.prepare("PRAGMA table_info(index_overrun)").all().find(row => row.name === "stop_file_id");
  if (String(column?.type).toUpperCase() === "TEXT") return;
  // Cast inside SQLite: reading an old INTEGER as a JS number can already
  // throw or round it before we have a chance to preserve its identity.
  beginWrite(db, "index_overrun_text_id");
  try {
    db.exec("ALTER TABLE index_overrun RENAME TO index_overrun_old_id");
    db.exec(INDEX_OVERRUN_SCHEMA);
    db.exec("INSERT INTO index_overrun SELECT id,resets,reset_id,state,due_at,kind,CAST(stop_file_id AS TEXT),stop_seq,last_stop_at FROM index_overrun_old_id");
    db.exec("DROP TABLE index_overrun_old_id");
    endWrite(db, "index_overrun_text_id");
  } catch (error) {
    undoWrite(db, "index_overrun_text_id");
    throw error;
  }
}
/** The downgrade's step: no earlier build knows the table. Idempotent. */
export function dropIndexOverrun(db: DatabaseSync): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(INDEX_OVERRUN_TABLE)) return false;
  db.exec(`DROP TABLE ${INDEX_OVERRUN_TABLE}`); return true;
}
