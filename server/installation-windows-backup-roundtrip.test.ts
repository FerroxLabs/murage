// WIN-BACKUP-RT-1018: the one test that takes a real encrypted backup on
// Windows all the way back. Every other Windows backup test mocks the helper
// transport, the resolver or spawn (installation-windows-backup-operations.test.ts),
// and the age round trips skip on Windows (no pin in backup-age-pins.mjs).
//
// Real here: the product's own Windows resolver (hash-pins age.exe / age-keygen.exe
// / LICENSE, held-file checks, folder ancestry), its elevation check, the native
// helper murage-backup-age.exe, the pinned age.exe, the real encrypt, readback, restore.
// Injected: ONLY the Authenticode check (a CI runner has no signed installed app),
// through the test seam in installation-backup-encryption.ts, plus a fixture
// resources folder laid out like an install.
//
// The helper refuses an elevated token (native/backup-age/transport.cpp:134, exit 72),
// as the product does for a person who started Murage with Run as administrator. The
// hosted runner's own account is an elevated administrator, so CI runs THIS file alone
// as a local standard user it creates (ci.yml, "Round trip as a standard Windows user"),
// and the first test asserts that precondition. The elevated side has its own test,
// installation-windows-backup-elevated.test.ts, in the ordinary Windows shard.
// No other Vitest process collects this file: vite.config.ts excludes it unless MURAGE_TEST_STANDARD_USER_RT=1, which
// only scripts/ci-windows-standard-user.ps1 sets, in the standard user's child. That variable only makes collection
// possible; it proves nothing about the token, so the not-elevated precondition below stays first and required.
//
// MURAGE_TEST_WIN_BACKUP_TOOLS names the folder holding murage-backup-age.exe, age.exe,
// age-keygen.exe and LICENSE (CI builds the helper and fetches the pinned age).
// MURAGE_TEST_REQUIRE_WIN_BACKUP_RT=1 turns "not configured" into a failure, so the CI
// job can never pass by skipping.
//
// Mutants: MURAGE_TEST_RT_MUTANT=<name> breaks one thing and the positive test must then fail. The normal CI
// job sets none. They are exercised by throwaway CI branches that set the variable (the workflow does not),
// one run per mutant, each expected RED for the reason named here:
//   ciphertext   flip one byte of the archive, so the genuine restore refuses it (decrypt);
//   alter        change one byte of a restored workspace file (byte compare);
//   drop         remove a restored workspace file (file set / byte compare);
//   dropgroups   remove the restored groups.json (file set; it is not a rewritten file);
//   stray        add an unexpected file to the restored tree (file set, other direction);
//   memorymeta   empty the restored memory_meta table (row compare);
//   droptrigger  drop the restored memory_receipt_flip trigger, every row still equal (schema compare);
//   appid        change only the restored PRAGMA application_id (database identity);
//   rowid        renumber one restored transcript message, every column still equal (row identity);
//   cursor       put a native resume cursor back into the restored bots.json (exact cursor check);
//   instances    empty the restored config.json instances (deep equal).
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { setWindowsBackupRuntimeTestSeam } from "./installation-backup-encryption.ts";
import { restoreEncryptedInstallationNew, writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { captureFailureSentence } from "../shared/backup-capture-failure.mjs";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation, rollbackInstallationRestore } from "./installation-restore.ts";
import { backupFixture } from "./testing/backup-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { expectRestoredByMeaning, meaningOf, seedPreservedSettings } from "./testing/restored-by-meaning.ts";
import { probePrivateStage } from "./testing/windows-private-stage-probe.ts";
import { readWindowsTokenElevation } from "./windows-token-elevation.ts";

const toolsSource = process.env.MURAGE_TEST_WIN_BACKUP_TOOLS;
const enabled = process.platform === "win32" && process.arch === "x64" && Boolean(toolsSource);
const required = process.env.MURAGE_TEST_REQUIRE_WIN_BACKUP_RT === "1";
const TOOL_FILES = ["murage-backup-age.exe", "age.exe", "age-keygen.exe", "LICENSE"];
/** By its full path: the vitest setup scrubs PATH-like state, and the token must not depend on PATH. */
const WHOAMI = "C:\\Windows\\System32\\whoami.exe";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fileHash = (path: string) => sha256(readFileSync(path));

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); setWindowsBackupRuntimeTestSeam(null); });

