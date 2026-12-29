import { updateNotificationsEnabled } from "./update-notifications.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";
import { captureUpdateCandidate } from "./updater-candidate.mjs";
import { resumeBackedUpInstall } from "./preupgrade-continuation.mjs";
import { RING_PAUSED_MESSAGE } from "./updater-rings.mjs";
import { startUpdatedApp } from "./spawn-own-fds.mjs";

const source=readFileSync(new URL("./updater.mjs",import.meta.url),"utf8");
const file=ts.createSourceFile("updater.mjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
const start=file.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==="startUpdater");
assert.ok(start,"actual updater initializer must exist");
function initialize(platform,env={},startOptions,profile={}){
  const native=new EventEmitter();let nativeChecks=0,installs=0;
  native.checkForUpdates=()=>nativeChecks++;
  const updater=new EventEmitter();updater.nativeUpdater=native;updater.autoInstallOnAppQuit=true;
  updater.quitAndInstall=()=>installs++;
  let state={},options,timeouts=0,intervals=0;
  const context=vm.createContext({
    queueMicrotask, meteredConnection:async()=>false,
    updateNotificationsEnabled,
    updaterCoordinator:null,launchPause:null,checksScheduled:false,autoUpdater:null,join,app:{isPackaged:profile.packaged ?? true,getPath:()=>profile.userData ?? "/unused-fixture"},process:{platform,env,mas:profile.mas,windowsStore:profile.windowsStore},
    require:()=>({autoUpdater:updater}),updaterLogger:()=>({}),startUpdatedApp,
    linuxPackageType:()=>null,HAND_OFF_TYPES:new Set(),createUpdateDownloadVerifier:()=>async()=>({recheck:async()=>{}}),createGithubFallbackFeed:()=>({activate:async()=>false,reset(){}}),createDesktopRingFeed:()=>profile.ringFeed ?? null,installWindowsUpdateVerifier:()=>false,runningVersion:()=>"1.0.0",
    setState:patch=>{state={...state,...patch};},
    createUpdaterCoordinator:(instance,setState,passed)=>{options=passed;return createUpdaterCoordinator(instance,setState,{...passed,windowsProcessOutput:profile.windowsProcessOutput});},
    setTimeout:()=>{timeouts++;return {unref(){}};},setInterval:()=>{intervals++;return {unref(){}};},
  });
  vm.runInContext(start.getText(file).replace(/^export\s+/,""),context);
  context.startUpdater(startOptions);
  updater.downloadUpdate=async()=>{
    assert.equal(updater.autoInstallOnAppQuit,false,"policy set before download is called");
    updater.emit("update-downloaded",{version:"2.0.0"});
    if(updater.autoInstallOnAppQuit)native.checkForUpdates();
    return ["/unused-fixture/update.zip"];
  };
  return {updater,coordinator:context.updaterCoordinator,options,nativeChecks:()=>nativeChecks,installs:()=>installs,state:()=>state,start:context.startUpdater,timers:()=>({timeouts,intervals})};
}
test("continuation startup can enable ordinary polling once after completion",()=>{
  const h=initialize("darwin",{},{scheduleChecks:false});
  assert.deepEqual(h.timers(),{timeouts:0,intervals:0});
  assert.equal(h.start({scheduleChecks:true}),h.coordinator);
  assert.equal(h.start({scheduleChecks:true}),h.coordinator);
  assert.deepEqual(h.timers(),{timeouts:1,intervals:1});
});
test("actual startup disables eager staging on Mac, Windows, Linux and custom profiles",()=>{
  for(const platform of ["darwin","win32","linux"]){
    for(const env of [{},{MURAGE_USER_DATA:"/unused-fixture"},{MURAGE_DATA_DIR:"/unused-fixture"}]){
      const h=initialize(platform,env);
      assert.equal(h.updater.autoDownload,false);
      assert.equal(h.updater.autoInstallOnAppQuit,false);
      assert.equal(h.options.nativeUpdater,null);
      assert.equal(h.nativeChecks(),0);
      assert.equal(h.updater.spawnLog,platform==="linux"?startUpdatedApp:undefined,"Linux starts the updated app without this one's descriptors");
    }
  }
});
test("download-only coordinator reaches downloaded without any native staging event",async()=>{
  const h=initialize("darwin");
  await h.coordinator.download();
  assert.equal(h.state().status,"downloaded");
  assert.equal(h.nativeChecks(),0);assert.equal(h.installs(),0);
});
test("shipped MacUpdater explicit false-policy path still stages then installs",()=>{
  const bundle=readFileSync(new URL("./vendor/electron-updater.cjs",import.meta.url),"utf8");
  const parsed=ts.createSourceFile("vendor.cjs",bundle,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  let mac;
  const visit=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(parsed)==="MacUpdater"&&node.initializer&&ts.isClassExpression(node.initializer))mac=node.initializer;ts.forEachChild(node,visit);};visit(parsed);
  assert.ok(mac,"actual shipped MacUpdater class must exist");
  const method=name=>{const node=mac.members.find(member=>ts.isMethodDeclaration(member)&&member.name.getText(parsed)===name);assert.ok(node,name);return node.getText(parsed);};
  const native=new EventEmitter();const order=[];
  native.checkForUpdates=()=>{order.push("native-stage");};
  native.quitAndInstall=()=>order.push("native-install");
  const instance={nativeUpdater:native,squirrelDownloadedUpdate:false,autoInstallOnAppQuit:false,autoRunAppAfterInstall:true,closeServerIfExists:()=>order.push("close-proxy")};
  Object.assign(instance,vm.runInNewContext(`({${method("quitAndInstall")},${method("handleUpdateDownloaded")}})`));
  instance.quitAndInstall();assert.deepEqual(order,["native-stage"]);
  native.emit("update-downloaded");assert.deepEqual(order,["native-stage","native-install","close-proxy"]);
});
test("T5 T14 actual wiring uses separate native events and publishes only on normal startup before ack",()=>{
 const order=[],nativeOffer={version:"2.0.0",reason:"install-requested"};
 const fallback={blocked:()=>null,offer:version=>{order.push("publish");return {status:"error",version};},peekPendingOffer:()=>{order.push("peek");return nativeOffer;},acknowledgePendingOffer:offer=>{assert.equal(offer,nativeOffer);order.push("ack");}};
 const h=initialize("darwin",{},{scheduleChecks:false,installerFallback:fallback});
 assert.deepEqual(order,[]);assert.deepEqual(h.timers(),{timeouts:0,intervals:0});
 assert.equal(h.options.installerFallback.events,h.updater.nativeUpdater);assert.equal(h.options.nativeUpdater,null);
 h.start({scheduleChecks:true,installerFallback:fallback});assert.deepEqual(order,["peek","publish","ack"]);
});
test("T14 failed publication retains the exact offer",()=>{
 let ack=0;
 const fallback={offer:()=>{throw Error("publication failed");},peekPendingOffer:()=>({version:"2.0.0"}),acknowledgePendingOffer:()=>{ack++;}};
 const h=initialize("darwin",{},{scheduleChecks:false,installerFallback:fallback});
 assert.throws(()=>h.start({scheduleChecks:true,installerFallback:fallback}),/publication failed/);assert.equal(ack,0);
});
test("T11 native quit classification expires before a later explicit Quit",async()=>{
 const authority={generation:0,userQuitRequested:false};const h=initialize("darwin",{},{scheduleChecks:false,returnAuthority:authority});
 h.updater.nativeUpdater.emit("before-quit-for-update");assert.equal(authority.nativeQuit,true);await Promise.resolve();assert.equal(authority.nativeQuit,false);
});

