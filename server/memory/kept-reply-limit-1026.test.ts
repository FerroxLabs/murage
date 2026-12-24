// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The marks the kept-chat repair moved (deleted-chat-reply.ts MOVED_MARK) never use up the 256 rows a reader takes of a chat's own ranges
// (deny-read.ts RANGE_READ_LIMIT): a clean later reply stays readable however many of them a room holds, each marked reply stays withheld, and
// the limit of the ordinary ranges stays where it was. Fixture data only.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { deletedChatRepliesKeptFrom } from "./deleted-chat-reply.ts";
import { denyLookup, sessionLookup } from "./deny-read.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import type { LineageReader } from "./lineage-types.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { writeLine, writeRange } from "./revoke-marker.ts";
import { downgradeMemorySchema } from "./schema.ts";
import { CONTENT, MEMBER } from "./testing/writetime-fixture.ts";

const db = database;
beforeEach(() => {
  stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
});
afterEach(() => { stopMemoryRevocation(); closeDatabase(); });

/** Replies `from`..`to`-1 of room `r`, each of a turn of its own; an owner line comes before the first. */
function replies(from: number, to: number): void {
  transaction(() => {
    if (!from) appendMessage("r", { id: "ask", at: 0, role: "user", kind: "text", text: "ask" });
    for (let i = from; i < to; i++) {
      const turn = openTurnLineage(db(), { threadId: "r", turnId: `t${i}` });
      const line = { id: `r${i}`, at: 1 + i, role: "bot", kind: "text", text: `reply ${i}`, ...(i ? { parentId: `r${i - 1}` } : { parentId: "ask" }), from: { botId: "writer" } };
      try { appendMessage("r", line as never); } finally { closeTurnLineage(turn); }
    }
  });
}
const lineage = (i: number) => { const row = db().prepare("SELECT lsn,turn_lsn FROM memory_line_lineage WHERE message_id=?").get(`r${i}`)!; return { lsn: Number(row.lsn), turn: Number(row.turn_lsn) }; };
/** A range over reply `i` alone: begun before it, and ended by its own turn. */
const over = (revoke: number, i: number, reason: string) => { const { lsn, turn } = lineage(i); writeRange(db(), revoke, "r", lsn - 1, turn + 1, reason); };
const update = async () => { downgradeMemorySchema(db(), 15); stopMemoryRevocation(); closeDatabase(); wakeMemoryRevocation(db, { pauseMs: 1 }); await memoryRevocationIdle(); };
const count = (where: string) => Number(db().prepare(`SELECT count(*) AS n FROM memory_deny_range WHERE thread_id='r' AND ${where}`).get()!.n);
const MOVED = "revoke_id=-2 AND reason='delete-conversation'";
const verdict = (reader: LineageReader, ...at: number[]) => { const out = denyLookup(db(), { threadId: "r", lines: at.map(i => ({ messageId: `r${i}`, author: "generated" as const })) }, reader); return at.map(i => out.get(`r${i}`)); };
const SHOWN = { state: "shown" };

/** One moved range, one ordinary audience-only range, and `forgets` ranges of a Forget; the last reply is written after all of them. */
async function room(forgets: number): Promise<number> {
  replies(0, forgets + 2);
  transaction(() => over(100, 0, "delete-conversation"));
  await update();
  db().exec("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(200)");
  transaction(() => over(200, 1, "receipt-revoked"));
  transaction(() => { for (let n = 0; n < forgets; n++) over(300, n + 2, "forget"); });
  replies(forgets + 2, forgets + 3);
  expect(count(MOVED), "SETUP one moved range").toBe(1);
  expect(count("revoke_id=300"), "SETUP a range for each forgotten reply").toBe(forgets);
  return forgets + 2;
}

it("ROW257: one moved range beside 256 ordinary ones hides no clean later reply", async () => {
  const clean = await room(255);
  expect(count("1"), "SETUP 257 rows, 256 of them ordinary").toBe(257);
  expect(verdict(CONTENT, clean), "A ROOM'S BOTS").toEqual([SHOWN]);
  expect(verdict(MEMBER, clean), "A ROOM WITH ANOTHER PERSON").toEqual([SHOWN]);
  // nothing marked comes back: the moved one, the ordinary audience-only one (for another person's reader), the first and last forgotten
  expect(verdict(MEMBER, 0, 1, 2, clean - 1).map(v => v!.state)).toEqual(["withheld", "withheld", "withheld", "withheld"]);
  expect([...deletedChatRepliesKeptFrom(db(), null, "r", ["r0", `r${clean}`])]).toEqual(["r0"]);
});

