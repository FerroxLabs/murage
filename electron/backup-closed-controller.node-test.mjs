import {backupStartupDispatch} from "./backup-startup.mjs";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {chmodSync,existsSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,renameSync,statSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import {safeWipeSync} from "../server/testing/safe-wipe.mjs";
import {BackupCoordinator} from "../server/backup-coordinator.ts";
import {createClosedBackupController,closedControlDirectory} from "./backup-closed-controller.mjs";
import {assertClosedProfileBinding,closedInstallationIdentity,closedProfileEnvironment,parseClosedBackupArguments,readClosedBackupDescriptor} from "./backup-closed-profile.mjs";
import {readClosedBackupStage} from "./backup-closed-jobs.mjs";
import {closedVolumeProblem} from "./backup-closed-volume.mjs";
import {pathToFileURL} from "node:url";
import {createRequire,syncBuiltinESMExports} from "node:module";
import {createHash,randomUUID} from "node:crypto";
import {createBackupScheduleHost,forgetAttemptOfOlderVersion} from "./backup-schedule-host.mjs"; import {helpStepBacks} from "./previous-release.mjs";
import {launchClosedCapture,runBackupScheduleTrigger} from "../scripts/backup-schedule-trigger.ts";
// Closed backup is POSIX-only: win32 descriptors are refused (backup-closed-profile.mjs,
// backup-closed-jobs.mjs). These cases need real POSIX owner uids and mode bits,
// which NTFS does not have; they run on the macOS and Ubuntu CI legs.
const POSIX_ONLY=process.platform==="win32"&&"closed backup owner and mode checks are POSIX-only";

function fixture(t,{volume=()=>null}={}){
  const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),"murage-closed-controller-")));t.after(()=>safeWipeSync(root));
  const installation=path.join(root,"data"),userData=path.join(root,"user"),executable=path.join(root,"Murage"),triggerSource=path.join(root,"bundled-trigger.js");
  for(const dir of [installation,userData])mkdirSync(dir,{mode:0o700});
  writeFileSync(executable,"never execute this fixture",{mode:0o700});writeFileSync(triggerSource,"export const fixture=true;",{mode:0o600});
  const profile={version:1,platform:process.platform,owner:{uid:process.getuid()},requestedRoot:installation,userData,installation,installationIdentity:closedInstallationIdentity(installation),executable};
  let clock=Date.parse("2026-09-13T08:00:00Z");
  const coordinator=new BackupCoordinator({stateDirectory:closedControlDirectory(installation),now:()=>clock});let current=null,consent=true,installs=0,removes=0;
  const provider={supported:true,read:async()=>current,install:async job=>{installs++;current={jobId:job.jobId,owner:job.owner,files:job.files,registered:true,running:false};},remove:async()=>{assert.equal(coordinator.status().enabled,false);removes++;current=null;}};
  const controller=createClosedBackupController({profile:()=>profile,triggerSource,backupSupported:()=>true,provider,backup:()=>({internalStatus:()=>coordinator.status(),configure:async(rev,s)=>coordinator.configure(rev,s),changeClosed:async(rev,closedApp)=>coordinator.configure(rev,{...coordinator.status().schedule,closedApp})}),confirmInstall:async()=>consent,volumeProblem:()=>volume()});
  const stage=()=>{const control=closedControlDirectory(installation),pointer=JSON.parse(readFileSync(path.join(control,"closed-job-pointer.json")));return readClosedBackupStage(path.join(control,pointer.directory));};
  return{root,profile,provider,controller,coordinator,stage,now:()=>clock,setNow:value=>{clock=value;},installs:()=>installs,removes:()=>removes,setConsent:value=>{consent=value;},setCurrent:value=>{current=value;},getCurrent:()=>current};
}
test("S5 site 24 rebuilds an owned closed-backup job after a recorded data-root move",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);await f.controller.stage();await f.controller.install();
  const previous=f.profile.installation,next=path.join(f.root,"moved-data");
  renameSync(previous,next);
  writeFileSync(path.join(next,".murage-root.json"),JSON.stringify({schema:1,root:next,previous:[{root:previous,at:"2026-11-13T00:00:00Z",source:"start"}]}),{mode:0o600});
  Object.assign(f.profile,{requestedRoot:next,installation:next,installationIdentity:closedInstallationIdentity(next)});
  const result=await f.controller.restageForUpgrade();
  assert.equal(result.state,"installed");assert.equal(f.installs(),2);assert.equal(f.removes(),1);
  const control=closedControlDirectory(next),pointer=JSON.parse(readFileSync(path.join(control,"closed-job-pointer.json")));
  const current=readClosedBackupStage(path.join(control,pointer.directory));
  assert.equal(current.descriptor.requestedRoot,next);assert.equal(current.descriptor.installation,next);
  assert.ok(current.files.every(file=>!file.text.includes(previous)));
});
test("controller stages private stable trigger without registration and needs native confirmation/readback",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);assert.equal((await f.controller.status()).state,"unconfigured");assert.equal((await f.controller.stage()).state,"staged");assert.equal(f.installs(),0);
  const stage=f.stage();assert.ok(stage.descriptor.triggerEntry.startsWith(closedControlDirectory(f.profile.installation)));assert.match(path.basename(stage.descriptor.triggerEntry),/^closed-trigger-[a-f0-9]{64}\.mjs$/);
  assert.equal(JSON.stringify(await f.controller.status()).includes(f.root),false);
  f.setConsent(false);assert.equal((await f.controller.install()).cancelled,true);assert.equal(f.installs(),0);
  f.setConsent(true);assert.equal((await f.controller.install()).state,"installed");assert.equal(f.installs(),1);
  await f.controller.assertInvocation(stage.descriptor,stage.descriptorPath);
  await f.controller.install();assert.equal(f.installs(),1);
});
test("an upgrade re-stages the registered job onto the new trigger without asking again",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);
  await f.controller.stage();await f.controller.install();
  const before=f.stage();assert.equal(f.installs(),1);
  // The app is upgraded: the bundled trigger is now a different file.
  const upgraded="export const fixture='upgraded';";
  writeFileSync(path.join(f.root,"bundled-trigger.js"),upgraded,{mode:0o600});
  // Ordinary staging refuses a changed descriptor, which is why the job used
  // to keep running the previous version's trigger indefinitely.
  await assert.rejects(f.controller.stage());
  assert.equal(f.stage().descriptor.triggerSha256,before.descriptor.triggerSha256);
  // Nothing asks again: consent was given once and is not re-sought.
  f.setConsent(false);
  assert.equal((await f.controller.restageForUpgrade()).state,"installed");
  const after=f.stage();
  assert.notEqual(after.descriptor.triggerSha256,before.descriptor.triggerSha256);
  assert.equal(readFileSync(after.descriptor.triggerEntry,"utf8"),upgraded);
  // The superseded trigger is not left in the data folder.
  assert.equal(existsSync(before.descriptor.triggerEntry),false);
  // The job the system now holds is the new one.
  assert.equal(f.installs(),2);assert.equal(f.removes(),1);
  assert.deepEqual(f.getCurrent().files,after.files);
  await f.controller.assertInvocation(after.descriptor,after.descriptorPath);
  // Running it again with the same app changes nothing at all.
  assert.equal((await f.controller.restageForUpgrade()).state,"installed");
  assert.equal(f.installs(),2);assert.equal(f.removes(),1);
});
test("an upgrade re-stages a job that was prepared but never registered, and registers nothing",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);
  await f.controller.stage();const before=f.stage();
  writeFileSync(path.join(f.root,"bundled-trigger.js"),"export const fixture='second';",{mode:0o600});
  assert.equal((await f.controller.restageForUpgrade()).state,"staged");
  assert.notEqual(f.stage().descriptor.triggerSha256,before.descriptor.triggerSha256);
  assert.equal(f.installs(),0);assert.equal(f.removes(),0);
});
test("nothing staged is left alone by the upgrade re-stage",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);
  assert.equal((await f.controller.restageForUpgrade()).state,"unconfigured");
  assert.equal(f.installs(),0);
});
test("status names a data folder other accounts can write to instead of a generic refusal",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);chmodSync(f.profile.installation,0o775);
  assert.deepEqual(await f.controller.status(),{supported:true,closedApp:false,lastClosedResult:undefined,state:"unavailable",blocked:"data-folder-shared"});
  await assert.rejects(f.controller.stage());
  chmodSync(f.profile.installation,0o700);
  const status=await f.controller.status();assert.equal(status.state,"unconfigured");assert.equal("blocked" in status,false);
});
test("controller rejects changed registration/stage and disables before running removal is deferred",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);await f.controller.stage();await f.controller.install();
  f.setCurrent({...f.getCurrent(),running:true});assert.equal((await f.controller.disable()).state,"disabled-removal-pending");assert.equal(f.removes(),0);
  f.setCurrent({...f.getCurrent(),running:false,files:[{name:"foreign",text:"keep"}]});await assert.rejects(f.controller.assertInstalled());assert.equal((await f.controller.status()).state,"unavailable");
  const staged=f.stage();writeFileSync(path.join(staged.directory,staged.files[0].name),"changed",{mode:0o600});await assert.rejects(f.controller.stage());assert.equal(f.removes(),0);
});
test("real lightweight entry validates staged registration and same coordinator before due launch",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);await f.controller.stage();await f.controller.install();const staged=f.stage();let launches=0;
  const options={provider:f.provider,now:f.now,environment:{ELECTRON_RUN_AS_NODE:"1",TOKEN:"private",DISPLAY:":0"},launch:async invoke=>{launches++;assert.equal(invoke.env.ELECTRON_RUN_AS_NODE,undefined);assert.equal(invoke.env.TOKEN,undefined);return{status:"verified"};}};
  assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",staged.descriptorPath],options)).status,"disabled");assert.equal(launches,0);
  f.coordinator.configure(0,{enabled:true,closedApp:true,installationRef:"installation",destinationRef:"destination",recoveryRef:"recovery",timezone:"UTC",time:"09:00",catchupMs:60000,maxBytes:1000,maxDurationMs:1000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"}});
  f.setNow(Date.parse("2026-09-13T09:00:30Z"));
  assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",staged.descriptorPath],options)).status,"verified");assert.equal(launches,1);
  // Linux carries --no-sandbox last (AppImage AppRun); accepted only there.
  f.setNow(Date.parse("2026-09-14T09:00:30Z"));
  assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",staged.descriptorPath,"--no-sandbox"],options)).status,"verified");assert.equal(launches,2);
  for(const argv of [["--no-sandbox","--murage-backup-descriptor",staged.descriptorPath],["--murage-backup-descriptor",staged.descriptorPath,"--other"],["--murage-backup-descriptor",staged.descriptorPath,"--no-sandbox","--no-sandbox"]])assert.equal((await runBackupScheduleTrigger(argv,options)).status,"unavailable");
  assert.equal(launches,2);
  f.setCurrent({...f.getCurrent(),registered:false});assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",staged.descriptorPath],options)).status,"unavailable");assert.equal(launches,2);
});
test("capture launcher waits for actual close and accepts only bounded structured success",async()=>{
  const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>true;
  let resolved=false;const running=launchClosedCapture({executable:"never",args:[],env:{}},{spawnChild:()=>child}).then(value=>{resolved=true;return value;});
  child.stdout.emit("data",Buffer.from('{"type":"murage:closed-backup-result","status":"verified"}\n'));await Promise.resolve();assert.equal(resolved,false);
  child.emit("close",0);assert.deepEqual(await running,{status:"verified",confirmed:true});
});
test("capture launcher marks a launch that ends without its result line as unconfirmed",async()=>{
  const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>true;
  const running=launchClosedCapture({executable:"never",args:[],env:{}},{spawnChild:()=>child});
  child.emit("close",null,"SIGTRAP");assert.deepEqual(await running,{status:"needs-review",confirmed:false});
});
const dueFixture=t=>{const f=fixture(t);return f.controller.stage().then(()=>f.controller.install()).then(()=>{
  f.coordinator.configure(0,{enabled:true,closedApp:true,installationRef:"installation",destinationRef:"destination",recoveryRef:"recovery",timezone:"UTC",time:"09:00",catchupMs:60000,maxBytes:1000,maxDurationMs:1000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"}});
  f.setNow(Date.parse("2026-09-13T09:00:30Z"));return f;});};
test("a due closed backup whose launch dies without a result is recorded as needing review",{skip:POSIX_ONLY},async t=>{
  const f=await dueFixture(t),descriptor=f.stage().descriptorPath;
  const crashed=async()=>({status:"needs-review",confirmed:false});
  assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",descriptor],{provider:f.provider,now:f.now,environment:{DISPLAY:":0"},launch:crashed})).status,"needs-review");
  assert.deepEqual(f.coordinator.status().lastClosedResult,{status:"needs-review",reason:"capture-unconfirmed",at:f.now(),revision:1});
  // A capture that recorded its own result before dying keeps that result.
  f.setNow(f.now()+1000);
  const recordedThenDied=async()=>{f.coordinator.recordClosedResult({status:"verified"});return{status:"needs-review",confirmed:false};};
  await runBackupScheduleTrigger(["--murage-backup-descriptor",descriptor],{provider:f.provider,now:f.now,environment:{DISPLAY:":0"},launch:recordedThenDied});
  assert.equal(f.coordinator.status().lastClosedResult.status,"verified");
});
test("on Linux a due closed backup with no desktop session waits and says why instead of launching",{skip:POSIX_ONLY},async t=>{
  const f=await dueFixture(t),descriptor=f.stage().descriptorPath;let launches=0;
  const launch=async()=>{launches++;return{status:"verified",confirmed:true};};
  const run=environment=>runBackupScheduleTrigger(["--murage-backup-descriptor",descriptor],{provider:f.provider,now:f.now,environment,launch,platform:"linux"});
  assert.deepEqual(await run({HOME:"/home/me"}),{status:"unavailable"});assert.equal(launches,0);
  const first=f.coordinator.status().lastClosedResult;
  assert.deepEqual(first,{status:"unavailable",reason:"capability-unavailable",at:f.now(),revision:1});
  assert.equal(f.coordinator.status().lastAttempt,"closed");
  // Checked again while it waits: every run is counted, and the same result is told again with its own time.
  f.setNow(f.now()+20000);await run({HOME:"/home/me"});assert.deepEqual(f.coordinator.status().lastClosedResult,{...first,at:f.now()});
  assert.equal((await run({WAYLAND_DISPLAY:"wayland-0"})).status,"verified");assert.equal(launches,1);
  // Other platforms do not depend on these variables. The macOS volume check
  // reads real device ids, which on a Linux host with /tmp on its own tmpfs
  // (Ubuntu 26.04 runners) would name the fixture "another volume"; that check
  // has its own test, so it is held neutral here.
  assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",descriptor],{provider:f.provider,now:f.now,environment:{},launch,platform:"darwin",volumeProblem:()=>null})).status,"verified");
});

const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8"),parsed=ts.createSourceFile("main.mjs",main,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
function actualFunction(name){const found=parsed.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);assert.ok(found);return found.getText(parsed);}
test("actual closed finish waits for cleanup and exits once without recovery or relaunch",async()=>{
  const calls=[];let release;
  const traces=[];const context=vm.createContext({serverStopReason:{note(){}},closedTrace:stage=>traces.push(stage),desktopCleanupStage:"",closedBackupFinish:null,cleanupDesktopForExit:()=>new Promise(resolve=>{release=resolve;}),writeClosedBackupResult:status=>calls.push({type:"murage:closed-backup-result",status}),app:{exit:code=>calls.push(code)}});
  vm.runInContext(actualFunction("finishClosedBackup"),context);
  const first=context.finishClosedBackup({status:"verified"});assert.equal(context.finishClosedBackup({status:"unavailable"}),first);assert.deepEqual(calls,[]);release();await first;
  assert.deepEqual(calls,[{type:"murage:closed-backup-result",status:"verified"},0]);
  // A closed run leaves how far it got in its own log (stage names only).
  assert.deepEqual(traces,["finishing","cleaned up"]);
});
test("ordinary launch forks without waiting on the backup tool check; closed and upgrade paths still await it",()=>{
  const initialize=actualFunction("initializeBackupScheduleHost");
  assert.doesNotMatch(initialize.slice(0,initialize.indexOf('closedTrace("tool-checked")')),/await\s+requireDesktopBackupTool\(\)/,"the attestation is never awaited unconditionally");
  assert.match(initialize,/backupToolCheck=requireDesktopBackupTool\(\)\.then\(\(\)=>\{\},\(\)=>\{/,"the check starts at once and its rejection is handled");
  assert.match(initialize,/if\(closedBackupRequested\)await backupToolCheck;/,"the closed-app run still awaits it before reading the host");
  const start=main.slice(main.indexOf("const desktopStartup ="));
  const complete=start.indexOf("await backupScheduleHost.completeUpgrade");
  assert.ok(complete>0&&start.lastIndexOf("await backupToolCheck",complete)>start.lastIndexOf("install-requested",complete),"a pending upgrade awaits the check before completing");
  assert.ok(start.indexOf("await initializeBackupScheduleHost()")<start.indexOf('backupDispatch.route==="offline"'),"the armed-handoff check still reads a built host");
  // The armed-handoff block, up to its own return, waits for the tool before it resumes the backup.
  const armed=start.slice(start.indexOf('backupDispatch.route==="offline"'));
  assert.match(armed.slice(0,armed.indexOf("return;")),/desktopBackupTool\.waitReady\(\)[\s\S]*resumeOffline\(\)/,"the handoff path waits for the tool before resuming");
});
test("backup mode awaits the tool check before showing the recovery page",()=>{
  const show=main.lastIndexOf('showDesktopRecovery("BACKUP_REQUESTED")');
  assert.ok(show>0,"backup mode shows the recovery page");
  const before=main.slice(Math.max(0,show-300),show);
  assert.match(before,/await backupToolCheck/,"the recovery page reads the tool state once, so the check settles first");
});
test("actual startup fences closed invocation before normal writers and selected protected path precedes refs",async()=>{
  const start=main.slice(main.indexOf("const desktopStartup ="));assert.ok(start.indexOf("if(closedBackupRequested)")<start.indexOf("createServerConnections"));assert.ok(start.indexOf("if(closedBackupRequested)")<start.indexOf("migrateLegacyDataDirectory"));
  const initialize=actualFunction("initializeBackupScheduleHost");assert.ok(initialize.indexOf("CREDENTIALS_FILE=selectedProfile.credentialsFile")<initialize.indexOf("readProtected:"));assert.ok(initialize.includes("desktopDataOwner.utilityServerLeaseEnvironment()"));assert.ok(initialize.includes("assertInvocation(closedBackupDescriptor,closedBackupInvocation.descriptorPath)"));
  const second=main.slice(main.indexOf('app.on("second-instance"'),main.indexOf("// Packaged: the harness"));assert.ok(second.indexOf("CLOSED_DUE_FLAG")<second.indexOf("activateExistingWindow"));
  assert.ok(main.indexOf("parseClosedBackupArguments(process.argv.slice(1))")<main.indexOf("app.requestSingleInstanceLock()"));
  const declaration=parsed.statements.find(node=>ts.isVariableStatement(node)&&node.declarationList.declarations.some(value=>value.name.getText(parsed)==="desktopStartup"));assert.ok(declaration);
  const calls=[];
  const traced=[];
  const context=vm.createContext({process:{argv:["fixture-exe"]},backupStartupDispatch,cloudLive:{start(){},probeOnFocus(){}},takeLaunchCloudLink:async()=>false,closedTrace:stage=>traced.push(stage),desktopMark:()=>{},app:{whenReady:()=>Promise.resolve()},assertDesktopStartupActive:()=>{},closedBackupRequested:true,desktopRecoveryMode:false,
    acquireDesktopDataOwner:()=>calls.push("owner"),initializeNotifySurfaces:()=>{},initializeAttentionActions:()=>{},initializeSentinelHost:async()=>calls.push("sentinel"),initializeBackupScheduleHost:async()=>calls.push("host"),
    // A slow first tool check must not turn the closed-app run into "unavailable".
    desktopBackupTool:{waitReady:async()=>{calls.push("tool");}},
    backupScheduleHost:{reconcileStartup:()=>({blocked:false}),publishCommitted(){},runClosedDue:async()=>{calls.push("capture");return{status:"verified"};}},finishClosedBackup:result=>calls.push(result.status),
    createServerConnections:()=>assert.fail("normal startup must not run"),
  });
  vm.runInContext(declaration.getText(parsed),context);await vm.runInContext("desktopStartup",context);for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,["owner","sentinel","host","tool","capture","verified"]);assert.equal(context.desktopRecoveryMode,true);
  assert.deepEqual(traced,["ready","owner","host","run","result verified"]);
  let handler,focused=0;const secondStatement=parsed.statements.find(node=>node.getText(parsed).startsWith('app.on("second-instance"'));
  vm.runInNewContext(secondStatement.getText(parsed),{app:{on:(_event,callback)=>{handler=callback;}},CLOSED_DUE_FLAG:"--murage-backup-due",CLOSED_DESCRIPTOR_FLAG:"--murage-backup-descriptor",activateExistingWindow:()=>focused++});
  handler({},["fixture-exe","--murage-backup-due"]);assert.equal(focused,0);
});

// Backups while Murage is closed, from a volume a background job can't read
// (electron/backup-closed-volume.mjs): the job used to hang on its first read
// of the app's or the data folder's files until the 32-minute timeout.
test("a background job on a volume launchd can't read is refused, taken down, and a registered run ends at once",{skip:POSIX_ONLY},async t=>{
  let volume=null;
  const f=fixture(t,{volume:()=>volume});
  volume="app";
  assert.deepEqual({state:(await f.controller.status()).state,blocked:(await f.controller.status()).blocked},{state:"unavailable",blocked:"volume-app"});
  await assert.rejects(f.controller.stage(),/BACKUP_CLOSED_VOLUME_UNREADABLE/);assert.equal(f.installs(),0);
  // Registered while the app was on this Mac's own disk, then moved: the next
  // start takes the job down instead of leaving it to hang every day.
  volume=null;await f.controller.stage();await f.controller.install();assert.equal(f.installs(),1);
  volume="data";await assert.rejects(f.controller.install(),/BACKUP_CLOSED_VOLUME_UNREADABLE/);
  const after=await f.controller.restageForUpgrade();assert.equal(f.removes(),1);assert.equal(after.blocked,"volume-data");
  assert.equal(f.getCurrent(),null);
});
test("a due closed run whose app is on another volume ends without launching and says why",{skip:POSIX_ONLY},async t=>{
  const f=await dueFixture(t),descriptor=f.stage().descriptorPath;let launches=0;
  const launch=async()=>{launches++;return{status:"verified",confirmed:true};};
  const started=Date.now();
  const result=await runBackupScheduleTrigger(["--murage-backup-descriptor",descriptor],{provider:f.provider,now:f.now,environment:{DISPLAY:":0"},launch,volumeProblem:()=>"app"});
  assert.equal(result.status,"unavailable");assert.equal(launches,0);assert.ok(Date.now()-started<5000);
  assert.deepEqual(f.coordinator.status().lastClosedResult,{status:"unavailable",reason:"volume-unreadable",at:f.now(),revision:1});
  // With the default check and real volume facts, this Mac's own disk passes.
  assert.equal((await runBackupScheduleTrigger(["--murage-backup-descriptor",descriptor],{provider:f.provider,now:f.now,environment:{DISPLAY:":0"},launch})).status,"verified");assert.equal(launches,1);
});
test("a job whose command can't run is never reported installed, and says so",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);await f.controller.stage();
  // The native provider's proving run failed and it took the job down again.
  const install=f.provider.install;f.provider.install=async()=>{throw Object.assign(Error("won't run"),{code:"CLOSED_NATIVE_JOB_WONT_RUN"});};
  await assert.rejects(f.controller.install(),/BACKUP_CLOSED_JOB_WONT_RUN/);
  assert.deepEqual({state:(await f.controller.status()).state,blocked:(await f.controller.status()).blocked},{state:"staged",blocked:"job-wont-run"});
  // Ticking again once it can run clears it.
  f.provider.install=install;assert.equal((await f.controller.install()).state,"installed");assert.equal((await f.controller.status()).blocked,undefined);
  // A registered job whose last run failed (the app changed under it) is not "installed".
  f.setCurrent({...f.getCurrent(),failing:true});
  assert.deepEqual({state:(await f.controller.status()).state,blocked:(await f.controller.status()).blocked},{state:"staged",blocked:"job-wont-run"});
  await assert.rejects(f.controller.assertInstalled().then(stage=>f.provider.read(stage)).then(current=>{if(current.failing)throw Error("failing");}));
  // The next start rebuilds it, which proves it afresh.
  const before=f.installs();assert.equal((await f.controller.restageForUpgrade()).state,"installed");assert.equal(f.installs(),before+1);
});
test("status names an app file other accounts can change, with the file",{skip:POSIX_ONLY},async t=>{
  const f=fixture(t);chmodSync(f.profile.executable,0o775);
  assert.deepEqual(await f.controller.status(),{supported:true,closedApp:false,lastClosedResult:undefined,state:"unavailable",blocked:"app-file-shared",appFile:f.profile.executable});
  await assert.rejects(f.controller.stage());
  chmodSync(f.profile.executable,0o755);assert.equal((await f.controller.stage()).state,"staged");
});
// SWEEP-1210 SP15a (lane q1026-fix-platform3, MAIN-RULING :21823): on Linux the data folder can sit on a removable drive
// (closedVolumeProblem refuses that only on macOS). Plugged in again, the same folder at the same path answers a new device
// number, and on FAT/exFAT a new inode, so closedInstallationIdentity (path + dev + ino) changes. The closed job then refuses,
// as it must. One open of Murage registers it again and the next closed run backs up, with nothing for the owner to do.
// Each open runs main.mjs's own desktopStartup statement (an ordinary launch) with main.mjs's own initializeBackupScheduleHost,
// in a fresh vm, up to the first step after the backup host. Each closed capture the job launches runs main.mjs's own argument,
// descriptor and binding checks (main.mjs:248-251) and its closed desktopStartup path up to assertClosedStartup, which
// re-checks the binding and the registered job (assertInvocation). The real closed-app controller, profile, volume check,
// coordinator and schedule host (main's own createBackupScheduleHost options, runClosedDue and its admission) run; only
// Electron, the OS job registry, the credential store and the server's capture worker stand in (hostFixture).
// The re-plug is a remount: from then on every stat of the drive answers a new device number and, as on FAT/exFAT, new
// inodes; path, birth time and contents stay (as electron/backup-schedule-host.node-test.mjs replugged()).
const STARTUP_STOP="fixture: stop after the backup host";
async function desktop({root,installation,userData,executable,resources,provider,hostFixture,hosts},{invoke}={}){
  let finished;const result=new Promise(resolve=>{finished=resolve;});
  const companionSweeps=[],safeStorage={};
  let closed={closedBackupRequested:false,closedBackupInvocation:null,closedBackupDescriptor:null};
  if(invoke)try{const invocation=parseClosedBackupArguments(invoke.args),descriptor=readClosedBackupDescriptor(invocation.descriptorPath);assertClosedProfileBinding(descriptor);closedProfileEnvironment(invocation,descriptor,invoke.env);
    closed={closedBackupRequested:true,closedBackupInvocation:invocation,closedBackupDescriptor:descriptor};}catch{return{status:"unavailable"};}
  const context=vm.createContext({...closed,helpStepBacks,app:{isPackaged:true,getVersion:()=>"1.0.26",whenReady:()=>Promise.resolve(),getPath:name=>({userData,home:root,exe:executable})[name]},desktopDataOwner:null,closedTrace:()=>{},
    acquireDesktopDataOwner:()=>{context.desktopDataOwner={ownerPid:1,delegated:false,utilityServerLeaseEnvironment(){}};},initializeSentinelHost:async()=>{},browserNetworkConfiguration:null,takeLaunchCloudLink:async()=>false,
    cloudLive:{start(){}},desktopMark:()=>{},desktopUpdateLaunchPause:()=>({resume(){}}),BACKUP_MODE_ARGUMENT:"--murage-backup-mode",createServerConnections:()=>({}),BrowserWindow:null,session:null,
    Menu:{buildFromTemplate:()=>({items:[{}]}),getApplicationMenu:()=>null,setApplicationMenu(){}},initializeNotifySurfaces:()=>{throw Error(STARTUP_STOP);},backupStartupDispatch,finishClosedBackup:value=>finished(value),
    serverProc:null,ownedServerChildren:new Set(),credentialWrites:new Set(),companionStarts:new Set(),desktopUpdater:null,
    // every boot first stops a Companion sidecar a crashed launch left (37f325c181); not what this start is about
    reconcileCompanionOrphans:async()=>{},safeStorageSeal:()=>null,safeStorage:null,slog:()=>{},
    requireDesktopBackupTool:async()=>{},backupToolCheck:undefined,assertDesktopStartupActive:()=>{},ownedDesktopDataDir:()=>installation,tightenOwnedDirectory:()=>{},
    desktopRequestedDataDir:installation,restoredConnectionProfile:()=>null,CREDENTIALS_FILE:undefined,pathToFileURL,path,fs:{realpathSync},
    process:{platform:process.platform,pid:1,argv:["Murage","--murage-login"],getuid:()=>process.getuid(),env:{},resourcesPath:resources,execPath:executable},closedControlDirectory,restoreWindowOpenOnDisk:()=>false,sentinelHost:null,
    backupStopCommitted:()=>false,desktopRecoveryMode:false,announceLastBackupFailure:async()=>{},createNativeClosedBackupProvider:()=>provider,closedBackupController:null,createClosedBackupController,
    closedInstallationIdentity,closedVolumeProblem,assertClosedProfileBinding,desktopShutdownStarted:false,desktopBackupTool:{currentTool:()=>({}),status:()=>({checking:false}),waitReady:async()=>{}},backupScheduleHost:null,
    dialog:{showMessageBox:async()=>({response:1}),showOpenDialog:async()=>({canceled:true})},mainWindow:null,cleanupForBackupRestart:async()=>{},backupUnavailableReason:()=>null,
    forgetAttemptOfOlderVersion,
    createBackupScheduleHost:options=>{const host=createBackupScheduleHost({...options,...hostFixture});hosts.push(host);return host;},
    // Train 8 (37f325c1817): the ready callback stops crash-orphaned Companion sidecars before any startup route can return.
    safeStorage,safeStorageSeal:storage=>({storage}),slog:()=>{},reconcileCompanionOrphans:options=>{companionSweeps.push(options);}});
  const startup=parsed.statements.find(node=>ts.isVariableStatement(node)&&node.declarationList.declarations.some(value=>value.name.getText(parsed)==="desktopStartup")).getText(parsed);
  const started=new vm.Script(`${actualFunction("initializeBackupScheduleHost")};${startup};desktopStartup`,{importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER}).runInContext(context);
  if(invoke){await started;return await result;}
  await started.then(()=>assert.fail("an ordinary start goes past the backup host"),error=>assert.equal(error.message,STARTUP_STOP));
  assert.deepEqual(companionSweeps.map(sweep=>sweep.sidecarSeal.storage===safeStorage),[true],"an ordinary start stops a crashed launch's Companion sidecar once, before the backup host");
  await context.backupToolCheck;return context;
}
test("SP15a after the data folder's drive is plugged in again, one open of Murage registers the closed job again and the next closed run backs up",{skip:POSIX_ONLY},async t=>{
  const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),"murage-closed-replug-")));t.after(()=>safeWipeSync(root));
  const installation=path.join(root,"data"),userData=path.join(root,"user"),executable=path.join(root,"Murage"),resources=path.join(root,"resources");
  for(const dir of [installation,userData,resources,path.join(resources,"server")])mkdirSync(dir,{mode:0o700});
  writeFileSync(executable,"never execute this fixture",{mode:0o700});writeFileSync(path.join(resources,"package.json"),'{"type":"module"}');
  // main.mjs imports the coordinator from here; the fixture's only change is its clock.
  writeFileSync(path.join(resources,"server","backup-coordinator.js"),`import {BackupCoordinator as Real} from ${JSON.stringify(new URL("../server/backup-coordinator.ts",import.meta.url).href)};
export class BackupCoordinator extends Real{constructor(options){super({now:()=>globalThis[Symbol.for("sp15a-clock")],...options});}}`);
  writeFileSync(path.join(resources,"server","backup-schedule-trigger.js"),"export const fixture=true;",{mode:0o600});
  let current=null,installs=0,removes=0,clock=Date.parse("2026-09-13T08:00:00Z"),binding;globalThis[Symbol.for("sp15a-clock")]=clock;
  const destination=path.join(root,"archives"),keyFile=path.join(root,"recovery-key.txt"),key="# public key: age1"+"q".repeat(58)+"\nAGE-SECRET-KEY-1"+"A".repeat(60)+"\n",captures=[],hosts=[];
  mkdirSync(destination,{mode:0o700});writeFileSync(keyFile,key,{mode:0o600});t.after(()=>{for(const host of hosts)host.stopPolling();delete globalThis[Symbol.for("sp15a-clock")];});
  const setClock=value=>{clock=value;globalThis[Symbol.for("sp15a-clock")]=value;};
  // The credential store, the folder dialogs and the server's capture worker. A closed run never prepares or relaunches.
  const hostFixture={now:()=>clock,readProtected:async()=>binding,writeProtected:async(_key,value)=>{binding=value;},chooseDestination:async()=>destination,chooseKey:async()=>keyFile,confirmReferences:async()=>true,defaultDestination:()=>destination,backupFolderRefusal:()=>null,
    createRecoveryKey:async()=>assert.fail("fixture: the key exists"),discardRecoveryKey:async()=>{},rememberKeyFile(){},
    verifyEncrypted:undefined,relaunchBlocked:()=>null,elevated:()=>false,waitingNow:async()=>[],announceUnavailable(){},reportOutcome(){},reportProgress(){},reportWorkerProgress(){},reportCaptureFailure(){},firstRunChanged(){},recoveryKeyKnown:()=>true,
    prepare:async()=>assert.fail("fixture: no live handoff in this row"),relaunch:async()=>assert.fail("closed capture must exit without normal relaunch"),restartForBackup:()=>assert.fail("closed capture must not restart"),
    capture:async request=>{captures.push(clock);assert.equal(await request.readIdentity(),key);const bytes=Buffer.from("fictional immutable encrypted artifact");writeFileSync(request.output,bytes,{flag:"wx",mode:0o600});
      return{ok:true,operation:"backup-encrypted",path:request.output,sha256:createHash("sha256").update(bytes).digest("hex"),snapshotId:randomUUID(),coverage:{scope:"application-data",fullInstallation:false,credentialPolicy:"preserve-in-encrypted-fidelity"}};}};
  // The OS job registry (systemd user units): survives app restarts, never checks the schedule.
  const provider={supported:true,read:async()=>current,install:async job=>{installs++;current={jobId:job.jobId,owner:job.owner,files:job.files,registered:true,running:false};},remove:async()=>{removes++;current=null;}};
  const paths={root,installation,userData,executable,resources,provider,hostFixture,hosts};
  const staged=()=>{const control=closedControlDirectory(installation),pointer=JSON.parse(readFileSync(path.join(control,"closed-job-pointer.json")));return readClosedBackupStage(path.join(control,pointer.directory));};
  const run=async day=>{let launches=0;setClock(Date.parse(`2026-09-${day}T09:00:30Z`));
    const result=await runBackupScheduleTrigger(["--murage-backup-descriptor",staged().descriptorPath],{provider,now:()=>clock,environment:{DISPLAY:":0"},launch:async invoke=>{launches++;return desktop(paths,{invoke});}});
    return{status:result.status,launches};};
  const first=await desktop(paths);assert.equal(typeof first.closedBackupController?.restageForUpgrade,"function","an ordinary start builds the closed-app controller");
  await first.closedBackupController.stage();await first.closedBackupController.install();
  // Daily backups, closed app allowed, set up through the real schedule host the open desktop built.
  const refs=(await first.backupScheduleHost.selectReferences()).refs;
  await first.backupScheduleHost.configure(0,{enabled:true,timezone:"UTC",time:"09:00",catchupMs:60000,maxBytes:100000000,maxDurationMs:60000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"},preUpgrade:false,
    closedApp:true,installationRef:refs.installationRef,destinationRef:refs.destinationRef,recoveryRef:refs.recoveryRef,allowIdleRestart:true,allowClosedApp:true});first.backupScheduleHost.stopPolling();
  for(let attempt=0;attempt<100&&first.backupScheduleHost.isPreparing();attempt++)await new Promise(resolve=>setImmediate(resolve));
  const lastClosed=()=>new BackupCoordinator({stateDirectory:closedControlDirectory(installation)}).status().lastClosedResult;
  assert.deepEqual(await run(13),{status:"verified",launches:1},"control: the closed job backs up before the re-plug");
  assert.deepEqual({captures:captures.length,last:lastClosed()?.status},{captures:1,last:"verified"},"control: the real schedule host captured it");const recorded=lastClosed();
  const identity=closedInstallationIdentity(installation),born=statSync(installation).birthtimeMs;
  const remount=replug(root);t.after(()=>remount.restore());
  assert.deepEqual({changed:closedInstallationIdentity(installation)!==identity,born:statSync(installation).birthtimeMs},{changed:true,born},"fixture: the drive answers a new device number and inodes, birth time kept");
  // GUARD (base GREEN): the closed run refuses, records nothing and starts nothing while Murage is closed.
  assert.deepEqual(await run(14),{status:"unavailable",launches:0},"refused after the re-plug (fail closed)");
  assert.deepEqual({captures:captures.length,last:lastClosed()},{captures:1,last:recorded},"nothing is captured or recorded while the app is closed");
  assert.notEqual((await first.closedBackupController.status()).state,"installed","the Backups page never claims the job is fine before Murage re-registers it");
  // One open of Murage.
  setClock(Date.parse("2026-09-14T12:00:00Z"));
  const before={installs,removes},opened=await desktop(paths),shown=await opened.closedBackupController?.status()??{};
  assert.deepEqual({state:shown.state,blocked:shown.blocked,installs:installs-before.installs,removes:removes-before.removes},{state:"installed",blocked:undefined,installs:1,removes:1},"one open registers the closed job again, in place of the old one");
  assert.equal(staged().descriptor.installationIdentity,closedInstallationIdentity(installation),"the job is bound to the folder now plugged in");
  // The next closed run: main's closed admission, then the real schedule host's runClosedDue captures and verifies.
  assert.deepEqual({...await run(15),captures:captures.length,last:lastClosed()?.status,at:lastClosed()?.at},{status:"verified",launches:1,captures:2,last:"verified",at:Date.parse("2026-09-15T09:00:30Z")},"the next closed run backs up");
});
// A remount of the fixture's drive: every stat on the device holding root answers dev+1 and ino+1e6 from here on.
function replug(root){
  const fs=createRequire(import.meta.url)("node:fs"),saved={lstatSync:fs.lstatSync,statSync:fs.statSync,fstatSync:fs.fstatSync},dev=saved.statSync(root).dev;
  const moved=s=>{if(!s)return s;if(typeof s.dev==="bigint")return s.dev===BigInt(dev)?Object.assign(Object.create(Object.getPrototypeOf(s)),s,{dev:s.dev+1n,ino:s.ino+1000000n}):s;
    return s.dev===dev?Object.assign(Object.create(Object.getPrototypeOf(s)),s,{dev:dev+1,ino:s.ino+1e6}):s;};
  for(const name of Object.keys(saved))fs[name]=(...args)=>moved(saved[name](...args));
  syncBuiltinESMExports();
  return{restore(){Object.assign(fs,saved);syncBuiltinESMExports();}};
}

