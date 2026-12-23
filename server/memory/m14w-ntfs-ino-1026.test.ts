// SPDX-License-Identifier: AGPL-3.0-or-later
// M14w witness: q1026-memforget (MAIN-RULING :38882). On Windows the set-aside copy's file number is an NTFS file id, often above 2^53.
// The real helper (forked, the same --import as the server) resets a stopped file holding a retired FTS5 table and records the copy's
// identity; the server proves the rebuild and removes the copy. Base c85e3d788d: the record holds a rounded number, reads "torn" and the
// copy holding the forgotten word stays for good: RED at "the reset's own copy is removed". Row 2 (Opus self-review High): a file number
// with the top bit set reads negative from Node's bigint stat; a record that refused the sign would read torn and keep the copy the same way.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { ForkOptions } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { INDEX_OVERRUN_TABLE } from "./schema.ts";
import { writeSidecar } from "./index-wal.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { resetProcessLeaseOwnersForTests } from "./jobs.ts";
import { memoryDeletionStatus } from "./forget.ts";
import { NTFS_OFFSET, NTFS_TOP_BIT_OFFSET, reportNtfsFileNumbers } from "./testing/ntfs-file-numbers.ts";

const ntfs = vi.hoisted(() => ({ offset: 0n }));
vi.mock("node:child_process", async importOriginal => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const preload = () => `${new URL("./testing/ntfs-file-numbers-preload.ts", import.meta.url).href}?offset=${ntfs.offset}`;
  const fork = ((module: string, args: readonly string[], options?: ForkOptions) =>
    real.fork(module, args, { ...options, execArgv: [...(options?.execArgv ?? []), "--import", preload()] })) as typeof real.fork;
  return { ...real, default: { ...real, fork }, fork };
});

const realRead = Reflect.get(ioBudget, "read") as () => unknown;
const realAdmissionRead = Reflect.get(ioBudget, "admissionRead") as () => unknown;
const controllers: MemoryWorkerController[] = [];
let restoreLstat: (() => void) | undefined;
beforeEach(async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetProcessLeaseOwnersForTests();
  await stopWalMaintenance();
  const t0 = performance.now(), read = () => ({ at: 10_000 + Math.round(performance.now() - t0), fsWriteBlocks: 0, cpuMicros: 0 });
  Reflect.set(ioBudget, "read", read); Reflect.set(ioBudget, "admissionRead", read); ioBudget.resetAdmissionForFixture(); ioBudget.setIsIdle(() => false);
});
afterEach(async () => {
  for (const c of controllers.splice(0)) await c.stop();
  (await import("./index-reader.ts")).closeMemoryIndexReader();
  restoreLstat?.(); restoreLstat = undefined;
  closeDatabase(); Reflect.set(ioBudget, "read", realRead); Reflect.set(ioBudget, "admissionRead", realAdmissionRead); ioBudget.resetAdmissionForFixture();
});

