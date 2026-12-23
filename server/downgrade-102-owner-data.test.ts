// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { acquireDataDirLease } from "../electron/data-dir-lease.mjs";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { initializeForgetTables } from "./memory/forgotten-phrases.ts";
import { MemoryIndex } from "./memcore/index.ts";
import { markLegacyPurgeOwed } from "./memcore/legacy-v14.ts";
import { saveNote } from "./memcore/note-store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { settleTestHandles } from "./test-handle-registry.ts";

const cli = fileURLToPath(new URL("../scripts/installation-recovery.ts", import.meta.url));

function downgrade(to = 10) {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "memory-downgrade", "--data-dir", DATA_DIR, "--to", String(to)], {
    encoding: "utf8", timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, result: JSON.parse(result.status === 0 ? result.stdout : result.stderr) as unknown };
}

function digest(path: string) {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}

function seedDatabaseArtifact(family: string, suffix: string): void {
  // Stage a real file from SQLite. Stage each sidecar by itself to prove that a
  // stopped or interrupted move cannot hide it behind a missing main file.
  const scratch = mkdtempSync(join(tmpdir(), "downgrade-owner-data-"));
  const file = join(scratch, family);
  const core = family === "memcore.db" ? new MemoryIndex(file) : undefined;
  const db = core?.database ?? new DatabaseSync(file);
  const add = () => {
    if (core) {
      saveNote(db, { bot: "scribe", place: "direct:scribe", text: "The owner keeps this note." });
      markLegacyPurgeOwed(db);
    } else {
      db.exec("CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)");
      db.exec("INSERT INTO set_aside VALUES(NULL,'BROKEN_ROW','memory_records',1,'{\"text\":\"Keep this set-aside row.\"}')");
    }
  };
  try {
    add();
    if (suffix === "-journal") {
      db.exec("PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE");
      db.exec(core ? "UPDATE notes SET text='Uncommitted note'" : "UPDATE set_aside SET body='Uncommitted row'");
    } else if (suffix) {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
      add();
    } else {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    writeFileSync(join(DATA_DIR, family + suffix), readFileSync(file + suffix));
  } finally {
    db.close();
    removeTempDirSync(scratch);
  }
}

beforeEach(async () => {
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  database();
  closeDatabase();
  await settleTestHandles(DATA_DIR);
});
afterEach(() => removeTempDirSync(DATA_DIR));

it.each(["memory-rescue.json", "memory-rescue.json.next"])("target 10 removes the derived note %s", name => {
  const path = join(DATA_DIR, name);
  writeFileSync(path, JSON.stringify({ state: "copying", kept: ["messages.db"] }));
  expect(downgrade()).toMatchObject({ status: 0, result: { ok: true, to: 10 } });
  expect(existsSync(path), name).toBe(false);
});

it.each(["memory-rescue.json", "memory-rescue.json.next"])("target 10 preserves a directory occupying %s", name => {
  const directory = join(DATA_DIR, name);
  mkdirSync(directory);
  const ownerFile = join(directory, "notes.txt");
  writeFileSync(ownerFile, "Keep these words.");
  const before = digest(ownerFile);
  expect({ command: downgrade(), bytes: digest(ownerFile) }, name).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: "DOWNGRADE_PRESERVATION_FAILED" }) },
    bytes: before,
  });
});

const protectedDatabases = ["memcore.db", "memory-set-aside.db"].flatMap(family =>
  ["", "-journal", "-shm", "-wal"].map(suffix => ({ name: family + suffix, family, suffix })));

