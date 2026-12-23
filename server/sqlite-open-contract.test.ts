// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: contract = q1025-dbgate; sqlite-open.ts = q1025-dbgate; each migrated opener = the owner of its file; restore-marker.ts busy wait and boot-writer-wait.ts = q1025-bootlock.
// MAIN-RULING q1025-dbgate (a): a SQLite connection in server/ waits for another writer's lock (the previous process still closing after
// an update relaunch, a backup child) instead of failing its first statement at once with "database is locked" (the 1.0.25 boot crash).
// MAIN-RULING :15169 (parsing openers lost to a new syntax form 8 times): ONE file, sqlite-open.ts, loads node:sqlite as a value and its
// opener sets the busy wait before it returns. Every other production file in server/ and electron/ names node:sqlite only in an
// `import type` line (types cannot open a file). A plain line grep, no parsing: a new raw opener fails CONTRACT-1 by how it loads SQLite.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync as PlainDatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_BUSY_MS } from "./db-busy.ts";
import { OPEN_BUSY_MS, sqliteFilePath } from "./sqlite-open.ts";

const ROOT = join(import.meta.dirname, "..");
const SERVER = join(ROOT, "server");
/** Test code, fixtures and generated sources: never part of a running server. */
const NOT_PRODUCTION = /\.test\.[cm]?[jt]s$|[/-]mutants\.mjs$|\.node-test\.mjs$|\.bench\.mjs$|\/testing\/|\/testdata\/|__tests__|\.gen\.ts$|\/scan-fixtures\.ts$/;
const SOURCE = /\.[cm]?[jt]sx?$/;
/** The one loader; the Sentinel scanner, a separately bundled program whose packaging guard (scripts/sentinel-bundle-check.mjs:22-23) forbids the live opener: these 4 files (each open passes timeout 0 by design, a busy file answers null); and the WAL eval worker's one require line, which engine-structure-check.ts must read as one plain literal (its open passes {timeout:50}): this exact line only. MAIN-RULING :15217. */
const OPENER = "server/sqlite-open.ts", SCANNER = new Set(["server/sentinel/io-meter.ts", "server/sentinel/scan.ts", "server/sentinel/sources.ts", "server/sentinel/store.ts"]), WAL_WORKER = { file: "server/wal-maintenance.ts", text: 'const { DatabaseSync } = require("node:sqlite");' };
/** The only line that may name the module outside the opener: a single-line type import. */
const TYPE_ONLY = /^\s*import type \{[^}]*\} from (["'])node:sqlite\1;?\s*$/;
/** The module named in pieces or loaded by a side door: always a load (fail closed). */
const SIDE_DOOR = /["'`]node:["'`]|["'`]:sqlite|getBuiltinModule\s*\(/;

/** Every line of a production source in server/ and electron/ that loads node:sqlite, by file:line. */
function loads(): Array<{ file: string; line: number; text: string }> {
  const out: Array<{ file: string; line: number; text: string }> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const path = join(dir, name), rel = relative(ROOT, path).replaceAll("\\", "/");
      if (statSync(path).isDirectory()) walk(path);
      else if (SOURCE.test(name) && !NOT_PRODUCTION.test(rel)) {
        readFileSync(path, "utf8").split("\n").forEach((text, i) => {
          if ((text.includes("node:sqlite") && !TYPE_ONLY.test(text)) || SIDE_DOOR.test(text)) out.push({ file: rel, line: i + 1, text: text.trim().slice(0, 160) });
        });
      }
    }
  };
  walk(SERVER);
  walk(join(ROOT, "electron"));
  return out;
}

/** The WAL worker's allowed line, only when the file holds it exactly once and inside the WORKER_SOURCE literal (MAIN-RULING :15217:
 * one load, in the eval worker); a copy anywhere else in the file, or a second one, leaves every copy an offender. */
function walWorkerLine(found: ReturnType<typeof loads>): (typeof found)[number] | undefined {
  const src = readFileSync(join(ROOT, WAL_WORKER.file), "utf8"), start = src.indexOf("const WORKER_SOURCE = `"), end = src.indexOf("\n`;", start);
  const at = src.indexOf(WAL_WORKER.text), hits = found.filter(l => l.file === WAL_WORKER.file && l.text === WAL_WORKER.text);
  return hits.length === 1 && start >= 0 && at > start && at < end && src.indexOf(WAL_WORKER.text, at + 1) < 0 ? hits[0] : undefined;
}

describe("sqlite-open contract (MAIN-RULING q1025-dbgate a, :15169)", () => {
  const found = loads();
  it("CONTRACT-1 no production file but sqlite-open.ts loads node:sqlite (import, require, import(), re-export, worker source, side door)", () => {
    const offenders = found.filter(l => l.file !== OPENER && !SCANNER.has(l.file) && l !== walWorkerLine(found)).map(l => `${l.file}:${l.line} ${l.text}`);
    expect(offenders, "open through openSqlite (or WORKER_OPEN_SQLITE in an evaluated worker) from sqlite-open.ts; import node:sqlite types with `import type`").toEqual([]);
  });
  it("CONTRACT-2 the walk reads the opener's own load (the grep sees server/ files)", () => {
    expect(found.filter(l => l.file === OPENER).map(l => l.text)).toContain('import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";');
  });
  it("CONTRACT-3 the shared opener waits as long as the main store", () => {
    expect(OPEN_BUSY_MS).toBe(DEFAULT_BUSY_MS);
  });
});

// Behaviour: both sides are plain node child processes (as in restore-marker.test.ts: inside the vitest worker a second connection does
// not meet a child's lock the way the server does). The side under test starts the holder itself and acts the moment the holder says HELD:
// relayed through the vitest worker, HELD arrived after the hold had ended and base passed. The holder takes an EXCLUSIVE lock, keeps it
// HOLD_MS (< OPEN_BUSY_MS) and commits.
const HOLD_MS = 400;
const scratch = mkdtempSync(join(tmpdir(), "dbgate-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
function moduleUrl(file: string): string { return pathToFileURL(join(SERVER, file)).href; }
/** A child that imports `load`, starts the holder on `file`, runs `act` as soon as the lock is held, and prints ACT, RESULT and RELEASED in
 * the order they happened. */
function underLock(file: string, load: string, act: string, holderFirst = "", holdMs = HOLD_MS): string {
  const holder = join(scratch, `hold-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(holder, `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(file)});
${holderFirst}db.exec("CREATE TABLE IF NOT EXISTS holder(x)"); db.exec("BEGIN EXCLUSIVE"); db.exec("INSERT INTO holder VALUES (1)");
console.log("HELD"); setTimeout(() => { db.exec("COMMIT"); db.close(); console.log("RELEASED"); }, ${holdMs});\n`);
  const script = join(scratch, `act-${Math.random().toString(36).slice(2)}.mts`);
  writeFileSync(script, `import { spawn } from "node:child_process";
${load}
const holder = spawn(process.execPath, [${JSON.stringify(holder)}], { stdio: ["ignore", "pipe", "inherit"] });
const released = new Promise(resolve => holder.on("close", resolve));
await new Promise((resolve, reject) => { holder.stdout.on("data", chunk => { process.stdout.write(String(chunk)); if (String(chunk).includes("HELD")) resolve(); }); holder.on("close", () => reject(new Error("holder ended before HELD"))); });
console.log("ACT");
try { ${act} } catch (error) { console.log("RESULT " + JSON.stringify({ ok: false, error: String(error?.message ?? error) })); }
await released;\n`);
  return script;
}
function run(script: string, env: Record<string, string> = {}): Promise<{ events: string[]; result: unknown; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { out += chunk; });
    child.on("error", reject);
    child.on("close", () => {
      const lines = out.split("\n");
      const events = lines.filter(l => /^(HELD|ACT|RELEASED|RESULT )/.test(l)).map(l => l.split(" ")[0]);
      resolve({ events, result: JSON.parse(lines.find(l => l.startsWith("RESULT "))?.slice(7) ?? "null"), out });
    });
  });
}

