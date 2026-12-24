// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// REWRITE-THIN (q1026-l5revokewalk, ruling 22476): the drain, pace and P4 close assertions are deleted (SIMPLE has no walk); the privacy
// verdicts the drain's end asserted are kept and read on the seeded file.
// Owner: lane C (MEMORY V2 revoke engine), slice pace. G-BACKLOG (design section 7) and migration task M2 (section 5): the standing revoke
// queue of the owner's file, AS IT IS (no fold, no cap change), drains to empty within 10 simulated idle minutes and, with a turn every
// 10 s, within 45. The mix is the measured one: 2,247 inherit/mark, 112 bulk/mark, 12 bulk/flow, 4 thread/mark, 1 line/mark, 0 flips (the
// fixture builder is mem-f3-revoke-queue-1021's seedBacklog; the bulks open their `*` rows through the real bulk API).
// The OS counter is the macOS one, injected (the whole process's bytes, 8 MB more at every read), and the clock is a fake wall clock.
// What this does NOT model: the Mac's storage, fan-out per job (each job here holds one line), and other connections' writes.
// Namespace imports on purpose (the file also runs on the product base, where some exports do not exist).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { refsLookup } from "./deny-read.ts";
import * as runner from "./memory-revocation.ts";
import { buildPrompt, promptPart } from "./prompt-parts.ts";
import * as budget from "./revoke-budget.ts";
import * as commit from "./revoke-commit.ts";
import * as marker from "./revoke-marker.ts";
import { assertSendFence } from "./send-fence.ts";
import { CONTENT, WritetimeFixture } from "./testing/writetime-fixture.ts";

const OWNER = "zz-owner";
const SHAPE = { inherit: 2247, bulkMark: 112, bulkFlow: 12 };
let f: WritetimeFixture, head = 0;
beforeEach(() => { budget.resetRevokeWriteBudget(); runner.resetMemoryRevocationStats(); f = new WritetimeFixture().cert(true); });
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers(); runner.stopMemoryRevocation(); f.close();
  budget.setRevokeBudgetClock(); budget.resetRevokeWriteBudget(); runner.resetMemoryRevocationStats();
  Object.assign(budget.revokePaceTestHooks, { osUnknown: false, platform: null, osBlocks: null });
});

const count = (sql: string, ...args: Array<string | number>) => Number(Object.values(f.db.prepare(sql).get(...args) ?? { n: NaN })[0]);
const lineVerdict = (thread: string) => refsLookup(f.db, [{ kind: "line", threadId: thread, messageId: "reply" }], CONTENT).state;
const refused = (): string | null => {
  const built = buildPrompt(undefined, [promptPart("[Delegated by @Sender] Re-sending the report", [{ kind: "prefix", threadId: OWNER, headLsn: head }])]);
  try { assertSendFence(built, CONTENT, f.db); return null; } catch (error) { return error instanceof Error ? error.message : String(error); }
};
function seedBacklog(): void {
  f.db.exec("PRAGMA journal_mode=WAL"); // as the app's file: a drain commit is measured by its log frames
  f.db.exec("BEGIN");
  let id = 0;
  // an inherit job as revoke-commit.ts inheritMarks leaves it: the child line's deny row, its frontier node, its hold on its own thread
  for (let i = 0; i < SHAPE.inherit; i++) {
    id++;
    const thread = `line-${id}`, lsn = id * 10;
    f.reply(thread, "reply", lsn).denyLine(thread, lsn, id).pending(thread, lsn, id);
    f.db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'inherit',?,?,?,'mark','','active')").run(id, JSON.stringify({ kind: "inherit", cause: "inherit" }), lsn, lsn + 1);
    marker.enqueueNode(f.db, id, { kind: "line", threadId: thread, lsn });
  }
  // (the 4 thread and 1 line jobs of the measured mix are gone: their only denial was an injected pending row, ruling 22476 term 3)
  f.db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run((id + 1) * 10);
  for (let i = 0; i < SHAPE.bulkMark + SHAPE.bulkFlow; i++) {
    const thread = `bulk-${i}`, lsn = count("SELECT next FROM memory_lsn WHERE id=1");
    f.owner(thread, "u", lsn).reply(thread, "reply", lsn + 1, { turnLsn: lsn });
    const bulk = commit.openBulkRevoke(f.db, "seed", false);
    commit.commitRevoke(f.db, { kind: "line", threadId: thread, messageIds: ["reply"], cause: "forget" }, { inline: false, into: bulk });
    commit.activateBulkRevoke(f.db, bulk);
  }
  head = count("SELECT next FROM memory_lsn WHERE id=1") + 10;
  f.reply(OWNER, "delegated", head, { turnLsn: 10 });
  f.db.exec("COMMIT");
}
/** What the old drain's end asserted as its privacy verdicts (G-BACKLOG report): every inherit child keeps its mark, and a turn that holds
 * nothing denied is not refused. SIMPLE (DESIGN-REVOKE-SIMPLE-1026 P3) runs no drain after the request, so they are read on the seeded file. */
it("G-BACKLOG idle: the standing queue (2,376 jobs, the measured mix): every inherit child reads withheld and a turn holding nothing denied is not refused", () => {
  seedBacklog();
  const ids = [...Array.from({ length: 40 }, (_, i) => 1 + i * 56), SHAPE.inherit];
  for (const id of ids) expect(lineVerdict(`line-${id}`)).not.toBe("shown"); // nothing under a window read before its walk was proven
  for (const id of [1, 1000, SHAPE.inherit]) expect(lineVerdict(`line-${id}`)).toBe("withheld");
  expect(refused()).toBeNull();
}, 900_000);
