// secret-scan: fixture (fake paths, policy test rows)
import {explicitBackupReturn} from "./backup-startup.mjs";
import assert from "node:assert/strict";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync,copyFileSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,statSync,truncateSync,writeFileSync } from "node:fs";
import { createRequire,syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { BackupCoordinator } from "../server/backup-coordinator.ts";
import { acquireDataDirLease } from "./data-dir-lease.mjs";
import { createBackupScheduleHost, firstRunWithoutHost, setUpBackupsRequest, skippedOutcomeLine } from "./backup-schedule-host.mjs";
import { backupRefusal } from "./backup-waiting.mjs";
import { backupFixture,testAgeKeys } from "../server/testing/backup-fixture.ts";
import { canonicalUpdateDescriptor } from "../shared/update-candidate.mjs";
import { backupAgePinForTarget } from "../shared/backup-age-pins.mjs";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";
import { prepareBackedUpInstall, resumeBackedUpInstall } from "./preupgrade-continuation.mjs";
import { captureFailureSentence } from "../shared/backup-capture-failure.mjs";
import { announceBackupFailure, backupFailureNotice, backupStopCommitted } from "./backup-failure-notice.mjs";
import { runOfflineBackup } from "./backup-offline-return.mjs";
import vm from "node:vm";
import { atomicWriteCount } from "../server/atomic.ts";
import { createInstallationRecoveryController } from "./installation-recovery-controller.mjs";
const digest=value=>createHash("sha256").update(value).digest("hex");
const fakeKey="# public key: age1"+"q".repeat(58)+"\nAGE-SECRET-KEY-1"+"A".repeat(60)+"\n";
const choices={enabled:true,timezone:"UTC",time:"09:00",catchupMs:86400000,maxBytes:100000000,maxDurationMs:60000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"},preUpgrade:false};
const scheduledAgeSkip=process.platform==="win32"
  ? process.env.MURAGE_TEST_REQUIRE_WIN_BACKUP_RT!=="1"&&"runs in the Windows standard-user backup gate"
  : !backupAgePinForTarget(process.platform,process.arch)&&"no pinned age build for this host";
async function scheduledAgeKeys(t,root){
  if(process.platform!=="win32")return testAgeKeys();
  const {windowsTools}=await import("../server/testing/backup-proof.mjs");
  const {setWindowsBackupRuntimeTestSeam}=await import("../server/installation-backup-encryption.ts");
  const {readWindowsTokenElevation}=await import("../server/windows-token-elevation.ts");
  const {generateAgeIdentity}=await import("./backup-recovery-key.mjs");
  assert.equal(readWindowsTokenElevation(),false,"the native backup helper requires a standard-user token");
  t.after(()=>setWindowsBackupRuntimeTestSeam(null));
  const ageExecutable=await windowsTools(realpathSync.native(root));
  const key=generateAgeIdentity();
  try{return{ageExecutable,identity:`# public key: ${key.recipient}\n${key.secret}\n`,recipient:key.recipient};}
  finally{key.dispose();}
}
function updateCandidate(version="9.0.0"){
  const sha512=Buffer.alloc(64,1).toString("base64"),candidate={schemaVersion:1,candidateId:"update-"+"0".repeat(64),version,platform:"darwin",arch:"arm64",artifacts:[{kind:"primary",sha512}],manifestDigests:[sha512]};
  return {...candidate,candidateId:"update-"+digest(canonicalUpdateDescriptor(candidate))};
}
function fixture(overrides={}){
  const root=mkdtempSync(path.join(tmpdir(),"murage-schedule-host-")),installation=path.join(root,"installation"),destination=path.join(root,"archives"),keyFile=path.join(root,"independent-key.txt");
  mkdirSync(installation);mkdirSync(destination);writeFileSync(keyFile,fakeKey,{mode:0o600});
  if(typeof overrides==="function")overrides=overrides({root,installation,destination,keyFile});
  // Settings L5: the harness marks a fresh data folder as owing the first-run
  // backup when setup starts there. setupOwed:false is a folder it never marked.
  if(overrides.setupOwed!==false)writeFileSync(path.join(installation,"setup-backup.json"),JSON.stringify({version:2,owed:true,ending:null,at:0}),{mode:0o600});
  let now=Date.parse("2026-09-13T08:00:00Z"),binding;
  const calls=[];const coordinator=()=>new BackupCoordinator({stateDirectory:path.join(root,"control"),now:()=>now});
  const host={coordinator:coordinator(),installation:()=>installation,now:()=>now,supported:()=>true,readProtected:async()=>binding,writeProtected:async(_key,value)=>{binding=value;},chooseDestination:async()=>destination,chooseKey:async()=>keyFile,confirmReferences:async()=>true,
    assertUpgradeAllowed:async()=>{},assertClosedAllowed:async()=>{},prepare:async()=>{calls.push("prepare");return async()=>calls.push("release");},cleanupIdle:async()=>calls.push("cleanup"),relaunch:async mode=>calls.push(mode),
    capture:async request=>{calls.push("capture");const identity=await request.readIdentity();assert.equal(identity===fakeKey,true);const bytes=Buffer.from("fictional immutable encrypted artifact");writeFileSync(request.output,bytes,{flag:"wx",mode:0o600});return{ok:true,operation:"backup-encrypted",path:request.output,sha256:digest(bytes),snapshotId:randomUUID(),coverage:{scope:"application-data",fullInstallation:false,credentialPolicy:"preserve-in-encrypted-fidelity"}};},...overrides};
  const create=(extra={})=>createBackupScheduleHost({...host,coordinator:coordinator(),...extra});const controller=create();
  return{root,installation,destination,keyFile,calls,host,controller,coordinator,create,setNow:value=>{now=value;},rotate:()=>{binding=JSON.stringify({...JSON.parse(binding),recipient:"changed"});},
    async enable(preUpgrade=false,closedApp=false,setUp=controller=>controller.selectReferences()){const status=await setUp(controller);await controller.configure(0,{...choices,preUpgrade,closedApp,...Object.fromEntries(["installationRef","destinationRef","recoveryRef"].map(key=>[key,status.refs[key]])),allowIdleRestart:true,allowClosedApp:closedApp});controller.stopPolling();for(let attempt=0;attempt<100&&controller.isPreparing();attempt++)await new Promise(resolve=>setImmediate(resolve));assert.equal(controller.isPreparing(),false,"initial tick must settle before fake-clock advance");},
    async arm(){await this.enable();now=Date.parse("2026-09-13T09:01:00Z");await controller.tick();},
    cleanup(){controller.stopPolling();safeWipeSync(root);}};
}
for (const action of ["daily", "prepared", "runNow", "requestUpgrade", "selectReferences", "setUpBackups", "resumeOffline", "verifyUpgrade", "configure", "runClosedDue"]) {
  test(`tool readiness on ${action} waits for verification before proceeding`, async () => {
    const f = fixture();
    try {
      const candidate = updateCandidate();
      if (action === "resumeOffline") await f.arm();
      else if (action === "verifyUpgrade") {
        await f.enable(true);
        await f.controller.requestUpgrade(candidate);
        await f.create().resumeOffline();
      } else if (action === "configure") await f.controller.selectReferences();
      else if (!["selectReferences", "setUpBackups"].includes(action)) {
        await f.enable(action === "requestUpgrade", action === "runClosedDue");
        f.setNow(Date.parse("2026-09-13T09:01:00Z"));
      }
      const gate = Promise.withResolvers();
      let ready = action === "prepared";
      const host = f.create({
        supported: () => ready, checking: () => !ready,
        ...(action === "prepared" && { prepare: async () => { ready = false; return async () => {}; } }), assertClosedStartup: async () => {},
        verifyEncrypted: async () => { await gate.promise; ready = true; },
      });
      const status = await host.status();
      const run = {
        daily: () => host.tick(), prepared: () => host.tick(), runNow: () => host.runNow(status.revision),
        requestUpgrade: () => host.requestUpgrade(candidate), verifyUpgrade: () => host.verifyUpgrade(candidate),
        selectReferences: () => host.selectReferences(), setUpBackups: () => host.setUpBackups({ existingKey: true }),
        resumeOffline: () => host.resumeOffline(), runClosedDue: () => host.runClosedDue(),
        configure: () => host.configure(0, { ...choices, preUpgrade: true, allowIdleRestart: true,
          ...Object.fromEntries(["installationRef", "destinationRef", "recoveryRef"].map(key => [key, status.refs[key]])) }),
      };
      const before = f.calls.slice();
      let settled = false;
      const result = run[action]().catch(error => ({ error: error.message })).finally(() => { settled = true; });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual({ settled, calls: f.calls }, { settled: false, calls: before });
      gate.resolve();
      const answer = await result;
      host.stopPolling();
      assert.equal(answer?.error ?? null, null);
      if (["daily", "prepared", "runNow", "requestUpgrade"].includes(action)) assert.equal(f.coordinator().status().phase, "handoff-armed");
      else if (action === "verifyUpgrade") assert.equal(answer.candidate.candidateId, candidate.candidateId);
      else if (["resumeOffline", "runClosedDue"].includes(action)) assert.ok(f.coordinator().status().lastVerified);
      else if (action === "configure") assert.equal(answer.enabled, true);
      else assert.ok(answer.refs);
    } finally { f.cleanup(); }
  });
}

test("failed readiness stays closed and a fresh runNow can try again", async () => {
  const f = fixture();
  try {
    await f.enable();
    let attempts = 0, ready = false;
    const host = f.create({ supported: () => ready, verifyEncrypted: async () => {
      if (++attempts === 1) throw Error("BACKUP_UNAVAILABLE");
      ready = true;
    } });
    const status = await host.status();
    assert.equal(attempts, 0);
    await assert.rejects(host.runNow(status.revision), /BACKUP_UNAVAILABLE/);
    assert.deepEqual({ attempts, calls: f.calls }, { attempts: 1, calls: [] });
    await host.runNow(status.revision);
    assert.deepEqual(f.calls, ["prepare", "cleanup", "backup"]);
  } finally { f.cleanup(); }
});

test("Stop during tool readiness keeps the armed backup from starting capture", async () => {
  const f = fixture();
  try {
    await f.arm();
    f.calls.length = 0;
    let ready = false;
    const host = f.create({ supported: () => ready, verifyEncrypted: async () => { host.noteStop(); ready = true; } });
    await host.resumeOffline().catch(() => {});
    assert.deepEqual({ ready, captured: f.calls.includes("capture"), verified: !!host.internalStatus().lastVerified }, { ready: true, captured: false, verified: false });
  } finally { f.cleanup(); }
});

test("destination permission failure keeps its named code through the host and coordinator",async()=>{
  const f=fixture();try{
    await f.arm();
    const host=f.create({capture:async()=>{throw Object.assign(new Error("BACKUP_FOLDER_NOT_WRITABLE"),{code:"BACKUP_FOLDER_NOT_WRITABLE"});}});
    await assert.rejects(host.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    const failure=f.coordinator().status().captureFailure;
    assert.equal(failure.code,"BACKUP_FOLDER_NOT_WRITABLE");
    assert.equal(failure.stage,"capture");
    assert.equal(captureFailureSentence(failure),"The last backup stopped while copying your workspace. Murage can't write a file the backup needs. Choose a backup folder you can write to, or fix the permissions on that folder and on the folder that holds Murage's data.");
  }finally{f.cleanup();}
});
test("HB: a schedule change carries its change id into the coordinator's own save, the host serves the log after a cursor, and a retry after the process died is answered once",async()=>{
  const f=fixture();try{const status=await f.controller.selectReferences();const schedule={...choices,...Object.fromEntries(["installationRef","destinationRef","recoveryRef"].map(key=>[key,status.refs[key]])),allowIdleRestart:true};
    assert.deepEqual(f.controller.changeLog(0),[]);
    await f.controller.configure(0,schedule,"change-one");f.controller.stopPolling();
    for(let attempt=0;attempt<100&&f.controller.isPreparing();attempt++)await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(f.controller.changeLog(0).map(r=>[r.changeId,r.revision]),[["change-one",1]]);
    assert.deepEqual(f.controller.changeLog(1),[]);
    // the host process died after the save: a new host over the same state answers the retry with its stored receipt, not BACKUP_SCHEDULE_CHANGED
    const reborn=f.create();await reborn.configure(0,schedule,"change-one");reborn.stopPolling();
    assert.equal(f.coordinator().status().revision,1);assert.equal(f.coordinator().changeReceipts().length,1);
    await assert.rejects(reborn.configure(0,schedule,"change-two"),/BACKUP_SCHEDULE_CHANGED/);reborn.stopPolling();
    // a replay changes nothing on the host either: no consent record is rewritten from the retried input, no first-run row is recorded
    let protectedWrites=0;const watched=f.create({writeProtected:async()=>{protectedWrites++;}});
    await watched.configure(0,{...schedule,allowClosedApp:true},"change-one");watched.stopPolling();
    assert.equal(protectedWrites,0);assert.equal(f.coordinator().status().revision,1);
    assert.throws(()=>f.controller.changeLog(-1),/INVALID_BACKUP_REQUEST/);
  }finally{f.cleanup();}
});
test("disabled selection never enables, exposes only labels/refs, and needs explicit consent",async()=>{
  const f=fixture();try{await f.controller.tick();assert.deepEqual(f.calls,[]);const s=await f.controller.selectReferences();assert.equal(s.enabled,false);const encoded=JSON.stringify(s);assert.equal(encoded.includes(f.root),false);assert.equal(encoded.includes("AGE-SECRET"),false);assert.equal(encoded.includes("age1"),false);
    await assert.rejects(f.controller.configure(0,{...choices,...s.refs}),/CONSENT/);assert.equal(f.coordinator().status().enabled,false);
  }finally{f.cleanup();}
});
test("1.0.12: the worker's notes become one timed log line per step and reach the window, and a broken window changes nothing",async()=>{
  const f=fixture();try{await f.arm();const lines=[],shown=[];
    const host=f.create({reportOutcome:line=>lines.push(line),reportWorkerProgress:note=>{shown.push(note.step);throw Error("window gone");},capture:async request=>{
      request.onProgress({step:"encrypt",elapsedMs:10,done:5,total:9});request.onProgress({step:"encrypt",elapsedMs:40,done:9,total:9});request.onProgress({step:"readback",elapsedMs:70});request.onProgress({step:"nonsense",elapsedMs:80});request.onProgress({step:"done",elapsedMs:100});
      return f.host.capture(request);}});
    assert.deepEqual(await host.resumeOffline(),{verified:true});
    const steps=lines.filter(line=>line.startsWith("backup step "));
    assert.equal(steps.length,2);
    assert.match(steps[0],/^backup step \{"job":"[^"]{1,8}","step":"encrypt","ms":60,"bytes":9\}$/);
    assert.match(steps[1],/^backup step \{"job":"[^"]{1,8}","step":"readback","ms":30\}$/);
    assert.deepEqual(shown,["encrypt","encrypt","readback","nonsense","done"]);
    assert.equal(lines.filter(line=>line.startsWith("backup local verified")).length,1);
  }finally{f.cleanup();}
});
test("a backup run logs one outcome line per step: started, local written, verified with bytes and how, and no paths",async()=>{
  const f=fixture();try{await f.arm();const lines=[];await f.create({reportOutcome:line=>lines.push(line)}).resumeOffline();
    assert.equal(lines.length,4);assert.match(lines[0],/^backup started \{"job":"[^"]{1,8}","closed":false\}$/);assert.match(lines[1],/^backup budget \{"job":"[^"]{1,8}","ms":\d+,"stored":\d+\}$/);assert.match(lines[2],/^backup local written \{"job":"[^"]{1,8}","bytes":\d+\}$/);assert.match(lines[3],/^backup local verified \{"job":"[^"]{1,8}","bytes":\d+,"how":"file re-read and its sha256 matched/);
    for(const line of lines){assert.doesNotMatch(line,/[\\/]/);assert.doesNotMatch(line,/\/Users\/|\.age|recipient|identity/i);}
  }finally{f.cleanup();}
});
test("a backup that left a stray file out completes verified and logs one skipped line naming it, never a path inside a folder",async()=>{
  // Sean 2026-10-23: config.json.bak-20260918-openaicompat stopped his first backup, and the log was the only place it showed.
  const f=fixture();try{await f.arm();const lines=[];
    const skipped={count:3,items:[{path:"config.json.bak-20260918-openaicompat",reason:"unrecognised"},{path:"workspaces/bot/site/node_modules",reason:"rebuildable"},{path:"x",reason:"__proto__"}]};
    const capture=async request=>({...await f.host.capture(request),skipped});
    await f.create({capture,reportOutcome:line=>lines.push(line)}).resumeOffline();
    assert.equal(f.coordinator().status().phase,"return-pending");
    assert.equal(lines.length,5);assert.match(lines[3],/^backup local verified /);
    assert.equal(lines.filter(line=>line.startsWith("backup skipped ")).length,1);
    const logged=JSON.parse(lines[4].slice("backup skipped ".length));
    assert.deepEqual(logged,{job:logged.job,count:3,reasons:{unrecognised:1,rebuildable:1},names:["config.json.bak-20260918-openaicompat"]});
    assert.match(logged.job,/^[^"]{1,8}$/);assert.doesNotMatch(lines[4],/workspaces|node_modules|[\\]/);
  }finally{f.cleanup();}
});
test("a database object that Murage did not make is named in the skipped line; a conversation's ids and odd names are not",async()=>{
  // GitHub #50: the recovery worker's own output never reaches the log, so this line is where the name is found.
  const f=fixture();try{await f.arm();const lines=[];
    const skipped={count:5,items:[{path:"messages.db/conversation thread-1/message row-1",reason:"unreadable"},{path:"messages.db/table fixture_notes",reason:"unrecognised"},{path:"messages.db/trigger (unnamed)",reason:"unrecognised"},{path:"messages.db/table a/b",reason:"unrecognised"},{path:"messages.db/index fixture_index",reason:"unrecognised"}]};
    const capture=async request=>({...await f.host.capture(request),skipped});
    await f.create({capture,reportOutcome:line=>lines.push(line)}).resumeOffline();
    const logged=JSON.parse(lines.find(line=>line.startsWith("backup skipped ")).slice("backup skipped ".length));
    assert.deepEqual(logged,{job:logged.job,count:5,reasons:{unreadable:1,unrecognised:4},names:["messages.db/table fixture_notes","messages.db/trigger (unnamed)","messages.db/index fixture_index"]});
  }finally{f.cleanup();}
});
test("an ordinary skipped file name keeps 120 characters in the log; a database object keeps its whole name",()=>{
  const object=`messages.db/trigger ${"t".repeat(128)}`;
  const line=skippedOutcomeLine("job",{count:2,items:[{path:"f".repeat(150),reason:"unrecognised"},{path:object,reason:"unrecognised"}]});
  assert.deepEqual(JSON.parse(line.slice("backup skipped ".length)).names,["f".repeat(120),object]);
});
test("two owners complete armed restart, verified receipt then normal return without replay",async()=>{
  const f=fixture();try{await f.arm();assert.equal(f.coordinator().status().phase,"handoff-armed");assert.deepEqual(f.calls,["prepare","cleanup","backup"]);const next=f.create();await next.resumeOffline();assert.equal(f.coordinator().status().phase,"return-pending");assert.deepEqual(f.calls,["prepare","cleanup","backup","capture","normal"]);const last=f.create();last.completeReturn();await last.tick();assert.equal(f.coordinator().status().phase,"returned");assert.equal(f.calls.filter(x=>x==="capture").length,1);assert.equal(f.coordinator().status().lastVerified.destinationRef,(await last.status()).refs.destinationRef);
  }finally{f.cleanup();}
});
const failureMarkerFile=f=>path.join(f.root,"control","backup-handoff-failure.json");
// Run the actual recovery retry callback with fixture dependencies, without
// loading Electron or starting the app. Render its controller response using
// the page's own renderer and messages against a tiny document double.
function recoveryReturn(host,onReturn){
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const recovery=main.slice(main.indexOf("function showDesktopRecovery("));
  const callback=/retry: (async \(\) => \{[\s\S]*?\n    \}),/.exec(recovery);
  assert.ok(callback,"the recovery window must supply its Return callback");
  const retry=vm.runInNewContext(`(${callback[1]})`,{explicitBackupReturn,backupScheduleHost:host,returnToWorkspaceAfterBackup:Object.assign(async options=>{options?.prepare?.();return onReturn();},{retry:options=>{options?.prepare?.();return onReturn();}}),returnAuthority:{userQuitRequested:false},descriptor:{updatePause:false},updateRequester:false});
  const controller=createInstallationRecoveryController({isTrustedSender:()=>true,isAvailable:()=>true,retry});
  const elements=new Map();
  const context={document:{documentElement:{dataset:{}},querySelectorAll:()=>[],getElementById:id=>{
    if(!elements.has(id))elements.set(id,{dataset:{},focus(){assert.equal(id,"page-heading");}});return elements.get(id);
  }}};
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL("./recovery/messages.js",import.meta.url),"utf8"),context);
  const renderer=readFileSync(new URL("./recovery/renderer.js",import.meta.url),"utf8");
  vm.runInContext(renderer.slice(0,renderer.indexOf("async function action(")),context);
  return async()=>{
    const state=await controller.handle({}, {action:"retry"});
    context.response={...state,context:{backupMode:true}};
    vm.runInContext("render(response)",context);
    return {state,sentence:elements.get("error").textContent,hidden:elements.get("error").hidden};
  };
}
test("an armed failure marker survives log growth and blocks replay with or without a saved diagnostic",async()=>{
  for(const noteSaved of [false,true]){
    const f=fixture();try{
      await f.arm();const coordinator=f.coordinator(),job=coordinator.status().job;
      const cannotSave=()=>{throw Error("BACKUP_STATE_UNWRITABLE");};
      coordinator.save=cannotSave;if(!noteSaved)coordinator.recordCaptureFailure=cannotSave;
      const failHandoff=coordinator.failHandoff.bind(coordinator);
      let markerAtRetirement;
      coordinator.failHandoff=id=>{
        markerAtRetirement=JSON.parse(readFileSync(failureMarkerFile(f),"utf8"));
        return failHandoff(id);
      };
      let shown=0,destroyed=0,returns=0;
      const open=async host=>{
        let failure,displayed;
        const outcome=await runOfflineBackup({
          run:()=>host.resumeOffline().catch(error=>{failure=error;throw error;}),
          abandon:()=>host.abandonOffline(),shutdownStarted:()=>false,
          returnToWorkspace:async()=>{returns++;},
          showBackupMode:()=>{shown++;displayed=host.internalStatus().captureFailure;},
          destroyProgress:()=>{destroyed++;},
        });
        assert.equal(failure?.message,"BACKUP_SCHEDULE_REVIEW_REQUIRED");
        assert.deepEqual(displayed,{stage:"claim",code:"UNKNOWN_CAPTURE_FAILURE"});
        assert.equal(returns,0);return outcome;
      };
      const host=f.create({coordinator});
      assert.equal(await open(host),"backup-mode");
      assert.deepEqual(markerAtRetirement,{job:job.id,handoff:job.handoff.id,stage:"claim",code:"UNKNOWN_CAPTURE_FAILURE"});
      assert.equal(f.coordinator().status().phase,"handoff-armed");
      assert.equal((await host.status()).error,"BACKUP_SCHEDULE_REVIEW_REQUIRED");
      assert.equal(atomicWriteCount(failureMarkerFile(f)),1,"marker uses the existing atomic writer");
      if(process.platform!=="win32")assert.equal(statSync(failureMarkerFile(f)).mode&0o777,0o600);
      appendFileSync(path.join(f.root,"server.log"),"unrelated output\n".repeat(20000));
      const nextCoordinator=f.coordinator();nextCoordinator.save=cannotSave;
      if(!noteSaved)nextCoordinator.recordCaptureFailure=cannotSave;
      assert.equal(await open(f.create({coordinator:nextCoordinator})),"backup-mode");
      assert.equal(atomicWriteCount(failureMarkerFile(f)),1,"next open must not capture or replace the marker");
      assert.deepEqual(f.calls,["prepare","cleanup","backup"]);
      assert.equal(shown,2);assert.equal(destroyed,2);
    }finally{f.cleanup();}
  }
});
for(const preUpgrade of [false,true])test(`Return keeps Backup mode and explains blocked state saves, then reaches the workspace when saves recover (${preUpgrade?"pre-update":"ordinary"})`,async()=>{
  const f=fixture();try{
    if(preUpgrade){
      await f.enable(true);assert.equal((await f.controller.requestUpgrade(updateCandidate())).status,"deferred");
      assert.equal(f.controller.pendingUpgrade().phase,"handoff-armed");
    }else await f.arm();
    const coordinator=f.coordinator(),save=coordinator.save.bind(coordinator);
    coordinator.save=()=>{throw Error("BACKUP_STATE_UNWRITABLE");};
    const host=f.create({coordinator});await assert.rejects(host.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    let returns=0,workspace=false;
    const pressReturn=recoveryReturn(host,async()=>{
      returns++;
      const next=f.create();
      // Restart skips both the armed backup and pending update recovery branches.
      assert.notEqual(next.internalStatus().phase,"handoff-armed");
      assert.equal(next.pendingUpgrade(),null);
      assert.deepEqual(await resumeBackedUpInstall({backup:next}),{status:"none"});
      next.completeReturn();await next.tick();workspace=true;
      const status=await next.status();
      assert.equal(status.phase,"needs-review");assert.equal(status.reviewReason,"capture-unconfirmed");
      assert.deepEqual(status.captureFailure,{stage:"claim",code:"UNKNOWN_CAPTURE_FAILURE"});
    });
    for(let attempt=0;attempt<2;attempt++){
      const response=await pressReturn();
      assert.equal(response.state.error,"BACKUP_STATE_SAVE_FAILED");
      assert.equal(response.state.busy,false);assert.equal(response.hidden,false);
      assert.equal(response.sentence,"Murage could not save its backup state. Check available disk space and folder permissions, then choose Return to workspace again.");
      assert.doesNotMatch(response.sentence,/—|\b(?:safe|unsafe|safety)\b/i);
      assert.equal(returns,0);assert.equal(workspace,false);
      assert.equal(coordinator.status().phase,"handoff-armed");
    }
    coordinator.save=save;
    const response=await pressReturn();assert.equal(response.state.error,null);assert.equal(response.hidden,true);
    assert.equal(returns,1);assert.equal(workspace,true);
    assert.equal(coordinator.status().phase,"needs-review");
    assert.deepEqual(coordinator.status().captureFailure,{stage:"claim",code:"UNKNOWN_CAPTURE_FAILURE"});
    assert.equal(f.calls.includes("capture"),false);
    await host.clearReview(host.internalStatus().revision);
    assert.throws(()=>statSync(failureMarkerFile(f)),{code:"ENOENT"});
  }finally{f.cleanup();}
});
test("marker write failure keeps Backup mode and lastError, and Return still requires a saved retirement",async()=>{
  const f=fixture();try{
    await f.arm();const coordinator=f.coordinator(),save=coordinator.save.bind(coordinator);
    const cannotSave=()=>{throw Error("BACKUP_STATE_UNWRITABLE");};
    coordinator.save=cannotSave;coordinator.recordCaptureFailure=cannotSave;coordinator.recordHandoffFailure=cannotSave;
    const host=f.create({coordinator});let shown=false,returns=0;
    assert.equal(await runOfflineBackup({run:()=>host.resumeOffline(),abandon:()=>host.abandonOffline(),shutdownStarted:()=>false,
      returnToWorkspace:async()=>{returns++;},showBackupMode:()=>{shown=true;},destroyProgress:()=>{}}),"backup-mode");
    assert.equal(shown,true);assert.equal(returns,0);
    assert.equal(host.internalStatus().captureFailure,undefined);
    assert.equal(host.internalStatus().error,"BACKUP_SCHEDULE_REVIEW_REQUIRED");
    assert.throws(()=>statSync(failureMarkerFile(f)),{code:"ENOENT"});
    const pressReturn=recoveryReturn(host,async()=>{returns++;});
    assert.equal((await pressReturn()).state.error,"BACKUP_STATE_SAVE_FAILED");assert.equal(returns,0);
    coordinator.save=save;
    assert.equal((await pressReturn()).state.error,null);assert.equal(returns,1);
    assert.equal(coordinator.status().phase,"needs-review");
  }finally{f.cleanup();}
});
test("offline-claimed and late capture failures retain their marker through review and Clear review removes it",async()=>{
  for(const stage of ["claim","artifact-readback","receipt-commit"]){
    const f=fixture();try{
      await f.arm();const coordinator=f.coordinator();
      const cannotSave=()=>{throw Error("BACKUP_STATE_UNWRITABLE");};
      const blockSaves=()=>{coordinator.save=cannotSave;coordinator.recordCaptureFailure=cannotSave;};
      if(stage==="claim"){
        const claim=coordinator.claimHandoff.bind(coordinator);
        coordinator.claimHandoff=(...args)=>{const result=claim(...args);blockSaves();return result;};
      }
      const host=f.create({coordinator,capture:async request=>{
        const result=await f.host.capture(request);blockSaves();
        return stage==="artifact-readback"?{...result,sha256:"0".repeat(64)}:result;
      }});
      await assert.rejects(host.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
      const failure={stage,code:stage==="artifact-readback"?"BACKUP_RECEIPT_MISMATCH":"UNKNOWN_CAPTURE_FAILURE"};
      assert.equal(f.coordinator().status().phase,stage==="claim"?"offline-claimed":"capturing");
      assert.equal((await host.status()).error,"BACKUP_SCHEDULE_REVIEW_REQUIRED");
      assert.deepEqual(host.internalStatus().captureFailure,failure);
      const reopened=f.create();await reopened.tick();
      assert.equal(reopened.internalStatus().phase,"needs-review");
      assert.deepEqual((await reopened.status()).captureFailure,failure);
      assert.deepEqual(backupFailureNotice(reopened.internalStatus(),null).body,{action:"report",...failure,notify:true,next:"paused"});
      await reopened.tick();assert.equal(f.calls.filter(call=>call==="capture").length,stage==="claim"?0:1);
      assert.equal(f.calls.filter(call=>call==="normal").length,1);
      await reopened.clearReview(reopened.internalStatus().revision);
      assert.equal(reopened.internalStatus().captureFailure,undefined);
      assert.throws(()=>statSync(failureMarkerFile(f)),{code:"ENOENT"});
    }finally{f.cleanup();}
  }
});
test("markers bind job, handoff and finite diagnostic; forged multiline logs cannot cancel a successful backup",async()=>{
  const f=fixture();try{
    await f.arm();const job=f.coordinator().status().job,host=f.create();
    const marker={job:job.id,handoff:job.handoff.id,stage:"capture",code:"BACKUP_FILE_IN_USE"};
    for(const invalid of [{...marker,job:"0".repeat(64)},{...marker,handoff:randomUUID()},{...marker,stage:"unlisted"},{...marker,code:"unlisted"},{...marker,path:"extra"}]){
      writeFileSync(failureMarkerFile(f),JSON.stringify(invalid),{mode:0o600});
      assert.equal(host.internalStatus().captureFailure,undefined);
    }
    writeFileSync(failureMarkerFile(f),"{broken",{mode:0o600});assert.equal(host.internalStatus().captureFailure,undefined);
    rmSync(failureMarkerFile(f));
    const forged=`[2026-09-13T09:01:00.000Z] [out] ordinary output\n[2026-09-13T09:01:00.000Z] backup capture failed ${JSON.stringify(marker)}\n`;
    writeFileSync(path.join(f.root,"server.log"),forged);
    // Supplying the old hook also has no authority, even with a matching line.
    const next=f.create({readCaptureFailureLog:()=>forged});
    assert.equal(next.internalStatus().captureFailure,undefined);
    await next.resumeOffline();assert.equal(next.internalStatus().phase,"return-pending");
    f.coordinator().recordHandoffFailure(marker);
    assert.equal(next.internalStatus().captureFailure,undefined);
    next.completeReturn();assert.throws(()=>statSync(failureMarkerFile(f)),{code:"ENOENT"});
    f.coordinator().recordHandoffFailure(marker);
    assert.equal(next.internalStatus().captureFailure,undefined,"completed jobs must not inherit a marker");
    assert.deepEqual(f.calls,["prepare","cleanup","backup","capture","normal"]);
  }finally{f.cleanup();}
});
test("the worker may report the archive in another spelling of the same path, never another path",async()=>{
  // The recovery worker canonicalizes paths, which on Windows lowercases them.
  const spelled=output=>output.toLowerCase();
  const f=fixture(({destination})=>({capture:async request=>{const bytes=Buffer.from("fictional encrypted artifact");writeFileSync(request.output,bytes,{flag:"wx",mode:0o600});
    return{ok:true,operation:"backup-encrypted",path:spelled(request.output),sha256:digest(bytes),snapshotId:randomUUID(),coverage:{scope:"application-data",fullInstallation:false,credentialPolicy:"preserve-in-encrypted-fidelity"}};}}));
  try{
    await f.arm();const output=path.join(f.destination,f.coordinator().status().job.id+".age");
    const sameSpelling=process.platform==="win32"||spelled(output)===output;
    if(sameSpelling)await f.create().resumeOffline();
    else await assert.rejects(f.create().resumeOffline(),/REVIEW_REQUIRED/);
    assert.equal(f.coordinator().status().phase,sameSpelling?"return-pending":"needs-review");
  }finally{f.cleanup();}
});
test("busy admission never closes work; failed cleanup releases only its prepared claim",async()=>{
  for(const phase of ["busy","cleanup"]){const f=fixture(phase==="busy"?{prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}}:{cleanupIdle:async()=>{throw Error("cleanup unconfirmed");}});try{await f.arm();assert.equal(f.calls.includes("backup"),false);assert.equal(f.calls.includes("capture"),false);assert.equal(f.calls.includes("release"),phase==="cleanup");assert.equal(f.coordinator().status().phase,phase==="busy"?"waiting-backup-mode":"needs-review");}finally{f.cleanup();}}
});
test("remote artifact resolver uses only current verified host receipt and never recaptures",async()=>{
  const f=fixture();try{
    assert.equal(await f.controller.latestVerifiedArtifact(),null);
    await f.arm();await assert.rejects(f.controller.latestVerifiedArtifact(),/BUSY/);
    const resumed=f.create();await resumed.resumeOffline();resumed.completeReturn();
    const selected=await resumed.latestVerifiedArtifact();assert.equal(selected.receipt.jobId,f.coordinator().status().lastVerified.jobId);
    assert.equal(selected.archivePath,path.join(realpathSync.native(f.destination),selected.receipt.jobId+".age"));
    // Uploading existing ciphertext does not need the private decryption key.
    writeFileSync(f.keyFile,"unavailable private key");assert.deepEqual(await resumed.latestVerifiedArtifact(),selected);
    assert.equal(f.calls.filter(call=>call==="capture").length,1);
    writeFileSync(selected.archivePath,"tampered");await assert.rejects(resumed.latestVerifiedArtifact(),/RECEIPT_MISMATCH/);
  }finally{f.cleanup();}
});
test("remote artifact resolver refuses a replaced destination even with copied ciphertext",async()=>{
  const f=fixture();try{
    await f.arm();const resumed=f.create();await resumed.resumeOffline();resumed.completeReturn();const selected=await resumed.latestVerifiedArtifact();
    renameSync(f.destination,f.destination+"-original");mkdirSync(f.destination);copyFileSync(path.join(f.destination+"-original",path.basename(selected.archivePath)),selected.archivePath);
    await assert.rejects(resumed.latestVerifiedArtifact(),/REFERENCE_CHANGED/);assert.equal(f.calls.filter(call=>call==="capture").length,1);
    assert.equal(digest(readFileSync(path.join(f.destination+"-original",path.basename(selected.archivePath)))),selected.receipt.sha256);
  }finally{f.cleanup();}
});
test("expired, rotated, unavailable and replaced key references refuse unattended capture",async()=>{
  for(const mode of ["expired","rotated","unavailable","key","destination"]){const f=fixture();try{await f.arm();if(mode==="expired")f.setNow(Date.parse("2026-09-13T10:00:00Z"));if(mode==="rotated")f.rotate();if(mode==="key")writeFileSync(f.keyFile,"changed");if(mode==="destination"){renameSync(f.destination,f.destination+"-original");mkdirSync(f.destination);}const next=f.create(mode==="unavailable"?{readProtected:async()=>{throw Error("locked");}}:{});await assert.rejects(next.resumeOffline(),/REVIEW_REQUIRED/);assert.equal(f.calls.includes("capture"),false);assert.equal(f.coordinator().status().phase,"needs-review");}finally{f.cleanup();}}
});
test("duplicate resume cannot replace an in-flight claim or cause a second capture",async()=>{
  const f=fixture();let finish,running;try{await f.arm();const first=f.create({capture:async request=>{await new Promise(resolve=>{finish=resolve;});return f.host.capture(request);}});running=first.resumeOffline();void running.catch(()=>{});for(let attempt=0;attempt<100&&!finish;attempt++)await new Promise(resolve=>setImmediate(resolve));assert.equal(typeof finish,"function","capture must begin before duplicate attempt");assert.equal(f.coordinator().status().phase,"capturing");await assert.rejects(f.create().resumeOffline());assert.equal(f.coordinator().status().phase,"capturing");finish();await running;assert.equal(f.calls.filter(x=>x==="capture").length,1);}finally{finish?.();await running?.catch(()=>{});f.cleanup();}
});
test("mismatched result and unknown crash are not replayed; failed verified return does not recapture",async()=>{
  for(const mode of ["mismatch","crash","return"]){const f=fixture();try{await f.arm();const next=f.create({capture:async request=>{if(mode==="crash")throw Error("unknown worker exit");const result=await f.host.capture(request);return mode==="mismatch"?{...result,sha256:"0".repeat(64)}:result;},relaunch:async()=>{throw Error("return failed");}});await assert.rejects(next.resumeOffline());assert.equal(f.coordinator().status().phase,mode==="return"?"return-pending":"needs-review");const restarted=f.create();if(mode==="return")restarted.completeReturn();await restarted.tick();assert.equal(f.calls.filter(x=>x==="capture").length,mode==="crash"?0:1);}finally{f.cleanup();}}
});
test("prepared and capturing crash states need review, never acquire new capture authority",async()=>{
  for(const phase of ["handoff-prepared","offline-claimed","capturing"]){const f=fixture();try{await f.arm();const file=path.join(f.root,"control","backup-coordinator.json"),saved=JSON.parse(readFileSync(file));saved.job.phase=phase;writeFileSync(file,JSON.stringify(saved));await f.create().tick();assert.equal(f.coordinator().status().phase,"needs-review");assert.equal(f.calls.includes("capture"),false);}finally{f.cleanup();}}
});
test("native references are serialized and cancellation does not persist or start work",async()=>{
  let resolve;const f=fixture({chooseDestination:()=>new Promise(done=>{resolve=done;})});try{const selecting=f.controller.selectReferences();await assert.rejects(f.controller.selectReferences(),/BUSY/);resolve(null);assert.deepEqual(await selecting,{cancelled:true});assert.equal((await f.controller.status()).refs,undefined);assert.deepEqual(f.calls,[]);}finally{f.cleanup();}
});
// Windows hands this host its installation lowercased (data-dir-lease.mjs
// normalizedCanonicalPath) while the native realpath answers in the
// filesystem's casing, so the two resolvers never agree there. Use that exact
// spelling where the temp volume folds case (Windows, macOS). On a
// case-sensitive volume no real spelling splits them, so model the JavaScript
// resolver keeping a non-canonical spelling it was handed, the way it does on
// Windows, and restore it afterwards.
function foreignInstallationSpelling(installation){
  const canonical=realpathSync.native(installation),lower=canonical.toLowerCase();
  let folded=false;try{folded=lower!==canonical&&statSync(lower).ino===statSync(canonical).ino;}catch{/* Case-sensitive volume. */}
  if(folded)return{spelling:lower,restore(){}};
  const fs=createRequire(import.meta.url)("node:fs"),original=fs.realpathSync,spelling=path.dirname(canonical)+path.sep+path.sep+path.basename(canonical);
  const keepsSpelling=(value,...rest)=>value===spelling?spelling:original(value,...rest);keepsSpelling.native=original.native;
  fs.realpathSync=keepsSpelling;syncBuiltinESMExports();
  return{spelling,restore(){fs.realpathSync=original;syncBuiltinESMExports();}};
}
test("an installation the resolvers spell differently still selects, runs and serves its schedule",async()=>{
  let foreign;const f=fixture(({installation})=>{foreign=foreignInstallationSpelling(installation);return{installation:()=>foreign.spelling};});
  try{
    assert.notEqual(realpathSync(foreign.spelling),realpathSync.native(foreign.spelling),"fixture must split the two resolvers");
    // Containment is still judged natively: the canonical spelling of a folder
    // inside the installation is refused.
    const inside=path.join(realpathSync.native(f.installation),"archives");mkdirSync(inside);
    await assert.rejects(f.create({chooseDestination:async()=>inside}).selectReferences(),/DESTINATION_INVALID/);
    await f.arm();assert.equal(f.coordinator().status().phase,"handoff-armed");
    // The binding names the installation the way earlier releases did, so a
    // reselection keeps the reference remote copies are filed under.
    assert.equal((await f.controller.status()).refs.installationRef,"installation-"+digest(JSON.stringify(realpathSync(foreign.spelling))).slice(0,24));
    const resumed=f.create();await resumed.resumeOffline();assert.equal(f.coordinator().status().phase,"return-pending");resumed.completeReturn();
    const selected=await resumed.latestVerifiedArtifact();assert.equal(selected.receipt.jobId,f.coordinator().status().lastVerified.jobId);
    assert.equal(f.calls.filter(call=>call==="capture").length,1);
  }finally{foreign?.restore();f.cleanup();}
});
test("packaged coordinator exports the same default-disabled production host seam",async()=>{
  const module=await import(new URL("../dist-server/backup-coordinator.js",import.meta.url));const f=fixture();try{const coordinator=new module.BackupCoordinator({stateDirectory:path.join(f.root,"built-control")});const host=createBackupScheduleHost({...f.host,coordinator});assert.equal((await host.status()).enabled,false);await host.tick();assert.deepEqual(f.calls,[]);}finally{f.cleanup();}
});

test("pre-upgrade explicit request binds two-process receipt and persists install CAS before one invocation",async()=>{
  const f=fixture(),candidate=updateCandidate();try{
    await f.enable(true);const request=f.controller.requestUpgrade(candidate);assert.equal(f.controller.requestUpgrade(candidate),request);
    await assert.rejects(f.controller.requestUpgrade(updateCandidate("9.0.1")),/PENDING/);
    assert.equal((await request).status,"deferred");assert.equal(f.coordinator().status().phase,"handoff-armed");assert.deepEqual(f.calls,["prepare","cleanup","backup"]);
    await f.create().resumeOffline();const next=f.create();assert.equal(next.pendingUpgrade().candidate.candidateId,candidate.candidateId);assert.equal(f.coordinator().status().job.receipt.candidateId,candidate.candidateId);
    assert.throws(()=>next.completeReturn(),/UPGRADE_PENDING/);await assert.rejects(next.verifyUpgrade(updateCandidate("9.0.1")),/REJECTED/);
    assert.equal((await next.markUpgradeInstallRequested(candidate)).status,"continue");let installerCalls=0;assert.equal(f.coordinator().status().phase,"install-requested");installerCalls++;
    await assert.rejects(f.create().markUpgradeInstallRequested(candidate),/CHANGED/);assert.throws(()=>f.create().returnUpgradeToWorkspace(),/CHANGED/);
    await assert.rejects(f.create().completeUpgrade("8.0.0"),/VERSION_MISMATCH/);await f.create().completeUpgrade(candidate.version);
    assert.equal(f.coordinator().status().phase,"upgrade-complete");assert.equal(f.create().pendingUpgrade(),null);assert.equal(installerCalls,1);assert.equal(f.calls.filter(x=>x==="capture").length,1);
  }finally{f.cleanup();}
});
test("joined updater and backup hosts defer candidate A then verify receipt and CAS before cleanup and one install",async()=>{
  const f=fixture();let installs=0;const order=[];
  try{
    await f.enable(true);
    const file=path.join(realpathSync(f.root),"candidate-A.zip"),bytes=Buffer.from("bounded fake update candidate A");
    writeFileSync(file,bytes);
    const info={version:"9.0.0",files:[{url:"candidate-A.zip",sha512:createHash("sha512").update(bytes).digest("base64")}]};
    const createUpdater=()=>{
      const updater=new EventEmitter();
      updater.checkForUpdates=async()=>({isUpdateAvailable:true,updateInfo:info});
      updater.downloadUpdate=async()=>{
        // Model the pinned normal verifier's completed-download metadata, not
        // a fabricated candidate adapter or a pre-seeded restored process.
        updater.downloadedUpdateHelper={cacheDir:path.dirname(file),file,versionInfo:info,fileInfo:{info:info.files[0]}};
        updater.emit("update-downloaded",info);return[file];
      };
      updater.quitAndInstall=()=>{
        assert.equal(f.coordinator().status().phase,"install-requested");
        assert.equal(f.coordinator().status().job.receipt.candidateId,f.coordinator().status().job.handoff.upgrade.candidateId);
        order.push("install");installs++;
      };
      return updater;
    };
    const initial=createUpdaterCoordinator(createUpdater(),()=>{}, {beforeInstall:candidate=>prepareBackedUpInstall(candidate,{
      backup:f.controller,prepareNormal:async()=>assert.fail("deferred backup must not run normal install cleanup"),
    })});
    await initial.download();await initial.install();await initial.install();
    assert.equal(installs,0);assert.equal(f.coordinator().status().phase,"handoff-armed");
    const candidate=f.controller.pendingUpgrade().candidate;
    assert.equal(candidate.artifacts[0].sha512,info.files[0].sha512);
    await f.create().resumeOffline();assert.equal(installs,0);
    const returned=f.create();assert.equal(returned.pendingUpgrade().candidate.candidateId,candidate.candidateId);
    assert.equal(f.coordinator().status().job.receipt.candidateId,candidate.candidateId);
    const resumed=createUpdaterCoordinator(createUpdater(),()=>{});
    assert.deepEqual(await resumeBackedUpInstall({backup:returned,updater:resumed,currentVersion:"8.0.0",cleanup:async()=>{
      assert.equal(f.coordinator().status().phase,"install-requested");order.push("cleanup-after-cas");
    }}),{status:"install-requested"});
    assert.deepEqual(order,["cleanup-after-cas","install"]);assert.equal(installs,1);
    assert.equal(f.calls.filter(call=>call==="capture").length,1);
    await assert.rejects(resumeBackedUpInstall({backup:f.create(),updater:resumed,currentVersion:"8.0.0",cleanup:async()=>assert.fail("unknown install must not clean up again")}),/REVIEW_REQUIRED/);
    assert.equal(installs,1);
  }finally{f.cleanup();}
});
test("pre-upgrade disabled and non-opted flow continues without acquiring backup authority",async()=>{
  const f=fixture();try{assert.deepEqual(await f.controller.requestUpgrade(null),{status:"continue"});assert.deepEqual(await f.controller.requestUpgrade(updateCandidate()),{status:"continue"});await f.enable();assert.deepEqual(await f.controller.requestUpgrade(null),{status:"continue"});assert.deepEqual(await f.controller.requestUpgrade(updateCandidate()),{status:"continue"});assert.deepEqual(f.calls,[]);}finally{f.cleanup();}
  const g=fixture();try{await g.enable(true);assert.throws(()=>g.controller.requestUpgrade(null),/metadata is invalid/);assert.deepEqual(g.calls,[]);}finally{g.cleanup();}
});
test("pre-upgrade busy, profile and unrelated daily work refuse without cleanup",async()=>{
  for(const mode of ["busy","profile","daily"]){const f=fixture(mode==="busy"?{prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}}:{});try{
    await f.enable(true);if(mode==="daily"){f.setNow(Date.parse("2026-09-13T09:01:00Z"));await f.coordinator().tick();assert.equal(f.coordinator().status().phase,"waiting-backup-mode");}
    const requester=mode==="profile"?f.create({assertUpgradeAllowed:async()=>{throw Error("CUSTOM_PROFILE");}}):f.controller;
    await assert.rejects(requester.requestUpgrade(updateCandidate()));assert.equal(f.calls.includes("cleanup"),false);assert.equal(f.calls.includes("backup"),false);
  }finally{f.cleanup();}}
});
test("pre-upgrade missing policy cannot be opted in and policy is rechecked on continuation",async()=>{
  const f=fixture({assertUpgradeAllowed:undefined});try{await assert.rejects(f.enable(true),/UNAVAILABLE/);}finally{f.cleanup();}
  const g=fixture();try{await g.enable(true);await g.controller.requestUpgrade(updateCandidate());await g.create().resumeOffline();await assert.rejects(g.create({assertUpgradeAllowed:async()=>{throw Error("CUSTOM_PROFILE");}}).markUpgradeInstallRequested(updateCandidate()),/CUSTOM_PROFILE/);assert.equal(g.coordinator().status().phase,"return-pending");}finally{g.cleanup();}
});
test("pre-upgrade rotated, missing or mismatched receipt stays pending without installer authority",async()=>{
  for(const mode of ["binding","receipt","artifact","candidate","disabled"]){const f=fixture();try{
    await f.enable(true);await f.controller.requestUpgrade(updateCandidate());await f.create().resumeOffline();
    const file=path.join(f.root,"control","backup-coordinator.json"),state=JSON.parse(readFileSync(file));
    if(mode==="binding")f.rotate();
    if(mode==="receipt"){delete state.job.receipt;writeFileSync(file,JSON.stringify(state));}
    if(mode==="candidate"){state.job.receipt.candidateId=updateCandidate("9.0.1").candidateId;writeFileSync(file,JSON.stringify(state));}
    if(mode==="artifact")writeFileSync(path.join(f.destination,state.job.id+".age"),"replaced");
    if(mode==="disabled")f.coordinator().configure(state.revision,{...state.schedule,enabled:false});
    await assert.rejects(f.create().markUpgradeInstallRequested(updateCandidate()));assert.equal(f.coordinator().status().phase,"return-pending");
    await assert.rejects(f.create().requestUpgrade(updateCandidate()),/PENDING/);assert.equal(f.calls.filter(x=>x==="capture").length,1);
  }finally{f.cleanup();}}
});
test("pre-upgrade explicit return preserves receipt and a new owner request creates fresh capture identity",async()=>{
  const f=fixture();try{await f.enable(true);await f.controller.requestUpgrade(updateCandidate());await f.create().resumeOffline();const old=f.coordinator().status().job;
    f.create().returnUpgradeToWorkspace();assert.equal(f.coordinator().status().phase,"upgrade-cancelled");assert.deepEqual(f.coordinator().status().job.receipt,old.receipt);
    f.setNow(old.receipt.verifiedAt+86400001);
    await f.create().requestUpgrade(updateCandidate());assert.notEqual(f.coordinator().status().job.id,old.id);await f.create().resumeOffline();assert.equal(f.calls.filter(x=>x==="capture").length,2);
  }finally{f.cleanup();}
});
test("pre-upgrade arm or relaunch failure never returns a deferred success",async()=>{
  const f=fixture({relaunch:async()=>{throw Error("RELAUNCH_FAILED");}});try{await f.enable(true);await assert.rejects(f.controller.requestUpgrade(updateCandidate()),/RELAUNCH_FAILED/);assert.equal(f.coordinator().status().phase,"needs-review");assert.equal(f.calls.includes("release"),true);}finally{f.cleanup();}
});
test("pre-upgrade safe capability flag fences opt-in while unsupported saved schedules can be disabled",async()=>{
  const f=fixture();try{assert.equal((await f.controller.status()).preUpgradeSupported,true);await f.enable(true);
    const unsupported=f.create({assertUpgradeAllowed:async()=>{throw Error("CUSTOM_PROFILE");}}),s=f.coordinator().status();
    assert.equal((await unsupported.status()).preUpgradeSupported,false);
    await assert.rejects(unsupported.configure(s.revision,{...s.schedule,allowIdleRestart:true}),/CUSTOM_PROFILE/);
    const disabled=await unsupported.configure(s.revision,{...s.schedule,enabled:false});unsupported.stopPolling();assert.equal(disabled.enabled,false);assert.equal(disabled.schedule.preUpgrade,true);assert.equal(disabled.preUpgradeSupported,false);
    assert.equal((await f.create({assertUpgradeAllowed:undefined}).status()).preUpgradeSupported,false);
  }finally{f.cleanup();}
});

test("closed due captures through actual control and receipt with owner proof and no live prepare or relaunch",async()=>{
  const f=fixture();try{
    await f.enable(false,true);f.setNow(Date.parse("2026-09-13T09:01:00Z"));let admitted=0;
    const closed=f.create({assertClosedStartup:async()=>{admitted++;},prepare:async()=>assert.fail("closed startup has no live HTTP idle path"),cleanupIdle:async()=>assert.fail("closed startup must retain its owner"),relaunch:async()=>assert.fail("closed capture must exit without normal relaunch")});
    const result=await closed.runClosedDue();assert.equal(result.status,"verified");assert.equal(admitted,1);assert.equal(f.coordinator().status().phase,"returned");
    assert.deepEqual(f.create().internalStatus().lastClosedResult,result);assert.deepEqual(f.calls,["capture"]);
    assert.equal((await closed.runClosedDue()).status,"not-due");assert.equal(f.calls.filter(call=>call==="capture").length,1);
  }finally{f.cleanup();}
});
test("closed schedule is opt-in with explicit consent and disabled or not-due wakes never require owner or keys",async()=>{
  const f=fixture();try{
    assert.equal((await f.controller.runClosedDue()).status,"disabled");await f.enable();assert.equal((await f.controller.runClosedDue()).status,"disabled");
    const s=f.coordinator().status();await assert.rejects(f.controller.configure(s.revision,{...s.schedule,closedApp:true,allowIdleRestart:true}),/CLOSED_CONSENT/);
    await f.controller.configure(s.revision,{...s.schedule,closedApp:true,allowClosedApp:true,allowIdleRestart:true});f.controller.stopPolling();
    for(let attempt=0;attempt<100&&f.controller.isPreparing();attempt++)await new Promise(resolve=>setImmediate(resolve));
    const closed=f.create({assertClosedStartup:async()=>assert.fail("not due"),readProtected:async()=>assert.fail("not due")});
    assert.equal((await closed.runClosedDue()).status,"not-due");assert.deepEqual(f.calls,[]);
  }finally{f.cleanup();}
});
test("closed owner, locked store, missing key and changed destination refuse capture without fallback",async()=>{
  for(const mode of ["owner","unproven","locked","key","destination"]){const f=fixture();try{
    await f.enable(false,true);f.setNow(Date.parse("2026-09-13T09:01:00Z"));
    if(mode==="key")rmSync(f.keyFile);if(mode==="destination"){renameSync(f.destination,f.destination+"-original");mkdirSync(f.destination);}
    const closed=f.create({assertClosedStartup:mode==="unproven"?undefined:async()=>{if(mode==="owner")throw Object.assign(Error("owner busy"),{code:"BACKUP_CLOSED_BUSY"});},...(mode==="locked"?{readProtected:async()=>{throw Error("private locked store diagnostic");}}:{})});
    const result=await closed.runClosedDue();assert.equal(result.status,mode==="owner"?"busy":mode==="key"?"not-due":mode==="destination"?"needs-review":"unavailable");assert.equal(f.calls.includes("capture"),false);
    assert.deepEqual(f.coordinator().status().lastClosedResult,result);assert.equal(JSON.stringify(result).includes("private"),false);
  }finally{f.cleanup();}}
});
test("closed capture failure or a pending upgrade is held without replay",async()=>{
  for(const mode of ["capture","upgrade"]){const f=fixture();try{
    await f.enable(mode==="upgrade",true);
    if(mode==="upgrade")await f.controller.requestUpgrade(updateCandidate());
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));let captures=0;
    const closed=f.create({assertClosedStartup:async()=>{},capture:async()=>{captures++;throw Error("unknown capture result");}});
    assert.equal((await closed.runClosedDue()).status,"needs-review");assert.equal((await closed.runClosedDue()).status,"needs-review");
    assert.equal(captures,mode==="capture"?1:0);assert.equal(f.coordinator().status().phase,mode==="capture"?"needs-review":"handoff-armed");
  }finally{f.cleanup();}}
});
test("closed policy cannot be enabled without support and disable preserves last receipt and result",async()=>{
  const f=fixture({assertClosedAllowed:undefined});try{await assert.rejects(f.enable(false,true),/CLOSED_UNAVAILABLE/);}finally{f.cleanup();}
  const g=fixture();try{
    await g.enable(false,true);g.setNow(Date.parse("2026-09-13T09:01:00Z"));await g.create({assertClosedStartup:async()=>{}}).runClosedDue();
    const before=g.coordinator().status();await g.controller.configure(before.revision,{...before.schedule,enabled:false});
    const after=g.coordinator().status();assert.deepEqual(after.lastVerified,before.lastVerified);assert.deepEqual(after.lastClosedResult,before.lastClosedResult);
    assert.equal((await g.controller.runClosedDue()).status,"disabled");assert.equal(g.calls.filter(call=>call==="capture").length,1);
  }finally{g.cleanup();}
});

test("scheduled key selection verifies the host before reading the key",async()=>{
  const f=fixture();let verified=0;
  try{
    writeFileSync(f.keyFile,"invalid fixture key that must not be read");
    const guarded=f.create({verifyEncrypted:async()=>{verified++;throw Error("AGE_TOOL_UNVERIFIED");}});
    await assert.rejects(guarded.selectReferences(),/AGE_TOOL_UNVERIFIED/);assert.equal(verified,1);
  }finally{f.cleanup();}
});
test("scheduled capture rechecks the host before the lazy identity read",async()=>{
  const f=fixture();let verified=0,received=false;
  try{
    await f.arm();
    const guarded=f.create({verifyEncrypted:async()=>{verified++;throw Error("AGE_TOOL_UNVERIFIED");},capture:async request=>{await request.readIdentity();received=true;}});
    await assert.rejects(guarded.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    assert.equal(verified,1);assert.equal(received,false);
  }finally{f.cleanup();}
});

// The worker verifies its age tool against this host's pin, so it runs with the
// verified host tools from MURAGE_BACKUP_TEST_AGE_DIR. Windows has no pinned age
// build (its encrypted backups use the Windows helper suites instead).
test("real isolated private worker verifies an encrypted handoff under delegated ownership",{timeout:60000,skip:!backupAgePinForTarget(process.platform,process.arch)&&"no pinned age build for this host"},async()=>{
  const data=backupFixture(),keys=testAgeKeys();data.db.close();const f=fixture({installation:()=>data.data});let owner;let logs="",success=false;
  const diagnostic={stages:["fixture-ready"],workerCreated:false,inputCount:0,exitCode:null,resultOk:null,resultError:null,workerErrorCode:null,privateLogDetected:false};
  try{
    writeFileSync(f.keyFile,keys.identity,{mode:0o600});const original=readFileSync(path.join(data.data,"config.json"));
    const resources=path.join(f.root,"Resources","backup-tools",process.arch);mkdirSync(resources,{recursive:true});const age=path.join(resources,"age");copyFileSync(keys.ageExecutable,age);
    await f.arm();diagnostic.stages.push("armed");owner=acquireDataDirLease(data.data);diagnostic.stages.push("owner-acquired");
    const next=f.create({capture:async request=>{
      diagnostic.stages.push("capture-enter");assert.throws(()=>acquireDataDirLease(data.data));diagnostic.stages.push("exclusive-owner-proved");const identity=await request.readIdentity();diagnostic.stages.push("identity-read");const entry=pathToFileURL(path.resolve("dist-server/installation-recovery-worker.js")).href;
      const args=["backup-encrypted","--data-dir",data.data,"--output",request.output,"--age-tool",age,"--recipient",request.recipient,"--credential-policy","preserve-in-encrypted-fidelity","--max-bytes",String(request.maxBytes),"--max-duration-ms",String(request.maxDurationMs)];
      assert.equal(JSON.stringify(args).includes("AGE-SECRET"),false);
      const code=`import {parentPort} from 'node:worker_threads';const listeners=new Map();process.parentPort={on(name,fn){const wrap=data=>fn({data});listeners.set(fn,wrap);parentPort.on(name,wrap);},removeListener(name,fn){parentPort.removeListener(name,listeners.get(fn));},postMessage:value=>parentPort.postMessage(value)};process.argv=[process.execPath,'worker',...${JSON.stringify(args)}];await import(${JSON.stringify(entry)});`;
      const env={PATH:path.dirname(process.execPath),HOME:f.root,USERPROFILE:f.root,...owner.utilityServerLeaseEnvironment()};assert.equal(JSON.stringify(env).includes("AGE-SECRET"),false);
      const child=new Worker(new URL("data:text/javascript,"+encodeURIComponent(code)),{stdout:true,stderr:true,env});let result,inputs=0;
      diagnostic.workerCreated=true;diagnostic.stages.push("worker-created");
      child.stdout.on("data",chunk=>{logs+=chunk;});child.stderr.on("data",chunk=>{logs+=chunk;});
      child.on("message",message=>{if(message.type==="murage:recovery-input-ready"){inputs++;diagnostic.inputCount=inputs;child.postMessage({type:"murage:recovery-input",nonce:message.nonce,identity});}if(message.type==="murage:recovery-result"){result=message.result;diagnostic.resultOk=typeof result?.ok==="boolean"?result.ok:null;diagnostic.resultError=typeof result?.error==="string"&&/^[A-Z][A-Z0-9_]{0,100}$/.test(result.error)?result.error:null;child.postMessage({type:"murage:recovery-result-ack",nonce:message.nonce});}});
      const exit=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{void child.terminate().then(()=>reject(Error("fixture timeout")));},30000);child.once("error",error=>{diagnostic.workerErrorCode=typeof error.code==="string"&&/^ERR_[A-Z0-9_]{1,100}$/.test(error.code)?error.code:null;clearTimeout(timer);reject(error);});child.once("exit",code=>{diagnostic.exitCode=code;diagnostic.stages.push("worker-exited");clearTimeout(timer);resolve(code);});});
      diagnostic.privateLogDetected=logs.includes("AGE-SECRET")||logs.includes("FAKE-CREDENTIAL-CANARY");assert.equal(logs.includes("AGE-SECRET"),false);assert.equal(logs.includes("FAKE-CREDENTIAL-CANARY"),false);assert.equal(exit,0);assert.equal(inputs,1);assert.equal(result?.ok,true);assert.throws(()=>acquireDataDirLease(data.data));diagnostic.stages.push("worker-result-verified");return result;
    }});
    await next.resumeOffline();const s=f.coordinator().status();assert.equal(s.phase,"return-pending");assert.equal(digest(readFileSync(path.join(f.destination,s.job.id+".age"))),s.lastVerified.sha256);assert.deepEqual([s.lastSkipped?.count,s.lastSkipped?.items],[0,[]],"the real worker says that nothing was left out");assert.equal(readFileSync(path.join(data.data,"config.json")).equals(original),true);next.completeReturn();assert.equal(f.coordinator().status().phase,"returned");diagnostic.stages.push("host-return-verified");success=true;
  }finally{owner?.release();rmSync(f.keyFile,{force:true});console.log("B21 safe worker diagnostic:",JSON.stringify(diagnostic));if(success){f.cleanup();safeWipeSync(data.parent);}else{writeFileSync(path.join(f.root,"safe-worker-diagnostic.json"),JSON.stringify(diagnostic),{mode:0o600});f.controller.stopPolling();console.error("B21 isolated failure artifacts retained:",f.root,data.parent);}}
});
test("back up now hands off through the armed restart and records the receipt a daily run would",async()=>{
  const f=fixture();try{
    await f.enable();const before=await f.controller.status();assert.equal(before.phase,"idle");
    const armed=await f.controller.runNow(before.revision);
    assert.equal(armed.phase,"handoff-armed");assert.deepEqual(f.calls,["prepare","cleanup","backup"]);
    const job=f.coordinator().status().job;assert.match(job.occurrence,/^\d+:manual:/);
    const resumed=f.create();await resumed.resumeOffline();assert.equal(f.coordinator().status().phase,"return-pending");
    resumed.completeReturn();assert.equal(f.coordinator().status().phase,"returned");
    const receipt=f.coordinator().status().lastVerified;assert.equal(receipt.jobId,job.id);assert.equal(receipt.destinationRef,before.refs.destinationRef);
    const selected=await resumed.latestVerifiedArtifact();assert.equal(selected.receipt.jobId,job.id);
    // Before the daily time nothing else runs; the manual request never replays.
    await resumed.tick();assert.equal(f.calls.filter(call=>call==="capture").length,1);assert.equal(f.calls.filter(call=>call==="backup").length,1);
  }finally{f.cleanup();}
});
test("a backup that stopped unconfirmed says so, and clearing it lets back up now run again",async()=>{
  const f=fixture();try{
    await f.enable();const before=await f.controller.status();
    await f.controller.runNow(before.revision);const job=f.coordinator().status().job;
    // Backup mode could not confirm its capture and handed the workspace back.
    f.coordinator().failHandoff(job.handoff.id);
    const stuck=await f.controller.status();assert.equal(stuck.phase,"needs-review");assert.equal(stuck.reviewReason,"capture-unconfirmed");
    await assert.rejects(f.controller.runNow(stuck.revision),/BACKUP_REVIEW_REQUIRED/);
    await assert.rejects(f.controller.clearReview(stuck.revision+1),/BACKUP_SCHEDULE_CHANGED/);
    await assert.rejects(f.controller.clearReview("1"),/INVALID_BACKUP_REQUEST/);
    const cleared=await f.controller.clearReview(stuck.revision);assert.equal(cleared.phase,"idle");assert.equal(cleared.reviewReason,undefined);
    const again=await f.create().runNow(cleared.revision);assert.equal(again.phase,"handoff-armed");
    assert.notEqual(f.coordinator().status().job.id,job.id);
  }finally{f.cleanup();}
});
test("back up now runs with the daily schedule off while saved references keep idle-restart consent",async()=>{
  const f=fixture();try{
    await f.enable();const enabled=await f.controller.status();
    const off=await f.controller.configure(enabled.revision,{...enabled.schedule,enabled:false});f.controller.stopPolling();assert.equal(off.enabled,false);
    await f.controller.runNow(off.revision);assert.equal(f.coordinator().status().phase,"handoff-armed");
    await f.create().resumeOffline();assert.equal(f.coordinator().status().phase,"return-pending");
    assert.equal(f.coordinator().status().lastVerified.jobId,f.coordinator().status().job.id);
  }finally{f.cleanup();}
});
test("back up now and a due daily run refuse before closing anything when this system cannot restart Murage",async()=>{
  const f=fixture();try{
    await f.enable(true);const before=await f.controller.status();
    const blocked=f.create({relaunchBlocked:()=>true});
    await assert.rejects(blocked.runNow(before.revision),/BACKUP_RELAUNCH_BLOCKED/);assert.deepEqual(f.calls,[]);
    assert.equal(f.coordinator().status().job,undefined);
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));await blocked.tick();assert.deepEqual(f.calls,[]);
    assert.equal((await blocked.status()).error,"BACKUP_RELAUNCH_BLOCKED");
    await assert.rejects(blocked.requestUpgrade(updateCandidate()),/BACKUP_RELAUNCH_BLOCKED/);assert.deepEqual(f.calls,[]);
    blocked.stopPolling();
  }finally{f.cleanup();}
});
// 0.1.60 Linux re-test 2 D9: setup switched daily backups on where no backup
// could ever run, and said nothing until Back up now failed.
test("setup refuses before choosing a folder or writing a key when Murage can't reopen itself, and says why in the status",async()=>{
  for(const code of ["BACKUP_RELAUNCH_BLOCKED","BACKUP_RELAUNCH_APPIMAGE_MISSING"]){
    const asked=[];
    const f=fixture({relaunchBlocked:()=>code,chooseDestination:async()=>{asked.push("folder");return null;},chooseKey:async()=>{asked.push("key");return null;},
      createRecoveryKey:async()=>{asked.push("create");return null;},confirmReferences:async()=>{asked.push("confirm");return true;}});
    try{
      const status=await f.controller.status();
      assert.equal(status.relaunchBlocked,code);assert.equal(status.enabled,false);
      await assert.rejects(f.controller.setUpBackups({}),new RegExp(code));
      await assert.rejects(f.controller.selectReferences(),new RegExp(code));
      assert.deepEqual(asked,[]);assert.deepEqual(f.calls,[]);
      await assert.rejects(f.controller.configure(0,{...choices,installationRef:"a",destinationRef:"b",recoveryRef:"c",allowIdleRestart:true}),new RegExp(code));
      assert.equal(f.coordinator().status().enabled,false);
      // Turning backups off is never refused.
      const off=await f.controller.configure(0,{...choices,enabled:false});assert.equal(off.enabled,false);
    }finally{f.cleanup();}
  }
});
test("an older host that answers relaunchBlocked with true still refuses with the general code; an unknown string is not echoed",async()=>{
  for(const [answer,code] of [[true,"BACKUP_RELAUNCH_BLOCKED"],["not a code","BACKUP_RELAUNCH_BLOCKED"]]){
    const f=fixture({relaunchBlocked:()=>answer});
    try{assert.equal((await f.controller.status()).relaunchBlocked,code);await assert.rejects(f.controller.setUpBackups({}),new RegExp(code));}finally{f.cleanup();}
  }
});
// 0.1.60 Linux re-test 2 D6: a card left waiting blocked every backup and the
// page said only that Murage was busy. The refusal now names who.
test("a daily backup held up by a bot waiting on the person says who, keeps trying, and clears once it starts",async()=>{
  const ember={botId:"ember",name:"Ember",threadId:"t1",messageId:"m1"};
  let waiting=true;const occasions=[];
  const f=fixture(()=>({prepare:async occasion=>{occasions.push(occasion);if(waiting)throw backupRefusal({error:"BACKUP_WORK_ACTIVE",waitingOnYou:[ember,{name:"no id"}]});return async()=>{};}}));
  try{
    await f.enable();occasions.length=0;
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));await f.controller.tick();
    let status=await f.controller.status();
    assert.equal(status.error,"BACKUP_WAITING_ON_YOU");
    assert.deepEqual(status.heldBy,{occasion:"daily",since:Date.parse("2026-09-13T09:01:00Z"),bots:[ember]});
    assert.equal(["due","waiting-idle","waiting-backup-mode"].includes(f.coordinator().status().phase),true,"still due, tried again next minute");
    // a minute later it tries again, and `since` stays when it first waited
    f.setNow(Date.parse("2026-09-13T09:02:00Z"));await f.controller.tick();
    status=await f.controller.status();assert.equal(status.heldBy.since,Date.parse("2026-09-13T09:01:00Z"));
    assert.deepEqual(occasions,["daily","daily"]);
    // answered: the next try starts the backup and the note goes
    waiting=false;f.setNow(Date.parse("2026-09-13T09:03:00Z"));await f.controller.tick();
    status=await f.controller.status();assert.equal(status.heldBy,undefined);assert.equal(f.coordinator().status().phase,"handoff-armed");
  }finally{f.cleanup();}
});
test("back up now held up by a waiting bot refuses naming who, as a Back up now",async()=>{
  const ember={botId:"ember",name:"Ember",threadId:"t1"};
  const f=fixture(()=>({prepare:async occasion=>{assert.equal(occasion,"manual");throw backupRefusal({waitingOnYou:[ember]});}}));
  try{
    await f.enable();const before=await f.controller.status();
    await assert.rejects(f.controller.runNow(before.revision),/BACKUP_WAITING_ON_YOU/);
    const status=await f.controller.status();
    assert.equal(status.heldBy.occasion,"manual");assert.deepEqual(status.heldBy.bots,[ember]);
    // other work only: the old refusal, and nobody named
    const g=fixture(()=>({prepare:async()=>{throw backupRefusal({error:"BACKUP_WORK_ACTIVE"});}}));
    try{await g.enable();await assert.rejects(g.controller.runNow((await g.controller.status()).revision),/BACKUP_WORK_ACTIVE/);assert.equal((await g.controller.status()).heldBy,undefined);}finally{g.cleanup();}
  }finally{f.cleanup();}
});
test("back up now and a due daily run refuse before closing anything while Murage runs as administrator",async()=>{
  const f=fixture();try{
    await f.enable();const before=await f.controller.status();
    const elevated=f.create({elevated:()=>true});
    await assert.rejects(elevated.runNow(before.revision),/BACKUP_ELEVATED/);assert.deepEqual(f.calls,[]);
    assert.equal(f.coordinator().status().job,undefined);
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));await elevated.tick();assert.deepEqual(f.calls,[]);
    assert.equal((await elevated.status()).error,"BACKUP_ELEVATED");
    elevated.stopPolling();
  }finally{f.cleanup();}
});
test("back up now refuses without saved references, consent or the current revision, before any restart",async()=>{
  const fresh=fixture();try{await assert.rejects(fresh.controller.runNow(0),/BACKUP_SCHEDULE_CONSENT_REQUIRED/);assert.deepEqual(fresh.calls,[]);
    const selected=await fresh.controller.selectReferences();await assert.rejects(fresh.controller.runNow(selected.revision),/BACKUP_SCHEDULE_CONSENT_REQUIRED/);assert.deepEqual(fresh.calls,[]);assert.equal(fresh.coordinator().status().job,undefined);
  }finally{fresh.cleanup();}
  const f=fixture();try{await f.enable();const s=await f.controller.status();
    for(const stale of [s.revision-1,s.revision+1])await assert.rejects(f.controller.runNow(stale),/BACKUP_SCHEDULE_CHANGED/);
    await assert.rejects(f.controller.runNow("1"),/INVALID_BACKUP_REQUEST/);
    writeFileSync(f.keyFile,fakeKey+"# changed\n");await assert.rejects(f.controller.runNow(s.revision),/BACKUP_REFERENCE_CHANGED/);
    assert.deepEqual(f.calls,[]);assert.equal(f.coordinator().status().job,undefined);
  }finally{f.cleanup();}
  const u=fixture();try{await u.enable();const s=await u.controller.status();await assert.rejects(u.create({supported:()=>false}).runNow(s.revision),/BACKUP_UNAVAILABLE/);assert.deepEqual(u.calls,[]);}finally{u.cleanup();}
});
test("back up now with active work stays idle and its request never runs later on its own",async()=>{
  let busy=true;const f=fixture({prepare:async()=>{if(busy)throw Error("BACKUP_WORK_ACTIVE");f.calls.push("prepare");return async()=>f.calls.push("release");}});try{
    await f.enable();const s=await f.controller.status();
    await assert.rejects(f.controller.runNow(s.revision),/BACKUP_WORK_ACTIVE/);
    assert.equal(f.calls.includes("backup"),false);assert.equal(f.coordinator().status().phase,"skipped");assert.equal(f.controller.isPreparing(),false);
    busy=false;await f.controller.tick();assert.equal(f.calls.includes("backup"),false);assert.equal(f.coordinator().status().phase,"skipped");
    // The user can simply ask again once the work finishes.
    await f.controller.runNow(s.revision);assert.equal(f.coordinator().status().phase,"handoff-armed");
  }finally{f.cleanup();}
});
test("back up now is serialized with other backup work and refuses unresolved backups",async()=>{
  const waits=[],proceed=()=>{for(const resume of waits.splice(0))resume();};const f=fixture({prepare:async()=>{await new Promise(resolve=>{waits.push(resolve);});return async()=>{};}});try{
    await f.enable();const s=await f.controller.status();const first=f.controller.runNow(s.revision);
    for(let attempt=0;attempt<100&&!waits.length;attempt++)await new Promise(resolve=>setTimeout(resolve,1));assert.equal(waits.length,1);
    const second=f.controller.runNow(s.revision);second.catch(()=>{});
    for(let attempt=0;attempt<100;attempt++)await new Promise(resolve=>setImmediate(resolve));assert.equal(waits.length,1,"one workspace close at a time");
    proceed();await assert.rejects(second,/BACKUP_BUSY/);await f.controller.tick();await assert.rejects(f.controller.selectReferences(),/BACKUP_BUSY/);
    proceed();await first;assert.equal(f.coordinator().status().phase,"handoff-armed");
    await assert.rejects(f.create().runNow(s.revision),/BACKUP_BUSY/);
  }finally{proceed();f.cleanup();}
  const r=fixture();try{await r.enable();const s=await r.controller.status();
    const file=path.join(r.root,"control","backup-coordinator.json"),saved=JSON.parse(readFileSync(file));saved.job={id:"f".repeat(64),occurrence:`${s.revision}:daily:2026-09-12`,revision:s.revision,scheduledAt:0,phase:"needs-review",error:"interrupted"};writeFileSync(file,JSON.stringify(saved));
    await assert.rejects(r.create().runNow(s.revision),/BACKUP_REVIEW_REQUIRED/);assert.deepEqual(r.calls,[]);
  }finally{r.cleanup();}
});
test("back up now while a daily backup waits hands off that same job instead of a second one",async()=>{
  let busy=true;const f=fixture({prepare:async()=>{if(busy)throw Error("BACKUP_WORK_ACTIVE");f.calls.push("prepare");return async()=>{};}});try{
    await f.arm();const waiting=f.coordinator().status();assert.equal(waiting.phase,"waiting-backup-mode");assert.match(waiting.job.occurrence,/:daily:/);
    busy=false;await f.controller.runNow(waiting.revision);const armed=f.coordinator().status();
    assert.equal(armed.phase,"handoff-armed");assert.equal(armed.job.id,waiting.job.id);
    const resumed=f.create();await resumed.resumeOffline();resumed.completeReturn();await resumed.tick();
    assert.equal(f.coordinator().status().phase,"returned");assert.equal(f.calls.filter(call=>call==="capture").length,1);assert.equal(f.calls.filter(call=>call==="backup").length,1);
  }finally{f.cleanup();}
});

