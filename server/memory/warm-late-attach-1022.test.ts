// WARM-W1-1022 r3.5 section (c), memory slice round 2, on SIMPLE (q1026-l5revokewalk, MAIN-RULING :18060 (3); owners: these rows = q1026-l5revokewalk,
// rulings = MAIN). WS1 is the reader outcome of a Writer 3 attach (lineage-write.ts extendLineage, the in-place write) of an object the owner
// forgot through commitRevoke, read by denyLookup / sessionLookup / refsLookup / memoryLookup. The late-attach hold, the late range row and its
// walk (C-R7, the C-R3 slot rows) are gone with the walk. WL4-WL7 keep the v14 SCHEMA FINAL shape and the DOWNGRADE_WORK_PENDING refusal
// (preflight and belt) for files an older build left: migrateMemorySchema / downgradeMemorySchema and downgradeInstallationMemorySchema.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as denyRead from "./deny-read.ts";
import { denyLookup, memoryLookup, refsLookup, sessionLookup } from "./deny-read.ts";
const LATE_PROBE_SQL = (denyRead as Record<string, unknown>).LATE_PROBE_SQL as string ?? "SELECT 1 AS x FROM memory_deny_pending WHERE thread_id=? LIMIT 1";
import { addTurnParents, closeTurnLineage, extendLineage, openTurnLineage, writeSessionLineage } from "./lineage-write.ts";
import { memoryRefKey, type LineageReader, type LineageRef, type LineageVerdict, type MemoryRef } from "./lineage-types.ts";
import { markPending } from "./revoke-marker.ts";
import { commitRevoke } from "./revoke-commit.ts";
import * as schema from "./schema.ts";
import { CONTENT, MEMBER, MESSAGES_SQL, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { backupFixture } from "../testing/backup-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { downgradeInstallationMemorySchema } from "../installation-memory-downgrade.ts";

const SHOWN = { state: "shown" };
const fixtures: WritetimeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
const next = (f: WritetimeFixture) => Number(f.db.prepare("SELECT next FROM memory_lsn WHERE id=1").get()!.next);
const session = (f: WritetimeFixture, native: string, first: number, last: number) =>
  f.db.prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn,door_epoch) VALUES('T','claude',?,?,?,(SELECT value FROM memory_lineage_lsn_meta WHERE key='reader_door_epoch'))").run(native, first, last);
const verdict = (f: WritetimeFixture, native: string): LineageVerdict => sessionLookup(f.db, { threadId: "T", driverInstance: "claude", nativeSession: native }, OWNER);
/** Every column the base has; a v14 column a base lacks reads undefined (the assertion, not the query, then fails). */
const rows = (f: WritetimeFixture, since?: number) => (f.db.prepare("SELECT * FROM memory_deny_pending WHERE thread_id='T' ORDER BY since_lsn").all() as Array<Record<string, unknown>>)
  .filter(row => since === undefined || Number(row.since_lsn) === since)
  .map(row => ({ since: Number(row.since_lsn), revoke: Number(row.revoke_id), written: row.written_lsn ?? undefined, late: row.late_attach ?? undefined, origin: row.origin_lsn ?? undefined, hold: row.late_hold ?? undefined }));
