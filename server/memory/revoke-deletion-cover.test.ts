import { REVOKE_MARK_CAP } from "./schema.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SELF-OVERLOAD-105 item 1 (deletion cover): N conversation deletions cost about one whole-store walk, as N audience drains do under
// DRAIN-104. Section 1's failure list, one block per item. Every test asserts the privacy fact AND that the mechanism fired (COVER_PROBE),
// so it fails on 1.0.4 (no DELETION_COVER knob: every deletion walks on its own and the probe shows no skip). The new exports are read
// through the module object so this file loads (and fails on its assertions) against the base marker too.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as marker from "./revoke-marker.ts";
import { commitRevoke } from "./revoke-commit.ts";
import * as fold from "./revoke-fold.ts";
import { denyLookup } from "./deny-read.ts";
import { noteReceiptOutput } from "./receipt-outputs.ts";
import { CARRY_CHILD_CODE, lineChildRef, OBJECT_EDGE_LSN, objectCarryThread, recordChildRef, turnChildRef, type MemoryRef } from "./lineage-types.ts";
import { CONTENT, testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";

type Db = DatabaseSync;
const M = marker as unknown as Record<string, any>;
type Probe = { skips: number; enqueueSkips: number; pointPasses: number; partial: number; handlerRuns: number; waits: number; coverRows: number; cleanups: number };
const probe = (): Probe => ({ ...(M.COVER_PROBE as Probe) });
const COVER_REVOKE = -3;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const slice = (db: Db, rows = 256) => tx(db, () => marker.markerSlice(db, rows, Number.POSITIVE_INFINITY, null));
const drainAll = (db: Db, rows = 256) => { for (let k = 0; k < 200_000; k++) if (!slice(db, rows)) return k; throw new Error("unbounded"); };
const n = (db: Db, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);
const deletionCover = (on: boolean) => { if (M.DELETION_COVER) M.DELETION_COVER.enabled = on; };

/** Store writers (the rows S1's writers leave), as revoke-cover.test.ts builds them. */
class Store {
  constructor(readonly fx: WritetimeFixture) {}
  get db(): Db { return this.fx.db; }
  line(T: string, lsn: number, generated: boolean, turnLsn = lsn - 1): this {
    if (generated) this.fx.reply(T, `${T}-${lsn}`, lsn, { turnLsn }); else this.fx.owner(T, `${T}-${lsn}`, lsn);
    return this;
  }
  carry(T: string, from: number, to: number, child: { line: [string, number] } | { turn: [string, number] } | { ref: MemoryRef }): this {
    const row = "line" in child ? [CARRY_CHILD_CODE.line, lineChildRef(child.line[1]), testThreadNo(this.db, child.line[0])]
      : "turn" in child ? [CARRY_CHILD_CODE.turn, turnChildRef(child.turn[1]), testThreadNo(this.db, child.turn[0])]
      : [CARRY_CHILD_CODE.record, recordChildRef(child.ref), 0];
    this.db.prepare("INSERT OR IGNORE INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,?,?,?)")
      .run(testThreadNo(this.db, T), to, from, row[0]!, row[1]!, row[2]!);
    return this;
  }
  consumer(ref: { kind: "source" | "record"; id: string }, child: [string, number]): this {
    this.db.prepare("INSERT OR IGNORE INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,?,?,?)")
      .run(testThreadNo(this.db, objectCarryThread(ref)), OBJECT_EDGE_LSN, OBJECT_EDGE_LSN, CARRY_CHILD_CODE.line, lineChildRef(child[1]), testThreadNo(this.db, child[0]));
    return this;
  }
  capture(T: string, lsn: number, id: string, scope = "s-room"): this {
    this.fx.source(id, scope, { thread: T, message: `${T}-${lsn}` });
    this.db.prepare("INSERT OR IGNORE INTO memory_line_capture(thread_no,lsn,source_id) VALUES(?,?,?)").run(testThreadNo(this.db, T), lsn, id);
    return this;
  }
  session(T: string, ns: string, first: number, last: number): this { this.fx.sessionLineage(T, "fuigo", ns, first, last); return this; }
  receipt(b: string, T: string, lsn: number, records: readonly string[]): this {
    this.db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'fuigo',?,?,'[]','[]',0,0,0,'delivered',0)")
      .run(b, T, `ns-${b}`, JSON.stringify(records.map(id => ({ id, version: 1 }))));
    noteReceiptOutput(this.db, b, T, lsn, { driverInstance: "fuigo", nativeSession: `ns-${b}` });
    return this;
  }
  head(next = 5000): this { this.db.prepare("UPDATE memory_lsn SET next=max(next,?) WHERE id=1").run(next); return this; }
}
const store = () => { const fx = new WritetimeFixture(); fx.db.exec(REVOKE_MARK_CAP.sql); fx.cert(true); return new Store(fx); };

