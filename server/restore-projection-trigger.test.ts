// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H56 (2) restore reader audit: opening a restored messages.db runs no trigger from the archive before it is validated. The Inbox
// projection is dropped from the untrusted copy with foreign keys on, so a projection table's drop cascades; a trigger the archive
// put on a projection table (whose text the inspection never compares) or on a table the inspection would refuse must not run.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { ZipFile } from "yazl";
import { afterEach, expect, it } from "vitest";
import { initializeMessageTables } from "./message-tables.ts";
import { inspectInstallationDatabase } from "./installation-database-snapshot.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const ORIGINAL = "kept as written";

/** A hash-valid archive whose messages.db holds one message and a projection pair linked by ON DELETE CASCADE, plus `extra` SQL. */
async function archiveWith(extra: string) {
  const parent = mkdtempSync(join(tmpdir(), "murage-restore-trigger-")); roots.push(parent);
  const source = join(parent, "source.db");
  // defensive off only so the crafted-file row below can rewrite stored schema text, as a hand-made archive can
  const db = new DatabaseSync(source, { defensive: false } as ConstructorParameters<typeof DatabaseSync>[1]);
  let counts;
  try {
    initializeMessageTables(db);
    const message = { id: "m1", at: 1, role: "user", kind: "text", text: ORIGINAL };
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("kept", "m1", 1, "user", "text", ORIGINAL, JSON.stringify(message));
    db.exec("INSERT INTO thread_state VALUES ('kept','m1')");
    counts = inspectInstallationDatabase(db);
    db.exec(`DROP TABLE IF EXISTS inbox_raw; DROP TABLE IF EXISTS inbox_keys;
      CREATE TABLE inbox_keys(source_key TEXT PRIMARY KEY);
      CREATE TABLE inbox_raw(source_key TEXT REFERENCES inbox_keys(source_key) ON DELETE CASCADE);
      INSERT INTO inbox_keys VALUES('k'); INSERT INTO inbox_raw VALUES('k');
      ${extra}`);
  } finally { db.close(); }
  const bytes = readFileSync(source);
  const files = [{ path: "bots.json", text: Buffer.from("[]") }, { path: "messages.db", text: bytes }];
  const manifest = {
    format: "murage.installation", version: 1, snapshotId: randomUUID(), createdAt: new Date().toISOString(), restorePolicy: "paused-review-required",
    files: files.map(file => ({ path: file.path, bytes: file.text.length, sha256: sha(file.text) })),
    omitted: [], missing: [], database: { status: "copied", ...counts, bytes: bytes.length, sha256: sha(bytes) },
  };
  const archive = join(parent, "crafted.murage-backup.zip");
  const zip = new ZipFile();
  const output = pipeline(zip.outputStream as Readable, createWriteStream(archive));
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), "manifest.json", { compress: false });
  for (const file of files) zip.addBuffer(file.text, `state/${file.path}`, { compress: false, mode: 0o100600 });
  zip.end();
  await output;
  return { parent, archive };
}

it("H56 (2): a trigger the archive put on a projection table never edits a restored message", async () => {
  const a = await archiveWith(`CREATE TRIGGER archive_edit AFTER DELETE ON inbox_raw BEGIN
    UPDATE messages SET text='edited by archive', json=json_set(json,'$.text','edited by archive'); END;`);
  const result = await prepareInstallationRestore(a.archive, a.parent);
  const db = new DatabaseSync(join(result.stateDirectory, "messages.db"), { readOnly: true });
  try {
    expect((db.prepare("SELECT text FROM messages WHERE id='m1'").get() as { text: string }).text).toBe(ORIGINAL);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name='archive_edit'").all()).toEqual([]);
    expect(db.prepare("SELECT thread_id,id FROM messages").all()).toEqual([{ thread_id: "kept", id: "m1" }]);
    expect(db.prepare("SELECT thread_id,active_leaf_id FROM thread_state").all()).toEqual([{ thread_id: "kept", active_leaf_id: "m1" }]);
  } finally { db.close(); }
});

it("H56 (2): a trigger on a table the inspection refuses is refused before any drop can fire it", async () => {
  const a = await archiveWith(`CREATE TABLE archive_extra(source_key TEXT REFERENCES inbox_keys(source_key) ON DELETE CASCADE);
    INSERT INTO archive_extra VALUES('k');
    CREATE TRIGGER archive_probe AFTER DELETE ON archive_extra BEGIN SELECT RAISE(ABORT,'archive trigger ran'); END;`);
  const failure = await prepareInstallationRestore(a.archive, a.parent).catch(error => error);
  expect(failure).toMatchObject({ code: "DATABASE_SCHEMA_UNSUPPORTED", object: { name: expect.stringMatching(/^archive_(extra|probe)$/) } });
});

it("H56 (2): an expression the archive put on a projection index is never evaluated by the projection drop", async () => {
  // the index is built on a harmless expression, then its stored text is swapped (a crafted file can hold any schema text): a cascaded
  // delete from setup_marks must evaluate abs(n) on the minimum integer to remove the index entry, which raises "integer overflow"
  const a = await archiveWith(`DROP TABLE IF EXISTS setup_marks;
    CREATE TABLE setup_marks(source_key TEXT REFERENCES inbox_keys(source_key) ON DELETE CASCADE, n INTEGER);
    INSERT INTO setup_marks VALUES('k', -9223372036854775808);
    CREATE INDEX archive_expr ON setup_marks(n+0);
    PRAGMA writable_schema=ON;
    UPDATE sqlite_schema SET sql='CREATE INDEX archive_expr ON setup_marks(abs(n))' WHERE name='archive_expr';
    PRAGMA writable_schema=OFF;`);
  const outcome = await prepareInstallationRestore(a.archive, a.parent).then(() => "prepared", error => String(error?.cause?.message ?? error?.message ?? error));
  expect(outcome).toBe("prepared");
});

// Astra (r5 pass 2): DROP TABLE on a virtual table runs its module (xDestroy) before anything is validated. A projection name the
// archive holds as a virtual table is refused by name instead. Row 1: a module this build has (fts5) whose drop would quietly run
// and then let the restore through. Row 2: a module it does not have, with comment-split stored text a keyword match would miss.
it.each([
  { row: "fts5 virtual table under a projection name", name: "inbox_items",
    sql: "DROP TABLE IF EXISTS inbox_items; CREATE VIRTUAL TABLE inbox_items USING fts5(x);" },
  // SQLite matches table names ignoring case: DROP TABLE inbox_items drops INBOX_ITEMS (Opus self-review r7).
  { row: "fts5 virtual table under a projection name in capitals", name: "INBOX_ITEMS",
    sql: "DROP TABLE IF EXISTS inbox_items; CREATE VIRTUAL TABLE INBOX_ITEMS USING fts5(x);" },
  { row: "unknown module under a projection name", name: "inbox_raw",
    sql: `DROP TABLE inbox_raw; CREATE VIRTUAL TABLE inbox_raw USING fts5(y);
      PRAGMA writable_schema=ON;
      UPDATE sqlite_schema SET sql='CREATE/**/VIRTUAL TABLE inbox_raw USING archive_module(y)' WHERE name='inbox_raw';
      PRAGMA writable_schema=OFF;` },
])("H56 (2): $row is refused before the projection drop runs its module", async ({ name, sql }) => {
  const a = await archiveWith(sql);
  const failure = await prepareInstallationRestore(a.archive, a.parent).then(() => "prepared", error => error);
  expect(failure).toMatchObject({ code: "DATABASE_SCHEMA_UNSUPPORTED", object: { name } });
});