test("actual startup stays idle with notifications disabled by distribution", () => {
  for (const profile of [{ packaged: false }, { mas: true }, { windowsStore: true }]) {
    const h = initialize("darwin", {}, undefined, profile);
    assert.equal(h.coordinator, null);
    assert.equal(h.state().status, "idle");
    assert.deepEqual(h.timers(), { timeouts: 0, intervals: 0 });
    assert.equal(h.options, undefined);
  }
});

const oldSetup = "C:\\Fixture\\Murage-Setup.exe";
const unrelated = "4\tSystem\t\r\n";
const busyMessage = "An update file is in use. Close other copies of Murage, then try again.";
function windowsRecovery(t, ringFeed) {
  const userData = mkdtempSync(join(tmpdir(), "updater-recovery-"));
  t.after(() => rmSync(userData, { recursive: true, force: true }));
  const stageDir = join(userData, "murage-updater-stage");
  const record = join(stageDir, "staged.pid");
  const cache = join(userData, "update-cache");
  const installer = join(cache, "Murage-Setup.exe");
  mkdirSync(stageDir);
  mkdirSync(cache);
  const bytes = "installer fixture";
  writeFileSync(installer, bytes);
  const info = { version: "2.0.0", files: [{ url: "Murage-Setup.exe", sha512: createHash("sha512").update(bytes).digest("base64") }] };
  let downloads = 0, hooks = 0, output = unrelated, signature = null;
  const h = initialize("win32", {}, { scheduleChecks: false, beforeInstall: () => { hooks++; return { status: "continue" }; } }, {
    userData, ringFeed,
    windowsProcessOutput: async () => {
      if (output instanceof Error) throw output;
      return output;
    },
  });
  h.updater.configOnDisk = { value: Promise.resolve({ publisherName: "Fixture Publisher" }) };
  h.updater.verifyUpdateCodeSignature = async (publishers, file) => {
    assert.deepEqual(publishers, ["Fixture Publisher"]);
    assert.equal(file, installer);
    return signature;
  };
  h.updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: info });
  h.updater.downloadUpdate = async () => {
    downloads++;
    writeFileSync(installer, bytes);
    h.updater.emit("update-downloaded", info);
    return [installer];
  };
  h.updater.downloadedUpdateHelper = { cacheDir: cache, file: installer, versionInfo: info, fileInfo: { info: info.files[0] } };
  return { ...h, installer, record, downloads: () => downloads, hooks: () => hooks,
    leftover: (pidLine, rows) => { writeFileSync(record, `${oldSetup}\n${pidLine}`); output = rows; },
    gone: () => { output = unrelated; },
    wrongPublisher: () => { signature = "fixture publisher mismatch"; },
  };
}

