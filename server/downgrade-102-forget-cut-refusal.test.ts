// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-gg2 (R15G third 2, MAIN-RULING 2026-12-18T10:06:20Z on :35525; the cut = project-forget.ts, owner q1026-projreds, MAIN :32095;
// the step back = installation-memory-downgrade.ts, this lane; OPEN NO-OWNER none).
// 1.0.2's backup refuses any root name it does not classify, so a project Forget cut left in the data folder by "Prepare to reinstall"
// 1.0.2 (memory-downgrade --to 10) made every 1.0.2 backup fail, and moving the cut elsewhere would let a restored backup show text from
// before the Forget. The step back now refuses, before the first data write, while the cut logic sees a cut (owed, kept or unreadable),
// with the existing Forget refusal copy, and every byte of the folder stays as it was. Without a Forget the step back runs as before.
// Entry point: the recovery command's step back (downgradeInstallationMemorySchema).
// Since fix/1026-final's words Forget preservation rule (assertNoUnpreservedState: any forgotten_phrases or forget_owed row refuses every
// target with DOWNGRADE_PRESERVATION_FAILED, read on a private copy), a words Forget is refused by that rule first (FCR102-W). The cut
// rows below therefore use a project Forget without words rows (the cut alone), so they reach this lane's refusal.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { FORGET_OWED, hasForgetRows, noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { noteProjectForget, projectForgetCut, readProjectForgetCutFile } from "./project-forget.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

useOutsideStoreFixture();
beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });

// the existing approved Forget refusal (installation-memory-downgrade.ts FORGOTTEN_CORE_IDS_UNKEPT)
const REFUSAL = "Murage cannot go back to the older version: it would lose its list of memories you asked it to forget, and they could come back. Nothing was changed. Contact support.";
// every file and folder under the data folder with its bytes; the lease file the command holds is not owner data
function folderBytes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), key = relative(root, path);
      if (statSync(path).isDirectory()) { out[key + "/"] = "dir"; walk(path); }
      else out[key] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).filter(([key]) => !/lease/i.test(key)));
}

// a project Forget cut in the database and no words Forget rows
function seedProjectForgetCutOnly(): void {
  const db = database();
  noteProjectForget(db);
  expect(projectForgetCut(db), "setup: the database holds a cut").toBeGreaterThanOrEqual(0);
  expect(hasForgetRows(db, "forgotten_phrases") || hasForgetRows(db, FORGET_OWED), "setup: no words Forget rows").toBe(false);
  closeDatabase();
}

