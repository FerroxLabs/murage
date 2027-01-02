// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SR07 r5 (q1026-memhold-redesign DESIGN.md d9d4abede27a "Forget by original source after a purge", CHECKLIST.md 9abee70f94d0 "Removal step").
// Owners: this step and its callers = q1026-memhold-build; design = q1026-memhold-redesign; approval and fold = laptop MAIN.
import type { DatabaseSync } from "node:sqlite";
import { forgetRowsInTransaction } from "./index.ts";
import { WHOLE_RECORD_TOMB } from "../memory/line-keys.ts";
import { markLegacyPurgeOwed } from "./legacy-v14.ts";
import { DENIED_PLACE } from "../memory/deny.ts";
import { withSecureDelete } from "../secure-delete.ts";

/** The wordless removal keys of archived legacy imports: four values per row, nothing else (CHECKLIST "Keys"). Written by the purge guard. */
export const FORGET_KEYS_SCHEMA="CREATE TABLE IF NOT EXISTS legacy_forget_keys(source_id TEXT NOT NULL, source_revision INTEGER NOT NULL, record_id TEXT NOT NULL, record_version INTEGER NOT NULL, PRIMARY KEY(source_id,source_revision,record_id,record_version)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS legacy_forget_keys_record ON legacy_forget_keys(record_id,record_version)";

const has=(db:DatabaseSync,name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
/** `legacy:<id>:<version>` (legacy-v14.ts bringOverLegacyV14) split at its last colon; anything else is not a legacy import. */
function legacyKey(record:string):{id:string;version:number}|null {
  const at=record.lastIndexOf(":");
  const id=record.slice("legacy:".length,at),version=Number(record.slice(at+1));
  return record.startsWith("legacy:")&&at>"legacy:".length&&id&&Number.isSafeInteger(version)?{id,version}:null;
}

/**
 * THE REMOVAL STEP. One idempotent pass over the core and the messages.db ledger, which survives the purge. A note of a legacy import goes, in
 * every bot, archived or not, when (a) the ledger holds a record tombstone for its record at that version (probed once per distinct ARCHIVED
 * legacy record version, never for healthy notes), or (b) a key row of that record version is covered by the proved-removal rule
 * (memory/set-aside.ts withheldFromPlace sourceGone): its source is missing, deleted, tombstoned whole or at that exact revision, or its chat or
 * scope is denied. Words never decide a match. Notes, index rows, one epoch bump per losing bot, the save cut and the key rows of those record
 * versions leave in ONE core commit with synchronous=FULL; a purge is made owed first, as MemoryIndex.forget does. Key rows whose record version
 * has no note left are dropped in the same commit. A ledger that cannot be read throws: nothing is removed and the caller keeps it pending.
 * No un-archive, no place, no purge, no pass or activation. A second run changes nothing and bumps no epoch.
 */
export function removeCoveredLegacyNotes(core:DatabaseSync,legacy:DatabaseSync):{notes:number;records:number} {
  const keyed=has(core,"legacy_forget_keys");
  const archived=core.prepare("SELECT DISTINCT record FROM notes WHERE archived=1 AND record LIKE 'legacy:%'").all().map(row=>String(row.record));
  const keys=keyed?core.prepare("SELECT source_id,source_revision,record_id,record_version FROM legacy_forget_keys").all():[];
  if(!archived.length&&!keys.length)return {notes:0,records:0};
  if(!has(legacy,"memory_tombstones")||!has(legacy,"memory_sources")||!has(legacy,"memory_deny"))throw Object.assign(new Error("MEMORY_LEGACY_REMOVAL_LEDGER_UNREADABLE"),{status:503});
  const covered=new Set<string>();
  const recordGone=legacy.prepare(`SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND (revision IS NULL OR revision=?) AND ${WHOLE_RECORD_TOMB} LIMIT 1`);
  for(const record of archived){const key=legacyKey(record);if(key&&recordGone.get(key.id,key.version))covered.add(record);}
  const sourceGone=legacy.prepare(`SELECT CASE WHEN s.id IS NULL OR s.state='deleted' OR ${DENIED_PLACE("s")} THEN 1
    WHEN EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=k.id AND (t.revision IS NULL OR t.revision=k.rev)) THEN 1 ELSE 0 END AS gone
    FROM (SELECT ? AS id, ? AS rev) k LEFT JOIN memory_sources s ON s.id=k.id`);
  const withNote=core.prepare("SELECT 1 FROM notes WHERE record=? LIMIT 1");
  const orphan=new Set<string>();
  for(const row of keys){
    const record=`legacy:${String(row.record_id)}:${Number(row.record_version)}`;
    if(!withNote.get(record))orphan.add(record);
    else if(Number(sourceGone.get(String(row.source_id),Number(row.source_revision))?.gone)===1)covered.add(record);
  }
  if(!covered.size&&!orphan.size)return {notes:0,records:0};
  if(covered.size)markLegacyPurgeOwed(core);
  const sync=core.prepare("PRAGMA synchronous").get()?.synchronous;
  core.exec("PRAGMA synchronous=FULL");
  let notes=0;
  // secure delete for this commit whatever the connection runs (the step-back opens the core raw): the removed words leave no free page
  try { withSecureDelete(core,()=>{
    core.exec("BEGIN IMMEDIATE");
    try {
      if(covered.size)notes=forgetRowsInTransaction(core,JSON.stringify([...covered]),"[]").notes;
      if(keyed){
        const drop=core.prepare("DELETE FROM legacy_forget_keys WHERE record_id=? AND record_version=?");
        for(const record of [...covered,...orphan]){const key=legacyKey(record)!;drop.run(key.id,key.version);}
      }
      core.exec("COMMIT");
    }catch(error){core.exec("ROLLBACK");throw error;}
  }); } finally { core.exec(`PRAGMA synchronous=${Number(sync??2)}`); }
  if(covered.size)core.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  return {notes,records:covered.size};
}
