// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-basemerge (ledger G09: this witness and the lineage-warm.ts rawEpochs fix); lineage-warm.ts itself = the dev/1026-next memory
// lineage; ruling = MAIN. OPEN NO-OWNER none.
// MAIN 11-21 22:45Z DATA_VERSION READS, site lineage-warm.ts rawEpochs (cfd7934ad2 :381): W3'(4) compares other connections' data_version
// with the value the clean confirm ran under. On a connection where the authority triggers could not be installed (authority-epoch.ts
// install() fails, so authorityParts() is undefined at the confirm and at the send and W1 holds no authority stamp), that compare is the only
// clause that sees another connection's commit. Under a TEMP view named pragma_data_version the table form reads the view, so on
// cfd7934ad2 the plain send after a foreign commit is still a "match"; read by the PRAGMA statement it is an epochs miss.
// Entry: the turn's IX:13283 compare (lineage-warm.ts lineageTurnCovered via the r14 surface dispatch), after the warmer's real confirm.
// The commit lands inside that compare, right after W3'(2)'s last statement (anchorAdjacent, lineage-warm.ts:477) and before W3'(4): a
// commit before the dispatch is seen first by the turn's early E2 (prepareLineageCache moves the store gen), so W1 would miss "stamps" and
// the site would be unwitnessed. Between the two only W1 (store counters, no database read) and the send-replay revisions run.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { database } from "../database.ts";
import { HOT_DEADLINE, lineageThreadState, r14Surface } from "./testing/turnstart-r14-surface.ts";

const settle = (s: ReturnType<typeof r14Surface>) => s.advance(HOT_DEADLINE);
afterEach(() => { try { r14Surface().setLimits(null); } catch { /* RB: no surface */ } });

/** A plain cursorless thread confirmed warm on a connection with no authority triggers and a TEMP view named pragma_data_version answering 7. */
function warmWithoutAuthority() {
  // cursorless: no retained session, so the trace reads no session hold and W1 holds no authority stamp (with one, the missing triggers
  // fail W1 closed: undefined !== null at lineage-warm.ts:290)
  const s = r14Surface(); const [t] = s.fixture("plain", { cursorless: 1 });
  const db = database();
  // install() runs lazily on the first stamp read; a TEMP authority_epoch of another shape makes its INSERT fail, so it is never installed
  expect(db.prepare("SELECT count(*) AS n FROM sqlite_temp_master WHERE name LIKE 'authority_%'").get()!.n, "setup: no authority object yet").toBe(0);
  db.exec("CREATE TEMP TABLE authority_epoch(id INTEGER PRIMARY KEY); CREATE TEMP VIEW pragma_data_version AS SELECT 7 AS data_version; CREATE TABLE fixture_foreign(n INTEGER)");
  s.send(t!); s.dispatch(t!); settle(s);
  expect(lineageThreadState(t!), "setup: the confirm admitted the thread").toBe("warm");
  expect(db.prepare("SELECT count(*) AS n FROM sqlite_temp_master WHERE type='trigger' AND name LIKE 'authority_%'").get()!.n, "setup: the authority triggers were not installed").toBe(0);
  return { s, t: t! };
}
const misses = (s: ReturnType<typeof r14Surface>) => ({ ...s.counters().footprintMissByKind });
/** W3'(2)'s last statement (lineage-warm.ts:477, the anchor identity); run only by lineageTurnCovered. */
const ANCHOR_SQL = "SELECT id FROM messages WHERE thread_id=? AND rowid=?";
/** Runs `body` with `commit` fired once, right after the anchor identity statement returns. Returns how many times it fired. */
function commitAfterAnchor(commit: () => void, body: () => void): number {
  // the handle's own prepare (io-budget.ts instrumentDatabase sets it on the instance at open), so every statement of the compare passes here
  const db = database() as DatabaseSync & { prepare: DatabaseSync["prepare"] };
  const prepare = db.prepare;
  let fired = 0;
  db.prepare = function (this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (sql !== ANCHOR_SQL) return statement;
    const own = statement as unknown as { get: (...args: unknown[]) => unknown };
    const get = own.get.bind(statement);
    own.get = (...args) => { const row = get(...args); fired++; commit(); return row; };
    return statement;
  } as typeof prepare;
  try { body(); } finally { db.prepare = prepare; }
  return fired;
}
const foreignCommit = () => {
  const writer = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { writer.exec("INSERT INTO fixture_foreign VALUES(1)"); } finally { writer.close(); }
};

it("G09 lineage-warm.ts:381 control: with nothing committed the plain send is a match (no authority triggers, TEMP view pragma_data_version)", () => {
  const { s, t } = warmWithoutAuthority();
  s.send(t);
  let verdict = "";
  expect(commitAfterAnchor(() => {}, () => { verdict = s.dispatch(t).verdict; }), "setup: the compare reached the anchor identity once").toBe(1);
  expect(verdict, "nothing committed since the confirm: covered").toBe("match");
});

it("G09 lineage-warm.ts:381 rawEpochs: another connection's commit is an epochs miss of the plain send under a TEMP view named pragma_data_version", () => {
  const { s, t } = warmWithoutAuthority();
  s.send(t);
  const before = misses(s);
  let d!: ReturnType<typeof s.dispatch>;
  expect(commitAfterAnchor(foreignCommit, () => { d = s.dispatch(t); }), "setup: the other connection committed once, inside the compare").toBe(1);
  const after = misses(s);
  const moved = Object.fromEntries(Object.keys(after).filter(k => (after[k] ?? 0) !== (before[k] ?? 0)).map(k => [k, (after[k] ?? 0) - (before[k] ?? 0)]));
  expect({ verdict: d.verdict, moved }, "another connection committed after the confirm: W3'(4) epochs miss, never a match").toEqual({ verdict: "miss:not-covered", moved: { epochs: 1, "not-covered": 1 } });
});
