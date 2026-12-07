// WARM-W1-1022 r3.5 section (c), memory slice: the written_lsn slot (C-R1), the retained readers' bound E(row) (C-R2), the merge
// (C-R3), the start-up stamp (C-R4) and the v14 schema step with its down step. Real memory DB (migrateMemorySchema), real writers
// (inheritMarks, markPending, the real upgrade and downgrade entry points); a row is inserted by hand only where an older build's
// unstamped (NULL) row is the point.
import { afterEach, describe, expect, it } from "vitest";
import { denyLookup, sessionLookup } from "./deny-read.ts";
import { inheritMarks } from "./revoke-commit.ts";
import * as marker from "./revoke-marker.ts";
import type { PendingCarry, PendingWrite } from "./revoke-marker.ts";
// The real writers. A base without the round-1 exports runs the same write through its own markPending (positional only, no slot), so the
// identical witness reaches its row and verdict assertions there (P4) instead of failing on a missing name.
const m = marker as Record<string, unknown>;
const markPendingRow = (db: DatabaseSync, revoke: number, node: string, since: number, carry?: PendingCarry): PendingWrite =>
  typeof m.markPendingRow === "function" ? marker.markPendingRow(db, revoke, node, since, carry)
    : ({ positional: marker.markPending(db, revoke, node, since, carry), slotRaised: undefined } as unknown as PendingWrite);
