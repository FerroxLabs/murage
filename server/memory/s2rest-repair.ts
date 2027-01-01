// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * M19 S2-REST (_small/DESIGN-S2REST-1026.md, MAIN-RULING :20714 (b)(c)(d), :20811). Owners: this repair + its witnesses =
 * q1026-s2rest-design; the SIMPLE base it sits on = q1026-l5revokewalk; rulings = MAIN.
 * In a kept chat, a walk mark that no stored owner fact names moves to the audience-only id -2 (AUDIENCE_COALESCED): the owner's readers
 * skip it, every other bot and room member is still bound by it. One page = the work of one chat or a run of up to 16 chats with no mark work, in one
 * transaction (PAGE UNIT r2, gate (g): 100 ms a page); object rows never move (see pageIn). The cursor is ONE
 * row in transcript_index_state, written in the page's own transaction and deleted at the end (:20811 (1)-(3)); the v15 -> v16 step
 * writes it at 0, so a file 1.0.25 wrote to while rolled back is visited again from its first chat.
 * Fail closed (P2): only rows of a walk reason (MOVABLE) move; every root-commit reason, a bounded or unplaced row, a row with no lineage
 * line, a direct copy and a line any fact names stay. A merged (-1) row stays whole in any chat that ever forked or switched version
 * (:20714 (c)) and past the CAP.
 */
import type { DatabaseSync } from "node:sqlite";
import { branchOracle, threadKey } from "../branch-index.ts";
import { threadIsReady } from "../branch-fill.ts";
import { AUDIENCE_COALESCED, DENY_RANGE_COALESCE, FIRST_LSN } from "./lineage-types.ts";
import { COALESCED_AUDIENCE, STEP_BACK, STEP_BACK_REVOKE_SQL } from "./deleted-chat-reply.ts";
import { apartRevoke, bumpDenyGeneration, st } from "./revoke-marker.ts";

export const REPAIR_CURSOR = "revoke_repair_cursor";
/** PAGE UNIT r2 (DESIGN-S2REST-1026.md): a page counts cost points (1 point = 1 microsecond, measured r12) as it goes and stops before the
 * first item that would pass PAGE_COST; the first item of a page is always taken. STEP a mark row read, LINE a lineage line read by a pin
 * traversal, FACT one fact() lookup, MOVE one mark row moved, PIN one object row a pin read. No knob. */
const STEP = 5, LINE = 5, FACT = 469, MOVE = 111, PIN = 111;
export const PAGE_COST = 40_000;
/** Mark and lineage rows are read in chunks of CHUNK by primary key, each row charged STEP (or LINE) when read. */
const CHUNK = 128;
/** f5 and f2 read at most FACT_ROWS rows of one line; running out of them reads as a fact (the line stays, R4). */
const FACT_ROWS = 1000;
/** Cursor: done = 8 x (revoke id + 2) + stage; skipped = lsn (stage 2/5) or from_lsn (3/4/6) of the last row done in the chat after
 * cursor. Stage 0 next chat from its start, 1 end page, 2 points, 3 ranges, 4 merged (-1) rows; 5 and 6 = 2 and 3 once a
 * branch-switch or regenerate row was read (the chat's -1 rows then stay whole, fallback (c)). */
const S_CHATS = 0, S_END = 1, S_POINTS = 2, S_RANGES = 3, S_MERGED = 4, SWITCH_BIT = 3;
/** The position before every row of a stage: no row at FIRST_LSN under -2 ever moves (moved rows are never at FIRST_LSN). */
const START: Pos = [FIRST_LSN, AUDIENCE_COALESCED];
/** Reasons only the old walk wrote (revoke-marker.ts reasonOf: a deleted chat's, an inherited, the 1.0.1 upgrade's seed and a retired
 * version's walk). The step back's is an older build's walk under the step back's revoke. Every other reason is a root commit's (forget, edit, forget-kept, hide-reply, branch-switch, regenerate, ...) or one this
 * build does not know: it stays. */