const WORD = "zentrolith", KEPT_WORD = "brightfennel";
const indexPath = () => join(DATA_DIR, "memory-index.db"), recordPath = () => `${indexPath()}-resetaside`;
const scan = () => readdirSync(DATA_DIR).filter(name => name.startsWith("memory-index.db")).filter(name => {
  try { return statSync(join(DATA_DIR, name)).isFile() && readFileSync(join(DATA_DIR, name)).includes(WORD); } catch { return false; }
});
const listed = () => readdirSync(DATA_DIR).filter(name => /^memory-index\.db\.corrupt-/.test(name)).sort();
const overrun = () => {
  const db = database();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(INDEX_OVERRUN_TABLE)) return null;
  return (db.prepare(`SELECT state FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get() as { state: string } | undefined) ?? null;
};
const keptInIndex = () => ["memory-index.db", "memory-index.db-wal"].some(name => { try { return readFileSync(join(DATA_DIR, name)).includes(KEPT_WORD); } catch { return false; } });

/** As m14-owncopy-1026 laidStop(n, poke): the kept record indexed by this build, then a retired word table holding a word forgotten
 * elsewhere, an ordinary stop with no overrun row (the reset is due at once), and a new capture that is work for a helper. */
async function laidStop(n: number): Promise<void> {
  const { captureAndPublish, freshDataDir } = await import("./testing/recall-fixture.ts");
  freshDataDir("capture"); captureAndPublish(`${KEPT_WORD} lantern by the east door`);
  const legs = () => database().prepare("SELECT lexical_status AS l FROM memory_projection_receipts").all().map(r => String(r.l));
  const indexer = new MemoryWorkerController({ startHoldMs: 0 });
  try {
    indexer.start();
    await vi.waitFor(() => expect(legs().filter(l => l.includes("pending")), "fixture: the kept record's receipt settles").toEqual([]), { timeout: 90_000, interval: 100 });
  } finally { await indexer.stop(); }
  (await import("./index-reader.ts")).closeMemoryIndexReader();
  const raw = new DatabaseSync(indexPath());
  raw.exec("BEGIN");
  const put = raw.prepare("INSERT INTO entries VALUES(?,1,?,?)");
  for (let i = 0; i < n; i++) put.run(`filler-${i}`, `scope-${i % 7}`, `filler${i} lantern harbor`);
  put.run("rec-gone", "scope-0", `${WORD} harbor`);
  raw.exec("COMMIT; CREATE VIRTUAL TABLE posting_fts USING fts5(text,content='')");
  raw.prepare("INSERT INTO posting_fts(rowid,text) VALUES(1,?)").run(WORD);
  const fileId = String((raw.prepare("SELECT value FROM index_meta WHERE key='file_id'").get() as { value: string }).value), seq = 1;
  writeSidecar(indexPath(), "-walstop", { fileId, seq, kind: "delete" }, true);
  raw.exec("INSERT OR REPLACE INTO index_meta VALUES('delete_scrub_owed','1')");
  raw.prepare("INSERT OR REPLACE INTO index_meta VALUES('wal_over_stop',?)").run(JSON.stringify({ reason: "log_over_c", time: Date.now(), kind: "delete", seq, fileId }));
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); raw.close();
  expect(scan(), "fixture: the forgotten word is in the live index file").toEqual(["memory-index.db"]);
  captureAndPublish("a second note by the west door");
}

const above = (ino: bigint) => BigInt.asUintN(64, ino) > BigInt(Number.MAX_SAFE_INTEGER);
it.each([["above 2^53", NTFS_OFFSET], ["top bit set, negative as a bigint", NTFS_TOP_BIT_OFFSET]] as const)("W-NTFS-INO-1026 a set-aside copy whose file number is %s is removed once the rebuild is proven; SCAN clean; done", async (_name, offset) => {
  ntfs.offset = offset; restoreLstat = reportNtfsFileNumbers(DATA_DIR, offset);
  expect(lstatSync(DATA_DIR).ino < Number.MAX_SAFE_INTEGER, "fixture: only the memory index file set is shifted").toBe(true);
  await laidStop(10);
  const ino = lstatSync(indexPath(), { bigint: true }).ino;
  expect({ above: above(ino), negative: ino < 0n }, "fixture: the server reads an NTFS-sized file number").toEqual({ above: true, negative: offset === NTFS_TOP_BIT_OFFSET });
  // the record may be written and dropped within one sweep: it is sampled while it exists
  const inos = new Set<bigint>(), sampler = setInterval(() => {
    try { const ino = /"ino":"?(-?\d+)/.exec(readFileSync(recordPath(), "utf8"))?.[1]; if (ino) inos.add(BigInt(ino)); } catch { /* not there */ }
  }, 5);
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller); controller.start();
  try {
    await vi.waitFor(() => expect({ state: overrun()?.state ?? null, marker: existsSync(`${indexPath()}-walstop`) }, "the reset completes and its marker is gone").toEqual({ state: "complete", marker: false }), { timeout: 150_000, interval: 100 });
  } finally { clearInterval(sampler); }
  expect([...inos].some(above), "fixture: the forked helper recorded the copy's NTFS-sized file number").toBe(true);
  await vi.waitFor(() => expect({ listed: listed(), scan: scan(), kept: keptInIndex(), record: existsSync(recordPath()) }, "the reset's own copy is removed after the refill; SCAN clean; record dropped")
    .toEqual({ listed: [], scan: [], kept: true, record: false }), { timeout: 120_000, interval: 200 });
  await vi.waitFor(() => expect(memoryDeletionStatus().pending > 0, "then done").toBe(false), { timeout: 60_000, interval: 100 });
}, 300_000);
