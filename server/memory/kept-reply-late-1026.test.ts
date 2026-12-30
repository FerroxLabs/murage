// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (deleted-chat-reply.ts) after the deletion: a reply written later takes the same mark at its write, and each place that puts a stored line
// into a chat's prompt asks one rule. The whole program is in server/dr-abcd.test.ts and server/dr-more.test.ts. Fixture data only.
import { mkdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { promptQuoteTargets } from "../prompt-quotes.ts";
import { ROOM_REPLY_CHECKING, ROOM_REPLY_WITHHELD } from "../room-context.ts";
import type { Message } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { voiceRowsShown } from "../voice/voice-shown.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { deletedChatRepliesKeptFrom, repliesKeptFromChat } from "./deleted-chat-reply.ts";
import { denyLookup } from "./deny-read.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { addTurnParents, closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { commitRevoke } from "./revoke-commit.ts";
import { CONTENT, MEMBER } from "./testing/writetime-fixture.ts";
import { type TurnReplayInputs, turnReplayInputs } from "./turn-replay-inputs.ts";

const db = database;
const roster = { bots: [{ id: "worker", threadId: "gone", tasks: [{ threadId: "work" }] }, { id: "asker", threadId: "asks" }], groups: [{ id: "room", threadId: "room", memberIds: ["worker", "asker"] }],
  threadHolder: (id: string) => id === "room" ? { kind: "group" as const, id: "room" } : id === "asks" ? { kind: "bot" as const, id: "asker" } : id === "work" || id === "gone" ? { kind: "bot" as const, id: "worker" } : null };
beforeEach(() => {
  stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
  setMemoryCaptureRoster(() => roster as never); leaf.clear();
});
afterEach(() => { setMemoryCaptureRoster(null as never); stopMemoryRevocation(); closeDatabase(); });

let clock = 1;
const leaf = new Map<string, string>();
const line = (t: string, id: string, role: "user" | "bot", extra: Record<string, unknown> = {}): Message => { const row = { id, at: clock++, role, kind: "text", text: `words of ${id}`, ...(role === "bot" ? { provenance: "provider" } : {}), ...(leaf.has(t) ? { parentId: leaf.get(t) } : {}), ...extra } as Message; leaf.set(t, id); transaction(() => appendMessage(t, row as never)); return row; };
const goneLine = { kind: "line" as const, threadId: "gone", messageId: "g1" };
/** A turn of `t` that was handed the line `g1` of the chat `gone`; `then` runs before it answers. */
const answer = (t: string, id: string, extra: Record<string, unknown> = {}, then?: () => void, refs = [goneLine]) => {
  const turn = openTurnLineage(db(), { threadId: t, turnId: `turn-${id}` });
  try { if (refs.length) addTurnParents(turn, refs); then?.(); return line(t, id, "bot", extra); } finally { closeTurnLineage(turn); }
};
const teach = () => { line("gone", "g0", "user"); line("gone", "g1", "bot"); };
const remove = () => transaction(() => commitRevoke(db(), { kind: "thread", threadId: "gone", cause: "delete-conversation" }));
const n = (sql: string, ...args: string[]) => Number(db().prepare(sql).get(...args)!.n);
/** How many lines of a chat no bot is handed, by the readers' own rule. */
const marks = (t: string) => deletedChatRepliesKeptFrom(db(), null, t, db().prepare("SELECT l.message_id AS id FROM memory_line_lineage l JOIN memory_thread_no n ON n.no=l.thread_no WHERE n.thread_id=?").all(t).map(row => String(row.id))).size;
const jobs = () => n("SELECT count(*) AS n FROM memory_revoke_jobs");
const state = (t: string, id: string, reader: typeof CONTENT) => denyLookup(db(), { threadId: t, lines: [{ messageId: id, author: "generated" }] }, reader).get(id)!.state;
const replay = (t: string, botId: string, rows: Message[]) => (turnReplayInputs as (args: unknown) => TurnReplayInputs)({ store: { activeTextLines: () => ({ messages: rows, hasMore: false, exact: true }) }, threadId: t, botId, routeHasTools: true,
  externalUpdates: undefined, floor: null, projectCardRun: false, skip: new Set<string>(), replayOptions: { maxBytes: 1_000_000 } }).replayedMessages.map(m => m.id);

for (const place of ["work", "room"]) it(`a reply finished after the chat was deleted takes one audience-only mark at its write (${place})`, () => {
  teach(); line(place, "ask", "user");
  let opened = 0;
  answer(place, "late", {}, () => { remove(); expect(marks(place), "SETUP nothing to mark at the delete").toBe(0); opened = jobs(); });
  answer(place, "clean", {}, undefined, []);
  expect(marks(place), "ONE MARK, on the late reply").toBe(1);
  expect(jobs() - opened, "ONE revoke was opened for it").toBe(1);
  expect(state(place, "late", MEMBER), "ANOTHER READER").toBe("withheld");
  expect(state(place, "late", CONTENT), "THE OWNER'S CONTENT").toBe("shown");
  expect(state(place, "clean", MEMBER), "A CLEAN REPLY").toBe("shown");
  expect([...repliesKeptFromChat(db(), place, [{ id: "ask", role: "user" }, { id: "late", role: "bot" }, { id: "clean", role: "bot" }])], "NO BOT IS HANDED IT, in its own chat or a room").toEqual(["late"]);
  expect(n("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state<>'done'"), "NOTHING IS OWED").toBe(0);
});

it("a reply that rests on no deleted chat takes no mark, whatever else was deleted", () => {
  teach(); line("other", "o1", "bot"); remove();
  const before = jobs();
  answer("work", "fine", {}, undefined, [{ kind: "line", threadId: "other", messageId: "o1" }]);
  expect([marks("work"), jobs() - before]).toEqual([0, 0]);
});

/** The asker's chat: its own reply, a hand-off's copy made with the deleted chat's words, an ordinary copy, and an answer that quotes the first. */
const handOff = () => {
  teach();
  const words = answer("work", "w1"), clean = answer("work", "w2", {}, undefined, []);
  const copy = (id: string, of: Message) => line("asks", id, "bot", { from: { botId: "worker" }, copyOf: { threadId: "work", messageIds: [of.id] } });
  const rows = [line("asks", "a0", "user"), answer("asks", "a1", {}, undefined, []), copy("c1", words), copy("c2", clean)];
  rows.push(line("asks", "a2", "user", { replyToId: "c1" }));
  return { rows, own: [words, clean] };
};

it("a hand-off's copy leaves the asker's replay and its quotes; so do the reply itself in the worker's chat and what came later in both; the earlier replies and one asked after the delete stay", () => {
  const { rows, own } = handOff();
  expect(replay("asks", "asker", rows), "SETUP before the delete").toEqual(["a0", "a1", "c1", "c2", "a2"]);
  remove();
  expect(marks("asks"), "SETUP the copy is marked, and the later one").toBe(2);
  rows.push(line("asks", "a3", "user"), answer("asks", "a4", {}, undefined, [])); own.push(line("work", "w3", "user"), answer("work", "w4", {}, undefined, []));
  expect(replay("asks", "asker", rows), "THE ASKER").toEqual(["a0", "a1", "a2", "a3", "a4"]);
  expect(replay("work", "worker", own), "THE WORKER'S OWN CHAT").toEqual(["w3", "w4"]);
  const quotes = promptQuoteTargets({ messageById: (_t, id) => rows.find(row => row.id === id) }, db(), "asker", "asks", true);
  expect(quotes.get("c1")?.text, "THE QUOTE").not.toContain("words of c1");
  expect(quotes.get("c1")?.text, "THE QUOTE reads as withheld").toContain("withheld");
  rows.push(line("asks", "a5", "user", { replyToId: "a1" }));
  expect(promptQuoteTargets({ messageById: (_t, id) => rows.find(row => row.id === id) }, db(), "asker", "asks", true).get("a1")?.text, "A CLEAN QUOTE").toBe("words of a1");
  expect(state("asks", "c1", CONTENT), "THE OWNER'S CONTENT").toBe("shown");
});

/** The file as the rule reads it, with each statement counted, and `broken` ones failing. */
const watched = (broken?: RegExp) => { const seen: string[] = []; const real = db(); return { seen, file: new Proxy(real, { get: (target, key) => key !== "prepare" ? Reflect.get(target, key, target) : (sql: string) => { seen.push(sql); if (broken?.test(sql)) throw new Error("database is locked"); return target.prepare(sql); } }) as DatabaseSync }; };

it("a failed read keeps back every reply and every prompt another bot wrote, and no line of the owner; the caller goes on", () => {
  const { rows } = handOff(); remove();
  const { file } = watched(/memory_deny_point/);
  expect([...repliesKeptFromChat(file, "asks", rows)]).toEqual(["a1", "c1", "c2"]);
  expect([...repliesKeptFromChat(file, "work", [{ id: "x", role: "bot" }, { id: "y", role: "user" }, { id: "t", role: "user", handoffFrom: "asks" }, { id: "k", role: "user", automation: { kind: "ask" } }])], "A TASK LINE").toEqual(["x", "t", "k"]);
});

it("a quoted reply whose read failed says it is still being checked, never that something was deleted; once read, the kept one says withheld and the clean one its words", () => {
  const { rows } = handOff();
  const quotes = (file: DatabaseSync) => promptQuoteTargets({ messageById: (_t, id) => rows.find(row => row.id === id) }, file, "asker", "asks", true);
  const failing = watched(/^SELECT 1 AS x WHERE EXISTS \(SELECT 1 FROM memory_deny_point/).file;
  for (const [when, act] of [["nothing deleted", () => {}], ["after the delete", remove]] as const) {
    act();
    for (const id of ["a1", "c1"]) expect(quotes(failing).get(id)?.text, `${when} ${id}`).toContain(ROOM_REPLY_CHECKING);
  }
  expect(quotes(db()).get("c1")?.text).toContain(ROOM_REPLY_WITHHELD);
  expect(quotes(db()).get("a1")?.text).toBe("words of a1");
});

it("a memory file from before the marks keeps nothing back", () => {
  const { rows } = handOff();
  db().exec("DROP TABLE memory_deny_point");
  expect([...repliesKeptFromChat(db(), "asks", rows)]).toEqual([]);
});

it("a memory file whose marks carry no reason keeps nothing back, in a chat and in a room", () => {
  const { rows } = handOff();
  db().exec("DROP TABLE memory_deny_point; CREATE TABLE memory_deny_point(thread_id TEXT, lsn INTEGER, revoke_id INTEGER)");
  expect([...repliesKeptFromChat(db(), "asks", rows)]).toEqual([]);
  expect([...deletedChatRepliesKeptFrom(db(), null, "asks", rows.map(row => row.id))]).toEqual([]);
});

/** The task line in the taker's chat: a user line the asker wrote, handed over by one row of the asker's chat. */
for (const when of ["before", "after"]) it(`a task line handed over by a marked row, written ${when} the delete, takes the mark; the owner's own line and ${when === "before" ? "an earlier task" : "another task"} do not`, () => {
  teach(); line("asks", "a0", "user");
  const other = answer("asks", "other", {}, undefined, []), sent = answer("asks", "sent");
  if (when === "after") remove();
  const task = (id: string, of: Message) => line("work", id, "user", { from: { botId: "asker" }, automation: { kind: "delegation" }, handoffFrom: "asks", handoffOf: { threadId: "asks", messageId: of.id } });
  const rows = [line("work", "own", "user"), ...when === "before" ? [task("t2", other), task("t1", sent)] : [task("t1", sent), task("t2", other)]];
  if (when === "before") remove();
  expect(marks("work"), "ONE MARK").toBe(1);
  expect([...repliesKeptFromChat(db(), "work", rows)]).toEqual(["t1"]);
  expect(state("work", "t1", CONTENT), "THE OWNER'S CONTENT").toBe("shown");
});

/** The hand-off's own turn in the taker's chat: opened, asked by the task line, answered, the answer copied to the asker; an ordinary turn after it. */
for (const when of ["at the delete", "late"]) it(`the answer to a marked task line takes the mark ${when}, and its copy${when === "late" ? "; the owner's lines and an answer begun after the delete do not" : " and the next answer; the owner's lines do not"}`, () => {
  teach(); line("asks", "a0", "user"); line("other", "o1", "bot");
  const sent = answer("asks", "sent"), rows = [line("work", "own", "user")];
  const turn = openTurnLineage(db(), { threadId: "work", turnId: "turn-r1" });
  try {
    addTurnParents(turn, [{ kind: "line", threadId: "other", messageId: "o1" }]);
    rows.push(line("work", "t1", "user", { from: { botId: "asker" }, automation: { kind: "delegation" }, handoffFrom: "asks", handoffOf: { threadId: "asks", messageId: sent.id } }));
    if (when === "late") remove();
    rows.push(line("work", "r1", "bot"));
  } finally { closeTurnLineage(turn); }
  const copy = line("asks", "copy", "bot", { from: { botId: "worker" }, copyOf: { threadId: "work", messageIds: ["r1"] } });
  rows.push(line("work", "own2", "user"), answer("work", "r2", {}, undefined, []));
  if (when !== "late") remove();
  expect([...repliesKeptFromChat(db(), "work", rows)], "THE TASK AND ITS ANSWER").toEqual(when === "late" ? ["t1", "r1"] : ["t1", "r1", "r2"]);
  expect([...repliesKeptFromChat(db(), "asks", [copy])], "THE COPY").toEqual(["copy"]);
  expect(marks("work"), "one mark each").toBe(when === "late" ? 2 : 3);
  for (const id of ["t1", "r1"]) expect(state("work", id, CONTENT), "THE OWNER'S CONTENT").toBe("shown");
});

/** Two ways a line comes late: a worker's answer that lands in the asker's chat, and a turn of the chat itself that was still running. */
for (const way of ["a worker's answer", "the chat's own older turn"]) it(`a reply asked after the delete stays free when ${way} lands before it is written; the late line, and nothing else, is kept`, () => {
  teach(); line("asks", "a0", "user"); line("work", "own", "user");
  const older = openTurnLineage(db(), { threadId: way === "a worker's answer" ? "work" : "asks", turnId: "turn-older" });
  addTurnParents(older, [goneLine]);
  remove();
  line("asks", "a1", "user");
  const newer = openTurnLineage(db(), { threadId: "asks", turnId: "turn-newer" });
  if (way === "a worker's answer") { const done = line("work", "late", "bot"); closeTurnLineage(older); line("asks", "kept", "bot", { from: { botId: "worker" }, copyOf: { threadId: "work", messageIds: [done.id] } }); }
  else { line("asks", "kept", "bot", { turnId: "turn-older" }); closeTurnLineage(older); }
  line("asks", "fresh", "bot", { turnId: "turn-newer" }); closeTurnLineage(newer);
  answer("asks", "next", {}, undefined, []);
  expect([...repliesKeptFromChat(db(), "asks", ["a1", "kept", "fresh", "next"].map(id => ({ id, role: id === "a1" ? "user" : "bot" })))]).toEqual(["kept"]);
});

it("the answer of a turn begun after the delete stays, though a marked copy lands in its chat first", () => {
  teach(); line("asks", "a0", "user"); line("work", "w0", "user");
  const older = openTurnLineage(db(), { threadId: "work", turnId: "turn-old" });
  addTurnParents(older, [goneLine]); remove();
  line("asks", "a1", "user");
  const newer = openTurnLineage(db(), { threadId: "asks", turnId: "turn-new" });
  let copy: Message, fresh: Message;
  try {
    try { line("work", "r1", "bot"); } finally { closeTurnLineage(older); }
    copy = line("asks", "copy", "bot", { from: { botId: "worker" }, copyOf: { threadId: "work", messageIds: ["r1"] } });
    fresh = line("asks", "fresh", "bot");
  } finally { closeTurnLineage(newer); }
  const next = answer("asks", "next", {}, undefined, []);
  expect([...repliesKeptFromChat(db(), "work", [{ id: "r1", role: "bot" }])], "THE LATE ANSWER").toEqual(["r1"]);
  expect([...repliesKeptFromChat(db(), "asks", [copy, fresh, next])], "THE COPY ALONE").toEqual(["copy"]);
});

/** A task handed on AFTER the deletion by a marked line; its turn begins after the deletion too. The next question to the taker has nothing to do with it. */
for (const by of ["a marked line from before", "the late answer of a running turn"]) it(`the answer to a task handed on after the delete by ${by} is kept, and its copy; the next answer stays`, () => {
  teach(); line("asks", "a0", "user"); line("other", "o1", "bot"); line("third", "own", "user");
  if (by === "a marked line from before") { answer("asks", "sent"); remove(); } else answer("asks", "sent", {}, remove);
  expect(marks("asks"), "SETUP the line that hands on is marked").toBe(1);
  const turn = openTurnLineage(db(), { threadId: "third", turnId: "turn-t1" }), rows: Message[] = [];
  try {
    addTurnParents(turn, [{ kind: "line", threadId: "other", messageId: "o1" }]);
    rows.push(line("third", "t1", "user", { from: { botId: "asker" }, automation: { kind: "delegation" }, handoffFrom: "asks", handoffOf: { threadId: "asks", messageId: "sent" } }), line("third", "r1", "bot"));
  } finally { closeTurnLineage(turn); }
  const copy = line("work", "c1", "bot", { from: { botId: "worker" }, copyOf: { threadId: "third", messageIds: ["r1"] } });
  rows.push(line("third", "own2", "user"), answer("third", "r2", {}, undefined, []));
  expect([...repliesKeptFromChat(db(), "third", rows)], "THE TASK AND ITS ANSWER").toEqual(["t1", "r1"]);
  expect([...repliesKeptFromChat(db(), "work", [copy])], "THE COPY").toEqual(["c1"]);
});

for (const marked of ["late", "at the delete"]) it(`a clean copy that lands after a reply marked ${marked} is still handed on`, () => {
  teach(); line("asks", "a0", "user"); line("other", "o1", "bot");
  let late: Message;
  if (marked === "late") late = answer("asks", "late", {}, () => { remove(); });
  else { late = answer("asks", "late"); remove(); }
  const clean = line("asks", "clean", "bot", { from: { botId: "worker" }, copyOf: { threadId: "other", messageIds: ["o1"] } });
  const own = answer("asks", "own", {}, undefined, []);
  expect([...repliesKeptFromChat(db(), "asks", [late, clean, own])], "THE MARKED REPLY ALONE").toEqual(["late"]);
});

it("a voice call speaks from neither a marked reply nor a marked prompt; the owner's lines and a clean reply stay", () => {
  teach(); line("asks", "a0", "user");
  const sent = answer("asks", "sent"), before = [line("work", "own", "user"), answer("work", "clean", {}, undefined, [])];
  const task = line("work", "t1", "user", { from: { botId: "asker" }, automation: { kind: "delegation" }, handoffFrom: "asks", handoffOf: { threadId: "asks", messageId: sent.id } });
  const rows = [...before, task, answer("work", "w1"), line("work", "own2", "user")];
  const spoken = () => voiceRowsShown(db(), "work", rows).map(row => row.id);
  expect(spoken(), "SETUP before the delete").toEqual(["own", "clean", "t1", "w1", "own2"]);
  remove();
  expect(spoken()).toEqual(["own", "clean", "own2"]);
});

/** Marked lines 1 and 3 of a room, so the one between them too; replies elsewhere that carried the line before them, the one between, the third, and one made from that. */
it("the mark goes on from chat to chat over the lines that carry a marked one, and ends where two chats carry each other", () => {
  teach();
  answer("room", "m0", {}, undefined, []); answer("room", "m1"); answer("room", "m2", {}, undefined, []); answer("room", "m3");
  const of = (threadId: string, messageId: string) => [{ kind: "line" as const, threadId, messageId }];
  answer("early", "before", {}, undefined, of("room", "m0")); answer("asks", "first", {}, undefined, []); answer("asks", "between", {}, undefined, of("room", "m2")); answer("asks", "third", {}, undefined, of("room", "m3")); answer("asks", "next", {}, undefined, []);
  answer("work", "on", {}, undefined, of("asks", "third")); answer("asks", "back", {}, undefined, of("work", "on"));
  remove();
  const kept = (t: string, ...ids: string[]) => [...repliesKeptFromChat(db(), t, ids.map(id => ({ id, role: "bot" })))];
  expect(kept("room", "m0", "m1", "m2", "m3")).toEqual(["m1", "m2", "m3"]);
  expect(kept("early", "before"), "THE LINE BEFORE THE FIRST MARK").toEqual([]);
  expect(kept("asks", "first", "between", "third", "next", "back")).toEqual(["between", "third", "next", "back"]);
  expect(kept("work", "on")).toEqual(["on"]);
});

it("a chat that holds no mark is asked with one read; one that does, with the full question", () => {
  const { rows, own } = handOff(); remove();
  line("asks2", "z", "bot");
  const plain = watched(); repliesKeptFromChat(plain.file, "asks2", [{ id: "z", role: "bot" }]);
  expect(plain.seen.filter(sql => !sql.includes("pragma_table_info")).length, "NO MARK").toBe(1);
  plain.seen.length = 0; repliesKeptFromChat(plain.file, "asks2", [{ id: "z", role: "bot" }]);
  expect(plain.seen, "ITS NEXT TURN prepares nothing").toEqual([]);
  expect([...repliesKeptFromChat(plain.file, "asks", rows)], "A MARK").toEqual(["c1", "c2"]);
  expect([...repliesKeptFromChat(plain.file, "work", own)], "ITS WRITER TOO").toEqual(["w1", "w2"]);
});
