// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// T5 with the revoke fold ON (the scratch/103-nofold probe, nofold-t5.test.ts, made the acceptance test of the fold member cap). A 1.0.2
// backlog of audience receipt revokes, one of them mid-mark with a line mark in THREADS[0]; the upgrade's activation
// (activateRevokesAtUpgrade) moves every active job to a fresh slot S; the listen fold folds them into one bulk B. A CLEAN turn begun in the
// first seconds after boot (turn > S), in that thread and in a quiet one, must read only "checking" or "shown" while B drains and "shown"
// once it has drained: B walks with its members' cap (cohort.hi), not its own activation slot.
// M18s (MAIN board :25683): the original receipt output stays hidden from audience readers, and a later reply using it reads shown.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { commitRevoke, inheritMarks } from "./revoke-commit.ts";
import { denyLookup } from "./deny-read.ts";
import { activateRevokesAtUpgrade } from "./schema.ts";
import { REVOKE_FOLD } from "./revoke-fold.ts";
import { CONTENT, MEMBER, OWNER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { storm, THREADS } from "./testing/revoke-storm-fixture.ts";

type Db = DatabaseSync;
const tx = <T>(db: Db, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };
const n = (db: Db, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);
const pathOf = (db: Db) => String((db.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>).find(r => r.name === "main")!.file);

function legacy(count: number, mid = Math.min(3, count - 1)): { fx: WritetimeFixture; jobs: number[] } {
  const fx = storm(count);
  fx.db.prepare("UPDATE memory_disclosures SET state='revoked'").run();
  fx.db.exec("DELETE FROM memory_receipt_flips");
  const jobs = tx(fx.db, () => Array.from({ length: count }, (_, i) => commitRevoke(fx.db, { kind: "receipt", bundleId: `b${i}`, cause: "receipt-revoked" }, { inline: false })));
  const M = jobs[mid]!;
  // REWRITE-THIN (RULING-22476 terms 1, 3): the injected mark phase, frontier nodes and hold of M are machinery and are gone; M's line
  // mark on THREADS[0] lsn 10 (a deny row) stays
  tx(fx.db, () => { fx.denyLine(THREADS[0]!, 10, M); });
  return { fx, jobs };
}

const CLEAN = [{ id: "clean-root", thread: THREADS[0]! }, { id: "clean-other", thread: "quiet-thread" }] as const;
const READERS = { member: MEMBER, owner: OWNER, content: CONTENT } as const;
function states(db: Db): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of CLEAN) for (const [name, reader] of Object.entries(READERS))
    out[`${c.id}/${name}`] = denyLookup(db, { threadId: c.thread, lines: [{ messageId: c.id, author: "bot" as never }] }, reader).get(c.id)?.state ?? "none";
  return out;
}

/** writeHook: each reply's write-time inheritance runs with a carried range over its own thread from line 1 to its turn, so clean-root's
 * recorded sources include the revoked line 10 (a reply that read it); clean-other's range holds no revoked line. */
function run(opts: { upgrade: boolean; restart: boolean; writeHook: boolean }) {
  const { fx, jobs } = legacy(6);
  const file = pathOf(fx.db);
  let db: Db = fx.db;
  try {
    if (opts.upgrade) tx(db, () => activateRevokesAtUpgrade(db)); // boot: the production upgrade step
    const next = n(db, "SELECT next AS n FROM memory_lsn WHERE id=1");
    const turn = next, lsn = next + 1; // a clean turn begun now, in the first seconds after boot
    for (const c of CLEAN) {
      fx.owner(c.thread, `${c.id}-q`, turn).reply(c.thread, c.id, lsn, { turnLsn: turn });
      if (opts.writeHook) tx(db, () => inheritMarks(db, { kind: "line", threadId: c.thread, lsn }, [], [{ threadId: c.thread, from: 1, to: turn }]));
    }
    db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run(lsn + 1);
    // REWRITE-THIN: no drain to watch (D-1/D-2); the restart is kept as a reopen of the file before the read
    const first = states(db);
    if (opts.restart) { db.close(); db = new DatabaseSync(file); }
    const final = states(db);
    const original = denyLookup(db, { threadId: THREADS[0]!, lines: [{ messageId: "r0", author: "generated" }] }, MEMBER).get("r0")?.state;
    return { jobs, turn, lsn, first, final, original };
  } finally { if (db !== fx.db) db.close(); fx.close(); }
}

function check(out: ReturnType<typeof run>): void {
  for (const [key, s] of Object.entries(out.first)) expect(s, `${key} on first read`).toBe("shown");
  for (const [key, s] of Object.entries(out.final)) expect(s, `${key} final`).toBe("shown");
  expect(out.original, "M18s: the original receipt output stays withheld from the member").toBe("withheld");
}

describe("T5 with the revoke fold on: a clean turn begun after boot ends shown", () => {
  for (const upgrade of [true, false]) for (const restart of [false, true]) for (const writeHook of [false, true]) {
    it(`fold on: upgrade=${upgrade} restart=${restart} writeHook=${writeHook}`, () => {
      const out = run({ upgrade, restart, writeHook });
      console.log(`### FOLDON-T5 upgrade=${upgrade} restart=${restart} writeHook=${writeHook}\n` + JSON.stringify(out));
      check(out);
    });
  }
});

describe("the same T5 with the fold off (per-job baseline)", () => {
  for (const writeHook of [false, true]) it(`fold off: upgrade=true restart=false writeHook=${writeHook}`, () => {
    REVOKE_FOLD.enabled = false;
    try {
      const out = run({ upgrade: true, restart: false, writeHook });
      console.log(`### NOFOLD-T5 writeHook=${writeHook}\n` + JSON.stringify(out));
      check(out);
    } finally { REVOKE_FOLD.enabled = true; }
  });
});
