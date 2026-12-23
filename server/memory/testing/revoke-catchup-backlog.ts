// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this helper and its callers = q1024-revokecatchup (revoke-catchup-1024.test.ts, revoke-catchup-boot-1024.test.ts).
// The owed revoke backlog the catch-up witnesses start on: the measured mix of memv2-c-pace-backlog-1021 (inherit rows as revoke-commit.ts
// inheritMarks leaves them; line/thread jobs; bulks through the real bulk API, some already past their flow phase).
import * as commit from "../revoke-commit.ts";
import * as marker from "../revoke-marker.ts";
import type { WritetimeFixture } from "./writetime-fixture.ts";

export type BacklogShape = { inherit: number; thread: number; line: number; bulkMark: number; bulkFlow: number };
const count = (db: WritetimeFixture["db"], sql: string, ...args: Array<string | number>) => Number(Object.values(db.prepare(sql).get(...args) ?? { n: NaN })[0]);

function lineJob(x: WritetimeFixture, id: number, kind: "line" | "thread"): void {
  x.reply(`line-${id}`, "reply", id * 10).job(id, id * 10 + 1).pending(`line-${id}`, 1, id);
  x.db.prepare("UPDATE memory_revoke_jobs SET phase='mark',kind=? WHERE revoke_id=?").run(kind, id);
  marker.enqueueNode(x.db, id, { kind: "line", threadId: `line-${id}`, lsn: id * 10 });
}
/** Deterministic: two calls on two fixtures build the same file. Probes: every revoked line, each bulk thread's owner line, a control.
 * `after`: the revoke ids (and lsns, ten apiece) start above it, for a file that already holds some (a server that has run). */
/** `bulkCause`: the cause the bulks are opened with. DESIGN-REVOKE-SIMPLE-1026 ends an activated bulk 'done' at once unless it is a fold
 * bulk (revoke-commit.ts activateBulkRevoke), so a backlog whose bulks must still be narrowing or marking at the start passes "fold". */
export function seedRevokeBacklog(x: WritetimeFixture, SHAPE: BacklogShape, after = 0, bulkCause = "seed"): Array<{ thread: string; id: string }> {
  x.db.exec("PRAGMA journal_mode=WAL");
  x.db.exec("BEGIN");
  const probes: Array<{ thread: string; id: string }> = [];
  let id = after;
  for (let i = 0; i < SHAPE.inherit; i++) {
    id++;
    const thread = `line-${id}`, lsn = id * 10;
    x.reply(thread, "reply", lsn).denyLine(thread, lsn, id).pending(thread, lsn, id);
    x.db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'inherit',?,?,?,'mark','','active')").run(id, JSON.stringify({ kind: "inherit", cause: "inherit" }), lsn, lsn + 1);
    marker.enqueueNode(x.db, id, { kind: "line", threadId: thread, lsn });
    probes.push({ thread, id: "reply" });
  }
  for (let i = 0; i < SHAPE.thread; i++) { lineJob(x, ++id, "thread"); probes.push({ thread: `line-${id}`, id: "reply" }); }
  for (let i = 0; i < SHAPE.line; i++) { lineJob(x, ++id, "line"); probes.push({ thread: `line-${id}`, id: "reply" }); }
  x.db.prepare("UPDATE memory_lsn SET next=? WHERE id=1").run((id + 1) * 10);
  for (let i = 0; i < SHAPE.bulkMark + SHAPE.bulkFlow; i++) {
    const thread = `bulk-${i}`, lsn = count(x.db, "SELECT next FROM memory_lsn WHERE id=1");
    x.owner(thread, "u", lsn).reply(thread, "reply", lsn + 1, { turnLsn: lsn });
    const bulk = commit.openBulkRevoke(x.db, bulkCause, false);
    commit.commitRevoke(x.db, { kind: "line", threadId: thread, messageIds: ["reply"], cause: "forget" }, { inline: false, into: bulk });
    commit.activateBulkRevoke(x.db, bulk);
    if (i < SHAPE.bulkMark) for (let n = 0; n < 1000 && String(x.db.prepare("SELECT phase FROM memory_revoke_jobs WHERE revoke_id=?").get(bulk)!.phase) === "flow"; n++) marker.markerSlice(x.db, 1, Number.POSITIVE_INFINITY, null, 1, { only: bulk });
    probes.push({ thread, id: "reply" }, { thread, id: "u" });
  }
  const head = count(x.db, "SELECT next FROM memory_lsn WHERE id=1") + 10;
  x.owner("control", "c", head);
  probes.push({ thread: "control", id: "c" });
  x.db.exec("COMMIT");
  return probes;
}
