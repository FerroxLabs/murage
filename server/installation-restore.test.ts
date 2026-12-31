import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, renameSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation, rollbackInstallationRestore } from "./installation-restore.ts";
import { acquireDataDirLease, currentDataDirLeaseEpoch, dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
import { assertRestoreReviewed } from "../electron/restore-review.mjs";
import { initializeMessageTables } from "./message-tables.ts";
import { FORGET_STAMP_KEY } from "./memory/forget-stamp.ts";
import { LEGACY_FORGET_PASS } from "./memory/legacy-forget-keys.ts";
import { forgottenLineKeys } from "./memory/line-keys.ts";
import { keepLineForgetRequester } from "./memory/restore.ts";
import { migrateMemorySchema } from "./memory/schema.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { notebookRoot } from "./workspace.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
async function fixture(subject?: string, settingsDefaultMode?: string) {
  const root = mkdtempSync(join(tmpdir(), "murage-restore-transaction-")); roots.push(root);
  const source = join(root, "source"), target = join(root, "target"), archive = join(root, "backup.zip");
  mkdirSync(source); mkdirSync(target);
  writeFileSync(join(source, "bots.json"), "[]");
  writeFileSync(join(source, "groups.json"), "[]");
  writeFileSync(join(target, "original.txt"), "original installation bytes");
  if (subject) writeFileSync(join(source, "config.json"), JSON.stringify({ profile: { name: "Fixture", subject }, settingsDefaultMode }));
  const backup = await writeInstallationArchive(source, archive);
  return { root, source, target, archive, sha: backup.sha256 };
}
function crash(f: Awaited<ReturnType<typeof fixture>>, operation: "restore" | "rollback", phase: string) {
  const module = new URL("./installation-restore.ts", import.meta.url).href;
  const source = `import { restoreInstallation, rollbackInstallationRestore } from ${JSON.stringify(module)};
    const checkpoint = phase => { if (phase === ${JSON.stringify(phase)}) process.exit(42); };
    ${operation === "restore" ? `await restoreInstallation(${JSON.stringify(f.target)}, ${JSON.stringify(f.archive)}, ${JSON.stringify(f.sha)}, { checkpoint });` : `rollbackInstallationRestore(${JSON.stringify(f.target)}, { checkpoint });`}`;
  let failure: any;
  try { execFileSync(process.execPath, ["--input-type=module", "-e", source], { windowsHide: true, timeout: 20_000, stdio: "pipe", env: { PATH: dirname(process.execPath), HOME: f.root, USERPROFILE: f.root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } }); }
  catch (error) { failure = error; }
  expect(failure?.status, String(failure?.stderr)).toBe(42);
}
function originalIntact(f: Awaited<ReturnType<typeof fixture>>) {
  expect(readFileSync(join(f.target, "original.txt"), "utf8")).toBe("original installation bytes");
  expect(() => assertRestoreReviewed(f.target)).not.toThrow();
}

it("binds restore to the inspected hash and leaves original bytes intact on mismatch", async () => {
  const f = await fixture();
  await expect(restoreInstallation(f.target, f.archive, "0".repeat(64))).rejects.toMatchObject({ code: "ARCHIVE_HASH_CHANGED" });
  originalIntact(f);
});

it("preserves the owner subject through a portable backup and restore", async () => {
  const subject = randomUUID();
  const f = await fixture(subject);
  await restoreInstallation(f.target, f.archive, f.sha);
  const restored = JSON.parse(readFileSync(join(f.target, "config.json"), "utf8"));
  expect(restored.profile?.subject === subject).toBe(true);
});

it.each(["simple", "advanced"])("restores the saved %s settings view", async mode => {
  const f = await fixture(randomUUID(), mode);
  await restoreInstallation(f.target, f.archive, f.sha);
  expect(JSON.parse(readFileSync(join(f.target, "config.json"), "utf8")).settingsDefaultMode).toBe(mode);
});

it("requires a new target when requested, preserving default restore behavior", async () => {
  const f = await fixture();
  await expect(restoreInstallation(f.target, f.archive, f.sha, { requireNew: true })).rejects.toMatchObject({ code: "RESTORE_NEW_TARGET_REQUIRED" });
  originalIntact(f);
  const result = await restoreInstallation(join(f.root,"new-target"), f.archive, f.sha, { requireNew: true });
  expect(result.previousDataDir).toBeNull();
  expect(result.activationAvailable).toBe(false);
});

it("refuses a live installation owner before replacing its state", async () => {
  const f = await fixture();
  const file = join(f.target, "messages.db");
  const seed = new DatabaseSync(file);
  try {
    initializeMessageTables(seed);
    migrateMemorySchema(seed);
    seed.exec("INSERT INTO memory_scopes VALUES('scope','bot','fixture','[]',0)");
    seed.prepare("INSERT INTO memory_scope_bindings VALUES('memory-revocation:fixture','scope','system','memory-revocation',0,'granted',?)")
      .run(JSON.stringify({ phases: ["imports"], imports: { id: "source" } }));
  } finally { seed.close(); }
  const legacyState = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(`SELECT deletion_epoch AS epoch, json_extract(intent,'$.imports.keys') AS keyed
        FROM memory_meta, memory_scope_bindings WHERE memory_meta.id=1 AND memory_scope_bindings.id='memory-revocation:fixture'`).get();
    } finally { db.close(); }
  };
  const lease = acquireDataDirLease(f.target);
  try {
    await expect(restoreInstallation(f.target, f.archive, f.sha)).rejects.toMatchObject({ code: "LEASE_BUSY" });
    originalIntact(f);
    expect(legacyState()).toEqual({ epoch: 0, keyed: null });
  } finally { lease.release(); }

  const leased: boolean[] = [];
  const previousStep = LEGACY_FORGET_PASS.step;
  LEGACY_FORGET_PASS.step = phase => {
    if (phase === "begin" || phase === "commit") leased.push(currentDataDirLeaseEpoch(f.target) !== null);
  };
  try {
    await expect(restoreInstallation(f.target, f.archive, f.sha, { checkpoint: phase => {
      if (phase === "prepared") throw new Error("fixture cut before switch");
    } })).rejects.toMatchObject({ code: "RESTORE_INTERRUPTED_REQUIRES_ROLLBACK" });
    expect(leased).toEqual([true, true]);
    expect(legacyState()).toEqual({ epoch: 1, keyed: 1 });
    expect(currentDataDirLeaseEpoch(f.target)).toBeNull();
  } finally { LEGACY_FORGET_PASS.step = previousStep; }
});