test("the log alone gets the redacted cause behind a failed capture (W-D1)",async()=>{
  const reported=[];
  const cause={step:"offline-open",errno:"EBUSY",syscall:"link",innerCode:"LEASE_IO",message:"EBUSY: resource busy or locked, link 'C:\\Users\\Sam Lee\\a' -> 'C:\\Users\\Sam Lee\\b'",path:"C:\\Users\\Sam Lee"};
  const f=fixture(()=>({capture:async()=>{throw Object.assign(Error("BACKUP_FILE_IN_USE"),{code:"BACKUP_FILE_IN_USE",captureCause:cause});}}));
  try{
    await f.arm();
    const next=f.create({shutdownStarted:()=>true,reportCaptureFailure:failure=>reported.push(failure)});
    await assert.rejects(next.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    assert.equal(reported.length,1);
    assert.deepEqual(reported[0],{stage:"capture",code:"BACKUP_FILE_IN_USE",cause:{step:"offline-open",errno:"EBUSY",syscall:"link",innerCode:"LEASE_IO",message:"EBUSY: resource busy or locked, link '<path>' -> '<path>'"}});
    assert.equal(JSON.stringify(reported).includes("Sam Lee"),false);
    // The durable record, which the window reads, never carries the cause.
    assert.deepEqual(f.coordinator().status().captureFailure,{stage:"capture",code:"BACKUP_FILE_IN_USE"});
  }finally{f.cleanup();}
});

test("a failed capture names its stage and reason, keeps it, and reopens the workspace",async()=>{
  const reported=[];
  const f=fixture(()=>({
    capture:async()=>{throw Error("BACKUP_UNCLASSIFIED_COMPONENT");},
    reportCaptureFailure:failure=>reported.push(failure),
  }));
  try{
    await f.arm();
    const next=f.create({reportCaptureFailure:failure=>reported.push(failure)});
    await assert.rejects(next.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    // The real refusal is named, not flattened to UNKNOWN_CAPTURE_FAILURE.
    assert.deepEqual(reported,[{stage:"capture",code:"BACKUP_UNCLASSIFIED_COMPONENT"}]);
    // It survives for the workspace to show, and says something actionable.
    const status=f.coordinator().status();
    assert.equal(status.phase,"needs-review");
    assert.deepEqual(status.captureFailure,{stage:"capture",code:"BACKUP_UNCLASSIFIED_COMPONENT"});
    const sentence=captureFailureSentence(status.captureFailure);
    assert.equal(sentence.includes("while copying your workspace"),true);
    assert.equal(sentence.includes("doesn't recognise"),true);
    assert.equal(sentence.includes(f.root),false);
    assert.equal((await f.create().status()).captureFailure.code,"BACKUP_UNCLASSIFIED_COMPONENT");
    // The person is put back in the workspace rather than left on Backup mode.
    assert.equal(f.calls.filter(call=>call==="normal").length,1);
    // Clearing the review takes it off the page; the note stays until a backup succeeds.
    const cleared=f.create();
    await cleared.clearReview(f.coordinator().status().revision);
    assert.equal(f.coordinator().status().captureFailure,undefined);
  }finally{f.cleanup();}
});

test("a closed-app capture failure records the reason without reopening a window",async()=>{
  const f=fixture(()=>({
    capture:async()=>{throw Error("SOURCE_CHANGED");},
    assertClosedStartup:async()=>{},
  }));
  try{
    await f.enable(false,true);
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));
    const result=await f.create({assertClosedStartup:async()=>{}}).runClosedDue();
    assert.equal(result.status,"needs-review");
    assert.equal(result.reason,"capture-unconfirmed");
    assert.equal(f.coordinator().status().lastClosedResult.reason,"capture-unconfirmed");
    assert.deepEqual(f.coordinator().status().captureFailure,{stage:"capture",code:"SOURCE_CHANGED"});
    assert.equal(f.calls.includes("normal"),false);
  }finally{f.cleanup();}
});

