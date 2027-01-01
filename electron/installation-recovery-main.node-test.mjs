import { settleDesktopStartup, terminalDesktopStartup } from './startup-settle.mjs';
import { startupRecoveryReason } from './installation-recovery-controller.mjs';
import assert from "node:assert/strict";
import path from "node:path";
import fs, { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openInstallationRecoveryWindow } from "./installation-recovery-window.mjs";
import { resolveInstallationSelection } from "./installation-selection.mjs";
import { closedControlDirectory } from "./backup-closed-controller.mjs";
import { BackupCoordinator } from "../server/backup-coordinator.ts";
import { safeWipeSync } from "../server/safe-wipe.mjs";
import { createBackupScheduleHost, forgetAttemptOfOlderVersion } from "./backup-schedule-host.mjs";
import { backupStartupDispatch } from "./backup-startup.mjs";
import { BACKUP_MODE_ARGUMENT } from "./backup-mode.mjs";
import { dataDirLeasePaths, acquireDataDirLease } from "./data-dir-lease.mjs";
import { runInstallationRecoveryWorker } from "./installation-recovery-runner.mjs";
import { createServerChildLifecycle } from "./server-child-lifecycle.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import test from "node:test";
import { EventEmitter } from "node:events";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
const rawSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const writerBarrier = '  await awaitOwnedWork(Promise.allSettled([...credentialWrites]), "Credential writes have not settled");';
const control = process.env.MURAGE_RECOVERY_CONTROL === "skip-writer-wait";
if (control) assert.ok(rawSource.includes(writerBarrier));
const source = control ? rawSource.replace(writerBarrier, "") : rawSource;
const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const pause = () => new Promise(resolve => setImmediate(resolve));

function encryptedSeparateFixture(change = () => {}) {
  const events = [], root = "/owned/original";
  const original = { utilityServerLeaseEnvironment: () => { if(state.originalLeaseFailed)throw Error("lost-original");events.push("check-original"); } };
  const target = { utilityServerLeaseEnvironment: () => { if(state.targetLeaseFailed)throw Error("lost-target");events.push("check-target"); }, release: () => events.push("release-target") };
  const state = { owner: original, root, shutdown: false, inode: 1 };
  const scope = {
    desktopRecoveryMode: true, desktopDataOwner: original, desktopDataDir: root, desktopShutdownStarted: false,
    fs: { lstatSync: () => ({ dev: 1, ino: state.inode, isDirectory: () => true, isSymbolicLink: () => false }), realpathSync: () => root },
    requireDesktopBackupTool: async () => {},
    allocateSeparateInstallation: plan => ({ ...plan, dataDirectory: "/owned/new" }),
    acquireDataDirLease: () => target,
    runDesktopRecovery: async () => { await change(state); events.push("worker-exited"); return { ok: true, archiveSha256: "a".repeat(64) }; },
    loadMemoryRestore: async () => ({ mergeOriginalMemoryDeletions: (from, to) => {
      assert.equal(from, root); assert.equal(to, "/owned/new"); events.push("merge");
      if (state.mergeError) throw new Error("merge-failed");
    } }),
    publishInstallationSelection: () => events.push("publish"),
    // MC63 task 5 (separate-restore-discard.node-test.mjs): a refused copy is removed once its lease is released
    dropRefusedSeparateInstallation: () => events.push("discard"),
  };
  const loader='await import(pathToFileURL(path.join(process.resourcesPath,"server","memory","restore.js")).href)';
  let body=between("async function runEncryptedSeparateDesktopRecovery(", "async function runDesktopRecovery(");
  assert.equal(body.split(loader).length,2);
  body=body.replace(loader,"await loadMemoryRestore()");
  const keys=Object.keys(scope).filter(k=>!["desktopDataOwner","desktopDataDir","desktopShutdownStarted"].includes(k));
  body=body.replaceAll("desktopDataOwner","state.owner").replaceAll("desktopDataDir","state.root").replaceAll("desktopShutdownStarted","state.shutdown");
  const run=new Function(...keys,"state","let retainedSeparateDirectory=null;"+body+";return runEncryptedSeparateDesktopRecovery;")(...keys.map(k=>scope[k]),state);
  return { events, run: (originalRoot=root) => run({}, {originalRoot}) };
}
test("encrypted separate restore merges current deletions after worker exit and before selection",async()=>{
  const f=encryptedSeparateFixture();await f.run();
  assert.ok(f.events.indexOf("worker-exited")<f.events.indexOf("merge"));
  assert.ok(f.events.indexOf("merge")<f.events.indexOf("publish"));
  assert.equal(f.events.at(-1),"release-target");
  assert.equal(f.events.filter(x=>x==="check-target").length,2);
});
test("encrypted separate restore cannot publish after failed merge or changed original ownership",async()=>{
  for(const change of [s=>{s.mergeError=true;},s=>{s.owner={};},s=>{s.root="/foreign";},s=>{s.shutdown=true;},s=>{s.inode=2;},s=>{s.originalLeaseFailed=true;},s=>{s.targetLeaseFailed=true;}]){
    const f=encryptedSeparateFixture(change);await assert.rejects(f.run());
    assert.equal(f.events.includes("publish"),false);assert.deepEqual(f.events.slice(-2),["release-target","discard"]);
  }
  const f=encryptedSeparateFixture();await assert.rejects(f.run("/foreign"));
  assert.equal(f.events.includes("worker-exited"),false);
});
test("encrypted separate restore waits for actual worker completion before touching the ledger",async()=>{
  const stopped=deferred(),f=encryptedSeparateFixture(()=>stopped.promise),pending=f.run();
  await pause();assert.equal(f.events.includes("merge"),false);assert.equal(f.events.includes("publish"),false);
  stopped.resolve();await pending;assert.equal(f.events.filter(x=>x==="merge").length,1);
});

