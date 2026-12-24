// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// WORDS_FORGET_PLACES (DESIGN-liveforget.md, M15): every place the owner's words can be kept, and what the live word Forget does there.
// Owners: this list and the `owner-sends` place = cl-liveforget (MC63); its reader, the owner restore's carry and tripwire =
// cl-restoreemail1o-r3b; chat names (`chat-names`) = q1026-portmem-r6 (fix/1026-port-fwrows); the live word Forget itself
// (memory/forget-one.ts, message-db.ts forgetSpansInMessages) = q1025-memraw-forget; rulings = MAIN. OPEN NO-OWNER: none.
// A place with `carry` lives in messages.db beside the chat lines: the live Forget runs it from this list inside its messages.db transaction,
// with the same `line` as the chat lines (message-db.ts forgetSpansInMessages), and a restore's carry calls the same function on its own
// connection. The places without `carry` are run where `live` names them. `built: false` = listed by the design, not built yet (stage 2):
// a reader must treat such a place as not carried.
import type { DatabaseSync } from "node:sqlite";
import { forgetInOwnerSends } from "../send-store.ts";
import { forgetInRoomRequests } from "../room-requests.ts";
import { forgetInDelegations } from "../pending-delegations-schema.ts";
import { cutMatchedLines, unindexClosed, writeLineSuccessor } from "./record-write.ts";
import { ownScope } from "./forget-words.ts";
import { writeVersionPayload } from "./scrub-pass.ts";
import { ANSWERS_JSON_PREFIX, answersJsonPairs } from "../../shared/questions.ts";

/** What the chat-line pass already did when a carry runs: the rewritten lines (thread id + "\n" + message id -> the rewritten said text) and
 *  the owner_sends rows the question rule kept (forgetInQuestionSends). */
export interface WordsForgetDone { lines: ReadonlyMap<string, string>; questionSends: ReadonlySet<number>; questionChanged?: ReadonlySet<number>;
  /** the Forget's matcher: the UTF-8 byte spans of `text` that hold the words (forget-match.ts wordSpans) */
  spansOf?: (text: string) => ReadonlyArray<readonly [number, number]>;
  /** the bot whose Forget this is (null: the owner's Forget of every bot) */
  botId?: string | null }

export interface WordsForgetPlace {
  id: string;
  /** where the words are: a messages.db table, a file or folder outside it */
  table: string;
  /** messages-db: rewritten in the Forget's messages.db transaction; live-only: kept until the next start purges it; outside: not in messages.db */
  scope: "messages-db" | "live-only" | "outside";
  /** the function the live word Forget runs for this place */
  live: string;
  /** the lane that owns the place's code */
  owner: string;
  built: boolean;
  carry?: (db: DatabaseSync, line: (text: string) => string, threadIds: readonly string[] | null, done: WordsForgetDone) => unknown;
}