// ---- One act of setup.
//
// Turning on backups used to cost four native dialogs: create the key (its own
// save dialog), then "Choose backup folder and recovery key" asked for the
// folder AND for the key file the app had just written, then a confirmation —
// and daily backups were still off afterwards. The owner needed three attempts
// and still ended up with no verified backup. These tests pin the new shape and
// every safety check it must keep.
const madeKey=(root,name="made-key.txt")=>{const file=path.join(root,name);writeFileSync(file,fakeKey,{mode:0o600});return{file,label:name,publicKey:"age1"+"q".repeat(58)};};

test("setting up backups asks for the folder once, writes the key itself, and never asks for it back",async()=>{
  const dialogs=[];let offered;
  const f=fixture(({root,destination,keyFile})=>({
    chooseDestination:async()=>{dialogs.push("folder");return destination;},
    chooseKey:async()=>{dialogs.push("key-picker");return keyFile;},
    confirmReferences:async summary=>{dialogs.push("confirm");offered=summary;return true;},
    createRecoveryKey:async chosen=>{dialogs.push("create-key");assert.equal(chosen,realpathSync.native(destination));return madeKey(root);},
  }));
  try{
    const status=await f.controller.setUpBackups();
    assert.deepEqual(dialogs,["folder","create-key","confirm"]);
    // The one confirmation names both choices and where the key went.
    assert.equal(offered.destination,path.basename(realpathSync.native(f.destination)));
    assert.equal(offered.recoveryKey,"made-key.txt");
    assert.equal(offered.createdKey,true);
    assert.equal(offered.recoveryKeyFolder,realpathSync(f.root));
    // The key the app made is the key it bound, with no second selection.
    assert.equal(status.refs.recoveryLabel,"made-key.txt");
    assert.equal(status.created.label,"made-key.txt");
    assert.equal(status.created.publicKey,"age1"+"q".repeat(58));
    // Setup alone still does not enable: configure() remains the only switch.
    assert.equal(status.enabled,false);
    const encoded=JSON.stringify(status);
    assert.equal(encoded.includes("AGE-SECRET"),false);assert.equal(encoded.includes(f.root),false);
  }finally{f.cleanup();}
});

test("the old key picker survives as the existing-key branch, and both refuse a key with no recipient header",async()=>{
  const dialogs=[];
  const f=fixture(({root,destination,keyFile})=>({
    chooseDestination:async()=>{dialogs.push("folder");return destination;},
    chooseKey:async()=>{dialogs.push("key-picker");return keyFile;},
    confirmReferences:async()=>{dialogs.push("confirm");return true;},
    createRecoveryKey:async()=>madeKey(root),
  }));
  try{
    const status=await f.controller.setUpBackups({existingKey:true});
    assert.deepEqual(dialogs,["folder","key-picker","confirm"]);
    assert.equal(status.refs.recoveryLabel,"independent-key.txt");
    assert.equal(status.created,undefined);
  }finally{f.cleanup();}
  const headerless=fixture(({root})=>({createRecoveryKey:async()=>{const file=path.join(root,"no-header.txt");writeFileSync(file,"AGE-SECRET-KEY-1"+"A".repeat(60)+"\n",{mode:0o600});return{file,label:"no-header.txt",publicKey:null};}}));
  try{await assert.rejects(headerless.controller.setUpBackups(),/BACKUP_IDENTITY_HEADER_REQUIRED/);}finally{headerless.cleanup();}
});

test("one-act setup keeps every refusal the two-step selection had",async()=>{
  // A destination inside the installation makes the backup consume itself.
  const inside=fixture(({installation})=>{const folder=path.join(installation,"archives");mkdirSync(folder);return{chooseDestination:async()=>folder,createRecoveryKey:async()=>{assert.fail("no key may be written before the destination is accepted");}};});
  try{await assert.rejects(inside.controller.setUpBackups(),/BACKUP_DESTINATION_INVALID/);}finally{inside.cleanup();}
  // verifyIdentityAccess() runs before anything is created or bound.
  let created=false;
  const unverified=fixture(({root})=>({verifyEncrypted:async()=>{throw Error("AGE_TOOL_UNVERIFIED");},createRecoveryKey:async()=>{created=true;return madeKey(root);}}));
  try{await assert.rejects(unverified.controller.setUpBackups(),/AGE_TOOL_UNVERIFIED/);assert.equal(created,false);}finally{unverified.cleanup();}
  // Cancelling the folder picker writes nothing at all.
  const cancelled=fixture(({root})=>({chooseDestination:async()=>null,createRecoveryKey:async()=>{assert.fail("nothing is created before a folder is chosen");}}));
  try{assert.deepEqual(await cancelled.controller.setUpBackups(),{cancelled:true});assert.equal((await cancelled.controller.status()).refs,undefined);}finally{cancelled.cleanup();}
  // Declining the confirmation binds nothing. With no way to take the key
  // back, it says where the key was left.
  const declined=fixture(({root})=>({confirmReferences:async()=>false,createRecoveryKey:async()=>madeKey(root)}));
  try{const answer=await declined.controller.setUpBackups();assert.equal(answer.cancelled,true);assert.equal(answer.created.label,"made-key.txt");assert.equal((await declined.controller.status()).refs,undefined);}finally{declined.cleanup();}
});

// Mac customer re-test 2 (D10): cancelling the one confirmation left
// murage-recovery-key.txt behind, and the retry made murage-recovery-key-2.txt.
test("a cancelled or failed setup takes back the key it made, so a retry does not add another",async()=>{
  const discarded=[];
  const declined=fixture(({root})=>({confirmReferences:async()=>false,createRecoveryKey:async()=>madeKey(root),discardRecoveryKey:file=>{discarded.push(path.basename(file));return true;}}));
  try{const answer=await declined.controller.setUpBackups();assert.deepEqual(answer,{cancelled:true});assert.deepEqual(discarded,["made-key.txt"]);assert.equal((await declined.controller.status()).refs,undefined);}finally{declined.cleanup();}
  // A key that could not be taken back is named, as before.
  const kept=fixture(({root})=>({confirmReferences:async()=>false,createRecoveryKey:async()=>madeKey(root),discardRecoveryKey:()=>false}));
  try{assert.equal((await kept.controller.setUpBackups()).created.label,"made-key.txt");}finally{kept.cleanup();}
  // A setup that fails after the key was made takes it back too.
  discarded.length=0;
  const failing=fixture(({root})=>({createRecoveryKey:async()=>madeKey(root),writeProtected:async()=>{throw Error("BACKUP_BINDINGS_UNAVAILABLE");},discardRecoveryKey:file=>{discarded.push(path.basename(file));return true;}}));
  try{await assert.rejects(failing.controller.setUpBackups(),/BACKUP_BINDINGS_UNAVAILABLE/);assert.deepEqual(discarded,["made-key.txt"]);}finally{failing.cleanup();}
  // A setup that completes keeps its key.
  discarded.length=0;
  const done=fixture(({root})=>({createRecoveryKey:async()=>madeKey(root),discardRecoveryKey:file=>{discarded.push(path.basename(file));return true;}}));
  try{const answer=await done.controller.setUpBackups();assert.equal(answer.created.label,"made-key.txt");assert.deepEqual(discarded,[]);}finally{done.cleanup();}
});

test("setup is refused while a backup is running or a schedule is already on",async()=>{
  const f=fixture(({root})=>({createRecoveryKey:async()=>madeKey(root)}));
  try{
    await f.enable();
    await assert.rejects(f.controller.setUpBackups(),/BACKUP_BUSY/);
  }finally{f.cleanup();}
});

test("Turn on backups reaches setup when the bridge forwards an empty options slot", () => {
  // preload.cjs forwarded `options` even when it was undefined, and the old
  // check refused [undefined] as malformed: the ordinary setup never opened.
  assert.deepEqual(setUpBackupsRequest([undefined]), { existingKey: false });
  assert.deepEqual(setUpBackupsRequest([]), { existingKey: false });
  assert.deepEqual(setUpBackupsRequest([{}]), { existingKey: false });
  assert.deepEqual(setUpBackupsRequest([{ existingKey: true }]), { existingKey: true });
  for (const bad of [[null], ["x"], [[]], [{ existingKey: "yes" }], [{ other: true }], [undefined, undefined]]) assert.equal(setUpBackupsRequest(bad), null);
});

// 0.1.60 audit W-A2: on Windows a folder the backup helper can't use (a USB
// stick, a network folder, a non-NTFS drive) is refused when it is chosen,
// before a key is written or Murage restarts for a first backup that fails.
test("a folder the backup can't use is refused at folder choice, before anything is made",async()=>{
  for(const code of ["BACKUP_FOLDER_REMOVABLE","BACKUP_FOLDER_NETWORK","BACKUP_FOLDER_NOT_NTFS"]){
    const f=fixture(()=>({backupFolderRefusal:()=>code,createRecoveryKey:async()=>{assert.fail("no key may be written for a refused folder");}}));
    try{await assert.rejects(f.controller.setUpBackups(),new RegExp(code));assert.equal((await f.controller.status()).refs,undefined);}finally{f.cleanup();}
    const g=fixture(()=>({backupFolderRefusal:()=>code}));
    try{await assert.rejects(g.controller.selectReferences(),new RegExp(code));}finally{g.cleanup();}
  }
});
// D3 (0.1.60 Windows re-test 3): with the backup folder or the recovery key
// gone, Back up now said only "Backup settings could not be updated" and a
// due daily backup waited silently as "busy". Both now name the missing item and wait for it.
for(const [what,code] of [["folder","BACKUP_FOLDER_MISSING"],["key","BACKUP_RECOVERY_KEY_MISSING"]])test(`a missing backup ${what} is named and waits for reconnection (daily and Back up now)`,async()=>{
  for(const occasion of ["daily","manual"]){
    let announced=0,controller;const f=fixture();
    try{
      controller=f.create({announceFailure:async()=>{announced++;}});
      const status=await controller.selectReferences();
      await controller.configure(0,{...choices,...Object.fromEntries(["installationRef","destinationRef","recoveryRef"].map(key=>[key,status.refs[key]])),allowIdleRestart:true});controller.stopPolling();
      for(let attempt=0;attempt<100&&controller.isPreparing();attempt++)await new Promise(resolve=>setImmediate(resolve));f.calls.length=0;
      const moved=`${what==="folder"?f.destination:f.keyFile}.moved`;renameSync(what==="folder"?f.destination:f.keyFile,moved);
      if(occasion==="daily"){f.setNow(Date.parse("2026-09-13T09:01:00Z"));await controller.tick();}
      else await controller.runNow(f.coordinator().status().revision);
      const s=f.coordinator().status();
      assert.equal(s.phase,"waiting",occasion);assert.equal(s.reviewReason,undefined);
      assert.equal(s.captureFailure,undefined);assert.equal(s.waiting.code,code);
      assert.equal(announced,what==="key"?1:0,occasion);assert.deepEqual(f.calls,[],"nothing was prepared or relaunched");
      assert.equal((await controller.status()).waiting.cause,"drive");
      assert.match(captureFailureSentence({stage:"references",code}),what==="folder"?/couldn't find your backup folder/:/couldn't find your recovery key/);
      renameSync(moved,what==="folder"?f.destination:f.keyFile);
      await f.create().tick();assert.equal(f.coordinator().status().phase,"handoff-armed");
    }finally{controller?.stopPolling?.();f.cleanup();}
  }
});
// 0.1.61 (Sean, 2026-09-29): Move takes a 0.1.60 key off a folder that syncs
// to the cloud. The saved references follow the verified copy of the same
// key, and backups keep running once the old file is gone.
test("the saved references follow a moved copy of the same recovery key, and refuse another key",async()=>{
  const f=fixture();try{
    await f.enable();
    assert.equal(await f.controller.boundKeyFile(),realpathSync(f.keyFile));
    const moved=path.join(f.root,"moved");mkdirSync(moved);const copy=path.join(moved,"murage-recovery-key.txt");copyFileSync(f.keyFile,copy);
    const other=path.join(moved,"other-key.txt");writeFileSync(other,fakeKey.replace("age1"+"q".repeat(58),"age1"+"z".repeat(58)),{mode:0o600});
    await assert.rejects(f.controller.rebindKeyFile(other),/BACKUP_REFERENCE_CHANGED/);
    await f.controller.rebindKeyFile(copy);
    assert.equal(await f.controller.boundKeyFile(),realpathSync(copy));
    rmSync(f.keyFile);
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));await f.controller.tick();
    assert.equal(f.coordinator().status().phase,"handoff-armed");
    const next=f.create();await next.resumeOffline();
    assert.equal(f.coordinator().status().phase,"return-pending");
    assert.ok(f.calls.includes("capture"));
  }finally{f.cleanup();}
});

// ---- First run: the default folder, no picker, no confirmation dialog.
test("first-run setup request: only {firstRun:true} alone is accepted; every other shape stays rejected", () => {
  assert.deepEqual(setUpBackupsRequest([{ firstRun: true }]), { existingKey: false, firstRun: true });
  for (const bad of [[{ firstRun: false }], [{ firstRun: "yes" }], [{ firstRun: 1 }], [{ firstRun: true, existingKey: true }], [{ firstRun: true, existingKey: false }], [{ firstRun: true, other: 1 }], [{ firstRun: true }, { firstRun: true }]]) assert.equal(setUpBackupsRequest(bad), null, JSON.stringify(bad));
  // The existing shapes are unchanged.
  assert.deepEqual(setUpBackupsRequest([{}]), { existingKey: false });
  assert.deepEqual(setUpBackupsRequest([{ existingKey: true }]), { existingKey: true });
});

test("first-run setup uses the default folder and opens no dialog", async () => {
  const dialogs = [];
  const f = fixture(({ root, destination }) => ({
    defaultDestination: async () => { dialogs.push("default"); return path.join(root, "default-backups"); },
    chooseDestination: async () => { dialogs.push("folder-picker"); return destination; },
    chooseKey: async () => { dialogs.push("key-picker"); return null; },
    confirmReferences: async () => { dialogs.push("confirm"); return true; },
    createRecoveryKey: async chosen => { dialogs.push("create-key"); assert.equal(chosen, realpathSync.native(path.join(root, "default-backups"))); return madeKey(root); },
  }));
  try {
    const status = await f.controller.setUpBackups({ existingKey: false, firstRun: true });
    assert.deepEqual(dialogs, ["default", "create-key"]);
    assert.equal(status.refs.destinationLabel.length > 0, true);
    assert.equal(status.created.label, "made-key.txt");
  } finally { f.cleanup(); }
});

test("first-run setup without a default folder is unavailable and asks nothing", async () => {
  const dialogs = [];
  const f = fixture(({ destination }) => ({
    chooseDestination: async () => { dialogs.push("folder-picker"); return destination; },
    confirmReferences: async () => { dialogs.push("confirm"); return true; },
  }));
  try {
    await assert.rejects(f.controller.setUpBackups({ existingKey: false, firstRun: true }), /BACKUP_UNAVAILABLE/);
    assert.deepEqual(dialogs, []);
  } finally { f.cleanup(); }
});

// Settings L5. The renderer's firstRun flag asks; the host decides. Only a
// data folder that has never had backups may set them up without the one
// confirmation, so a renderer can never use the flag to skip it.
test("first-run setup is refused, before any folder or key, wherever backups were set up before", async () => {
  const cases = [
    ["configured, then turned off", async f => { await f.enable(); const s = f.coordinator().status(); await f.controller.configure(s.revision, { ...s.schedule, enabled: false }); }],
    ["a key Murage already knows", async () => {}, { recoveryKeyKnown: () => true }],
    ["the person chose backups off", async f => { await f.controller.finishFirstRun("off"); }],
  ];
  for (const [label, prepare, extra = {}] of cases) {
    const dialogs = [];
    const f = fixture(({ root }) => ({
      ...extra,
      defaultDestination: async () => { dialogs.push("default"); return path.join(root, "default-backups"); },
      confirmReferences: async () => { dialogs.push("confirm"); return true; },
      createRecoveryKey: async () => { dialogs.push("create-key"); return madeKey(root); },
    }));
    try {
      await prepare(f);
      const before = await f.controller.status();
      assert.equal(before.firstRun.eligible, false, label);
      await assert.rejects(f.controller.setUpBackups({ existingKey: false, firstRun: true }), /BACKUP_FIRST_RUN_DONE/, label);
      assert.deepEqual(dialogs.filter(d => d !== "confirm"), [], label);
      assert.deepEqual((await f.controller.status()).refs, before.refs, label);
    } finally { f.cleanup(); }
  }
});

