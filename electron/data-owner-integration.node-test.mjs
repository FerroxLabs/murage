import {createReturnAuthority,revokeReturn,joinExplicitQuit} from "./backup-offline-return.mjs";
import { quitAnnouncement } from "./quit-notice.mjs";
import {backupStartupDispatch} from "./backup-startup.mjs";
// Node runner: included by package.json test:electron, not Vitest discovery.
import assert from "node:assert/strict";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { settleDesktopStartup, terminalDesktopStartup, startupFailureCode } from "./startup-settle.mjs";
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
import { launchSecretVia, sendLaunchSecretParent } from "./launch-secret.mjs";
import { closedControlDirectory } from "./backup-closed-controller.mjs";
import { desktopFluxEnvironment } from "./workspace-credentials.mjs";
import * as upgradeStatus from "./memory-upgrade-status.mjs";
const { memoryUpgradeBlockedSentence } = upgradeStatus;
const MEMORY_INDEX_STOPPED = "MEMORY_INDEX_STOPPED";
const upgradeTimeoutCode = upgradeStatus.upgradeTimeoutCode ?? (() => "MEMORY_MIGRATION_TIMEOUT");

const rawSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
// Test-only negative controls execute the actual main function with exactly
// one barrier removed. They never edit the shared worktree or launch Electron.
const controls = {
  "no-bootstrap-lease": ['  if (app.isPackaged) { acquireDesktopDataOwner(); await initializeSentinelHost(); }', '  if (app.isPackaged) { await initializeSentinelHost(); }'],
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
    backupStartupDispatch, createServerConnections, openServerPrompt, dialog: { showErrorBox() {} }, BrowserWindow: null, session: null, Menu, mainWindow: null, desktopSelectionActive: selectionActive,
    createStartupSplash: () => ({ close() {} }), desktopMark: () => {}, readStartupPicture: () => null, splashMode: () => "tip", startupIpc: { requestWhatsNew() {} }, noteVersionStarted: () => {},  nativeTheme: { shouldUseDarkColors: false }, closedBackupRequested: false, initializeBackupScheduleHost: async () => {}, backupScheduleHost: null,
    // The Sentinel host (sentinel-host.mjs) starts right after ownership; tests that care about its order override it.
    initializeNotifySurfaces:()=>{},initializeAttentionActions:()=>{},initializeSentinelHost: async () => {}, sentinelHost: null,
    // The jobs a previous install paused (update-launch-pause.mjs) are put back at ready; that touches no data.
    desktopUpdateLaunchPause: () => ({ resume() {} }), desktopRecoveryMode: false, desktopShutdownStarted: false,
    // The live gate is a top-level const in main.mjs, declared before app.whenReady; the startup block only schedules its probe.
    cloudLive: { start() {}, probeOnFocus() {} },
    // A cold-start Cloud link handoff (cloud-link-handoff.mjs) runs first at ready; an ordinary launch has none.
    takeLaunchCloudLink: async () => false,
    // The Linux murage:// handler (linux-url-handler.mjs) is registered at ready; it touches no data.
    ensureLinuxUrlHandler: async () => ({ registered: false, reason: "already" }),
    BACKUP_MODE_ARGUMENT, desktopStartup: Promise.resolve(), ensureDesktopUpdater: inert, resumeBackedUpInstall: inert, showDesktopRecovery: inert, finishClosedBackup: inert, cleanupDesktopForExit: inert,
  };
}
function runBootstrap(scope, prelude = "", wiring = {}) {
  const full = { ...bootstrapWiring(wiring), ...scope };
  full.process = { argv: [], ...full.process };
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
    path, process:{env:environment,resourcesPath:"/fixture/resources"},restoredConnections:null,restoredHarnessEnvironment:env=>env,
    app:{isPackaged:true,getVersion:()=>"1.0.0",getPath:()=>"/fixture/user-data",getAppPath:()=>"/fixture/resources/app.asar"}, companionToken:"private-companion",
    modelProviderCommitToken:"private-model-provider-commit",
    mcpCommitToken:"private-mcp-commit",
    secureCredentials:{},credentialStoreUnavailable:false,desktopSurfaceSecret:"",browserHost:null,
    phoneSecretsEnv:()=>'{"key":"fixture-phone-key","origin":"https://api.vapi.ai"}',
    launchSecretVia,sendLaunchSecretParent,managedComposioChildEnvironment:(_url,_keys,env)=>env, composioBrokerUrl:()=>null, fluxComposioBrokerUrlValue:()=>"", composioLegacyUntilValue:()=>"",
    watchMemoryUpgrade:()=>({stop(){}}),watchBootProgress:()=>({stop(){},fresh:()=>false}),showMemoryUpgradeProgress:()=>{},closeMemoryUpgradeWindow:()=>{},clearMemoryUpgradeStatus:()=>{},memoryUpgradeBlockedSentence:()=>"",readMemoryUpgradeStatus:()=>null,harnessResourceEnvironment:()=>({}),packagedGepaManifestEnvironment:()=>({MURAGE_GEPA_MANIFEST_SHA256:""}),workspaceCredentialEnv:()=>({}),desktopFluxEnvironment,secretSaveRefusedReason:async()=>"",slog:()=>{},
    utilityProcess:{fork:(_entry,_args,options)=>{proc.environment=options.env;return proc;}},
    receiveDesktopSurfaceSecret:()=>false,receiveBrowserControlHold:()=>false,receiveBrowserLifecycleCleanup:()=>false,syncBrowserConnection:()=>{},
    pollServerIdentity:poll,SERVER_BOOT_TIMEOUT_MS:25,SERVER_BOOT_SLOW_LIMIT_MS:25,portAvailable,compileCacheEnvironment:()=>({}),desktopMark:()=>{},
    desktopDataOwner:owner,desktopDataDir:"/canonical/installation",closedControlDirectory,assertDesktopStartupActive:()=>{},desktopShutdownStarted:false,
    trackOwnedServerChild:(child)=>({exit:new Promise(()=>{}),...track(child)}),
    // The app locale handed to the server for channel replies (U25); none in this fixture.
    systemLanguage:()=>undefined,
    memoryUpgradeBlocked:null,serverStartSlow:false,slog:()=>{},
    ...overrides,
  };
  return new Function(...Object.keys(scope), `${text};return startServerOn;`)(...Object.values(scope));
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
  proc.pid=123;proc.kill=()=>{};proc.postMessage=()=>{};
  const ambient={MURAGE_DATA_DIR:"relative-alias",MURAGE_INTERNAL_DATA_DIR_LEASE:"ambient-forged",MURAGE_GEPA_MANIFEST_SHA256:"ambient-forged-gepa-pin"};
  const launch=serverLauncher({proc,environment:ambient,poll:async()=>({outcome:"ready"}),track:()=>({exited:false,stop:async()=>{}})});
  await launch(8799);
  assert.equal(proc.environment.MURAGE_DATA_DIR,"/canonical/installation");
  assert.equal(proc.environment.MURAGE_APP_VERSION,"1.0.0");
  assert.equal(proc.environment.MURAGE_INTERNAL_DATA_DIR_LEASE,"private-fixture-capability");
  assert.equal(proc.environment.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN,"private-model-provider-commit");
  assert.equal(proc.environment.MURAGE_GEPA_MANIFEST_SHA256,"");
  assert.equal(proc.environment.MURAGE_PHONE_CALL_SECRETS,'{"key":"fixture-phone-key","origin":"https://api.vapi.ai"}');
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

