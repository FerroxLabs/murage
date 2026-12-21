// SPDX-License-Identifier: AGPL-3.0-or-later
// Recovery and witness: q1026-memforget. Rescue-copy policy: MAIN, :31827 and :24709.
// The real helper resets a stopped file containing a retired FTS5 table. The owner-visible
// cleanup signals and raw index bytes show when an owned copy may be removed.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { INDEX_OVERRUN_TABLE } from "./schema.ts";
import { writeSidecar } from "./index-wal.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import * as jobs from "./jobs.ts";
import { resetProcessLeaseOwnersForTests } from "./jobs.ts";
import { forgetMemory, memoryDeletionStatus } from "./forget.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { forgetHeldState } from "./forget-one.ts";
import { putOwed } from "./forgotten-phrases.ts";

const realRead = Reflect.get(ioBudget, "read") as () => unknown;
const realAdmissionRead = Reflect.get(ioBudget, "admissionRead") as () => unknown;
const controllers: MemoryWorkerController[] = [];
beforeEach(async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetProcessLeaseOwnersForTests();
  await stopWalMaintenance();
  const t0 = performance.now(), read = () => ({ at: 10_000 + Math.round(performance.now() - t0), fsWriteBlocks: 0, cpuMicros: 0 });
  Reflect.set(ioBudget, "read", read); Reflect.set(ioBudget, "admissionRead", read); ioBudget.resetAdmissionForFixture(); ioBudget.setIsIdle(() => false);
});
afterEach(async () => {
  for (const c of controllers.splice(0)) await c.stop();
  (await import("./index-reader.ts")).closeMemoryIndexReader();
  closeDatabase(); Reflect.set(ioBudget, "read", realRead); Reflect.set(ioBudget, "admissionRead", realAdmissionRead); ioBudget.resetAdmissionForFixture();
});