test("the first run ends verified only on a re-checked receipt, or off by the person's choice, and the ending stands", async () => {
  const asked = [];
  const f = fixture({ firstRunChanged: async (...args) => { asked.push(args.length); } });
  try {
    assert.deepEqual((await f.controller.status()).firstRun, { eligible: true, completed: null, owed: true });
    await f.enable();
    // On, but no checked backup yet: not verified.
    await assert.rejects(f.controller.finishFirstRun("verified"), /BACKUP_FIRST_RUN_UNVERIFIED/);
    f.setNow(Date.parse("2026-09-13T09:01:00Z")); await f.controller.tick();
    const resumed = f.create({ firstRunChanged: async (...args) => { asked.push(args.length); } }); await resumed.resumeOffline(); resumed.completeReturn();
    const done = await resumed.finishFirstRun("verified");
    assert.deepEqual(done.firstRun, { eligible: false, completed: "verified", owed: false });
    // A later "off" changes nothing: a step verified now stays verified, backups stay on.
    const again = await resumed.finishFirstRun("off");
    assert.equal(again.firstRun.completed, "verified"); assert.equal(again.enabled, true);
    // The harness is only ever asked to look again; it is told no state.
    assert.ok(asked.length >= 2); assert.deepEqual(asked.filter(n => n !== 0), []);
  } finally { f.cleanup(); }
  const g = fixture();
  try {
    await g.enable();
    const off = await g.controller.finishFirstRun("off");
    assert.equal(off.enabled, false); assert.deepEqual(off.firstRun, { eligible: false, completed: "off", owed: false });
  } finally { g.cleanup(); }
});

// Astra r2 R1-5: a permanent "verified" never answers for a folder or key
// that changed after it. Verified is derived from the receipt of the folder
// and key in use NOW, so a reconfigured schedule whose backup failed is not.
test("a verified first run does not survive reconfiguration to another folder whose backup failed", async () => {
  let dest;
  const f = fixture(({ destination }) => { dest = destination; return { chooseDestination: async () => dest }; });
  try {
    await f.arm();
    const first = f.create(); await first.resumeOffline(); first.completeReturn();
    assert.equal((await first.finishFirstRun("verified")).firstRun.completed, "verified");
    // Turn off, point at another folder, turn back on.
    let s = f.coordinator().status();
    await first.configure(s.revision, { ...s.schedule, enabled: false });
    const other = path.join(f.root, "other-archives"); mkdirSync(other); dest = other;
    const picked = await first.selectReferences();
    s = f.coordinator().status();
    await first.configure(s.revision, { ...choices, ...Object.fromEntries(["installationRef", "destinationRef", "recoveryRef"].map(key => [key, picked.refs[key]])), allowIdleRestart: true });
    first.stopPolling();
    for (let attempt = 0; attempt < 100 && first.isPreparing(); attempt++) await new Promise(resolve => setImmediate(resolve));
    // And the new folder's backup fails.
    f.setNow(Date.parse("2026-09-14T09:01:00Z")); await f.create().tick();
    try { await f.create({ capture: async () => { throw Error("capture failed"); } }).resumeOffline(); } catch { /* the failed capture */ }
    // Remounted: the old record no longer answers "verified".
    const remount = f.create();
    const status = await remount.status();
    assert.notEqual(status.firstRun.completed, "verified");
    assert.equal(status.firstRun.eligible, false);
    await assert.rejects(remount.finishFirstRun("verified"), /BACKUP_FIRST_RUN_UNVERIFIED|BACKUP_BUSY/);
  } finally { f.cleanup(); }
});

// Astra r2 High: losing backup-first-run.json after "keep backups off" must
// never make this folder look new. The harness's own record and the
// coordinator's moved revision each still say the step ended.
test("a lost opt-out record never re-enables automatic setup", async () => {
  const dialogs = [];
  const f = fixture(({ root }) => ({
    defaultDestination: async () => { dialogs.push("default"); return path.join(root, "default-backups"); },
    createRecoveryKey: async () => { dialogs.push("create-key"); return madeKey(root); },
  }));
  try {
    assert.equal((await f.controller.status()).firstRun.eligible, true);
    await f.controller.finishFirstRun("off");
    // The harness latches the ending it derived into its own record.
    writeFileSync(path.join(f.installation, "setup-backup.json"), JSON.stringify({ version: 2, owed: true, ending: "off", at: 1 }));
    rmSync(path.join(f.root, "control", "backup-first-run.json"));
    let status = await f.controller.status();
    assert.equal(status.firstRun.eligible, false); assert.equal(status.firstRun.completed, "off");
    await assert.rejects(f.controller.setUpBackups({ existingKey: false, firstRun: true }), /BACKUP_FIRST_RUN_DONE/);
    // Even with the harness's record lost too, the coordinator's revision moved.
    rmSync(path.join(f.installation, "setup-backup.json"));
    status = await f.controller.status();
    assert.equal(status.firstRun.eligible, false);
    await assert.rejects(f.controller.setUpBackups({ existingKey: false, firstRun: true }), /BACKUP_FIRST_RUN_DONE/);
    assert.deepEqual(dialogs, []);
  } finally { f.cleanup(); }
  // A folder the harness never marked as owing the step is not eligible.
  const g = fixture({ setupOwed: false });
  try { assert.equal((await g.controller.status()).firstRun.eligible, false); } finally { g.cleanup(); }
});

// Astra r2 High: a corrupt first-run record while setup is pending must not
// trap the step. The person's explicit choice replaces it, and the corrupt
// file is kept aside.
test("a corrupt first-run record is replaced by the person's explicit choice", async () => {
  for (const choice of ["off", "verified"]) {
    const f = fixture();
    try {
      if (choice === "verified") { await f.arm(); const resumed = f.create(); await resumed.resumeOffline(); resumed.completeReturn(); }
      mkdirSync(path.join(f.root, "control"), { recursive: true });
      writeFileSync(path.join(f.root, "control", "backup-first-run.json"), "not json");
      const before = await f.controller.status();
      assert.equal(before.firstRun.eligible, false, choice);
      if (choice === "off") assert.equal(before.firstRun.owed, true, choice);
      const after = await f.create().finishFirstRun(choice);
      assert.equal(after.firstRun.completed, choice, choice);
      assert.equal(f.coordinator().firstRunRecord().state, choice, choice);
      assert.ok(readdirSync(path.join(f.root, "control")).some(name => name.startsWith("backup-first-run.unreadable-")), choice);
    } finally { f.cleanup(); }
  }
});