/** Thread T: lines 1..20 (owner/generated pairs), no revoke yet; the next slot is 21. */
function thread(): WritetimeFixture {
  const f = new WritetimeFixture(); fixtures.push(f);
  f.cert(true);
  for (let lsn = 1; lsn <= 20; lsn += 2) f.owner("T", `o${lsn}`, lsn).reply("T", `g${lsn + 1}`, lsn + 1, { turnLsn: lsn });
  f.db.prepare("UPDATE memory_lsn SET next=21 WHERE id=1").run();
  return f;
}
/** WRITER 3 through the real writer: refs attached in place to the EXISTING generated line g<L> (no quotedNow). Returns the last slot taken. */
function writer3(f: WritetimeFixture, line: number, ref: LineageRef): number {
  f.db.exec("BEGIN IMMEDIATE");
  try { extendLineage(f.db, { threadId: "T", messageId: `g${line}`, author: "generated" }, { refs: [ref] }); f.db.exec("COMMIT"); }
  catch (error) { f.db.exec("ROLLBACK"); throw error; }
  return next(f) - 1;
}
/** The owner forgets a memory object through the production forget entry (commitRevoke, memory root). Returns the revoke id. */
function forget(f: WritetimeFixture, ref: MemoryRef): number {
  f.db.exec("BEGIN IMMEDIATE");
  try { const id = commitRevoke(f.db, { kind: "memory", ref, cause: "forget" }); f.db.exec("COMMIT"); return id; }
  catch (error) { f.db.exec("ROLLBACK"); throw error; }
}
/** Every revoke row a writer could leave behind (P3: after the forget returns, revoke code writes nothing). */
const DENY_TABLES = ["memory_deny_pending", "memory_deny_pending_scope", "memory_deny_range", "memory_deny_point", "memory_deny_session", "memory_deny_object", "memory_revoke_jobs", "memory_revoke_frontier"];
const denyRows = (f: WritetimeFixture) => JSON.stringify(DENY_TABLES.map(t => f.db.prepare(`SELECT * FROM ${t} ORDER BY 1,2,3`).all()));
/** The lineage Writer 3 writes onto g<L> (its own row and the carry table): changes when the attach lands, so a dropped write is not a pass. */
const lineageOf = (f: WritetimeFixture, line: number) => JSON.stringify([f.db.prepare("SELECT mem_lsn,footprint FROM memory_line_lineage WHERE message_id=?").get(`g${line}`), f.db.prepare("SELECT count(*) AS n FROM memory_lineage_carry").get()]);
const reply = (f: WritetimeFixture, line: number, reader: LineageReader) => denyLookup(f.db, { threadId: "T", lines: [{ messageId: `g${line}`, author: "generated" }] }, reader).get(`g${line}`);
// owner and content readers: an audience reader of a reply with no footprint reads checking footprint-wide before and after any forget (scope, not revoke)
const READERS: ReadonlyArray<[string, LineageReader]> = [["owner", OWNER], ["content", CONTENT]];

