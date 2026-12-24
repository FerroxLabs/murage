// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-projreds r4 (owner: q1026-projreds; the Forget clock = project-forget.ts; ruling MAIN :32095, option A on :32062; OPEN NO-OWNER none).
// The historical step back dropped project_forget_clock and the phrase stores. Current step back refuses if it would lose phrase
// records (MAIN :27231) and saves a supported project cut (a format version and one time) before dropping the clock (MAIN :32095).
// Updating takes the later of file and table. An unreadable file cuts at the time of the update.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { dropForgetStores, hasForgetRows, noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { noteProjectForget, projectForgetCut } from "./project-forget.ts";
import { setReadOnly } from "./read-only-state.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const CUT_FILE = () => join(DATA_DIR, "project-forget-cut.json");
useOutsideStoreFixture();

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
});

/** The owner's words Forget as its writer leaves it (message-db.ts forgetSpansInMessages and memcore/door.ts call noteProjectForget). */
async function forgetWords(): Promise<number> {
  await new Promise(resolve => setTimeout(resolve, 5));
  const db = database();
  noteForgottenPhrases(db, "finch", ["harbour code"]);
  noteProjectForget(db);
  return Number(db.prepare("SELECT at FROM project_forget_clock WHERE id=1").get()!.at);
}
async function stepBack() {
  closeDatabase();
  await stopWalMaintenance();
  return downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true });
}
/** The older step back dropped the phrase stores. MAIN :27231 now refuses to do so. */
async function historicalStepBack() {
  dropForgetStores(database());
  return stepBack();
}
/** Updating again: the app opens the folder (database.ts runs initializeProjectTables on every open). */
const update = () => { closeDatabase(); return projectForgetCut(database()); };
const tablesLeft = () => {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  // the phrase list is rows of transcript_index_state (q1026-stepback25): "forgotten_phrases" stands for any row of it left
  try { return [...hasForgetRows(db, "forgotten_phrases") ? ["forgotten_phrases"] : [], ...(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='project_forget_clock'").all() as Array<{ name: string }>).map(row => row.name)]; }
  finally { db.close(); }
};

it("CUT-0 a current step back refuses to remove the completed words Forget", async () => {
  await forgetWords();
  closeDatabase();
  await stopWalMaintenance();
  const file = join(DATA_DIR, "messages.db");
  const before = readFileSync(file);
  await expect(stepBack()).rejects.toMatchObject({ code: "DOWNGRADE_PRESERVATION_FAILED" });
  expect(readFileSync(file)).toEqual(before);
  expect(tablesLeft()).toEqual(["forgotten_phrases", "project_forget_clock"]);
  expect(existsSync(CUT_FILE())).toBe(false);
});

it("CUT-1 a words Forget, the historical step back, the update again: the cut-off survives and the file holds only a version and a time", async () => {
  const cut = await forgetWords();
  await historicalStepBack();
  expect(tablesLeft(), "setup: the step back dropped the 1.0.26 tables").toEqual([]);
  expect(update(), "CUT-1 the cut-off after updating again").toBeGreaterThanOrEqual(cut);
  expect(JSON.parse(readFileSync(CUT_FILE(), "utf8")), "CUT-1 the saved file").toEqual({ version: 1, at: cut });
});

it("CUT-2 an unreadable file: the cut-off is the time of this update (more hidden, never less)", async () => {
  await forgetWords();
  await historicalStepBack();
  writeFileSync(CUT_FILE(), "{\"version\":1,\"at\":");
  const updating = Date.now();
  expect(update(), "CUT-2 the cut-off after updating with an unreadable file").toBeGreaterThanOrEqual(updating);
});

it("CUT-3 the file cannot be written: the step back stops before anything changes", async () => {
  await forgetWords();
  mkdirSync(CUT_FILE());
  const error = await historicalStepBack().then(() => null, (failure: { code?: string }) => failure.code ?? String(failure));
  expect({ error, left: tablesLeft() }, "CUT-3 the step back with an unwritable cut file").toEqual({ error: "DOWNGRADE_PRESERVATION_FAILED", left: ["project_forget_clock"] });
});

it("CUT-4 two round trips: a later Forget is never rolled back by the older saved time, on a restart or on the second step back", async () => {
  const first = await forgetWords();
  await historicalStepBack();
  expect(update(), "CUT-4 the first round trip keeps the first cut").toBeGreaterThanOrEqual(first);
  const second = await forgetWords();
  expect(second, "setup: the second Forget is later").toBeGreaterThan(first);
  expect(update(), "CUT-4 a restart with the older file still in the folder").toBeGreaterThanOrEqual(second);
  await historicalStepBack();
  expect(JSON.parse(readFileSync(CUT_FILE(), "utf8")).at, "CUT-4 the second step back saves the later cut").toBeGreaterThanOrEqual(second);
  expect(update(), "CUT-4 after the second round trip").toBeGreaterThanOrEqual(second);
});

it("CUT-5 no Forget ever: the step back writes no file and the update cuts nothing", async () => {
  database();
  await stepBack();
  expect({ file: existsSync(CUT_FILE()), cut: update() }, "CUT-5 without a Forget").toEqual({ file: false, cut: -1 });
});

// Astra on 51a390187a (database.ts read-only start): a start with too little disk opens the folder read-only and runs no initializer, so the
// update never writes the clock. The saved cut still counts there, and an unreadable file still cuts at now. Last in this file: the
// read-only switch (read-only-state.ts) stays on for the rest of the process.
it("CUT-6 a read-only start after the step back (low disk): the saved cut counts, an unreadable file cuts at now", async () => {
  const cut = await forgetWords();
  await historicalStepBack();
  // the folder as 1.0.25 leaves it after opening it: its memory schema is current again (a read-only start refuses a pending migration,
  // database.ts DiskFloorRefusal "start-migration") and it has no project_forget_clock (1.0.25 does not know the table). Fixture state:
  // this build's open brings the memory schema current, then the table goes as the step back left it.
  update(); closeDatabase();
  { const db = new DatabaseSync(join(DATA_DIR, "messages.db")); try { db.exec("DROP TABLE project_forget_clock"); } finally { db.close(); } }
  setReadOnly({ since: Date.now(), reason: "fixture low disk", freeBytes: 1, needBytes: 2 });
  expect(projectForgetCut(database()), "CUT-6 the cut-off on a read-only start").toBeGreaterThanOrEqual(cut);
  writeFileSync(CUT_FILE(), "not json");
  closeDatabase();
  const starting = Date.now();
  expect(projectForgetCut(database()), "CUT-6 the cut-off on a read-only start with an unreadable file").toBeGreaterThanOrEqual(starting);
});
