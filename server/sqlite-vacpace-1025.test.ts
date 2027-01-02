// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-vacpace (MAIN-RULING q1025-writestorm (B); owner: q1025-vacpace): after the upgrade the memory worker's idle storage sweep
// (root-set-compaction.ts maintainLineageStorage, called by the worker's onMaintenance, index.ts) handed free pages back with
// incremental_vacuum(512) rounds: ~10 MB bursts each idle minute on the owner copy, over the 05io 4 MiB/min idle bar. Real messages.db of a
// new installation (auto_vacuum=INCREMENTAL), the real sweep.
// STEP: one idle pass hands back at most 8 pages (measured on the owner copy: one 8-page step plus its checkpoint writes ~200 KiB, under the
// 0.33 MiB a 5 s window of the 4 MiB/min bar allows). COMPLETE: pass after pass the hand-back still reaches an empty freelist, also once the
// free share has fallen below the start bound (5% / 64 MiB), and the file stays sound.
import { mkdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { ioBudget } from "./io-budget.ts";
import { closeDatabase, database } from "./database.ts";
import { maintainLineageStorage } from "./memory/root-set-compaction.ts";
import { settleWal, stopWalMaintenance } from "./wal-maintenance.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const STEP_PAGES = 8;
const WINDOW_BYTES = 4 * 1048576 * 5 / 60; // the 05io bar over one 5 s sample window

async function cleanSlate() { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); }
beforeEach(cleanSlate);
afterEach(async () => { ioBudget.stop(); await cleanSlate(); });

function fixture() {
  const db = database();
  const pragma = (name: string) => Number(Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0]);
  expect(pragma("auto_vacuum"), "a new installation has incremental vacuum").toBe(2);
  db.exec("CREATE TABLE fixture_filler(id INTEGER PRIMARY KEY, body BLOB)");
  const insert = db.prepare("INSERT INTO fixture_filler(body) VALUES(randomblob(16384))");
  db.exec("BEGIN"); for (let index = 0; index < 400; index++) insert.run(); db.exec("COMMIT");
  db.prepare("DELETE FROM fixture_filler WHERE id % 4 = 0").run(); // about 400 free pages spread through a file over 1,600 pages: over 5%
  expect(pragma("freelist_count"), "over the 5% start bound").toBeGreaterThan(pragma("page_count") * 0.05);
  return { db, pragma };
}
// the byte count is Linux-only (/proc/self/io); the page bound holds on every OS
const LINUX = process.platform === "linux";
const writeBytes = () => (LINUX ? Number(/write_bytes:\s+(\d+)/.exec(readFileSync("/proc/self/io", "utf8"))![1]) : 0);

it("STEP: one idle pass hands back at most one small step of free pages", { timeout: 120_000 }, async () => {
  const { db, pragma } = fixture();
  const setupBytes = writeBytes();
  await vi.waitFor(async () => expect(await settleWal({ nudge: true })).toBe(true), { timeout: 20_000, interval: 50 });
  const before = pragma("freelist_count"), bytes0 = writeBytes();
  await maintainLineageStorage({ database: () => db, idle: () => true, pauseMs: 0 });
  if (LINUX) expect(await settleWal(), "copy the pages written by the measured pass").toBe(true);
  const freed = before - pragma("freelist_count"), written = writeBytes() - bytes0;
  console.log(`VACPACE STEP fixture-copy-bytes=${bytes0 - setupBytes} free-before=${before} freed=${freed} pass-write-bytes=${written}`);
  expect(freed, "STEP: the pass handed pages back").toBeGreaterThan(0);
  expect(freed, "STEP: one pass hands back at most one step").toBeLessThanOrEqual(STEP_PAGES);
  if (LINUX) expect(written, "STEP: one pass writes under the bar's 5 s window").toBeLessThanOrEqual(WINDOW_BYTES);
});

it("COMPLETE: pass after pass the hand-back reaches an empty freelist, below the start bound too", { timeout: 300_000 }, async () => {
  const { db, pragma } = fixture();
  const before = pragma("freelist_count"), most = Math.ceil(before / STEP_PAGES) + 5;
  let passes = 0, belowBound = false;
  while (pragma("freelist_count") > 0 && passes < most) {
    const free = pragma("freelist_count");
    belowBound ||= free < pragma("page_count") * 0.05;
    await maintainLineageStorage({ database: () => db, idle: () => true, pauseMs: 0 });
    expect(free - pragma("freelist_count"), "COMPLETE: each pass at most one step").toBeLessThanOrEqual(STEP_PAGES);
    passes++;
  }
  console.log(`VACPACE COMPLETE free-before=${before} passes=${passes} free-after=${pragma("freelist_count")} below-bound=${belowBound}`);
  expect(belowBound, "COMPLETE: the run crossed below the start bound").toBe(true);
  expect(pragma("freelist_count"), "COMPLETE: handed back in full").toBe(0);
  expect(db.prepare("PRAGMA integrity_check").get(), "COMPLETE: the file is sound").toEqual({ integrity_check: "ok" });
});