function fixture({ writes = [], stop = async () => {}, mode = true, owned = true, separateAvailable = false, startup = "", overrides } = {}) {
  let forks = 0, releases = 0, captured;
  const scope = {
    desktopRecoveryMode: mode, desktopShutdownStarted: false, desktopDataDir: "/owned/installation",
    desktopDataOwner: owned ? { release: () => { releases++; }, utilityServerLeaseEnvironment: () => ({ MURAGE_INTERNAL_DATA_DIR_LEASE: "private-owned-capability" }) } : null,
    canRestoreSeparateInstallation: () => separateAvailable, dataDirLeasePaths,
    desktopStartup: Promise.resolve(), ownedServerChildren: new Set([{ stop }]), credentialWrites: new Set(writes), companionStarts: new Set(),
    browserLifecycleCleanups: new Map(), browserSurface: null, browserHost: null, cuaReady: Promise.resolve(),
    awaitOwnedWork: promise => promise, SERVER_CHILD_STOP_TIMEOUT_MS: 20_000, stopDesktopCompanion: async () => {}, stopCua: async () => {}, beginCuaShutdown() {},
    process: { resourcesPath: "/package", env: { PATH: "/runtime", HOME: "/fixture", FLUX_API_KEY: "private-provider-canary", MURAGE_INTERNAL_DATA_DIR_LEASE: "forged-ambient" } }, path,
    utilityProcess: { fork() {} }, trackOwnedServerChild() {},
    runInstallationRecoveryWorker: async options => { forks++; captured = options; return { ok: true }; },
    ...overrides,
  };
  const body = between("async function runDesktopRecovery(", "\nfunction ");
  const run = new Function(...Object.keys(scope), "let serverProc = {}, desktopSetupOwner = null; " + startup + body + "; return runDesktopRecovery;")(...Object.values(scope));
  return { run, forks: () => forks, releases: () => releases, captured: () => captured };
}
test("actual recovery supervisor waits for admitted writers and retains primary ownership", async () => {
  const child = deferred(), write = deferred();
  const f = fixture({ writes: [write.promise], stop: () => child.promise });
  const run = f.run("backup", { output: "/chosen/new.zip" });
  await pause(); assert.equal(f.forks(), 0);
  child.resolve(); await pause(); assert.equal(f.forks(), 0);
  write.resolve(); await run;
  assert.equal(f.forks(), 1); assert.equal(f.releases(), 0);
  assert.deepEqual(f.captured().args, ["backup", "--data-dir", "/owned/installation", "--output", "/chosen/new.zip"]);
  assert.equal(f.captured().env.FLUX_API_KEY, undefined);
  assert.equal(f.captured().env.MURAGE_INTERNAL_DATA_DIR_LEASE, "private-owned-capability");
});
test("foreign ownership permits only archive planning or a separately supplied owned target", async () => {
  const f = fixture({ owned: false, separateAvailable: true });
  await assert.rejects(f.run("backup", { output: "/chosen/new.zip" }));
  await f.run("plan-restore", { archive: "/chosen/backup.zip" });
  assert.equal(f.captured().env.MURAGE_INTERNAL_DATA_DIR_LEASE, undefined);
  await f.run("restore", { archive: "/chosen/backup.zip", sha256: "a".repeat(64) }, {
    dataDirectory: "/new-owned/data", owner: { utilityServerLeaseEnvironment: () => ({ MURAGE_INTERNAL_DATA_DIR_LEASE: "new-target-only" }) },
  });
  assert.deepEqual(f.captured().args, ["restore", "--data-dir", "/new-owned/data", "--archive", "/chosen/backup.zip", "--sha256", "a".repeat(64), "--target", "new"]);
  assert.equal(f.captured().env.MURAGE_INTERNAL_DATA_DIR_LEASE, "new-target-only");
  assert.equal(f.captured().env.FLUX_API_KEY, undefined);
});
test("startup selects before leasing and excludes selected roots from legacy migration", () => {
  const body = between("function acquireDesktopDataOwner()", "function ownedDesktopDataDir()");
  const calls = [];
  const scope = { assertDesktopStartupActive() {}, app: { isPackaged: true, getPath: key => "/fixture/" + key }, process: { env: {} }, path,
    dataDirLeasePaths: value => ({ canonicalDataDir: value }), resolveInstallationSelection: (userData, requested) => { calls.push([userData, requested]); return { dataDirectory: "/new/data", selected: true }; },
    acquireDataDirLease: value => { calls.push(value); return {}; } };
  new Function(...Object.keys(scope), "let desktopDataOwner=null,desktopDataDir=null,desktopRequestedDataDir=null,desktopSelectionActive=false;" + body + ";acquireDesktopDataOwner();")(...Object.values(scope));
  assert.deepEqual(calls, [["/fixture/userData", path.join("/fixture/home", ".murage")], "/new/data"]);
  assert.ok(source.includes('enabled: process.env.MURAGE_DATA_DIR === undefined && !desktopSelectionActive'));
});
test("separate supervisor publishes only after worker completion and releases only its new lease", async () => {
  const child = deferred(), events = [], plan = { dataDirectory: "/new/data", originalRoot: "/foreign/original" }, result = { ok: true, operation: "restore" };
  const owner = { release: () => events.push("release-new"), utilityServerLeaseEnvironment: () => {} };
  const scope = { canRestoreSeparateInstallation: () => true, allocateSeparateInstallation: value => { assert.equal(value, plan); return value; },
    acquireDataDirLease: value => { assert.equal(value, "/new/data"); return owner; },
    runDesktopRecovery: async (operation, parameters, authority) => { assert.equal(operation, "restore"); assert.equal(authority.owner, owner); await child.promise; return result; },
    publishInstallationSelection: (allocated, completed) => { assert.equal(allocated, plan); assert.equal(completed, result); events.push("publish"); }, desktopShutdownStarted: false, desktopDataDir: "/foreign/original",
    loadMemoryRestore: async () => ({ mergeOriginalMemoryDeletions: (from, to) => { assert.equal(from, "/foreign/original"); assert.equal(to, "/new/data"); events.push("merge"); } }) };
  const body = between("async function runSeparateDesktopRecovery(", "async function runEncryptedSeparateDesktopRecovery(")
    .replace(/await import\(pathToFileURL\(path\.join\(process\.resourcesPath,\s*"server",\s*"memory",\s*"restore\.js"\)\)\.href\)/, "await loadMemoryRestore()");
  const run = new Function(...Object.keys(scope), "let retainedSeparateDirectory=null;" + body + ";return runSeparateDesktopRecovery;")(...Object.values(scope));
  const pending = run({ archive: "/chosen/backup.zip", sha256: "a".repeat(64) }, plan);
  await pause(); assert.deepEqual(events, []);
  child.resolve(); assert.equal((await pending).retainedOriginal, "/foreign/original");
  assert.deepEqual(events, ["merge", "publish", "release-new"]);
});
test("normal mode and incomplete writer cleanup cannot fork a recovery worker", async () => {
  const normal = fixture({ mode: false });
  await assert.rejects(normal.run("rollback", {})); assert.equal(normal.forks(), 0);
  const held = fixture({ stop: async () => { throw new Error("still live"); } });
  await assert.rejects(held.run("rollback", {}), /still live/);
  assert.equal(held.forks(), 0); assert.equal(held.releases(), 0);
});
test("actual failed-server branch returns before background account work", async () => {
  const body = between('  if (app.isPackaged && !serverReady) {', '  if (serverReady && companionEnabledAtRest())');
  const events = [];
  const run = new Function("app", "serverReady", "serverStartConflictOnly", "serverStartSlow", "memoryUpgradeBlocked", "showDesktopRecovery", "events", "serverStartLowDisk", body + ';events.push("background");');
  run({ isPackaged: true }, false, false, false, null, reason => events.push(reason), events);
  assert.deepEqual(events, ["STARTUP_FAILED"]);
  // a child that stayed alive and silent to the limit has its own reason, and still returns before background work
  const slow = [];
  run({ isPackaged: true }, false, false, true, null, reason => slow.push(reason), slow);
  assert.deepEqual(slow, ["STARTUP_SLOW"]);
  // an upgrade that could not run gets its own recovery reason, not the generic one
  const blocked = [];
  run({ isPackaged: true }, false, false, false, { state: "blocked" }, reason => blocked.push(reason), blocked);
  assert.deepEqual(blocked, ["MEMORY_UPGRADE_BLOCKED"]);
});
test("actual packaged early startup rejection opens recovery without exposing private error text", async () => {
  const body = between("const startupSettleDeps = {", 'app.on("window-all-closed"').replace('void settleDesktopStartup(desktopStartup', 'return settleDesktopStartup(desktopStartup');
  const calls = [];
  const startup = Promise.reject(new Error("PRIVATE_CREDENTIAL_CANARY"));
  const scope = { desktopStartup: startup, desktopShutdownStarted: false, closedBackupRequested: false, app: { isPackaged: true, quit: () => calls.push("quit") }, slog: value => calls.push(value), dialog: { showErrorBox: () => calls.push("error-box") }, showDesktopRecovery: code => calls.push(code) };
  Object.assign(scope, { settleDesktopStartup, terminalDesktopStartup, startupRecoveryReason, shutdownCause: null,
    recordStartupRefusal: () => {}, closeStartupSplash: () => {}, cleanupDesktopForExit: async () => {} });
  await new Function(...Object.keys(scope), body)(...Object.values(scope));
  assert.equal(calls.includes("STARTUP_FAILED"), true);
  assert.equal(calls.includes("quit"), false);
  assert.equal(JSON.stringify(calls).includes("PRIVATE_CREDENTIAL_CANARY"), false);
});
test("actual startup catch forwards foreign ownership code without private error text", async () => {
  const body = between("const startupSettleDeps = {", 'app.on("window-all-closed"').replace('void settleDesktopStartup(desktopStartup', 'return settleDesktopStartup(desktopStartup');
  const calls = [];
  const startup = Promise.reject(Object.assign(new Error("PRIVATE_ERROR_CANARY"), { name: "DataDirLeaseError", code: "LEASE_FOREIGN_HOST" }));
  const scope = { desktopStartup: startup, desktopShutdownStarted: false, closedBackupRequested: false, app: { isPackaged: true, quit: () => calls.push("quit") }, slog: value => calls.push(value), dialog: { showErrorBox: () => calls.push("error-box") }, showDesktopRecovery: code => calls.push(code) };
  Object.assign(scope, { settleDesktopStartup, terminalDesktopStartup, startupRecoveryReason, shutdownCause: null,
    recordStartupRefusal: () => {}, closeStartupSplash: () => {}, cleanupDesktopForExit: async () => {} });
  await new Function(...Object.keys(scope), body)(...Object.values(scope));
  assert.equal(calls.includes("LEASE_FOREIGN_HOST"), true);
  assert.equal(calls.includes("STARTUP_FAILED"), false);
  assert.equal(calls.includes("quit"), false);
  assert.equal(JSON.stringify(calls).includes("PRIVATE_ERROR_CANARY"), false);
});
// 1.0.19 stuck users (RECOVERY-STUCK-FABLE T2 rank 3): a lock still held by a leftover copy opened the
// generic "couldn't finish starting" page. It now opens with the "another copy may be open" sentence.
for (const code of ["LEASE_BUSY", "LEASE_CHILD_BUSY"]) test(`actual startup catch opens ${code} as another copy still open`, async () => {
  const body = between("const startupSettleDeps = {", 'app.on("window-all-closed"').replace('void settleDesktopStartup(desktopStartup', 'return settleDesktopStartup(desktopStartup');
  const calls = [];
  const startup = Promise.reject(Object.assign(new Error("PRIVATE_ERROR_CANARY"), { name: "DataDirLeaseError", code }));
  const scope = { desktopStartup: startup, desktopShutdownStarted: false, closedBackupRequested: false, app: { isPackaged: true, quit: () => calls.push("quit") }, slog: value => calls.push(value), dialog: { showErrorBox: () => calls.push("error-box") }, showDesktopRecovery: reason => calls.push(reason) };
  Object.assign(scope, { settleDesktopStartup, terminalDesktopStartup, startupRecoveryReason, shutdownCause: null,
    recordStartupRefusal: () => {}, closeStartupSplash: () => {}, cleanupDesktopForExit: async () => {} });
  await new Function(...Object.keys(scope), body)(...Object.values(scope));
  assert.equal(calls.includes("LEASE_BUSY"), true);
  assert.equal(calls.includes("STARTUP_FAILED"), false);
  assert.equal(calls.includes("quit"), false);
  assert.equal(JSON.stringify(calls).includes("PRIVATE_ERROR_CANARY"), false);
  // The page says it with the recovery window's own owner sentence, in every language pack.
  const recovery = between("function showDesktopRecovery(", "function canSetAsideForeignLease()");
  assert.match(recovery, /reasonCode === "LEASE_BUSY"\n\s*\? words\["lease-busy"\]/);
  assert.equal(updateRecoveryWords("en")["lease-busy"], "Another copy of Murage may still be open. Quit every other Murage window, then choose Retry startup.");
  for (const locale of ["de", "es", "fr", "pt-br", "ja", "zh", "hi"]) {
    assert.equal(typeof updateRecoveryWords(locale)["lease-busy"], "string");
    assert.notEqual(updateRecoveryWords(locale)["lease-busy"], updateRecoveryWords("en")["lease-busy"]);
  }
});
test("failed acquisition retains location for diagnostics without granting ownership", () => {
  const body = between("function acquireDesktopDataOwner()", "function ownedDesktopDataDir()");
  const scope = { assertDesktopStartupActive() {}, app: { isPackaged: true, getPath: () => "/fixture/home" }, process: { env: { MURAGE_DATA_DIR: "/chosen/data" } }, path,
    dataDirLeasePaths: () => ({ canonicalDataDir: "/canonical/data" }), resolveInstallationSelection: (_user, data) => ({ dataDirectory: data, selected: false }), acquireDataDirLease: () => { throw Object.assign(new Error("foreign"), { code: "LEASE_FOREIGN_HOST" }); } };
  const result = new Function(...Object.keys(scope), "let desktopDataDir=null,desktopDataOwner=null,desktopRequestedDataDir=null,desktopSelectionActive=false;" + body + ";try{acquireDesktopDataOwner();}catch{}return {desktopDataDir,desktopDataOwner};")(...Object.values(scope));
  assert.deepEqual(result, { desktopDataDir: "/canonical/data", desktopDataOwner: null });
});
test("actual snapshot supervisor owns only the capture clone and restores its validated archive", async () => {
  // MAIN RULING c27f55e312: main passes spawnInherited to capture, preserving
  // the Windows child-process boundary; provide that dependency in this fixture.
  const events = [], app = new EventEmitter(), window = new EventEmitter(); app.getPath = () => "/desktop";
  const captureDirectory = path.join("/desktop", "recovery-capture-fixture");
  const plan = { id: "fixture", dataDirectory: "/desktop/new/data" };
  const scope = { canCaptureSeparateInstallation: () => true, app, recoveryWindow: window, AbortController, fs: { existsSync: () => false }, path,
    desktopRequestedDataDir: "/foreign/original", desktopDataDir: "/foreign/original", planSeparateInstallation: () => plan,
    dataDirLeasePaths: () => ({ leasePath: "/foreign/.murage-data-owner-source.lease" }), process: { resourcesPath: "/resources", env: { PATH: "/runtime", SECRET: "excluded" } }, spawnInherited() {},
    captureRecoveryCopy: async options => { assert.equal(options.source, "/foreign/original"); assert.equal(options.env.SECRET, undefined); assert.equal(await options.confirm({ destination: options.destination }), true); events.push("capture"); return { directory: options.destination }; },
    acquireDataDirLease: value => { assert.equal(value, captureDirectory); events.push("lease-clone"); return { release: () => events.push("release-clone") }; },
    runDesktopRecovery: async (operation, parameters, authority) => { assert.equal(operation, "backup"); assert.equal(authority.dataDirectory, captureDirectory); assert.equal(parameters.output, `${captureDirectory}.zip`); events.push("archive"); return { sha256: "a".repeat(64) }; },
    runSeparateDesktopRecovery: async (parameters, chosen, signal) => { assert.equal(chosen, plan); assert.equal(parameters.sha256, "a".repeat(64)); assert.equal(signal.aborted, false); events.push("restore-select"); return { status: "restored-review-required" }; } };
  const body = between("async function runSnapshotDesktopRecovery(", "async function runSeparateDesktopRecovery(");
  const run = new Function(...Object.keys(scope), "let retainedSeparateDirectory=null;" + body + ";return runSnapshotDesktopRecovery;")(...Object.values(scope));
  await run(async preview => { assert.equal(preview.installation, plan.dataDirectory); events.push("confirm"); return true; });
  assert.deepEqual(events, ["confirm", "capture", "lease-clone", "archive", "release-clone", "restore-select"]);
});

