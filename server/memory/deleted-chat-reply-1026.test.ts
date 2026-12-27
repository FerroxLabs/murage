// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (MAIN r322, r324): the rows a chat deletion writes for the kept replies made with its words, through the production commit
// (revoke-commit.ts writeDeletedChatReplies). The real path is server/chat-delete-other-readers-1026-api.test.ts. Fixture data only.
import { afterEach, expect, it } from "vitest";
import { denyLookup, sessionLookup } from "./deny-read.ts";
import { commitRevoke, inheritMarks, DELETED_CHAT_CARRIED_SQL, DELETED_CHAT_REPLIES_SQL, DELETED_CHAT_TURNS_SQL } from "./revoke-commit.ts";
import { deletedChatRepliesKeptFrom } from "./deleted-chat-reply.ts";
import { closeTurnLineage, openTurnLineage, recordTurnReads, writeSessionLineage } from "./lineage-write.ts";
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
/** The lines of a chat no bot is handed, by the readers' own rule: a mark of their own or the chat's range. */
const marked = (f: WritetimeFixture, thread: string) => {
  const lines = f.db.prepare("SELECT l.lsn,l.message_id AS id FROM memory_line_lineage l JOIN memory_thread_no n ON n.no=l.thread_no WHERE n.thread_id=? ORDER BY l.lsn").all(thread);
  const kept = deletedChatRepliesKeptFrom(f.db, null, thread, lines.map(line => String(line.id)));
  return lines.filter(line => kept.has(String(line.id))).map(line => Number(line.lsn));
};

for (const ready of [true, false]) it(`marks every line of each reply whose receipt cites the deleted chat, live or revoked, and the later replies of that chat begun before the delete; none before, none begun after (refs index ${ready ? "ready" : "being rebuilt"})`, () => {
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-other", "OTHER");
  receipt(f, "b-before", "KEPT", [10], ["s-other"]);
  receipt(f, "b-live", "KEPT", [20, 22], ["s-gone"]);
  receipt(f, "b-revoked", "KEPT", [30], ["s-other", "s-gone"], "revoked");
  receipt(f, "b-after", "KEPT", [40], ["s-other"]);
  receipt(f, "b-room", "ROOM", [50], ["s-gone"]);
  if (!ready) f.db.exec("DELETE FROM memory_disclosure_refs WHERE bundle_id='b-revoked'; UPDATE memory_revocation_index_build SET ready=0 WHERE id=1");
  remove(f, "GONE");
  expect(marked(f, "KEPT"), "FROM THE FIRST CITING REPLY ON").toEqual([20, 22, 30, 40]);
  expect(marked(f, "ROOM"), "EVERY CHAT").toEqual([50]);
  const ranges = f.db.prepare("SELECT thread_id AS t,from_lsn AS l,until_turn_lsn AS u,reason AS r FROM memory_deny_range WHERE thread_id<>'GONE' ORDER BY thread_id").all().map(row => ({ ...row }));
  expect(ranges.map(row => [row.t, row.l, row.r]), "ONE RANGE A CHAT, from its first marked line").toEqual([["KEPT", 20, "deleted-chat-reply"], ["ROOM", 50, "deleted-chat-reply"]]);
  // a turn that ran across the delete writes g5001, one begun after it g5002
  const until = Number(ranges[0]!.u);
  f.reply("KEPT", "g5001", until + 1, { turnLsn: 45 }).reply("KEPT", "g5002", until + 3, { turnLsn: until + 2 });
  const page = { threadId: "KEPT", lines: ["g10", "g20", "g40", "g5001", "g5002"].map(messageId => ({ messageId, author: "generated" as const })) };
  const states = (audience: null | { owner: boolean; scopeIds: string[] }) => [...denyLookup(f.db, page, { audience }).values()].map(verdict => verdict.state);
  expect(states(null), "THE OWNER'S CHAT KEEPS THEM").toEqual(["shown", "shown", "shown", "shown", "shown"]);
  expect(states({ owner: true, scopeIds: [] }), "AN AUDIENCE READER, as 1.0.25 reads the rows").toEqual(["shown", "withheld", "withheld", "withheld", "shown"]);
});

for (const ready of [true, false]) it(`a receipt whose lists cannot be read never stops the deletion, and counts as citing the chat once revoked (refs index ${ready ? "ready" : "being rebuilt"})`, () => {
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-other", "OTHER");
  receipt(f, "b-outputs", "KEPT", [20], ["s-gone"]);
  receipt(f, "b-sources", "KEPT30", [30], ["s-other"], "revoked");
  receipt(f, "b-entry", "KEPT40", [40], ["s-other"], "revoked");
  receipt(f, "b-fine", "KEPT50", [50], ["s-other"], "revoked");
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
  expect(["KEPT", "KEPT30", "KEPT40", "KEPT50"].map(thread => marked(f, thread))).toEqual([[20], ready ? [] : [30], [40], []]);
});

