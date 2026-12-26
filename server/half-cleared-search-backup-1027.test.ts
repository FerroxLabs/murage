// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// BACKUPSEARCH-1027: after an update the server empties the earlier build's search index in slices (search-removal.ts). From the first
// slice until its DROP, SQLite's integrity check calls that one index corrupt. Every copy drops the index, so its state must never decide
// about anything else: a closed backup keeps memory, the backup made while Murage runs is proven, the rescue copy holds the
// conversations. Real damage beside it ends exactly as it does without the index.
// One real server makes the data folder (its note through the memory route) and is quit in the middle of the clearing.
import { cpSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { createBackupScheduleHost } from "../electron/backup-schedule-host.mjs";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { BackupCoordinator } from "./backup-coordinator.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { writeInstallationDamagedExport } from "./installation-damaged-export.ts";
import { MEMORY_LEFT_OUT_ITEM } from "./installation-database-snapshot.ts";
import { restoreEncryptedInstallationNew } from "./installation-encrypted-backup.ts";
import { downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { prepareInstallationRestore } from "./installation-restore-preparation.ts";
import { MESSAGE_SEARCH_DDL } from "./message-tables.ts";
import { snapshotProjectRows } from "./project-migration.ts";
import { drainInheritedSearchSlice } from "./search-removal.ts";
import { rawAgeHost, testAgeKeys } from "./testing/backup-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

/** One failure of the old index's cleanup on a private copy, as SQLite reports it; the next cleanup works again. */
const cleanup = vi.hoisted(() => ({ fails: undefined as Error | undefined }));
vi.mock("./settle-copy.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./settle-copy.ts")>();
  return { ...real, dropRetiredSearchTables: (db: DatabaseSync) => { const error = cleanup.fails; cleanup.fails = undefined; if (error) throw error; return real.dropRetiredSearchTables(db); } };
});
afterEach(() => { cleanup.fails = undefined; });

/** The clearing waits while the computer is overloaded (owner-first.ts); a busy test machine must not decide this file. */
const instrumentationSource = `
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const cpus = os.cpus;
os.loadavg = () => [0, 0, 0];
os.cpus = () => cpus().map(cpu => ({ ...cpu, times: { user: 0, nice: 0, sys: 0, irq: 0, idle: Date.now() } }));
syncBuiltinESMExports();
`;
const NOTE = "The lamp is green.";
const WHOLE = { notes: [NOTE], chats: 2, messages: 40 };
const root = mkdtempSync(join(tmpdir(), "murage-half-search-"));
const seed = join(root, "seed");
let fixture: VerificationServer;

const open = (file: string) => new DatabaseSync(file);
const integrity = (db: DatabaseSync) => String(Object.values(db.prepare("PRAGMA integrity_check").get() ?? {})[0]);
const indexTables = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'messages_fts*'").all().length;
/** What an owner would count in a messages.db: the notes, the conversations and their messages. */
function counts(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const memory = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_records'").get();
    return {
      notes: memory ? db.prepare("SELECT text FROM memory_records ORDER BY text").all().map(row => String(row.text)) : [],
      chats: Number(db.prepare("SELECT count(DISTINCT thread_id) AS n FROM messages WHERE thread_id GLOB 'half-*'").get()!.n),
      messages: Number(db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id GLOB 'half-*'").get()!.n),
    };
  } finally { db.close(); }
}

