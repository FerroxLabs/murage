import {createReturnAuthority,revokeReturn,joinExplicitQuit} from "./backup-offline-return.mjs";
import { quitAnnouncement } from "./quit-notice.mjs"; import { helpStepBacks } from "./previous-release.mjs";
import { showStillClosing } from "./quit-still-closing.mjs";
import {backupStartupDispatch} from "./backup-startup.mjs";
// Node runner: included by package.json test:electron, not Vitest discovery.
import assert from "node:assert/strict";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { settleDesktopStartup, terminalDesktopStartup, startupFailureCode } from "./startup-settle.mjs";
import * as startupSettle from "./startup-settle.mjs";
import { BACKUP_MODE_ARGUMENT } from "./backup-mode.mjs";
import { launchIdOf } from "./server-follow.mjs";
import { awaitOwnedWork, SERVER_CHILD_STOP_TIMEOUT_MS } from "./server-child-lifecycle.mjs";
import { dataDirLeasePaths } from "./data-dir-lease.mjs";
import { MANAGED_COMPOSIO_UPDATE_OPTIONS } from "./managed-composio.mjs";
import { deriveManagedComposioCredentials } from "./testing/composio-fixture.mjs";
import { createComposioLifecycle } from "./composio-lifecycle.mjs";
import { createSecureCredentialState } from "./secure-credential-state.mjs";
import * as secureCredentials from "./secure-credentials.mjs";
const { trackedCredentialUpdate, readSecureCredentials, reportCredentialStoreFailure } = secureCredentials;
import { createServerConnections, openServerPrompt } from "./server-connection.mjs";
import * as launchSecret from "./launch-secret.mjs";
const { launchSecretVia, sendLaunchSecretParent } = launchSecret;
import { closedControlDirectory } from "./backup-closed-controller.mjs";
import { desktopFluxEnvironment, workspaceCredentialEnv } from "./workspace-credentials.mjs";
import { secretWriteRefusal } from "./secret-storage-policy.mjs";
import * as upgradeStatus from "./memory-upgrade-status.mjs";
const { memoryUpgradeBlockedSentence } = upgradeStatus;
const { cuaCleanupStage, cuaStopStageMs } = createRequire(import.meta.url)("./cua-windows-runtime.cjs");
const MEMORY_INDEX_STOPPED = "MEMORY_INDEX_STOPPED";
const upgradeTimeoutCode = upgradeStatus.upgradeTimeoutCode ?? (() => "MEMORY_MIGRATION_TIMEOUT");

const rawSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
// Test-only negative controls execute the actual main function with exactly
// one barrier removed. They never edit the shared worktree or launch Electron.
const controls = {
  "no-bootstrap-lease": ['  if (app.isPackaged) acquireDesktopDataOwner();\n', ''],
  "no-child-root": ['    MURAGE_DATA_DIR: desktopDataDir,', ''],
  "no-fallback-wait": ['  await lifecycle.stop();\n  assertDesktopStartupActive();', '  void lifecycle.stop();\n  assertDesktopStartupActive();'],
  "no-shutdown-child-wait": ['    await awaitOwnedWork(Promise.all([...ownedServerChildren].map((child) => child.stop())), "The owned harness has not exited", SERVER_CHILD_STOP_TIMEOUT_MS);', ''],
  "no-credential-wait": ['    await awaitOwnedWork(Promise.allSettled([...credentialWrites]), "Credential writes have not settled");', ''],
  "no-cua-wait": ['    await awaitOwnedWork(stopCua(), "Computer-use cleanup has not completed", CUA_STOP_TIMEOUT_MS);', ''],
  "no-legacy-migration": ['    migrateLegacyDataDirectory({', '    (() => false)({'],
};
const control = process.env.MURAGE_OWNER_TEST_CONTROL;
if (control) assert.ok(controls[control] && rawSource.includes(controls[control][0]), "negative control matches production");
const source = control ? rawSource.replace(...controls[control]) : rawSource;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const bootstrapDependencies = `process.env ??= {}; const path={join:(...parts)=>parts.join("/")}; const ownedDesktopDataDir=()=>"/fixture/canonical"; const migrateLegacyDataDirectory=()=>{}; const assertRestoreReviewed=()=>{}; const configureRestoredDesktopConnections=()=>{};`;
// The actual whenReady block wires the remote-server connection registry and
// its application menu before installation ownership (server-connection.mjs,
// f954417a) and consults the paused-restore selection flag when deciding the
// legacy migration (89e874eb). The registry is the real module; only Electron
// UI objects are stubbed, and every menu call is recorded so tests can assert
// the wiring order against the actual code.
const bootstrapBody = () => between('app.whenReady().then(async () => {', '  // Boot migrations above').split('async () => {')[1];
function bootstrapWiring({ menu = [], selectionActive = false } = {}) {
  const Menu = {
    buildFromTemplate: template => ({ items: template.map(item => ({ ...item })) }),
    getApplicationMenu: () => null,
    setApplicationMenu: value => menu.push(value.items.map(item => item.label)),
  };
  // The whenReady block also consults the closed-backup launch flag and the
  // backup schedule host before any migration. An ordinary launch has no
  // closed-backup request, no armed handoff, no pending upgrade and no
  // backup-mode argument, so those branches are inert here; tests that care
  // about their ordering override the host initializer.
  const inert = () => { throw new Error("backup branch must stay inert in an ordinary launch"); };
  return {
    stoppedStep:0, backupStartupDispatch, createServerConnections, helpStepBacks, openServerPrompt, dialog: { showErrorBox() {} }, BrowserWindow: null, session: null, Menu, mainWindow: null, desktopSelectionActive: selectionActive,
    createStartupSplash: () => ({ close() {} }), desktopMark: () => {}, readStartupPicture: () => null, splashMode: () => "tip", startupIpc: { requestWhatsNew() {} }, noteVersionStarted: () => {},  nativeTheme: { shouldUseDarkColors: false }, closedBackupRequested: false, initializeBackupScheduleHost: async () => {}, backupScheduleHost: null,
    // The Sentinel host (sentinel-host.mjs) starts right after ownership; tests that care about its order override it.
    initializeNotifySurfaces:()=>{},initializeAttentionActions:()=>{},initializeSentinelHost: async () => {}, sentinelHost: null,
    reconcileCompanionOrphans: async () => {}, safeStorageSeal: () => ({}), safeStorage: {}, slog: () => {},
    // The jobs a previous install paused (update-launch-pause.mjs) are put back at ready; that touches no data.
    desktopUpdateLaunchPause: () => ({ resume() {} }), desktopRecoveryMode: false, desktopShutdownStarted: false,
    // The live gate is a top-level const in main.mjs, declared before app.whenReady; the startup block only schedules its probe.
    cloudLive: { start() {}, probeOnFocus() {} },
    // A cold-start Cloud link handoff (cloud-link-handoff.mjs) runs first at ready; an ordinary launch has none.
    takeLaunchCloudLink: async () => false,
    // The Linux murage:// handler (linux-url-handler.mjs) is registered at ready; it touches no data.
    ensureLinuxUrlHandler: async () => ({ registered: false, reason: "already" }),
    BACKUP_MODE_ARGUMENT, stoppedStep: 0, desktopStartup: Promise.resolve(), ensureDesktopUpdater: inert, resumeBackedUpInstall: inert, showDesktopRecovery: inert, finishClosedBackup: inert, cleanupDesktopForExit: inert,
  };
}
function runBootstrap(scope, prelude = "", wiring = {}) {
  const full = { stoppedStep: 0, ...bootstrapWiring(wiring), ...scope };
  full.process = { argv: [], ...full.process }; full.app = { getVersion: () => "1.0.26", ...full.app }; // the menu block asks for the earlier releases
  return new AsyncFunction(...Object.keys(full), `${shutdownCauseWiring()}${prelude}${bootstrapBody()}`)(...Object.values(full));
}
const between = (start, end) => {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `actual main wiring exists: ${start}`);
  return source.slice(first, last);
};
// D-STARTUP-SILENT-r3 A4: "Owner is assigned at explicit owner actions"
// Execute the production declarations/callback, rather than inventing a cause
// or making the new owner callback inert in extracted bootstrap code.
const shutdownCauseWiring = () => between("let shutdownCause = null;", "// Windows created to be shown");
// A5: "kill the helper and confirm it exited ... before continuing locally."
const relaunchHelpersWiring = () => between("const ownedRelaunchHelpers = new Set();", "const launchCloudLink =");
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

test("the Cloud live gate is declared at top level before any startup path can reference it", () => {
  const declared = source.indexOf("const cloudLive = createCloudLiveGate(");
  assert.ok(declared >= 0);
  for (const use of ["cloudLive.start()", "cloudLive.probeOnFocus()"]) assert.ok(source.indexOf(use) > declared, use);
  assert.ok(declared < source.indexOf("const desktopStartup = app.whenReady()"));
});

test("packaged bootstrap claims canonical ownership before credential reads or migrations", async () => {
  const events = [], menu = [];
  await runBootstrap({
    app:{isPackaged:true,setAsDefaultProtocolClient(){},getPath:()=>"/fixture/home"}, process:{platform:"linux"}, APP_ICON:null,
    loadSecureCredentials:async()=>{events.push("read");return{};}, secureComposioConfig:async()=>events.push("composio"), secureWorkspaceConfig:async()=>events.push("workspace"),
    acquireDesktopDataOwner:()=>{events.push("lease");assert.deepEqual(menu,[["Server"]],"server menu is installed before ownership");}, assertDesktopStartupActive:()=>{},
    initializeBackupScheduleHost:async()=>events.push("backup-host"), initializeNotifySurfaces:()=>{},initializeAttentionActions:()=>{},initializeSentinelHost:async()=>events.push("sentinel-host"),
  }, `${bootstrapDependencies} let secureCredentials;`, { menu });
  assert.deepEqual(events, ["lease", "sentinel-host", "backup-host", "read", "composio", "workspace"]);
  assert.deepEqual(menu, [["Server"]]);
});

test("development bootstrap never claims packaged data ownership or migrates config", async () => {
  const events = [];
  await runBootstrap({
    app:{isPackaged:false}, process:{platform:"linux"}, APP_ICON:null, loadSecureCredentials:async()=>({}),
    secureComposioConfig:async()=>events.push("migration"), secureWorkspaceConfig:async()=>events.push("migration"),
    acquireDesktopDataOwner:()=>events.push("lease"), assertDesktopStartupActive:()=>{},
  }, `${bootstrapDependencies} let secureCredentials;`);
  assert.deepEqual(events, []);
});

test("packaged lease refusal prevents every credential read and migration", async () => {
  let accesses=0;
  await assert.rejects(runBootstrap({
    app:{isPackaged:true,setAsDefaultProtocolClient(){}}, process:{platform:"linux"}, APP_ICON:null,
    loadSecureCredentials:async()=>{accesses++;return{};}, secureComposioConfig:async()=>{accesses++;}, secureWorkspaceConfig:async()=>{accesses++;},
    acquireDesktopDataOwner:()=>{throw new Error("installation busy");}, assertDesktopStartupActive:()=>{},
  }, `${bootstrapDependencies} let secureCredentials;`),/installation busy/);
  assert.equal(accesses,0);
});

test("bootstrap cannot resume migrations after shutdown during credential read",async()=>{
  const gate=deferred();let stopping=false,migrations=0;
  const boot=runBootstrap({
    app:{isPackaged:true,setAsDefaultProtocolClient(){},getPath:()=>"/fixture/home"}, process:{platform:"linux"}, APP_ICON:null,
    loadSecureCredentials:()=>gate.promise, secureComposioConfig:async()=>{migrations++;}, secureWorkspaceConfig:async()=>{migrations++;},
    acquireDesktopDataOwner:()=>{}, assertDesktopStartupActive:()=>{if(stopping)throw new Error("cancelled");},
  }, `${bootstrapDependencies} let secureCredentials;`);
  stopping=true;gate.resolve({});await assert.rejects(boot,/cancelled/);
  assert.equal(migrations,0);
});