describe("the shared opener and its sites wait out another process's lock", () => {
  it("DBGATE-1 openSqlite reads a file another process holds for less than OPEN_BUSY_MS", async () => {
    const file = join(scratch, "opener.db");
    const got = await run(underLock(file, `import { openSqlite } from ${JSON.stringify(moduleUrl("sqlite-open.ts"))};`,
      `const db = openSqlite(${JSON.stringify(file)}); const row = db.prepare("SELECT count(*) AS n FROM holder").get(); db.close(); console.log("RESULT " + JSON.stringify({ ok: true, n: row.n }));`));
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect(got.result).toEqual({ ok: true, n: 1 });
  });
  // :15169 migration: the worktree-registry read (trust-fs.ts) opened with no wait, on the serving thread and in its evaluated worker.
  const REGISTRY = `db.exec("CREATE TABLE IF NOT EXISTS worktrees(path TEXT, source_repo TEXT)"); db.exec("INSERT INTO worktrees VALUES ('/w', '/src')"); `;
  it("DBGATE-6 trustFs.worktreeSource reads the engine's worktree registry while another process briefly holds it, not 'database is locked'", async () => {
    const file = join(scratch, "registry-sync.db");
    const got = await run(underLock(file, `import { trustFs } from ${JSON.stringify(moduleUrl("trust-fs.ts"))};`,
      `console.log("RESULT " + JSON.stringify(trustFs.worktreeSource(${JSON.stringify(file)}, "/w")));`, REGISTRY));
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect(got.result, got.out).toEqual({ source: "/src" });
  });
  it("DBGATE-6W the trust snapshot answers the same read off the serving thread (WORKER_OPEN_SQLITE) under the same hold", async () => {
    const file = join(scratch, "registry-worker.db");
    const got = await run(underLock(file, `import { trustFs, snapshotTrustFs, answerFromTrustFs } from ${JSON.stringify(moduleUrl("trust-fs.ts"))};`,
      `const read = () => trustFs.worktreeSource(${JSON.stringify(file)}, "/w"); const snap = await snapshotTrustFs(read); console.log("RESULT " + JSON.stringify(await answerFromTrustFs(snap, read)));`, REGISTRY));
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect(got.result, got.out).toEqual({ source: "/src" });
  });

  // dev/1026 merge: the backup child's snapshot (backup-run-child.ts:560, VACUUM INTO of each database, messages.db first) opened with no wait,
  // so a server write in progress failed the run with DATABASE_UNREADABLE. The real runBackupChild runs on a data folder whose messages.db
  // another process holds; the step messages it sends to the server are caught here, and at "snapshot-rest" the copy of messages.db is read
  // from scratch: it holds the row the holder committed. The run then stops at the archive (no age tool here), past the step under test.
  it("DBGATE-BK a backup run (runBackupChild) snapshots messages.db while another process briefly holds it, not DATABASE_UNREADABLE", async () => {
    const root = mkdtempSync(join(scratch, "backup-")), data = join(root, "data"), work = join(root, "scratch"), folder = join(root, "folder");
    for (const dir of [data, work, folder]) mkdirSync(dir);
    const file = join(data, "messages.db"), seed = new PlainDatabaseSync(file); seed.exec("CREATE TABLE kept(x); INSERT INTO kept VALUES (1)"); seed.close();
    const job = { id: "bk1", dataDir: data, scratch: work, folder, ageExecutable: "", recipient: "", keyFile: join(root, "key.txt"), reason: "daily", keyName: "k", startedAt: 1, statusFile: join(root, "status.json") };
    const got = await run(underLock(file, `import { runBackupChild } from ${JSON.stringify(moduleUrl("backup-run-child.ts"))}; import { DatabaseSync } from "node:sqlite";`,
      `let copy = null, unreadable = null;
process.send = m => { if (m.type === "step" && m.step === "snapshot-rest") { const c = new DatabaseSync(${JSON.stringify(join(work, "db-0.sqlite"))}, { readOnly: true }); copy = c.prepare("SELECT count(*) AS n FROM holder").get().n; c.close(); } return true; };
try { await runBackupChild(${JSON.stringify(job)}); } catch (error) { if (/^DATABASE_UNREADABLE/.test(String(error?.code))) unreadable = error.code; }
console.log("RESULT " + JSON.stringify({ copy, unreadable })); await released; process.exit(0);`));
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect(got.result, got.out).toEqual({ copy: 1, unreadable: null });
  });

  it("DBGATE-3C boot restore recovery (runRestoreBootRecovery, index.ts:13429) of a swapped job under another process's lock prepares the live messages.db and clears the job, not stuck", async () => {
    const dir = mkdtempSync(join(scratch, "data-")), file = join(dir, "messages.db");
    const wal = new PlainDatabaseSync(file); wal.exec("PRAGMA journal_mode=WAL"); wal.close(); // the live messages.db is a WAL file: the marks read is not blocked by a writer
    writeFileSync(join(dir, "restore-job.json"), JSON.stringify({ version: 1, id: "job-1", archiveId: "a-1", source: "local", phase: "swapped", at: 1 }) + "\n");
    const got = await run(underLock(file, `const { sqliteRestoreEffects } = await import(${JSON.stringify(moduleUrl("email/restore-job-effects.ts"))}); const { RestoreJobStore, runRestoreBootRecovery } = await import(${JSON.stringify(moduleUrl("email/restore-job.ts"))});`,
      `const jobs = new RestoreJobStore({ dir: ${JSON.stringify(dir)}, isLocalArchive: () => false, captureCarry: () => ({}), effects: sqliteRestoreEffects({ liveDb: ${JSON.stringify(file)} }) }); let spooled = false; const r = runRestoreBootRecovery(jobs, () => { spooled = true; }, () => {}); console.log("RESULT " + JSON.stringify({ stuck: r.stuck, spooled, journal: jobs.read()?.phase ?? null }));`));
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect(got.result, got.out).toEqual({ stuck: false, spooled: false, journal: null });
    const db = new PlainDatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='restore_job_marks'").get() ? db.prepare("SELECT kind, job_id FROM restore_job_marks").all().map(r => ({ ...r })) : []).toEqual([{ kind: "prepared", job_id: "job-1" }]);
    } finally { db.close(); }
  });

  // The core file exists from an earlier start (a WAL file with one record); the start under test runs the real start step on the same folder.
  // The holder keeps the file lock until it closes (locking_mode EXCLUSIVE), as the previous process does while its last connection folds and
  // removes the WAL at close: a WAL reader is not blocked by a plain writer, but it is by that lock.
  // The child imports with the switch off (routes.ts:121 opens the core at import and swallows its error), then turns it on for the start step
  // index.ts:6723 runs uncaught. The routes module keeps timers alive, so the child ends itself once the holder is done.
  async function coreStartUnderHold(holdMs: number) {
    const dir = mkdtempSync(join(scratch, "core-")), file = join(dir, "memcore.db"); // the core file where this build keeps it (memcore/door.ts MEMCORE_FILE)
    const seed = join(scratch, `seed-${Math.random().toString(36).slice(2)}.mts`);
    writeFileSync(seed, `const { MemoryIndex } = await import(${JSON.stringify(moduleUrl("memcore/index.ts"))});
const index = new MemoryIndex(${JSON.stringify(file)}); index.database.prepare("INSERT INTO entries(id,version,scope_id,text,at) VALUES('seed',1,'s','kept words',1)").run(); index.close();\n`);
    expect(spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", seed], { encoding: "utf8" }).status).toBe(0);
    const got = await run(underLock(file, `const { memcoreOpenAtStart } = await import(${JSON.stringify(moduleUrl("memory/routes.ts"))}); const { openMemcore } = await import(${JSON.stringify(moduleUrl("memcore/door.ts"))}); const { DATA_DIR } = await import(${JSON.stringify(moduleUrl("config.ts"))});`,
      `void released.then(() => process.exit(0)); process.env.MURAGE_MEMCORE = "1"; memcoreOpenAtStart(); const index = openMemcore(DATA_DIR); console.log("RESULT " + JSON.stringify({ ok: true, rebuilt: index.rebuilt, kept: index.database.prepare("SELECT count(*) AS n FROM entries WHERE id='seed'").get().n }));`,
      `db.exec("PRAGMA locking_mode=EXCLUSIVE"); `, holdMs), { MURAGE_DATA_DIR: dir, MURAGE_MEMCORE: "0" });
    const core = new PlainDatabaseSync(file, { readOnly: true });
    let kept: unknown; try { kept = core.prepare("SELECT count(*) AS n FROM entries WHERE id='seed'").get()?.n; } finally { core.close(); }
    return { got, kept, setAside: readdirSync(dir).filter(name => name.includes(".corrupt-")) };
  }

  it("DBGATE-5C a switch-on start (memcoreOpenAtStart, index.ts:6723) while another process briefly holds the memory core file opens it and keeps its records, not 'database is locked'", async () => {
    const { got, kept, setAside } = await coreStartUnderHold(HOLD_MS);
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect(got.result, got.out).toEqual({ ok: true, rebuilt: false, kept: 1 });
    expect({ kept, setAside }, got.out).toEqual({ kept: 1, setAside: [] });
  }, 120_000);

  it("DBGATE-5D a switch-on start while another process holds the memory core file past the wait stops, and the healthy file is not set aside and rebuilt", async () => {
    const { got, kept, setAside } = await coreStartUnderHold(OPEN_BUSY_MS + 500);
    expect(got.events.slice(0, 2), got.out).toEqual(["HELD", "ACT"]);
    expect({ kept, setAside }, got.out).toEqual({ kept: 1, setAside: [] });
    expect(got.result, got.out).toEqual({ ok: false, error: "database is locked" });
  }, 120_000);
});

