// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (MAIN r322, r324): the rows a chat deletion writes for the kept replies made with its words, through the production commit
// (revoke-commit.ts writeDeletedChatReplies). The real path is server/chat-delete-other-readers-1026-api.test.ts. Fixture data only.
import { afterEach, expect, it } from "vitest";
import { denyLookup, sessionLookup } from "./deny-read.ts";
import { commitRevoke, inheritMarks, DELETED_CHAT_CARRIED_SQL, DELETED_CHAT_REPLIES_SQL, DELETED_CHAT_TURNS_SQL } from "./revoke-commit.ts";
import { deletedChatRepliesKeptFrom } from "./deleted-chat-reply.ts";
import { LINEAGE_TURN } from "./schema.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import type { MemoryRoster } from "./policy.ts";
import { testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { setMemoryCaptureRoster(null); for (const f of fixtures.splice(0)) f.close(); });
const fixture = () => { const f = new WritetimeFixture(); fixtures.push(f); f.cert(true); return f; };
const source = (f: WritetimeFixture, id: string, thread: string) => f.source(id, "s-bot", { thread, message: id });
function receipt(f: WritetimeFixture, bundle: string, thread: string, lsns: number[], sources: string[], state = "delivered"): void {
  for (const lsn of lsns) f.reply(thread, `g${lsn}`, lsn);
  f.db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'claude','n','[]',?,?,1,0,0,?,1)")
    .run(bundle, thread, JSON.stringify(sources.map(id => ({ id, revision: 1 }))), JSON.stringify(lsns.map(lsn => `g${lsn}`)), state);
}
const remove = (f: WritetimeFixture, thread: string) => { f.db.exec("BEGIN IMMEDIATE"); commitRevoke(f.db, { kind: "thread", threadId: thread, cause: "delete-conversation" }); f.db.exec("COMMIT"); };
const marked = (f: WritetimeFixture, thread: string) => f.db.prepare("SELECT lsn FROM memory_deny_point WHERE thread_id=? AND reason='deleted-chat-reply' ORDER BY lsn").all(thread).map(row => Number(row.lsn));

for (const ready of [true, false]) it(`marks every line of each reply whose receipt cites the deleted chat, live or revoked, and no other (refs index ${ready ? "ready" : "being rebuilt"})`, () => {
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-other", "OTHER");
  receipt(f, "b-before", "KEPT", [10], ["s-other"]);
  receipt(f, "b-live", "KEPT", [20, 22], ["s-gone"]);
  receipt(f, "b-revoked", "KEPT", [30], ["s-other", "s-gone"], "revoked");
  receipt(f, "b-after", "KEPT", [40], ["s-other"]);
  receipt(f, "b-room", "ROOM", [50], ["s-gone"]);
  if (!ready) f.db.exec("DELETE FROM memory_disclosure_refs WHERE bundle_id='b-revoked'; UPDATE memory_revocation_index_build SET ready=0 WHERE id=1");
  remove(f, "GONE");
  expect(marked(f, "KEPT"), "CITING ONLY").toEqual([20, 22, 30]);
  expect(marked(f, "ROOM"), "EVERY CHAT").toEqual([50]);
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id<>'GONE'").get()!.n, "NO RANGE in a kept chat").toBe(0);
  const page = { threadId: "KEPT", lines: ["g20", "g40"].map(messageId => ({ messageId, author: "generated" as const })) };
  const states = (audience: null | { owner: boolean; scopeIds: string[] }) => [...denyLookup(f.db, page, { audience }).values()].map(verdict => verdict.state);
  expect(states(null), "THE OWNER'S CHAT KEEPS IT").toEqual(["shown", "shown"]);
  expect(states({ owner: true, scopeIds: [] }), "AN AUDIENCE READER, as 1.0.25 reads the row").toEqual(["withheld", "shown"]);
});