// Astra r2 High: a computer where backups cannot run yet still owes the
// step, so status says so and "Keep backups off" works there.
test("an unsupported computer keeps the way out: owed is reported and off can be chosen", async () => {
  const f = fixture({ supported: () => false });
  try {
    const status = await f.controller.status();
    assert.equal(status.supported, false); assert.equal(status.firstRun.owed, true);
    const off = await f.controller.finishFirstRun("off");
    assert.equal(off.firstRun.completed, "off"); assert.equal(off.firstRun.owed, false);
  } finally { f.cleanup(); }
  // A backup host that could not start at all still reports an owed step.
  const root = mkdtempSync(path.join(tmpdir(), "murage-hostless-"));
  try {
    assert.deepEqual(firstRunWithoutHost(root), { eligible: false, completed: null, owed: false });
    writeFileSync(path.join(root, "setup-backup.json"), JSON.stringify({ version: 2, owed: true, ending: null, at: 0 }));
    assert.deepEqual(firstRunWithoutHost(root), { eligible: false, completed: null, owed: true });
    writeFileSync(path.join(root, "setup-backup.json"), JSON.stringify({ version: 2, owed: true, ending: "off", at: 0 }));
    assert.deepEqual(firstRunWithoutHost(root), { eligible: false, completed: "off", owed: false });
    // Astra final2 Medium: a saved "verified" stands only while a receipt of the current folder and key exists (server/setup-backup.ts
    // deriveSetupBackup). Without a host no receipt can be checked, so the step is still pending and keeps its way out.
    writeFileSync(path.join(root, "setup-backup.json"), JSON.stringify({ version: 2, owed: true, ending: "verified", at: 0 }));
    assert.deepEqual(firstRunWithoutHost(root), { eligible: false, completed: null, owed: true });
    // A record that was never owed reports nothing to do, whatever its ending.
    writeFileSync(path.join(root, "setup-backup.json"), JSON.stringify({ version: 2, owed: false, ending: "verified", at: 0 }));
    assert.deepEqual(firstRunWithoutHost(root), { eligible: false, completed: null, owed: false });
  } finally { safeWipeSync(root); }
});
test("1.0.7 RC6: a backup-mode run past its ceiling is recorded as a timeout, reopens normally once, and keeps that reason",async()=>{
  const f=fixture();let finish,running;try{
    await f.arm();
    const host=f.create({capture:async()=>{f.calls.push("capture");await new Promise((_resolve,reject)=>{finish=reject;});}});
    running=host.resumeOffline();void running.catch(()=>{});
    for(let attempt=0;attempt<100&&!finish;attempt++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(typeof finish,"function","capture must be under way");assert.equal(f.coordinator().status().phase,"capturing");
    assert.equal(host.abandonOffline(),true);
    let s=f.coordinator().status();assert.equal(s.phase,"needs-review");assert.deepEqual({stage:s.captureFailure.stage,code:s.captureFailure.code},{stage:"capture",code:"RECOVERY_WORKER_TIMEOUT"});
    // The stuck worker is stopped by the shutdown; its own error never replaces the timeout.
    finish(Object.assign(Error("stopped"),{code:"RECOVERY_OPERATION_FAILED"}));await assert.rejects(running,/REVIEW_REQUIRED/);
    s=f.coordinator().status();assert.equal(s.captureFailure.code,"RECOVERY_WORKER_TIMEOUT");assert.equal(s.phase,"needs-review");
    assert.equal(f.calls.filter(x=>x==="normal").length,1);
    // A later attempt in the same process never starts it after all, and a second give-up is a no-op.
    await assert.rejects(host.resumeOffline(),/REVIEW_REQUIRED/);assert.equal(host.abandonOffline(),false);assert.equal(f.calls.filter(x=>x==="capture").length,1);
  }finally{finish?.(Error("done"));await running?.catch(()=>{});f.cleanup();}
});
test("1.0.7 RC6: giving up before the capture starts stops the run, and a finished backup is never given up",async()=>{
  const f=fixture();try{
    await f.arm();const host=f.create();
    assert.equal(host.abandonOffline(),true);assert.equal(f.coordinator().status().phase,"needs-review");assert.equal(f.coordinator().status().captureFailure.stage,"precondition");
    await assert.rejects(host.resumeOffline(),/REVIEW_REQUIRED/);assert.equal(f.calls.includes("capture"),false);
  }finally{f.cleanup();}
  const g=fixture();try{
    await g.arm();const host=g.create();await host.resumeOffline();assert.equal(g.coordinator().status().phase,"return-pending");
    assert.equal(host.abandonOffline(),false);assert.equal(g.coordinator().status().phase,"return-pending");
  }finally{g.cleanup();}
});
test("1.0.7 RC6: a capture that finishes after its run was given up never replaces the timeout with a receipt",async()=>{
  const f=fixture();let finish,running;try{
    await f.arm();
    const host=f.create({capture:async request=>{await new Promise(resolve=>{finish=resolve;});return f.host.capture(request);}});
    running=host.resumeOffline();void running.catch(()=>{});
    for(let attempt=0;attempt<100&&!finish;attempt++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(host.abandonOffline(),true);finish();await assert.rejects(running,/REVIEW_REQUIRED/);
    const s=f.coordinator().status();assert.equal(s.phase,"needs-review");assert.equal(s.captureFailure.code,"RECOVERY_WORKER_TIMEOUT");assert.equal(s.lastVerified,undefined);
  }finally{finish?.();await running?.catch(()=>{});f.cleanup();}
});
test("1.0.7 RC6: a give-up that cannot set the job aside throws, so the app does not reopen into the same backup",async()=>{
  const f=fixture();try{
    await f.arm();const coordinator=f.coordinator();coordinator.failHandoff=()=>{throw Error("BACKUP_STATE_UNWRITABLE");};
    const host=f.create({coordinator});assert.throws(()=>host.abandonOffline(),/BACKUP_STATE_UNWRITABLE/);
  }finally{f.cleanup();}
});
// 1.0.9 Sentinel (GAP-SENTINEL-109 section 4.2): the health publisher hears about a backup outcome only after the
// coordinator committed it, so a published verification always has its receipt on disk.
test("1.0.9 Sentinel: a verified backup is published to health only after its receipt is committed",async()=>{
  const f=fixture();try{
    await f.arm();const published=[];
    const host=f.create({publishBackupStatus:event=>{const s=f.coordinator().status();published.push({...event,phase:s.phase,receipt:Boolean(s.lastVerified&&s.lastVerified.jobId===s.job?.id)});}});
    await host.resumeOffline();
    assert.deepEqual(published,[{result:"verified",code:"verified",phase:"return-pending",receipt:true}]);
  }finally{f.cleanup();}
});
test("1.0.9 Sentinel: a failed capture is published after the review state is committed; a throwing publisher changes nothing",async()=>{
  const f=fixture(()=>({capture:async()=>{throw Error("BACKUP_UNCLASSIFIED_COMPONENT");}}));try{
    await f.arm();const published=[];
    const host=f.create({publishBackupStatus:event=>{published.push({...event,phase:f.coordinator().status().phase});throw Error("health unavailable");}});
    await assert.rejects(host.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    assert.deepEqual(published,[{result:"failed",code:"failed",phase:"needs-review"}]);
    assert.equal(f.coordinator().status().captureFailure.code,"BACKUP_UNCLASSIFIED_COMPONENT");
  }finally{f.cleanup();}
});
test("1.0.9 Sentinel: a run given up at its ceiling is published as the failed capture the coordinator stored, after it is set aside",async()=>{
  const f=fixture();let finish,running;try{
    await f.arm();const published=[];
    const host=f.create({capture:async()=>{await new Promise((_resolve,reject)=>{finish=reject;});},publishBackupStatus:event=>published.push({...event,phase:f.coordinator().status().phase})});
    running=host.resumeOffline();void running.catch(()=>{});
    for(let attempt=0;attempt<100&&!finish;attempt++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(host.abandonOffline(),true);
    assert.deepEqual(published[0],{result:"failed",code:"capture-failed",phase:"needs-review"});
  }finally{finish?.(Error("done"));await running?.catch(()=>{});f.cleanup();}
});
test("1.0.9 Sentinel S01: bindingCurrent answers the live folder/key check, null only when it cannot be checked",async()=>{
  const f=fixture();try{
    assert.equal(await f.create().bindingCurrent(),false,"nothing set up: not current");
    await f.arm();await f.create().resumeOffline();
    assert.ok(f.coordinator().status().lastVerified,"a verified receipt");
    assert.equal(await f.create().bindingCurrent(),true,"the verified folder and key are the ones in use");
    assert.equal(await f.create({readProtected:async()=>{throw Error("BACKUP_BINDINGS_UNAVAILABLE");}}).bindingCurrent(),null,"an unreadable saved choice is unknown");
    writeFileSync(f.keyFile+".new",fakeKey,{mode:0o600});renameSync(f.keyFile+".new",f.keyFile);
    assert.equal(await f.create().bindingCurrent(),false,"a replaced key file is not the verified one");
    rmSync(f.keyFile);
    assert.equal(await f.create().bindingCurrent(),false,"a missing key file is not current");
  }finally{f.cleanup();}
});

// 1.0.13 BACKUP-BUDGET-A: one time limit, decided before the relaunch, carried on it, never written down.
const MIN=60_000,sizedDatabase=(installation,bytes)=>{const file=path.join(installation,"messages.db");writeFileSync(file,"");truncateSync(file,bytes);};
function budgetFixture({bytes=9*1024**3,runMs=31*MIN}={}){
  const seen={relaunch:[],request:null,noted:[]};let f;
  f=fixture(({installation})=>{sizedDatabase(installation,bytes);return{
    // The budget is a function of the database size, not of the disk the test runs on: a runner with less free space than the sparse 9 GiB file needs must not fail it.
    freeBytes:async()=>1024**4,
    relaunch:async(mode,argument)=>{seen.relaunch.push(argument);f.calls.push(mode);},
    noteBudget:budget=>seen.noted.push({...budget,phase:f.coordinator().status().phase}),
  };});
  const capture=f.host.capture;
  const longCapture=async request=>{seen.request=request;f.setNow(f.host.now()+runMs);return capture(request);};
  return{f,seen,longCapture,argv:()=>["murage","--murage-backup-mode",seen.relaunch.at(-1)]};
}
test("a run past 30:30 under the new budget completes, and the ceiling stands off",async()=>{
  const {f,seen,longCapture,argv}=budgetFixture();try{
    await f.arm();
    assert.match(seen.relaunch[0],/^--murage-backup-budget=[0-9a-f-]{36}:\d+$/);
    const host=f.create({capture:longCapture,argv});
    const ceilingMs=host.offlineCeilingMs();assert.equal(ceilingMs,87*MIN);
    let scheduled;
    const outcome=await runOfflineBackup({run:()=>host.resumeOffline(),abandon:()=>{throw Error("given up");},returnToWorkspace:async()=>{},shutdownStarted:()=>false,showBackupMode:()=>{},destroyProgress:()=>{},ceilingMs,setTimer:(_fn,ms)=>{scheduled=ms;return 1;},clearTimer:()=>{}});
    assert.equal(outcome,"verified");assert.equal(scheduled,87*MIN);
    assert.equal(seen.request.maxDurationMs,82*MIN);
    assert.equal(f.coordinator().status().phase,"return-pending");
    assert.deepEqual(seen.noted.map(n=>[n.budgetMs,n.phase]),[[82*MIN,"offline-claimed"]]);
    assert.equal(f.coordinator().status().job.handoff.id,seen.noted[0].handoffId);
  }finally{f.cleanup();}
});
test("nothing about the budget is written to the coordinator state",async()=>{
  const {f,seen,longCapture,argv}=budgetFixture();try{
    await f.arm();await f.create({capture:longCapture,argv}).resumeOffline();
    const state=readFileSync(path.join(f.root,"control","backup-coordinator.json"),"utf8");
    assert.equal(state.includes("budget"),false);assert.equal(JSON.parse(state).schedule.maxDurationMs,60000);assert.ok(seen.request);
    assert.deepEqual(readdirSync(path.join(f.root,"control")).filter(name=>name.includes("budget")),[]);
  }finally{f.cleanup();}
});
test("a missing, stale, doubled or out-of-range budget argument runs on the stored limit",async()=>{
  for(const argv of [argument=>[],argument=>[argument,argument],argument=>[argument.replace(/[0-9a-f]{8}-/,"00000000-")],argument=>[argument.replace(/:\d+$/,":14400001")],argument=>[argument.replace(/:\d+$/,":59999")]]){
    const {f,seen}=budgetFixture();try{
      await f.arm();const host=f.create({capture:async request=>{seen.request=request;return f.host.capture(request);},argv:()=>argv(seen.relaunch[0])});
      assert.equal(host.offlineCeilingMs(),35*MIN);await host.resumeOffline();assert.equal(seen.request.maxDurationMs,60000);
    }finally{f.cleanup();}
  }
});
test("a database whose size cannot be read means the stored limit, not a smaller estimate",async()=>{
  const fs=createRequire(import.meta.url)("node:fs"),original=fs.lstatSync;
  const {f,seen}=budgetFixture();try{
    fs.lstatSync=(file,...rest)=>{if(String(file).endsWith("messages.db-wal"))throw Object.assign(Error("drive error"),{code:"EIO"});return original(file,...rest);};syncBuiltinESMExports();
    await f.arm();assert.ok(seen.relaunch[0].endsWith(":60000"));
  }finally{fs.lstatSync=original;syncBuiltinESMExports();f.cleanup();}
});
test("an empty database gets the plain margin",async()=>{
  const {f,seen}=budgetFixture({bytes:0});try{
    await f.arm();assert.ok(seen.relaunch[0].endsWith(":"+10*MIN));
  }finally{f.cleanup();}
});
test("a manual run after a long one also counts how long that took",async()=>{
  const {f,seen,longCapture,argv}=budgetFixture({bytes:1024,runMs:50*MIN});try{
    await f.arm();const host=f.create({capture:longCapture,argv});await host.resumeOffline();host.completeReturn();
    const next=f.create();await next.runNow(f.coordinator().status().revision);
    assert.ok(seen.relaunch.at(-1).endsWith(":"+(110*MIN)));
  }finally{f.cleanup();}
});
test("an install after a long pre-upgrade backup passes",async()=>{
  const {f,seen,longCapture,argv}=budgetFixture({runMs:40*MIN}),candidate=updateCandidate();try{
    await f.enable(true);assert.equal((await f.controller.requestUpgrade(candidate)).status,"deferred");
    assert.equal(seen.relaunch.length,1);await f.create({capture:longCapture,argv}).resumeOffline();assert.equal(seen.request.maxDurationMs,82*MIN);
    const next=f.create();await next.verifyUpgrade(candidate);assert.equal((await next.markUpgradeInstallRequested(candidate)).status,"continue");
    await f.create().completeUpgrade(candidate.version);assert.equal(f.coordinator().status().phase,"upgrade-complete");
  }finally{f.cleanup();}
});
test("a closed-app run takes its budget from memory",async()=>{
  const {f,seen,longCapture}=budgetFixture();try{
    await f.enable(false,true);f.setNow(Date.parse("2026-09-13T09:01:00Z"));
    const result=await f.create({assertClosedStartup:async()=>{},capture:longCapture}).runClosedDue();
    assert.equal(result.status,"verified");assert.equal(seen.request.maxDurationMs,82*MIN);assert.equal(seen.relaunch.length,0);
    assert.equal(seen.noted[0].budgetMs,82*MIN);
  }finally{f.cleanup();}
});
// BACKUP-SILENT-STOP (1.0.13): a crash during a backup stops the schedule. The
// crash writes no failure note, and the notice used to read that as "nothing
// to say". These drive the real coordinator and host over a real state file.
const crashMidCapture=f=>{const c=f.coordinator(),{id,bindingRevision,installationIdentity}=c.status().job.handoff;c.claimHandoff(id,bindingRevision,installationIdentity);c.beginHandoffCapture(id);assert.equal(f.coordinator().status().phase,"capturing");};
const inbox=f=>{const posted=[],shown=[],userData=path.join(f.root,"user-data");mkdirSync(userData,{recursive:true});
  return{posted,shown,announce:status=>announceBackupFailure({status,userData,post:async body=>{posted.push(body);return body.action==="report"?{reported:true,sentence:"said"}:{cleared:true};},showNotice:sentence=>shown.push(sentence)})};};
const restart=async f=>{const host=f.create();await host.tick();return host;};

test("BACKUP-SILENT-STOP: one crash mid-capture keeps a silent retry row with the reason in plain words",async()=>{
  const f=fixture();try{await f.arm();crashMidCapture(f);const notices=inbox(f);
    // The commit that finds the crash is the one the desktop announces on.
    const stops=[];const host=f.create({coordinator:new BackupCoordinator({stateDirectory:path.join(f.root,"control"),now:()=>Date.parse("2026-09-13T09:02:00Z"),onCommitted:state=>stops.push(backupStopCommitted(state))})});
    await host.tick();assert.deepEqual(stops,[true]);
    const status=host.internalStatus();
    assert.equal(status.phase,"needs-review");assert.equal(status.reviewReason,"interrupted");assert.equal(status.enabled,true);
    await notices.announce(status);
    assert.equal(notices.posted[0].action,"report");assert.equal(notices.posted[0].next,"automatic");assert.equal(notices.shown.length,0);
    const sentence=captureFailureSentence(status.captureFailure);
    assert.match(sentence,/stopped without finishing/);assert.doesNotMatch(sentence,/BACKUP_|RECOVERY_|—/);
    // Every later start keeps the row and sends no second notification.
    await notices.announce((await restart(f)).internalStatus());
    assert.deepEqual(notices.posted.map(body=>body.action),["report","report"]);assert.equal(notices.posted[1].notify,false);assert.equal(notices.shown.length,0);
  }finally{f.cleanup();}
});
test("BACKUP-SILENT-STOP: two crashes keep the row until a checked backup, and nothing clears the notice until a backup succeeds",async()=>{
  const f=fixture();try{await f.arm();const first=f.coordinator().status().job.id;crashMidCapture(f);const notices=inbox(f);
    const host=await restart(f);await notices.announce(host.internalStatus());
    // The owner presses Clear and try again. The schedule runs again, but nothing is protected yet.
    await host.clearReview(host.internalStatus().revision);
    const cleared=host.internalStatus();assert.equal(cleared.phase,"idle");assert.equal(cleared.captureFailure,undefined);
    await notices.announce(cleared);
    assert.equal(notices.posted.at(-1).action,"report");assert.equal(notices.posted.at(-1).next,"retry");assert.equal(notices.posted.at(-1).notify,false);assert.equal(notices.shown.length,0);
    // A restart in between loses the server's memory of the row, not the row.
    await notices.announce((await restart(f)).internalStatus());
    assert.equal(notices.posted.at(-1).action,"report");assert.equal(notices.posted.at(-1).next,"retry");
    // Back up now crashes as well: a new failure, so a new notification.
    const again=f.create();await again.runNow(again.internalStatus().revision);
    assert.notEqual(f.coordinator().status().job.id,first);crashMidCapture(f);
    const second=await restart(f);assert.equal(second.internalStatus().reviewReason,"interrupted");
    await notices.announce(second.internalStatus());
    assert.equal(notices.posted.at(-1).next,"automatic");assert.equal(notices.shown.length,1);
    // Only a backup that verifies takes it down.
    await second.clearReview(second.internalStatus().revision);
    await notices.announce(second.internalStatus());assert.equal(notices.posted.at(-1).action,"report");
    const third=f.create();await third.runNow(third.internalStatus().revision);
    await f.create().resumeOffline();f.create().completeReturn();
    const ended=f.create().internalStatus();assert.equal(ended.phase,"returned");assert.equal(ended.retainedFailure,undefined);
    await notices.announce(ended);assert.deepEqual(notices.posted.at(-1),{action:"clear"});
  }finally{f.cleanup();}
});
test("BACKUP-SILENT-STOP: a crash is never explained by an earlier backup's reason",async()=>{
  const f=fixture();try{await f.arm();const c=f.coordinator();
    c.recordCaptureFailure({stage:"references",code:"BACKUP_FOLDER_MISSING"});
    f.setNow(Date.parse("2026-09-13T09:05:00Z"));crashMidCapture(f);
    const status=(await restart(f)).internalStatus();
    assert.equal(status.captureFailure.code,"RECOVERY_OPERATION_FAILED");
  }finally{f.cleanup();}
});
test("BACKUP-SILENT-STOP: a reason recorded for this attempt still wins over the generic one",async()=>{
  const f=fixture();try{await f.arm();crashMidCapture(f);
    f.setNow(Date.parse("2026-09-13T09:10:00Z"));f.coordinator().recordCaptureFailure({stage:"capture",code:"BACKUP_FILE_IN_USE"});
    assert.equal((await restart(f)).internalStatus().captureFailure.code,"BACKUP_FILE_IN_USE");
  }finally{f.cleanup();}
});
test("BACKUP-SILENT-STOP: daily backups turned off keep the notice, in those words, until a backup succeeds",async()=>{
  const f=fixture();try{await f.arm();crashMidCapture(f);const notices=inbox(f);const host=await restart(f);
    const {schedule,revision}=host.internalStatus();f.coordinator().configure(revision,{...schedule,enabled:false});
    const raw=f.coordinator().status();assert.equal(raw.enabled,false);assert.equal(raw.phase,"needs-review");
    await f.create().clearReview(raw.revision);
    const status=f.create().internalStatus();assert.equal(status.retainedFailure.code,"RECOVERY_OPERATION_FAILED");
    await notices.announce(status);assert.equal(notices.posted.at(-1).action,"report");assert.equal(notices.posted.at(-1).next,"off");
  }finally{f.cleanup();}
});
test("BACKUP-SILENT-STOP: a reason that can't be saved keeps the job in review, so the notice can't be lost",async()=>{
  const f=fixture();try{await f.arm();crashMidCapture(f);const host=await restart(f);
    const coordinator=f.coordinator();coordinator.recordCaptureFailure=()=>{throw Error("disk full");};
    const stuck=f.create({coordinator});
    await assert.rejects(stuck.clearReview(stuck.internalStatus().revision),/BACKUP_STATE_SAVE_FAILED/);
    const status=host.internalStatus();assert.equal(status.phase,"needs-review");assert.equal(status.reviewReason,"interrupted");
    assert.equal(backupFailureNotice(status,null).body.action,"report");
  }finally{f.cleanup();}
});
test("BACKUP-SILENT-STOP: a failed reopen after a verified backup is not a stopped backup",async()=>{
  const f=fixture();try{await f.arm();
    const host=f.create({relaunch:async mode=>{if(mode==="normal"){f.setNow(Date.parse("2026-09-13T09:30:00Z"));throw Error("window");}f.calls.push(mode);}});
    await host.resumeOffline().catch(()=>{});
    const status=f.coordinator().status();assert.equal(status.phase,"return-pending");assert.ok(status.lastVerified);
    assert.equal(status.retainedFailure,undefined);
  }finally{f.cleanup();}
});

// The Backups page's green sign asks the desktop app; each answer below is read from the real status.
const NOTHING_LEFT_OUT={count:0,items:[],bots:{}};
async function backedUp(f){
  await f.arm();const capture=async request=>({...await f.host.capture(request),skipped:NOTHING_LEFT_OUT});
  await f.create({capture}).resumeOffline();f.create().completeReturn();
  f.setNow(Date.parse("2026-09-13T10:00:00Z"));
  const s=await f.create().status();assert.equal(s.phase,"returned");assert.ok(s.lastVerified);return s;
}
test("backup status: a finished backup answers every question the green sign asks",async()=>{
  const f=fixture();try{const s=await backedUp(f);
    assert.equal(s.binding,"current");assert.equal(s.file,"there");assert.equal(s.lastAttempt,"succeeded");assert.equal(s.lastSkipped.count,0);assert.deepEqual(s.lastSkipped.items,[]);
  }finally{f.cleanup();}
});
test("backup status: a worker that says nothing about what it left out is not read as nothing left out",async()=>{
  const f=fixture();try{await f.arm();await f.create().resumeOffline();f.create().completeReturn();
    const s=await f.create().status();assert.ok(s.lastVerified);assert.equal(s.lastSkipped,undefined);
  }finally{f.cleanup();}
});
test("backup status: a folder, key or data folder that changed, went away or can't be checked is said",async()=>{
  for(const [name,change,want] of [
    ["folder renamed",f=>renameSync(f.destination,f.destination+"-old"),"folder-missing"],
    ["folder replaced",f=>{renameSync(f.destination,f.destination+"-old");mkdirSync(f.destination);},"changed"],
    ["key gone",f=>rmSync(f.keyFile),"key-missing"],
    ["key edited",f=>appendFileSync(f.keyFile,"# more\n"),"changed"],
    ["data folder replaced",f=>{renameSync(f.installation,f.installation+"-old");mkdirSync(f.installation);},"changed"],
  ]){const f=fixture();try{await backedUp(f);change(f);assert.equal((await f.create().status()).binding,want,name);}finally{f.cleanup();}}
  const f=fixture();try{await backedUp(f);assert.equal((await f.create({readProtected:async()=>{throw Error("locked");}}).status()).binding,"unknown");}finally{f.cleanup();}
});
test("backup status: Back up now refused after a good backup is remembered, also after a restart, until a new backup succeeds",async()=>{
  const f=fixture();try{await backedUp(f);const host=f.create();
    renameSync(f.destination,f.destination+"-old");mkdirSync(f.destination);
    await assert.rejects(host.runNow(host.internalStatus().revision),/BACKUP_REFERENCE_CHANGED/);
    assert.equal((await host.status()).lastAttempt,"refused");assert.equal((await f.create().status()).lastAttempt,"refused");
    // The folder is put back: it matches again, but the refused run still has no good one after it.
    safeWipeSync(f.destination);renameSync(f.destination+"-old",f.destination);
    const back=await f.create().status();assert.equal(back.binding,"current");assert.equal(back.lastAttempt,"refused");
    f.setNow(Date.parse("2026-09-13T10:05:00Z"));const again=f.create();await again.runNow(again.internalStatus().revision);await f.create().resumeOffline();f.create().completeReturn();
    assert.equal((await f.create().status()).lastAttempt,"succeeded");
  }finally{f.cleanup();}
});
test("backup status: Back up now refused because a bot works, then a restart: still not answered",async()=>{
  const f=fixture();try{await backedUp(f);const host=f.create({prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}});
    await assert.rejects(host.runNow(host.internalStatus().revision),/BACKUP_WORK_ACTIVE/);
    assert.equal((await f.create().status()).lastAttempt,"refused");
  }finally{f.cleanup();}
});
test("backup status: clearing a failed backup hides the stop but the failure stays until a new backup succeeds",async()=>{
  const f=fixture();try{await backedUp(f);
    f.setNow(Date.parse("2026-09-14T09:01:00Z"));appendFileSync(f.keyFile,"# more\n");
    await f.create().tick();assert.equal((await f.create().status()).phase,"needs-review");
    const host=f.create();await host.clearReview(host.internalStatus().revision);
    const s=await f.create().status();assert.equal(s.phase,"idle");assert.equal(s.captureFailure,undefined);assert.equal(s.lastAttempt,"refused");
    // A record that can't be read is no proof that the last attempt ended well.
    writeFileSync(path.join(f.root,"control","backup-last-attempt.json"),"{");
    assert.equal((await f.create().status()).lastAttempt,"unknown");
  }finally{f.cleanup();}
});
test("backup status: a Back up now that waited is still open after the schedule is saved again and the folder is back",async()=>{
  const f=fixture();try{await backedUp(f);const host=f.create();
    renameSync(f.destination,f.destination+"-old");await host.runNow(host.internalStatus().revision);host.stopPolling();
    assert.equal((await f.create().status()).phase,"waiting");assert.notEqual((await f.create().status()).lastAttempt,"succeeded");
    for(const enabled of [false,true]){const {schedule,revision}=f.coordinator().status(),saving=f.create();await saving.configure(revision,{...schedule,enabled,allowIdleRestart:true});saving.stopPolling();assert.equal(f.coordinator().status().revision,revision+1);}
    renameSync(f.destination+"-old",f.destination);
    const s=await f.create().status();assert.equal(s.phase,"idle");assert.equal(s.binding,"current");assert.ok(s.lastVerified);assert.equal(s.lastAttempt,"refused");
  }finally{f.cleanup();}
});
test("backup status: a backup before an update that was refused is remembered after a restart",async()=>{
  const f=fixture();try{await f.enable(true);f.setNow(Date.parse("2026-09-13T09:01:00Z"));await f.controller.tick();
    const capture=async request=>({...await f.host.capture(request),skipped:NOTHING_LEFT_OUT});await f.create({capture}).resumeOffline();f.create().completeReturn();
    f.setNow(Date.parse("2026-09-13T10:00:00Z"));renameSync(f.destination,f.destination+"-old");
    await assert.rejects(f.create().requestUpgrade(updateCandidate()),/BACKUP_FOLDER_MISSING/);renameSync(f.destination+"-old",f.destination);
    const s=await f.create().status();assert.equal(s.binding,"current");assert.equal(s.lastAttempt,"refused");
  }finally{f.cleanup();}
});
test("backup status: one failed read of the saved folder and key is over when the next read works",async()=>{
  const f=fixture();try{await backedUp(f);let locked=true;const host=f.create({readProtected:async key=>{if(locked)throw Error("locked");return f.host.readProtected(key);}});
    const first=await host.status();assert.equal(first.binding,"unknown");assert.equal(first.error,"BACKUP_BINDINGS_UNAVAILABLE");
    locked=false;const next=await host.status();assert.equal(next.binding,"current");assert.equal(next.error,null);
  }finally{f.cleanup();}
});
test("backup status: a daily run that was due and never made is still open after the schedule is saved again",async()=>{
  const f=fixture();try{await backedUp(f);f.setNow(Date.parse("2026-09-14T09:01:00Z"));
    await f.create({prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}}).tick();
    assert.notEqual((await f.create().status()).lastAttempt,"succeeded");
    const c=f.coordinator(),{schedule,revision}=c.status();c.configure(revision,{...schedule,time:"09:30"});
    const s=await f.create().status();assert.equal(s.phase,"idle");assert.ok(s.lastVerified);assert.equal(s.lastAttempt,"refused");
  }finally{f.cleanup();}
});

import {observeRequestedInstall,decideRequestedInstall} from "./mac-install-guard.mjs";
async function requestedHostFixture(){const f=fixture();await f.enable(true);const candidate=updateCandidate();await f.controller.requestUpgrade(candidate);await f.create().resumeOffline();const host=f.create();await host.markUpgradeInstallRequested(candidate);return {...f,candidate,host,file:path.join(f.root,"control","backup-coordinator.json")};}
function factsObserver(version,order=[]){return ()=>observeRequestedInstall({execPath:"/Applications/Murage.app/Contents/MacOS/Murage",home:"/Users/fixture",supported:true,read:()=>{order.push("plist");return Buffer.from("fixture");},exec:command=>{if(command==="/bin/ps"){order.push("ps");return Buffer.from("/sbin/launchd\n");}return JSON.stringify({CFBundleIdentifier:"com.murage.app",CFBundleShortVersionString:version});}});}
test("T2 synchronous real observer and host CAS keep ps then plist then commit in one turn",async()=>{
 const f=await requestedHostFixture();try{
  const order=[],coordinator=f.coordinator(),original=coordinator.abandonUpgradeInstall.bind(coordinator);coordinator.abandonUpgradeInstall=(...args)=>{order.push("cas");return original(...args);};
  const host=f.create({coordinator});queueMicrotask(()=>order.push("microtask"));
  assert.equal(host.settleRequestedInstall({runningVersion:"8.0.0",observe:factsObserver("8.0.0",order),decide:decideRequestedInstall}).kind,"cancel");
  assert.deepEqual(order,["ps","plist","cas"]);assert.equal(f.coordinator().status().phase,"upgrade-cancelled");assert.ok(f.host.peekInstallerOffer());
 }finally{f.cleanup();}
});
test("T6 durable automatic and explicit hops survive clean argv and offer acknowledgement",async()=>{
 const f=await requestedHostFixture();try{
  const gate=host=>host.settleRequestedInstall({runningVersion:"8.0.0",observe:factsObserver(f.candidate.version),decide:decideRequestedInstall,argv:[]});
  assert.equal(gate(f.host).kind,"landed");assert.equal(f.host.spendLandedHop("automatic"),true);
  for(let restart=0;restart<3;restart++){const fresh=f.create();assert.equal(gate(fresh).reason,"landed-not-running");assert.equal(fresh.spendLandedHop("automatic"),false);}
  const offer=f.host.peekInstallerOffer();f.host.acknowledgeInstallerOffer(offer);assert.equal(gate(f.create()).reason,"landed-not-running");
  const action=randomUUID();assert.equal(f.host.spendLandedHop("explicit",action),true);assert.equal(f.create().spendLandedHop("explicit",action),false);
  assert.equal(f.coordinator().status().landedHops[f.candidate.candidateId].explicitCount,1);
 }finally{f.cleanup();}
});
for(const field of ["landedHops","installerOffer","both"])test(`BF-2 T24 invalid ${field} pauses real host before observation or writes`,async()=>{
 const f=await requestedHostFixture();try{
  const raw=JSON.parse(readFileSync(f.file,"utf8"));if(field!=="installerOffer")raw.landedHops={bad:true};if(field!=="landedHops")raw.installerOffer={bad:true};writeFileSync(f.file,JSON.stringify(raw));const bytes=readFileSync(f.file,"utf8");
  for(let restart=0;restart<2;restart++){
   const h=f.create(),p=h.pendingUpgrade();assert.ok(p.hopsInvalid||p.offerInvalid);assert.ok(h.internalStatus().lastVerified);
   assert.equal(h.settleRequestedInstall({runningVersion:"8.0.0",observe:()=>assert.fail("invalid metadata must precede probe"),decide:decideRequestedInstall}).kind,"review");
   assert.throws(()=>h.spendLandedHop("explicit",randomUUID()),/REVIEW_REQUIRED/);await assert.rejects(h.completeUpgrade(f.candidate.version));assert.equal(readFileSync(f.file,"utf8"),bytes);
  }
 }finally{f.cleanup();}
});
test("BF-4 real host verified completion retires only its candidate atomically",async()=>{
 const f=await requestedHostFixture();try{
  f.host.spendLandedHop("automatic");f.host.spendLandedHop("explicit",randomUUID());const raw=JSON.parse(readFileSync(f.file,"utf8")),other="update-"+"e".repeat(64);raw.landedHops[other]={version:"7.0.0",automaticSpent:true,explicitCount:0,explicitActionIds:[]};writeFileSync(f.file,JSON.stringify(raw));
  await f.host.completeUpgrade(f.candidate.version);const state=f.coordinator().status();assert.equal(state.phase,"upgrade-complete");assert.equal(state.landedHops[f.candidate.candidateId],undefined);assert.deepEqual(state.landedHops[other],raw.landedHops[other]);
 }finally{f.cleanup();}
});
async function nativeHostUpdater(f,options={}){
 const {captureUpdateCandidate}=await import('./updater-candidate.mjs');
 const file=path.join(f.root,'update.zip'),bytes=Buffer.from('isolated update fixture');writeFileSync(file,bytes);
 const info={version:'9.0.0',files:[{url:'update.zip',sha512:createHash('sha512').update(bytes).digest('base64')}]};
 const updater=new EventEmitter(),events=new EventEmitter(),authority=createReturnAuthority(),timers=new Map(),calls={native:0,recover:0,errors:0};
 updater.on('error',()=>{});updater.downloadedUpdateHelper={cacheDir:f.root,file,versionInfo:info,fileInfo:{info:info.files[0]}};
 updater.checkForUpdates=async()=>({isUpdateAvailable:true,updateInfo:info});updater.downloadUpdate=async()=>{updater.emit('update-downloaded',info);return [file];};updater.quitAndInstall=()=>{calls.native++;};
 const coordinator=createUpdaterCoordinator(updater,state=>{calls.action=state.action;if(state.status==='error')calls.errors++;},{returnAuthority:authority,installerFallback:{blocked:()=>null,events,offer:()=>({}),persist(){},recover(){calls.recover++;}},setTimer:(fn,ms)=>{const key={fn,ms};timers.set(key,key);return key;},clearTimer:key=>timers.delete(key),...options});
 return {updater:coordinator,candidate:await captureUpdateCandidate(updater),calls,events,timers,authority};
}
for(const stop of [true,false])test(`F12 T17 real native continuation persists one request before held cleanup stop=${stop}`,async()=>{
 const f=fixture();try{
  const native=await nativeHostUpdater(f);await f.enable(true);const candidate=native.candidate;await f.controller.requestUpgrade(candidate);await f.create().resumeOffline();
  const host=f.create(),file=path.join(f.root,'control','backup-coordinator.json'),before=atomicWriteCount(file);let resolve;
  const cleanup=new Promise(done=>{resolve=done;});
  const task=resumeBackedUpInstall({backup:host,currentVersion:'8.0.0',cleanup:()=>cleanup,updater:native.updater});
  for(let i=0;i<100&&f.coordinator().status().phase!=='install-requested';i++)await new Promise(done=>setImmediate(done));
  const saved=JSON.parse(readFileSync(file,'utf8'));assert.equal(saved.job.phase,'install-requested');assert.equal(saved.installerOffer.candidateId,candidate.candidateId);assert.equal(saved.landedHops[candidate.candidateId].automaticSpent,false);assert.equal(atomicWriteCount(file)-before,1);
  assert.equal(f.create().pendingUpgrade().phase,'install-requested');const bytes=readFileSync(file,'utf8');assert.equal(native.calls.native,0);
  let quit;if(stop)quit=joinExplicitQuit({authority:native.authority,app:{quit(){},exit(){}},cleanup:()=>cleanup,setTimer(){}});
  resolve();assert.equal((await task).status,stop?'stopped':'install-requested');if(quit)await quit;
  assert.equal(native.calls.native,stop?0:1);assert.equal(native.calls.recover,0);assert.equal(native.timers.size,stop?0:1);assert.equal(native.events.listenerCount('update-downloaded'),stop?0:1);assert.equal(readFileSync(file,'utf8'),bytes);
 }finally{f.cleanup();}
});
for(const boundary of ['prompt','cancelled','before-cas','live-shipit'])test(`F12 T9 restart at ${boundary} preserves receipt without recapture`,async()=>{
 const f=await requestedHostFixture();try{
  const receipt=f.coordinator().status().job.receipt,artifact=readFileSync(path.join(f.destination,f.coordinator().status().job.id+'.age'));
  if(boundary==='cancelled')f.host.settleRequestedInstall({runningVersion:'8.0.0',observe:factsObserver('8.0.0'),decide:decideRequestedInstall});
  if(boundary==='before-cas')assert.throws(()=>f.host.settleRequestedInstall({runningVersion:'8.0.0',observe:()=>{throw Error('crash before CAS');},decide:decideRequestedInstall}));
  if(boundary==='live-shipit')assert.equal(f.host.settleRequestedInstall({runningVersion:'8.0.0',observe:()=>({shipIt:'installing',bundle:{version:'8.0.0'}}),decide:decideRequestedInstall}).kind,'installing');
  const reopened=f.create({capture:()=>assert.fail('no recapture')});assert.deepEqual(reopened.internalStatus().job.receipt,receipt);assert.ok(reopened.peekInstallerOffer());
  assert.equal(reopened.internalStatus().phase,boundary==='cancelled'?'upgrade-cancelled':'install-requested');
  if(boundary!=='cancelled'){await reopened.completeUpgrade(f.candidate.version);assert.equal(f.coordinator().status().phase,'upgrade-complete');}
  assert.deepEqual(readFileSync(path.join(f.destination,f.coordinator().status().job.id+'.age')),artifact);
 }finally{f.cleanup();}
});

for(const fault of ["before-rename","after-rename-sync"])test(`T17 ${fault} request failure never admits native and restart sees whole state`,async()=>{
 const f=fixture();try{
  await f.enable(true);const candidate=updateCandidate();await f.controller.requestUpgrade(candidate);await f.create().resumeOffline();const h=f.create();
  const nativeFs=createRequire(import.meta.url)("node:fs"),originalRename=nativeFs.renameSync,originalSync=nativeFs.fsyncSync;let renamed=false,launches=0,cleanups=0,folderSyncs=0;
  // Windows cannot fsync a folder, so the product skips that sync there
  // (server/atomic.ts syncParentDirectory): the after-rename fault cannot occur
  // and the request lands whole.
  const reachable=fault!=="after-rename-sync"||process.platform!=="win32";
  const file=path.join(f.root,"control","backup-coordinator.json");
  nativeFs.renameSync=(from,to)=>{if(to===file){if(fault==="before-rename")throw Error("injected before rename");renamed=true;}return originalRename(from,to);};
  nativeFs.fsyncSync=fd=>{const folder=nativeFs.fstatSync(fd).isDirectory();if(folder)folderSyncs++;if(renamed&&fault==="after-rename-sync"&&folder){renamed=false;throw Error("injected directory sync");}return originalSync(fd);};syncBuiltinESMExports();
  try{const run=resumeBackedUpInstall({backup:h,currentVersion:"8.0.0",cleanup:()=>{cleanups++;},updater:{resumeInstall:async(value,{beforeInstall})=>{await beforeInstall(value);launches++;return {status:"install-requested"};}}});if(reachable)await assert.rejects(run,/injected/);else await run;}
  finally{nativeFs.renameSync=originalRename;nativeFs.fsyncSync=originalSync;syncBuiltinESMExports();}
  if(!reachable){assert.equal(folderSyncs,0);assert.equal(launches,1);assert.equal(f.coordinator().status().phase,"install-requested");return;}
  assert.equal(launches,0);assert.equal(cleanups,0);const s=f.coordinator().status();assert.equal(s.phase,fault==="before-rename"?"return-pending":"install-requested");
  assert.equal(Boolean(s.installerOffer),fault!=="before-rename");assert.equal(Boolean(s.landedHops?.[candidate.candidateId]),fault!=="before-rename");
 }finally{f.cleanup();}
});
test("T6c T8 real recovery Return spends one explicit hop after startup refuses the same facts",async()=>{
 const f=await requestedHostFixture();try{
  const {createReturnAuthority,createBackupReturn}=await import("./backup-offline-return.mjs");
  const {refusal}=await import("./update-start-gate.mjs");
  f.host.spendLandedHop("automatic");let launches=0,finish;const cleanup=new Promise(resolve=>{finish=resolve;});
  const authority=createReturnAuthority();const calls=[];
  const returning=createBackupReturn({authority,app:{quit(){},exit(){}},cleanup:()=>cleanup,relaunch:destination=>{launches++;calls.push(destination);},takeProgress:()=>null,setTimer:()=>{}});
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const prepare=main.slice(main.indexOf("function prepareUpdateReturn("),main.indexOf("function pauseForReview("));
  const callback=/retry: (async \(\) => \{[\s\S]*?\n    \}),/.exec(main.slice(main.indexOf("function showDesktopRecovery(")));
  const gate=()=>f.host.settleRequestedInstall({runningVersion:"8.0.0",observe:factsObserver(f.candidate.version),decide:decideRequestedInstall});
  assert.equal(gate().reason,"landed-not-running");
  const scope={returnAuthority:authority,updateRequester:false,backupScheduleHost:f.host,settleUpdate:gate,refusal,randomUUID,descriptor:{updatePause:true},returnToWorkspaceAfterBackup:returning};vm.createContext(scope);vm.runInContext(prepare,scope);
  const retry=vm.runInContext('('+callback[1]+')',scope),controller=createInstallationRecoveryController({isTrustedSender:()=>true,isAvailable:()=>true,updatePause:()=>true,retry});
  const press=controller.handle({}, {action:"retry"});const joined=returning();assert.equal(joined,authority.attempt.promise);
  assert.equal((await controller.handle({}, {action:"retry"})).error,"RECOVERY_BUSY");
  assert.equal(f.coordinator().status().landedHops[f.candidate.candidateId].explicitCount,1);finish();await press;
  assert.equal(launches,1);assert.equal(calls[0].kind,"landed");assert.equal(calls[0].version,f.candidate.version);assert.equal(gate().reason,"landed-not-running");
 }finally{f.cleanup();}
});
test("BF-4 failed verified completion and failed save retain the complete unresolved ledger",async()=>{
 const f=await requestedHostFixture();try{
  f.host.spendLandedHop("automatic");f.host.spendLandedHop("explicit",randomUUID());const before=readFileSync(f.file,"utf8");
  const artifact=path.join(f.destination,f.coordinator().status().job.id+".age"),bytes=readFileSync(artifact);writeFileSync(artifact,"changed");
  await assert.rejects(f.host.completeUpgrade(f.candidate.version));assert.equal(readFileSync(f.file,"utf8"),before);writeFileSync(artifact,bytes);
  const coordinator=f.coordinator();coordinator.save=()=>{throw Error("before rename");};
  await assert.rejects(f.create({coordinator}).completeUpgrade(f.candidate.version),/before rename/);assert.equal(readFileSync(f.file,"utf8"),before);
 }finally{f.cleanup();}
});
test("ADDENDUM-2 changed candidate after observation cannot spend or cancel the observed attempt",async()=>{
 const f=await requestedHostFixture();try{
  const verdict=f.host.settleRequestedInstall({runningVersion:"8.0.0",observe:factsObserver(f.candidate.version),decide:decideRequestedInstall});
  const raw=JSON.parse(readFileSync(f.file,"utf8")),replacement=updateCandidate("9.0.1");raw.job.handoff.upgrade=replacement;
  raw.landedHops[replacement.candidateId]={version:replacement.version,automaticSpent:false,explicitCount:0,explicitActionIds:[]};writeFileSync(f.file,JSON.stringify(raw));const before=readFileSync(f.file,"utf8");
  assert.throws(()=>f.host.spendLandedHop("automatic",undefined,verdict),/CHANGED/);
  assert.throws(()=>f.coordinator().abandonUpgradeInstall(verdict.handoffId,"8.0.0",verdict.candidateId),/CHANGED/);
  assert.equal(readFileSync(f.file,"utf8"),before);
 }finally{f.cleanup();}
});
test("T6e missing legacy hop initializes spent and reviews before observing",async()=>{
 const f=await requestedHostFixture();try{
  const raw=JSON.parse(readFileSync(f.file,"utf8"));delete raw.landedHops;delete raw.installerOffer;writeFileSync(f.file,JSON.stringify(raw));
  assert.equal(f.host.settleRequestedInstall({runningVersion:"8.0.0",observe:()=>assert.fail("legacy startup reviews"),decide:decideRequestedInstall}).reason,"legacy-hop");
  const saved=f.coordinator().status();assert.equal(saved.landedHops[f.candidate.candidateId].automaticSpent,true);assert.ok(saved.installerOffer);
 }finally{f.cleanup();}
});
test("T11i Quit queued during synchronous observation retains cancellation but revokes awaited relaunch",async()=>{
 const f=await requestedHostFixture();try{
  const {createReturnAuthority,createBackupReturn,joinExplicitQuit}=await import("./backup-offline-return.mjs");const authority=createReturnAuthority();let finish,quit,launches=0,quits=0;
  const cleanup=new Promise(resolve=>{finish=resolve;}),options={authority,app:{quit:()=>{quits++;},exit(){}},cleanup:()=>cleanup,takeProgress:()=>null,setTimer:()=>{},relaunch:()=>{launches++;}};
  const returning=createBackupReturn(options)({prepare:()=>{
   const result=f.host.settleRequestedInstall({runningVersion:"8.0.0",observe:()=>{queueMicrotask(()=>{quit=joinExplicitQuit(options);});return factsObserver("8.0.0")();},decide:decideRequestedInstall});assert.equal(result.kind,"cancel");return {kind:"normal"};
  }});
  await Promise.resolve();assert.equal(f.coordinator().status().phase,"upgrade-cancelled");finish();assert.equal((await returning).status,"stopped");await quit;assert.equal(launches,0);assert.equal(quits,1);assert.ok(f.coordinator().status().installerOffer);
 }finally{f.cleanup();}
});

test("F1 partial helper executable cannot cancel through the real host",async()=>{
 const f=await requestedHostFixture();try{
  const before=readFileSync(f.file,"utf8");
  for(const executable of ["/Applications/Murage.app/Contents/Frameworks/Squirrel.framework/Versions/A/","/Applications/Murage.app/Contents/Frameworks/Squirrel.framework/Versions/A/Unknown","/unrecognized/"]){
   const observe=()=>observeRequestedInstall({execPath:"/Applications/Murage.app/Contents/MacOS/Murage",home:"/Users/fixture",supported:true,read:()=>Buffer.from("old plist"),exec:command=>command==="/bin/ps"?Buffer.from(executable+"\n"):JSON.stringify({CFBundleIdentifier:"com.murage.app",CFBundleShortVersionString:"8.0.0"})});
   assert.equal(f.host.settleRequestedInstall({runningVersion:"8.0.0",observe,decide:decideRequestedInstall}).kind,"review");
   assert.equal(readFileSync(f.file,"utf8"),before);
  }
 }finally{f.cleanup();}
});


for(const landed of [false,true])for(const scenario of ['app','helpers','spaces','truncated','unknown','suffix'])test(`F1 round 2 real host ${scenario} landed=${landed}`,async()=>{
 const f=await requestedHostFixture();try{
  const bundle=scenario==='spaces'?'/Applications/Test Apps/Murage.app':'/Applications/Murage.app';
  const execPath=bundle+'/Contents/MacOS/Murage';
  const helpers=['Murage Helper','Murage Helper (GPU)','Murage Helper (Renderer)','Murage Helper (Plugin)',
   'Electron Helper','Electron Helper (GPU)','Electron Helper (Renderer)','Electron Helper (Plugin)'];
  const rows=[execPath+' --murage-fixture','/sbin/launchd'];
  if(['helpers','spaces'].includes(scenario))for(const name of helpers)rows.push(`${bundle}/Contents/Frameworks/${name}.app/Contents/MacOS/${name} --type=renderer`);
  if(scenario==='truncated')rows.push(bundle+'/Contents/Frameworks/Murage Helper (Renderer).app/Contents/MacOS/Murage Hel');
  if(scenario==='unknown')rows.push(bundle+'/Contents/MacOS/Unknown');
  if(scenario==='suffix')rows.push(execPath+'Unknown');
  const before=readFileSync(f.file,'utf8'),version=landed?f.candidate.version:'8.0.0';
  const observe=()=>observeRequestedInstall({execPath,home:'/Users/fixture',supported:true,read:()=>Buffer.from('fixture plist'),exec:(command,args)=>{
   if(command==='/bin/ps'){assert.deepEqual(args,['-ww','-ax','-o','command=']);return Buffer.from(rows.join('\n')+'\n');}
   return JSON.stringify({CFBundleIdentifier:'com.murage.app',CFBundleShortVersionString:version});
  }});
  const refused=['truncated','unknown','suffix'].includes(scenario);
  const result=f.host.settleRequestedInstall({runningVersion:'8.0.0',observe,decide:decideRequestedInstall});
  assert.equal(result.kind,refused?'review':landed?'landed':'cancel');
  if(refused){assert.equal(result.reason,'observation-unknown');assert.equal(readFileSync(f.file,'utf8'),before);}
  else if(landed){assert.equal(readFileSync(f.file,'utf8'),before);assert.equal(f.host.spendLandedHop('explicit',randomUUID(),result),true);assert.equal(f.coordinator().status().landedHops[f.candidate.candidateId].explicitCount,1);}
  else {assert.equal(f.coordinator().status().phase,'upgrade-cancelled');assert.ok(f.host.peekInstallerOffer());}
 }finally{f.cleanup();}
});

import {createDeferredStartup} from './deferred-startup.mjs';
import {openBackupProgressWindow} from './backup-progress-window.mjs';
function productionReturn(f,cleanup,extra={}){
 const authority=createReturnAuthority(),events=[],main=readFileSync(new URL('./main.mjs',import.meta.url),'utf8');
 class ProgressWindow extends EventEmitter{
  constructor(){super();this.dead=false;this.webContents={executeJavaScript:async()=>{}};}
  loadFile(){return Promise.resolve();}isDestroyed(){return this.dead;}destroy(){this.dead=true;events.push('destroy');}
 }
 let progress=openBackupProgressWindow({BrowserWindow:ProgressWindow,baseDir:'fixture'});
 const window=progress.window;let veto=false;window.emit('close',{preventDefault(){veto=true;}});assert.equal(veto,true);
 const scope={noteShutdownCause:cause=>assert.equal(cause,"automatic"),presentedCleanupFailures:new WeakSet(),desktopCleanupStage:'fixture writers',desktopShutdownStarted:true,updateRequester:false,backupScheduleHost:f.create(),showDesktopRecovery:(code,descriptor)=>events.push({error:descriptor.detail,code,descriptor}),app:{quit(){events.push('quit');},exit(){events.push('exit');}},returnAuthority:authority,serverStopReason:{note(){}},cleanupDesktopForExit:cleanup,
 relaunchDesktop:({args})=>events.push({args}),normalArgs:()=>[],landedArgument:v=>'--murage-landed='+v,takeBackupProgress:()=>{const taken=progress;progress=null;return taken;},finishUpdateWait(){},slog(){},createBackupReturn:options=>createBackupReturn({...options,setTimer(){}}),BACKUP_MODE_ARGUMENT:'--murage-backup-mode',...extra};
 vm.createContext(scope);
 vm.runInContext(main.slice(main.indexOf('function cleanupFailed('),main.indexOf('const returnToWorkspaceAfterBackup='))+main.slice(main.indexOf('function pauseForReview('),main.indexOf('function startUpdateGate(')),scope);
 if(extra.cleanupFailed)scope.cleanupFailed=extra.cleanupFailed;
 vm.runInContext(main.slice(main.indexOf('const returnToWorkspaceAfterBackup='),main.indexOf('function settleUpdate('))+';globalThis.returning=returnToWorkspaceAfterBackup;',scope);
 const adapter=main.slice(main.indexOf('    restartForBackup:(arm,token)=>{'),main.indexOf('    relaunch:async(mode,budgetArgument,token)=>{'));
 const restartForBackup=vm.runInContext('({'+adapter+'}).restartForBackup',scope);
 return {authority,events,scope,returning:scope.returning,restartForBackup};
}
import {createReturnAuthority,createBackupReturn,joinExplicitQuit,revokeReturn} from './backup-offline-return.mjs';
const nextTurn=()=>new Promise(resolve=>setImmediate(resolve));
for(const ceiling of [false,true])for(const ending of ['reject','success','stop','stop-reject'])test(`T27 production capture runner ${ending} ceiling=${ceiling}`,async()=>{
 const f=fixture();try{
  await f.enable(true);await f.controller.requestUpgrade(updateCandidate());
  let finish,fail,cleanupEntered,returnEntered,cleanups=0,page=0,backupPages=0,hostReturns=0,runnerReturns=0,ceilingTick;
  const held=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  const cleanupStarted=new Promise(resolve=>{cleanupEntered=resolve;});
  const returnStarted=new Promise(resolve=>{returnEntered=resolve;});
  const p=productionReturn(f,()=>{cleanups++;cleanupEntered();return held;});
  const host=f.create({relaunch:mode=>{hostReturns++;assert.equal(mode,'normal');return p.returning();}});
  const run=runOfflineBackup({run:()=>host.resumeOffline(),abandon:()=>host.abandonOffline(),returnToWorkspace:()=>{runnerReturns++;returnEntered();return p.returning();},shutdownStarted:()=>true,showBackupMode:()=>backupPages++,destroyProgress(){},showCleanupFailure:error=>{page++;p.scope.cleanupFailed(error);},setTimer:fn=>{ceilingTick=fn;},clearTimer(){}});
  const earlyExit=run.then(outcome=>assert.fail(`backup ended before the fixture released cleanup: ${outcome}`));
  await Promise.race([cleanupStarted,earlyExit]);
  assert.equal(cleanups,1);const file=path.join(f.root,'control','backup-coordinator.json'),bytes=readFileSync(file,'utf8');assert.equal(f.coordinator().status().phase,'return-pending');
  if(ceiling){ceilingTick();await Promise.race([returnStarted,earlyExit]);}
  let quit;if(ending.startsWith('stop'))quit=joinExplicitQuit({authority:p.authority,app:p.scope.app,takeProgress:p.scope.takeBackupProgress,cleanup:()=>held,setTimer(){},onFailure:p.scope.cleanupFailed}).catch(error=>({error}));
  if(ending.includes('reject'))fail(Error('writer rejected'));else finish();
  assert.equal(await run,ending.includes('reject')?'cleanup-failed':ending==='stop'?'stopped':ceiling?'timed-out':'verified');if(quit)await quit;
  assert.equal(hostReturns,1);assert.equal(runnerReturns,ceiling||ending==='success'?1:0);assert.equal(readFileSync(file,'utf8'),bytes);assert.equal(backupPages,0);assert.equal(page,ending.includes('reject')?1:0);assert.equal(p.events.filter(x=>x==='destroy').length,1);if(ending.includes('reject')){assert.equal(p.events.filter(x=>x.descriptor).length,1);assert.ok(p.events.indexOf('destroy')<p.events.findIndex(x=>x.descriptor));assert.equal(p.events.find(x=>x.descriptor).descriptor.cleanupOnly,true);assert.equal(p.events.find(x=>x.descriptor).descriptor.committedHandoff,f.coordinator().status().job.handoff.id);}assert.equal(p.events.filter(x=>x.args).length,ending==='success'?1:0);
  if(ending==='stop-reject'){assert.equal(p.events.find(x=>x.descriptor).descriptor.returnRevoked,true);assert.equal(p.events.includes('exit'),false);assert.equal((await p.returning()).status,'stopped');}
  if(ending==='reject'){
   await assert.rejects(p.returning(),e=>e.code==='BACKUP_UPGRADE_CLEANUP_FAILED');assert.equal(cleanups,1);
   const retryMain=readFileSync(new URL('./main.mjs',import.meta.url),'utf8');const callback=/retry: (async \(\) => \{[\s\S]*?\n    \}),/.exec(retryMain.slice(retryMain.indexOf('function showDesktopRecovery(')));
   p.scope.descriptor={updatePause:true,cleanupOnly:true};p.scope.updateRequester=false;p.scope.backupScheduleHost=new Proxy({}, {get(){assert.fail('cleanup Retry must not access host');}});
   const retry=vm.runInContext('('+callback[1]+')',p.scope);
   await assert.rejects(retry());assert.equal(cleanups,2);assert.equal(readFileSync(file,'utf8'),bytes);
   await assert.rejects(p.returning());assert.equal(cleanups,2);
   p.scope.cleanupDesktopForExit=async()=>{cleanups++;};
   const controller=createInstallationRecoveryController({isTrustedSender:()=>true,isAvailable:()=>false,updatePause:()=>true,retry});
   const response=await controller.handle({}, {action:'retry'});assert.equal(response.error,null);assert.equal(cleanups,3);assert.equal(p.events.filter(x=>x.args).length,1);assert.equal(readFileSync(file,'utf8'),bytes);
  }
 }finally{f.cleanup();}
});
for(const entry of ['upgrade','scheduled','manual'])for(const ending of ['stop','reentry','reject','success'])test(`T28 T29 production ${entry} arming ${ending}`,async()=>{
 const f=fixture();try{
  await f.enable(true);let finish,fail,cleanups=0;
  const held=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});const p=productionReturn(f,()=>{cleanups++;return held;});
  const coordinator=f.coordinator(),original=coordinator.armHandoff.bind(coordinator);
  coordinator.armHandoff=id=>{const result=original(id);if(ending==='reentry')revokeReturn(p.authority);return result;};
  const host=f.create({coordinator,restartForBackup:p.restartForBackup});
  if(entry==='scheduled')f.setNow(Date.parse('2026-09-13T09:01:00Z'));
  const run=entry==='upgrade'?prepareBackedUpInstall(updateCandidate(),{backup:host,prepareNormal:()=>assert.fail('no native admission')}):entry==='manual'?host.runNow((await host.status()).revision):host.tick();
  const observed=run.catch(error=>({error}));
  for(let i=0;i<100&&cleanups===0;i++)await new Promise(resolve=>setTimeout(resolve,1));assert.equal(cleanups,1);
  const joined=p.returning();assert.equal(joined,p.authority.attempt.promise);joined.catch(()=>{});
  let quit;if(ending==='stop')quit=joinExplicitQuit({authority:p.authority,app:p.scope.app,takeProgress:p.scope.takeBackupProgress,cleanup:()=>held,setTimer(){}});
  if(ending==='reject')fail(Error('cleanup rejected'));else finish();const result=await observed;if(quit)await quit;
  assert.equal(p.events.filter(x=>x.args).length,ending==='success'?1:0);
  if(['stop','reentry'].includes(ending)){assert.equal(result.status,'stopped');assert.equal(f.calls.filter(x=>x==='release').length,1);assert.equal(f.coordinator().status().phase,ending==='stop'?'handoff-prepared':'handoff-armed');}
  if(ending==='success'){assert.equal(p.events.find(x=>x.args).args[0],'--murage-backup-mode');assert.equal(f.coordinator().status().phase,'handoff-armed');}
  if(ending==='reject'){assert.equal(p.events.filter(x=>x.error).length,1);assert.notEqual(f.coordinator().status().phase,'handoff-armed');}
  if(ending==='reentry'){await f.create().resumeOffline();assert.equal(f.coordinator().status().phase,'return-pending');assert.equal(f.calls.filter(x=>x==='capture').length,1);}
  if(ending==='stop'&&entry==='upgrade'){await assert.rejects(resumeBackedUpInstall({backup:f.create(),currentVersion:'8.0.0'}),/REVIEW_REQUIRED/);assert.equal(f.calls.includes('capture'),false);}
 }finally{f.cleanup();}
});