import vm from "node:vm";
import {createReturnAuthority} from "./backup-offline-return.mjs";
import {updateRecoveryCopy, updateRecoveryWords} from "./update-recovery-copy.mjs";
test("BF-3 T15 T25 actual failure and reopen functions retain the latest descriptor after writer shutdown",()=>{
  const events=[],authority=createReturnAuthority();let progress={destroy:()=>events.push("destroy")},descriptor;
  const scope={presentedCleanupFailures:new WeakSet(),returnAuthority:authority,desktopShutdownStarted:true,desktopCleanupStage:"owned harness",updateRequester:false,updateRecoveryDescriptor:null,recoveryWindow:null,
    takeBackupProgress:()=>{const p=progress;progress=null;return p;},
    showDesktopRecovery:(code,detail)=>{descriptor={reasonCode:code,...detail};scope.updateRecoveryDescriptor=descriptor;events.push("page");}};
  vm.createContext(scope);
  const failure=between("function cleanupFailed(","const returnToWorkspaceAfterBackup=");
  const pause=between("function pauseForReview(","function startUpdateGate(");
  const reopen=between("function reopenUpdateRecoveryIfNeeded(","let backupToolSettleUntil");
  vm.runInContext(failure+pause+reopen,scope);
  vm.runInContext('cleanupFailed(new Error("writer rejected"))',scope);
  assert.deepEqual(events,["destroy","page"]);assert.equal(progress,null);assert.equal(descriptor.cleanupFailure,true);assert.match(descriptor.detail,/writer rejected/);
  const saved={...descriptor};events.length=0;
  scope.recoveryWindow={isDestroyed:()=>false,focus:()=>events.push("focus")};vm.runInContext("reopenUpdateRecoveryIfNeeded()",scope);assert.deepEqual(events,["focus"]);scope.recoveryWindow=null;events.length=0;
  vm.runInContext("reopenUpdateRecoveryIfNeeded()",scope);assert.deepEqual(descriptor,saved);assert.deepEqual(events,["page"]);
  authority.userQuitRequested=true;events.length=0;vm.runInContext("reopenUpdateRecoveryIfNeeded()",scope);assert.deepEqual(events,[]);
  vm.runInContext('cleanupFailed(new Error("retry rejected"))',scope);assert.deepEqual(events,["page"]);assert.equal(descriptor.returnRevoked,true);
  const second=between('app.on("second-instance"','// Packaged: the harness');assert.ok(second.includes("reopenUpdateRecoveryIfNeeded()"));
  const recovery=between("function showDesktopRecovery(","function canRestoreSeparateInstallation(");assert.ok(recovery.includes("reopenUpdateRecoveryIfNeeded()"));
});
test("T1 T3 actual watchdog recovery ignores writer shutdown and respects explicit Quit",async()=>{
 const {createBackupReturn}=await import("./backup-offline-return.mjs");
 const callback=/recover:(async\(\)=>\{if\(returnAuthority.userQuitRequested\)[\s\S]*?return returnToWorkspaceAfterBackup\(\);\})/.exec(source);assert.ok(callback);
 for(const quit of [false,true]){
  const authority=createReturnAuthority();authority.userQuitRequested=quit;let relaunches=0,failures=0;
  const returnToWorkspaceAfterBackup=createBackupReturn({app:{quit(){},exit(){}},authority,cleanup:async()=>{},relaunch:()=>{relaunches++;},takeProgress:()=>null,setTimer:()=>{}});
  const recover=vm.runInNewContext('('+callback[1]+')',{returnAuthority:authority,desktopShutdownStarted:true,cuaCleanedUp:true,cleanupFailed:()=>{failures++;},returnToWorkspaceAfterBackup,refusal:code=>Error(code)});
  await recover();assert.equal(relaunches,quit?0:1);assert.equal(failures,0);
 }
});

