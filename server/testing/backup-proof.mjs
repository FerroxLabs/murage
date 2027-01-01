// Test host for one isolated desktop recovery trial. Only native UI, protected
// storage and the installer are supplied by the harness. All data is synthetic.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import path, { basename, join, dirname, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants, runInThisContext } from "node:vm";
import { syncBuiltinESMExports } from "node:module";
import { BackupCoordinator } from "../backup-coordinator.ts";
import { installationRecoveryCommand as recover } from "../installation-recovery-command.ts";
import { createBackupScheduleHost } from "../../electron/backup-schedule-host.mjs";
import { createRecoveryKeyFile } from "../../electron/backup-recovery-key.mjs";
import { readBackupIdentity } from "../../electron/backup-mode.mjs";
import { createUpdaterCoordinator } from "../../electron/updater-coordinator.mjs";
import { prepareBackedUpInstall, resumeBackedUpInstall } from "../../electron/preupgrade-continuation.mjs";
import { fillTo, onStrictMount, freeBytes } from "./strict-fs.ts";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
/** The source tree of a released version, or this checkout. */
export const tree = version => version ? join(process.env.BACKUP_PROOF_RELEASES, version) : checkout;
// A release runs as Node runs it, not through the test runner's own loader.
const native = runInThisContext("url => import(url)", { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
export const from = (version, file) => {
  const url = pathToFileURL(join(tree(version), file)).href;
  return version ? native(url) : import(url);
};
/** "24" is a copy written by 1.0.24 and restored here; "to24" is the reverse. */
export const writerOf = row => /^\d+$/.test(row) ? row : undefined;
export const readerOf = row => /^to(\d+)$/.exec(row)?.[1];

// Same standard-user tool layout as installation-windows-backup-roundtrip.
// Every release keeps its own copy of the tool lookup, so each one is told.
export async function windowsTools(root, versions = [undefined]) {
  const resourcesPath = join(root, "resources"), currentExecutable = join(root, "Murage.exe");
  const tools = join(resourcesPath, "backup-tools", "x64");
  if (!fs.existsSync(tools)) {
    const staged = process.env.MURAGE_TEST_WIN_BACKUP_TOOLS;
    if (!staged) throw Error("NOT REACHED: this test place has no backup tool. Set MURAGE_TEST_WIN_BACKUP_TOOLS to the built helper, age.exe, age-keygen.exe and LICENSE.");
    fs.mkdirSync(tools, { recursive: true });
    fs.writeFileSync(currentExecutable, "MZ fixture");
    for (const file of ["murage-backup-age.exe", "age.exe", "age-keygen.exe", "LICENSE"]) fs.copyFileSync(join(staged, file), join(tools, file));
  }
  for (const version of versions) (await from(version, "server/installation-backup-encryption.ts")).setWindowsBackupRuntimeTestSeam({ host: { resourcesPath, currentExecutable } });
  return join(tools, "age.exe");
}

/** A file another program will not share. Windows has a real exclusive handle; elsewhere the read is refused by permission. */
function lockFile(file, root) {
  if (process.platform !== "win32") {
    const { mode } = fs.statSync(file);
    fs.chmodSync(file, 0);
    try { assert.throws(() => fs.readFileSync(file), "an administrator can read every file"); }
    catch (error) { fs.chmodSync(file, mode); throw error; }
    return () => fs.chmodSync(file, mode);
  }
  const ready = join(root, "locked");
  const other = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    '$f=[IO.File]::Open($env:PROOF_FILE,"Open","Read","None"); try { [IO.File]::WriteAllText($env:PROOF_READY,"ok"); [Console]::ReadLine() } finally { $f.Dispose() }'],
    { windowsHide: true, env: { ...process.env, PROOF_FILE: file, PROOF_READY: ready } });
  const until = performance.now() + 10000;
  while (!fs.existsSync(ready) && performance.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  if (!fs.existsSync(ready)) { other.stdin.end(); throw Error("lock failed"); }
  assert.throws(() => fs.readFileSync(file));
  return other;
}

/** A power cut ends every process at once. Here the last one has to be seen gone. */
export async function utilityGone(root) {
  const file = join(root, "utility-pid");
  if (!fs.existsSync(file)) return;
  const pid = Number(fs.readFileSync(file)), until = performance.now() + 10000;
  while (performance.now() < until) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise(done => setTimeout(done, 25));
  }
  throw Error("the stopped utility process is still there");
}