function shutdownFixture({stop=async()=>{},writes=[],backupOperations=[],cleanups=[],startup=Promise.resolve(),cua=async()=>{},release=()=>true,managedComposioShutdown=new AbortController(),androidStop=async()=>{},relaunchStop=null,deadlineMs=25}={}) {
  const text=source.slice(source.indexOf("function cleanupDesktopForExit("));
  const messages=[];let quit=0,backgroundQuits=0,androidStops=0,recoveryStops=0;let trigger,ownerRequest=false;
  const scope={
    startupDecisionPending:false,updateRecoveryDescriptor:null,updateRequester:false,returnAuthority:createReturnAuthority(),revokeReturn,joinExplicitQuit:options=>joinExplicitQuit({...options,setTimer:()=>{}}),finishUpdateWait:()=>{},takeBackupProgress:()=>null,messages,
    // meetgreet quit notice (main.mjs announceQuit, inside the shutdown-cause slice): the real module, default profile.
    quitAnnouncement,hasCustomUpdaterProfile:()=>false,
    app:{on:(_event,handler)=>{trigger=handler;},quit:()=>{if(ownerRequest)trigger({preventDefault(){}});else quit++;}},
    // The actual before-quit handler first tells the background lifecycle
    // (5b140c4f) that quit began so tray/close handling stops re-hiding the window.
    backgroundLifecycle:{beginQuit:()=>{backgroundQuits++;}},
    syncCompanionKeepAwake:()=>{},nativeActions:{appleSpeech:false},stopSpeech:()=>{},stopRecorder:()=>{},browserSurface:null,
    stopDesktopCompanion:async()=>{},browserHost:null,browserLifecycleCleanups:new Map(cleanups.map((work,index)=>[index,work])),stopCua:cua,beginCuaShutdown:()=>{},cuaReady:Promise.resolve(),
    slog:()=>{},dialog:{showErrorBox:(_title,body)=>messages.push(body)},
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
    stopAutomaticRemoteBackups:()=>{},backupScheduleHost:null,closedBackupRequested:false,internalBackupQuit:false,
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
  const state=new Function(...Object.keys(scope),"stop","writes","backupOperations","release","relaunchStop",`
    ${shutdownCauseWiring()}
    ${relaunchHelpersWiring()}
    if (relaunchStop) ownedRelaunchHelpers.add({stop:relaunchStop});
    let quitRequested=false;
    let desktopShutdownStarted=false,cuaCleanedUp=false,desktopCleanup=null,desktopCleanupStage="owned harness";
    const cleanupFailed=error=>messages.push(desktopCleanupStage+": "+error.message);
    let desktopDataOwner={release};const CUA_STOP_TIMEOUT_MS=25;
    const exitedServerChildren=[];const ownedServerChildren=new Set([{stop}]),credentialWrites=new Set(writes),backupRemoteOperations=new Set(backupOperations),companionStarts=new Set();
    ${text};return {ownerQuit:requestOwnerQuit,get cause(){return shutdownCause;},cleanupWithoutQuit:cleanupDesktopForExit,get cleanup(){return desktopCleanup;},get owned(){return Boolean(desktopDataOwner);}};
  `)(...Object.values(scope),stop,writes,backupOperations,release,relaunchStop);
  return {state,messages,recoveryStops:()=>recoveryStops,quit:()=>quit,backgroundQuits:()=>backgroundQuits,androidStops:()=>androidStops,trigger:()=>{ownerRequest=true;try{state.ownerQuit();assert.equal(state.cause,"owner");}finally{ownerRequest=false;}}};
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
  const f=shutdownFixture({androidStop:()=>stopping,release:()=>{released++;return true;}});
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
  const f = shutdownFixture({ writes, managedComposioShutdown: controller, release: () => { released++; } });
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
  const f = shutdownFixture({ cleanups: [gate.promise], release: () => { released++; return true; } });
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
    release:()=>{released++;return true;},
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
  assert.match(f.messages[0],/owned harness/);
  blocked=false;f.trigger();await f.state.cleanup;await nextTurn();
  assert.equal(released,1);assert.equal(f.quit(),1);
});