import {runStartGate} from "./update-start-gate.mjs";
for(const kind of ["cancel","landed","installing","review","candidate","invalid","invalid-candidate","non-mac"])test(`T10 actual pending startup branch ${kind} keeps writers behind settlement`,async()=>{
 const calls=[],authority=createReturnAuthority(),candidate={version:["candidate","invalid-candidate"].includes(kind)?"1.0.0":"2.0.0"};
 const branch=between("  const upgrade=backupScheduleHost?.pendingUpgrade();",'  if(!process.argv.includes(BACKUP_MODE_ARGUMENT))');
 const start=between("function startUpdateGate(){","function reopenUpdateRecoveryIfNeeded(");
 const scope={returnAuthority:authority,runStartGate,backupScheduleHost:{pendingUpgrade:()=>({phase:"install-requested",candidate,...(["invalid","invalid-candidate"].includes(kind)?{hopsInvalid:true}:{})}),completeUpgrade:async()=>calls.push("complete"),abandonRequestedInstall:(version,p)=>calls.push(["abandon",version,p.candidate.version])},
  app:{getVersion:()=>"1.0.0",getLocale:()=>"en"},process:{platform:kind==="non-mac"?"win32":"darwin"},backupToolCheck:Promise.resolve(),ensureDesktopUpdater:checks=>{assert.equal(checks,false);return {};},
  desktopRecoveryMode:false,startupDecisionPending:false,startupSplash:{set:()=>calls.push("splash-wait")},updateRecoveryWords:()=>({"installer-wait":"wait"}),desktopStartup:Promise.resolve(),
  settleUpdate:()=>{calls.push("probe");return {kind};},returnToWorkspaceAfterBackup:()=>{calls.push("return");return Promise.resolve();},prepareUpdateReturn:()=>({kind:"normal"}),pauseForReview:code=>calls.push(code),showDesktopRecovery:(code,detail)=>calls.push(["ordinary-recovery",code,JSON.stringify(detail)]),dialog:{showErrorBox:()=>calls.push("ordinary-copy")}};
 vm.createContext(scope);vm.runInContext(start,scope);await vm.runInContext('(async()=>{'+branch+'})()',scope);await Promise.resolve();
 authority.cancelGate?.();
 if(kind==="candidate")assert.deepEqual(calls,["complete"]);
 else if(["invalid","invalid-candidate"].includes(kind))assert.deepEqual(calls,["BACKUP_UPGRADE_REVIEW_REQUIRED"]);
 // A fresh old build settles the request without invoking the installer or entering recovery.
 else if(kind==="non-mac")assert.deepEqual(calls,[["abandon","1.0.0","2.0.0"]]);
 else {assert.equal(calls[0],"splash-wait");assert.equal(calls[1],"probe");if(kind==="review")assert.equal(calls[2],"BACKUP_UPGRADE_REVIEW_REQUIRED");if(["cancel","landed"].includes(kind))assert.equal(calls[2],"return");}
});

