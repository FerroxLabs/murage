// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1025-cut2 owns these witnesses; io-budget.ts (scperf-p1) owns the idle verdict, the idle byte allowance and the write gate;
// worker-controller.ts completedSource is the hand-off; MAIN owns the ruling.
// MAIN-RULING SWARM 2026-12-07T06:58:37Z (q1025-cut2, fd-deleteaudit-1025 row 2): owner work is not paced. The idle clause of the write gate
// (refuse every memory source on an idle minute, then one door per kind of owner work: owed capture, owed learning) is deleted; every memory
// source is admitted on an idle minute under the one idle byte allowance (IO_BUDGET_IDLE_BYTES_PER_MINUTE, the 05io bar).
// Each row enters through the controller's production hand-off (worker-controller.ts completedSource, what the turn-end roll and the capture
// publication call); the writes are real messages.db writes through the real write gate. The idle verdict is the only input the test sets
// (setIsIdle, as idle-quiet-1022 does). Oracle: the rows the database holds.
//   OWED     an owner source's learning writes on an idle minute
//   BOUND    learning on an idle minute stops at the idle byte allowance (no new storm; the 05io bar); BOOT the same for this boot's recovery pass
//   REVEAL   the witness: the learning of the owner's turn's bot reply (a real captured terminal reply that states the bot's canon; what
//            index.ts onCompletedSource runs: the real captureBotReveals, then the learning) writes on an idle minute. Base: it wrote nothing
//            and was held for the next tick, since only a source the owner spoke passed the idle door (worker-controller.ts ownerSpoke)
import { mkdirSync, statSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IO_BUDGET_IDLE_BYTES_PER_MINUTE } from "../../shared/health-protocol.mjs";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { BgDeferred, ioBudget, isBgDeferred } from "../io-budget.ts";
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
  controller = new MemoryWorkerController({ onCompletedSource: async jobId => { outcome = learn(jobId, rows); if (outcome === "deferred") throw new BgDeferred(60_000); } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  controller.completedSource(id);
  for (let i = 0; i < 400 && outcome === undefined; i++) await new Promise(resolve => setTimeout(resolve, 10));
  return outcome ?? "never ran";
}

it("OWED: on an idle minute the learning of a source the owner spoke writes at once, not after the 10-minute relief", async () => {
  await idleMinute();
  const outcome = await handOff("owed-source", 1);
  expect({ outcome, learned: learned() }, "owner learning is admitted on an idle minute")
    .toEqual({ outcome: "wrote", learned: 1 });
}, 120_000);

it("BOUND: learning on an idle minute stops at the idle byte allowance", async () => {
  await idleMinute();
  // 64 rows of 128 KiB = 8 MiB asked, twice the idle allowance: without it only the BG minute cap (12 MiB with copy debt) would stop it
  const before = walBytes();
  const outcome = await handOff("owed-burst", 64);
  // the oracle is what the gate charged this idle minute (idleUsed: the minute's metered total), the figure the idle allowance bounds
  const charged = ioBudget.admissionState().idleUsed, wal = walBytes() - before;
  process.stdout.write(`BOUND idle minute: charged ${charged} (idle allowance ${IO_BUDGET_IDLE_BYTES_PER_MINUTE}), log bytes ${wal}, rows ${learned()}\n`);
  expect({ outcome, underAllowance: charged <= IO_BUDGET_IDLE_BYTES_PER_MINUTE, someLearned: learned() > 0 }, `learning was charged ${charged} bytes on an idle minute: refused at the idle allowance`)
    .toEqual({ outcome: "deferred", underAllowance: true, someLearned: true });
}, 120_000);

it("REVEAL: on an idle minute the learning of the owner's turn's bot reply writes at once, not held for the next tick", async () => {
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
  for (let i = 0; i < 400 && !held() && outcome !== "wrote"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const db = database();
  const reveals = Number(db.prepare("SELECT count(*) AS n FROM memory_records WHERE kind='reveal-state'").get()!.n);
  expect({ reveals, learned: learned(), held: held() }, "an idle minute: the reveal and the learning of the owner's turn write at once (base: nothing written, held for the next tick)")
    .toEqual({ reveals: 1, learned: 1, held: false });
}, 120_000);

it("BOOT: on an idle minute this boot's recovery pass writes under the idle byte allowance and stops at it (base: the write gate's idle refusal paused it, nothing written)", async () => {
  await idleMinute();
  // the scope database.ts startBackgroundUpgrade runs this boot's message-index pass in (claimBootRecovery, then recovery.run): writes in it
  // are BOOT_RECOVERY tickets of the real write gate. 64 rows of 128 KiB = 8 MiB asked, twice the idle allowance.
  const recovery = ioBudget.claimBootRecovery(() => true);
  expect(recovery, "setup: this process's boot recovery scope").not.toBeNull();
  let outcome = "wrote";
  try { recovery!.run(() => { for (let i = 0; i < 64; i++) database().prepare("INSERT INTO q13_learned(id, body) VALUES (?, randomblob(?))").run(`boot-${i}`, ROW_BYTES); }); }
  catch (error) { outcome = isBgDeferred(error) ? "deferred" : `threw ${String(error)}`; }
  finally { recovery!.close(); }
  const charged = ioBudget.admissionState().idleUsed;
  process.stdout.write(`BOOT idle minute: charged ${charged} (idle allowance ${IO_BUDGET_IDLE_BYTES_PER_MINUTE}), rows ${learned()}, ${outcome}\n`);
  expect({ outcome, underAllowance: charged <= IO_BUDGET_IDLE_BYTES_PER_MINUTE, someWritten: learned() > 0 }, `boot recovery was charged ${charged} bytes on an idle minute: it writes, and is refused at the idle allowance`)
    .toEqual({ outcome: "deferred", underAllowance: true, someWritten: true });
}, 120_000);
