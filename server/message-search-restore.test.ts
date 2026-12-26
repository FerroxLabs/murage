// SPDX-License-Identifier: AGPL-3.0-or-later
// Restore contract for the message search index (messages_fts + its four
// shadow tables). The offline archive inspector accepts only objects it knows
// by name AND definition, so a backup/restore that has not learned the index
// refuses every installation that has one. These tests pin: a snapshot of a
// live, indexed installation is accepted and carries the index; the restored
// copy answers search identically; an archive from before the index restores
// and gets one; and a tampered index definition is still refused.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ZipFile } from "yazl";

import { DATA_DIR } from "./config.ts";
import { database } from "./database.ts";
import { inspectInstallationDatabase, snapshotInstallationDatabase } from "./installation-database-snapshot.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { closeMessageDb, deleteThread, insertMessage, searchMessages, updateMessage } from "./message-db.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { waitSearchFixture } from "./testing/message-search-fixture.ts";
import { MESSAGE_SEARCH_DDL } from "./message-tables.ts";
import { backfillMessageSearchIndex as fillLegacy } from "./testing/message-search-index-before-split.ts";
import type { Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let clock = 0;
const msg = (id: string, text: string): Message => ({ id, role: "user", kind: "text", text, at: ++clock });
const roots: string[] = [];
const queries = ["railway", "RAILWAY up", "日本語", "日本", "café", "needle", "alembic", "removed", "edited", "zzz-nothing", "50%"];
const answers = () => queries.map((query) => searchMessages(query).map((hit) => `${hit.threadId}/${hit.messageId}`));
async function legacyIndex() {
  database().exec(MESSAGE_SEARCH_DDL);
  fillLegacy(database());
}

/** A used installation: every write path has run (insert, replace, edit, delete). */
function populate() {
  insertMessage("a", msg("m1", "Deploy to Railway, then railway up again"));
  insertMessage("a", msg("m2", "日本語のテキスト、café ☕ needle"));
  insertMessage("a", { id: "c1", role: "bot", kind: "activity", at: ++clock, tool: { name: "Bash: alembic upgrade head", ok: true } } as Message);
  insertMessage("b", msg("m3", "50% of this will be removed"));
  insertMessage("b", msg("m4", "to be edited"));
  updateMessage("b", msg("m4", "has been edited needle"));
  insertMessage("a", msg("m1", "Deploy to Railway, then railway up again")); // replace: new rowid
  deleteThread("b");
  insertMessage("b", msg("m5", "50% survivor, edited"));
}
function stage(): string { const root = mkdtempSync(join(tmpdir(), "murage-search-restore-")); roots.push(root); return root; }
/** What the restore flow does with the snapshot: it becomes the new installation's messages.db. */
function restoreInto(snapshot: string) {
  closeMessageDb();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  copyFileSync(snapshot, join(DATA_DIR, "messages.db"));
}
/** A plain backup file that holds exactly this conversation database. */
async function archiveOf(file: string, root: string): Promise<string> {
  const bytes = readFileSync(file), sha256 = createHash("sha256").update(bytes).digest("hex"), archive = join(root, `${randomUUID()}.zip`);
  const db = new DatabaseSync(file, { readOnly: true });
  const count = (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);
  let counts; try { counts = { messages: count("messages"), threads: count("thread_state") }; } finally { db.close(); }
  const zip = new ZipFile(), written = pipeline(zip.outputStream as Readable, createWriteStream(archive));
  zip.addBuffer(Buffer.from(JSON.stringify({ format: "murage.installation", version: 1, snapshotId: randomUUID(), createdAt: new Date().toISOString(), restorePolicy: "paused-review-required",
    files: [{ path: "messages.db", bytes: bytes.length, sha256 }], omitted: [], missing: [], database: { status: "copied", ...counts, bytes: bytes.length, sha256 } })), "manifest.json", { compress: false });
  zip.addBuffer(bytes, "state/messages.db", { compress: false, mode: 0o100600 });
  zip.end(); await written;
  return archive;
}

beforeEach(() => { closeMessageDb(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { closeMessageDb(); for (const root of roots.splice(0)) removeTempDirSync(root); });

it("snapshots an indexed installation, omits the derived index, and rebuilds identical restored search", async () => {
  populate();
  await waitSearchFixture();
  const before = answers();
  expect(before.flat().length).toBeGreaterThan(0);
  closeMessageDb(); await stopWalMaintenance(); /* closeDatabase stops the checkpointer without waiting (wal3); a second connection must wait for it */ // the offline snapshot takes the installation lease; the app is not running
  const target = join(stage(), "snapshot.db");
  expect(await snapshotInstallationDatabase(DATA_DIR, target)).toMatchObject({ status: "copied" });

  // Reviewed lifecycle 2de8a7c65c: a snapshot excludes the derived search file.
  const file = new DatabaseSync(target, { readOnly: true });
  try {
    expect(file.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'messages_fts*'").all()).toEqual([]);
    expect(existsSync(join(dirname(target), "search.db"))).toBe(false);
    expect(file.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(inspectInstallationDatabase(file).messages).toBeGreaterThan(0);
  } finally { file.close(); }

  restoreInto(target);
  await waitSearchFixture();
  expect(answers()).toEqual(before);
  // 1.0.25: nothing is rebuilt; search reads the restored rows (search-removal.ts)
  expect(existsSync(join(DATA_DIR, "search.db"))).toBe(false);
});

it("restores a snapshot taken while the index was ahead of the checkpoint (WAL-resident writes)", async () => {
  populate();
  await waitSearchFixture();
  const before = answers();
  database().exec("PRAGMA wal_autocheckpoint=0"); // keep this run's writes in the -wal file
  insertMessage("a", msg("m9", "written after the last checkpoint needle"));
  const expected = searchMessages("after the last checkpoint").length;
  expect(expected).toBe(1); closeMessageDb(); await stopWalMaintenance(); /* closeDatabase stops the checkpointer without waiting (wal3); a second connection must wait for it */
  const target = join(stage(), "snapshot.db");
  await snapshotInstallationDatabase(DATA_DIR, target);
  restoreInto(target);
  await waitSearchFixture();
  expect(searchMessages("after the last checkpoint")).toHaveLength(1);
  expect(answers().slice(0, 3)).toEqual(before.slice(0, 3));
});

it("an archive from before the index restores, and the first open builds the index", async () => {
  populate();
  await waitSearchFixture();
  const before = answers();
  // Make the snapshot source look like a database an older release wrote.
  await legacyIndex();
  database().exec("DROP TABLE messages_fts");
  expect(database().prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'messages_fts%'").all()).toEqual([]); closeMessageDb(); await stopWalMaintenance(); /* closeDatabase stops the checkpointer without waiting (wal3); a second connection must wait for it */
  const target = join(stage(), "snapshot.db");
  expect(await snapshotInstallationDatabase(DATA_DIR, target)).toMatchObject({ status: "copied" });
  restoreInto(target);
  await waitSearchFixture();
  expect(answers()).toEqual(before);
  expect(existsSync(join(DATA_DIR, "search.db"))).toBe(false);
});

it("a restored index that is behind its messages is topped up, never trusted blind", async () => {
  populate();
  await waitSearchFixture();
  const before = answers();
  await legacyIndex();
  database().exec("DELETE FROM messages_fts WHERE rowid > 2"); // a partially built index closeMessageDb(); await stopWalMaintenance(); /* closeDatabase stops the checkpointer without waiting (wal3); a second connection must wait for it */
  const target = join(stage(), "snapshot.db");
  await snapshotInstallationDatabase(DATA_DIR, target);
  restoreInto(target);
  await waitSearchFixture();
  expect(answers()).toEqual(before);
});

it.each([
  ["full position detail", "DROP TABLE messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(t, tokenize='trigram', content='', contentless_delete=1)"],
  ["a different tokenizer", "DROP TABLE messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(t, tokenize='porter', content='', contentless_delete=1, detail=none)"],
  ["an extra column", "DROP TABLE messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(t, u, tokenize='trigram', content='', contentless_delete=1, detail=none)"],
  ["stored content", "DROP TABLE messages_fts; CREATE VIRTUAL TABLE messages_fts USING fts5(t, tokenize='trigram')"],
])("still refuses an archive whose search index has %s", async (_name, sql) => {
  populate();
  await waitSearchFixture();
  await legacyIndex();
  database().exec(sql); closeMessageDb(); await stopWalMaintenance(); /* closeDatabase stops the checkpointer without waiting (wal3); a second connection must wait for it */
  const target = join(stage(), "snapshot.db");
  await expect(snapshotInstallationDatabase(DATA_DIR, target)).rejects.toMatchObject({ code: "DATABASE_SCHEMA_UNSUPPORTED" });
  expect(existsSync(target)).toBe(false);
});

// GitHub #50: beside a sound index these are objects Murage did not make: they leave the private copy, named, and the search still answers.
it.each([
  ["an extra shadow-looking table", "CREATE TABLE messages_fts_extra(x)", "table messages_fts_extra"],
  ["a trigger on the index", "CREATE TRIGGER hostile AFTER INSERT ON messages BEGIN DELETE FROM thread_state; END", "trigger hostile"],
])("leaves %s out of the backup's copy", async (_name, sql, left) => {
  populate();
  await waitSearchFixture();
  const before = answers();
  expect(before.flat().length).toBeGreaterThan(0);
  await legacyIndex();
  database().exec(sql); closeMessageDb(); await stopWalMaintenance();
  // an archive that holds the original shape is still refused by the restore, with the object's name
  const root = stage(), [type, name] = left.split(" ");
  await expect(prepareInstallationRestore(await archiveOf(join(DATA_DIR, "messages.db"), root), root)).rejects.toMatchObject({ code: "DATABASE_SCHEMA_UNSUPPORTED", object: { type, name } });
  const target = join(root, "snapshot.db");
  expect(await snapshotInstallationDatabase(DATA_DIR, target)).toMatchObject({ status: "copied", foreign: [left] });
  // the copy goes through the real restore, and the search answers as before
  const prepared = await prepareInstallationRestore(await archiveOf(target, root), root);
  restoreInto(join(prepared.stateDirectory, "messages.db"));
  await waitSearchFixture();
  expect(answers()).toEqual(before);
  expect(database().prepare("SELECT name FROM sqlite_schema WHERE name=?").all(name)).toEqual([]);
});