// The token this file runs under, read with whoami.exe by its full path: High Mandatory Level (S-1-16-12288) is an
// elevated token, Medium (S-1-16-8192) a standard one. Printed for the job log and asserted below.
let token: "elevated" | "not elevated" | "unknown" = "unknown";
beforeAll(() => {
  if (!enabled) return;
  try {
    const groups = execFileSync(WHOAMI, ["/groups"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    token = groups.includes("S-1-16-12288") ? "elevated" : groups.includes("S-1-16-8192") ? "not elevated" : "unknown";
    console.info(`WINRT_TOKEN_ELEVATED=${token === "elevated"} (${token}; whoami.exe: High S-1-16-12288 ${groups.includes("S-1-16-12288") ? "present" : "absent"}, Medium S-1-16-8192 ${groups.includes("S-1-16-8192") ? "present" : "absent"}; product check says ${String(readWindowsTokenElevation())})`);
  } catch (error) { console.info(`WINRT_TOKEN_ELEVATED=unknown (${String(error)})`); }
});

function install() {
  const original = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-win-rt-")));
  const root = join(dirname(original), original.slice(dirname(original).length + 1).toLowerCase());
  if (original !== root) renameSync(original, root);
  roots.push(root);
  const app = join(root, "installed"), resources = join(app, "resources"), tools = join(resources, "backup-tools", "x64");
  mkdirSync(tools, { recursive: true });
  writeFileSync(join(app, "Murage.exe"), Buffer.from("MZ murage fixture executable\n"));
  for (const file of TOOL_FILES) copyFileSync(join(toolsSource!, file), join(tools, file));
  setWindowsBackupRuntimeTestSeam({
    host: { resourcesPath: resources, currentExecutable: join(app, "Murage.exe") },
  });
  const keygen = join(tools, "age-keygen.exe");
  const identity = execFileSync(keygen, [], { windowsHide: true, encoding: "utf8", env: { PATH: "" }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4096 });
  const recipient = execFileSync(keygen, ["-y"], { windowsHide: true, input: identity, encoding: "utf8", env: { PATH: "" }, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 4096 }).trim();
  return { root, age: join(tools, "age.exe"), identity, recipient };
}

async function backUp(seed?: (db: DatabaseSync) => void) {
  expect(token, "precondition: a standard (not elevated) Windows token").toBe("not elevated");
  const rig = install();
  const fixture = backupFixture(); roots.push(fixture.parent);
  const live = Buffer.concat([Buffer.from("# Deal desk - do not lose this\n"), Buffer.from("0123456789abcdef".repeat(4096))]);
  mkdirSync(join(fixture.data, "workspaces"), { recursive: true });
  writeFileSync(join(fixture.data, "workspaces", "live-deal.md"), live);
  seedPreservedSettings(fixture.data, fixture.db);
  seed?.(fixture.db);
  fixture.db.close();
  const destination = join(fixture.parent, "backups"); mkdirSync(destination);
  const options = { ageExecutable: rig.age, identity: rig.identity, recipient: rig.recipient,
    selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } as const };
  const written = await writeEncryptedInstallationBackup(fixture.data, join(destination, "backup.age"), options);
  return { rig, fixture, options, written, live };
}

describe("Windows: a real encrypted backup restores, byte for byte where it must and by meaning where restore rewrites", () => {
  it.skipIf(!required)("is configured on the CI runner (cannot pass by skipping)", () => {
    expect(enabled).toBe(true);
  });

  it.skipIf(!required)("runs as a standard Windows user, not elevated (precondition: the helper refuses an elevated token)", () => {
    expect(token, "whoami.exe shows a Medium, not a High, mandatory level").toBe("not elevated");
    expect(readWindowsTokenElevation(), "the product's own elevation check agrees").toBe(false);
  });

  it.skipIf(!enabled)("control for the elevated test: the same private-stage request from a standard user is admitted and the protocol completes", { timeout: 120_000 }, async () => {
    expect(token, "the control runs only on a standard user's token").toBe("not elevated");
    const probe = await probePrivateStage(toolsSource!, roots);
    console.info(`WINRT_STANDARD_PRIVATE_STAGE admitted=${probe.admitted} prepared=${probe.prepared} exit=${String(probe.exitCode)} toolStep=${String(probe.toolStep)} code=${probe.code}`);
    expect({ admitted: probe.admitted, prepared: probe.prepared, code: probe.code }, "admitted: the request itself is valid, so the elevated test's exit 72 is the token").toEqual({ admitted: true, prepared: true, code: "none" });
  });

  it("writes a deep encrypted backup or names the folder length", async () => {
    const rig = install(), f = backupFixture(); roots.push(f.parent); f.db.close();
    const folder = join(f.parent, "a".repeat(140), "b".repeat(140));
    mkdirSync(folder, { recursive: true });
    const output = join(folder, "copy.age");
    const result = await writeEncryptedInstallationBackup(f.data, output, {
      ageExecutable: rig.age, identity: rig.identity, recipient: rig.recipient,
      selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" },
    }).catch(error => error);
    if (result.code) {
      expect(captureFailureSentence({ stage: "capture", code: result.code })).toMatch(/folder.*too long.*shorter/i);
      expect(existsSync(output)).toBe(false);
    } else expect(fileHash(output)).toBe(result.sha256);
    expect(readFileSync(join(f.data, "workspaces", "report.md"), "utf8")).toBe("# Saved output\n");
  });

  it.each([450, 3500])("keeps the original when Windows holds its folder for %i ms", async duration => {
    const f = backupFixture(); roots.push(f.parent); f.db.close();
    const archive = join(f.parent, "copy.zip"), target = join(f.parent, "current");
    const { sha256 } = await writeInstallationArchive(f.data, archive);
    mkdirSync(target);
    writeFileSync(join(target, "original.txt"), "original data");
    let closed: Promise<unknown> | undefined, started = 0;
    const result = await restoreInstallation(target, archive, sha256, { checkpoint: async phase => {
      if (phase !== "prepared") return;
      // A Windows process holds its working directory against rename until it exits.
      const child = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setTimeout(() => {}, " + duration + ")"],
        { cwd: target, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      closed = once(child, "close");
      await once(child.stdout, "data");
      started = performance.now();
    } }).catch(error => error);
    const elapsed = performance.now() - started;
    await closed;
    expect(started).toBeGreaterThan(0);
    if (duration === 450) {
      expect(result.status).toBe("restored-review-required");
      expect(elapsed).toBeGreaterThanOrEqual(350);
    } else {
      expect(result.code).toBe("RESTORE_FOLDER_BUSY_UNDO");
      expect(elapsed).toBeGreaterThanOrEqual(1900);
      expect(elapsed).toBeLessThan(duration);
    }
    expect(rollbackInstallationRestore(target).status).toBe("rolled-back");
    expect(readFileSync(join(target, "original.txt"), "utf8")).toBe("original data");
  });

  it.skipIf(!enabled)("encrypts with the pinned age.exe through the native helper, restores to a new location, and the restored tree is exactly what restore must produce", { timeout: 300_000 }, async () => {
    const { fixture, options, written, live } = await backUp();
    const meaning = meaningOf(fixture.data);
    const sourceHashes = new Map(meaning.files.map(file => [file, fileHash(join(fixture.data, file))]));
    expect(sourceHashes.get("workspaces/live-deal.md")).toBe(sha256(live));
    // The helper and age.exe really ran: the archive on disk is age's own format, is not the plaintext, and its hash is the receipt's.
    const archive = readFileSync(written.path);
    expect(archive.subarray(0, 21).toString("latin1"), "age.exe wrote an age archive").toBe("age-encryption.org/v1");
    expect(archive.includes(Buffer.from("Deal desk - do not lose this")), "the archive does not hold the plaintext").toBe(false);
    expect(sha256(archive), "the receipt hash is the archive's hash").toBe(written.sha256);
    const mutant = process.env.MURAGE_TEST_RT_MUTANT;
    if (mutant) console.info(`WINRT_MUTANT=${mutant}`);
    if (mutant === "ciphertext") {
      const bytes = readFileSync(written.path); bytes[Math.floor(bytes.length / 2)] ^= 0xff; writeFileSync(written.path, bytes);
    }
    const target = join(fixture.parent, "restored-installation");
    const result = await restoreEncryptedInstallationNew(target, written.path, mutant === "ciphertext" ? sha256(readFileSync(written.path)) : written.sha256, options);
    expect(result.status, "the restore reports success").toBe("restored-review-required");
    expect(result.encryptedSha256, "the restore read the archive that was written").toBe(written.sha256);
    // Post-restore mutants: each damages the restored tree in one way the strict comparison must notice.
    const live2 = join(target, "workspaces", "live-deal.md");
    if (mutant === "alter") { const bytes = readFileSync(live2); bytes[bytes.length - 1] ^= 0x01; writeFileSync(live2, bytes); }
    if (mutant === "drop") rmSync(live2);
    if (mutant === "dropgroups") rmSync(join(target, "groups.json"));
    if (mutant === "stray") writeFileSync(join(target, "stray.txt"), "not from the backup\n");
    if (mutant === "memorymeta") { const db = new DatabaseSync(join(target, "messages.db")); try { db.exec("DELETE FROM memory_meta"); } finally { db.close(); } }
    if (mutant === "droptrigger") { const db = new DatabaseSync(join(target, "messages.db")); try { db.exec("DROP TRIGGER memory_receipt_flip"); } finally { db.close(); } }
    if (mutant === "appid") { const db = new DatabaseSync(join(target, "messages.db")); try { db.exec("PRAGMA application_id = 1297237829"); } finally { db.close(); } }
    if (mutant === "rowid") { const db = new DatabaseSync(join(target, "messages.db")); try { db.exec("UPDATE messages SET rowid = 98 WHERE rowid = 97"); } finally { db.close(); } }
    if (mutant === "cursor") {
      const file = join(target, "bots.json"), bots = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
      bots[0].resumeCursors = { fixture: "native-cursor" }; writeFileSync(file, JSON.stringify(bots) + "\n");
    }
    if (mutant === "instances") {
      const file = join(target, "config.json"), config = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      config.instances = {}; writeFileSync(file, JSON.stringify(config) + "\n");
    }
    // Default-strict: every file not named as rewritten is byte-equal; the rewritten documents, every database
    // table and the two marker files are compared in full against the expected form (see restored-by-meaning.ts).
    expectRestoredByMeaning(meaning, fixture.data, target, result, file => {
      expect(fileHash(join(target, file)), `${file} did not come back byte for byte`).toBe(sourceHashes.get(file));
    });
    expect(readFileSync(live2).equals(live)).toBe(true);
  });

  it.skipIf(!enabled)("a source that already holds a search owner row (restored once, not reopened) gets it replaced by a fresh one, and the restored tree is otherwise exactly what restore must produce", { timeout: 300_000 }, async () => {
    const sourceOwner = randomUUID();
    const { fixture, options, written } = await backUp(db => { db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES('search_owner',?,0,0)").run(sourceOwner); });
    const meaning = meaningOf(fixture.data);
    expect(meaning.tables.transcript_index_state.filter(row => row.name === "search_owner"), "precondition: the source carries its own search owner").toEqual([{ name: "search_owner", done: sourceOwner, cursor: 0, skipped: 0 }]);
    const sourceHashes = new Map(meaning.files.map(file => [file, fileHash(join(fixture.data, file))]));
    const target = join(fixture.parent, "restored-installation");
    const result = await restoreEncryptedInstallationNew(target, written.path, written.sha256, options);
    expect(result.status, "the restore reports success").toBe("restored-review-required");
    expectRestoredByMeaning(meaning, fixture.data, target, result, file => {
      expect(fileHash(join(target, file)), `${file} did not come back byte for byte`).toBe(sourceHashes.get(file));
    });
  });

  it.skipIf(!enabled)("refuses a backup with one corrupted ciphertext byte and restores nothing", { timeout: 300_000 }, async () => {
    const { fixture, options, written } = await backUp();
    const bytes = readFileSync(written.path); bytes[Math.floor(bytes.length / 2)] ^= 0xff; writeFileSync(written.path, bytes);
    const target = join(fixture.parent, "restored-installation");
    // The caller passes the corrupted file's own hash, so the archive-hash gate passes and the refusal must come from the real decrypt.
    const refusal = await restoreEncryptedInstallationNew(target, written.path, sha256(bytes), options).then(() => null, (error: unknown) => error as { code?: unknown });
    expect(refusal, "a corrupted archive must be refused").not.toBeNull();
    expect(refusal!.code, "refused by the decrypt (age.exe exited non-zero), as in installation-backup-encryption.test.ts:19").toBe("AGE_PROCESS_FAILED");
    expect(() => lstatSync(target)).toThrow();
  });

  // SH01 (MAIN-RULING :21189, :22188 term 3): the same real path over a folder an older release left behind. The folder holds an
  // older text for a trigger and an index this build makes on its own table (the shape of gh50-backup-1024.test.ts W6, outside the
  // 1.0.20 hashes). Before the SH01 fix (cfd7934ad2) the backup is refused DATABASE_SCHEMA_UNSUPPORTED; now the helper and age.exe
  // write it, it restores, the restored file holds this build's text and every row, and the live folder keeps its own text.
  it.skipIf(!enabled)("SH01 an upgraded folder holding an older trigger and index text backs up through the helper and restores with this build's text", { timeout: 300_000 }, async () => {
    expect(token, "precondition: a standard (not elevated) Windows token").toBe("not elevated");
    const rig = install();
    const fixture = backupFixture(); roots.push(fixture.parent);
    const sql = (db: DatabaseSync, type: string, name: string) => (db.prepare("SELECT sql FROM sqlite_schema WHERE type=? AND name=?").get(type, name) as { sql: string } | undefined)?.sql;
    const rows = (db: DatabaseSync) => JSON.stringify(db.prepare("SELECT thread_id,id,json FROM messages ORDER BY thread_id,id").all());
    const fresh = { trigger: sql(fixture.db, "trigger", "approval_card_insert")!, index: sql(fixture.db, "index", "messages_thread")! };
    fixture.db.exec("DROP TRIGGER approval_card_insert");
    fixture.db.exec(fresh.trigger.replace(/\bBEGIN\b/, "BEGIN /* an older release's text */"));
    fixture.db.exec("DROP INDEX messages_thread; CREATE INDEX messages_thread ON messages(thread_id,at)");
    const older = { trigger: sql(fixture.db, "trigger", "approval_card_insert")!, index: sql(fixture.db, "index", "messages_thread")! };
    // precondition (not the witness): both texts really are older than this build's
    expect(older.trigger).not.toBe(fresh.trigger); expect(older.index).not.toBe(fresh.index);
    fixture.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = rows(fixture.db);
    fixture.db.close();
    const destination = join(fixture.parent, "backups"); mkdirSync(destination);
    const options = { ageExecutable: rig.age, identity: rig.identity, recipient: rig.recipient,
      selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } as const };
    const outcome = await writeEncryptedInstallationBackup(fixture.data, join(destination, "backup.age"), options)
      .then(written => ({ code: "made", written }), (error: { code?: unknown }) => ({ code: String(error?.code ?? error), written: null }));
    // THE behavioural assertion: before the fix the backup is refused DATABASE_SCHEMA_UNSUPPORTED (the older trigger or index)
    expect(outcome.code, "the backup of an upgraded folder is made through the helper").toBe("made");
    const written = outcome.written!;
    expect(readFileSync(written.path).subarray(0, 21).toString("latin1"), "age.exe wrote an age archive").toBe("age-encryption.org/v1");
    const live = new DatabaseSync(join(fixture.data, "messages.db"));
    try {
      expect(sql(live, "trigger", "approval_card_insert"), "the live folder keeps its own trigger text").toBe(older.trigger);
      expect(sql(live, "index", "messages_thread"), "the live folder keeps its own index text").toBe(older.index);
      expect(rows(live)).toBe(before);
    } finally { live.close(); }
    const target = join(fixture.parent, "restored-installation");
    const result = await restoreEncryptedInstallationNew(target, written.path, written.sha256, options);
    expect(result.status, "the restore reports success").toBe("restored-review-required");
    const restored = new DatabaseSync(join(target, "messages.db"));
    try {
      expect(sql(restored, "trigger", "approval_card_insert"), "the restored file holds this build's trigger text").toBe(fresh.trigger);
      expect(sql(restored, "index", "messages_thread"), "the restored file holds this build's index text").toBe(fresh.index);
      expect(rows(restored), "every row came back").toBe(before);
    } finally { restored.close(); }
  });

  // GitHub #50: messages.db also holds tables Murage did not make (a SQLite recovery's and another tool's). Every other Windows test of
  // this uses a stand-in for age.exe or no encryption. Before 1.0.27 the backup was refused DATABASE_SCHEMA_UNSUPPORTED (fixture_notes).
  it.skipIf(!enabled)("a database with foreign tables backs up through the helper without them, says so, and every row of Murage's own comes back", { timeout: 300_000 }, async () => {
    const foreign = ["fixture_notes", "lost_and_found"], words = "Foreign words canary 5W2D";
    const { fixture, options, written } = await backUp(db => { db.exec(`CREATE TABLE fixture_notes(id INTEGER PRIMARY KEY, t TEXT); INSERT INTO fixture_notes(t) VALUES('${words}'),('second note');
      CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0, c1, c2); INSERT INTO lost_and_found VALUES(0, 7, 3, 1, '${words}', x'0001ff', NULL);`); });
    expect(readFileSync(written.path).subarray(0, 21).toString("latin1"), "age.exe wrote an age archive").toBe("age-encryption.org/v1");
    expect(JSON.stringify(written.skipped), "the backup names what it left out").toContain("messages.db/table fixture_notes");
    const meaning = meaningOf(fixture.data);
    expect(foreign.map(name => meaning.tables[name]?.length), "the live database keeps the foreign tables and their rows").toEqual([2, 1]);
    // What must come back: everything of the live folder except those two tables. Compared in full, every table and every row.
    for (const name of foreign) delete meaning.tables[name];
    meaning.schema.objects = meaning.schema.objects.filter(object => !foreign.includes(object.name));
    const target = join(fixture.parent, "restored-installation");
    const result = await restoreEncryptedInstallationNew(target, written.path, written.sha256, options);
    expect(result.status, "the restore reports success").toBe("restored-review-required");
    expectRestoredByMeaning(meaning, fixture.data, target, result, file => {
      expect(fileHash(join(target, file)), `${file} did not come back byte for byte`).toBe(fileHash(join(fixture.data, file)));
    });
    expect(readFileSync(join(target, "messages.db")).includes(words), "no foreign words in the restored file").toBe(false);
    console.info(`WINRT_FOREIGN tables=${Object.keys(meaning.tables).length} rows=${Object.values(meaning.tables).reduce((n, rows) => n + rows.length, 0)} skipped=${JSON.stringify(written.skipped)}`);
  });

  // SH08 (MAIN-RULING :22500): a data folder whose parent path is 112 characters. The backup's private stage sits 165 characters below that parent
  // (.murage-backup-work\<32 hex>\run-<pid>-XXXXXX\.murage-state-snapshot-XXXXXX\state\.murage-database-snapshot-XXXXXX\
  // messages.db-settle-journal), so its SQLite files pass Windows MAX_PATH (259) once the parent is over 94. Before the fix SQLite could not
  // create them and the backup stopped DATABASE_SNAPSHOT_FAILED; now SQLite gets their verbatim form (sqlite-open.ts sqliteFilePath). Two folders
  // node's mkdtemp makes plain also pass CreateDirectoryW's 248: the readback's <run>\.murage-backup-<uuid>\.murage-archive-inspection-XXXXXX
  // (parent + 156, past 92) and, at 112, the database copy's scratch (parent + 139, past 108); now they are made verbatim (mkdtempLongSync).
  // The helper and age.exe write the backup, and it restores into a folder under the same parent. 112, not more: the shipped native helper makes its
  // readback folder <run>\.murage-backup-<uuid>\authenticated.zip with plain paths (native/backup-age/transport.cpp:100/:145), which
  // passes MAX_PATH once the parent is over about 119 (a 5-digit pid); that limit is the helper's, open in SH08 until the helper is rebuilt.
  it.skipIf(!enabled)("SH08 a data folder under a 112-character parent path backs up through the helper and restores", { timeout: 300_000 }, async () => {
    expect(token, "precondition: a standard (not elevated) Windows token").toBe("not elevated");
    const rig = install();
    // rooted in the profile folder, not tmpdir() (the test runner's own temp folder can be 75 characters, more than the 112 leave room for)
    const short = realpathSync.native(mkdtempSync(join(homedir(), "mrt-"))); roots.push(short);
    // backupFixture() names its parent "murage-encrypted-backup-test-XXXXXX" (35 characters, 36 with its separator) inside tmpdir(): made long for it
    const long = join(short, "p".repeat(112 - 36 - 1 - short.length)); mkdirSync(long);
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    let fixture: ReturnType<typeof backupFixture>;
    try { process.env.TEMP = long; process.env.TMP = long; fixture = backupFixture(); }
    finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
    // precondition (not the witness): the parent is 112 characters, so the stage's deepest SQLite file is past MAX_PATH and both folders past 248
    expect(fixture.parent.length, "the data folder's parent path is 112 characters").toBe(112);
    expect(dirname(fixture.data), "the data folder sits directly under it").toBe(fixture.parent);
    expect(fixture.parent.length + 165, "the stage's deepest SQLite file is past MAX_PATH").toBeGreaterThan(259);
    expect(fixture.parent.length + 139, "the database copy's scratch folder is past CreateDirectoryW's 248").toBeGreaterThan(248);
    fixture.db.close();
    const destination = join(short, "backups"); mkdirSync(destination);
    const options = { ageExecutable: rig.age, identity: rig.identity, recipient: rig.recipient,
      selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } as const };
    const outcome = await writeEncryptedInstallationBackup(fixture.data, join(destination, "backup.age"), options)
      .then(written => ({ code: "made", written }), (error: { code?: unknown }) => ({ code: String(error?.code ?? error), written: null }));
    // THE behavioural assertion: before the fix the backup is refused, DATABASE_SNAPSHOT_FAILED (SQLite cannot create the stage's files) and,
    // past that, AGE_PROCESS_FAILED (the readback's inspection folder cannot be made)
    expect(outcome.code, "the backup of a data folder under a long parent path is made through the helper").toBe("made");
    const written = outcome.written!;
    expect(readFileSync(written.path).subarray(0, 21).toString("latin1"), "age.exe wrote an age archive").toBe("age-encryption.org/v1");
    const target = join(fixture.parent, "restored-installation");
    const result = await restoreEncryptedInstallationNew(target, written.path, written.sha256, options);
    expect(result.status, "the restore under the same long parent reports success").toBe("restored-review-required");
    const restored = new DatabaseSync(join(target, "messages.db"));
    try {
      expect((restored.prepare("SELECT text FROM messages WHERE id='message'").get() as { text: string } | undefined)?.text, "the conversation came back").toBe("WAL-visible transcript");
    } finally { restored.close(); }
  });
});
