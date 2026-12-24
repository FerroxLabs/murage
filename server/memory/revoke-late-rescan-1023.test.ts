// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.23 q1023-denyfable D3 (MAIN-RULING 2026-11-26T22:27:29Z "late-child rescan = part of the same background settle").
// Owners: the write-time note (revoke-commit.ts inheritEdges) = q1023-denyfable; the 1.0.26 deletion of the walk = q1026-l5revokewalk
// (design q1026-revokesimple, DESIGN-REVOKE-SIMPLE-1026); rulings = MAIN.
//
// 1.0.26 (DESIGN-REVOKE-SIMPLE-1026 D-1/D-2, MAIN-RULING :18060 (3)): there is no background walk, so the late-child notes and their rescan
// (W-D3, W-D3-REPLY, W-D3-RESTART, G-D3-CLEAN, W-LATE-*, W-D3-CLOSE) are deleted with it. What a forget hides is written in the request (P1);
// a child derived from a forgotten record through a copy is NOT PROMISED (S1, :30-32). Kept: a write with no revoke in flight notes nothing
// (P3: revoke code writes nothing outside the request).
import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as commit from "./revoke-commit.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

type Db = DatabaseSync;
const SCOPE = "s-late";
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const n = (db: Db, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);
const notes = (db: Db) => n(db, "SELECT count(*) AS n FROM memory_revoke_reached WHERE thread_id>='late:' AND thread_id<'late;'");

describe("D3 (1.0.26): no background job, so a write takes no late-child note", () => {
  it("G-D3-QUIET: a write with no revoke in flight notes nothing", () => {
    const fx = new WritetimeFixture(); fx.cert(true);
    const db = fx.db;
    try {
      fx.scope(SCOPE).owner("Z", "Z-20", 20).source("clean-src", SCOPE, { thread: "Z", message: "Z-20" });
      tx(db, () => { new WritetimeFixture(db).record("clean", 1, SCOPE, ["clean-src"]); commit.inheritEdges(db, { id: "clean", version: 1 }); });
      expect(notes(db)).toBe(0);
      expect(n(db, "SELECT count(*) AS n FROM memory_revoke_reached")).toBe(0);
    } finally { fx.close(); }
  });
});