const WORD = "zentrolith", KEPT_WORD = "brightfennel", OTHER_WORD = "quillmarsh";
const indexPath = () => join(DATA_DIR, "memory-index.db");
const scan = () => readdirSync(DATA_DIR).filter(name => name.startsWith("memory-index.db")).filter(name => {
  try { return statSync(join(DATA_DIR, name)).isFile() && readFileSync(join(DATA_DIR, name)).includes(WORD); } catch { return false; }
});
const listed = () => readdirSync(DATA_DIR).filter(name => /^memory-index\.db\.corrupt-/.test(name)).sort();
/** The set-aside main files only (a set is the main file and its log members). */
const asideMains = () => listed().filter(name => /\.corrupt-\d+$/.test(name));
const markerOn = () => existsSync(`${indexPath()}-walstop`);
const overrun = () => {
  const db = database();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(INDEX_OVERRUN_TABLE)) return null;
  return (db.prepare(`SELECT state,reset_id FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get() as { state: string; reset_id: number } | undefined) ?? null;
};
const pending = () => memoryDeletionStatus().pending > 0;
const keptInIndex = () => ["memory-index.db", "memory-index.db-wal"].some(name => { try { return readFileSync(join(DATA_DIR, name)).includes(KEPT_WORD); } catch { return false; } });

/** The kept record is captured and indexed by this build's own controller (settled receipt), then the index file gets n entries and one
 * entry of a record forgotten elsewhere (WORD: no record in messages.db knows it), and an ordinary stop (marker + row, reason log_over_c)
 * with no overrun row: the reset is due at once. */
async function laidStop(n: number, poke = false): Promise<void> {
  const { captureAndPublish, freshDataDir } = await import("./testing/recall-fixture.ts");
  freshDataDir("capture"); captureAndPublish(`${KEPT_WORD} lantern by the east door`);
  const legs = () => database().prepare("SELECT lexical_status AS l FROM memory_projection_receipts").all().map(r => String(r.l));
  const indexer = new MemoryWorkerController({ startHoldMs: 0 });
  try {
    indexer.start();
    await vi.waitFor(() => expect(legs().filter(l => l.includes("pending")), "fixture: the kept record's receipt settles").toEqual([]), { timeout: 90_000, interval: 100 });
  } finally { await indexer.stop(); }
  (await import("./index-reader.ts")).closeMemoryIndexReader();
  expect(keptInIndex(), "fixture: the kept record is in the index").toBe(true);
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
  // poke (memory on): a new capture is work for a helper, so a build whose start read does not look for a stop (the base) still starts
  // one, which opens the stopped file and resets it: every build reaches the reset through the app
  if (poke) captureAndPublish("a second note by the west door");
  else {
    // Keep an actual owner deletion owed across the stop, so either build can drive the reset while memory is off.
    const { sourceId } = captureAndPublish("a discarded note by the west door");
    forgetMemory(ownerMemoryTicket(), { kind: "source", id: sourceId });
  }
}
function started(): MemoryWorkerController {
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller); controller.start(); return controller;
}
async function resetCompletes(): Promise<void> {
  await vi.waitFor(() => expect({ state: overrun()?.state ?? null, marker: markerOn() }, "the reset completes and its marker is gone").toEqual({ state: "complete", marker: false }), { timeout: 150_000, interval: 100 });
}
/** Two idle sweeps' worth of time with memory work woken: a removal that is going to happen has happened. */
async function settle(ms = 2_500): Promise<void> { jobs.notifyMemoryWork(); await new Promise(resolve => setTimeout(resolve, ms)); jobs.notifyMemoryWork(); }

// Ruling row 1 + row 5: removed after a proven rebuild; the forgotten word is in no memory-index.db* file after the reset. Base: the reset
// completes and its set-aside copy, holding the word, stays (H130 lists it, nothing removes it): RED at "the reset's own copy is removed".
it.each([10, 1000])("W-OWN-REMOVED-1026 the reset's own copy is removed once the rebuild is proven; SCAN clean; kept word refilled; done (N=%i)", async n => {
  await laidStop(n, true);
  started();
  await resetCompletes();
  await vi.waitFor(() => expect({ listed: listed(), scan: scan(), kept: keptInIndex() }, "the reset's own copy is removed after the refill; SCAN clean; the kept word is back in the live index").toEqual({ listed: [], scan: [], kept: true }), { timeout: 120_000, interval: 200 });
  await vi.waitFor(() => expect(pending(), "then done").toBe(false), { timeout: 60_000, interval: 100 });
}, 300_000);

// Ruling rows 2 + 3: kept while the rebuild is not proven (memory off: nothing refills the fresh file, every receipt stays owed), and
// kept across a stop between the rebuild and the proof; the next start (memory on) refills, proves and removes it. Base: the last step
// is RED (the copy stays). Mutant OWN-NOPROOF (settleResetAside removes without the proof): RED at "kept while not proven".
it("W-OWN-UNPROVEN-1026 not proven (memory off): the copy is kept and Forget reads pending; the app stops; the next start proves and removes it", async () => {
  await laidStop(10);
  setMemoryMode("off");
  const first = started();
  await resetCompletes();
  await settle();
  const before = { listed: asideMains().length, scan: scan().length > 0, kept: keptInIndex(), pending: pending() };
  expect({ listed: before.listed, scan: before.scan, kept: before.kept }, "kept while not proven: the copy holds the word and nothing refilled")
    .toEqual({ listed: 1, scan: true, kept: false });
  await first.stop(); controllers.splice(controllers.indexOf(first), 1);
  expect(asideMains().length, "the app stopped between the rebuild and the proof: the copy is still there").toBe(1);
  setMemoryMode("capture");
  started();
  await vi.waitFor(() => expect({ listed: listed(), scan: scan(), kept: keptInIndex() }, "the next start refills, proves and removes the reset's own copy; SCAN clean").toEqual({ listed: [], scan: [], kept: true }), { timeout: 150_000, interval: 200 });
  expect(before.pending, "Forget stayed pending before proof").toBe(true);
  await vi.waitFor(() => expect(pending(), "then done").toBe(false), { timeout: 60_000, interval: 100 });
}, 360_000);

// Ruling row 2 (failed rebuild): the reset is no longer the last one before its rebuild was proven (another reset id is in the row, as a
// later stop and reset leaves it). Its rebuild can never be proven: the copy stays under H130, listed, Forget pending, byte for byte.
// Base: GREEN (the base never removes a copy); this row is the control of mutant OWN-SUPERSEDED (a superseded reset taken as proven):
// RED at "kept".
it("W-OWN-FAILED-1026 a reset superseded before its proof: its copy is kept, listed and Forget reads pending after the refill", async () => {
  await laidStop(10);
  setMemoryMode("off");
  const first = started();
  await resetCompletes();
  await settle();
  await first.stop(); controllers.splice(controllers.indexOf(first), 1);
  const [copy] = asideMains(), bytes = readFileSync(join(DATA_DIR, copy!));
  database().prepare(`UPDATE ${INDEX_OVERRUN_TABLE} SET reset_id=reset_id+1 WHERE id=1`).run();
  setMemoryMode("capture");
  started();
  await vi.waitFor(() => expect(keptInIndex(), "the refill ran").toBe(true), { timeout: 150_000, interval: 200 });
  await settle();
  expect({ listed: asideMains(), same: (() => { try { return readFileSync(join(DATA_DIR, copy!)).equals(bytes); } catch { return "gone"; } })(), line: pending() }, "kept: listed, untouched, Forget pending").toEqual({ listed: [copy], same: true, line: true });
}, 360_000);

// Ruling row 4 + Opus Medium (r2): a copy from another cause (an older version's, a link) is untouched while the reset's own is removed;
// Forget names every set-aside entry that keeps it pending, the link too. Base: the own copy stays: RED at "only the reset's own copy is
// removed". Mutant OWN-BYNAME (every listed name removed): RED at the same assertion (the neighbours go). Mutant LINK-UNNAMED
// (indexQuarantines back to regular files only): RED at "Forget names both".
it("W-OWN-NEIGHBOUR-1026 another cause's copy and a link stay untouched and named; only the reset's own copy is removed", async () => {
  await laidStop(10, true);
  const older = "memory-index.db.corrupt-1700000000000", link = "memory-index.db.corrupt-1700000000001", target = join(DATA_DIR, "link-target.bin");
  writeFileSync(join(DATA_DIR, older), `SQLite format 3 ${OTHER_WORD} older copy`); writeFileSync(target, "not an index");
  symlinkSync(target, join(DATA_DIR, link));
  putOwed(database(), "", "rescue-copy", 0);
  // the reset's own copy may be proven and removed within one sweep of the reset (memory on, a small refill): it is sampled while it exists
  const own = new Set<string>(), sampler = setInterval(() => { for (const name of asideMains()) if (name !== older && name !== link) own.add(name); }, 5);
  try {
    started();
    await resetCompletes();
  } finally { clearInterval(sampler); }
  expect(own.size, "precondition: the reset set its own copy aside beside the two others").toBe(1);
  await vi.waitFor(() => expect({ listed: listed(), scan: scan(), kept: keptInIndex() }, "only the reset's own copy is removed; SCAN clean").toEqual({ listed: [older, link], scan: [], kept: true }), { timeout: 120_000, interval: 200 });
  expect({ older: readFileSync(join(DATA_DIR, older), "utf8").includes(OTHER_WORD), link: lstatSync(join(DATA_DIR, link)).isSymbolicLink(), target: readFileSync(target, "utf8") }, "the others are untouched")
    .toEqual({ older: true, link: true, target: "not an index" });
  expect(pending(), "Forget reads pending while they are listed (H130)").toBe(true);
  const named = (forgetHeldState() as { rescueCopies?: Array<{ place: string }> }).rescueCopies?.map(copy => copy.place).sort();
  expect(named, "Forget names both for the owner, the link too").toEqual([join(DATA_DIR, older), join(DATA_DIR, link)]);
}, 300_000);
