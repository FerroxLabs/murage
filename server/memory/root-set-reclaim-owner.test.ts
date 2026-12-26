// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// RC3 follow-up (P2-1, P2-4): the sliced hand-back runs beside the owner (no idle wait); only the one VACUUM waits for the owner to be away,
// the button path included, so an owner send never meets the rewrite.
import { mkdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";

const { DATA_DIR } = await import("../config.ts");
const { closeDatabase, database } = await import("../database.ts");
const { appendMessage } = await import("../message-db.ts");
const { prepareThreadSync } = await import("../branch-store.ts");
const { lineageBackfillSlice, lineageCertProgress, resetLineageBackfillForTest, setLineageSeedCommitForTest } = await import("./lineage-backfill.ts");
const { buildLegacyHistory, markUpgraded } = await import("./testing/legacy-history-fixture.ts");
const { reclaimRootSetsWhenIdle, reclaimVacuumWaiting, ROOT_SET_RECLAIM_TABLES, setReadTimeJudgeRetired } = await import("./root-set-reclaim.ts");

let seeds = 0;
setLineageSeedCommitForTest(() => ++seeds);
beforeEach(() => { closeDatabase(); resetLineageBackfillForTest(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); seeds = 0; });
afterEach(() => { setReadTimeJudgeRetired(false); });
const gate = (ownerIdleMs: number) => ({ ownerIdleMs: () => ownerIdleMs, liveTurn: () => false, typingHeld: () => false, routineDueWithin: () => false, healthAnswered: () => true, integrityPending: () => false, revocationWaiting: () => false });
const tablesLeft = (db: DatabaseSync) => ROOT_SET_RECLAIM_TABLES.filter(name => db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name)).length;

function certified(): DatabaseSync {
  const db = database();
  buildLegacyHistory(db, { seed: 61, threads: 4, lines: 40 });
  markUpgraded(db);
  let t = 0, guard = 0;
  while (lineageCertProgress(db).phase !== "u1m" && lineageBackfillSlice(db, { budgetMs: 2, now: () => (t += 1) }).more) if (++guard > 100_000) throw new Error("no end");
  setReadTimeJudgeRetired(true);
  return db;
}

describe("the hand-back beside an owner who is at the Mac", () => {
  it("a live turn still stops the sliced steps", async () => {
    const db = certified();
    expect(await reclaimRootSetsWhenIdle(db, { ...gate(60 * 60_000), liveTurn: () => true }, { freeDiskBytes: () => null })).toBe("waiting");
    expect(tablesLeft(db)).toBe(ROOT_SET_RECLAIM_TABLES.length);
    expect(reclaimVacuumWaiting()).toBe(false);
  }, 120_000);

  it("after the file was rewritten, derived transcript rows that name another chat's lines are dropped, not read", async () => {
    const db = certified();
    db.exec("PRAGMA auto_vacuum=NONE; VACUUM");
    const line = (id: string, parentId: string | null) => ({ id, parentId, at: 1, role: "user", kind: "text", text: id }) as never;
    for (const thread of ["here", "there"]) { appendMessage(thread, line(`${thread}-1`, null)); appendMessage(thread, line(`${thread}-2`, `${thread}-1`)); prepareThreadSync(thread); }
    // what a rewrite that numbers the lines again would leave: the two chats' lines have changed places
    const at = (thread: string) => db.prepare("SELECT rowid AS r FROM messages WHERE thread_id=? ORDER BY rowid").all(thread).map(row => Number(row.r));
    const [here, there] = [at("here"), at("there")], move = db.prepare("UPDATE messages SET rowid=? WHERE rowid=?");
    here.forEach((r, i) => move.run(1_000_000 + i, r)); there.forEach((r, i) => move.run(here[i]!, r)); here.forEach((_, i) => move.run(there[i]!, 1_000_000 + i));
    const wrong = () => Number(db.prepare("SELECT COUNT(*) AS n FROM line l JOIN thread_key k ON k.key=l.key JOIN messages m ON m.rowid=l.mrow WHERE m.thread_id<>k.thread_id").get()!.n);
    expect(wrong(), "setup").toBeGreaterThan(0);
    expect(await reclaimRootSetsWhenIdle(db, gate(60 * 60_000), { freeDiskBytes: () => null })).toBe("done");
    expect(Number(db.prepare("PRAGMA auto_vacuum").get()!.auto_vacuum), "setup: the file was rewritten").toBe(2);
    expect(wrong()).toBe(0);
  }, 120_000);
});
