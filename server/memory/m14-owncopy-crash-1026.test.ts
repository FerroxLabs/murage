// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1026-memindex (1.0.26, ledger M14 x H130). M14 machine: q1026-fts5race; H130 design: q1026-forgetfree; ruling: MAIN
// (MAIN-RULING :31827 = (a) under :24709). OPEN NO-OWNER none.
//
// The app stopped (a crash) after the reset's proof was written and before its own set-aside copy was removed. The disk then holds: the
// copy (holding a forgotten word), its log members, and the record `memory-index.db-resetaside` with proven:true naming the copy by
// device and inode. ENTRY for every row: MemoryWorkerController.start() (worker-controller.ts start -> settleOwnAside); the disk state is
// laid before start(), nothing else is hand-made. Memory is off: a removal that is owed needs no refill.
// Rows: W-OWN-CRASH (the copy is removed at the next start), W-OWN-MEMBERS (ASTRA r3 High 1: only the log members the reset itself moved
// go; a replaced member and the stop marker stay), W-OWN-PROOFSYNC (ASTRA r3 High 2: a found proof whose directory cannot be synced is not
// acted on; the copy stays until the sync works).
// SCAN = the forgotten word in any byte of any memory-index.db* regular file in the data directory.
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { removeStopMarker } from "./index-quarantine.ts";
import { resetProcessLeaseOwnersForTests } from "./jobs.ts";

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
  try { chmodSync(DATA_DIR, 0o755); } catch { /* removed already */ }
  for (const c of controllers.splice(0)) await c.stop();
  (await import("./index-reader.ts")).closeMemoryIndexReader();
  closeDatabase(); Reflect.set(ioBudget, "read", realRead); Reflect.set(ioBudget, "admissionRead", realAdmissionRead); ioBudget.resetAdmissionForFixture();
});

const WORD = "zentrolith";
const COPY = "memory-index.db.corrupt-1765000000000";
const at = (name: string) => join(DATA_DIR, name);
const scan = () => readdirSync(DATA_DIR).filter(name => name.startsWith("memory-index.db")).filter(name => {
  try { return statSync(at(name)).isFile() && readFileSync(at(name)).includes(WORD); } catch { return false; }
});
const identity = (name: string) => { const s = statSync(at(name)); return { dev: s.dev, ino: s.ino }; };

/** The disk after a crash between "proof written" and "copy removed": a capture-built data directory, the reset's own copy (a SQLite file
 * holding WORD) with its -wal member, and the proven record naming both by identity. Returns nothing: every row reads the disk. */
async function crashedAfterProof(laid: () => Record<string, { dev: number; ino: number }> = () => ({})): Promise<void> {
  const { captureAndPublish, freshDataDir } = await import("./testing/recall-fixture.ts");
  freshDataDir("capture"); captureAndPublish("brightfennel lantern by the east door");
  const members = laid();
  const copy = new DatabaseSync(at(COPY));
  copy.exec("CREATE TABLE entries(id TEXT, v INTEGER, scope TEXT, body TEXT)");
  copy.prepare("INSERT INTO entries VALUES(?,1,?,?)").run("rec-gone", "scope-0", `${WORD} harbor`);
  copy.close();
  writeFileSync(at(`${COPY}-wal`), `${WORD} log page`);
  writeFileSync(at("memory-index.db-resetaside"), JSON.stringify({ resetId: 1, ...identity(COPY), name: COPY, members: { "-wal": identity(`${COPY}-wal`), ...members }, proven: true }));
  expect(scan().sort(), "fixture: the forgotten word is in the copy and its log").toEqual([COPY, `${COPY}-wal`]);
  setMemoryMode("off");
}
function started(): MemoryWorkerController {
  const controller = new MemoryWorkerController({ startHoldMs: 0 }); controllers.push(controller); controller.start(); return controller;
}

// Item 4 (crash after the proof is written, before the copy is deleted): the next start finishes the removal without a refill (memory off).
// Base 4576febc0b: nothing removes a set-aside copy (H130 lists it): RED at "removed at the next start".
it("W-OWN-CRASH-1026 crash after the proof is written: the next start removes the reset's own copy and its log; SCAN clean; record dropped", async () => {
  await crashedAfterProof();
  started();
  await vi.waitFor(() => expect({ scan: scan(), copy: existsSync(at(COPY)), record: existsSync(at("memory-index.db-resetaside")) }, "removed at the next start; SCAN clean; record dropped")
    .toEqual({ scan: [], copy: false, record: false }), { timeout: 30_000, interval: 100 });
}, 120_000);

