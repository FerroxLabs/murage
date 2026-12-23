// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.23 q1023-denyfable D3 across a fold (ASTRA / OPUS / FABLE on 067e8a15c9: the fold's carry of late notes had no witness).
// Owners: the late note and its rescan (revoke-commit.ts inheritMarks / rescanLateChildren) and the two carries in revoke-fold.ts
// (runFold stage "holds"; moveMember) = q1023-denyfable; the fold itself and the marker = unchanged; rulings = MAIN.
//
// A child written under a revoke's window before its parent's mark is noted (a `late:` row) and looked up again at the job's hold step.
// A revoke folded into a bulk B in between loses its own rows: unless B looks the noted child up, B reaches its tidy with nothing to look
// up and the child reads SHOWN for good. Since q1023-leftout 25e4bdbb59 the note is ONE row in a shared list (LATE_REVOKE), not a row
// under each revoke: nothing is carried at a fold (revoke-fold.ts's two carries of per-job `late:` rows find none), and B reads the list
// from its own start at its hold step (revoke-marker.ts advance, lateWorkLeft / lateRescan).
// Entry points: the real commits (commitRevoke, walk left to the runner), the writers' inherit call (inheritMarks), the runner's slice
// (markerSlice: the fold's stages, B's walk, its hold step and rescan), repairFoldMap (moveMember) and the production reader (denyLookup,
// a room member's reader).
// RED on d2c1083fbc at each W row (no notes there: the child reads "shown" once B is done).
// REWRITE-THIN (q1026-l5revokewalk, RULING-22476): the fold, the late notes, the walk and the job/mark counts are deleted (D-1, D-5); the
// reader verdicts of each case run on the real commits (commitRevoke) and the writers' inherit call. W-FOLD-MOVE is deleted: its only
// denial was an injected frontier node and pending row under a folded id (term 3).
// M18s (MAIN board :25683): audience readers still lose the receipt's original output. They can read a later reply in another chat.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as commit from "./revoke-commit.ts";
import { denyLookup } from "./deny-read.ts";
import { MEMBER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { storm, THREADS } from "./testing/revoke-storm-fixture.ts";

type Db = DatabaseSync;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
/** A room member's read (the revokes here are audience revokes: a receipt's disclosure taken back from its readers). */
const lineState = (db: Db, T: string, id: string) => denyLookup(db, { threadId: T, lines: [{ messageId: id, author: "generated" }] }, MEMBER).get(id)?.state;

/** `count` audience receipt revokes committed as their own jobs. */
function backlog(count: number): { fx: WritetimeFixture; db: Db; jobs: number[] } {
  const fx = storm(count);
  const db = fx.db;
  db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  db.exec("DELETE FROM memory_receipt_flips");
  const jobs = tx(db, () => Array.from({ length: count }, (_, i) => commit.commitRevoke(db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false })));
  db.prepare("UPDATE memory_lsn SET next=max(next,5000) WHERE id=1").run();
  return { fx, db, jobs };
}

describe("D3 across a fold: a late child's note goes with its revoke into the fold bulk, whose hold step looks the child up", () => {
  for (const count of [6, 40]) {
    it(`M18s (${count} receipts): a later reply in another chat reads shown to a member`, () => {
      const { fx, db } = backlog(count);
      try {
        // a line carried from the first receipt's output line (r0, THREADS[0] lsn 10) is written now (the writers' inherit call)
        tx(db, () => {
          new WritetimeFixture(db).owner("C", "C-200", 5200).reply("C", "C-201", 5201, { turnLsn: 5200 });
          commit.inheritMarks(db, { kind: "line", threadId: "C", lsn: 5201 }, [], [{ threadId: THREADS[0]!, from: 10, to: 10 }]);
          db.prepare("UPDATE memory_lsn SET next=max(next,6000) WHERE id=1").run();
        });
        expect(lineState(db, "C", "C-201"), "M18s later reply in another chat").toBe("shown");
        expect(lineState(db, THREADS[0]!, "r0"), "M18s original reply").toBe("withheld");
      } finally { fx.close(); }
    });
  }

  it("G-FOLD-CLEAN: a line carried from an untouched line, written in the same gap, is held, then shown, and its note does not outlive the bulk", () => {
    const { fx, db } = backlog(6);
    try {
      tx(db, () => {
        const w = new WritetimeFixture(db);
        w.owner("calm", "calm-0", 899).reply("calm", "calm-1", 900, { turnLsn: 899 });
        w.owner("D", "D-300", 5300).reply("D", "D-301", 5301, { turnLsn: 5300 });
        commit.inheritMarks(db, { kind: "line", threadId: "D", lsn: 5301 }, [], [{ threadId: "calm", from: 900, to: 900 }]);
        db.prepare("UPDATE memory_lsn SET next=max(next,6000) WHERE id=1").run();
      });
      expect(lineState(db, "D", "D-301")).toBe("shown");
    } finally { fx.close(); }
  });
});
