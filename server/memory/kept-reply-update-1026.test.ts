// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// KEPTREPLYUPDATE (MAIN r387): the marks 1.0.25 left on a room's kept replies still bind the room's bots after the kept-chat repair moved them
// (deleted-chat-reply.ts MOVED_MARK). The old walk no longer runs, so its rows are written with its writers, as
// in s2rest-repair-1026.test.ts; the real 1.0.25 program makes them in server/kept-reply-update-1026-api.test.ts. Fixture data only.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import type { Message } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { DELETED_CHAT_REPLY, deletedChatRepliesKeptFrom, deletedChatReplyAuthorSql } from "./deleted-chat-reply.ts";
import { denyLookup, memoryLookup } from "./deny-read.ts";
import { ensureBotScope } from "./lessons.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { memoryRefKey } from "./lineage-types.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { writeLine, writeRange } from "./revoke-marker.ts";
import { downgradeMemorySchema } from "./schema.ts";
import { CONTENT, MEMBER } from "./testing/writetime-fixture.ts";

const db = database;
const OWNER_LINES = [3, 7];
beforeEach(() => {
  stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
});
afterEach(() => { stopMemoryRevocation(); closeDatabase(); });

/** `t`: an owner line, then replies `t0`..`t9`, each of a turn of its own, `t3` and `t7` lines of the owner; `room`: each reply names its bot. */
function chat(t: string, room: boolean): void {
  transaction(() => {
    appendMessage(t, { id: t, at: 1, role: "user", kind: "text", text: t });
    for (let i = 0; i < 10; i++) {
      if (OWNER_LINES.includes(i)) { appendMessage(t, { id: `${t}${i}`, at: 2 + i, role: "user", kind: "text", text: `${t}${i}`, parentId: `${t}${i - 1}` } as never); continue; }
      const turn = openTurnLineage(db(), { threadId: t, turnId: `${t}${i}` });
      try { appendMessage(t, { id: `${t}${i}`, at: 2 + i, role: "bot", kind: "text", text: `${t}${i}`, parentId: i ? `${t}${i - 1}` : t, ...(room ? { from: { botId: "writer" } } : {}) } as never); } finally { closeTurnLineage(turn); }
    }
  });
}
const at = (t: string, i: number) => Number(db().prepare("SELECT lsn FROM memory_line_lineage WHERE message_id=?").get(`${t}${i}`)!.lsn);
const ids = (t: string) => [t, ...Array.from({ length: 10 }, (_, i) => `${t}${i}`)];
const keptFrom = (t: string, own: string | null = null) => [...deletedChatRepliesKeptFrom(db(), own, t, ids(t))].sort();
/** The replies a full mark withholds from a content reader: what 1.0.25 reads for a room's bots. */
const full = (t: string) => [...denyLookup(db(), { threadId: t, lines: ids(t).map((messageId, n) => ({ messageId, author: n && !OWNER_LINES.includes(n - 1) ? "generated" as const : "owner" as const })) }, CONTENT)].filter(([, verdict]) => verdict.state === "withheld").map(([id]) => id).sort();
const reopen = async () => { stopMemoryRevocation(); closeDatabase(); wakeMemoryRevocation(db, { pauseMs: 1 }); await memoryRevocationIdle(); };
const update = async () => { downgradeMemorySchema(db(), 15); await reopen(); };
const moved = (t: string) => Number(db().prepare("SELECT (SELECT count(*) FROM memory_deny_point WHERE thread_id=?1 AND revoke_id=-2)+(SELECT count(*) FROM memory_deny_range WHERE thread_id=?1 AND revoke_id=-2) AS n").get(t)!.n);
/** As the real 1.0.25 leaves it: a point and a range from the owner's line whose turn read the deleted chat, over the replies of turns begun
 * before the delete (the reply that repeats it has no point of its own); and a point at a reply elsewhere. */
const deletedBefore = (t: string) => transaction(() => { writeLine(db(), 100, t, at(t, 3), "delete-conversation"); writeRange(db(), 100, t, at(t, 3), at(t, 5) + 1, "delete-conversation"); writeLine(db(), 100, t, at(t, 8), "delete-conversation"); });

it("keeps from a room's bots exactly the replies 1.0.25 kept from them, the one that wrote them included; the owner sees them", async () => {
  chat("r", true); chat("d", false); chat("p", true);
  for (const t of ["r", "d"]) deletedBefore(t);
  const before = full("r");
  expect(before, "SETUP a point and a range").toEqual(["r4", "r5", "r6", "r8"]);
  await update();
  expect(full("r"), "SETUP the repair moved the marks").toEqual([]);
  expect(keptFrom("r"), "A ROOM'S BOTS").toEqual(before);
  expect(keptFrom("r", "other"), "ANOTHER BOT").toEqual(before);
  expect(keptFrom("r", "writer"), "ITS OWN").toEqual(before);
  expect(full("d"), "THE BOT'S OWN CHAT").toEqual([]);
  expect(keptFrom("p"), "AN ORDINARY ROOM").toEqual([]);
});