// A paused-restore selection (89e874eb) keeps the default home out of legacy
// migration even when no explicit override is set.
for(const selectionActive of [false,true]) for(const override of [undefined,"/explicit/installation"]) test(`actual packaged bootstrap migrates legacy only for original default (${override??"default"}, selection ${selectionActive?"active":"inactive"})`,async()=>{
  const events=[];
  await runBootstrap({
    app:{isPackaged:true,setAsDefaultProtocolClient(){},getPath:()=>"/fixture/home"},process:{platform:"linux",env:override===undefined?{}:{MURAGE_DATA_DIR:override}},path,APP_ICON:null,
    assertDesktopStartupActive:()=>{},acquireDesktopDataOwner:()=>events.push("lease"),ownedDesktopDataDir:()=>"/canonical/owned",
    migrateLegacyDataDirectory:options=>{events.push(options);},assertRestoreReviewed:()=>{},configureRestoredDesktopConnections:()=>{},
    loadSecureCredentials:async()=>{events.push("read");return{};},secureComposioConfig:async()=>events.push("composio"),secureWorkspaceConfig:async()=>events.push("workspace"),
  },"let secureCredentials;",{selectionActive});
  assert.deepEqual(events,["lease",{dataDir:"/canonical/owned",legacyDataDir:path.join("/fixture/home", ".opengrokbot"),enabled:override===undefined&&!selectionActive},"read","composio","workspace"]);
});

test("actual packaged migration failure never reaches credential/config reads",async()=>{
  let accessed=false;
  await assert.rejects(runBootstrap({
    app:{isPackaged:true,setAsDefaultProtocolClient(){},getPath:()=>"/fixture/home"},process:{platform:"linux",env:{}},path,APP_ICON:null,
    assertDesktopStartupActive:()=>{},acquireDesktopDataOwner:()=>{},ownedDesktopDataDir:()=>"/canonical/owned",
    migrateLegacyDataDirectory:()=>{throw new Error("migration refused");},assertRestoreReviewed:()=>{},configureRestoredDesktopConnections:()=>{},
    loadSecureCredentials:async()=>{accessed=true;return{};},secureComposioConfig:async()=>{accessed=true;},secureWorkspaceConfig:async()=>{accessed=true;},
  },"let secureCredentials;"),/migration refused/);
  assert.equal(accessed,false);
});

test("packaged restore review blocks credential reads before and after legacy migration",async()=>{
  for(const blockAfterMigration of [false,true]) {
    let migrated=false,reads=0;
    await assert.rejects(runBootstrap({
      app:{isPackaged:true,setAsDefaultProtocolClient(){},getPath:()=>"/fixture/home"},process:{platform:"linux",env:{}},path,APP_ICON:null,
      assertDesktopStartupActive:()=>{},acquireDesktopDataOwner:()=>{},ownedDesktopDataDir:()=>"/canonical/owned",
      assertRestoreReviewed:()=>{if(!blockAfterMigration||migrated)throw new Error("review required");},
      migrateLegacyDataDirectory:()=>{migrated=true;},configureRestoredDesktopConnections:()=>{},
      loadSecureCredentials:async()=>{reads++;return{};},secureComposioConfig:async()=>{reads++;},secureWorkspaceConfig:async()=>{reads++;},
    },"let secureCredentials;"),/review required/);
    assert.equal(reads,0);
    assert.equal(migrated,blockAfterMigration);
  }
});

test("both actual boot migrations read only the owner's canonical root",async()=>{
  const composio=between("async function secureComposioConfig() {","// The remaining workspace credentials");
  const workspace=between("async function secureWorkspaceConfig() {","function composioBrokerUrl()");
  const reads=[];
  const run=new AsyncFunction("path","fs",`
    const ownedDesktopDataDir=()=>"/fixture/canonical",slog=()=>{};
    const secureCredentials={},migrateWorkspaceCredentials=()=>({credentials:{},credentialsChanged:false,configChanged:false});
    ${composio}${workspace};await secureComposioConfig();await secureWorkspaceConfig();
  `.replace("const secureCredentials={}","let secureCredentials={}"));
  await run(path,{readFileSync:file=>{reads.push(file);return "{}";}});
  assert.deepEqual(reads,[path.join("/fixture/canonical", "config.json"),path.join("/fixture/canonical", "config.json")]);
});

test("actual bootstrap selects fresh connection storage after ownership and before credential reads", async () => {
  const configure = between("function configureRestoredDesktopConnections() {", "/** Set once per launch:");
  const events = [];
  let owned = false;
  const scope = {
    app:{isPackaged:true,setAsDefaultProtocolClient(){},getPath:()=>"/fixture/home"}, process:{platform:"linux",env:{}}, path, APP_ICON:null,
    acquireDesktopDataOwner:()=>{owned=true;events.push("lease");}, assertDesktopStartupActive:()=>{},
    ownedDesktopDataDir:()=>{assert.equal(owned,true);return"/fixture/owned";},
    restoredConnectionProfile:root=>{events.push(root);return{credentialsFile:"/fresh/credentials.bin",companionSettings:"/fresh/settings",companionState:"/fresh/devices"};},
    configureCompanionStorage:storage=>events.push(storage), assertRestoreReviewed:()=>{}, migrateLegacyDataDirectory:()=>{},
    secureComposioConfig:async()=>{},secureWorkspaceConfig:async()=>{},events,
  };
  const prelude = `let CREDENTIALS_FILE="/old/credentials.bin",restoredConnections=null,secureCredentials;
    ${configure}
    const loadSecureCredentials=async()=>{events.push(CREDENTIALS_FILE);return{};};`;
  await runBootstrap(scope, prelude);
  assert.deepEqual(events, ["lease","/fixture/owned",{settingsDirectory:"/fresh/settings",stateDirectory:"/fresh/devices"},"/fresh/credentials.bin"]);
});

function serverLauncher({ proc, poll, track, environment = {}, portAvailable = async () => true, overrides = {} }) {
  const text = between("async function startServerOn(port) {", "async function startServerPackaged()");
  const owner = { utilityServerLeaseEnvironment:()=>({MURAGE_INTERNAL_DATA_DIR_LEASE:"private-fixture-capability"}) };
  const scope = {
    launchIdOf,
    // c27f55e312: the extracted launcher also inherits the Windows child preload.
    withHideInherit,
    path, process:{execPath:process.execPath,env:environment,resourcesPath:"/fixture/resources"},restoredConnections:null,restoredHarnessEnvironment:env=>env,
    app:{isPackaged:true,getVersion:()=>"1.0.0",getPath:()=>"/fixture/user-data",getAppPath:()=>"/fixture/resources/app.asar"}, companionToken:"private-companion",
    modelProviderCommitToken:"private-model-provider-commit",
    mcpCommitToken:"private-mcp-commit",
    // the child's mailbox storage line (main.mjs MURAGE_MAILBOX_STORAGE) asks the real policy; the store here can save keys
    secretWriteRefusal,safeStorage:{isAsyncEncryptionAvailable:async()=>true,getSelectedStorageBackend:()=>"gnome_libsecret"},
    secureCredentials:{},credentialStoreUnavailable:false,desktopSurfaceSecret:"",browserHost:null,
    phoneSecretsEnv:()=>'{"key":"fixture-phone-key","origin":"https://api.vapi.ai"}',
    launchSecretVia,moveWorkspaceSecrets:launchSecret.moveWorkspaceSecrets,WORKSPACE_SECRETS:launchSecret.WORKSPACE_SECRETS,sendLaunchSecretParent,managedComposioChildEnvironment:(_url,_keys,env)=>env, composioBrokerUrl:()=>null, fluxComposioBrokerUrlValue:()=>"", composioLegacyUntilValue:()=>"",
    watchMemoryUpgrade:()=>({stop(){}}),watchBootProgress:()=>({stop(){},fresh:()=>false}),showMemoryUpgradeProgress:()=>{},closeMemoryUpgradeWindow:()=>{},clearMemoryUpgradeStatus:()=>{},memoryUpgradeBlockedSentence:()=>"",readMemoryUpgradeStatus:()=>null,harnessResourceEnvironment:()=>({}),packagedGepaManifestEnvironment:()=>({MURAGE_GEPA_MANIFEST_SHA256:""}),workspaceCredentialEnv:()=>({}),desktopFluxEnvironment,secretSaveRefusedReason:async()=>"",slog:()=>{},
    utilityProcess:{fork:(_entry,_args,options)=>{proc.environment=options.env;return proc;}},
    receiveDesktopSurfaceSecret:()=>false,receiveBrowserControlHold:()=>false,receiveBrowserLifecycleCleanup:()=>false,syncBrowserConnection:()=>{},
    pollServerIdentity:poll,SERVER_BOOT_TIMEOUT_MS:25,SERVER_BOOT_SLOW_LIMIT_MS:25,portAvailable,compileCacheEnvironment:()=>({}),desktopMark:()=>{},
    desktopDataOwner:owner,desktopDataDir:"/canonical/installation",closedControlDirectory,assertDesktopStartupActive:()=>{},desktopShutdownStarted:false,
    trackOwnedServerChild:(child)=>({exit:new Promise(()=>{}),...track(child)}),
    // The app locale handed to the server for channel replies (U25); none in this fixture.
    systemLanguage:()=>undefined,
    memoryUpgradeBlocked:null,serverStartSlow:false,serverStartLowDisk:false,slog:()=>{},
    ...overrides,
  };
  return new Function(...Object.keys(scope), `${text};return Object.assign(startServerOn,{closing(){desktopShutdownStarted=true;}});`)(...Object.values(scope));
}

// BOOT-INDEX: a one-time index whose beat really stopped gets its own code, so the page says the step starts over and offers no backup first; a migration keeps its
// timeout, whose "carries on from the last step" is true of it. A note left by an earlier launch goes before the fork. A note never written ends as any slow start.
test("a timeout names the one-time index, a migration or nothing, and a note left behind goes before the fork", async () => {
  const run = async (note) => {
    const proc = new EventEmitter();
    proc.pid = 123; proc.kill = () => {}; proc.postMessage = () => {};
    const seen = [];
    let stops = 0, blocked = null;
    const launch = serverLauncher({ proc, poll: async () => { seen.push("poll"); return { outcome: "timeout" }; }, track: () => ({ exited: false, stop: async () => { stops++; } }),
      overrides: { utilityProcess: { fork: (_entry, _args, options) => { seen.push("fork"); proc.environment = options.env; return proc; } }, readMemoryUpgradeStatus: () => note, clearMemoryUpgradeStatus: () => { seen.push("clear"); }, upgradeTimeoutCode: (status) => { blocked = upgradeTimeoutCode(status); return blocked; } } });
    return { result: await launch(8799), stops, seen, blocked };
  };
  const indexNote = { state: "upgrading", phase: "indexing", step: "backfill", upgrade: { ok: true, state: { phase: "indexing" } } };
  const index = await run(indexNote);
  assert.deepEqual(index.result, { proc: null, reason: "memory-blocked" });
  assert.equal(index.blocked, MEMORY_INDEX_STOPPED);
  assert.equal(index.stops, 1);
  assert.deepEqual(index.seen, ["clear", "fork", "poll", "clear"]);
  // the same beat on a migrating launch: its board says migrating
  const migration = await run({ state: "upgrading", phase: "indexing", step: "backfill", upgrade: { ok: true, state: { phase: "migrating" } } });
  assert.deepEqual(migration.result, { proc: null, reason: "memory-blocked" });
  assert.equal(migration.blocked, "MEMORY_MIGRATION_TIMEOUT");
  const none = await run(null);
  assert.deepEqual(none.result, { proc: null, reason: "timeout" });
  assert.deepEqual(none.seen, ["clear", "fork", "poll", "clear"]);
});

// 1.0.20 startup-all: the launcher hands the probe the child's own start-up note (server/boot-progress.ts), watched for THIS child's pid in the
// installation folder, and stops the watcher when the wait ends (ready, timeout or a throw).
test("startServerOn waits on the child's own start-up note: the probe's bootProgressFresh is the watcher of this child's pid, stopped after", async () => {
  const proc = new EventEmitter();
  proc.pid = 321; proc.kill = () => {}; proc.postMessage = () => {};
  const watched = [];
  let fresh = true, stopped = 0, seenFresh = [];
  const launch = serverLauncher({ proc, track: () => ({ exited: false, stop: async () => {} }),
    poll: async (options) => { seenFresh.push(options.bootProgressFresh()); fresh = false; seenFresh.push(options.bootProgressFresh()); return { outcome: "ready" }; },
    overrides: { watchBootProgress: (options) => { watched.push({ dataDir: options.dataDir, pid: options.pid() }); return { fresh: () => fresh, stop: () => { stopped++; } }; } } });
  const result = await launch(8799);
  assert.equal(result.proc, proc);
  assert.deepEqual(watched, [{ dataDir: "/canonical/installation", pid: 321 }]);
  assert.deepEqual(seenFresh, [true, false]);
  assert.equal(stopped, 1);
});

