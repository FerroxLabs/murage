// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// REWRITE-THIN (q1026-l5revokewalk, ruling 22476): the flow-tick, indexed-selection and tidy/prune its asserted walk state only and are
// deleted (SIMPLE witnesses: revoke-simple-1026.test.ts W3, W5, W5r).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitRevoke } from "./revoke-commit.ts";
import { admitMarkerSlice, beginRevokeMeasure, endRevokeMeasure, resetRevokeWriteBudget, revokePaceTestHooks, type SliceTarget } from "./revoke-budget.ts";
import { markerSliceDetailed, setFoldHooks } from "./revoke-marker.ts";
import { SETTLE_ACTIVE_FLOW, SETTLE_SEEDING_FOLD } from "./schema.ts";
import { storm } from "./testing/revoke-storm-fixture.ts";

describe("targeted settlement work bounds", () => {
  let fx: ReturnType<typeof storm>;
  beforeEach(() => {
    fx = storm(0);
    fx.db.exec(SETTLE_ACTIVE_FLOW.sql);
    fx.db.exec(SETTLE_SEEDING_FOLD.sql);
    resetRevokeWriteBudget();
    revokePaceTestHooks.osUnknown = true;
    setFoldHooks({ need: () => 0, pending: () => false, slice: () => null });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fx.close();
    resetRevokeWriteBudget();
    revokePaceTestHooks.osUnknown = false;
  });
  function content(thread: string, lsn: number): number {
    fx.owner(thread, "u", lsn).reply(thread, "r", lsn + 1);
    return commitRevoke(fx.db, { kind: "line", threadId: thread, messageIds: ["u"], cause: "forget" }, { inline: false });
  }
  function settle(target: SliceTarget) {
    fx.db.exec("BEGIN IMMEDIATE");
    const measurement = beginRevokeMeasure(fx.db);
    try {
      const result = admitMarkerSlice(fx.db, 4096, 1000, null, target, "drain");
      fx.db.exec("COMMIT");
      endRevokeMeasure(fx.db, measurement);
      return result;
    } catch (error) {
      if (fx.db.isTransaction) {
        fx.db.exec("ROLLBACK");
        endRevokeMeasure(fx.db, measurement, false, false);
      }
      throw error;
    }
  }
  const job = (id: number) => fx.db.prepare("SELECT * FROM memory_revoke_jobs WHERE revoke_id=?").get(id);
  const pending = (id: number) => fx.db.prepare("SELECT * FROM memory_deny_pending WHERE revoke_id=? ORDER BY thread_id,since_lsn").all(id);
  const frontier = (id: number) => fx.db.prepare("SELECT * FROM memory_revoke_frontier WHERE revoke_id=? ORDER BY seq").all(id);

  it.each(["memory_revoke_jobs_seeding_fold", "memory_revoke_jobs_active_flow"])("refuses flow settlement when %s is absent", index => {
    const selected = content("selected", 2000);
    fx.db.exec(`DROP INDEX ${index}`);
    const before = job(selected);
    expect(() => settle({ kind: "flows" })).toThrow(/no such index/);
    expect(job(selected)).toEqual(before);
    expect(fx.db.isTransaction).toBe(false);
  });

  it("a seeding fold blocks flow settlement even without a registered legacy hook", () => {
    const selected = content("selected", 2000);
    fx.job(selected + 1, 3000, "seeding");
    fx.db.prepare("UPDATE memory_revoke_jobs SET kind='bulk',root=? WHERE revoke_id=?")
      .run('{"kind":"bulk","cause":"fold"}', selected + 1);
    const before = job(selected);
    expect(settle({ kind: "flows" })).toMatchObject({ admitted: true, outcome: "blocked", cause: "fold-seeding", changed: 0 });
    expect(job(selected)).toEqual(before);
  });

  function readyToFinish() {
    for (let id = 1; id <= 100; id++) fx.job(id, 1, "done");
    const selected = content("selected", 2000);
    fx.job(selected + 1, 3000, "done"); // the selected job is not the maximum id
    return selected;
  }
  it.each([
    ["admission", "undo"], ["detailed", "undo"],
  ])("%s only completes %s without pruning finished jobs", (entry, phase) => {
    const selected = readyToFinish();
    if (phase === "undo") fx.db.prepare("UPDATE memory_revoke_jobs SET phase='undo',state='undoing' WHERE revoke_id=?").run(selected);
    const unrelated = () => fx.db.prepare("SELECT * FROM memory_revoke_jobs WHERE revoke_id<>? ORDER BY revoke_id").all(selected);
    const before = unrelated();
    if (entry === "admission") expect(settle({ kind: "only", revokeId: selected })).toMatchObject({ admitted: true, outcome: "progress" });
    else {
      fx.db.exec("BEGIN IMMEDIATE");
      expect(markerSliceDetailed(fx.db, 4096, 1000, null, 10000, { only: selected })).toEqual({ outcome: "progress" });
      fx.db.exec("COMMIT");
    }
    expect(unrelated()).toEqual(before);
    expect(job(selected)?.state).toBe(phase === "undo" ? "undone" : "done");
    expect(pending(selected)).toEqual([]);
    expect(frontier(selected)).toEqual([]);
  });
});
