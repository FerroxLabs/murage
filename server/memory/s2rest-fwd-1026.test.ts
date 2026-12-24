// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// DESIGN-S2REST-1026 W9 (FORWARD; build + witnesses = q1026-s2rest-design, rulings = MAIN :20714 (d)). After 64 forgets in one chat the
// owner's later replies between two forgets stay readable: content-class range rows are never merged into one (earliest forget, latest
// until) row. Producer: commitRevoke (the commit every forget route reaches). Reader: denyLookup, the owner's line reader.
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage, closeMessageDb } from "../message-db.ts";
import type { Message } from "../store.ts";
import { denyGeneration, denyLookup } from "./deny-read.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import { DENY_RANGE_COALESCE, FIRST_LSN, type LineageReader } from "./lineage-types.ts";
import { commitRevoke, inheritMarks } from "./revoke-commit.ts";
import { writeRange } from "./revoke-marker.ts";
import { forgetKeptLineageForTest } from "./testing/legacy-lineage/replay-lineage.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const CONTENT: LineageReader = { audience: null };
const msg = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: "bot", kind: "text", text: id, at: Date.now(), ...extra });
const lineState = (threadId: string, messageId: string, reader: LineageReader) =>
  denyLookup(database(), { threadId, lines: [{ messageId, author: "generated" }] }, reader).get(messageId)!.state;
const count = (sql: string, ...args: Array<string | number>) => Number(database().prepare(sql).get(...args)!.n);

beforeEach(() => {
  closeMessageDb(); closeDatabase(); resetLineageBackfillForTest(); forgetKeptLineageForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
});

/** Generated replies `ids`, one after the other in one turn of chat `threadId`, after `parent`. */
function reply(threadId: string, ids: string[], parent: string): void {
  const turn = openTurnLineage(database(), { threadId, turnId: `turn-${ids[0]}` });
  try { for (const id of ids) { appendMessage(threadId, msg(id, { parentId: parent })); parent = id; } } finally { closeTurnLineage(turn); }
}

for (const n of [DENY_RANGE_COALESCE, DENY_RANGE_COALESCE + 10]) it(`W9 ${n} forgets in one chat: no merged row; a reply written between two forgets stays shown to the owner`, { timeout: 120_000 }, () => {
  const T = "W9";
  appendMessage(T, msg(`${T}-o`, { role: "user" }));
  database().prepare("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1").run();
  let parent = `${T}-o`;
  for (let i = 0; i < n; i++) {
    // f_i: a reply the owner forgets; w_i: the next reply of that turn, inside the forget's range only (no point row of its own);
    // k_i: the next reply, written in a turn begun after that forget, before f_{i+1}
    reply(T, [`${T}-f${i}`, `${T}-w${i}`], parent);
    commitRevoke(database(), { kind: "line", threadId: T, messageIds: [`${T}-f${i}`], cause: "forget" });
    reply(T, [`${T}-k${i}`], `${T}-w${i}`);
    parent = `${T}-k${i}`;
  }
  for (const i of [0, 1, Math.floor(n / 2), n - 1]) {
    expect(lineState(T, `${T}-f${i}`, CONTENT)).toBe("withheld");
    expect(lineState(T, `${T}-w${i}`, CONTENT)).toBe("withheld");
    expect(lineState(T, `${T}-k${i}`, CONTENT)).toBe("shown");
  }
  expect(count("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id=? AND revoke_id=-1", T)).toBe(0);
});

// W9-OVER (Opus self-review High on 350035d2f4): with no merge a chat can hold more range rows than the carry check reads (256). A turn that
// carries lines a forget's range denies must still move the deny generation (the send fence) when that range row is past the first 256 read.
// Guard: green on base (the merge kept the chat at one row); RED proof = mutant "carry read without fail-closed" (revoke-commit.ts rangeRevokes).
it("W9-OVER a carry under a forget's range past 256 other range rows of the chat still moves the deny generation", () => {
  const T = "W9O";
  appendMessage(T, msg(`${T}-o`, { role: "user" }));
  database().prepare("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1").run();
  reply(T, [`${T}-a0`, `${T}-a1`, `${T}-a2`, `${T}-a3`], `${T}-o`);
  // the forget of a1: its point is at a1, its range from a1 holds a2 and a3 (same turn, begun before the forget)
  commitRevoke(database(), { kind: "line", threadId: T, messageIds: [`${T}-a1`], cause: "forget" });
  const lsn = (id: string) => Number(database().prepare("SELECT lsn FROM memory_line_lineage WHERE message_id=?").get(id)!.lsn);
  // 300 other content forgets of the chat, each its own row below every line and bounded before every turn: none denies the run
  for (let k = 0; k < 300; k++) writeRange(database(), 500_000 + k, T, FIRST_LSN + 1 + k, FIRST_LSN + 1 + k, "forget");
  expect(count("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id=?", T)).toBeGreaterThan(257);
  const before = denyGeneration(database());
  transaction(db => inheritMarks(db, { kind: "line", threadId: "W9C", lsn: lsn(`${T}-a3`) + 1 }, [], [{ threadId: T, from: lsn(`${T}-a2`), to: lsn(`${T}-a3`) }]));
  expect(denyGeneration(database())).toBeGreaterThan(before);
});
