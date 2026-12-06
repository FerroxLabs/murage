// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1025-nightlyfix4 owns these witnesses and the owed-learning idle admission (io-budget.ts owedLearning, worker-controller.ts
// completedSource); io-budget.ts (scperf-p1) owns the idle verdict, the idle byte allowance and the write gate; MAIN owns the ruling.
// MAIN ROOT CAUSE / MAIN-RULING FIX 2026-12-03T20:57:28Z (Q13, late learning): while a minute is judged idle (idle DO LESS) every background
// memory source except an owed capture was refused, so the learning of what the owner just said waited for the 10-minute relief grant.
// Owed owner learning now gets the owed capture's idle treatment: admitted on an idle minute under the idle byte allowance
// (IO_BUDGET_IDLE_BYTES_PER_MINUTE), which stays its storm bound. Everything else stays refused on idle minutes.
// Each row enters through the controller's production hand-off (worker-controller.ts completedSource, what the turn-end roll and the capture
// publication call) or, for the refused row, the same "memory-worker" source without it; the writes are real messages.db writes through the
// real write gate. The idle verdict is the only input the test sets (setIsIdle, as idle-quiet-1022 does). Oracle: the rows the database holds.
//   OWED     an owed source's learning writes on an idle minute (base: BG_DEFERRED until the 10-minute relief)
//   BOUND    owed learning on an idle minute stops at the idle byte allowance (no new storm)
//   OTHER    background work that is not owed learning ("memory-worker" without the hand-off) still writes nothing on an idle minute
//   REVEAL   (ASTRA 61712dc6a4, MAIN-RULING 2026-12-03T22:17:39Z) an idle minute with only a bot reveal pending writes nothing: the
//            hand-off of a real captured terminal bot reply that states the bot's canon runs what index.ts onCompletedSource runs (the real
//            captureBotReveals, which on base wrote a reveal-state record, then the learning)
//            and is held for the next tick, because only a source the owner spoke is owed (worker-controller.ts ownerSpoke)
import { mkdirSync, statSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IO_BUDGET_IDLE_BYTES_PER_MINUTE } from "../../shared/health-protocol.mjs";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget, isBgDeferred } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { writeBotIdentity } from "./identity.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureBotReveals, pendingBotRevealJobs } from "./reveal-capture.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const ROW_BYTES = 128 * 1024;
let controller: MemoryWorkerController | undefined;
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => {
  await controller?.stop().catch(() => {}); controller = undefined;
  vi.restoreAllMocks(); ioBudget.setIsIdle(() => false); closeDatabase();
});

