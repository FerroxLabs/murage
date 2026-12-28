// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// PHONESHARED-1028 section 1: the computer's own mark outlives the bot it came from, is written before the save that first marks a bot,
// and cannot be read as "no" when it cannot be read at all.
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { activateInstallation, reviewInstallation } from "../installation-activation.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { restoreInstallation, rollbackInstallationRestore } from "../installation-restore.ts";
import { carryRestoredMemoryDeletions, mergeOriginalMemoryDeletions } from "../memory/restore.ts";
import { Store } from "../store.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { teamIdFor } from "../team-identities.ts";
import { reconcileTeamIdentities } from "../team-lifecycle.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { markedComputer, recordBotShared } from "./shared-mark.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
const fresh = () => new Store(() => ({ instanceId: "fixture", model: "fixture" }));
const marked = (store: Store) => markedComputer(database, () => store.bots);
const tables = () => (database().prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);

it("a bot that was never shared leaves the computer unmarked; sharing one marks it for good, also after unsharing and deleting it", () => {
  const store = fresh(); const iris = store.createBot(); store.createBot();
  expect(marked(store)).toBe(false);
  store.patchBot(iris.id, { sharedWith: { mode: "all", teams: [] } });
  expect(marked(store)).toBe(true);
  store.patchBot(iris.id, { sharedWith: { mode: "none", teams: [] } });
  expect(store.bot(iris.id)?.partitionedAt).toBeTypeOf("number");
  store.deleteBot(iris.id);
  expect(store.bots.some((bot) => bot.partitionedAt !== undefined)).toBe(false);
  expect(marked(store)).toBe(true);
  closeDatabase();
  expect(marked(fresh())).toBe(true);
});
it("the mark adds no table, so 1.0.26 opens and backs up this file as its own", () => {
  fresh(); const before = tables();
  expect(before).toContain("transcript_index_state");
  recordBotShared(database());
  expect(tables()).toEqual(before);
});
it("the mark is on disk before the save, and a mark that cannot be written stops the sharing", () => {
  const store = fresh(); const iris = store.createBot();
  database().exec("CREATE TEMP TRIGGER no_mark BEFORE INSERT ON main.transcript_index_state WHEN NEW.name='bot-shared-ever' BEGIN SELECT RAISE(ABORT, 'no room'); END");
  expect(() => store.patchBot(iris.id, { sharedWith: { mode: "all", teams: [] } })).toThrow("no room");
  expect(store.bot(iris.id)?.partitionedAt).toBeUndefined();
  expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).not.toContain("partitionedAt");
});
it("a fact that cannot be read counts as marked; a database without the table has none", () => {
  const db = new DatabaseSync(":memory:");
  expect(markedComputer(() => db, () => [])).toBe(false);
  expect(markedComputer(() => db, () => [{ partitionedAt: 1 }])).toBe(true);
  recordBotShared(db); recordBotShared(db);
  expect(markedComputer(() => db, () => [])).toBe(true);
  expect(markedComputer(() => { throw new Error("unreadable"); }, () => [])).toBe(true);
  db.close();
  expect(markedComputer(() => db, () => [])).toBe(true);
});