export const WORDS_FORGET_PLACES: ReadonlyArray<WordsForgetPlace> = [
  { id: "messages", table: "messages", scope: "messages-db", live: "message-db.ts forgetSpansInMessages (recorded by id in forget-refs.ts, never rewritten)", owner: "q1025-memraw-forget", built: true },
  { id: "card-answers", table: "messages", scope: "messages-db", live: "message-db.ts forgetSpansInMessages (card row recorded by id, answers never rewritten)", owner: "q1026-forgetresend", built: true },
  { id: "approval-answers", table: "approval_records", scope: "messages-db", live: "message-db.ts forgetSpansInMessages (question message recorded by id; only answer.nextPrompt, engine input, scrubbed)", owner: "q1026-forgetresend", built: true },
  { id: "question-sends", table: "owner_sends", scope: "messages-db", live: "message-db.ts forgetInQuestionSends", owner: "q1026-forgetresend", built: true },
  // a line waiting to be sent, its prompt, and the fingerprint that names it (in owner_sends and in its receipt, send_attempts)
  { id: "owner-sends", table: "owner_sends", scope: "messages-db", live: "send-store.ts forgetInOwnerSends", owner: "cl-liveforget", built: true,
    carry: (db, line, threadIds, done) => forgetInOwnerSends(db, line, threadIds, done.lines, done.questionSends, done.questionChanged) },
  // a room request's engine-bound payload (owner send, deferred room turn, ask, shared hand-off): scrubbed and held, never run (FORGET FENCE W7/W1)
  { id: "room-requests", table: "room_requests", scope: "messages-db", live: "room-requests.ts forgetInRoomRequests", owner: "MC63 (cl-fencebuild3)", built: true,
    carry: (db, line, threadIds) => forgetInRoomRequests(db, line, threadIds) },
  // a hand-off's message, reason and done-when line as its sender wrote them, waiting for its teammate (busy, an approval, a spend check): scrubbed
  // and held in its item, closed by the dispatch with no words and no resend (FORGET FENCE W2, ARB-FENCE6 ONE-BUILD)
  { id: "delegations", table: "pending_delegations", scope: "messages-db", live: "pending-delegations-schema.ts forgetInDelegations", owner: "MC63 (cl-fencebuild7)", built: true,
    carry: (db, line, threadIds) => forgetInDelegations(db, line, threadIds) },
  { id: "chat-names", table: "bots.json, groups.json", scope: "outside", live: "store.ts forgetWordsInChats (title MATCH recorded by chat id; titles never renamed, engines read a neutral label)", owner: "q1026-portmem-r6 (fwrows)", built: false },
  { id: "legacy-copy", table: "1.0.24 source payload", scope: "live-only", live: "purged at the next start", owner: "q1026-portmem-r6 (fwrows)", built: true },
  { id: "chat-windows", table: "memcore chat windows", scope: "outside", live: "memcore/chat-windows.ts chatWindowsRepurged", owner: "q1025-memraw-forget", built: true },
  { id: "core-notes", table: "memcore notes", scope: "outside", live: "memory/forget-one.ts forgetInCore", owner: "q1025-memraw-forget", built: true },
  { id: "notebook", table: "notebook files and stored copies", scope: "outside", live: "memory/forget-one.ts notebookPass", owner: "q1025-memraw-forget", built: true },
  // a kept fact's source payload (memory_source_versions, read by automatic-learning.ts, skills.ts, pip-stance.ts): blanked byte for byte in
  // the Forget's messages.db transaction, every door (memory_forget words, the owner's and a bot's phrase) (MAIN-RULING :34511; witness memcore-capture-1026-api.test.ts W-KEPT); a payload that is not a JSON
  // object is said left ("legacy-copy") and purged with the 1.0.24 copy at the next start (memcore/door.ts purgeIfOwed)
  { id: "kept-source-payload", table: "memory_source_versions", scope: "messages-db", live: "forget-words-places.ts forgetInSourcePayloads", owner: "q1026-qapforget", built: true,
    carry: (db, _line, threadIds, done) => done.spansOf && forgetInSourcePayloads(db, done.spansOf, threadIds) },
  // the old memory store (memory_records, written before the memory core was switched on): a record whose text holds the words loses the
  // lines holding them in the Forget's messages.db transaction, the rest kept in a successor (R23-OPEN-1; FORGET-DESIGN-1222 C1)
  { id: "old-store-records", table: "memory_records", scope: "messages-db", live: "forget-words-places.ts forgetInOldStore", owner: "q1026-qapforget", built: true,
    carry: (db, _line, threadIds, done) => done.spansOf && forgetInOldStore(db, done.spansOf, threadIds, done.botId ?? null) },
  // a lesson whose own text holds the words while nothing the Forget records rests under it (the owner typed it, or it was learned from an
  // earlier line): every version loses its words in the Forget's messages.db transaction, as the learning purge ends one (MAIN-RULING
  // 23:36:01Z on :36719, superseding :35743 (6))
  { id: "learning-lessons", table: "memory_lessons", scope: "messages-db", live: "forget-words-places.ts forgetInLessons", owner: "q1026-qapforget", built: true,
    carry: (db, _line, threadIds, done) => done.spansOf && forgetInLessons(db, done.spansOf, threadIds, done.botId ?? null) },
  { id: "restore-previous", table: "installation restore set-aside original", scope: "outside", live: "", owner: "cl-liveforget (stage 2)", built: false },
];

/** The UTF-8 byte spans in a 1.0.25 JSON answer line (shared/questions.ts answersJsonPairs) that hold the Forget's matches, found as the chat
 *  pass finds them (message-db.ts forgetInLine): on each JSON string's decoded words, so a word after an escaped line break and a phrase that
 *  holds a quote or a backslash are both found (Astra r8 pass 2 High, r9 High). Each decoded unit maps back to the raw characters it was read
 *  from, so a span covers whole escapes and the line stays valid JSON when its bytes are filled. */