// ASTRA r3 High 1 (7385b3f777: every log suffix of the copy, -walstop included, removed by name): only the members the reset moved, by
// device and inode, go with it. A -shm replaced since the move (another file under that name) and a -walstop beside the copy stay.
// Base 4576febc0b: RED (the copy stays). Pre-fix 7385b3f777: RED (the replaced -shm and the -walstop are removed).
it("W-OWN-MEMBERS-1026 only the log members the reset moved are removed; a replaced member and the stop marker stay byte for byte", async () => {
  const shm = `${COPY}-shm`;
  let moved = { dev: 0, ino: 0 };
  await crashedAfterProof(() => { writeFileSync(at(shm), "moved shm"); moved = identity(shm); return { "-shm": moved }; });
  // the moved -shm goes elsewhere (a link keeps its inode alive, so the file now under that name cannot reuse it)
  linkSync(at(shm), at("moved-shm.keep")); unlinkSync(at(shm));
  writeFileSync(at(shm), "another file under that name"); writeFileSync(at(`${COPY}-walstop`), "stop marker beside the copy");
  expect(identity(shm).ino, "fixture: the -shm is another file now").not.toBe(moved.ino);
  started();
  await vi.waitFor(() => expect({ copy: existsSync(at(COPY)), wal: existsSync(at(`${COPY}-wal`)), shm: existsSync(at(shm)) ? readFileSync(at(shm), "utf8") : null, walstop: existsSync(at(`${COPY}-walstop`)) ? readFileSync(at(`${COPY}-walstop`), "utf8") : null },
    "the copy and its own -wal are removed; the replaced -shm and the -walstop stay")
    .toEqual({ copy: false, wal: false, shm: "another file under that name", walstop: "stop marker beside the copy" }), { timeout: 30_000, interval: 100 });
}, 120_000);

// ASTRA r3 High 2 (7385b3f777: a proven record found at start acted on at once, though the directory sync that should have made it
// durable may have failed): the found proof is synced first; while that sync fails nothing is removed; once it works the copy goes.
// Base 4576febc0b: RED at "removed once the sync works" (never removed). Pre-fix 7385b3f777: RED at "kept while the sync fails".
it("W-OWN-PROOFSYNC-1026 a found proof that cannot be synced is not acted on: the copy stays while the directory sync fails, then goes", async () => {
  await crashedAfterProof();
  // the directory cannot be opened for its sync (no read permission; the runner is not root): every directory fsync of the product fails,
  // while names in it can still be looked up, read, renamed and unlinked
  chmodSync(DATA_DIR, 0o300);
  expect(() => removeStopMarker(at("probe.db")), "fixture: the product's own directory sync fails").toThrow();
  const first = started();
  await new Promise(resolve => setTimeout(resolve, 3_000));
  chmodSync(DATA_DIR, 0o755); // read back synchronously: no controller tick runs between this and the read below
  const kept = { copy: existsSync(at(COPY)), wal: existsSync(at(`${COPY}-wal`)), scan: scan().length };
  expect(kept, "kept while the directory sync of the found proof fails").toEqual({ copy: true, wal: true, scan: 2 });
  await first.stop(); controllers.splice(controllers.indexOf(first), 1);
  started();
  await vi.waitFor(() => expect({ scan: scan(), copy: existsSync(at(COPY)) }, "removed once the sync works").toEqual({ scan: [], copy: false }), { timeout: 30_000, interval: 100 });
}, 120_000);

// OPUS r4 High 2 (index-quarantine.ts:282): the main file is removed only while it is the very file the reset moved (same device and inode).
// After the crash another file holds the copy's name (the moved one went elsewhere): nothing of the set is removed (H130).
// Base 4576febc0b: GREEN (a control: the base never removes a copy). Mutant OWN-NOIDENT (the identity test at :282 removed): RED at "stays".
it("W-OWN-SAMENAME-1026 another file under the copy's name after the crash is not removed, nor the recorded log member", async () => {
  await crashedAfterProof();
  // the moved main goes elsewhere (a link keeps its inode alive, so the file now under that name cannot reuse it)
  linkSync(at(COPY), at("moved-main.keep")); unlinkSync(at(COPY));
  writeFileSync(at(COPY), "another file under the copy's name");
  started();
  await new Promise(resolve => setTimeout(resolve, 3_000));
  expect({ copy: existsSync(at(COPY)) ? readFileSync(at(COPY), "utf8") : null, wal: existsSync(at(`${COPY}-wal`)) }, "the other file under the copy's name and the recorded -wal stay")
    .toEqual({ copy: "another file under the copy's name", wal: true });
}, 120_000);
