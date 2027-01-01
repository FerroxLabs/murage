// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-projreds r5 (owner: q1026-projreds; the Forget clock = project-forget.ts; Astra on 82aabd7a67, MAIN-RULING r4 82aabd7a67; OPEN NO-OWNER none).
// The update creates project_forget_clock and then writes the cut the step back saved. A stop between the two statements left an empty table,
// and both fallbacks only looked at the file when the TABLE was missing: the next read-only start and a writable retry with an unreadable file
// read no cut, and a brief written before the words Forget was readable again. Now the create and the merge are one savepoint, and both
// fallbacks look at the file while the clock holds no time yet. The stop is real: the app's own database open runs in a child process that is
// killed (SIGKILL) at the clock write. The brief is read through the production route (handleProjectRoute GET .../project/brief/versions/:n,
// project-routes.ts brief version read). Base 82aabd7a67: RED.
// q1026-downgrade2 r4 (MAIN-RULING :35584; owners: this file's step-back setup and STOP-0 = q1026-downgrade2, release qualification =
// q1026-final; OPEN NO-OWNER none): since the :27231 refusal (installation-memory-downgrade.ts assertPreservableDatabase) a step back to 13
// with a words Forget refuses before any write, so STOP-0 holds that refusal and the untouched folder. The folder STOP-1..3b recover is the
// one a 1.0.26 build before that refusal left (967989039e6): its --to 13 dropped the Forget stores (dropForgetStores) and kept the cut only in the file.
import { selfKillExit } from "./testing/self-kill.ts";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { dropForgetStores, forgetRows, noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { noteProjectForget } from "./project-forget.ts";
import { LEGACY_PROJECT_TEXT_WITHHELD } from "./project-records.ts";
import { handleProjectRoute } from "./project-routes.ts";
import { channelToProjectRows } from "./project-settings.ts";
import { setReadOnly } from "./read-only-state.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CUT_FILE = () => join(DATA_DIR, "project-forget-cut.json");
const scratch = mkdtempSync(join(tmpdir(), "murage-forgetcut-stop-"));
// The stop: the process dies at the clock write, as power loss or a killed update would leave it.
const STOP_AT_CLOCK_WRITE = join(scratch, "stop-at-clock-write.mjs");
writeFileSync(STOP_AT_CLOCK_WRITE, `import { DatabaseSync } from "node:sqlite";
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...rest) { if (/^\\s*INSERT INTO project_forget_clock/.test(String(sql))) { process.getBuiltinModule("fs").writeSync(1, "clock write reached"); process.kill(process.pid, "SIGKILL"); } return prepare.call(this, sql, ...rest); };
`);
useOutsideStoreFixture();
afterAll(() => removeTempDirSync(scratch));

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
});

const EMPTY_CLOCK_FOLDER = join(scratch, "empty-clock");
let STOP3_VERSION = 0;
const GROUP = { id: "g", memberIds: ["lead"], threadId: "room", dm: false };
/** The brief version as the screen reads it: "withheld" for exactly the withheld refusal, else the status and body. */
function briefVersion(version: number): string {
  const result = handleProjectRoute(database(), { origin: "desktop", method: "GET", path: `/api/groups/g/project/brief/versions/${version}`, query: new URLSearchParams(), body: undefined, group: GROUP, now: Date.now() });
  if (result?.status === 409 && result.body.reason === LEGACY_PROJECT_TEXT_WITHHELD) return "withheld";
  return `${result?.status} ${JSON.stringify(result?.body)}`;
}

/** A project brief, then the owner's words Forget after it (its writers: noteForgottenPhrases, noteProjectForget). */
async function briefForget(): Promise<number> {
  const db = database();
  channelToProjectRows(db, { groupId: "g", bulletin: "Meet at the fixture pier.", leadBotId: "lead", now: Date.now() });
  const version = Number(db.prepare("SELECT max(version) AS v FROM project_briefs WHERE group_id='g'").get()!.v);
  expect(briefVersion(version), "setup: the brief version is readable before the Forget").toMatch(/^200 /);
  await new Promise(resolve => setTimeout(resolve, 5));
  noteForgottenPhrases(db, "lead", ["fixture pier"]);
  noteProjectForget(db);
  expect(briefVersion(version), "setup: after the Forget the version is withheld").toBe("withheld");
  // the app stopped, as the step back requires (desktop stopDataWriters): the WAL checkpointer's own connection leaves after closeDatabase returns,
  // and a checkpoint racing the preflight's private copy tears it (messages.db before, -wal after)
  closeDatabase(); await stopWalMaintenance();
  return version;
}

/** Then the step back to 13 as a 1.0.26 build before the :27231 refusal ran it (967989039e6): the Forget stores dropped (dropForgetStores,
 * which that build ran in its step back), the cut saved to the file, the clock dropped. Checked: that is what the folder holds. */
async function briefForgetStepBack(): Promise<number> {
  const version = await briefForget();
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { dropForgetStores(db); } finally { db.close(); }
  await downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true });
  expect(clockLeft(), "setup: the step back took the clock").toBe("no table");
  expect(JSON.parse(readFileSync(CUT_FILE(), "utf8")), "setup: the step back kept the cut in the file").toMatchObject({ version: 1, at: expect.any(Number) });
  return version;
}