const noop = async () => {};
const time = Date.parse("2026-09-13T08:00:00Z");
export function schedule(run, hit = () => {}) {
  const { root, data, folder, age } = run;
  const file = join(root, "recovery.txt"), binding = join(root, "binding");
  const now = () => run.now ?? time;
  const coordinator = new BackupCoordinator({ stateDirectory: join(root, "control"), now,
    onCommitted: state => { if (state.job?.phase === "handoff-armed") hit("start"); },
  });
  const host = createBackupScheduleHost({
    coordinator, now, installation: () => data, supported: () => true,
    readProtected: async () => fs.existsSync(binding) ? fs.readFileSync(binding, "utf8") : undefined,
    writeProtected: async (_, value) => fs.writeFileSync(binding, value, { mode: 0o600 }),
    chooseDestination: async () => folder, defaultDestination: async () => folder,
    createRecoveryKey: async () => createRecoveryKeyFile({ file, installation: data, destination: folder }),
    confirmReferences: async () => true, assertClosedAllowed: noop, assertClosedStartup: noop,
    assertUpgradeAllowed: noop, prepare: async () => noop, cleanupIdle: noop, relaunch: noop,
    reportProgress: hit,
    capture: request => recover(["backup-encrypted", "--data-dir", data, "--output", request.output,
      "--age-tool", age, "--recipient", request.recipient, "--credential-policy", "preserve-in-encrypted-fidelity",
      "--max-bytes", String(request.maxBytes), "--max-duration-ms", String(request.maxDurationMs)],
      { readIdentity: request.readIdentity, onProgress: hit }),
  });
  return { host, coordinator };
}

export async function configure(run) {
  const { host } = schedule(run);
  const closedApp = run.row === "closed", firstRun = run.row === "first";
  if (firstRun) fs.writeFileSync(join(run.data, "setup-backup.json"), JSON.stringify({ version: 2, owed: true, ending: null, at: 0 }));
  const { refs } = await host.setUpBackups(firstRun ? { firstRun } : {});
  await host.configure(0, {
    enabled: true, time: "09:00", timezone: "UTC", catchupMs: 86400000,
    maxBytes: 50 * 1024 ** 3, maxDurationMs: 300000, preUpgrade: run.row === "update",
    selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" },
    installationRef: refs.installationRef, destinationRef: refs.destinationRef, recoveryRef: refs.recoveryRef,
    allowIdleRestart: true, closedApp, allowClosedApp: closedApp,
  });
  host.stopPolling();
  while (host.isPreparing()) await new Promise(resolve => setImmediate(resolve));
}

export function identity(run) {
  return readBackupIdentity(join(run.root, "recovery.txt"), run.data);
}

export async function writeCopy(run, output) {
  if (run.row === "same") return recover(["backup", "--data-dir", run.data, "--output", output]);
  const version = writerOf(run.row);
  if (version) assert.equal(JSON.parse(fs.readFileSync(join(tree(version), "package.json"))).version, "1.0." + version);
  const { installationRecoveryCommand: command } = await from(version, "server/installation-recovery-command.ts");
  const key = identity(run);
  return command(["backup-encrypted", "--data-dir", run.data, "--output", output, "--age-tool", run.age,
    "--recipient", key.recipient, "--credential-policy", "preserve-in-encrypted-fidelity"], { readIdentity: async () => key.identity });
}

const between = (source, start, end) => {
  const at = source.indexOf(start);
  return at < 0 ? "" : source.slice(at, source.indexOf(end, at));
};
/** The restoring release's own desktop code: it allocates the new place, waits for the
 * utility process, carries what the owner forgot since and only then selects the copy.
 * The harness supplies the utility process and nothing of the rest. */
