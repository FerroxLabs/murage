// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DELCHATMIDUPDATE (MAIN r362, r382, r391, r396): 1.0.25 saved a chat deletion or a Forget and ended before its walk did; the next start is this
// build's, whose settle ends that walk and writes the replies' marks itself (revoke-commit.ts settleIn, step 3). The job rows are written as 1.0.25 leaves
// them; the real 1.0.25 program makes them in server/delchat-midupdate-1026-api.test.ts. Fixture data only.
import { afterEach, expect, it, vi } from "vitest";
import { deletedChatRepliesKeptFrom, deletedChatReplyAuthorSql } from "./deleted-chat-reply.ts";
import { FIRST_LSN } from "./lineage-types.ts";
import { denyLookup } from "./deny-read.ts";
import { setSettleFaultForTest, settleOlderBuildRevokes } from "./revoke-commit.ts";
import { writeLine, writeRange } from "./revoke-marker.ts";
import { LINEAGE_TURN } from "./schema.ts";
import { testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { setSettleFaultForTest(null); vi.restoreAllMocks(); for (const f of fixtures.splice(0)) f.close(); });
const fixture = () => { const f = new WritetimeFixture(); fixtures.push(f); f.cert(true); return f; };
const source = (f: WritetimeFixture, id: string, thread: string) => f.source(id, "s-bot", { thread, message: id });
/** One reply `g<lsn>` and the receipt that says which sources it was made with. */
function reply(f: WritetimeFixture, thread: string, lsn: number, sources: string[], state = "delivered"): void {
  f.reply(thread, `g${lsn}`, lsn);
  f.db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'d','n','[]',?,?,0,0,0,?,1)")
    .run(`b${lsn}`, thread, JSON.stringify(sources.map(id => ({ id, revision: 1 }))), JSON.stringify([`g${lsn}`]), state);
}
let next = 7;
/** A deletion as 1.0.25 saved it: the chat's own rows, and a job whose walk is owed. */
function cut(f: WritetimeFixture, thread: string, state = "active", root: string = JSON.stringify({ kind: "thread", threadId: thread, cause: "delete-conversation" }), at = 60): void {
  const id = next++;
  f.db.prepare("INSERT OR IGNORE INTO memory_deny(kind,id,epoch,created_at) VALUES('thread',?,0,1)").run(thread);
  writeRange(f.db, id, thread, FIRST_LSN, at, "delete-conversation"); writeLine(f.db, id, thread, FIRST_LSN, "delete-conversation");
  f.db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'thread',?,1,?,'flow','',?)").run(id, root, at, state);
}
/** The lines of a chat no bot is handed, by the readers' own rule: a mark of their own or the chat's range. */
const marked = (f: WritetimeFixture, thread: string) => {
  const lines = f.db.prepare("SELECT l.lsn,l.message_id AS id FROM memory_line_lineage l JOIN memory_thread_no n ON n.no=l.thread_no WHERE n.thread_id=? ORDER BY l.lsn").all(thread);
  const kept = deletedChatRepliesKeptFrom(f.db, null, thread, lines.map(line => String(line.id)));
  return lines.filter(line => kept.has(String(line.id))).map(line => Number(line.lsn));
};
const owed = (f: WritetimeFixture) => Number(f.db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state='active'").get()!.n);

for (const state of ["active", "quarantined", "folded"]) it(`a chat deletion 1.0.25 left ${state} marks the kept replies at the settle, once, and the later ones begun before that deletion; none before, none after`, () => {
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-other", "OTHER");
  reply(f, "KEPT", 10, ["s-other"]); reply(f, "KEPT", 20, ["s-gone"]); reply(f, "KEPT", 40, ["s-other"]); reply(f, "KEPT", 70, ["s-other"]);
  cut(f, "GONE", state);
  settleOlderBuildRevokes(f.db);
  expect([...deletedChatRepliesKeptFrom(f.db, null, "KEPT", ["g10", "g20", "g40", "g70"])], "A ROOM").toEqual(["g20", "g40"]);
  expect(marked(f, "KEPT")).toEqual([20, 40]);
  const rows = () => ["memory_deny_point", "memory_deny_range"].map(table => Number(f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n)), before = rows();
  settleOlderBuildRevokes(f.db);
  expect(marked(f, "KEPT"), "THE NEXT START").toEqual([20, 40]);
  expect(rows(), "IT WRITES NOTHING").toEqual(before);
});

it("each unfinished deletion keeps its own place in time: a reply begun between two of them stays free of the first", () => {
  const f = fixture();
  source(f, "s-one", "ONE"); source(f, "s-two", "TWO"); source(f, "s-other", "OTHER");
  reply(f, "KEPT", 20, ["s-one"]); f.reply("KEPT", "g45", 45, { turnLsn: 44 }).reply("KEPT", "g75", 75, { turnLsn: 74 });
  reply(f, "ROOM", 80, ["s-two"]); f.reply("ROOM", "g85", 85, { turnLsn: 84 }).reply("ROOM", "g95", 95, { turnLsn: 94 });
  cut(f, "ONE"); cut(f, "TWO", "active", undefined, 90);
  settleOlderBuildRevokes(f.db);
  expect(marked(f, "KEPT"), "THE FIRST DELETION, not the reply begun after it").toEqual([20, 45]);
  expect(marked(f, "ROOM"), "THE SECOND").toEqual([80, 85]);
  expect([...deletedChatRepliesKeptFrom(f.db, null, "KEPT", ["g20", "g45", "g75"])], "A ROOM").toEqual(["g20", "g45"]);
  expect(owed(f), "NOTHING OWED").toBe(0);
});

it("a task handed on after an unfinished deletion stays free; one handed on before it does not", () => {
  const f = fixture();
  source(f, "s-gone", "GONE");
  reply(f, "KEPT", 20, ["s-gone"]); f.reply("KEPT", "g40", 40, { turnLsn: 39 }).reply("KEPT", "g65", 65, { turnLsn: 64 });
  const task = (thread: string, id: string, lsn: number, turnLsn: number, of: number) => {
    f.message(thread, id, "user", { handoffOf: { threadId: "KEPT", messageId: `g${of}` } }).lineage(thread, id, lsn, { turnLsn });
    f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,?,?)").run(testThreadNo(f.db, "KEPT"), of, of, String(lsn), testThreadNo(f.db, thread));
  };
  task("EARLY", "h50", 50, 49, 40); task("LATE", "h70", 70, 69, 65);
  cut(f, "GONE");
  settleOlderBuildRevokes(f.db);
  expect(marked(f, "KEPT"), "SETUP the kept chat").toEqual([20, 40]);
  expect(marked(f, "EARLY"), "HANDED ON BEFORE").toEqual([50]);
  expect(marked(f, "LATE"), "HANDED ON AFTER").toEqual([]);
});