const withWriteSlot = <T>(db: DatabaseSync, run: () => T): T => typeof m.withWriteSlot === "function" ? marker.withWriteSlot(db, run) : run();
import { downgradeMemorySchema, migrateMemorySchema, MEMORY_SCHEMA_VERSION } from "./schema.ts";
import type { LineageRef, LineageVerdict } from "./lineage-types.ts";
import { DatabaseSync } from "node:sqlite";
import { CONTENT, MESSAGES_SQL, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";

const SHOWN = { state: "shown" };
const C = (reason: string) => ({ state: "checking", reason });
const W = (reason: string) => ({ state: "withheld", reason });
const fixtures: WritetimeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const make = () => { const f = new WritetimeFixture(); fixtures.push(f); return f; };
const next = (f: WritetimeFixture) => Number(f.db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
const session = (f: WritetimeFixture, native: string, first: number, last: number) => {
  f.db.prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn,door_epoch) VALUES('T','claude',?,?,?,(SELECT value FROM memory_lineage_lsn_meta WHERE key='reader_door_epoch'))").run(native, first, last);
  return { threadId: "T", driverInstance: "claude", nativeSession: native };
};
const verdict = (f: WritetimeFixture, native: string): LineageVerdict => sessionLookup(f.db, { threadId: "T", driverInstance: "claude", nativeSession: native }, OWNER);
// SELECT *: a base without the v14 columns reads them undefined, so the behavioural assertion (not the query) is what fails there (P4)
const rows = (f: WritetimeFixture) => (f.db.prepare("SELECT * FROM memory_deny_pending WHERE thread_id='T' ORDER BY since_lsn").all() as Array<Record<string, unknown>>)
  .map(row => ({ since: Number(row.since_lsn), revoke: Number(row.revoke_id), written: row.written_lsn === undefined ? undefined : row.written_lsn === null ? null : Number(row.written_lsn), late: row.late_attach === undefined ? undefined : Number(row.late_attach) }));
/** A file the real validator accepts on reopen, as the app opens it (messages first, then the memory schema): the upgrade and stamp
 * witnesses reopen it through the real writable open. The fixture's test scopes are not valid rows for the validator: they go. */
function realFile(): WritetimeFixture {
  const db = new DatabaseSync(":memory:");
  db.exec(MESSAGES_SQL);
  migrateMemorySchema(db, "active");
  const f = new WritetimeFixture(db);
  db.exec("DELETE FROM memory_scopes");
  return f;
}
/** Thread T with lines 1..20 (owner/generated pairs), revoke 1 committed at cap 10 and still active, a memory record r1 it denies. */
function heldThread(f: WritetimeFixture = make()): WritetimeFixture {
  f.cert(true).job(1, 10).denyMemory("record", "r1", 1, 1);
  for (let lsn = 1; lsn <= 20; lsn += 2) f.owner("T", `o${lsn}`, lsn).reply("T", `g${lsn + 1}`, lsn + 1, { turnLsn: lsn });
  return f;
}
const DENIED_REF: LineageRef = { kind: "memory", ref: { kind: "record", id: "r1", version: 1 } } as LineageRef;
/** WRITER 3 (C-R1 table): inheritMarks on an EXISTING line without quotedNow: the hold rests at the line's OLD lsn, written at W now. */
function lateAttach(f: WritetimeFixture, line: number): number {
  const W = next(f);
  f.db.exec("BEGIN IMMEDIATE");
  inheritMarks(f.db, { kind: "line", threadId: "T", lsn: line }, [DENIED_REF]);
  f.db.exec("COMMIT");
  return W;
}

describe("W-C1 / W-C5: written slot at the retained session reader (C-R1, C-R2)", () => {
  it("W-C1 a W2 fresh-slot hold: a session born after written_lsn is SHOWN, one alive across it is checking, first == written_lsn is SHOWN (strict)", () => {
    const f = heldThread();
    const S = next(f);
    f.db.exec("BEGIN IMMEDIATE");
    inheritMarks(f.db, { kind: "line", threadId: "T", lsn: 20, fromNow: true }, [DENIED_REF]); // W2: a patched line holds from the slot taken now
    f.db.exec("COMMIT");
    session(f, "across", 15, S + 3);
    session(f, "after", S + 1, S + 3);
    session(f, "equal", S, S + 3);
    expect(verdict(f, "across")).toEqual(C("pending")); // W-C1-across
    expect(verdict(f, "after")).toEqual(SHOWN); // W-C1-after (today: checking, cap Infinity)
    expect(verdict(f, "equal")).toEqual(SHOWN); // W-C1-equal (strict: first == written was opened after the slot)
    const held = rows(f).find(row => row.since > 10)!;
    expect(held).toEqual({ since: S, revoke: 1, written: S, late: 0 }); // one slot per write: the hold's since IS the written slot
  });
  it("W-C5 WRITER 3: line L re-held at W > L; a session born in (L, W) is checking, one born at or after W is SHOWN", () => {
    const f = heldThread();
    const L = 14;
    const written = lateAttach(f, L);
    expect(written).toBeGreaterThan(L);
    session(f, "inside", L + 2, written + 2); // born in (L, W): built its prompt while no hold existed, may hold L
    session(f, "born-after", written, written + 2);
    expect(verdict(f, "inside")).toEqual(C("pending")); // W-C5-inside
    expect(verdict(f, "born-after")).toEqual(SHOWN); // W-C5-after
    expect(rows(f).find(row => row.since === L)!.written).toBe(written);
  });
  it("W-C2 guard: a real deny_session on the new session still withholds it (C-R2 never reaches deny_session)", () => {
    const f = heldThread();
    const written = lateAttach(f, 14);
    session(f, "fresh", written + 1, written + 2);
    f.denySession("T", "claude", "fresh", 1);
    expect(verdict(f, "fresh")).toEqual(W("deny-session")); // W-C2
  });
  it("W-C4 guard: the held line stays checking in line verdicts after C-R2 (a slot never raises or lowers a LINE window)", () => {
    const f = heldThread().pendingScope("s-room", 1, 1); // a parent that is only PENDING under revoke 1: the child is held, not denied
    const written = next(f);
    f.db.exec("BEGIN IMMEDIATE");
    inheritMarks(f.db, { kind: "line", threadId: "T", lsn: 14 }, [{ kind: "memory", ref: { kind: "record", id: "r2", version: 1, scopeId: "s-room" } } as LineageRef]);
    f.db.exec("COMMIT");
    session(f, "after", written, written + 1);
    expect(verdict(f, "after")).toEqual(SHOWN); // the session reader frees the session born after the write
    expect(rows(f).find(row => row.since === 14)).toEqual({ since: 14, revoke: 1, written, late: 0 });
    const lines = Object.fromEntries(denyLookup(f.db, { threadId: "T", lines: [{ messageId: "g14", author: "generated" }] }, CONTENT));
    expect(lines.g14).toEqual(C("pending")); // W-C4: the line itself stays held (since 14, its turn 13 < Infinity)
    f.owner("T", "o-late", written + 1).reply("T", "g-late", written + 2, { turnLsn: written + 1 }); // a turn begun after the write
    const later = Object.fromEntries(denyLookup(f.db, { threadId: "T", lines: [{ messageId: "g-late", author: "generated" }] }, CONTENT));
    expect(later["g-late"]).toEqual(C("pending")); // W-C4-line: held lines stay held until the job ends (C3), whatever their turn
  });
  it("an unstamped row past its cap (an older build's row, written_lsn NULL) keeps today's rule: every later session is checking", () => {
    const f = heldThread().pending("T", 14, 1);
    session(f, "late", 40, 41);
    expect(verdict(f, "late")).toEqual(C("pending"));
  });
  it("a late_attach row at or before its cap reaches its write time: E = max(cap, written)", () => {
    const f = heldThread();
    f.db.exec("BEGIN IMMEDIATE");
    withWriteSlot(f.db, () => markPendingRow(f.db, 1, "T", 6, { slot: 30, late: true }));
    f.db.exec("COMMIT");
    session(f, "between", 12, 40); // first in [cap, written): an ordinary row would free it
    session(f, "past", 30, 40);
    expect(verdict(f, "between")).toEqual(C("late-attach")); // round 2, C-R7 (b')(1): a window from a late row reads late-attach, never pending
    expect(verdict(f, "past")).toEqual(SHOWN);
  });
});

describe("W-C7: the merge keeps the greater slot (C-R3)", () => {
  const write = (f: WritetimeFixture, since: number, slot: number | null, late = false) => {
    f.db.exec("BEGIN IMMEDIATE");
    try { return markPendingRow(f.db, 1, "T", since, { slot, late }); } finally { f.db.exec("COMMIT"); }
  };
  it("W-C7a same (thread, since, revoke) written with s1 < s2 keeps s2, in either order", () => {
    const f = heldThread();
    write(f, 14, 20); write(f, 14, 25);
    expect(rows(f)).toEqual([{ since: 14, revoke: 1, written: 25, late: 0 }]);
    const r = write(f, 14, 22); // a smaller slot never lowers it
    expect(r).toEqual({ positional: false, slotRaised: false });
    expect(rows(f)).toEqual([{ since: 14, revoke: 1, written: 25, late: 0 }]);
  });
  it("W-C7b NULL beats any slot (fail closed), and late_attach is OR-merged", () => {
    const f = heldThread();
    write(f, 14, 20, true); write(f, 14, null);
    expect(rows(f)).toEqual([{ since: 14, revoke: 1, written: null, late: 1 }]);
  });
  it("W-C7c a later row past the cap is not swallowed by an earlier covering row with a smaller slot; positional and slotRaised are kept apart", () => {
    const f = heldThread();
    expect(write(f, 12, 21)).toEqual({ positional: true, slotRaised: true });
    const r = write(f, 16, 30);
    expect(r).toEqual({ positional: false, slotRaised: true }); // no flow work: positional stays false
    expect(rows(f)).toEqual([{ since: 12, revoke: 1, written: 21, late: 0 }, { since: 16, revoke: 1, written: 30, late: 0 }]);
    expect(write(f, 18, 25)).toEqual({ positional: false, slotRaised: false }); // the 16 row's slot reaches it: swallowed
  });
  it("W-C7d a late-attach row is never swallowed by an ordinary covering row at or before the cap", () => {
    const f = heldThread();
    write(f, 4, 11);
    expect(write(f, 6, 30, true)).toEqual({ positional: false, slotRaised: true });
    expect(rows(f)).toEqual([{ since: 4, revoke: 1, written: 11, late: 0 }, { since: 6, revoke: 1, written: 30, late: 1 }]);
    expect(write(f, 8, 12)).toEqual({ positional: false, slotRaised: false }); // an ordinary row before the cap: today's cover
  });
  it("one slot per write scope: every row one transaction writes carries the same slot", () => {
    const f = heldThread();
    f.db.exec("BEGIN IMMEDIATE");
    withWriteSlot(f.db, () => { markPendingRow(f.db, 1, "T", 14, undefined); markPendingRow(f.db, 1, "U", 15, undefined); });
    f.db.exec("COMMIT");
    const slots = [...new Set((f.db.prepare("SELECT * FROM memory_deny_pending").all() as Array<Record<string, unknown>>).map(row => row.written_lsn))];
    expect(slots).toHaveLength(1);
    expect(slots[0]).not.toBeNull();
  });
});

describe("W-C8: v14 schema step, start-up stamp, down step (C-R4)", () => {
  it("W-C8(1) a v13 file opened by the real writable open: v13 -> v14, every row stamped with ONE slot; alive before: checking; first == slot: SHOWN", () => {
    const f = heldThread(realFile()).pending("T", 14, 1).pending("T", 16, 1);
    expect(downgradeMemorySchema(f.db, 13).status).toBe("downgraded");
    expect(Number(f.db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(13);
    expect(f.db.prepare("SELECT name FROM pragma_table_info('memory_deny_pending') WHERE name IN ('written_lsn','late_attach')").all()).toEqual([]);
    const before = next(f);
    migrateMemorySchema(f.db, "active");
    expect(Number(f.db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(MEMORY_SCHEMA_VERSION);
    const slot = before; // the stamp takes the counter's next value
    expect(rows(f)).toEqual([{ since: 14, revoke: 1, written: slot, late: 0 }, { since: 16, revoke: 1, written: slot, late: 0 }]); // W-C8-1-one-slot
    expect(next(f)).toBe(before + 1);
    session(f, "alive", 15, slot + 2);
    session(f, "right-after", slot, slot);
    expect(verdict(f, "alive")).toEqual(C("pending")); // W-C8-1-alive
    expect(verdict(f, "right-after")).toEqual(SHOWN); // W-C8-1-strict
  });
  it("W-C8(2) a v14 file reopened writable: the current-version branch stamps unstamped rows once; a clean reopen takes no slot", () => {
    const f = heldThread(realFile()).pending("T", 14, 1);
    const before = next(f);
    migrateMemorySchema(f.db, "active");
    expect(rows(f)).toEqual([{ since: 14, revoke: 1, written: before, late: 0 }]); // W-C8-2-stamp
    const clean = next(f);
    migrateMemorySchema(f.db, "active");
    expect(next(f)).toBe(clean); // W-C8-2-clean: no slot on a clean open
    expect(f.db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM memory_deny_pending WHERE written_lsn IS NULL LIMIT 1").all().map(row => String(row.detail)).join(" ")).toMatch(/USING (COVERING )?INDEX memory_deny_pending_unstamped/);
  });
  it("W-C8(4) a v15 file asked for v13 takes the warm 15 -> 14 step and then the shared 14 -> 13 step; both validate, the rows stay, and the next open is v15 again", () => {
    // behaviour first (r5, base RED): on a file without the v15 step the first assertion that fails is the peel's own result, never a setup line
    const f = heldThread(realFile()).pending("T", 14, 1);
    let result: unknown;
    expect(() => { result = downgradeMemorySchema(f.db, 13); }).not.toThrow(); // W-C8-4-peel-runs
    expect(result).toMatchObject({ status: "downgraded", from: 15 }); // W-C8-4-peel
    expect(Number(f.db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(13);
    expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_pending_written','memory_revoke_late_walk','memory_deny_point','memory_deny_object')").all()).toEqual([]);
    expect(Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='T' AND since_lsn=14").get()!.n)).toBe(1);
    migrateMemorySchema(f.db, "active");
    expect(rows(f).map(row => row.since)).toContain(14); // W-C8-4-up-rows: the 13 -> 15 copy keeps the row
    expect(rows(f).find(row => row.since === 14)?.written ?? null).not.toBeNull(); // W-C8-4-restamp: the upgrade stamps it
    expect(Number(f.db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(15);
  });
  it("W-C8(3) downgrade drops both columns and the v14 indexes, the v13 validator accepts the file, and the next v14 open stamps every row afresh", () => {
    const f = heldThread(realFile());
    lateAttach(f, 14);
    expect(rows(f)[0]!.written).not.toBeNull();
    expect(() => downgradeMemorySchema(f.db, 14)).not.toThrow(); // W-C8-3-down: the v13 validator (run by the real down step) accepts the file
    expect(f.db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_pending_written','memory_deny_pending_unstamped','memory_revoke_jobs_live_started','memory_deny_pending_late')").all()).toEqual([]);
    expect(Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='T' AND since_lsn=14").get()!.n)).toBe(1); // the row stays
    const before = next(f);
    migrateMemorySchema(f.db, "active");
    expect(rows(f).find(row => row.since === 14)!.written).toBe(before); // a fresh slot, never the old one
  });
});