async function desktopRestore(run, utility) {
  const version = readerOf(run.row), source = fs.readFileSync(join(tree(version), "electron/main.mjs"), "utf8");
  const { acquireDataDirLease, dataDirLeasePaths } = await from(version, "electron/data-dir-lease.mjs");
  const selection = await from(version, "electron/installation-selection.mjs");
  const owner = acquireDataDirLease(run.data);
  try {
    if (run.row === "same") return await utility(owner, run.data);
    const parts = [between(source, "function dropRefusedSeparateInstallation(", "\nasync function "),
      between(source, "async function runEncryptedSeparateDesktopRecovery(", "\nasync function runDesktopRecovery(")];
    const load = 'await import(pathToFileURL(path.join(process.resourcesPath,"server","memory","restore.js")).href)';
    assert.equal(parts[1].split(load).length, 2, "the desktop loads its memory carry");
    const root = dataDirLeasePaths(run.data).canonicalDataDir;
    const scope = { ...selection, acquireDataDirLease, fs, path, desktopRecoveryMode: true, desktopShutdownStarted: false,
      desktopDataOwner: owner, desktopDataDir: root, requireDesktopBackupTool: noop,
      loadMemoryRestore: () => from(version, "server/memory/restore.ts"),
      runDesktopRecovery: (_operation, _parameters, separate) => utility(separate.owner, separate.dataDirectory) };
    const start = new Function(...Object.keys(scope), "let retainedSeparateDirectory = null;" + parts.join("\n").replace(load, "await loadMemoryRestore()") +
      "\nreturn runEncryptedSeparateDesktopRecovery;")(...Object.values(scope));
    return await start({}, selection.planSeparateInstallation(profile(run), run.data, run.data));
  } finally { owner.release(); }
}
export const profile = run => run.area;
/** What the next start of the restoring release opens. */
export async function nextStart(run) {
  if (run.row === "same") return run.data;
  return (await from(readerOf(run.row), "electron/installation-selection.mjs")).resolveInstallationSelection(profile(run), run.data).dataDirectory;
}

/** One restore through the desktop, in its own process with its own utility process. */
export async function restore(run) {
  return desktopRestore(run, async (owner, target) => {
    const request = join(run.root, "utility-request"), answer = join(run.root, "utility-result");
    fs.rmSync(answer, { force: true });
    fs.writeFileSync(request, JSON.stringify({ ...run, target, desktop: process.pid }));
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "utility", request], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...owner.utilityServerLeaseEnvironment() } });
    let words = "";
    child.stderr.on("data", chunk => { words += chunk; });
    await new Promise(done => child.once("close", done));
    if (!fs.existsSync(answer)) throw Object.assign(Error("utility stopped " + words.slice(-2000)), { code: "INVALID_RECOVERY_RESULT" });
    const { result, ...observed } = JSON.parse(fs.readFileSync(answer));
    run.observed = observed;
    if (observed.injection) throw Error("NOT REACHED: " + observed.injection);
    if (!result) throw Object.assign(Error(observed.failure), { code: observed.failure });
    return result;
  });
}