for (const ready of [true, false]) it(`many unfinished deletions take one read of the revoked receipts, and one that cannot be read is skipped and told (indexes ${ready ? "ready" : "being rebuilt"})`, () => {
  const f = fixture(), warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const gone = Array.from({ length: 20 }, (_, n) => `GONE${n}`);
  if (ready) f.db.exec(LINEAGE_TURN.sql); else f.db.exec(`DROP INDEX IF EXISTS ${LINEAGE_TURN.name}`);
  source(f, "s-other", "OTHER"); reply(f, "KEPT", 5, ["s-other"], "revoked");
  gone.forEach((thread, n) => { source(f, `s${n}`, thread); reply(f, "KEPT", 100 + n, [`s${n}`], n % 2 ? "revoked" : "delivered"); f.reply(thread, `x${n}`, 300 + n); });
  // a turn that read the first chat, with no receipt
  f.reply("READER", "g401", 401, { turnLsn: 400 });
  f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,300,300,1,'400',?)").run(testThreadNo(f.db, "GONE0"), testThreadNo(f.db, "READER"));
  if (!ready) f.db.exec("DELETE FROM memory_disclosure_refs WHERE bundle_id IN (SELECT bundle_id FROM memory_disclosures WHERE state='revoked'); UPDATE memory_revocation_index_build SET ready=0 WHERE id=1");
  for (const thread of gone) cut(f, thread);
  cut(f, "BROKEN", "active", "{"); cut(f, "EMPTY", "active", "null");
  const prepared: string[] = [], prepare = f.db.prepare.bind(f.db);
  vi.spyOn(f.db, "prepare").mockImplementation(sql => { const statement = prepare(sql); if (/x'ff'|json_valid\(d\.source_versions\)|NOT INDEXED/i.test(sql)) { const all = statement.all.bind(statement); statement.all = ((...args: never[]) => { prepared.push(sql); return all(...args); }) as never; } return statement; });
  settleOlderBuildRevokes(f.db);
  expect(marked(f, "KEPT"), "EVERY KEPT REPLY, no other").toEqual(gone.map((_, n) => 100 + n));
  expect(marked(f, "READER"), "A TURN THAT READ ONE").toEqual([401]);
  expect(owed(f), "NOTHING OWED").toBe(0);
  expect(warn.mock.calls.flat().join(" "), "TOLD").toContain("2 unfinished chat deletion(s) or Forget(s)");
  expect(prepared.length, "ONE PASS EACH, not one per deletion").toBeLessThanOrEqual(ready ? 1 : 2);
});

