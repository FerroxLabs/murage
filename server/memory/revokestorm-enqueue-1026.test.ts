// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the walk's enqueue (revoke-marker.ts enq) + this witness = q1026-revokestorm; the runner's pacing (memory-revocation.ts,
// revoke-budget.ts) = q1026-l3memcore (M06); rulings = MAIN (n4:19548 (2)).
// The owner's idle storm after catch-up (1.0.25 store, train fd2ee97fef): three memory revise jobs walked 794k distinct nodes in 2.0M pops,
// 61% of them a node the same job had already walked. Every record node enqueued the shared object:record:* again (and every source
// object:source:*): its pop only found its own visit row. A walked child is not enqueued again; every mark is still written.
import { afterEach, beforeEach, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import * as marker from "./revoke-marker.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";

const CHAIN = 40;
let f: WritetimeFixture;
beforeEach(() => { f = new WritetimeFixture().cert(true); });
afterEach(() => { f.close(); });

const n = (db: DatabaseSync, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? 0);
const tx = <T>(db: DatabaseSync, run: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const out = run(); db.exec("COMMIT"); return out; } catch (e) { if (db.isTransaction) db.exec("ROLLBACK"); throw e; } };

it(`a memory revise walk over a chain of ${CHAIN + 1} records enqueues the shared object:record:* once, and writes every record mark`, () => {
  const db = f.db;
  f.scope("s1");
  for (let i = 0; i <= CHAIN; i++) f.record(`rec-${i}`, 1, "s1");
  for (let i = 0; i < CHAIN; i++) f.derive(`rec-${i}`, 1, `rec-${i + 1}`, 1);
  // the job as the owner's store held it: a memory revise in its mark phase, its root record in the frontier
  db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(1,'memory',?,10,10,'mark','','active')")
    .run(JSON.stringify({ kind: "memory", cause: "revise", ref: { kind: "record", id: "rec-0" } }));
  marker.enqueueNode(db, 1, { kind: "record", id: "rec-0", version: 1 });
  // every frontier row the walk writes, by node (a TEMP trigger on this connection: it records, it changes nothing the walk reads)
  db.exec("CREATE TEMP TABLE enq_probe(node TEXT)");
  db.exec("CREATE TEMP TRIGGER enq_probe_t AFTER INSERT ON main.memory_revoke_frontier BEGIN INSERT INTO enq_probe(node) VALUES(NEW.node); END");
  // the runner's walk (memory-revocation.ts tick: one markerSlice per transaction) until no marker work is left
  let slices = 0;
  while (marker.markerWorkPending(db) && slices < 10_000) { tx(db, () => marker.markerSlice(db, 256)); slices++; }
  const star = n(db, "SELECT count(*) AS n FROM enq_probe WHERE node=?", JSON.stringify({ kind: "object", objectKind: "record", id: "*" }));
  const walked = {
    finished: !marker.markerWorkPending(db) && n(db, "SELECT count(*) AS n FROM memory_revoke_frontier") === 0,
    recordMarks: n(db, "SELECT count(*) AS n FROM memory_deny_object WHERE kind='record' AND revoke_id=1"),
  };
  expect(walked).toEqual({ finished: true, recordMarks: CHAIN + 1 });
  // the behaviour: the shared wildcard object is enqueued by the first record only (the base enqueued it once per record: CHAIN + 1)
  expect(star).toBe(1);
  // and nothing else is enqueued twice: one row per record after the root, one per record's own object, one wildcard
  expect(n(db, "SELECT count(*) AS n FROM enq_probe")).toBe(CHAIN + (CHAIN + 1) + 1);
});

it(`two revise jobs, one soft (as a real revise seeds it), each walking the same ${CHAIN + 1}-record chain: each enqueues object:record:* once, neither skips the other's nodes`, () => {
  const db = f.db;
  f.scope("s1");
  for (let i = 0; i <= CHAIN; i++) f.record(`rec-${i}`, 1, "s1");
  for (let i = 0; i < CHAIN; i++) f.derive(`rec-${i}`, 1, `rec-${i + 1}`, 1);
  const root = JSON.stringify({ kind: "memory", cause: "revise", ref: { kind: "record", id: "rec-0" } });
  for (const id of [1, 2]) db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'memory',?,10,10,'mark','','active')").run(id, root);
  // job 1 hard, job 2 soft (revoke-commit.ts seeds a revise's record as softVersion): the soft walk's visit keys carry "~"
  marker.enqueueNode(db, 1, { kind: "record", id: "rec-0", version: 1 });
  marker.enqueueNode(db, 2, { kind: "record", id: "rec-0", version: marker.softVersion(1) });
  // a third revoke mid-walk has already walked the same objects: its visit rows are its own, never this walk's
  for (const key of ["o:record:*", ...Array.from({ length: CHAIN + 1 }, (_, i) => `o:record:rec-${i}`)]) db.prepare("INSERT INTO memory_revoke_reached(revoke_id,thread_id,from_lsn) VALUES(3,?,0)").run(key);
  db.exec("CREATE TEMP TABLE enq_probe(revoke_id INTEGER, node TEXT)");
  db.exec("CREATE TEMP TRIGGER enq_probe_t AFTER INSERT ON main.memory_revoke_frontier BEGIN INSERT INTO enq_probe(revoke_id,node) VALUES(NEW.revoke_id,NEW.node); END");
  let slices = 0;
  while (marker.markerWorkPending(db) && slices < 10_000) { tx(db, () => marker.markerSlice(db, 256)); slices++; }
  const star = JSON.stringify({ kind: "object", objectKind: "record", id: "*" });
  const per = (id: number) => ({
    star: n(db, "SELECT count(*) AS n FROM enq_probe WHERE revoke_id=? AND node=?", id, star),
    records: n(db, "SELECT count(*) AS n FROM enq_probe WHERE revoke_id=? AND node LIKE '{\"kind\":\"record\"%'", id),
    objects: n(db, "SELECT count(*) AS n FROM enq_probe WHERE revoke_id=? AND node LIKE '{\"kind\":\"object\"%'", id),
  });
  expect({ finished: !marker.markerWorkPending(db), hardMarks: n(db, "SELECT count(*) AS n FROM memory_deny_object WHERE kind='record' AND revoke_id=1") })
    .toEqual({ finished: true, hardMarks: CHAIN + 1 });
  // each job walks the whole chain itself (a key is the job's own), and its wildcard object once
  expect({ hard: per(1), soft: per(2) }).toEqual({ hard: { star: 1, records: CHAIN, objects: CHAIN + 2 }, soft: { star: 1, records: CHAIN, objects: CHAIN + 2 } });
});
