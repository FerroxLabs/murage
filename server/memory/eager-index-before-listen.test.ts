// SPDX-License-Identifier: AGPL-3.0-or-later
// rc13 round 2 (c): the eager optional indexes of an upgrade launch are made before the server listens, under the start-up note, so no CREATE INDEX
// holds the write lock after listen (rc13 real-data run: 137, 179 and 302 ms builds right after listen).
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { buildEagerIndexesBeforeListen, buildPreListenIndexes, OPTIONAL_INDEXES, optionalIndexReady } from "./optional-index.ts";
import { IDENTITY_CANON_INDEX, IDENTITY_PARTITION_INDEX, OWNER_PIN_INDEX, ownerPinIndexPresent, TOMBSTONE_FORGETS_INDEX, ELIGIBLE_SCOPE_KEY_INDEX, WAITING_REVIEW_INDEX } from "./schema.ts";
import { buildSyntheticV6 } from "./testing/upgrade-fast-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
// (1.0.18 TURNCACHE-FAILOPEN r4: the owner's forgets of message lines, a small partial index)
// (q1024-memsearch MAIN-RULING memint-6 (2): the eligible-walk index is preListen, made at EVERY open where it is missing, fresh installs included;
// it is asserted by the W-ELIG-INDEX rows below, not in this list)
const EAGER = [IDENTITY_CANON_INDEX, IDENTITY_PARTITION_INDEX, WAITING_REVIEW_INDEX, TOMBSTONE_FORGETS_INDEX];

it("an upgrade launch opens with every eager index made, and only those", () => {
  buildSyntheticV6(join(DATA_DIR, "messages.db"), { threads: 4, perThread: 6, payloadBytes: 50, receiptsPerThread: 1 });
  const db = database();
  for (const name of EAGER) expect(optionalIndexReady(db, name)).toBe(true);
  // the idle-gated ones (not eager) still wait for the owner to be away; the preListen owner-pin index is made at every open
  for (const index of OPTIONAL_INDEXES.filter(item => !item.eager && !item.preListen)) expect(optionalIndexReady(db, index.name)).toBe(false);
  expect(optionalIndexReady(db, OWNER_PIN_INDEX)).toBe(true);
});

it("a fresh installation makes the eager indexes at open, on its empty tables: no build after listen holds the write lock against the first messages (1.0.27)", () => {
  const db = database();
  for (const name of EAGER) expect(optionalIndexReady(db, name)).toBe(true);
  // the preListen eligible-walk index is made on an empty table (nothing to read)
  expect(optionalIndexReady(db, ELIGIBLE_SCOPE_KEY_INDEX)).toBe(true);
});

it("MEM-PIN-INDEX-BOOT: an ordinary launch of a file without the owner-pin index makes it before listen, and the first pin read seeks it", () => {
  let db = database();
  // a fresh installation makes it at open too (an empty table: nothing to read)
  expect(optionalIndexReady(db, OWNER_PIN_INDEX)).toBe(true);
  // a file an earlier build left without it (the idle-gated build never ran)
  db.exec(`DROP INDEX ${OWNER_PIN_INDEX}`);
  closeDatabase();
  db = database(); // not an upgrade launch: the schema is current
  expect(optionalIndexReady(db, OWNER_PIN_INDEX)).toBe(true);
  expect(ownerPinIndexPresent(db)).toBe(true);
  const read = `SELECT id,version FROM memory_records r INDEXED BY ${OWNER_PIN_INDEX} WHERE state='active' AND owner_pinned=1 AND scope_id IN (SELECT value FROM json_each(?)) ORDER BY id,version`;
  expect(db.prepare(`EXPLAIN QUERY PLAN ${read}`).all(JSON.stringify(["s-0", "s-3"])).map(row => String(row.detail)).join(" | ")).toMatch(/USING (COVERING )?INDEX memory_records_pinned/);
  // the next launch finds it: nothing is built again
  expect(buildPreListenIndexes(db, { log: false })).toEqual([]);
});

it("buildEagerIndexesBeforeListen builds each eager index once and skips the ones present", () => {
  const db = database();
  for (const name of EAGER) db.exec(`DROP INDEX ${name}`);
  expect(buildEagerIndexesBeforeListen(db, { log: false }).sort()).toEqual([...EAGER].sort());
  expect(buildEagerIndexesBeforeListen(db, { log: false })).toEqual([]);
  for (const name of EAGER) expect(optionalIndexReady(db, name)).toBe(true);
});