test("F2 hop reservation errors become terminal coded refusals",async()=>{
 const {createReturnAuthority,createBackupReturn}=await import("./backup-offline-return.mjs");
 const {refusal,runStartGate}=await import("./update-start-gate.mjs");
 for(const explicit of [false,true])for(const message of ["BACKUP_BUSY","CHANGED","disk full","exhausted"]){
  const pages=[],authority=createReturnAuthority();let cleanups=0;
  const scope={returnAuthority:authority,updateRequester:false,refusal,randomUUID:()=>"action",backupScheduleHost:{pendingUpgrade:()=>({phase:"install-requested"}),spendLandedHop:()=>{throw Error(message);}},settleUpdate:()=>({kind:"landed"}),runStartGate,pauseForReview:code=>pages.push(code)};
  scope.returnToWorkspaceAfterBackup=createBackupReturn({authority,app:{},cleanup:()=>{cleanups++;},relaunch:()=>assert.fail("no relaunch")});
  const body=between("function prepareUpdateReturn(","function pauseForReview(")+between("function startUpdateGate(","function reopenUpdateRecoveryIfNeeded(");
  const f=new Function(...Object.keys(scope),body+";return {prepareUpdateReturn,startUpdateGate};")(...Object.values(scope));
  const code=message==="BACKUP_BUSY"?"BACKUP_BUSY":"BACKUP_UPGRADE_REVIEW_REQUIRED";
  if(explicit)await assert.rejects(scope.returnToWorkspaceAfterBackup({prepare:()=>f.prepareUpdateReturn(true)}),e=>e.code===code);
  else{f.startUpdateGate();await pause();assert.deepEqual(pages,[code]);}
  assert.equal(cleanups,0);
 }
});

test("F5 unreadable coordinator cannot suppress cleanup failure presentation",()=>{
 const body=between('  let captureFailure = null, backupError = null','  const recovery = openInstallationRecoveryWindow(');
 const scope={backupScheduleHost:{internalStatus(){throw Error("unreadable");}},updateRecoveryWords:()=>updateRecoveryCopy,app:{getLocale:()=>"en"},descriptor:{updatePause:true,cleanupFailure:true,detail:"cleanup rejected"},reasonCode:"BACKUP_UPGRADE_CLEANUP_FAILED"};
 const reason=new Function(...Object.keys(scope),body+';return reason;')(...Object.values(scope));
 assert.match(reason,/cleanup rejected/);
});

test("F6 ordinary Retry prepares only inside the shared attempt",async()=>{
 const {createBackupReturn}=await import('./backup-offline-return.mjs');
 const {explicitBackupReturn}=await import('./backup-startup.mjs');
 const authority=createReturnAuthority(),held=deferred();let prepares=0,cancels=0;
 const returnToWorkspaceAfterBackup=createBackupReturn({authority,app:{quit(){},exit(){}},cleanup:()=>held.promise,relaunch(){},setTimer(){}});
 const scope={returnAuthority:authority,descriptor:{updatePause:false},updateRequester:false,backupScheduleHost:{prepareWorkspaceReturn(){prepares++;},pendingUpgrade:()=>({}),returnUpgradeToWorkspace(){cancels++;}},returnToWorkspaceAfterBackup,explicitBackupReturn,refusal:code=>Object.assign(Error(code),{code})};
 const callback=between('    retry: async () => {','    openDiagnostics:');
 const retry=new Function(...Object.keys(scope),'return ({'+callback+'}).retry;')(...Object.values(scope));
 const first=retry(),second=retry();assert.equal(prepares,1);assert.equal(cancels,1);held.resolve();await Promise.all([first,second]);
});

test("F7 ordinary restore retires armed handoff inside shared normal Return",async()=>{
 const {createBackupReturn}=await import('./backup-offline-return.mjs');
 const authority=createReturnAuthority(),held=deferred();let prepares=0;
 const returnToWorkspaceAfterBackup=createBackupReturn({authority,app:{quit(){},exit(){}},cleanup:()=>held.promise,relaunch:destination=>assert.equal(destination.kind,'normal'),setTimer(){}});
 const callback=between('    relaunchAfterRestore:','    context:');
 const restore=new Function('returnToWorkspaceAfterBackup','backupScheduleHost','return ({'+callback+'}).relaunchAfterRestore;')(returnToWorkspaceAfterBackup,{prepareWorkspaceReturn(){prepares++;},pendingUpgrade(){assert.fail('no settlement');}});
 const first=restore(),second=restore();assert.equal(first,second);assert.equal(prepares,1);held.resolve();await first;
});

test('F3 failed normal prelaunch cleanup leaves explicit Return available',async()=>{
 // Mutant: remove releasePendingInstall() from ensureDesktopUpdater's normal cleanup callback.
 const callbacks=[...source.matchAll(/cleanup:(\(\)=>\{(?:updateRequester=true;)?serverStopReason.note\("update"\);return cleanupDesktopForExit\("internal"\).catch\(error=>\{(?:returnAuthority.releasePendingInstall\(\);)?cleanupFailed\(error\);throw cleanupRefusal\(desktopCleanupStage,error\);\}\);\})/g)];
 assert.equal(callbacks.length,1,'expected exactly one normal-update cleanup callback');
 const callback=callbacks[0];
 const scope={updateRequester:true,returnAuthority:{releasePendingInstall(){scope.updateRequester=false;}},serverStopReason:{note(){}},cleanupDesktopForExit:()=>Promise.reject(Error('cleanup rejected')),cleanupFailed(){assert.equal(scope.updateRequester,false);},cleanupRefusal:(stage,cause)=>Object.assign(Error('BACKUP_UPGRADE_CLEANUP_FAILED',{cause}),{code:'BACKUP_UPGRADE_CLEANUP_FAILED',stage}),desktopCleanupStage:'owned harness'};vm.createContext(scope);
 const cleanup=vm.runInContext('('+callback[1]+')',scope);await assert.rejects(cleanup(),e=>e.code==='BACKUP_UPGRADE_CLEANUP_FAILED');assert.equal(scope.updateRequester,false);
});