test("untouched daily schedule registers a closed job and Undo keeps daily backups on",async t=>{
  if(process.platform==="win32"){assert.equal((await import("./backup-closed-native.mjs")).createNativeClosedBackupProvider({home:tmpdir()}).supported,false);return;}
  const f=fixture(t);
  const schedule={enabled:true,installationRef:"i",destinationRef:"d",recoveryRef:"r",timezone:"UTC",time:"09:00",catchupMs:3600000,maxBytes:100000000,maxDurationMs:60000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"},preUpgrade:false};
  f.coordinator.configure(0,schedule);
  f.setConsent(false);
  await f.controller.applyDefault();
  assert.equal(f.installs(),1);
  assert.equal((await f.controller.status()).closedApp,true);
  f.provider.remove=async()=>{assert.equal(f.coordinator.status().schedule.closedApp,false);f.setCurrent(null);};
  await f.controller.undoDefault(f.coordinator.status().revision);
  assert.equal(f.coordinator.status().enabled,true);
  assert.equal(f.coordinator.status().schedule.closedApp,false);
  assert.equal(f.getCurrent(),null);
  await f.controller.restageForUpgrade();
  assert.equal(f.installs(),1);
});

for(const check of ["registration","file","catchup"])test("1.0.27 saved schedule keeps its missing Off and missed night "+check,async t=>{
  if(process.platform==="win32")return assert.equal((await import("./backup-closed-native.mjs")).createNativeClosedBackupProvider({home:tmpdir()}).supported,false);
  const f=fixture(t),control=closedControlDirectory(f.profile.installation);
  mkdirSync(control,{recursive:true,mode:0o700});
  const file=path.join(control,"backup-coordinator.json");
  // Saved by the 1.0.27 coordinator with closed backups unticked.
  const saved='{"version":1,"revision":1,"configuredAt":1789286400000,"schedule":{"enabled":true,"installationRef":"i","destinationRef":"d","recoveryRef":"r","timezone":"UTC","time":"09:00","catchupMs":3600000,"maxBytes":100000000,"maxDurationMs":60000,"selection":{"scope":"application-data","credentialPolicy":"preserve-in-encrypted-fidelity"},"preUpgrade":false},"seen":[],"watermark":0}';
  writeFileSync(file,saved,{mode:0o600});
  f.setNow(f.now()+3660000);
  await f.controller.restageForUpgrade();
  if(check==="registration")return assert.equal(f.installs(),0);
  if(check==="file")return assert.equal(readFileSync(file,"utf8"),saved);
  assert.equal((await f.coordinator.tick()).phase,"waiting-backup-mode");
});

test("Undo retries a failed removal on the next launch without turning daily backups off",async t=>{
  if(process.platform==="win32")return assert.equal((await import("./backup-closed-native.mjs")).createNativeClosedBackupProvider({home:tmpdir()}).supported,false);
  const f=fixture(t);
  f.coordinator.configure(0,{enabled:true,installationRef:"i",destinationRef:"d",recoveryRef:"r",timezone:"UTC",time:"09:00",catchupMs:3600000,maxBytes:100000000,maxDurationMs:60000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"},preUpgrade:false});
  await f.controller.applyDefault();
  f.provider.remove=async()=>{throw Error("busy");};
  assert.equal((await f.controller.undoDefault(f.coordinator.status().revision)).state,"disabled-removal-pending");
  const next=createClosedBackupController({profile:()=>f.profile,triggerSource:path.join(f.root,"bundled-trigger.js"),backupSupported:()=>true,provider:f.provider,backup:()=>({internalStatus:()=>f.coordinator.status()})});
  await next.restageForUpgrade();
  assert.equal((await next.status()).state,"disabled-removal-pending");
  f.provider.remove=async()=>f.setCurrent(null);
  await next.restageForUpgrade();
  assert.equal(f.getCurrent(),null);
  assert.equal(f.coordinator.status().enabled,true);
});
