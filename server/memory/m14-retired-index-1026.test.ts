// SPDX-License-Identifier: AGPL-3.0-or-later
// Recovery and witness: q1026-memforget. Rollback: the unmodified 1.0.25 index code.
import type { ChildProcess, ForkOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { holdingApart } from "../testing/read-apart.ts";
import { DATA_DIR } from "../config.ts";
import { ConversationDeletions } from "../conversation-deletion.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { forgetMemory } from "./forget.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { memoryOwnerStatus } from "./settings.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { setMemoryMode } from "./repository.ts";
import { ensureIndexOverrun, INDEX_OVERRUN_TABLE } from "./schema.ts";
import { closeSealed, openTestIndex } from "./testing/open-index.ts";
import { freshDataDir, ROSTER } from "./testing/recall-fixture.ts";
import { releaseWith1025, rollBackWith1025 } from "./testing/rollback-1025.ts";
import { MemoryWorkerController, resetCompletionIo } from "./worker-controller.ts";

const fixture = vi.hoisted(() => ({ preload: "", forks: 0 }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, fork(file: string, args: string[], options: ForkOptions): ChildProcess {
    fixture.forks++;
    return actual.fork(file, args, fixture.preload ? { ...options, execArgv: [...options.execArgv!, "--import", fixture.preload] } : options);
  } };
});

const word = "zentrolith";
const path = join(DATA_DIR, "memory-index.db");
const pending = () => memoryOwnerStatus(ownerMemoryTicket(), ROSTER).deletion?.pending ?? -1;
const files = () => readdirSync(DATA_DIR).filter(name => name.startsWith("memory-index.db"));
const scan = () => holdingApart(files().map(name => join(DATA_DIR, name)), word).map(file => basename(file));

const kept = { id: "kept", scopeId: "scope", text: "brightfennel" };
const gone = { id: "gone", scopeId: "scope", text: word };

