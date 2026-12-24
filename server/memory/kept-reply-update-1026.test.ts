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
import { removeTempDirSync } from "../testing/cleanup.ts";
import { deletedChatRepliesKeptFrom, deletedChatReplyAuthorSql } from "./deleted-chat-reply.ts";
import { denyLookup } from "./deny-read.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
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

it("the reads of the kept replies seek the chat's own marks, never the whole table", () => {
  const plan = db().prepare(`EXPLAIN QUERY PLAN SELECT j.value AS id,${deletedChatReplyAuthorSql("?1", "j.value")} AS author FROM json_each(?2) j`).all("r", "[]").map(row => String(row.detail));
  const marks = plan.filter(line => line.includes("memory_deny_"));
  expect(marks.length, plan.join("\n")).toBeGreaterThanOrEqual(3);
  for (const line of marks) expect(line, plan.join("\n")).toMatch(/^SEARCH memory_deny_(point|range) .*thread_id=\?/);
});
