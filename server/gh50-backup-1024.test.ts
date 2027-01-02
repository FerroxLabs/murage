// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GitHub #50 (1.0.24 q1024-gh50): a backup refused with DATABASE_SCHEMA_UNSUPPORTED. A data folder first used by Murage 1.0.20 keeps
// 1.0.20's text for the three approval triggers: the refresh at open (decision/records.ts initializeApprovals) compared only version
// markers, which stayed the same while the body changed in 1.0.21, so every later start kept the old body and every backup refused it,
// without saying what it refused. The trigger texts are the ones a real 1.0.20 -> 1.0.21 -> 1.0.23 run left (testing/approval-triggers-1020.json).
//   W1 the real encrypted backup of that folder is produced; the live file is not changed by it (no trigger, no row).
//   W2 one of this build's own tables with another definition still refuses the backup, and the refusal names it (type and name, never its text).
//   W3 the real server started on that folder takes this build's trigger text, and no row changes.
//   W4 a trigger on a projection table (never compared) leaves the copy before a projection drop's cascade could fire it.
//   W5 the copy is inspected whole before each write that can fire a trigger (one row per write and per branch that copies on, SITES.md).
// On the base (07e0b38f40) W1 fails at the backup assertion (DATABASE_SCHEMA_UNSUPPORTED), W2 at the named-object assertion and W3 at
// the trigger-text assertion.
import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";

import { removeTempDir, removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { powerBlockTestEnv } from "./testing/power-block-test.ts";
import { backupFixture, rawAgeHost, testAgeKeys } from "./testing/backup-fixture.ts";
import { captureFailureSentence } from "../shared/backup-capture-failure.mjs";
import { backupSkippedLines } from "../shared/backup-skipped.mjs";
import { captureFailureDiagnostic, skippedOutcomeLine } from "../electron/backup-schedule-host.mjs";
import { backupFailureNotice } from "../electron/backup-failure-notice.mjs";
import { BackupCoordinator } from "./backup-coordinator.ts";
import * as encryption from "./installation-backup-encryption.ts";
import * as transport from "./installation-windows-backup-transport.ts";
import { inspectInstallationArchive, writeInstallationArchive } from "./installation-archive.ts";
import { inspectEncryptedInstallationBackup, restoreEncryptedInstallationNew, writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { MEMORY_LEFT_OUT_ITEM, inspectInstallationDatabase, memoryProofFailure } from "./installation-database-snapshot.ts";
import { initializeReplySchema } from "./tts/reply-schema.ts";
import { initializeImageLibrary } from "./image-operations-schema.ts";
import { initializeInbox } from "./inbox.ts";
import { initializeMessageTables } from "./message-tables.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const OLD = (JSON.parse(readFileSync(join(SERVER_DIR, "testing", "approval-triggers-1020.json"), "utf8")) as { triggers: Record<string, string> }).triggers;
const NAMES = ["approval_card_insert", "approval_card_presented", "approval_card_update"];
const children: ChildProcess[] = [];
const parents: string[] = [];

const triggerSql = (db: DatabaseSync, name: string) => (db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name) as { sql: string } | undefined)?.sql;
const rows = (db: DatabaseSync) => JSON.stringify(db.prepare("SELECT thread_id,id,json FROM messages ORDER BY thread_id,id").all());
/** This build's own text for the three triggers, as a fresh database gets it. */
const FRESH = (() => { const f = backupFixture(); try { return Object.fromEntries(NAMES.map(name => [name, triggerSql(f.db, name)])); } finally { f.db.close(); removeTempDirSync(f.parent); } })();

/** A data folder shaped like a 1.0.23 install first used with 1.0.20: the approval triggers carry 1.0.20's text. */
function folder1023(extra?: (db: DatabaseSync) => void, triggers: "1.0.20" | "this build" = "1.0.20") {
  const f = backupFixture();
  if (triggers === "1.0.20") for (const name of NAMES) { f.db.exec(`DROP TRIGGER ${name}`); f.db.exec(OLD[name]); }
  extra?.(f.db);
  // precondition (not the witness): the old text is really there and differs from this build's
  if (triggers === "1.0.20") for (const name of NAMES) { expect(triggerSql(f.db, name)).toBe(OLD[name]); expect(OLD[name]).not.toBe(FRESH[name]); }
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const before = rows(f.db);
  f.db.close();
  parents.push(f.parent);
  return { parent: f.parent, data: f.data, before };
}

/** On Windows the backup first proves the signed helper beside the app, which then makes the private folder and decrypts. No tool is
 *  used here, so that proof stands as passed and the helper is a pass-through like the age process. */
const passedTool = () => {
  const proof = vi.spyOn(encryption, "resolveWindowsBackupRuntime").mockResolvedValue({ ageExecutable: "/nonexistent/age", verifyHelper: async () => {} } as never);
  const helper = vi.spyOn(transport, "runWindowsBackupTransport").mockImplementation(async (request: any) => {
    const directory = join(request.parentDirectory, `.murage-backup-${randomUUID()}`), plaintext = request.operation === "decrypt" ? join(directory, "authenticated.zip") : undefined;
    mkdirSync(directory);
    if (plaintext) copyFileSync(request.ciphertext, plaintext);
    const { value } = await request.validate({ directory, plaintext, signal: new AbortController().signal });
    return { value, directory, plaintext } as never;
  });
  return { mockRestore: () => { proof.mockRestore(); helper.mockRestore(); } };
};

/** The real encrypted backup path; only the age process is a pass-through (no fixture tool is needed). */
async function backupOutcome(parent: string, data: string): Promise<{ outcome: string; message: string; archive?: string; sha256?: string }> {
  const tool = passedTool(), encrypt = vi.spyOn(encryption, "encryptBackupStream").mockImplementation(async (_tool, _recipient, input, output) => { await pipeline(input, createWriteStream(output)); return undefined as never; });
  const decrypt = vi.spyOn(encryption, "decryptBackupFile").mockImplementation(async (_tool, _identity, input, output) => { copyFileSync(input, output); return undefined as never; });
  const archive = join(parent, `backup-${Date.now()}.age`);
  try {
    const written = await writeEncryptedInstallationBackup(data, archive, { ageExecutable: "/nonexistent/age", identity: "AGE-SECRET-KEY-FIXTURE", recipient: "age1fixture", selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } });
    return { outcome: existsSync(archive) ? "made" : "no file", message: "", archive, sha256: written.sha256 };
  } catch (error) {
    const chain: string[] = []; for (let e: unknown = error; e && chain.length < 6; e = (e as { cause?: unknown }).cause) chain.push(String((e as Error).message));
    return { outcome: String((error as { code?: string }).code ?? (error as Error).message), message: chain.join(" | ") };
  } finally { tool.mockRestore(); encrypt.mockRestore(); decrypt.mockRestore(); }
}