async function retiredFixture(n: number, keyed = false): Promise<void> {
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  fixture.forks = 0;
  fixture.preload = "";
  await closeSealed(await openTestIndex(path));
  const index = new DatabaseSync(path);
  try {
    index.exec(`CREATE VIRTUAL TABLE posting_fts USING fts5(text,content='',tokenize="unicode61 tokenchars '_'");
      BEGIN;`);
    const entry = index.prepare("INSERT INTO entries VALUES(?,1,'scope',?)");
    const posting = index.prepare("INSERT INTO posting_fts(rowid,text) VALUES(?,?)");
    for (let i = 0; i < n; i++) {
      const row = entry.run(`filler-${i}`, "fixture");
      const terms = randomBytes(24 * 180).toString("hex").match(/.{48}/g)!.join(" ");
      posting.run(row.lastInsertRowid, terms);
    }
    posting.run(entry.run("gone", word).lastInsertRowid, word);
    if (keyed) index.exec("INSERT INTO index_meta VALUES('posting_fts','1')");
    index.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { index.close(); }

}
async function rolledBack(): Promise<void> {
  await retiredFixture(1_000);
  expect(await rollBackWith1025(path, kept, gone)).toEqual({ postings: true, postingFts: true });
  const rolled = new DatabaseSync(path, { readOnly: true });
  try {
    expect(rolled.prepare("SELECT id FROM entries WHERE id IN ('kept','gone')").all()).toEqual([{ id: "kept" }]);
    expect(Number(rolled.prepare("SELECT sum(length(block)) AS n FROM posting_fts_data").get()!.n)).toBeGreaterThan(4 * 1024 * 1024);
  } finally { rolled.close(); }
  expect(scan()).toContain("memory-index.db");
  setMemoryMode("off");
}

function armCrash(cut: "marker" | "rename"): string {
  const script = join(DATA_DIR, "m14-cut.mjs"), receipt = join(DATA_DIR, "m14-cut");
  fixture.preload = pathToFileURL(script).href;
  writeFileSync(script, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { walTestHooks } from ${JSON.stringify(new URL("./index-wal.ts", import.meta.url).href)};
    const receipt = ${JSON.stringify(receipt)};
    function crash() {
      if (fs.existsSync(receipt)) return;
      fs.writeFileSync(receipt,${JSON.stringify(cut)});
      process.kill(process.pid,"SIGKILL");
    }
    if (${JSON.stringify(cut)} === "marker") walTestHooks.point = point => { if (point === "after-walstop") crash(); };
    else {
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (from === ${JSON.stringify(path)} && to.startsWith(from + ".corrupt-")) crash();
      };
      syncBuiltinESMExports();
    }
  `);
  return receipt;
}

function endState() {
  const db = database();
  const state = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(INDEX_OVERRUN_TABLE)
    ? db.prepare(`SELECT state FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get()?.state : null;
  return { state, forgotten: scan(), copies: files().filter(name => name.includes(".corrupt-")), pending: pending() };
}

it.each(["none", "marker", "rename", "close"] as const)("finishes Forget with memory off after a >4 MiB 1.0.25 rollback (cut %s)", async cut => {
  await rolledBack();
  // A prior stop must not delay the retired-index reset by the ordinary multi-hour backoff.
  const db = database();
  ensureIndexOverrun(db);
  db.prepare(`INSERT INTO ${INDEX_OVERRUN_TABLE}(id,resets,reset_id,state,due_at,kind,last_stop_at) VALUES(1,2,7,'complete',0,'delete',?)`).run(Date.now());
  const receipt = cut === "marker" || cut === "rename" ? armCrash(cut) : null;
  let closedWithMarker = false;
  if (cut === "close") resetCompletionIo.unlink = () => { closedWithMarker = true; throw new Error("fixture cut before marker unlink"); };

  let controller = new MemoryWorkerController({ startHoldMs: 0 });
  try {
    controller.start();
    const startPending = pending();
    if (cut === "close") {
      // The base never reaches the recovery cut. Check its behavior at the same end assertion below.
      await vi.waitFor(() => expect(closedWithMarker || pending() === 0).toBe(true), { timeout: 30_000, interval: 100 });
      if (closedWithMarker) {
        expect(existsSync(`${path}-walstop`)).toBe(true);
        await controller.stop();
        delete resetCompletionIo.unlink;
        controller = new MemoryWorkerController({ startHoldMs: 0 });
        controller.start();
      }
    }
    await vi.waitFor(() => {
      expect(endState(), "the reset finishes and the bytes are gone from the live index, logs, and its own copy")
        .toEqual({ state: "complete", forgotten: [], copies: [], pending: 0 });
    }, { timeout: 30_000, interval: 100 });
    const row = db.prepare(`SELECT resets,reset_id AS id FROM ${INDEX_OVERRUN_TABLE} WHERE id=1`).get();
    expect(row, "the retired stop bypasses the wait without changing the existing reset count").toEqual({ resets: 2, id: expect.any(Number) });
    expect(row?.id).not.toBe(7);
    expect(startPending, "Forget stays pending while the rolled-back index holds the word").toBeGreaterThan(0);
    if (receipt) expect(readFileSync(receipt, "utf8"), "the real helper reached the crash cut").toBe(cut);
    if (cut === "close") expect(closedWithMarker).toBe(true);
  } finally {
    delete resetCompletionIo.unlink;
    fixture.preload = "";
    await controller.stop();
    closeMemoryIndexReader();
    closeDatabase();
  }
}, 120_000);

it("does not start a helper for a clean idle index while memory is off", async () => {
  freshDataDir("active");
  closeDatabase(); await stopWalMaintenance(); // in this order: stopped under an open database it drops this process's SQLite locks on it
  await closeSealed(await openTestIndex(path));
  setMemoryMode("off");
  fixture.forks = 0;
  const controller = new MemoryWorkerController({ startHoldMs: 0 });
  try {
    controller.start();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect({ forks: fixture.forks, pending: pending() }).toEqual({ forks: 0, pending: 0 });
  } finally {
    await controller.stop();
    closeMemoryIndexReader();
    closeDatabase();
  }
}, 45_000);

it("the published 1.0.25 quarantines a historically keyed file and its own open removes the copy", async () => {
  await retiredFixture(10, true);
  expect(scan()).toContain("memory-index.db");
  const result = await releaseWith1025(path, kept, gone, word);
  expect(result).toEqual({ geometry: 1, heldWord: true, left: 0, livedMs: expect.any(Number) });
  expect(result.livedMs).toBeGreaterThanOrEqual(0);
  expect(scan()).toEqual([]);
  setMemoryMode("off");
  // 1.0.25's own delete leaves its scrub owed in the file it wrote: that scrub is deletion work, owed in every mode (memdel r2 High #2),
  // so one start is owed for it. Once it has run, the clean file starts nothing.
  const scrubKey = () => {
    const raw = new DatabaseSync(path, { readOnly: true });
    try { return Boolean(raw.prepare("SELECT 1 FROM index_meta WHERE key='delete_scrub_owed'").get()); } finally { raw.close(); }
  };
  expect(scrubKey(), "fixture: the file 1.0.25 left owes its deletion scrub").toBe(true);
  fixture.forks = 0; // the 1.0.25 run above is a fork of its own; only this build's helpers count
  let controller = new MemoryWorkerController({ startHoldMs: 0 });
  try {
    controller.start();
    await vi.waitFor(() => expect(scrubKey(), "the owed scrub runs with memory off").toBe(false), { timeout: 30_000, interval: 100 });
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect({ forks: fixture.forks, pending: pending() }, "one start, for the scrub only").toEqual({ forks: 1, pending: 0 });
    await controller.stop();
    closeMemoryIndexReader();
    fixture.forks = 0;
    controller = new MemoryWorkerController({ startHoldMs: 0 });
    controller.start();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect({ forks: fixture.forks, pending: pending() }, "the clean file left after 1.0.25 starts no helper with memory off").toEqual({ forks: 0, pending: 0 });
  } finally {
    await controller.stop();
    closeMemoryIndexReader();
    closeDatabase();
  }
}, 120_000);

async function deleteLine(dirName: string): Promise<boolean> {
  const dir = join(DATA_DIR, dirName);
  mkdirSync(dir, { recursive: true });
  const service = new ConversationDeletions({ dataDir: dir, database });
  try {
    const report = await service.finish(service.begin({ threadIds: [dirName] }));
    return report.leftovers.some(row => row.what === "Removed; finishing cleanup" && row.where.startsWith("local memory"));
  } finally { service.dispose(); }
}

function forgetPlainRecord(id: string) {
  const db = database();
  const scope = String(db.prepare("SELECT id FROM memory_scopes LIMIT 1").get()?.id);
  db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,valid_from,created_at) VALUES(?,1,?,'fact','plain note','owner-statement','active',0,0)").run(id, scope);
  return forgetMemory(ownerMemoryTicket(), { kind: "record", id }).derivedCleanup;
}

it.each(["conversation", "record"] as const)("the %s deletion reports pending until the retired bytes are gone", async kind => {
  await rolledBack();
  const controller = new MemoryWorkerController({ startHoldMs: 0 });
  try {
    const before = kind === "conversation" ? await deleteLine("thread-first") : forgetPlainRecord("plain-first") === "pending";
    expect(before, "the owner sees pending while the index still holds the retired words").toBe(true);
    controller.start();
    await vi.waitFor(() => expect(endState()).toEqual({ state: "complete", forgotten: [], copies: [], pending: 0 }), { timeout: 30_000, interval: 100 });
    const after = kind === "conversation" ? await deleteLine("thread-later") : forgetPlainRecord("plain-later") === "pending";
    expect(after, "the same owner action reads done after cleanup").toBe(false);
  } finally {
    await controller.stop();
    closeMemoryIndexReader();
    closeDatabase();
  }
}, 120_000);