for (const ready of [true, false]) it(`a receipt whose lists cannot be read never stops the deletion, and counts as citing the chat once revoked (refs index ${ready ? "ready" : "being rebuilt"})`, () => {
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-other", "OTHER");
  receipt(f, "b-outputs", "KEPT", [20], ["s-gone"]);
  receipt(f, "b-sources", "KEPT", [30], ["s-other"], "revoked");
  receipt(f, "b-entry", "KEPT", [40], ["s-other"], "revoked");
  receipt(f, "b-fine", "KEPT", [50], ["s-other"], "revoked");
  f.db.prepare("UPDATE memory_disclosures SET source_versions='[7]' WHERE bundle_id='b-entry'").run();
  // a damaged file: the table's own check and triggers refuse to write such a list
  const triggers = f.db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='memory_disclosures'").all();
  for (const trigger of triggers) f.db.exec(`DROP TRIGGER "${trigger.name}"`);
  f.db.exec(`PRAGMA ignore_check_constraints=ON; UPDATE memory_disclosures SET output_message_ids='["g20' WHERE bundle_id='b-outputs';
    UPDATE memory_disclosures SET source_versions='[{' WHERE bundle_id='b-sources'; PRAGMA ignore_check_constraints=OFF`);
  for (const trigger of triggers) f.db.exec(String(trigger.sql));
  if (!ready) f.db.exec("UPDATE memory_revocation_index_build SET ready=0 WHERE id=1");
  expect(() => remove(f, "GONE"), "THE DELETE SUCCEEDS").not.toThrow();
  // ready: the index holds no row for a list damaged after it was written; the entry it could read as malformed it holds
  expect(marked(f, "KEPT")).toEqual(ready ? [20, 40] : [20, 30, 40]);
});

for (const built of [true, false]) it(`marks a reply that carries a line of the deleted chat with no receipt (turn index ${built ? "built" : "still being built"}), and a copy of a marked reply, not its neighbour's copy`, () => {
  const f = fixture();
  if (built) f.db.exec(LINEAGE_TURN.sql); else f.db.exec(`DROP INDEX IF EXISTS ${LINEAGE_TURN.name}`);
  f.reply("GONE", "g5", 5);
  f.reply("KEPT", "g20", 20); f.reply("KEPT", "g25", 25); f.reply("KEPT", "g30", 30);
  const carry = f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,?,?)");
  for (const lsn of [20, 30]) carry.run(testThreadNo(f.db, "GONE"), 5, 5, String(lsn), testThreadNo(f.db, "KEPT"));
  // a turn that read the chat (a project page), and one that took it in by a hand-off (from its first line): both lines of the turn, not the next one
  const turnCarry = f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,1,?,?)");
  for (const lsn of [51, 52, 55]) f.reply("READER", `g${lsn}`, lsn, { turnLsn: lsn === 55 ? 54 : 50 });
  f.reply("TAKEN", "g61", 61, { turnLsn: 60 }); f.reply("TAKEN", "g63", 63, { turnLsn: 62 });
  turnCarry.run(testThreadNo(f.db, "GONE"), 5, 5, "50", testThreadNo(f.db, "READER"));
  turnCarry.run(testThreadNo(f.db, "GONE"), 5, Number.MIN_SAFE_INTEGER, "60", testThreadNo(f.db, "TAKEN"));
  for (const [lsn, of] of [[41, 20], [42, 25]] as const) {
    f.message("COPIES", `c${lsn}`, "bot", { copyOf: { threadId: "KEPT", messageIds: [`g${of}`] } }).lineage("COPIES", `c${lsn}`, lsn);
    carry.run(testThreadNo(f.db, "KEPT"), of, of, String(lsn), testThreadNo(f.db, "COPIES"));
  }
  remove(f, "GONE");
  expect(marked(f, "KEPT"), "NO STORED REF").toEqual([20, 30]);
  expect(marked(f, "COPIES"), "ITS COPY").toEqual([41]);
  expect(marked(f, "READER"), "A TURN THAT READ IT").toEqual([51, 52]);
  expect(marked(f, "TAKEN"), "A HAND-OFF").toEqual([61]);
});

it("keeps a marked reply from every reader but the bot that wrote it in its own chat, and from all when the line names no bot", () => {
  const f = fixture();
  source(f, "s-gone", "GONE");
  receipt(f, "b-live", "KEPT", [20, 21], ["s-gone"]);
  f.db.prepare("UPDATE messages SET json=json_set(json,'$.from',json_object('botId','writer')) WHERE id='g20'").run();
  remove(f, "GONE");
  const kept = (own: string | null) => [...deletedChatRepliesKeptFrom(f.db, own, "KEPT", ["g20", "g21"])];
  expect(kept("writer"), "ITS OWN").toEqual(["g21"]);
  expect(kept("other"), "ANOTHER BOT").toEqual(["g20", "g21"]);
  expect(kept(null), "A ROOM").toEqual(["g20", "g21"]);
});