test("actual before-quit CUA deadline is not clean lease release",async()=>{
  let released=0;
  const f=shutdownFixture({cua:()=>new Promise(()=>{}),release:()=>{released++;return true;}});
  f.trigger();await assert.rejects(f.state.cleanup);await new Promise(resolve=>setImmediate(resolve));
  assert.equal(released,0);assert.match(f.messages[0],/computer-use/);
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
  const gate=deferred();let forks=0;
  const scope={
    companionStarts:new Set(),assertDesktopStartupActive:()=>{},
    refreshRemoteAccessObservation:()=>gate.promise,startCompanion:async()=>{forks++;return {enabled:true};},
    companionLaunchOptions:()=>({}),rememberCompanionEnabled:()=>{},startManagedCompanionConnection:async()=>{},desktopCompanionState:async()=>({enabled:false}),
  };
  const f=new Function(...Object.keys(scope),`let companionDesiredThisLaunch=false,companionLaunchGeneration=0;${text};
    return {start:startDesktopCompanion,stop:()=>{companionDesiredThisLaunch=false;companionLaunchGeneration+=1;}};`)(...Object.values(scope));
  const automatic=f.start({waitForHosted:false,remember:false,automatic:true});f.stop();gate.resolve();
  assert.deepEqual(await automatic,{enabled:false,superseded:true});assert.equal(forks,0);
  // A start the person asked for is unchanged.
  await f.start({waitForHosted:false});assert.equal(forks,1);
});