/** 300 replies, each under a moved range of its own, and a clean one after the update. */
async function marked300(): Promise<void> {
  replies(0, 300);
  transaction(() => { for (let i = 0; i < 300; i++) over(100, i, "delete-conversation"); });
  await update();
  replies(300, 301);
  expect(count(MOVED), "SETUP 300 moved ranges").toBe(300);
}

it("ROW300: 300 moved ranges in one room hide no clean later reply, and each marked reply stays withheld", async () => {
  await marked300();
  const marked = Array.from({ length: 300 }, (_, i) => i);
  expect(verdict(CONTENT, 300), "A ROOM'S BOTS").toEqual([SHOWN]);
  expect(verdict(MEMBER, 300), "A ROOM WITH ANOTHER PERSON").toEqual([SHOWN]);
  expect(verdict(MEMBER, ...marked).filter(v => v!.state !== "withheld"), "EACH MARKED REPLY, another person").toEqual([]);
  expect(deletedChatRepliesKeptFrom(db(), null, "r", [...marked, 300].map(i => `r${i}`)).size, "EACH MARKED REPLY, the room's bots").toBe(300);
});

it("ROWOWN: 300 moved ranges leave the bot's own chat and its engine session as they are", async () => {
  await marked300();
  db().prepare("INSERT INTO memory_session_lineage(thread_id,driver_instance,native_session,first_lsn,last_lsn) VALUES('r','d','s',?,?)").run(1, lineage(300).lsn);
  expect(verdict(CONTENT, 5, 300), "ITS REPLIES").toEqual([SHOWN, SHOWN]);
  expect(sessionLookup(db(), { threadId: "r", driverInstance: "d", nativeSession: "s" }, CONTENT), "ITS SESSION").toEqual(SHOWN);
});

it("ROWPOINTS: 300 moved points on one page do not hold the page back", async () => {
  replies(0, 301);
  transaction(() => { for (let i = 0; i < 300; i++) writeLine(db(), 100, "r", lineage(i).lsn, "delete-conversation"); });
  await update();
  const all = Array.from({ length: 301 }, (_, i) => i);
  expect(verdict(CONTENT, ...all).filter(v => v!.state !== "shown"), "ITS OWN CHAT").toEqual([]);
  const member = verdict(MEMBER, ...all).map(v => v!.state);
  expect([member.filter(state => state === "withheld").length, member[300]], "ANOTHER PERSON: 300 withheld, the clean one shown").toEqual([300, "shown"]);
});

it("ROWSAMELINE: 300 ordinary audience-only ranges that start on a moved range's own line merge as before and hide no clean later reply", async () => {
  replies(0, 3);
  transaction(() => over(100, 0, "delete-conversation"));
  await update();
  for (let n = 0; n < 300; n++) { db().prepare("INSERT OR IGNORE INTO memory_revoke_audience(revoke_id) VALUES(?)").run(1000 + n); transaction(() => over(1000 + n, 0, "receipt-revoked")); }
  replies(3, 4);
  expect(count(MOVED), "THE MOVED RANGE keeps its row").toBe(1);
  expect(count("1"), "THE ORDINARY ONES are merged").toBeLessThan(70);
  expect(verdict(MEMBER, 3), "A ROOM WITH ANOTHER PERSON, a clean later reply").toEqual([SHOWN]);
  expect(verdict(MEMBER, 0)[0]!.state).toBe("withheld");
  expect([...deletedChatRepliesKeptFrom(db(), null, "r", ["r0", "r1", "r3"])], "THE ROOM'S BOTS").toEqual(["r0"]);
});

it("ROWLIMIT: 257 ordinary ranges still withhold every later reply, moved ranges or not", async () => {
  const clean = await room(257);
  for (const reader of [CONTENT, MEMBER]) expect(verdict(reader, clean)[0]!.state).toBe("withheld");
});