// SIMPLE (MAIN-RULING :18060 (3), DESIGN-REVOKE-SIMPLE-1026 P1-P3 and NOT PROMISED :30-32, Sean YES :13699): the walk is deleted, so a Writer 3
// attach of a forgotten object writes no late-attach hold, no late range row and no raise (revoke-commit.ts inheritMarksIn writes no mark, job or
// pending row; it only moves the generation). The forgotten object itself stays withheld (P1); the reply that READ it and every session of the
// chat read shown (S1), and nothing reads checking (P2). On the walk lineage (base) the attach wrote the late-attach row and the late range row,
// so the reply and the session born in (cap, W) read checking or withheld. Retired with this rewrite (walk-internal, no reader outcome on SIMPLE):
// WL8 (the 256-row late window of an older build's pending rows), WL12 / WL13 / WL13c / WL13b / WL14 (the fold, the earlier walk, the late walk
// through a carry and the re-walk bound of revoke-marker.ts markerSlice: SIMPLE runs no walk).
// each object exists and reads shown before the forget (an unknown source or record reads withheld by itself, so a no-op forget would pass)
const KINDS: ReadonlyArray<{ name: string; ref: MemoryRef; make: (f: WritetimeFixture) => void }> = [
  { name: "note", ref: { kind: "note", id: "n1", version: 1 }, make: () => {} },
  { name: "source", ref: { kind: "source", id: "s1", version: 1 }, make: f => { f.source("s1", "s-room"); } },
  { name: "record", ref: { kind: "record", id: "r1", version: 1 }, make: f => { f.record("r1", 1, "s-room"); } },
];
const stateOf = (f: WritetimeFixture, ref: MemoryRef, reader: LineageReader) => memoryLookup(f.db, [ref], reader).get(memoryRefKey(ref))?.state;
describe("WS1 SIMPLE: Writer 3 attaches a forgotten object in place onto an existing reply (replaces WL1 / WL1b / WL9 / WL3 / WL10 / WL11 / WL11c)", () => {
  for (const kind of KINDS) for (const line of [8, 14]) it(`WS1-${kind.name}-g${line}: the ${kind.name} stays withheld; the reply g${line}, the sessions alive across the attach and a retained prefix read shown; the attach and its replay write no revoke row`, () => {
    const f = thread();
    kind.make(f);
    for (const reader of [CONTENT, OWNER]) expect(stateOf(f, kind.ref, reader), `fixture: the ${kind.name} reads shown before the forget`).toBe("shown");
    forget(f, kind.ref);
    const before = lineageOf(f, line), rowsBefore = denyRows(f);
    const W = writer3(f, line, { kind: "memory", ref: kind.ref } as LineageRef);
    expect(lineageOf(f, line), "the attach wrote onto the reply's lineage (not a dropped write)").not.toBe(before); // WS1-landed
    session(f, "inside", 12, W + 2); // alive across the attach: base held it as late-attach (born in (cap, W))
    session(f, "born-at-W", W, W + 2);
    for (const reader of [CONTENT, OWNER, MEMBER]) expect(stateOf(f, kind.ref, reader), `P1: the forgotten ${kind.name}`).toBe("withheld"); // WS1-P1
    for (const [name, reader] of READERS) expect(reply(f, line, reader), `S1: the reply g${line} that read it (${name})`).toEqual(SHOWN); // WS1-reply
    for (const [name, reader] of READERS) for (const native of ["inside", "born-at-W"]) expect(sessionLookup(f.db, { threadId: "T", driverInstance: "claude", nativeSession: native }, reader), `S1/P2: session ${native} (${name})`).toEqual(SHOWN); // WS1-session
    const prefix: LineageRef = { kind: "prefix", threadId: "T", headLsn: W + 2, held: W + 2, heldFrom: 12 } as LineageRef;
    expect(refsLookup(f.db, [prefix], OWNER), "P2: a retained prefix across the attach").toEqual(SHOWN); // WS1-prefix
    expect(denyRows(f), "P3: the attach wrote no revoke row").toBe(rowsBefore); // WS1-rows
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1");
    writer3(f, line, { kind: "memory", ref: kind.ref } as LineageRef); // C-R3: the same attach replayed
    expect(denyRows(f), "P3: the replay wrote no revoke row").toBe(rowsBefore); // WS1-replay
    expect(verdict(f, "inside"), "S1: the replay leaves the session shown").toEqual(SHOWN);
  });
  it("WS1-held-row: a range row the chat already holds under that revoke at the attached line is not raised to W (replaces WL11b); a session born after its until reads shown", () => {
    const f = thread();
    const n1: MemoryRef = { kind: "note", id: "n1", version: 1 };
    const R = forget(f, n1);
    f.denyRange("T", 8, 11, R); // a row of the same revoke at (T, 8) (an older build's, or a line forget of the same action)
    const W = writer3(f, 8, { kind: "memory", ref: n1 } as LineageRef);
    expect(W).toBeGreaterThan(11);
    session(f, "after-until", 12, W + 2);
    expect((f.db.prepare("SELECT until_turn_lsn AS u,reason FROM memory_deny_range WHERE thread_id='T' AND from_lsn=8 AND revoke_id=?").get(R) as Record<string, unknown>)).toEqual({ u: 11, reason: "test" }); // WS1-held-until (base: raised to W)
    expect(verdict(f, "after-until"), "S1: a session born after the row's until reads shown").toEqual(SHOWN); // WS1-held-session
  });
  it("WS1-session: a session written over a turn that read a forgotten source takes no hold row and reads shown, written once or replayed (replaces WL10-session)", () => {
    const f = thread();
    const s1: MemoryRef = { kind: "source", id: "s1", version: 1 };
    f.source("s1", "s-room");
    expect(stateOf(f, s1, OWNER), "fixture: the source reads shown before the forget").toBe("shown");
    forget(f, s1);
    expect(stateOf(f, s1, OWNER), "P1: the forgotten source").toBe("withheld");
    const rowsBefore = denyRows(f);
    const turn = openTurnLineage(f.db, { threadId: "T", turnId: "t1" });
    try {
      addTurnParents(turn, [{ kind: "memory", ref: s1 } as LineageRef]);
      const key = { threadId: "T", driverInstance: "claude", nativeSession: "sess" };
      const lineage = () => JSON.stringify(f.db.prepare("SELECT * FROM memory_session_lineage WHERE native_session='sess'").all());
      const empty = lineage();
      writeSessionLineage(f.db, key, turn);
      expect(lineage(), "the session write landed (not a dropped write)").not.toBe(empty); // WS1-session-landed
      expect(sessionLookup(f.db, key, OWNER), "S1: the session that read the forgotten source").toEqual(SHOWN); // WS1-session-shown
      expect(denyRows(f), "P3: the session write wrote no revoke row").toBe(rowsBefore); // WS1-session-rows (base: a hold row)
      f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1");
      writeSessionLineage(f.db, key, turn);
      expect(denyRows(f), "P3: the replay wrote no revoke row").toBe(rowsBefore);
    } finally { closeTurnLineage(turn); }
  });
});