const MOVABLE = new Set(["inherit", "delete-conversation", "upgrade-seed", "retire", STEP_BACK]);
const SWITCHED = ["branch-switch", "regenerate"];
const COALESCED = -1;
const AUD = "revoke_id IN (SELECT revoke_id FROM memory_revoke_audience) AS aud";

type Pos = [number, number];
type Page = { db: DatabaseSync; threadId: string; no: number; cost: number; items: number; facts: number; memo: Map<number, boolean | null>;
  onBranch?: ((mrow: number) => boolean) | null; stepBack: number };

/** One key seek: is a repair owed on this file. */
export function repairOwed(db: DatabaseSync): boolean {
  try { return Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name=?").get(REPAIR_CURSOR)); } catch { return false; }
}

/** Test seams (mutants). Never set outside a test. */
export const repairTestHooks = { skipFacts: "" as string, noAudienceRow: false, noCursor: false, noCap: false, skipOnWait: false, noPin: false,
  noPageBound: false, cursorLsnOnly: false, pastLine: false, noMemo: false, memoAcrossPages: false, noStayWhole: false, pinEarly: false,
  f5Unbounded: false, f2Unbounded: false, noSwitchCarry: false, splitCommit: false, nullNoop: false, nullDrop: false, noStepCharge: false };
/** The last page's counted cost and fact lookups (W13-N reads them). */
export const repairLastPage = { cost: 0, facts: 0 };
const leakedMemo = new Map<string, boolean | null>(); // only the memoAcrossPages mutant reads it

/** One page in its own transaction: "moved" (a page committed), "wait" (K4: the chat in front waits; nothing written), "done", "idle". */
export function repairPage(db: DatabaseSync): "moved" | "wait" | "done" | "idle" {
  const at = db.prepare("SELECT done,cursor,skipped FROM transcript_index_state WHERE name=?").get(REPAIR_CURSOR);
  if (!at) return "idle";
  if (repairTestHooks.nullNoop) { db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(REPAIR_CURSOR); return "done"; }
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = pageIn(db, Number(at.done), Number(at.cursor), Number(at.skipped));
    if (out === "wait") { db.exec("ROLLBACK"); return out; }
    if (repairTestHooks.nullDrop) { db.exec("ROLLBACK"); db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(REPAIR_CURSOR); return "done"; }
    db.exec("COMMIT");
    return out;
  } catch (error) { try { db.exec("ROLLBACK"); } catch { /* rolled back already */ } throw error; }
}

function pageIn(db: DatabaseSync, done: number, cursor: number, skipped: number): "moved" | "wait" | "done" {
  const stage = done % 8;
  if (!Number.isSafeInteger(done) || done < 0 || stage === 7 || !Number.isSafeInteger(skipped) || !Number.isSafeInteger(cursor)) throw new Error(`repair cursor unreadable (done ${done})`);
  // F-POINT: -2 reads audience-only for point, range and object readers on this build and on 1.0.25 (one row, the first page)
  if (!repairTestHooks.noAudienceRow) db.prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(AUDIENCE_COALESCED);
  if (stage !== S_END) {
    const seek = st(db, "SELECT thread_id,no FROM memory_thread_no WHERE no>? ORDER BY no LIMIT 1");
    const next = seek.get(cursor);
    if (!next) { setCursor(db, S_END, 0, 0, 0); return "moved"; } // the end page follows in its own transaction
    const pg: Page = { db, threadId: String(next.thread_id), no: Number(next.no), cost: 0, items: 0, facts: 0, memo: new Map(),
      stepBack: Number(st(db, `SELECT ${STEP_BACK_REVOKE_SQL} AS r`).get()?.r ?? 0) };
    const at: Pos = stage === S_CHATS ? START : [skipped, Math.floor(done / 8) - 2];
    if (repairTestHooks.pastLine && stage !== S_CHATS) at[1] = 2 ** 40;
    const out = repairChat(pg, stage === S_CHATS ? S_POINTS : stage, at);
    repairLastPage.cost = pg.cost; repairLastPage.facts = pg.facts;
    if (out === "wait") return "wait";
    if (out !== "finished") setCursor(db, out.stage, cursor, out.at[0], out.at[1]);
    else {
      let last = Number(next.no);
      // Share a cursor commit only across empty, ready chats. A marked or blocked chat starts its own page.
      if (stage === S_CHATS && pg.cost === 0) for (let count = 1; count < 16; count++) {
        const following = seek.get(last);
        if (!following) break;
        const id = String(following.thread_id);
        if (st(db, "SELECT 1 FROM memory_deny_point WHERE thread_id=? LIMIT 1").get(id)
          || st(db, "SELECT 1 FROM memory_deny_range WHERE thread_id=? LIMIT 1").get(id)
          || st(db, "SELECT 1 FROM branch_change WHERE thread_id=?").get(id)
          || !threadIsReady(db, id)) break;
        last = Number(following.no);
      }
      setCursor(db, S_CHATS, last, 0, 0);
    }
    return "moved";
  }
  // object rows never move (ASTRA c76d56a8a8 High): a memory object's marks are judged the same for every reader (deny-read.ts
  // lookupMemory, batchRecords), so a -2 object row would show the object to room members and other bots too (P4). Fail closed.
  db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(REPAIR_CURSOR);
  bumpDenyGeneration(db);
  return "done";
}