for (const [replies, chats] of [[300, 1], [30, 12]] as const) it(`${replies} replies citing ${chats} deleted chat${chats > 1 ? "s" : ""}: one mark a reply, and no reader loses the chat's other replies`, () => {
  const f = fixture(), gone = Array.from({ length: chats }, (_, n) => `GONE${n}`), ids = Array.from({ length: replies + 2 }, (_, n) => `g${100 + 2 * n}`);
  for (const thread of gone) source(f, `s-${thread}`, thread);
  source(f, "s-other", "OTHER");
  ids.forEach((id, n) => receipt(f, `b-${id}`, "KEPT", [100 + 2 * n], n < replies ? gone.map(thread => `s-${thread}`) : ["s-other"]));
  f.sessionLineage("KEPT", "claude", "held", 90, 5000);
  for (const thread of gone) remove(f, thread);
  const read = (audience: null | { owner: boolean; scopeIds: string[] }) => { const verdicts = denyLookup(f.db, { threadId: "KEPT", lines: ids.map(messageId => ({ messageId, author: "generated" as const })) }, { audience });
    const states = ids.map(id => verdicts.get(id)!.state); return { cited: [...new Set(states.slice(0, replies))], unrelated: states.slice(replies) }; };
  expect(read(null), "THE BOT'S OWN CHAT").toEqual({ cited: ["shown"], unrelated: ["shown", "shown"] });
  expect(read({ owner: true, scopeIds: [] }), "AN AUDIENCE READER").toEqual({ cited: ["withheld"], unrelated: ["shown", "shown"] });
  expect(deletedChatRepliesKeptFrom(f.db, null, "KEPT", ids).size, "ANOTHER BOT").toBe(replies);
  expect(marked(f, "KEPT").length, "ONE MARK A REPLY").toBe(replies);
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='KEPT'").get()!.n, "ONE MARK A SESSION").toBe(1);
});

const roster = (kind: "bot" | "group") => ({ bots: [], groups: [], threadHolder: (thread: string) => thread === "KEPT" ? { kind, id: kind } : null }) as unknown as MemoryRoster;
const desk = () => ({ ...roster("bot"), bots: [{ id: "bot", tasks: [{ threadId: "KEPT", channelProjectDesk: { groupId: "room" } }] }], groups: [{ id: "room", channelProject: {}, memberIds: ["bot"], threadId: "ROOM" }] }) as unknown as MemoryRoster;
for (const [place, set, room] of [["a room's project desk", desk, true], ["a bot's own chat", () => roster("bot"), false], ["a room", () => roster("group"), true], ["a chat whose holder is not known", null, true]] as const) it(`ends the kept engine sessions of ${place}: ${room ? "every one that reached the line, for every reader" : "the ones that held the line, and never for the owner"}`, () => {
  setMemoryCaptureRoster(set);
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-two", "TWO");
  receipt(f, "b-live", "KEPT", [20], ["s-gone"]);
  receipt(f, "b-two", "KEPT", [18], ["s-two"]);
  f.sessionLineage("KEPT", "claude", "held", 15, 25).sessionLineage("KEPT", "claude", "earlier", 1, 12).sessionLineage("KEPT", "claude", "later", 22, 30).sessionLineage("ELSEWHERE", "claude", "other", 22, 30);
  remove(f, "GONE");
  const state = (session: string, audience: null | { owner: boolean; scopeIds: string[] }, thread = "KEPT") => sessionLookup(f.db, { threadId: thread, driverInstance: "claude", nativeSession: session }, { audience }).state;
  const states = (audience: null | { owner: boolean; scopeIds: string[] }) => ["held", "earlier", "later"].map(session => state(session, audience));
  expect(states({ owner: true, scopeIds: [] }), "AN AUDIENCE READER").toEqual(["withheld", "shown", room ? "withheld" : "shown"]);
  expect(states(null), "THE OWNER, BY CONTENT").toEqual(room ? ["withheld", "shown", "withheld"] : ["shown", "shown", "shown"]);
  expect(state("other", null, "ELSEWHERE"), "ANOTHER CHAT").toBe("shown");
  expect(denyLookup(f.db, { threadId: "KEPT", lines: [{ messageId: "g20", author: "generated" }] }, { audience: null }).get("g20")!.state, "THE LINE ITSELF stays for the owner").toBe("shown");
  remove(f, "TWO");
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='KEPT'").get()!.n, "A SECOND DELETION marks no session twice").toBe(room ? 2 : 1);
});