for (const [label, pid, rows] of [
  ["recorded PID with unreadable path", "123\n", `${unrelated}123\tMurage-Setup\t\r\n`],
  ["missing PID with unreadable same-name image", "", `${unrelated}123\tmurage-setup\t\r\n`],
  ["torn PID with unreadable same-name image", "12", `${unrelated}123\tMURAGE-SETUP\t\r\n`],
  ["unavailable process list", "123\n", new Error("fixture access denied")],
  ["empty process list", "123\n", ""],
  ["readable matching setup", "123\n", `${unrelated}123\tMurage-Setup\t${oldSetup}\r\n`],
]) {
  test(`Windows Restart holds before shutdown on ${label} and can retry when setup exits`, async (t) => {
    const h = windowsRecovery(t);
    await h.coordinator.download();
    h.leftover(pid, rows);
    await h.coordinator.install();
    assert.deepEqual({ status: h.state().status, message: h.state().message, hooks: h.hooks(), installs: h.installs(), record: existsSync(h.record) },
      { status: "error", message: busyMessage, hooks: 0, installs: 0, record: true });
    h.gone();
    await h.coordinator.retry();
    assert.deepEqual({ hooks: h.hooks(), installs: h.installs(), record: existsSync(h.record) }, { hooks: 1, installs: 1, record: false });
  });
}

