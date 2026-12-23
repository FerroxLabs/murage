// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the walk's enqueue (revoke-marker.ts enq) + this witness = q1026-revokestorm; the start's catch-up (memory-revocation.ts) =
// q1024-revokecatchup; the real server start (index.ts) and testing/strict-fs.ts keep their owners; rulings = MAIN (n4:19548 (2)).
// End to end on the real start (node server/index.ts): the owner's 1.0.25 store held memory revise jobs in their mark phase, and the start's
// catch-up walked them (2.0M pops for 794k distinct nodes). Here two revise jobs (one hard, one soft, as revoke-commit.ts seeds a revise)
// over one record chain are left owed in the app's own messages.db; the server walks them to the end at its start (the catch-up when they
// are still owed at the runner's first tick, else the start's drain: both call markerSlice -> enq). A persistent probe trigger
// on the frontier counts every node the walk enqueued, per job: a walked child is never enqueued again, and every mark is still written.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as marker from "./revoke-marker.ts";
import { WritetimeFixture } from "./testing/writetime-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { healthOk, sleep, startServer, waitExited } from "../testing/strict-fs.ts";

const CHAIN = 40, WALK_MS = 120_000;
const posixOnly = describe.skipIf(process.platform === "win32");
const n = (db: DatabaseSync, sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number } | undefined)?.n ?? Number.NaN);
const owed = (db: DatabaseSync) => n(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");

posixOnly("the walk at the real server's start enqueues each node once per job", () => {
  it(`two revise jobs owed at start over a ${CHAIN + 1}-record chain: each job enqueues object:record:* and each record once, and writes every mark`, async () => {
    const home = mkdtempSync(join(tmpdir(), "murage-rsboot-")), data = join(home, ".murage"), file = join(data, "messages.db");
    try {
      mkdirSync(data, { recursive: true });
      // start 0: the real server makes its files; a clean stop
      const port = await freePortBlock([0, 1]);
      const first = startServer(home, port);
      expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
      first.child.kill("SIGTERM"); expect(await waitExited(first), first.out().slice(-4000)).toBe(true);
      // the owed work, written into the app's own messages.db as the 1.0.25 store held it
      const seedDb = new DatabaseSync(file);
      let ids: number[];
      try {
        const f = new WritetimeFixture(seedDb).cert(true);
        f.scope("s1");
        for (let i = 0; i <= CHAIN; i++) f.record(`rec-${i}`, 1, "s1");
        for (let i = 0; i < CHAIN; i++) f.derive(`rec-${i}`, 1, `rec-${i + 1}`, 1);
        const top = n(seedDb, "SELECT coalesce(max(revoke_id),0) AS n FROM memory_revoke_jobs");
        ids = [top + 1, top + 2];
        const root = JSON.stringify({ kind: "memory", cause: "revise", ref: { kind: "record", id: "rec-0" } });
        for (const id of ids) seedDb.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'memory',?,10,10,'mark','','active')").run(id, root);
        marker.enqueueNode(seedDb, ids[0], { kind: "record", id: "rec-0", version: 1 });
        marker.enqueueNode(seedDb, ids[1], { kind: "record", id: "rec-0", version: marker.softVersion(1) });
        // the probe: a persistent table + trigger (the server's own connection fires it); it records, it changes nothing the walk reads
        seedDb.exec("CREATE TABLE rs_enq_probe(revoke_id INTEGER, node TEXT)");
        seedDb.exec("CREATE TRIGGER rs_enq_probe_t AFTER INSERT ON memory_revoke_frontier BEGIN INSERT INTO rs_enq_probe(revoke_id,node) VALUES(NEW.revoke_id,NEW.node); END");
      } finally { seedDb.close(); }
      // start 1: the real start walks the owed jobs (`armed`: whether its catch-up took them; logged, not asserted: on a fixture this small
      // the start's drain often walks them before the runner's first tick)
      const one = startServer(home, port);
      expect(await healthOk(port, one), one.out().slice(-4000)).toBe(true);
      const look = new DatabaseSync(file, { readOnly: true });
      try {
        const t0 = Date.now();
        while (Date.now() - t0 < WALK_MS && owed(look) > 0) await sleep(100);
        const left = owed(look), armed = one.out().includes("finishing the revoke walk left owed");
        one.child.kill("SIGTERM"); expect(await waitExited(one), one.out().slice(-4000)).toBe(true);
        expect({ left, frontier: n(look, "SELECT count(*) AS n FROM memory_revoke_frontier") }).toEqual({ left: 0, frontier: 0 });
        const star = JSON.stringify({ kind: "object", objectKind: "record", id: "*" });
        const per = (id: number) => ({
          star: n(look, "SELECT count(*) AS n FROM rs_enq_probe WHERE revoke_id=? AND node=?", id, star),
          records: n(look, "SELECT count(*) AS n FROM rs_enq_probe WHERE revoke_id=? AND node LIKE '{\"kind\":\"record\"%'", id),
          objects: n(look, "SELECT count(*) AS n FROM rs_enq_probe WHERE revoke_id=? AND node LIKE '{\"kind\":\"object\"%'", id),
        });
        const marks = n(look, "SELECT count(*) AS n FROM memory_deny_object WHERE kind='record' AND id<>'*' AND revoke_id=?", ids[0]);
        console.info(`RSBOOT armed=${armed} ids=${ids.join(",")} hard=${JSON.stringify(per(ids[0]))} soft=${JSON.stringify(per(ids[1]))} marks=${marks}`);
        // every record of the chain is marked by the hard walk
        expect(marks).toBe(CHAIN + 1);
        // the behaviour: each job enqueues the shared wildcard once and each later record once (the base: the wildcard once per record walked)
        expect({ hard: per(ids[0]), soft: per(ids[1]) }).toEqual({ hard: { star: 1, records: CHAIN, objects: CHAIN + 2 }, soft: { star: 1, records: CHAIN, objects: CHAIN + 2 } });
      } finally { look.close(); }
    } finally { await removeTempDir(home); }
  }, 300_000);
});
