// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-gg-server-am (witnesses), scperf-p1 (I/O ledger and native meter), walseam (checkpoint admission).
// MAIN :25279, :19310: 918340aea0 and b15fd9d34f removed the idle capture write gate and periodic deferrals.
// Retired rows (old :109, :122, :143, :177, :290): idle deferral at 1/min, 4/min, after a burst, beside a reservation, and owed BG capture.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { forgetExclusionAddon } from "./engine-exclusion.ts";
import * as meter from "./io-meter.ts";
import { BLOCK_BYTES, IoBudget, instrumentDatabase, IO_BUDGET_IDLE_BYTES_PER_MINUTE } from "./io-budget.ts";
import { DatabaseSync } from "./testing/sqlite-metered.ts";

const MINUTE = 60_000, START = 700 * MINUTE, MB = 1024 * 1024;
const CAPTURE_BLOB = 126_000;
const root = mkdtempSync(join(tmpdir(), "idle-capture-fixture-"));
const prior = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
let serial = 0;
beforeAll(() => {
 const binary = join(root, "meter.node");
 execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
 process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary;
 forgetExclusionAddon(); meter.resetIoMeterForTest();
});
afterAll(() => {
 if (prior === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH; else process.env.MURAGE_ENGINE_EXCLUSION_PATH = prior;
 forgetExclusionAddon(); meter.resetIoMeterForTest();
 rmSync(root, { recursive: true, force: true });
});

/** An idle server: the budget's clock and process counters are the test's (cumulative, as the process reads them), the database is real. */
function idleServer() {
 let at = START;
 const lines: string[] = [];
 // Both counters read the actual database writes, as on a platform whose OS count is the meter's.
 const meterTotal = () => meter.ioMeterSnapshot()?.total ?? 0, meterAtStart = meterTotal();
 const metered = () => meterTotal() - meterAtStart;
 const budget = new IoBudget({ read: () => { const total = metered(); return { at, fsWriteBlocks: total / BLOCK_BYTES, cpuMicros: 0, meterBytes: total } as never; }, isIdle: () => true, systemOverloaded: () => null, log: line => { lines.push(line); } });
 const db = new DatabaseSync(join(root, `idle-${++serial}.db`));
 db.exec("PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE captured(n INTEGER PRIMARY KEY, body BLOB)");
 const release = instrumentDatabase(db, budget);
 let n = 0;
 return {
  budget, db, metered,
  clock: (next: number) => { at = next; },
  /** The minute tick, as the server's timer runs it (IoBudget.tick): the watchdog's verdict on the window since the last tick. */
  tick: (next: number) => { at = next; return budget.tick(); },
  /** The watchdog's over-budget lines so far (io-budget.ts tick: "[io-budget] writing N MB/min (budget B...)"). */
  overBudget: () => lines.filter(line => line.startsWith("[io-budget] writing ")),
  capture: (blob = CAPTURE_BLOB) => budget.withSource("memory-capture", () => db.exec(`INSERT INTO captured VALUES(${++n}, zeroblob(${blob}))`)),
  rows: () => Number(db.prepare("SELECT count(*) AS n FROM captured").get()?.n),
  close: () => { release(); db.close(); },
 };
}

it("an instrumented write rolled back by SQLite adds no ledger charge beyond metered bytes", () => {
 const server = idleServer();
 try {
  server.clock(START + 2000);
  server.db.exec("PRAGMA cache_size=8");
  const before = server.budget.admissionState(), meteredBefore = server.metered();
  server.budget.withSource("memory-capture", () => {
   server.db.exec("BEGIN; INSERT INTO captured VALUES(1, zeroblob(1000000))");
   expect(() => server.db.exec("INSERT OR ROLLBACK INTO captured VALUES(1, zeroblob(100))")).toThrow(/UNIQUE constraint failed/);
  });
  const after = server.budget.admissionState(), physical = server.metered() - meteredBefore;
  expect(physical).toBeGreaterThan(0);
  expect({ rows: server.rows(), bg: after.bg, debt: after.debt, charged: after.total - before.total - physical, reserved: after.reserved },
   "the rolled-back write charges nothing beyond the meter").toEqual({ rows: 0, bg: before.bg, debt: before.debt, charged: 0, reserved: 0 });
  server.clock(START + MINUTE + 2000);
  server.capture();
  expect(server.rows()).toBe(1);
 } finally { server.close(); }
});

it("100 captures at ten per idle minute land once without tripping the tick", () => {
 const server = idleServer();
 try {
  server.tick(START);
  const verdicts: boolean[] = [];
  for (let minute = 0; minute < 10; minute++) {
   for (let k = 0; k < 10; k++) {
    server.clock(START + minute * MINUTE + 2000 + k * 5000);
    server.capture();
   }
   verdicts.push(server.tick(START + (minute + 1) * MINUTE)!.tripped);
  }
  expect({ landed: server.rows(), tripped: verdicts.filter(Boolean).length, overBudget: server.overBudget() }).toEqual({ landed: 100, tripped: 0, overBudget: [] });
  expect(Number(server.db.prepare("SELECT max(n) AS n FROM captured").get()?.n), "each capture landed exactly once").toBe(100);
 } finally { server.close(); }
});

it("the tick and idle copy admission share the ceiling for metered writes", () => {
 const server = idleServer();
 try {
  server.tick(START);
  const from = server.metered();
  server.clock(START + 2000);
  server.capture();
  server.capture();
  expect(server.budget.copyRoom(), "a small write leaves room for an idle copy").toBeGreaterThan(0);
  const copy = () => server.budget.foregroundCopy(64 * 1024, () => server.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get());
  expect(copy()).toBeDefined();
  server.clock(START + 4000);
  server.capture(5 * MB);
  const refused = copy();
  const verdict = server.tick(START + MINUTE)!;
  const judged = Math.round(server.metered() - from);
  const line = `[io-budget] writing ${(judged / MB).toFixed(1)} MB/min (budget ${IO_BUDGET_IDLE_BYTES_PER_MINUTE / MB})`;
  expect({ copy: refused, tripped: verdict.tripped, judged: Math.round(verdict.writeBytesPerMinute), lines: server.overBudget().map(row => row.replace(/; source:.*$/, "")) },
   "the burst closes idle copy admission and the tick names the measured bytes").toEqual({ copy: undefined, tripped: true, judged, lines: [line] });
  expect({ rows: server.rows(), last: Number(server.db.prepare("SELECT max(n) AS n FROM captured").get()?.n) }).toEqual({ rows: 3, last: 3 });
 } finally { server.close(); }
});
