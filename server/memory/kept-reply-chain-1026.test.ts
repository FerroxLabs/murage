// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (MAIN r475): the mark of a kept reply goes on down its chat, over the turns begun before the delete, and across chats, through the production commit (revoke-commit.ts
// writeDeletedChatReplies) and the late write (inheritMarks). The booted path is server/dr-kept-line.test.ts. Fixture data only.
import { afterEach, expect, it } from "vitest";
import { deletedChatRepliesKeptFrom } from "./deleted-chat-reply.ts";
import { commitRevoke, inheritMarks } from "./revoke-commit.ts";
import { LINEAGE_TURN } from "./schema.ts";
import { testThreadNo, WritetimeFixture } from "./testing/writetime-fixture.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
/** KEPT g20 cites the deleted chat; g30 is the next line of the same chat. */
const fixture = () => {
  const f = new WritetimeFixture(); fixtures.push(f); f.cert(true); f.db.exec(LINEAGE_TURN.sql);
  f.source("s-gone", "s-bot", { thread: "GONE", message: "s-gone" });
  f.reply("KEPT", "g20", 20).reply("KEPT", "g30", 30);
  cite(f, "b-kept", "KEPT", 20, "s-gone");
  return f;
};
function cite(f: WritetimeFixture, bundle: string, thread: string, lsn: number, source: string): void {
  f.db.prepare("INSERT INTO memory_disclosures(bundle_id,thread_id,driver_instance,native_session,record_versions,source_versions,output_message_ids,policy_revision,deletion_epoch,token_count,state,created_at) VALUES(?,?,'claude','n','[]',?,?,1,0,0,'delivered',1)")
    .run(bundle, thread, JSON.stringify([{ id: source, revision: 1 }]), JSON.stringify([`g${lsn}`]));
}
/** kind 0: the line `ref`; kind 1: every line of the turn `ref`. */
const carry = (f: WritetimeFixture, parent: string, from: number, to: number, child: string, ref: number, kind: 0 | 1 = 0) =>
  f.db.prepare("INSERT INTO memory_lineage_carry(parent_thread_no,to_lsn,from_lsn,child_kind,child_ref,child_thread_no) VALUES(?,?,?,?,?,?)").run(testThreadNo(f.db, parent), to, from, kind, String(ref), testThreadNo(f.db, child));
const remove = (f: WritetimeFixture) => { f.db.exec("BEGIN IMMEDIATE"); commitRevoke(f.db, { kind: "thread", threadId: "GONE", cause: "delete-conversation" }); f.db.exec("COMMIT"); };
/** The lines of a chat no bot is handed, by the readers' own rule: a mark of their own or the chat's range. */
const marked = (f: WritetimeFixture, thread: string) => {
  const lines = f.db.prepare("SELECT l.lsn,l.message_id AS id FROM memory_line_lineage l JOIN memory_thread_no n ON n.no=l.thread_no WHERE n.thread_id=? ORDER BY l.lsn").all(thread);
  const kept = deletedChatRepliesKeptFrom(f.db, null, thread, lines.map(line => String(line.id)));
  return lines.filter(line => kept.has(String(line.id))).map(line => Number(line.lsn));
};

it("goes two steps across chats: by a receipt, by a line, by a turn, with the later replies of each chat, and not to an owner's line", () => {
  const f = fixture();
  f.source("s-kept", "s-bot", { thread: "KEPT", message: "g20" }).source("s-two", "s-bot", { thread: "TWO", message: "g40" });
  f.reply("TWO", "g40", 40); cite(f, "b-two", "TWO", 40, "s-kept");
  f.reply("THREE", "g50", 50); cite(f, "b-three", "THREE", 50, "s-two");
  f.reply("LINE", "g60", 60).owner("LINE", "o61", 61); carry(f, "TWO", 40, 40, "LINE", 60); carry(f, "TWO", 40, 40, "LINE", 61);
  f.reply("TURN", "g71", 71, { turnLsn: 70 }).reply("TURN", "g72", 72, { turnLsn: 70 }).reply("TURN", "g74", 74, { turnLsn: 73 }); carry(f, "LINE", 60, 60, "TURN", 70, 1);
  remove(f);
  expect(marked(f, "KEPT"), "SETUP the first mark, and the later reply").toEqual([20, 30]);
  expect(marked(f, "TWO"), "ONE STEP, A RECEIPT").toEqual([40]);
  expect(marked(f, "THREE"), "TWO STEPS, A RECEIPT").toEqual([50]);
  expect(marked(f, "LINE"), "TWO STEPS, A LINE, never the owner's").toEqual([60]);
  expect(marked(f, "TURN"), "THREE STEPS, A TURN, and the next one begun before the delete").toEqual([71, 72, 74]);
});