/** An earlier build's index under `name`: enough words for several slices of each shadow table. */
function plantIndex(db: DatabaseSync, name: "messages_fts" | "messages_fts_retired", rows = 400): void {
  db.exec(MESSAGE_SEARCH_DDL);
  db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 0); BEGIN");
  const add = db.prepare("INSERT INTO messages_fts(rowid,t) VALUES(?,?)");
  for (let n = 1; n <= rows; n++) add.run(n, rows > 1000 ? `word${n % 1000}` : Array.from({ length: 40 }, (_, i) => `word${n * 40 + i}`).join(" "));
  db.exec("COMMIT");
  if (name !== "messages_fts") db.exec(`ALTER TABLE messages_fts RENAME TO ${name}`);
}
let folders = 0;
/** A copy of the closed data folder whose index was emptied for `steps` slices; `steps` null = no index at all. */
function folder(steps: number | null, name: "messages_fts" | "messages_fts_retired" = "messages_fts_retired") {
  const parent = join(root, `case-${++folders}`), data = join(parent, "data"), file = join(data, "messages.db");
  mkdirSync(parent); cpSync(seed, data, { recursive: true });
  const db = open(file);
  try {
    if (steps !== null) {
      plantIndex(db, name);
      for (let n = 0; n < steps; n++) expect(drainInheritedSearchSlice(db)).toBe(true);
      expect(indexTables(db), "the index is still there").toBeGreaterThan(0);
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  return { parent, data, file };
}
/** The closed backup and the real restore check of what it wrote. */
async function backUpAndRestore(data: string, parent: string, name = "whole") {
  const out = mkdtempSync(join(parent, "out-")), archive = join(out, `${name}.murage-backup.zip`);
  await writeInstallationArchive(data, archive);
  const restored = await prepareInstallationRestore(archive, out);
  const lost = (restored.manifest.skipped ?? []).map(item => item.path).filter(path => path.startsWith("messages.db"));
  return { lost, ...counts(join(restored.stateDirectory, "messages.db")) };
}
/** The bytes of one file inside a rescue copy. */
function zipEntry(archive: string, wanted: string): Promise<Buffer> {
  return new Promise((resolve, reject) => yauzl.open(archive, { lazyEntries: true }, (failed, zip) => {
    if (failed) return reject(failed);
    zip!.on("error", reject); zip!.on("end", () => reject(new Error(`${wanted} is not in the archive`)));
    zip!.on("entry", (entry: yauzl.Entry) => {
      if (entry.fileName !== wanted) return zip!.readEntry();
      zip!.openReadStream(entry, (error, stream) => {
        if (error) return reject(error);
        const chunks: Buffer[] = [];
        stream!.on("error", reject); stream!.on("data", chunk => chunks.push(chunk as Buffer));
        stream!.on("end", () => { zip!.close(); resolve(Buffer.concat(chunks)); });
      });
    });
    zip!.readEntry();
  }));
}
/** One page of messages.db overwritten with bytes that are no page (a torn write). */
function tear(file: string, find: string): void {
  const db = open(file);
  const page = Number((db.prepare(find).get() as { page: number }).page), size = Number(db.prepare("PRAGMA page_size").get()!.page_size);
  db.close();
  const fd = openSync(file, "r+");
  try { writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (page - 1) * size); } finally { closeSync(fd); }
}
const MEMORY_INDEX_PAGE = "SELECT rootpage AS page FROM sqlite_schema WHERE type='index' AND tbl_name='memory_records' AND sql IS NOT NULL AND rootpage>0 ORDER BY name LIMIT 1";
const CHAT_INDEX_PAGE = "SELECT rootpage AS page FROM sqlite_schema WHERE type='index' AND tbl_name='messages' AND rootpage>0 ORDER BY name LIMIT 1";

/** Damage only the integrity check finds: a message its table holds and one of the table's indexes does not. */
function loseIndexEntry(file: string): void {
  const each = (run: (db: DatabaseSync) => void) => { const db = new DatabaseSync(file, { defensive: false }); try { db.exec("PRAGMA writable_schema=ON"); run(db); } finally { db.close(); } };
  let index: Record<string, string | number> = {};
  each(db => {
    index = db.prepare("SELECT name,tbl_name,rootpage,sql FROM sqlite_schema WHERE type='index' AND tbl_name='messages' AND sql IS NOT NULL ORDER BY name LIMIT 1").get() as typeof index;
    db.prepare("DELETE FROM sqlite_schema WHERE type='index' AND name=?").run(index.name!);
  });
  each(db => { db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES ('half-0','m41',41,'user','text','chat line 41',?)").run(JSON.stringify({ id: "m41", at: 41, role: "user", kind: "text", text: "chat line 41" })); });
  each(db => { db.prepare("INSERT INTO sqlite_schema(type,name,tbl_name,rootpage,sql) VALUES('index',?,?,?,?)").run(index.name!, index.tbl_name!, index.rootpage!, index.sql!); });
}
/** A trigger on a set-aside Inbox table (its text is never compared) that a foreign-key cascade from the old index would fire: it
 * removes a conversation. */
const CASCADE_TRIGGER = `CREATE TABLE retired2_inbox_keys(k TEXT PRIMARY KEY, item INTEGER REFERENCES messages_fts_retired_data(id) ON DELETE CASCADE);
  INSERT INTO retired2_inbox_keys VALUES('fixture',10);
  CREATE TRIGGER retired2_fixture_fired AFTER DELETE ON retired2_inbox_keys BEGIN DELETE FROM messages WHERE thread_id='half-1'; END;`;
function plantCascade(file: string): void {
  const db = new DatabaseSync(file, { defensive: false });
  try { db.exec(CASCADE_TRIGGER); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
}
/** An index 1.0.25 or 1.0.26 was quit in the middle of clearing: those emptied messages_fts under that name. */
function beginAs1026(file: string): void {
  const db = new DatabaseSync(file, { defensive: false });
  try { plantIndex(db, "messages_fts"); db.exec("DELETE FROM messages_fts_data WHERE id NOT IN (1,10)"); expect(integrity(db)).not.toBe("ok"); }
  finally { db.close(); }
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource });
  const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  const kept = await fetch(`${fixture.info.url}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify({ action: "remember", actionId: "half-remember-001", text: NOTE }) });
  expect(kept.status).toBe(200);
  await fixture.stop();
  const file = join(fixture.info.dataDir, "messages.db"), db = open(file);
  try {
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,?,?,?)");
    for (let n = 1; n <= 40; n++) {
      const id = `m${n}`, text = `chat line ${n}`;
      insert.run(`half-${n % 2}`, id, n, "user", "text", text, JSON.stringify({ id, at: n, role: "user", kind: "text", text }));
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  expect(counts(file)).toEqual(WHOLE);
  cpSync(fixture.info.dataDir, seed, { recursive: true, filter: from => !/\.sock$/.test(from) });
}, 180_000);
afterAll(async () => { await fixture?.close(); removeTempDirSync(root); });

describe("a backup of a closed folder", () => {
  it.each([0, 1, 3])("the old search index after %i steps: every note, chat and message is in the backup", async steps => {
    const f = folder(steps);
    const before = open(f.file);
    try { expect(integrity(before) === "ok", "fixture: only an index that was begun fails SQLite's check").toBe(steps === 0); } finally { before.close(); }
    const bytes = readFileSync(f.file);
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: [], ...WHOLE });
    expect(readFileSync(f.file).equals(bytes), "the live file is untouched").toBe(true);
  }, 120_000);

  it("an index that still carries its first name, begun: every note, chat and message is in the backup", async () => {
    const f = folder(3, "messages_fts");
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: [], ...WHOLE });
  }, 120_000);

  it("an index 1.0.26 left half cleared under its first name: one step of this build and the backup is whole", async () => {
    const f = folder(null);
    beginAs1026(f.file);
    const db = open(f.file);
    try { expect(drainInheritedSearchSlice(db)).toBe(true); expect(indexTables(db)).toBeGreaterThan(0); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: [], ...WHOLE });
  }, 120_000);

  it("a message that cannot be read beside the begun index: only that message is left out", async () => {
    const f = folder(3), db = open(f.file);
    try {
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='messages'").all() as Array<{ name: string; sql: string }>;
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.exec("UPDATE messages SET json='not json' WHERE id='m7'");
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally { db.close(); }
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: ["messages.db/conversation half-1/message m7"], ...WHOLE, messages: 39 });
  }, 120_000);

  it.each([
    ["an I/O error", 10, "disk I/O error", "DATABASE_SNAPSHOT_FAILED"], ["a busy file", 5, "database is locked", "DATABASE_SNAPSHOT_FAILED"],
    ["a full disk", 13, "database or disk is full", "BACKUP_DISK_FULL"],
  ] as const)("%s while the old index leaves the copy ends the backup, never one without memory; the next backup is whole", async (_name, errcode, errstr, code) => {
    const f = folder(3), out = join(f.parent, "out"); mkdirSync(out);
    cleanup.fails = Object.assign(new Error(errstr), { code: "ERR_SQLITE_ERROR", errcode, errstr });
    const ended = await writeInstallationArchive(f.data, join(out, "whole.murage-backup.zip")).then(() => "made", (error: { code?: string }) => error.code);
    expect(cleanup.fails, "fixture: the cleanup failed once").toBeUndefined();
    expect({ ended, files: readdirSync(out) }).toEqual({ ended: code, files: [] });
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: [], ...WHOLE });
  }, 120_000);

  it("a trigger the check does not compare never runs while the old index leaves the copy: every conversation is in the backup", async () => {
    const f = folder(3);
    plantCascade(f.file);
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: [], ...WHOLE });
  }, 120_000);

  it.each([null, 3])("damage in memory (index steps: %s): memory is left out and named, the chats are complete", async steps => {
    const f = folder(steps);
    tear(f.file, MEMORY_INDEX_PAGE);
    expect(await backUpAndRestore(f.data, f.parent)).toEqual({ lost: [`messages.db/memory/${MEMORY_LEFT_OUT_ITEM}`], ...WHOLE, notes: [] });
  }, 120_000);

  it.each([
    ["a torn page", null, "DATABASE_SNAPSHOT_FAILED"], ["a torn page", 3, "DATABASE_SNAPSHOT_FAILED"],
    ["a lost index entry", null, "DATABASE_INTEGRITY_FAILED"], ["a lost index entry", 3, "DATABASE_INTEGRITY_FAILED"],
  ] as const)("damage in a chat table, %s (index steps: %s): the backup is refused with %s and leaves no file", async (damage, steps, code) => {
    const f = folder(steps);
    if (damage === "a torn page") tear(f.file, CHAT_INDEX_PAGE); else loseIndexEntry(f.file);
    const out = join(f.parent, "out"); mkdirSync(out);
    await expect(writeInstallationArchive(f.data, join(out, "whole.murage-backup.zip"))).rejects.toMatchObject({ code });
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);
});

it("quit in the middle of the clearing: a backup then, and one after the next start has finished it, are whole", async () => {
  const file = join(fixture.info.dataDir, "messages.db");
  let db = open(file);
  try { plantIndex(db, "messages_fts", 300_000); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
  await fixture.restart();
  const left = () => {
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      const name = reader.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'messages_fts*_docsize'").get()?.name;
      return name ? Number(reader.prepare(`SELECT count(*) AS n FROM ${String(name)}`).get()!.n) : 0;
    } finally { reader.close(); }
  };
  await expect.poll(left, { timeout: 60_000, interval: 20 }).toBeLessThan(300_000);
  await fixture.stop();
  db = open(file);
  try {
    expect(indexTables(db), "the quit left the index half cleared").toBeGreaterThan(0);
    expect(integrity(db)).not.toBe("ok");
  } finally { db.close(); }
  expect(await backUpAndRestore(fixture.info.dataDir, root, "after-quit")).toEqual({ lost: [], ...WHOLE });
  await fixture.restart();
  await expect.poll(() => { const reader = new DatabaseSync(file, { readOnly: true }); try { return indexTables(reader); } finally { reader.close(); } }, { timeout: 90_000, interval: 100 }).toBe(0);
  await fixture.stop();
  expect(await backUpAndRestore(fixture.info.dataDir, root, "after-start")).toEqual({ lost: [], ...WHOLE });
}, 240_000);

it.skipIf(!rawAgeHost)("the scheduled backup of a folder whose index is half cleared restores every note, chat and message", async () => {
  const f = folder(3), keys = testAgeKeys(), now = Date.parse("2026-12-25T13:30:00Z");
  const destination = join(f.parent, "backups"), keyFile = join(f.parent, "recovery-key.txt");
  mkdirSync(destination); writeFileSync(keyFile, keys.identity, { mode: 0o600 });
  let binding: string | undefined;
  const failures: unknown[] = [], coordinator = new BackupCoordinator({ stateDirectory: join(f.parent, "control"), now: () => now });
  const host = createBackupScheduleHost({
    coordinator, installation: () => f.data, now: () => now, supported: () => true,
    readProtected: async () => binding, writeProtected: async (_key: string, value: string) => { binding = value; },
    chooseDestination: async () => destination, chooseKey: async () => keyFile,
    createRecoveryKey: async () => ({ file: keyFile, label: "recovery-key.txt", publicKey: keys.recipient }),
    confirmReferences: async () => true, prepare: async () => async () => {}, cleanupIdle: async () => {}, relaunch: async () => {},
    reportOutcome: () => {}, reportCaptureFailure: (failure: unknown) => { failures.push(failure); },
    capture: async (request: { output: string; recipient: string; readIdentity: () => Promise<string>; maxBytes: number; maxDurationMs: number }) =>
      installationRecoveryCommand(["backup-encrypted", "--data-dir", f.data, "--output", request.output, "--age-tool", keys.ageExecutable,
        "--recipient", request.recipient, "--credential-policy", "preserve-in-encrypted-fidelity",
        "--max-bytes", String(request.maxBytes), "--max-duration-ms", String(request.maxDurationMs)], { readIdentity: request.readIdentity }),
  });
  const { refs } = await host.setUpBackups();
  await host.configure(0, { enabled: true, preUpgrade: false, time: "02:00", timezone: "UTC", catchupMs: 12 * 3600_000, maxBytes: 2 * 1024 ** 3, maxDurationMs: 300_000,
    selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" },
    installationRef: refs.installationRef, destinationRef: refs.destinationRef, recoveryRef: refs.recoveryRef, allowIdleRestart: true });
  host.stopPolling();
  for (let attempt = 0; attempt < 100 && host.isPreparing(); attempt++) await new Promise(resolve => setImmediate(resolve));
  await host.runNow((await host.status()).revision);
  await host.resumeOffline().catch((cause: unknown) => { throw new Error(`backup did not complete: ${JSON.stringify(failures)} / ${String(cause)}`); });
  host.completeReturn();
  const receipt = coordinator.status().lastVerified!;
  const restored = join(f.parent, "restored");
  await restoreEncryptedInstallationNew(restored, join(destination, `${receipt.jobId}.age`), receipt.sha256, { ageExecutable: keys.ageExecutable, identity: keys.identity });
  expect(counts(join(restored, "messages.db"))).toEqual(WHOLE);
}, 180_000);

describe("the other copies of a folder whose index is half cleared", () => {
  it.each([["", false], [", with a trigger the cleanup must not fire", true]] as const)("the rescue copy of a folder that does not open holds the conversations and memory%s", async (_name, trigger) => {
    const f = folder(3), archive = join(f.parent, "preservation.zip");
    if (trigger) plantCascade(f.file);
    const { manifest } = await writeInstallationDamagedExport(f.data, archive);
    expect(manifest.files.map(entry => entry.path)).toContain("messages.db");
    expect(manifest.omitted.map(entry => entry.path)).not.toContain("messages.db");
    // the exported database itself is opened, not only the list beside it
    const rescued = join(f.parent, "rescued.db");
    writeFileSync(rescued, await zipEntry(archive, "preservation/messages.db"));
    const db = new DatabaseSync(rescued, { readOnly: true });
    try { expect(integrity(db)).toBe("ok"); expect(indexTables(db)).toBe(0); } finally { db.close(); }
    expect(counts(rescued)).toEqual(WHOLE);
  }, 120_000);

  it.each([MEMORY_INDEX_PAGE, CHAT_INDEX_PAGE])("the rescue copy still withholds a database that is damaged (%s)", async page => {
    const f = folder(3);
    tear(f.file, page);
    const { manifest } = await writeInstallationDamagedExport(f.data, join(f.parent, "preservation.zip"));
    expect(manifest.files.map(entry => entry.path)).not.toContain("messages.db");
    expect(manifest.omitted.map(entry => entry.path)).toContain("messages.db");
  }, 120_000);

  it.each(["messages_fts_retired", "messages_fts"] as const)("the copy before an update is made and whole (%s)", name => {
    const f = folder(3, name), db = open(f.file);
    try { expect(snapshotProjectRows(db, 1, f.data)).toBe(true); } finally { db.close(); }
    expect(counts(join(f.data, "project-rows-before-prune-1.db"))).toEqual(WHOLE);
  }, 120_000);

  it.each(["messages_fts_retired", "messages_fts"] as const)("a step back to the version before is done and keeps everything (%s)", async name => {
    const f = folder(3, name);
    await downgradeInstallationMemorySchema(f.data, 13);
    expect(counts(f.file)).toEqual(WHOLE);
  }, 120_000);
});