/** Every file of the data folder by name and content hash. */
function folderBytes(dir: string, into: Record<string, string> = {}, prefix = ""): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) folderBytes(path, into, `${prefix}${entry.name}/`);
    else into[`${prefix}${entry.name}`] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return into;
}

/** The update, stopped for real between creating the clock table and writing the saved cut into it. */
function updateStoppedAtClockWrite(): void {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(STOP_AT_CLOCK_WRITE).href, "--input-type=module", "-e",
    `const { database } = await import(${JSON.stringify(new URL("./database.ts", import.meta.url).href)}); database();`],
  { cwd: TREE, encoding: "utf8", env: { ...process.env, MURAGE_DATA_DIR: DATA_DIR, NODE_ENV: "test" }, timeout: 240_000 });
  expect(run.stdout, run.stderr).toContain("clock write reached");
  expect({ code: run.status, signal: run.signal }, `setup: the update stopped at the clock write ${`${run.stdout}\n${run.stderr}`.slice(-2000)}`).toEqual(selfKillExit);
}

/** What the stop left on disk: the clock table, and whether it holds a time. */
function clockLeft(): string {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_forget_clock'").get()) return "no table";
    return db.prepare("SELECT 1 FROM project_forget_clock WHERE id=1").get() ? "table with its time" : "empty table";
  } finally { db.close(); }
}

/** The folder an interrupted update of an earlier 1.0.26 build leaves: the clock table with no time in it, the saved cut beside it. */
function emptyClockBesideSavedCut(): void {
  closeDatabase();
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { db.exec("DELETE FROM project_forget_clock"); } finally { db.close(); }
}

// Writable starts first: the read-only switch (read-only-state.ts) stays on for the rest of the process.
it("STOP-0 the step back to 13 with a words Forget refuses before any write: every byte stays, the words stay held, the brief stays withheld", async () => {
  const version = await briefForget();
  const before = folderBytes(DATA_DIR);
  let refused: unknown;
  try { await downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true }); } catch (error) { refused = (error as { code?: unknown }).code; }
  expect(refused, "STOP-0 the step back to 13 refuses (MAIN :27231)").toBe("DOWNGRADE_PRESERVATION_FAILED");
  expect(folderBytes(DATA_DIR), "STOP-0 the refusal leaves every file of the folder as it was").toEqual(before);
  expect(existsSync(CUT_FILE()), "STOP-0 no cut file: nothing was saved for a step back that did not run").toBe(false);
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect(db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forgotten_phrases")}`).get()!.n, "STOP-0 the words stay held").toBe(1); } finally { db.close(); }
  expect(briefVersion(version), "STOP-0 the brief from before the Forget after the refusal").toBe("withheld");
});

it("STOP-1 a stop between creating the clock and writing the saved cut, then a writable retry with an unreadable file: the brief stays withheld", async () => {
  const version = await briefForgetStepBack();
  updateStoppedAtClockWrite();
  const left = clockLeft();
  writeFileSync(CUT_FILE(), "{\"version\":1,\"at\":");
  expect(briefVersion(version), "STOP-1 the brief from before the Forget on the writable retry").toBe("withheld");
  expect(left, "STOP-1 the stopped update leaves the clock whole or not at all").not.toBe("empty table");
});

it("STOP-3a an empty clock left by an earlier build, writable retry with an unreadable file: the brief stays withheld", async () => {
  const version = STOP3_VERSION = await briefForgetStepBack();
  database(); emptyClockBesideSavedCut();
  cpSync(DATA_DIR, EMPTY_CLOCK_FOLDER, { recursive: true }); // STOP-3b starts read-only on this same folder
  writeFileSync(CUT_FILE(), "not json");
  expect(briefVersion(version), "STOP-3a the brief from before the Forget on the writable retry").toBe("withheld");
  // the retry keeps the cut it took: the unreadable file going away later (a cleanup, a restore) brings nothing back
  closeDatabase(); rmSync(CUT_FILE());
  expect(briefVersion(version), "STOP-3a the brief from before the Forget after the unreadable file is gone").toBe("withheld");
});

it("STOP-2 a stop between creating the clock and writing the saved cut, then a read-only start (low disk): the brief stays withheld", async () => {
  const version = await briefForgetStepBack();
  updateStoppedAtClockWrite();
  setReadOnly({ since: Date.now(), reason: "fixture low disk", freeBytes: 1, needBytes: 2 });
  expect(briefVersion(version), "STOP-2 the brief from before the Forget on the read-only start").toBe("withheld");
});

it("STOP-3b an empty clock left by an earlier build, read-only start with the saved cut: the brief stays withheld", () => {
  // the read-only switch is on since STOP-2; the folder is STOP-3a's, copied before its file was made unreadable
  closeDatabase(); removeTempDirSync(DATA_DIR); cpSync(EMPTY_CLOCK_FOLDER, DATA_DIR, { recursive: true }); resetDataRootsForTest();
  expect(clockLeft(), "setup: the clock table is there with no time in it").toBe("empty table");
  expect(briefVersion(STOP3_VERSION), "STOP-3b the brief from before the Forget on the read-only start").toBe("withheld");
});
