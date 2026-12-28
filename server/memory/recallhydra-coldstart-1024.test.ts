// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 q1024-recallhydra round 3 (SEANLOGS-1024 row 9). On the memgate rig's copy of the owner's real store every turn recall that came back
// EMPTY at a limit (MEMORY_RECALL_SCAN_LIMIT / _HYDRATION_LIMIT) logged index=blocked. Cause: the recall asks the helper first, and with no
// helper running that ask starts one; the start blocks this process's index reader at once (worker-controller.ts spawn ->
// blockMemoryIndexReader), so the word read that follows found no index and the turn fell back to the bounded scan of the newest records,
// which on a large store never reaches an older matching record. Invariant: a turn's recall that starts the helper still reads the word
// index first. Entered through the turn's recall (buildMemoryBundle with recallBudget(), what dispatch calls) with the product's own helper
// controller as the bridge (index.ts passes memoryWorker), over a real index file.
import { openTestIndex, put } from "./testing/open-index.ts";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import type { IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader, memoryIndexReaderOpens } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { setMemoryMode } from "./repository.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { buildMemoryBundle, recallBudget } from "./bundle.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

import { MemoryWorkerController } from "./worker-controller.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
const QUERY = "quiet quay boats";
const TEXT = "quiet quay notes about the boats";
/** Far larger than the newest-first window the fallback scan reads (the owner's store holds about 210k records). */
const STORE = 30_000;
const controllers: MemoryWorkerController[] = [];
beforeEach(() => {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(ROSTER); setMemoryMode("active");
});
afterEach(async () => { for (const c of controllers.splice(0)) await c.stop(); closeMemoryIndexReader(); });
function accessOf(): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false });
  return memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => ROSTER);
}
const entry = (id: string, scopeId: string, text: string): IndexedMemory => ({ id, version: 1, scopeId, text, deleted: false });
function addRecord(id: string, scope: string, text: string, indexed: boolean) {
  database().prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, scope, text);
  const status = indexed ? "indexed" : "pending";
  database().prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,?,?,NULL)").run(id, status, status);
}
/** Every id the built bundle carries. */
function carriedIds(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) { value.forEach(item => carriedIds(item, into)); return into; }
  if (!value || typeof value !== "object") return into;
  const id = (value as { id?: unknown }).id;
  if (typeof id === "string") into.add(id);
  Object.values(value).forEach(item => carriedIds(item, into));
  return into;
}

it.each([{ ownerTurn: true }, { ownerTurn: false }])("a turn's recall that starts the memory helper still answers the word index's hit (the start blocks the index reader), ownerTurn=$ownerTurn", async ({ ownerTurn }) => {
  const scope = ensureScope("bot", "a");
  // the one record the question's words name, in the word index, older than everything else
  addRecord("kept", scope, TEXT, true);
  const db = database();
  db.exec("BEGIN");
  for (let n = 0; n < STORE; n++) addRecord(`old-${String(n).padStart(5, "0")}`, scope, `unrelated filler line number ${n}`, true);
  db.exec("COMMIT");
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  onTestFinished(() => index.close());
  index.prepareModel("model");
  await index.sealAndTruncate();
  await put(index, [entry("kept", scope, TEXT)]);
  // the product's helper controller with no helper running (it idle-exited, or this is the first turn since launch)
  const controller = new MemoryWorkerController(); controllers.push(controller);
  const asked = vi.spyOn(controller, "search"), started = vi.spyOn(controller as unknown as { spawn: () => void }, "spawn");
  const built = await buildMemoryBundle(QUERY, accessOf(), controller, { allowance: recallBudget(), ownerTurn }) as Record<string, any>;
  // the recall's ask really started a helper, which blocks the index reader (the setup of the next row, and the guard that the turn still starts it)
  expect(started).toHaveBeenCalled();
  expect(carriedIds(built).has("kept")).toBe(true);
  // the helper is still asked, once, for this recall (the words first, then the meaning search)
  expect(asked).toHaveBeenCalledTimes(1);
}, 90_000);

it("guard: a helper that is already running is still asked before the word read (it works while the words are read)", async () => {
  const scope = ensureScope("bot", "a");
  addRecord("kept", scope, TEXT, true);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true });
  const index = await openTestIndex(INDEX_PATH());
  onTestFinished(() => index.close());
  index.prepareModel("model");
  await index.sealAndTruncate();
  await put(index, [entry("kept", scope, TEXT)]);
  closeMemoryIndexReader();
  // a running helper: no start, so it blocks nothing; it notes how many index opens this process had made when it was asked
  const opensBefore = memoryIndexReaderOpens(), askedAt: number[] = [];
  const warm: MemorySearchBridge = { coldStart: () => false, search: () => { askedAt.push(memoryIndexReaderOpens()); return Promise.reject(new Error("MEMORY_WORKER_UNAVAILABLE")); } };
  const built = await buildMemoryBundle(QUERY, accessOf(), warm, { allowance: recallBudget(), ownerTurn: true }) as Record<string, any>;
  expect(carriedIds(built).has("kept")).toBe(true);
  expect(memoryIndexReaderOpens()).toBeGreaterThan(opensBefore);
  expect(askedAt).toEqual([opensBefore]);
}, 60_000);