it("FCR102 a project Forget, then the step back to 1.0.2: refused with the Forget copy before any write, every byte stays", async () => {
  seedProjectForgetCutOnly();
  await stopWalMaintenance(); // closeDatabase lets the checkpointer close in the background; its close removes -wal/-shm, so wait before counting bytes
  const before = folderBytes(DATA_DIR);
  expect(Object.keys(before), "setup: the database is on disk").toContain("messages.db");

  await expect(downgradeInstallationMemorySchema(DATA_DIR, 10), "FCR102 the step back refuses").rejects.toMatchObject({ code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT", message: REFUSAL });
  expect(folderBytes(DATA_DIR), "FCR102 every byte of the folder after the refusal").toEqual(before);
  expect(existsSync(join(DATA_DIR, "project-forget-cut.json")), "FCR102 no cut file written").toBe(false);
});

it("FCR102-U an unreadable cut file left by an earlier step back: refused, the file and every other byte stay", async () => {
  database();
  closeDatabase();
  await stopWalMaintenance();
  writeFileSync(join(DATA_DIR, "project-forget-cut.json"), "{not json");
  const before = folderBytes(DATA_DIR);

  await expect(downgradeInstallationMemorySchema(DATA_DIR, 10), "FCR102-U the step back refuses").rejects.toMatchObject({ code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT", message: REFUSAL });
  expect(folderBytes(DATA_DIR), "FCR102-U every byte of the folder after the refusal").toEqual(before);
});

// No database (routines.json alone): only the cut file can tell, so an unreadable or kept cut file alone refuses
for (const [name, body] of [["FCR102-U2 unreadable", "{not json"], ["FCR102-K kept", `${JSON.stringify({ version: 1, at: 5 })}\n`]] as const) {
  it(`${name} cut file and no database: refused, every byte stays`, async () => {
    writeFileSync(join(DATA_DIR, "routines.json"), JSON.stringify({ routines: [] }));
    writeFileSync(join(DATA_DIR, "project-forget-cut.json"), body);
    const before = folderBytes(DATA_DIR);
    expect(Object.keys(before), "setup: no database").not.toContain("messages.db");

    await expect(downgradeInstallationMemorySchema(DATA_DIR, 10), `${name} the step back refuses`).rejects.toMatchObject({ code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT", message: REFUSAL });
    expect(folderBytes(DATA_DIR), `${name} every byte of the folder after the refusal`).toEqual(before);
  });
}

it("FCR102-C control: no Forget, the step back to 1.0.2 runs and writes no cut", async () => {
  database();
  closeDatabase();
  expect(await downgradeInstallationMemorySchema(DATA_DIR, 10), "FCR102-C the step back ran").toMatchObject({ status: "downgraded", to: 10 });
  expect(existsSync(join(DATA_DIR, "project-forget-cut.json")), "FCR102-C no cut file").toBe(false);
});

// The 1.0.2 line is every target the 1.0.2 backup restores into (to <= 10), not 10 alone: 7, 8 and 9 are older 1.0.2 memory formats and refuse the same way.
for (const to of [7, 8, 9] as const) {
  it(`FCR102-B${to} a project Forget, then the step back to ${to}: refused with the Forget copy, every byte stays`, async () => {
    seedProjectForgetCutOnly();
    await stopWalMaintenance();
    const before = folderBytes(DATA_DIR);

    await expect(downgradeInstallationMemorySchema(DATA_DIR, to), `FCR102-B${to} the step back refuses`).rejects.toMatchObject({ code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT", message: REFUSAL });
    expect(folderBytes(DATA_DIR), `FCR102-B${to} every byte of the folder after the refusal`).toEqual(before);
  });
}

// Above the line (11, a build whose backup carries the cut) the 1.0.2 refusal does not apply: the step back keeps the cut (MAIN :32095)
it("FCR102-B11 a project Forget, then the step back to 11: not refused by the 1.0.2 rule, the cut is kept", async () => {
  seedProjectForgetCutOnly();
  await stopWalMaintenance();
  const ran = await downgradeInstallationMemorySchema(DATA_DIR, 11).then(result => ({ result }), (error: { code?: string }) => ({ code: error.code }));
  expect(ran, "FCR102-B11 the step back to 11 is not the 1.0.2 refusal").not.toMatchObject({ code: "MEMORY_PROJECT_FORGET_CUT_UNKEPT" });
  expect(ran, "FCR102-B11 the step back to 11 ran").toMatchObject({ result: { status: "downgraded", to: 11 } });
  expect(typeof readProjectForgetCutFile(DATA_DIR), "FCR102-B11 the cut is kept beside the folder").toBe("number");
});

// A words Forget with its cut: the release's words Forget preservation refusal answers first, on its private copy; still nothing is written.
it("FCR102-W a words Forget, then the step back to 1.0.2: refused before any write, every byte stays, no cut file", async () => {
  const db = database();
  noteForgottenPhrases(db, "finch", ["harbour code"]);
  noteProjectForget(db);
  closeDatabase();
  await stopWalMaintenance();
  const before = folderBytes(DATA_DIR);

  await expect(downgradeInstallationMemorySchema(DATA_DIR, 10), "FCR102-W the step back refuses").rejects.toMatchObject({ code: "DOWNGRADE_PRESERVATION_FAILED" });
  expect(folderBytes(DATA_DIR), "FCR102-W every byte of the folder after the refusal").toEqual(before);
  expect(existsSync(join(DATA_DIR, "project-forget-cut.json")), "FCR102-W no cut file written").toBe(false);
});
