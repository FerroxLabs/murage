// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r25 (owner: q1025-forgetblank; ruling MAIN-RULING :18229 (2); the Forget = the memory route, settings.ts memoryOwnerRoute,
// the handler of POST /api/memory/action, run by server/testing/forgetkill-1025-child.ts; the kill = forgetkill-1025-preload.mjs).
// An owner record Forget owes its whole index cleanup in its own commit: the process killed right after that commit (after:0, before any
// step of its job) leaves every version it ended with its index receipts delete-pending, so the next start removes them all at once as
// owner work. Before r25 they were flipped one by one by the job's paced expand slices, and forgetkill-1025.test.ts:318 saw the
// removal parked past the minute roll. Rows: the record's own versions (receipts, and state deleted so the worker's removal lands) and a
// closure member (a same-bytes copy, memory-revocation.ts forgetClosure); a sibling on other bytes of the message stays indexed.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crashSignal } from "../testing/forget-crash.ts";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { stopMemoryRevocation } from "./memory-revocation.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { insertMemoryRecord } from "./record-write.ts";
import { setMemoryMode } from "./repository.ts";

const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, "..", "testing", "forgetkill-1025-child.ts");
const PRELOAD = join(here, "..", "testing", "forgetkill-1025-preload.mjs");
const NOW = Date.now() - 3_600_000;
const BOT = "finch", THREAD = "finch-direct", MESSAGE = `message:${THREAD}:m-owed`;
const LINE = "The gate code is 4471. The fern sits by the window.";
const roster: MemoryRoster = { bots: [{ id: BOT, threadId: THREAD, section: "Ops" }], groups: [] };

beforeEach(async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
});
afterEach(() => { stopMemoryRevocation(); closeDatabase(); });

/** A record version resting on bytes [start,end) of the captured message, already indexed (its receipt 'indexed', as the worker leaves it). */
function rest(id: string, version: number, kind: "fact" | "source", start: number, end: number) {
  const db = database(), row = db.prepare("SELECT scope_id,revision FROM memory_sources WHERE id=?").get(MESSAGE)!;
  insertMemoryRecord(db, { id, version, scopeId: String(row.scope_id), kind, text: LINE.slice(start, end), assertion: "owner-statement", state: "active", validFrom: NOW, createdAt: NOW });
  db.prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,?,?)").run(id, version, MESSAGE, Number(row.revision), start, end);
  db.prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'indexed','indexed',NULL) ON CONFLICT(record_id,record_version,index_generation) DO UPDATE SET lexical_status='indexed',embedding_status='indexed'").run(id, version);
}

it("an owner record Forget killed right after its own commit leaves every version it ended owed to the index (delete-pending)", { timeout: 180_000 }, async () => {
  const db = database();
  db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(THREAD, "m-owed", NOW, LINE, JSON.stringify({ id: "m-owed", role: "user", kind: "text", text: LINE, at: NOW }));
  captureSource(db, { id: MESSAGE, threadId: THREAD, messageId: "m-owed", kind: "text", speaker: "owner", outcome: "recorded", text: LINE });
  const code = LINE.indexOf("."), fern = code + 2;
  rest("fixture-owed-target", 1, "fact", 0, code + 1);
  rest("fixture-owed-target", 2, "fact", 0, code + 1);
  rest("fixture-owed-copy", 1, "fact", 0, code + 1);       // the same bytes: a closure member
  rest("fixture-owed-sibling", 1, "fact", fern, LINE.length); // other bytes: keeps the message (KEEPS_SIBLING)
  closeDatabase(); await stopWalMaintenance();

  const run = spawnSync(process.execPath, ["--import", pathToFileURL(PRELOAD).href, CHILD, "record", "fixture-owed-target"], {
    env: { ...process.env, MURAGE_DATA_DIR: DATA_DIR, FORGETKILL_1025_CHILD: "1", FORGETKILL_BOT: BOT, FORGETKILL_THREAD: THREAD, FORGETKILL_AT: "after:0" }, encoding: "utf8", timeout: 120_000 });
  const out = `${run.stdout}${run.stderr}`;
  // preconditions, not the witness: the Forget's own commit (0) is durable and the process died before any later statement
  expect(crashSignal(run.signal, run.status, out), out).toBe("SIGKILL");
  expect(out).toContain("FORGETKILL-POINT after:0");

  const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  const status = (id: string) => look.prepare("SELECT record_version AS v,lexical_status AS l,embedding_status AS e FROM memory_projection_receipts WHERE record_id=? ORDER BY record_version").all(id).map(row => `${row.v}:${row.l}/${row.e}`);
  const ended = (id: string) => Boolean(look.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='record' AND target_id=? AND revision IS NULL").get(id));
  try {
    // the Forget did end each of them in that commit (its tombstones), and kept the sibling
    expect([ended("fixture-owed-target"), ended("fixture-owed-copy"), ended("fixture-owed-sibling")]).toEqual([true, true, false]);
    // the behavioural rows, one per site: each ended version's index removal is owed from the Forget's own commit
    expect(status("fixture-owed-target"), "the forgotten record's own versions").toEqual(["1:delete-pending/delete-pending", "2:delete-pending/delete-pending"]);
    expect(status("fixture-owed-copy"), "a closure member (same bytes)").toEqual(["1:delete-pending/delete-pending"]);
    // and the record's versions are deleted in that commit, so the worker's removal of them lands (not left owed until the job's expand)
    expect(look.prepare("SELECT version AS v,state AS s FROM memory_records WHERE id=? ORDER BY version").all("fixture-owed-target").map(row => `${row.v}:${row.s}`), "the forgotten record's state").toEqual(["1:deleted", "2:deleted"]);
    // and nothing that was not ended: the sibling stays indexed
    expect(status("fixture-owed-sibling")).toEqual(["1:indexed/indexed"]);
  } finally { look.close(); }
});
