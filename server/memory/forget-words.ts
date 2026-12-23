// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FABLE-DESIGN q1024-forgettool (q1024-forgetdesign-r2/DESIGN.md, MAIN-RULING 2026-12-01T00:44:54Z): the owner asks the bot, in their own
// chat with it, to forget something by its words (memory_forget({words})). On a real engine "remember X" lands in the bot's own MEMORY.md
// and the store holds X only in message lines and the checkpoints quoting them, so a fact handle is not enough. This module finds every
// place in the bot's OWN scopes that holds the words and runs the existing owner Forget on each:
//  - a saved memory whose text holds them is forgotten whole (step 2);
//  - a message line holding them gets an anchor: a record with evidence on exactly the bytes of the words, forgotten by the owner's Forget.
//    That is the state Settings Forget leaves after W23/WF27: a line no other memory rests on is ended (its line record and checkpoints go
//    with it), a line a sibling memory rests on (Y saved from the same message) is kept for the sibling and its line record blanked (step 3);
//  - a checkpoint whose text still holds them (a paraphrase, a quote of a line outside the scan) is ended, that one version (step 4).
// Matching everywhere: whole words, NFKC/case/quote folded (memory/forget-match.ts); rows are read unfiltered (no SQL can fold the same way). No cap, no refusal on size (local-memory-budget). Shared scopes (granted to a room,
// a person or another bot) are never touched; they are only counted.
// FORGET-SIMPLE S2 (q1024-forgetdesign-r3, MAIN-RULING 2026-12-01T05:12:02Z): synchronous, applied inside the memory_forget call in one outer
// transaction (memory/routes.ts), so nothing is owed, drained or waited for; with no await, nothing lands between scan and write.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { insertMemoryRecord } from "./record-write.ts";
import { isPipKind } from "./pip-kinds.ts";
import { maskSpans, wordSpans } from "./forget-match.ts";
import { noteForgottenPhrases } from "./forgotten-phrases.ts";

export const FORGET_WORDS_MIN = 3;

/** The words as the door takes them: trimmed, de-duplicated; `short` when any is under FORGET_WORDS_MIN characters. */
export function forgetWordsInput(words: readonly string[]): { words: string[]; short: boolean } {
  const trimmed = [...new Set(words.map(word => word.trim()))];
  return { words: trimmed, short: trimmed.length === 0 || trimmed.some(word => [...word].length < FORGET_WORDS_MIN) };
}

/** A scope this bot alone holds: its own bot scope or the conversation scope of one of the owner's direct chats with it (`ownThreads`), granted to no audience but this bot
 *  ('system' bindings are Murage's own ledgers). The same test memory/routes.ts applies to a handle. */
export function ownScope(db: DatabaseSync, scopeId: string, botId: string, ownThreads: ReadonlySet<string>): boolean {
  const scope = db.prepare("SELECT kind, owner_key FROM memory_scopes WHERE id=?").get(scopeId) as { kind: string; owner_key: string } | undefined;
  if (!scope) return false;
  const key = String(scope.owner_key);
  const mine = (scope.kind === "bot" && (key === botId || key.startsWith(`${botId}#`))) || (scope.kind === "conversation" && ownThreads.has(key));
  return mine && !sharedBeyond(db, scopeId, botId);
}

/** Whether `scopeId` is granted to any audience but this bot ('system' bindings are Murage's own ledgers). */
function sharedBeyond(db: DatabaseSync, scopeId: string, botId: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM memory_scope_bindings WHERE scope_id=? AND state='granted' AND subject_type<>'system' AND NOT (subject_type='bot' AND subject_id=?) LIMIT 1").get(scopeId, botId));
}

type Line = { source: string; revision: number; scope: string; text: string };
/** Every byte span of a text the forget takes: the words (wordSpans), or the bot's forgotten-phrase list for the turn-end re-run. */
type Spans = (text: string) => Array<[number, number]>;
const SCOPES = (from: number) => `IN (SELECT value FROM json_each(?${from}))`;
/** Saved memories (not a line or a checkpoint) in `scopes` whose text holds a word, live or waiting, not forgotten whole. */
function recordsHolding(db: DatabaseSync, scopes: readonly string[], spansOf: Spans, kinds: "memories" | "checkpoints") {
  const kind = kinds === "memories" ? "kind NOT IN ('source','checkpoint')" : "kind='checkpoint'";
  const sql = `SELECT id,version,scope_id AS scope,text,kind FROM memory_records WHERE ${kind} AND state IN ('active','candidate') AND scope_id ${SCOPES(1)}
    AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='record' AND t.target_id=memory_records.id AND (t.revision IS NULL OR t.revision=memory_records.version))
    ORDER BY rowid`;
  // MAIN-RULING 2026-12-01T08:08:01Z (2): no SQL pre-filter (SQLite lower() folds ASCII only, so it is no superset of the match); only a
  // whole-word match of the folded text counts (words=[Sam] never takes "same", words=[José] takes "JOSÉ")
  return (db.prepare(sql).all(JSON.stringify(scopes)) as Array<Record<string, unknown>>)
    .map(row => ({ id: String(row.id), version: Number(row.version), scope: String(row.scope), text: String(row.text), kind: String(row.kind) }))
    .filter(row => spansOf(row.text).length > 0);
}
/** Message lines in `scopes` (their current revision, still active) whose text holds a word. Only message lines: a notebook file or an
 *  import is not a line (its chunks are saved memories, step 2; the file itself is the notebook pass). */
