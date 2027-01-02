// DESIGN-BACKUP-SIMPLE-1026 r4 + A1 + A2 witnesses (owner: q1026-backupbuild). Every row drives a booted server through the
// Back up now / Stop / status routes with the real pinned age tool; nothing under test is stubbed. RED on rel/1025-final d352563cfb:
// there the only backup closes Murage and restarts it into Backup mode, so no run happens while the server keeps serving.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { on } from "node:events";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { powerBlockTestEnv } from "./testing/power-block-test.ts";
import { backupFixture, rawAgeHost, testAgeKeys } from "./testing/backup-fixture.ts";
import { initializeFolderTrustActivity } from "./folder-trust-activity.ts";
import { backupKeyName } from "./backup-run.ts";
import { MESSAGE_SEARCH_DDL } from "./message-tables.ts";
import { drainInheritedSearchSlice } from "./search-removal.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const SECRET = randomBytes(32).toString("hex");
const HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": SECRET, "content-type": "application/json" };
const DATED = /^Murage backup \d{4}-\d\d-\d\d \d\d-\d\d \(key [0-9A-F]{4}\)\.age$/;
/** MAIN-RULING :13902: a link failure other than EEXIST publishes under the dated name with this run's id appended. */
const runOwn = (other: string, id: string) => other.replace(/\.age$/, ` ${id}.age`);
const children: ChildProcess[] = [];
const parents: string[] = [];
// Windows runs age.exe beside its signed helper only (backup-fixture.ts rawAgeHost): the raw-age rows skip there, as every raw-age suite.
const keys = rawAgeHost ? testAgeKeys() : { ageExecutable: "", identity: "", recipient: "" };
/** Test-only: a backup drive frozen at the fs layer (server/testing/frozen-drive-preload.mjs) in the server and its backup process. */
const FROZEN = ["--import", new URL("./testing/frozen-drive-preload.mjs", import.meta.url).href];

/** A non-empty install: 3 databases (messages.db with an unknown table and folder-trust rows, a channel ledger, the search index),
 *  ~200 plain files, and one top-level name Murage does not recognise. */
function install(notes = 200) {
  const f = backupFixture();
  f.db.exec("CREATE TABLE fixture_unknown_table(x); INSERT INTO fixture_unknown_table VALUES('kept');");
  initializeFolderTrustActivity(f.db);
  f.db.exec("INSERT INTO thread_folder_trust_activity(thread_id,kind,revision,key_digest,observation,reason,recorded_at) VALUES('thread','unknown','r1','d1','o','r',1)");
  f.db.close();
  const index = new DatabaseSync(join(f.data, "memory-index.db")); index.exec("CREATE TABLE idx(x); INSERT INTO idx VALUES(1);"); index.close();
  mkdirSync(join(f.data, "channels"), { recursive: true });
  const ledger = new DatabaseSync(join(f.data, "channels", "ledger-fixture.db")); ledger.exec("CREATE TABLE l(x); INSERT INTO l VALUES(1);"); ledger.close();
  for (let i = 0; i < notes; i++) writeFileSync(join(f.data, "workspaces", `note-${i}.md`), `# note ${i}\n`);
  writeFileSync(join(f.data, "fixture-unrecognised-name.bin"), "stray");
  const control = join(f.parent, "control"), dest = join(f.parent, "backup-folder"), keyFile = join(f.parent, "Murage recovery key.txt");
  mkdirSync(control, { recursive: true }); mkdirSync(dest);
  writeFileSync(keyFile, keys.identity, { mode: 0o600 });
  writeFileSync(join(control, "backup-status.json"), JSON.stringify({ setup: { on: true, folder: dest, recipient: keys.recipient, keyFile } }));
  parents.push(f.parent);
  return { parent: f.parent, data: f.data, control, dest, keyFile };
}

// fork inherits --import, so both the fresh server and backup worker reuse only compiled code in Vitest's private temp directory.
const compileCache = "data:text/javascript," + encodeURIComponent(`
  import { enableCompileCache } from "node:module";
  enableCompileCache(${JSON.stringify(join(tmpdir(), "backup-compile-cache"))});
`);
// Concurrent probes release the ports before the server binds them.
const reserved = new Set<number>();
async function boot(i: ReturnType<typeof install>, extra: Record<string, string> = {}, nodeArgs: string[] = []) {
  let port;
  do { port = await freePortBlock([0, 1]); } while (reserved.has(port) || reserved.has(port + 1));
  reserved.add(port); reserved.add(port + 1);
  const home = join(i.parent, "home"); mkdirSync(home, { recursive: true });
  writeFileSync(join(i.data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  let out = "";
  const child = spawn(process.execPath, ["--import", compileCache, ...nodeArgs, join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), NODE_ENV: "test", HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: i.data,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_DEV_DESKTOP_SECRET: SECRET,
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", MURAGE_BACKUP_AGE: keys.ageExecutable, MURAGE_BACKUP_CONTROL_DIR: i.control, ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout!.on("data", c => (out += c)); child.stderr!.on("data", c => (out += c));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (child.exitCode === null && Date.now() < deadline) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  if (child.exitCode !== null) throw Error(`server did not start (exit ${child.exitCode}):\n${out.slice(-3000)}`);
  const api = async (path: string, body?: unknown) => {
    const r = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: HEADERS, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json().catch(() => null) as Record<string, any> | null };
  };
  return { child, api, base, log: () => out };
}

/** Polls until `pick` returns a value; returns undefined at the deadline (the assertion that follows names what was missing). */
async function until<T>(pick: () => Promise<T | undefined | null>, ms = 60_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { const v = await pick(); if (v !== undefined && v !== null) return v; } catch { /* retry */ } await new Promise(r => setTimeout(r, 100)); }
  return undefined;
}
/** How long the stopped backup's own process may take to clear its files out of the folder; the stop itself is timed elsewhere. Measured on GitHub's Macs
 * (runs 51843523052, 51849600038, 51855488206), 78 times, 1.0.26 and 1.0.27 alike: median 1.8 s, p90 8.1 s, p99 and slowest 14 s (read once a second).
 * One name of 0 bytes was not gone in 60 s: that is BACKUPSTOPMAC-1028 and stays red. */
const EMPTY_MS = 15_000;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex"), filesAfterCleanup = (dest: string, count: number) => until(async () => { const l = readdirSync(dest).sort(); return l.length === count ? l : undefined; }, 30_000);
const count = (text: string, line: string) => text.split("\n").filter(l => l.includes(line)).length;
/** The run's own empty run-id file ('<dated name> <run id>.age', 0 bytes) is in the folder. */
const claimedOnDisk = (dest: string, r?: { id?: string; pid?: number } | null) =>
  !!r?.id && !!r.pid && readdirSync(dest).some(n => n.endsWith(` ${r.id}.age`) && statSync(join(dest, n)).size === 0) || undefined;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Decrypt with the real tool and the owner's key file, then read the tar's names and bytes. */
function openArchive(file: string, keyFile: string): Map<string, Buffer> {
  const tar = gunzipSync(execFileSync(keys.ageExecutable, ["--decrypt", "--identity", keyFile, file], { maxBuffer: 1 << 30 }));
  const out = new Map<string, Buffer>(); let off = 0, pax: string | null = null;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512); if (h.every(b => b === 0)) break;
    const s = (o: number, l: number) => h.subarray(o, o + l).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(s(124, 12).trim() || "0", 8), type = s(156, 1), data = tar.subarray(off + 512, off + 512 + size);
    off += 512 + size + ((512 - (size % 512)) % 512);
    if (type === "x") { pax = /\d+ path=(.*)\n/s.exec(data.toString())?.[1] ?? null; continue; }
    out.set(pax ?? s(0, 100), Buffer.from(data)); pax = null;
  }
  return out;
}

afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const parent of parents) await removeTempDir(parent);
});

