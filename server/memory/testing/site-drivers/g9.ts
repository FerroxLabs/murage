// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-COMMIT per-site driver for the H211 Forget stamp through withForgetStamp, the wrapper every live Forget runs inside.
import type { DatabaseSync } from "node:sqlite";
import { FORGET_STAMP_KEY, withForgetStamp } from "../../forget-stamp.ts";
import type { SiteDriver } from "../commit-site-harness.ts";

const stampRows = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS n FROM main.transcript_index_state WHERE substr(name,1,?)=?").get(FORGET_STAMP_KEY.length, FORGET_STAMP_KEY)?.n);

export const DRIVERS: Record<string, SiteDriver> = {
  "memory/forget-stamp.ts newForgetStamp#1": {
    conn: "main", realTimers: true,
    // a Forget writes its fresh stamp in one savepoint before its own work; the RELEASE of that savepoint ends the transaction
    commit: async db => {
      if (await withForgetStamp(() => db, () => "forgot", () => {}) !== "forgot") throw new Error("the Forget's own work did not run");
      if (stampRows(db) !== 1) throw new Error("the Forget left no single stamp row");
    },
    // with every write refused the stamp's insert fails, the savepoint rolls back (newForgetStamp#2) and the Forget is refused before its work
  },
};