function linesHolding(db: DatabaseSync, scopes: readonly string[], spansOf: Spans): Line[] {
  const out: Line[] = [];
  const sql = `SELECT s.id AS source,s.revision AS revision,s.scope_id AS scope,json_extract(v.payload,'$.text') AS text FROM memory_sources s
    JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.state='active' AND s.id LIKE 'message:%' AND s.scope_id ${SCOPES(1)} ORDER BY s.rowid`;
  const forgotten = db.prepare(`SELECT e.start_byte AS s,e.end_byte AS e FROM memory_evidence_by_source c JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=c.record_id
    AND (t.revision IS NULL OR t.revision=c.record_version) AND t.reason='owner-forget' JOIN memory_evidence e ON e.record_id=c.record_id AND e.record_version=c.record_version
    AND e.source_id=c.source_id AND e.source_revision=c.source_revision AND e.start_byte=c.start_byte WHERE c.source_id=? AND c.source_revision=?`);
  for (const row of db.prepare(sql).all(JSON.stringify(scopes)) as Array<Record<string, unknown>>) {
    // a line kept for a sibling memory still holds words the owner already forgot: those bytes are never read back (nor matched)
    const bytes = Buffer.from(String(row.text ?? ""));
    for (const span of forgotten.all(String(row.source), Number(row.revision)) as Array<{ s: number; e: number }>) bytes.fill(0x20, Math.max(0, Number(span.s)), Math.min(bytes.length, Number(span.e)));
    const text = bytes.toString("utf8");
    if (spansOf(text).length) out.push({ source: String(row.source), revision: Number(row.revision), scope: String(row.scope), text });
  }
  return out;
}
/** Every byte span of `text` (UTF-8) that holds one of the words as a whole word (memory/forget-match.ts, shared with the notebook). */
export { wordSpans };

/** How many lines and saved memories of `shared` scopes (readable by the turn, not its own) hold the words: counted, never touched. */
export function sharedHolding(db: DatabaseSync, shared: readonly string[], words: readonly string[]): number {
  const spansOf: Spans = text => wordSpans(text, words);
  return shared.length ? linesHolding(db, shared, spansOf).length + recordsHolding(db, shared, spansOf, "memories").length : 0;
}

export type ForgetWordsResult = { memories: Array<{ text: string }>; lines: number; checkpoints: number; deferred: number; alsoSaid: string[] };
/** Forget the words in the bot's own `scopes` now (steps 2 to 4, and the deferred lines). The caller runs it inside one outer transaction
 *  (memory/routes.ts), so it is all or nothing. `forget` is the owner's own record Forget (memory/forget.ts forgetMemory), `forgetPip` the
 *  continuity row's (identity.ts deletePipRecord); both synchronous. A repeat finds nothing: a span an owner-forgotten record already rests
 *  on is skipped, and an anchor is named by its line and spans. `spans` matches by the
 *  bot's forgotten-phrase list instead of `words` (then empty), and adds nothing to that list. */