const forget = (f: WritetimeFixture, kind: "record" | "source", id: string, version = kind === "record" ? 1 : 0) =>
  f.db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'memory',?,1,60,'flow','','active')").run(next++, JSON.stringify({ kind: "memory", ref: { kind, id, version }, cause: "forget" }));
const receiptLine = (f: WritetimeFixture, thread: string, lsn: number) => f.db.prepare("INSERT OR IGNORE INTO memory_receipt_lines(bundle_id,thread_no,first_lsn,session_no) VALUES(?,?,?,NULL)").run(`b${lsn}`, testThreadNo(f.db, thread), lsn);
const read = (f: WritetimeFixture, thread: string, ...ids: string[]) => { const page = denyLookup(f.db, { threadId: thread, lines: ids.map(messageId => ({ messageId, author: "generated" as const })) }, { audience: null }); return ids.map(id => page.get(id)!.state); };
for (const kind of ["record", "source"] as const) for (const ready of [true, false]) it(`Forgets of a ${kind} 1.0.25 left unfinished take the replies that cited them from every reader at the settle, in one read, and no earlier reply (refs index ${ready ? "ready" : "being rebuilt"})`, () => {
  const f = fixture();
  source(f, "s-other", "OTHER");
  for (let n = 0; n < 5; n++) {
    const id = `forgotten${n}`, thread = `KEPT${n}`, at = 20 + n * 10;
    if (kind === "record") f.record(id, 1, "s-bot"); else f.source(id, "s-bot");
    reply(f, thread, at, ["s-other"]); receiptLine(f, thread, at);
    reply(f, thread, at + 1, kind === "source" ? [id] : ["s-other"], n % 2 ? "revoked" : "delivered"); receiptLine(f, thread, at + 1);
    if (kind === "record") f.db.prepare("UPDATE memory_disclosures SET record_versions=? WHERE bundle_id=?").run(JSON.stringify([{ id, version: 1 }]), `b${at + 1}`);
    // a source's own version is no part of what it withdraws (commitRevoke): a job that names one cites at any
    forget(f, kind, id, kind === "source" ? 7 : 1);
  }
  if (!ready) f.db.exec("DELETE FROM memory_disclosure_refs WHERE bundle_id IN (SELECT bundle_id FROM memory_disclosures WHERE state='revoked'); UPDATE memory_revocation_index_build SET ready=0 WHERE id=1");
  let passes = 0;
  const prepare = f.db.prepare.bind(f.db);
  vi.spyOn(f.db, "prepare").mockImplementation(sql => { const statement = prepare(sql); if (sql.includes("ELSE '[0]' END) j")) { const all = statement.all.bind(statement); statement.all = ((...args: never[]) => { passes++; return all(...args); }) as never; } return statement; });
  settleOlderBuildRevokes(f.db);
  for (let n = 0; n < 5; n++) expect(read(f, `KEPT${n}`, `g${20 + n * 10}`, `g${21 + n * 10}`), `FORGET ${n}`).toEqual(["shown", "withheld"]);
  expect(passes, "ONE PASS for five Forgets").toBe(ready ? 0 : 1);
});

it("a settle that stops before it is saved leaves nothing behind, and the next start does it whole", () => {
  const f = fixture();
  source(f, "s-gone", "GONE"); reply(f, "KEPT", 20, ["s-gone"]); cut(f, "GONE");
  setSettleFaultForTest(() => { throw new Error("SETTLE_TEST: cut"); });
  expect(() => settleOlderBuildRevokes(f.db)).toThrow("SETTLE_TEST");
  expect([marked(f, "KEPT").length, owed(f)], "CUT: no mark, still owed").toEqual([0, 1]);
  setSettleFaultForTest(null);
  settleOlderBuildRevokes(f.db);
  expect([marked(f, "KEPT"), owed(f)], "THE NEXT START").toEqual([[20], 0]);
});

it("the read that asks which replies are kept goes by the marks' own keys", () => {
  const f = fixture();
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN SELECT ${deletedChatReplyAuthorSql("?1", "?2")}`).all().map(row => String(row.detail)).join("\n");
  expect(plan).not.toMatch(/SCAN (?!CONSTANT)/);
  expect(plan.match(/SEARCH memory_deny_point USING (COVERING )?(PRIMARY KEY|INDEX \S+) \(thread_id=\? AND lsn=\?/g)?.length, plan).toBe(2);
  expect(plan, plan).toMatch(/SEARCH memory_deny_range USING (COVERING )?(PRIMARY KEY|INDEX \S+) \((revoke_id=\? AND )?thread_id=\? AND from_lsn<\?/);
});