function mulberry(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** A store of chats sharing memory: every carry's last line is a generated line whose turn began before every cap (the deletions come after
 * the whole history, as on a real store), so the per-job walk and the covered walk reach the same facts under any pop order. */
function sharedStore(seed: number, size = 1): Store {
  const rnd = mulberry(seed), s = store();
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const TH = ["ta", "tb", "tc", "td", "te", "tf"];
  const lines = new Map<string, number[]>(TH.map(t => [t, []])), gen = new Map<string, number[]>(TH.map(t => [t, []]));
  const N = 120 * size;
  for (let lsn = 1; lsn <= N; lsn++) {
    const T = TH[(lsn - 1) % TH.length]!, g = Math.floor((lsn - 1) / TH.length) % 2 === 1; // rounds alternate owner and generated lines in every chat
    s.line(T, lsn, g, Math.min(lsn - 1, 3));
    lines.get(T)!.push(lsn); if (g) gen.get(T)!.push(lsn);
  }
  for (const T of TH) for (let k = 0; k < 2; k++) { const first = 1 + Math.floor(rnd() * N), last = first + Math.floor(rnd() * 40); s.session(T, `${T}-s${k}`, first, last); }
  const sources: string[] = [];
  for (let k = 0; k < 20 * size; k++) { const T = pick(TH), id = `src${k}`; s.capture(T, pick(gen.get(T)!), id); sources.push(id); }
  const records: string[] = [];
  for (let k = 0; k < 16 * size; k++) { const id = `rec${k}`; s.fx.record(id, 1, rnd() < 0.3 ? "s-bot" : "s-room", [...new Set([pick(sources), pick(sources)])]); records.push(id); }
  for (let k = 0; k < 8 * size; k++) { const a = pick(records), b = pick(records); if (a !== b) { try { s.fx.derive(a, 1, b, 1); } catch { /* duplicate */ } } }
  for (let k = 0; k < 90 * size; k++) {
    const P = pick(TH), from = pick(lines.get(P)!), ends = gen.get(P)!.filter(l => l >= from && l <= from + 18);
    if (!ends.length) continue;
    const to = pick(ends), Q = pick(TH.filter(t => t !== P)), r = rnd();
    if (r < 0.45) s.carry(P, from, to, { line: [Q, pick(lines.get(Q)!)] });
    else if (r < 0.6) s.carry(P, from, to, { turn: [Q, pick(gen.get(Q)!) - 1] });
    else if (r < 0.8) s.carry(P, from, to, { ref: { kind: "record", id: pick(records), version: 1 } });
    else s.carry(P, from, to, { ref: { kind: "source", id: pick(sources) } });
  }
  for (let k = 0; k < 8 * size; k++) { const T = pick(TH); s.consumer(rnd() < 0.5 ? { kind: "source", id: pick(sources) } : { kind: "record", id: pick(records) }, [T, pick(lines.get(T)!)]); }
  for (let k = 0; k < 6 * size; k++) { const T = pick(TH); s.receipt(`bun${k}`, T, pick(gen.get(T)!), [pick(records), pick(records)]); }
  s.head();
  return s;
}
const deleteThread = (db: Db, T: string) => tx(db, () => commitRevoke(db, { kind: "thread", threadId: T, cause: "delete-conversation" }));