// MAIN-RULING :15217: wal-maintenance.ts's eval worker keeps its own require line (allowed exactly in CONTRACT-1) so the eval-worker audit
// (engine-structure-check.ts evalWorkerViolations) still reads its source as one literal. A spliced worker text is unreadable to it.
describe("the WAL eval worker stays readable to its audit (MAIN-RULING :15217)", () => {
  it("CONTRACT-4 the audit reads wal-maintenance.ts's worker source and names a new require in it", async () => {
    const { evalWorkerViolations } = await import("./engine-structure-check.ts");
    const wal = readFileSync(join(SERVER, "wal-maintenance.ts"), "utf8"), allowed = ["node:worker_threads", "node:sqlite", "node:fs"];
    expect(evalWorkerViolations("wal-maintenance.ts", wal, allowed).filter(v => /cannot be read/.test(v))).toEqual([]);
    const added = wal.replace(WAL_WORKER.text, `${WAL_WORKER.text} require("node:os");`);
    expect(added).not.toBe(wal);
    expect(evalWorkerViolations("wal-maintenance.ts", added, allowed).filter(v => /node:os/.test(v))).toHaveLength(1);
  });
});

// SH08 (MAIN-RULING :22500): the path rule alone. The real witness is the Windows round trip (installation-windows-backup-roundtrip.test.ts
// "SH08 ..."), which backs up a data folder under a 105-character parent through openSqlite, backup() and VACUUM INTO.
describe("SH08 sqliteFilePath: only a Windows drive path whose side files would pass MAX_PATH changes form", () => {
  const under = "C:\\" + "a".repeat(244), over = under + "b";
  it("leaves every shorter path, every other form and every path off Windows as it is", () => {
    expect(under.length + 12).toBe(259);
    expect(sqliteFilePath(under, "win32")).toBe(under);
    expect(sqliteFilePath("/" + "a".repeat(400), "linux")).toBe("/" + "a".repeat(400));
    expect(sqliteFilePath(over, "linux")).toBe(over);
    expect(sqliteFilePath(":memory:", "win32")).toBe(":memory:");
    expect(sqliteFilePath("\\\\?\\" + over, "win32")).toBe("\\\\?\\" + over);
  });
  it("hands SQLite the verbatim, normalised form of a longer drive path", () => {
    expect(sqliteFilePath(over, "win32")).toBe("\\\\?\\" + over);
    expect(sqliteFilePath(`C:/x/../${"a".repeat(260)}/messages.db`, "win32")).toBe(`\\\\?\\C:\\${"a".repeat(260)}\\messages.db`);
  });
});
