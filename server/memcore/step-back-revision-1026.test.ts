// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// R2-06 (MAIN-RULING :35287 item 3, q1026-gg4): the step back to 1.0.24 (installation-recovery-command.ts memory-downgrade --to 14) purges
// 1.0.24's records from messages.db on a connection of its own (step-back.ts -> legacy-v14.ts purgeLegacyV14), while the app is not serving.
// The owner's saved counts are keyed by the write revision (upgrade-counts.ts), so counts saved before the step back are not served after it.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import { memcoreOpenAtStart } from "../memory/routes.ts";
import { createCountsBlock, readCountsBlock, startExactCounts, UPGRADE_COUNTS_FILE } from "../memory/upgrade-counts.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { closeMemcore, memcoreFile, memcoreIfOpen } from "./door.ts";
import { MemoryIndex } from "./index.ts";
import { markLegacyPurgeOwed } from "./legacy-v14.ts";
import { STEP_BACK_FILE } from "./re-upgrade.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });

const waitFor = async <T>(read: () => T | null, ms = 10_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) { const value = read(); if (value !== null) return value; if (Date.now() > end) throw new Error("timed out"); await new Promise(resolve => setTimeout(resolve, 20)); }
};
const counts = async (cacheFile: string) => {
  const block = createCountsBlock();
  const worker = startExactCounts(join(DATA_DIR, "messages.db"), cacheFile, block);
  try { return await waitFor(() => readCountsBlock(block)); } finally { worker.stop(); }
};

/** A 1.0.26 folder still holding 1.0.24's records (the copy the core brought over), with the purge owed by a forget. */
async function folderWithPurgeOwed() {
  const db = database();
  db.exec("INSERT INTO memory_scopes VALUES('fixture-scope','bot','fixture-bot','[]',0)");
  const record = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at) VALUES(?,1,'fixture-scope','fact',?,'owner-statement','active',0,1,1)");
  record.run("fixture-record-1", "The fixture keeps cobalt lanterns.");
  record.run("fixture-record-2", "The fixture keeps amber kettles.");
  closeDatabase();
  // The checkpointer can still close and remove sidecars after closeDatabase returns.
  expect(await stopWalMaintenance()).toBe(true);
  const index = new MemoryIndex(memcoreFile(DATA_DIR));
  try { markLegacyPurgeOwed(index.database); } finally { index.close(); }
}

it("R2-06 step back: counts saved before the step back purges 1.0.24's records are not served after it", async () => {
  await folderWithPurgeOwed();
  const cacheFile = join(DATA_DIR, UPGRADE_COUNTS_FILE);
  expect((await counts(cacheFile)).memoryRecords).toBe(2); // saved to the cache under the current revision
  const stepped = await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "14"]);
  expect(stepped).toMatchObject({ operation: "memory-step-back", purged: true });
  expect((await counts(cacheFile)).memoryRecords).toBe(0);
});

it("R2-06 step back: a step back that fails after the purge committed still voids the saved counts", async () => {
  await folderWithPurgeOwed();
  // 1.0.24's record index cannot be emptied (not a plain file): the purge's delete commits, then the step back stops (flushed false)
  mkdirSync(join(DATA_DIR, "memory-index.db"));
  const cacheFile = join(DATA_DIR, UPGRADE_COUNTS_FILE);
  expect((await counts(cacheFile)).memoryRecords).toBe(2);
  await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "14"])).rejects.toMatchObject({ code: "MEMORY_STEP_BACK_PURGE_INCOMPLETE" });
  expect((await counts(cacheFile)).memoryRecords).toBe(0);
});

const downgrade = (to: "14" | "15") => installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", to]);
const notebook = join(DATA_DIR, "workspaces", "fixture-bot", "memory", STEP_BACK_FILE);
const fixtureWords = "The workshop keeps a blue lantern.";

function saveCoreNote(place: string, archived = false, journaled = false) {
  const file = memcoreFile(DATA_DIR), index = new MemoryIndex(file);
  let committed: { main: Buffer; wal: Buffer } | undefined;
  try {
    if (journaled) index.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    index.database.prepare("INSERT INTO notes(id,bot,place,text,at,archived,record) VALUES(?,?,?,?,?,?,?)")
      .run("unplaced-fixture", "", place, fixtureWords, 2, Number(archived), place.startsWith("legacy:") ? "legacy:fixture-record-1:1" : null);
    index.database.prepare("INSERT INTO notes(id,bot,place,text,at) VALUES(?,?,?,?,?)")
      .run("placed-fixture", "fixture-bot", "direct:fixture-bot", "Keep the green notebook.", 2);
    if (journaled) committed = { main: readFileSync(file), wal: readFileSync(`${file}-wal`) };
  } finally { index.close(); }
  if (committed) {
    writeFileSync(file, committed.main);
    writeFileSync(`${file}-wal`, committed.wal);
  }
}