test("Windows Restart refuses a cached installer from the wrong publisher before shutdown", async (t) => {
  const h = windowsRecovery(t);
  await h.coordinator.download();
  h.wrongPublisher();
  await h.coordinator.install();
  assert.deepEqual({ status: h.state().status, hooks: h.hooks(), installs: h.installs() },
    { status: "error", hooks: 0, installs: 0 });
  await h.coordinator.retry();
  assert.equal(h.downloads(), 2);
});

test("Windows Restart refuses a cached installer when the publisher configuration is missing", async (t) => {
  const h = windowsRecovery(t);
  await h.coordinator.download();
  h.updater.configOnDisk = undefined;
  await h.coordinator.install();
  assert.deepEqual({ status: h.state().status, hooks: h.hooks(), installs: h.installs() },
    { status: "error", hooks: 0, installs: 0 });
});

test("Windows Download leaves an unreadable earlier setup's cache alone", async (t) => {
  const h = windowsRecovery(t);
  h.leftover("123\n", `${unrelated}123\tMurage-Setup\t\r\n`);
  await h.coordinator.download();
  assert.deepEqual({ status: h.state().status, message: h.state().message, downloads: h.downloads(), record: existsSync(h.record) },
    { status: "error", message: busyMessage, downloads: 0, record: true });
  h.gone();
  await h.coordinator.retry();
  assert.equal(h.state().status, "downloaded");
});

test("Windows backup continuation leaves the pending setup alone before any download or shutdown", async (t) => {
  const h = windowsRecovery(t);
  const candidate = await captureUpdateCandidate(h.updater);
  let marked = 0, cleaned = 0;
  const resume = () => resumeBackedUpInstall({
    updater: h.coordinator, currentVersion: "1.0.0",
    backup: {
      pendingUpgrade: () => ({ phase: "return-pending", candidate }),
      verifyUpgrade: async () => {},
      markUpgradeInstallRequested: async () => { marked++; },
    },
    cleanup: async () => { cleaned++; },
  });
  h.leftover("12", `${unrelated}123\tMurage-Setup\t\r\n`);
  const result = await resume().then(value => value.status, () => "refused");
  assert.deepEqual({ result, marked, cleaned, installs: h.installs(), downloads: h.downloads(), record: existsSync(h.record) },
    { result: "refused", marked: 0, cleaned: 0, installs: 0, downloads: 0, record: true });
  h.gone();
  assert.equal((await resume()).status, "install-requested");
  assert.deepEqual({ marked, cleaned, installs: h.installs(), record: existsSync(h.record) },
    { marked: 1, cleaned: 1, installs: 1, record: false });
});

test("Windows backup continuation refuses a cached installer from the wrong publisher before shutdown", async (t) => {
  const h = windowsRecovery(t);
  const candidate = await captureUpdateCandidate(h.updater);
  let marked = 0, cleaned = 0;
  h.wrongPublisher();
  const result = await resumeBackedUpInstall({
    updater: h.coordinator, currentVersion: "1.0.0",
    backup: {
      pendingUpgrade: () => ({ phase: "return-pending", candidate }),
      verifyUpgrade: async () => {},
      markUpgradeInstallRequested: async () => { marked++; },
    },
    cleanup: async () => { cleaned++; },
  }).then(value => value.status, () => "refused");
  assert.deepEqual({ result, marked, cleaned, installs: h.installs() }, { result: "refused", marked: 0, cleaned: 0, installs: 0 });
});

for (const [label, rows, keep] of [["unreadable setup", `${unrelated}123\tMurage-Setup\t\r\n`, true], ["unrelated Windows process", unrelated, false]]) {
  test(`Windows paused ring handles the installer cache on ${label}`, async (t) => {
    const h = windowsRecovery(t, { admit: async () => ({ ok: false, reason: "paused" }) });
    await h.coordinator.download();
    h.leftover("", rows);
    await h.coordinator.install();
    assert.deepEqual({ message: h.state().message, installs: h.installs(), cache: existsSync(h.installer), record: existsSync(h.record) },
      { message: RING_PAUSED_MESSAGE, installs: 0, cache: keep, record: keep });
  });
}