it.each([...protectedDatabases, { name: "library-proposals", family: "", suffix: "" }])(
  "target 10 keeps owner data with $name present", ({ name, family, suffix }) => {
    let ownerFile = join(DATA_DIR, name);
    if (family) seedDatabaseArtifact(family, suffix);
    else {
      mkdirSync(ownerFile);
      ownerFile = join(ownerFile, "draft.request.json");
      writeFileSync(ownerFile, JSON.stringify({ requestId: "draft", title: "Keep the proposed library entry." }));
    }
    const files = [join(DATA_DIR, "messages.db"), ownerFile];
    const before = files.map(digest);
    expect(before).not.toContain(null);

    // A core file refuses with nothing changed, whether or not another process holds the lease (the command checks it first).
    if (name === "memcore.db") {
      const lease = acquireDataDirLease(DATA_DIR);
      let live;
      try { live = downgrade(); } finally { lease.release(); }
      const refused = { status: 1, result: expect.objectContaining({ error: "MEMORY_STEP_BACK_TO_1024_FIRST" }) };
      expect({ live, stopped: downgrade(), bytes: files.map(digest) }, name).toEqual({ live: refused, stopped: refused, bytes: before });
      return;
    }
    // Any other owner file is the owner's only copy: the step back copies it whole beside the folder before it removes it.
    const stopped = downgrade() as { status: number | null; result: { applicationDataPreservedAt?: string } };
    expect(stopped, name).toMatchObject({ status: 0, result: { ok: true, to: 10 } });
    expect(digest(join(stopped.result.applicationDataPreservedAt!, relative(DATA_DIR, ownerFile))), name).toBe(before[1]);
  });

it("target 10 drops the newer owner-limit objects and derived sequence table", () => {
  const file = join(DATA_DIR, "messages.db");
  const names = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(`SELECT name FROM sqlite_schema
        WHERE name LIKE 'owner_limit_%' OR name IN ('messages_engine_limit_notice', 'limit_failover_rows', 'sqlite_sequence')
        ORDER BY name`).all().map(row => row.name);
    } finally { db.close(); }
  };
  expect(names()).toEqual(expect.arrayContaining(["messages_engine_limit_notice", "limit_failover_rows", "sqlite_sequence"]));
  expect(downgrade()).toMatchObject({ status: 0, result: { ok: true, to: 10 } });
  expect(names()).toEqual([]);
});

it.each([
  ["owner_limit_epochs", "'thread',1"],
  ["owner_limit_applications", "'send','thread',1,'pending','{}'"],
  ["owner_limit_card_epochs", "'card','thread',1"],
  ["limit_failover_rows", "'row','send','{\"state\":\"applied\"}'"],
])("target 10 refuses to discard existing %s state, or drops it once settled", (table, values) => {
  const file = join(DATA_DIR, "messages.db");
  const db = new DatabaseSync(file);
  try { db.exec(`INSERT INTO ${table} VALUES(${values})`); } finally { db.close(); }
  const before = digest(file);
  const open = table === "owner_limit_applications" || table === "limit_failover_rows";
  if (!open) { expect(downgrade(), table).toMatchObject({ status: 0, result: { ok: true, to: 10 } }); return; }
  expect({ command: downgrade(), bytes: digest(file) }, table).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: "DOWNGRADE_WORK_PENDING" }) },
    bytes: before,
  });
});

it("target 10 refuses to discard an open words Forget", () => {
  const file = join(DATA_DIR, "messages.db");
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS forget_owed(bot_id TEXT NOT NULL,digest TEXT NOT NULL,units INTEGER NOT NULL,PRIMARY KEY(bot_id,digest))");
    db.prepare("INSERT INTO forget_owed VALUES(?,?,?)").run("scribe", createHash("sha256").update("violet").digest("hex"), 6);
  } finally { db.close(); }
  const before = digest(file);
  expect({ command: downgrade(), bytes: digest(file) }).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: "DOWNGRADE_PRESERVATION_FAILED" }) },
    bytes: before,
  });
});