for(const ending of ['stop','quit-reject','pre-stop','release-failure'])test(`T28 real install and backup arming ${ending}`,async()=>{
 const f=fixture();try{
  await f.enable(true);let finish,fail,entered=0,releases=0,admitted;
  const admission=new Promise(resolve=>{admitted=resolve;});
  const held=new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  const p=productionReturn(f,()=>{entered++;admitted();return held;});
  const host=f.create({restartForBackup:p.restartForBackup,prepare:async()=>async()=>{releases++;if(ending==='release-failure')throw Error('release rejected');}});
  const native=await nativeHostUpdater(f,{returnAuthority:p.authority,beforeInstall:candidate=>prepareBackedUpInstall(candidate,{backup:host,prepareNormal:()=>assert.fail('must not admit native')})});
  await native.updater.download();if(ending==='pre-stop')revokeReturn(p.authority);
  const run=native.updater.install();
  if(ending!=='pre-stop')await Promise.race([admission,run.then(()=>{throw Error('install ended before cleanup admission');})]);
  assert.equal(entered,ending==='pre-stop'?0:1);
  let quitting;if(ending!=='pre-stop')quitting=joinExplicitQuit({authority:p.authority,app:p.scope.app,takeProgress:p.scope.takeBackupProgress,cleanup:()=>held,setTimer(){},onFailure(){}}).catch(error=>({error}));
  if(ending==='quit-reject')fail(Error('cleanup rejected'));else finish();
  const result=await run;if(quitting)await quitting;
  assert.equal(native.calls.native,0);assert.equal(native.calls.recover,0);assert.equal(native.timers.size,0);assert.equal(p.events.filter(x=>x.args).length,0);assert.equal(releases,ending==='pre-stop'?0:1);
  if(ending==='stop'||ending==='pre-stop'){assert.equal(result.status,'stopped');assert.equal(native.calls.errors,0);assert.equal(f.coordinator().status().phase,ending==='pre-stop'?'idle':'handoff-prepared');}
  if(ending==='release-failure'){assert.equal((await host.status()).error,'BACKUP_RELEASE_UNCONFIRMED');assert.equal(f.coordinator().status().phase,'handoff-prepared');}
  if(ending==='quit-reject'){assert.equal(p.events.filter(x=>x.error).length,1);assert.equal(p.events.includes('exit'),false);}
 }finally{f.cleanup();}
});

for(const boundary of ['committed','before-page','after-page'])test(`T27 restart after ${boundary} uses verified receipt continuation`,async()=>{
 const f=fixture();try{
  const native=await nativeHostUpdater(f);await f.enable(true);await f.controller.requestUpgrade(native.candidate);
  let pages=0;const p=productionReturn(f,()=>Promise.reject(Error('writer failed')),{cleanupFailed:()=>{if(boundary==='after-page')pages++;}});
  const host=f.create({relaunch:()=>boundary==='committed'?Promise.reject(Object.assign(Error('process ended'),{code:'BACKUP_UPGRADE_CLEANUP_FAILED'})):p.returning()});
  await assert.rejects(host.resumeOffline(),e=>e.code==='BACKUP_UPGRADE_CLEANUP_FAILED');assert.equal(pages,boundary==='after-page'?1:0);
  const receipt=f.coordinator().status().job.receipt;assert.equal(f.coordinator().status().phase,'return-pending');
  const next=f.create({capture:()=>assert.fail('no recapture on restart')});let cleanups=0;
  assert.equal((await resumeBackedUpInstall({backup:next,updater:native.updater,currentVersion:'8.0.0',cleanup:()=>{cleanups++;assert.equal(f.coordinator().status().phase,'install-requested');assert.ok(f.coordinator().status().installerOffer);}})).status,'install-requested');
  assert.equal(cleanups,1);assert.equal(native.calls.native,1);assert.deepEqual(f.coordinator().status().job.receipt,receipt);assert.equal(f.calls.filter(x=>x==='capture').length,1);
 }finally{f.cleanup();}
});

test('T27 restart with changed artifact pauses through the actual startup continuation',async()=>{
 const f=fixture();try{
  const native=await nativeHostUpdater(f);await f.enable(true);await f.controller.requestUpgrade(native.candidate);await f.create().resumeOffline();
  const receipt=f.coordinator().status().job.receipt;writeFileSync(path.join(f.destination,f.coordinator().status().job.id+'.age'),'changed fixture artifact');
  const host=f.create({capture:()=>assert.fail('no recapture')}),pages=[];
  let reviewShown;
  const review=new Promise(resolve=>{reviewShown=resolve;});
  const main=readFileSync(new URL('./main.mjs',import.meta.url),'utf8'),start=main.indexOf('  const upgrade=backupScheduleHost?.pendingUpgrade();'),end=main.indexOf('  if(!process.argv.includes(BACKUP_MODE_ARGUMENT))',start);
  const scope={desktopRecoveryMode:false,startupDecisionPending:false,backupScheduleHost:host,ensureDesktopUpdater:()=>native.updater,app:{getVersion:()=> '8.0.0',getLocale:()=> 'en'},process:{platform:'darwin'},startupSplash:{set(){}},updateRecoveryWords:()=>({}),desktopStartup:Promise.resolve(),resumeBackedUpInstall,pauseForReview:code=>{pages.push(code);reviewShown();},showDesktopRecovery:()=>assert.fail('no Backup mode'),serverStopReason:{note(){}},cleanupDesktopForExit:()=>assert.fail('verification must precede cleanup')};
  scope.deferredStartup=createDeferredStartup({failure:()=>scope.pauseForReview("BACKUP_UPGRADE_REVIEW_REQUIRED"),record(){},setTimer:()=>({unref(){}}),clearTimer(){}});
  vm.createContext(scope);await vm.runInContext('(async()=>{"use strict";'+main.slice(start,end)+'})()',scope);
  await review;assert.deepEqual(pages,['BACKUP_UPGRADE_REVIEW_REQUIRED']);assert.equal(scope.desktopRecoveryMode,true);assert.equal(scope.startupDecisionPending,true);assert.equal(native.calls.native,0);assert.equal(f.coordinator().status().phase,'return-pending');assert.deepEqual(f.coordinator().status().job.receipt,receipt);
 }finally{f.cleanup();}
});

async function interruptedStartup(host){
 const main=readFileSync(new URL('./main.mjs',import.meta.url),'utf8');
 const start=main.indexOf('  // W-D7:'),end=main.indexOf('  if(!process.argv.includes(BACKUP_MODE_ARGUMENT))',start);
 const seen={workspace:0,pause:0,resume:0};
 const scope={desktopRecoveryMode:false,startupDecisionPending:false,backupScheduleHost:host,desktopStartup:Promise.resolve(),announceLastBackupFailure(){},announceLastBackupResult(){},ensureDesktopUpdater:()=>({}),app:{getVersion:()=> '8.0.0',getLocale:()=> 'en'},process:{platform:'darwin'},startupSplash:{set(){seen.pause++;}},updateRecoveryWords:()=>({}),resumeBackedUpInstall:async()=>{seen.resume++;throw Error('pending');},pauseForReview(){},seen};
 scope.deferredStartup=createDeferredStartup({failure:()=>scope.pauseForReview("BACKUP_UPGRADE_REVIEW_REQUIRED"),record(){},setTimer:()=>({unref(){}}),clearTimer(){}});
 vm.createContext(scope);await vm.runInContext('(async()=>{"use strict";'+main.slice(start,end)+'seen.workspace++;})()',scope);await nextTurn();assert.equal(scope.desktopRecoveryMode,seen.pause>0);assert.equal(scope.startupDecisionPending,seen.pause>0);return seen;
}
for(const phase of ['quit','handoff-prepared','offline-claimed','capturing'])test(`BF-G1 T28d reopen after ${phase}`,async()=>{
 const f=fixture();try{
  await f.enable(true);
  // Keep a real prior verified backup through both restarts and review clearing.
  await f.controller.requestUpgrade(updateCandidate());await f.create().resumeOffline();
  f.coordinator().cancelUpgrade(f.coordinator().status().job.handoff.id);
  f.setNow(f.host.now()+86400001);
  const prior=f.coordinator().status().lastVerified;
  const archives=readdirSync(f.destination).map(name=>[name,readFileSync(path.join(f.destination,name))]);
  const p=productionReturn(f,async()=>{revokeReturn(p.authority);});
  assert.equal((await f.create({restartForBackup:p.restartForBackup}).requestUpgrade(updateCandidate('10.0.0'))).status,'stopped');
  if(phase!=='quit'){
   const {spawn}=await import('node:child_process');
   const child=spawn(process.execPath,['--input-type=module','-e',`import {BackupCoordinator} from './server/backup-coordinator.ts';const c=new BackupCoordinator({stateDirectory:${JSON.stringify(path.join(f.root,'control'))},now:()=>${f.host.now()}});const h=c.status().job.handoff;if(${JSON.stringify(phase)}!=='handoff-prepared'){c.armHandoff(h.id);c.claimHandoff(h.id,h.bindingRevision,h.installationIdentity);if(${JSON.stringify(phase)}==='capturing')c.beginHandoffCapture(h.id);}process.send('ready');setInterval(()=>{},1000);`],{ windowsHide: true,stdio:['ignore','pipe','pipe','ipc']});
   try{await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);child.once('exit',code=>reject(Error('child exited '+code)));});assert.equal(f.coordinator().status().phase,phase);const exited=new Promise(resolve=>child.once('exit',(_code,signal)=>resolve(signal)));child.kill('SIGKILL');assert.equal(await exited,'SIGKILL');}finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
  }
  const captureCount=f.calls.filter(x=>x==='capture').length;
  let saved;
  for(let restart=0;restart<2;restart++){
   const host=f.create(),seen=await interruptedStartup(host);
   assert.deepEqual(seen,{workspace:1,pause:0,resume:0});assert.equal(host.internalStatus().phase,'needs-review');assert.equal(host.internalStatus().job.error,'interrupted');assert.equal(host.pendingUpgrade(),null);assert.deepEqual(host.internalStatus().lastVerified,prior);
   const bytes=readFileSync(path.join(f.root,'control','backup-coordinator.json'),'utf8');if(saved)assert.equal(bytes,saved);saved=bytes;
  }
  assert.equal(f.calls.filter(x=>x==='capture').length,captureCount);
  const host=f.create();await host.clearReview(host.internalStatus().revision);assert.equal(host.internalStatus().job,undefined);
  for(const [name,bytes] of archives)assert.deepEqual(readFileSync(path.join(f.destination,name)),bytes);
 }finally{f.cleanup();}
});
test('BF-G1 truly pending upgrade still pauses',async()=>{
 const f=fixture();try{await f.enable(true);await f.controller.requestUpgrade(updateCandidate());await f.create().resumeOffline();for(let i=0;i<2;i++){assert.deepEqual(await interruptedStartup(f.create()),{workspace:0,pause:1,resume:1});assert.equal(f.coordinator().status().phase,'return-pending');}}finally{f.cleanup();}
});

for(const field of ['landedHops','installerOffer'])test(`BF-G1 corrupt ${field} reopens twice in review`,async()=>{
 const f=fixture();try{
  await f.enable(true);await f.controller.requestUpgrade(updateCandidate());await f.create().resumeOffline();
  f.coordinator().cancelUpgrade(f.coordinator().status().job.handoff.id);
  f.setNow(f.host.now()+86400001);
  const prior=f.coordinator().status().lastVerified;
  const archives=readdirSync(f.destination).map(name=>[name,readFileSync(path.join(f.destination,name))]);
  const p=productionReturn(f,async()=>{revokeReturn(p.authority);});
  await f.create({restartForBackup:p.restartForBackup}).requestUpgrade(updateCandidate('10.0.0'));
  const file=path.join(f.root,'control','backup-coordinator.json'),state=JSON.parse(readFileSync(file,'utf8'));
  assert.equal(state.job.phase,'handoff-prepared');state[field]='corrupt';writeFileSync(file,JSON.stringify(state));
  const captures=f.calls.filter(x=>x==='capture').length;let saved;
  for(let launch=0;launch<2;launch++){
   const host=f.create();assert.deepEqual(await interruptedStartup(host),{workspace:1,pause:0,resume:0});
   const status=await host.status();assert.equal(status.phase,'needs-review');assert.equal(status.reviewReason,'interrupted');
   assert.deepEqual(status.lastVerified,prior);assert.equal(host.pendingUpgrade(),null);
   const bytes=readFileSync(file,'utf8');if(saved)assert.equal(bytes,saved);saved=bytes;
   for(const [name,bytes] of archives)assert.deepEqual(readFileSync(path.join(f.destination,name)),bytes);
  }
  assert.equal(f.calls.filter(x=>x==='capture').length,captures);
  const host=f.create();await host.clearReview(host.internalStatus().revision);assert.equal(host.internalStatus().job,undefined);
 }finally{f.cleanup();}
});

// The Mac driver asks this isolated fixture for a real receipt and interrupted job.
test('native kill seed', {skip:!process.env.MURAGE_MACWD_SEED}, async()=>{
 const f=fixture();try{
  await f.enable(true);await f.controller.requestUpgrade(updateCandidate());await f.create().resumeOffline();
  f.coordinator().cancelUpgrade(f.coordinator().status().job.handoff.id);
  f.setNow(f.host.now()+86400001);
  const p=productionReturn(f,async()=>{revokeReturn(p.authority);});
  await f.create({restartForBackup:p.restartForBackup}).requestUpgrade(updateCandidate('10.0.0'));
  const target=process.env.MURAGE_MACWD_SEED;
  copyFileSync(path.join(f.root,'control','backup-coordinator.json'),path.join(target,'seed.json'));
  for(const name of readdirSync(f.destination))copyFileSync(path.join(f.destination,name),path.join(target,name));
 }finally{f.cleanup();}
});


test('Mac kill boundary observes real durable coordinator operations',async()=>{
 const {installCommitStop}=await import('../scripts/macwd/kill-support.mjs');
 const f=fixture();let restore;try{
  await f.enable(true);
  const coordinator=f.coordinator(),seen=[];let target='handoff-prepared';
  restore=installCommitStop(Object.getPrototypeOf(coordinator),{target:()=>target,
   committed(file,phase){assert.equal(JSON.parse(readFileSync(file,'utf8')).job.phase,phase);seen.push(phase);},
   stop(){seen.push('stopped');}});
  await f.controller.requestUpgrade(updateCandidate());
  const h=f.coordinator().status().job.handoff;
  target='offline-claimed';coordinator.claimHandoff(h.id,h.bindingRevision,h.installationIdentity);
  target='capturing';coordinator.beginHandoffCapture(h.id);
  assert.deepEqual(seen,['handoff-prepared','stopped','offline-claimed','stopped','capturing','stopped']);
 }finally{restore?.();f.cleanup();}
});

for(const action of ["quit","return"])for(const boundary of ["preflight","committed","space","prepare","cleanup","armed","queued"]){
 test(`T-stop-admission BF-5: ${action} at upgrade ${boundary}`,async()=>{
  const f=fixture();try{
   await f.enable(true);await f.controller.runNow(f.coordinator().status().revision);
   await assert.rejects(f.create({freeBytes:()=>1,capture:async()=>{throw Error("BACKUP_DISK_FULL");}}).resumeOffline(),/BACKUP_WAITING/);
   const old=f.coordinator().status();f.calls.length=0;
   const c=f.coordinator();let h,token,shutdown=false,returned;
   c.cancelManual=()=>assert.fail("Upgrade never owns a manual cancellation");
   const stop=()=>{if(action==="return")returned=explicitBackupReturn(h,{retry:async()=>{}});else h.noteStop();shutdown=true;};
   const hooks={coordinator:c,shutdownStarted:()=>shutdown};
   if(boundary==="preflight")hooks.assertUpgradeAllowed=async()=>stop();
   const prepare=c.prepareUpgrade.bind(c);let commits=0;
   c.prepareUpgrade=(...args)=>{commits++;const result=prepare(...args);if(boundary==="committed")stop();return result;};
   if(boundary==="space")hooks.freeBytes=async()=>{stop();return 100*1024**3;};
   hooks.prepare=async(_occasion,t)=>{token=t;if(boundary==="prepare")stop();return Object.assign(async()=>assert.fail("Stop must cancel preparation"),{cancel:async()=>{assert.equal(h.isPreparing(),true);f.calls.push("release");}});};
   hooks.cleanupIdle=async t=>{assert.equal(t,token);shutdown=true;if(boundary==="cleanup")stop();};
   const arm=c.armHandoff.bind(c);let arms=0;c.armHandoff=id=>{arms++;const result=arm(id);if(boundary==="armed")stop();return result;};
   hooks.relaunch=async(_mode,_budget,t)=>{assert.equal(t,token);assert.equal(boundary,"queued");await new Promise((resolve,reject)=>{t.cancelQueued=()=>reject(Error("BACKUP_ADMISSION_STOPPED"));stop();});};
   h=f.create(hooks);await assert.rejects(h.requestUpgrade(updateCandidate()),/STOPPED/);await returned;
   assert.equal(commits,boundary==="preflight"?0:1);assert.equal(arms,["armed","queued"].includes(boundary)?1:0);
   assert.equal(f.calls.includes("backup"),false);assert.equal(f.calls.includes("capture"),false);
   assert.deepEqual(c.status().room,old.room);
   if(boundary==="preflight")assert.equal(c.status().job.id,old.job.id);
   if(boundary!=="preflight"){
    assert.notEqual(c.status().job.id,old.job.id);assert.equal(c.status().waiting,undefined);
    const state=c.status();assert.equal(state.phase,"needs-review");
    const marker=JSON.parse(readFileSync(path.join(f.root,"control","backup-handoff-failure.json"),"utf8"));
    assert.equal(marker.handoff,state.job.handoff.id);assert.equal(marker.code,"SNAPSHOT_CANCELLED");
    assert.equal(f.create().reconcileStartup().phase,"needs-review");
   }
  }finally{f.cleanup();}
 });
}

test("BW-B9 Low: a cancelled arm whose release rejects still retires its admission",async()=>{
 const f=fixture();try{
  await f.enable(true);await f.controller.runNow(f.coordinator().status().revision);
  await assert.rejects(f.create({freeBytes:()=>1,capture:async()=>{throw Error("BACKUP_DISK_FULL");}}).resumeOffline(),/BACKUP_WAITING/);
  const c=f.coordinator();let h,released=0;
  h=f.create({coordinator:c,shutdownStarted:()=>false,
   prepare:async()=>Object.assign(async()=>assert.fail("a cancelled stop uses cancel"),{cancel:async()=>{released++;throw Error("release rejected");}}),
   restartForBackup:async arm=>{arm();h.noteStop();return {status:"stopped"};}});
  await assert.rejects(h.requestUpgrade(updateCandidate()),/BACKUP_RELEASE_UNCONFIRMED/);
  assert.equal(released,1);assert.equal(f.calls.includes("capture"),false);
  const state=c.status();assert.equal(state.phase,"needs-review");
  const marker=JSON.parse(readFileSync(path.join(f.root,"control","backup-handoff-failure.json"),"utf8"));
  assert.equal(marker.handoff,state.job.handoff.id);assert.equal(marker.code,"SNAPSHOT_CANCELLED");
 }finally{f.cleanup();}
});


test("desktop public status carries restore deferral from the real coordinator and clears it afterwards", async () => {
  const f=fixture();let restoring=true;
  try {
    const c=new BackupCoordinator({stateDirectory:path.join(f.root,"control"),restoreWindow:()=>restoring});
    const host=f.create({coordinator:c});
    await f.enable();
    assert.equal(c.status().restoreDeferred,true);
    assert.equal((await host.status()).restoreDeferred,true);
    restoring=false;
    assert.equal((await host.status()).restoreDeferred,false);
  } finally {f.cleanup();}
});
// SWEEP-1210 SP15 (lane q1026-fix-platform3): a backup drive plugged in again mounts under a new device number, and on Linux
// FAT/exFAT its files get new inode numbers too. From the re-plug on, every stat of that volume answers the new numbers, as a
// remount does; the path, size, times and contents stay. The fixture keeps data folder, backup folder and key on that volume.
function replugged(root,{inodes=false}={}){
  const fs=createRequire(import.meta.url)("node:fs"),saved={lstatSync:fs.lstatSync,statSync:fs.statSync,fstatSync:fs.fstatSync},dev=saved.statSync(root).dev;
  const moved=s=>s&&typeof s.dev==="number"&&s.dev===dev?Object.assign(Object.create(Object.getPrototypeOf(s)),s,{dev:dev+1,...(inodes?{ino:s.ino+1e6}:{})}):s;
  for(const name of Object.keys(saved))fs[name]=(...args)=>moved(saved[name](...args));
  syncBuiltinESMExports();
  return{restore(){Object.assign(fs,saved);syncBuiltinESMExports();}};
}
for(const setup of [{name:"chosen folder and key",setUp:controller=>controller.selectReferences()},{name:"set up in one step",setUp:controller=>controller.setUpBackups({existingKey:true})}])
for(const row of [{name:"same inodes (APFS, ext4, NTFS)",inodes:false},{name:"new inodes (Linux FAT/exFAT)",inodes:true}])
test(`SP15 a backup drive plugged in again after setup (${setup.name}): the next scheduled backup runs, ${row.name}`,async()=>{
  const f=fixture();try{
    await f.enable(false,false,setup.setUp);
    assert.ok(statSync(f.destination).birthtimeMs>0,"fixture: this filesystem keeps a birth time");
    const before=statSync(f.destination),replug=replugged(f.root,row);try{
      assert.notEqual(statSync(f.destination).dev,before.dev,"fixture: the volume answers a new device number");
      f.setNow(Date.parse("2026-09-13T09:01:00Z"));await f.create().tick();
      assert.equal(f.coordinator().status().phase,"handoff-armed","the next scheduled backup starts");
      assert.deepEqual(await f.create().resumeOffline().catch(error=>({refused:error.message})),{verified:true},"and finishes");
      assert.equal(await f.create().bindingCurrent(),true,"the re-plugged folder and key are the ones in use");
      const back=f.create();back.completeReturn();await back.tick();
      assert.equal(await f.create().latestVerifiedArtifact().then(found=>Boolean(found),()=>false),true,"its verified backup is found on the re-plugged drive");
    }finally{replug.restore();}
  }finally{f.cleanup();}
});
// SP15 + SP15a: the closed-app backup itself (runClosedDue, what the re-registered closed job's capture runs) after the drive
// holding the data folder, backup folder and key is plugged in again (Linux FAT/exFAT: new device number and inodes).
test("SP15 the closed-app backup after the drive is plugged in again: it is admitted, captures and verifies",async()=>{
  const f=fixture();try{
    await f.enable(false,true);
    const replug=replugged(f.root,{inodes:true});try{
      f.setNow(Date.parse("2026-09-13T09:01:00Z"));let admitted=0;
      const closed=f.create({assertClosedStartup:async()=>{admitted++;},prepare:async()=>assert.fail("closed startup has no live HTTP idle path"),cleanupIdle:async()=>assert.fail("closed startup must retain its owner"),relaunch:async()=>assert.fail("closed capture must exit without normal relaunch")});
      const result=await closed.runClosedDue();
      assert.deepEqual({status:result.status,reason:result.reason,admitted,captures:f.calls.filter(call=>call==="capture").length},{status:"verified",reason:undefined,admitted:1,captures:1},"the closed backup after the re-plug runs and verifies");
      assert.equal(f.coordinator().status().phase,"returned");
    }finally{replug.restore();}
  }finally{f.cleanup();}
});
test("SP15 a backup set up before 1.0.26 (no stableIdentity) still backs up after one backup on 1.0.26 and a re-plug",async()=>{
  const f=fixture();try{
    await f.enable();
    const saved=JSON.parse(await f.host.readProtected());delete saved.stableIdentity;await f.host.writeProtected("bindings",JSON.stringify(saved));
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));await f.controller.tick();assert.deepEqual(await f.create().resumeOffline().catch(error=>({refused:error.message})),{verified:true},"the first backup on 1.0.26 finishes");const back=f.create();back.completeReturn();await back.tick();
    assert.equal(f.coordinator().status().phase,"returned");
    const after=JSON.parse(await f.host.readProtected());
    assert.deepEqual(Object.fromEntries(Object.keys(saved).map(k=>[k,after[k]])),saved,"every field an earlier release reads is unchanged");
    const replug=replugged(f.root,{inodes:true});try{
      f.setNow(Date.parse("2026-09-14T09:01:00Z"));await f.create().tick();
      assert.equal(f.coordinator().status().phase,"handoff-armed","the next scheduled backup starts");
      assert.deepEqual(await f.create().resumeOffline().catch(error=>({refused:error.message})),{verified:true},"and finishes");
    }finally{replug.restore();}
  }finally{f.cleanup();}
});
test("SP15 a backup drive plugged in again before an update's backup: the update still verifies that backup",async()=>{
  const f=fixture(),candidate=updateCandidate();try{
    await f.enable(true);
    const replug=replugged(f.root,{inodes:true});try{
      assert.equal((await f.controller.requestUpgrade(candidate).catch(error=>({status:error.message}))).status,"deferred");
      await f.create().resumeOffline().catch(()=>{});
      assert.equal(await f.create().verifyUpgrade(candidate).then(result=>result.candidate.candidateId,error=>error.message),candidate.candidateId,"the update verifies the backup on the re-plugged drive");
    }finally{replug.restore();}
  }finally{f.cleanup();}
});
// A handoff a 1.0.20 host armed holds hash(binding) without stableIdentity: 1.0.26 must finish it as it is (no backfill
// while a handoff is active), then record stableIdentity at the next ordinary backup so a later re-plug still backs up. The 1.0.20 host is the released
// file (server/testing/fixtures/backup-base-1.0.20), loaded over today's shared modules as server/backup-wait-space-1018.test.ts does.
async function releasedHost(f){
  const electron=new URL("./",import.meta.url),source=readFileSync(new URL("../server/testing/fixtures/backup-base-1.0.20/electron/backup-schedule-host.mjs.txt",import.meta.url),"utf8")
    .replace(/from ["'](\.\.?\/[^"']+)["']/g,(_all,relative)=>`from "${new URL(relative,electron).href}"`);
  const file=path.join(f.root,"backup-schedule-host-1.0.20.mjs");writeFileSync(file,source);
  return (await import(pathToFileURL(file).href)).createBackupScheduleHost;
}
test("SP15 a handoff a 1.0.20 host armed finishes on 1.0.26, and after it a re-plugged drive still backs up",async()=>{
  const f=fixture();try{
    const released=(await releasedHost(f))({...f.host,coordinator:f.coordinator()});
    const status=await released.selectReferences();
    await released.configure(0,{...choices,...Object.fromEntries(["installationRef","destinationRef","recoveryRef"].map(key=>[key,status.refs[key]])),allowIdleRestart:true});released.stopPolling();
    for(let attempt=0;attempt<100&&released.isPreparing();attempt++)await new Promise(resolve=>setImmediate(resolve));
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));await released.tick();released.stopPolling();
    assert.equal(f.coordinator().status().phase,"handoff-armed","fixture: 1.0.20 armed the handoff");
    assert.equal("stableIdentity" in JSON.parse(await f.host.readProtected()),false,"fixture: 1.0.20 saved no stableIdentity");
    assert.deepEqual(await f.create().resumeOffline().catch(error=>({refused:error.message})),{verified:true},"1.0.26 finishes the handoff 1.0.20 armed");
    let back=f.create();back.completeReturn();await back.tick();
    // stableIdentity is recorded at the next ordinary check while the saved identities still hold (the next day's backup);
    // a drive re-plugged before that is refused as before 1.0.26 (nothing on record proves it is the same drive).
    f.setNow(Date.parse("2026-09-14T09:01:00Z"));await f.create().tick();await f.create().resumeOffline();back=f.create();back.completeReturn();await back.tick();
    assert.equal(f.coordinator().status().phase,"returned","fixture: the next day's backup ran before the re-plug");
    const replug=replugged(f.root,{inodes:true});try{
      f.setNow(Date.parse("2026-09-15T09:01:00Z"));await f.create().tick();
      assert.equal(f.coordinator().status().phase,"handoff-armed","the next scheduled backup starts on the re-plugged drive");
      assert.deepEqual(await f.create().resumeOffline().catch(error=>({refused:error.message})),{verified:true},"and finishes");
    }finally{replug.restore();}
  }finally{f.cleanup();}
});

test("BACKUPCHANGEDFILE retries the entire scheduled snapshot within the original window",{skip:scheduledAgeSkip},async t=>{
  const {writeEncryptedInstallationBackup}=await import("../server/installation-encrypted-backup.ts");
  const data=backupFixture();data.db.close();
  const f=fixture({installation:()=>data.data}),budgets=[],failures=[],pauses=[];
  try{
    const keys=await scheduledAgeKeys(t,f.root);
    writeFileSync(f.keyFile,keys.identity);
    await f.arm();
    let time=Date.parse("2026-09-13T09:01:00Z");
    const next=f.create({pause:async ms=>{pauses.push(ms);f.setNow(time+=ms);},capture:async request=>{
      budgets.push(request.maxDurationMs);
      const identity=await request.readIdentity();
      try{
        const result=await writeEncryptedInstallationBackup(data.data,request.output,{...keys,identity,selection:choices.selection,
          onProgress:step=>{if(step==="inventory"&&budgets.length===1)appendFileSync(path.join(data.data,"config.json")," ");}});
        return {ok:true,operation:"backup-encrypted",...result};
      }catch(error){failures.push(error.code);throw error;}
    }});
    await next.resumeOffline().catch(()=>{});
    assert.deepEqual(failures,["SOURCE_CHANGED"]);
    assert.equal(budgets.length,2);
    assert.ok(pauses[0]>0 && budgets[1]===budgets[0]-pauses[0]);
    const state=f.coordinator().status();
    assert.equal(state.phase,"return-pending");
    assert.deepEqual(readdirSync(f.destination),[state.job.id+".age"]);
    assert.equal(digest(readFileSync(path.join(f.destination,state.job.id+".age"))),state.lastVerified.sha256);
  }finally{f.cleanup();safeWipeSync(data.parent);}
});