// The start's own write of the mark can fail (index.ts, at every start) and the reconcile of a team change marks a bot in memory first:
// whichever way a bot came to be shared, it cannot leave the roster before the computer is marked.
const forgetMark = () => { database().prepare("DELETE FROM transcript_index_state WHERE name='bot-shared-ever'").run(); };
it("the last shared bot is deleted while the computer's own mark is still missing: the deletion writes it first", () => {
  const store = fresh(); const iris = store.createBot(); store.createBot();
  store.patchBot(iris.id, { sharedWith: { mode: "all", teams: [] } });
  forgetMark();
  expect(store.deleteBot(iris.id)).toBe(true);
  expect(marked(store)).toBe(true);
});
it("a mark that cannot be written keeps the shared bot, and deleting it works once it can", () => {
  const store = fresh(); const iris = store.createBot(); const other = store.createBot();
  store.patchBot(iris.id, { sharedWith: { mode: "all", teams: [] } });
  forgetMark();
  database().exec("CREATE TEMP TRIGGER no_mark BEFORE INSERT ON main.transcript_index_state WHEN NEW.name='bot-shared-ever' BEGIN SELECT RAISE(ABORT, 'no room'); END");
  expect(() => store.deleteBot(iris.id)).toThrow(/^Murage couldn't save this\. Free up some disk space and try again\.$/);
  expect(store.bot(iris.id)?.partitionedAt).toBeTypeOf("number");
  expect(marked(store)).toBe(true);
  // a bot that was never shared is not held up by it
  expect(store.deleteBot(other.id)).toBe(true);
  database().exec("DROP TRIGGER no_mark");
  expect(store.deleteBot(iris.id)).toBe(true);
  expect(marked(store)).toBe(true);
});
it("a bot the team reconcile marks from its kept work, then deleted: the computer stays marked", () => {
  const store = fresh(); const iris = store.createBot(); store.createBot();
  store.patchBot(iris.id, { sharedWith: { mode: "all", teams: [] } });
  store.createSharedWorkTask(iris.id, teamIdFor("Garden"));
  // as an older version, or a restore, left it: the work is there, the bot's mark and the computer's are not
  delete store.bot(iris.id)!.partitionedAt;
  forgetMark();
  expect(marked(store)).toBe(false);
  reconcileTeamIdentities(store);
  expect(store.bot(iris.id)?.partitionedAt).toBeTypeOf("number");
  store.deleteBot(iris.id);
  expect(store.bots.some((bot) => bot.partitionedAt !== undefined)).toBe(false);
  expect(marked(store)).toBe(true);
});

// A restore and its Undo each put another folder in the computer's place. The mark goes with the computer, both ways.
/** The folder's own mark, read from its file as the next start finds it. */
const markIn = (dir: string) => {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT 1 FROM transcript_index_state WHERE name='bot-shared-ever'").get() !== undefined; } finally { db.close(); }
};
const approve = () => activateInstallation(DATA_DIR, reviewInstallation(DATA_DIR).reviewHash);
// Restore and Undo move a stopped installation. Windows refuses the move while the checkpointer still holds the file.
async function stopInstallation() {
  closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);
}
/** A bot is shared, unshared and deleted: only the computer's own mark is left. */
const shareAndDelete = async () => {
  const store = fresh(); const iris = store.createBot();
  store.patchBot(iris.id, { sharedWith: { mode: "all", teams: [] } });
  store.patchBot(iris.id, { sharedWith: { mode: "none", teams: [] } });
  expect(store.deleteBot(iris.id)).toBe(true);
  await stopInstallation();
};
/** A backup of a computer where no bot was ever shared, in its own folder. */
async function unsharedBackup(run: (backup: { archive: string; sha: string; root: string }) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "shared-mark-restore-"));
  try {
    fresh().createBot(); await stopInstallation();
    const archive = join(root, "before-sharing.zip");
    const sha = (await writeInstallationArchive(DATA_DIR, archive)).sha256;
    await run({ archive, sha, root });
  } finally { await stopInstallation(); removeTempDirSync(root); }
}