async function utility(run) {
  fs.writeFileSync(join(run.root, "utility-pid"), String(process.pid));
  const seen = [], refusedMoves = [];
  const strike = injector(run, seen, profile(run), run.archive);
  observeSwitch(run.target, strike.hit, refusedMoves);
  const command = async () => (await from(readerOf(run.row), "server/installation-recovery-command.ts")).installationRecoveryCommand(
    [run.row === "same" ? "restore" : "restore-encrypted-new", "--data-dir", run.target, "--archive", run.archive, "--sha256", run.sha256,
      ...(run.row === "same" ? [] : ["--age-tool", run.age])], { readIdentity: async () => identity(run).identity });
  strike.second = command;
  // The desktop's own import comes before the archive is opened.
  await from(readerOf(run.row), "server/installation-recovery-command.ts");
  strike.hit("open");
  let result, failure, about;
  try { result = await command(); } catch (error) {
    failure = error.code ?? error.name;
    // What the app itself names: the database object, the file, and the first cause.
    const parts = [error.object && `${error.object.type} ${error.object.name}`, error.path && basename(error.path)];
    for (let cause = error.cause; cause; cause = cause.cause) parts.push(cause.object ? `${cause.object.type} ${cause.object.name}` : cause.code ?? cause.message);
    about = parts.filter(Boolean).join(", ") || undefined;
  }
  const { second, injection } = await strike.finish();
  fs.writeFileSync(join(run.root, "utility-result"), JSON.stringify({ result, failure, about, seen, refusedMoves, second, injection, rssKiB: process.resourceUsage().maxRSS }));
}

// As in backup-schedule-host.node-test, stop exactly at the native install boundary.
export function updater(run, host) {
  const native = new EventEmitter(), file = join(run.root, "candidate.zip");
  const bytes = Buffer.from("fixture release");
  fs.writeFileSync(file, bytes);
  const info = { version: "9.0.0", files: [{ url: "candidate.zip", sha512: createHash("sha512").update(bytes).digest("base64") }] };
  native.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: info });
  native.downloadUpdate = async () => {
    native.downloadedUpdateHelper = { cacheDir: dirname(file), file, versionInfo: info, fileInfo: { info: info.files[0] } };
    native.emit("update-downloaded", info);
    return [file];
  };
  native.quitAndInstall = () => fs.appendFileSync(join(run.root, "installs"), "1");
  return createUpdaterCoordinator(native, () => {}, host ? {
    beforeInstall: candidate => prepareBackedUpInstall(candidate, { backup: host, prepareNormal: noop }),
  } : {});
}

export function resume(run, host) {
  return resumeBackedUpInstall({ backup: host, updater: updater(run), currentVersion: "8.0.0", cleanup: noop });
}