// W3b-real (LOWDISK-DESIGN rev3a DESIGN 5): the real startServerOn hands the child's exit code back, so startServerPackaged can remember a 74 (a start that
// met a full disk). Base returned only the outcome and dropped the code. A child that left no code keeps the old result shape.
test("startServerOn returns the exit code of a child that ended before it answered", async () => {
  const ended = async (code, note = null) => {
    const proc = new EventEmitter();
    proc.pid = 322; proc.kill = () => {}; proc.postMessage = () => {};
    const launch = serverLauncher({ proc, track: () => ({ exited: false, stop: async () => {} }),
      poll: async () => { if (code !== undefined) proc.emit("exit", code); return { outcome: "exited" }; },
      overrides: { cancelComposioChild: () => {}, browserHost: null, exitCodeNote: () => "", desktopSurfaceSecret: "", readMemoryUpgradeStatus: () => note } });
    return launch(8799);
  };
  // blockedLowDisk (Astra pass 3 High): the same child left a blocked upgrade note (a read-only open's refused write) and then ended 74
  assert.deepEqual({ lowDisk: await ended(74), plain: await ended(1), none: await ended(undefined), blockedLowDisk: await ended(74, { state: "blocked", code: "fixture-blocked" }) },
    { lowDisk: { proc: null, reason: "exited", exitCode: 74 }, plain: { proc: null, reason: "exited", exitCode: 1 }, none: { proc: null, reason: "exited" },
      blockedLowDisk: { proc: null, reason: "memory-blocked", exitCode: 74 } });
});

// H110 F1 (q1026-keyreview-r2 H4): the REAL startServerOn fork environment. A same-user command a bot runs reads
// /proc/<server>/environ for the server's whole life, so no name of WORKSPACE_CREDENTIAL_ENV (server/workspace-credential-env.ts) may be in it
// but the non-secret ones below, and no saved value at all; ONE parent-port message carries every one of them.
// BASE RED: every saved secret is fork environment (main.mjs workspaceCredentialEnv, the commit and phone entries).
const credentialEnvNames = (() => {
  // The list moved out of server/config.ts with this fix; the pre-fix tree still holds it there.
  const read = (file) => { try { return readFileSync(new URL(file, import.meta.url), "utf8"); } catch { return ""; } };
  const text = read("../server/workspace-credential-env.ts") || read("../server/config.ts");
  const list = text.slice(text.indexOf("export const WORKSPACE_CREDENTIAL_ENV = ["), text.indexOf("] as const;", text.indexOf("export const WORKSPACE_CREDENTIAL_ENV = [")));
  return [...list.matchAll(/^\s*"([A-Z0-9_]+)",/gm)].map(match => match[1]);
})();
// Not secrets the server could do without at load: the companion token's transport marker, a path, the data-folder lease
// capability (read before any import can wait; its own row), and the OpenAI-compatible endpoint address.
/** Made-up fixture values, built so no literal stands beside a credential name. */
const fx = (id, prefix = "fixture-") => `${prefix}${id}`;
const FORK_ENV_NOT_SECRET = new Set(["MURAGE_COMPANION_TOKEN_VIA", "MURAGE_USER_DATA", "MURAGE_INTERNAL_DATA_DIR_LEASE", "OPENAI_COMPAT_URL"]);
test("H110 the real startServerOn forks with no saved secret in the environment; one parent-port message carries them all", async () => {
  assert.ok(credentialEnvNames.length > 30, "WORKSPACE_CREDENTIAL_ENV read from server/config.ts");
  const saved = {
    modelProviderConnections: `[{"id":"fixture","preset":"openai","key":"${fx("bank-0101")}"}]`, telegramBotToken: fx("telegram-0102"),
    slackAppToken: fx("slack-app-0103"), slackBotToken: fx("slack-bot-0104"), discordBotToken: fx("discord-0105"), xaiApiKey: fx("xai-0106"),
    boxToken: fx("box-0107"), ttsKey: fx("voice-0108"), openaiImageApiKey: fx("image-0109"), opencodeGoApiKey: fx("opencode-0110"),
    tavilySearchApiKey: fx("tavily-0111"), exaSearchApiKey: fx("exa-0112"), firecrawlSearchApiKey: fx("firecrawl-0113"),
    fluxApiKey: fx("fixture0114", "sk-flux-"), fluxConnectionAliases: '["fixture-alias-0115"]',
    emailSecrets: { bots: { "bot-fixture": { token: fx("email-0116"), keyId: "key_bot_fixture" } } },
  };
  const values = ["fixture-bank-0101", "fixture-telegram-0102", "fixture-slack-app-0103", "fixture-slack-bot-0104", "fixture-discord-0105", "fixture-xai-0106",
    "fixture-box-0107", "fixture-voice-0108", "fixture-image-0109", "fixture-opencode-0110", "fixture-tavily-0111", "fixture-exa-0112", "fixture-firecrawl-0113",
    "sk-flux-fixture0114", "fixture-alias-0115", "fixture-email-0116", "fixture-phone-key", "private-model-provider-commit", "private-mcp-commit",
    "fixture-broker-0117", "fixture-flux-broker-0118", "sk-flux-ambient0119", "fixture-compat-0120"];
  const proc = new EventEmitter();
  const sent = [];
  proc.pid = 323; proc.kill = () => {}; proc.postMessage = (message) => sent.push(message);
  const launch = serverLauncher({ proc, track: () => ({ exited: false, stop: async () => {} }),
    poll: async () => { proc.emit("exit", 1); return { outcome: "exited" }; },
    // The launching shell's own Flux key (offered as the ambient choice) and OpenAI-compatible key.
    environment: { PATH: "/usr/bin", FLUX_API_KEY: fx("ambient0119", "sk-flux-"), OPENAI_COMPAT_API_KEY: fx("compat-0120") },
    overrides: { cancelComposioChild: () => {}, browserHost: null, exitCodeNote: () => "", desktopSurfaceSecret: "", secureCredentials: saved, workspaceCredentialEnv,
      managedComposioChildEnvironment: (_url, _keys, env) => ({ ...env, MURAGE_COMPOSIO_BROKER_TOKEN: fx("broker-0117"), MURAGE_FLUX_COMPOSIO_BROKER_TOKEN: fx("flux-broker-0118") }) } });
  await launch(8799);
  const env = proc.environment;
  assert.deepEqual(credentialEnvNames.filter(name => name in env && !FORK_ENV_NOT_SECRET.has(name)), []);
  assert.deepEqual(values.filter(value => Object.values(env).some(entry => String(entry).includes(value))), []);
  const carried = sent.filter(message => message?.type === "murage:launch-secret" && message.name === "MURAGE_WORKSPACE_SECRETS");
  assert.equal(carried.length, 1);
  assert.equal(env.MURAGE_WORKSPACE_SECRETS_VIA, "parent");
  assert.deepEqual(values.filter(value => !carried[0].value.includes(value)), []);
});

// W6 (LOWDISK-DESIGN rev3a DESIGN 7, T0): the packaged app takes its data-owner lease before any server exists, so a full disk there has no child to end
// 74. Runs the actual acquireDesktopDataOwner with the real lease writer on a real full /strict (it-remote tmpfs; skipped elsewhere): a normal start
// left the reserve beside the data dir, the disk is then filled to ENOSPC. The lease must be taken (the reserve given back, one retry).
// BASE RED: the lease write meets ENOSPC and the app cannot own its data.
const strictMounted = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === "/strict"); } catch { return false; } })();
test("W6 the desktop's own lease at 0 bytes free gives the reserve back and is taken", { skip: !strictMounted && "no /strict tmpfs" }, async () => {
  const fs = await import("node:fs");
  const { acquireDataDirLease } = await import("./data-dir-lease.mjs");
  const { resolveInstallationSelection } = await import("./installation-selection.mjs");
  const root = "/strict/w6", home = path.join(root, "home"), data = path.join(home, ".murage"), userData = path.join(root, "user-data");
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(userData, { recursive: true });
  const { reservePath, RESERVE_BYTES } = await import("../server/read-only-start.ts");
  fs.writeFileSync(reservePath(data), Buffer.alloc(RESERVE_BYTES, 0x20));
  const ballast = path.join(root, "ballast"), fd = fs.openSync(ballast, "a");
  for (const size of [1024 * 1024, 4096, 1]) { const chunk = Buffer.alloc(size, 1); for (;;) { try { fs.writeSync(fd, chunk); } catch (e) { if (e.code === "ENOSPC") break; throw e; } } }
  fs.closeSync(fd);
  const run = new Function("app", "process", "fs", "path", "assertDesktopStartupActive", "dataDirLeasePaths", "resolveInstallationSelection", "acquireDataDirLease",
    `let desktopDataOwner = null, desktopDataDir, desktopRequestedDataDir, desktopSelectionActive;
    ${between("function acquireDesktopDataOwner() {", "/** Dev/test only")}
    let error; try { acquireDesktopDataOwner(); } catch (e) { error = e; }
    return { owner: desktopDataOwner, error };`);
  const { owner, error } = run({ isPackaged: true, getPath: name => name === "home" ? home : userData }, { env: { MURAGE_DATA_DIR: data } }, fs, path, () => {},
    dataDirLeasePaths, resolveInstallationSelection, acquireDataDirLease);
  const leaseWritten = fs.existsSync(dataDirLeasePaths(data).leasePath);
  try { owner?.release(); } catch { /* the row's verdict is already taken */ }
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual({ owned: owner !== null, leaseWritten, error: error && `${error.name}/${error.code}/${error.ioCause?.errno}` },
    { owned: true, leaseWritten: true, error: undefined });
});

// W6b (DESIGN 7 "else the step-5 screen"): with no reserve to give back, the lease still meets ENOSPC; the actual startup failure path (the real
// settleDesktopStartup with main.mjs's own showRecovery) opens the disk-full page, not STARTUP_FAILED. BASE RED: STARTUP_FAILED.
test("W6b a desktop lease that still cannot be written opens the disk-full page", { skip: !strictMounted && "no /strict tmpfs" }, async () => {
  const fs = await import("node:fs");
  const { acquireDataDirLease } = await import("./data-dir-lease.mjs");
  const { resolveInstallationSelection } = await import("./installation-selection.mjs");
  const { startupRecoveryReason } = await import("./installation-recovery-controller.mjs");
  const root = "/strict/w6b", home = path.join(root, "home"), data = path.join(home, ".murage"), userData = path.join(root, "user-data");
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(userData, { recursive: true });
  const ballast = path.join(root, "ballast"), fd = fs.openSync(ballast, "a");
  for (const size of [1024 * 1024, 4096, 1]) { const chunk = Buffer.alloc(size, 1); for (;;) { try { fs.writeSync(fd, chunk); } catch (e) { if (e.code === "ENOSPC") break; throw e; } } }
  fs.closeSync(fd);
  const acquire = new Function("app", "process", "fs", "path", "assertDesktopStartupActive", "dataDirLeasePaths", "resolveInstallationSelection", "acquireDataDirLease",
    `let desktopDataOwner = null, desktopDataDir, desktopRequestedDataDir, desktopSelectionActive;
    ${between("function acquireDesktopDataOwner() {", "/** Dev/test only")}
    return acquireDesktopDataOwner;`)({ isPackaged: true, getPath: name => name === "home" ? home : userData }, { env: { MURAGE_DATA_DIR: data } }, fs, path, () => {},
    dataDirLeasePaths, resolveInstallationSelection, acquireDataDirLease);
  const shown = [];
  const showRecovery = new Function("showDesktopRecovery", "startupRecoveryReason", `return ({ ${between("  showRecovery: error => ", "\n  showError:")} }).showRecovery;`)(
    reason => { shown.push(reason); }, startupRecoveryReason);
  await settleDesktopStartup(Promise.resolve().then(() => acquire()), { record: () => {}, cause: () => null, closedBackup: () => false, packaged: () => true,
    shutdownStarted: () => false, showRecovery, success: () => shown.push("started"), closeSplash: () => {}, automatic: () => {}, showError: () => shown.push("error-box"),
    cleanup: async () => {}, exit: () => {} });
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(shown, ["DISK_FULL"]);
});