test('F3 failed resumed prelaunch cleanup leaves explicit Return available',async()=>{
 // Mutant: remove releasePendingInstall() from resumeBackedUpInstall's cleanup callback.
 const callbacks=[...source.matchAll(/cleanup:(\(\)=>\{noteShutdownCause\("automatic"\);(?:updateRequester=true;)?serverStopReason.note\("update"\);return cleanupDesktopForExit\("internal"\).catch\(error=>\{(?:returnAuthority.releasePendingInstall\(\);)?cleanupFailed\(error\);throw cleanupRefusal\(desktopCleanupStage,error\);\}\);\})/g)];
 assert.equal(callbacks.length,1,'expected exactly one resumed-update cleanup callback');
 const callback=callbacks[0];
 const scope={noteShutdownCause:cause=>assert.equal(cause,"automatic"),updateRequester:true,returnAuthority:{releasePendingInstall(){scope.updateRequester=false;}},serverStopReason:{note(){}},cleanupDesktopForExit:()=>Promise.reject(Error('cleanup rejected')),cleanupFailed(){assert.equal(scope.updateRequester,false);},cleanupRefusal:(stage,cause)=>Object.assign(Error('BACKUP_UPGRADE_CLEANUP_FAILED',{cause}),{code:'BACKUP_UPGRADE_CLEANUP_FAILED',stage}),desktopCleanupStage:'owned harness'};vm.createContext(scope);
 const cleanup=vm.runInContext('('+callback[1]+')',scope);await assert.rejects(cleanup(),e=>e.code==='BACKUP_UPGRADE_CLEANUP_FAILED');assert.equal(scope.updateRequester,false);
});

test('F3 normal admission failure never claims launched requester authority',async()=>{
 const {prepareBackedUpInstall}=await import('./preupgrade-continuation.mjs');let options;
 const scope={process:{platform:'linux',env:{}},Notification:class {},notificationAuthorization:{},powerMonitor:{},returnAuthority:createReturnAuthority(),backupScheduleHost:null,prepareBackedUpInstall,startUpdater:value=>{options=value;return {};},prepareUpdaterRestart:async()=>{throw Error('activity unavailable');}};
 const run=new Function(...Object.keys(scope),'let desktopUpdater,updateRequester=false;'+between('function ensureDesktopUpdater(','async function readBackupActivity(')+';ensureDesktopUpdater(false);return ()=>updateRequester;')(...Object.values(scope));
 await assert.rejects(options.beforeInstall({}),/activity unavailable/);assert.equal(run(),false);
});

// SE08 (SWEEP-deadend-1210): every startup failure no other sentence names read "Murage couldn't finish starting. Your data is kept as it is.
// Choose Retry startup, or restore a backup." with no code and no log, and a restore cannot fix a server that does not start. Main's real
// showDesktopRecovery runs here; the page's text is what it hands the recovery window (context.reason).
import * as recoveryController from "./installation-recovery-controller.mjs";
function startupPageReason(reasonCode, descriptor, extra = {}) { return startupPageContext(reasonCode, descriptor, extra).reason; }
function startupPageContext(reasonCode, descriptor, extra = {}) { return startupPageFrom((show) => show(reasonCode, descriptor), extra); }
// `drive` gets main's showDesktopRecovery and the shared scope, so main's own producers can run before it in the same module state
function startupPageFrom(drive, extra = {}) {
  const STOP = Symbol("page");
  let page;
  const known = {
    updateRecoveryDescriptor: null, startupDecisionPending: true, desktopRecoveryMode: false, serverReady: false, memoryUpgradeBlocked: null, recoveryWindow: null,
    desktopDataDir: null, backupScheduleHost: null, updateRecoveryWords, app: { getLocale: () => "en", getVersion: () => "1.0.26" }, path, LOG_DIR: "/fixture/logs",
    startupFailedSentence: recoveryController.startupFailedSentence, serverStartFailureCode: null, returnAuthority: {}, updateRequester: false,
    readPersistedSkin: () => "dark", nativeTheme: {}, desktopDataOwner: null, desktopShutdownStarted: false,
    openInstallationRecoveryWindow: ({ context }) => { page = context; throw STOP; }, ...extra,
  };
  const scope = vm.createContext(new Proxy(known, { has: () => true, get: (target, name) => (name in target ? target[name] : name === Symbol.unscopables ? undefined : globalThis[name]) }));
  const run = vm.runInContext(`(${between("function showDesktopRecovery(", "\nfunction ").trim()})`, scope);
  const stopped = (error) => { if (error !== STOP) throw error; return page; };
  let driven;
  try { driven = drive(run, scope); } catch (error) { return stopped(error); }
  return driven?.then ? driven.then(() => page, stopped) : page;
}
test("SE08 an unnamed startup failure shows its code and the log path, and no restore advice", () => {
  const exited = startupPageReason("STARTUP_FAILED", {}, { serverStartFailureCode: "SERVER_EXIT_1" });
  assert.doesNotMatch(exited, /restore/i);
  assert.equal(exited, `Murage couldn't finish starting (code SERVER_EXIT_1). Your data is kept as it is. Choose Retry startup. If it stops the same way, the details are in ${path.join("/fixture/logs", "server.log")}.`);
  // a startup error with its own code (a data-folder lease that could not be written) is quoted by that code
  const lease = startupPageReason(startupRecoveryReason("LEASE_IO", "EROFS"), { startupCode: "LEASE_IO" });
  assert.match(lease, /\(code LEASE_IO\)/);
  assert.doesNotMatch(lease, /restore/i);
  // no child exit and no code: the generic code, still with the log path
  assert.match(startupPageReason("STARTUP_FAILED", {}), /\(code STARTUP_FAILED\)[\s\S]*server\.log/);
  // a code from outside the closed shape is never printed
  assert.match(startupPageReason("STARTUP_FAILED", { startupCode: "/home/someone/private path" }), /\(code STARTUP_FAILED\)/);
});
// ASTRA db88cf7b1a High (SE08): the sentence was fixed but the page around it still led with "Restore or recover Murage" and its restore
// sections. The context main hands the recovery window is rendered by the page's own index.html, messages.js and renderer.js.
import { JSDOM } from "jsdom";
async function renderRecoveryPage(context, answer = {}) {
  const read = name => readFileSync(new URL(`./recovery/${name}`, import.meta.url), "utf8");
  const dom = new JSDOM(read("index.html"), { runScripts: "outside-only" });
  const state = { available: true, encryptedAvailable: true, separateAvailable: true, captureAvailable: true, context, ...answer };
  dom.window.murageRecovery = { action: async () => state };
  dom.window.eval(read("messages.js"));
  dom.window.eval(read("renderer.js"));
  await pause();
  const { document } = dom.window;
  const visible = [...document.querySelectorAll("button[data-action]")].filter(button => !button.closest("[hidden]")).map(button => button.dataset.action);
  const error = document.getElementById("error");
  const page = { status: document.getElementById("status").textContent, error: error.hidden ? null : error.textContent, heading: document.getElementById("page-heading").textContent, reason: document.getElementById("reason").textContent, visible };
  dom.window.close();
  return page;
}
const RESTORE_ACTIONS = ["choose-encrypted-backup", "choose-separate-backup", "capture-separate", "choose-backup", "review-installation", "rollback"];
// One row per startup cause main names on this page (ASTRA 5eaab22734: port conflict, slow start and full disk took the restore page too).
// Every startup failure leads with Retry startup; an unnamed cause may be the data, so its restore stays below (self-review: no restore
// path is taken from a damaged-data start); a named cause that is not the data offers no restore.
const STARTUP_ROWS = [
  { code: "STARTUP_FAILED", extra: { serverStartFailureCode: "SERVER_EXIT_1" }, restore: true },
  { code: "PORT_CONFLICT", restore: false },
  { code: "STARTUP_SLOW", restore: false },
  { code: "DISK_FULL", restore: false },
];
for (const row of STARTUP_ROWS) test(`SE08 page ${row.code}: the startup failure leads with Retry startup, restore ${row.restore ? "below" : "not offered"}`, async () => {
  const page = await renderRecoveryPage(startupPageContext(row.code, {}, row.extra));
  assert.equal(page.heading, "Murage couldn't start");
  assert.equal(page.visible[0], "retry");
  assert.equal(page.visible.filter(action => action === "retry").length, 1);
  assert.deepEqual(RESTORE_ACTIONS.filter(action => page.visible.includes(action)), row.restore ? RESTORE_ACTIONS : []);
});
test("SE08 page: a named data cause keeps the restore page", async () => {
  const foreign = await renderRecoveryPage(startupPageContext("LEASE_FOREIGN_HOST", {}));
  assert.equal(foreign.heading, "Restore or recover Murage");
  assert.ok(foreign.visible.includes("choose-encrypted-backup"));
});
// Self-review High 2: the printed code comes from main's own producers, not from a value the test injects. A server child that exits 1 on
// every port (main's startServerPackaged), then main's packaged-start failure call. The startup-settle hook is its own test below, so
// each producer goes RED on base by itself (ASTRA precheck r6: LEASE_IO had no independent base RED).
test("SE08 producers: a child exit code reaches the page through main's own code", async () => {
  const exited = await startupPageFrom(async (show, scope) => {
    scope.showDesktopRecovery = show;
    const start = vm.runInContext(`(${between("async function startServerPackaged(", "\nfunction ").trim()})`, scope);
    assert.equal(await start(), false);
    // main's packaged-start failure call, as written (its block is cut before `return;`, so it is closed here)
    vm.runInContext(`(() => { ${between("  if (app.isPackaged && !serverReady) {", "    return;\n")} } })`, scope)();
  }, { app: { getLocale: () => "en", getVersion: () => "1.0.26", isPackaged: true }, serverStartLowDisk: false, serverStartSlow: false, serverStartConflictOnly: false,
    startServerOn: async () => ({ proc: null, reason: "exited", exitCode: 1 }), assertDesktopStartupActive: () => {}, setTimeout: (done) => done() });
  assert.match(exited.reason, /\(code SERVER_EXIT_1\)/);
  assert.equal(exited.startupFailure, "unnamed");
});
test("SE08 producers: a startup error code handed to startup-settle's hook reaches the page through main's own code", () => {
  const lease = startupPageFrom((show, scope) => {
    scope.showDesktopRecovery = show;
    const hook = between("  showRecovery: error =>", "\n").trim().replace(/^showRecovery: /, "").replace(/,$/, "");
    vm.runInContext(`(${hook})`, scope)({ code: "LEASE_IO", ioCause: { errno: "EROFS" } });
  }, { startupRecoveryReason });
  assert.match(lease.reason, /\(code LEASE_IO\)/);
});