/** The real restore of that archive into a new data folder, then the owner's review and activation of it (each inspects the database
 *  byte-strict); only the age process is a pass-through, as in backupOutcome. */
async function restoreOutcome(parent: string, archive: string, sha256: string): Promise<string> {
  const tool = passedTool(), decrypt = vi.spyOn(encryption, "decryptBackupFile").mockImplementation(async (_tool, _identity, input, output) => { copyFileSync(input, output); return undefined as never; });
  const restored = join(parent, "restored");
  try { await restoreEncryptedInstallationNew(restored, archive, sha256, { ageExecutable: "/nonexistent/age", identity: "AGE-SECRET-KEY-FIXTURE" }); }
  finally { tool.mockRestore(); decrypt.mockRestore(); }
  expect(activateInstallation(restored, reviewInstallation(restored).reviewHash, { acknowledgedNotice: true }).status).toBe("reviewed-engines-disabled");
  return restored;
}

async function boot(parent: string, data: string) {
  const port = await freePortBlock([0, 1]);
  const home = join(parent, "home"); mkdirSync(home, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  let out = "";
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: data,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout!.on("data", c => (out += c)); child.stderr!.on("data", c => (out += c));
  let exited = false; child.once("exit", () => { exited = true; });
  const deadline = Date.now() + 90_000;
  let listening = false;
  while (!exited && Date.now() < deadline) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { listening = true; break; } } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return { listening, exited, log: () => out, child };
}

afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const parent of parents) await removeTempDir(parent);
});

const recoveryTable = "CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0, c1, c2)";
const mailWords = "Recovered mail canary 6T1M", forgottenWords = "Forgotten words canary 8R4K";
const notIncluded = "Recovered database fragments were not included. They are still on this computer.";
/** Every file under a folder that holds the words (UTF-8, as SQLite stores them). */
const holding = (folder: string, words: string) => readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(words)).map(entry => join(entry.parentPath, entry.name));

function recoveryWorker(args: string[], input?: string) {
  const result = spawnSync(process.execPath, [join(SERVER_DIR, "../scripts/installation-recovery-worker.ts"), ...args], { encoding: "utf8", input, windowsHide: true });
  if (result.error) throw result.error;
  return JSON.parse(result.stdout) as { ok: boolean; error?: string; path?: string; sha256: string; object?: unknown; skipped?: unknown };
}