// W-QUIT (_small/lowdisk-sites-DESIGN.md D7 + QUIT ROW; MAIN-RULING n4:16195 (1), R0c-mac n4:16183): an owner's Quit on a full data disk always
// completes. A real lease on a real full /strict (it-remote tmpfs; skipped elsewhere), released by the actual "installation lease release" stage of
// main.mjs cleanupDesktopForExit, joined by the real joinExplicitQuit: the path a window Quit and SIGTERM both take (requestSignalQuit -> app.quit ->
// before-quit -> cleanupDesktopForExit("user-stop")). The owner is its own process, so the record it leaves is seen live and then dead.
// (1) the quit reaches app.quit, no failure; (2) the record is still this owner's (pid and token) and a second owner is refused while it lives;
// (3) reason "internal" (update, backup, restore) still fails and keeps ownership; (4) once the owner is gone the next owner takes the folder.
// BASE RED (v6a 667b31e785): (1) LEASE_IO, onFailure, ownership kept, never quits.
const leaseReleaseStage = () => `let desktopCleanupStage, cuaCleanedUp;\n${between('    desktopCleanupStage = "installation lease release";', "    cuaCleanedUp = true;")}return desktopDataOwner;`;
const STAGE_PARAMS = ["desktopDataOwner", "exitedServerChildren", "slog", "reason", "fs", "dataDirLeasePaths", "desktopDataDir"];
const QUIT_THROUGH = `async (stage, joinExplicitQuit, createReturnAuthority) => {
  const events = [];
  const result = await joinExplicitQuit({ app: { quit: () => events.push("quit"), exit: code => events.push("exit " + code) }, authority: createReturnAuthority(),
    cleanup: async () => { stage(); }, takeProgress: () => null, scheduleExit: callback => callback(), setTimer: () => {},
    onFailure: error => events.push("failure " + error?.code + "/" + error?.ioCause?.errno) }).catch(error => ({ status: "rejected " + error?.code }));
  return { status: result.status, events };
}`;
const quitThrough = new Function(`return ${QUIT_THROUGH}`)();
function fillToZero(fs, root) {
  const fd = fs.openSync(path.join(root, "ballast"), "a");
  for (const size of [1024 * 1024, 4096, 1]) { const chunk = Buffer.alloc(size, 1); for (;;) { try { fs.writeSync(fd, chunk); } catch (e) { if (e.code === "ENOSPC") break; throw e; } } }
  fs.closeSync(fd);
}
const leaseModule = new URL("./data-dir-lease.mjs", import.meta.url).href, quitModule = new URL("./backup-offline-return.mjs", import.meta.url).href;
const acquireOnce = async data => {
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireDataDirLease } from ${JSON.stringify(leaseModule)};
    try { const owner = acquireDataDirLease(${JSON.stringify(data)}); owner.release({ exitedChildren: [] }); console.log("acquired"); } catch (e) { console.log(e.code ?? e.message); }`], { encoding: "utf8" });
  return run.stdout.trim() || run.stderr.trim().slice(-300);
};
test("W-QUIT an owner's Quit on a full data disk completes and leaves the record a crash would", { skip: !strictMounted && "no /strict tmpfs" }, async () => {
  const fs = await import("node:fs");
  const { spawn } = await import("node:child_process");
  const root = "/strict/wquit", data = path.join(root, ".murage");
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true });
  const owner = spawn(process.execPath, ["--input-type=module", "-e", `import fs from "node:fs"; import { createInterface } from "node:readline";
    import { acquireDataDirLease, dataDirLeasePaths } from ${JSON.stringify(leaseModule)}; import { joinExplicitQuit, createReturnAuthority } from ${JSON.stringify(quitModule)};
    const data = process.env.W_QUIT_DATA, owner = acquireDataDirLease(data); console.log("HELD");
    const stage = new Function(...${JSON.stringify(STAGE_PARAMS)}, process.env.W_QUIT_STAGE), quitThrough = (${QUIT_THROUGH});
    for await (const line of createInterface({ input: process.stdin })) {
      if (line === "quit") { const logged = []; const quit = await quitThrough(() => stage(owner, [], l => logged.push(l), "user-stop", fs, dataDirLeasePaths, data), joinExplicitQuit, createReturnAuthority);
        console.log("QUIT " + JSON.stringify({ ...quit, logged })); }
      if (line === "exit") process.exit(0);
    }`], { env: { PATH: process.env.PATH, W_QUIT_DATA: data, W_QUIT_STAGE: leaseReleaseStage() }, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  const next = prefix => new Promise((resolve, reject) => {
    const look = () => { const line = out.split("\n").find(l => l.startsWith(prefix)); if (line) { owner.stdout.off("data", look); resolve(line.slice(prefix.length)); } };
    owner.stdout.on("data", chunk => { out += chunk; look(); }); owner.once("exit", code => reject(new Error(`owner exited ${code}: ${out}`))); look();
  });
  await next("HELD");
  const leasePath = dataDirLeasePaths(data).leasePath, before = JSON.parse(fs.readFileSync(leasePath, "utf8"));
  fillToZero(fs, root);
  owner.stdin.write("quit\n");
  const quit = JSON.parse(await next("QUIT "));
  fs.rmSync(path.join(root, "ballast"), { force: true });
  const after = fs.existsSync(leasePath) ? JSON.parse(fs.readFileSync(leasePath, "utf8")) : null;
  const whileOwnerLives = await acquireOnce(data);
  owner.stdin.write("exit\n");
  await new Promise(resolve => owner.once("exit", resolve));
  const ownerGone = await acquireOnce(data);
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(quit, { status: "quit", events: ["quit"], logged: ["installation lease left for the next start to recover: the data disk is full"] }); // (1)
  assert.deepEqual({ kept: after?.pid === owner.pid && after?.token === before.token, whileOwnerLives }, { kept: true, whileOwnerLives: "LEASE_BUSY" }); // (2)
  assert.equal(ownerGone, "acquired"); // (4)
});
// W-QUIT (3) guard: an internal cleanup (update, backup, restore) on the same full disk still fails and keeps ownership. Green on base.
test("W-QUIT guard: an internal cleanup on a full data disk still keeps ownership", { skip: !strictMounted && "no /strict tmpfs" }, async () => {
  const fs = await import("node:fs");
  const { acquireDataDirLease } = await import("./data-dir-lease.mjs");
  const root = "/strict/wquit-internal", data = path.join(root, ".murage");
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true });
  const owner = acquireDataDirLease(data);
  fillToZero(fs, root);
  const stage = new Function(...STAGE_PARAMS, leaseReleaseStage());
  const quit = await quitThrough(() => stage(owner, [], () => {}, "internal", fs, dataDirLeasePaths, data), joinExplicitQuit, createReturnAuthority);
  fs.rmSync(path.join(root, "ballast"), { force: true });
  try { owner.release({ exitedChildren: [] }); } catch { /* the verdict is taken */ }
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(quit, { status: "rejected LEASE_IO", events: ["failure LEASE_IO/ENOSPC"] });
});
// W-QUIT guard: a release refused for any reason but a full disk (the record is another owner's now: LEASE_NOT_OWNED) still fails the owner's Quit
// stage and keeps ownership. Green on base.
test("W-QUIT guard: a release refused for any other reason still keeps ownership", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { acquireDataDirLease } = await import("./data-dir-lease.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wquit-guard-")), data = path.join(root, ".murage");
  fs.mkdirSync(data, { recursive: true });
  const owner = acquireDataDirLease(data);
  const leasePath = dataDirLeasePaths(data).leasePath;
  fs.writeFileSync(leasePath, JSON.stringify({ ...JSON.parse(fs.readFileSync(leasePath, "utf8")), token: "00000000-0000-4000-8000-000000000000" }) + "\n");
  const stage = new Function(...STAGE_PARAMS, leaseReleaseStage());
  const quit = await quitThrough(() => stage(owner, [], () => {}, "user-stop", fs, dataDirLeasePaths, data), joinExplicitQuit, createReturnAuthority);
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(quit, { status: "rejected LEASE_NOT_OWNED", events: ["failure LEASE_NOT_OWNED/undefined"] });
});

// W-QUIT-BACKUP (ASTRA n4:16271 High, MAIN r7 (1)): a backup restart's internal cleanup never inherits an owner Quit that left the lease on a full
// data disk. Runs main.mjs's own cleanupDesktopForExit, cleanupForBackupRestart and backup-mode restart (the relaunch, main.mjs:941) as one unit,
// with a real lease on a real full /strict; the owner Quit goes through the real joinExplicitQuit with the before-quit cleanup ("user-stop").
// Two rows: JOIN (the backup restart arrives while the Quit's cleanup is still pending and joins it) and AFTER (it arrives once the Quit finished).
// Each: the Quit still completes (D7) and the backup restart is refused with ownership retained: no relaunch is queued. Controls JOIN-FREE and
// AFTER-FREE: the same two orders with space on the disk release the lease, so the backup restart still relaunches.
// BASE RED (bd92e00f4e): both rows queue "relaunch" (the internal cleanup gets the Quit's success after the lease was left).
const backupRestartUnit = () => {
  const restart = between("  restart: async () => {\n    await cleanupForBackupRestart();", "\n  },\n});").replace("  restart: async () => {", "");
  return `${between("let desktopBackupCleanupFailed", "const desktopBackupTool = createBackupToolCapability")}