test("actual startup rejection is handled visibly without echoing arbitrary private details",async()=>{
  // B2: "One settle path ... replaces main.mjs:5147 and :5151."
  // A8: "observed at its one call site with a nonthrowing terminal handler".
  const text=between("const startupSettleDeps = {", 'app.on("window-all-closed"');
  const visible=[],logs=[],events=[];let quits=0;
  const scope={settleDesktopStartup,terminalDesktopStartup,startupFailureCode,
    desktopStartup:Promise.reject(new Error("private supplied credential")),desktopShutdownStarted:false,closedBackupRequested:false,
    finishClosedBackup:()=>{throw new Error("ordinary startup is not a closed backup");},
    recordDesktopCrash:entry=>logs.push(entry),slog:line=>logs.push(line),
    closeStartupSplash:()=>events.push("close"),closeSplashWhenNoMainWindow:()=>{},
    showDesktopRecovery:()=>{throw new Error("unpackaged startup must use the error box");},
    cleanupDesktopForExit:async()=>events.push("cleanup"),
    dialog:{showErrorBox:(...args)=>{events.push("visible");visible.push(args);}},
    app:{isPackaged:false,quit:()=>{quits++;},exit:code=>events.push(["exit",code])}};
  await new Function(...Object.keys(scope),`${shutdownCauseWiring()}${text};return desktopStartup.catch(()=>{});`)(...Object.values(scope));
  await nextTurn();
  assert.equal(quits,0,"failure exits explicitly only after confirmed cleanup");assert.equal(visible.length,1);
  assert.deepEqual(events,["close","visible","cleanup",["exit",1]]);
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
  const scope={closedBackupRequested:false,console:{log(){}},app:{requestSingleInstanceLock:()=>won,isPackaged:true,getVersion:()=>version,getLocale:()=> 'en'},process:{exit:()=>{throw exit;},platform:"darwin",argv:[]},backupStartupDispatch,BACKUP_MODE_ARGUMENT,
   acquireDesktopDataOwner:instrument(operations.acquireDesktopDataOwner.name),initializeNotifySurfaces:()=>{},initializeAttentionActions:()=>{},initializeSentinelHost:async()=>{},initializeBackupScheduleHost:async()=>{},desktopMark(){},announceLastBackupFailure(){},announceLastBackupResult(){},backupScheduleHost:host,ensureDesktopUpdater:()=>({}),backupToolCheck:Promise.resolve(),desktopStartup:Promise.resolve(),startupSplash:{set(){}},updateRecoveryWords:()=>({}),startUpdateGate:()=>host.settleRequestedInstall(),pauseForReview(){}};
  try{await runStartupBoundary(source,scope);}catch(error){assert.equal(error,exit);}
  assert.equal(counts[operations.acquireDesktopDataOwner.name]??0,won?1:0);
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

test("the server child gets MURAGE_CREDENTIAL_STORE_CAUSE only while the store is unreadable", () => {
  const block = between('MURAGE_CREDENTIAL_STORE: credentialStoreUnavailable', "MURAGE_MODEL_PROVIDER_COMMIT_TOKEN");
  const envFor = (credentialStoreUnavailable, credentialStoreCause) =>
    new Function("credentialStoreUnavailable", "credentialStoreCause", `return {${block}};`)(credentialStoreUnavailable, credentialStoreCause);
  assert.deepEqual(envFor(true, "locked"), { MURAGE_CREDENTIAL_STORE: "unavailable", MURAGE_CREDENTIAL_STORE_CAUSE: "locked" });
  assert.deepEqual(envFor(false, "locked"), { MURAGE_CREDENTIAL_STORE: "ok" });
  assert.deepEqual(envFor(true, ""), { MURAGE_CREDENTIAL_STORE: "unavailable" });
});