function setCursor(db: DatabaseSync, stage: number, cursor: number, skipped: number, revoke: number): void {
  if (repairTestHooks.noCursor) return;
  if (repairTestHooks.noSwitchCarry && stage > S_MERGED) stage -= SWITCH_BIT;
  const done = stage < S_POINTS ? stage : 8 * ((repairTestHooks.cursorLsnOnly ? AUDIENCE_COALESCED : revoke) + 2) + stage;
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,?,?,?)").run(REPAIR_CURSOR, done, cursor, skipped);
}

const left = (pg: Page) => repairTestHooks.noPageBound ? Infinity : PAGE_COST - pg.cost;
const switched = (reason: string) => SWITCHED.some(s => reason.startsWith(s));

/** F(T) at one line: f1 hidden by the owner, f2 its source deleted or tombstoned or evidence of a tombstoned record, f3 off the active
 * branch, f5 an 'edit' or 'forget-kept' point, f6 a direct copy (its origin's forget wrote here, :21877). Every arm is a key seek or a read
 * of at most FACT_ROWS rows, charged STEP each; running out of them reads as a fact. */
function factAt(pg: Page, messageId: string, lsn: number, stepBack: boolean): boolean {
  // a mark of the step back rests on a deleted chat alone, wherever it is: a copy (f6) or a version not shown (f3) says nothing against it
  const { db, threadId } = pg, skip = `${repairTestHooks.skipFacts}${stepBack ? "f3f6" : ""}`;
  const m = db.prepare("SELECT rowid AS r,json_extract(json,'$.withheldFromBots') AS w,json_extract(json,'$.copyOf') AS c FROM messages WHERE thread_id=? AND id=?").get(threadId, messageId);
  if (!m) return true; // the line is gone: fail closed
  if (!skip.includes("f1") && m.w !== null && m.w !== undefined && m.w !== 0 && m.w !== "false" && m.w !== "checking") return true;
  if (!skip.includes("f6") && m.c !== null && m.c !== undefined) return true;
  if (!skip.includes("f2")) {
    const cap = repairTestHooks.f2Unbounded ? Infinity : FACT_ROWS;
    const tomb = db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type=? AND target_id=? LIMIT 1");
    let read = 0;
    for (const s of db.prepare("SELECT id,state FROM memory_sources WHERE thread_id=? AND message_id=? LIMIT ?").iterate(threadId, messageId, cap === Infinity ? -1 : cap + 1)) {
      if (++read > cap) { pg.cost += STEP * read; return true; }
      if (s.state === "deleted" || tomb.get("source", String(s.id))) { pg.cost += STEP * read; return true; }
      for (const e of db.prepare("SELECT record_id FROM memory_evidence WHERE source_id=? LIMIT ?").iterate(String(s.id), cap === Infinity ? -1 : cap - read + 1)) {
        if (++read > cap || tomb.get("record", String(e.record_id))) { pg.cost += STEP * read; return true; }
      }
    }
    pg.cost += STEP * read;
  }
  // no branch oracle (no thread_state row, or its leaf is gone): every line counts as off the branch, so nothing moves (fail closed, P2).
  // Built at the page's first fact(), so a page of audience rows builds none.
  if (!skip.includes("f3")) {
    if (pg.onBranch === undefined) {
      const tk = threadKey(db, threadId);
      const leaf = db.prepare("SELECT m.rowid AS r FROM thread_state s JOIN messages m ON m.thread_id=s.thread_id AND m.id=s.active_leaf_id WHERE s.thread_id=?").get(threadId);
      pg.onBranch = tk && leaf ? branchOracle(db, tk, Number(leaf.r)) : null;
    }
    if (!pg.onBranch || !pg.onBranch(Number(m.r))) return true;
  }
  if (!skip.includes("f5")) {
    const cap = repairTestHooks.f5Unbounded ? -1 : FACT_ROWS + 1;
    const rows = st(db, "SELECT reason FROM memory_deny_point WHERE thread_id=? AND lsn=? LIMIT ?").all(threadId, lsn, cap);
    pg.cost += STEP * rows.length;
    if (cap > 0 && rows.length > FACT_ROWS) return true;
    if (rows.some(r => r.reason === "edit" || r.reason === "forget-kept")) return true;
  }
  return false;
}