const learned = () => Number(database().prepare("SELECT count(*) AS n FROM q13_learned").get()!.n);
/** What messages.db's log holds on disk (no checkpoint runs: stopWalMaintenance). */
const walBytes = () => statSync(`${String(database().prepare("PRAGMA database_list").all().find(row => row.name === "main")!.file)}-wal`).size;
/** One learning write per row, each its own statement (its own slice of the write gate), until `rows` or the gate refuses. */
function learn(id: string, rows: number): string {
  try {
    for (let i = 0; i < rows; i++) database().prepare("INSERT INTO q13_learned(id, body) VALUES (?, randomblob(?))").run(`${id}-${i}`, ROW_BYTES);
    return "wrote";
  } catch (error) { return isBgDeferred(error) ? "deferred" : `threw ${String(error)}`; }
}
/** An active minute for the setup, then the owner goes away: the next minute is judged idle with its idle allowance unspent. */
async function idleMinute(): Promise<void> {
  setMemoryMode("active");
  ioBudget.setIsIdle(() => false);
  database().exec("CREATE TABLE IF NOT EXISTS q13_learned(id TEXT PRIMARY KEY, body BLOB)");
  await stopWalMaintenance();
  await new Promise(resolve => setTimeout(resolve, Math.max(0, 60_000 - (Date.now() % 60_000)) + 1_000));
  ioBudget.setIsIdle(() => true);
  expect(ioBudget.admissionIdle(), "setup: the minute is judged idle").toBe(true);
  expect(ioBudget.idleQuiet(), "setup: idle DO LESS is in force").toBe(true);
}
/** A completed capture job (the hand-off's input) of a source spoken by `speaker` in the bot's private thread; returns its job id. */
function completedCapture(id: string, speaker: "owner" | "assistant"): string {
  const roster = { bots: [{ id: "moss", threadId: "private", tasks: [] as Array<{ threadId: string }> }], groups: [] as never[] };
  reconcileMemoryRoster(roster);
  const db = database(), scope = ensureScope("bot", "moss");
  db.prepare("INSERT INTO memory_sources VALUES(?,?,'private',?,NULL,1,'h1','text',?,'settled',NULL,'active')").run(`${id}-s`, scope, `${id}-m`, speaker);
  db.prepare("INSERT INTO memory_source_versions VALUES(?,1,'h1',?,1)").run(`${id}-s`, JSON.stringify({ text: "fixture reply" }));
  db.prepare("INSERT INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,retry_at,attempts,lease_until,policy_revision,deletion_epoch) VALUES(?,?,1,'capture','1','complete',0,0,0,0,0)").run(id, `${id}-s`);
  return id;
}
/** The controller's hand-off of a source the owner spoke; resolves with what its learning wrote. */
async function handOff(name: string, rows: number): Promise<string> {
  const id = completedCapture(name, "owner");
  let outcome: string | undefined;
  controller = new MemoryWorkerController({ onCompletedSource: async jobId => { outcome = learn(jobId, rows); if (outcome === "deferred") throw ioBudget.idleRefusal(); } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  controller.completedSource(id);
  for (let i = 0; i < 400 && outcome === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10));
  return outcome ?? "never ran";
}

it("OWED: on an idle minute the learning of a source the owner's turn owed writes at once, not after the 10-minute relief", async () => {
  await idleMinute();
  const outcome = await handOff("owed-source", 1);
  expect({ outcome, learned: learned() }, "owed owner learning is admitted on an idle minute (Q13: base refused it BG_DEFERRED until the relief grant)")
    .toEqual({ outcome: "wrote", learned: 1 });
}, 120_000);

it("BOUND: owed owner learning on an idle minute stops at the idle byte allowance", async () => {
  await idleMinute();
  // 64 rows of 128 KiB = 8 MiB asked, twice the idle allowance: without it only the BG minute cap (12 MiB with copy debt) would stop it
  const before = walBytes();
  const outcome = await handOff("owed-burst", 64);
  // the oracle is what the gate charged this idle minute (idleUsed: the minute's metered total), the figure the idle allowance bounds
  const charged = ioBudget.admissionState().idleUsed, wal = walBytes() - before;
  process.stdout.write(`BOUND idle minute: charged ${charged} (idle allowance ${IO_BUDGET_IDLE_BYTES_PER_MINUTE}), log bytes ${wal}, rows ${learned()}\n`);
  expect({ outcome, underAllowance: charged <= IO_BUDGET_IDLE_BYTES_PER_MINUTE, someLearned: learned() > 0 }, `owed learning was charged ${charged} bytes on an idle minute: refused at the idle allowance`)
    .toEqual({ outcome: "deferred", underAllowance: true, someLearned: true });
}, 120_000);

it("OTHER: background work that is not owed learning still writes nothing on an idle minute", async () => {
  await idleMinute();
  const outcome = ioBudget.withSource("memory-worker", () => learn("not-owed", 1));
  expect({ outcome, learned: learned() }, "an idle minute: background work that is not owed learning waits (idle DO LESS)").toEqual({ outcome: "deferred", learned: 0 });
}, 120_000);

it("REVEAL: an idle minute with only a bot reveal pending writes nothing; the hand-off is held for the next tick", async () => {
  // an eligible bot reveal, as reveal-terminal-1022 W-REVEAL-STILL-CAPTURES builds it: the bot's fictional canon, then a terminal bot reply
  // that states it word for word (the deterministic exact path, no extractor), captured by the real capture jobs
  const roster = { bots: [{ id: "moss", threadId: "private", tasks: [] as Array<{ threadId: string }> }], groups: [] as never[] };
  setMemoryMode("active");
  reconcileMemoryRoster(roster);
  writeBotIdentity(ownerMemoryTicket(), { action: "identity-write", botId: "moss", kind: "character-canon", key: "fixture-canon", expectedVersion: 0, text: "Moss once tended a fictional lighthouse.", basis: "fiction", audience: "owner-private" }, roster);
  appendMessage("private", { id: "reply", at: 1, role: "bot", kind: "text", text: "Moss once tended a fictional lighthouse.", turnId: "turn", turnTerminal: true });
  let work; while ((work = claimMemoryJob("fixture"))) publishMemoryWork(work, "fixture", captureWork(work));
  const id = String(database().prepare("SELECT id FROM memory_jobs WHERE source_id='message:private:reply' AND stage='capture' AND status='complete'").get()!.id);
  expect(pendingBotRevealJobs(), "setup: the bot reveal is pending").toEqual([id]);
  await idleMinute();
  let outcome: string | undefined;
  // what index.ts onCompletedSource runs: the bot reveals, then the learning of the source
  controller = new MemoryWorkerController({ onCompletedSource: async (jobId, signal) => { await captureBotReveals(jobId, () => roster, null, signal); outcome = learn(jobId, 1); } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  controller.completedSource(id);
  const held = () => (controller as unknown as { heldCompletions: Set<string> }).heldCompletions.has(id);
  for (let i = 0; i < 400 && !held() && outcome === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const db = database();
  const reveals = Number(db.prepare("SELECT count(*) AS n FROM memory_records WHERE kind='reveal-state'").get()!.n);
  const receipts = Number(db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_id='reveal-capture'").get()!.n);
  expect({ reveals, receipts, learned: learned(), held: held() }, "an idle minute with only a bot reveal pending: nothing writes, the reveal waits (held for its retry)")
    .toEqual({ reveals: 0, receipts: 0, learned: 0, held: true });
}, 120_000);