it("a second deletion leaves one mark on a copy of replies of both chats, and one on a session that held both", () => {
  const f = fixture();
  for (const [n, thread] of ["ONE", "TWO"].entries()) { source(f, `s-${thread}`, thread); receipt(f, `b-${thread}`, "KEPT", [20 + 2 * n], [`s-${thread}`]); }
  f.message("COPIES", "c41", "bot", { copyOf: { threadId: "KEPT", messageIds: ["g20", "g22"] } }).lineage("COPIES", "c41", 41).sessionLineage("KEPT", "claude", "held", 15, 25).sessionLineage("COPIES", "claude", "copied", 40, 45);
  for (const lsn of [20, 22]) f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,'41',?)").run(testThreadNo(f.db, "KEPT"), lsn, lsn, testThreadNo(f.db, "COPIES"));
  remove(f, "ONE"); remove(f, "TWO");
  expect(marked(f, "KEPT")).toEqual([20, 22]);
  expect(marked(f, "COPIES"), "THE COPY").toEqual([41]);
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='KEPT'").get()!.n, "THE SESSION").toBe(1);
  expect(sessionLookup(f.db, { threadId: "COPIES", driverInstance: "claude", nativeSession: "copied" }, { audience: null }).state, "THE SESSION OF THE COPY'S ROOM").toBe("withheld");
});

it("a chat nobody repeated writes no second revoke, and the reads go through the indexes", () => {
  const f = fixture();
  source(f, "s-gone", "GONE");
  remove(f, "GONE");
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_revoke_audience").get()!.n).toBe(0);
  f.db.exec(LINEAGE_TURN.sql);
  const plan = (sql: string) => f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("GONE").map(row => String(row.detail)).join(" | ");
  expect(plan(DELETED_CHAT_REPLIES_SQL)).toMatch(/SEARCH x USING INDEX memory_disclosure_refs_ref/);
  expect(plan(DELETED_CHAT_REPLIES_SQL)).not.toMatch(/SCAN (s|x|o|l|n)\b/);
  for (const sql of [DELETED_CHAT_CARRIED_SQL, DELETED_CHAT_TURNS_SQL]) expect(plan(sql)).toMatch(/SEARCH (c|memory_lineage_carry) USING PRIMARY KEY \(parent_thread_no=\?/);
  expect(plan(DELETED_CHAT_TURNS_SQL)).toMatch(/SEARCH l USING (COVERING )?INDEX memory_line_lineage_turn/);
});

it("a line written from a marked reply moves no fence of its own, a line written from a forgotten reply beside it still does", () => {
  const f = fixture();
  source(f, "s-gone", "GONE");
  receipt(f, "b-live", "KEPT", [20], ["s-gone"]);
  for (const lsn of [18, 22]) f.reply("KEPT", `g${lsn}`, lsn);
  remove(f, "GONE");
  expect(marked(f, "KEPT"), "SETUP the reply is marked").toEqual([20]);
  // the send fence compares this number: a needless step refuses a prompt that is already prepared
  const generation = () => Number(f.db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='deny_generation'").get()!.value);
  const steps = (from: number, to: number, lsn: number) => { const before = generation(); inheritMarks(f.db, { kind: "line", threadId: "CHILD", lsn }, [], [{ threadId: "KEPT", from, to }]); return generation() - before; };
  expect(steps(20, 20, 60), "FROM THE MARKED REPLY").toBe(0);
  expect(steps(18, 22, 61), "FROM A RUN THAT HOLDS IT").toBe(0);
  f.db.exec("BEGIN IMMEDIATE"); commitRevoke(f.db, { kind: "line", threadId: "KEPT", messageIds: ["g22"], cause: "forget" }); f.db.exec("COMMIT");
  expect(steps(18, 22, 62), "FROM A RUN THAT HOLDS A FORGOTTEN REPLY").toBe(1);
});