it("ends when two chats carry each other", () => {
  const f = fixture();
  f.reply("KEPT", "g60", 60).reply("OTHER", "g50", 50).reply("OTHER", "g70", 70);
  carry(f, "KEPT", 20, 20, "OTHER", 50); carry(f, "OTHER", 50, 50, "KEPT", 60); carry(f, "KEPT", 60, 60, "OTHER", 70);
  carry(f, "OTHER", 70, 70, "KEPT", 20); carry(f, "OTHER", 50, 70, "KEPT", 60);
  // and by receipts, both ways
  f.source("s-k60", "s-bot", { thread: "KEPT", message: "g60" }).source("s-o50", "s-bot", { thread: "OTHER", message: "g50" });
  cite(f, "b-o50", "OTHER", 50, "s-k60"); cite(f, "b-k60", "KEPT", 60, "s-o50");
  remove(f);
  expect(marked(f, "OTHER")).toEqual([50, 70]);
  expect(marked(f, "KEPT"), "each once, the reply between them too").toEqual([20, 30, 60]);
});

it("the later lines of the same chat take the mark, and what rests on them; a line before the first marked one does not, nor its hand-off prompt", () => {
  const f = fixture();
  f.reply("KEPT", "g25", 25); carry(f, "KEPT", 20, 20, "KEPT", 25); f.source("s-kept", "s-bot", { thread: "KEPT", message: "g20" }); cite(f, "b-same", "KEPT", 30, "s-kept");
  f.reply("OTHER", "g40", 40); carry(f, "KEPT", 30, 30, "OTHER", 40);
  f.reply("OTHER", "g45", 45); carry(f, "KEPT", 20, 20, "OTHER", 45);
  f.message("TAKER", "h50", "user", { handoffOf: { threadId: "KEPT", messageId: "g30" } }).lineage("TAKER", "h50", 50); carry(f, "KEPT", 30, 30, "TAKER", 50);
  f.reply("KEPT", "g10", 10).message("TAKER", "h15", "user", { handoffOf: { threadId: "KEPT", messageId: "g10" } }).lineage("TAKER", "h15", 15); carry(f, "KEPT", 10, 10, "TAKER", 15);
  remove(f);
  expect(marked(f, "OTHER"), "WHAT CARRIES A MARKED LINE").toEqual([40, 45]);
  expect(marked(f, "KEPT"), "DOWN THE SAME CHAT, not before").toEqual([20, 25, 30]);
  expect(marked(f, "TAKER"), "A HAND-OFF from the marked line on, not one before it").toEqual([50]);
});