const memoKey = (lsn: number, stepBack: boolean) => stepBack ? -1 - lsn : lsn;
/** fact() once per lsn (and kind of mark) inside a page (MEMO): the map lives in the page and never outlives its transaction (W7c). null: no lineage line. */
function fact(pg: Page, lsn: number, stepBack = false): boolean | null {
  const key = memoKey(lsn, stepBack), leakKey = `${pg.threadId}\u0000${key}`;
  if (repairTestHooks.memoAcrossPages && leakedMemo.has(leakKey)) return leakedMemo.get(leakKey)!;
  if (!repairTestHooks.noMemo && pg.memo.has(key)) return pg.memo.get(key)!;
  pg.facts++; pg.cost += FACT;
  const line = st(pg.db, "SELECT message_id FROM memory_line_lineage WHERE thread_no=? AND lsn=?").get(pg.no, lsn);
  const out = line ? factAt(pg, String(line.message_id), lsn, stepBack) : null;
  pg.memo.set(key, out);
  if (repairTestHooks.memoAcrossPages) leakedMemo.set(leakKey, out);
  return out;
}

/** Sources captured at one line (memory_sources_thread), PIN each read. */
function sourcesAt(pg: Page, messageId: string): string[] | null {
  const room = Math.floor((left(pg) - MOVE) / PIN);
  if (room < 0) return null;
  const ids = st(pg.db, "SELECT id FROM memory_sources WHERE thread_id=? AND message_id=? LIMIT ?").all(pg.threadId, messageId, room === Infinity ? -1 : room + 1).map(s => String(s.id));
  pg.cost += PIN * ids.length;
  return ids.length > room ? null : ids;
}

const pinSql = "INSERT OR IGNORE INTO memory_deny_object(kind,id,version,revoke_id) VALUES('source',?,0,?)";
// ASTRA c76d56a8a8 High (P4): memory readers judge a mark the same for every reader class (deny-read.ts lookupMemory; deny-rule.ts anchor
// rule), so a source captured at a moved point's line or inside a moved range's window is pinned first by an explicit object row under the
// mark's own revoke id: that source, and every record it is evidence of (deny-rule.ts evidenceRevokesSql), stays withheld from every
// reader exactly as before; only the line itself returns to the owner's line reader
function pin(pg: Page, ids: Iterable<string>, revoke: number): void {
  if (repairTestHooks.noPin) return;
  const put = st(pg.db, pinSql);
  for (const id of ids) put.run(id, revoke);
}

/** ONE charged traversal of the lines after `from` to the chat's end: the sources captured inside the window (turn_lsn below until) of a
 * range row. null: the page's cost ran out before the chat's last line was read (nothing written; the caller keeps the row whole). */
