// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, expect, it } from "vitest";
import { denyLookup } from "./deny-read.ts";
import { commitRevoke, inheritMarks } from "./revoke-commit.ts";
import { writeLineage } from "./lineage-write.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { CONTENT, WritetimeFixture } from "./testing/writetime-fixture.ts";

const fixtures: WritetimeFixture[] = [];
afterEach(() => { stopMemoryRevocation(); for (const f of fixtures.splice(0)) f.close(); });
function world(state: "active" | "seeding" = "active") {
  const f = new WritetimeFixture(); fixtures.push(f);
  f.cert(true).job(1, 50, state).pending("*", 1).ready("fresh", true);
  f.db.prepare("UPDATE memory_revoke_jobs SET root=? WHERE revoke_id=1").run(JSON.stringify({ kind: "line", threadId: "unrelated", cause: "branch-switch" }));
  f.reply("fresh", "result", 80, { turnLsn: 70 });
  return f;
}
function carry(f: WritetimeFixture, from: number, to = from, threadId = "fresh") {
  f.db.exec("BEGIN");
  try {
    inheritMarks(f.db, { kind: "line", threadId: "fresh", lsn: 80 }, [], [{ threadId, from, to }]);
    f.db.exec("COMMIT");
  } catch (error) { f.db.exec("ROLLBACK"); throw error; }
  return denyLookup(f.db, { threadId: "fresh", lines: [{ messageId: "result", author: "generated" }] }, CONTENT).get("result");
}
/** The production write path (lineage-write.ts writeLineage -> carryOnto -> inheritMarks): a reply in another chat, written now, that quoted the
 * named lines of `fresh` (or of a thread with no such line). What its own row reads is what that write inherited. */
function written(f: WritetimeFixture, quoted: ReadonlyArray<readonly [string, string]>) {
  f.ready("reader", true).message("reader", "child", "bot");
  f.db.exec("BEGIN");
  try {
    writeLineage(f.db, { threadId: "reader", messageId: "child", author: "generated" }, { refs: quoted.map(([threadId, messageId]) => ({ kind: "line" as const, threadId, messageId })) });
    f.db.exec("COMMIT");
  } catch (error) { f.db.exec("ROLLBACK"); throw error; }
  return denyLookup(f.db, { threadId: "reader", lines: [{ messageId: "child", author: "generated" }] }, CONTENT).get("child");
}
it("a new owner prompt does not inherit an unrelated pre-prompt revoke", () => {
  const f = world(); f.owner("fresh", "prompt", 70);
  expect(denyLookup(f.db, { threadId: "fresh", lines: [{ messageId: "prompt", author: "owner" }] }, CONTENT).get("prompt")).toEqual({ state: "shown" });
  expect(carry(f, 70)).toEqual({ state: "shown" });
  expect(f.db.prepare("SELECT 1 FROM memory_deny_pending WHERE thread_id='fresh'").get()).toBeUndefined();
});
it("(SIMPLE P2) generated text from a turn before the revoke no longer holds its new child", () => {
  const f = world(); f.reply("fresh", "parent", 70, { turnLsn: 40 });
  // DESIGN-REVOKE-SIMPLE-1026 P2: a carry onto a new child inherits no hold from a pending window, so nothing reads checking because of a revoke
  expect(written(f, [["fresh", "parent"]])).toEqual({ state: "shown" });
});
it("an owner line already shown before the revoke does not become generated ancestry", () => {
  const f = world(); f.owner("fresh", "prompt", 40);
  expect(carry(f, 40)).toEqual({ state: "shown" });
});
it("generated text from a turn after the revoke stays outside its window", () => {
  const f = world(); f.reply("fresh", "parent", 70, { turnLsn: 60 });
  expect(carry(f, 70)).toEqual({ state: "shown" });
});
it("a seeding revoke still holds a child until its root set is known", () => {
  const f = world("seeding"); f.owner("fresh", "prompt", 70);
  expect(carry(f, 70)).toMatchObject({ state: "checking", reason: "pending" });
});
it("(SIMPLE P2) a carried range with missing lineage holds nothing (no inheritance to fail closed on)", () => {
  const f = world();
  expect(written(f, [["unknown-parent", "gone"]])).toEqual({ state: "shown" });
});
it("(SIMPLE P2) an older affected generated line in a mixed prefix no longer holds its child", () => {
  const f = world(); f.reply("fresh", "old", 40, { turnLsn: 30 }).owner("fresh", "prompt", 70);
  expect(written(f, [["fresh", "old"], ["fresh", "prompt"]])).toEqual({ state: "shown" });
});
it("(SIMPLE P1 guard) forgetting an owner line withholds the later reply in its own chat through the commit's range row", () => {
  // a SIMPLE line forget writes the point row AND the range row (revoke-commit.ts case "line"); the reply after it is read as stored, no carry
  const f = world(); f.owner("fresh", "prompt", 70);
  commitRevoke(f.db, { kind: "line", threadId: "fresh", messageIds: ["prompt"], cause: "forget" });
  expect(denyLookup(f.db, { threadId: "fresh", lines: [{ messageId: "result", author: "generated" }] }, CONTENT).get("result")).toMatchObject({ state: "withheld" });
});
it("an orphaned pending row still fails closed", () => {
  const f = world(); f.owner("fresh", "prompt", 70);
  f.db.prepare("DELETE FROM memory_revoke_jobs WHERE revoke_id=1").run();
  expect(carry(f, 70)).toMatchObject({ state: "checking", reason: "pending" });
});
it("(SIMPLE P2) a targeted pending row no longer holds an owner-line child", () => {
  const f = world(); f.owner("fresh", "prompt", 70).pending("fresh", 1);
  expect(written(f, [["fresh", "prompt"]])).toEqual({ state: "shown" });
});
it("(SIMPLE P2) an unproven global root no longer holds an owner-line child", () => {
  const f = world(); f.owner("fresh", "prompt", 70);
  f.db.prepare("UPDATE memory_revoke_jobs SET root='{}' WHERE revoke_id=1").run();
  expect(written(f, [["fresh", "prompt"]])).toEqual({ state: "shown" });
});