function answerLineSpans(text: string, spansOf: NonNullable<WordsForgetDone["spansOf"]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const rawByte = (at: number) => Buffer.byteLength(text.slice(0, at));
  for (let i = ANSWERS_JSON_PREFIX.length; i < text.length; i++) {
    if (text[i] !== '"') continue;
    let value = ""; const from: number[] = [], to: number[] = []; // per decoded UTF-16 unit: the raw [from, to) it was read from
    for (i++; text[i] !== '"'; ) {
      const size = text[i] !== "\\" ? 1 : text[i + 1] === "u" ? 6 : 2;
      value += size === 1 ? text[i] : JSON.parse(`"${text.slice(i, i + size)}"`) as string; from.push(i); to.push(i + size); i += size;
    }
    const unit: number[] = []; // byte offset of `value` -> UTF-16 offset, at every code point start and at the end
    let byte = 0, index = 0;
    for (const point of value) { unit[byte] = index; byte += Buffer.byteLength(point); index += point.length; }
    unit[byte] = index;
    for (const [startByte, endByte] of spansOf(value)) {
      const start = unit[startByte], end = unit[endByte];
      if (start !== undefined && end !== undefined && end > start) out.push([rawByte(from[start]!), rawByte(to[end - 1]!)]);
    }
  }
  return out;
}
/** WORDS_FORGET_PLACES kept-source-payload (MAIN-RULING :34511, 17:52:51Z ruling on :34494 item 3): each captured source payload
 *  (memory_source_versions) of a chat in `threadIds` (null: every chat) has every match of the Forget in each of its said cells overwritten
 *  with as many "*" bytes. The length is kept, so a kept fact's evidence byte spans still point at its quote, and the hash is recomputed in
 *  the form that made it (scrub-pass.ts writeVersionPayload, as the 1.0.4 number scrub does). A payload that is not a JSON object is left
 *  as it is and said left (forget-one.ts capturedCopyHolds, "legacy-copy") until the next start purges it. */
export function forgetInSourcePayloads(db: DatabaseSync, spansOf: NonNullable<WordsForgetDone["spansOf"]>, threadIds: readonly string[] | null): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_source_versions'").get()) return;
  const rows = (threadIds === null
    ? db.prepare("SELECT rowid AS rid,source_id,revision,content_hash,payload FROM memory_source_versions").all()
    : db.prepare("SELECT v.rowid AS rid,v.source_id,v.revision,v.content_hash,v.payload FROM memory_source_versions v JOIN memory_sources s ON s.id=v.source_id WHERE s.thread_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(threadIds))) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const raw = row.payload instanceof Uint8Array ? Buffer.from(row.payload).toString("utf8") : String(row.payload);
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw); } catch { continue; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    // (Astra r8 High) only the said cells, the ones the number scrub rewrites (capture.ts captureSource content): text, action.label and
    // action.detail. Metadata (externalContent "email", origin, engine, kind, speaker, actionCheck) is never rewritten, so a forgotten word
    // that equals a marker cannot unmark a mail-derived source (email-derived.ts); a word left there is said left (capturedCopyHolds)
    const action = payload.action && typeof payload.action === "object" && !Array.isArray(payload.action) ? payload.action as Record<string, unknown> : null;
    const cells: Array<[Record<string, unknown>, string]> = [[payload, "text"], ...(action ? [[action, "label"], [action, "detail"]] as Array<[Record<string, unknown>, string]> : [])];
    let changed = false;
    for (const [holder, key] of cells) {
      const value = holder[key];
      if (typeof value !== "string") continue;
      const spans = answersJsonPairs(value) ? answerLineSpans(value, spansOf) : spansOf(value);
      if (!spans.length) continue;
      // spans end on a grapheme cluster, so the bytes stay UTF-8
      const bytes = Buffer.from(value); for (const [start, end] of spans) bytes.fill(0x2a, start, end);
      holder[key] = bytes.toString("utf8"); changed = true;
    }
    if (changed) writeVersionPayload(db, { ...row, payload: raw }, payload);
  }
}

/** WORDS_FORGET_PLACES old-store-records (R23-OPEN-1, FORGET-DESIGN-1222 C1): every version of an old-store record (memory_records) whose
 *  text holds a match of the Forget is ended (state 'deleted', unpinned, out of the search index) and its newest version is followed by a
 *  successor without the matched lines (record-write.ts writeLineSuccessor).
 *  Reach: every record for the owner's Forget of every bot (`threadIds` null); a bot's Forget takes the scopes that bot alone holds, its
 *  own bot scope and its direct chats (forget-words.ts ownScope, Astra r24 High), never a scope shared beyond it. */