for (const built of [true, false]) it(`marks a reply that carries a line of the deleted chat with no receipt (turn index ${built ? "built" : "still being built"}), and a copy of a marked reply, not the copy of an earlier one`, () => {
  const f = fixture();
  if (built) f.db.exec(LINEAGE_TURN.sql); else f.db.exec(`DROP INDEX IF EXISTS ${LINEAGE_TURN.name}`);
  f.reply("GONE", "g5", 5);
  f.reply("KEPT", "g15", 15); f.reply("KEPT", "g20", 20); f.reply("KEPT", "g25", 25); f.reply("KEPT", "g30", 30);
  const carry = f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,0,?,?)");
  for (const lsn of [20, 30]) carry.run(testThreadNo(f.db, "GONE"), 5, 5, String(lsn), testThreadNo(f.db, "KEPT"));
  // a turn that read the chat (a project page), and one that took it in by a hand-off (from its first line): both lines of the turn and the next one, not the one before
  const turnCarry = f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,1,?,?)");
  for (const lsn of [49, 51, 52, 55]) f.reply("READER", `g${lsn}`, lsn, { turnLsn: lsn === 55 ? 54 : lsn === 49 ? 48 : 50 });
  f.reply("TAKEN", "g61", 61, { turnLsn: 60 }); f.reply("TAKEN", "g63", 63, { turnLsn: 62 });
  turnCarry.run(testThreadNo(f.db, "GONE"), 5, 5, "50", testThreadNo(f.db, "READER"));
  turnCarry.run(testThreadNo(f.db, "GONE"), 5, Number.MIN_SAFE_INTEGER, "60", testThreadNo(f.db, "TAKEN"));
  for (const [lsn, of] of [[40, 15], [41, 20], [42, 25]] as const) {
    f.message("COPIES", `c${lsn}`, "bot", { copyOf: { threadId: "KEPT", messageIds: [`g${of}`] } }).lineage("COPIES", `c${lsn}`, lsn);
    carry.run(testThreadNo(f.db, "KEPT"), of, of, String(lsn), testThreadNo(f.db, "COPIES"));
  }
  remove(f, "GONE");
  expect(marked(f, "KEPT"), "NO STORED REF, and the reply between them").toEqual([20, 25, 30]);
  expect(marked(f, "COPIES"), "THEIR COPIES").toEqual([41, 42]);
  expect(marked(f, "READER"), "A TURN THAT READ IT, and the next").toEqual([51, 52, 55]);
  expect(marked(f, "TAKEN"), "A HAND-OFF, and the next turn").toEqual([61, 63]);
});

it("keeps a marked reply from every bot, the one that wrote it included, and from all when the line names no bot", () => {
  const f = fixture();
  source(f, "s-gone", "GONE");
  receipt(f, "b-live", "KEPT", [20, 21], ["s-gone"]);
  f.db.prepare("UPDATE messages SET json=json_set(json,'$.from',json_object('botId','writer')) WHERE id='g20'").run();
  remove(f, "GONE");
  const kept = (own: string | null) => [...deletedChatRepliesKeptFrom(f.db, own, "KEPT", ["g20", "g21"])];
  expect(kept("writer"), "ITS OWN").toEqual(["g20", "g21"]);
  expect(kept("other"), "ANOTHER BOT").toEqual(["g20", "g21"]);
  expect(kept(null), "A ROOM").toEqual(["g20", "g21"]);
});