function traverse(pg: Page, from: number, until: number, revoke: number): Set<string> | null {
  if (left(pg) < MOVE) return null;
  const ids = new Set<string>();
  const read = pg.db.prepare(`SELECT lsn,message_id,turn_lsn FROM memory_line_lineage WHERE thread_no=? AND lsn>? ORDER BY lsn LIMIT ${CHUNK}`);
  for (let at = from; ;) {
    const lines = read.all(pg.no, at);
    pg.cost += LINE * lines.length;
    if (left(pg) < MOVE) return null;
    for (const l of lines) {
      at = Number(l.lsn);
      if (l.turn_lsn !== null && Number(l.turn_lsn) < until) {
        const sources = sourcesAt(pg, String(l.message_id));
        if (!sources) return null;
        for (const id of sources) {
          if (!ids.has(id) && repairTestHooks.pinEarly) pin(pg, [id], revoke);
          ids.add(id);
        }
      }
    }
    if (lines.length < CHUNK) return ids;
  }
}

/** A range row moves to -2 under its pins: moved rows with the same from keep the largest until, exactly their union. A merged audience row
 * there (coalesceRanges) is no moved mark and does not bind a room's bots (deleted-chat-reply.ts MOVED_MARK), so the two spans stay apart:
 * it goes on, as wide as it was, under an audience-only revoke of its own. */
function toAudience(pg: Page, from: number, until: number, revoke: number, reason: string, ids: Iterable<string>): void {
  pin(pg, ids, revoke);
  const merged = st(pg.db, `SELECT until_turn_lsn AS u FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=${AUDIENCE_COALESCED} AND reason='${COALESCED_AUDIENCE}'`).get(pg.threadId, from);
  if (merged) {
    pg.db.prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,?,?) ON CONFLICT(thread_id,from_lsn,revoke_id) DO UPDATE SET until_turn_lsn=max(until_turn_lsn,excluded.until_turn_lsn)").run(pg.threadId, from, Number(merged.u), apartRevoke(pg.db), COALESCED_AUDIENCE);
    st(pg.db, `DELETE FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=${AUDIENCE_COALESCED}`).run(pg.threadId, from);
    pg.cost += MOVE;
  }
  pg.db.prepare(`INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,?,?)
    ON CONFLICT(thread_id,from_lsn,revoke_id) DO UPDATE SET until_turn_lsn=max(until_turn_lsn,excluded.until_turn_lsn)`).run(pg.threadId, from, until, AUDIENCE_COALESCED, reason);
  pg.db.prepare("DELETE FROM memory_deny_range WHERE thread_id=? AND from_lsn=? AND revoke_id=?").run(pg.threadId, from, revoke);
  pg.cost += MOVE;
}

/** A mark this build wrote for the bots alone, made full by the step back (fullMarksForStepBack gives it this reason): it goes back as it was, with no
 * pin, because it never bound a memory. One an older build wrote under that revoke, or one moved here before, keeps its pin. */
const unpinned = (pg: Page, revoke: number, reason: string) => revoke === pg.stepBack && reason === "delete-conversation";

type StageOut = { ended: boolean; at: Pos; bit: boolean };
type Item = (row: Record<string, unknown>) => "next" | "stop";

/** Rows of one stage in primary-key order strictly after `at`, in chunks of CHUNK charged STEP when read; the next chunk only while CHUNK
 * STEP are left. `item` works one row ("stop": the page ends before it). */
function walk(pg: Page, sql: string, at: Pos, bit: boolean, item: Item): StageOut {
  const read = st(pg.db, sql);
  for (;;) {
    if (pg.items > 0 && left(pg) < CHUNK * STEP) return { ended: false, at, bit };
    const rows = read.all(pg.threadId, at[0], at[1]);
    if (!repairTestHooks.noStepCharge) pg.cost += STEP * rows.length;
    for (const row of rows) {
      if (item(row) === "stop") return { ended: false, at, bit };
      pg.items++;
      if (repairTestHooks.splitCommit && pg.items === 64) { pg.db.exec("COMMIT"); pg.db.exec("BEGIN IMMEDIATE"); }
      at = [Number(row.k), Number(row.revoke_id)];
      if (switched(String(row.reason))) bit = true;
    }
    if (rows.length < CHUNK) return { ended: true, at, bit };
  }
}