describe("GitHub #50: a SQLite-recovered conversation database", () => {
  it.each([
    ["the plain ZIP", ["lost_and_found"]], ["the plain ZIP", ["lost_and_found", "lost_and_found_0"]],
    ...(rawAgeHost ? [["the encrypted backup", ["lost_and_found"]], ["the encrypted backup", ["lost_and_found", "lost_and_found_0"]]] as [string, string[]][] : []),
  ] as [string, string[]][])("leaves the recovered rows out of %s (%j), first and repeat, says so, and keeps them in the live database", async (form, tables) => {
    // SQLite takes the next free name when the first is in use. The rows hold the words an email body and a forgotten message left.
    const { parent, data, before } = folder1023(db => { for (const name of tables) db.exec(`${recoveryTable.replace("lost_and_found", name)};
      INSERT INTO ${name} VALUES(0, 7, 3, 9223372036854775807, '${mailWords}', x'0001ff', NULL), (2, 8, 3, -1, 25, 0.25, '${forgottenWords}');`); }, "this build");
    const databasePath = join(data, "messages.db"), source = readFileSync(databasePath);
    // precondition (not the witness): the words are in the file the backup reads
    for (const words of [mailWords, forgottenWords]) expect(source.includes(words)).toBe(true);
    const keys = form === "the encrypted backup" ? testAgeKeys() : undefined;
    const save = (from: string, name: string) => {
      const archive = join(parent, name);
      const saved = recoveryWorker(keys
        ? ["backup-encrypted", "--data-dir", from, "--output", archive, "--age-tool", keys.ageExecutable, "--recipient", keys.recipient, "--credential-policy", "preserve-in-encrypted-fidelity"]
        : ["backup", "--data-dir", from, "--output", archive], keys?.identity);
      expect(saved, saved.error).toMatchObject({ ok: true });
      return { archive, saved };
    };
    const open = async (archive: string) => {
      const opened = keys ? await inspectEncryptedInstallationBackup(archive, parent, { ageExecutable: keys.ageExecutable, identity: keys.identity }) : await inspectInstallationArchive(archive, parent);
      return { directory: opened.directory, manifest: (keys ? (opened.manifest as { recovery: unknown }).recovery : opened.manifest) as { omitted: { path: string; reason: string }[] } };
    };
    const first = save(data, "first.backup");
    for (const { archive, saved } of [first, save(data, "repeat.backup")]) {
      const { directory, manifest } = await open(archive);
      expect(holding(directory, "WAL-visible transcript").length, "the conversation is in the backup").toBeGreaterThan(0);
      for (const words of [mailWords, forgottenWords]) expect(holding(directory, words)).toEqual([]);
      expect(manifest.omitted.filter(item => item.reason === notIncluded).map(item => item.path)).toEqual(tables.map(name => `messages.db/${name}`));
      expect(backupSkippedLines(saved.skipped)).toEqual([notIncluded, "Backups exclude documents saved only inside a Local VM."]);
    }
    expect(readFileSync(databasePath).equals(source), "the live database is untouched").toBe(true);

    const restored = join(parent, "sqlite-restored");
    expect(recoveryWorker(keys
      ? ["restore-encrypted-new", "--data-dir", restored, "--archive", first.archive, "--sha256", first.saved.sha256, "--age-tool", keys.ageExecutable]
      : ["restore", "--data-dir", restored, "--target", "new", "--archive", first.archive, "--sha256", first.saved.sha256], keys?.identity)).toMatchObject({ ok: true });
    for (const words of [mailWords, forgottenWords]) expect(holding(restored, words)).toEqual([]);
    const copy = new DatabaseSync(join(restored, "messages.db"), { readOnly: true });
    try { expect(rows(copy)).toBe(before); } finally { copy.close(); }
    // a backup of the restored copy has nothing to leave out, and says nothing
    const again = save(restored, "of-the-copy.backup");
    expect(JSON.stringify(again.saved.skipped ?? null)).not.toContain("recovered");
    for (const words of [mailWords, forgottenWords]) expect(holding((await open(again.archive)).directory, words)).toEqual([]);
  }, 120_000);

  it.each([
    ["an older release's trigger text", ""],
    ["memory this build cannot read", "CREATE INDEX memory_stranger ON memory_lessons(text)"],
  ])("leaves the recovered rows out when the same database also holds %s", async (_label, sql) => {
    const { parent, data } = folder1023(db => db.exec(`${recoveryTable}; INSERT INTO lost_and_found VALUES(0, 7, 3, 1, '${mailWords}', NULL, NULL); ${sql}`));
    const archive = join(parent, "both.zip"), saved = recoveryWorker(["backup", "--data-dir", data, "--output", archive]);
    expect(saved, saved.error).toMatchObject({ ok: true });
    expect(holding((await inspectInstallationArchive(archive, parent)).directory, mailWords)).toEqual([]);
    expect(backupSkippedLines(saved.skipped)).toContain(notIncluded);
  });

  it.each([
    ["table", "fixture_extra", "CREATE TABLE fixture_extra(x TEXT DEFAULT 'private fixture value')"],
    ["trigger", "fixture_extra", "CREATE TRIGGER fixture_extra AFTER INSERT ON lost_and_found BEGIN SELECT 'private fixture value'; END"],
    ["table", "lost_and_found", "DROP TABLE lost_and_found; CREATE TABLE lost_and_found(x TEXT DEFAULT 'private fixture value')"],
    // SQLite numbers the value columns c0, c1, … with none missing; any other numbering is not its table.
    ["table", "lost_and_found", "DROP TABLE lost_and_found; CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c7, c2)"],
    ["table", "lost_and_found_0", "CREATE TABLE lost_and_found_0(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c1, c2)"],
    ["table", "lost_and_found_notes", "CREATE TABLE lost_and_found_notes(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0)"],
  ])("leaves the %s %s out of the backup, names it, and never repeats its text", (type, name, sql) => {
    const { parent, data } = folder1023(db => db.exec(`${recoveryTable}; ${sql}`), "this build");
    const saved = recoveryWorker(["backup", "--data-dir", data, "--output", join(parent, "left-out.zip")]);
    expect(saved, saved.error).toMatchObject({ ok: true });
    const said = backupSkippedLines(saved.skipped).join(" ");
    expect(said).toContain(`messages.db/${type} ${name} (not recognised by Murage`);
    expect(said).not.toContain("private fixture value");
  });

  it("names what it left out of messages.db first, also when more files were left out than the list shows", () => {
    const { parent, data } = folder1023(db => db.exec("CREATE TABLE fixture_extra(x TEXT)"), "this build");
    const folder = join(data, "workspaces", "fixture-bot", "links");
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 60; i++) symlinkSync(parent, join(folder, `link-${i}`), "junction"); // each is kept and listed: what it points at is outside
    const saved = recoveryWorker(["backup", "--data-dir", data, "--output", join(parent, "many.zip")]);
    expect(saved, saved.error).toMatchObject({ ok: true, skipped: { count: 61 } });
    expect((saved.skipped as { items: unknown[] }).items[0]).toEqual({ path: "messages.db/table fixture_extra", reason: "unrecognised" });
  });

  it("names it first, on the owner's list and in the log, also beside more unreadable messages than the list shows", () => {
    const { parent, data } = folder1023(db => db.exec(`CREATE TABLE fixture_extra(x TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60)
      INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT 'fixture-thread','bad-'||i,5,'user','text','t','not json' FROM n`), "this build");
    const saved = recoveryWorker(["backup", "--data-dir", data, "--output", join(parent, "rows.zip")]);
    expect(saved, saved.error).toMatchObject({ ok: true, skipped: { count: 61 } });
    expect((saved.skipped as { items: unknown[] }).items[0]).toEqual({ path: "messages.db/table fixture_extra", reason: "unrecognised" });
    expect(skippedOutcomeLine("job", saved.skipped)).toContain('"names":["messages.db/table fixture_extra"]');
  });

  it("names the refused table thread_state in the backup notice: one of Murage's own tables with another definition", () => {
    const { parent, data } = folder1023(db => db.exec("ALTER TABLE thread_state ADD COLUMN extra TEXT DEFAULT 'private fixture value'"), "this build");
    const archive = join(parent, "refused.zip");
    const saved = recoveryWorker(["backup", "--data-dir", data, "--output", archive]);
    expect(saved).toMatchObject({ ok: false, error: "DATABASE_SCHEMA_UNSUPPORTED" });
    const coordinator = new BackupCoordinator({ stateDirectory: join(parent, "control"), acquire: () => ({ release() {} }) });
    coordinator.recordCaptureFailure(captureFailureDiagnostic("capture", { ...saved, code: saved.error }));
    const notice = captureFailureSentence(backupFailureNotice(coordinator.status(), null)?.body);
    expect(notice).toContain("the table thread_state in your conversation database");
    expect(notice).not.toContain("private fixture value");
    expect(existsSync(archive)).toBe(false);
  });
});