/** One spelling for a path the app may have canonicalized (Windows lower-cases it, macOS resolves /var). */
export function samePlace(a, b) {
  const place = value => {
    const plain = String(value).replace(/^\\\\\?\\(?!UNC)/, "");
    let parent = dirname(resolve(plain));
    try { parent = fs.realpathSync.native(parent); } catch { /* compared as written */ }
    const full = join(parent, basename(plain)).replace(/^\\\\\?\\(?!UNC)/, "");
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  return place(a) === place(b);
}

/** Observe the app's real file operations. Each folder move is its own point, before the
 * journal records it: a cut there leaves the journal one step behind the disk. */
export function observeSwitch(target, hit, refusedMoves = []) {
  const rename = fs.renameSync, link = fs.linkSync;
  fs.linkSync = (a, b) => {
    link(a, b);
    if (String(b).endsWith(".restore.json")) hit("prepared");
  };
  fs.renameSync = (a, b) => {
    try { rename(a, b); }
    catch (error) { refusedMoves.push(`${error.code} ${basename(String(a))} -> ${basename(String(b))}`); throw error; }
    if (samePlace(a, target)) hit("original-renamed");
    else if (samePlace(b, target)) hit("candidate-renamed");
    else if (String(b).endsWith(".restore.json")) hit(JSON.parse(fs.readFileSync(b)).phase);
    else if (String(b).endsWith(".receipt.json")) hit("receipt");
  };
  syncBuiltinESMExports();
  return () => { fs.renameSync = rename; fs.linkSync = link; syncBuiltinESMExports(); };
}

/** One fault at one named point. A fault that never fires, or fails to be made, is not a pass. */
function injector(run, seen, drive, target) {
  const { root, fault, step } = run;
  const inside = (parent, child) => resolve(child).startsWith(resolve(parent) + sep);
  assert(inside(tmpdir(), root) && fs.statSync(root).isDirectory());
  assert(inside(root, drive) || (fault === "full" && onStrictMount && inside("/strict", drive)));
  assert(inside(root, target) || (fault === "full" && inside("/strict", target)));
  let fired = false, racing, injection, lock;
  const strike = { second: undefined };
  strike.hit = name => {
    if (seen.at(-1) === name) return;
    if (name === "source-recheck" && seen.includes(name)) name = "source-recheck-2";
    seen.push(name);
    if (fired || step !== name) return;
    fired = true;
    try {
      if (fault === "lock") lock = lockFile(target, root);
      if (fault === "gone") fs.renameSync(drive, drive + "-away");
      if (fault === "readonly") fs.chmodSync(drive, 0o500);
      if (fault === "full") {
        assert(onStrictMount && drive.startsWith("/strict/"));
        fillTo(join(drive, "ballast"), 0);
        assert.equal(freeBytes(), 0);
      }
      if (fault === "clock") {
        run.now = time - 86400000;
        const now = Date.now;
        Date.now = () => now() - 86400000;
      }
      if (fault === "change") fs.appendFileSync(target, "changed");
      // Another whole and readable copy of the same owner, at the same name.
      if (fault === "swap") fs.copyFileSync(run.older, target);
      if (fault === "race") racing = strike.second().then(() => true, () => false);
      if (fault === "power") {
        // Simulate loss of a dirty write only. Never truncate a flushed archive.
        const temp = fs.readdirSync(drive).find(item => item.startsWith(".murage-encrypted-write-"));
        const pending = temp && join(drive, temp, "backup.age");
        if (pending && fs.existsSync(pending) && !seen.includes("publish")) fs.truncateSync(pending);
      }
      fs.writeFileSync(join(root, "hit"), name);
      // A crash ends the utility process. A power cut ends the desktop with it.
      if (fault === "power" && run.desktop) process.kill(run.desktop, "SIGKILL");
      if (fault === "kill" || fault === "power") process.kill(process.pid, "SIGKILL");
    } catch (error) { injection = String(error.message ?? error); }
  };
  strike.finish = async () => {
    if (lock?.stdin) lock.stdin.end(); else lock?.();
    return { second: await racing, injection };
  };
  return strike;
}

async function trial(run) {
  const { root, row, fault, data, folder, archive } = run;
  if (process.platform === "win32") await windowsTools(root, [undefined, readerOf(row)]);
  // A real owner edit that never reached stable storage. The parent rolls
  // back its last write only after observing the power cut.
  if (fault === "power") fs.appendFileSync(join(data, "workspaces", "report.md"), "pending", { flush: false });
  let result, failure, host;
  if (archive) {
    try { result = await restore(run); } catch (error) { failure = error.code ?? error.message; }
    fs.writeFileSync(join(root, "result"), JSON.stringify({ seen: [], ...run.observed, failure, result }));
    return;
  }
  const seen = [], strike = injector(run, seen, folder, join(data, "workspaces", "report.md"));
  strike.second = () => host.runNow(host.internalStatus().revision);
  if (row === "daily" || row === "closed") run.now = time + 3660000;
  host = schedule(run, strike.hit).host;
  try {
    if (row === "closed") await host.runClosedDue();
    else {
      if (row === "update") {
        const initial = updater(run, host);
        await initial.download();
        await initial.install();
      } else if (row === "daily") await host.tick();
      else await host.runNow((await host.status()).revision);
      if (host.internalStatus().phase === "handoff-armed") {
        host = schedule(run, strike.hit).host;
        await host.resumeOffline();
        if (row !== "update") host.completeReturn();
      }
    }
  } catch (error) { failure = error.code ?? error.message; }
  const { second, injection } = await strike.finish();
  fs.writeFileSync(join(root, "result"), JSON.stringify({ failure, seen, second, injection, rssKiB: process.resourceUsage().maxRSS }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [, , mode, request] = process.argv, run = JSON.parse(fs.readFileSync(request));
  if (mode === "utility") {
    if (process.platform === "win32") await windowsTools(run.root, [undefined, readerOf(run.row)]);
    await utility(run);
  } else await trial(run);
}