/** One page of one chat, from `at` in `stage`: the stages follow in order inside the page while cost is left; the page never goes on
 * into the next chat. Returns the position to resume at, or "finished". */
function repairChat(pg: Page, stage: number, at: Pos): "wait" | "finished" | { stage: number; at: Pos } {
  const { db, threadId } = pg;
  if (db.prepare("SELECT 1 FROM memory_deny WHERE kind='thread' AND id=?").get(threadId)) return "finished"; // P5: a deleted chat is never touched
  // K4: a branch change in flight, or a branch index not filled, waits (never skips)
  if (db.prepare("SELECT 1 FROM branch_change WHERE thread_id=?").get(threadId) || !threadIsReady(db, threadId)) return repairTestHooks.skipOnWait ? "finished" : "wait";
  const content = (r: Record<string, unknown>) => !r.aud && Number(r.revoke_id) !== AUDIENCE_COALESCED && Number(r.revoke_id) !== COALESCED;
  for (;;) {
    const bit = stage > S_MERGED, base = bit ? stage - SWITCH_BIT : stage;
    let out: StageOut;
    if (base === S_POINTS) {
      let moved: { lsn: number; ids: string[] } | undefined;
      out = walk(pg, `SELECT lsn AS k,revoke_id,mark_lsn,reason,${AUD} FROM memory_deny_point WHERE thread_id=? AND (lsn,revoke_id)>(?,?) ORDER BY lsn,revoke_id LIMIT ${CHUNK}`, at, bit, p => {
        const lsn = Number(p.k), reason = String(p.reason);
        if (!content(p) || !MOVABLE.has(reason) || lsn === FIRST_LSN) return "next"; // K1-K3
        const stepBack = Number(p.revoke_id) === pg.stepBack;
        if (pg.items > 0 && (pg.memo.has(memoKey(lsn, stepBack)) ? 0 : FACT) + MOVE > left(pg)) return "stop";
        if (fact(pg, lsn, stepBack) !== false) return "next";
        // a point's pin reads one line
        const repeated = moved?.lsn === lsn;
        let ids: string[] | null;
        if (moved && repeated) {
          // No source changes inside this transaction. Each revoke still pays for every pin.
          ids = moved.ids;
          if (ids.length * PIN > left(pg)) return "stop";
          pg.cost += ids.length * PIN;
        } else {
          const line = st(db, "SELECT message_id FROM memory_line_lineage WHERE thread_no=? AND lsn=?").get(pg.no, lsn);
          ids = line ? sourcesAt(pg, String(line.message_id)) : [];
          if (!ids) return pg.items > 0 ? "stop" : "next";
          moved = { lsn, ids };
        }
        if (!unpinned(pg, Number(p.revoke_id), reason)) pin(pg, ids, Number(p.revoke_id));
        if (!repeated) st(db, "INSERT OR IGNORE INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES(?,?,?,?,?)").run(threadId, lsn, AUDIENCE_COALESCED, Number(p.mark_lsn), reason);
        st(db, "DELETE FROM memory_deny_point WHERE thread_id=? AND lsn=? AND revoke_id=?").run(threadId, lsn, Number(p.revoke_id));
        // The first pin replaces the redundant audience insert in the insert/delete pair.
        if (!repeated || !ids.length) pg.cost += MOVE;
        return "next";
      });
    } else if (base === S_RANGES) {
      out = walk(pg, `SELECT from_lsn AS k,until_turn_lsn,revoke_id,reason,${AUD} FROM memory_deny_range WHERE thread_id=? AND revoke_id<>${COALESCED} AND (from_lsn,revoke_id)>(?,?) ORDER BY from_lsn,revoke_id LIMIT ${CHUNK}`, at, bit, r => {
        const from = Number(r.k), reason = String(r.reason);
        if (!content(r) || !MOVABLE.has(reason) || from === FIRST_LSN) return "next";
        const revoke = Number(r.revoke_id), stepBack = revoke === pg.stepBack;
        if (pg.items > 0 && (pg.memo.has(memoKey(from, stepBack)) ? 0 : FACT) + MOVE > left(pg)) return "stop";
        if (fact(pg, from, stepBack) !== false) return "next";
        // decided, pinned and moved in this transaction, or it stays whole (R4): no state about a row is carried between pages
        const ids = unpinned(pg, revoke, reason) ? [] : traverse(pg, from, Number(r.until_turn_lsn), revoke);
        if (ids === null && !repairTestHooks.noStayWhole) return pg.items > 0 ? "stop" : "next";
        toAudience(pg, from, Number(r.until_turn_lsn), revoke, reason, ids ?? []);
        return "next";
      });
    } else {
      out = walk(pg, `SELECT from_lsn AS k,until_turn_lsn,revoke_id,'coalesced' AS reason,${AUD} FROM memory_deny_range WHERE thread_id=? AND revoke_id=${COALESCED} AND (from_lsn,revoke_id)>(?,?) ORDER BY from_lsn LIMIT ${CHUNK}`, at, false, r => {
        if (r.aud) return "next";
        if (pg.items > 0 && FACT + MOVE > left(pg)) return "stop";
        return reanchor(pg, Number(r.k), Number(r.until_turn_lsn));
      });
    }
    const nextBit = out.bit || bit;
    if (!out.ended) return { stage: base === S_MERGED ? S_MERGED : base + (nextBit ? SWITCH_BIT : 0), at: out.at };
    if (base === S_POINTS) stage = nextBit ? S_RANGES + SWITCH_BIT : S_RANGES;
    else if (base === S_RANGES && !nextBit) stage = S_MERGED;
    else return "finished"; // stage 4 done, or stage 6 done: its -1 rows stay whole (fallback (c))
    at = START;
  }
}

