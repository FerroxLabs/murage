// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-idlecpu: a backlog of pending conversation deletions (53, as on a 1.0.24 RC profile) drains through the start-up pass. Every write
// of the deletion journal rewrites the whole list, and each record that finished wrote it five times (the time of its try, the plan of a
// home with nothing in it, the homes found clean, the owed line emptied, then the removal), so a drain wrote about 5 x N x N records.
//   W1  a record that finishes writes the journal twice: the time of its try and its removal; the backlog drains to empty and stays empty
//   W2  guard: a record that stays owed still keeps what its attempt found (a home planned clean is written as verified while another
//       home is owed); the writes left out above are only those a removal makes moot
//   W3  guard: the plan an attempt is about to execute is in the journal before the execute job starts (a kill mid-execute leaves the
//       record naming what it was removing); only the moment of the save moved, to just before the first execute job
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
const io = vi.hoisted(() => ({ saves: 0, bytes: 0, onExecute: undefined as ((plans: Record<string, unknown>) => void) | undefined }));
vi.mock("./atomic.ts", async (original) => {
  const real = await original<typeof import("./atomic.ts")>();
  return {
    ...real,
    writeFileAtomic: (file: string, data: string | Uint8Array, options?: Parameters<typeof real.writeFileAtomic>[2]) => {
      if (path.basename(String(file)) === "pending-deletions.json") { io.saves++; io.bytes += typeof data === "string" ? Buffer.byteLength(data) : data.length; }
      return real.writeFileAtomic(file, data, options);
    },
  };
});
import { ConversationDeletions, runConversationDeletion } from "./conversation-deletion.ts";
import { engineHistoryTestHooks, type EngineHistoryJob } from "./engine-history-offthread.ts";
import { runEngineHistoryJob } from "./engine-history-run.ts";
import { BOT, THREAD, buildFixture } from "./testing/engine-history-fixtures.ts";
import { proc, useFakeExclusion, type FakeExclusion } from "./testing/engine-exclusion-fake.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-backlog-1024-")));
const openDatabases: DatabaseSync[] = [];
afterAll(() => { for (const db of openDatabases) db.close(); removeTempDirSync(scratch); });
let fake: FakeExclusion;
beforeEach(() => { fake = useFakeExclusion(); vi.spyOn(console, "info").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); });
afterEach(() => {
  fake.restore(); vi.restoreAllMocks(); io.onExecute = undefined;
  for (const name of Object.keys(engineHistoryTestHooks)) delete (engineHistoryTestHooks as Record<string, unknown>)[name];
});

class InlineWorker extends EventEmitter {
  threadId = 7;
  postMessage(message: EngineHistoryJob) { if (message.kind === "execute") io.onExecute?.(message.plans ?? {}); setImmediate(() => this.emit("message", { type: "result", result: runEngineHistoryJob(message) })); }
  terminate() { setImmediate(() => this.emit("exit", 0)); return Promise.resolve(0); }
}

/** N deleted conversations owed on one Claude home the owner's own CLI kept open (each attempted once and left owed), then the CLI closes. */
async function backlog(count: number, extraHome?: string, withContent = false) {
  const fx = buildFixture("claude", scratch);
  engineHistoryTestHooks.createWorker = () => new InlineWorker() as unknown as Worker;
  const data = join(fx.root, "data");
  const threads = Array.from({ length: count }, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  // the fixture's own conversation: its engine home holds a session, history lines and pastes to remove (the others have none)
  if (withContent) threads[0] = THREAD;
  for (const thread of threads) { const file = join(data, "workspaces", BOT, "threads", thread, "a.md"); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, "x"); }
  const db = new DatabaseSync(join(data, "messages.db"));
  openDatabases.push(db);
  // the owner's own CLI keeps `held` open: the fixture's home, or a second Claude home next to it
  const held = extraHome ? join(fx.root, extraHome) : fx.homes[0]!.home;
  if (extraHome) mkdirSync(join(held, "projects"), { recursive: true });
  const homes = extraHome ? [...fx.homes, { engine: "claude" as const, home: held }] : fx.homes;
  const cli = proc("/opt/tools/claude/versions/2.1.308", ["claude"], 7600);
  fake.processes.push(cli);
  fake.environments.set(cli.pid, { HOME: scratch, CLAUDE_CONFIG_DIR: held });
  const told: Array<{ count: number }> = [];
  const options = {
    dataDir: data, database: () => db, retryDelaysMs: [], owedGraceMs: 0, onOwed: (notices: unknown[]) => { told.push({ count: notices.length }); },
    holdHomes: async () => ({ release: () => {}, skipped: [] }),
  };
  const before = new ConversationDeletions(options);
  for (const thread of threads) await runConversationDeletion(before, { threadIds: [thread], engineHomes: homes }, () => true);
  before.dispose();
  return { fx, held, options, told, closeCli: () => { fake.processes.splice(fake.processes.indexOf(cli), 1); } };
}