for (const [replies, chats] of [[300, 1], [30, 12]] as const) it(`${replies} replies citing ${chats} deleted chat${chats > 1 ? "s" : ""}: at most one mark a reply, the later reply begun before the delete goes with them, and no reader loses the earlier ones`, () => {
  const f = fixture(), gone = Array.from({ length: chats }, (_, n) => `GONE${n}`), ids = Array.from({ length: replies + 3 }, (_, n) => `g${100 + 2 * n}`), cites = (n: number) => n >= 2 && n < replies + 2;
  for (const thread of gone) source(f, `s-${thread}`, thread);
  source(f, "s-other", "OTHER");
  ids.forEach((id, n) => receipt(f, `b-${id}`, "KEPT", [100 + 2 * n], cites(n) ? gone.map(thread => `s-${thread}`) : ["s-other"]));
  f.sessionLineage("KEPT", "claude", "held", 90, 5000);
  for (const thread of gone) remove(f, thread);
  const read = (audience: null | { owner: boolean; scopeIds: string[] }) => { const verdicts = denyLookup(f.db, { threadId: "KEPT", lines: ids.map(messageId => ({ messageId, author: "generated" as const })) }, { audience });
    const states = ids.map(id => verdicts.get(id)!.state); return { cited: [...new Set(states.filter((_, n) => cites(n)))], earlier: states.slice(0, 2), later: states.at(-1) }; };
  expect(read(null), "THE OWNER'S CONTENT").toEqual({ cited: ["shown"], earlier: ["shown", "shown"], later: "shown" });
  expect(read({ owner: true, scopeIds: [] }), "AN AUDIENCE READER").toEqual({ cited: ["withheld"], earlier: ["shown", "shown"], later: "withheld" });
  expect(deletedChatRepliesKeptFrom(f.db, null, "KEPT", ids).size, "ANOTHER BOT").toBe(replies + 1);
  expect(marked(f, "KEPT").length, "EACH OF THEM").toBe(replies + 1);
  expect(Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_point WHERE thread_id='KEPT'").get()!.n), "NEVER MORE THAN ONE MARK A REPLY").toBeLessThanOrEqual(replies + 1);
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='KEPT'").get()!.n, "ONE MARK A SESSION").toBe(1);
});

const roster = (kind: "bot" | "group") => ({ bots: [], groups: [], threadHolder: (thread: string) => thread === "KEPT" ? { kind, id: kind } : null }) as unknown as MemoryRoster;
const desk = () => ({ ...roster("bot"), bots: [{ id: "bot", tasks: [{ threadId: "KEPT", channelProjectDesk: { groupId: "room" } }] }], groups: [{ id: "room", channelProject: {}, memberIds: ["bot"], threadId: "ROOM" }] }) as unknown as MemoryRoster;
for (const [place, set] of [["a room's project desk", desk], ["a bot's own chat", () => roster("bot")], ["a room", () => roster("group")], ["a chat whose holder is not known", null]] as const) it(`ends the kept engine sessions of ${place}: every one that reached the line, for every reader`, () => {
  setMemoryCaptureRoster(set);
  const f = fixture();
  source(f, "s-gone", "GONE"); source(f, "s-two", "TWO");
  receipt(f, "b-live", "KEPT", [20], ["s-gone"]);
  receipt(f, "b-two", "KEPT", [18], ["s-two"]);
  f.sessionLineage("KEPT", "claude", "held", 15, 25).sessionLineage("KEPT", "claude", "earlier", 1, 12).sessionLineage("KEPT", "claude", "later", 22, 30).sessionLineage("ELSEWHERE", "claude", "other", 22, 30);
  remove(f, "GONE");
  const state = (session: string, audience: null | { owner: boolean; scopeIds: string[] }, thread = "KEPT") => sessionLookup(f.db, { threadId: thread, driverInstance: "claude", nativeSession: session }, { audience }).state;
  const states = (audience: null | { owner: boolean; scopeIds: string[] }) => ["held", "earlier", "later"].map(session => state(session, audience));
  expect(states({ owner: true, scopeIds: [] }), "AN AUDIENCE READER").toEqual(["withheld", "shown", "withheld"]);
  expect(states(null), "THE OWNER, BY CONTENT").toEqual(["withheld", "shown", "withheld"]);
  expect(state("other", null, "ELSEWHERE"), "ANOTHER CHAT").toBe("shown");
  expect(denyLookup(f.db, { threadId: "KEPT", lines: [{ messageId: "g20", author: "generated" }] }, { audience: null }).get("g20")!.state, "THE LINE ITSELF stays for the owner").toBe("shown");
  remove(f, "TWO");
  expect(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='KEPT'").get()!.n, "A SECOND DELETION marks no session twice").toBe(2);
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

it("a line another chat makes from a marked reply takes the mark and moves the fence; the chat's range over a run of its lines moves it once more", () => {
  const f = fixture();
  source(f, "s-gone", "GONE");
  receipt(f, "b-live", "KEPT", [20], ["s-gone"]);
  for (const lsn of [18, 22]) f.reply("KEPT", `g${lsn}`, lsn);
  remove(f, "GONE");
  expect(marked(f, "KEPT"), "SETUP the reply is marked, and the later one").toEqual([20, 22]);
  // the send fence compares this number; the new line's mark steps it (MAIN r477 (2)), so a prompt prepared before it is built again
  const generation = () => Number(f.db.prepare("SELECT value FROM memory_lineage_lsn_meta WHERE key='deny_generation'").get()!.value);
  const steps = (from: number, to: number, lsn: number) => { const before = generation(); inheritMarks(f.db, { kind: "line", threadId: "CHILD", lsn }, [], [{ threadId: "KEPT", from, to }]); return generation() - before; };
  expect(steps(20, 20, 60), "FROM THE MARKED REPLY").toBe(1);
  expect(steps(18, 22, 61), "FROM A RUN THAT HOLDS IT: the range's step and the mark's").toBe(2);
  f.db.exec("BEGIN IMMEDIATE"); commitRevoke(f.db, { kind: "line", threadId: "KEPT", messageIds: ["g22"], cause: "forget" }); f.db.exec("COMMIT");
  expect(steps(18, 22, 62), "FROM A RUN THAT HOLDS A FORGOTTEN REPLY: the forget's step and the mark's").toBe(2);
});

/** The chat KEPT belongs to a person the owner linked, not to the owner (human-principals.ts bindHumanThread's row). */
const guest = (f: WritetimeFixture, intent = JSON.stringify({ personId: "guest", bindingId: "b-guest", revision: 1 })) => {
  f.db.exec("PRAGMA ignore_check_constraints=ON"); // a damaged file: the table's own check refuses such a row
  f.db.prepare("INSERT INTO memory_scope_bindings VALUES('human-thread:KEPT','s-bot','human-thread','KEPT',1,'granted',?)").run(intent);
  f.db.exec("PRAGMA ignore_check_constraints=OFF");
};
for (const [who, intent] of [["a person who is not the owner", undefined], ["a person whose binding cannot be read", "{"]] as const) it(`GUESTCHATSESSION: a bot's chat with ${who}: a session begun after the marked reply ends`, () => {
  setMemoryCaptureRoster(() => roster("bot"));
  const f = fixture();
  guest(f, intent);
  source(f, "s-gone", "GONE");
  receipt(f, "b-live", "KEPT", [20], ["s-gone"]);
  f.sessionLineage("KEPT", "claude", "held", 15, 25).sessionLineage("KEPT", "claude", "earlier", 1, 12).sessionLineage("KEPT", "claude", "later", 22, 30);
  expect(() => remove(f, "GONE"), "THE DELETE SUCCEEDS").not.toThrow();
  const states = ["held", "earlier", "later"].map(session => sessionLookup(f.db, { threadId: "KEPT", driverInstance: "claude", nativeSession: session }, { audience: null }).state);
  expect(states, "EVERY SESSION THAT REACHED THE LINE").toEqual(["withheld", "shown", "withheld"]);
});

for (const [place, kind, person, ends] of [["a room", "group", false, true], ["a bot's own chat with the owner", "bot", false, true], ["a bot's chat with somebody else", "bot", true, true]] as const) it(`LATESESSION: a session reported only after the deletion, in ${place}: ${ends ? "ends" : "stays"}`, () => {
  setMemoryCaptureRoster(() => roster(kind));
  const f = fixture();
  if (person) guest(f);
  source(f, "s-gone", "GONE"); source(f, "s-two", "TWO");
  receipt(f, "b-live", "KEPT", [20], ["s-gone"]); receipt(f, "b-two", "KEPT", [22], ["s-two"]);
  const session = (nativeSession: string) => ({ threadId: "KEPT", driverInstance: "claude", nativeSession });
  const state = (name: string) => sessionLookup(f.db, session(name), { audience: null }).state;
  const open = (turnId: string) => openTurnLineage(f.db, { threadId: "KEPT", turnId });
  const report = (name: string, turn: ReturnType<typeof open>) => { f.db.exec("BEGIN IMMEDIATE"); expect(writeSessionLineage(f.db, session(name), turn, true), `SETUP ${name} reported`).toBe(true); f.db.exec("COMMIT"); };
  const before = open("before");
  report("on-time", before);
  expect(state("on-time"), "SETUP nothing deleted yet").toBe("shown");
  remove(f, "GONE");
  const after = open("after");
  report("late", before); report("fresh", after);
  expect(state("late"), "ITS PROMPT WAS BUILT BEFORE THE DELETION").toBe(ends ? "withheld" : "shown");
  expect(state("fresh"), "ITS PROMPT WAS BUILT AFTER IT").toBe("shown");
  const marks = () => Number(f.db.prepare("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id='KEPT' AND native_session='late'").get()!.n);
  report("late", before);
  expect(marks(), "ONE MARK, reported twice").toBe(ends ? 1 : 0);
  // a running turn that read something writes the session row too (thread tools)
  const reading = open("reading");
  report("reading", reading);
  remove(f, "TWO");
  f.db.exec("DELETE FROM memory_deny_session WHERE native_session='reading'");
  expect(recordTurnReads(f.db, reading, [])).toBe(true);
  for (const turn of [before, after, reading]) closeTurnLineage(turn);
  expect(state("reading"), "A RUNNING TURN'S READ").toBe(ends ? "withheld" : "shown");
});