it("another person's reader and a mark with a cause of its own keep their verdicts", async () => {
  chat("r", true); deletedBefore("r");
  transaction(() => writeLine(db(), 101, "r", at("r", 9), "forget"));
  await update();
  expect(full("r"), "A FORGET stays a full mark").toEqual(["r9"]);
  const verdicts = denyLookup(db(), { threadId: "r", lines: ids("r").map(messageId => ({ messageId, author: "generated" as const })) }, MEMBER);
  for (const id of ["r4", "r5", "r6", "r8", "r9"]) expect(verdicts.get(id)!.state, `A ROOM WITH ANOTHER PERSON, ${id}`).toBe("withheld");
  expect(verdicts.get("r1")!.state).toBe("shown");
});

it("keeps nothing back for an audience-only mark: 1.0.25 never bound a room's bots by it, merged or not", async () => {
  chat("r", true);
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  transaction(() => { writeLine(db(), 200, "r", at("r", 3), "receipt-revoked"); for (let n = 0; n < 70; n++) writeRange(db(), 200, "r", at("r", 0) - n, at("r", 8), "receipt-revoked"); });
  await update();
  expect(moved("r"), "SETUP a merged row under -2").toBe(1);
  expect(keptFrom("r")).toEqual([]);
});

it("a later merge of audience-only ranges leaves the moved marks in force and as wide as they were", async () => {
  chat("r", true); deletedBefore("r");
  await update();
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  transaction(() => { for (let n = 0; n < 70; n++) writeRange(db(), 200, "r", at("r", 0) - n, at("r", 8), "receipt-revoked"); });
  expect(Number(db().prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='r' AND revoke_id=200").get()!.n), "SETUP the merge ran").toBeLessThan(64);
  expect(keptFrom("r"), "AFTER THE MERGE").toEqual(["r4", "r5", "r6", "r8"]);
});

for (const first of ["the moved mark", "the ordinary span"] as const) it(`a moved mark and a LONGER ordinary span on the same line stay two spans, whichever is there first (${first})`, async () => {
  chat("r", true);
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  const line = () => at("r", 3), spans = () => db().prepare("SELECT until_turn_lsn AS u,reason FROM memory_deny_range WHERE thread_id='r' AND from_lsn=? ORDER BY u").all(line());
  // 70 ordinary audience-only spans; the longest of them, and the merged row, start at the moved mark's own line
  const ordinary = () => transaction(() => { for (let n = 0; n < 70; n++) writeRange(db(), 200, "r", line() + n, at("r", 9) + 1, "receipt-revoked"); });
  if (first === "the ordinary span") { ordinary(); deletedBefore("r"); await update(); } else { deletedBefore("r"); await update(); ordinary(); ordinary(); }
  expect(spans(), "TWO SPANS, each with its own end").toEqual([{ u: at("r", 5) + 1, reason: "delete-conversation" }, { u: at("r", 9) + 1, reason: "coalesced-audience" }]);
  expect(keptFrom("r"), "WHAT THE ROOM'S BOTS SEE is unchanged").toEqual(["r4", "r5", "r6", "r8"]);
  expect(full("r"), "NO full mark comes of it").toEqual([]);
  const member = denyLookup(db(), { threadId: "r", lines: [{ messageId: "r9", author: "generated" }] }, MEMBER);
  expect(member.get("r9")!.state, "THE ORDINARY SPAN still binds another person's reader").toBe("withheld");
});

it("a moved mark that keeps a row of its own does not use up the content reader's range limit: a later, clean reply stays shown beside 255 Forgets", async () => {
  chat("r", true); deletedBefore("r");
  await update();
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  // each Forget keeps a row of its own; they bind the first replies only
  transaction(() => { writeRange(db(), 200, "r", at("r", 0), at("r", 1), "receipt-revoked"); for (let n = 0; n < 255; n++) writeRange(db(), 300 + n, "r", at("r", 0) - 1, at("r", 0), "forget"); });
  expect(Number(db().prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='r'").get()!.n), "SETUP over the limit only with the audience-only rows").toBe(257);
  const read = (id: string) => denyLookup(db(), { threadId: "r", lines: [{ messageId: id, author: "generated" }] }, CONTENT).get(id)!.state;
  expect(read("r9"), "A LATER, CLEAN REPLY").toBe("shown");
  expect(read("r0"), "A FORGOTTEN ONE").toBe("withheld");
  expect(keptFrom("r"), "THE KEPT REPLIES").toEqual(["r4", "r5", "r6", "r8"]);
});

for (const made of ["moved by the repair", "written by this build"] as const) for (const to of [15, 13] as const) it(`the step back to format ${to} makes the marks bind every reader again, and the next update takes that back (${made})`, async () => {
  chat("r", true); chat("d", false); chat("p", true);
  const kept = ["r4", "r5", "r6", "r8"], audience = () => transaction(() => {
    db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
    writeRange(db(), 200, "p", at("p", 0), at("p", 8), "receipt-revoked");
  });
  if (made === "moved by the repair") { for (const t of ["r", "d"]) deletedBefore(t); await update(); audience(); }
  else {
    audience();
    transaction(() => { for (const t of ["r", "d"]) { for (const n of [4, 8]) writeLine(db(), 200, t, at(t, n), DELETED_CHAT_REPLY); writeRange(db(), -2, t, at(t, 4), at(t, 6), DELETED_CHAT_REPLY); } });
  }
  expect([full("r"), full("d")], "SETUP the owner's readers skip the marks").toEqual([[], []]);
  expect(keptFrom("r"), "SETUP the room's bots do not").toEqual(kept);
  const held = keptFrom("d");
  downgradeMemorySchema(db(), to);
  if (to === 13) {
    const lines = (t: string) => db().prepare(`SELECT DISTINCT a.message_id AS id FROM memory_deny_line l JOIN memory_thread_no n ON n.thread_id=l.thread_id JOIN memory_line_lineage a ON a.thread_no=n.no AND a.lsn=l.lsn
      WHERE l.thread_id=? AND l.revoke_id<>-2 AND l.revoke_id NOT IN (SELECT revoke_id FROM memory_revoke_audience) ORDER BY 1`).all(t).map(row => String(row.id)).filter(id => !OWNER_LINES.some(n => id === `${t}${n}`));
    expect([lines("r"), lines("d"), lines("p")], "THE OLDER BUILD'S LINE MARKS").toEqual([kept, held, []]);
  } else expect([full("r"), full("d"), full("p")], "WHAT 1.0.25 HOLDS BACK").toEqual([kept, held, []]);
  await reopen();
  expect([full("r"), full("d")], "UPDATED AGAIN: the owner's readers skip the marks").toEqual([[], []]);
  expect([keptFrom("r"), keptFrom("d"), keptFrom("p")], "UPDATED AGAIN: the room's bots do not").toEqual([kept, held, []]);
  downgradeMemorySchema(db(), 15);
  expect([full("r"), full("d"), full("p")], "BACK A SECOND TIME").toEqual([kept, held, []]);
  expect(Number(db().prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE root LIKE '%step-back%'").get()!.n), "ONE REVOKE for both").toBe(1);
});

/** One more line, in a turn of its own when a bot wrote it. */
const extra = (t: string, id: string, role: "user" | "bot", more: Partial<Message> = {}) => {
  const turn = role === "bot" ? openTurnLineage(db(), { threadId: t, turnId: id }) : undefined;
  try { appendMessage(t, { id, at: 50, role, kind: "text", text: id, ...more } as never); } finally { if (turn) closeTurnLineage(turn); }
};
const lsnOf = (id: string) => Number(db().prepare("SELECT lsn FROM memory_line_lineage WHERE message_id=?").get(id)!.lsn);
const owner = (t: string, id: string) => denyLookup(db(), { threadId: t, lines: [{ messageId: id, author: "generated" }] }, CONTENT).get(id)!.state;
/** A memory taken from one line. */
function capture(t: string, id: string) {
  const scope = ensureBotScope(db(), "garden");
  db().prepare("INSERT INTO memory_sources VALUES(?,?,?,?,NULL,1,?,'text','bot','recorded',NULL,'active')").run(id, scope, t, id, id);
  db().prepare("INSERT INTO memory_source_versions VALUES(?,1,?,?,1)").run(id, id, JSON.stringify({ text: "words" }));
  db().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact','words','owner-statement','active',0,1,NULL,NULL,1)").run(id, scope);
  db().prepare("INSERT INTO memory_evidence VALUES(?,1,?,1,0,5)").run(id, id);
  return { kind: "record", id, version: 1 } as const;
}
const memory = (ref: ReturnType<typeof capture>) => memoryLookup(db(), [ref], CONTENT).get(memoryRefKey(ref))!.state;

it("a step back and a second update give the owner back a copy of a kept reply, one on a version not shown, and memories taken from kept replies", async () => {
  chat("r", true); chat("c", false);
  extra("c", "copy", "bot", { parentId: "c9", copyOf: { threadId: "r", messageIds: ["r5"] } } as never);
  extra("r", "r8b", "bot", { parentId: "r7", from: { botId: "writer" } } as never); // r8 and r9 are now a version not shown; the switch keeps r9 back on its own
  const taken = [capture("r", "r4"), capture("r", "r5")], forgotten = capture("r", "r1");
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  transaction(() => { for (const n of [4, 8]) writeLine(db(), 200, "r", at("r", n), DELETED_CHAT_REPLY); writeRange(db(), -2, "r", at("r", 4), at("r", 6), DELETED_CHAT_REPLY); writeLine(db(), 200, "c", lsnOf("copy"), DELETED_CHAT_REPLY); writeLine(db(), 300, "r", at("r", 1), "forget"); });
  const seen = () => ({ kept: full("r"), copy: owner("c", "copy"), memories: taken.map(memory), forgotten: [owner("r", "r1"), memory(forgotten)] });
  const before = seen();
  expect(before, "SETUP before the step back").toEqual({ kept: ["r1", "r9"], copy: "shown", memories: ["shown", "shown"], forgotten: ["withheld", "withheld"] });
  const bots = () => [keptFrom("r"), [...deletedChatRepliesKeptFrom(db(), null, "c", ["copy"])]], held = bots();
  expect(held, "SETUP what bots are not handed").toEqual([["r4", "r5", "r6", "r8"], ["copy"]]);
  downgradeMemorySchema(db(), 15);
  expect(seen(), "ON THE OLDER BUILD").toEqual({ kept: ["r1", "r4", "r5", "r6", "r8", "r9"], copy: "withheld", memories: ["withheld", "withheld"], forgotten: ["withheld", "withheld"] });
  expect(db().prepare("SELECT count(*) AS n FROM memory_deny_point WHERE reason=? OR revoke_id=-2").get(DELETED_CHAT_REPLY)!.n, "no mark of the newer form is left beside the full one").toBe(0);
  await reopen();
  expect(seen(), "UPDATED AGAIN").toEqual(before);
  expect(bots(), "UPDATED AGAIN: the bots").toEqual(held);
});

it("a mark the older build added under the step back's revoke goes back to the owner too, and a memory taken there stays withheld", async () => {
  chat("r", true); const later = capture("r", "r9");
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  transaction(() => writeLine(db(), 200, "r", at("r", 4), DELETED_CHAT_REPLY));
  downgradeMemorySchema(db(), 15);
  const own = Number(db().prepare("SELECT max(revoke_id) AS r FROM memory_revoke_jobs").get()!.r);
  transaction(() => writeLine(db(), own, "r", at("r", 9), "deleted-chat-step-back"));
  await reopen();
  expect([full("r"), keptFrom("r"), memory(later)]).toEqual([[], ["r4", "r9"], "withheld"]);
});

for (const [made, reply] of [["a point", "r8"], ["a range", "r5"]] as const) it(`a new copy of a kept reply, made after the update, is kept from bots as well (${made})`, async () => {
  chat("r", true); chat("d", false); deletedBefore("r");
  await update();
  const copy = (id: string, of: string) => { extra("d", id, "bot", { copyOf: { threadId: "r", messageIds: [of] } } as never); return [...deletedChatRepliesKeptFrom(db(), null, "d", [id])]; };
  expect(keptFrom("r"), "SETUP the reply is kept").toContain(reply);
  expect(copy("marked", reply), "THE NEW COPY").toEqual(["marked"]);
  expect([copy("clean", "r9"), copy("owners", "r3")], "copies of a clean reply and of the owner's own line").toEqual([[], []]);
  extra("d", "next", "bot");
  expect([...deletedChatRepliesKeptFrom(db(), null, "d", ["next"])], "an answer of a later turn").toEqual([]);
});

it("the reads of the kept replies seek the chat's own marks, never the whole table", () => {
  const plan = db().prepare(`EXPLAIN QUERY PLAN SELECT j.value AS id,${deletedChatReplyAuthorSql("?1", "j.value")} AS author FROM json_each(?2) j`).all("r", "[]").map(row => String(row.detail));
  const marks = plan.filter(line => line.includes("memory_deny_"));
  expect(marks.length, plan.join("\n")).toBeGreaterThanOrEqual(3);
  for (const line of marks) expect(line, plan.join("\n")).toMatch(/^SEARCH memory_deny_(point|range) .*thread_id=\?/);
});