/** THE -1 ROW: re-anchored on the fact lines inside it, unless it starts at FIRST_LSN or at a fact line (it already covers the rest), the
 * chat has more than one segment (:20714 (c)), a line in it cannot be read, the chat would then hold DENY_RANGE_COALESCE range rows or more
 * (CAP), or its facts, pin traversal and writes do not fit an empty page (it stays whole: fail closed, R4). "stop": the row does not fit
 * what is left of a page that did other work; the page ends before it. */
function reanchor(pg: Page, from: number, until: number): "next" | "stop" {
  const { db, threadId, no } = pg;
  const tooBig = () => pg.items > 0 ? "stop" as const : "next" as const;
  if (from === FIRST_LSN) return "next";
  const tk = threadKey(db, threadId);
  const segs = tk ? db.prepare("SELECT 1 FROM seg WHERE key=? LIMIT 2").all(tk.key).length : 0;
  pg.cost += STEP * segs;
  if (!tk || segs > 1) return "next";
  const own = fact(pg, from);
  if (own !== false) return "next";
  const room = repairTestHooks.noPageBound ? -1 : Math.max(0, Math.floor(left(pg) / FACT));
  const inside = db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND lsn>? AND lsn<? ORDER BY lsn LIMIT ?").all(no, from, until, room < 0 ? -1 : room + 1);
  pg.cost += LINE * inside.length;
  if (room >= 0 && inside.length > room) return tooBig();
  const lines: number[] = [];
  for (const row of inside) {
    const named = fact(pg, Number(row.lsn));
    if (named === null) return "next";
    if (named) lines.push(Number(row.lsn));
    if (left(pg) < 0) return tooBig();
  }
  const held = db.prepare(`SELECT 1 FROM memory_deny_range WHERE thread_id=? LIMIT ${DENY_RANGE_COALESCE}`).all(threadId).length;
  pg.cost += STEP * held;
  if (!repairTestHooks.noCap && held + lines.length >= DENY_RANGE_COALESCE) return "next";
  pg.cost += MOVE * lines.length;
  const ids = traverse(pg, from, until, COALESCED);
  if (ids === null && !repairTestHooks.noStayWhole) return tooBig();
  for (const lsn of lines) db.prepare("INSERT OR IGNORE INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,?,'coalesced')").run(threadId, lsn, until, COALESCED);
  toAudience(pg, from, until, COALESCED, "coalesced", ids ?? []);
  return "next";
}