for (const when of ["confirmation", "fork", "normal restore"]) test(`in-place restore keeps the chosen folder through ${when}`, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "restore-selection-"));
  const data = path.join(root, "data"), archive = path.join(root, "copy.zip"), away = data + "-away";
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, "bots.json"), "[]");
  const owner = acquireDataDirLease(data);
  t.after(() => { owner.release(); safeWipeSync(root); });
  const replace = () => {
    fs.renameSync(data, away);
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, "other"), "untouched");
  };
  const worker = fileURLToPath(new URL("../scripts/installation-recovery-worker.ts", import.meta.url));
  const { run } = fixture({ overrides: {
    desktopDataDir: data, desktopDataOwner: owner, fs, process: { resourcesPath: root, env: process.env },
    runInstallationRecoveryWorker, trackOwnedServerChild: createServerChildLifecycle, withHideInherit: options => options,
    utilityProcess: { fork: (_entry, args, options) => {
      if (when === "fork" && args[0] === "restore") replace();
      return spawn(process.execPath, [worker, ...args], { ...options, windowsHide: true });
    } },
  } });
  await run("backup", { output: archive });
  const controller = recoveryController.createInstallationRecoveryController({
    isTrustedSender: () => true, isAvailable: () => true, run,
    chooseBackup: () => ({ path: archive, name: "copy.zip" }),
    confirm: () => { if (when === "confirmation") replace(); return true; },
  });
  const { selection } = await controller.handle(null, { action: "choose-backup" });
  assert.ok(selection?.sha256);
  assert.equal(selection.originalIdentity, undefined);
  const answer = await controller.handle(null, { action: "restore", selectionId: selection.id });
  if (when === "normal restore") {
    assert.equal(answer.result?.status, "restored-review-required");
    assert.equal(readFileSync(path.join(answer.result.previousDataDir, "bots.json"), "utf8"), "[]");
    return;
  }
  assert.equal((await renderRecoveryPage({}, answer)).error, "Murage can't find your data folder. Reconnect the drive and try again.");
  assert.equal(readFileSync(path.join(data, "other"), "utf8"), "untouched");
  assert.equal(readFileSync(path.join(away, "bots.json"), "utf8"), "[]");
  assert.equal(fs.readdirSync(root).some(name => name.includes(".restore")), false);
});

test("Backup mode explains a dangling data folder at startup", t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "zip-start-"));
  t.after(() => safeWipeSync(root));
  fs.symlinkSync(path.join(root, "away"), path.join(root, ".murage"), "junction");
  const page = startupPageFrom((show, scope) => {
    scope.showDesktopRecovery = show;
    const hook = between("  showRecovery: error =>", "\n").trim().replace(/^showRecovery: /, "").replace(/,$/, "");
    vm.runInContext(`(() => {
      ${between("function acquireDesktopDataOwner()", "function ownedDesktopDataDir()")}
      try { acquireDesktopDataOwner(); } catch (error) { (${hook})(error); }
    })()`, scope);
  }, { startupRecoveryReason, dataDirLeasePaths, assertDesktopStartupActive() {},
    process: { env: {}, argv: [BACKUP_MODE_ARGUMENT] }, app: { isPackaged: true, getPath: () => root, getLocale: () => "en" } });
  assert.equal(page.reason, updateRecoveryWords("en").RESTORE_DATA_FOLDER_MISSING);
});

