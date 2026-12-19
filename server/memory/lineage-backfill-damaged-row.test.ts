// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR15 (SWEEP-bricking-1210): one message row whose JSON is damaged must not stop the memory catch-up for good. The table accepts such rows
// (message-tables.ts "Invalid JSON remains writable"); every catch-up read of a message's JSON skips it, as the walk (rowToMessage in a try),
// the scrub pass and the message walker do. Driven through the background upgrade runner the app starts at boot.
import { mkdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const mock = { works: false };
const { DATA_DIR } = await import("../config.ts");
const { closeDatabase, database } = await import("../database.ts");
const { lineageBackfillSlice, lineageCertProgress, resetLineageBackfillForTest, setLineageSeedCommitForTest } = await import("./lineage-backfill.ts");
setLineageSeedCommitForTest(() => (mock.works ? 1 : 0));
const { buildLegacyHistory, markUpgraded } = await import("./testing/legacy-history-fixture.ts");
const { downgradeMemorySchema } = await import("./schema.ts");
const { testThreadNo } = await import("./testing/writetime-fixture.ts");
const { backgroundJobsPending, startBackgroundUpgradeWork } = await import("./upgrade-background.ts");

async function reset(): Promise<void> { closeDatabase(); await stopWalMaintenance(); resetLineageBackfillForTest(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); mock.works = false; }
beforeEach(async () => { await reset(); });
afterEach(() => { mock.works = false; });

const DAMAGED = '{"role":"assistant","text":"cut off mid-wri';
/** A row as it is found in the field (a crash mid-write under an older build): the app's triggers guard its own live writes, so the row is
 * written with them set aside and they are put back with their exact text (backup-unreadable-row.test.ts does the same). A bot text row
 * cannot hold damaged JSON (the inbox index reads it), so the damaged rows are an owner line and a bot tool row. */
function damage(db: DatabaseSync, thread: string, id: string, kind?: string): void {
  const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='messages'").all() as Array<{ name: string; sql: string }>;
  for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
  if (kind) db.prepare("UPDATE messages SET kind=? WHERE thread_id=? AND id=?").run(kind, thread, id);
  db.prepare("UPDATE messages SET json=? WHERE thread_id=? AND id=?").run(DAMAGED, thread, id);
  for (const trigger of triggers) db.exec(trigger.sql);
  expect(db.prepare("SELECT json_valid(json) AS v FROM messages WHERE thread_id=? AND id=?").get(thread, id)!.v).toBe(0);
}

describe("SR15 one damaged message row", () => {
  it("the background catch-up reaches ready (100%) and the writetime job ends, instead of failing at the same row on every retry", async () => {
    const db = database();
    const history = buildLegacyHistory(db, { seed: 31, threads: 3, lines: 30, rootSets: 0, copies: 0 });
    const thread = history.threads[1]!;
    const owner = history.lines.get(thread)!.filter(line => line.role === "user");
    damage(db, thread, owner[2]!.id);
    markUpgraded(db);
    mock.works = true;
    expect(backgroundJobsPending(db)).toContain("writetime");
    const errors: string[] = [];
    let handle: ReturnType<typeof startBackgroundUpgradeWork> | null = null;
    handle = startBackgroundUpgradeWork(db, { sliceMs: 1, pauseMs: 0, failureRetryMs: 1, onError: (job, error) => {
      errors.push(`${job}: ${String((error as Error)?.message ?? error)}`);
      // the runner retries a failing job for ever; three failures is enough to know it is the damaged row and not a race
      if (errors.length >= 3) handle?.stop();
    } });
    await handle.done;
    expect(errors, "no catch-up slice fails on the damaged row").toEqual([]);
    const cert = lineageCertProgress(db);
    expect(cert).toMatchObject({ phase: "done", ready: true });
    expect(cert.done).toBe(cert.total);
    expect(backgroundJobsPending(db)).not.toContain("writetime");
  });

  it("an owner forget made before a turn whose first row is damaged: the seed's forget bound reads past it and the catch-up reaches ready", async () => {
    const db = database();
    const history = buildLegacyHistory(db, { seed: 33, threads: 2, lines: 20, rootSets: 0, copies: 0 });
    const thread = history.threads[1]!;
    const lines = history.lines.get(thread)!;
    const bot = lines.filter(line => line.role === "bot"), owner = lines.filter(line => line.role === "user");
    // the owner forgot the first reply; the forget is timed at the third owner line, so later lines are checked for when their turn began
    const atOf = (m: string) => Number(db.prepare("SELECT at FROM messages WHERE thread_id=? AND id=?").get(thread, m)!.at);
    db.prepare("INSERT OR IGNORE INTO memory_sources VALUES(?,?,?,?,NULL,1,'hash','text','bot','settled',NULL,'active')").run(`message:${thread}:${bot[0]!.id}`, history.scopeOf.get(thread)!, thread, bot[0]!.id);
    db.prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('t1','source',?,1,NULL,0,'owner-forget',?)").run(`message:${thread}:${bot[0]!.id}`, atOf(owner[2]!.id));
    // the first row of a later turn (its owner line) is damaged
    damage(db, thread, owner[4]!.id);
    markUpgraded(db);
    mock.works = true;
    const errors: string[] = [];
    let handle: ReturnType<typeof startBackgroundUpgradeWork> | null = null;
    handle = startBackgroundUpgradeWork(db, { sliceMs: 1, pauseMs: 0, failureRetryMs: 1, onError: (job, error) => {
      errors.push(`${job}: ${String((error as Error)?.message ?? error)}`);
      if (errors.length >= 3) handle?.stop();
    } });
    await handle.done;
    expect(errors, "the forget bound does not fail on the damaged first row").toEqual([]);
    expect(lineageCertProgress(db)).toMatchObject({ phase: "done", ready: true });
  });

  it("the v10 -> v9 downgrade withholds the denied lines and finishes past a damaged one", () => {
    const db = database();
    const history = buildLegacyHistory(db, { seed: 32, threads: 2, lines: 20, rootSets: 0, copies: 0 });
    markUpgraded(db);
    mock.works = true;
    while (lineageBackfillSlice(db, { budgetMs: 50 }).more) { /* to ready */ }
    expect(lineageCertProgress(db).ready).toBe(true);
    // a forget range over the second thread's later bot lines; one of the lines it covers is damaged
    const thread = history.threads[1]!;
    const bot = history.lines.get(thread)!.filter(line => line.role === "bot");
    const lsnOf = (m: string) => Number(db.prepare("SELECT lsn FROM memory_line_lineage WHERE thread_no=? AND message_id=?").get(testThreadNo(db, thread), m)!.lsn);
    db.prepare("INSERT INTO memory_deny_range(thread_id,from_lsn,until_turn_lsn,revoke_id,reason) VALUES(?,?,?,2,'forget')").run(thread, lsnOf(bot[1]!.id), 0);
    damage(db, thread, bot[2]!.id, "tool");
    let failure = "";
    let status = "";
    try { status = downgradeMemorySchema(db, 9).status; } catch (error) { failure = String((error as Error)?.message ?? error); }
    expect(failure, "the downgrade does not fail on the damaged row").toBe("");
    expect(status).toBe("downgraded");
    const flag = (m: string) => db.prepare("SELECT CASE WHEN json_valid(json) THEN json_extract(json,'$.withheldFromBots') END AS w FROM messages WHERE thread_id=? AND id=?").get(thread, m)?.w;
    // the lines around the damaged one are still withheld for the older build
    for (const line of bot.slice(3)) expect(flag(line.id)).toBe(1);
  });
});
