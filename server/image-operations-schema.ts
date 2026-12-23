import type { DatabaseSync } from "node:sqlite";
import { schemaStep } from "./read-only-start.ts";

/** Shared by image startup recovery and the strict installation archive schema. */
export function initializeImageOperations(db: DatabaseSync): void { schemaStep(db, "image_operations", initializeImageOperationsNow); }
/** The statements themselves. A read-only start never runs them on its file: a missing table reads as empty (schemaStep, read-only-start.ts). */
function initializeImageOperationsNow(db: DatabaseSync): void {
  db.exec("CREATE TABLE IF NOT EXISTS image_operations(id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, state TEXT NOT NULL, result TEXT, updated_at INTEGER NOT NULL)");
  // Startup recovery and request lookup follow PENDING operations, never completed history: each partial index holds only the
  // rows in the states the query asks for, and its WHERE is spelled exactly as in image-operations.ts so SQLite uses it.
  // Existing 1.0.1 / 1.0.2 data upgrades in place (IF NOT EXISTS, no table rewrite).
  db.exec(`CREATE INDEX IF NOT EXISTS image_operations_pending ON image_operations(updated_at) WHERE state IN ('publish-pending','running','uncertain');
    CREATE INDEX IF NOT EXISTS image_operations_pending_hash ON image_operations(request_hash) WHERE state IN ('publish-pending','running','uncertain');
    CREATE INDEX IF NOT EXISTS image_operations_inflight_hash ON image_operations(request_hash) WHERE state IN ('running','uncertain');
    CREATE INDEX IF NOT EXISTS image_operations_awaiting ON image_operations(id) WHERE state='awaiting' AND result IS NULL;`);
}

/** Saved prompt blocks and reference packs (versioned; `bot_id` is '' in the
 * workspace scope so the version key stays unique), the prompt each approved
 * render was sent, and each model's last check. Shared with the installation
 * archive schema like image_operations. */
export function initializeImageLibrary(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS image_prompt_blocks(id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('workspace','bot')), bot_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, text TEXT NOT NULL, chars INTEGER NOT NULL, sha256 TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER, UNIQUE(scope, bot_id, name, version));
    CREATE TABLE IF NOT EXISTS image_render_prompts(operation_id TEXT PRIMARY KEY, prompt TEXT NOT NULL, blocks TEXT NOT NULL, prompt_chars INTEGER NOT NULL, sha256 TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS image_reference_packs(id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('workspace','bot')), bot_id TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL, images TEXT NOT NULL, count INTEGER NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER, UNIQUE(scope, bot_id, name, version));
    CREATE TABLE IF NOT EXISTS image_prompt_block_saves(block_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, turn_lsn INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS image_model_probes(connection_id TEXT NOT NULL, model TEXT NOT NULL, last_probe_at INTEGER NOT NULL, ok INTEGER NOT NULL, last_good_at INTEGER, last_failed_at INTEGER, error_code TEXT, error_message TEXT, duration_ms INTEGER, cost_usd REAL, PRIMARY KEY(connection_id, model));`);
  restorePromptBlockSaves(db);
}

/** q1026-stepback25 (MAIN round 8): a step back drops image_prompt_block_saves (1.0.25 refuses it at its backup), so it first keeps the rows as
 * rows of transcript_index_state, the table 1.0.25 carries through its own backup and restore and ignores by name (memory/forgotten-phrases.ts
 * keeps the Forget stores the same way; a data-folder file is left out of 1.0.25's backups: Astra + Opus 1c9f831553 High). The next start of this
 * build puts them back. Ids and turn numbers, never words. */
const SAVE_KEY = "image_prompt_block_save_1026:";
const hasTable = (db: DatabaseSync, name: string) => Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name));
/** Before the drop: every save row, kept beside any an earlier step back kept (a rerun after the drop loses none). Throws when it cannot be written.
 * The table is never made here (a downgrade target may not know it): every folder this build made or upgraded holds it (database.ts
 * FORGET_VACUUM; 1.0.25's recall mark); without it only the drop is left, as MAIN round 8 accepted. */
export function savePromptBlockSavesForDowngrade(db: DatabaseSync): void {
  if (!hasTable(db, "image_prompt_block_saves") || !hasTable(db, "transcript_index_state")) return;
  db.prepare(`INSERT OR REPLACE INTO main.transcript_index_state(name,done,cursor,skipped) SELECT '${SAVE_KEY}'||json_array(block_id,thread_id),0,turn_lsn,0 FROM image_prompt_block_saves`).run();
}
/** At this build's start: the rows a step back kept go back (only the missing ones, so rows already put back write nothing). */
function restorePromptBlockSaves(db: DatabaseSync): void {
  if (!hasTable(db, "transcript_index_state")) return;
  const field = (at: number) => `json_extract(substr(name,${SAVE_KEY.length + 1}),'$[${at}]')`;
  const kept = `FROM main.transcript_index_state WHERE name>'${SAVE_KEY}' AND name<'${SAVE_KEY.slice(0, -1)};' AND typeof(${field(0)})='text' AND typeof(${field(1)})='text'`;
  // nothing missing: no write at all, so a read-only open (a restored backup being checked) still resolves the library
  if (!db.prepare(`SELECT 1 ${kept} AND NOT EXISTS(SELECT 1 FROM image_prompt_block_saves WHERE block_id=${field(0)}) LIMIT 1`).get()) return;
  db.prepare(`INSERT OR IGNORE INTO image_prompt_block_saves(block_id,thread_id,turn_lsn) SELECT ${field(0)},${field(1)},cursor ${kept}`).run();
}