it("retains the original and keeps a successful restore inactive, then undoes it without deleting either", async () => {
  const f = await fixture();
  const result = await restoreInstallation(f.target, f.archive, f.sha);
  expect(result.activationAvailable).toBe(false);
  expect(readFileSync(join(result.previousDataDir!, "original.txt"), "utf8")).toBe("original installation bytes");
  expect(() => assertRestoreReviewed(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_REVIEW_REQUIRED" }));
  const rollback = rollbackInstallationRestore(f.target);
  originalIntact(f);
  expect(existsSync(join(rollback.retainedCandidate!, "bots.json"))).toBe(true);
});

// A virus scanner or indexer reading a just-written file makes Windows refuse one rename with EPERM; the same rename succeeds a moment
// later. The real restore and Undo run in their own process, where every rename of the transaction is refused once. Off Windows only the
// retry itself (renameWithRetry) is told it runs there; everything else stays this computer's own.
// The fifth rename, of an Undo that removes a damaged original, is in memory/undo-carry-ledgers.test.ts (WINDOWS HELD).
it.each([
  ["a restore", "restored-review-required", ["candidate", "previous", "target", "receipt.json"]],
  ["an Undo", "rolled-back", ["restore.json", "retained", "target", "rolled-back"]],
])("Windows: a rename refused for a moment does not stop %s", async (operation, outcome, refused) => {
  const f = await fixture();
  if (operation === "an Undo") await restoreInstallation(f.target, f.archive, f.sha);
  const module = new URL("./installation-restore.ts", import.meta.url).href;
  const source = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync, refused = [], real = process.platform;
    Object.defineProperty(process, "platform", { get: () => new Error().stack.includes("renameWithRetry") ? "win32" : real });
    fs.renameSync = (from, to) => {
      const step = /\\.(candidate|previous|retained|receipt\\.json|rolled-back)$/.exec(to)?.[1] ?? (/(^|[\\\\/])target$/i.test(to) ? "target" : /\\.receipt\\.json$/.test(from) ? "restore.json" : null);
      if (step && !refused.includes(step)) { refused.push(step); throw Object.assign(new Error("held"), { code: "EPERM" }); }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const { restoreInstallation, rollbackInstallationRestore } = await import(${JSON.stringify(module)});
    let outcome;
    try { outcome = (${operation === "a restore" ? `await restoreInstallation(${JSON.stringify(f.target)}, ${JSON.stringify(f.archive)}, ${JSON.stringify(f.sha)})` : `rollbackInstallationRestore(${JSON.stringify(f.target)})`}).status; }
    catch (error) { outcome = error.code; }
    fs.writeSync(1, JSON.stringify({ outcome, refused }));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", source], { windowsHide: true, timeout: 20_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: dirname(process.execPath), HOME: f.root, USERPROFILE: f.root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
  expect(JSON.parse(out)).toEqual({ outcome, refused });
  if (operation === "an Undo") originalIntact(f);
});

it.each(["prepared", "original-renamed", "original-moved", "candidate-renamed", "candidate-installed"])("recovers after actual process exit at restore %s", async phase => {
  const f = await fixture(); crash(f, "restore", phase);
  expect(() => assertRestoreReviewed(f.target)).toThrow();
  const result = rollbackInstallationRestore(f.target);
  originalIntact(f);
  expect(existsSync(join(result.retainedCandidate!, "bots.json"))).toBe(true);
});

it("restores and undoes a previously absent installation while retaining the candidate", async () => {
  const f = await fixture();
  f.target = join(f.root, "fresh");
  const result = await restoreInstallation(f.target, f.archive, f.sha, { requireNew: true });
  expect(result.previousDataDir).toBeNull();
  // A separate installation: only the desktop Undo, after carrying its Forgets into the original, may undo it (MC63).
  expect(() => rollbackInstallationRestore(f.target)).toThrowError(expect.objectContaining({ code: "SEPARATE_RESTORE_UNDO_IN_MURAGE" }));
  expect(existsSync(join(f.target, "bots.json"))).toBe(true);
  const rollback = rollbackInstallationRestore(f.target, { forgetsCarried: true });
  expect(existsSync(f.target)).toBe(false);
  expect(existsSync(join(rollback.retainedCandidate!, "bots.json"))).toBe(true);
  expect(() => assertRestoreReviewed(f.target)).not.toThrow();
});

it("refuses a substituted original directory and preserves both copies for investigation", async () => {
  const f = await fixture();
  const result = await restoreInstallation(f.target, f.archive, f.sha);
  const saved = join(f.root, "saved-original");
  renameSync(result.previousDataDir!, saved);
  mkdirSync(result.previousDataDir!);
  writeFileSync(join(result.previousDataDir!, "unrelated.txt"), "not the original");
  expect(() => rollbackInstallationRestore(f.target)).toThrowError(expect.objectContaining({ code: "RESTORE_ORIGINAL_IDENTITY_CHANGED" }));
  expect(readFileSync(join(saved, "original.txt"), "utf8")).toBe("original installation bytes");
  expect(readFileSync(join(result.previousDataDir!, "unrelated.txt"), "utf8")).toBe("not the original");
  expect(() => assertRestoreReviewed(f.target)).toThrow();
});

it("rejects home and working-tree roots before inspecting or changing them", async () => {
  const f = await fixture();
  for (const target of [homedir(), process.cwd()]) {
    await expect(restoreInstallation(target, f.archive, f.sha)).rejects.toMatchObject({ code: "BROAD_RESTORE_TARGET_REFUSED" });
  }
});

it("rejects a canonical working directory reached through an alias before reading an archive", async () => {
  const root = mkdtempSync(join(tmpdir(), "murage-restore-cwd-alias-")); roots.push(root);
  const working = join(root, "working"), alias = join(root, "alias");
  mkdirSync(working);
  writeFileSync(join(working, "keep.txt"), "untouched");
  symlinkSync(working, alias, process.platform === "win32" ? "junction" : "dir");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(alias);
  try {
    // No valid archive exists: a regressed guard cannot replace even this
    // owned fixture while the assertion checks the preflight refusal.
    await expect(restoreInstallation(working, join(root, "absent.zip"), "a".repeat(64)))
      .rejects.toMatchObject({ code: "BROAD_RESTORE_TARGET_REFUSED" });
    expect(readFileSync(join(working, "keep.txt"), "utf8")).toBe("untouched");
    expect(existsSync(`${dataDirLeasePaths(working).leasePath}.restore.json`)).toBe(false);
  } finally { cwd.mockRestore(); }
});

it("rejects malformed external journals without changing the installation", async () => {
  const f = await fixture();
  const journal = `${dataDirLeasePaths(f.target).leasePath}.restore.json`;
  writeFileSync(journal, JSON.stringify({ version: 1, id: "../../outside" }));
  expect(() => rollbackInstallationRestore(f.target)).toThrowError(expect.objectContaining({ code: "INVALID_RESTORE_JOURNAL" }));
  expect(readFileSync(join(f.target, "original.txt"), "utf8")).toBe("original installation bytes");
  expect(existsSync(journal)).toBe(true);
});

it("the actual harness refuses to initialize an absent root during interrupted rollback", async () => {
  const f = await fixture(); await restoreInstallation(f.target, f.archive, f.sha);
  crash(f, "rollback", "candidate-retained");
  expect(existsSync(f.target)).toBe(false);
  let failure: any;
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], { windowsHide: true, timeout: 20_000, stdio: "pipe", env: { PATH: dirname(process.execPath), HOME: f.root, USERPROFILE: f.root, MURAGE_DATA_DIR: f.target, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
  } catch (error) { failure = error; }
  expect(failure?.status, String(failure?.stderr)).toBe(1);
  expect(String(failure.stderr)).toContain("RESTORE_REVIEW_REQUIRED");
  expect(existsSync(f.target)).toBe(false);
  rollbackInstallationRestore(f.target);
  originalIntact(f);
});

it.each(["rollback-started", "candidate-retained", "original-restored"])("retries rollback after actual process exit at %s", async phase => {
  const f = await fixture(); await restoreInstallation(f.target, f.archive, f.sha);
  crash(f, "rollback", phase);
  expect(() => assertRestoreReviewed(f.target)).toThrow();
  const result = rollbackInstallationRestore(f.target);
  originalIntact(f);
  expect(existsSync(join(result.retainedCandidate!, "bots.json"))).toBe(true);
});

// D17 uses the same exact desk constructor as the D1/D2 data-roots fixtures.
import fs from "node:fs";
import { DataRoots } from "./data-roots.ts";
import { rebaseStoredPath } from "./stored-paths.ts";
it.each([true, false])("D17 archive provenance (record=%s); never reads restore previousDataDir", async withRecord => {
  const f = await fixture();
  const at = "2026-01-01T00:00:00.000Z";
  if (withRecord) writeFileSync(join(f.source, ".murage-root.json"), JSON.stringify({ schema: 1, root: f.source, previous: [], linkedRoots: { workspaces: { target: join(f.root, "old-volume"), dev: 1, ino: 2, at } } }));
  // The displaced installation must never become provenance for the restored one.
  writeFileSync(join(f.target, ".murage-root.json"), JSON.stringify({ schema: 1, root: join(f.root, "unrelated"), previous: [] }));
  const archive = join(f.root, "provenance.zip");
  const saved = await writeInstallationArchive(f.source, archive);
  const restored = await restoreInstallation(f.target, archive, saved.sha256);
  expect(existsSync(join(f.target, ".murage-root.json"))).toBe(withRecord);
  if (withRecord) expect(JSON.parse(readFileSync(join(f.target, ".murage-root.json"), "utf8"))).toMatchObject({ root: f.source, linkedRoots: { workspaces: { target: join(f.root, "old-volume") } } });
  const rollback = restored.previousDataDir!;
  expect(rollback).toBeTruthy();
  const read = vi.spyOn(fs, "readFileSync");
  try {
    const roots = new DataRoots(f.target); roots.boot();
    expect(read.mock.calls.filter(([path]) => String(path).startsWith(rollback))).toEqual([]);
    expect(roots.previousRoots()).toEqual(withRecord ? [f.source] : []);
    expect(JSON.parse(readFileSync(join(f.target, ".murage-root.json"), "utf8")).linkedRoots).toBeUndefined();
    const ctor = (root: string) => [join(root, "workspaces", "b", "threads", "t"), join(root, "workspaces", "b", "threads", "t")];
    expect(rebaseStoredPath(ctor(f.source)[0]!, ctor, { dataDir: f.target, previous: roots.previousRoots() })).toEqual(withRecord ? { path: ctor(f.target)[0] } : { keep: true });
  } finally { read.mockRestore(); }
});

it.each(["search.db", "search.db-wal", "search.db-shm"])("T-RESTORE-SWAP / M16: retains previous %s, discards candidate before activation", async name => {
  const f = await fixture(); writeFileSync(join(f.target, name), "previous derived postings");
  const result = await restoreInstallation(f.target, f.archive, f.sha, { checkpoint: phase => {
    if (phase === "prepared") {
      // Model a stray derived file in the private candidate after preparation.
      const prefix = `.${f.target.split(/[\\/]/).at(-1)}.restore-`;
      const candidate = readdirSync(f.root).find(entry => entry.startsWith(prefix) && entry.endsWith(".candidate"))!;
      writeFileSync(join(f.root, candidate, name), "candidate derived postings");
    }
  } });
  expect(readFileSync(join(result.previousDataDir!, name), "utf8")).toBe("previous derived postings");
  expect(existsSync(join(f.target, name))).toBe(false);
  rollbackInstallationRestore(f.target);
  expect(existsSync(join(f.target, name))).toBe(false);
});

/** Everything a messages.db holds, with the Forget stamp rows (memory/forget-stamp.ts) counted apart. */
function storedContents(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const all = db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();
    const read = (name: string) => db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    const isStamp = (row: Record<string, unknown>) => String(row.name).startsWith(FORGET_STAMP_KEY);
    const rows: Record<string, ReturnType<typeof read>> = Object.fromEntries(all.filter(entry => entry.type === "table").map(entry => [String(entry.name), read(String(entry.name))]));
    const state = rows.transcript_index_state ?? [];
    const others: typeof rows = { ...rows, transcript_index_state: state.filter(row => !isStamp(row)) };
    return { schema: all, rows: others, stamps: state.filter(isStamp).length };
  } finally { db.close(); }
}

it("undo discards only derived search files and retains the original transcript bytes", async () => {
  const { backupFixture } = await import("./testing/backup-fixture.ts");
  const original = backupFixture(); roots.push(original.parent);
  original.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); original.db.close();
  const before = readFileSync(join(original.data, "messages.db")), storedBefore = storedContents(join(original.data, "messages.db"));
  for (const name of ["search.db", "search.db-wal", "search.db-shm"]) writeFileSync(join(original.data, name), "derived fixture postings");
  const candidate = await fixture();
  const restoring = restoreInstallation(original.data, candidate.archive, candidate.sha);
  await expect(restoring).resolves.toMatchObject({ status: "restored-review-required" });
  const restored = await restoring;
  expect(readFileSync(join(restored.previousDataDir!, "messages.db"))).toEqual(before);
  rollbackInstallationRestore(original.data);
  // The Undo writes one thing into the original: a fresh Forget stamp (H211 (b2) S4). Every other table, row and stored byte is as it was.
  const { stamps, ...stored } = storedContents(join(original.data, "messages.db"));
  expect(stamps).toBe(storedBefore.stamps + 1);
  expect(stored).toEqual({ schema: storedBefore.schema, rows: storedBefore.rows });
  expect(stored.rows.messages).toHaveLength(1);
  const reopened = new DatabaseSync(join(original.data, "messages.db"), { readOnly: true });
  try { expect(reopened.prepare("SELECT text FROM messages WHERE id='message'").get()?.text).toBe("WAL-visible transcript"); }
  finally { reopened.close(); }
  for (const name of ["search.db", "search.db-wal", "search.db-shm"]) expect(existsSync(join(original.data, name))).toBe(false);
});

it("restores a notebook-only backup and retains the bot's scoped Forget", async () => {
  const f = await fixture();
  const forgotten = "Read the garden checklist.";
  const kept = "Water the seedlings tomorrow.";
  const notebook = (dir: string, bot: string) => join(notebookRoot(bot, { kind: "home" }, dir), "MEMORY.md");
  for (const bot of ["first", "second"]) {
    const file = notebook(f.source, bot);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${forgotten}\n${kept}\n`);
  }
  expect(existsSync(join(f.source, "messages.db"))).toBe(false);
  const archive = join(f.root, "notebooks.zip");
  const backup = await writeInstallationArchive(f.source, archive);

  const seed = new DatabaseSync(join(f.target, "messages.db"));
  const keys = forgottenLineKeys(forgotten);
  const stampOf = (db: DatabaseSync) => db.prepare("SELECT cursor FROM main.transcript_index_state WHERE name=?").get(`forgotten_requester_1026:${JSON.stringify(["line", keys[0], "first"])}`);
  let stamped: unknown;
  try {
    initializeMessageTables(seed);
    migrateMemorySchema(seed);
    keepLineForgetRequester(seed, keys, "first");
    stamped = stampOf(seed);
  } finally { seed.close(); }

  await expect(restoreInstallation(f.target, archive, backup.sha256)).resolves
    .toMatchObject({ status: "restored-review-required" });
  expect(readFileSync(notebook(f.target, "first"), "utf8")).toBe(`${kept}\n`);
  expect(readFileSync(notebook(f.target, "second"), "utf8")).toBe(`${forgotten}\n${kept}\n`);
  const reopened = new DatabaseSync(join(f.target, "messages.db"), { readOnly: true });
  try {
    expect(stamped, "setup: the Forget is stamped with its time").toEqual({ cursor: expect.any(Number) });
    expect(stampOf(reopened)).toEqual(stamped);
  } finally { reopened.close(); }
});

// FORGETTOOLKILL (q1026-winreds-b): the keys memory/routes.ts saves for a bot's own Forget of "60418": the memory's line, and its text as a whole word (memory/restore.ts heldLineKeys)
it("restores an older backup without the longer line a bot's Forget took, and keeps one that differs only by its list number", async () => {
  const f = await fixture();
  const text = "60418", held = "60418. Gate code", rest = "93752. Gate code\n- Case 604187 is open\nWater the seedlings tomorrow.\n";
  const notebook = (dir: string, bot: string) => join(notebookRoot(bot, { kind: "home" }, dir), "MEMORY.md");
  for (const bot of ["first", "second"]) {
    mkdirSync(dirname(notebook(f.source, bot)), { recursive: true });
    writeFileSync(notebook(f.source, bot), `${text}\n${held}\n${rest}`);
  }
  const archive = join(f.root, "numbered.zip");
  const backup = await writeInstallationArchive(f.source, archive);
  const seed = new DatabaseSync(join(f.target, "messages.db"));
  try {
    initializeMessageTables(seed);
    migrateMemorySchema(seed);
    keepLineForgetRequester(seed, [...forgottenLineKeys(text), `text:${text.length}:${createHash("sha256").update(text).digest("hex")}`], "first");
  } finally { seed.close(); }
  await expect(restoreInstallation(f.target, archive, backup.sha256)).resolves
    .toMatchObject({ status: "restored-review-required" });
  expect({ first: readFileSync(notebook(f.target, "first"), "utf8"), second: readFileSync(notebook(f.target, "second"), "utf8") })
    .toEqual({ first: rest, second: `${text}\n${held}\n${rest}` });
});

it("RESTOREFORGETSENDS a carried Forget reaches waiting words of its bot before publication", async () => {
  const { initializeOwnerSends } = await import("./send-store.ts");
  const { noteForgottenPhrases } = await import("./memory/forgotten-phrases.ts");
  const f = await fixture(), archive = join(f.root, "waiting.zip");
  const db = new DatabaseSync(join(f.source, "messages.db"));
  try {
    initializeMessageTables(db);
    migrateMemorySchema(db);
    initializeOwnerSends(db);
    for (const id of ["one", "two"]) db.prepare("INSERT INTO owner_sends(kind,owner_id,thread_id,queue_id,fingerprint,text,status,created_at,updated_at) VALUES('bot',?,?,?,'before','please omit amber tulip','queued',1,1)").run(id, id, id);
  } finally { db.close(); }
  const backup = await writeInstallationArchive(f.source, archive);
  const original = new DatabaseSync(join(f.source, "messages.db"));
  try { noteForgottenPhrases(original, "one", ["amber tulip"]); } finally { original.close(); }
  const module = new URL("./installation-restore.ts", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `import { restoreInstallation } from ${JSON.stringify(module)}; await restoreInstallation(...process.argv.slice(1));`, f.source, archive, backup.sha256], { windowsHide: true });
  const restored = new DatabaseSync(join(f.source, "messages.db"), { readOnly: true });
  try {
    const rows = restored.prepare("SELECT text,status FROM owner_sends ORDER BY seq").all();
    expect(rows).toEqual([{ text: "please omit [forgotten]", status: "refused" }, { text: "please omit amber tulip", status: "refused" }]);
  } finally { restored.close(); }
});

it("restores through a connected data folder symlink and keeps the link", async () => {
  const f = await fixture(), alias = join(f.root, "alias");
  symlinkSync(f.target, alias, "junction");
  const result = await restoreInstallation(alias, f.archive, f.sha).catch(error => error.code);
  expect(result).toMatchObject({ status: "restored-review-required", activationAvailable: false });
  expect(readFileSync(join(alias, "bots.json"), "utf8")).toBe("[]\n");
  expect(rollbackInstallationRestore(alias).status).toBe("rolled-back");
  originalIntact(f);
});

it.each(["original-renamed", "original-moved"])("retry points to Undo after interruption at %s", async phase => {
  const f = await fixture();
  crash(f, "restore", phase);
  await expect(restoreInstallation(f.target, f.archive, f.sha)).rejects.toMatchObject({ code: "INTERRUPTED_RESTORE_REQUIRES_ROLLBACK" });
  expect(rollbackInstallationRestore(f.target).status).toBe("rolled-back");
  originalIntact(f);
});

it.each(["back after core read", "back after hidden lines", "gone at open", "back during restore", "back after ledger read", "replaced before publish", "replaced before move"])("in-place restore stops with the original folder %s", async phase => {
  const f = await fixture(), away = f.target + "-away";
  const db = new DatabaseSync(join(f.target, "messages.db"));
  try {
    initializeMessageTables(db);
    migrateMemorySchema(db);
    db.exec("INSERT INTO memory_tombstones VALUES('tombstone','record','forgotten',1,NULL,1,'forgotten',1); UPDATE memory_meta SET deletion_epoch=1");
  } finally { db.close(); }
  if (phase === "back after core read" || phase === "back after hidden lines") {
    const core = new DatabaseSync(join(f.target, "memcore.db"));
    try {
      core.exec("CREATE TABLE forgotten_ids(kind TEXT,id TEXT); INSERT INTO forgotten_ids VALUES('note','removed'); CREATE TABLE win_hidden(id TEXT); INSERT INTO win_hidden VALUES('hidden')");
    } finally { core.close(); }
  }
  const module = new URL("./installation-recovery-command.ts", import.meta.url).href;
  // Restore uses the lease's physical path, including Windows case folding.
  const { canonicalDataDir } = dataDirLeasePaths(f.target);
  const source = `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    import { dirname, join } from "node:path";
    const target = ${JSON.stringify(canonicalDataDir)}, phase = ${JSON.stringify(phase)}, away = target + "-away";
    const messages = join(target, "messages.db"), core = join(target, "memcore.db");
    const { readFileSync, existsSync, lstatSync, renameSync, linkSync } = fs;
    let hit = false;
    function disconnect(replace) {
      renameSync(target, away);
      if (replace) fs.mkdirSync(target);
      hit = true;
    }
    if (phase === "gone at open") disconnect(false);
    fs.existsSync = file => {
      if (!hit && file === core &&
          ((phase === "back after core read" && new Error().stack.includes("readForgets")) ||
           (phase === "back after hidden lines" && new Error().stack.includes("hiddenLinesOf")))) {
        disconnect(false);
        try { return existsSync(file); } finally { renameSync(away, target); }
      }
      if (!hit && phase === "back after ledger read" && file === messages && new Error().stack.includes("mergeDestinationMemoryDeletions")) disconnect(false);
      return existsSync(file);
    };
    fs.lstatSync = (file, ...args) => {
      if (hit || phase !== "back during restore" || file !== target) return lstatSync(file, ...args);
      const parent = dirname(target);
      if (!fs.readdirSync(parent).some(name => existsSync(join(parent, name, "state", "restore-review.json")))) return lstatSync(file, ...args);
      disconnect(false);
      try { return lstatSync(file, ...args); }
      finally { renameSync(away, target); }
    };
    fs.readFileSync = (file, ...args) => {
      if (hit && phase.startsWith("back ") && String(file).endsWith("restore-review.json") && !fs.existsSync(target)) renameSync(away, target);
      return readFileSync(file, ...args);
    };
    fs.renameSync = (from, to) => {
      renameSync(from, to);
      if (phase === "replaced before publish" && to.endsWith(".candidate")) disconnect(true);
    };
    fs.linkSync = (from, to) => {
      linkSync(from, to);
      if (phase === "replaced before move" && to.endsWith(".restore.json")) disconnect(true);
    };
    syncBuiltinESMExports();
    const { installationRecoveryCommand } = await import(${JSON.stringify(module)});
    const outcome = await installationRecoveryCommand(["restore", "--data-dir", ${JSON.stringify(f.target)}, "--archive", ${JSON.stringify(f.archive)}, "--sha256", ${JSON.stringify(f.sha)}])
      .then(result => result.status, error => error.code);
    fs.writeSync(1, JSON.stringify({ hit, outcome }));`;
  const result = execFileSync(process.execPath, ["--input-type=module", "-e", source], { windowsHide: true, timeout: 20_000, encoding: "utf8" });
  expect(JSON.parse(result)).toEqual({ hit: true, outcome: "RESTORE_DATA_FOLDER_MISSING" });
  expect(readdirSync(f.root).some(name => name.endsWith(".previous"))).toBe(false);
  expect(existsSync(`${dataDirLeasePaths(f.target).leasePath}.restore.json`)).toBe(phase === "replaced before move");
  if (!phase.startsWith("back ")) {
    if (phase === "gone at open") expect(existsSync(f.target)).toBe(false);
    else { expect(readdirSync(f.target)).toEqual([]); renameSync(f.target, f.target + "-other"); }
    renameSync(away, f.target);
  }
  if (phase === "replaced before move") expect(rollbackInstallationRestore(f.target).status).toBe("rolled-back");
  originalIntact(f);
  const reopened = new DatabaseSync(join(f.target, "messages.db"), { readOnly: true });
  try { expect(reopened.prepare("SELECT target_id FROM memory_tombstones").get()?.target_id).toBe("forgotten"); }
  finally { reopened.close(); }
});