const keptFiles = () => ["messages.db", "memcore.db"].flatMap(name => ["", "-wal", "-shm"].map(suffix => {
  const path = join(DATA_DIR, name + suffix);
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}));

it.each(["workspace", "team:retired", "legacy:team"])("M01 refuses --to 14 before writing when a live %s note has no export destination", async place => {
  await folderWithPurgeOwed();
  saveCoreNote(place);
  const before = keptFiles();
  expect(before[0]).toBeTruthy();
  expect(before[3]).toBeTruthy();
  const outcome = await downgrade("14").then(() => "step completed", (error: { code?: string }) => error.code);
  expect({ outcome, files: keptFiles(), wroteNotebook: existsSync(notebook) }).toEqual({
    outcome: "MEMORY_STEP_BACK_TEAM_NOTE_KEPT", files: before, wroteNotebook: false,
  });
});

it("M01 refuses --to 14 for a workspace note committed only in a WAL with no SHM", async () => {
  await folderWithPurgeOwed();
  saveCoreNote("workspace", false, true);
  const before = keptFiles();
  expect(before[4]).toBeTruthy();
  expect(before[5]).toBeNull();
  const outcome = await downgrade("14").then(() => "step completed", (error: { code?: string }) => error.code);
  expect({ outcome, files: keptFiles(), wroteNotebook: existsSync(notebook) }).toEqual({
    outcome: "MEMORY_STEP_BACK_TEAM_NOTE_KEPT", files: before, wroteNotebook: false,
  });
});

it("M01 allows --to 15 with a workspace note and keeps the core unchanged", async () => {
  await folderWithPurgeOwed();
  saveCoreNote("workspace");
  const before = keptFiles().slice(3);
  await expect(downgrade("15")).resolves.toMatchObject({ operation: "memory-step-back" });
  expect(keptFiles().slice(3)).toEqual(before);
  expect(existsSync(notebook)).toBe(false);
});

it("M01 exports an ordinary note when the only unplaced note was archived", async () => {
  await folderWithPurgeOwed();
  saveCoreNote("workspace", true);
  await expect(downgrade("14")).resolves.toMatchObject({ operation: "memory-step-back", removed: true });
  expect(readFileSync(notebook, "utf8")).toContain("Keep the green notebook.");
  expect(readFileSync(notebook, "utf8")).not.toContain(fixtureWords);
});

it("M01 keeps a migrated team note in each granted bot's notebook after a purge and step back", async () => {
  const legacy = database();
  legacy.exec(`INSERT INTO memory_scopes VALUES('retired-scope','team','retired-team','[]',0);
    INSERT INTO memory_scope_bindings VALUES
      ('grant-first','retired-scope','bot','fixture-bot',0,'granted','{}'),
      ('grant-second','retired-scope','bot','second-bot',0,'granted','{}'),
      ('old-grant','retired-scope','bot','revoked-bot',0,'revoked','{}');`);
  legacy.prepare(`INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at)
    VALUES('retired-note',1,'retired-scope','fact',?,'owner-statement','active',1,1,1)`).run(fixtureWords);

  try {
    vi.stubEnv("MURAGE_MEMCORE", undefined);
    memcoreOpenAtStart();
    expect(existsSync(memcoreFile(DATA_DIR)), "the shipped startup leaves the legacy store in service").toBe(false);
    vi.stubEnv("MURAGE_MEMCORE", "1");
    memcoreOpenAtStart();
    markLegacyPurgeOwed(memcoreIfOpen(DATA_DIR)!.database);
  } finally {
    closeMemcore();
    closeDatabase();
    vi.unstubAllEnvs();
  }

  const readNotebook = (bot: string) => {
    const path = join(DATA_DIR, "workspaces", bot, "memory", STEP_BACK_FILE);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const outcome = await downgrade("14").then(result => result, (error: { code?: string }) => error.code);
  expect({
    outcome,
    first: readNotebook("fixture-bot").includes(fixtureWords),
    second: readNotebook("second-bot").includes(fixtureWords),
    revoked: readNotebook("revoked-bot").includes(fixtureWords),
  }).toMatchObject({
    outcome: { operation: "memory-step-back", purged: true, removed: true, exported: { "fixture-bot": 1, "second-bot": 1 } },
    first: true,
    second: true,
    revoked: false,
  });
});