describe("WL4/WL5/WL6/WL7 v14 SCHEMA FINAL and the late-work refusal (C-R4, F2, F4, [R3.3-A4])", () => {
  const cols = (f: WritetimeFixture, table: string) => (f.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => String(row.name));
  const has = (f: WritetimeFixture, name: string) => f.db.prepare("SELECT 1 AS x FROM sqlite_schema WHERE name=?").get(name) !== undefined;
  const V14 = { memory_deny_pending: ["written_lsn", "late_attach", "origin_lsn", "late_hold"] };
  const OBJECTS = ["memory_deny_pending_unstamped", "memory_deny_pending_late"];
  // r5 H2 (redesign that removes): the v15 objects with no production writer are not made by any path
  const REMOVED_COLUMNS = { memory_deny_pending_scope: ["late_hold"], memory_thread_no: ["last_owner_turn_at"] };
  // M3 (io-budget-revoke-pace): the written/live_started indexes cost one WAL frame per marker slice each and no query names them
  const REMOVED_OBJECTS = ["memory_revoke_late_walk", "memory_thread_no_owner_turn", "memory_deny_pending_written", "memory_revoke_jobs_live_started"];
  function realFile(): WritetimeFixture {
    const db = new DatabaseSync(":memory:");
    db.exec(MESSAGES_SQL);
    schema.migrateMemorySchema(db, "active");
    const f = new WritetimeFixture(db); fixtures.push(f);
    db.exec("DELETE FROM memory_scopes"); // the fixture's test scopes are not rows the validator accepts
    return f;
  }
  it("WL4 every SCHEMA FINAL object exists on a v14 file; the down step drops every one, v13 validates, and the next open makes them again", () => {
    const f = realFile();
    for (const [table, names] of Object.entries(V14)) expect(cols(f, table), table).toEqual(expect.arrayContaining(names)); // WL4-up-columns
    for (const name of OBJECTS) expect(has(f, name), name).toBe(true); // WL4-up-objects
    expect(schema.downgradeMemorySchema(f.db, 14).status).toBe("downgraded");
    for (const [table, names] of Object.entries(V14)) for (const name of names) expect(cols(f, table), `${table}.${name}`).not.toContain(name); // WL4-down-columns
    for (const name of OBJECTS) expect(has(f, name), name).toBe(false); // WL4-down-objects
    expect(() => schema.validateMemorySchema(f.db)).not.toThrow();
    schema.migrateMemorySchema(f.db, "active");
    for (const name of OBJECTS) expect(has(f, name), name).toBe(true); // WL4-again
    expect(f.db.prepare(`EXPLAIN QUERY PLAN ${LATE_PROBE_SQL}`).all("T").map(row => String(row.detail)).join(" "))
      .toMatch(/SEARCH memory_deny_pending USING (COVERING )?INDEX memory_deny_pending_late/); // WL4-late-index: the (b')(2) probe is one seek on the partial late index
  });
  it("WL4-H2 no path makes a v15 object without a production writer: a new file and a 14 -> 15 upgrade carry none of them", () => {
    const f = realFile();
    for (const [table, names] of Object.entries(REMOVED_COLUMNS)) for (const name of names) expect(cols(f, table), `new ${table}.${name}`).not.toContain(name); // WL4-H2-new-columns
    for (const name of REMOVED_OBJECTS) expect(has(f, name), `new ${name}`).toBe(false); // WL4-H2-new-objects
    expect(schema.downgradeMemorySchema(f.db, 14).status).toBe("downgraded");
    let upgradeError: unknown; // the validator inside the step refuses a file that grew a column the schema does not list: read it as the guard, not as a setup error
    try { schema.migrateMemorySchema(f.db, "active"); } catch (error) { upgradeError = error; }
    expect(upgradeError, "the 14 -> 15 step leaves a valid file with none of the removed objects").toBeUndefined(); // WL4-H2-up-valid
    for (const [table, names] of Object.entries(REMOVED_COLUMNS)) for (const name of names) expect(cols(f, table), `up ${table}.${name}`).not.toContain(name); // WL4-H2-up-columns
    for (const name of REMOVED_OBJECTS) expect(has(f, name), `up ${name}`).toBe(false); // WL4-H2-up-objects
    expect(() => schema.validateMemorySchema(f.db)).not.toThrow();
  });
  it("WL5 downgradeMemorySchema refuses DOWNGRADE_WORK_PENDING before any change while a late-attach row exists, and runs once it is gone", () => {
    const f = realFile();
    f.cert(true).job(1, 10);
    f.db.exec("BEGIN IMMEDIATE");
    markPending(f.db, 1, "T", 8, { slot: next(f), late: true, origin: next(f) } as never);
    f.db.exec("COMMIT");
    let thrown: unknown;
    try { schema.downgradeMemorySchema(f.db, 14); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ code: "DOWNGRADE_WORK_PENDING" }); // WL5-refuse (base: downgraded)
    expect(Number(f.db.prepare("SELECT schema_version AS v FROM memory_meta").get()!.v)).toBe(schema.MEMORY_SCHEMA_VERSION); // nothing changed
    f.db.exec("DELETE FROM memory_deny_pending WHERE late_attach=1"); // the late work drained and tidied
    expect(schema.downgradeMemorySchema(f.db, 14).status).toBe("downgraded"); // WL5-after
  });
  it("WL6 the real installation downgrade refuses on the read-only preflight, before messages.db changes", async () => {
    const f = backupFixture();
    try {
      f.db.exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
      f.db.prepare("INSERT OR REPLACE INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(1,'line','{}',10,10,'flow','','active')").run();
      f.db.exec("BEGIN IMMEDIATE");
      markPending(f.db, 1, "thread", 8, { slot: 50, late: true, origin: 50 } as never);
      f.db.exec("COMMIT");
      f.db.close();
      const before = readFileSync(join(f.data, "messages.db"));
      await expect(downgradeInstallationMemorySchema(f.data, 13)).rejects.toThrowError(expect.objectContaining({ code: "DOWNGRADE_WORK_PENDING" })); // WL6-refuse
      expect(readFileSync(join(f.data, "messages.db"))).toEqual(before); // WL6-unchanged
    } finally { try { f.db.close(); } catch { /* closed */ } removeTempDirSync(f.parent); }
  });
  it("WL7 F2 merge: a closure write at an origin's key keeps late_attach and origin_lsn; a second origin keeps the max of non-NULL", () => {
    const f = realFile();
    f.cert(true).job(1, 10);
    const write = (carry: Record<string, unknown>) => { f.db.exec("BEGIN IMMEDIATE"); try { markPending(f.db, 1, "T", 8, carry as never); } finally { f.db.exec("COMMIT"); } };
    write({ slot: 40, late: true, origin: 40 });
    write({ slot: 45, hold: true }); // a closure write lands on the origin key
    expect(rows(f, 8)).toEqual([{ since: 8, revoke: 1, written: 45, late: 1, origin: 40, hold: 1 }]); // WL7-closure
    write({ slot: 42, late: true, origin: 42 }); // a second attach with a smaller slot
    expect(rows(f, 8)).toEqual([{ since: 8, revoke: 1, written: 45, late: 1, origin: 42, hold: 1 }]); // WL7-origin-max
  });
});