it("W1: a 53-record backlog drains to empty in one start-up pass, writing the journal twice per record (base: five)", async () => {
  const N = 53;
  const { options, told, closeCli } = await backlog(N);
  const restart = new ConversationDeletions(options);
  expect(restart.pending(), "every record is owed before the start").toHaveLength(N);
  expect(restart.pending().every((entry) => entry.owed !== undefined)).toBe(true);
  expect(told.at(-1)?.count, "the owner was told what is owed").toBeGreaterThan(0);
  closeCli();
  io.saves = 0; io.bytes = 0; told.length = 0;
  try {
    expect(await restart.reconcile(() => false, () => {})).toBe(N);
    expect(restart.pending(), "the backlog drains to empty").toEqual([]);
    const saves = io.saves, bytes = io.bytes;
    console.error(`backlog-1024 N=${N} journalSaves=${saves} journalBytes=${bytes}`);
    expect(saves, `journal writes for ${N} finished records (${bytes} bytes)`).toBeLessThanOrEqual(2 * N);
    // the owner's owed line goes with the last record (told once the record is gone, not by a write of an emptied owed line first)
    expect(told.at(-1)?.count, "the owner is told nothing is owed any more").toBe(0);
    // and it stays empty: nothing is armed that writes again
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(restart.pending()).toEqual([]);
    expect(io.saves).toBe(saves);
  } finally { restart.dispose(); }
});

it("W2 (guard): a record still owed on a held home keeps the clean home its attempt verified; it is not planned as owed again", async () => {
  const { fx, held, options } = await backlog(1, "second-claude-home");
  // a record with no marks yet (as an earlier version wrote it): only the restart's own attempt can verify the clean home
  const journal = join(options.dataDir, "pending-deletions.json");
  writeFileSync(journal, JSON.stringify((JSON.parse(readFileSync(journal, "utf8")) as Array<Record<string, unknown>>).map(({ homesVerified: _drop, ...rest }) => rest)));
  const restart = new ConversationDeletions(options);
  try {
    const [entry] = restart.pending();
    expect(entry!.homesVerified, "before the restart the clean home is not verified").toBeUndefined();
    await restart.reconcile(() => false, () => {});
    const [after] = restart.pending();
    expect(after?.owed?.items.map((item) => item.home), "still owed on the held home only").toEqual([`claude\0${held}`]);
    expect(after?.homesVerified, "the clean home's verified mark is written while the record stays").toContain(`claude\0${fx.homes[0]!.home}`);
  } finally { restart.dispose(); }
});

it("W3 (guard): every home an execute job of the restart's drain runs is planned in the journal before that job starts", async () => {
  const { fx, options, closeCli } = await backlog(3, undefined, true);
  // records with no saved plan (as one is before its first plan): only the restart's own attempts can put a plan in the journal
  const journal = join(options.dataDir, "pending-deletions.json");
  writeFileSync(journal, JSON.stringify((JSON.parse(readFileSync(journal, "utf8")) as Array<Record<string, unknown>>).map(({ enginePlan: _drop, ...rest }) => rest)));
  const seen: Array<{ key: string; journaled: unknown; running: unknown }> = [];
  io.onExecute = (plans) => {
    const records = JSON.parse(readFileSync(journal, "utf8")) as Array<{ enginePlan?: { homes: Record<string, { steps: unknown[] }> } }>;
    for (const [key, plan] of Object.entries(plans as Record<string, { steps: unknown[] }>)) {
      const strip = (steps: unknown[] | undefined) => steps?.map((step) => { const { done: _done, ...rest } = step as Record<string, unknown>; return rest; });
      const match = records.map((record) => strip(record.enginePlan?.homes[key]?.steps)).find((steps) => JSON.stringify(steps) === JSON.stringify(strip(plan.steps)));
      seen.push({ key, journaled: match, running: strip(plan.steps) });
    }
  };
  const restart = new ConversationDeletions(options);
  try {
    closeCli();
    expect(await restart.reconcile(() => false, () => {})).toBe(3);
    expect(seen.length, "the drain ran execute jobs").toBeGreaterThan(0);
    for (const { key, journaled, running } of seen) expect(journaled, `the plan of ${key.replace("\0", " ")} is in the journal when its execute job starts`).toEqual(running);
    expect(restart.pending(), "and the backlog still drains").toEqual([]);
    expect(existsSync(fx.gone[0]!), "the conversation's session folder is gone").toBe(false);
  } finally { restart.dispose(); }
});