export function forgetInOldStore(db: DatabaseSync, spansOf: NonNullable<WordsForgetDone["spansOf"]>, threadIds: readonly string[] | null, botId: string | null): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_records'").get()) return;
  if (threadIds !== null && botId === null) return;
  const own = new Set(threadIds ?? []), mine = new Map<string, boolean>();
  const inReach = (scope: string) => threadIds === null || (mine.get(scope) ?? mine.set(scope, ownScope(db, scope, botId!, own)).get(scope)!);
  const rows = db.prepare("SELECT id,version,scope_id AS scope,text FROM memory_records WHERE text!=''").all() as Array<{ id: string; version: number; scope: string; text: unknown }>;
  const ended = rows.filter(row => typeof row.text === "string" && spansOf(row.text).length && inReach(String(row.scope)));
  // FORGET-DESIGN-1222 C1 (MAIN r142 (1)): only the matched lines go. Each version holding a match ends as a line cut and, when it is the
  // id's newest version and words are left, a successor with the other lines is written in this same transaction (nothing readable holds
  // the words at commit, R23-OPEN-1 kept; an unrelated owner line is never lost with them)
  const epoch = Number((db.prepare("SELECT deletion_epoch FROM memory_meta WHERE id=1").get() as { deletion_epoch?: number } | undefined)?.deletion_epoch ?? 0);
  for (const row of ended) writeLineSuccessor(db, row.id, row.version, cutMatchedLines(row.text as string, spansOf), epoch);
  unindexClosed(db, ended);
}

/** WORDS_FORGET_PLACES learning-lessons (MAIN-RULING 23:36:01Z on :36719): every version of a lesson (memory_lessons, any state) whose own
 *  text holds a match of the Forget loses its words the way the learning purge ends a lesson resting on forgotten material
 *  (evolution-forgetting.ts purgeLearningStep, MAIN-RULING :23564 (2)): active -> unsupported, anything else -> stale, text, spec and evidence
 *  gone. A version or a copy whose own text does not hold the words is left as it is (an edit that took the word out, and what was shared
 *  from that edit, stay: Astra r35 High). Reach: every bot's lessons for the owner's Forget (`threadIds` null); a bot's Forget takes its own
 *  lessons that stay with it (scope bot; scope owner, what the owner typed to it, which only it is sent: lessons.ts:384,672; or a thread scope
 *  in one of its own chats) and the copies other bots hold of those lessons, never a lesson of another bot or one shared through another
 *  scope (bots, team). */
export function forgetInLessons(db: DatabaseSync, spansOf: NonNullable<WordsForgetDone["spansOf"]>, threadIds: readonly string[] | null, botId: string | null, now = Date.now()): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_lessons'").get()) return;
  if (threadIds !== null && botId === null) return;
  const own = new Set(threadIds ?? []);
  const inReach = (row: { bot_id: unknown; scope: unknown; thread_id: unknown }) => threadIds === null
    || (row.bot_id === botId && (row.scope === "bot" || row.scope === "owner" || (row.scope === "thread" && typeof row.thread_id === "string" && own.has(row.thread_id))));
  type Row = { id: string; version: number; parent_id: unknown; bot_id: unknown; scope: unknown; thread_id: unknown; text: unknown; learning_event_id: unknown };
  const holding = (db.prepare("SELECT id,version,parent_id,bot_id,scope,thread_id,text,learning_event_id FROM memory_lessons WHERE text!=''").all() as Row[])
    .filter(row => typeof row.text === "string" && spansOf(row.text).length > 0);
  const hit = holding.filter(inReach), ids = new Set(hit.map(row => row.id));
  // a copy another bot holds of a lesson that loses the words, holding them itself (lesson-lineage.ts: a copy's parent_id is its lesson)
  const copies = holding.filter(row => !inReach(row) && typeof row.parent_id === "string" && ids.has(row.parent_id));
  const end = db.prepare("UPDATE memory_lessons SET state=CASE WHEN state='active' THEN 'unsupported' ELSE 'stale' END,kind='note',spec=NULL,where_=NULL,text='',evidence=NULL,decided_at=? WHERE id=? AND version=?");
  const undo = db.prepare(`UPDATE memory_learning_events SET undone_at=? WHERE id=? AND undone_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM memory_lessons WHERE id=? AND learning_event_id=memory_learning_events.id AND state='active')`);
  // An older version and the edited active copy can point at the same share event.
  for (const row of [...copies, ...hit]) {
    end.run(now, row.id, row.version);
    if (typeof row.parent_id === "string" && typeof row.learning_event_id === "string") undo.run(now, row.learning_event_id, row.id);
  }
}