describe("GitHub #50: a 1.0.23 install first used with 1.0.20 backs up", () => {
  it("W1 the real backup of a folder holding 1.0.20's approval triggers is produced; the live file is unchanged", async () => {
    const { parent, data, before } = folder1023();
    const result = await backupOutcome(parent, data);
    // THE behavioural assertion: on the base the backup is refused (DATABASE_SCHEMA_UNSUPPORTED)
    expect(result.outcome, result.message).toBe("made");
    const live = new DatabaseSync(join(data, "messages.db"));
    try {
      // a backup never edits the live file: the old triggers and every row are as they were (the copy alone took this build's text)
      for (const name of NAMES) expect(triggerSql(live, name)).toBe(OLD[name]);
      expect(rows(live)).toBe(before);
    } finally { live.close(); }
  }, 120_000);

  // SH01 (MAIN-RULING :21189): any older text for a trigger or an index this build makes on its own table, not only the three
  // hand-kept 1.0.20 hashes: the next unmarked text change in a release no longer refuses every backup until someone adds a hash.
  it("W6 SH01 a folder holding an older text, outside the 1.0.20 hashes, for a trigger and an index backs up; restore still refuses that shape", async () => {
    const older: Record<string, string> = {};
    let trigger = "";
    const { parent, data, before } = folder1023(db => {
      // a trigger this build makes, holding a text that is none of the three hand-kept 1.0.20 hashes (the next unmarked change)
      trigger = "approval_card_insert";
      const text = triggerSql(db, trigger)!;
      db.exec(`DROP TRIGGER ${trigger}`);
      db.exec(text.replace(/\bBEGIN\b/, "BEGIN /* an older release's text */"));
      db.exec("DROP INDEX messages_thread; CREATE INDEX messages_thread ON messages(thread_id,at)");
      older.trigger = triggerSql(db, trigger)!;
      older.index = (db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='messages_thread'").get() as { sql: string }).sql;
      expect(older.trigger).not.toBe(text);
      // the restore twin: the same shape in an archive is refused by the restore inspection (no replacement step there)
      expect(() => inspectInstallationDatabase(db)).toThrow(expect.objectContaining({ code: "DATABASE_SCHEMA_UNSUPPORTED" }));
    }, "this build");
    const warn = vi.spyOn(console, "warn");
    let result: Awaited<ReturnType<typeof backupOutcome>>;
    try {
      result = await backupOutcome(parent, data);
      // THE behavioural assertion: on the base the backup is refused (DATABASE_SCHEMA_UNSUPPORTED, naming the trigger or the index)
      expect(result.outcome, result.message).toBe("made");
      const said = warn.mock.calls.map(call => call.join(" ")).join("\n");
      expect(said).toContain(`backup copy takes this build's definition: trigger ${trigger}`);
      expect(said).toContain("backup copy takes this build's definition: index messages_thread");
    } finally { warn.mockRestore(); }
    const live = new DatabaseSync(join(data, "messages.db"));
    try {
      // the live file keeps its own text and every row: only the private copy took this build's
      expect(triggerSql(live, trigger)).toBe(older.trigger);
      expect((live.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='messages_thread'").get() as { sql: string }).sql).toBe(older.index);
      expect(rows(live)).toBe(before);
    } finally { live.close(); }
    // that backup restores (the real restore, byte-strict inspection) into a new folder holding this build's text and every row, and the
    // real server starts on the restored folder
    const restored = await restoreOutcome(parent, result.archive!, result.sha256!);
    const copy = new DatabaseSync(join(restored, "messages.db"), { readOnly: true });
    try {
      expect(triggerSql(copy, trigger)).toBe(FRESH[trigger]);
      expect(rows(copy)).toBe(before);
    } finally { copy.close(); }
    if (process.platform !== "win32") {
      const server = await boot(parent, restored);
      expect(server.listening, `server did not listen on the restored folder (exited=${server.exited}). log tail:\n${server.log().slice(-3000)}`).toBe(true);
      await waitForExit(server.child, { signal: "SIGTERM" });
    }
  }, 240_000);

  // SH01 (NEXT r2 item 1): the first inspection can stop inside memory (a memory row that fails its own proof) before it reads the older
  // trigger text; the copy still takes this build's text for it, whichever refusal came first.
  it("W7 SH01 a folder holding 1.0.20's approval triggers AND a memory row set aside backs up; the copy holds this build's trigger text", async () => {
    const { parent, data } = folder1023(db => db.exec("PRAGMA foreign_keys=OFF; INSERT INTO memory_learning_events(id,scope_id,kind,created_at) VALUES('e1','scope-gone','activated',1); PRAGMA foreign_keys=ON;"));
    // precondition (not the witness): the first inspection takes the memory branch, not the older-definition branch
    const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try { expect(memoryProofFailure(live)).not.toBeNull(); } finally { live.close(); }
    const result = await backupOutcome(parent, data);
    // THE behavioural assertion: on the base the backup is refused (DATABASE_SCHEMA_UNSUPPORTED: trigger approval_card_insert)
    expect(result.outcome, result.message).toBe("made");
    const restored = await restoreOutcome(parent, result.archive!, result.sha256!);
    const copy = new DatabaseSync(join(restored, "messages.db"), { readOnly: true });
    try { for (const name of NAMES) expect(triggerSql(copy, name), name).toBe(FRESH[name]); } finally { copy.close(); }
  }, 120_000);

  // SH01 (NEXT r3 item 3): the other memory arm. A memory object this build does not write stops the first inspection at memory's schema
  // (memory left out of the copy), before it reads the older trigger text; the copy still takes this build's text for it.
  it("W7b SH01 a folder holding 1.0.20's approval triggers AND a memory object this build does not write backs up; the copy holds this build's trigger text", async () => {
    const { parent, data } = folder1023(db => db.exec("CREATE INDEX memory_stranger ON memory_lessons(text)"));
    // precondition (not the witness): the first inspection stops at memory's schema (the memory-left-out arm), not at a memory proof
    // failure and not at the older trigger text
    const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try {
      expect(memoryProofFailure(live)).toBeNull();
      expect(() => inspectInstallationDatabase(live)).toThrow(/\(DATABASE_SCHEMA_UNSUPPORTED: schema memory\)/);
    } finally { live.close(); }
    const result = await backupOutcome(parent, data);
    // THE behavioural assertion: on the base the backup is refused (DATABASE_SCHEMA_UNSUPPORTED: trigger approval_card_insert)
    expect(result.outcome, result.message).toBe("made");
    const restored = await restoreOutcome(parent, result.archive!, result.sha256!);
    const copy = new DatabaseSync(join(restored, "messages.db"), { readOnly: true });
    try { for (const name of NAMES) expect(triggerSql(copy, name), name).toBe(FRESH[name]); } finally { copy.close(); }
  }, 120_000);

  // SH01 term 2 (MAIN-RULING :21189): when this build's CREATE fails on the copy (its unique index over rows that repeat under an older
  // non-unique text), the backup is refused naming that index and nothing is written. A guard, not a base witness: the base refuses this
  // folder too (at its first inspection); the mutant that drops the named refusal around the CREATE turns it RED.
  it("W8 SH01 term 2 an older non-unique text of a unique index over repeating rows refuses the backup by that index's name; no file", async () => {
    const { parent, data } = folder1023(db => {
      initializeReplySchema(db);
      db.exec(`DROP INDEX speech_automatic_claim; CREATE INDEX speech_automatic_claim ON speech_attempts(message_id) WHERE mode='automatic';
        INSERT INTO speech_attempts (attempt_id, session_id, command_sequence, thread_id, message_id, generation_id, mode, revision, boot_id, reserved_at, account_scope_id, plan_version, state, outcome)
          VALUES ('a1', 's1', 1, 'thread', 'message', 'g1', 'automatic', 3, 'boot-a', 4, 'scope', 'plan', 'complete', 'done'),
                 ('a2', 's1', 2, 'thread', 'message', 'g1', 'automatic', 3, 'boot-a', 5, 'scope', 'plan', 'complete', 'done');`);
    }, "this build");
    const warn = vi.spyOn(console, "warn");
    let result: Awaited<ReturnType<typeof backupOutcome>>;
    try { result = await backupOutcome(parent, data); } finally { warn.mockRestore(); }
    // THE assertion: refused naming the index (a raw CREATE failure would surface unnamed, as DATABASE_SNAPSHOT_FAILED)
    expect(result.message, result.outcome).toMatch(/DATABASE_SCHEMA_UNSUPPORTED: index speech_automatic_claim\)/);
    expect(result.outcome).toBe("DATABASE_SCHEMA_UNSUPPORTED");
    expect(readdirSync(parent).filter(name => name.endsWith(".age"))).toEqual([]);
  }, 120_000);

  // SH01 (FABLE :21276 M2): an Inbox projection object is derived data; the inspection never compares it and the copy drops the whole
  // projection before any write. An older projection layout whose table lacks a column this build's index names must not refuse the
  // backup through the replacement step (this build's CREATE of that index fails on the older table). On 1215aff117 the backup is refused
  // naming the projection index.
  it("W9 SH01 an older Inbox projection layout beside 1.0.20's approval triggers backs up; the copy holds this build's trigger text", async () => {
    const fresh = new DatabaseSync(":memory:");
    let rank = "";
    try { initializeMessageTables(fresh); initializeInbox(fresh); rank = (fresh.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='inbox_raw' AND name LIKE 'inbox_raw_rank%'").get() as { name: string }).name; } finally { fresh.close(); }
    const { parent, data } = folder1023(db => {
      initializeInbox(db);
      // an older projection layout: inbox_raw without the terminal column, its rank index under this build's name over the older columns
      db.exec(`DROP TABLE IF EXISTS inbox_raw; CREATE TABLE inbox_raw(thread_id TEXT NOT NULL, message_id TEXT NOT NULL, source_row INTEGER NOT NULL, at INTEGER NOT NULL,
        kind TEXT NOT NULL, source_key TEXT NOT NULL, PRIMARY KEY(thread_id,message_id)); CREATE INDEX ${rank} ON inbox_raw(source_key,at DESC)`);
    });
    // precondition (not the witness): the older table lacks the column this build's rank index names, and the index holds the older text
    const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try {
      expect((live.prepare("SELECT name FROM pragma_table_info('inbox_raw')").all() as { name: string }[]).map(c => c.name)).not.toContain("terminal");
      expect((live.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(rank) as { sql: string }).sql).not.toMatch(/terminal/);
    } finally { live.close(); }
    const result = await backupOutcome(parent, data);
    // THE behavioural assertion: on 1215aff117 the backup is refused (DATABASE_SCHEMA_UNSUPPORTED: index inbox_raw_rank_...)
    expect(result.outcome, result.message).toBe("made");
    const restored = await restoreOutcome(parent, result.archive!, result.sha256!);
    const copy = new DatabaseSync(join(restored, "messages.db"), { readOnly: true });
    try { for (const name of NAMES) expect(triggerSql(copy, name), name).toBe(FRESH[name]); } finally { copy.close(); }
  }, 120_000);

  it("W2 one of Murage's own tables with another definition still refuses the backup, named by type and name, never by its text", async () => {
    const { parent, data } = folder1023(db => db.exec("ALTER TABLE thread_state ADD COLUMN extra TEXT DEFAULT 'fixture-body-canary'"));
    const warn = vi.spyOn(console, "warn");
    try {
      const result = await backupOutcome(parent, data);
      expect(result.outcome).toBe("DATABASE_SCHEMA_UNSUPPORTED");
      // THE behavioural assertion: the refusal says which object (on the base it says only the code)
      expect(result.message).toMatch(/DATABASE_SCHEMA_UNSUPPORTED: table thread_state\)/);
      expect(warn.mock.calls.map(call => call.join(" ")).join("\n")).toMatch(/database schema refused: table thread_state \(definition\)/);
      expect(result.message + warn.mock.calls.flat().join(" ")).not.toMatch(/fixture-body-canary/);
    } finally { warn.mockRestore(); }
    // the same names reach a restore's inspection of such a file
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      let thrown: unknown;
      try { inspectInstallationDatabase(db); } catch (error) { thrown = error; }
      expect((thrown as { object?: unknown }).object).toEqual({ type: "table", name: "thread_state" });
    } finally { db.close(); }
  }, 120_000);
});

describe("GitHub #50: no trigger the inspection does not compare fires on the backup copy", () => {
  it("W4 a trigger on a projection table that a drop cascade would fire never runs on the copy of a 1.0.23-shaped folder", async () => {
    // projection tables are derived data whose text the inspection never compares; a cascade from dropping one fires the child's trigger
    const { parent, data } = folder1023(db => db.exec(`CREATE TABLE retired1_inbox_items(source_key TEXT PRIMARY KEY);
      CREATE TABLE retired2_inbox_keys(k TEXT PRIMARY KEY, item TEXT REFERENCES retired1_inbox_items(source_key) ON DELETE CASCADE);
      INSERT INTO retired1_inbox_items VALUES('fixture'); INSERT INTO retired2_inbox_keys VALUES('fixture','fixture');
      CREATE TRIGGER retired2_fixture_fired AFTER DELETE ON retired2_inbox_keys BEGIN SELECT RAISE(ABORT,'fixture-cascade-trigger-fired'); END;`));
    const result = await backupOutcome(parent, data);
    // THE assertion (regression guard for the staged path, not a base witness): the copy is made and the trigger never fired
    expect(result.outcome, result.message).toBe("made");
  }, 120_000);
});

// W5 (one row per trigger-firing write of the staged copy before its final inspection, SITES.md): the copy of a 1.0.23-shaped folder
// also holds a trigger this build does not know, which fires on that write. Such objects leave the private copy before anything is
// written to it, so the backup is made, names the trigger and the trigger never fires (a fired one fails the copy, DATABASE_SNAPSHOT_FAILED).
// A 1.0.23 folder holds the search intents queue; this build's fresh database no longer makes it (q1025-noindex 567034ed41), so the
// fixture makes it with the text 1.0.23 used (installation-database-snapshot.ts:334); settle-copy.ts:191 still deletes its rows on such a copy.
const INTENTS_TRIGGER = `CREATE TABLE search_intents(seq INTEGER PRIMARY KEY AUTOINCREMENT, nonce INTEGER NOT NULL, rowid INTEGER, thread_key TEXT, CHECK ((rowid IS NULL) <> (thread_key IS NULL)), CHECK (thread_key IS NULL OR length(CAST(thread_key AS BLOB)) <= 72));
      INSERT INTO search_intents(nonce,rowid,thread_key) VALUES(1,NULL,'fixture');
      CREATE TRIGGER fixture_intents_fired AFTER DELETE ON search_intents BEGIN SELECT RAISE(ABORT,'fixture-trigger-fired'); END;`;
const W5_SITES: Array<{ site: string; sql: string; names: RegExp; triggers?: "this build"; memoryProof?: boolean; gone?: string }> = [
  { site: "projection drop (discardInboxProjection, its foreign-key cascade)", names: /trigger fixture_cascade_fired/,
    sql: `CREATE TABLE retired1_inbox_items(source_key TEXT PRIMARY KEY);
      CREATE TABLE fixture_cascade_child(k TEXT PRIMARY KEY, item TEXT REFERENCES retired1_inbox_items(source_key) ON DELETE CASCADE);
      INSERT INTO retired1_inbox_items VALUES('fixture'); INSERT INTO fixture_cascade_child VALUES('fixture','fixture');
      CREATE TRIGGER fixture_cascade_fired AFTER DELETE ON fixture_cascade_child BEGIN SELECT RAISE(ABORT,'fixture-trigger-fired'); END;` },
  { site: "search intents delete (settleFtsCopy)", names: /trigger fixture_intents_fired/, sql: INTENTS_TRIGGER },
  // an install with email holds this build's email_payloads table (server/email/email-store.ts), which the inspection accepts
  { site: "email rows delete (sanitizeStagedEmailRows, beforeVacuum)", names: /trigger fixture_email_fired/,
    sql: `CREATE TABLE IF NOT EXISTS email_payloads (send_id TEXT NOT NULL, part INTEGER NOT NULL, name TEXT, content_type TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(send_id, part)) WITHOUT ROWID;
      INSERT INTO email_payloads(send_id,part,name,content_type,size,sha256,data) VALUES('fixture',0,NULL,NULL,0,'0',x'');
      CREATE TRIGGER fixture_email_fired AFTER DELETE ON email_payloads BEGIN SELECT RAISE(ABORT,'fixture-trigger-fired'); END;` },
  // the other branches where the first inspection stops before it has read the whole schema and the copy still goes on (this build's
  // own trigger text, memory in the file): memory left out of the copy (1.0.22), and memory rows still to be set aside
  // memory has a column this build does not write, so it is what gets left out; the foreign trigger alone no longer refuses memory
  { site: "memory left out, search intents delete", names: /trigger fixture_intents_fired/, sql: `ALTER TABLE memory_scopes ADD COLUMN fixture_extra TEXT; ${INTENTS_TRIGGER}`, triggers: "this build", memoryProof: false,
    gone: "SELECT 1 FROM sqlite_schema WHERE name='memory_scopes'" },
  { site: "memory row set aside, search intents delete", names: /trigger fixture_intents_fired/, triggers: "this build", memoryProof: true,
    gone: "SELECT 1 FROM memory_learning_events WHERE id='e1'",
    sql: `PRAGMA foreign_keys=OFF; INSERT INTO memory_learning_events(id,scope_id,kind,created_at) VALUES('e1','scope-gone','activated',1); PRAGMA foreign_keys=ON;
      ${INTENTS_TRIGGER}` },
];

describe("GitHub #50: a foreign trigger leaves the backup copy before its first write that can fire one", () => {
  it.each(W5_SITES)("W5 $site: an unknown trigger on that write is left out by name and never fires on the copy", async ({ sql, names, triggers, memoryProof, gone }) => {
    const { parent, data, before } = folder1023(db => db.exec(sql), triggers);
    if (memoryProof !== undefined) {
      // precondition (not the witness): the branch the row names is the one the first inspection takes
      const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
      try { expect(memoryProofFailure(live) !== null).toBe(memoryProof); } finally { live.close(); }
    }
    const warn = vi.spyOn(console, "warn");
    let said = "";
    const result = await backupOutcome(parent, data).finally(() => { said = warn.mock.calls.flat().join("\n"); warn.mockRestore(); });
    // THE behavioural assertion: the backup is made (a fired trigger fails the copy) and the log names the trigger
    expect(result.outcome, result.message).toBe("made");
    expect(said).toMatch(new RegExp(`left out of the backup copy: ${names.source}`));
    const copy = new DatabaseSync(join(await restoreOutcome(parent, result.archive!, result.sha256!), "messages.db"), { readOnly: true });
    try {
      expect(rows(copy)).toBe(before);
      // the row's own branch ran: what it left out of memory is not in the copy
      if (gone) expect(copy.prepare(gone).all()).toEqual([]);
    } finally { copy.close(); }
  }, 120_000);
});

describe.skipIf(process.platform === "win32")("GitHub #50: the real server takes this build's approval trigger text", () => {
  it("W3 a start on the 1.0.23-shaped folder replaces 1.0.20's trigger text with this build's; no row changes", async () => {
    const { parent, data, before } = folder1023();
    const server = await boot(parent, data);
    expect(server.listening, `server did not listen (exited=${server.exited}). log tail:\n${server.log().slice(-3000)}`).toBe(true);
    await waitForExit(server.child, { signal: "SIGTERM" });
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      // THE behavioural assertion: on the base the start keeps 1.0.20's text (the markers match)
      for (const name of NAMES) expect(triggerSql(db, name), name).toBe(FRESH[name]);
      expect(rows(db)).toBe(before);
    } finally { db.close(); }
    // and that folder now backs up as it is
    expect((await backupOutcome(parent, data)).outcome).toBe("made");
  }, 180_000);
});

// GitHub #50, the report after 1.0.25: the owner dropped lost_and_found and was still refused, because one object Murage did not make
// refused the whole backup. Everything the inspection does not know is left out of the PRIVATE copy, named in the result and the log.
const FOREIGN: Array<{ what: string; sql: string; left: string[]; damage?: string }> = [
  { what: "a table", left: ["table fixture_notes"], sql: `CREATE TABLE fixture_notes(id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT UNIQUE); CREATE INDEX fixture_notes_t ON fixture_notes(t);
    INSERT INTO fixture_notes(t) VALUES('foreign words canary')` },
  { what: "an index on Murage's own table", left: ["index fixture_by_kind"], sql: "CREATE INDEX fixture_by_kind ON messages(kind)" },
  { what: "an index of Murage's name on another table", left: ["index messages_thread"], sql: "DROP INDEX messages_thread; CREATE INDEX messages_thread ON thread_state(thread_id)" },
  { what: "the statistics SQLite's own ANALYZE makes", left: ["table sqlite_stat1"], sql: "ANALYZE" },
  { what: "a view", left: ["view fixture_view"], sql: "CREATE VIEW fixture_view AS SELECT text FROM messages" },
  { what: "a trigger that empties the conversation", left: ["trigger fixture_wipe"],
    sql: `${"CREATE TABLE IF NOT EXISTS search_intents(seq INTEGER PRIMARY KEY AUTOINCREMENT, nonce INTEGER NOT NULL, rowid INTEGER, thread_key TEXT, CHECK ((rowid IS NULL) <> (thread_key IS NULL)), CHECK (thread_key IS NULL OR length(CAST(thread_key AS BLOB)) <= 72))"};
      INSERT INTO search_intents(nonce,rowid,thread_key) VALUES(1,NULL,'fixture');
      CREATE TRIGGER fixture_wipe AFTER DELETE ON search_intents BEGIN DELETE FROM messages; END` },
  { what: "tables that refer to each other, with a trigger", left: ["trigger fixture_child_fired", "table fixture_parent", "table fixture_child"],
    sql: `CREATE TABLE fixture_parent(k TEXT PRIMARY KEY); CREATE TABLE fixture_child(k TEXT REFERENCES fixture_parent(k) ON DELETE CASCADE);
      INSERT INTO fixture_parent VALUES('x'); INSERT INTO fixture_child VALUES('x');
      CREATE TRIGGER fixture_child_fired AFTER DELETE ON fixture_child BEGIN DELETE FROM messages; END` },
  { what: "a full-text table", left: ["table fixture_fts"], sql: "CREATE VIRTUAL TABLE fixture_fts USING fts5(t); INSERT INTO fixture_fts VALUES('foreign words canary')" },
  { what: "a table whose module is not here", left: ["table fixture_module"],
    sql: `PRAGMA writable_schema=ON; INSERT INTO sqlite_schema(type,name,tbl_name,rootpage,sql) VALUES('table','fixture_module','fixture_module',0,'CREATE VIRTUAL TABLE fixture_module USING vec0(x)'); PRAGMA writable_schema=OFF` },
  { what: "a table with a damaged page", left: ["table fixture_damaged"], damage: "fixture_damaged",
    sql: "CREATE TABLE fixture_damaged(t TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<400) INSERT INTO fixture_damaged SELECT printf('%0200d',i) FROM n" },
  { what: "an older trigger text and an unreadable row beside a table", left: ["table fixture_notes"],
    sql: `DROP TRIGGER approval_card_insert; ${OLD.approval_card_insert}; CREATE TABLE fixture_notes(t TEXT);
      INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('fixture-thread','bad',5,'user','text','t','not json')` },
];
describe("GitHub #50: an object Murage did not make never costs the whole backup", () => {
  it.each(FOREIGN)("leaves out $what, names it, keeps the live file and restores every conversation", async ({ sql, left, damage }) => {
    const { parent, data, before } = folder1023(undefined, "this build");
    const file = join(data, "messages.db"), db = new DatabaseSync(file, { defensive: false });
    let size = 0, page = 0;
    try {
      db.exec(sql); db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      if (damage) { size = Number(db.prepare("PRAGMA page_size").get()!.page_size); page = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name=?").get(damage)!.rootpage); }
    } finally { db.close(); }
    if (damage) { const bytes = readFileSync(file); bytes.fill(0xa5, (page - 1) * size, page * size); writeFileSync(file, bytes); }
    const live = readFileSync(file), archive = join(parent, "foreign.zip");
    const warn = vi.spyOn(console, "warn");
    try {
      await writeInstallationArchive(data, archive);
      for (const name of left) expect(warn.mock.calls.flat().join("\n")).toContain(`not made by Murage, left out of the backup copy: ${name}`);
    } finally { warn.mockRestore(); }
    expect(readFileSync(file).equals(live), "the live file is untouched").toBe(true);
    const { directory, manifest } = await inspectInstallationArchive(archive, parent);
    expect((manifest.skipped ?? []).filter(item => item.reason === "unrecognised").map(item => item.path)).toEqual(left.map(name => `messages.db/${name}`));
    expect(holding(directory, "foreign words canary")).toEqual([]);
    const restored = join(parent, "foreign-restored");
    const back = recoveryWorker(["restore", "--data-dir", restored, "--target", "new", "--archive", archive, "--sha256", createHash("sha256").update(readFileSync(archive)).digest("hex")]);
    expect(back, JSON.stringify(back)).toMatchObject({ ok: true });
    const copy = new DatabaseSync(join(restored, "messages.db"), { readOnly: true });
    try { inspectInstallationDatabase(copy); expect(rows(copy)).toBe(before); } finally { copy.close(); }
  }, 120_000);
});

// SQLite compares names without regard to the capitals A to Z: a table spelled IMAGE_PROMPT_BLOCKS is the one Murage reads and writes. Under
// any capitals an object of this build is never foreign: the backup is refused with its name, as in 1.0.26, and never made without it.
const respelled = (name: string, to = name.toUpperCase()) => (db: DatabaseSync) => {
  const { type, sql } = db.prepare("SELECT type,sql FROM sqlite_schema WHERE name=?").get(name) as { type: string; sql: string };
  db.exec(`DROP ${type} ${name}`); db.exec(sql.replace(name, to));
};
const PROMPT = "INSERT INTO image_prompt_blocks VALUES('p1','workspace','','fixture',1,'saved prompt',12,'x','owner',1,NULL)";
const CAPITALS: Array<{ what: string; make: (db: DatabaseSync) => void; named: string }> = [
  { what: "a table with the owner's rows", named: "table IMAGE_PROMPT_BLOCKS", make: db => { initializeImageLibrary(db); respelled("image_prompt_blocks")(db); db.exec(PROMPT); } },
  { what: "a table spelled in quotes", named: "table Image_Prompt_Blocks", make: db => { initializeImageLibrary(db); respelled("image_prompt_blocks", '"Image_Prompt_Blocks"')(db); db.exec(PROMPT); } },
  { what: "an index", named: "index MESSAGES_THREAD", make: respelled("messages_thread") },
  { what: "a trigger", named: "trigger APPROVAL_CARD_INSERT", make: respelled("approval_card_insert") },
  { what: "a trigger whose text spells its table so", named: "trigger approval_card_insert", make: db => {
    const sql = triggerSql(db, "approval_card_insert")!; db.exec("DROP TRIGGER approval_card_insert"); db.exec(sql.replace(/ ON messages/i, " ON MESSAGES")); } },
  { what: "the search index with its shadow tables", named: "table MESSAGES_FTS_data", make: db => db.exec("DROP TABLE IF EXISTS messages_fts; CREATE VIRTUAL TABLE MESSAGES_FTS USING fts5(t, tokenize='trigram', content='', contentless_delete=1, detail=none)") },
  { what: "a retired search index", named: "table MESSAGES_FTS_RETIRED_data", make: db => db.exec("CREATE VIRTUAL TABLE MESSAGES_FTS_RETIRED USING fts5(t, tokenize='trigram', content='', contentless_delete=1, detail=none)") },
  { what: "the mark of a restore under way", named: "table RESTORE_PENDING", make: db => db.exec("CREATE TABLE RESTORE_PENDING (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL)") },
  { what: "a retired Inbox table", named: "table RETIRED1_INBOX_ITEMS", make: db => db.exec("CREATE TABLE RETIRED1_INBOX_ITEMS(source_key TEXT PRIMARY KEY)") },
];
describe("GitHub #50: an object of this build under other capitals is never taken for foreign", () => {
  it.each(CAPITALS)("refuses the backup by name for $what, as 1.0.26 does", ({ make, named }) => {
    const { parent, data } = folder1023(make, "this build");
    const live = readFileSync(join(data, "messages.db")), archive = join(parent, "capitals.zip");
    const [type, name] = named.split(" ");
    expect(recoveryWorker(["backup", "--data-dir", data, "--output", archive])).toMatchObject({ ok: false, error: "DATABASE_SCHEMA_UNSUPPORTED", object: { type, name } });
    expect(existsSync(archive)).toBe(false);
    expect(readFileSync(join(data, "messages.db")).equals(live), "the live file is untouched").toBe(true);
  }, 120_000);

  it("leaves memory out whole and says so, as 1.0.26 does, for a memory table", () => {
    const { parent, data } = folder1023(respelled("memory_lessons"), "this build");
    const saved = recoveryWorker(["backup", "--data-dir", data, "--output", join(parent, "memory.zip")]);
    expect(saved, saved.error).toMatchObject({ ok: true, skipped: { count: 1, items: [{ path: `messages.db/memory/${MEMORY_LEFT_OUT_ITEM}`, reason: "unreadable" }] } });
  }, 120_000);

  // Only A to Z fold, and a space counts: these are other names to SQLite too, so Murage never reads them and its own table stays whole.
  it.each([["a space after it", "image_prompt_blocks "], ["a space before it", " image_prompt_blocks"], ["a letter outside A to Z", "image_prompt_bloc\u212as"]])(
    "leaves out a table with Murage's name and %s, and keeps Murage's own", async (_what, name) => {
      const { parent, data } = folder1023(db => { initializeImageLibrary(db); db.exec(`${PROMPT}; CREATE TABLE "${name}"(t TEXT)`); }, "this build");
      const archive = join(parent, "other-name.zip");
      await writeInstallationArchive(data, archive);
      const { directory, manifest } = await inspectInstallationArchive(archive, parent);
      expect((manifest.skipped ?? []).map(item => item.path)).toEqual(["messages.db/table (unnamed)"]);
      const copy = new DatabaseSync(join(directory, "state", "messages.db"), { readOnly: true });
      try { expect(copy.prepare("SELECT text FROM image_prompt_blocks").all()).toEqual([{ text: "saved prompt" }]); } finally { copy.close(); }
    }, 120_000);
});
