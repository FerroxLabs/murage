// SPDX-License-Identifier: AGPL-3.0-or-later
// W-BOOT-TRACE (q1024-bootload, 1.0.24): a start does not re-read the bots' whole conversation history for the daily trace episode.
// Owners: the start pass of PIP maintenance (server/memory/pip-reflect.ts maintainPip, driven by worker-controller.ts start ->
// independentWork(true) -> onMaintenance(startup)) and this witness.
// Real data (installed RC, 12-01 13:21Z start): `SELECT s.rowid AS pos,... FROM memory_sources s JOIN memory_source_versions v` x579 in the
// first minute. The trace episode has no time index to read by (memory_sources_thread is (thread_id,message_id)), so each owed day walks
// every page of every continuity thread, and the start's own maintenance pass ran it ahead of owner-first on every launch: an O(history)
// read redone on each restart. The day is written by the next idle maintenance pass instead (owner-first admitted), never by the start.
// Entry point: MemoryWorkerController.start(), with onMaintenance wired as server/index.ts wires it (maintainPip(deps,{startup,signal})).
import { fork } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { captureStoredMessage } from "./testing/captured-message.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { maintainPip, readReflectState, type ReflectBot, type ReflectDeps } from "./pip-reflect.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

vi.mock("node:child_process", async importOriginal => ({ ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn() }));

/** A continuity thread long enough that a whole-thread walk is many pages (the owner's: x579 pages of 64 rows). */
const PAIRS = 2_000;
const T0 = 1_760_000_000_000, LATER = T0 + 30 * 24 * 3600_000;
const roster = { bots: [{ id: "moss", threadId: "private", tasks: [] as Array<{ threadId: string }> }], groups: [] as never[] };
const restore: Array<() => void> = [];
let controller: MemoryWorkerController | undefined;
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("active"); setMemoryCaptureRoster(() => roster as never);
  const db = database();
  db.exec("PRAGMA synchronous=OFF");
  db.exec("BEGIN");
  for (let i = 1; i <= PAIRS; i++) {
    captureStoredMessage(db, "private", { id: `o${i}`, at: T0 + i * 1000, role: "user", kind: "text", text: `Please keep the fixture notes short ${i}.`, origin: "desktop" } as never);
    captureStoredMessage(db, "private", { id: `b${i}`, at: T0 + i * 1000 + 500, role: "bot", kind: "text", text: "Sure.", turnTerminal: true, from: { botId: "moss" } } as never);
  }
  db.exec("COMMIT");
  db.exec("UPDATE memory_jobs SET status='complete',cursor=100");
  vi.mocked(fork).mockImplementation(() => { throw new Error("no helper is spawned in this test"); });
}, 300_000); // preparation: the captures have their own limit, the test keeps its own
afterEach(async () => { await controller?.stop().catch(() => {}); controller = undefined; for (const f of restore.splice(0).reverse()) f(); setMemoryCaptureRoster(null); closeDatabase(); vi.clearAllMocks(); });

/** Page reads of the PIP thread walk (pip-admission.ts threadSourcePageSql page statement) on this connection. */
function countThreadPages(db: DatabaseSync) {
  const real = db.prepare, wrapped = new WeakSet<object>();
  let pages = 0;
  db.prepare = function (this: DatabaseSync, sql: string, ...rest: unknown[]): StatementSync {
    const statement = (real as (...args: unknown[]) => StatementSync).call(this, sql, ...rest);
    if (!sql.startsWith("SELECT s.rowid AS pos,s.id,s.revision,s.message_id,s.thread_id") || wrapped.has(statement)) return statement;
    wrapped.add(statement);
    for (const method of ["all", "get", "iterate"] as const) {
      const original = (statement as unknown as Record<string, (...args: unknown[]) => unknown>)[method];
      (statement as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => { pages++; return original.apply(statement, args); };
    }
    return statement;
  } as typeof db.prepare;
  restore.push(() => { db.prepare = real; });
  return () => pages;
}
async function until(check: () => boolean, what: string, ms = 120_000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timed out: " + what); await new Promise(r => setTimeout(r, 20)); }
}

it("W-BOOT-TRACE: the start's maintenance pass reads no conversation page for the daily trace; the next idle pass writes the day", { timeout: 300_000 }, async () => {
  const bot: ReflectBot = { id: "moss", name: "Moss", threadIds: ["private"], continuity: true, options: { reflect: true } } as ReflectBot;
  const deps = { now: () => LATER, bootEpoch: { pid: 1, startedAt: 1 }, tmpBase: join(DATA_DIR, "pip-tmp"), bots: () => [bot], memoryMode: () => "active",
    resolveRoute: async () => { throw new Error("no model call in maintenance"); } } as unknown as ReflectDeps;
  expect(readReflectState(database(), "moss").lastTraceDay, "a day is owed before the start").toBeUndefined();
  const pages = countThreadPages(database());
  const passes: Array<{ startup: boolean; pages: number }> = [];
  controller = new MemoryWorkerController({
    // as server/index.ts wires it (its other steps are storage upkeep with no conversation read)
    onMaintenance: async (startup, signal) => { const before = pages(); try { return await maintainPip(deps, { startup, signal }); } finally { passes.push({ startup, pages: pages() - before }); } },
  });
  controller.start();
  await until(() => passes.some(p => p.startup), "the start's maintenance pass");
  const start = passes.find(p => p.startup)!;
  console.error(`bootload-trace PAIRS=${PAIRS} startPassPages=${start.pages}`);
  expect(start.pages, "conversation pages the start's own maintenance pass read for the trace episode").toBe(0);

  // The day is still written: by the controller's next idle sweep (worker-controller.ts independentWorkOnce, owner-first admitted), not by the start.
  await until(() => passes.some(p => !p.startup), "the next idle maintenance sweep", 90_000);
  expect(readReflectState(database(), "moss").lastTraceDay, "an idle maintenance pass writes the owed day").toBeTruthy();
});