// q1024-memsearch MAIN-RULING memint-4 (a), through the app's own open path (database.ts: migration, then the eager builds under the start-up note):
// the upgrade launch makes the eligible-walk index, a second launch opens the same file cleanly and builds nothing again (the index is reused), and a
// start killed inside the index build (a real process, SIGKILL before its CREATE INDEX commits) leaves a file the next launch opens cleanly (quick_check
// ok) and, by itself (MAIN-RULING memint-6 (2): every launch that lacks it), builds it again before it returns.
it("W-ELIG-INDEX-RESTART the eligible-walk index: made by the upgrade launch, reused by the next, rebuilt after a start killed mid-build", async () => {
  const file = join(DATA_DIR, "messages.db");
  buildSyntheticV6(file, { threads: 4, perThread: 6, payloadBytes: 50, receiptsPerThread: 1 });
  let db = database();
  expect({ made: optionalIndexReady(db, ELIGIBLE_SCOPE_KEY_INDEX) }, "the upgrade launch made the index").toEqual({ made: true });
  closeDatabase();
  db = database();
  expect({ present: optionalIndexReady(db, ELIGIBLE_SCOPE_KEY_INDEX), builtAgain: buildEagerIndexesBeforeListen(db, { log: false }) }, "a second launch reuses it").toEqual({ present: true, builtAgain: [] });
  db.exec(`DROP INDEX ${ELIGIBLE_SCOPE_KEY_INDEX}`);
  closeDatabase(); await stopWalMaintenance(); // closeDatabase does not wait for the checkpointer's own connection; the process below must
  const { spawnSync } = await import("node:child_process");
  const sql = OPTIONAL_INDEXES.find(index => index.name === ELIGIBLE_SCOPE_KEY_INDEX)!.sql;
  const killed = spawnSync(process.execPath, ["-e", `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(${JSON.stringify(file)});db.exec('BEGIN IMMEDIATE');db.exec(${JSON.stringify(sql)});process.kill(process.pid,'SIGKILL');`], { encoding: "utf8" });
  expect({ signal: killed.signal }, `setup: the build was killed before its commit (${killed.stderr})`).toEqual({ signal: "SIGKILL" });
  db = database();
  expect({ present: optionalIndexReady(db, ELIGIBLE_SCOPE_KEY_INDEX), check: String(db.prepare("PRAGMA quick_check").get()?.quick_check) }, "the next launch opens cleanly and builds it again by itself").toEqual({ present: true, check: "ok" });
});

// q1024-memsearch MAIN-RULING memint-6 (2) / OPUS c9686cccfa HIGH-2 (a) / Astra precheck pass 3 (schema.ts:734, database.ts:477): the index is built
// eagerly on EVERY launch that lacks it, not only on an upgrade launch. A file already at the current schema (nothing migrates: the base made the
// index only under `migrating`, else waited for the idle-gated sweep) left without the index: an ordinary launch makes it before the open
// returns (before listen), with no builder call by the test, and the eligible walk's own plan then seeks it. Owner: q1024-memsearch.
it("W-ELIG-INDEX-LAUNCH an ordinary launch of a current-schema file without the eligible-walk index makes it before listen", () => {
  let db = database();
  db.exec(`DROP INDEX IF EXISTS ${ELIGIBLE_SCOPE_KEY_INDEX}`);
  closeDatabase();
  db = database(); // not an upgrade launch: the schema is current
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id,version FROM memory_records WHERE scope_id=? AND state<>'deleted' AND (id,version)>(?,?) ORDER BY id,version").all("s-launch", "", -1).map(row => String(row.detail)).join(" | ");
  expect({ present: optionalIndexReady(db, ELIGIBLE_SCOPE_KEY_INDEX), seeks: /memory_records_scope_key/.test(plan) }, `an ordinary launch made it before listen (plan: ${plan})`).toEqual({ present: true, seeks: true });
  // the next launch finds it: nothing is built again
  expect(buildPreListenIndexes(db, { log: false })).toEqual([]);
});