${between("function cleanupDesktopForExit(", "// Electron restarts a lost GPU")}
return { cleanupDesktopForExit, backupRestart: async () => {${restart}} };`;
};
// main.mjs names the backup-restart unit reads (cleanupDesktopForExit, cleanupForBackupRestart, the backup-mode restart), one owned harness child
// whose stop waits on harnessStop, and a real lease on data. Shared by W-QUIT-BACKUP and W-QUIT-REVERSE.
const backupRestartDeps = ({ fs, acquireDataDirLease, data, events, harnessStop }) => { const done = () => Promise.resolve(); return {
    app: { isPackaged: true }, process: { platform: "linux", argv: ["murage"] }, BACKUP_MODE_ARGUMENT,
    backupScheduleHost: null, serverStopReason: { logOnce() {}, note() {} }, stopDeskPresence() {}, sentinelHost: null, stopAutomaticRemoteBackups() {},
    desktopShutdownStarted: false, desktopRecoveryMode: false, beginCuaShutdown() {}, localEngineLogin: { shutdown: done }, modelSignIn: { dispose() {} }, mcpServers: { dispose() {} },
    notificationAuthorization: { invalidate() {} }, showApprovalNotification: { dispose() {} }, bannerNative: null, attentionMain: null, attentionSurfaces: null,
    desktopBackupTool: { invalidate() {}, settled: done, currentTool: () => "age", status: () => ({ checking: false }) }, desktopResticTool: null,
    remoteBackupAttestation: { abort() {} }, managedComposioShutdown: { abort() {} }, cuaCleanedUp: false, desktopCleanup: null, syncCompanionKeepAwake() {},
    androidDevice: { stop: done }, nativeActions: { appleSpeech: false }, stopRecorder: done, browserSurface: null, desktopCleanupStage: "", ownedRelaunchHelpers: new Set(),
    awaitOwnedWork, ownedServerChildren: new Set([{ stop: () => harnessStop.promise }]), SERVER_CHILD_STOP_TIMEOUT_MS: 60_000, desktopStartup: Promise.resolve(), backupToolCheck: Promise.resolve(),
    backupRemoteOperations: new Set(), credentialWrites: new Set(), companionStarts: new Set(), stopDesktopCompanion: done, browserLifecycleCleanups: new Map(), browserHost: null,
    cuaReady: Promise.resolve(), CUA_STOP_TIMEOUT_MS: 2500, stopCua: done, cuaCleanupStage: done, cuaStopStageMs: () => 2500,
    desktopDataOwner: acquireDataDirLease(data), exitedServerChildren: new Set(), fs, dataDirLeasePaths, desktopDataDir: data,
    slog: line => events.push("log " + line), announceBackupUnavailable: async reason => { events.push("unavailable " + reason); },
    relaunchDesktop: () => events.push("relaunch"), withoutBackupBudgetArgument: args => args, noteShutdownCause() {}, quitAfterBackup: () => events.push("quit after backup"),
  }; };
test("W-QUIT-BACKUP a backup restart never inherits an owner Quit that left the lease on a full data disk", { skip: !strictMounted && "no /strict tmpfs" }, async () => {
  const fs = await import("node:fs");
  const { acquireDataDirLease } = await import("./data-dir-lease.mjs");
  const rows = {};
  for (const row of ["JOIN", "AFTER", "JOIN-FREE", "AFTER-FREE"]) {
    const root = `/strict/wquit-backup-${row.toLowerCase()}`, data = path.join(root, ".murage");
    fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true });
    const events = [], harnessStop = deferred();
    const deps = backupRestartDeps({ fs, acquireDataDirLease, data, events, harnessStop });
    const unit = new Function("deps", `with (deps) { ${backupRestartUnit()} }`)(deps);
    const owner = deps.desktopDataOwner;
    if (!row.endsWith("FREE")) fillToZero(fs, root);
    // The before-quit handler's cleanup (main.mjs joinExplicitQuit ... cleanup:()=>cleanupDesktopForExit("user-stop",{stopNoted:true})).
    const quit = joinExplicitQuit({ app: { quit: () => events.push("quit"), exit: code => events.push("exit " + code) }, authority: createReturnAuthority(),
      cleanup: () => unit.cleanupDesktopForExit("user-stop", { stopNoted: true }), takeProgress: () => null, scheduleExit: callback => callback(), setTimer: () => {},
      onFailure: error => events.push("quit failure " + error?.code) }).then(result => result.status, error => "rejected " + error?.code);
    let backup;
    const backupRestart = () => unit.backupRestart().then(() => "restarted", error => "refused " + error?.code);
    if (row.startsWith("JOIN")) { await nextTurn(); backup = backupRestart(); await nextTurn(); harnessStop.resolve(); }
    else { harnessStop.resolve(); await quit; backup = await backupRestart(); }
    rows[row] = { quit: await quit, backup: await backup, relaunched: events.includes("relaunch") };
    fs.rmSync(path.join(root, "ballast"), { force: true });
    try { owner.release({ exitedChildren: [] }); } catch { /* the verdict is taken */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
  const kept = { quit: "quit", backup: "refused LEASE_IO", relaunched: false }, released = { quit: "quit", backup: "restarted", relaunched: true };
  assert.deepEqual(rows, { JOIN: kept, AFTER: kept, "JOIN-FREE": released, "AFTER-FREE": released });
});

// W-QUIT-REVERSE (FABLE n4:16306 M2): the reverse order of W-QUIT-BACKUP JOIN. A backup restart's internal cleanup starts first on a full data disk and the
// owner's Quit joins it (cleanupDesktopForExit returns the pending cleanup to a user-stop caller). The joined Quit reports that cleanup's LEASE_IO
// (joinExplicitQuit onFailure; the backup restart is refused, no relaunch), and the owner's next Quit (joinExplicitQuit clears quitAttempt on failure)
// runs its own cleanup, which completes on the full disk (D7) and leaves the lease for the next start, as W-QUIT.
// BASE RED (v6a 667b31e785): the second Quit is also refused with LEASE_IO and never quits.
test("W-QUIT-REVERSE an owner Quit that joins a backup restart's cleanup on a full data disk still quits on the next Quit", { skip: !strictMounted && "no /strict tmpfs" }, async () => {
  const fs = await import("node:fs");
  const { acquireDataDirLease } = await import("./data-dir-lease.mjs");
  const root = "/strict/wquit-reverse", data = path.join(root, ".murage");
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(data, { recursive: true });
  const events = [], harnessStop = deferred();
  const deps = backupRestartDeps({ fs, acquireDataDirLease, data, events, harnessStop });
  const unit = new Function("deps", `with (deps) { ${backupRestartUnit()} }`)(deps);
  const owner = deps.desktopDataOwner, leasePath = dataDirLeasePaths(data).leasePath, before = JSON.parse(fs.readFileSync(leasePath, "utf8"));
  fillToZero(fs, root);
  const authority = createReturnAuthority();
  const ownerQuit = () => joinExplicitQuit({ app: { quit: () => events.push("quit"), exit: code => events.push("exit " + code) }, authority,
    cleanup: () => unit.cleanupDesktopForExit("user-stop", { stopNoted: true }), takeProgress: () => null, scheduleExit: callback => callback(), setTimer: () => {},
    onFailure: error => events.push("quit failure " + error?.code) }).then(result => result.status, error => "rejected " + error?.code);
  const backup = unit.backupRestart().then(() => "restarted", error => "refused " + error?.code);
  await nextTurn();
  const firstQuit = ownerQuit();
  await nextTurn(); harnessStop.resolve();
  const first = { backup: await backup, quit: await firstQuit };
  await nextTurn();
  const second = await ownerQuit();
  const after = fs.existsSync(leasePath) ? JSON.parse(fs.readFileSync(leasePath, "utf8")) : null;
  fs.rmSync(path.join(root, "ballast"), { force: true });
  try { owner.release({ exitedChildren: [] }); } catch { /* the verdict is taken */ }
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(first, { backup: "refused LEASE_IO", quit: "rejected LEASE_IO" });
  assert.deepEqual({ second, kept: after?.token === before.token, relaunched: events.includes("relaunch"), quits: events.filter(e => e === "quit").length }, { second: "quit", kept: true, relaunched: false, quits: 1 });
});
test("the one-time step's page says the step starts over, in every language, and promises no finished step", () => {
  for (const language of ["en", "de", "es", "fr", "hi", "ja", "pt", "zh"]) {
    const sentence = memoryUpgradeBlockedSentence({ code: MEMORY_INDEX_STOPPED }, language, { logPath: "/logs/server.log" });
    assert.ok(sentence.includes("/logs/server.log"), language);
    assert.notEqual(sentence, memoryUpgradeBlockedSentence({ code: "MEMORY_MIGRATION_TIMEOUT" }, language, { logPath: "/logs/server.log" }), language);
  }
  const english = memoryUpgradeBlockedSentence({ code: MEMORY_INDEX_STOPPED }, "en");
  assert.match(english, /one-time step/);
  assert.match(english, /starts over/);
  assert.doesNotMatch(english, /last step|backup/i);
  const page = readFileSync(new URL("./recovery/index.html", import.meta.url), "utf8");
  assert.ok(page.indexOf('id="one-time-step"') < page.indexOf('id="encrypted-backup"'), "the way on comes before any backup");
});

test("actual utility launch overrides ambient root/delegation only in the owned child", async () => {
  const proc = new EventEmitter();
  const sent=[];
  proc.pid=123;proc.kill=()=>{};proc.postMessage=(message)=>sent.push(message);
  const ambient={MURAGE_DATA_DIR:"relative-alias",MURAGE_INTERNAL_DATA_DIR_LEASE:"ambient-forged",MURAGE_GEPA_MANIFEST_SHA256:"ambient-forged-gepa-pin"};
  const launch=serverLauncher({proc,environment:ambient,poll:async()=>({outcome:"ready"}),track:()=>({exited:false,stop:async()=>{}})});
  const started = await launch(8799);
  assert.equal(started.bootNonce, proc.environment.MURAGE_BOOT_NONCE);
  assert.equal(started.launch, launchIdOf(started.bootNonce));
  assert.equal(proc.environment.MURAGE_DATA_DIR,"/canonical/installation");
  assert.equal(proc.environment.MURAGE_APP_VERSION,"1.0.0");
  assert.equal(proc.environment.MURAGE_INTERNAL_DATA_DIR_LEASE,"private-fixture-capability");
  assert.equal(proc.environment.MURAGE_GEPA_MANIFEST_SHA256,"");
  // H110: the commit token and the phone key reach the child over the parent port, never its environment.
  assert.equal(proc.environment.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN,undefined);
  assert.equal(proc.environment.MURAGE_PHONE_CALL_SECRETS,undefined);
  const carried=JSON.parse(sent.find(message=>message?.name==="MURAGE_WORKSPACE_SECRETS").value);
  assert.equal(carried.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN,"private-model-provider-commit");
  assert.equal(carried.MURAGE_PHONE_CALL_SECRETS,'{"key":"fixture-phone-key","origin":"https://api.vapi.ai"}');
  assert.deepEqual(ambient,{MURAGE_DATA_DIR:"relative-alias",MURAGE_INTERNAL_DATA_DIR_LEASE:"ambient-forged",MURAGE_GEPA_MANIFEST_SHA256:"ambient-forged-gepa-pin"});
});

// A port another program already holds is skipped without forking: a child
// forked onto it died with EADDRINUSE and the crash log recorded an abnormal
// utility exit on every launch and every return from a backup (0.1.60 pass).
test("a port another program holds is skipped as a foreign owner without forking", async () => {
  const proc = { on(){}, stdout:null, stderr:null };
  const launch = serverLauncher({ proc, poll: async () => ({ outcome: "ready" }), track: () => ({}), portAvailable: async port => port !== 8799 });
  assert.deepEqual(await launch(8799), { proc: null, reason: "foreign-owner" });
  // The fork seam records the child's environment; it was never called.
  assert.equal(proc.environment, undefined);
});
test("failed boot cannot return for port fallback before exact child exit", async () => {
  const proc=new EventEmitter();proc.pid=123;proc.postMessage=()=>{};
  const gate=deferred();let killed=false;
  proc.kill=()=>{killed=true;};
  const launch=serverLauncher({proc,poll:async()=>({outcome:"foreign-owner"}),track:()=>({exited:false,stop:async()=>{proc.kill();await gate.promise;}})});
  let returned=false;
  const result=launch(8799).then(value=>{returned=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));
  const prematurelyReturned=returned;
  gate.resolve();
  await result;
  assert.equal(killed,true);
  assert.equal(prematurelyReturned,false,"fallback must remain behind the child exit barrier");
});

test("actual canonical root resolver rejects empty override without acquiring or writing",()=>{
  const text=between("function acquireDesktopDataOwner() {","function trackOwnedServerChild(");
  let claims=0;
  const run=new Function("process","path","app","dataDirLeasePaths","acquireDataDirLease",`
    let desktopDataDir=null,desktopDataOwner=null;
    const assertDesktopStartupActive=()=>{};
    ${text};acquireDesktopDataOwner();return ownedDesktopDataDir();
  `);
  assert.throws(()=>run({env:{MURAGE_DATA_DIR:""}},path,{isPackaged:true,getPath:()=>"/unused"},dataDirLeasePaths,()=>{claims++;}),
    error=>error.code==="INVALID_DATA_DIR");
  assert.equal(claims,0);
});

function shutdownFixture({owned,exit,host=null,stop=async()=>{},writes=[],backupOperations=[],cleanups=[],startup=Promise.resolve(),cua=async()=>{},cuaReady=Promise.resolve(),release=()=>true,managedComposioShutdown=new AbortController(),androidStop=async()=>{},relaunchStop=null,deadlineMs=25,platform=process.platform}={}) {
  const text=source.slice(source.indexOf("function cleanupDesktopForExit("));
  const messages=[],logs=[];let quit=0,backgroundQuits=0,androidStops=0,recoveryStops=0;let trigger,ownerRequest=false;
  const scope={
    // main's own platform branch: win32 stops computer use through the one D14 stage (cuaCleanupStage), the others await cuaReady, then stopCua.
    process:Object.create(process,{platform:{value:platform}}),cuaCleanupStage,cuaStopStageMs,
    startupDecisionPending:false,updateRecoveryDescriptor:null,updateRequester:false,returnAuthority:createReturnAuthority(),revokeReturn,joinExplicitQuit:options=>joinExplicitQuit({...options,setTimer:()=>{}}),finishUpdateWait:()=>{},takeBackupProgress:()=>null,messages,
    // meetgreet quit notice (main.mjs announceQuit, inside the shutdown-cause slice): the real module, default profile.
    quitAnnouncement,hasCustomUpdaterProfile:()=>false,
    app:{exit,on:(_event,handler)=>{trigger=handler;},quit:()=>{if(ownerRequest)trigger({preventDefault(){}});else quit++;}},
    // The actual before-quit handler first tells the background lifecycle
    // (5b140c4f) that quit began so tray/close handling stops re-hiding the window.
    backgroundLifecycle:{beginQuit:()=>{backgroundQuits++;}},
    syncCompanionKeepAwake:()=>{},nativeActions:{appleSpeech:false},stopSpeech:()=>{},stopRecorder:()=>{},browserSurface:null,
    stopDesktopCompanion:async()=>{},browserHost:null,browserLifecycleCleanups:new Map(cleanups.map((work,index)=>[index,work])),stopCua:cua,beginCuaShutdown:()=>{},cuaReady,
    // SWEEP-1210 SE25: the owner's dialog is plain words (showStillClosing); the blocking stage is named in the log.
    slog:line=>logs.push(line),dialog:{showErrorBox:(_title,body)=>messages.push(body),showMessageBox:options=>{messages.push(options.message);return new Promise(()=>{});}},showStillClosing,osShell:{openPath:async()=>""},LOG_DIR:"/fixture/logs",
    // 25 ms for tests that wait out a deadline; tests that wait on barriers
    // pass a deadline a slow runner cannot reach first (windows-latest, 29 ms).
    awaitOwnedWork:(promise,label,timeout)=>awaitOwnedWork(promise,label,Math.min(timeout??deadlineMs,deadlineMs)),
    // The owned-harness stage passes the full graceful-stop deadline (c6080d5f);
    // the fixture caps every deadline above anyway.
    SERVER_CHILD_STOP_TIMEOUT_MS,
    desktopStartup:startup,
    managedComposioShutdown,
    // Backup work added to cleanupDesktopForExit: polling stops, resource and
    // attestation work is invalidated, and in-flight remote backup operations
    // are drained before the lease is released. None are private barriers of
    // these tests except backupOperations, which is exercised below.
    stopAutomaticRemoteBackups:()=>{},backupScheduleHost:host,closedBackupRequested:false,internalBackupQuit:false,owned,
    // The Sentinel host flushes its desktop producer on exit; it is never a release barrier.
    sentinelHost:{shutdown:async()=>{}},
    notificationAuthorization:{invalidate(){}},showApprovalNotification:{dispose(){}},bannerNative:{dispose(){}},attentionMain:{stopRecovery(){recoveryStops++;}},attentionSurfaces:{dispose(){}},modelSignIn:{dispose(){}},localEngineLogin:{shutdown:async()=>{}},mcpServers:{dispose(){}},
    desktopBackupTool:{invalidate(){},settled:()=>Promise.resolve()},backupToolCheck:Promise.resolve(),desktopResticTool:null,remoteBackupAttestation:{abort(){}},
    // The bundled adb daemon is not an owned child: it forks itself off the
    // first adb command and stays, so quitting has to stop it by name.
    androidDevice:{stop:()=>{androidStops++;return androidStop();}},
    // The phone's desk-presence reporting (mobile merge) is stopped on exit too.
    stopDeskPresence:()=>{},
    serverStopReason:{note(){},logOnce(){}},
  };
  const state=new Function(...Object.keys(scope),"stop","writes","backupOperations","release","relaunchStop","deadlineMs",`
    ${shutdownCauseWiring()}
    ${relaunchHelpersWiring()}
    if (relaunchStop) ownedRelaunchHelpers.add({stop:relaunchStop});
    let quitRequested=false;
    let desktopShutdownStarted=false,cuaCleanedUp=false,desktopCleanup=null,desktopCleanupStage="owned harness";
    const cleanupFailed=error=>messages.push(desktopCleanupStage+": "+error.message);
    let desktopDataOwner={release};const CUA_STOP_TIMEOUT_MS=deadlineMs;
    const exitedServerChildren=[];const ownedServerChildren=owned??new Set([{stop}]),credentialWrites=new Set(writes),backupRemoteOperations=new Set(backupOperations),companionStarts=new Set();
    ${text};return {ownerQuit:requestOwnerQuit,get cause(){return shutdownCause;},cleanupWithoutQuit:cleanupDesktopForExit,get cleanup(){return desktopCleanup;},get owned(){return Boolean(desktopDataOwner);}};
  `)(...Object.values(scope),stop,writes,backupOperations,release,relaunchStop,deadlineMs);
  return {state,messages,logs,recoveryStops:()=>recoveryStops,quit:()=>quit,backgroundQuits:()=>backgroundQuits,androidStops:()=>androidStops,trigger:()=>{ownerRequest=true;try{state.ownerQuit();assert.equal(state.cause,"owner");}finally{ownerRequest=false;}}};
}

test("actual before-quit waits for child exit AND pending credentials before releasing",async()=>{
  const child=deferred(),write=deferred();let released=0;
  const f=shutdownFixture({stop:()=>child.promise,writes:[write.promise],release:()=>{released++;return true;},deadlineMs:5000});
  f.trigger();assert.equal(f.backgroundQuits(),1,"before-quit begins the background lifecycle quit before waiting");
  await new Promise(resolve=>setImmediate(resolve));assert.equal(released,0);
  child.resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(released,0);
  write.resolve();await f.state.cleanup;
  // Quit is re-entered on the next turn so the prevented native quit unwinds first.
  assert.equal(released,1);assert.equal(f.quit(),0);await nextTurn();assert.equal(f.quit(),1);assert.equal(f.state.owned,false);
  // The bundled adb daemon outlives the app unless quit stops it by name.
  assert.equal(f.androidStops(),1);
  // Ask-card recovery (46a65758ed) is stopped by the same cleanup.
  assert.equal(f.recoveryStops(),1);
});

test("actual quit waits for the adb helper to stop and never fails on it",async()=>{
  // It is not a child of this process, so nothing else would wait for it; and
  // a phone that will not answer must never be why Murage cannot close.
  let refuse;const stopping=new Promise((_resolve,reject)=>{refuse=reject;});
  stopping.catch(()=>{});
  let released=0;
  const f=shutdownFixture({androidStop:()=>stopping,release:()=>{released++;return true;},deadlineMs:5000});
  f.trigger();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.androidStops(),1);assert.equal(released,0);
  refuse(new Error("no device"));
  await f.state.cleanup;assert.equal(released,1);assert.deepEqual(f.messages,[]);
});

// R2-T5 changed intended behavior: an aborted registration that derives an
// unchanged document no longer writes at all. The drain barrier is exercised
// with the case that still must write, a definitive 401 invalidation whose
// replacement registration is stalled when quit begins.
test("actual quit cancels stalled optional registration but drains its credential write", async () => {
  const controller = new AbortController();
  const requested = deferred(), persist = deferred();
  let requestAborted = false, released = 0;
  const credentials = createSecureCredentialState({ composioBrokerToken: "a".repeat(64), composioInstallationId: "revoked" }, () => persist.promise);
  const writes = [];
  const scope = {
    app: { isPackaged: true }, composioBrokerUrl: () => "http://127.0.0.1:12345", fluxComposioBrokerUrlValue: () => "", fluxComposioLifecycleEnabled: () => false,
    credentialStoreUnavailable: false, desktopShutdownStarted: false,
    managedComposioShutdown: controller, slog() {}, syncManagedComposioCredentials() {},
    MANAGED_COMPOSIO_UPDATE_OPTIONS,
    updateSecureCredentialDocument: (derive, afterPersist, options) => {
      const write = credentials.update(derive, afterPersist, options);
      writes.push(write);
      return write;
    },

  };
  const authority = createComposioLifecycle({
    getConfiguration: () => ({ legacyBrokerUrl: scope.composioBrokerUrl(), registrationAllowed: true,
      timeoutSignal: ms => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]) }),
    getCredentials: () => credentials.read(),
    saveCredentials: async next => { await scope.updateSecureCredentialDocument(() => next, undefined, MANAGED_COMPOSIO_UPDATE_OPTIONS); return true; },
    trackRequest: work => writes.push(work),
    transport: (url, { signal }) => url.endsWith("/v1/me") ? Promise.resolve(new Response(null, { status: 401 })) : new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { requestAborted = true; reject(signal.reason); }, { once: true }); requested.resolve();
    }),
  });
  scope.connectedAppsAuthority = () => authority;
  new Function(...Object.keys(scope), between('  if (app.isPackaged && composioBrokerUrl() && !credentialStoreUnavailable) {', '  // in-app auto-update'))(...Object.values(scope));
  await requested.promise;
  const f = shutdownFixture({ writes, managedComposioShutdown: controller, release: () => { released++; }, deadlineMs: 5000 });
  f.trigger();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requestAborted, true, "quit must cancel the pending HTTP request");
  assert.equal(released, 0, "cancelling HTTP must not skip persistent write settlement");
  persist.resolve();
  await f.state.cleanup;
  await nextTurn();
  assert.equal(released, 1);
  assert.equal(f.quit(), 1);
  assert.deepEqual(f.messages, []);
  authority.dispose();
});

test("actual before-quit retains ownership until admitted browser cleanup settles", async () => {
  const gate = deferred(); let released = 0;
  const f = shutdownFixture({ cleanups: [gate.promise], release: () => { released++; return true; }, deadlineMs: 5000 });
  f.trigger(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, 0);
  gate.resolve(); await f.state.cleanup;
  assert.equal(released, 1);
});

test("actual private browser cleanup admission closes during recovery and shutdown", async () => {
  const body = between("function receiveBrowserLifecycleCleanup(", "async function startServerOn(");
  for (const [recovery, shutdown, expected] of [[false,false,1],[true,false,0],[false,true,0]]) {
    let actions = 0, acknowledgements = 0;
    const scope = { desktopRecoveryMode: recovery, desktopShutdownStarted: shutdown,
      decodeBrowserLifecycleMessage:()=>({type:"bot-deleted",botId:"fixture",requestId:"request"}),
      browserLifecycleCleanups:new Map(),completedBrowserLifecycleCleanups:new Set(),
      applyBrowserLifecycleCleanup:async()=>{actions++;return true;},rememberBrowserLifecycleCleanup:()=>{},browserLifecycleResult:()=>({}),slog:()=>{} };
    const receive = new Function(...Object.keys(scope), body + ";return receiveBrowserLifecycleCleanup;")(...Object.values(scope));
    receive({postMessage(){acknowledgements++;}}, {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(actions, expected);
    assert.equal(acknowledgements, expected);
  }
});

for (const held of ["child", "credential", "remote backup"]) test(`actual before-quit ${held} barrier independently blocks release`,async()=>{
  const gate=deferred();let released=0;
  const f=shutdownFixture({
    ...(held==="child"?{stop:()=>gate.promise}:held==="credential"?{writes:[gate.promise]}:{backupOperations:[gate.promise]}),
    release:()=>{released++;return true;},deadlineMs:5000,
  });
  f.trigger();await new Promise(resolve=>setImmediate(resolve));
  const premature=released;
  gate.resolve();await f.state.cleanup;
  assert.equal(premature,0,`${held} must independently keep installation ownership`);
  assert.equal(released,1);
});

test("actual before-quit timeout retains lease, names blocker and permits retry",async()=>{
  let blocked=true,released=0;
  const f=shutdownFixture({stop:()=>blocked?new Promise(()=>{}):Promise.resolve(),release:()=>{released++;return true;}});
  f.trigger();await assert.rejects(f.state.cleanup);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(released,0);assert.equal(f.state.owned,true);assert.equal(f.quit(),0);
  assert.match(f.logs.find(line=>line.startsWith("desktop cleanup incomplete"))??"",/owned harness/);assert.doesNotMatch(f.messages[0],/owned harness/);
  blocked=false;f.trigger();await f.state.cleanup;await nextTurn();
  assert.equal(released,1);assert.equal(f.quit(),1);
});

test("actual before-quit CUA deadline is not clean lease release",async()=>{
  let released=0;
  const f=shutdownFixture({cua:()=>new Promise(()=>{}),release:()=>{released++;return true;}});
  f.trigger();await assert.rejects(f.state.cleanup);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(released,0);assert.match(f.logs.find(line=>line.startsWith("desktop cleanup incomplete"))??"",/computer-use/);assert.doesNotMatch(f.messages[0],/computer-use/);
});

// D14: on win32 the runtime's own stop handles a pending start, so quit never waits for cuaReady there; elsewhere it must. Both branches run on
// every host, so a name only the win32 branch uses can never again go missing from this fixture unseen by the other runners.
for(const platform of ["win32","linux","darwin"])test(`actual before-quit on ${platform} waits for the computer-use stop before releasing`,async()=>{
  const ready=deferred(),started=deferred(),stopped=deferred();let stops=0,released=0;
  const f=shutdownFixture({platform,cuaReady:ready.promise,cua:()=>{stops++;started.resolve();return stopped.promise;},release:()=>{released++;return true;},deadlineMs:5000});
  f.trigger();
  // win32: the stop comes while the start is still pending. Elsewhere it must not, until the start has settled.
  if(platform==="win32")await started.promise;
  else{await nextTurn();await nextTurn();assert.equal(stops,0,"a pending start is awaited everywhere but on win32");ready.resolve();await started.promise;}
  await nextTurn();
  assert.equal(stops,1);assert.equal(released,0,"the lease is held until computer use has stopped");
  stopped.resolve();await f.state.cleanup;
  assert.equal(released,1);assert.deepEqual(f.messages,[]);
});

test("actual credential mutation barrier rejects new work but waits for admitted rollback",async()=>{
  const text=between("export async function updateSecureCredentialDocument(","function publicManagedCompanionState()").replace("export ","");
  const gate=deferred();let calls=0;
  const make=new Function("gate","trackedCredentialUpdate",`
    let desktopShutdownStarted=false,secureCredentials={};
    const app={isPackaged:true};
    const credentialWrites=new Set();
    const assertDesktopStartupActive=()=>{if(desktopShutdownStarted)throw new Error("shutdown");};
    const ownedDesktopDataDir=()=>"fixture";
    const secureCredentialState={update:()=>gate.promise,read:()=>({})};
    ${text};return {write:updateSecureCredentialDocument,close:()=>{desktopShutdownStarted=true;},pending:()=>credentialWrites.size};
  `);
  const f=make(gate,trackedCredentialUpdate);const admitted=f.write(()=>{calls++;});assert.equal(f.pending(),1);
  f.close();await assert.rejects(f.write(()=>{calls++;}),/shutdown/);
  assert.equal(f.pending(),1);gate.resolve();await admitted;assert.equal(f.pending(),0);
  assert.equal(calls,0);
});

test("actual companion startup cannot fork after shutdown during HTTPS observation",async()=>{
  const text=between("async function startDesktopCompanion(","/** Re-probe Tailscale");
  const gate=deferred();let stopping=false,forks=0;
  const scope={
    companionStarts:new Set(),assertDesktopStartupActive:()=>{if(stopping)throw new Error("cancelled");},
    refreshRemoteAccessObservation:()=>gate.promise,startCompanion:async()=>{forks++;return {enabled:true};},
    companionLaunchOptions:()=>({}),rememberCompanionEnabled:()=>{},startManagedCompanionConnection:async()=>{},desktopCompanionState:async()=>({}),
  };
  const launch=new Function(...Object.keys(scope),`let companionDesiredThisLaunch=false,companionLaunchGeneration=0;${text};return startDesktopCompanion;`)(...Object.values(scope));
  const pending=launch();stopping=true;gate.resolve();await assert.rejects(pending,/cancelled/);
  assert.equal(forks,0);assert.equal(scope.companionStarts.size,0);
});

test("an automatic companion start gives way to a Stop pressed during HTTPS observation",async()=>{
  const text=between("async function startDesktopCompanion(","/** Re-probe Tailscale");
  const gate=deferred();let forks=0,restores=0;
  const scope={
    companionStarts:new Set(),assertDesktopStartupActive:()=>{},
    refreshRemoteAccessObservation:()=>gate.promise,startCompanion:async()=>{forks++;return {enabled:true};},
    companionLaunchOptions:()=>({}),rememberCompanionEnabled:()=>{},startManagedCompanionConnection:async()=>{},desktopCompanionState:async()=>({enabled:false}),
    companionAccountService:{restore:async()=>{restores++;}},
  };
  const f=new Function(...Object.keys(scope),`let companionDesiredThisLaunch=false,companionLaunchGeneration=0;${text};
    return {start:startDesktopCompanion,stop:()=>{companionDesiredThisLaunch=false;companionLaunchGeneration+=1;}};`)(...Object.values(scope));
  const automatic=f.start({waitForHosted:false,remember:false,automatic:true});f.stop();gate.resolve();
  assert.deepEqual(await automatic,{enabled:false,superseded:true});assert.equal(forks,0);assert.equal(restores,0);
  // A start the person asked for is unchanged, and it makes this computer's tunnel when there is none (H89).
  await f.start({waitForHosted:false});assert.equal(forks,1);
  assert.equal(restores,1);
});

test("actual startup rejection is handled visibly without echoing arbitrary private details",async()=>{
  // B2: "One settle path ... replaces main.mjs:5147 and :5151."
  // A8: "observed at its one call site with a nonthrowing terminal handler".
  const text=between("const startupSettleDeps = {", 'app.on("window-all-closed"');
  const visible=[],logs=[],events=[];let quits=0;
  // SWEEP-1210 SE24: the box is now the coded showMessageBox with an Open log folder button; this person answers Quit.
  const scope={settleDesktopStartup,terminalDesktopStartup,startupFailureCode,startupFailureBox:startupSettle.startupFailureBox,LOG_DIR:"/fixture/logs",
    osShell:{openPath:async dir=>events.push(["open",dir])},
    desktopStartup:Promise.reject(new Error("private supplied credential")),desktopShutdownStarted:false,closedBackupRequested:false,
    finishClosedBackup:()=>{throw new Error("ordinary startup is not a closed backup");},
    recordDesktopCrash:entry=>logs.push(entry),slog:line=>logs.push(line),
    closeStartupSplash:()=>events.push("close"),closeSplashWhenNoMainWindow:()=>{},
    showDesktopRecovery:()=>{throw new Error("unpackaged startup must use the error box");},
    cleanupDesktopForExit:async()=>events.push("cleanup"),
    dialog:{showErrorBox:(...args)=>{events.push("visible");visible.push(args);},showMessageBox:async box=>{events.push("visible");visible.push(box);return {response:1};}},
    app:{isPackaged:false,quit:()=>{quits++;},exit:code=>events.push(["exit",code])}};
  await new Function(...Object.keys(scope),`${shutdownCauseWiring()}${text};return desktopStartup.catch(()=>{});`)(...Object.values(scope));
  await nextTurn();
  assert.equal(quits,0,"failure exits explicitly only after confirmed cleanup");assert.equal(visible.length,1);
  assert.deepEqual(events,["close","visible","cleanup",["exit",1]]);assert.match(visible[0].detail,/Code: STARTUP_FAILED\./);
  assert.ok(logs.some(entry=>entry?.kind==="startup-refused"&&entry.code==="STARTUP_FAILED"));
  assert.ok(logs.some(entry=>entry==="desktop startup refused (STARTUP_FAILED)"));
  assert.doesNotMatch(JSON.stringify([visible,logs]),/private supplied credential/);
});


test("updater cleanup awaits the actual owned barriers without quitting early", async () => {
  const child=deferred(),write=deferred();let released=0;
  const f=shutdownFixture({stop:()=>child.promise,writes:[write.promise],release:()=>{released++;return true;},deadlineMs:5000});
  const cleanup=f.state.cleanupWithoutQuit();
  assert.equal(f.state.cleanupWithoutQuit(),cleanup);
  await new Promise(resolve=>setImmediate(resolve));assert.equal(released,0);assert.equal(f.quit(),0);
  child.resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(released,0);
  write.resolve();await cleanup;
  assert.equal(released,1);assert.equal(f.state.owned,false);assert.equal(f.quit(),0);
});

// A5 adds a helper to the existing ownership barrier; a stopped helper must
// never authorize skipping the original child or credential barriers.
test("actual updater cleanup retains ownership until the handoff helper exits", async () => {
  const helper=deferred();let released=0;
  const f=shutdownFixture({relaunchStop:()=>helper.promise,release:()=>{released++;return true;}});
  const cleanup=f.state.cleanupWithoutQuit();
  await nextTurn();assert.equal(released,0);assert.equal(f.state.owned,true);assert.equal(f.quit(),0);
  helper.resolve();await cleanup;
  assert.equal(released,1);assert.equal(f.state.owned,false);assert.equal(f.quit(),0);
});

import {runStartupBoundary} from '../scripts/macwd/startup-boundary.mjs';
for(const winner of ["old","candidate"])test(`F11 T18 production startup excludes loser with ${winner} winner`,async()=>{
 for(const won of [false,true]){
  const counts={},exit={};
  const instrument=(name,result)=>()=>{counts[name]=(counts[name]??0)+1;return result;};
  const operations={acquireDesktopDataOwner(){},pendingUpgrade(){},settleRequestedInstall(){}};
  const version=winner==="candidate"?'2.0.0':'1.0.0';
  const host={internalStatus:()=>({phase:'install-requested'}),reconcileStartup:()=>({blocked:false}),publishCommitted(){},pendingUpgrade:instrument(operations.pendingUpgrade.name,{phase:'install-requested',candidate:{version:'2.0.0'}}),completeUpgrade:instrument('completeUpgrade')};
  host.settleRequestedInstall=instrument(operations.settleRequestedInstall.name,{kind:'review'});
  const scope={closedBackupRequested:false,stoppedStep:0,console:{log(){}},app:{requestSingleInstanceLock:()=>won,isPackaged:true,getVersion:()=>version,getLocale:()=> 'en'},process:{exit:()=>{throw exit;},platform:"darwin",argv:[]},backupStartupDispatch,BACKUP_MODE_ARGUMENT,
   acquireDesktopDataOwner:instrument(operations.acquireDesktopDataOwner.name),initializeNotifySurfaces:()=>{},initializeAttentionActions:()=>{},initializeSentinelHost:async()=>{},initializeBackupScheduleHost:async()=>{},desktopMark(){},announceLastBackupFailure(){},announceLastBackupResult(){},backupScheduleHost:host,ensureDesktopUpdater:()=>({}),backupToolCheck:Promise.resolve(),desktopStartup:Promise.resolve(),startupSplash:{set(){}},updateRecoveryWords:()=>({}),startUpdateGate:()=>host.settleRequestedInstall(),pauseForReview(){},
   reconcileCompanionOrphans:instrument('reconcileCompanionOrphans'),safeStorageSeal:()=>({}),safeStorage:{},slog(){}};
  try{await runStartupBoundary(source,scope);}catch(error){assert.equal(error,exit);}
  assert.equal(counts[operations.acquireDesktopDataOwner.name]??0,won?1:0);
  assert.equal(counts.reconcileCompanionOrphans??0,won?1:0);
  // The winner reads the pending upgrade twice: backupStartupDispatch routes on it, then startup acts on it.
  assert.equal(counts[operations.pendingUpgrade.name]??0,won?2:0);
  assert.equal(counts[operations.settleRequestedInstall.name]??0,won&&winner==='old'?1:0);
  assert.equal(counts.completeUpgrade??0,won&&winner==='candidate'?1:0);
 }
});

// #29: the shell half of the cause. These run the actual main.mjs lines, so deleting either one fails here.
const runCredentialLoader = async (decryptError) => {
  const loader = between("let credentialStoreUnavailable = false;", "/** Audit C7:");
  const logs = [];
  const run = new AsyncFunction("readSecureCredentials", "reportCredentialStoreFailure", "safeStorage", "fs", "CREDENTIALS_FILE", "slog", `${loader}
    await loadSecureCredentials(); return { credentialStoreUnavailable, credentialStoreCause: typeof credentialStoreCause === "undefined" ? undefined : credentialStoreCause };`);
  const state = await run(
    (deps) => readSecureCredentials({ ...deps, delays: [] }),
    reportCredentialStoreFailure,
    { isAsyncEncryptionAvailable: async () => true, decryptStringAsync: async () => { throw new Error(decryptError); } },
    { existsSync: () => true, readFileSync: () => Buffer.from("x") },
    "/fixture/creds.bin",
    (line) => logs.push(line),
  );
  return { state, logs };
};

test("loadSecureCredentials logs the cause in plain words and keeps it for the server", async () => {
  const { state, logs } = await runCredentialLoader("keychain is locked");
  assert.equal(state.credentialStoreUnavailable, true);
  assert.equal(state.credentialStoreCause, "locked");
  assert.match(logs.join("\n"), /keychain or keyring is locked/);
});

test("loadSecureCredentials logs an unrecognised failure with its scrubbed OS detail", async () => {
  const { state, logs } = await runCredentialLoader("weird failure at /home/someone/x");
  assert.equal(state.credentialStoreCause, "unknown");
  assert.match(logs.join("\n"), /\[os: weird failure at <path>\]/);
});

test("the server child gets MURAGE_CREDENTIAL_STORE_CAUSE only while the store is unreadable", async () => {
  const block = between('MURAGE_CREDENTIAL_STORE: credentialStoreUnavailable', "MURAGE_MODEL_PROVIDER_COMMIT_TOKEN");
  // the block awaits the mailbox storage line (main.mjs MURAGE_MAILBOX_STORAGE, H41 port bc6a079267), which asks the real policy; the
  // store here can save keys, so that line follows the credential store
  const safeStorage = { isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => "gnome_libsecret" };
  const envFor = (credentialStoreUnavailable, credentialStoreCause, storage = safeStorage) =>
    new AsyncFunction("credentialStoreUnavailable", "credentialStoreCause", "secretWriteRefusal", "safeStorage", `return {${block}};`)(credentialStoreUnavailable, credentialStoreCause, secretWriteRefusal, storage);
  assert.deepEqual(await envFor(true, "locked"), { MURAGE_CREDENTIAL_STORE: "unavailable", MURAGE_MAILBOX_STORAGE: "unavailable", MURAGE_CREDENTIAL_STORE_CAUSE: "locked" });
  assert.deepEqual(await envFor(false, "locked"), { MURAGE_CREDENTIAL_STORE: "ok", MURAGE_MAILBOX_STORAGE: "ok" });
  assert.deepEqual(await envFor(true, ""), { MURAGE_CREDENTIAL_STORE: "unavailable", MURAGE_MAILBOX_STORAGE: "unavailable" });
  // H41: a readable store that refuses writes (no encryption available) keeps no mailbox password either
  const cannotSave = { isAsyncEncryptionAvailable: async () => false, getSelectedStorageBackend: () => "gnome_libsecret" };
  assert.deepEqual(await envFor(false, "", cannotSave), { MURAGE_CREDENTIAL_STORE: "ok", MURAGE_MAILBOX_STORAGE: "unavailable" });
});

import { spawn as spawnWriter } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServerChildLifecycle } from "./server-child-lifecycle.mjs";
import { runInstallationRecoveryWorker } from "./installation-recovery-runner.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

function writerFolder(t) {
  const root=mkdtempSync(path.join(tmpdir(),"murage-close-"));
  t.after(()=>safeWipeSync(root));
  return root;
}

function recoveryLauncher(root,data,owned,fork) {
  const scope={path,process:{resourcesPath:root,env:process.env},withHideInherit,createServerChildLifecycle,runInstallationRecoveryWorker,
    desktopRecoveryMode:true,desktopShutdownStarted:false,desktopDataDir:data,desktopDataOwner:{utilityServerLeaseEnvironment:()=>({})},
    desktopStartup:Promise.resolve(),ownedServerChildren:owned,exitedServerChildren:[],credentialWrites:new Set(),companionStarts:new Set(),
    beginCuaShutdown(){},stopDesktopCompanion:async()=>{},browserLifecycleCleanups:new Map(),browserSurface:null,browserHost:null,
    cuaReady:Promise.resolve(),stopCua:async()=>{},awaitOwnedWork,SERVER_CHILD_STOP_TIMEOUT_MS,
    utilityProcess:{fork},requireDesktopBackupTool:async()=>"tool"};
  return new Function(...Object.keys(scope),`let serverProc;
    ${between("function trackOwnedServerChild(","// The harness mints")}
    ${between("async function runDesktopRecovery(","function approvedOrUnknown(")}
    return runDesktopRecovery;`)(...Object.values(scope));
}

for(const action of ["quit","crash"]) test(`QUITBACKUP ${action} during ZIP output keeps the previous archive and only publishes complete files`,async t=>{
  const root=writerFolder(t), data=path.join(root,"data"), output=path.join(root,"new.zip"), older=path.join(root,"previous.zip");
  mkdirSync(data);
  writeFileSync(path.join(data,"config.json"),"{}");
  writeFileSync(path.join(data,"bots.json"),"[]");
  const owned=new Set();
  let child,slow=false,released=0;
  // Hold the real writer just after it opened its private ZIP.
  const pause=`import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
    const create=fs.createWriteStream;
    fs.createWriteStream=(file,...args)=>{
      const out=create(file,...args);
      if(String(file).endsWith("backup.zip"))out.once("open",()=>{
        process.send("writing"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,500);
      });
      return out;
    };syncBuiltinESMExports();`;
  const started=deferred();
  const run=recoveryLauncher(root,data,owned,(_entry,args,{env})=>{
      child=spawnWriter(process.execPath,[...(slow?["--import","data:text/javascript,"+encodeURIComponent(pause)]:[]),"scripts/installation-recovery-worker.ts",...args],
        {env,windowsHide:true,stdio:["ignore","pipe","pipe","ipc"]});
      child.on("message",m=>{if(m==="writing")started.resolve();});
      return child;
    });
  await run("backup",{output:older});
  const previous=readFileSync(older);
  slow=true;
  const result=run("backup",{output}).catch(error=>error.code);
  await Promise.race([started.promise,result.then(value=>assert.fail(String(value)))]);
  if(action==="crash"){
    child.kill("SIGKILL");
    await result;
    assert.equal(existsSync(output),false);
    slow=false;
    await run("backup",{output});
    assert.deepEqual(readdirSync(root).filter(name=>name.startsWith(".murage-archive-write-")),[]);
  }else{
    const f=shutdownFixture({owned,deadlineMs:5000,release(){released++;}});
    f.trigger();f.trigger();
    const saved=await result;
    await f.state.cleanup;
    assert.deepEqual([saved?.operation,existsSync(output),released],["backup",true,1]);
  }
  const {inspectInstallationArchive}=await import("../server/installation-archive.ts");
  assert.equal((await inspectInstallationArchive(output,root)).manifest.format,"murage.installation");
  assert.deepEqual(readFileSync(older),previous);
});

test("QUITWHILEBUSY the boot probe cannot interrupt an owned copy",async t=>{
  const root=writerFolder(t), file=path.join(root,"copy");
  const proc=spawnWriter(process.execPath,["-e",`
    const fs=require("node:fs");
    fs.writeFileSync(process.argv[1],"first");
    process.on("message",m=>{if(m.type==="murage:close"){setTimeout(()=>{fs.appendFileSync(process.argv[1]," last");process.exit(0);},100);}});
    process.send("ready");`,file],{windowsHide:true,stdio:["ignore","ignore","ignore","ipc"]});
  t.after(()=>{if(proc.exitCode===null&&!proc.signalCode)proc.kill();});
  await once(proc,"message");
  proc.postMessage=m=>proc.send(m);
  const launch=serverLauncher({proc,track:child=>createServerChildLifecycle(child,{graceMs:25}),overrides:{cancelComposioChild(){},exitCodeNote:()=>""},
    poll:async()=>{launch.closing();return {outcome:"exited"};}});
  await launch(8799);
  assert.equal(readFileSync(file,"utf8"),"first last");
});

test("QUITWHILEBUSY a backup outlasting both quit deadlines keeps ownership and closes once",async t=>{
  const file=path.join(writerFolder(t),"handoff");
  const proc=spawnWriter(process.execPath,["-e",`
    const fs=require("node:fs");
    process.on("message",m=>{
      if(m==="start"){
        fs.writeFileSync(process.argv[1],"copy");
        process.send({type:"murage:backup-writing",active:true});
      }else if(m.type==="murage:close")setTimeout(()=>{
        fs.appendFileSync(process.argv[1]," verified");
        process.exit(0);
      },150);
    });`,file],{windowsHide:true,stdio:["ignore","ignore","ignore","ipc"]});
  t.after(()=>{if(proc.exitCode===null&&!proc.signalCode)proc.kill();});
  proc.postMessage=m=>proc.send(m);
  const launch=serverLauncher({proc,poll:async()=>({outcome:"ready"}),overrides:{
    trackOwnedServerChild:(child,options)=>createServerChildLifecycle(child,{...options,graceMs:15}),
    cancelComposioChild(){},exitCodeNote:()=>"",launchIdOf:()=>"launch",
  }});
  const {lifecycle}=await launch(8799);
  const active=once(proc,"message");proc.send("start");await active;
  const releases=[];
  const f=shutdownFixture({owned:new Set([lifecycle]),deadlineMs:50,release(){releases.push(readFileSync(file,"utf8"));}});
  f.trigger();f.trigger();
  await f.state.cleanup;
  await nextTurn();
  assert.deepEqual([releases,f.quit()],[["copy verified"],1]);
  assert.equal(f.logs.filter(line=>line.includes("20 seconds")).length,1);
});

for (const stage of ["upgrade", "live backup", "legacy backup", "unconfirmed exit"]) test(`QUITBOUND stops a stuck ${stage} before release`, async t => {
  const root = writerFolder(t);
  const upgrade = stage === "upgrade", legacy = stage === "legacy backup";
  const env = {...process.env, HOME:root, USERPROFILE:root, MURAGE_DATA_DIR:root, NODE_ENV:"test"};
  const start = code => spawnWriter(process.execPath, ["-e", "(async()=>{" + code + "})()"], {env,windowsHide:true,stdio:["ignore","pipe","inherit","ipc"]});
  let installation;
  if (upgrade) {
    const seed = start(`
      const {database,closeDatabase} = await import("./server/database.ts");
      const {downgradeMemorySchema} = await import("./server/memory/schema.ts");
      const db = database();
      db.exec("CREATE TABLE kept(value); INSERT INTO kept VALUES(42)");
      const id = db.prepare("SELECT installation_id FROM memory_meta").get().installation_id;
      const result = downgradeMemorySchema(db,15);
      closeDatabase();
      process.send([id,result.status]);`);
    const [[id,status]] = await once(seed,"message");
    assert.equal(status,"downgraded");
    installation = id;
    await once(seed,"exit");
  }
  // Block after the actual rename, while the migration transaction is open.
  const stuck = upgrade ? `
    const { DatabaseSync } = require("node:sqlite");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql) {
      const result = exec.call(this, sql);
      if (sql.includes("ALTER TABLE memory_meta RENAME TO memory_meta_previous") && this.isTransaction) {
        process.send("renamed");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
      }
      return result;
    };
    (await import("./server/database.ts")).database();` : `
    process.on("message", m => { if(m==="start")process.send({type:"murage:backup-writing",active:true}); });
    process.send("ready");`;
  const proc = start(stuck);
  const kill = proc.kill.bind(proc);
  t.after(() => { if (proc.exitCode === null && !proc.signalCode) kill("SIGKILL"); });
  if (stage === "unconfirmed exit") proc.kill = () => false;
  const ready = await Promise.race([once(proc,"message"), once(proc,"exit")]);
  assert.equal(ready[0], upgrade ? "renamed" : "ready");
  proc.postMessage = m => proc.send(m);
  const owned = new Set();
  const track = (child,options) => {
    const lifecycle = createServerChildLifecycle(child, options);
    owned.add(lifecycle);
    return lifecycle;
  };
  const probing = deferred(), cancel = deferred();
  let startup = Promise.resolve();
  if (legacy) {
    const forked = deferred();
    const run = recoveryLauncher(root,root,owned,()=>{forked.resolve();return proc;});
    const result = run("backup-encrypted",{output:path.join(root,"archive"),recipient:"fixture",readIdentity:async()=>""}).catch(error=>error.code);
    await Promise.race([forked.promise,result.then(value=>assert.fail(String(value)))]);
  } else {
    const launch = serverLauncher({proc, overrides:{trackOwnedServerChild:track,cancelComposioChild(){},exitCodeNote:()=>""},
      poll:async () => { probing.resolve(); if (!upgrade) return {outcome:"ready"}; await cancel.promise; launch.closing(); return {outcome:"exited"}; }});
    startup = launch(8799);
    await probing.promise;
    if (!upgrade) { await startup; const active = once(proc,"message"); proc.send("start"); await active; }
  }
  const releases = [], forced = deferred();
  const f = shutdownFixture({owned, startup, exit:forced.resolve, deadlineMs:SERVER_CHILD_STOP_TIMEOUT_MS, release(){ releases.push(proc.exitCode !== null || !!proc.signalCode); }});
  f.trigger(); cancel.resolve();
  const limit = new Promise(resolve => setTimeout(resolve,21_000,false).unref());
  if (stage === "unconfirmed exit") {
    assert.deepEqual([await Promise.race([forced.promise,limit]),releases,f.state.owned],[0,[],true]);
    return;
  }
  const ended = await Promise.race([f.state.cleanup.then(() => true),forced.promise,limit]);
  await nextTurn();
  assert.deepEqual([ended,releases,f.quit()],[true,[true],1]);
  if (upgrade) {
    const check = `
      const {database,closeDatabase} = await import("./server/database.ts");
      const db = database();
      process.send([db.prepare("PRAGMA integrity_check").get().integrity_check,
        db.prepare("SELECT installation_id,schema_version FROM memory_meta").get(), db.prepare("SELECT value FROM kept").get().value]);
      closeDatabase();`;
    const next = start(check);
    const [answer] = await Promise.race([once(next,"message"),once(next,"exit")]);
    await once(next,"exit");
    assert.deepEqual(answer,["ok",{installation_id:installation,schema_version:16},42]);
  }
});

test("QUITBOUND owner leaves if startup stalls before fork", async () => {
  const forced = deferred(), releases = [];
  const f = shutdownFixture({owned:new Set(),startup:new Promise(()=>{}),deadlineMs:SERVER_CHILD_STOP_TIMEOUT_MS,exit:forced.resolve,release(){releases.push(true);}});
  f.trigger();
  const limit = new Promise(resolve => setTimeout(resolve,21_000,false));
  assert.deepEqual([await Promise.race([forced.promise,limit]),releases,f.state.owned],[0,[],true]);
});
