// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * q1026-m300s2rest (M300, owners: this hold = q1026-m300s2rest; the repair = q1026-s2rest; re-qualification = q1026-m300qual). On the
 * owner's copy the M19 S2-REST repair (s2rest-repair.ts repairPage) ran a page every pauseMs beside the start's catch-up and took the log
 * to 105 MiB in minute 1. The runner now holds its pages while the start's owed work runs (memory-revocation.ts startupWorkOwed) and runs
 * them after, with nothing else changed. Fixture: a kept chat whose walk marks the repair moves, and one pending receipt (term R, armed at
 * listen by armStartupWork; nothing drains it here, so it ends at its stall bound).
 * H1 (q1026-memperf3 (B), MAIN r67) the walk finishes while R is still owed: R stayed owed for the whole 39-min catch-up on the owner's
 * copy (G04M-1026) and held the walk with it (base 4916493a72: no page until R ends). H2 the runner finishes the repair.
 * H3 the repaired rows equal, byte for byte, the same fixture repaired with no start work owed.
 * H4 no page while a ready copier has 32 MiB or more of the log uncopied (a reader in another process pins it); the repair finishes once
 * the reader ends (on 41a56ee78c, hold only, the pages ran into the pinned log: 308 MiB on the owner's copy once the start's work ended).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance, walMaintenanceReady } from "../wal-maintenance.ts";
import { denyLookup } from "./deny-read.ts";
import { ensureBotScope } from "./lessons.ts";
import { resetLineageBackfillForTest } from "./lineage-backfill.ts";
import { closeTurnLineage, openTurnLineage } from "./lineage-write.ts";
import * as revocation from "./memory-revocation.ts";
import { writeLine, writeRange } from "./revoke-marker.ts";
import { downgradeMemorySchema } from "./schema.ts";
import { CONTENT } from "./testing/writetime-fixture.ts";

const db = database;
const row = (sql: string, ...args: (string | number)[]) => db().prepare(sql).get(...args);
const cursor = () => row("SELECT done,cursor,skipped FROM transcript_index_state WHERE name='revoke_repair_cursor'");
const at = (t: string, i: number) => Number(row("SELECT lsn FROM memory_line_lineage WHERE thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=?) AND message_id=?", t, t + i)!.lsn);
const owner = (t: string, ...ids: number[]) => ids.map(i => denyLookup(db(), { threadId: t, lines: [{ messageId: t + i, author: "generated" }] }, CONTENT).get(t + i)!.state);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const STALL_MS = 1500;
const DUMP = ["memory_deny_point", "memory_deny_range", "memory_deny_object", "memory_revoke_audience"];
const dump = () => DUMP.map(t => db().prepare(`SELECT * FROM ${t}`).all().map(r => JSON.stringify(r)).sort().join("\n")).join("\n--\n");

beforeEach(() => {
  revocation.stopMemoryRevocation(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
});
afterEach(async () => { revocation.stopMemoryRevocation(); revocation.resetStartupReceiptsForTest(); revocation.setStartupArmStallForTest(); closeDatabase(); await stopWalMaintenance(); });

/** Kept chats with walk marks no fact names, the repair cursor armed by the v15 -> v16 step, and one pending receipt; reopened (the open
 * runs the repair's first page, one chat: database.ts). Returns the cursor the open left. */
function fixture(): unknown {
  for (const t of ["k", "m"]) {
    transaction(() => {
      appendMessage(t, { id: t, at: 1, role: "user", kind: "text", text: t });
      for (let i = 0; i < 40; i++) {
        const turn = openTurnLineage(db(), { threadId: t, turnId: t + i });
        try { appendMessage(t, { id: t + i, at: 2 + i, role: "bot", kind: "text", text: t + i, parentId: i ? t + (i - 1) : t }); } finally { closeTurnLineage(turn); }
      }
    });
    transaction(() => { for (let i = 0; i < 40; i++) if (i % 7) writeLine(db(), 100 + (i % 3), t, at(t, i), ["inherit", "delete-conversation", "upgrade-seed", "retire"][i % 4]!); });
    writeRange(db(), 110, t, at(t, 20), at(t, 25), "inherit");
  }
  const scope = ensureBotScope(db(), "garden");
  db().prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at,owner_pinned) VALUES('fixture-rec',1,?,'fact','t','owner-statement','active',0,1,0)").run(scope);
  db().prepare("INSERT INTO memory_projection_receipts VALUES('fixture-rec',1,1,'pending','pending',NULL)").run();
  downgradeMemorySchema(db(), 15);
  revocation.stopMemoryRevocation(); closeDatabase();
  const left = cursor();
  expect(left).toEqual({ done: 0, cursor: 1, skipped: 0 });
  expect(owner("m", 1, 22)).toEqual(["withheld", "withheld"]);
  return left;
}