export function forgetWordsNow(db: DatabaseSync, input: { botId: string; words: readonly string[]; scopes: readonly string[]; spans?: Spans }, forget: (recordId: string) => unknown, forgetPip: (recordId: string, version: number) => unknown): ForgetWordsResult {
  const scopes = input.scopes.filter(scope => !sharedBeyond(db, scope, input.botId)), own = JSON.stringify(scopes);
  const words = input.words, spansOf: Spans = input.spans ?? (text => wordSpans(text, words));
  // step 2: saved memories holding the words, forgotten whole
  const restsWithShared = db.prepare(`SELECT 1 FROM memory_evidence f JOIN memory_evidence e ON e.source_id=f.source_id AND e.source_revision=f.source_revision
    AND e.start_byte<f.end_byte AND f.start_byte<e.end_byte JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version
    WHERE f.record_id=?1 AND r.id<>?1 AND r.state IN ('active','candidate') AND r.kind NOT IN ('checkpoint','source') AND r.scope_id NOT IN (SELECT value FROM json_each(?2)) LIMIT 1`);
  const memories: Array<{ text: string }> = [], done = new Set<string>();
  for (const row of recordsHolding(db, scopes, spansOf, "memories")) {
    if (done.has(row.id)) continue;
    done.add(row.id);
    // a memory whose bytes a live memory of a shared scope also rests on would blank that copy (forgetOverlappingCopies): not from a bot chat
    if (restsWithShared.get(row.id, own)) continue;
    // a continuity row (pip-kinds.ts) refuses the generic Forget: the owner's own continuity Forget ends it instead
    if (isPipKind(row.kind)) forgetPip(row.id, row.version); else forget(row.id);
    memories.push({ text: row.text.slice(0, 500) });
  }
  // step 3: one anchor per line on the exact bytes of the words
  const covered = db.prepare(`SELECT 1 FROM memory_evidence e JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=e.record_id AND t.reason='owner-forget'
    WHERE e.source_id=? AND e.source_revision=? AND e.start_byte<=? AND e.end_byte>=? LIMIT 1`);
  const sharedRest = db.prepare(`SELECT 1 FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.version=e.record_version
    WHERE e.source_id=?1 AND e.source_revision=?2 AND e.start_byte<?3 AND ?4<e.end_byte AND r.state IN ('active','candidate') AND r.kind NOT IN ('checkpoint','source')
    AND r.scope_id NOT IN (SELECT value FROM json_each(?5)) LIMIT 1`);
  let lines = 0;
  const alsoSaid: string[] = [];
  for (const line of linesHolding(db, scopes, spansOf)) {
    // a live memory of a shared scope resting on these bytes would be blanked with them (forgetOverlappingCopies): not from a bot chat
    const spans = spansOf(line.text).filter(([start, end]) => !covered.get(line.source, line.revision, start, end) && !sharedRest.get(line.source, line.revision, end, start, own));
    if (!spans.length) continue;
    const id = `forget-words:${createHash("sha256").update(JSON.stringify([line.source, line.revision, spans])).digest("hex").slice(0, 40)}`;
    if (!db.prepare("SELECT 1 FROM memory_records WHERE id=? LIMIT 1").get(id)) {
      const now = Date.now();
      // no words of its own: the anchor is only the bytes it rests on, forgotten next in the same transaction
      insertMemoryRecord(db, { id, version: 1, scopeId: line.scope, kind: "fact", text: "", assertion: "owner-statement", state: "candidate", validFrom: now, createdAt: now });
      const evidence = db.prepare("INSERT OR IGNORE INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,?,?,?)");
      for (const [start, end] of spans) evidence.run(id, line.source, line.revision, start, end);
    }
    forget(id);
    lines++;
    // the bot does not see the line again: the rest of it, the words masked, is its one chance to keep what else it said
    const masked = maskSpans(line.text, spansOf(line.text));
    if (masked.replace(/\[forgotten\]/g, "").trim().length) alsoSaid.push(Buffer.from(masked).subarray(0, 500).toString("utf8"));
  }
  // step 4: a checkpoint version whose text still holds the words is ended, that version only (the revocation job's affect statement):
  // a whole-family Forget would also exclude every other line of the chat from the next roll
  let checkpoints = 0;
  for (const row of recordsHolding(db, scopes, spansOf, "checkpoints")) {
    checkpoints += Number(db.prepare("UPDATE memory_records SET state='deleted',owner_pinned=0,text='' WHERE id=? AND version=? AND state!='deleted'").run(row.id, row.version).changes);
    db.prepare("UPDATE memory_projection_receipts SET lexical_status='delete-pending' WHERE record_id=? AND record_version=? AND lexical_status NOT IN ('deleted','delete-pending')").run(row.id, row.version);
  }
  // deferred lines (an index rebuild is running): an own chat's line still queued in memory_capture_deferred has no source row yet; the
  // queue keeps only its address, so the message row's stored text is read. One holding the words is tombstoned whole, as forget.ts does
  // for a source, so capture refuses it (capture.ts) and every reader calls it forgotten.
  let deferred = 0;
  const threads = db.prepare(`SELECT DISTINCT owner_key AS thread FROM memory_scopes WHERE kind='conversation' AND id ${SCOPES(1)}`).all(own).map(row => String(row.thread));
  if (threads.length) {
    const queued = (db.prepare(`SELECT q.source_id AS id,m.text AS text FROM memory_capture_deferred q JOIN messages m ON m.thread_id=json_extract(q.source,'$.threadId') AND m.id=json_extract(q.source,'$.messageId')
      WHERE json_extract(q.source,'$.threadId') ${SCOPES(1)}
      AND NOT EXISTS (SELECT 1 FROM memory_tombstones t WHERE t.target_type='source' AND t.target_id=q.source_id AND t.revision IS NULL)`).all(JSON.stringify(threads)) as Array<{ id: string; text: string }>).filter(row => spansOf(String(row.text ?? "")).length > 0);
    for (const row of queued) {
      db.exec("UPDATE memory_meta SET deletion_epoch=deletion_epoch+1,policy_revision=policy_revision+1 WHERE id=1");
      db.prepare("INSERT INTO memory_tombstones VALUES(?,'source',?,NULL,NULL,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'owner-forget',?)").run(createHash("sha256").update(`forget-words:${row.id}`).digest("hex"), String(row.id), Date.now());
      deferred++;
    }
  }
  // MAIN-RULING 2026-12-01T08:08:01Z (5): the bot's forgotten-phrase list, so background learning never saves the words again
  if (!input.spans) noteForgottenPhrases(db, input.botId, words);
  return { memories, lines, checkpoints, deferred, alsoSaid };
}