it("a line written later in another chat from a marked line takes the mark, one from an earlier line does not; in the same chat only one of a turn that ran at the delete", () => {
  const f = fixture();
  f.reply("KEPT", "g10", 10).source("s-kept", "s-bot", { thread: "KEPT", message: "g20" }).source("s-next", "s-bot", { thread: "KEPT", message: "g30" });
  cite(f, "b-late", "LATE", 65, "s-kept"); cite(f, "b-next", "LATE", 66, "s-next");
  remove(f);
  const late = (thread: string, lsn: number, refs: Parameters<typeof inheritMarks>[2], ranges: Parameters<typeof inheritMarks>[3] = []) => stored(thread, lsn, began + 9) && inheritMarks(f.db, { kind: "line", threadId: thread, lsn }, refs, ranges);
  const began = Number(f.db.prepare("SELECT until_turn_lsn AS u FROM memory_deny_range WHERE thread_id='KEPT'").get()!.u);
  const stored = (thread: string, lsn: number, turnLsn: number) => f.reply(thread, `n${lsn}`, lsn, { turnLsn });
  const receipt = (bundleId: string) => ({ kind: "receipt" as const, bundleId, lsn: 1, scopeIds: [] });
  late("LATE", 61, [], [{ threadId: "KEPT", from: 20, to: 20 }]);
  late("LATE", 62, [], [{ threadId: "KEPT", from: 15, to: 30 }]);
  late("LATE", 63, [], [{ threadId: "KEPT", from: 30, to: 30 }]);
  late("CLEAN", 60, [], [{ threadId: "KEPT", from: 10, to: 10 }]);
  for (const lsn of [64, 65, 66]) stored("LATE", lsn, 25);
  inheritMarks(f.db, { kind: "turn", threadId: "LATE", lsn: 25, line: 64, holdFrom: 64 }, [], [{ threadId: "KEPT", from: 20, to: 30 }]);
  // a turn that was running at the deletion, its receipt
  for (const [line, bundle] of [[65, "b-late"], [66, "b-next"]] as const) inheritMarks(f.db, { kind: "turn", threadId: "LATE", lsn: 25, line, holdFrom: line }, [receipt(bundle)]);
  late("KEPT", 67, [receipt("b-late")], [{ threadId: "KEPT", from: 20, to: 20 }]);
  for (const [line, lsn] of [[began + 1, 25], [began + 4, began + 3]] as const) stored("KEPT", line, lsn) && inheritMarks(f.db, { kind: "turn", threadId: "KEPT", lsn, line, holdFrom: line }, [], [{ threadId: "KEPT", from: 10, to: 10 }]);
  expect(marked(f, "LATE")).toEqual([61, 62, 63, 64, 65, 66]);
  expect(marked(f, "CLEAN"), "FROM THE LINE BEFORE").toEqual([]);
  expect(marked(f, "KEPT"), "THE RUNNING TURN'S LINE, not one begun later").toEqual([20, 30, began + 1]);
  // the chain goes on at the write
  late("AFTER", 70, [], [{ threadId: "LATE", from: 61, to: 61 }]);
  expect(marked(f, "AFTER")).toEqual([70]);
});

it("a reply elsewhere that carries only lines before the first marked one stays clean; one that carries those between two marked ones does not", () => {
  const f = fixture();
  f.reply("KEPT", "g24", 24); cite(f, "b-second", "KEPT", 24, "s-gone"); f.reply("KEPT", "g21", 21).reply("KEPT", "g23", 23);
  f.reply("OTHER", "g40", 40); carry(f, "KEPT", 21, 23, "OTHER", 40);
  f.reply("KEPT", "g11", 11).reply("KEPT", "g13", 13).reply("CLEAN", "g41", 41); carry(f, "KEPT", 11, 13, "CLEAN", 41);
  remove(f);
  expect(marked(f, "KEPT"), "SETUP").toEqual([20, 21, 23, 24, 30]);
  expect(marked(f, "OTHER")).toEqual([40]);
  expect(marked(f, "CLEAN")).toEqual([]);
});

it("a turn that began after the deletion and reads the room of a marked line keeps its reply; one that ran when it was marked does not", () => {
  const f = fixture();
  remove(f);
  const mark = Number(f.db.prepare("SELECT max(started_lsn) AS l FROM memory_revoke_jobs").get()!.l);
  const turn = (began: number, line: number) => f.reply("READER", `n${line}`, line, { turnLsn: began }) && inheritMarks(f.db, { kind: "turn", threadId: "READER", lsn: began, line, holdFrom: line }, [], [{ threadId: "KEPT", from: Number.MIN_SAFE_INTEGER, to: 30 }]);
  turn(mark - 1, mark + 1); turn(mark + 2, mark + 3);
  expect(marked(f, "READER"), "THE RUNNING TURN only").toEqual([mark + 1]);
});

for (const at of [20, 30]) it(`a message elsewhere whose stored text is damaged does not stop the deletion (it carries line ${at})`, () => {
  const f = fixture();
  f.reply("OTHER", "g40", 40); carry(f, "KEPT", at, at, "OTHER", 40);
  f.db.exec("UPDATE messages SET json='{bad' WHERE id='g40'");
  expect(() => remove(f)).not.toThrow();
  expect(marked(f, "KEPT")).toEqual([20, 30]);
});