async function repaired(arm: boolean): Promise<string> {
  const left = fixture();
  revocation.setStartupArmStallForTest(STALL_MS);
  if (arm) {
    // receipts the start owes and drains for the whole wait, as the catch-up commits them (worker-controller.ts receiptsStep)
    const scope = ensureBotScope(db(), "garden");
    transaction(() => { for (let n = 0; n < 500; n++) {
      db().prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at,owner_pinned) VALUES(?,1,?,'fact','t','owner-statement','active',0,1,0)").run(`owed-${n}`, scope);
      db().prepare("INSERT INTO memory_projection_receipts VALUES(?,1,1,'pending','pending',NULL)").run(`owed-${n}`);
    } });
    revocation.armStartupWork(db());
  }
  const drain = arm ? setInterval(() => revocation.startupReceiptsCommitted(db(), 1), 200) : undefined;
  revocation.wakeMemoryRevocation(db, { pauseMs: 1, retryMs: 50 });
  try {
    if (arm) {
      // H1 (q1026-memperf3 (B), MAIN r67: the walk's hold drops the receipts term): R is owed for the whole wait, and the walk finishes in it
      expect(cursor(), "fixture: the repair is owed").toEqual(left);
      for (const end = Date.now() + 10 * STALL_MS; cursor() !== undefined && Date.now() < end;) await sleep(50);
      expect(revocation.startupWorkOwed(), "fixture: the start's receipts are still owed").toBe(true);
      expect(cursor(), "the repair finished while the start's receipts are still owed").toBeUndefined();
    }
  } finally { clearInterval(drain); }
  await revocation.memoryRevocationIdle();
  // H2: the repair ran to its end
  expect(cursor(), "the repair finished").toBeUndefined();
  expect(owner("k", 1, 22)).toEqual(["shown", "shown"]);
  expect(owner("m", 1, 22, 39)).toEqual(["shown", "shown", "shown"]);
  return dump();
}

it("H1-H3 the S2-REST repair waits for the start's owed work, then finishes with the same rows", async () => {
  const held = await repaired(true);
  revocation.stopMemoryRevocation(); revocation.resetStartupReceiptsForTest(); closeDatabase(); resetLineageBackfillForTest();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  db().exec("UPDATE memory_lineage_cert SET ready=1,phase='done' WHERE id=1");
  const free = await repaired(false);
  // H3: byte-identical repair result (the -2 rows, the pins, the audience row)
  expect(held.length).toBeGreaterThan(1000);
  expect(held).toBe(free);
}, 60_000);

/** A reader in its own process: a read transaction on messages.db, begun now and held until `release` (as m300-earlyarm-1026.test.ts). */
async function holdReader(): Promise<{ release: () => Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true }); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_meta").get();
    process.stdout.write("held\\n"); process.stdin.on("end", () => { db.exec("COMMIT"); db.close(); process.exit(0); }); process.stdin.resume();`, join(DATA_DIR, "messages.db")], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => { child.stdout!.on("data", chunk => { if (String(chunk).includes("held")) resolve(); }); child.once("exit", code => reject(new Error(`reader exited ${code}`))); });
  return { release: async () => { const exited = new Promise(resolve => child.once("exit", resolve)); child.stdin!.end(); await exited; } };
}
const walMiB = () => { try { return statSync(join(DATA_DIR, "messages.db-wal")).size / 1048576; } catch { return 0; } };

it("H4 the S2-REST repair waits while a ready copier has 32 MiB of the log uncopied, then finishes once it is copied", async () => {
  const left = fixture();
  db().exec("CREATE TABLE IF NOT EXISTS fixture_pad(b BLOB)");
  for (const end = Date.now() + 30_000; !walMaintenanceReady() && Date.now() < end;) await sleep(20);
  const reader = await holdReader();
  let released = false;
  try {
    db().prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<48) INSERT INTO fixture_pad(b) SELECT randomblob(1048576) FROM seq").run();
    expect({ ready: walMaintenanceReady(), uncopied: walMiB() > 40 && walMiB() < 512, owed: revocation.startupWorkOwed() }, "a ready copier, 40-512 MiB the pinned reader keeps uncopied, no start work").toEqual({ ready: true, uncopied: true, owed: false });
    revocation.wakeMemoryRevocation(db, { pauseMs: 1, retryMs: 50 });
    await sleep(1000);
    expect(cursor(), "no repair page while the log is uncopied").toEqual(left);
    expect(owner("m", 1, 22)).toEqual(["withheld", "withheld"]);
    await reader.release(); released = true;
    await revocation.memoryRevocationIdle();
    expect(cursor(), "the repair finished once the log was copied").toBeUndefined();
    expect(owner("m", 1, 22, 39)).toEqual(["shown", "shown", "shown"]);
  } finally { if (!released) await reader.release(); }
}, 120_000);