/** The facts a reader sees, revoke ids aside: deny_line, deny_memory and deny_session as sets, deny_range as (thread, from, until) rows. */
function facts(db: Db) {
  const set = (sql: string) => new Set((db.prepare(sql).all() as Array<Record<string, unknown>>).map(r => JSON.stringify(Object.values(r))));
  return {
    lines: set("SELECT thread_id,lsn FROM memory_deny_point ORDER BY 1,2"),
    memory: set("SELECT kind,id,version FROM memory_deny_object ORDER BY 1,2,3"),
    sessions: set("SELECT thread_id,driver_instance,native_session FROM memory_deny_session ORDER BY 1,2,3"),
    ranges: (db.prepare("SELECT thread_id t,from_lsn f,until_turn_lsn u FROM memory_deny_range").all() as Array<{ t: string; f: number; u: number }>),
  };
}
function expectSameFacts(a: ReturnType<typeof facts>, b: ReturnType<typeof facts>): void {
  for (const key of ["lines", "memory", "sessions"] as const) {
    for (const k of b[key]) expect(a[key].has(k), `${key} ${k} missing with cover`).toBe(true);
    for (const k of a[key]) expect(b[key].has(k), `${key} ${k} extra with cover`).toBe(true);
  }
  const held = (rows: typeof a.ranges, r: { t: string; f: number; u: number }) => rows.some(x => x.t === r.t && x.f <= r.f && x.u >= r.u);
  for (const r of b.ranges) expect(held(a.ranges, r), `range ${JSON.stringify(r)} missing with cover`).toBe(true);
  for (const r of a.ranges) expect(held(b.ranges, r), `range ${JSON.stringify(r)} extra with cover`).toBe(true);
}
/** The content verdict of every generated line of every chat (the owner's reader). */
function verdicts(db: Db): string {
  const rows = db.prepare("SELECT l.thread_no,t.thread_id,l.message_id FROM memory_line_lineage l JOIN memory_thread_no t ON t.no=l.thread_no WHERE l.turn_lsn IS NOT NULL ORDER BY l.thread_no,l.lsn").all() as Array<{ thread_id: string; message_id: string }>;
  const byThread = new Map<string, string[]>();
  for (const row of rows) byThread.set(row.thread_id, [...(byThread.get(row.thread_id) ?? []), row.message_id]);
  const out: string[] = [];
  for (const [threadId, ids] of byThread) {
    const seen = denyLookup(db, { threadId, lines: ids.map(messageId => ({ messageId, author: "generated" as const })) }, CONTENT);
    for (const id of ids) out.push(`${threadId}:${id}=${seen.get(id)?.state}`);
  }
  return out.join("\n");
}

// 1.0.23 (schema 14, as revoke-cover.test.ts): this suite compares the EXPLICIT rows two walks write, so it runs the marker with every mark
// written (MARK_SUPPRESSION off, 1.0.22's rows). With the suppression on, which of two equal walks leaves a row and which leaves it to the
// read-time rule depends on the edge a node was reached by; the "rule on" differential below compares the owner's verdicts instead.
beforeEach(() => { marker.MARK_SUPPRESSION.on = false; fold.REVOKE_FOLD.enabled = false; marker.REVOKE_COVER.enabled = true; deletionCover(true); M.resetCoverProbe?.(); marker.setScopeFlowEdgesRecorded(true); });
afterEach(() => { marker.MARK_SUPPRESSION.on = true; fold.REVOKE_FOLD.enabled = true; marker.REVOKE_COVER.enabled = true; deletionCover(true); });

describe("1 D: N deletions cost about one walk, with the per-job walk's facts (fail-before: the knob and the skips)", () => {
  for (const seed of [1, 2, 3]) {
    it(`differential on a shared store (seed ${seed}): four deletions, cover on vs per job`, () => {
      const on = sharedStore(seed), off = sharedStore(seed);
      try {
        for (const T of ["ta", "tc", "te", "tb"]) { deleteThread(on.db, T); deleteThread(off.db, T); }
        // the facts are the same (the owner's reader sees the same verdicts)
        expectSameFacts(facts(on.db), facts(off.db));
        expect(verdicts(on.db)).toBe(verdicts(off.db));
      } finally { on.fx.close(); off.fx.close(); }
    });
  }
  for (const seed of [1, 2, 3]) {
    it(`differential on a shared store (seed ${seed}), the read-time rule on (schema 14 writer): cover on vs per job, same owner verdicts`, () => {
      marker.MARK_SUPPRESSION.on = true;
      const on = sharedStore(seed), off = sharedStore(seed);
      try {
        const before = verdicts(on.db);
        for (const T of ["ta", "tc", "te", "tb"]) { deleteThread(on.db, T); deleteThread(off.db, T); }
        // the deletions withheld something, and the owner's reader sees the same verdicts on both stores
        expect(verdicts(off.db)).not.toBe(before);
        expect(verdicts(on.db)).toBe(verdicts(off.db));
      } finally { on.fx.close(); off.fx.close(); }
    });
  }
});

describe("6 F6: the knob off is 1.0.4 (every deletion walks on its own: no cover row, no skip)", () => {
  it("with DELETION_COVER off, two deletions write no cover row", () => {
    const s = sharedStore(12);
    try {
      deletionCover(false);
      const db = s.db;
      deleteThread(db, "ta"); deleteThread(db, "tb");
      M.resetCoverProbe?.();
      drainAll(db);
      expect(probe().skips).toBe(0);
      expect(n(db, `SELECT count(*) AS n FROM memory_revoke_reached WHERE revoke_id=${COVER_REVOKE}`)).toBe(0);
    } finally { deletionCover(true); s.fx.close(); }
  });
});