test("BACKUPCHANGEDFILE stops on persistent change, deadline or changed key without a receipt",async()=>{
  for(const mode of ["persistent","deadline","key","reference"]){
    const f=fixture();let calls=0;
    try{
      await f.arm();
      const next=f.create({pause:async()=>{},capture:async request=>{
        calls++;
        if(mode==="deadline")f.setNow(Date.parse("2026-09-13T09:01:00Z")+request.maxDurationMs);
        if(mode==="key")appendFileSync(f.keyFile,"# changed\n");
        throw Error(mode==="reference"?"BACKUP_REFERENCE_CHANGED":"SOURCE_CHANGED");
      }});
      await assert.rejects(next.resumeOffline(),/REVIEW_REQUIRED/);
      const state=f.coordinator().status();
      assert.equal(calls,mode==="persistent"||mode==="reference"?3:1);
      assert.equal(state.captureFailure.code,mode==="key"||mode==="reference"?"BACKUP_REFERENCE_CHANGED":"SOURCE_CHANGED");
      if(mode!=="key"&&mode!=="reference")assert.match(captureFailureSentence(state.captureFailure),/workspace changed/i);
      assert.ok(!state.lastVerified);
      assert.deepEqual(readdirSync(f.destination),[]);
    }finally{f.cleanup();}
  }
});

test("first large workspace reaches the worker with its own time included",async()=>{
  const {f,seen,longCapture,argv}=budgetFixture({bytes:0});
  try{
    const folder=path.join(f.installation,"workspaces","project");
    mkdirSync(folder,{recursive:true});
    const file=path.join(folder,"movie.bin");
    writeFileSync(file,"");truncateSync(file,9*1024**3);
    await f.arm();
    await f.create({capture:longCapture,argv}).resumeOffline();
    assert.equal(seen.request.maxDurationMs,82*MIN);
  }finally{f.cleanup();}
});

test("first large workspace whose list cannot fit pauses with useful advice",async()=>{
  const f=fixture();
  try{
    await f.arm();
    const host=f.create({capture:async()=>{throw Object.assign(Error("limit"),{code:"BACKUP_MANIFEST_TOO_LARGE"});}});
    await assert.rejects(host.resumeOffline(),/BACKUP_SCHEDULE_REVIEW_REQUIRED/);
    const failure=f.coordinator().status().captureFailure;
    assert.match(captureFailureSentence(failure),/contents list.*shorten/i);
    assert.equal(f.coordinator().status().phase,"needs-review");
  }finally{f.cleanup();}
});

for(const entry of ["daily","manual","upgrade","closed"])test("Windows gives advance warning before preparing a 20 GiB workspace: "+entry,async()=>{
  const warnings=[];
  const f=fixture({platform:"win32",reportOutcome:line=>{
    if(line.startsWith("backup size warning "))warnings.push({calls:[...f.calls],code:line.split(" ").at(-1)});
  }});
  try{
    const dir=path.join(f.installation,"workspaces");
    mkdirSync(dir);
    const file=path.join(dir,"movie.bin");
    writeFileSync(file,"");truncateSync(file,20*1024**3);
    await f.enable(entry==="upgrade",entry==="closed");
    f.setNow(Date.parse("2026-09-13T09:01:00Z"));
    const start=entry==="daily"?f.controller.tick():entry==="manual"?f.controller.runNow(1):
      entry==="upgrade"?f.controller.requestUpgrade(updateCandidate()):f.create({assertClosedStartup:async()=>{}}).runClosedDue();
    await start.catch(error=>error);
    const status=await f.controller.status();
    assert.equal(status.phase,entry==="closed"?"returned":"handoff-armed");
    assert.deepEqual(warnings,[{calls:[],code:"BACKUP_WINDOWS_SIZE_LIMIT"}]);
    assert.ok(!status.error&&!status.captureFailure);
  }finally{f.cleanup();}
});

test("Windows backs up work beside a tagged 21 GiB cache",{skip:scheduledAgeSkip},async t=>{
  const {writeEncryptedInstallationBackup,inspectEncryptedInstallationBackup}=await import("../server/installation-encrypted-backup.ts");
  const data=backupFixture();data.db.close();
  const lines=[],f=fixture({installation:()=>data.data,platform:"win32",reportOutcome:line=>lines.push(line)});
  try{
    const keys=await scheduledAgeKeys(t,f.root);
    writeFileSync(f.keyFile,keys.identity);
    const dir=path.join(data.data,"workspaces","bot","target");
    mkdirSync(dir,{recursive:true});
    writeFileSync(path.join(dir,"CACHEDIR.TAG"),"Signature: 8a477f597d28d172789f06886806bc55\n");
    const file=path.join(dir,"cache.bin");
    writeFileSync(file,"");truncateSync(file,21*1024**3);
    await f.arm();
    assert.equal(f.coordinator().status().phase,"handoff-armed");
    assert.ok(!lines.some(line=>line.includes("BACKUP_WINDOWS_SIZE_LIMIT")));
    const next=f.create({capture:async request=>({ok:true,operation:"backup-encrypted",
      ...await writeEncryptedInstallationBackup(data.data,request.output,{...keys,identity:await request.readIdentity(),selection:choices.selection})})});
    assert.deepEqual(await next.resumeOffline(),{verified:true});
    const archive=path.join(f.destination,f.coordinator().status().job.id+".age");
    const view=await inspectEncryptedInstallationBackup(archive,data.parent,keys);
    assert.deepEqual(view.manifest.recovery.skipped,[{path:"workspaces/bot/target",reason:"rebuildable"}]);
    assert.equal(readFileSync(path.join(view.stateDirectory,"recovery","workspaces","report.md"),"utf8"),"# Saved output\n");
  }finally{f.cleanup();safeWipeSync(data.parent);}
});

test("Windows counts hard links once and excludes only unmodified installed files",async()=>{
  let budget;
  const f=fixture({platform:"win32",relaunch:async(_mode,arg)=>{budget=Number(arg.split(":").at(-1));}});
  try{
    const env=path.join(f.installation,"workspaces","bot","tools"),site=path.join(env,"lib","site-packages");
    mkdirSync(path.join(site,"pkg.dist-info"),{recursive:true});
    writeFileSync(path.join(env,"pyvenv.cfg"),"");
    const original=Buffer.alloc(1024**2),sum=createHash("sha256").update(original).digest("base64url");
    writeFileSync(path.join(site,"pkg.dist-info","RECORD"),["same","edited"].map(name=>name+",sha256="+sum+","+original.length).join("\n"));
    writeFileSync(path.join(site,"same"),original);
    writeFileSync(path.join(site,"edited"),Buffer.alloc(original.length,1));
    linkSync(path.join(site,"edited"),path.join(env,"copy"));
    await f.arm();
    assert.equal(budget,Math.ceil(10*MIN+8*MIN/1024));
  }finally{f.cleanup();}
});

// Exercise the desktop callbacks and copy IPC with native dialogs answered here.
async function desktopKeys(f) {
  const keys=await import("./backup-recovery-key.mjs");
  const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const copy=path.join(f.root,"copy.txt"), first=path.join(f.root,"first.txt"), second=path.join(f.root,"second.txt");
  for(const file of [first,second])keys.createRecoveryKeyFile({file,installation:f.installation});
  const handlers=new Map();
  const context=vm.createContext({...keys,path,Error,app:{getPath:()=>f.root},mainWindow:null,backupKeysUsable:()=>true,
    ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},backupMode:{isPreparing:()=>false},ownedDesktopDataDir:()=>f.installation,
    dialog:{showSaveDialog:async()=>({filePath:copy})},choose:async()=>context.pick,pick:first});
  vm.runInContext(source.slice(source.indexOf("const backupRecoveryKeys=createRecoveryKeyFlow"),source.indexOf('ipcMain.handle("backup-schedule:status"')),context);
  const picker=vm.runInContext("({"+source.slice(source.indexOf("chooseKey:",source.indexOf("backupScheduleHost=createBackupScheduleHost")),source.indexOf("confirmReferences:async summary"))+"})",context);
  const host=context.backupScheduleHost=f.create({...picker,confirmReferences:async()=>context.pick===first});
  const shown=await host.setUpBackups({existingKey:true});
  assert.equal(shown.refs.recoveryLabel,path.basename(first));
  return {host,context,first,second,copy,save:()=>handlers.get("backup-mode:save-recovery-key-copy")({})};
}

test("Cancel keeps the displayed key and Save a copy exports it",async()=>{
  const f=fixture();try{
    const {host,context,first,second,copy,save}=await desktopKeys(f);
    context.pick=second;
    assert.equal((await host.setUpBackups({existingKey:true})).cancelled,true);
    assert.equal((await host.status()).refs.recoveryLabel,path.basename(first));
    const saved=await save();
    assert.ok(saved.saved && readFileSync(copy).equals(readFileSync(first)));
    assert.equal(vm.runInContext("backupRecoveryKeys.lastKeyFile()",context),realpathSync(first));
  }finally{f.cleanup();}
});

for(const kind of ["another valid key","another secret with the original header","a missing key"]){
  test("Save a copy refuses before writing for "+kind,async()=>{
    const f=fixture();try{
      const {context,first,second,copy,save}=await desktopKeys(f);
      if(kind==="a missing key"){
        vm.runInContext("backupRecoveryKeys.rememberKeyFile(pick)",Object.assign(context,{pick:second}));
        renameSync(first,first+".away");
      }else if(kind==="another valid key")copyFileSync(second,first);
      else {
        const secret=readFileSync(second,"utf8").trim().split("\n").at(-1);
        writeFileSync(first,readFileSync(first,"utf8").trim().split("\n").slice(0,-1).concat(secret,"").join("\n"));
      }
      const result=await save();
      assert.ok(result.refused && !readdirSync(f.root).includes(path.basename(copy)));
    }finally{f.cleanup();}
  });
}

for(const method of ["setUpBackups","selectReferences"]){
  test(method+" keeps an existing key outside the selected folder",async()=>{
    const f=fixture();try{
      const nested=path.join(f.destination,"nested"), file=path.join(nested,"existing.txt");
      mkdirSync(nested);copyFileSync(f.keyFile,file);
      let confirmations=0;
      const host=f.create({chooseKey:async()=>file,confirmReferences:async()=>{confirmations++;return true;}});
      const result=await host[method]({existingKey:true}).then(()=>"accepted",error=>error.message);
      assert.equal(result,"BACKUP_RECOVERY_KEY_INSIDE_DESTINATION");
      assert.equal(confirmations,0);
      assert.equal((await host.status()).refs,undefined);
    }finally{f.cleanup();}
  });
}

test("Save a copy ignores an earlier launch's stale picker location",async()=>{
  const f=fixture();try{
    const {context,first,second,copy,save}=await desktopKeys(f);
    context.pick=second;
    vm.runInContext("backupRecoveryKeys.rememberKeyFile(pick)",context);
    const saved=await save();
    assert.ok(saved.saved && readFileSync(copy).equals(readFileSync(first)));
  }finally{f.cleanup();}
});

test("the first copy waits for setup, an idle owner and idle work, then verifies before the daily time",async()=>{
  let next="flow",idle=180,busy=true;
  const f=fixture({setupView:async()=>({conversationLive:true,next}),idleSeconds:()=>idle,
    prepare:async()=>{if(busy)throw Error("BACKUP_WORK_ACTIVE");return async()=>{};}});
  try{
    await f.enable();
    f.setNow(f.host.now()+180000);
    await f.controller.tick();
    next=null;idle=1;await f.controller.tick();
    idle=180;await f.controller.tick();
    assert.deepEqual(f.calls,[]);
    busy=false;
    const reopened=f.create();
    await reopened.tick();
    assert.deepEqual(f.calls,["cleanup","backup"]);
    await f.create().resumeOffline();
    const returned=f.create();returned.completeReturn();await returned.tick();
    assert.equal((await returned.status()).file,"there");
    assert.deepEqual(f.calls,["cleanup","backup","capture","normal"]);
  }finally{f.cleanup();}
});

for(const [age,expected] of [[86400000,"continue"],[86400001,"deferred"],[-1,"deferred"]]){
  test(`restart with a verified local backup aged ${age}ms`,async()=>{
    const f=fixture();try{
      await f.enable(true);await f.controller.runNow(1);await f.create().resumeOffline();
      const returned=f.create();returned.completeReturn();
      f.setNow(f.coordinator().status().lastVerified.verifiedAt+age);
      const result=await returned.requestUpgrade(updateCandidate());
      assert.equal(result.status,expected);
      assert.equal(f.calls.filter(call=>call==="backup").length,expected==="continue"?1:2);
    }finally{f.cleanup();}
  });
}

test("failed safety copy warns before another restart press may proceed",async()=>{
  const f=fixture({freeBytes:async()=>0});try{
    writeFileSync(path.join(f.installation,"messages.db"),Buffer.alloc(4096));
    await f.enable(true);
    let cleanups=0;
    const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{
      backup:f.controller,withoutBackup,prepareNormal:async()=>{cleanups++;},
    })});
    await h.updater.download();
    await h.updater.install();
    assert.equal(h.calls.native,0);assert.equal(cleanups,0);
    assert.equal(h.calls.action,"backup-failed");
    await h.updater.install(true);
    assert.equal(cleanups,1);assert.equal(h.calls.native,1);
  }finally{f.cleanup();}
});

test("input during first backup preparation releases the workspace before closing",async()=>{
  let idle=180,released=0;
  const f=fixture({setupView:async()=>({next:null}),idleSeconds:()=>idle,
    prepare:async()=>{idle=0;return async()=>{released++;};}});
  try{
    await f.enable();await f.controller.tick();
    assert.deepEqual(f.calls,[]);assert.equal(released,1);
  }finally{f.cleanup();}
});

test("the first copy defers even at the daily time during a setup step or typing",async()=>{
  let next="flow",idle=180;
  const f=fixture({setupView:async()=>({conversationLive:true,next}),idleSeconds:()=>idle});
  try{
    await f.enable();f.setNow(f.host.now()+3660000);
    await f.controller.tick();assert.deepEqual(f.calls,[]);
    next=null;idle=5;await f.controller.tick();assert.deepEqual(f.calls,[]);
    idle=180;await f.controller.tick();assert.equal(f.calls.at(-1),"backup");
  }finally{f.cleanup();}
});

test("a recent receipt for a changed archive cannot skip the safety copy",async()=>{
  const f=fixture();try{
    await f.enable(true);await f.controller.runNow(1);await f.create().resumeOffline();
    const host=f.create();host.completeReturn();
    const receipt=f.coordinator().status().lastVerified;
    writeFileSync(path.join(f.destination,receipt.jobId+".age"),Buffer.alloc(receipt.bytes));
    assert.equal((await host.requestUpgrade(updateCandidate())).status,"deferred");
  }finally{f.cleanup();}
});

test("the closed job changes only its own choice and rejects a stale Undo",async()=>{
  const f=fixture();try{
    const refs=(await f.controller.selectReferences()).refs;
    await f.controller.configure(0,{...choices,installationRef:refs.installationRef,destinationRef:refs.destinationRef,recoveryRef:refs.recoveryRef,allowIdleRestart:true});
    f.controller.stopPolling();
    const host=f.create();
    await host.changeClosed(1,true);
    await assert.rejects(host.changeClosed(1,false),/SCHEDULE_CHANGED/);
    const on=host.internalStatus();
    assert.equal(on.schedule.closedApp,true);
    await host.changeClosed(on.revision,false);
    assert.deepEqual(host.internalStatus().schedule,{...on.schedule,closedApp:false});
    await assert.rejects(host.changeClosed(on.revision+1,true),/SCHEDULE_CHANGED/);
  }finally{f.cleanup();}
});

test("existing bound references cannot acquire a default by enabling daily again",async()=>{
  let defaults=0;
  const f=fixture({applyClosedDefault:()=>{defaults++;}});
  try{
    await f.enable();
    const s=f.controller.internalStatus();
    await f.controller.configure(s.revision,{...s.schedule,enabled:false});
    const host=f.create(),off=host.internalStatus();
    const {closedApp,...schedule}=off.schedule;
    await host.configure(off.revision,{...schedule,enabled:true,allowIdleRestart:true});host.stopPolling();
    assert.equal(defaults,0);
  }finally{f.cleanup();}
});

for(const waiting of ["space","drive","quiet","key","review"])test("Undo preserves daily work waiting for "+waiting,async()=>{
  const f=fixture({freeBytes:async()=>waiting==="space"?0:1e12,prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}});
  try{
    writeFileSync(path.join(f.installation,"messages.db"),Buffer.alloc(4096));
    await f.enable(false,true);
    if(waiting==="drive")renameSync(f.destination,f.destination+".away");
    if(waiting==="key"||waiting==="review")renameSync(f.keyFile,f.keyFile+".away");
    if(waiting==="review")writeFileSync(f.keyFile,"changed");
    f.setNow(f.host.now()+3660000);await f.controller.tick();
    const s=f.controller.internalStatus();
    assert.equal(s.waiting?.cause??s.phase,({quiet:"waiting-backup-mode",key:"drive",review:"needs-review"})[waiting]??waiting);
    if(waiting==="key")assert.equal(s.waiting.code,"BACKUP_RECOVERY_KEY_MISSING");
    const error=await f.controller.changeClosed(s.revision,false).catch(e=>e.message);
    const after=f.create().internalStatus();
    assert.deepEqual([error,after.enabled,after.schedule.closedApp,after.job?.id,after.phase,after.waiting,JSON.parse(await f.host.readProtected()).allowClosedApp],
      [undefined,true,false,s.job.id,s.phase,s.waiting,false]);
  }finally{f.cleanup();}
});

test("remembered off yields to a re-enabled schedule before its first receipt",async()=>{
  const f=fixture();try{
    await f.enable();const on=f.controller.internalStatus();
    await f.controller.configure(on.revision,{...on.schedule,enabled:false});
    const host=f.create();await host.configure(host.internalStatus().revision,{...on.schedule,allowIdleRestart:true});host.stopPolling();
    assert.equal((await f.create().status()).firstRun.completed,null);
  }finally{f.cleanup();}
});
test("reopening reveals the bound key folder label without its parent path",async()=>{
  const f=fixture();try{
    await f.enable();const status=await f.create().status();
    assert.equal(status.recoveryFolder,path.basename(f.root));
    assert.equal(JSON.stringify(status).includes(f.root),false);
  }finally{f.cleanup();}
});
test("unguided workspace tries the first copy again when the bot finishes",async()=>{
  let busy=true;
  const f=fixture({setupOwed:false,setupView:async()=>({firstRun:false,next:"flow",conversationLive:false}),idleSeconds:()=>180,
    prepare:async()=>{if(busy)throw Error("BACKUP_WORK_ACTIVE");return async()=>{};}});
  try{
    await f.enable();await f.controller.runNow(1).catch(()=>{});
    busy=false;f.setNow(f.host.now()+180000);await f.controller.tick();
    assert.equal(f.calls.at(-1),"backup");
  }finally{f.cleanup();}
});
test("unavailable Wayland idle measurement cannot starve the daily copy",async()=>{
  const f=fixture({idleSeconds:()=>null,setupView:async()=>({next:null})});
  try{await f.enable();f.setNow(f.host.now()+3660000);await f.controller.tick();assert.equal(f.calls.at(-1),"backup");}
  finally{f.cleanup();}
});
test("first warning gives a minute, Not now defers until quiet and a verified return says when the next copy runs",async()=>{
  const notices=[];let idle=180;
  const f=fixture({setupView:async()=>({next:null}),idleSeconds:()=>idle,firstNotice:message=>notices.push(message)});
  try{
    await f.enable();await f.controller.tick();
    assert.deepEqual([notices.at(-1)?.kind,f.calls.includes("backup")],["warning",false]);
    f.controller.deferFirst(notices.at(-1).id);assert.equal(notices.at(-1)?.kind,"clear");idle=0;
    f.setNow(f.host.now()+60000);await f.controller.tick();
    assert.equal(f.calls.includes("backup"),false);
    idle=180;f.setNow(f.host.now()+180000);await f.controller.tick();
    assert.equal(notices.filter(n=>n.kind==="warning").length,2);
    f.setNow(f.host.now()+59999);await f.controller.tick();assert.equal(f.calls.includes("backup"),false);
    f.setNow(f.host.now()+1);await f.controller.tick();assert.equal(f.calls.at(-1),"backup");
    await f.create().resumeOffline();const host=f.create();host.completeReturn();
    const {announceBackupResult}=await import("./backup-failure-notice.mjs");
    const options={status:host.internalStatus(),userData:f.root};
    assert.equal(announceBackupResult(options)?.firstTime,"09:00");
    assert.equal(announceBackupResult(options),null);
  }finally{f.cleanup();}
});

for(const phase of ["waiting-backup-mode","needs-review"])test("daily "+phase+" still offers a way to update",async()=>{
  const f=fixture();try{
    await f.enable(true);f.setNow(f.host.now()+3660000);
    if(phase==="needs-review"){
      await f.controller.tick();
      await f.create({capture:async()=>{throw Error("failed");}}).resumeOffline().catch(()=>{});
    }else await f.coordinator().tick();
    const host=f.create();assert.equal(host.internalStatus().phase,phase);
    const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup:host,withoutBackup,prepareNormal:async()=>{}})});
    await h.updater.download();await h.updater.install();
    assert.equal(h.calls.action,"backup-failed");
    await h.updater.install(true);assert.equal(h.calls.native,1);
  }finally{f.cleanup();}
});
test("refusing restart for active work leaves the next daily backup runnable",async()=>{
  const f=fixture();try{
    await f.enable(true);
    const host=f.create({prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}});
    await assert.rejects(host.requestUpgrade(updateCandidate()),/WORK_ACTIVE/);
    f.setNow(f.host.now()+3660000);await f.create().tick();
    assert.equal(f.calls.at(-1),"backup");
  }finally{f.cleanup();}
});
test("a missing drive warns again on repeated restart and explicit retry checks the drive",async()=>{
  const f=fixture();try{
    await f.enable(true);renameSync(f.destination,f.destination+".away");
    const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup:f.controller,withoutBackup,prepareNormal:async()=>{}})});
    await h.updater.download();
    for(let i=0;i<2;i++){h.calls.action=null;await h.updater.install();assert.deepEqual([h.calls.action,h.calls.native],["backup-failed",0]);}
    renameSync(f.destination+".away",f.destination);
    await h.updater.install();assert.equal(f.calls.at(-1),"backup");
  }finally{f.cleanup();}
});
test("metered continuation uses the already chosen update",async()=>{
  const f=fixture();try{
    const h=await nativeHostUpdater(f,{isMetered:async()=>true});
    await h.updater.resumeInstall(h.candidate,{beforeInstall:async()=>({status:"continue"})}).catch(()=>{});
    assert.equal(h.calls.native,1);
  }finally{f.cleanup();}
});

test("failed offline safety copy opens the update choice on restart",async()=>{
  const f=fixture();try{
    await f.enable(true);await f.controller.requestUpgrade(updateCandidate());
    await assert.rejects(f.create({capture:async()=>{throw Error("failed");}}).resumeOffline());
    const {backupStartupDispatch}=await import("./backup-startup.mjs");
    assert.equal(backupStartupDispatch({host:f.create()}).route,"upgrade-failed");
  }finally{f.cleanup();}
});

for(const label of ["Try again","Update without a backup"])test("recovery page installs through "+label,async()=>{
  const {JSDOM}=await import("jsdom");
  const {updateRecoveryWords}=await import("./update-recovery-copy.mjs");
  const continuation=await import("./preupgrade-continuation.mjs");
  const read=name=>readFileSync(new URL("./recovery/"+name,import.meta.url),"utf8");
  const dom=new JSDOM(read("index.html"),{runScripts:"outside-only"});
  const f=fixture();try{
    const h=await nativeHostUpdater(f);
    await f.enable(true);await f.controller.requestUpgrade(h.candidate);
    await assert.rejects(f.create({capture:async()=>{throw Error("failed");}}).resumeOffline());
    const backup=f.create(),failed=backup.internalStatus();
    assert.equal(failed.phase,"needs-review");
    let confirmations=0,cleanup=0,answer,allow=false;
    const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
    const start=main.indexOf("    updateBackup:descriptor.");
    const attempt={};
    const scope={attempt,recoveryAttempt:attempt,recoveryStatus:failed,descriptor:{backupFailed:true},
      desktopShutdownStarted:false,desktopDataOwner:{},backupScheduleHost:backup,desktopUpdater:h.updater,
      requireDesktopBackupTool:async()=>{},returnAuthority:h.authority,refusal:code=>Error(code),
      recoverBackedUpInstall:continuation.recoverBackedUpInstall,
      resumedUpdate:{cleanup:async()=>{cleanup++;scope.desktopDataOwner=null;}}};
    const options=start<0?{}:vm.runInNewContext("({"+main.slice(start,main.indexOf("    relaunchAfterRestore:",start))+"})",scope);
    const controller=createInstallationRecoveryController({
      isTrustedSender:()=>true,isAvailable:()=>true,updatePause:()=>true,
      confirmUpdate:async()=>{confirmations++;return allow;},
      ...options,
    });
    const context={updatePause:true,updateMessages:updateRecoveryWords("en")};
    dom.window.murageRecovery={action:name=>answer=controller.handle(null,{action:name}).then(state=>({...state,context}))};
    for(const name of ["messages.js","renderer.js"])vm.runInContext(read(name),dom.getInternalVMContext());
    const rendered=async()=>{await answer;await new Promise(resolve=>setImmediate(resolve));};
    await rendered();
    const find=()=>[...dom.window.document.querySelectorAll("button[data-action]")].find(b=>!b.disabled&&!b.closest("[hidden]")&&b.textContent.trim()===label);
    assert.ok(find(),label);
    const bypass=label.startsWith("Update");
    if(bypass){
      find().click();await rendered();
      assert.deepEqual([confirmations,cleanup,h.calls.native],[1,0,0]);
      allow=true;confirmations=0;
    }
    find().click();await rendered();
    assert.deepEqual([confirmations,cleanup,h.calls.native,f.calls.filter(c=>c==="capture").length],[+bypass,1,1,+!bypass]);
    if(!bypass)assert.equal(backup.internalStatus().phase,"install-requested");
    assert.equal(h.calls.errors,0);
  }finally{dom.window.close();f.cleanup();}
});
test("first automatic success is announced only once after verified return",async()=>{
  const {announceBackupResult}=await import("./backup-failure-notice.mjs");
  const f=fixture({setupView:async()=>({next:null}),idleSeconds:()=>180});
  try{
    await f.enable();await f.controller.tick();await f.create().resumeOffline();
    const host=f.create();host.completeReturn();
    const options={status:host.internalStatus(),userData:f.root};
    assert.equal(announceBackupResult(options)?.firstTime,"09:00");
    assert.equal(announceBackupResult(options),null);
  }finally{f.cleanup();}
});

test("no default on first enable with folder and key saved before upgrade",async()=>{
  const f=fixture();try{
    const {installationRef,destinationRef,recoveryRef}=(await f.controller.selectReferences()).refs;
    let defaults=0;
    const host=f.create({applyClosedDefault:()=>{defaults++;}});
    await host.configure(0,{...choices,installationRef,destinationRef,recoveryRef,allowIdleRestart:true});host.stopPolling();
    assert.equal(defaults,0);
  }finally{f.cleanup();}
});

test("the first setup alone applies the supported background job default",async()=>{
  let defaults=0;
  const f=fixture({applyClosedDefault:()=>{defaults++;}});try{
    const {installationRef,destinationRef,recoveryRef}=(await f.controller.selectReferences()).refs;
    await f.controller.configure(0,{...choices,installationRef,destinationRef,recoveryRef,allowIdleRestart:true});
    f.controller.stopPolling();
    assert.equal(defaults,1);
  }finally{f.cleanup();}
});

test("recovery never authorizes a revoked return",async()=>{
  let revoked=false,requests=0;
  const controller=createInstallationRecoveryController({isTrustedSender:()=>true,isAvailable:()=>true,
    updatePause:()=>true,returnRevoked:()=>revoked,confirmUpdate:async()=>{revoked=true;return true;},updateBackup:()=>{requests++;}});
  await controller.handle(null,{action:"update-without-backup"});
  assert.equal(requests,0);
  assert.deepEqual((await controller.handle(null,{action:"state"})).allowedActions,["state","diagnostics"]);
});

test("daily cuts back off across restarts, announce the second and preserve the old copy",async()=>{
 const f=fixture();try{
  await f.arm();await f.create().resumeOffline();f.create().completeReturn();
  const prior=f.coordinator().status().lastVerified,file=path.join(f.destination,prior.jobId+".age"),bytes=readFileSync(file);
  const notices=inbox(f);f.setNow(f.host.now()+86400000);await f.create().tick();
  for(const minutes of [15,60]){
   const id=f.coordinator().status().job.id;crashMidCapture(f);
   const host=await restart(f);await notices.announce(host.internalStatus());
   f.setNow(f.host.now()+minutes*60000-1);await f.create().tick();
   assert.equal(f.coordinator().status().job.id,id);
   f.setNow(f.host.now()+1);await f.create().tick();
   const s=f.coordinator().status();
   assert.deepEqual([s.phase,s.job.id!==id,notices.shown.length],["handoff-armed",true,minutes===15?0:1]);
   assert.deepEqual(s.lastVerified,prior);
  }
  await f.create().resumeOffline();f.create().completeReturn();await notices.announce(f.coordinator().status());
  assert.equal(notices.posted.at(-1).action,"clear");assert.deepEqual(readFileSync(file),bytes);
  assert.notEqual(f.coordinator().status().lastVerified.jobId,prior.jobId);
 }finally{f.cleanup();}
});
for(const what of ["keyFile","destination"])test("drive returns to daily backup: "+what,async()=>{
 const f=fixture();try{
  await f.enable();renameSync(f[what],f[what]+".away");f.setNow(Date.parse("2026-09-13T09:01Z"));
  await f.controller.tick();const waiting=await f.controller.status();
  assert.deepEqual(f.calls,[]);
  renameSync(f[what]+".away",f[what]);await f.create().tick();
  assert.deepEqual([waiting.phase,waiting.waiting?.code,f.coordinator().status().phase],["waiting",what==="keyFile"?"BACKUP_RECOVERY_KEY_MISSING":"BACKUP_FOLDER_MISSING","handoff-armed"]);
  await f.create().resumeOffline();assert.ok(f.coordinator().status().lastVerified);
 }finally{f.cleanup();}
});
test("closed wake retries after an interrupted capture",async()=>{
 const f=fixture();try{
  await f.enable(false,true);f.setNow(Date.parse("2026-09-13T09:01Z"));await f.controller.tick();crashMidCapture(f);
  f.setNow(f.host.now()+3600000);
  const closed=f.create({assertClosedStartup:async()=>{}});
  assert.equal((await closed.runClosedDue()).status,"verified");
  assert.equal(f.coordinator().status().lastVerified.verifiedAt,f.host.now());
 }finally{f.cleanup();}
});
test("installed version settles without archive or key on restart",async()=>{
 const f=await requestedHostFixture();try{
  const prior=f.host.internalStatus().lastVerified;
  renameSync(f.keyFile,f.keyFile+".away");renameSync(f.destination,f.destination+".away");
  const result=await resumeBackedUpInstall({backup:f.create(),currentVersion:f.candidate.version}).catch(()=>null);
  assert.deepEqual([result?.status,f.coordinator().status().phase],["completed","upgrade-complete"]);
  assert.deepEqual(f.coordinator().status().lastVerified,prior);
 }finally{f.cleanup();}
});
for(const platform of ["linux","win32"])test("old version opens after install cut: "+platform,async()=>{
 const f=await requestedHostFixture();try{
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const start=main.indexOf("  const upgrade=backupScheduleHost?.pendingUpgrade()"),end=main.indexOf("  if(!process.argv.includes(BACKUP_MODE_ARGUMENT))",start);
  const scope={desktopRecoveryMode:false,startupDecisionPending:false,backupScheduleHost:f.create(),ensureDesktopUpdater:()=>({}),app:{getVersion:()=>"8.0.0"},process:{platform},startupSplash:null,showDesktopRecovery(){},workspace:false};
  await vm.runInNewContext("(async()=>{"+main.slice(start,end)+"workspace=true;})()",scope);
  assert.deepEqual([scope.workspace,f.coordinator().status().phase],[true,"upgrade-cancelled"]);
  assert.ok(f.coordinator().status().lastVerified);
 }finally{f.cleanup();}
});
for(const bypass of [false,true])test("backup failure choice on update: "+(bypass?"without":"retry"),async()=>{
 const f=fixture();try{
  await f.enable(true);f.setNow(Date.parse("2026-09-13T09:01Z"));await f.controller.tick();crashMidCapture(f);
  const backup=await restart(f);let prepared=0;
  const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup,withoutBackup,prepareNormal:async()=>{prepared++;}})});
  await h.updater.download();await h.updater.install();
  assert.deepEqual([h.calls.action,h.calls.native,prepared],["backup-failed",0,0]);
  await h.updater.install(bypass);
  assert.deepEqual([h.calls.native,prepared,backup.internalStatus().phase],bypass?[1,1,"needs-review"]:[0,0,"handoff-armed"]);
  if(!bypass){await f.create().resumeOffline();assert.equal(f.coordinator().status().lastVerified.candidateId,h.candidate.candidateId);}
 }finally{f.cleanup();}
});
test("an offline timeout retries without Clear",async()=>{
 const f=fixture();try{
  await f.arm();
  const worker=f.create({capture:async()=>{throw Error("RECOVERY_WORKER_TIMEOUT");}});
  await assert.rejects(worker.resumeOffline());
  f.setNow(f.host.now()+15*60000);await f.create().tick();
  assert.equal(f.coordinator().status().phase,"handoff-armed");
  await f.create().resumeOffline();assert.ok(f.coordinator().status().lastVerified);
 }finally{f.cleanup();}
});
test("no automatic restart during setup, activity, or a return while preparing",async()=>{
 const f=fixture();try{
  await f.enable();
  let idle=120,setup={next:"setup",conversationLive:true};
  const host=f.create({idleSeconds:()=>idle,setupView:async()=>setup});
  await host.tick();assert.deepEqual(f.calls,[]);
  setup={next:null};idle=119;await host.tick();assert.deepEqual(f.calls,[]);
  idle=120;
  const interrupted=f.create({idleSeconds:()=>idle,setupView:async()=>setup,chooseBudget:async s=>{idle=0;return s.schedule.maxDurationMs;}});
  await interrupted.tick();assert.equal(f.coordinator().status().phase,"waiting-backup-mode");
  idle=120;await host.tick();assert.equal(f.coordinator().status().phase,"handoff-armed");
  await f.create().resumeOffline();f.create().completeReturn();
  f.setNow(f.host.now()+36*3600000);idle=119;await host.tick();
  assert.equal(f.coordinator().status().phase,"returned");
  idle=120;await host.tick();assert.equal(f.coordinator().status().phase,"handoff-armed");
 }finally{f.cleanup();}
});
test("an update cannot skip backup on first press or reuse a stale choice",async()=>{
 const f=fixture();try{
  await f.enable(true);f.setNow(Date.parse("2026-09-13T09:01Z"));await f.controller.tick();crashMidCapture(f);
  const backup=await restart(f),h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup,withoutBackup,prepareNormal:async()=>{}})});
  await h.updater.download();await h.updater.install(true);
  assert.deepEqual([h.calls.action,h.calls.native],["backup-failed",0]);
  const {revision,job}=backup.internalStatus();
  for(const stale of [{revision:revision+1},{jobId:"stale"},{candidateId:"stale"}]){
   await assert.rejects(backup.requestUpgrade(h.candidate,{revision,jobId:job.id,candidateId:h.candidate.candidateId,proceed:true,...stale}),/BACKUP_REVIEW_REQUIRED/);
  }
  assert.equal(backup.internalStatus().job.id,job.id);
 }finally{f.cleanup();}
});