it("a backup from before any sharing is restored, restored again and undone: the computer stays marked", () => unsharedBackup(async ({ archive, sha }) => {
  await shareAndDelete();
  await restoreInstallation(DATA_DIR, archive, sha);
  expect(markIn(DATA_DIR)).toBe(true);
  approve();
  expect(marked(fresh())).toBe(true); await stopInstallation();
  await restoreInstallation(DATA_DIR, archive, sha);
  expect(markIn(DATA_DIR)).toBe(true);
  expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
  expect(markIn(DATA_DIR)).toBe(true);
}));
it("the backup restored into a separate folder carries the mark of the computer it is on", () => unsharedBackup(async ({ archive, sha, root }) => {
  await shareAndDelete();
  const separate = join(root, "separate");
  await restoreInstallation(separate, archive, sha, { requireNew: true });
  expect(markIn(separate)).toBe(false);
  mergeOriginalMemoryDeletions(DATA_DIR, separate);
  expect(markIn(separate)).toBe(true);
}));
it("a computer whose own mark was never saved, with a shared bot still on it: the restored copy is marked", () => unsharedBackup(async ({ archive, sha }) => {
  const store = fresh(); store.patchBot(store.createBot().id, { sharedWith: { mode: "all", teams: [] } });
  forgetMark(); await stopInstallation();
  await restoreInstallation(DATA_DIR, archive, sha);
  expect(markIn(DATA_DIR)).toBe(true);
}));
it("a bot shared for the first time in the restored copy: the Undo brings back a marked computer", () => unsharedBackup(async ({ archive, sha }) => {
  await restoreInstallation(DATA_DIR, archive, sha);
  expect(markIn(DATA_DIR)).toBe(false);
  approve(); await shareAndDelete();
  expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
  expect(markIn(DATA_DIR)).toBe(true);
}));
it("the Undo of a separate restore claims the first folder before it writes the mark there, and leaves a marked one alone", () => unsharedBackup(async ({ archive, sha, root }) => {
  const first = join(root, "first");
  await restoreInstallation(first, archive, sha, { requireNew: true });
  // the mark is the only thing the copy has and the first folder lacks
  const store = fresh(); store.patchBot(store.createBot().id, { sharedWith: { mode: "all", teams: [] } }); await stopInstallation();
  let claims = 0;
  const undo = () => carryRestoredMemoryDeletions(DATA_DIR, first, { activated: true, claimOriginal: () => { expect(markIn(first)).toBe(false); claims++; } });
  undo();
  expect([claims, markIn(first)]).toEqual([1, true]);
  undo();
  expect(claims).toBe(1);
}));
it.each(["prepared", "original-renamed", "original-moved", "candidate-renamed", "candidate-installed"])("a restore that stops at %s and is undone: the computer is still marked", (stop) => unsharedBackup(async ({ archive, sha }) => {
  await shareAndDelete();
  let reached = false;
  await expect(restoreInstallation(DATA_DIR, archive, sha, { checkpoint: (phase) => {
    if (phase === stop) { reached = true; throw new Error("stopped"); }
  } })).rejects.toThrow();
  expect(reached).toBe(true);
  const undone = rollbackInstallationRestore(DATA_DIR);
  expect(markIn(DATA_DIR)).toBe(true);
  expect(markIn(undone.retainedCandidate!)).toBe(true);
}));
it("a computer where no bot was ever shared stays unmarked through a restore and its Undo", () => unsharedBackup(async ({ archive, sha }) => {
  await restoreInstallation(DATA_DIR, archive, sha);
  expect(markIn(DATA_DIR)).toBe(false);
  rollbackInstallationRestore(DATA_DIR);
  expect(markIn(DATA_DIR)).toBe(false);
}));
it("a mark the first folder cannot take stops the Undo with nothing moved, and the Undo works once it can", () => unsharedBackup(async ({ archive, sha }) => {
  database().exec("CREATE TRIGGER no_mark BEFORE INSERT ON transcript_index_state WHEN NEW.name='bot-shared-ever' BEGIN SELECT RAISE(ABORT, 'no room'); END"); await stopInstallation();
  const { previousDataDir } = await restoreInstallation(DATA_DIR, archive, sha);
  approve(); await shareAndDelete();
  const roster = readFileSync(join(DATA_DIR, "bots.json"), "utf8");
  expect(() => rollbackInstallationRestore(DATA_DIR)).toThrow(expect.objectContaining({ code: "RESTORE_ROLLBACK_FAILED" }));
  expect(readFileSync(join(DATA_DIR, "bots.json"), "utf8")).toBe(roster);
  const first = new DatabaseSync(join(previousDataDir!, "messages.db")); first.exec("DROP TRIGGER no_mark"); first.close();
  expect(rollbackInstallationRestore(DATA_DIR).status).toBe("rolled-back");
  expect(markIn(DATA_DIR)).toBe(true);
}));