function crashSqlite(sql: string, mode: "WAL" | "DELETE" = "WAL") {
  const file = join(DATA_DIR, "messages.db");
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec(process.argv[3] === "WAL" ? "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0" : "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=4; PRAGMA cache_spill=1");
    db.exec(process.argv[2]);
    process.kill(process.pid, "SIGKILL");
  `, file, sql, mode], { encoding: "utf8", timeout: 15_000 });
  if (child.error) throw child.error;
  const killed = child.signal === "SIGKILL" || (process.platform === "win32" && child.status === 1 && !child.stderr.trim());
  expect(killed, child.stderr).toBe(true);
  expect(readFileSync(file + (mode === "WAL" ? "-wal" : "-journal")).length).toBeGreaterThan(32);
  return file;
}

it.each([
  { name: "owner application with SHM", keepShm: true, code: "DOWNGRADE_WORK_PENDING", sql: "INSERT INTO owner_limit_applications VALUES('send','thread',1,'pending','{}')" },
  { name: "words Forget without SHM", keepShm: false, code: "DOWNGRADE_PRESERVATION_FAILED", sql: "INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES('forget_owed_1026:'||json_array('scribe','violet-digest'),6,0,0)" },
])("target 10 preserves the crash-left WAL for $name", ({ name, keepShm, code, sql }) => {
  const file = crashSqlite(sql);
  if (!keepShm) unlinkSync(file + "-shm");
  const files = [file, file + "-wal", file + "-shm"];
  const before = files.map(digest);
  const command = downgrade();
  expect({ command, bytes: files.map(digest) }, name).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: code }) },
    bytes: before,
  });
});

// q1026-gg2 r23: a project Forget cut (no words rows) that lives only in a crash-left WAL. The 1.0.2 cut check reads it on the
// release's private copy (installation-memory-downgrade.ts assertPreservableDatabase), so it refuses with the Forget copy and the
// live main file, WAL and SHM keep every byte; a missing SHM is not created.
it.each([{ name: "with SHM", keepShm: true }, { name: "without SHM", keepShm: false }])("target 10 refuses a project Forget cut left only in the crash-left WAL $name, every byte stays", ({ name, keepShm }) => {
  const file = crashSqlite("INSERT INTO project_forget_clock VALUES(1,5)");
  if (!keepShm) unlinkSync(file + "-shm");
  const scratch = mkdtempSync(join(tmpdir(), "downgrade-cut-wal-"));
  try {
    const raw = join(scratch, "main-only.db");
    writeFileSync(raw, readFileSync(file));
    const mainOnly = new DatabaseSync(raw, { readOnly: true });
    try { expect(mainOnly.prepare("SELECT count(*) AS n FROM project_forget_clock").get(), "setup: the cut is in the WAL only").toEqual({ n: 0 }); }
    finally { mainOnly.close(); }
  } finally { removeTempDirSync(scratch); }
  const files = [file, file + "-wal", file + "-shm"];
  const before = files.map(digest);
  const command = downgrade();
  expect({ command, bytes: files.map(digest) }, name).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: "MEMORY_PROJECT_FORGET_CUT_UNKEPT" }) },
    bytes: before,
  });
  expect(existsSync(join(DATA_DIR, "project-forget-cut.json")), `${name} no cut file written`).toBe(false);
});

it("control: target 10 preserves a committed chat left in the WAL", () => {
  const file = crashSqlite(`
    INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    VALUES('thread','message',1,'user','text','Keep the chat.',
      '{"id":"message","at":1,"role":"user","kind":"text","text":"Keep the chat."}')
  `);
  expect(downgrade()).toMatchObject({ status: 0, result: { ok: true, to: 10 } });
  const db = new DatabaseSync(file, { readOnly: true });
  try { expect(db.prepare("SELECT text FROM messages WHERE id='message'").get()).toEqual({ text: "Keep the chat." }); }
  finally { db.close(); }
});

function crashDuringDelete(table: string, seed: string) {
  const file = join(DATA_DIR, "messages.db");
  const db = new DatabaseSync(file);
  try {
    // Same-size rewrites stay in their pages, so the spilled main file is a readable mid-transaction state.
    db.exec(`
      PRAGMA journal_mode=DELETE;
      ${seed};
      CREATE TABLE spill_fixture(id INTEGER PRIMARY KEY, pad TEXT NOT NULL);
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO spill_fixture SELECT i, printf('%.1000c', 'a') FROM n;
    `);
  } finally { db.close(); }
  crashSqlite(`
    BEGIN IMMEDIATE;
    DELETE FROM ${table};
    UPDATE spill_fixture SET pad=printf('%.1000c', 'b');
  `, "DELETE");

  // Without the hot journal, SQLite would read the uncommitted delete from the main file.
  const scratch = mkdtempSync(join(tmpdir(), "downgrade-hot-journal-"));
  try {
    const raw = join(scratch, "main-only.db");
    writeFileSync(raw, readFileSync(file));
    const withoutJournal = new DatabaseSync(raw, { readOnly: true });
    try { expect(withoutJournal.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 }); }
    finally { withoutJournal.close(); }
  } finally { removeTempDirSync(scratch); }

  return file;
}

it("target 10 preserves a hot rollback journal holding an owner application", () => {
  const file = crashDuringDelete("owner_limit_applications", "INSERT INTO owner_limit_applications VALUES('send','thread',1,'pending','{}')");
  const files = [file, file + "-journal"];
  const before = files.map(digest);
  const command = downgrade();
  expect({ command, bytes: files.map(digest) }).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: "DOWNGRADE_WORK_PENDING" }) },
    bytes: before,
  });
});

it("target 10 keeps the owner's Keep asking choice beside the folder", async () => {
  const { readProjectUpdates, recordProjectKeepAsking } = await import("./project-updates.ts");
  recordProjectKeepAsking("project", true, 1, DATA_DIR);
  const files = [join(DATA_DIR, "messages.db"), join(DATA_DIR, "project-updates.json")];
  const before = files.map(digest);
  expect(before).not.toContain(null);
  const command = downgrade() as { status: number | null; result: { applicationDataPreservedAt?: string } };
  expect(command).toMatchObject({ status: 0, result: { ok: true, to: 10 } });
  expect(readProjectUpdates(command.result.applicationDataPreservedAt!)).toEqual({ project: { updatedAt: 1, keepAsking: true } });
});

const forgetTargets = [7, 8, 9, 10, 11, 12, 13];
const forgetDigest = createHash("sha256").update("violet").digest("hex");
const forgetCases = forgetTargets.flatMap(to => ["clean", "WAL", "hot journal"].flatMap(storage =>
  ["forgotten_phrases", "forget_owed"].map(table => ({ to, storage, table }))));

it.each(forgetCases)("words Forget preserves $table on target $to with $storage", ({ to, storage, table }) => {
  const file = join(DATA_DIR, "messages.db");
  const key = table === "forgotten_phrases" ? "forgotten_phrase_1026:" : "forget_owed_1026:";
  const insert = `INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES('${key}'||json_array('scribe','${forgetDigest}'),6,0,0)`;
  const db = new DatabaseSync(file);
  try {
    initializeForgetTables(db);
    if (storage === "clean") db.exec(insert);
  } finally { db.close(); }
  if (storage === "WAL") crashSqlite(insert);
  if (storage === "hot journal") crashDuringDelete("transcript_index_state", insert);

  const files = [file, file + "-wal", file + "-shm", file + "-journal"];
  const before = files.map(digest);
  expect({ command: downgrade(to), bytes: files.map(digest) }).toEqual({
    command: { status: 1, result: expect.objectContaining({ error: "DOWNGRADE_PRESERVATION_FAILED" }) },
    bytes: before,
  });
});

it.each(forgetTargets)("words Forget empty tables permit target %i", to => {
  const file = join(DATA_DIR, "messages.db");
  const db = new DatabaseSync(file);
  try {
    initializeForgetTables(db);
    if (to > 10 && to < 13) db.exec("INSERT INTO owner_limit_epochs VALUES('thread',1)");
  } finally { db.close(); }
  expect(downgrade(to)).toMatchObject({ status: 0, result: { ok: true, to } });
  const after = new DatabaseSync(file, { readOnly: true });
  try {
    expect(after.prepare("SELECT name FROM sqlite_schema WHERE name IN ('forgotten_phrases','forget_owed')").all()).toEqual([]);
    if (to > 10 && to < 13) expect(after.prepare("SELECT * FROM owner_limit_epochs").all()).toHaveLength(1);
  } finally { after.close(); }
});