for (const state of ["first setup", "cancel", "cancel and reopen", "prior backup", "prior launch", "dangling before picker", "gone on reopen", "gone during acquisition", "gone before picker", "interrupted", "appeared during confirmation"]) test(`older ZIP in Backup mode: ${state}`, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "zip-recovery-"));
  const data = path.join(root, ".murage"), userData = path.join(root, "profile"), original = path.join(root, "source");
  const archive = path.join(root, "older.zip"), dialogs = [];
  let owner, handle;
  t.after(() => { owner?.release(); safeWipeSync(root); });
  fs.mkdirSync(userData);
  fs.mkdirSync(original);
  fs.writeFileSync(path.join(original, "bots.json"), "[]");
  const { writeInstallationArchive } = await import("../server/installation-archive.ts");
  const { sha256 } = await writeInstallationArchive(original, archive);
  if (state === "prior launch") fs.writeFileSync(path.join(userData, "last-started-version"), "1.0.27\n");
  const installation = dataDirLeasePaths(data).canonicalDataDir;
  const control = closedControlDirectory(installation);
  if (state === "prior backup") new BackupCoordinator({ stateDirectory: control }).configure(0, {});
  if (state.startsWith("gone ") || state === "interrupted") fs.mkdirSync(data);
  if (state === "interrupted") {
    const { restoreInstallation } = await import("../server/installation-restore.ts");
    await assert.rejects(restoreInstallation(data, archive, sha256, { checkpoint(phase) {
      if (phase === "original-renamed") throw Error("interrupted");
    } }), { code: "RESTORE_INTERRUPTED_REQUIRES_ROLLBACK" });
  }
  const worker = fileURLToPath(new URL("../scripts/installation-recovery-worker.ts", import.meta.url));
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { mainFrame: {}, setWindowOpenHandler() {} });
    isDestroyed() { return false; }
    async loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
  }
  function launch(cancel) {
    const { run } = fixture({ owned: false, startup: `
      let desktopRequestedDataDir, desktopSelectionActive;
      ${between("function acquireDesktopDataOwner()", "function ownedDesktopDataDir()")}
      acquireDesktopDataOwner();
    `, overrides: {
      app: { isPackaged: true, getPath: key => key === "home" ? root : userData },
      process: { resourcesPath: root, env: { PATH: process.env.PATH, HOME: root }, argv: [BACKUP_MODE_ARGUMENT] },
      assertDesktopStartupActive() {}, fs, BACKUP_MODE_ARGUMENT, closedControlDirectory, resolveInstallationSelection,
      acquireDataDirLease: dir => {
        if (state === "gone during acquisition") fs.renameSync(data, data + "-away");
        return owner = acquireDataDirLease(dir);
      },
      runInstallationRecoveryWorker, trackOwnedServerChild: createServerChildLifecycle, withHideInherit: options => options,
      utilityProcess: { fork: (_entry, args, options) => spawn(process.execPath, [worker, ...args], { ...options, windowsHide: true }) },
    } });
    const coordinator = new BackupCoordinator({ stateDirectory: control });
    forgetAttemptOfOlderVersion(coordinator, { userData, appVersion: "1.0.29" });
    const host = createBackupScheduleHost({ coordinator, installation: () => installation });
    const dispatch = backupStartupDispatch({ host, backupMode: true, publish: () => host.publishCommitted() });
    assert.equal(dispatch.route, "recovery");
    assert.equal(dispatch.blocked, false);
    const { window } = openInstallationRecoveryWindow({
      BrowserWindow: Window, ipcMain: { removeHandler() {}, handle: (_, fn) => { handle = fn; } }, baseDir: path.resolve("electron"),
      context: { dataDirectory: data, backupMode: true, updateMessages: updateRecoveryWords("en") }, isAvailable: () => !!owner, run,
      dialog: { showOpenDialog: () => ({ filePaths: [archive] }), showMessageBox: (_, dialog) => {
        dialogs.push(dialog);
        if (state === "appeared during confirmation") fs.mkdirSync(data);
        return { response: cancel ? 0 : 1 };
      } },
    });
    const action = input => handle({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, input);
    return { action, quit() { window.emit("closed"); owner.release(); owner = null; } };
  }
  if (state === "cancel and reopen" || state === "gone on reopen") {
    const first = launch(true);
    if (state === "cancel and reopen") {
      const picked = await first.action({ action: "choose-backup" });
      assert.equal(picked.selection?.sha256, sha256);
      const cancelled = await first.action({ action: "restore", selectionId: picked.selection.id });
      assert.equal(cancelled.result, null);
      assert.equal(dialogs.length, 1);
      assert.equal(dialogs.pop().defaultId, 0);
      assert.equal(fs.existsSync(data), false);
    }
    first.quit();
    assert.deepEqual(fs.readdirSync(control), []);
    if (state === "gone on reopen") fs.renameSync(data, data + "-away");
  }
  const { action } = launch(state === "cancel");
  if (state === "gone before picker") fs.renameSync(data, data + "-away");
  if (state === "dangling before picker") fs.symlinkSync(data + "-away", data, "junction");
  const preview = await action({ action: "choose-backup" });
  if (["prior backup", "prior launch", "dangling before picker", "gone on reopen", "gone during acquisition", "gone before picker", "interrupted"].includes(state)) {
    const page = await renderRecoveryPage(preview.context, preview);
    assert.match(page.error ?? "", state === "interrupted" ? /Choose Undo a restore/ : /Reconnect the drive.*new computer/);
    assert.equal(preview.selection, null);
    assert.equal(fs.existsSync(data), false);
    assert.equal(dialogs.length, 0);
    return;
  }
  assert.equal(preview.selection?.sha256, sha256);
  assert.equal(fs.existsSync(data), false);
  const answer = await action({ action: "restore", selectionId: preview.selection.id });
  assert.equal(dialogs.length, 1);
  assert.deepEqual(dialogs[0].buttons, ["Cancel", "Set up this computer from the backup"]);
  assert.equal(dialogs[0].defaultId, 0);
  assert.match(dialogs[0].detail, /forgot/);
  if (state === "cancel") {
    assert.equal(fs.existsSync(data), false);
    assert.equal(answer.result, null);
  } else if (state === "appeared during confirmation") {
    assert.ok(answer.error);
    assert.deepEqual(fs.readdirSync(data), []);
  } else {
    assert.equal(answer.result?.status, "restored-review-required");
    assert.equal(answer.result.previousDataDir, null);
    assert.equal(answer.result.activationAvailable, false);
    assert.equal(readFileSync(path.join(data, "bots.json"), "utf8"), "[]\n");
    assert.equal((await renderRecoveryPage(answer.context, answer)).status, "Restored. Review the restored copy before opening it.");
  }
});
