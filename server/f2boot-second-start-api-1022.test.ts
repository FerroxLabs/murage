// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1022-f2boot-fable (where the quarantine version stamps are kept, memory/revoke-marker.ts writeQuarantineStamp). Owner of the other
// side (the start-time retry rule and the job quarantine itself): q1022-revokehealth-opus. Owner of the schema check: memory/schema.ts.
// F2BOOT (1.0.22 re-cut 7a0f134ff9): the start at listen made a table the schema does not list (memory_revoke_quarantine), so the NEXT
// start of the same data folder was refused by validateMemorySchema and ended before listen. Through the real server: a data folder is
// started three times with an older build's quarantined forget in it; every start reaches listen and no memory object outside the schema is
// left behind. Since DESIGN-REVOKE-SIMPLE-1026 (UPGRADE steps 1-2, revoke-commit.ts settleOlderBuildRevokes at database.ts open) the open
// ends that job 'done' and drops its pending window, and the forget's durable deny row stays: what it hid stays hidden with no walk, so
// nothing is left to quarantine, stamp or tell the owner. The runtime quarantine and its stamp are witnessed in revokehealth-nullstamp-1022
// and revokehealth-owed-api-1022.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { runningAppVersion } from "./memory/app-version.ts";

let fixture: VerificationServer;
beforeAll(async () => { fixture = await launchVerificationServer(process.env); }, 60000);
afterAll(async () => { await fixture?.close(); });
const owedIds = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  const body = await (await fetch(`${fixture.info.url}/api/deletions/owed`, { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } })).json() as { notices: Array<{ id: string }> };
  return body.notices.map(notice => notice.id);
};
const read = <T>(run: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); return run(db); } finally { db.close(); } };
const stateOf = (id: number) => read(db => db.prepare("SELECT state FROM memory_revoke_jobs WHERE revoke_id=?").get(id)?.state ?? null);
const countOf = (sql: string, id: number) => read(db => Number(db.prepare(sql).get(id)?.n ?? -1));
const denyRows = (id: number) => countOf("SELECT count(*) AS n FROM memory_deny_point WHERE revoke_id=? AND thread_id='th-f2boot-fixture'", id);
const pendingRows = (id: number) => countOf("SELECT count(*) AS n FROM memory_deny_pending WHERE revoke_id=?", id);
const stampRows = (id: number) => countOf("SELECT count(*) AS n FROM memory_scope_bindings WHERE id='memory-revoke-quarantine:' || ?", id);
/** A restart that says how it ended: "listening", or the first words of why the server did not come up. */
const startAgain = () => fixture.restart().then(() => "listening", (error: unknown) => String((error as Error)?.message ?? error).split(";")[0]);

it("W-SECOND-START a data folder with an older build's quarantined forget starts again and again: every start listens, the forget is settled and stays hidden", async () => {
  expect(runningAppVersion()).toMatch(/^\d+\.\d+\.\d+/);
  // an older build's forget quarantined with no stamp: its durable deny row on a line, and the pending window it held while quarantined
  read(db => {
    db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(990002,'line','{}',1,1,'mark','','quarantined')").run();
    db.prepare("INSERT INTO memory_deny_point(thread_id,lsn,revoke_id,mark_lsn,reason) VALUES('th-f2boot-fixture',1,990002,1,'line')").run();
    db.prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('th-f2boot-fixture',1,990002)").run();
  });
  const second = await startAgain();
  const settled = [stateOf(990002), denyRows(990002), pendingRows(990002)];
  const third = second === "listening" ? await startAgain() : "not tried";
  // base 7a0f134ff9: the start after a listen pass is "verification server exited before it was ready" (MEMORY_SCHEMA_UNSUPPORTED at the store's open)
  expect([second, third]).toEqual(["listening", "listening"]);
  // the second start's open settled the job: 'done', its deny row kept (the line stays hidden), its window gone
  expect(settled).toEqual(["done", 1, 0]);
  // the third start finds nothing owed and changes nothing; no stamp and nothing outside the schema was made
  expect([stateOf(990002), denyRows(990002), pendingRows(990002), stampRows(990002)]).toEqual(["done", 1, 0, 0]);
  expect(read(db => db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory_revoke_quarantine%'").all())).toEqual([]);
  // nothing is left unfinished, so the owner is not told of a quarantined forget
  expect(await owedIds()).not.toContain("revoke:quarantined");
}, 180000);
