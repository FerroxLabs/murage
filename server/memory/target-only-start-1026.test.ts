// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness: q1026-g04mfix (MAIN-RULING away hb r648 on ASTRA/FABLE 5e388a9a58: the fresh-controller memory-off/paused proof and both
// obligation readers). A published binary's oversize Forget leaves delete_scrub_target without delete_scrub_owed. A fresh controller with
// memory off or paused, and nothing projected, must still read that file as owing its deletion scrub: Forget stays pending, a helper
// starts and the forgotten word leaves the index bytes.
import type { ChildProcess, ForkOptions } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { holdingApart } from "../testing/read-apart.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { WalStop } from "./index-wal.ts";
import { setMemoryMode } from "./repository.ts";
import { ensureIndexOverrun, INDEX_OVERRUN_TABLE } from "./schema.ts";
import { memoryOwnerStatus } from "./settings.ts";
import { closeSealed, openTestIndex, put } from "./testing/open-index.ts";
import { freshDataDir, ROSTER } from "./testing/recall-fixture.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const fixture = vi.hoisted(() => ({ forks: 0 }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, fork(file: string, args: string[], options: ForkOptions): ChildProcess {
    fixture.forks++;
    return actual.fork(file, args, options);
  } };
});

const path = join(DATA_DIR, "memory-index.db");
const TAIL = "qzxtargetonly";
const letters = (n: number) => [2, 1, 0].map(k => String.fromCharCode(97 + Math.floor(n / 26 ** k) % 26)).join("");
const pending = () => memoryOwnerStatus(ownerMemoryTicket(), ROSTER).deletion?.pending ?? -1;
const meta = (key: string) => {
  const raw = new DatabaseSync(path, { readOnly: true });
  try { return raw.prepare("SELECT value FROM index_meta WHERE key=?").get(key)?.value; } finally { raw.close(); }
};
const filesHolding = (word: string) => holdingApart(readdirSync(DATA_DIR).filter(name => name.startsWith("memory-index.db")).map(name => join(DATA_DIR, name)), word).map(file => basename(file));

let controller: MemoryWorkerController | null = null;
afterEach(async () => {
  await controller?.stop();
  controller = null;
  closeMemoryIndexReader();
  closeDatabase();
});

/** One optimized segment of 1000 records; the forgotten record's word is a lexical_idx page key, which FTS5 secure-delete leaves behind.
 * The Forget is applied by this build's writer, then its owed marker is removed: what the published binary left (target only). */
async function targetOnlyFile(mode: "off" | "paused"): Promise<string> {
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  const scope = String(database().prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  const records = Array.from({ length: 1_000 }, (_, k) => ({ id: `rec-${k}`, version: 1, scopeId: scope, text: `${TAIL}${letters(k)} fixture note`, deleted: false }));
  let index = await openTestIndex(path);
  for (let at = 0; at < records.length; at += 100) await put(index, records.slice(at, at + 100));
  await closeSealed(index);
  const raw = new DatabaseSync(path);
  let word: string;
  try {
    raw.exec("INSERT INTO lexical(lexical) VALUES('optimize'); PRAGMA wal_checkpoint(TRUNCATE)");
    const keys = new Set(raw.prepare("SELECT term FROM lexical_idx").all().map(row => Buffer.from(row.term as Uint8Array).subarray(1).toString("latin1")));
    word = records.map(r => r.text.split(" ")[0]).find(w => keys.has(w))!;
  } finally { raw.close(); }
  expect(word, "fixture: a record word is a page key").toBeDefined();
  const target = records.find(r => r.text.startsWith(word + " "))!;
  index = await openTestIndex(path);
  await put(index, [{ ...target, deleted: true }]);
  await closeSealed(index);
  const strip = new DatabaseSync(path);
  try { strip.exec("DELETE FROM index_meta WHERE key IN ('delete_scrub_owed','delete_scrub_merge'); PRAGMA wal_checkpoint(TRUNCATE)"); } finally { strip.close(); }
  expect({ target: meta("delete_scrub_target") !== undefined, owed: meta("delete_scrub_owed"), bytes: filesHolding(word).length > 0 },
    "fixture: published oversize Forget debt, the word still in the file").toEqual({ target: true, owed: undefined, bytes: true });
  setMemoryMode(mode);
  fixture.forks = 0;
  return word;
}

it.each(["off", "paused"] as const)("W-TO-PENDING memory %s: Forget reads pending while target-only debt holds a forgotten word", async mode => {
  await targetOnlyFile(mode);
  expect(pending(), "Forget is not reported done while the index owes its scrub").toBeGreaterThan(0);
}, 120_000);

it.each(["off", "paused"] as const)("W-TO-START memory %s: a fresh controller with nothing projected starts a helper that pays target-only debt", async mode => {
  const word = await targetOnlyFile(mode);
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  await vi.waitFor(() => expect({ target: meta("delete_scrub_target"), forgotten: filesHolding(word) },
    "the scrub ran and the forgotten word left the index bytes").toEqual({ target: undefined, forgotten: [] }), { timeout: 30_000, interval: 100 });
  await controller.stop();
  controller = null;
  expect(filesHolding(word), "sealed").toEqual([]);
  expect(meta("delete_scrub_completed")).toBeDefined();
  expect(fixture.forks).toBeGreaterThan(0);
  expect(pending()).toBe(0);
}, 120_000);


// MAIN-RULING :44033 (Fable NOTE :44024, the stopped-file follow-up): a stop on a file that still owes its deletion scrub is reset at
// once, as a retired-FTS stop is, never after the multi-hour reset backoff a recent stop history earns. Until then Forget read pending
// and the forgotten word stayed in the stopped file with memory off. Stopped through the real durable stop (sidecar, then wal_over_stop).
it("W-TO-STOPPED memory off: a stopped file that owes its scrub is reset at once, not after the reset wait", async () => {
  const word = await targetOnlyFile("off");
  const index = await openTestIndex(path);
  const core = (index as unknown as { core: { stop(reason: string, kind: string, seq: number): never; seq: number } }).core;
  expect(() => core.stop("test_overrun", "group", core.seq), "fixture: the real durable stop").toThrow(WalStop);
  index.close();
  const db = database();
  ensureIndexOverrun(db);
  // Two resets inside the window: an ordinary third stop waits indexResetWaitMs(3) = 2 h.
  db.prepare(`INSERT INTO ${INDEX_OVERRUN_TABLE}(id,resets,reset_id,state,due_at,kind,last_stop_at) VALUES(1,2,7,'complete',0,'group',?)`).run(Date.now());
  expect({ marker: existsSync(`${path}-walstop`), bytes: filesHolding(word).length > 0, pending: pending() > 0 },
    "fixture: a stopped file holding the forgotten word, Forget pending").toEqual({ marker: true, bytes: true, pending: true });
  controller = new MemoryWorkerController({ startHoldMs: 0 });
  controller.start();
  const state = () => String((db.prepare(`SELECT state FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get() as { state?: unknown } | undefined)?.state);
  await vi.waitFor(() => expect({ state: state(), forgotten: filesHolding(word) },
    "the reset replaced the stopped file and the forgotten word is gone").toEqual({ state: "complete", forgotten: [] }), { timeout: 30_000, interval: 100 }); // :STOP
  await controller.stop();
  controller = null;
  expect(filesHolding(word), "sealed").toEqual([]);
  expect(pending(), "Forget settles").toBe(0);
}, 120_000);
