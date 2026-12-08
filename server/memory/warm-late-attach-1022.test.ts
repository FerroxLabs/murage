// WARM-W1-1022 r3.5 section (c), memory slice round 2: the C-R7 late-attach row written by Writer 3 and read as `late-attach` by both
// retained readers and the fence rank (CONTRACT-REQ n4:3338), C-R3 SLOT IDEMPOTENCE, the full v14 shape of SCHEMA FINAL (design :1646) and
// the DOWNGRADE_WORK_PENDING refusal (preflight and belt). Entry points: lineage-write.ts extendLineage (the in-place write of Writer 3),
// sessionLookup / refsLookup (the retained readers and the send fence aggregate), markPending (the one pending writer), migrateMemorySchema /
// downgradeMemorySchema and downgradeInstallationMemorySchema (the real upgrade and downgrade). Rows are read with SELECT * so the same file
// reaches its verdict assertions on a pre-v14 base.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as denyRead from "./deny-read.ts";
import { refsLookup, sessionLookup } from "./deny-read.ts";
const LATE_PROBE_SQL = (denyRead as Record<string, unknown>).LATE_PROBE_SQL as string ?? "SELECT 1 AS x FROM memory_deny_pending WHERE thread_id=? LIMIT 1";
import { addTurnParents, closeTurnLineage, extendLineage, openTurnLineage, writeSessionLineage } from "./lineage-write.ts";
import { worstVerdict, type LineageRef, type LineageVerdict } from "./lineage-types.ts";
import { enqueueNode, markPending, markerSlice } from "./revoke-marker.ts";
import { drainRevokeMarker } from "./memory-revocation.ts";
import * as schema from "./schema.ts";
import { MESSAGES_SQL, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { backupFixture } from "../testing/backup-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { downgradeInstallationMemorySchema } from "../installation-memory-downgrade.ts";

const SHOWN = { state: "shown" };
const C = (reason: string) => ({ state: "checking", reason });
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
/** Thread T: lines 1..20 (owner/generated pairs), revoke 1 committed at cap 10 and active; notes n1 and n2 denied under it. */
function heldThread(): WritetimeFixture {
  const f = new WritetimeFixture(); fixtures.push(f);
  f.cert(true).job(1, 10).denyMemory("note", "n1", 1, 1).denyMemory("note", "n2", 1, 1);
  for (let lsn = 1; lsn <= 20; lsn += 2) f.owner("T", `o${lsn}`, lsn).reply("T", `g${lsn + 1}`, lsn + 1, { turnLsn: lsn });
  return f;
}
const note = (id: string): LineageRef => ({ kind: "memory", ref: { kind: "note", id, version: 1 } }) as LineageRef;
/** WRITER 3 through the real writer: refs attached in place to the EXISTING generated line g<L> (no quotedNow). Returns the slot it could take. */
function writer3(f: WritetimeFixture, line: number, ref: LineageRef = note("n1")): number {
  f.db.exec("BEGIN IMMEDIATE");
  try { extendLineage(f.db, { threadId: "T", messageId: `g${line}`, author: "generated" }, { refs: [ref] }); f.db.exec("COMMIT"); }
  catch (error) { f.db.exec("ROLLBACK"); throw error; }
  return next(f) - 1; // the last lsn the write could have taken (C-R1: its one slot)
}

describe("WL1 C-R7 (a)+(b')(1): Writer 3 at or before the cap writes a late-attach row; a session born in (cap, W) reads late-attach", () => {
  it("WL1 session reader: born in (cap, W) -> checking late-attach; born at W -> SHOWN; the row is late_attach=1, written = origin = W", () => {
    const f = heldThread();
    const W = writer3(f, 8); // L = 8 <= cap 10
    session(f, "inside", 12, W + 2); // first 12 > cap: fenced by position against the commit, but it may hold L's words
    session(f, "born-at-W", W, W + 2);
    expect(verdict(f, "inside")).toEqual(C("late-attach")); // WL1-inside (base: SHOWN, the hold capped at the job's cap)
    expect(verdict(f, "born-at-W")).toEqual(SHOWN); // WL1-strict
    expect(rows(f, 8)).toEqual([{ since: 8, revoke: 1, written: W, late: 1, origin: W, hold: 0 }]); // WL1-row
  });
  it("WL1b retained-prefix span and send-fence aggregate (refsLookup): late-attach outranks an ordinary pending ref", () => {
    const f = heldThread();
    const W = writer3(f, 8);
    f.pending("T", 14, 1); // an ordinary pending row past the cap (an older build's, unstamped): its window holds the prefix too
    const prefix: LineageRef = { kind: "prefix", threadId: "T", headLsn: W + 2, held: W + 2, heldFrom: 12 } as LineageRef;
    expect(refsLookup(f.db, [prefix], OWNER)).toEqual(C("late-attach")); // WL1b-prefix (base: checking pending)
    expect(worstVerdict(C("late-attach") as LineageVerdict, C("pending") as LineageVerdict)).toEqual(C("late-attach")); // WL1b-rank-a
    expect(worstVerdict(C("pending") as LineageVerdict, C("late-attach") as LineageVerdict)).toEqual(C("late-attach")); // WL1b-rank-b
    expect(worstVerdict(C("late-attach") as LineageVerdict, { state: "withheld", reason: "deny-line" })).toEqual({ state: "withheld", reason: "deny-line" });
  });
  it("WL8 C-R7 (b')(2) over-limit key: one late row among > 256 reads late-attach; without it, pending", () => {
    const f = heldThread();
    for (let since = 100; since < 400; since++) f.pending("T", since, 1);
    session(f, "s", 12, 30);
    expect(verdict(f, "s")).toEqual(C("pending")); // WL8-ordinary
    writer3(f, 8);
    expect(verdict(f, "s")).toEqual(C("late-attach")); // WL8-late (base: pending)
  });
});

describe("WL9 the late flag only where it changes protection (self-review High: a streamed reply patch past the cap never turns late)", () => {
  it("WL9 Writer 3 on a line past the cap writes an ordinary row: a session alive across it reads pending, never late-attach", () => {
    const f = heldThread();
    const W = writer3(f, 14); // L = 14 > cap 10: the row's bound is already its written slot
    session(f, "alive", 12, W + 2);
    expect(verdict(f, "alive")).toEqual(C("pending")); // WL9-pending
    expect(rows(f, 14).map(row => row.late)).toEqual([0]); // WL9-row
  });
});

describe("WL3 C-R3 SLOT IDEMPOTENCE: a duplicate write of an unchanged child takes no new slot; a genuinely new dependency does", () => {
  it("WL3 the same refs re-written in place: written_lsn unchanged, a session born after the first write stays SHOWN; a new ref moves it", () => {
    const f = heldThread();
    const W1 = writer3(f, 14); // L = 14 > cap: E = written
    session(f, "after-first", W1 + 1, W1 + 50);
    expect(verdict(f, "after-first")).toEqual(SHOWN); // fenced by position after the first write
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1"); // other writes happen meanwhile
    writer3(f, 14); // the same child, the same ref: the edge row is already present
    expect(verdict(f, "after-first")).toEqual(SHOWN); // WL3-dup (round 1 dd32a6e328: checking, the slot moved)
    expect(rows(f, 14).map(row => row.written)).toEqual([W1]); // WL3-dup-slot
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1"); // other writes happen meanwhile
    const W3 = writer3(f, 14, note("n2")); // a genuinely new dependency under the same revoke
    expect(verdict(f, "after-first")).not.toEqual(SHOWN); // WL3-new: the session alive across it resets
    expect(rows(f, 14).map(row => row.written)).toEqual([W3]); // WL3-new-slot
  });
});

describe("WL10 C-R3 SLOT IDEMPOTENCE for refs with no walkable edge (OPUS n4:4501 H5): receipt, record, source and session refs do not advance the slot on a replay", () => {
  const edgeless: Array<{ name: string; ref: LineageRef; other: LineageRef; prepare: (f: WritetimeFixture) => void }> = [
    { name: "source", ref: { kind: "memory", ref: { kind: "source", id: "s1", version: 0 } } as LineageRef, other: { kind: "memory", ref: { kind: "source", id: "s2", version: 0 } } as LineageRef, prepare: f => { f.denyMemory("source", "s1", 0, 1).denyMemory("source", "s2", 0, 1); } },
    { name: "record", ref: { kind: "memory", ref: { kind: "record", id: "r1", version: 1 } } as LineageRef, other: { kind: "memory", ref: { kind: "record", id: "r2", version: 1 } } as LineageRef, prepare: f => { f.denyMemory("record", "r1", 1, 1).denyMemory("record", "r2", 1, 1); } },
    { name: "receipt", ref: { kind: "receipt", bundleId: "b1", lsn: 5, scopeIds: ["room"] } as LineageRef, other: { kind: "receipt", bundleId: "b2", lsn: 5, scopeIds: ["room"] } as LineageRef, prepare: f => { f.db.prepare("INSERT INTO memory_deny_pending_scope(scope_id,since_lsn,revoke_id) VALUES('room',1,1)").run(); } },
  ];
  for (const row of edgeless) it(`WL10-${row.name}: the same ${row.name} ref re-written in place keeps the slot; a different ref moves it`, () => {
    const f = heldThread(); row.prepare(f);
    const W1 = writer3(f, 14, row.ref);
    session(f, "after-first", W1 + 1, W1 + 50);
    expect(verdict(f, "after-first")).toEqual(SHOWN); // setup: fenced by position after the first write
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1");
    writer3(f, 14, row.ref);
    expect(rows(f, 14).map(r => r.written)).toEqual([W1]); // WL10-dup-slot (base: the slot moved on every replay)
    expect(verdict(f, "after-first")).toEqual(SHOWN); // WL10-dup
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1");
    const W3 = writer3(f, 14, row.other); // a genuinely new ref of the SAME kind under the same revoke
    expect(rows(f, 14).map(r => r.written)).toEqual([W3]); // WL10-new-slot
  });
  it("WL10-session: a session child re-written with the same denied source parent takes no second hold row; a new parent does", () => {
    const f = heldThread(); f.denyMemory("source", "s1", 0, 1);
    const turn = openTurnLineage(f.db, { threadId: "T", turnId: "t1" });
    addTurnParents(turn, [{ kind: "memory", ref: { kind: "source", id: "s1", version: 0 } } as LineageRef]);
    const key = { threadId: "T", driverInstance: "claude", nativeSession: "sess" };
    const held = () => f.db.prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='T' AND revoke_id=1 AND since_lsn>10").get()!.n;
    writeSessionLineage(f.db, key, turn);
    const first = Number(held());
    const slots = () => (f.db.prepare("SELECT * FROM memory_deny_pending WHERE thread_id='T' AND revoke_id=1 AND since_lsn>10 ORDER BY since_lsn").all() as Array<Record<string, unknown>>).map(row => [Number(row.since_lsn), row.written_lsn ?? undefined]);
    expect(first).toBe(1); // WL10-session-first (the first write took its hold row: a NOOP of the carry is not a pass)
    const firstSlots = slots();
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1");
    writeSessionLineage(f.db, key, turn);
    expect(Number(held())).toBe(first); // WL10-session-dup (base: a new hold row at the new slot)
    expect(slots()).toEqual(firstSlots); // WL10-session-slot (the same row, the same slot: a replay is a reapplication)
    closeTurnLineage(turn);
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

describe("WL11 C-R7 (a') late range row at the attach, and the walk's session stage reaches W (OPUS n4:4501 H3, ASTRA B2)", () => {
  const rangeRows = (f: WritetimeFixture) => (f.db.prepare("SELECT * FROM memory_deny_range WHERE thread_id='T' ORDER BY from_lsn").all() as Array<Record<string, unknown>>).map(row => ({ from: Number(row.from_lsn), until: Number(row.until_turn_lsn), revoke: Number(row.revoke_id) }));
  const denied = (f: WritetimeFixture, native: string) => Number((f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='T' AND native_session=?").get(native) as { n: number }).n);
  it("WL11 the attach writes the range row (T, L, R) with until = W in the same transaction; after the marker ends the session born in (cap, W) is denied and a session born at W is not", () => {
    const f = heldThread();
    const W = writer3(f, 8); // L = 8 <= cap 10 under the live job
    expect(rangeRows(f).filter(r => r.from === 8)).toEqual([{ from: 8, until: W, revoke: 1 }]); // WL11-row (base: no row until the walk)
    session(f, "inside", 12, W + 2);
    session(f, "born-at-W", W, W + 2);
    expect(drainRevokeMarker(f.db).pending).toBe(false);
    expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id='T'").get()!.n).toBe(0); // tidy removed the hold: only durable rows protect now
    expect(denied(f, "inside")).toBe(1); // WL11-walk (base: the walk's session cap is the job's cap 10, so S reads SHOWN for good)
    expect(denied(f, "born-at-W")).toBe(0); // WL11-strict
    expect(verdict(f, "inside")).toEqual({ state: "withheld", reason: "deny-session" }); // WL11-read
    expect(verdict(f, "born-at-W")).toEqual(SHOWN);
  });
  it("WL11b a row already at (T, L, R) is raised to max(until, W), keeping its reason", () => {
    const f = heldThread(); f.denyRange("T", 8, 11, 1);
    const W = writer3(f, 8);
    expect(rangeRows(f).filter(r => r.from === 8)).toEqual([{ from: 8, until: W, revoke: 1 }]); // WL11b-raise (base: until stays 11)
    expect((f.db.prepare("SELECT reason FROM memory_deny_range WHERE thread_id='T' AND from_lsn=8").get() as { reason: string }).reason).toBe("test");
  });
  it("WL11c a replay of the unchanged attach (C-R3) neither moves the slot nor the row", () => {
    const f = heldThread();
    const W = writer3(f, 8);
    f.db.exec("UPDATE memory_lsn SET next=next+5 WHERE id=1");
    writer3(f, 8);
    expect(rangeRows(f).filter(r => r.from === 8)).toEqual([{ from: 8, until: W, revoke: 1 }]); // WL11c-dup
  });
  it("WL12 the fold: a late range row written under a member (until = W) is read by the bulk that walks the member's node, so the session born in (cap, W) is denied by the bulk", () => {
    const f = heldThread();
    const W = writer3(f, 8); // the attach under member 1 writes (T, 8, until W) under revoke 1
    session(f, "inside", 12, W + 2);
    // the fold: member 1 is folded into bulk 2 (cohort cap = the member's cap 10, below W); the member's frontier moved to the bulk
    f.job(2, 10);
    f.db.exec("BEGIN IMMEDIATE");
    f.db.prepare("INSERT INTO memory_revoke_fold(old_id,bulk_id) VALUES(1,2)").run();
    f.db.prepare("DELETE FROM memory_revoke_frontier WHERE revoke_id=1").run();
    f.db.prepare("UPDATE memory_revoke_jobs SET state='done',phase='done' WHERE revoke_id=1").run();
    f.db.prepare("UPDATE memory_revoke_jobs SET phase='mark' WHERE revoke_id=2").run();
    enqueueNode(f.db, 2, { kind: "line", threadId: "T", lsn: 8 });
    f.db.exec("COMMIT");
    expect(drainRevokeMarker(f.db).pending).toBe(false);
    expect(denied(f, "inside")).toBe(1); // WL12-fold (base: the bulk walks with its cohort cap 10 and never marks the session)
    expect(rangeRows(f).filter(r => r.from === 8 && r.revoke === 2).map(r => r.until)).toEqual([W]); // WL12-fold-row
  });
  it("WL13 earlier walk (ASTRA acct9 f0d6f8a604): the job walked T from line 4 under its cap, then the attach at line 8 wrote W; the session born in (cap, W) is denied and one born at W is not", () => {
    const f = heldThread();
    f.db.exec("BEGIN IMMEDIATE"); enqueueNode(f.db, 1, { kind: "line", threadId: "T", lsn: 4 }); f.db.exec("COMMIT"); // the earlier node, popped first
    const W = writer3(f, 8);
    session(f, "inside", 12, W + 2);
    session(f, "born-at-W", W, W + 2);
    expect(drainRevokeMarker(f.db).pending).toBe(false);
    expect(denied(f, "inside")).toBe(1); // WL13-walk (base: held 4 <= 8 returns before the late floor, so the session cap stays 10)
    expect(denied(f, "born-at-W")).toBe(0); // WL13-strict
  });
  it("WL13c late walk through the fold: the bulk walked T from line 4, then reaches line 8 whose late row W lives under a folded member; the bulk's own row (T, 8) is written with until W and the session born in (cap, W) is denied", () => {
    const f = heldThread();
    const W = writer3(f, 8); // the attach under member 1 writes (T, 8, until W) under revoke 1
    session(f, "inside", 12, W + 2);
    session(f, "born-at-W", W, W + 2);
    f.job(2, 10);
    f.db.exec("BEGIN IMMEDIATE");
    f.db.prepare("INSERT INTO memory_revoke_fold(old_id,bulk_id) VALUES(1,2)").run();
    f.db.prepare("DELETE FROM memory_revoke_frontier WHERE revoke_id=1").run();
    f.db.prepare("UPDATE memory_revoke_jobs SET state='done',phase='done' WHERE revoke_id=1").run();
    f.db.prepare("UPDATE memory_revoke_jobs SET phase='mark' WHERE revoke_id=2").run();
    enqueueNode(f.db, 2, { kind: "line", threadId: "T", lsn: 4 }); // the earlier node, popped first: the bulk walks T from 4 under its cap 10
    enqueueNode(f.db, 2, { kind: "line", threadId: "T", lsn: 8 });
    f.db.exec("COMMIT");
    expect(drainRevokeMarker(f.db).pending).toBe(false);
    // WL13c-row: the bulk has no row of its own at (T, 8) before the walk, so only the late walk's memberFloor raises its until to W
    expect(rangeRows(f).filter(r => r.from === 8 && r.revoke === 2).map(r => r.until)).toEqual([W]);
    expect(denied(f, "inside")).toBe(1); // WL13c-walk
    expect(denied(f, "born-at-W")).toBe(0); // WL13c-strict
  });
  it("WL13b the late walk follows a carry holding line 14 (turn 13, begun in (cap, W)) from the earlier line: its session child is denied, which a walk bounded by the earlier row never reaches", () => {
    const f = heldThread();
    f.db.exec("BEGIN IMMEDIATE"); enqueueNode(f.db, 1, { kind: "line", threadId: "T", lsn: 4 }); f.db.exec("COMMIT");
    const W = writer3(f, 8);
    expect(W).toBeGreaterThan(13);
    const no = Number((f.db.prepare("SELECT no AS n FROM memory_thread_no WHERE thread_id='T'").get() as { n: number }).n);
    f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,14,14,2,?,?)").run(no, "claude\u0000carried", no); // a session built on line 14
    expect(drainRevokeMarker(f.db).pending).toBe(false);
    expect(denied(f, "carried")).toBe(1); // WL13b-carry (the late walk is unbounded below the earlier walk; with hi = the earlier line it follows no carry)
  });
  it("WL14 no re-walk loop: a carry from line 12 back to line (T, 8), whose late row is W, is walked under W once and the drain ends with the earlier node's session still denied", () => {
    const f = heldThread();
    f.db.exec("BEGIN IMMEDIATE"); enqueueNode(f.db, 1, { kind: "line", threadId: "T", lsn: 4 }); f.db.exec("COMMIT");
    const W = writer3(f, 8);
    session(f, "inside", 12, W + 2);
    const no = Number((f.db.prepare("SELECT no AS n FROM memory_thread_no WHERE thread_id='T'").get() as { n: number }).n);
    f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,12,12,0,'8',?)").run(no, no); // line 12 (turn 11) rests on line 8: the walk enters (T, 8) again
    // the production marker slice with a finite row budget (the drain's own entry, memory-revocation.ts drainRevokeMarker, runs slices of unbounded
    // budget, where a re-walking node never leaves one slice): a node walked on every pop keeps the slice moving past the 300-slice bound
    let moved = true, slices = 0;
    while (moved && slices < 300) { slices++; f.db.exec("BEGIN IMMEDIATE"); moved = markerSlice(f.db, 40) === true; f.db.exec("COMMIT"); }
    expect(moved).toBe(false); // WL14-ends
    expect(denied(f, "inside")).toBe(1); // WL14-walk
  });
});