describe.skipIf(!rawAgeHost)("q1026 backup run: snapshot while running, one proven file, one end record", () => {
  const i = (rawAgeHost ? install() : undefined) as ReturnType<typeof install>;
  let made: string | undefined;

  it.each(["listing", "archive"])("holds Back up now at %s until a failed bot create has recovered", async step => {
    const { launchVerificationServer } = await import("../scripts/control-murage.ts");
    const i = install(), arm = join(i.parent, "fail-roster");
    const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      process.env.MURAGE_BACKUP_AGE = ${JSON.stringify(keys.ageExecutable)};
      process.env.MURAGE_BACKUP_CONTROL_DIR = ${JSON.stringify(i.control)};
      if (${step === "archive"}) {
        process.env.NODE_ENV = "test";
        process.env.MURAGE_TEST_BACKUP_HOLD_STEP = "snapshot";
        process.env.MURAGE_TEST_BACKUP_HOLD_MS = "5000";
      }
      const rename = fs.renameSync;
      let published = false;
      fs.renameSync = function (from, to) {
        if (to !== process.env.MURAGE_DATA_DIR + "/bots.json" || !fs.existsSync(${JSON.stringify(arm)})) return rename(from, to);
        if (!published) { rename(from, to); published = true; }
        throw new Error("roster write failed");
      };
      syncBuiltinESMExports();
    ` });
    try {
      const api = async (path: string, body?: unknown) => {
        const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
        const r = await fetch(fixture.info.url + path, { method: body ? "POST" : "GET", headers: { ...HEADERS, "x-murage-surface-secret": secret }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() as Record<string, any> };
      };
      const data = fixture.info.dataDir;
      const model = (await api("/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
      const journals = () => readdirSync(data).filter(name => /^\.bot-create-[a-f0-9-]{36}\.json$/.test(name));
      const failCreate = async () => {
        writeFileSync(arm, "armed");
        expect((await api("/api/bots", { name: "Tentative", modelSelection: { instanceId: "verification", model } })).status).toBeGreaterThanOrEqual(500);
        expect(readFileSync(join(data, "bots.json"), "utf8")).toContain("Tentative");
        expect(journals()).toHaveLength(1);
      };
      const backup = async (duringSnapshot = false) => {
        const run = await api("/api/backup/run", {});
        expect(run.status).toBe(202);
        if (duringSnapshot) {
          expect(await until(async () => (await api("/api/backup/status")).body.running?.step === "snapshot-rest" || null)).toBe(true);
          await failCreate();
        }
        return until(async () => {
          const row = (await api("/api/backup/status")).body.lastRun;
          return row?.id === run.body.id ? row : null;
        });
      };
      if (step === "listing") await failCreate();
      expect(await backup(step === "archive")).toMatchObject({ outcome: "failed", step, code: "BACKUP_UNCLASSIFIED_COMPONENT" });
      expect(readdirSync(i.dest)).toEqual([]);
      expect(journals()).toHaveLength(1);
      rmSync(arm);
      await fixture.restart();
      expect(journals()).toEqual([]);
      const saved = await backup();
      expect(saved?.outcome).toBe("proven");
      expect(openArchive(join(i.dest, saved.file), i.keyFile).get("bots.json")!.toString()).not.toContain("Tentative");
    } finally { await fixture.close(); }
  }, 180_000);

  // The last two rows: a drive that records no birth time, and one that gives no file number either (1.0.27 compared device and file number).
  it.each([["groups.json", ""], ["bots.json", ""], ["bots.json", "no birth time"], ["bots.json", "no file number"]])("H215 captures the current %s across a creation during the actual tar read (%s)", async (roster, drive) => {
    const { launchVerificationServer } = await import("../scripts/control-murage.ts");
    const i = install(), arm = join(i.parent, "fail-roster");
    const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      process.env.MURAGE_BACKUP_AGE = ${JSON.stringify(keys.ageExecutable)};
      process.env.MURAGE_BACKUP_CONTROL_DIR = ${JSON.stringify(i.control)};
      const target = ${JSON.stringify(roster)}, flag = ${JSON.stringify(arm)};
      const block = suffix => {
        const deadline = Date.now() + 20000;
        while (!fs.existsSync(flag + suffix)) {
          if (Date.now() > deadline) throw Error("missed interleave " + suffix);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      };
      if (process.argv.includes("--backup-run-child")) {
        const drive = ${JSON.stringify(drive)};
        if (drive) for (const name of ["fstatSync", "lstatSync"]) {
          const stat = fs[name];
          fs[name] = function (...args) {
            const st = stat.apply(this, args);
            if (typeof st?.ino === "bigint") { st.birthtimeNs = 0n; if (drive === "no file number") st.ino = 0n; }
            return st;
          };
        }
        const open = fs.openSync;
        fs.openSync = function (file, ...args) {
          if (file !== process.env.MURAGE_DATA_DIR + "/" + target || !new Error().stack.includes("tarStream")) return open(file, ...args);
          fs.writeFileSync(flag + ".ready", "ready");
          block(".published");
          const fd = open(file, ...args);
          fs.writeFileSync(flag + ".opened", "opened");
          block(".finish");
          return fd;
        };
      } else {
        const rename = fs.renameSync;
        let published = false;
        fs.renameSync = function (from, to) {
          if (to !== process.env.MURAGE_DATA_DIR + "/bots.json" || !fs.existsSync(flag)) return rename(from, to);
          if (published && target === "bots.json") return rename(from, to);
          if (!published) {
            rename(from, to);
            published = true;
            fs.writeFileSync(flag + ".published", "published");
            block(".opened");
          }
          throw new Error("roster write failed");
        };
      }
      syncBuiltinESMExports();
    ` });
    try {
      const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
      const api = async (path: string, body?: unknown) => {
        const r = await fetch(fixture.info.url + path, { method: body ? "POST" : "GET", headers: { ...HEADERS, "x-murage-surface-secret": secret }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() as Record<string, any> };
      };
      const data = fixture.info.dataDir;
      const model = (await api("/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
      const create = (name: string) => api("/api/bots", { name, modelSelection: { instanceId: "verification", model } });
      const first = await create("First");
      expect(first.status).toBe(201);
      const group = await api("/api/groups", { name: "Room", memberIds: [first.body.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.body.bot.id } } });
      expect(group.status).toBeLessThan(300);
      expect((await api("/api/backup/run", {})).status).toBe(202);
      expect(await until(async () => existsSync(arm + ".ready") || null, 30_000)).toBe(true);
      writeFileSync(arm, "armed");
      expect((await create("Tentative")).status).toBeGreaterThanOrEqual(500);
      expect(existsSync(arm + ".opened")).toBe(true);
      // A failed rollback leaves the journal, a successful one replaces the file under the open descriptor.
      const pending = roster === "groups.json";
      expect(readFileSync(join(data, "bots.json"), "utf8").includes("Tentative")).toBe(pending);
      expect(readdirSync(data).filter(name => name.startsWith(".bot-create-"))).toHaveLength(pending ? 1 : 0);
      writeFileSync(arm + ".finish", "finish");
      const last = await until(async () => (await api("/api/backup/status")).body.lastRun);
      expect(last).toMatchObject({ outcome: "failed", step: "archive", code: "BACKUP_UNCLASSIFIED_COMPONENT" });
      expect(readdirSync(i.dest)).toEqual([]);
    } finally { await fixture.close(); }
  }, 180_000);

  it("proves server work and restores paused chats and work from an encrypted desktop backup", async () => {
    const { installationRecoveryCommand: recover } = await import("./installation-recovery-command.ts");
    const f = install(), s = await boot(f);
    const long = "workspaces/" + "p".repeat(120);
    writeFileSync(join(f.data, long), "kept");
    symlinkSync("report.md", join(f.data, "workspaces", "shortcut"));
    const start = await s.api("/api/backup/run", {});
    expect(start.status).toBe(202);
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(last).toMatchObject({ id: start.body?.id, outcome: "proven" });
    await waitForExit(s.child, { signal: "SIGTERM" });
    const serverFile = join(f.dest, last!.file);
    expect(openArchive(serverFile, f.keyFile).get(long)?.toString()).toBe("kept");
    const desktopFile = join(f.dest, "desktop.age");
    const args = ["--archive", desktopFile, "--age-tool", keys.ageExecutable];
    const input = { readIdentity: async () => keys.identity };
    await recover(["backup-encrypted", "--data-dir", f.data, "--output", desktopFile, "--age-tool", keys.ageExecutable,
      "--recipient", keys.recipient, "--credential-policy", "preserve-in-encrypted-fidelity"], input);
    const inspected = await recover(["inspect-encrypted", ...args], input).catch(error => error.code);
    expect(inspected).toMatchObject({ ok: true, activationAvailable: false });
    const target = join(f.parent, "restored");
    await expect(recover(["restore-encrypted-new", ...args, "--data-dir", join(f.data, "inside"), "--sha256", inspected.sha256], input))
      .rejects.toMatchObject({ code: "RESTORE_SOURCE_TARGET_REFUSED" });
    const restore = (digest: string) => recover(["restore-encrypted-new", ...args, "--data-dir", target, "--sha256", digest], input);
    await expect(restore("0".repeat(64))).rejects.toMatchObject({ code: "ARCHIVE_HASH_CHANGED" });
    expect(existsSync(target)).toBe(false);
    expect(await restore(inspected.sha256)).toMatchObject({ snapshotId: inspected.snapshotId, status: "restored-review-required", rawFidelityActivated: false });
    expect(readFileSync(join(target, long), "utf8")).toBe("kept");
    expect(readFileSync(join(target, "workspaces", "shortcut"), "utf8")).toBe("# Saved output\n");
    expect(readFileSync(join(target, "workspaces", "report.md"), "utf8")).toBe("# Saved output\n");
    expect(JSON.parse(readFileSync(join(target, "bots.json"), "utf8"))[0].autoApprove).not.toBe(true);
    const db = new DatabaseSync(join(target, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT text FROM messages WHERE id='message'").get()?.text).toBe("WAL-visible transcript");
      expect(db.prepare("SELECT count(*) AS n FROM memory_tombstones").get()?.n).toBeGreaterThan(0);
    } finally { db.close(); }

    // Authentication alone does not make the contents list or the names safe.
    const decoded = gunzipSync(execFileSync(keys.ageExecutable, ["--decrypt", "--identity", f.keyFile, serverFile], { maxBuffer: 1 << 26 }));
    const modified = join(f.parent, "changed.age");
    for (const [original, replacement] of [["workspaces/report.md", "workspaces/../bad.md"], ["# Saved output", "# Other output"]]) {
      const altered = Buffer.from(decoded), at = altered.indexOf(original);
      expect(at).toBeGreaterThan(0);
      altered.write(replacement, at);
      writeFileSync(modified, execFileSync(keys.ageExecutable, ["--encrypt", "--recipient", keys.recipient], { input: gzipSync(altered), maxBuffer: 1 << 26 }));
      await expect(recover(["inspect-encrypted", "--archive", modified, "--age-tool", keys.ageExecutable], input))
        .rejects.toMatchObject({ code: "ARCHIVE_INSPECTION_FAILED" });
    }
  }, 180_000);

  it("W1/W4 Back up now makes ONE proven dated file while the same server keeps answering; no partial, no scratch left", async () => {
    const s = await boot(i);
    const pid = s.child.pid;
    await s.api("/api/backup/run", {});
    let answered = 0;
    const last = await until(async () => { if ((await fetch(`${s.base}/api/health`)).ok) answered++; return (await s.api("/api/backup/status")).body?.lastRun; });
    const files = readdirSync(i.dest);
    expect(files).toEqual([expect.stringMatching(DATED)]);
    expect(last?.outcome).toBe("proven");
    expect(s.child.exitCode).toBeNull(); expect(s.child.pid).toBe(pid); expect(answered).toBeGreaterThan(0);
    expect(existsSync(join(i.control, "work"))).toBe(false);
    made = join(i.dest, files[0]);
    expect(count(s.log(), "backup run start")).toBe(1); expect(count(s.log(), "backup run end")).toBe(1);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W3/W6/W17 the file holds every database whole, the unknown table and name do not refuse it, the search index and folder-trust rows are not in it", async () => {
    expect(made && existsSync(made)).toBe(true);
    const entries = openArchive(made!, i.keyFile);
    expect([...entries.keys()].filter(n => n.endsWith("memory-index.db"))).toEqual([]);
    const tmp = join(i.parent, "opened.db"); writeFileSync(tmp, entries.get("messages.db")!);
    const db = new DatabaseSync(tmp, { readOnly: true });
    try {
      expect((db.prepare("SELECT x FROM fixture_unknown_table").get() as { x: string } | undefined)?.x).toBe("kept");
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='thread_folder_trust_activity'").get()).toBeUndefined();
    } finally { db.close(); }
    expect(entries.has("channels/ledger-fixture.db")).toBe(true);
    const head = JSON.parse(entries.get("MURAGE-BACKUP-2.json")!.toString()) as { leftOut: string[] };
    expect(head.leftOut).toContain("fixture-unrecognised-name.bin");
  }, 120_000);

  it.each([false, true])("BACKUPCHANGEDFILE never publishes a file rewritten between chunks (persistent %s)", async persistent => {
    const i = install(), file = join(i.data, "workspaces", "report.md"), countFile = join(i.parent, "reads");
    writeFileSync(file, Buffer.alloc(2 * 1024 * 1024, 65));
    const change = "data:text/javascript," + encodeURIComponent(`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      if (process.argv[2] === "--backup-run-child") {
        const file = ${JSON.stringify(file)}, count = ${JSON.stringify(countFile)};
        const read = fs.readSync, open = fs.openSync;
        let input;
        fs.openSync = function (path, ...args) {
          const fd = open(path, ...args);
          if (path === file) input = fd;
          return fd;
        };
        fs.readSync = function (fd, ...args) {
          const n = read(fd, ...args);
          if (input === fd && n === 1024 * 1024) {
            input = undefined;
            if (${persistent} || !fs.existsSync(count)) {
              fs.appendFileSync(count, "x");
              fs.writeFileSync(file, Buffer.alloc(2 * 1024 * 1024, 65 + fs.statSync(count).size));
              fs.utimesSync(file, 100, 100 + fs.statSync(count).size);
            }
          }
          return n;
        };
        syncBuiltinESMExports();
      }`);
    const s = await boot(i, {}, ["--import", change]);
    await s.api("/api/backup/run", {});
    const result = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(existsSync(countFile)).toBe(true);
    if (persistent) {
      expect(result?.code).toBe("SOURCE_CHANGED");
      expect((await s.api("/api/backup/status")).body?.headline.line).toMatch(/file changed/i);
      expect(readdirSync(i.dest)).toEqual([]);
      expect(readFileSync(countFile, "utf8")).toBe("xxx");
    } else {
      expect(result?.outcome).toBe("proven");
      const archive = openArchive(join(i.dest, result!.file), i.keyFile);
      expect(archive.get("workspaces/report.md")?.equals(readFileSync(file))).toBe(true);
    }
  });
});

// BACKUPSEARCH-1027: the earlier build's search index is emptied in slices after a start (search-removal.ts), and SQLite's check calls it
// corrupt until it is gone. Turning the server's removal off here holds the folder in that state for the whole run.
describe.skipIf(!rawAgeHost)("backup run while the earlier search index is half cleared", () => {
  it("Back up now is proven, and its messages.db passes SQLite's check with the chat in it", async () => {
    const i = install(), live = new DatabaseSync(join(i.data, "messages.db"));
    try {
      live.exec(MESSAGE_SEARCH_DDL); live.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 0); ALTER TABLE messages_fts RENAME TO messages_fts_retired");
      const add = live.prepare("INSERT INTO messages_fts_retired(rowid,t) VALUES(?,?)");
      for (let n = 1; n <= 400; n++) add.run(n, Array.from({ length: 40 }, (_, k) => `word${n * 40 + k}`).join(" "));
      for (let n = 0; n < 3; n++) expect(drainInheritedSearchSlice(live)).toBe(true);
      expect(Object.values(live.prepare("PRAGMA quick_check").get() ?? {})[0]).not.toBe("ok");
    } finally { live.close(); }
    const held = "data:text/javascript," + encodeURIComponent(`
      import { DatabaseSync } from "node:sqlite";
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function (sql) {
        if (/^DELETE FROM messages_fts_retired_/.test(sql)) throw new Error("fixture: the removal waits");
        return prepare.call(this, sql);
      };`);
    const s = await boot(i, {}, ["--import", held]);
    // a trigger on a set-aside Inbox table, which a foreign-key cascade from the old index would fire: it must not run on the copy
    { const db = new DatabaseSync(join(i.data, "messages.db"), { defensive: false, timeout: 10_000 });
      try { db.exec(`CREATE TABLE retired2_inbox_keys(k TEXT PRIMARY KEY, item INTEGER REFERENCES messages_fts_retired_data(id) ON DELETE CASCADE);
        INSERT INTO retired2_inbox_keys VALUES('fixture',10);
        CREATE TRIGGER retired2_fixture_fired AFTER DELETE ON retired2_inbox_keys BEGIN DELETE FROM messages; END;`); } finally { db.close(); } }
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect({ outcome: last?.outcome, code: last?.code }).toEqual({ outcome: "proven", code: undefined });
    const tmp = join(i.parent, "opened.db"); writeFileSync(tmp, openArchive(join(i.dest, readdirSync(i.dest)[0]!), i.keyFile).get("messages.db")!);
    const db = new DatabaseSync(tmp, { readOnly: true });
    try {
      expect(Object.values(db.prepare("PRAGMA integrity_check").get() ?? {})[0]).toBe("ok");
      expect(db.prepare("SELECT text FROM messages").all().map(row => row.text)).toEqual(["WAL-visible transcript"]);
      expect(Number(db.prepare("SELECT count(*) AS n FROM memory_tombstones").get()!.n)).toBe(1);
    } finally { db.close(); }
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost)("backup run: rows SQLite recovered stay on this computer (GitHub #50)", () => {
  it("the first and the repeat backup hold no recovered row, the status line and the file say so, and the live database keeps them", async () => {
    const i = install(), words = "Recovered mail canary 6T1M", said = "Recovered database fragments were not included. They are still on this computer.";
    const live = () => { const db = new DatabaseSync(join(i.data, "messages.db")); try { return db.prepare("SELECT c0 FROM lost_and_found").all().map(row => (row as { c0: string }).c0); } finally { db.close(); } };
    { const db = new DatabaseSync(join(i.data, "messages.db"));
      db.exec(`CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0); INSERT INTO lost_and_found VALUES(0,7,1,NULL,'${words}');`); db.close(); }
    const s = await boot(i);
    let previous: string | undefined;
    for (const run of ["first", "repeat"]) {
      expect((await s.api("/api/backup/run", {})).status, run).toBe(202);
      const status = await until(async () => { const body = (await s.api("/api/backup/status")).body; return body?.lastRun && body.lastRun.id !== previous && !body.running ? body : undefined; });
      expect(status?.lastRun.outcome, run).toBe("proven"); previous = status!.lastRun.id;
      const entries = openArchive(join(i.dest, status!.lastRun.file), i.keyFile);
      expect([...entries].filter(([, bytes]) => bytes.includes(words)).map(([name]) => name), run).toEqual([]);
      expect(entries.get("messages.db")!.includes("WAL-visible transcript"), run).toBe(true);
      expect((JSON.parse(entries.get("MURAGE-BACKUP-2.json")!.toString()) as { leftOut: string[] }).leftOut, run).toContain(said);
      expect(status!.headline.line, run).toContain(said);
    }
    expect(live()).toEqual([words]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost)("backup run: recovered rows under a name of the owner's own stay on this computer (BACKUPSTATUS-1028)", () => {
  it("they are left out and said, a table that only looks alike is kept, the chats are whole and the live file keeps all", async () => {
    const i = install(), words = "Recovered mail canary 4V9D", file = join(i.data, "messages.db"), said = "Recovered database fragments were not included. They are still on this computer.";
    { const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE "my ""rescued"" rows"(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0, c1); INSERT INTO "my ""rescued"" rows" VALUES(0,7,2,NULL,'${words}',NULL);
        CREATE TABLE my_notes(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0, title TEXT); INSERT INTO my_notes VALUES(0,7,2,NULL,NULL,'kept');
        CREATE TABLE my_marks(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c1, c2); INSERT INTO my_marks VALUES(0,7,2,NULL,'kept too',NULL);`); db.close(); }
    const s = await boot(i);
    expect((await s.api("/api/backup/run", {})).status).toBe(202);
    const last = await until(async () => { const body = (await s.api("/api/backup/status")).body; return body?.lastRun && !body.running ? body.lastRun : undefined; });
    expect({ outcome: last?.outcome, code: last?.code }).toEqual({ outcome: "proven", code: undefined });
    const entries = openArchive(join(i.dest, last!.file), i.keyFile);
    expect([...entries].filter(([, bytes]) => bytes.includes(words)).map(([name]) => name)).toEqual([]);
    expect(entries.get("messages.db")!.includes("WAL-visible transcript")).toBe(true);
    expect((JSON.parse(entries.get("MURAGE-BACKUP-2.json")!.toString()) as { leftOut: string[] }).leftOut).toContain(said);
    const copy = join(i.parent, "opened.db"); writeFileSync(copy, entries.get("messages.db")!);
    const texts = (path: string, sql: string) => { const db = new DatabaseSync(path, { readOnly: true }); try { return db.prepare(sql).all().map(row => Object.values(row)[0]); } finally { db.close(); } };
    expect([texts(copy, "SELECT title FROM my_notes"), texts(copy, "SELECT c1 FROM my_marks"), texts(file, 'SELECT c0 FROM "my ""rescued"" rows"')]).toEqual([["kept"], ["kept too"], [words]]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost)("backup run: a database Murage knows by name is only ever copied as a database (GitHub #50)", () => {
  const words = "Recovered mail canary 8K2W", chat = "Log-only chat canary 3J7Q", why = (file: string) => `Murage could not finish the backup while listing the files: the database ${file} could not be read`;
  /** Back up now, waited to its end. */
  const backUp = async (s: Awaited<ReturnType<typeof boot>>, previous?: string) => {
    expect((await s.api("/api/backup/run", {})).status).toBe(202);
    return until(async () => { const b = (await s.api("/api/backup/status")).body; return b?.lastRun && b.lastRun.id !== previous && !b.running ? b : undefined; });
  };
  const holding = (i: ReturnType<typeof install>, text: string) => readdirSync(i.dest).flatMap(file => [...openArchive(join(i.dest, file), i.keyFile)].filter(([, bytes]) => bytes.includes(text)).map(([name]) => name));

  it("one failed read of messages.db's header: the run fails with its reason and leaves no file; the next one has the chat that was only in the log, and no recovered mail", async () => {
    const i = install(), file = join(i.data, "messages.db"), log = join(i.parent, "header-fault");
    { const db = new DatabaseSync(file);
      db.exec(`CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0); INSERT INTO lost_and_found VALUES(0,7,1,NULL,'${words}');`); db.close(); }
    const s = await boot(i, { MURAGE_TEST_HEADER_FAULT: file, MURAGE_TEST_HEADER_FAULT_LOG: log }, FROZEN);
    // A read left open from before the chat keeps every checkpoint short of it, so the chat stays in the log alone.
    const pin = new DatabaseSync(file), writer = new DatabaseSync(file);
    try {
      pin.exec("BEGIN"); pin.prepare("SELECT count(*) FROM messages").get();
      writer.exec("PRAGMA busy_timeout=10000; PRAGMA wal_autocheckpoint=0;");
      writer.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('thread','log-only',2,'user','text',?,?)").run(chat, JSON.stringify({ id: "log-only", at: 2, role: "user", kind: "text", text: chat }));
      const main = () => { const bytes = readFileSync(file); return [bytes.includes(words), bytes.includes(chat)]; };
      expect(main()).toEqual([true, false]);
      const first = await backUp(s);
      expect(existsSync(log)).toBe(true); expect(main()).toEqual([true, false]);
      const { outcome, step, code } = first!.lastRun;
      expect({ outcome, step, code, mail: holding(i, words), files: readdirSync(i.dest).length }).toEqual({ outcome: "failed", step: "listing", code: "DATABASE_UNREADABLE:messages.db", mail: [], files: 0 });
      expect(first?.headline.line).toContain(why("messages.db"));
      const next = await backUp(s, first!.lastRun.id);
      expect([next?.lastRun.outcome, holding(i, words), holding(i, chat)]).toEqual(["proven", [], ["messages.db"]]);
    } finally { writer.close(); pin.close(); }
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("a known database that is an ordinary file fails the run and is never copied; once it is gone the next run is proven", async () => {
    const i = install(), s = await boot(i), file = join(i.data, "phone-calls.db");
    writeFileSync(file, "an ordinary file, not a database");
    const first = await backUp(s);
    expect([first?.lastRun.outcome, first?.lastRun.code, readdirSync(i.dest)]).toEqual(["failed", "DATABASE_UNREADABLE:phone-calls.db", []]);
    expect(first?.headline.line).toContain(why("phone-calls.db"));
    rmSync(file);
    expect((await backUp(s, first!.lastRun.id))?.lastRun.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

// H264 staged-copy sites (MAIN-RULING n4:36399 item 3; owners: these rows and the two fixed lines = q1026-forgetkill, the backup run =
// q1026-backupbuild, rulings = MAIN; OPEN NO-OWNER none). A copy built at SQLite's default keeps, in the gap of every page that split
// while it was built, an old image of rows that are live in the copy: a second image no later delete of that row reaches once a restore
// makes the copy the live file. Route: Back up now on a booted server, the archive opened with the owner's key. Each line holds a quote
// mark, which the row's JSON column stores escaped, so the line's bytes are in ONE column of ONE row and anywhere else is a second image.
describe.skipIf(!rawAgeHost)("q1026 backup run: a copy holds each line once, in its row (H264 staged copies)", () => {
  const i = install();
  const ownerLine = 'the "quayside ledger" stays by the door', ledgerLine = 'the "harbour tally" stays on the shelf';
  {
    const db = new DatabaseSync(join(i.data, "messages.db"));
    const add = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('thread',?,?,'user','text',?,?)");
    const row = (id: string, at: number, text: string) => add.run(id, at, text, JSON.stringify({ id, at, role: "user", kind: "text", text }));
    // the second image is of the rows a table's first page held before it split; the split's own pointers then overwrite the first of
    // them from the page's end, so the line is the fourth row, not the first
    for (let n = 0; n < 2; n++) row(`h264-head-${n}`, 2 + n, `head ${n} ${"x".repeat(240)}`);
    row("h264-line", 4, ownerLine);
    for (let n = 0; n < 400; n++) row(`h264-fill-${n}`, 5 + n, `filler ${n} ${"x".repeat(240)}`);
    db.close();
    const ledger = new DatabaseSync(join(i.data, "channels", "ledger-fixture.db"));
    ledger.exec("DELETE FROM l");
    const put = ledger.prepare("INSERT INTO l VALUES(?)");
    for (let n = 0; n < 3; n++) put.run(`head ${n} ${"x".repeat(240)}`);
    put.run(ledgerLine);
    for (let n = 0; n < 400; n++) put.run(`filler ${n} ${"x".repeat(240)}`);
    ledger.close();
  }
  let entries: Map<string, Buffer> | undefined;
  /** Every place the line's bytes are in the file, as page@offset. */
  const images = (file: Buffer | undefined, line: string) => {
    const at: string[] = [];
    if (!file) return ["no file"];
    const page = file.readUInt16BE(16) || 65536;
    for (let n = -1; (n = file.indexOf(line, n + 1)) >= 0;) at.push(`${Math.floor(n / page) + 1}@${n % page}`);
    return at;
  };
  const rows = (name: string, sql: string, line: string) => {
    const tmp = join(i.parent, `h264-${name.replace(/\W/g, "-")}`); writeFileSync(tmp, entries?.get(name) ?? Buffer.alloc(0));
    const db = new DatabaseSync(tmp, { readOnly: true });
    try { return Number((db.prepare(sql).get(line) as { n: number }).n); } catch { return -1; } finally { db.close(); }
  };

  it("BK-INTO Back up now: a database copied whole (a channel ledger) holds its line once, no second image (backup-run-child.ts VACUUM INTO)", async () => {
    const s = await boot(i);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    await waitForExit(s.child, { signal: "SIGTERM" });
    const files = readdirSync(i.dest);
    expect([last?.outcome, files.length]).toEqual(["proven", 1]);
    entries = openArchive(join(i.dest, files[0]), i.keyFile);
    const name = "channels/ledger-fixture.db", at = images(entries.get(name), ledgerLine);
    expect({ row: rows(name, "SELECT count(*) AS n FROM l WHERE x=?", ledgerLine), images: at.length }, `BK-INTO images of the ledger line at ${at.join(", ")}`).toEqual({ row: 1, images: 1 });
  }, 180_000);

  it("BK-CLEAN the same backup: the cleaned messages.db holds the owner's line once, no second image (backup-run-child.ts VACUUM of the staged copy)", () => {
    expect(entries?.has("messages.db")).toBe(true);
    const at = images(entries!.get("messages.db"), ownerLine);
    expect({ row: rows("messages.db", "SELECT count(*) AS n FROM messages WHERE text=?", ownerLine), images: at.length }, `BK-CLEAN images of the owner line at ${at.join(", ")}`).toEqual({ row: 1, images: 1 });
  }, 60_000);
});

// W1 and W3 above share an archive in order. Independent installs can wait on their drives in parallel.
describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: every way a run ends leaves exactly one record (W21)", () => {
  it("W21 Stop during the copy to the drive: 'stopped-by-owner', no partial and no file in the folder", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_HOLD_STEP: "copying" });
    await s.api("/api/backup/run", {});
    await until(async () => (await s.api("/api/backup/status")).body?.running?.step === "copying" || undefined);
    await s.api("/api/backup/stop", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000);
    expect(last?.outcome).toBe("stopped-by-owner");
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS)).toBe(true);
    expect(count(s.log(), "backup run end")).toBe(count(s.log(), "backup run start"));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W21 the backup process killed from outside: 'died' with its signal, no partial left", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_HOLD_STEP: "snapshot" });
    await s.api("/api/backup/run", {});
    const pid = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.step === "snapshot-rest" ? r.pid as number : undefined; });
    if (pid) process.kill(pid, "SIGKILL");
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000);
    expect(last?.outcome).toBe("died");
    expect(last?.code).toBe("SIGKILL");
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, 5_000)).toBe(true);
    expect(count(s.log(), "backup run end")).toBe(count(s.log(), "backup run start"));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W21/M4 the server killed mid-run: the backup process ends with it, and the next start writes 'died' for that run", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_HOLD_STEP: "copying" });
    await s.api("/api/backup/run", {});
    const pid = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.step === "copying" ? r.pid as number : undefined; });
    await waitForExit(s.child, { signal: "SIGKILL" });
    const gone = await until(async () => (pid && !alive(pid)) || undefined, 10_000);
    const again = await boot(i);
    const last = (await again.api("/api/backup/status")).body?.lastRun;
    expect(last?.outcome).toBe("died");
    expect(last?.code).toBe("SERVER_CLOSED");
    expect(gone).toBe(true);
    expect(count(s.log() + again.log(), "backup run end")).toBe(count(s.log() + again.log(), "backup run start"));
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: review Highs (Opus self-review H1, Astra pass 1)", () => {
  it("H1 a file over 2 GiB in the data folder streams into a proven backup (nothing is read whole into memory)", async () => {
    const i = install();
    const big = join(i.data, "workspaces", "large-fixture.bin"); writeFileSync(big, ""); truncateSync(big, 2 * 1024 ** 3 + 64 * 1024 ** 2);
    const s = await boot(i);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 240_000);
    expect(last?.outcome).toBe("proven");
    expect(readdirSync(i.dest)).toEqual([expect.stringMatching(DATED)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 400_000);

  it("H2 a backup process stuck in a synchronous step ends within 5 s of the server dying, and the next start writes its record", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_HOLD_STEP: "copying", MURAGE_TEST_BACKUP_HOLD_SYNC: "1" });
    const started = (await s.api("/api/backup/run", {})).body?.id;
    expect(started).toEqual(expect.any(String));
    const pid = await until(async () => {
      const status = JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8"));
      return status.running?.step === "copying" && status.partial?.id === started ? status.running.pid as number : undefined;
    });
    expect(pid).toBeGreaterThan(0);
    await waitForExit(s.child, { signal: "SIGKILL" });
    const gone = await until(async () => (pid && !alive(pid)) || undefined, 5_000);
    const again = await boot(i);
    const last = (await again.api("/api/backup/status")).body?.lastRun;
    expect(last?.outcome).toBe("died");
    expect(gone).toBe(true);
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, 5_000) ?? readdirSync(i.dest)).toBe(true); // the record is written before the partial is removed
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: Fable round 1 Highs (00112b8383)", () => {
  it("F-H1 an owner file or folder named like a log ('daily-journal', 'plan-wal') is in the proven backup; only a real database's log is not", async () => {
    const i = install();
    mkdirSync(join(i.data, "workspaces", "daily-journal")); writeFileSync(join(i.data, "workspaces", "daily-journal", "entry.md"), "# day\n");
    writeFileSync(join(i.data, "workspaces", "plan-wal"), "owner note");
    mkdirSync(join(i.data, "fixture-notes-journal"));
    // A database held open in WAL mode keeps a real -wal and -shm beside it for the whole run: those are its log, not owner files.
    const open = new DatabaseSync(join(i.data, "workspaces", "fixture-open.db"));
    open.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x); INSERT INTO t VALUES('in-log');");
    expect(existsSync(join(i.data, "workspaces", "fixture-open.db-wal"))).toBe(true);
    const s = await boot(i);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(last?.outcome).toBe("proven");
    const entries = openArchive(join(i.dest, readdirSync(i.dest)[0]), i.keyFile);
    expect(entries.get("workspaces/daily-journal/entry.md")?.toString()).toBe("# day\n");
    expect(entries.get("workspaces/plan-wal")?.toString()).toBe("owner note");
    expect((JSON.parse(entries.get("MURAGE-BACKUP-2.json")!.toString()) as { leftOut: string[] }).leftOut).toContain("fixture-notes-journal");
    expect([...entries.keys()].filter(n => /\.db-(wal|shm|journal)$/.test(n))).toEqual([]);
    const copy = join(i.parent, "opened-open.db"); writeFileSync(copy, entries.get("workspaces/fixture-open.db")!);
    const db = new DatabaseSync(copy, { readOnly: true });
    try { expect((db.prepare("SELECT x FROM t").get() as { x: string }).x).toBe("in-log"); } finally { db.close(); }
    open.close();
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("F-H2 the next start never kills the process a leftover record names (here another install's backup process); it only writes 'died'", async () => {
    const i = install();
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--backup-run-child"], { stdio: "ignore" });
    children.push(other);
    await until(async () => (other.pid && alive(other.pid)) || undefined, 5_000);
    const status = JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8"));
    writeFileSync(join(i.control, "backup-status.json"), JSON.stringify({ ...status, running: { id: "fixture1", reason: "daily", step: "copying", at: Date.now(), pid: other.pid, folder: i.dest } }));
    const s = await boot(i);
    const last = (await s.api("/api/backup/status")).body?.lastRun;
    expect(last?.outcome).toBe("died");
    expect(last?.code).toBe("SERVER_CLOSED");
    await new Promise(r => setTimeout(r, 500));
    expect(alive(other.pid!)).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
    await waitForExit(other, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: slow drive floor (S1b + A1.3, W19; MAIN :13724 a slow drive is named, never a hang)", () => {
  const SLOW = { MURAGE_TEST_BACKUP_WINDOW_MS: "4000" };
  const withBigFile = () => { const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(40 * 1024 * 1024)); return i; };

  it("W19 a drive taking about 2 MB/s while the writer waits on it: the copy is stopped as slow-destination within 3 windows, rate kept, nothing left in the folder, the server keeps answering", async () => {
    const i = withBigFile();
    const s = await boot(i, { ...SLOW, MURAGE_TEST_BACKUP_SLOW: "drive:500" });
    await s.api("/api/backup/run", {});
    await until(async () => (await s.api("/api/backup/status")).body?.running?.step === "copying" || undefined);
    const copyingAt = Date.now();
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 60_000);
    expect(last?.outcome).toBe("slow-destination");
    expect(Date.now() - copyingAt).toBeLessThan(15_000);
    expect([last?.step, last?.code]).toEqual(["copying", "DRIVE_SLOW"]);
    expect(last?.rateMBs).toBeLessThan(5);
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS)).toBe(true);
    expect((await fetch(`${s.base}/api/health`)).ok).toBe(true);
    expect(count(s.log(), "backup run end")).toBe(count(s.log(), "backup run start"));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W19 the same rate because this computer is busy (the drive is not what it waits on): never stopped, the backup is proven", async () => {
    const i = withBigFile();
    const s = await boot(i, { ...SLOW, MURAGE_TEST_BACKUP_SLOW: "busy:500" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 120_000);
    expect(last?.outcome).toBe("proven");
    expect(readdirSync(i.dest)).toEqual([expect.stringMatching(DATED)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // S1b: the line while writing (GET /api/backup/status running.progress) and the Inbox rows (GET /api/inbox backupFailed).
  const inbox = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/inbox?view=decisions")).body;
  it("W19 the slow-destination stop writes ONE Inbox row at once naming the drive, counted as owed; the next proven backup clears it", async ({ expect }) => {
    const i = withBigFile();
    let s = await boot(i, { ...SLOW, MURAGE_TEST_BACKUP_SLOW: "drive:500" });
    const before = await inbox(s);
    await s.api("/api/backup/run", {});
    // The writer waits on the drive: every window's line says so by never saying busy.
    const lines: Record<string, any>[] = []; let last: Record<string, any> | undefined;
    for (const end = Date.now() + 60_000; !last && Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
      const st = (await s.api("/api/backup/status")).body; if (st?.running?.progress) lines.push(st.running.progress); last = st?.lastRun ?? undefined;
    }
    expect([last?.outcome, last?.rateMBs]).toEqual(["slow-destination", 0]); // 40 MiB never reaches a 64 MiB sync: the drive took nothing
    expect.soft([lines.length > 0, lines.some(l => l.busy)]).toEqual([true, false]);
    const row = await inbox(s);
    expect([row?.backupFailed?.code, row?.backupFailed?.sentence, row?.decisions]).toEqual(["DRIVE_SLOW", "The backup drive backup-folder is not responding. This backup was stopped. Check the drive and its cable, or choose another backup folder.", before?.decisions + 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
    s = await boot(i);
    await s.api("/api/backup/run", {});
    expect((await until(async () => { const r = (await s.api("/api/backup/status")).body?.lastRun; return r?.outcome === "slow-destination" ? undefined : r; }, 120_000))?.outcome).toBe("proven");
    expect([(await inbox(s))?.backupFailed, (await inbox(s))?.decisions]).toEqual([undefined, before?.decisions]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W19 above the floor the line carries the drive, the amount and the time left, and a copy projected over the long limit says so in ONE Inbox row, never again after the owner clears it", async ({ expect }) => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(480 * 1024 * 1024));
    // 80 ms per MiB (about 12 MB/s): every 6 s window holds at least one 64 MiB sync; 480 MiB (about 38 s) leaves several windows after the clear.
    const s = await boot(i, { ...SLOW, MURAGE_TEST_BACKUP_WINDOW_MS: "6000", MURAGE_TEST_BACKUP_SLOW: "drive:80", MURAGE_TEST_BACKUP_LONG_MS: "2000" });
    await s.api("/api/backup/run", {});
    const line = await until(async () => { const p = (await s.api("/api/backup/status")).body?.running?.progress; return p?.leftMs !== undefined ? p : undefined; }, 120_000);
    expect.soft([line?.drive, line?.total > 480 * 1024 * 1024, line?.written > 0 && line?.written < line?.total, line?.leftMs > 0, line?.busy]).toEqual(["backup-folder", true, true, true, undefined]);
    const row = await until(async () => (await inbox(s))?.backupFailed, 10_000);
    expect([row?.code, row?.sentence]).toEqual(["DRIVE_LONG", `Today's backup to backup-folder needs about 1 min (${line?.rateMBs} MB/s).`]);
    expect((await s.api("/api/backup-failure-notice", { action: "clear" })).body).toEqual({ cleared: true });
    const cleared = await inbox(s), windows = new Set<number>(); let again = false, last: Record<string, any> | undefined;
    while (!(last = (await s.api("/api/backup/status")).body?.lastRun ?? undefined)) {
      const st = (await s.api("/api/backup/status")).body?.running; if (st?.progress) windows.add(st.progress.written);
      if ((await inbox(s))?.backupFailed) again = true;
      await new Promise(r => setTimeout(r, 200));
    }
    expect([cleared?.backupFailed, windows.size > 1, again, last?.outcome]).toEqual([undefined, true, false, "proven"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W19 a drive that takes bytes but under the floor is named with its rate in the Inbox row ('too slow: it took X MB/s')", async ({ expect }) => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(200 * 1024 * 1024));
    // 400 ms per MiB (about 2.5 MB/s): every 30 s window holds a 64 MiB sync (25.6 s), so the rate is the drive's and under 5;
    // two windows (60 s) stop it before the copy ends (about 80 s).
    const s = await boot(i, { MURAGE_TEST_BACKUP_WINDOW_MS: "30000", MURAGE_TEST_BACKUP_SLOW: "drive:400" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 240_000);
    expect([last?.outcome, last?.rateMBs > 0 && last?.rateMBs < 5]).toEqual(["slow-destination", true]);
    expect.soft((await inbox(s))?.backupFailed?.sentence).toBe(`The backup drive backup-folder is too slow: it took ${last?.rateMBs} MB/s and Murage needs at least 5. This backup was stopped. Check the drive and its cable, or choose another backup folder.`);
    await waitForExit(s.child, { signal: "SIGTERM" });
    // The next run, above the floor and over the long limit, says so: the owed slow row never hides it (Astra on 8b19b76e47).
    const next = await boot(i, { MURAGE_TEST_BACKUP_WINDOW_MS: "6000", MURAGE_TEST_BACKUP_SLOW: "drive:80", MURAGE_TEST_BACKUP_LONG_MS: "2000" });
    await next.api("/api/backup/run", {});
    expect((await until(async () => { const r = (await inbox(next))?.backupFailed; return r?.code === "DRIVE_LONG" ? r : undefined; }, 120_000))?.code).toBe("DRIVE_LONG");
    await waitForExit(next.child, { signal: "SIGTERM" });
  }, 480_000);

  it("W19 the 'needs over the long limit' row ends with its run: gone after the run is proven, and after a server killed mid-copy the next start boots and clears it", async ({ expect }) => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(200 * 1024 * 1024));
    const env = { ...SLOW, MURAGE_TEST_BACKUP_WINDOW_MS: "6000", MURAGE_TEST_BACKUP_SLOW: "drive:80", MURAGE_TEST_BACKUP_LONG_MS: "2000" };
    let s = await boot(i, env);
    await s.api("/api/backup/run", {});
    expect.soft((await until(async () => (await inbox(s))?.backupFailed, 120_000))?.code).toBe("DRIVE_LONG");
    expect((await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 120_000))?.outcome).toBe("proven");
    expect((await inbox(s))?.backupFailed).toBeUndefined();
    await s.api("/api/backup/run", {});
    expect((await until(async () => { const r = (await inbox(s))?.backupFailed; return r?.code === "DRIVE_LONG" ? r : undefined; }, 120_000))?.code).toBe("DRIVE_LONG");
    await waitForExit(s.child, { signal: "SIGKILL" });
    const again = await boot(i).catch(() => null);
    expect(again !== null).toBe(true);
    s = again!;
    expect([(await s.api("/api/backup/status")).body?.lastRun?.outcome, (await inbox(s))?.backupFailed]).toEqual(["died", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 360_000);

  it("W19 under the floor because this computer is busy: the line says busy with the drive and the amount, and no Inbox row", async () => {
    const i = withBigFile();
    const s = await boot(i, { ...SLOW, MURAGE_TEST_BACKUP_SLOW: "busy:500" });
    await s.api("/api/backup/run", {});
    const line = await until(async () => (await s.api("/api/backup/status")).body?.running?.progress, 120_000);
    expect([line?.drive, line?.busy, line?.total > 40 * 1024 * 1024]).toEqual(["backup-folder", true, true]);
    expect((await inbox(s))?.backupFailed).toBeUndefined();
    expect((await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 120_000))?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: Astra precheck Highs (e36a2a3dac)", () => {
  it("A-H3 a backup folder inside the data folder is refused also as '..backups' and through a link; nothing is written there", async () => {
    const i = install();
    const dotted = join(i.data, "..backups"); mkdirSync(dotted);
    const link = join(i.parent, "fixture-link-folder"); symlinkSync(join(i.data, "workspaces"), link, "dir");
    const s = await boot(i);
    const a = await s.api("/api/backup/run", { reason: "master", folder: dotted });
    // A3-H1: the link is resolved by the backup process at its metered check, never by the server, so it ends as a refused run.
    await s.api("/api/backup/run", { reason: "master", folder: link });
    const b = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect([a.body?.error, b?.outcome, b?.code]).toEqual(["FOLDER_INSIDE_DATA", "failed", "FOLDER_INSIDE_DATA"]);
    expect(readdirSync(dotted)).toEqual([]);
    expect(readdirSync(link).filter(n => /^(\.murage-backup|Murage backup)/.test(n))).toEqual([]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A-H4 the backup process blocked 10 s reading its local archive (not the drive) is never stopped as slow-destination; the backup is proven", async () => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(8 * 1024 * 1024));
    const s = await boot(i, { MURAGE_TEST_BACKUP_WINDOW_MS: "4000", MURAGE_TEST_BACKUP_SLOW: "stall:10000" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 120_000);
    expect(last?.outcome).toBe("proven");
    expect(readdirSync(i.dest)).toEqual([expect.stringMatching(DATED)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: Astra precheck pass 2 Highs (eb6f33557d)", () => {
  it("A2-H1 a drive frozen from its first touch (the folder check) ends as slow-destination at step 'check' within 3 windows; the server keeps answering", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_WINDOW_MS: "4000", MURAGE_TEST_BACKUP_SLOW: "drive:600000" });
    const started = Date.now();
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 60_000);
    expect(last?.outcome).toBe("slow-destination");
    expect([last?.step, last?.code]).toEqual(["check", "DRIVE_SLOW"]);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect((await fetch(`${s.base}/api/health`)).ok).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A2-H2 another install's partial in a shared backup folder is never removed, and an owner file named like a partial is backed up", async () => {
    const i = install();
    writeFileSync(join(i.dest, ".murage-backup-0a1b2c3d.partial"), "other install, still writing");
    writeFileSync(join(i.data, "workspaces", ".murage-backup-1.partial"), "owner file");
    const s = await boot(i);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(last?.outcome, `${JSON.stringify(last)}\n${s.log().split("\n").filter(l => l.includes("backup ")).join("\n")}`).toBe("proven");
    expect(existsSync(join(i.dest, ".murage-backup-0a1b2c3d.partial"))).toBe(true);
    expect(readFileSync(join(i.dest, ".murage-backup-0a1b2c3d.partial"), "utf8")).toBe("other install, still writing");
    const made = readdirSync(i.dest).filter(n => DATED.test(n));
    expect(openArchive(join(i.dest, made[0]), i.keyFile).get("workspaces/.murage-backup-1.partial")?.toString()).toBe("owner file");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: frozen drive never hangs the server or the proof (A3-H1, Fable :13833, Astra :13832; MAIN :13724)", () => {
  it("A3-H1a a backup drive where every call stalls: Back up now answers at once, the server keeps answering, the run ends as slow-destination at 'check'", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_WINDOW_MS: "4000", MURAGE_TEST_FROZEN_DRIVE: i.dest, MURAGE_TEST_FROZEN_MS: "30000" }, FROZEN);
    const run = fetch(`${s.base}/api/backup/run`, { method: "POST", headers: HEADERS, body: "{}", signal: AbortSignal.timeout(60_000) }).then(r => r.status, () => 0);
    await new Promise(r => setTimeout(r, 500));
    const answered = await fetch(`${s.base}/api/health`, { signal: AbortSignal.timeout(3_000) }).then(r => r.ok, () => false);
    expect(answered).toBe(true);
    expect(await run).toBe(202);
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 60_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["slow-destination", "check", "DRIVE_SLOW"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A3-H1b the drive freezes after the copy (reading the file back for the proof never answers): the run ends as slow-destination at 'proof' within 3 windows; the server keeps answering", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BACKUP_WINDOW_MS: "4000", MURAGE_TEST_FROZEN_DRIVE: i.dest, MURAGE_TEST_FROZEN_MS: "120000", MURAGE_TEST_FROZEN_OPS: "reads" }, FROZEN);
    await s.api("/api/backup/run", {});
    const atProof = await until(async () => (await s.api("/api/backup/status")).body?.running?.step === "proof" || undefined, 60_000);
    expect(atProof).toBe(true);
    const proofAt = Date.now();
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 60_000);
    expect(last?.outcome).toBe("slow-destination");
    expect([last?.step, last?.code]).toEqual(["proof", "DRIVE_SLOW"]);
    expect(Date.now() - proofAt).toBeLessThan(20_000);
    expect((await fetch(`${s.base}/api/health`, { signal: AbortSignal.timeout(3_000) })).ok).toBe(true);
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS)).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: publishing never replaces a file (A3-H2, Astra :13832)", () => {
  it("A3-H2 another install sharing the folder publishes the same dated name right after this run found it free: its file is kept and this run takes the next name", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_RACE_DRIVE: i.dest }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(last?.outcome).toBe("proven");
    const other = readdirSync(i.dest).find(n => DATED.test(n));
    expect(other && readFileSync(join(i.dest, other)).subarray(0, 29).toString("hex")).toBe(Buffer.from("other install's proven backup").toString("hex"));
    expect(last?.file).toBe(other!.replace(/\.age$/, " (2).age"));
    expect(openArchive(join(i.dest, last!.file), i.keyFile).has("MURAGE-BACKUP-2.json")).toBe(true);
    expect(readdirSync(i.dest).filter(n => n.endsWith(".partial"))).toEqual([]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A3-H2 a drive without hard links (exFAT/FAT): the run publishes ONE proven file under the dated name with its run id and leaves no partial", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(last?.outcome).toBe("proven");
    expect(readdirSync(i.dest)).toEqual([last!.file]);
    expect(last!.file).toMatch(new RegExp(`${DATED.source.slice(0, -"\\.age$".length)} ${last!.id}\\.age$`));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A3-H2 the drive answers the link with an I/O error while another install's file appeared at the name: that file is kept and this run publishes under its own run-id name", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_RACE_DRIVE: i.dest, MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_LINK_CODE: "EIO" }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    const other = readdirSync(i.dest).find(n => DATED.test(n));
    expect(other && readFileSync(join(i.dest, other)).subarray(0, 29).toString("hex")).toBe(Buffer.from("other install's proven backup").toString("hex"));
    expect([last?.outcome, last?.file]).toEqual(["proven", runOwn(other!, last!.id)]);
    expect(readdirSync(i.dest).sort()).toEqual([other, last!.file].sort());
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A3-H2 a policy denies links (EPERM) on a drive that has them while another install's file appeared at the name: that file is kept and this run publishes under its own run-id name", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_RACE_DRIVE: i.dest, MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_LINK_CODE: "EPERM" }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    const other = readdirSync(i.dest).find(n => DATED.test(n));
    expect(other && readFileSync(join(i.dest, other)).subarray(0, 29).toString("hex")).toBe(Buffer.from("other install's proven backup").toString("hex"));
    expect([last?.outcome, last?.file]).toEqual(["proven", runOwn(other!, last!.id)]);
    expect(readdirSync(i.dest).sort()).toEqual([other, last!.file].sort());
    expect(openArchive(join(i.dest, last!.file), i.keyFile).has("MURAGE-BACKUP-2.json")).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: the run-id name is never replaced either (Astra pass 2 on 19d3c737ae)", () => {
  it("A3-H2 a file is already at this run's own run-id name when the link fails: it is kept and the run fails (NAME_TAKEN)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_RACE_OWN: "1" }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    const own = readdirSync(i.dest).find(n => n.endsWith(` ${last?.id}.age`));
    expect(own && readFileSync(join(i.dest, own)).subarray(0, 29).toString("hex")).toBe(Buffer.from("other install's proven backup").toString("hex"));
    expect([last?.outcome, last?.code]).toEqual(["failed", "NAME_TAKEN"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: the run-id name is taken exclusively (Astra pass 3 on f4fc483696, MAIN-RULING :13902)", () => {
  it("A5 another writer puts a file at this run's run-id name right before the rename: no file it wrote is ever replaced", async () => {
    const i = install(), log = join(i.parent, "race-own.log"); writeFileSync(log, "");
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_RACE_OWN: "window", MURAGE_TEST_RACE_LOG: log }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    const tries = readFileSync(log, "utf8").trim().split("\n").map(l => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1)]);
    expect(tries.length).toBe(1);
    // Compared in hex so a replaced file prints no binary.
    const lost = tries.filter(([got, n]) => got === "planted" && readFileSync(join(i.dest, n)).subarray(0, 29).toString("hex") !== Buffer.from("other install's proven backup").toString("hex"));
    expect(lost).toEqual([]);
    expect([last?.outcome, readdirSync(i.dest).filter(n => n.endsWith(".age")).length]).toEqual(["proven", 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 Stop after the run took its run-id name and before it filled it: the empty name is removed with the partial", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    await s.api("/api/backup/run", {});
    await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return (claimedOnDisk(i.dest, r) && !!r?.claim) || undefined; }); // the server knows which file it is: only then may it go
    await s.api("/api/backup/stop", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000);
    expect(last?.outcome).toBe("stopped-by-owner");
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS) ?? readdirSync(i.dest)).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 the server killed after the run took its run-id name: the next start writes 'died' and removes the empty name", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    await s.api("/api/backup/run", {});
    // The empty run-id file is in the folder and the server's record says which file it is: without that record the file stays (BACKUPEMPTYNAME-1028).
    const pid = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return claimedOnDisk(i.dest, r) && r?.claim ? r.pid as number : undefined; });
    await waitForExit(s.child, { signal: "SIGKILL" });
    await until(async () => (pid && !alive(pid)) || undefined, 10_000);
    const again = await boot(i);
    expect((await again.api("/api/backup/status")).body?.lastRun?.outcome).toBe("died");
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS) ?? readdirSync(i.dest)).toBe(true);
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);

  // BACKUPEMPTYNAME-1028 (MAIN-RULING): a backup file is never removed by its name. The run makes its name on the drive and only then tells the server
  // which file that is; ended in between, nobody can prove whose empty file stands there, so it stays, and no backup is said to be made.
  it.each(["the server killed", "the run killed"])("A5 %s after the run made its run-id name and before the server heard of it: the empty file there stays, also one another writer put in its place", async (who) => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "naming" }, FROZEN);
    await s.api("/api/backup/run", {});
    const run = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return claimedOnDisk(i.dest, r) ? r as { id: string; pid: number; claim?: string } : undefined; });
    expect(run!.claim, "setup: the server has not heard of the name").toBeUndefined();
    const name = readdirSync(i.dest).find(n => n.endsWith(` ${run!.id}.age`))!;
    writeFileSync(join(i.dest, "theirs"), ""); renameSync(join(i.dest, "theirs"), join(i.dest, name)); // another writer's file, its own file id
    const theirs = statSync(join(i.dest, name), { bigint: true }).ino;
    let last = s;
    if (who === "the run killed") process.kill(run!.pid, "SIGKILL");
    else { await waitForExit(s.child, { signal: "SIGKILL" }); last = await boot(i); } // at once: the old backup process may still be ending
    expect((await until(async () => (await last.api("/api/backup/status")).body?.lastRun, 30_000))?.outcome).toBe("died");
    await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS);
    expect(readdirSync(i.dest)).toEqual([name]);
    expect(statSync(join(i.dest, name), { bigint: true }).ino).toBe(theirs);
    const { lastRun, lastProven } = (await last.api("/api/backup/status")).body!;
    expect([lastRun.file, lastProven?.file], "the empty file is not said to be a backup").toEqual([undefined, undefined]);
    await waitForExit(last.child, { signal: "SIGTERM" });
  }, 240_000);

  it("A5 the run's own empty file was replaced by another writer's empty file, which may get the same file number: that file stays", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    await s.api("/api/backup/run", {});
    const run = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.claim ? r as { id: string; pid: number; claim: string } : undefined; });
    const file = join(i.dest, run!.claim), ino = () => statSync(file, { bigint: true }).ino, own = ino();
    rmSync(file); writeFileSync(file, "");
    console.log("the same file number:", ino() === own);
    process.kill(run!.pid, "SIGKILL");
    expect((await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000))?.outcome).toBe("died");
    await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS);
    expect(readdirSync(i.dest)).toEqual([run!.claim]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("A5 another writer replaced the run's own empty file with one that has contents, and the run goes on: that file stays, and the run says it failed", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed", MURAGE_TEST_BACKUP_HOLD_MS: "4000" }, FROZEN);
    await s.api("/api/backup/run", {});
    const run = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.claim ? r as { claim: string } : undefined; });
    writeFileSync(join(i.dest, "theirs"), "other install's proven backup"); renameSync(join(i.dest, "theirs"), join(i.dest, run!.claim));
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000);
    expect(readFileSync(join(i.dest, run!.claim)).subarray(0, 29).toString("hex")).toBe(Buffer.from("other install's proven backup").toString("hex"));
    expect([last?.outcome, last?.code]).toEqual(["failed", "NAME_TAKEN"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 the server killed after the run filled its run-id name: the next start writes 'died' and the filled file is kept", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "published" }, FROZEN);
    await s.api("/api/backup/run", {});
    const own = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.claim && statSync(join(i.dest, r.claim)).size > 0 ? r.claim as string : undefined; });
    await waitForExit(s.child, { signal: "SIGKILL" });
    const again = await boot(i);
    expect((await again.api("/api/backup/status")).body?.lastRun?.outcome).toBe("died");
    await until(async () => (!existsSync(join(i.dest, own!)) || undefined), 3_000);
    expect(existsSync(join(i.dest, own!))).toBe(true);
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);

  it("A5 the next start while the dead server's backup process is still alive: its run-id name is not removed, so its late rename is never lost", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    await s.api("/api/backup/run", {});
    const r = await until(async () => { const x = (await s.api("/api/backup/status")).body?.running; return x?.claim && x.pid ? x as { claim: string; pid: number } : undefined; });
    // Stopped, the old backup process outlives its server (its watchdog cannot run) until this row ends it.
    process.kill(r!.pid, "SIGSTOP");
    try {
      await waitForExit(s.child, { signal: "SIGKILL" });
      const again = await boot(i, { MURAGE_TEST_LATE_RENAME: i.dest }, FROZEN);
      expect((await again.api("/api/backup/status")).body?.lastRun?.outcome).toBe("died");
      await until(async () => (!existsSync(join(i.dest, r!.claim)) || undefined), 3_000);
      expect(existsSync(join(i.dest, r!.claim))).toBe(true);
      await waitForExit(again.child, { signal: "SIGTERM" });
    } finally { try { process.kill(r!.pid, "SIGKILL"); } catch { /* gone */ } }
  }, 240_000);

  // ASTRA :14787: the empty run-id name is looked at and removed in one bound folder. The preload's swap (frozen-drive-preload.mjs) makes
  // the folder's path lead to another folder holding a filled file of that name right after the end's cleanup saw the name empty.
  const SWAPPED = "another folder's file of that name\n".repeat(64);
  const swapEnd = async (i: ReturnType<typeof install>, claim: string) => {
    const was = `${i.dest}.was`;
    await until(async () => (existsSync(was) && !existsSync(join(was, claim))) || (existsSync(was) && !existsSync(join(i.dest, claim))) || undefined, 15_000);
    return [existsSync(was), existsSync(join(i.dest, claim)) && sha(readFileSync(join(i.dest, claim))), existsSync(join(was, claim))];
  };

  it("A5 Stop after the run took its run-id name, and the folder's path leads to another folder right after the end saw that name empty: that folder's file of the same name is kept, the empty name goes from the run's own folder (ASTRA :14787)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed", MURAGE_TEST_SWAP_AFTER_LOOK: i.dest }, FROZEN);
    await s.api("/api/backup/run", {});
    const r = await until(async () => { const x = (await s.api("/api/backup/status")).body?.running; return claimedOnDisk(i.dest, x) && x?.claim ? x as { claim: string } : undefined; });
    await s.api("/api/backup/stop", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000);
    expect([last?.outcome, ...await swapEnd(i, r!.claim)]).toEqual(["stopped-by-owner", true, sha(Buffer.from(SWAPPED)), false]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 the server killed after the run took its run-id name, and at the next start the folder's path leads to another folder right after the end saw that name empty: that folder's file of the same name is kept (ASTRA :14787)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    await s.api("/api/backup/run", {});
    const r = await until(async () => { const x = (await s.api("/api/backup/status")).body?.running; return claimedOnDisk(i.dest, x) && x?.claim ? x as { claim: string; pid: number } : undefined; });
    await waitForExit(s.child, { signal: "SIGKILL" });
    await until(async () => (!alive(r!.pid)) || undefined, 10_000);
    const again = await boot(i, { MURAGE_TEST_SWAP_AFTER_LOOK: i.dest }, FROZEN);
    const last = (await again.api("/api/backup/status")).body?.lastRun;
    expect([last?.outcome, ...await swapEnd(i, r!.claim)]).toEqual(["died", true, sha(Buffer.from(SWAPPED)), false]);
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);

  // MAIN-RULING :14805: the end removes only the very empty file the run created; another EMPTY file at that name (the size alone cannot
  // tell it apart) is left and logged.
  const otherEmpty = async (s: Awaited<ReturnType<typeof boot>>, i: ReturnType<typeof install>, replace: (claim: string) => void) => {
    await s.api("/api/backup/run", {});
    const r = await until(async () => { const x = (await s.api("/api/backup/status")).body?.running; return claimedOnDisk(i.dest, x) && x?.claim ? x as { claim: string } : undefined; });
    replace(r!.claim); const ino = statSync(join(i.dest, r!.claim)).ino;
    await s.api("/api/backup/stop", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 30_000);
    await until(async () => /backup run claim kept id=/.test(s.log()) || !existsSync(join(i.dest, r!.claim)) || undefined, 15_000);
    return [last?.outcome, existsSync(join(i.dest, r!.claim)) && statSync(join(i.dest, r!.claim)).ino === ino, count(s.log(), "backup run claim kept id=")];
  };

  it("A5 Stop after the run took its run-id name while the folder was replaced by a same-name folder holding another empty file of that name: that file is left and the end logs it (MAIN-RULING :14805)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    const got = await otherEmpty(s, i, claim => { renameSync(i.dest, `${i.dest}.was`); mkdirSync(i.dest); writeFileSync(join(i.dest, claim), ""); });
    expect(got).toEqual(["stopped-by-owner", true, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 Stop after the run took its run-id name while that name was replaced by another empty file: that file is left and the end logs it (MAIN-RULING :14805)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    const got = await otherEmpty(s, i, claim => { renameSync(join(i.dest, claim), join(i.dest, "fixture-moved-aside")); writeFileSync(join(i.dest, claim), ""); });
    expect(got).toEqual(["stopped-by-owner", true, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 Stop after the run took its run-id name and bytes were written into that very file: it is kept (not empty) and the end logs it", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed" }, FROZEN);
    const got = await otherEmpty(s, i, claim => writeFileSync(join(i.dest, claim), "fixture bytes written in place"));
    expect(got).toEqual(["stopped-by-owner", true, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 backup run: the end of one run never reaches the next, and the proof checks every database (Astra on 901eae82f4)", () => {
  it("A4-H2 two runs back to back while the first run's scratch cleanup is slow: the second run is proven (its scratch is never removed under it)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_LATE_SCRATCH: join(i.control, "work") }, FROZEN);
    await s.api("/api/backup/run", {});
    const first = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect(first?.outcome).toBe("proven");
    await s.api("/api/backup/run", {});
    const second = await until(async () => { const r = (await s.api("/api/backup/status")).body?.lastRun; return r && r.id !== first!.id ? r : undefined; });
    expect([second?.outcome, second?.code]).toEqual(["proven", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A4-H3a a database copy that comes out without its database header is NOT PROVEN (the list says database, the proof never opened it)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_BROKEN_SNAPSHOT: "1" }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect([last?.outcome, last?.code]).toEqual(["not-proven", "the entry channels/ledger-fixture.db is not the kind its list says"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A4-H3b the proof's stream splits every database header: each database is still opened with quick_check (damage found = NOT PROVEN)", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_GUNZIP_SPLIT: "1", MURAGE_TEST_QUICK_CHECK_DAMAGE: "1" }, FROZEN);
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun);
    expect([last?.outcome, last?.code]).toEqual(["not-proven", "database channels/ledger-fixture.db does not open"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

// Keep the short watchdog measurements clear of competing server boots and the 1 GB database setup.
describe.skipIf(!rawAgeHost)("q1026 backup run: progress is seen from outside; a stuck step ends the run, a working step never does (S1b W16)", () => {
  /** 5 minutes as 3 s, the 10 s look as 0.5 s (a look over 1.5 s late, a 2 s gap, restarts the count). */
  const STUCK = { MURAGE_TEST_BACKUP_STUCK_MS: "3000", MURAGE_TEST_BACKUP_LOOK_MS: "500" };
  /** The rows that wait for a stall at a LATER step: 6 s, so the backup process's start and listing on a loaded host (load ~38) never
   *  reach the limit first (W16 :660 ended stuck at 'listing' once on 4dc2896b6d). The 'never stopped' rows keep 3 s: their holds must outlast it. */
  const STALL = { ...STUCK, MURAGE_TEST_BACKUP_STUCK_MS: "6000" };
  const statusOf = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/backup/status")).body;

  // Charge the compressed watchdog budget to the step being exercised. In
  // that step the clock runs at wall time, so removing its progress signal still stalls.
  function bootAtStep(i: ReturnType<typeof install>, step: string, extra: Record<string, string>) {
    const clock = join(i.parent, "watchdog-clock");
    const status = join(i.control, "backup-status.json");
    const preload = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      if (!process.argv.includes("--backup-run-child")) {
        const read = fs.readFileSync;
        let time = Date.now(), previous = time, inStep = false;
        fs.readFileSync = (file, ...args) => {
          if (file !== ${JSON.stringify(clock)}) return read(file, ...args);
          const wall = Date.now();
          const active = JSON.parse(read(${JSON.stringify(status)}, "utf8")).running?.step === ${JSON.stringify(step)};
          if (active && inStep) time += wall - previous;
          previous = wall;
          inStep = active;
          return String(time);
        };
        syncBuiltinESMExports();
      }
    `;
    return boot(i, { ...extra, MURAGE_TEST_BACKUP_CLOCK: clock }, ["--import", "data:text/javascript," + encodeURIComponent(preload)]);
  }

  it("W16 the database copy stalls (a synchronous step that cannot report): the run ends as stuck at that step, the server keeps answering", async () => {
    const i = install();
    const s = await bootWithBusyReader(i, { ...STALL, MURAGE_TEST_BACKUP_HOLD_STEP: "snapshot", MURAGE_TEST_BACKUP_HOLD_SYNC: "1" });
    const started = Date.now();
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 40_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["stuck", "snapshot-rest", "NO_PROGRESS"]);
    expect(Date.now() - started).toBeLessThan(40_000);
    expect((await fetch(`${s.base}/api/health`)).ok).toBe(true);
    expect(readdirSync(i.dest)).toEqual([]);
    expect(count(s.log(), "backup run end")).toBe(1);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 120_000);

  it("W16 quick_check over its allowance (2 min per GB, at least the stuck limit): the run ends as stuck at 'proof'", async () => {
    const i = install();
    const s = await boot(i, { ...STALL, MURAGE_TEST_BACKUP_HOLD_STEP: "quick_check", MURAGE_TEST_BACKUP_HOLD_SYNC: "1" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 60_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["stuck", "proof", "NO_PROGRESS"]);
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS) ?? readdirSync(i.dest)).toBe(true); // the record is written before the partial is removed
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 120_000);

  it("W16 a stall in the proof after a quick_check has ended (closing and removing its copy) is stopped at the stuck limit: the check's allowance ends with the check (Astra on 15d861b7b9 and 345acc09d4)", async () => {
    const i = install();
    // 2 minutes per "GB" of 4096 bytes: an allowance far over this row's 60 s wait, were it still in force after the check.
    const s = await boot(i, { ...STALL, MURAGE_TEST_BACKUP_GB_BYTES: "4096", MURAGE_TEST_BACKUP_HOLD_STEP: "checked", MURAGE_TEST_BACKUP_HOLD_SYNC: "1", MURAGE_TEST_BACKUP_HOLD_MS: "20000" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["stuck", "proof", "NO_PROGRESS"]);
    expect(await until(async () => readdirSync(i.dest).length === 0 || undefined, EMPTY_MS) ?? readdirSync(i.dest)).toBe(true); // the record is written before the partial is removed
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("W16 quick_check that takes longer than the stuck limit but stays inside its allowance is never stopped; the backup is proven", async () => {
    const i = install();
    // 2 minutes per "GB" of 4096 bytes: every database's allowance is far over the 6 s each check is held here.
    const s = await boot(i, { ...STUCK, MURAGE_TEST_BACKUP_GB_BYTES: "4096", MURAGE_TEST_BACKUP_HOLD_STEP: "quick_check", MURAGE_TEST_BACKUP_HOLD_SYNC: "1", MURAGE_TEST_BACKUP_HOLD_MS: "6000" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.code]).toEqual(["proven", undefined]);
    expect(readdirSync(i.dest)).toEqual([expect.stringMatching(DATED)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("W16 a copy to the drive that keeps moving bytes between syncs (this computer is busy) is never stopped as stuck; the backup is proven", async () => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(24 * 1024 * 1024));
    const s = await boot(i, { ...STUCK, MURAGE_TEST_BACKUP_SLOW: "busy:400" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.code]).toEqual(["proven", undefined]);
    expect(readdirSync(i.dest)).toEqual([expect.stringMatching(DATED)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("W16 a long local step that keeps writing to local scratch (as a big database copy) is never stopped as stuck; the backup is proven", async () => {
    // The messages.db copy blocks the backup process 12 s (4 limits) while it writes to scratch, as a big VACUUM INTO does.
    const i = install();
    const s = await bootAtStep(i, "snapshot", { ...STUCK, MURAGE_TEST_BACKUP_SLOW: "scratch:12000" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.code]).toEqual(["proven", undefined]);
    expect(readdirSync(i.dest)).toEqual([expect.stringMatching(DATED)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("W16 cleaning a big messages.db copy (1 GB, plain VACUUM) is seen working and never stopped as stuck (ASTRA :14018 H1, DECISIONS D44); the backup is proven", async () => {
    const i = install();
    const db = new DatabaseSync(join(i.data, "messages.db"));
    db.exec("CREATE TABLE fixture_big(b); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000) INSERT INTO fixture_big SELECT randomblob(1048576) FROM c;");
    db.close();
    // 5 minutes as 5 s: over the longest silence measured in a 1 GB VACUUM (about 2.6 s), far under the whole cleaning (about 12 s).
    const s = await bootAtStep(i, "cleaning", { MURAGE_TEST_BACKUP_STUCK_MS: "5000", MURAGE_TEST_BACKUP_LOOK_MS: "250" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 280_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["proven", "naming", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 360_000);

  it("W16 the proof reading a big plain file out of the backup is seen working and never stopped as stuck; the backup is proven", async () => {
    // The proof's stream takes 250 ms per MiB: about 6 s over a 24 MiB file, twice the limit, with nothing written to scratch or the drive
    // (a 500 MB file at a 1 s limit was silent under a second on the old code and lost to start-up under load; DECISIONS D49).
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(24 * 1024 * 1024));
    const s = await bootAtStep(i, "proof", { ...STUCK, MURAGE_TEST_BACKUP_SLOW: "proof:250" });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["proven", "naming", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // SITES r10: the walk looks at entries in two places (backup-run-child.ts listData: the top level, and every folder below it).
  it.each([
    // the 200 notes under workspaces at 40 ms each: about 8 s inside one folder, over twice the limit
    { site: "the folders inside the data folder", top: 0, slow: "list:40" },
    // 60 more names at the top level at 100 ms each: about 6 s between two top-level folders, twice the limit
    { site: "the data folder's top level", top: 60, slow: "list:100" },
  ])("W16 a long walk of $site is seen working and never stopped as stuck (FABLE :14020 Medium, DECISIONS D50); the backup is proven", async ({ top, slow }) => {
    // Nothing is written to scratch or the drive while the data folder is walked (a big tree on a slow disk: one synchronous walk).
    const i = install();
    for (let n = 0; n < top; n++) writeFileSync(join(i.data, `fixture-top-${String(n).padStart(2, "0")}.bin`), "stray");
    const s = await bootAtStep(i, "listing", { ...STUCK, MURAGE_TEST_BACKUP_SLOW: slow });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["proven", "naming", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // SITES r10b: a link's target is read at the two link branches of the walk (backup-run-child.ts listData), never after it.
  const TOP_LINKS = ["about-me.md", "announcements.json", "house-rules.json", "house-rules.md", "queued-messages.json", "whats-new.json"];
  it.skipIf(process.platform === "win32").each([
    // 30 links in a folder at 200 ms per target read: about 6 s, twice the limit
    { site: "a folder inside the data folder", slow: "link:200", links: Array.from({ length: 30 }, (_, n) => [`workspaces/fixture-links/link-${String(n).padStart(2, "0")}`, `../note-${n}.md`]) },
    // the six owner files of the top level as links at 800 ms per target read: about 5 s, over the limit
    { site: "the data folder's top level", slow: "link:800", links: TOP_LINKS.map((name, n) => [name, `workspaces/note-${n}.md`]) },
  ])("W16 many links in $site are read while the walk is seen working, never in silence before the archive (r10 self-review H1 + Astra precheck, DECISIONS D51); each link's target is in the backup", async ({ slow, links }) => {
    const i = install(); mkdirSync(join(i.data, "workspaces", "fixture-links"));
    for (const [name, target] of links) { rmSync(join(i.data, name), { force: true }); symlinkSync(target, join(i.data, name)); }
    const s = await boot(i, { ...STUCK, MURAGE_TEST_BACKUP_SLOW: slow });
    await s.api("/api/backup/run", {});
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.step, last?.code]).toEqual(["proven", "naming", undefined]);
    const manifest = JSON.parse(openArchive(join(i.dest, last!.file), i.keyFile).get("manifest.json")!.toString()) as { entries: Array<{ name: string; kind: string; sha256: string }> };
    const sha = (t: string) => createHash("sha256").update(t).digest("hex");
    expect(manifest.entries.filter(e => e.kind === "link").map(e => [e.name, e.sha256]).sort()).toEqual(links.map(([name, target]) => [name, sha(target)]).sort());
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it.skipIf(process.platform === "win32")("W16 the computer sleeps mid-copy longer than the stuck limit (server and backup process frozen): not stuck on waking; the backup is proven", async () => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(24 * 1024 * 1024));
    const s = await bootAtStep(i, "copying", { ...STUCK, MURAGE_TEST_BACKUP_SLOW: "busy:400" });
    await s.api("/api/backup/run", {});
    const pid = await until(async () => { const r = (await statusOf(s))?.running; return r?.step === "copying" ? r.pid as number : undefined; });
    expect(pid).toBeGreaterThan(0);
    // The backup process freezes first, so no report of its is still on the way when the server freezes.
    process.kill(pid!, "SIGSTOP"); await new Promise(r => setTimeout(r, 1_500)); process.kill(s.child.pid!, "SIGSTOP");
    await new Promise(r => setTimeout(r, 8_000));
    // The server wakes first: its first look is late, so the count starts again before the backup process moves.
    process.kill(s.child.pid!, "SIGCONT"); await new Promise(r => setTimeout(r, 1_000)); try { process.kill(pid!, "SIGCONT"); } catch { /* already stopped as stuck: named below */ }
    const last = await until(async () => (await statusOf(s))?.lastRun, 150_000);
    expect([last?.outcome, last?.code]).toEqual(["proven", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);
});

/** Previous proofs for the one-byte and sparse zero-filled retention fixtures. */
function recordProof(i: ReturnType<typeof install>, file: string, legacy = false) {
  const path = join(i.control, "backup-status.json");
  const lastProven = { at: Date.now(), file, bytes: statSync(join(i.dest, file)).size };
  const pruneProofs = Object.fromEntries(readdirSync(i.dest).filter(n => !n.includes(" NOT PROVEN")).map(name => {
    const { size, mtimeMs } = statSync(join(i.dest, name));
    const edges = sha(size === 1 ? Buffer.from("x") : Buffer.alloc(128 * 1024));
    return [name, { bytes: size, mtimeMs, edges, ...(!legacy && { complete: true }) }];
  }));
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lastProven, pruneProofs }));
}

/** S5 W11: Back up now on a booted server, then the backup folder holds exactly the keep set and every unproved file. */
describe.skipIf(!rawAgeHost).concurrent("q1026 S5 auto-prune: after every run the daily folder holds exactly the keep set", () => {
  const key = () => backupKeyName(keys.recipient);
  const ours = (day: string, time = "23-00", tail = "", k = key()) => `Murage backup ${day} ${time} (key ${k})${tail}.age`;
  const days = (last: string, n: number) => Array.from({ length: n }, (_, k) => new Date(Date.parse(`${last}T00:00:00Z`) - (n - 1 - k) * 86_400_000).toISOString().slice(0, 10));
  const put = (dest: string, names: string[]) => { for (const n of names) writeFileSync(join(dest, n), "x"); };
  const listed = (dest: string) => readdirSync(dest).sort();
  /** The run's end record and the prune's own completion line. */
  async function runAndPrune(s: Awaited<ReturnType<typeof boot>>, signal?: AbortSignal) {
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    const last = await until(async () => { const r = (await s.api("/api/backup/status")).body?.lastRun; return r?.id === id ? r : undefined; }, 150_000);
    const done = () => s.log().includes(`backup prune done id=${id}`);
    if (signal && !done()) {
      for await (const _ of on(s.child.stdout!, "data", { signal, close: ["end"] })) {
        if (done()) break;
      }
      expect(done(), "the prune finished before the server exited").toBe(true);
    } else await until(async () => done() || undefined, 20_000);
    return last;
  }

  it("retains the last complete copy when later same-day proofs have omissions", async () => {
    const i = install(), stray = join(i.data, "fixture-unrecognised-name.bin");
    rmSync(stray);
    const s = await boot(i, timed(i, 9));
    try {
      const first = await runAndPrune(s);
      writeFileSync(stray, "new work");
      const second = await runAndPrune(s), third = await runAndPrune(s);
      expect([first, second, third].map(r => r.outcome)).toEqual(["proven", "proven", "proven"]);
      expect(listed(i.dest)).toContain(first.file);
      expect((await s.api("/api/backup/status")).body?.headline.line).toMatch(/not complete.*1 item.*data folder/i);
    } finally { await waitForExit(s.child, { signal: "SIGTERM" }); }
  }, 180_000);

  it("retains the last complete candidate from before omission flags", async () => {
    const i = install(), old = [ours("2026-11-02", "09-00"), ours("2026-11-02", "10-00")];
    put(i.dest, old);
    recordProof(i, old[1], true);
    const s = await boot(i, timed(i, 11));
    try {
      const current = await runAndPrune(s);
      expect(current.outcome).toBe("proven");
      expect(listed(i.dest)).toEqual([...old, current.file].sort());
    } finally { await waitForExit(s.child, { signal: "SIGTERM" }); }
  }, 180_000);

  function timed(i: ReturnType<typeof install>, hour: number) {
    const clock = join(i.parent, "clock");
    writeFileSync(clock, String(Date.UTC(2026, 10, 2, hour)));
    return { TZ: "UTC", MURAGE_TEST_BACKUP_CLOCK: clock };
  }

  it.each(["status EIO", "no last proof"])("W11 keeps the reused plain name on a full drive after %s", async change => {
    const i = install(), first = await boot(i, timed(i, 9));
    const plain = ours("2026-11-02", "09-00"), file = join(i.dest, plain);
    for (const suffix of ["", " (2)", " (3)", ""]) {
      expect(await runAndPrune(first)).toMatchObject({ outcome: "proven", file: ours("2026-11-02", "09-00", suffix) });
    }
    await waitForExit(first.child, { signal: "SIGTERM" });
    const before = listed(i.dest), newest = sha(readFileSync(file)), eio = change === "status EIO";
    const s = await boot(i, { ...timed(i, 9), MURAGE_TEST_BACKUP_DISK: "drive:1", MURAGE_TEST_PRUNE_LOOK: eio ? file : "" }, FROZEN);
    const parked = join(i.parent, plain);
    if (!eio) renameSync(file, parked);
    const status = (await s.api("/api/backup/status")).body!;
    if (!eio) renameSync(parked, file);
    const after = (await s.api("/api/backup/status")).body!;
    const last = await runAndPrune(s);
    expect(last.code).toMatch(/^NO_SPACE_DRIVE:/);
    expect(await until(async () => count(s.log(), `backup prune done id=${last.id}`) === 2 || undefined, 20_000)).toBe(true);
    expect([listed(i.dest), status.headline.state, after.lastProven?.file, after.headline.state]).toEqual([
      eio ? [...before, "look-failed"].sort() : before, eio ? "GOOD, drive away" : "FIRST", eio ? plain : undefined, eio ? "GOOD" : "FIRST",
    ]);
    expect(sha(readFileSync(file))).toBe(newest);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 a final survivor EIO blocks the end prune too", async () => {
    const i = install(), first = await boot(i, timed(i, 9));
    const a = await runAndPrune(first), parked = join(i.parent, a.file);
    renameSync(join(i.dest, a.file), parked);
    timed(i, 10); const b = await runAndPrune(first);
    timed(i, 11); const c = await runAndPrune(first);
    expect([a.outcome, b.outcome, c.outcome]).toEqual(["proven", "proven", "proven"]);
    await waitForExit(first.child, { signal: "SIGTERM" });
    renameSync(parked, join(i.dest, a.file));
    const s = await boot(i, { ...timed(i, 12), MURAGE_TEST_BACKUP_DISK: "drive:1", MURAGE_TEST_PRUNE_LOOK: b.file, MURAGE_TEST_PRUNE_SKIP: "2" }, FROZEN);
    const last = await runAndPrune(s);
    expect(last.code).toMatch(/^NO_SPACE_DRIVE:/);
    const done = `backup prune done id=${last.id}`;
    expect(await until(async () => count(s.log(), done) === 2 || undefined, 20_000)).toBe(true);
    expect([listed(i.dest), count(s.log(), `${done} removed=0 listing`)]).toEqual([[a.file, b.file, c.file, "look-failed"], 2]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 proof history keeps 09:00 when a foreign 10:00 reservation precedes 11:00", async () => {
    const i = install(), first = await boot(i, timed(i, 9));
    const morning = await runAndPrune(first);
    expect(morning.outcome).toBe("proven");
    await waitForExit(first.child, { signal: "SIGTERM" });
    const collision = await boot(i, { ...timed(i, 10), MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_FILL_CLAIM: "ok" }, FROZEN);
    const failed = await runAndPrune(collision);
    expect(failed.code).toBe("NAME_TAKEN");
    await waitForExit(collision.child, { signal: "SIGTERM" });
    const foreign = runOwn(ours("2026-11-02", "10-00"), failed.id);
    const s = await boot(i, timed(i, 11)), last = await runAndPrune(s);
    expect(last.outcome).toBe("proven");
    expect(listed(i.dest)).toEqual([morning.file, foreign, last.file]);
    expect(readFileSync(join(i.dest, foreign), "utf8")).toBe("other file");
    expect(openArchive(join(i.dest, morning.file), i.keyFile).has("MURAGE-BACKUP-2.json")).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it.each(["modified time", "first byte", "last byte", "deletion target", "newer lookup"])("W11 proof history rejects a changed %s on a full drive", async change => {
    const i = install(), stamp = 1_700_000_000;
    writeFileSync(join(i.data, "workspaces", "sample.bin"), randomBytes(160 * 1024));
    const first = await boot(i, { ...timed(i, 9), MURAGE_TEST_FILE_TIME: String(stamp) }, FROZEN);
    const a = await runAndPrune(first), parked = join(i.parent, a.file);
    renameSync(join(i.dest, a.file), parked); // as if the earlier prune never saw this copy
    timed(i, 10); const b = await runAndPrune(first);
    timed(i, 11); const c = await runAndPrune(first);
    expect([a.outcome, b.outcome, c.outcome]).toEqual(["proven", "proven", "proven"]);
    await waitForExit(first.child, { signal: "SIGTERM" });
    renameSync(parked, join(i.dest, a.file));
    const newer = ours("2026-11-02", "12-00"), lookup = change === "newer lookup";
    if (lookup) writeFileSync(join(i.dest, newer), "other file");
    const file = join(i.dest, change === "deletion target" ? a.file : c.file);
    const bytes = readFileSync(file);
    expect(bytes.length).toBeGreaterThan(128 * 1024);
    if (!lookup) {
      if (change !== "modified time") bytes[change === "last byte" ? bytes.length - 1 : 0] ^= 1;
      writeFileSync(file, bytes);
      utimesSync(file, 0, change === "modified time" ? stamp + 1 : stamp);
    }
    const before = listed(i.dest);
    const s = await boot(i, { ...timed(i, 13), MURAGE_TEST_BACKUP_DISK: "drive:1", MURAGE_TEST_PRUNE_LOOK: lookup ? newer : "" }, FROZEN);
    const last = await runAndPrune(s);
    expect(last.code).toMatch(/^NO_SPACE_DRIVE:/);
    expect(await until(async () => count(s.log(), `backup prune done id=${last.id}`) === 2 || undefined, 20_000)).toBe(true);
    expect(listed(i.dest)).toEqual(lookup ? [...before, "look-failed"].sort() : before);
    expect(sha(readFileSync(file))).toBe(sha(bytes));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it.each([17, 43, 3])("W11 proof history mixed order seed %i keeps only matching copies in the rotation", async seed => {
    const i = install(), s = await boot(i, timed(i, 8));
    const order = ["proven", "foreign", "unproven", "proven", "proven"];
    for (let n = order.length; n > 1; n--) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const j = seed % n;
      [order[n - 1], order[j]] = [order[j], order[n - 1]];
    }
    const proven: string[] = [], untouched = new Map<string, string>();
    for (const [index, kind] of order.entries()) {
      const hour = 10 + index;
      timed(i, hour);
      if (kind === "foreign") {
        const name = ours("2026-11-02", `${hour}-00`);
        writeFileSync(join(i.dest, name), "other file");
        untouched.set(name, sha(Buffer.from("other file")));
      } else {
        if (kind === "unproven") renameSync(i.keyFile, i.keyFile + ".away");
        const last = await runAndPrune(s);
        expect(last.outcome).toBe(kind === "unproven" ? "not-proven" : "proven");
        if (kind === "unproven") {
          renameSync(i.keyFile + ".away", i.keyFile);
          untouched.set(last.file, sha(readFileSync(join(i.dest, last.file))));
        } else proven.push(last.file);
      }
    }
    expect(listed(i.dest)).toEqual([...untouched.keys(), ...proven.slice(-2)].sort());
    const status = (await s.api("/api/backup/status")).body!;
    expect(JSON.stringify(status)).not.toContain("edges");
    expect(Object.keys(JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")).pruneProofs).sort()).toEqual(proven.slice(-2));
    for (const [file, hash] of untouched) expect(sha(readFileSync(join(i.dest, file)))).toBe(hash);
    for (const file of proven.slice(-2)) expect(openArchive(join(i.dest, file), i.keyFile).has("MURAGE-BACKUP-2.json")).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 proof history keeps the last recoverable copy after an equal-length replacement", async () => {
    const i = install(), first = await boot(i, timed(i, 9));
    renameSync(i.keyFile, i.keyFile + ".away");
    const a = await runAndPrune(first), parked = join(i.parent, a.file);
    expect(a.outcome).toBe("not-proven");
    renameSync(join(i.dest, a.file), parked);
    renameSync(i.keyFile + ".away", i.keyFile);
    timed(i, 10); const b = await runAndPrune(first);
    expect(b.outcome).toBe("proven");
    await waitForExit(first.child, { signal: "SIGTERM" });
    renameSync(parked, join(i.dest, a.file));
    const other = randomBytes(b.bytes);
    writeFileSync(join(i.dest, b.file), other);
    const s = await boot(i, { ...timed(i, 11), MURAGE_TEST_BACKUP_DISK: "drive:1" });
    expect((await runAndPrune(s)).code).toMatch(/^NO_SPACE_DRIVE:/);
    expect(listed(i.dest)).toEqual([a.file, b.file]);
    expect(sha(readFileSync(join(i.dest, b.file)))).toBe(sha(other));
    expect(openArchive(join(i.dest, a.file), i.keyFile).has("MURAGE-BACKUP-2.json")).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it.each(["target", "survivors", "last proof"])("W11 proof history rechecks the %s after listing", async change => {
    const i = install(), s = await boot(i, { ...timed(i, 9), MURAGE_TEST_BACKUP_PRUNE_HOLD_MS: "4000" });
    const a = await runAndPrune(s);
    timed(i, 10); const b = await runAndPrune(s);
    timed(i, 11); const id = (await s.api("/api/backup/run", {})).body!.id;
    const held = await until(async () => s.log().includes(`backup prune hold id=${id}`) || undefined, 20_000);
    expect(held).toBe(true);
    const c = ours("2026-11-02", "11-00");
    if (change === "last proof") {
      renameSync(join(i.dest, c), join(i.parent, c));
      expect((await s.api("/api/backup/status")).body?.headline.state).toBe("FIRST");
      renameSync(join(i.parent, c), join(i.dest, c));
    }
    const changed = change === "target" ? [a.file] : change === "survivors" ? [b.file, c] : [];
    for (const file of changed) writeFileSync(join(i.dest, file), "other file");
    await until(async () => s.log().includes(`backup prune done id=${id}`) || undefined, 20_000);
    expect(listed(i.dest)).toEqual([a.file, b.file, c]);
    for (const file of changed) expect(readFileSync(join(i.dest, file), "utf8")).toBe("other file");
    expect(s.log()).toContain(`backup prune done id=${id} removed=0`);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it.each(["NAME_TAKEN", "low space", "earlier proof"])("W11 a foreign name cannot retire the last recoverable copy after %s", async trigger => {
    const i = install(), clock = join(i.parent, "clock");
    const first = await boot(i, { MURAGE_TEST_BACKUP_CLOCK: clock });
    const earlier = trigger === "earlier proof";
    if (earlier) {
      writeFileSync(clock, String(Date.UTC(2026, 9, 31)));
      expect((await runAndPrune(first)).outcome).toBe("proven");
    }
    writeFileSync(clock, String(Date.UTC(2026, 10, 1)));
    renameSync(i.keyFile, `${i.keyFile}.away`);
    const saved = await runAndPrune(first);
    expect(saved).toMatchObject({ outcome: "not-proven", code: "key-missing" });
    await waitForExit(first.child, { signal: "SIGTERM" });
    renameSync(`${i.keyFile}.away`, i.keyFile);
    writeFileSync(clock, String(Date.UTC(2026, 10, 2)));
    const full = trigger === "low space";
    const foreign = runOwn(ours("2026-11-02"), "12345678");
    if (full) writeFileSync(join(i.dest, foreign), "other file");
    const s = await boot(i, { MURAGE_TEST_BACKUP_CLOCK: clock, MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_FILL_CLAIM: "ok",
      ...(full ? { MURAGE_TEST_BACKUP_DISK: "drive:1" } : {}) }, FROZEN);
    const last = await runAndPrune(s);
    expect(last).toMatchObject({ outcome: "failed", code: full ? expect.stringMatching(/^NO_SPACE_DRIVE:/) : "NAME_TAKEN" });
    expect(s.log()).toContain(`backup prune done id=${last.id}`);
    const file = join(i.dest, saved.file);
    expect([existsSync(file) && openArchive(file, i.keyFile).has("MURAGE-BACKUP-2.json"), listed(i.dest).length]).toEqual([true, earlier ? 3 : 2]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 a foreign name cannot retire old copies when the recorded file changed", async () => {
    const i = install(), first = await boot(i);
    const proved = await runAndPrune(first);
    expect(proved.outcome).toBe("proven");
    await waitForExit(first.child, { signal: "SIGTERM" });
    writeFileSync(join(i.dest, proved.file), "changed");
    put(i.dest, [...days("2025-12-28", 10).map(d => ours(d)), ours("2025-12-28", "23-30", " NOT PROVEN")]);
    const before = listed(i.dest), s = await boot(i, { MURAGE_BACKUP_AGE: "" });
    const failed = await runAndPrune(s);
    expect(failed.code).toBe("AGE_TOOL_MISSING");
    expect(listed(i.dest)).toEqual(before);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("A5 a failed reservation look blocks publication", async () => {
    const i = install();
    const s = await boot(i, { MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_FILL_CLAIM: "EIO" }, FROZEN);
    const last = await runAndPrune(s);
    const file = listed(i.dest).find(n => n.endsWith(` ${last.id}.age`));
    expect([last.outcome, last.code, file && sha(readFileSync(join(i.dest, file)))]).toEqual(["failed", "NAME_TAKEN", sha(Buffer.from("other file"))]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 N=1000 daily backups over 400 days: a proven run leaves the 7 newest days + 4 weeks (11), and every old 64-hex file, other key, master, foreign file, link, subfolder and empty name; a second run the same day replaces today's", async ({ signal }) => {
    const i = install(), other = key() === "0000" ? "0001" : "0000";
    const span = days("2025-12-28", 400); // 2025-12-28 is a Sunday
    put(i.dest, [...span.map(d => ours(d)), ...span.map(d => ours(d, "11-00")), ...span.slice(0, 200).map(d => ours(d, "05-00")), ours("2025-06-01", "12-00", " NOT PROVEN")]);
    const untouched = [...Array.from({ length: 6 }, (_, n) => `${createHash("sha256").update(`old-${n}`).digest("hex")}.age`),
      ours("2025-12-28", "23-00", "", other), ours("2025-12-28", "10-00", "", other), `Murage master backup 2025-01-05 10-00 (key ${key()}).age`, "fixture-notes.txt"];
    put(i.dest, untouched);
    recordProof(i, ours("2025-12-28"));
    untouched.push(ours("2025-06-01", "12-00", " NOT PROVEN"));
    mkdirSync(join(i.dest, ours("2025-01-01", "09-00"))); symlinkSync("fixture-notes.txt", join(i.dest, ours("2025-12-26", "23-30")));
    writeFileSync(join(i.dest, ours("2025-12-27", "23-30")), ""); // an empty run-id claim: never counted, never removed
    untouched.push(ours("2025-01-01", "09-00"), ours("2025-12-26", "23-30"), ours("2025-12-27", "23-30"));
    // KEEP 1: today's run + 12-23..12-28; KEEP 2 (of the files not in KEEP 1, the newest of each week): 12-28 11-00 for the week of
    // Mon 12-22 (12-22 itself goes), then the Sundays 12-21, 12-14, 12-07.
    const kept = [...[...days("2025-12-28", 6), "2025-12-21", "2025-12-14", "2025-12-07"].map(d => ours(d)), ours("2025-12-28", "11-00")];
    const s = await boot(i);
    const first = await runAndPrune(s, signal);
    expect(listed(i.dest)).toEqual([...untouched, ...kept, first?.file].sort());
    // The second run is today's newest (KEEP 1); the first now stands for this week (KEEP 2), so the oldest week (12-07) goes.
    const second = await runAndPrune(s, signal);
    expect(listed(i.dest)).toEqual([...untouched, ...kept.filter(n => n !== ours("2025-12-07")), first?.file, second?.file].sort());
    expect([first?.outcome, second?.outcome, second?.file !== first?.file]).toEqual(["proven", "proven", true]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W11 N=10 and a run that FAILED: the prune still runs; 7 days + 1 week kept, both newer and older NOT PROVEN files kept", async () => {
    const i = install();
    put(i.dest, [...days("2025-12-28", 10).map(d => ours(d)), ours("2025-12-28", "23-30", " NOT PROVEN"), ours("2025-12-20", "12-00", " NOT PROVEN")]);
    recordProof(i, ours("2025-12-28"));
    const s = await boot(i, { MURAGE_BACKUP_AGE: "" });
    const last = await runAndPrune(s);
    expect(listed(i.dest)).toEqual([...days("2025-12-28", 7).map(d => ours(d)), ours("2025-12-21"), ours("2025-12-28", "23-30", " NOT PROVEN"), ours("2025-12-20", "12-00", " NOT PROVEN")].sort());
    expect([last?.outcome, last?.code]).toEqual(["failed", "AGE_TOOL_MISSING"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 clock set back: files dated after today fill the 7 days and 4 weeks, and the file this run proved is still kept", async () => {
    const i = install();
    const later = [...days("2099-01-04", 7), "2098-11-01", "2098-10-01", "2098-09-01", "2098-08-01"].map(d => ours(d));
    put(i.dest, [...later, ours("2098-08-01", "10-00")]);
    recordProof(i, ours("2099-01-04"));
    const s = await boot(i);
    const last = await runAndPrune(s);
    expect(listed(i.dest)).toEqual([...later, last?.file].sort());
    expect(last?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11/W22 clock set back with the key file away: the NOT PROVEN file this run wrote is kept (it is the day's only backup)", async () => {
    const i = install();
    const later = [...days("2099-01-04", 7), "2098-11-01", "2098-10-01", "2098-09-01", "2098-08-01"].map(d => ours(d));
    put(i.dest, [...later, ours("2098-08-01", "10-00")]);
    recordProof(i, ours("2099-01-04"));
    rmSync(i.keyFile);
    const s = await boot(i);
    const last = await runAndPrune(s);
    expect(listed(i.dest)).toEqual([...later, last?.file].sort());
    expect([last?.outcome, last?.code, last?.file?.endsWith(" NOT PROVEN.age")]).toEqual(["not-proven", "key-missing", true]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 a daily folder that is a link into the data folder: the run is refused and nothing in the data folder is pruned (Astra on 1862233eb0 H1)", async () => {
    const i = install(), inner = join(i.data, "workspaces", "fixture-inside"), link = join(i.parent, "fixture-daily-link");
    mkdirSync(inner); symlinkSync(inner, link, "dir");
    const names = [ours("2025-12-28"), ours("2025-12-28", "10-00"), ours("2025-12-28", "09-00")]; // 09-00 is outside the keep set
    put(inner, names);
    writeFileSync(join(i.control, "backup-status.json"), JSON.stringify({ setup: { on: true, folder: link, recipient: keys.recipient, keyFile: i.keyFile } }));
    recordProof({ ...i, dest: link }, names[0]);
    const s = await boot(i);
    const last = await runAndPrune(s);
    expect(listed(inner)).toEqual([...names].sort());
    expect([last?.outcome, last?.code]).toEqual(["failed", "FOLDER_INSIDE_DATA"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W11 names the publisher can never write (a 32nd day, hour 24, ' (0)') are not OURS: never removed and never take a keep place (Astra on 1862233eb0 H2)", async () => {
    const i = install();
    const names = [...days("2025-12-28", 7).map(d => ours(d)), ours("2025-12-32"), ours("2025-12-28", "24-00"), ours("2025-12-27", "23-00", " (0)"), ours("2025-12-28", "23-00", " (0999)"), ours("2025-12-28", "23-00", " (0998)")];
    put(i.dest, [...names, ours("2025-12-28", "10-00"), ours("2025-12-28", "09-00")]);
    names.push(ours("2025-12-28", "10-00"));
    recordProof(i, ours("2025-12-28"));
    const s = await boot(i, { MURAGE_BACKUP_AGE: "" });
    const last = await runAndPrune(s);
    expect(listed(i.dest)).toEqual([...names].sort());
    expect([last?.outcome, last?.code]).toEqual(["failed", "AGE_TOOL_MISSING"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
  it("W11 the daily folder swapped for a link into the data folder after every check, right before the first removal: nothing in the data folder is removed (Astra on 564c7c935c H1, on e4a78ccf1e)", async () => {
    const i = install(), inner = join(i.data, "workspaces", "fixture-inside");
    const names = [ours("2025-12-28"), ours("2025-12-28", "10-00"), ours("2025-12-28", "09-00")]; // 09-00 is outside the keep set
    mkdirSync(inner); put(inner, names); put(i.dest, names);
    recordProof(i, names[0]);
    const s = await boot(i, { MURAGE_BACKUP_AGE: "", MURAGE_TEST_BACKUP_PRUNE_HOLD_MS: "4000" });
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    await until(async () => s.log().includes(`backup prune hold id=${id}`) || undefined, 20_000);
    renameSync(i.dest, `${i.dest}-moved`); symlinkSync(inner, i.dest, "dir");
    await until(async () => s.log().includes(`backup prune done id=${id}`) || undefined, 20_000);
    expect(listed(inner)).toEqual([...names].sort());
    // The swap happened at the hold, and the removal went to the folder the prune was bound to (now `-moved`), not to the new path.
    expect([s.log().includes(`backup prune hold id=${id}`), s.log().includes(`backup prune done id=${id} removed=1`)]).toEqual([true, true]);
    expect(listed(`${i.dest}-moved`)).toEqual([ours("2025-12-28"), ours("2025-12-28", "10-00")].sort());
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S3 the tick: due on today's local date, quiet first, retried, never parked (W7, W8)", () => {
  // The server's own tick (MURAGE_TEST_BACKUP_TICK_MS) on a driven clock (MURAGE_TEST_BACKUP_CLOCK, a file of epoch ms). No route
  // starts these runs: every 'reason=daily' start line comes from the tick.
  const MIN = 60_000, HOUR = 60 * MIN;
  // Written whole (a new file renamed over the old): an in-place write is seen empty by a tick that reads it mid-write, and an empty
  // clock reads as 0 (1970), before the owner's last send, which the tick counts as quiet (backup-run.ts:427) and starts a daily run
  // (W8 :1304 count 2 vs 1 on dcd2ad18b1).
  const clockAt = (i: ReturnType<typeof install>, ms: number) => { const f = join(i.parent, "clock"); writeFileSync(`${f}.next`, String(ms)); renameSync(`${f}.next`, f); return f; };
  const tickBoot = (i: ReturnType<typeof install>, ms: number, extra: Record<string, string> = {}) =>
    boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, ms), ...extra });
  const daily = (s: { log: () => string }) => count(s.log(), "reason=daily");
  const ended = (s: Awaited<ReturnType<typeof boot>>, n: number) => until(async () => (count(s.log(), "backup run end") >= n && (await s.api("/api/backup/status")).body?.lastRun) || undefined, 60_000);
  /** Ticks keep coming (100 ms) while the clock stands still: 1.5 s is 15 ticks. */
  const settle = () => new Promise(r => setTimeout(r, 1500));
  /** The tick's own fields are in the status file only (the S4 line comes in a later push). */
  const onDisk = (i: ReturnType<typeof install>) => JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")) as Record<string, any>;
  const madrid = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 1, m); // December: Madrid = UTC+1

  it.each([["README.md", "readme.md"], ["Report 10:30.md"], ["cafe\u0301.md"]])("daily proof preserves workspace names including %s", async (name, other?: string) => {
    const i = install(), folder = join(i.data, "workspaces");
    writeFileSync(join(folder, name), "first");
    if (other && !existsSync(join(folder, other))) writeFileSync(join(folder, other), "second");
    const s = await tickBoot(i, madrid(2, 10));
    const last = await ended(s, 1);
    expect(last).toMatchObject({ outcome: "proven", reason: "daily" });
    const files = openArchive(join(i.dest, last!.file), i.keyFile);
    expect(files.get(`workspaces/${name}`)?.toString()).toBe("first");
    if (other && readdirSync(folder).includes(other)) expect(files.get(`workspaces/${other}`)?.toString()).toBe("second");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("returning the key proves compressed work without unpacking it to scratch", async () => {
    const i = install();
    renameSync(i.keyFile, i.keyFile + ".away");
    writeFileSync(join(i.data, "workspaces", "large.bin"), Buffer.alloc(32 * 1024 ** 2));
    // A scratch file may grow to 8 MiB, enough for each database and the compressed readback.
    const limit = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const write = fs.writeSync;
      fs.writeSync = function(fd, ...args) {
        if (fs.fstatSync(fd).size >= 8 * 1024 ** 2) throw Object.assign(Error("full"), { code: "ENOSPC" });
        return write(fd, ...args);
      };
      syncBuiltinESMExports();`;
    const s = await tickBoot(i, madrid(2, 10), { NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(limit) });
    const first = await ended(s, 1);
    expect(first).toMatchObject({ outcome: "not-proven", code: "key-missing" });
    renameSync(i.keyFile + ".away", i.keyFile);
    const proved = await ended(s, 2);
    expect(proved).toMatchObject({ outcome: "proven", proof: true });
    expect(sha(readFileSync(join(i.dest, proved!.file)))).toBe(sha(readFileSync(join(i.dest, first!.file))));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W7 a run that FAILED: the next automatic try is at least 1 h later, at most 4 a day, and day 2 starts fresh and ends proven", async () => {
    const i = install(); rmSync(i.dest, { recursive: true });
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    expect((await ended(s, 1))?.outcome).toBe("failed");
    clockAt(i, t0 + 59 * MIN); await settle();
    expect(daily(s)).toBe(1);
    for (const n of [2, 3, 4]) { clockAt(i, t0 + (n - 1) * 61 * MIN); expect((await ended(s, n))?.outcome).toBe("failed"); }
    expect(daily(s)).toBe(4);
    clockAt(i, t0 + 9 * HOUR); await settle();
    expect(daily(s)).toBe(4);
    expect(onDisk(i).triesToday).toEqual({ day: "2026-12-02", n: 4 });
    // The owner sends just before midnight: the new day is due afresh and still waits for 10 quiet minutes (not 6 h from yesterday).
    clockAt(i, madrid(2, 23, 59)); await s.api("/api/bots/bot/messages", { threadId: "thread", text: "fixture owner message" });
    clockAt(i, madrid(3, 0, 5)); await settle();
    expect(daily(s)).toBe(4);
    mkdirSync(i.dest);
    clockAt(i, madrid(3, 0, 10)); const next = await ended(s, 5);
    expect([daily(s), next?.outcome, onDisk(i).triesToday]).toEqual([5, "proven", { day: "2026-12-03", n: 1 }]);
    clockAt(i, madrid(3, 15)); await settle();
    expect(daily(s)).toBe(5);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W7 server restarted after a failure: the 1 h wait and the day's count are kept", async () => {
    const i = install(); rmSync(i.dest, { recursive: true });
    const t0 = madrid(2, 10); let s = await tickBoot(i, t0);
    expect((await ended(s, 1))?.outcome).toBe("failed");
    await waitForExit(s.child, { signal: "SIGTERM" });
    s = await tickBoot(i, t0 + 30 * MIN); await settle();
    expect(daily(s)).toBe(0);
    clockAt(i, t0 + 61 * MIN);
    expect([(await ended(s, 1))?.outcome, onDisk(i).triesToday]).toEqual(["failed", { day: "2026-12-02", n: 2 }]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W7 owner Stop: 0 automatic tries more that day, 1 the next day", async () => {
    const i = install();
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "copying" });
    await until(async () => (await s.api("/api/backup/status")).body?.running?.step === "copying" || undefined);
    await s.api("/api/backup/stop", {});
    expect((await ended(s, 1))?.outcome).toBe("stopped-by-owner");
    rmSync(i.dest, { recursive: true });
    expect((await s.api("/api/backup/run", {})).body?.started).toBe(true);
    expect((await ended(s, 2))?.outcome).toBe("failed");
    mkdirSync(i.dest);
    clockAt(i, t0 + 5 * HOUR); await settle();
    expect(daily(s)).toBe(1);
    clockAt(i, madrid(3, 9));
    expect(await until(async () => daily(s) === 2 || undefined, 30_000)).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W7/W22 key file away: today's NOT PROVEN file is the day's one file; the next day writes one more", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    // A Back up now that fails later that day does not reopen it.
    rmSync(i.dest, { recursive: true });
    expect((await s.api("/api/backup/run", {})).body?.started).toBe(true);
    expect((await ended(s, 2))?.outcome).toBe("failed");
    clockAt(i, t0 + 2 * HOUR); await settle(); clockAt(i, t0 + 7 * HOUR); await settle();
    expect(daily(s)).toBe(1);
    mkdirSync(i.dest);
    clockAt(i, madrid(3, 9));
    expect((await ended(s, 3))?.code).toBe("key-missing");
    expect(daily(s)).toBe(2);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the key file returns mid-day: ONLY the proof is run on today's NOT PROVEN file, which gets a proven copy; no new backup that day", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code, readdirSync(i.dest)]).toEqual(["not-proven", "key-missing", [first?.file]]);
    const ino = sha(readFileSync(join(i.dest, first!.file)));
    clockAt(i, t0 + 3 * HOUR); await settle();
    expect(count(s.log(), "backup run start")).toBe(1);
    renameSync(`${i.keyFile}.away`, i.keyFile);
    const proved = await ended(s, 2);
    const name = first!.file.replace(" NOT PROVEN.age", ".age"), left = await filesAfterCleanup(i.dest, 2);
    expect([proved?.outcome, proved?.proof, proved?.file, left]).toEqual(["proven", true, name, [first!.file, name].sort()]);
    expect([sha(readFileSync(join(i.dest, name))), onDisk(i).lastProven?.file]).toEqual([ino, name]);
    expect(sha(readFileSync(join(i.dest, first!.file)))).toBe(ino);
    expect(Object.keys(onDisk(i).pruneProofs)).toEqual([name]);
    clockAt(i, t0 + 9 * HOUR); await settle();
    expect([count(s.log(), "backup run start"), count(s.log(), "proof-only"), readdirSync(i.dest).sort()]).toEqual([2, 1, [first!.file, name].sort()]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the key file returns but today's file fails its proof: it stays NOT PROVEN and the next try writes a fresh backup under the normal rule", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const f = join(i.dest, first!.file), bytes = readFileSync(f); bytes[bytes.length >> 1] ^= 0xff; writeFileSync(f, bytes);
    clockAt(i, t0 + 2 * HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    const proved = await ended(s, 2);
    expect([proved?.outcome, proved?.proof, proved?.code, proved?.file]).toEqual(["not-proven", true, "the backup does not open with your key", first?.file]);
    clockAt(i, t0 + 2 * HOUR + 61 * MIN);
    const fresh = await ended(s, 3);
    expect([fresh?.outcome, fresh?.proof, daily(s), count(s.log(), "proof-only")]).toEqual(["proven", undefined, 3, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("GitHub #50 a not-proven file from an earlier version whose list calls messages.db an ordinary file is never proven later; the next try is a fresh backup", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    // The same archive with that one word changed in its list, at the same length (the unread format number makes the room).
    const f = join(i.dest, first!.file), tar = gunzipSync(execFileSync(keys.ageExecutable, ["--decrypt", "--identity", `${i.keyFile}.away`, f], { maxBuffer: 1 << 30 }));
    const at = tar.lastIndexOf('{"format":2,"count"'), list = tar.subarray(at).toString("latin1"), was = '"name":"messages.db","kind":"db"';
    expect(list.split(was).length).toBe(2);
    const old = list.replace('"format":2,', " ".repeat(9)).replace(was, '"name":"messages.db","kind":"file"');
    expect(old.length).toBe(list.length); tar.write(old, at, "latin1");
    writeFileSync(f, execFileSync(keys.ageExecutable, ["--encrypt", "--recipient", keys.recipient], { input: gzipSync(tar), maxBuffer: 1 << 30 }));
    clockAt(i, t0 + 2 * HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    const proved = await ended(s, 2);
    expect([proved?.outcome, proved?.proof, proved?.code]).toEqual(["not-proven", true, "the entry messages.db was not copied as a database"]);
    clockAt(i, t0 + 2 * HOUR + 61 * MIN);
    const fresh = await ended(s, 3);
    expect([fresh?.outcome, fresh?.proof]).toEqual(["proven", undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the key file returns while the drive is away: the proof-only run fails at the folder, is tried again after the hour, and the file gets a proven copy", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    renameSync(i.dest, `${i.dest}-away`); clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    const miss = await ended(s, 2);
    expect([miss?.outcome, miss?.step, miss?.proof, miss?.file]).toEqual(["failed", "check", true, first?.file]);
    renameSync(`${i.dest}-away`, i.dest);
    clockAt(i, t0 + HOUR + 59 * MIN); await settle();
    expect(count(s.log(), "backup run start")).toBe(2);
    clockAt(i, t0 + 2 * HOUR + 2 * MIN);
    const proved = await ended(s, 3), name = first!.file.replace(" NOT PROVEN.age", ".age"), left = await filesAfterCleanup(i.dest, 2);
    expect([proved?.outcome, proved?.proof, proved?.file, left, count(s.log(), "proof-only")]).toEqual(["proven", true, name, [first!.file, name].sort(), 2]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the NOT PROVEN file replaced right after its proof read it: the proven name holds the very bytes proven, never the replacement (Astra on c3f9576fa1)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "proved", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const f = join(i.dest, first!.file), proven = sha(readFileSync(f)), size = statSync(f).size, kept = join(i.control, "work", "proved.age");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // Swapped once the proof has read the whole file back (its kept copy is complete), before the rename.
    const read = await until(async () => (existsSync(kept) && statSync(kept).size === size) || undefined);
    writeFileSync(`${f}.new`, randomBytes(size)); renameSync(`${f}.new`, f);
    const proved = await ended(s, 2), name = first!.file.replace(" NOT PROVEN.age", ".age");
    expect([read, proved?.outcome, proved?.proof, proved?.file]).toEqual([true, "proven", true, name]);
    expect(sha(readFileSync(join(i.dest, name)))).toBe(proven);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("GitHub #50 a backup without the rows SQLite recovered says so while it is not proven, and still after its proof", async () => {
    const i = install(), said = "Recovered database fragments were not included. They are still on this computer."; renameSync(i.keyFile, `${i.keyFile}.away`);
    const db = new DatabaseSync(join(i.data, "messages.db")); db.exec("CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0)"); db.close();
    const t0 = madrid(2, 10), s = await tickBoot(i, t0), line = async () => (await s.api("/api/backup/status")).body?.headline as { state: string; line: string };
    expect((await ended(s, 1))?.code).toBe("key-missing");
    expect(await line()).toMatchObject({ state: "NOT PROVEN", line: expect.stringContaining(said) });
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    expect((await ended(s, 2))?.outcome).toBe("proven");
    expect(await line()).toMatchObject({ state: "GOOD", line: expect.stringContaining(said) });
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the owner stops the proof-only run: no automatic proof or backup more that day (Astra on 27e535f90b)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "proved", MURAGE_TEST_BACKUP_HOLD_MS: "60000" });
    expect((await ended(s, 1))?.code).toBe("key-missing");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    const held = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.proof && r.step === "proof" ? r : undefined; });
    await s.api("/api/backup/stop", {});
    const stopped = await ended(s, 2);
    expect([!!held, stopped?.outcome, stopped?.proof]).toEqual([true, "stopped-by-owner", true]);
    clockAt(i, t0 + 2 * HOUR + 2 * MIN); await settle(); clockAt(i, t0 + 9 * HOUR); await settle();
    expect(count(s.log(), "backup run start")).toBe(2);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the drive stores the proof-only run's new copy wrong: it never takes the proven name; the day stays NOT PROVEN and the next run proves it (MAIN-RULING :14658)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "copied", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const size = statSync(join(i.dest, first!.file)).size;
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // The whole copy is on the drive (held right after it); one byte of it changes in place, the same file, as a bad drive returns it.
    const copy = await until(async () => { const n = readdirSync(i.dest).find(f => f.endsWith(".partial")); return n && statSync(join(i.dest, n)).size === size ? join(i.dest, n) : undefined; });
    const bytes = readFileSync(copy!); bytes[bytes.length >> 1] ^= 0xff; writeFileSync(copy!, bytes, { flag: "r+" });
    const proved = await ended(s, 2), left = await filesAfterCleanup(i.dest, 1);
    expect([proved?.outcome, proved?.proof, proved?.code, proved?.file]).toEqual(["not-proven", true, "the backup does not open with your key", first?.file]);
    expect([left, onDisk(i).lastProven]).toEqual([[first?.file], undefined]);
    clockAt(i, t0 + 2 * HOUR + 2 * MIN);
    const fresh = await ended(s, 3);
    expect([fresh?.outcome, fresh?.proof, daily(s), count(s.log(), "proof-only")]).toEqual(["proven", undefined, 3, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 another file put at the proof-only run's copy name after its proof: never reported proven; the day's file is proved again after the hour (MAIN-RULING :14658)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "naming", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const f = join(i.dest, first!.file), proven = sha(readFileSync(f)), size = statSync(f).size;
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // Held at 'naming': the copy has been proved; the name is swapped for another file before it is published.
    const held = await until(async () => { const r = (await s.api("/api/backup/status")).body?.running; return r?.proof && r.step === "naming" || undefined; });
    const copy = join(i.dest, readdirSync(i.dest).find(n => n.endsWith(".partial"))!);
    writeFileSync(`${copy}.new`, randomBytes(size)); renameSync(`${copy}.new`, copy);
    const swapped = await ended(s, 2);
    const name = first!.file.replace(" NOT PROVEN.age", ".age");
    expect([held, swapped?.outcome, swapped?.step, swapped?.proof, swapped?.file, onDisk(i).lastProven, existsSync(join(i.dest, name))]).toEqual([true, "failed", "naming", true, first?.file, undefined, false]);
    clockAt(i, t0 + 2 * HOUR + 2 * MIN);
    const again = await ended(s, 3);
    expect([again?.outcome, again?.proof, sha(readFileSync(join(i.dest, again!.file))), onDisk(i).lastProven?.file]).toEqual(["proven", true, proven, again?.file]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 another file put at the proven name while it is read back: never reported proven, moved off the proven name; proved again after the hour (Astra precheck on 8cbdb6597c)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "named", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const f = join(i.dest, first!.file), proven = sha(readFileSync(f)), size = statSync(f).size, name = first!.file.replace(" NOT PROVEN.age", ".age");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // Held after the named file was read back (its bytes match); another file takes the name before the run ends.
    const held = await until(async () => ((await s.api("/api/backup/status")).body?.running?.step === "naming" && existsSync(join(i.dest, name))) || undefined);
    await new Promise(r => setTimeout(r, 1000));
    writeFileSync(join(i.dest, "swap.tmp"), randomBytes(size)); renameSync(join(i.dest, "swap.tmp"), join(i.dest, name));
    const swapped = await ended(s, 2);
    expect([held, swapped?.outcome, swapped?.step, onDisk(i).lastProven, existsSync(join(i.dest, name))]).toEqual([true, "failed", "naming", undefined, false]);
    clockAt(i, t0 + 2 * HOUR + 2 * MIN);
    const again = await ended(s, 3);
    expect([again?.outcome, again?.proof, sha(readFileSync(join(i.dest, again!.file))), onDisk(i).lastProven?.file]).toEqual(["proven", true, proven, again?.file]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the proven name's read-back fails: the file is moved off the proven name, never reported proven; proved again after the hour (MAIN-RULING :14721)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "reading", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const f = join(i.dest, first!.file), proven = sha(readFileSync(f)), name = first!.file.replace(" NOT PROVEN.age", ".age");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // Named, before its read-back: what is at the name now cannot be read (a link to nothing: the read fails as a lost drive's does).
    const held = await until(async () => ((await s.api("/api/backup/status")).body?.running?.step === "naming" && existsSync(join(i.dest, name))) || undefined);
    rmSync(join(i.dest, name)); symlinkSync(join(i.dest, "gone.age"), join(i.dest, name));
    const failed = await ended(s, 2);
    const moved = readdirSync(i.dest).filter(n => n.includes(" NOT PROVEN") && lstatSync(join(i.dest, n)).isSymbolicLink()).length;
    expect([held, failed?.outcome, failed?.step, onDisk(i).lastProven, readdirSync(i.dest).includes(name), moved, count(s.log(), "backup run unmoved id=")]).toEqual([true, "failed", "naming", undefined, false, 1, 0]);
    clockAt(i, t0 + 2 * HOUR + 2 * MIN);
    const again = await ended(s, 3);
    expect([again?.outcome, again?.proof, sha(readFileSync(join(i.dest, again!.file))), onDisk(i).lastProven?.file]).toEqual(["proven", true, proven, again?.file]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the proven name's read-back fails and the move off it fails too: never reported proven and the failed move is logged (MAIN-RULING :14721)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "reading", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const name = first!.file.replace(" NOT PROVEN.age", ".age");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // A folder at the proven name: its read fails and it can be neither linked nor renamed onto a file (the bound: read and move fail).
    const held = await until(async () => ((await s.api("/api/backup/status")).body?.running?.step === "naming" && existsSync(join(i.dest, name))) || undefined);
    rmSync(join(i.dest, name)); mkdirSync(join(i.dest, name));
    const failed = await ended(s, 2);
    expect([held, failed?.outcome, failed?.step, onDisk(i).lastProven, /backup run unmoved id=\S+ code=(\w+)/.exec(s.log())?.[1]]).toEqual([true, "failed", "naming", undefined, "ENOTDIR"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 a failed reservation look blocks the move off a damaged name", async () => {
    const i = install(), t0 = madrid(2, 10);
    renameSync(i.keyFile, `${i.keyFile}.away`);
    const s = await boot(i, { MURAGE_TEST_BACKUP_CLOCK: clockAt(i, t0), MURAGE_TEST_BACKUP_TICK_MS: "100",
      MURAGE_TEST_BACKUP_HOLD_STEP: "reading", MURAGE_TEST_BACKUP_HOLD_MS: "4000", MURAGE_TEST_FILL_CLAIM: "EIO" }, FROZEN);
    const first = await ended(s, 1);
    expect(first?.code).toBe("key-missing");
    const name = join(i.dest, first.file.replace(" NOT PROVEN.age", ".age"));
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    expect(await until(async () => existsSync(name) || undefined)).toBe(true);
    writeFileSync(name, "damaged");
    const failed = await ended(s, 2);
    const claim = join(i.dest, runOwn(first.file, failed.id));
    expect([failed.outcome, failed.code, s.log().includes(`backup run unmoved id=${failed.id} code=NAME_TAKEN`), existsSync(claim) && readFileSync(claim, "utf8")])
      .toEqual(["failed", "PROVE_NAME", true, "other file"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("W22 the backup folder's path leads to another folder while a file is moved off the proven name: nothing in that folder is touched (ASTRA :14726)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "reading,moving", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const name = first!.file.replace(" NOT PROVEN.age", ".age");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    const held = await until(async () => ((await s.api("/api/backup/status")).body?.running?.step === "naming" && existsSync(join(i.dest, name))) || undefined);
    rmSync(join(i.dest, name)); symlinkSync(join(i.dest, "gone.age"), join(i.dest, name));
    // Held inside the move (it has taken its NOT PROVEN name): the folder's path now leads to another folder with a file of that name.
    const moving = await until(async () => readdirSync(i.dest).some(n => n.includes(" NOT PROVEN") && n !== first!.file) || undefined);
    const other = randomBytes(4096);
    renameSync(i.dest, `${i.dest}.was`); mkdirSync(i.dest); writeFileSync(join(i.dest, name), other);
    const failed = await ended(s, 2);
    expect([held, moving, failed?.outcome, onDisk(i).lastProven, existsSync(join(i.dest, name)) && sha(readFileSync(join(i.dest, name)))]).toEqual([true, true, "failed", undefined, sha(other)]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W22 the backup folder's path leads to another folder before a file is moved off the proven name: nothing in that folder is touched, the move is logged (Astra precheck on 854294e460)", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const t0 = madrid(2, 10), s = await tickBoot(i, t0, { MURAGE_TEST_BACKUP_HOLD_STEP: "reading", MURAGE_TEST_BACKUP_HOLD_MS: "8000" });
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    const name = first!.file.replace(" NOT PROVEN.age", ".age");
    clockAt(i, t0 + HOUR); renameSync(`${i.keyFile}.away`, i.keyFile);
    // Named, before its read-back: the folder's path now leads to another folder holding another file of that name.
    const held = await until(async () => ((await s.api("/api/backup/status")).body?.running?.step === "naming" && existsSync(join(i.dest, name))) || undefined);
    const other = randomBytes(4096);
    renameSync(i.dest, `${i.dest}.was`); mkdirSync(i.dest); writeFileSync(join(i.dest, name), other);
    const failed = await ended(s, 2);
    expect([held, failed?.outcome, onDisk(i).lastProven, existsSync(join(i.dest, name)) && sha(readFileSync(join(i.dest, name))), /backup run unmoved id=\S+ code=(\w+)/.exec(s.log())?.[1]]).toEqual([true, "failed", undefined, sha(other), "FOLDER_MOVED"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W8 due follows the CURRENT zone: proven 'today' in Madrid is due in Kuala Lumpur; Madrid's next day starts after midnight", async () => {
    const i = install();
    const status = JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8"));
    writeFileSync(join(i.control, "backup-status.json"), JSON.stringify({ ...status, lastProven: { at: Date.UTC(2026, 11, 2, 10, 0), file: "Murage backup 2026-12-02 11-00 (key 0000).age", bytes: 1 } }));
    const t = Date.UTC(2026, 11, 2, 22, 45); // Madrid 2 Dec 23:45, Kuala Lumpur 3 Dec 06:45
    let s = await tickBoot(i, t, { TZ: "Asia/Kuala_Lumpur" });
    expect((await ended(s, 1))?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
    writeFileSync(join(i.control, "backup-status.json"), JSON.stringify({ ...status, lastProven: { at: Date.UTC(2026, 11, 2, 10, 0), file: "x.age", bytes: 1 } }));
    s = await tickBoot(i, t); await settle();
    expect(daily(s)).toBe(0);
    clockAt(i, Date.UTC(2026, 11, 2, 23, 5)); // Madrid 3 Dec 00:05: asleep over midnight, the new day is due
    expect((await ended(s, 1))?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W8 the owner sent something: no start for 10 min; never quiet for 6 h starts anyway; Back up now starts at once", async () => {
    const i = install();
    const status = JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8"));
    writeFileSync(join(i.control, "backup-status.json"), JSON.stringify({ ...status, lastProven: { at: madrid(2, 9), file: "x.age", bytes: 1 } }));
    const s = await tickBoot(i, madrid(2, 23, 55));
    // The owner attempt counts before the keyless fixture can start an engine or record the send (DECISIONS D82).
    const send = async () => {
      const r = await s.api("/api/bots/bot/messages", { threadId: "thread", text: "fixture owner message" });
      if (r.status === 409) expect(r.body?.error).toMatch(/^Choose a model for this bot/);
      else expect([200, 201, 202, 503], JSON.stringify(r.body)).toContain(r.status);
    };
    await send();
    clockAt(i, madrid(3, 0, 1)); await settle();
    expect(daily(s)).toBe(0);
    clockAt(i, madrid(3, 0, 6));
    expect((await ended(s, 1))?.outcome).toBe("proven");
    const day4 = madrid(4, 0, 1); clockAt(i, day4 - 2 * MIN); await send(); clockAt(i, day4); await settle();
    // The clock moves 5 min at a time and the owner sends at each: never 10 quiet minutes before the 6 h mark.
    for (let m = 5; m <= 355; m += 5) { clockAt(i, day4 + m * MIN); await send(); }
    await settle();
    expect(daily(s)).toBe(1);
    clockAt(i, day4 + 361 * MIN); await send();
    expect((await ended(s, 2))?.outcome).toBe("proven");
    expect(daily(s)).toBe(2);
    await send();
    expect((await s.api("/api/backup/run", {})).body?.started).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S5 auto-prune: a name is removed only while it is the file the listing judged", () => {
  const key = () => backupKeyName(keys.recipient);
  const ours = (day: string, time = "23-00") => `Murage backup ${day} ${time} (key ${key()}).age`;
  const put = (dest: string, names: string[]) => { for (const n of names) writeFileSync(join(dest, n), "x"); };
  const listed = (dest: string) => readdirSync(dest).sort();
  it("W11 a file the listing judged OURS, replaced by a link after every check, right before its removal: the link is not removed (Astra on 15927baaba)", async () => {
    const i = install(), target = join(i.data, "workspaces", "note-1.md");
    const names = [ours("2025-12-28"), ours("2025-12-28", "10-00"), ours("2025-12-28", "09-00"), ours("2025-12-28", "08-00")]; // 08-00, 09-00 go
    put(i.dest, names);
    recordProof(i, names[0]);
    const s = await boot(i, { MURAGE_BACKUP_AGE: "", MURAGE_TEST_BACKUP_PRUNE_HOLD_MS: "4000" });
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    await until(async () => s.log().includes(`backup prune hold id=${id}`) || undefined, 20_000);
    const swapped = join(i.dest, ours("2025-12-28", "08-00")); rmSync(swapped); symlinkSync(target, swapped);
    await until(async () => s.log().includes(`backup prune done id=${id}`) || undefined, 20_000);
    expect(listed(i.dest)).toEqual([ours("2025-12-28"), ours("2025-12-28", "10-00"), ours("2025-12-28", "08-00")].sort());
    expect([s.log().includes(`backup prune done id=${id} removed=1`), readFileSync(target, "utf8")]).toEqual([true, "# note 1\n"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S3 the tick waits for Murage and the owner: a group send and a busy Murage hold the start (W8, Astra on 6291a462cd)", () => {
  // The server's own tick on a driven clock, as in the S3 rows above; every 'reason=daily' start line comes from the tick.
  const clockAt = (i: ReturnType<typeof install>, ms: number) => { const f = join(i.parent, "clock"); writeFileSync(`${f}.next`, String(ms)); renameSync(`${f}.next`, f); return f; };
  const tickBoot = (i: ReturnType<typeof install>, ms: number) =>
    boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, ms) });
  const daily = (s: { log: () => string }) => count(s.log(), "reason=daily");
  const settle = () => new Promise(r => setTimeout(r, 1500));
  const madrid = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 1, m);
  /** Proven on 2 Dec (Madrid), so nothing is due until the clock reaches 3 Dec. */
  const provenDay2 = (i: ReturnType<typeof install>) => {
    const f = join(i.control, "backup-status.json");
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), lastProven: { at: madrid(2, 9), file: "x.age", bytes: 1 } }));
  };
  const ended = (s: Awaited<ReturnType<typeof boot>>) => until(async () => (count(s.log(), "backup run end") >= 1 && (await s.api("/api/backup/status")).body?.lastRun) || undefined, 60_000);

  it("W8 the owner sent to a GROUP: no start for 10 min, then the due run starts and ends proven", async () => {
    const i = install(); provenDay2(i);
    const s = await tickBoot(i, madrid(2, 23, 55));
    clockAt(i, madrid(2, 23, 59)); // not due yet (proven today), so no tick can start a run before the send lands
    // The real group route (the fixture has no such group: 404 'no such group', answered after the stamp at its entry).
    const r = await s.api("/api/groups/fixture-group/messages", { text: "fixture owner message" });
    expect([r.status, r.body?.error]).toEqual([404, "no such group"]);
    clockAt(i, madrid(3, 0, 6)); await settle(); // 7 min after the send: a tick saw the new day due (dueSince) and did not start
    expect([daily(s), JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")).dueSince]).toEqual([0, madrid(3, 0, 6)]);
    clockAt(i, madrid(3, 0, 12)); // 13 min after the send
    expect((await ended(s))?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W8 Murage is busy (a model-connections change is still reading its request): no start while it lasts, the due run starts once it ends", async () => {
    const i = install(); provenDay2(i);
    const s = await tickBoot(i, madrid(2, 23, 55));
    // The change route holds its busy flag while it reads the body: the body is never finished until the release below.
    const port = Number(new URL(s.base).port), { request } = await import("node:http");
    const held = request({ host: "127.0.0.1", port, path: "/api/provider-connections/mutate", method: "POST", headers: { ...HEADERS, "content-length": "64" } });
    const answered = new Promise<number>(r => { held.on("response", res => { res.resume(); r(res.statusCode ?? 0); }); held.on("error", () => r(-1)); });
    held.write("{"); await new Promise(r => setTimeout(r, 500));
    // A second change is refused while the first holds the flag (a body that is not JSON, so it never changes anything if it got in).
    const refused = async () => (await fetch(`${s.base}/api/provider-connections/mutate`, { method: "POST", headers: HEADERS, body: "x" })).status === 409;
    expect(await until(async () => (await refused()) || undefined, 20_000)).toBe(true);
    clockAt(i, madrid(3, 0, 30)); await settle(); // due, and the owner never sent anything: only the busy flag holds the start
    expect([daily(s), JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")).dueSince]).toEqual([0, madrid(3, 0, 30)]);
    held.end("x".repeat(63)); // not JSON: answered 400, nothing is changed, the flag is released
    expect(await answered).toBe(400);
    expect((await ended(s))?.outcome).toBe("proven");
    expect(daily(s)).toBe(1);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S4 one status line: exactly one line for every state, never blank (W9)", () => {
  // Real runs on the server's own tick (driven clock, Europe/Madrid) and Back up now / Stop; every line is read back through
  // GET /api/backup/status, which reads the folder once per view. Nothing writes the status file but the server (OFF: the setup flag).
  const MIN = 60_000;
  const clockAt = (i: ReturnType<typeof install>, ms: number) => { const f = join(i.parent, "clock"), t = `${f}.next`; writeFileSync(t, String(ms)); renameSync(t, f); return f; };
  const tickBoot = (i: ReturnType<typeof install>, ms: number, extra: Record<string, string> = {}) =>
    boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, ms), ...extra });
  const ended = (s: Awaited<ReturnType<typeof boot>>, n: number) => until(async () => (count(s.log(), "backup run end") >= n && (await s.api("/api/backup/status")).body?.lastRun) || undefined, 60_000);
  const head = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/backup/status")).body?.headline;
  const madrid = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 1, m); // December: Madrid = UTC+1
  const mb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;

  it("W9 OFF: backups not turned on", async () => {
    const i = install(), f = join(i.control, "backup-status.json"), st = JSON.parse(readFileSync(f, "utf8"));
    writeFileSync(f, JSON.stringify({ setup: { ...st.setup, on: false } }));
    const s = await tickBoot(i, madrid(2, 10));
    expect(await head(s)).toEqual({ state: "OFF", line: "Backups are off. Nothing on this computer is backed up." });
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 120_000);

  it("W9 FIRST, GOOD, GOOD drive away, size differs, proven file deleted by hand, only a file this server proved, TRYING, LATE, unknown error code", async () => {
    const i = install(); rmSync(i.dest, { recursive: true });
    const t0 = madrid(2, 10), s = await tickBoot(i, t0);
    expect((await ended(s, 1))?.code).toBe("ENOENT");
    expect(await head(s)).toEqual({ state: "FIRST", line: "No backup yet. The backup folder is not connected." });
    mkdirSync(i.dest); clockAt(i, t0 + 61 * MIN);
    const proven = await ended(s, 2), file = join(i.dest, String(proven?.file)), size = statSync(file).size;
    expect(proven?.outcome).toBe("proven");
    expect(await head(s)).toEqual({ state: "GOOD", line: `Last backup: today 11:01, ${mb(size)}. Proven: it opens with your key. This backup is not complete. 1 item was left out of Murage's data folder.` });
    // A master backup to a folder that is not there fails a minute later: never the daily line (a master backup never counts).
    clockAt(i, t0 + 62 * MIN); expect((await s.api("/api/backup/run", { reason: "master", folder: join(i.parent, "no-such-master-folder") })).body?.started).toBe(true);
    expect((await ended(s, 3))?.reason).toBe("master");
    expect(await head(s)).toEqual({ state: "GOOD", line: `Last backup: today 11:01, ${mb(size)}. Proven: it opens with your key. This backup is not complete. 1 item was left out of Murage's data folder.` });
    renameSync(i.dest, `${i.dest}.away`);
    expect(await head(s)).toEqual({ state: "GOOD, drive away", line: `Last backup: today 11:01, ${mb(size)}, proven. The backup drive backup-folder is not connected now. This backup is not complete. 1 item was left out of Murage's data folder.` });
    renameSync(`${i.dest}.away`, i.dest);
    // Only the file this server proved counts (MAIN-RULING :14458): changed in place, it is none at once, also with the drive away and at
    // its old size again; an older copy under a proven backup's name, or the file put back, is never taken by its name.
    const bytes = readFileSync(file), first = "No backup yet. The first one starts when Murage is quiet.";
    writeFileSync(join(i.dest, `Murage backup 2026-12-01 09-00 (key ${backupKeyName(keys.recipient)}).age`), bytes); writeFileSync(file, "x", { flag: "a" });
    expect(await head(s)).toEqual({ state: "FIRST", line: first });
    renameSync(i.dest, `${i.dest}.away`);
    expect(await head(s)).toEqual({ state: "FIRST", line: first });
    renameSync(`${i.dest}.away`, i.dest);
    writeFileSync(file, bytes); // its old size back: still none
    expect(await head(s)).toEqual({ state: "FIRST", line: first });
    rmSync(file); writeFileSync(file, bytes); // deleted by hand and put back: still none
    expect(await head(s)).toEqual({ state: "FIRST", line: first });
    // The tick runs a new backup once the failed master's hour is over.
    clockAt(i, t0 + 123 * MIN);
    const again = await ended(s, 4), file2 = join(i.dest, String(again?.file)), size2 = statSync(file2).size;
    expect([again?.reason, again?.outcome]).toEqual(["daily", "proven"]);
    expect(await head(s)).toEqual({ state: "GOOD", line: `Last backup: today 12:03, ${mb(size2)}. Proven: it opens with your key. This backup is not complete. 1 item was left out of Murage's data folder.` });
    rmSync(i.dest, { recursive: true }); clockAt(i, madrid(3, 10));
    expect((await ended(s, 5))?.code).toBe("ENOENT");
    expect(await head(s)).toEqual({ state: "TRYING", line: `Last backup: yesterday 12:03, ${mb(size2)}, proven. Today's did not finish: the backup folder is not connected. Murage will try again when it is quiet. This backup is not complete. 1 item was left out of Murage's data folder.` });
    clockAt(i, madrid(4, 10)); // one full day (3 Dec) missed: still TRYING
    expect((await ended(s, 6))?.code).toBe("ENOENT");
    expect(await head(s)).toEqual({ state: "TRYING", line: `Last backup: 2 Dec 12:03, ${mb(size2)}, proven. Today's did not finish: the backup folder is not connected. Murage will try again when it is quiet. This backup is not complete. 1 item was left out of Murage's data folder.` });
    clockAt(i, madrid(5, 10)); // two full days (3 and 4 Dec) missed: LATE
    expect((await ended(s, 7))?.code).toBe("ENOENT");
    expect(await head(s)).toEqual({ state: "LATE", line: "No proven backup for 3 days (last: 2 Dec). The backup folder is not connected. Murage keeps trying." });
    writeFileSync(i.dest, "a file where the folder was"); clockAt(i, madrid(5, 11, 5));
    expect((await ended(s, 8))?.code).toBe("FOLDER_NOT_A_FOLDER");
    expect(await head(s)).toEqual({ state: "LATE", line: "No proven backup for 3 days (last: 2 Dec). Murage could not finish the backup while checking the backup folder (code FOLDER_NOT_A_FOLDER). Murage keeps trying." });
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W9 only the file this server proved: deleted by hand, an earlier backup still in the folder never counts by its name; the tick runs a new one", async () => {
    const i = install(), s = await tickBoot(i, madrid(2, 10));
    const a = await ended(s, 1);
    expect(a?.outcome).toBe("proven");
    clockAt(i, madrid(3, 10));
    const b = await ended(s, 2), fileB = join(i.dest, String(b?.file)), sizeB = statSync(fileB).size;
    expect([b?.outcome, existsSync(join(i.dest, String(a?.file)))]).toEqual(["proven", true]); // the 2 Dec file is kept (S5)
    expect(await head(s)).toEqual({ state: "GOOD", line: `Last backup: today 10:00, ${mb(sizeB)}. Proven: it opens with your key. This backup is not complete. 1 item was left out of Murage's data folder.` });
    rmSync(fileB);
    expect(await head(s)).toEqual({ state: "FIRST", line: "No backup yet. The first one starts when Murage is quiet." });
    const c = await ended(s, 3);
    expect([c?.reason, c?.outcome]).toEqual(["daily", "proven"]);
    expect(await head(s)).toEqual({ state: "GOOD", line: `Last backup: today 10:00, ${mb(statSync(join(i.dest, String(c?.file))).size)}. Proven: it opens with your key. This backup is not complete. 1 item was left out of Murage's data folder.` });
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W9 NOT PROVEN (key file away), then none ever 2 days after turn-on is LATE", async () => {
    const i = install(); renameSync(i.keyFile, `${i.keyFile}.away`);
    const s = await tickBoot(i, madrid(2, 10));
    const first = await ended(s, 1);
    expect([first?.outcome, first?.code]).toEqual(["not-proven", "key-missing"]);
    expect(await head(s)).toEqual({ state: "NOT PROVEN", line: `Backup saved today 10:00, ${mb(Number(first?.bytes))}, but not proven: the key file is not at ${i.keyFile}. Last proven backup: none. This backup is not complete. 1 item was left out of Murage's data folder.` });
    clockAt(i, madrid(3, 10)); // 1 day after turn-on: not LATE yet
    expect((await ended(s, 2))?.code).toBe("key-missing");
    expect(await head(s)).toEqual({ state: "NOT PROVEN", line: `Backup saved today 10:00, ${mb(Number(first?.bytes))}, but not proven: the key file is not at ${i.keyFile}. Last proven backup: none. This backup is not complete. 1 item was left out of Murage's data folder.` });
    clockAt(i, madrid(4, 10));
    expect((await ended(s, 3))?.code).toBe("key-missing");
    expect(await head(s)).toEqual({ state: "LATE", line: `No proven backup for 2 days (last: none yet). The key file is not at ${i.keyFile}. Murage keeps trying.` });
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W9 RUNNING, then the S1b outcomes stopped by you and died (server killed mid-run)", async () => {
    const i = install();
    const s = await tickBoot(i, madrid(2, 10), { MURAGE_TEST_BACKUP_HOLD_STEP: "copying" });
    await until(async () => (await s.api("/api/backup/status")).body?.running?.step === "copying" || undefined);
    expect(await head(s)).toMatchObject({ state: "RUNNING", line: expect.stringMatching(/^Backing up now: copying to the backup drive(, \d+ MB of \d+ MB)?(, about [\w ]+ left)?\.$/) });
    await s.api("/api/backup/stop", {});
    expect((await ended(s, 1))?.outcome).toBe("stopped-by-owner");
    expect(await head(s)).toEqual({ state: "FIRST", line: "No backup yet. Stopped by you." });
    expect((await s.api("/api/backup/run", {})).body?.started).toBe(true);
    await until(async () => (await s.api("/api/backup/status")).body?.running?.step === "copying" || undefined);
    await waitForExit(s.child, { signal: "SIGKILL" });
    const again = await tickBoot(i, madrid(2, 10, 30));
    expect((await again.api("/api/backup/status")).body?.lastRun?.outcome).toBe("died");
    expect(await head(again)).toEqual({ state: "FIRST", line: "No backup yet. Murage closed or crashed while copying to the backup drive." });
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W9 a frozen backup drive: each view answers within 5 s and says the drive is not connected (the proven backup stays the last one)", async () => {
    const i = install();
    let s = await tickBoot(i, madrid(2, 10));
    const proven = await ended(s, 1), size = Number(proven?.bytes);
    expect(proven?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
    s = await boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, madrid(2, 12)), MURAGE_TEST_FROZEN_DRIVE: i.dest, MURAGE_TEST_FROZEN_MS: "60000" }, FROZEN);
    const view = () => fetch(`${s.base}/api/backup/status`, { headers: HEADERS, signal: AbortSignal.timeout(5_000) }).then(r => r.json(), () => null) as Promise<Record<string, any> | null>;
    const [one, two] = [await view(), await view()];
    expect([one?.headline, two?.headline]).toEqual(Array(2).fill({ state: "GOOD, drive away", line: `Last backup: today 10:00, ${mb(size)}, proven. The backup drive backup-folder is not connected now. This backup is not complete. 1 item was left out of Murage's data folder.` }));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  // S4 missed-day notice (W10): the Inbox row is GET /api/inbox backupFailed; each time it is said (the OS notification the desktop shows)
  // is one "backup notice late" line in the server's log.
  const inbox = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/inbox?view=decisions")).body;
  const said = (s: Awaited<ReturnType<typeof boot>>) => count(s.log(), "backup notice late");
  it("W10 the folder unplugged 2 days: LATE is said once (one Inbox row), the row stays when cleared, is said again 7 days later, and the next proven backup ends it", async () => {
    const i = install(), s = await tickBoot(i, madrid(2, 10));
    expect((await ended(s, 1))?.outcome).toBe("proven");
    const before = await inbox(s);
    rmSync(i.dest, { recursive: true });
    clockAt(i, madrid(3, 10)); expect((await ended(s, 2))?.code).toBe("ENOENT");
    clockAt(i, madrid(4, 10)); expect((await ended(s, 3))?.code).toBe("ENOENT");
    expect([(await inbox(s))?.backupFailed, said(s)]).toEqual([undefined, 0]); // one full day missed: TRYING, nothing said
    clockAt(i, madrid(5, 10)); expect((await ended(s, 4))?.code).toBe("ENOENT");
    const row = await until(async () => (await inbox(s))?.backupFailed);
    expect([row?.code, row?.sentence, (await inbox(s))?.decisions]).toEqual(["LATE", "No proven backup for 3 days (last: 2 Dec). The backup folder is not connected. Murage keeps trying.", before?.decisions + 1]);
    await new Promise(r => setTimeout(r, 1_000)); // ten more ticks while LATE
    expect(said(s)).toBe(1);
    expect((await s.api("/api/backup-failure-notice", { action: "clear" })).body?.cleared).toBe(true);
    expect((await until(async () => (await inbox(s))?.backupFailed, 10_000))?.code).toBe("LATE"); // put back, not said again
    clockAt(i, madrid(12, 9, 59)); expect((await ended(s, 5))?.code).toBe("ENOENT");
    expect(said(s)).toBe(1); // a minute under 7 days
    expect((await inbox(s))?.backupFailed?.sentence).toBe("No proven backup for 10 days (last: 2 Dec). The backup folder is not connected. Murage keeps trying.");
    clockAt(i, madrid(12, 10));
    expect(await until(async () => said(s) >= 2 || undefined, 10_000)).toBe(true);
    expect((await inbox(s))?.backupFailed?.sentence).toBe("No proven backup for 10 days (last: 2 Dec). The backup folder is not connected. Murage keeps trying.");
    // The proven file gone by hand while LATE (the drive back, the page viewed drops its record): the same stretch, never said again.
    mkdirSync(i.dest); expect((await head(s))?.state).toBe("LATE");
    await new Promise(r => setTimeout(r, 1_000));
    expect(said(s)).toBe(2);
    clockAt(i, madrid(12, 11));
    expect((await ended(s, 6))?.outcome).toBe("proven");
    expect([(await inbox(s))?.backupFailed, (await inbox(s))?.decisions, said(s)]).toEqual([undefined, before?.decisions, 2]);
    rmSync(i.dest, { recursive: true }); clockAt(i, madrid(15, 10)); // a new stretch (13 and 14 Dec missed), 3 days after the last say
    expect(await until(async () => said(s) >= 3 || undefined, 10_000)).toBe(true);
    expect((await inbox(s))?.backupFailed?.code).toBe("LATE");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W10 never backed up 2 days after turn-on, the computer off meanwhile: the first tick after the start says it once, a restart never again", async () => {
    const i = install(); rmSync(i.dest, { recursive: true });
    let s = await tickBoot(i, madrid(2, 10));
    expect((await ended(s, 1))?.code).toBe("ENOENT");
    expect([(await inbox(s))?.backupFailed, said(s)]).toEqual([undefined, 0]);
    await waitForExit(s.child, { signal: "SIGTERM" });
    s = await tickBoot(i, madrid(5, 10)); // off on 3 and 4 Dec
    const row = await until(async () => (await inbox(s))?.backupFailed);
    expect([row?.code, row?.sentence]).toEqual(["LATE", "No proven backup for 3 days (last: none yet). The backup folder is not connected. Murage keeps trying."]);
    expect((await ended(s, 1))?.code).toBe("ENOENT");
    await new Promise(r => setTimeout(r, 1_000)); // ten more ticks after the run
    expect(said(s)).toBe(1);
    await waitForExit(s.child, { signal: "SIGTERM" });
    s = await tickBoot(i, madrid(5, 12));
    expect((await ended(s, 1))?.code).toBe("ENOENT");
    expect([(await inbox(s))?.backupFailed?.code, said(s)]).toEqual(["LATE", 0]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);

  it("W10 a slow-drive stop while LATE never takes the row away: the next tick puts LATE back, not said again (Astra precheck on 1afe6db5dd)", async () => {
    const i = install(); writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(40 * 1024 * 1024));
    // The slow-drive floor judges windows on the same clock: it flows at real speed from `from` while a run copies.
    const flow = (from: number) => { const r0 = Date.now(), h = setInterval(() => clockAt(i, from + Date.now() - r0), 200); return () => clearInterval(h); };
    const s = await tickBoot(i, madrid(2, 10), { MURAGE_TEST_BACKUP_WINDOW_MS: "4000", MURAGE_TEST_BACKUP_SLOW: "drive:500" });
    let still = flow(madrid(2, 10));
    expect((await ended(s, 1))?.outcome).toBe("slow-destination"); still();
    expect((await inbox(s))?.backupFailed?.code).toBe("DRIVE_SLOW");
    clockAt(i, madrid(4, 10)); // none ever, 2 days after turn-on: LATE is said and takes the row
    expect((await until(async () => { const r = (await inbox(s))?.backupFailed; return r?.code === "LATE" ? r : undefined; }, 10_000))?.code).toBe("LATE");
    still = flow(madrid(4, 10));
    expect((await ended(s, 2))?.outcome).toBe("slow-destination"); still(); // this run's slow-drive stop takes the row for a moment
    const row = await until(async () => { const r = (await inbox(s))?.backupFailed; return r?.code === "LATE" ? r : undefined; }, 10_000);
    expect([row?.code, row?.sentence, said(s)]).toEqual(["LATE", "No proven backup for 2 days (last: none yet). The drive backup-folder is not responding. Murage keeps trying.", 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 300_000);
});

/** S1.2 space on both disks (FAILURE PATHS 'Not enough space'): Back up now on a booted server. The disk is sized by the test seam
 *  (MURAGE_TEST_BACKUP_DISK: "drive:<N>" a backup disk of N bytes holding the folder's files, "local:<N>" this computer's free bytes); the
 *  space check, the prune and the run are the real ones. Old backups are sparse files: their size counts, nothing is written. */
describe.skipIf(!rawAgeHost)("q1026 S1.2 space on both disks: the daily folder is pruned first, then a short disk is named with both numbers", () => {
  const key = () => backupKeyName(keys.recipient);
  const ours = (day: string, k = key()) => `Murage backup ${day} 23-00 (key ${k}).age`;
  const days = (last: string, n: number) => Array.from({ length: n }, (_, k) => new Date(Date.parse(`${last}T00:00:00Z`) - (n - 1 - k) * 86_400_000).toISOString().slice(0, 10));
  const BIG = 64 * 1024 * 1024;
  const put = (dest: string, names: string[]) => { for (const n of names) { writeFileSync(join(dest, n), ""); truncateSync(join(dest, n), BIG); } };
  const listed = (dest: string) => readdirSync(dest).sort();
  const statusOf = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/backup/status")).body;
  async function run(s: Awaited<ReturnType<typeof boot>>) {
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    return until(async () => { const r = (await statusOf(s))?.lastRun; return r?.id === id ? r : undefined; }, 150_000);
  }

  it("S1.2 the drive is full of old daily backups: they are pruned BEFORE anything is copied (the run's own prune), then the backup is proven", async () => {
    const i = install();
    put(i.dest, days("2025-12-28", 20).map(d => ours(d))); // the disk is exactly full: 0 bytes free
    recordProof(i, ours("2025-12-28"));
    // KEEP 1 12-22..12-28; KEEP 2 the newest of the weeks of Mon 12-15 (12-21) and Mon 12-08 (12-14); the other 11 go.
    const kept = [...days("2025-12-28", 8), "2025-12-14"].map(d => ours(d)).sort();
    const s = await boot(i, { MURAGE_TEST_BACKUP_DISK: `drive:${20 * BIG}`, MURAGE_TEST_BACKUP_HOLD_STEP: "archive", MURAGE_TEST_BACKUP_HOLD_MS: "5000" });
    const done = run(s);
    // Held after packing, before the copy to the drive: the space was made by then.
    await until(async () => ((await statusOf(s))?.running?.step === "archive" ? true : undefined));
    expect(listed(i.dest)).toEqual(kept);
    const last = await done;
    expect([last?.outcome, last?.step, last?.code]).toEqual(["proven", "naming", undefined]);
    expect(listed(i.dest)).toEqual([...kept, last?.file].sort());
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S1.2 the drive is short and nothing on it is ours to prune: the run fails at 'space' naming the drive with both numbers; nothing is written or removed", async () => {
    const i = install(), other = key() === "0000" ? "0001" : "0000";
    const theirs = [ours("2025-12-01", other), ours("2025-12-02", other), `${createHash("sha256").update("old-0").digest("hex")}.age`, `Murage master backup 2025-01-05 10-00 (key ${key()}).age`].sort();
    put(i.dest, theirs);
    const s = await boot(i, { MURAGE_TEST_BACKUP_DISK: `drive:${4 * BIG + 1000}` }); // 1000 bytes free
    const last = await run(s);
    expect([last?.outcome, last?.step, /^NO_SPACE_DRIVE:\d+:1000$/.test(last?.code ?? "")]).toEqual(["failed", "space", true]);
    expect((await statusOf(s))?.headline?.line).toMatch(/^No backup yet\. It needs [1-9]\d* MB free on the drive backup-folder and has 0 MB\.$/);
    expect(listed(i.dest)).toEqual(theirs);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("S1.2/A1.2 this computer's disk is short (2 x the largest database + the other databases + 2 x the included bytes): the run fails at 'space' naming this computer's disk", async () => {
    const i = install(), random = 4 * 1024 * 1024; writeFileSync(join(i.data, "workspaces", "fixture-random.bin"), randomBytes(random)); { const db = new DatabaseSync(join(i.data, "messages.db")); db.exec("INSERT INTO fixture_unknown_table VALUES(randomblob(4194304))"); db.close(); } // the largest, larger than the others together
    const messages = statSync(join(i.data, "messages.db")).size;
    const s = await bootWithBusyReader(i, { MURAGE_TEST_BACKUP_DISK: "local:1000" });
    const last = await run(s);
    expect([last?.outcome, last?.step, /^NO_SPACE_LOCAL:\d+:1000$/.test(last?.code ?? "")]).toEqual(["failed", "space", true]);
    expect(Number(last?.code?.split(":")[1])).toBeGreaterThanOrEqual(4 * messages + 2 * random); // 2 x the largest + 2 x the included bytes (messages.db and the random file; MAIN-RULING :14538)
    expect((await statusOf(s))?.headline?.line).toMatch(/^No backup yet\. It needs [1-9]\d* MB free on this computer's disk and has 0 MB\.$/);
    expect(listed(i.dest)).toEqual([]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);

  it("S1.2/S7b a master backup's folder is never pruned: short with daily backups of this key in it, the run fails at 'space' and every file stays", async () => {
    const i = install(), folder = join(i.parent, "master-folder"); mkdirSync(folder);
    const files = days("2025-12-28", 20).map(d => ours(d)).sort();
    put(folder, files); // exactly full: 0 bytes free; the same prune would free 11 of them
    put(i.dest, [ours("2025-12-28")]);
    recordProof({ ...i, dest: folder }, ours("2025-12-28"));
    const s = await boot(i, { MURAGE_TEST_BACKUP_DISK: `drive:${20 * BIG}` });
    const id = (await s.api("/api/backup/run", { reason: "master", folder })).body?.id as string;
    const last = await until(async () => { const r = (await statusOf(s))?.lastRun; return r?.id === id ? r : undefined; }, 150_000);
    expect([last?.outcome, last?.step, /^NO_SPACE_DRIVE:\d+:0$/.test(last?.code ?? "")], `code=${last?.code}`).toEqual(["failed", "space", true]);
    expect(listed(folder)).toEqual(files);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 180_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S9 upgrade from 1.0.25: the first start takes the old setup, a backup is due at once, nothing else carried", () => {
  // A 1.0.25 control folder: its schedule in backup-coordinator.json (a parked needs-review job whose last error is the reference check),
  // no backup-status.json. The folder, key file and public half come from the desktop host (MURAGE_BACKUP_UPGRADE), which reads them
  // from its protected store. The server's own tick on a driven clock starts the run: no route, no click.
  const clockAt = (i: ReturnType<typeof install>, ms: number) => { const f = join(i.parent, "clock"); writeFileSync(`${f}.next`, String(ms)); renameSync(`${f}.next`, f); return f; };
  const old = (i: ReturnType<typeof install>, coordinator: string | null, upgrade: Record<string, unknown> | string = { folder: i.dest, keyFile: i.keyFile, recipient: keys.recipient }) => {
    rmSync(join(i.control, "backup-status.json"));
    if (coordinator !== null) writeFileSync(join(i.control, "backup-coordinator.json"), coordinator);
    return typeof upgrade === "string" ? upgrade : JSON.stringify(upgrade);
  };
  const coordinator = (enabled: boolean) => JSON.stringify({ version: 1, revision: 3, configuredAt: 1, schedule: { enabled, timezone: "Asia/Kuala_Lumpur", time: "19:00", preUpgrade: true },
    job: { id: "a".repeat(64), occurrence: "3:2026-11-30", revision: 3, scheduledAt: 1, phase: "needs-review", error: "references-unavailable" }, seen: [], watermark: 0 });
  const madrid = (d: number, h: number) => Date.UTC(2026, 11, d, h - 1);
  const upBoot = (i: ReturnType<typeof install>, upgrade: string, extra: Record<string, string> = {}) =>
    boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, madrid(4, 10)), MURAGE_BACKUP_UPGRADE: upgrade, ...extra });
  const onDisk = (i: ReturnType<typeof install>) => JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")) as Record<string, any>;
  /** The status file as the guard rows read it: none at all is {} (where no setup was adopted), so the row reaches its assertion. */
  const onDiskOrNone = (i: ReturnType<typeof install>) => (existsSync(join(i.control, "backup-status.json")) ? onDisk(i) : {});
  const settle = () => new Promise(r => setTimeout(r, 1500));

  it("S9 backups on in 1.0.25 with a parked job: on at the first start, a daily backup with no click ends proven under the old key's name; the old file stays", async () => {
    const i = install(), s = await upBoot(i, old(i, coordinator(true)));
    expect((await s.api("/api/backup/status")).body?.on).toBe(true);
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 120_000);
    expect([last?.reason, last?.outcome]).toEqual(["daily", "proven"]);
    const files = readdirSync(i.dest);
    expect([files.length, DATED.test(files[0] ?? ""), files[0]?.includes(`(key ${backupKeyName(keys.recipient)})`)]).toEqual([1, true, true]);
    expect([onDisk(i).setup, existsSync(join(i.control, "backup-coordinator.json")), count(s.log(), "reason=daily")]).toEqual([{ on: true, folder: i.dest, recipient: keys.recipient, keyFile: i.keyFile, since: madrid(4, 10) }, true, 1]);
    // Nothing of the parked job came across, and the next start does not adopt again.
    expect(Object.keys(onDisk(i)).filter(k => !["setup", "lastRun", "lastProven", "triesToday", "dueSince"].includes(k))).toEqual(["pruneProofs"]);
    expect(Object.keys(onDisk(i).pruneProofs)).toEqual(files);
    await waitForExit(s.child, { signal: "SIGTERM" });
    const again = await upBoot(i, JSON.stringify({ folder: join(i.parent, "elsewhere"), keyFile: i.keyFile, recipient: keys.recipient })); await settle();
    expect([onDisk(i).setup.folder, count(again.log(), "backup setup adopted")]).toEqual([i.dest, 0]);
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S9 a 1.0.25 schedule file that cannot be read counts as on: adopted and a backup runs", async () => {
    const i = install(), s = await upBoot(i, old(i, "{not json"));
    expect((await s.api("/api/backup/status")).body?.on).toBe(true);
    const last = await until(async () => (await s.api("/api/backup/status")).body?.lastRun, 120_000);
    expect([last?.reason, last?.outcome]).toEqual(["daily", "proven"]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S9 guard: backups off in 1.0.25 stay off (adopted, no run); a handoff that is not a full setup is not adopted", async () => {
    const i = install(), s = await upBoot(i, old(i, coordinator(false))); await settle();
    expect([(await s.api("/api/backup/status")).body?.on, onDiskOrNone(i).setup?.folder, count(s.log(), "reason=daily"), count(s.log(), "backup setup adopted on=false")]).toEqual([false, i.dest, 0, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
    const j = install(), t = await upBoot(j, old(j, coordinator(true), { folder: "relative/folder", keyFile: j.keyFile, recipient: keys.recipient })); await settle();
    // Not adopted: no setup is written (r31: the status file now holds the once-only "were on" record, S9 O9, rows below).
    expect([(await t.api("/api/backup/status")).body?.on, onDiskOrNone(j).setup, count(t.log(), "backup setup not adopted invalid")]).toEqual([false, undefined, 1]);
    await waitForExit(t.child, { signal: "SIGTERM" });
  }, 240_000);

  // S9 never silent (design O9, GAP-CHECK r5 3): backups were on in 1.0.25, the handoff is not a full setup. The OFF line gets the
  // sentence in front, one Inbox row says it, both once: a second start neither adopts nor writes the row again.
  const LOST = "Backups were on before this update, but Murage could not read where they were saved.";
  const OFF = "Backups are off. Nothing on this computer is backed up.";
  const desk = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/inbox?view=decisions")).body?.backupFailed;
  for (const [kind, up] of [["not JSON", "{folder"], ["a relative path", { folder: "relative/folder", keyFile: "/k/key.txt", recipient: "age1x" }], ["an empty public half", { folder: "/b/folder", keyFile: "/k/key.txt", recipient: "" }]] as const) {
    it(`S9 never silent: backups on in 1.0.25 and a handoff that is ${kind}: the OFF line says so and one Inbox row, once`, async () => {
      const i = install(), up1 = old(i, coordinator(true), up as Record<string, unknown> | string), s = await upBoot(i, up1); await settle();
      const h = (await s.api("/api/backup/status")).body?.headline, row = await desk(s);
      expect([h?.state, h?.line, row?.sentence, row?.code, onDiskOrNone(i).setup]).toEqual(["OFF", `${LOST} ${OFF}`, LOST, "UPGRADE_LOST", undefined]);
      await waitForExit(s.child, { signal: "SIGTERM" });
      const again = await upBoot(i, up1); await settle();
      expect([(await again.api("/api/backup/status")).body?.headline?.line, (await desk(again))?.at, count(again.log(), "backup setup not adopted")]).toEqual([`${LOST} ${OFF}`, row?.at, 0]);
      await waitForExit(again.child, { signal: "SIGTERM" });
    }, 240_000);
  }

  // r31 self-review M1: the "were on" record is not a setup (S9 adopts where there is no setup): a later start whose handoff is a full
  // setup adopts it, and the sentence and its Inbox row go.
  it("S9 never silent, then a later start with a full handoff: adopted on, the sentence and its Inbox row are gone", async () => {
    const i = install(), s = await upBoot(i, old(i, coordinator(true), "{folder")); await settle();
    expect((await desk(s))?.code).toBe("UPGRADE_LOST");
    await waitForExit(s.child, { signal: "SIGTERM" });
    const again = await upBoot(i, JSON.stringify({ folder: i.dest, keyFile: i.keyFile, recipient: keys.recipient })); await settle();
    const h = (await again.api("/api/backup/status")).body;
    expect([h?.on, String(h?.headline?.line).includes(LOST), (await desk(again))?.code, onDisk(i).setup?.folder, count(again.log(), "backup setup adopted on=true")]).toEqual([true, false, undefined, i.dest, 1]);
    await waitForExit(again.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S9 guard: backups off or never scheduled in 1.0.25 and a handoff that is not a full setup: the plain OFF line, no Inbox row", async () => {
    for (const c of [coordinator(false), null]) {
      const i = install(), s = await upBoot(i, old(i, c, "{folder")); await settle();
      expect([(await s.api("/api/backup/status")).body?.headline?.line, await desk(s), existsSync(join(i.control, "backup-status.json"))]).toEqual([OFF, undefined, false]);
      await waitForExit(s.child, { signal: "SIGTERM" });
    }
  }, 240_000);

  it("S9 the owner's own status file that cannot be read is left as it is, never adopted over", async () => {
    const i = install(), owner = '{"setup":{"on":false,"folder":"/owner/chosen"'; const up = old(i, coordinator(true)); writeFileSync(join(i.control, "backup-status.json"), owner);
    const s = await upBoot(i, up); await settle();
    expect([readFileSync(join(i.control, "backup-status.json"), "utf8"), count(s.log(), "backup setup adopted"), count(s.log(), "reason=daily")]).toEqual([owner, 0, 0]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S9 1.0.25 never wrote a schedule: adopted off, no run", async () => {
    const j = install(), t = await upBoot(j, old(j, null)); await settle();
    expect([(await t.api("/api/backup/status")).body?.on, onDiskOrNone(j).setup?.on, count(t.log(), "reason=daily"), count(t.log(), "backup setup adopted on=false")]).toEqual([false, false, 0, 1]);
    await waitForExit(t.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S9 a save that fails is logged and the server still starts", async () => {
    // The control folder cannot be made (a link to a place nothing can be created in): the status file reads as missing, the save
    // fails; the server still starts, says so, and nothing is on.
    const k = install(), away = join(k.parent, "control-away"); symlinkSync("/proc/murage-test-none/control", away);
    const u = await upBoot(k, old(k, coordinator(true)), { MURAGE_BACKUP_CONTROL_DIR: away }).catch((e: Error) => e);
    expect(u instanceof Error ? u.message.slice(0, 200) : "started").toBe("started");
    if (u instanceof Error) return;
    expect([(await u.api("/api/backup/status")).body?.on, count(u.log(), "backup setup not adopted unwritable")]).toEqual([false, 1]);
    await waitForExit(u.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S8 the update's backup first: today's proven backup reused, otherwise one try of at most 30 minutes (MAIN-RULING :14915 updater A)", () => {
  // The updater's "back up first" calls POST /api/backup/before-update on the booted server and reads the end from /api/backup/status
  // (lastRun.id). The 30 minutes are 3 s here; the run is held at the database copy (async: it still answers) so only the wait ends it.
  const WAIT = { MURAGE_TEST_BACKUP_UPDATE_WAIT_MS: "3000" };
  const HELD = { ...WAIT, MURAGE_TEST_BACKUP_HOLD_STEP: "snapshot", MURAGE_TEST_BACKUP_HOLD_MS: "120000" };
  const statusOf = async (s: Awaited<ReturnType<typeof boot>>) => (await s.api("/api/backup/status")).body;
  const endOf = (s: Awaited<ReturnType<typeof boot>>, id: string, ms = 60_000) => until(async () => { const l = (await statusOf(s))?.lastRun; return l?.id === id ? l : undefined; }, ms);

  it.each(["interrupted", "replaced", "complete", "linked"])("BACKUPPARTIAL restart after Quit (%s)", async state => {
    const i = install();
    writeFileSync(join(i.data, "workspaces", "sample.bin"), randomBytes(8 * 1024 * 1024));
    // Model a desktop that terminates the cleanup child as the server exits.
    const exit = 'if (process.argv[2] === "--backup-prune") process.exit(70)';
    const s = await boot(i, { MURAGE_TEST_BACKUP_SLOW: "busy:400" }, ["--import", "data:text/javascript," + encodeURIComponent(exit)]);
    const run = await s.api("/api/backup/run", {});
    const file = join(i.dest, ".murage-backup-" + run.body!.id + ".partial");
    expect(await until(async () => statSync(file).size > 0 || undefined)).toBe(true);
    const archive = join(i.control, "work", "archive.age");
    const complete = readFileSync(archive);
    await waitForExit(s.child, { signal: "SIGTERM" });
    expect(statSync(file).size).toBeLessThan(complete.length);
    if (state === "replaced") {
      renameSync(file, file + ".moved");
      writeFileSync(file, "other file");
    }
    if (state === "complete") writeFileSync(file, complete);
    if (state === "linked") linkSync(file, file + ".link");
    const before = readFileSync(file);
    const finished = join(i.dest, "Murage backup.age");
    writeFileSync(finished, complete);
    const next = await boot(i);
    const status = await statusOf(next);
    expect([status?.lastRun?.id, status?.lastRun?.code, status?.running]).toEqual([run.body!.id, "SERVER_CLOSED", null]);
    if (state === "interrupted") expect(await until(async () => !existsSync(file) || undefined, EMPTY_MS)).toBe(true);
    else {
      const control = join(i.control, "backup-status.json");
      expect(await until(async () => !JSON.parse(readFileSync(control, "utf8")).partial || undefined, EMPTY_MS)).toBe(true);
      expect(existsSync(file) && readFileSync(file).equals(before)).toBe(true);
    }
    expect(readFileSync(finished).equals(complete)).toBe(true);
    await waitForExit(next.child, { signal: "SIGTERM" });
  }, 120_000);

  it("BACKUPPARTIAL a failed exclusive create cannot authorize cleanup", async () => {
    const i = install();
    const collision = `
      import fs from "node:fs/promises";
      const open = fs.open;
      fs.open = async (path, flags, ...args) => {
        if (flags === "wx" && String(path).endsWith(".partial")) await fs.writeFile(path, "other file");
        return open(path, flags, ...args);
      };
      (await import("node:module")).syncBuiltinESMExports();`;
    const s = await boot(i, {}, ["--import", "data:text/javascript," + encodeURIComponent(collision)]);
    const run = await s.api("/api/backup/run", {});
    const file = join(i.dest, ".murage-backup-" + run.body!.id + ".partial");
    expect((await endOf(s, run.body!.id))?.code).toBe("EEXIST");
    expect(await until(async () => s.log().includes(`backup prune done id=${run.body!.id}`) || undefined, EMPTY_MS)).toBe(true);
    expect(existsSync(file) && readFileSync(file, "utf8")).toBe("other file");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 120_000);

  it.each(["copying", "readback", "proof", "frozen"])("QUITBOUND interrupts a long %s and reopens without a receipt", async phase => {
    const i = install(), frozen = phase === "frozen";
    // A copy taking at least 24 seconds, a slow decrypted stream, or a drive stuck opening the read-back.
    writeFileSync(join(i.data, "workspaces", "sample.bin"), randomBytes((phase === "copying" ? 32 : 24) * 1024 * 1024));
    const s = frozen ? await boot(i, { MURAGE_TEST_FROZEN_DRIVE:i.dest, MURAGE_TEST_FROZEN_OPS:"reads", MURAGE_TEST_FROZEN_MS:"120000" }, FROZEN)
      : await boot(i, { MURAGE_TEST_BACKUP_SLOW: phase === "copying" ? "busy:1000" : phase === "readback" ? "drive:400" : "proof:1000" });
    const run = await s.api("/api/backup/run", {});
    const step = phase === "copying" ? phase : "proof";
    expect(await until(async () => (await statusOf(s))?.running?.step === step || undefined)).toBe(true);
    const partial = join(i.dest, ".murage-backup-" + run.body!.id + ".partial");
    expect(await until(async () => statSync(partial).size > 0 || undefined)).toBe(true);
    const back = join(i.control, "work", "read-back.age");
    if (phase === "readback") expect(await until(async () => statSync(back).size > 0 || undefined)).toBe(true);
    if (phase === "proof") expect(await until(async () => existsSync(join(i.control, "work", "proof.tar.gz")) && !existsSync(back) || undefined)).toBe(true);
    if (phase === "copying") {
      const first = statSync(partial).size;
      await new Promise(resolve => setTimeout(resolve, 20_100));
      expect(statSync(partial).size).toBeGreaterThan(first);
      expect((await statusOf(s))?.running?.step).toBe("copying");
    }
    s.child.kill("SIGTERM");
    const ended = await until(async () => s.child.exitCode === 0 || undefined, frozen ? 20_000 : 7_000);
    if (!ended) await waitForExit(s.child, {signal:"SIGKILL"});
    const next = await boot(i), status = await statusOf(next);
    await waitForExit(next.child, {signal:"SIGTERM"});
    expect([ended, status?.lastRun?.id, status?.lastRun?.step, status?.lastRun?.code, !!status?.lastProven, status?.running]).toEqual([true, run.body!.id, step, "SERVER_CLOSED", false, null]);
    if (!frozen) expect(status?.lastRun?.outcome).toBe("failed");
    expect(readdirSync(i.dest).some(name => name.endsWith(".age"))).toBe(false);
  }, 120_000);

  it("QUITBOUND a proven backup finishes naming on Quit", async () => {
    // Deliver the worker's close message at the boundary between successful proof and publication.
    const seam = `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      import {basename} from "node:path";
      if (process.argv[2] === "--backup-run-child") {
        const remove = fs.rmSync;
        fs.rmSync = (file, options) => {
          remove(file, options);
          if (basename(file) === "proof") process.emit("message", "quit");
        };
        syncBuiltinESMExports();
      }`;
    const i = install(), s = await boot(i, {}, ["--import", "data:text/javascript," + encodeURIComponent(seam)]);
    const run = await s.api("/api/backup/run", {});
    const last = await endOf(s, run.body!.id);
    expect(last?.outcome).toBe("proven");
    expect(openArchive(join(i.dest, last.file), i.keyFile).size).toBeGreaterThan(0);
    await waitForExit(s.child, {signal:"SIGTERM"});
  }, 120_000);

  it("QUITBOUND a progressing full read over 20 seconds reuses the archive", async () => {
    const i = install();
    writeFileSync(join(i.data, "workspaces", "sample.bin"), randomBytes(1024 * 1024));
    const seam = `
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const open = fs.promises.open;
      fs.promises.open = async (...args) => {
        const handle = await open(...args);
        if (!process.send && String(args[0]).endsWith(".age")) {
          const stream = handle.createReadStream.bind(handle);
          handle.createReadStream = async function* (opts) {
            let count = 0;
            for await (const chunk of stream(opts)) {
              if (++count <= 3) await new Promise(resolve => setTimeout(resolve, 7100));
              yield chunk;
            }
          };
        }
        return handle;
      };
      syncBuiltinESMExports();`;
    const s = await boot(i, {}, ["--import", "data:text/javascript," + encodeURIComponent(seam)]);
    const first = await s.api("/api/backup/run", {});
    expect((await endOf(s, first.body!.id))?.outcome).toBe("proven");
    const start = Date.now(), answer = await s.api("/api/backup/before-update", {});
    expect([answer.body?.status, Date.now() - start > 20_000, count(s.log(), "backup run start")]).toEqual(["reused", true, 1]);
    await waitForExit(s.child, {signal:"SIGTERM"});
  }, 120_000);

  it.each(["empty", "same size"])("BACKUPREUSECUT the updater replaces a changed archive (%s)", async change => {
    const i = install(), s = await boot(i);
    const first = await s.api("/api/backup/run", {});
    const file = (await endOf(s, first.body!.id))?.file;
    expect(file).toMatch(DATED);
    const path = join(i.dest, file), bytes = readFileSync(path);
    expect(openArchive(path, i.keyFile).size).toBeGreaterThan(0);
    if (change === "empty") truncateSync(path);
    else { bytes[Math.floor(bytes.length / 2)]! ^= 1; writeFileSync(path, bytes); }
    const answer = await s.api("/api/backup/before-update", {});
    expect(answer.body?.status).toBe("running");
    const fresh = await endOf(s, answer.body!.id);
    expect(fresh.outcome).toBe("proven");
    expect(openArchive(join(i.dest, fresh.file), i.keyFile).size).toBeGreaterThan(0);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("QUITWHILEBUSY close during an online snapshot leaves a verified backup", async ({ signal }) => {
    const i = install(1), gate = join(i.parent, "finish-snapshot");
    const seam = `
      import { registerHooks } from "node:module";
      import { existsSync } from "node:fs";
      if (process.argv.includes("--backup-run-child")) {
        globalThis.releaseSnapshot = async () => {
          while (!existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 10));
        };
        registerHooks({ load(url, context, next) {
          const loaded = next(url, context);
          if (!url.endsWith("/server/backup-run-child.ts")) return loaded;
          const source = String(loaded.source), anchor = 'await hold("snapshot");';
          if (!source.includes(anchor)) throw new Error("Missing snapshot fixture anchor");
          return { ...loaded, source: source.replace(anchor, "await globalThis.releaseSnapshot();") };
        } });
      };`;
    const s = await boot(i, {}, ["--import", "data:text/javascript," + encodeURIComponent(seam)]);
    const run = await s.api("/api/backup/run", {});
    let shutdown: ReturnType<typeof waitForExit> | undefined;
    try {
      expect(run.status).toBe(202);
      expect(await until(async () => (await statusOf(s))?.running?.step === "snapshot-rest" || undefined)).toBe(true);
      const stderr = on(s.child.stderr!, "data", { signal, close: ["end"] });
      shutdown = waitForExit(s.child, { signal: "SIGTERM" });
      for await (const _ of stderr) {
        if (s.log().includes("step=app-close-begun")) break;
      }
      expect(s.log()).toContain("step=app-close-begun");
    } finally { writeFileSync(gate, ""); await shutdown; }
    const next = await boot(i), last = (await statusOf(next))?.lastRun;
    const end = s.log().indexOf("backup run end id=" + run.body?.id);
    expect([last?.id, last?.outcome, end >= 0 && end < s.log().indexOf("step=graceful-started")], last?.code).toEqual([run.body?.id, "proven", true]);
    expect(openArchive(join(i.dest, last.file), i.keyFile).size).toBeGreaterThan(0);
    await waitForExit(next.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S8 a backup proven today: the update's backup is reused at once, no run starts", async () => {
    const i = install(), s = await boot(i, WAIT);
    await s.api("/api/backup/run", {});
    expect((await until(async () => (await statusOf(s))?.lastProven, 120_000))?.file).toMatch(DATED);
    const r = await s.api("/api/backup/before-update", {});
    expect([r.status, r.body?.status]).toEqual([200, "reused"]);
    await new Promise(res => setTimeout(res, 1000));
    expect([count(s.log(), "backup run start"), (await statusOf(s))?.running, readdirSync(i.dest).length]).toEqual([1, null, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S8 none proven today: one before-update run; still running at the wait, the server stops it as failed and the line says the update waited 30 minutes", async () => {
    const i = install(), s = await boot(i, HELD), t0 = Date.now();
    const r = await s.api("/api/backup/before-update", {}), pid = await until(async () => (await statusOf(s))?.running?.pid as number | undefined, 20_000);
    expect([r.status, r.body?.status]).toEqual([200, "running"]);
    const last = await endOf(s, r.body?.id, 40_000);
    expect([last?.reason, last?.outcome, last?.code]).toEqual(["before-update", "failed", "UPDATE_WAIT"]);
    { const ms = Date.now() - t0; expect([ms >= 3000, ms < 20_000]).toEqual([true, true]); } // at the wait, and an end by then (ASTRA :14981)
    expect((await statusOf(s))?.headline?.line).toContain("The update waited 30 minutes for this backup");
    expect([count(s.log(), "backup run start"), count(s.log(), "backup run end"), (await fetch(`${s.base}/api/health`)).ok]).toEqual([1, 1, true]);
    expect([await until(async () => readdirSync(i.dest).length === 0 || undefined, 20_000), await until(async () => (!!pid && !alive(pid)) || undefined, 10_000)]).toEqual([true, true]); // ASTRA :15021: the wait's SIGKILL ends the process
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S8 Back up now already running: the update waits on that run, no second run, and it is stopped at the wait too", async () => {
    const i = install(), s = await boot(i, HELD);
    const now = await s.api("/api/backup/run", {});
    const r = await s.api("/api/backup/before-update", {});
    expect([r.body?.status, r.body?.id]).toEqual(["running", now.body?.id]);
    const last = await endOf(s, now.body?.id, 40_000);
    expect([last?.reason, last?.outcome, last?.code, count(s.log(), "backup run start")]).toEqual(["manual", "failed", "UPDATE_WAIT", 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S8 none proven today on a working drive: the before-update run is proven inside the wait, and the next update reuses it", async () => {
    const i = install(), s = await boot(i, { MURAGE_TEST_BACKUP_UPDATE_WAIT_MS: "100000" });
    const r = await s.api("/api/backup/before-update", {});
    const last = await endOf(s, r.body?.id, 120_000);
    expect([r.body?.status, last?.reason, last?.outcome]).toEqual(["running", "before-update", "proven"]);
    expect((await s.api("/api/backup/before-update", {})).body?.status).toBe("reused");
    expect(count(s.log(), "backup run start")).toBe(1);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // ASTRA :14981 + MAIN-RULING :14984: a backup process stuck in a frozen drive's I/O outlives SIGKILL (frozen-drive-preload.mjs
  // MURAGE_TEST_KILL_LOST: the server's kill does not end it). The update still sees the run's end at the wait, while that process lives.
  // The wait is 8 s in these rows so a loaded host's process start (pid in the status) comes well before it.
  const FROZEN_WAIT = { ...HELD, MURAGE_TEST_BACKUP_UPDATE_WAIT_MS: "8000" };
  // The rows after the wait need a process that stays: one still on its way when the wait ends finds its scratch folder gone and exits by
  // itself, and then a next run is right. So the update asks only once the process is held (snapshot-rest is said just before the hold).
  const heldPid = (s: Awaited<ReturnType<typeof boot>>) =>
    until(async () => { const x = (await statusOf(s))?.running; return x?.step === "snapshot-rest" ? x.pid as number | undefined : undefined; }, 20_000);
  it("S8 a frozen drive: the stopped backup process does not exit, the run still ends at the wait as failed UPDATE_WAIT", async () => {
    const i = install(), s = await boot(i, { ...FROZEN_WAIT, MURAGE_TEST_KILL_LOST: "1" }, FROZEN), t0 = Date.now();
    const r = await s.api("/api/backup/before-update", {});
    const pid = await until(async () => (await statusOf(s))?.running?.pid as number | undefined, 20_000);
    const last = await endOf(s, r.body?.id, 20_000);
    expect([last?.reason, last?.outcome, last?.code, !!pid && alive(pid), Date.now() - t0 < 20_000]).toEqual(["before-update", "failed", "UPDATE_WAIT", true, true]);
    expect([(await statusOf(s))?.running ?? null, count(s.log(), "backup run end")]).toEqual([null, 1]);
    if (pid) process.kill(pid, "SIGKILL");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // A stop decided before the wait (here: stuck) whose kill did not end the process ends at the wait with its own outcome.
  it("S8 a frozen drive after the run was already found stuck: the stop's kill did not end it, the run still ends at the wait as stuck", async () => {
    const i = install(), s = await boot(i, { ...FROZEN_WAIT, MURAGE_TEST_KILL_LOST: "1", MURAGE_TEST_BACKUP_STUCK_MS: "1000", MURAGE_TEST_BACKUP_LOOK_MS: "200" }, FROZEN), t0 = Date.now();
    const r = await s.api("/api/backup/before-update", {});
    const pid = await until(async () => (await statusOf(s))?.running?.pid as number | undefined, 20_000);
    const last = await endOf(s, r.body?.id, 20_000);
    expect([last?.outcome, last?.code, !!pid && alive(pid), Date.now() - t0 < 20_000]).toEqual(["stuck", "NO_PROGRESS", true, true]);
    if (pid) process.kill(pid, "SIGKILL");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // The process may still be alive at the wait, so the empty run-id name it took is left (its rename onto it may still land); the run's
  // prune still runs. The wait is 20 s so a loaded host reaches the name first.
  it("S8 a frozen drive after the run took its run-id name: the run ends at the wait, the empty name is left while its process lives", async () => {
    const i = install(), s = await boot(i, { MURAGE_TEST_BACKUP_UPDATE_WAIT_MS: "20000", MURAGE_TEST_NO_LINKS: i.dest, MURAGE_TEST_BACKUP_HOLD_STEP: "claimed", MURAGE_TEST_KILL_LOST: "1" }, FROZEN);
    const r = await s.api("/api/backup/before-update", {}), id = r.body?.id as string;
    const pid = (await until(async () => { const x = (await statusOf(s))?.running; return claimedOnDisk(i.dest, x) && x.pid as number; }, 20_000)) as number | undefined;
    const last = await endOf(s, id, 40_000);
    await until(async () => s.log().includes(`backup prune done id=${id}`) || undefined, 20_000);
    expect([last?.outcome, last?.code, !!pid && alive(pid), readdirSync(i.dest).filter(n => n.endsWith(` ${id}.age`) && statSync(join(i.dest, n)).size === 0).length]).toEqual(["failed", "UPDATE_WAIT", true, 1]);
    if (pid) process.kill(pid, "SIGKILL");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // Fable :15012 M2: after the wait ended a run whose process lives on, no second backup process starts on the same folder and scratch
  // until that one is gone, by every way a run starts: Back up now, the next update's before-update, the daily tick (backup-run.ts start, tick).
  it("S8 a frozen drive, after the wait: Back up now and the next update start nothing while the old process lives, and start once it is gone", async () => {
    const i = install(), s = await boot(i, { ...FROZEN_WAIT, MURAGE_TEST_KILL_LOST: "1" }, FROZEN);
    await s.api("/api/backup/run", {});
    const pid = await heldPid(s);
    const r = await s.api("/api/backup/before-update", {}); // joins that run: the wait ends it
    await endOf(s, r.body?.id, 20_000);
    const now = await s.api("/api/backup/run", {}), upd = await s.api("/api/backup/before-update", {});
    expect([!!pid && alive(pid), now.status, now.body?.error, upd.body?.status, upd.body?.error, count(s.log(), "backup run start")]).toEqual([true, 409, "BACKUP_ALREADY_RUNNING", "not-run", "BACKUP_ALREADY_RUNNING", 1]);
    if (pid) process.kill(pid, "SIGKILL");
    expect((await until(async () => { const x = await s.api("/api/backup/run", {}); return x.status === 202 ? x : undefined; }, 20_000))?.body?.started).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S8 a frozen drive, after the wait: the daily tick an hour later starts nothing while the old process lives, and starts once it is gone", async () => {
    const i = install(), clock = join(i.parent, "clock"), at = (ms: number) => { writeFileSync(`${clock}.next`, String(ms)); renameSync(`${clock}.next`, clock); };
    const t = Date.UTC(2026, 11, 4, 9); at(t);
    const s = await boot(i, { ...FROZEN_WAIT, MURAGE_TEST_KILL_LOST: "1", TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clock }, FROZEN);
    const pid = await heldPid(s);
    const r = await s.api("/api/backup/before-update", {}); // joins the tick's daily run (D193): the wait ends it
    await endOf(s, r.body?.id, 20_000);
    at(t + 2 * 60 * 60_000); await new Promise(res => setTimeout(res, 2000)); // past the 1 h retry wait: 20 ticks
    expect([!!pid && alive(pid), count(s.log(), "backup run start"), JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")).triesToday?.n]).toEqual([true, 1, 1]);
    if (pid) process.kill(pid, "SIGKILL");
    expect(await until(async () => count(s.log(), "backup run start") === 2 || undefined, 20_000)).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // r31 self-review M2: while the hold lasts days, the tick still says the missed days (the Inbox row), and starts nothing.
  it("S8 a frozen drive, after the wait: three days later the tick still raises the missed-day row while the old process lives", async () => {
    const i = install(), clock = join(i.parent, "clock"), at = (ms: number) => { writeFileSync(`${clock}.next`, String(ms)); renameSync(`${clock}.next`, clock); };
    const t = Date.UTC(2026, 11, 4, 9); at(t);
    const s = await boot(i, { ...FROZEN_WAIT, MURAGE_TEST_KILL_LOST: "1", TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clock }, FROZEN);
    const pid = await heldPid(s);
    const r = await s.api("/api/backup/before-update", {});
    await endOf(s, r.body?.id, 20_000);
    at(t + 3 * 24 * 60 * 60_000); await new Promise(res => setTimeout(res, 2000));
    expect([!!pid && alive(pid), count(s.log(), "backup run start"), JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")).notice?.code]).toEqual([true, 1, "LATE"]);
    if (pid) process.kill(pid, "SIGKILL");
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // ASTRA :15062: the two other ways a run starts hold too: a master backup (POST /api/backup/run reason master, index.ts) and the key-back
  // proof-only retry the tick starts after the hour (backup-run.ts tick, keyLook -> start).
  it("S8 a frozen drive, after the wait: a master backup starts nothing while the old process lives, and starts once it is gone", async () => {
    const i = install(), folder = join(i.parent, "master-folder"); mkdirSync(folder);
    const s = await boot(i, { ...FROZEN_WAIT, MURAGE_TEST_KILL_LOST: "1" }, FROZEN);
    await s.api("/api/backup/run", {});
    const pid = await heldPid(s);
    const r = await s.api("/api/backup/before-update", {}); // joins that run: the wait ends it
    await endOf(s, r.body?.id, 20_000);
    const m = await s.api("/api/backup/run", { reason: "master", folder });
    expect([!!pid && alive(pid), m.status, m.body?.error, count(s.log(), "backup run start"), count(s.log(), "reason=master")]).toEqual([true, 409, "BACKUP_ALREADY_RUNNING", 1, 0]);
    if (pid) process.kill(pid, "SIGKILL");
    expect((await until(async () => { const x = await s.api("/api/backup/run", { reason: "master", folder }); return x.status === 202 ? x : undefined; }, 20_000))?.body?.started).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  it("S8 a frozen drive, after the wait ended a proof-only run: the key-back proof retry an hour later starts nothing while the old process lives, and starts once it is gone", async () => {
    const i = install(), work = join(i.control, "work"), clock = join(i.parent, "clock"), at = (ms: number) => { writeFileSync(`${clock}.next`, String(ms)); renameSync(`${clock}.next`, clock); };
    renameSync(i.keyFile, `${i.keyFile}.away`);
    const t = Date.UTC(2026, 11, 4, 9); at(t);
    const s = await boot(i, { ...WAIT, MURAGE_TEST_BACKUP_UPDATE_WAIT_MS: "8000", MURAGE_TEST_BACKUP_HOLD_STEP: "proved", MURAGE_TEST_BACKUP_HOLD_MS: "120000", MURAGE_TEST_KILL_LOST: "1", TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "100", MURAGE_TEST_BACKUP_CLOCK: clock }, FROZEN);
    const first = await until(async () => { const l = (await statusOf(s))?.lastRun; return l?.code === "key-missing" ? l : undefined; }, 60_000);
    renameSync(`${i.keyFile}.away`, i.keyFile);
    const pid = await until(async () => { const x = (await statusOf(s))?.running; return x?.proof && existsSync(join(work, "proved.age")) && !existsSync(join(work, "proof")) ? x.pid as number | undefined : undefined; }, 20_000); // held at "proved"
    const r = await s.api("/api/backup/before-update", {}); // joins the proof-only run: the wait ends it, its process lives on
    const ended = await endOf(s, r.body?.id, 20_000);
    expect([first?.outcome, ended?.proof, ended?.outcome, ended?.code]).toEqual(["not-proven", true, "failed", "UPDATE_WAIT"]);
    at(t + 2 * 60 * 60_000); await new Promise(res => setTimeout(res, 2000)); // past the 1 h retry wait: 20 ticks, the key file is there
    expect([!!pid && alive(pid), count(s.log(), "backup run start"), count(s.log(), "proof-only")]).toEqual([true, 2, 1]);
    if (pid) process.kill(pid, "SIGKILL");
    expect(await until(async () => count(s.log(), "proof-only") === 2 || undefined, 20_000)).toBe(true);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 a run's end is decided from the backup process's end message, never from its exit alone", () => {
  // Every backup process exits with code 1 after its end (the io receipt it sends on beforeExit finds the channel it closed): a server
  // that sees that exit before the end message (a loaded host; MURAGE_TEST_EXIT_FIRST) must still record the end the process sent.
  it("W1 the exit seen before the end message: Back up now still ends proven, never died", async () => {
    const i = install(), s = await boot(i, { MURAGE_TEST_EXIT_FIRST: "1" }, FROZEN);
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    const last = await until(async () => { const l = (await s.api("/api/backup/status")).body?.lastRun; return l?.id === id ? l : undefined; }, 120_000);
    expect([last?.outcome, readdirSync(i.dest).filter(n => DATED.test(n)).length], `code=${last?.code}`).toEqual(["proven", 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // ASTRA :15143/:15199: the server's thread is busy for 3 s right after it saw the exit while the end and the channel's close still wait
  // unread in the real socket (MURAGE_TEST_EXIT_STALL): the 2 s bound comes due during the stall, before the poll phase reads the end.
  // RED on 14029fcd99: recorded died EXIT_1 though the process sent its proven end.
  it("W1b the server stalled past the 2 s bound after the exit: Back up now still ends proven, never died", async () => {
    const i = install(), s = await boot(i, { MURAGE_TEST_EXIT_STALL: "3000" }, FROZEN);
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    const last = await until(async () => { const l = (await s.api("/api/backup/status")).body?.lastRun; return l?.id === id ? l : undefined; }, 120_000);
    const files = readdirSync(i.dest).filter(n => DATED.test(n));
    expect([last?.outcome, last?.code, files.length], `step=${last?.step}`).toEqual(["proven", undefined, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);

  // ASTRA :15244 (MAIN-RULING :15255): the end's read completes late (on Windows it can queue behind a batch of other I/O completions)
  // while the server's thread is free: the channel is read again 2.5 s after the exit, past the old 2 s bound and its setImmediate. The
  // run is decided on the process's close, after its end. RED on e3e9e6993d: recorded died EXIT_1 though the process sent its proven end.
  it("W1d the end read 2.5 s after the exit, the thread free: Back up now still ends proven, never died", async () => {
    const i = install(), s = await boot(i, { MURAGE_TEST_EXIT_STALL: "2500", MURAGE_TEST_EXIT_LATE: "1" }, FROZEN);
    const id = (await s.api("/api/backup/run", {})).body?.id as string;
    const last = await until(async () => { const l = (await s.api("/api/backup/status")).body?.lastRun; return l?.id === id ? l : undefined; }, 120_000);
    const files = readdirSync(i.dest).filter(n => DATED.test(n));
    expect([last?.outcome, last?.code, files.length], `step=${last?.step}`).toEqual(["proven", undefined, 1]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 240_000);
});

describe.skipIf(!rawAgeHost).concurrent("q1026 S7b the master backup's one sub-line: said proven with its folder, never the daily line (W20)", () => {
  // Real runs: the master through POST /api/backup/run {reason:master, folder}, the daily on the server's own tick (driven clock,
  // Europe/Madrid); every line read back through GET /api/backup/status. RED on 6297c0db2e: no sub-line at all.
  const clockAt = (i: ReturnType<typeof install>, ms: number) => { const f = join(i.parent, "clock"), t = `${f}.next`; writeFileSync(t, String(ms)); renameSync(t, f); return f; };
  const madrid = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h - 1, m);
  const mb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1e6))} MB`;
  const MASTER = /^Murage master backup 2026-12-02 10-00 \(key [0-9A-F]{4}\)\.age$/;
  const endOf = (s: Awaited<ReturnType<typeof boot>>, id: string | undefined) => until(async () => { const r = (await s.api("/api/backup/status")).body?.lastRun; return id && r?.id === id ? r : undefined; }, 120_000);
  async function masterRun(i: ReturnType<typeof install>, folder: string) {
    // The first tick comes 45 s after the start, so the master runs first; the tick then finds the daily still due (a master never counts).
    const s = await boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_TICK_MS: "45000", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, madrid(2, 10)) });
    const last = await endOf(s, (await s.api("/api/backup/run", { reason: "master", folder })).body?.id);
    return { s, last, sub: `Master backup: 2 Dec 2026, ${folder}, ${mb(Number(last?.bytes))}, proven` };
  }

  it("W20 a proven master: one sub-line naming its folder, the daily line unchanged and still due; the drive away is said; a removed file is never said proven", async () => {
    const i = install(), folder = join(i.parent, "master-folder"); mkdirSync(folder);
    const { s, last, sub } = await masterRun(i, folder);
    expect(last?.outcome).toBe("proven");
    const h1 = (await s.api("/api/backup/status")).body?.headline;
    expect([readdirSync(folder).filter(n => MASTER.test(n)).length, h1]).toEqual([1, { state: "FIRST", line: "No backup yet. The first one starts when Murage is quiet.", master: `${sub}. This backup is not complete. 1 item was left out of Murage's data folder.` }]);
    const daily = await until(async () => { const r = (await s.api("/api/backup/status")).body?.lastRun; return r?.reason === "daily" && r.outcome === "proven" ? r : undefined; }, 120_000);
    const h2 = (await s.api("/api/backup/status")).body?.headline;
    expect([daily?.outcome, readdirSync(i.dest).filter(n => DATED.test(n)).length, h2?.state, h2?.master]).toEqual(["proven", 1, "GOOD", `${sub}. This backup is not complete. 1 item was left out of Murage's data folder.`]);
    renameSync(folder, `${folder}-away`);
    const h3 = (await s.api("/api/backup/status")).body?.headline;
    expect([h3?.state, h3?.master]).toEqual(["GOOD", `${sub} (that drive is not connected now). This backup is not complete. 1 item was left out of Murage's data folder.`]);
    renameSync(`${folder}-away`, folder);
    for (const n of readdirSync(folder)) if (MASTER.test(n)) rmSync(join(folder, n));
    const h4 = (await s.api("/api/backup/status")).body?.headline;
    expect([h4?.state, h4?.master, JSON.parse(readFileSync(join(i.control, "backup-status.json"), "utf8")).lastMaster]).toEqual(["GOOD", undefined, undefined]);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 400_000);

  it("W20 the master's drive frozen: each view answers within 5 s and says that drive is not connected", async () => {
    const i = install(), folder = join(i.parent, "master-folder"); mkdirSync(folder);
    let { s, last, sub } = await masterRun(i, folder);
    expect(last?.outcome).toBe("proven");
    await waitForExit(s.child, { signal: "SIGTERM" });
    s = await boot(i, { TZ: "Europe/Madrid", MURAGE_TEST_BACKUP_CLOCK: clockAt(i, madrid(2, 10, 1)), MURAGE_TEST_FROZEN_DRIVE: folder, MURAGE_TEST_FROZEN_MS: "60000" }, FROZEN);
    const view = () => fetch(`${s.base}/api/backup/status`, { headers: HEADERS, signal: AbortSignal.timeout(5_000) }).then(r => r.json(), () => null) as Promise<Record<string, any> | null>;
    const [one, two] = [await view(), await view()];
    expect([one?.headline?.master, two?.headline?.master]).toEqual(Array(2).fill(`${sub} (that drive is not connected now). This backup is not complete. 1 item was left out of Murage's data folder.`));
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 400_000);
});

describe.skipIf(!rawAgeHost).concurrent("online package import", () => {
  it.each(["listing", "deadline", "archive", "settled"])("%s never publishes part of a reviewed package", async mode => {
    const i = install(), fence = join(i.parent, "race"), archivePath = join(i.parent, "package.zip");
    const roster = join(i.data, "bots.json"), bots = JSON.parse(readFileSync(roster, "utf8"));
    bots[0].modelSelection = { instanceId: "", model: "" };
    writeFileSync(roster, JSON.stringify(bots));
    const { writeBotPackageArchive } = await import("./bot-package-archive.ts");
    const { createBotPackageEntry } = await import("./bot-package-manifest.ts");
    const soul = "Use the supplied notes.", payloads = new Map([["bots/scout/SOUL.md", soul]]);
    await writeBotPackageArchive(archivePath, { payloads, manifest: {
      format: "murage.package.bundle", version: 1,
      definition: { format: "murage.package", version: 1, package: {
        id: "fixture-import", release: "1.0.0", name: "Fixture import", tagline: "Supplied notes", summary: "Supplied notes only", category: "Starter", author: { name: "Fixture" }, license: "MIT", outcomes: ["A useful draft"], setupMinutes: 2,
        requirements: { apps: [], capabilities: [] }, chiefOfStaff: "scout",
        agents: [{ key: "scout", name: "Imported Scout", appearance: { color: "green" } }], routines: [],
      } }, skills: [], instructions: [{ agent: "scout", path: "bots/scout/SOUL.md" }],
      entries: [...payloads].map(([path, content]) => createBotPackageEntry(path, content)),
    } });
    const step = mode === "archive" || mode === "settled" ? "archive" : "listing";
    const s = await boot(i, { MURAGE_TEST_PACKAGE_RACE: fence, MURAGE_TEST_PACKAGE_STEP: step, MURAGE_TEST_PACKAGE_DEADLINE: mode === "deadline" ? "1" : "" }, FROZEN);
    const request = { archivePath, selection: { agents: ["scout"], skills: [], routines: [], instructions: ["scout"] } };
    const preview = await s.api("/api/packages/import", { ...request, action: "preview" });
    expect(preview.status, preview.body?.error).toBe(200);
    const run = await s.api("/api/backup/run", {});
    expect(run.status).toBe(202);
    const steps = () => readFileSync(fence + ".steps", "utf8").trim().split("\n");
    expect(await until(async () => steps().includes(step) || undefined)).toBe(true);
    const importing = s.api("/api/packages/import", { ...request, action: "import", archiveSha256: preview.body?.archiveSha256, reviewHash: preview.body?.reviewHash, acknowledgeWarnings: true });
    const journal = join(i.data, ".package-import-transaction", "journal.json");
    const waitsForImport = mode === "listing" || mode === "archive";
    let during: string[] = [];
    try {
      expect(await Promise.race([until(async () => existsSync(fence + ".replaced") || undefined, 15_000), importing.then(r => [r.status, r.body?.error])])).toBe(true);
      const tx = JSON.parse(readFileSync(journal, "utf8"));
      expect(tx.phase).toBe("prepared");
      const id = tx.allowedNewBotIds[0];
      expect(readFileSync(join(i.data, "bots.json"), "utf8")).toContain(id);
      expect(existsSync(join(i.data, "workspaces", id, "SOUL.md"))).toBe(false);
      if (mode !== "settled") {
        writeFileSync(fence + ".go", "");
        await until(async () => existsSync(fence + ".elapsed") || (waitsForImport && steps().includes("package-import")) || undefined, 10_000);
        during = steps();
      }
      for (const file of readdirSync(i.dest).filter(name => name.endsWith(".age"))) {
        const published = openArchive(join(i.dest, file), i.keyFile);
        const instruction = published.get(`workspaces/${id}/SOUL.md`);
        expect(published.get("bots.json")?.includes(id)).toBe(instruction !== undefined);
        if (instruction) expect(instruction.toString()).toContain(soul);
      }
    } finally { writeFileSync(fence + ".finish", ""); }
    const imported = await importing;
    expect(imported.status, imported.body?.error).toBe(201);
    expect(existsSync(journal)).toBe(false);
    if (mode === "settled") writeFileSync(fence + ".go", "");
    const last = (id: string) => until(async () => { const r = (await s.api("/api/backup/status")).body?.lastRun; return r?.id === id ? r : undefined; });
    let result = await last(run.body?.id);
    const files = readdirSync(i.dest);
    const id = imported.body?.bots[0].id, note = `workspaces/${id}/SOUL.md`;
    const archive = () => openArchive(join(i.dest, readdirSync(i.dest)[0]), i.keyFile);
    const snapshot = files.length ? archive() : undefined;
    const elapsed = existsSync(fence + ".elapsed") ? Number(readFileSync(fence + ".elapsed")) : undefined;
    console.log(mode, during.at(-1), elapsed, result?.outcome, result?.code, { roster: snapshot?.get("bots.json")?.includes(id), soul: snapshot?.has(note) });
    if (waitsForImport) {
      expect([during.at(-1), elapsed, result?.outcome, result?.code, snapshot?.has(note)]).toEqual(["package-import", 0, "proven", undefined, true]);
      expect(existsSync(join(i.control, "work"))).toBe(false);
      expect((await s.api("/api/backup/status")).body?.lastProven?.file).toBe(result.file);
    } else {
      expect([result?.outcome, result?.code, files, during.at(-1), elapsed]).toEqual(["yielded", "PACKAGE_IMPORT", [], mode === "settled" ? undefined : "yielded", mode === "deadline" ? 300_000 : 0]);
      expect(existsSync(join(i.control, "work"))).toBe(false);
      expect((await s.api("/api/backup/status")).body?.lastProven).toBeNull();
      const retry = await s.api("/api/backup/run", {});
      expect(retry.status).toBe(202);
      result = await last(retry.body?.id);
    }
    expect(result?.outcome).toBe("proven");
    expect(readdirSync(i.dest)).toEqual([result.file]);
    const entries = archive();
    expect(entries.get("bots.json")?.includes(id)).toBe(true);
    expect(entries.get(note)?.toString()).toContain(soul);
    expect(count(s.log(), "backup run end")).toBe(waitsForImport ? 1 : 2);
    expect([...entries.keys()].some(n => n.startsWith(".package-import-transaction"))).toBe(false);
    await waitForExit(s.child, { signal: "SIGTERM" });
  }, 120_000);
});

// Back up enough files to queue progress reports while the server is busy reading the first step.
function bootWithBusyReader(i: ReturnType<typeof install>, extra: Record<string, string>) {
  for (let n = 0; n < 1000; n++) writeFileSync(join(i.data, "workspaces", `extra-${n}`), "x");
  return boot(i, { ...extra, MURAGE_TEST_BUSY_READER: "1" }, FROZEN);
}