async function slowDrive(code,days){
 const f=fixture(),tries=[],alerts=[],limits=[];
 try{
  let arg;
  const notices=inbox(f),host=()=>f.create({relaunch:async(mode,value)=>{if(mode==="backup")arg=value;},argv:()=>[arg],capture:async request=>{
   limits.push(request.maxDurationMs);
   f.setNow(f.host.now()+request.maxDurationMs);
   throw Error(code);
  }});
  await f.enable(false,true);
  const start=Date.parse("2026-09-13T09:00Z");
  for(let day=0;day<days;day++){
   const count=limits.length,shown=notices.shown.length;
   for(let hour=0;hour<24;hour++){
    const at=start+day*86400000+hour*3600000;
    if(at<f.host.now())continue;
    f.setNow(at);
    const closed=f.coordinator().closedEligibility().status;
    const h=host();await h.tick();
    if(h.internalStatus().phase==="handoff-armed"){
     await assert.rejects(host().resumeOffline(),/REVIEW_REQUIRED|BACKUP_WAITING/);
     await notices.announce(host().internalStatus());
     await notices.announce(host().internalStatus());
    }else if(closed==="due")tries.push("extra closed wake");
   }
   tries.push(limits.length-count);alerts.push(notices.shown.length-shown);
  }
  return {tries,alerts,limits};
 }finally{f.cleanup();}
}
test("R2 slow week has three tries and one alert each day",async()=>{
 const {tries,alerts}=await slowDrive("RECOVERY_WORKER_TIMEOUT",7);
 assert.deepEqual(tries,Array(7).fill(3));
 assert.deepEqual(alerts,Array(7).fill(1));
});
test("R2 restart after retry keeps one alert",async()=>{
 assert.deepEqual((await slowDrive("RECOVERY_OPERATION_FAILED",1)).alerts,[1]);
});
test("R2 timeout lengthens next capture",async()=>{
 const {limits}=await slowDrive("RECOVERY_WORKER_TIMEOUT",1);
 assert.ok(limits[1]>limits[0]&&limits[2]>limits[1]);
});
for(const code of ["BACKUP_FILE_IN_USE","AGE_TOOL_TIMEOUT"])test("R2 wait cap "+code,async()=>{
 const {tries,alerts}=await slowDrive(code,2);
 assert.deepEqual(tries,[3,3]);
 assert.deepEqual(alerts,[1,1]);
});
test("R2 evening missing key alerts immediately and once each day",async()=>{
 const f=fixture();try{
  const notices=inbox(f),s=await f.controller.selectReferences();
  await f.controller.configure(0,{...choices,time:"02:00",catchupMs:12*3600000,...Object.fromEntries(["installationRef","destinationRef","recoveryRef"].map(k=>[k,s.refs[k]])),allowIdleRestart:true});
  f.controller.stopPolling();while(f.controller.isPreparing())await new Promise(resolve=>setImmediate(resolve));
  renameSync(f.keyFile,f.keyFile+".away");
  const counts=[];
  for(const date of [14,14,15,16]){
   f.setNow(Date.parse("2026-09-"+date+"T20:00Z"));
   await f.create({announceFailure:()=>notices.announce(f.coordinator().status())}).tick();
   counts.push(notices.shown.length);
   await notices.announce(f.coordinator().status());
  }
  assert.deepEqual(counts,[1,1,2,3]);
  assert.ok(notices.posted.every(body=>body.code==="BACKUP_RECOVERY_KEY_MISSING"&&body.next==="automatic"));
 }finally{f.cleanup();}
});
test("R2 zero idle on Linux falls back only while the timer never rises",async()=>{
 const f=fixture();try{
  await f.enable();f.setNow(Date.parse("2026-09-13T09:01Z"));
  let seconds=0;
  const h=f.create({platform:"linux",idleSeconds:()=>seconds});
  await h.tick();assert.deepEqual(f.calls,[]);
  f.setNow(f.host.now()+120000);await h.tick();
  assert.equal(h.internalStatus().phase,"handoff-armed");
  await f.create().resumeOffline();f.create().completeReturn();
  f.setNow(f.host.now()+86400000);seconds=1;await h.tick();seconds=0;
  f.setNow(f.host.now()+180000);await h.tick();assert.equal(h.internalStatus().phase,"returned");
 }finally{f.cleanup();}
});
test("R2 manual wait with daily off protects typing on reconnection",async()=>{
 const f=fixture({idleSeconds:()=>0});try{
  await f.enable();const s=f.coordinator().status();
  await f.controller.configure(1,{...s.schedule,enabled:false});
  renameSync(f.keyFile,f.keyFile+".away");await f.controller.runNow(2);f.controller.stopPolling();
  while(f.controller.isPreparing())await new Promise(resolve=>setImmediate(resolve));
  renameSync(f.keyFile+".away",f.keyFile);await f.controller.tick();
  assert.equal(f.coordinator().status().phase,"waiting");
  await f.create({idleSeconds:()=>120}).tick();assert.equal(f.coordinator().status().phase,"handoff-armed");
 }finally{f.cleanup();}
});
test("R2 Clear leaves the first archive alone",async()=>{
 const f=fixture({idleSeconds:()=>120,setupView:async()=>({next:null})});try{
  await f.enable();await f.controller.tick();
  const file=path.join(f.destination,f.coordinator().status().job.id+".age");
  writeFileSync(file,"leftover");crashMidCapture(f);const h=await restart(f);
  await h.clearReview(1);await f.controller.tick();
  await f.create().resumeOffline().catch(()=>{});
  assert.ok(f.coordinator().status().lastVerified);
  assert.equal(readFileSync(file,"utf8"),"leftover");
 }finally{f.cleanup();}
});
for(const mode of ["waiting","tool"])for(const bypass of [true,false])test("R2 update "+mode+" "+(bypass?"without":"retry"),async()=>{
 const f=fixture();try{
  await f.enable(true);let available=mode!=="tool";
  const backup=f.create({supported:()=>available,unavailableReason:()=>"tool",prepare:async()=>{if(!available)throw Error("BACKUP_WORK_ACTIVE");return async()=>{};}});
  if(mode==="waiting"){
   f.setNow(Date.parse("2026-09-13T09:01Z"));
   await f.create({prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}}).tick();
   assert.equal(backup.internalStatus().phase,"waiting-backup-mode");
  }
  const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup,withoutBackup,prepareNormal:async()=>{}})});
  await h.updater.download();await h.updater.install();
  assert.deepEqual([h.calls.action,h.calls.native],["backup-failed",0]);
  if(!bypass)available=true;
  await h.updater.install(bypass);
  assert.deepEqual([h.calls.native,backup.internalStatus().phase],bypass?[1,mode==="tool"?"idle":"waiting-backup-mode"]:[0,"handoff-armed"]);
 }finally{f.cleanup();}
});
test("R2 refused restart leaves daily running without Clear",async()=>{
 const f=fixture();try{
  await f.enable(true);
  const refused=f.create({prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}});
  f.setNow(Date.parse("2026-09-13T08:59Z"));
  await assert.rejects(refused.requestUpgrade(updateCandidate()),/BACKUP_WORK_ACTIVE/);
  assert.notEqual(f.coordinator().status().phase,"needs-review");
  f.setNow(Date.parse("2026-09-13T09:01Z"));await f.create().tick();
  assert.equal(f.coordinator().status().phase,"handoff-armed");
 }finally{f.cleanup();}
});
for(const phase of ["recording","review","during check","did-navigate","render-process-gone","destroyed"]){
 const lost=["did-navigate","render-process-gone","destroyed"].includes(phase);
 test((lost?"Daily repair releases recording on ":"R2 Mac recording is kept through update ")+phase,async()=>{
 const f=fixture();try{
  await f.enable(true);renameSync(f.keyFile,f.keyFile+".away");
  const {prepareUpdaterRestart}=await import("./updater-restart.mjs");
  const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const handlers={},sender=Object.assign(new EventEmitter(),{isDestroyed:()=>false});let options,active=false,closed=0;
  const scope={process:{platform:"darwin",env:{}},app:Object.assign(new EventEmitter(),{getPath:()=>f.root}),path,createMacInstallerFallback:()=>null,
   Notification:class{},notificationAuthorization:{},powerMonitor:{},returnAuthority:createReturnAuthority(),
   backupScheduleHost:f.controller,backupMode:{isPreparing:()=>false},prepareBackedUpInstall,prepareUpdaterRestart,
   startUpdater:value=>{options=value;return {};},desktopShutdownStarted:false,cuaCleanedUp:false,serverReady:true,desktopSurfaceSecret:true,SERVER_PORT:1,AbortSignal,
   backupRemoteOperations:new Set(),credentialWrites:new Set(),companionStarts:new Set(),speechActive:()=>false,recorderActive:()=>active,
   ipcMain:{handle:(name,fn)=>{handlers[name]=fn;}},BrowserWindow:{fromWebContents:()=>({webContents:sender})},
   startRecorder:()=>{active=true;},stopRecorder:async()=>{active=false;},reportNativeHelperStop:(_,operation)=>operation,ownedMainRenderer:{},activeNativeDataRoot:()=>f.root,
   createSkillRecordingSaveHandler:()=>async()=>({}),saveSkillRecording:()=>{},
   fetch:async()=>({ok:true,json:async()=>{if(phase==="during check")active=true;return {bots:[],groups:[]};}}),
   serverStopReason:{note(){}},cleanupDesktopForExit:async()=>{closed++;}};
  const updater=source.slice(source.indexOf("function ensureDesktopUpdater("),source.indexOf("async function prepareDesktopBackup("));
  const recorder=source.slice(source.indexOf('ipcMain.handle("skill-recorder:permissions"'),source.indexOf("// ── companion sidecar"));
  vm.runInNewContext("let desktopUpdater;"+updater+recorder+desktopSection("let lastDesktopInput","function createWindow(")+";ensureDesktopUpdater(false);",scope);
  scope.app.emit("web-contents-created",{},sender);
  const c=updateCandidate(),choice=await options.beforeInstall(c);
  assert.equal(choice.status,"backup-failed");
  if(phase!=="during check")await handlers["skill-recorder:start"]({sender});
  if(phase==="review"||phase==="did-navigate")await handlers["skill-recorder:stop"]({sender},"review");
  const proceed=()=>options.beforeInstall(c,{...choice,candidateId:c.candidateId,proceed:true}).catch(error=>error.message);
  sender.emit("did-navigate-in-page",{},"#review",true);
  const result=await proceed();
  assert.deepEqual([closed,result],[0,"Save or discard your skill recording before restarting."]);
  if(phase!=="during check"){
   assert.equal(await options.beforeInstall(c).catch(error=>error.message),result);
   if(lost)sender.emit(phase);
   else if(phase==="review")await handlers["skill-recorder:save"]({sender},{});
   else await handlers["skill-recorder:stop"]({sender});
   assert.equal((await proceed()).status,"continue");assert.equal(closed,1);
  }
 }finally{f.cleanup();}
});
}
test("R2 changing failures share the same daily cap and alert",async()=>{
 const f=fixture();try{
  await f.arm();
  const notices=inbox(f),counts=[];
  for(const code of ["RECOVERY_OPERATION_FAILED","RECOVERY_WORKER_TIMEOUT","BACKUP_FILE_IN_USE"]){
   await assert.rejects(f.create({capture:async()=>{throw Error(code);}}).resumeOffline(),/REVIEW_REQUIRED|BACKUP_WAITING/);
   await notices.announce(f.coordinator().status());
   counts.push(notices.shown.length);
   f.setNow(f.host.now()+3600000);await f.create().tick();
  }
  assert.deepEqual([counts,f.calls.filter(mode=>mode==="backup").length],[[0,1,1],3]);
 }finally{f.cleanup();}
});
test("R2 a refusal of Try again preserves today's pending copy",async()=>{
 const f=fixture();try{
  await f.enable(true);f.setNow(Date.parse("2026-09-13T09:01Z"));
  const busy=f.create({prepare:async()=>{throw Error("BACKUP_WORK_ACTIVE");}});
  await busy.tick();
  const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup:busy,withoutBackup,prepareNormal:async()=>{}})});
  await h.updater.download();await h.updater.install();const offered=h.calls.action;await h.updater.install(false);
  f.setNow(f.host.now()+60000);await f.create().tick();
  assert.deepEqual([offered,h.calls.native,f.coordinator().status().phase],["backup-failed",0,"handoff-armed"]);
 }finally{f.cleanup();}
});

test("R2 a key warning persists through a change of failure",async()=>{
 const f=fixture();try{
  await f.enable();renameSync(f.keyFile,f.keyFile+".away");f.setNow(Date.parse("2026-09-13T09:01Z"));
  const notices=inbox(f);
  await f.create({announceFailure:()=>notices.announce(f.coordinator().status())}).tick();
  renameSync(f.keyFile+".away",f.keyFile);await f.create().tick();
  await assert.rejects(f.create({capture:async()=>{throw Error("ENCRYPTED_BACKUP_FAILED");}}).resumeOffline(),/REVIEW_REQUIRED/);
  await notices.announce(f.coordinator().status());
  await notices.announce(f.coordinator().status());
  assert.equal(notices.posted[0].code,"BACKUP_RECOVERY_KEY_MISSING");
  assert.deepEqual(notices.posted.filter(body=>body.notify).map(body=>body.next),["automatic","paused"]);
  assert.equal(notices.shown.length,2);
 }finally{f.cleanup();}
});

const desktopSource=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
function desktopSection(from,to){
  const start=desktopSource.indexOf(from),end=desktopSource.indexOf(to,start);
  assert.ok(start>=0&&end>start);
  return desktopSource.slice(start,end);
}

for(const [reason,block] of [
  ["missing tool",{supported:()=>false,unavailableReason:()=>"tool"}],
  ["administrator",{elevated:()=>true}],
  ["unreadable settings",{readProtected:async()=>{throw Error("BACKUP_BINDINGS_UNAVAILABLE");}}],
  ["invalid settings",{readProtected:async()=>"{"}],
  ["relaunch unavailable",{relaunchBlocked:()=>"BACKUP_RELAUNCH_BLOCKED"}],
])test("Backup buttons offer retry and skip for "+reason,async()=>{
  const f=fixture();try{
    await f.enable(true);
    const backup=f.create(block);
    let prepared=0;
    const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{
      backup,withoutBackup,prepareNormal:()=>{prepared++;},
    })});
    await h.updater.download();
    for(let i=0;i<2;i++){
      h.calls.action=null;
      await h.updater.install();
      assert.deepEqual([h.calls.action,h.calls.native,prepared],["backup-failed",0,0]);
    }
    await h.updater.install(true);
    assert.deepEqual([h.calls.native,prepared,backup.internalStatus().lastVerified],[1,1,undefined]);
    assert.deepEqual(f.calls,[]);
  }finally{f.cleanup();}
});

test("Backup buttons skip retires only the failed upgrade after a manual space wait",async()=>{
  const f=fixture({freeBytes:async()=>0});try{
    await f.enable(true);
    writeFileSync(path.join(f.installation,"messages.db"),Buffer.alloc(4096));
    const backup=f.controller;
    assert.equal((await backup.runNow(1)).phase,"waiting");
    backup.stopPolling();
    const h=await nativeHostUpdater(f,{beforeInstall:(candidate,withoutBackup)=>prepareBackedUpInstall(candidate,{backup,withoutBackup,prepareNormal:async()=>{}})});
    await h.updater.download();await h.updater.install();
    assert.equal(h.calls.action,"backup-failed");
    assert.equal(backup.internalStatus().job.handoff.upgrade.candidateId,h.candidate.candidateId);
    await h.updater.install(true);
    const next=f.create().internalStatus();
    assert.deepEqual([h.calls.native,next.phase,next.job,next.lastVerified],[1,"idle",undefined,undefined]);
  }finally{f.cleanup();}
});

for(const version of ["1.0.28","1.0.30"])test("Backup buttons hand install "+version+" opens the workspace",async()=>{
  const {backupStartupDispatch}=await import("./backup-startup.mjs");
  const f=fixture();try{
    await f.enable(true);await f.controller.requestUpgrade(updateCandidate("1.0.28"));
    await assert.rejects(f.create({capture:async()=>{throw Error("failed");}}).resumeOffline());
    const route=running=>vm.runInNewContext(desktopSection("const backupDispatch=backupStartupDispatch","  if(backupDispatch.blocked)")+"backupDispatch.route",{
      backupStartupDispatch,backupScheduleHost:f.create(),app:{getVersion:()=>running},process:{argv:[]},BACKUP_MODE_ARGUMENT:"--backup",
    });
    assert.equal(route("1.0.27"),"upgrade-failed");
    assert.equal(route(version),"workspace");
    assert.equal(f.create().internalStatus().phase,"idle");
    assert.equal(route("1.0.27"),"workspace");
  }finally{f.cleanup();}
});

for(const interrupted of [false,true])test("Backup buttons first result waits for the loaded page, interrupted="+interrupted,async()=>{
  const {announceBackupResult}=await import("./backup-failure-notice.mjs");
  const {createAppReadiness}=await import("./app-readiness.mjs");
  const f=fixture({setupView:async()=>({next:null}),idleSeconds:()=>180});
  try{
    await f.enable();await f.controller.tick();await f.create().resumeOffline();
    const host=f.create();host.completeReturn();
    const origin="http://127.0.0.1:8799",sent=[],marker="backup-result-announced.json";
    const appReadiness=createAppReadiness({origin:()=>origin});
    const wc=Object.assign(new EventEmitter(),{isLoadingMainFrame:()=>false,send:(channel,message)=>sent.push([channel,message.kind,message.time])});
    appReadiness.track(wc);
    let gone=false;
    const announce=vm.runInNewContext(desktopSection("function sendWhenLoaded(","function openTarget(")+
      desktopSection("async function announceLastBackupResult()","/** Backups can't run")+"announceLastBackupResult",{
      backupScheduleHost:host,appReadiness,announceBackupResult,app:{getPath:()=>f.root},
      mainWindow:{webContents:wc,isDestroyed:()=>gone},serverReady:true,desktopRecoveryMode:false,desktopShutdownStarted:false,
    });
    await announce();
    wc.emit("did-navigate",{},origin+"/",503);appReadiness.flush(wc);
    assert.deepEqual([sent.length,readdirSync(f.root).includes(marker)],[0,false]);
    gone=interrupted;
    wc.emit("did-navigate",{},origin+"/",200);appReadiness.flush(wc);
    assert.equal(readdirSync(f.root).includes(marker),!interrupted);
    gone=false;await announce();
    assert.deepEqual(sent,[["backup-schedule:first","done","09:00"]]);
    assert.ok(readdirSync(f.root).includes(marker));
    assert.equal(JSON.parse(readFileSync(path.join(f.root,marker))).key,host.internalStatus().lastVerified.jobId);
  }finally{f.cleanup();}
});

for(const initiallyOpen of [false,true])test("Backup buttons background first copy at daily time, initially open="+initiallyOpen,async()=>{
  const messages=[];
  const scope={lastDesktopInput:0,mainWindow:initiallyOpen?{isVisible:()=>true,isDestroyed:()=>false,webContents:{send:(_,msg)=>messages.push(msg)}}:null,
    desktopShutdownStarted:false,readBackupActivity:async()=>({bots:[],groups:[]})};
  scope.BrowserWindow={getAllWindows:()=>scope.mainWindow?[scope.mainWindow]:[]};
  const hooks=vm.runInNewContext("({"+desktopSection('    setupView:()=>harnessJson("/api/setup','    reportOutcome:line=>')+"})",scope);
  const f=fixture({...hooks,setupView:async()=>({next:null}),idleSeconds:()=>180});
  try{
    await f.enable();await f.controller.tick();
    assert.equal(messages.length,Number(initiallyOpen));
    if(initiallyOpen)scope.mainWindow.isVisible=()=>false;
    f.setNow(f.host.now()+60000);await f.controller.tick();
    assert.deepEqual(f.calls,[]);
    f.setNow(Date.parse("2026-09-13T09:00:00Z"));await f.controller.tick();
    assert.equal(f.calls.at(-1),"backup");
    assert.deepEqual(await f.create().resumeOffline(),{verified:true});
    const returned=f.create();returned.completeReturn();
    assert.equal(returned.internalStatus().lastVerified.jobId,returned.internalStatus().job.id);
  }finally{f.cleanup();}
});

for(const phase of ["first","daily","during preparation"])test("Backup buttons Wayland protects an unsaved field "+phase,async()=>{
  const {JSDOM}=await import("jsdom");
  const {linuxSessionType}=await import("./notify-capabilities.mjs");
  const dom=new JSDOM("<input value='saved'>"),field=dom.window.document.querySelector("input");
  const messages=[];
  let seconds=phase==="during preparation"?180:0;
  const scope={process:{platform:"linux",env:{XDG_SESSION_TYPE:"wayland"}},linuxSessionType,idleClockSeen:false,lastDesktopInput:0,
    powerMonitor:{getSystemIdleTime:()=>seconds},harnessJson:async()=>({next:null}),
    mainWindow:{isVisible:()=>true,isDestroyed:()=>false,webContents:{send:(_,msg)=>messages.push(msg.kind)}},
    desktopShutdownStarted:false,readBackupActivity:async()=>({bots:[],groups:[]})};
  scope.BrowserWindow={getAllWindows:()=>scope.mainWindow?[scope.mainWindow]:[]};
  const hooks=vm.runInNewContext("({"+desktopSection('    setupView:()=>harnessJson("/api/setup','    reportOutcome:line=>')+"})",scope);
  const f=fixture();try{
    await f.enable();
    if(phase==="daily"){
      await f.controller.runNow(1);await f.create().resumeOffline();f.create().completeReturn();
      f.calls.length=0;
    }
    const host=f.create({...hooks,prepare:async()=>{
      if(phase==="during preparation")seconds=null;
      return async()=>f.calls.push("release");
    },relaunch:async()=>{field.value=field.defaultValue;f.calls.push("restart");}});
    f.setNow(Date.parse("2026-09-13T09:00:00Z"));
    field.value="unsaved edit";
    await host.tick();f.setNow(f.host.now()+60000);await host.tick();
    if(phase!=="during preparation"){f.setNow(f.host.now()+180000);await host.tick();f.setNow(f.host.now()+60000);await host.tick();}
    assert.deepEqual([field.value,f.calls.includes("restart"),host.internalStatus().phase==="handoff-armed"],["unsaved edit",false,false]);
    if(phase==="during preparation")assert.deepEqual(f.calls,["release"]);
    else assert.deepEqual(messages,["waiting"]);
    if(phase==="first"){
      seconds=180;await host.tick();
      assert.equal(messages.at(-1),"warning");
      f.setNow(f.host.now()+60000);await host.tick();
      assert.equal(f.calls.at(-1),"restart");
    }
  }finally{dom.window.close();f.cleanup();}
});

test("Backup buttons recovery Try again checks space before capture",async()=>{
  const {recoverBackedUpInstall}=await import("./preupgrade-continuation.mjs");
  const f=fixture();try{
    await f.enable(true);const h=await nativeHostUpdater(f);
    await f.controller.requestUpgrade(h.candidate);
    await assert.rejects(f.create({capture:async()=>{throw Error("failed");}}).resumeOffline());
    writeFileSync(path.join(f.installation,"messages.db"),Buffer.alloc(4096));
    const backup=f.create({freeBytes:async()=>0}),failed=backup.internalStatus();
    const result=await recoverBackedUpInstall({backup,failed,updater:h.updater,proceed:false,cleanup:async()=>{}}).catch(error=>error.message);
    assert.deepEqual([result,f.calls.includes("capture"),h.calls.native],["BACKUP_DISK_FULL",false,0]);
    assert.equal(backup.internalStatus().job.id,failed.job.id);
    assert.equal(backup.internalStatus().phase,"needs-review");
    assert.deepEqual(readdirSync(f.destination),[]);
  }finally{f.cleanup();}
});

for(const type of ["browserView","window"])test("Daily repair typing in "+type+" holds a due restart",async()=>{
  const f=fixture();
  try{
    await f.enable();
    f.setNow(Date.parse("2026-09-13T09:01Z"));
    const app=new EventEmitter(),contents=Object.assign(new EventEmitter(),{getType:()=>type});
    const scope={app,Date:{now:f.host.now},powerMonitor:{getSystemIdleTime:()=>180},
      BrowserWindow:{getAllWindows:()=>[{isVisible:()=>true,isDestroyed:()=>false}]}};
    const hooks=vm.runInNewContext(desktopSection("let lastDesktopInput","function createWindow(")+
      "({"+desktopSection("    hasWindow:()=>BrowserWindow.getAllWindows","    firstNotice:async message=>")+"})",scope);
    app.emit("web-contents-created",{},contents);
    const typeKey=()=>contents.emit("before-input-event",{},{type:"keyDown",key:"a"});
    let during=false;
    const host=f.create({...hooks,prepare:async()=>{if(during)typeKey();return async()=>f.calls.push("release");}});
    typeKey();await host.tick();
    assert.deepEqual(f.calls,[]);
    f.setNow(f.host.now()+120000);during=true;await host.tick();
    assert.deepEqual(f.calls,["release"]);
    f.setNow(f.host.now()+120000);during=false;await host.tick();
    assert.equal(f.calls.at(-1),"backup");
  }finally{f.cleanup();}
});

test("a closed wake leaves a timed-out update backup for the owner's choice",async()=>{
  const {backupStartupDispatch}=await import("./backup-startup.mjs");
  const f=fixture();try{
    await f.enable(true,true);
    await f.controller.requestUpgrade(updateCandidate("1.0.28"));
    await assert.rejects(f.create({capture:async()=>{throw Error("RECOVERY_WORKER_TIMEOUT");}}).resumeOffline());
    const route=()=>backupStartupDispatch({host:f.create(),runningVersion:"1.0.27"}).route;
    assert.equal(route(),"upgrade-failed");
    f.setNow(f.host.now()+3600000);
    await f.create({assertClosedStartup:async()=>{}}).runClosedDue();
    assert.equal(route(),"upgrade-failed");
  }finally{f.cleanup();}
});

test("QUITWHILEBUSY an encrypted backup in flight commits its receipt without reopening",{skip:scheduledAgeSkip},async t=>{
  const {writeEncryptedInstallationBackup}=await import("../server/installation-encrypted-backup.ts");
  const data=backupFixture();data.db.close();
  const f=fixture({installation:()=>data.data});
  try{
    const keys=await scheduledAgeKeys(t,f.root);
    writeFileSync(f.keyFile,keys.identity);
    await f.arm();
    let closing=false;
    const host=f.create({shutdownStarted:()=>closing,capture:async request=>{
      const result=await writeEncryptedInstallationBackup(data.data,request.output,{...keys,identity:await request.readIdentity(),selection:choices.selection,
        onProgress:step=>{if(step==="inventory"){closing=true;host.noteStop({quit:true});}}});
      return {ok:true,operation:"backup-encrypted",...result};
    }});
    await host.resumeOffline().catch(()=>{});
    const state=f.coordinator().status();
    assert.equal(closing,true);
    const archive=readFileSync(path.join(f.destination,state.job.id+".age"));
    assert.deepEqual([state.phase,state.lastVerified?.sha256,f.calls.includes("normal")],["return-pending",digest(archive),false]);
  }finally{f.cleanup();safeWipeSync(data.parent);}
});

test("QUITBOUND Quit can interrupt legacy artifact readback before receipt",async()=>{
  const f=fixture();
  try{
    await f.arm();
    let phase;
    const host=f.create({reportProgress(step){
      if(step==="artifact-readback")setImmediate(()=>{
        phase=f.coordinator().status().phase;
        host.noteStop({quit:true});
      });
    }});
    await host.resumeOffline().catch(()=>{});
    await new Promise(resolve=>setImmediate(resolve));
    const state=f.coordinator().status();
    assert.deepEqual([phase,!!state.lastVerified,f.calls.includes("normal")],["capturing",false,false]);
  }finally{f.cleanup();}
});

test("QUITBOUND desktop upgrade refuses a truncated receipt artifact",async()=>{
  const f=fixture(),candidate=updateCandidate();
  try{
    await f.enable(true);
    await f.controller.requestUpgrade(candidate);
    await f.create().resumeOffline();
    const next=f.create(),file=path.join(f.destination,f.coordinator().status().job.id+".age");
    await next.verifyUpgrade(candidate);
    truncateSync(file);
    await assert.rejects(next.verifyUpgrade(candidate),/BACKUP_RECEIPT_MISMATCH/);
  }finally{f.cleanup();}
});

test("desktop off-site selection checks the binding without reading the whole archive",async()=>{
 const f=fixture(),fs=createRequire(import.meta.url)("node:fs"),open=fs.openSync;
 try{
  await f.arm();const resumed=f.create();await resumed.resumeOffline();resumed.completeReturn();
  const expected=await resumed.latestVerifiedArtifact();
  const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const select=new Function("backupScheduleHost","return ({"+source.slice(source.indexOf("latestVerified:()=>backupScheduleHost"),source.indexOf("latestReceipt:()=>backupScheduleHost"))+"}).latestVerified")(resumed);
  let opens=0;fs.openSync=(file,...args)=>{if(file===expected.archivePath)opens++;return open(file,...args);};syncBuiltinESMExports();
  assert.deepEqual(await select(),expected);
  assert.equal(opens,0);
 }finally{fs.openSync=open;syncBuiltinESMExports();f.cleanup();}
});
