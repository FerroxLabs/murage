// H10-3 (1.0.26): every scheduled-backup failure outcome the health status
// names (capture-failed, deadline-passed, destination-unavailable) reaches the
// existing notice: one Inbox row and one notification, and the same failure
// told again adds no second notification. Each row is driven through the
// schedule host and coordinator, announced by electron/main.mjs's OWN code,
// lifted out of main.mjs as written. Announcements reach the real backup
// failure route and Inbox on an isolated server; only the OS notice is recorded.
// MAIN-RULING :20079: a live wait is not told when it starts; a backup folder
// away for days is told once its daily job is replaced by the next day's.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { BackupCoordinator } from "../server/backup-coordinator.ts";
import { backupOutcome } from "../server/health/backup-status.ts";
import { createBackupScheduleHost } from "./backup-schedule-host.mjs";
import { announceBackupFailure, backupStopCommitted, serialAnnouncer } from "./backup-failure-notice.mjs";
import { backupSentenceWords } from "./update-recovery-copy.mjs";
import { reviewCaptureFailure } from "../shared/backup-capture-failure.mjs";

import { launchVerificationServer } from "../scripts/control-murage.ts";

let server, desktopHeaders;
before(async()=>{
  server=await launchVerificationServer(process.env);
  const proof=await fetch(server.info.url+"/api/desktop-secret");
  assert.equal(proof.status,200);
  desktopHeaders={"x-murage-surface":"desktop","x-murage-surface-secret":(await proof.json()).secret};
});
after(async()=>{await server?.close();});

async function request(route,body){
  const response=await fetch(server.info.url+route,{
    headers:{...desktopHeaders,"content-type":"application/json"},
    ...(body?{method:"POST",body:JSON.stringify(body)}:{}),
  });
  assert.equal(response.status,200,route);
  return response.json();
}

const digest=value=>createHash("sha256").update(value).digest("hex");
const fakeKey="# public key: age1"+"q".repeat(58)+"\nAGE-SECRET-KEY-1"+"A".repeat(60)+"\n";
// The catch-up window Settings sets on first setup (2 hours).
const choices={enabled:true,timezone:"UTC",time:"09:00",catchupMs:7200000,maxBytes:100000000,maxDurationMs:60000,selection:{scope:"application-data",credentialPolicy:"preserve-in-encrypted-fidelity"},preUpgrade:false};

// electron/main.mjs's backup failure announcement, as written there. A piece
// that is gone from main.mjs is simply absent here, so the rows go RED on
// what is (not) told, never on setup.
const MAIN=(()=>{
  const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const tree=ts.createSourceFile("main.mjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
  const top=[],found={};
  for(const node of tree.statements){
    if(ts.isFunctionDeclaration(node)&&node.name?.text==="announceLastBackupFailureNow")top.push(node.getText(tree));
    if(ts.isVariableStatement(node)&&node.declarationList.declarations.some(d=>d.name.getText(tree)==="announceLastBackupFailure"))top.push(node.getText(tree));
  }
  const visit=node=>{
    if(ts.isPropertyAssignment(node)){
      const call=node.parent.parent,name=node.name.getText(tree);
      // main.mjs:5641 and :5730
      if(ts.isNewExpression(call)&&call.expression.getText(tree)==="BackupCoordinator"&&name==="onCommitted")found.onCommitted=node.initializer.getText(tree);
      if(ts.isCallExpression(call)&&call.expression.getText(tree)==="createBackupScheduleHost"&&name==="announceFailure")found.announceFailure=node.initializer.getText(tree);
    }
    // main.mjs:5889, once the workspace is up
    if(ts.isIfStatement(node)&&/^if\(backupScheduleHost\)void desktopStartup\.then\(announceLastBackupFailure\)/.test(node.getText(tree)))found.startup=node.getText(tree);
    ts.forEachChild(node,visit);
  };
  visit(tree);
  return `${top.join("\n")}\n({onCommitted:${found.onCommitted??"undefined"},announceFailure:${found.announceFailure??"undefined"},startup:()=>{${found.startup??""}}})`;
})();

function desktop(overrides={}){
  const root=mkdtempSync(path.join(tmpdir(),"murage-failure-outcome-")),installation=path.join(root,"installation"),destination=path.join(root,"archives"),keyFile=path.join(root,"independent-key.txt"),userData=path.join(root,"user-data");
  for(const dir of [installation,destination,userData])mkdirSync(dir);writeFileSync(keyFile,fakeKey,{mode:0o600});
  // A workspace with a size, so free space can run short; `space.free` is what the host reads (host.freeBytes).
  writeFileSync(path.join(installation,"messages.db"),Buffer.alloc(4096));const space={free:undefined};
  writeFileSync(path.join(installation,"setup-backup.json"),JSON.stringify({version:2,owed:true,ending:null,at:0}),{mode:0o600});
  let now=Date.parse("2026-09-13T08:00:00Z"),binding,current;
  const inbox={row:null,posts:[],rows:0},shown=[];
  const post=async body=>{
    inbox.posts.push(body);
    const result=await request("/api/backup-failure-notice",body);
    inbox.row=(await request("/api/inbox?view=decisions")).backupFailed??null;
    if(inbox.row)inbox.rows++;
    return result;
  };
  // Only the edges of the Electron process are stand-ins: the harness call, the
  // notification and the window. `last`: the newest announcement main asked
  // for, so the test can wait for it without asking for one itself.
  let last=Promise.resolve(), postError;
  class Notification{static isSupported(){return true;}constructor(options){this.options=options;}on(){}show(){shown.push(this.options.body);}}
  const context={serverReady:true,desktopSurfaceSecret:"surface",desktopShutdownStarted:false,desktopRecoveryMode:false,backupScheduleHost:null,sentinelHost:null,mainWindow:null,desktopStartup:Promise.resolve(),
    app:{getPath:()=>userData,getLocale:()=>"en-US"},harnessJson:async(route,body)=>{assert.equal(route,"/api/backup-failure-notice");return post(body);},
    Notification,sendWhenLoaded:()=>{},backupSentenceWords,announceBackupFailure,backupStopCommitted,setImmediate,setTimeout,
    serialAnnouncer:announce=>{const serial=serialAnnouncer(announce);return()=>last=serial().catch(error=>{postError??=error;});}};
  const wiring=vm.runInNewContext(MAIN,context);
  const coordinator=()=>new BackupCoordinator({stateDirectory:path.join(root,"control"),now:()=>now,...(wiring.onCommitted?{onCommitted:wiring.onCommitted}:{})});
  const base={installation:()=>installation,now:()=>now,supported:()=>true,readProtected:async()=>binding,writeProtected:async(_key,value)=>{binding=value;},chooseDestination:async()=>destination,chooseKey:async()=>keyFile,confirmReferences:async()=>true,
    assertUpgradeAllowed:async()=>{},assertClosedAllowed:async()=>{},prepare:async()=>async()=>{},freeBytes:async()=>space.free??1e12,cleanupIdle:async()=>{},relaunch:async()=>{},...(wiring.announceFailure?{announceFailure:wiring.announceFailure}:{}),
    capture:async request=>{const bytes=Buffer.from("fictional immutable encrypted artifact");writeFileSync(request.output,bytes,{flag:"wx",mode:0o600});return{ok:true,operation:"backup-encrypted",path:request.output,sha256:digest(bytes),snapshotId:randomUUID(),coverage:{scope:"application-data",fullInstallation:false,credentialPolicy:"preserve-in-encrypted-fidelity"}};},...overrides};
  // A new host is a new Murage process (the restart into Backup mode, or the next start).
  const start=(extra={})=>{current?.stopPolling();current=createBackupScheduleHost({...base,coordinator:coordinator(),...extra});context.backupScheduleHost=current;return current;};
  // The next start of the workspace: main.mjs's start-up announcement.
  const boot=()=>{context.desktopRecoveryMode=false;const host=start();wiring.startup();return host;};
  start();
  const settle=async()=>{for(let round=0;round<5;round++){for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));await last;}if(postError)throw postError;};
  return{root,keyFile,destination,space,inbox,shown,start,boot,settle,coordinator,host:()=>current,setNow:value=>{now=value;},recovery:value=>{context.desktopRecoveryMode=value;},
    async enable(){await request("/api/backup-failure-notice",{action:"clear"});const status=await current.selectReferences();await current.configure(0,{...choices,...Object.fromEntries(["installationRef","destinationRef","recoveryRef"].map(key=>[key,status.refs[key]])),allowIdleRestart:true,allowClosedApp:false});current.stopPolling();for(let i=0;i<100&&current.isPreparing();i++)await new Promise(resolve=>setImmediate(resolve));await settle();},
    cleanup(){current?.stopPolling();safeWipeSync(root);}};
}

// One row per committed outcome the health status maps to the three codes
// (server/health/backup-status.ts:38-57) that a scheduled backup on the
// desktop can reach; SITES.md lists every site and why the others are not.
// The route's words for each are server/backup-failure-notice-api.test.ts.
// `body`: what the desktop posts first (server/backup-failure-notice-api.test.ts drives the route with the missed one).
const MISSED={action:"report",stage:"precondition",code:"UNKNOWN_CAPTURE_FAILURE",notify:true,next:"retry"};
const OUTCOMES=[
  {name:"capture-failed: the capture after the restart into Backup mode fails (capture-unconfirmed), told at the next start",code:"capture-failed",async drive(d){
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();
    // Backup mode is main.mjs's recovery mode: it tells nothing itself (main.mjs:5641 and :5461).
    d.recovery(true);
    const restarted=d.start({capture:async()=>{throw Object.assign(new Error("ENCRYPTED_BACKUP_FAILED"),{code:"ENCRYPTED_BACKUP_FAILED"});}});
    await assert.rejects(restarted.resumeOffline(),/REVIEW_REQUIRED/);await d.settle();
    assert.equal(d.inbox.posts.length,0,"Backup mode posted");
    // The workspace reopens (main.mjs:5889).
    d.boot();
  }},
  {name:"deadline-passed: a due daily backup that could not start before its catch-up window ended (catchup-expired)",code:"deadline-passed",async drive(d){
    // The daily backup is due but cannot start (the workspace is not ready to close), so it stays due.
    d.start({prepare:async()=>{throw Error("BACKUP_HANDOFF_DEFERRED");}});
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();
    assert.equal(d.host().internalStatus().phase,"waiting-backup-mode");
    d.setNow(Date.parse("2026-09-13T11:02:00Z"));await d.host().tick();
  },body:MISSED},
  {name:"deadline-passed: the backup folder's drive stays away, and the waiting daily backup is replaced by the next day's",code:"deadline-passed",async drive(d){
    renameSync(d.destination,d.destination+"-away");
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();await d.settle();
    assert.equal(d.host().internalStatus().waiting?.code,"BACKUP_FOLDER_MISSING");
    d.setNow(Date.parse("2026-09-14T09:01:00Z"));await d.host().tick();
  },body:MISSED},
  {name:"destination-unavailable: the recovery key is gone when the daily backup is due (references-unavailable)",code:"destination-unavailable",async drive(d){
    rmSync(d.keyFile);
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();
  }},
];

for(const row of OUTCOMES)test(`H10-3 ${row.name} reaches the notice once`,async()=>{
  const d=desktop();try{
    await d.enable();
    assert.equal(d.inbox.row,null);assert.equal(d.shown.length,0);
    await row.drive(d);await d.settle();
    // Setup reached the outcome under test.
    assert.deepEqual(backupOutcome(d.coordinator().committedState()),{result:"failed",code:row.code});
    // Told: one Inbox row, one notification with the row's words.
    assert.notEqual(d.inbox.row,null,`${row.code} leaves no Inbox row`);
    assert.deepEqual(d.shown,[d.inbox.row.sentence],`${row.code} shows one notification`);
    if(row.body)assert.deepEqual(d.inbox.posts.find(body=>body.action==="report"),row.body);
    // The same failure told again (the next start, main.mjs:5889) keeps the row, adds no notification.
    d.boot();await d.settle();
    assert.notEqual(d.inbox.row,null);
    assert.equal(d.shown.length,1,`${row.code} notified twice`);
  }finally{d.cleanup();}
});

// MAIN-RULING :20079 (1): a backup that is still waiting, which Murage retries
// by itself, is not told when the wait starts (nor at the next start), and
// never with "back on ... choose Back up now" words.
for(const wait of [
  {name:"its backup folder's drive",code:"BACKUP_FOLDER_MISSING",away(d){renameSync(d.destination,d.destination+"-away");}},
  {name:"space on the backup folder",code:"BACKUP_DISK_FULL",away(d){d.space.free=0;}},
])test(`H10-3 a daily backup waiting for ${wait.name} is not told while it waits`,async()=>{
  const d=desktop();try{
    await d.enable();
    wait.away(d);
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();await d.settle();
    // Setup reached a live wait, inside and past its catch-up window.
    assert.equal(d.host().internalStatus().waiting?.code,wait.code);
    d.setNow(Date.parse("2026-09-13T11:30:00Z"));await d.host().tick();await d.settle();
    d.boot();await d.settle();
    assert.equal(d.host().internalStatus().waiting?.code,wait.code);
    assert.deepEqual(d.inbox.posts.filter(body=>body.action==="report"),[],`a live wait for ${wait.code} was reported`);
    assert.deepEqual(d.shown,[],`a live wait for ${wait.code} was notified`);
  }finally{d.cleanup();}
});

// MAIN-RULING :20079 (2), Sean's 12-02 bar: a backup folder that stays away for
// days is told. Away for 3 daily occurrences, the host ticking as it does
// (every minute; here a few times a day): at least one Inbox row and one notification.
test("H10-3 a backup folder away for 3 daily occurrences is told: an Inbox row and a notification",async()=>{
  const d=desktop();try{
    await d.enable();
    renameSync(d.destination,d.destination+"-away");
    for(const day of ["13","14","15"])for(const at of ["09:01","09:02","13:00","21:00"]){
      d.setNow(Date.parse(`2026-09-${day}T${at}:00Z`));await d.host().tick();await d.settle();
      // Setup: the drive is still away, so no backup ever ran.
      assert.equal(d.coordinator().committedState().lastVerified,undefined);
    }
    assert.ok(d.inbox.rows>=1,"3 days without the backup folder left no Inbox row");
    assert.ok(d.shown.length>=1,"3 days without the backup folder showed no notification");
    // Told with a missed backup's existing words; the row stays while the folder is away.
    assert.deepEqual(d.inbox.posts.find(body=>body.action==="report"),MISSED);
    assert.notEqual(d.inbox.row,null,"the Inbox row went away while the backup folder is still away");
    // One notification per daily backup replaced unrun (the 13th's and the 14th's).
    assert.equal(d.shown.length,2,`notified ${d.shown.length} times for 2 replaced daily backups`);
  }finally{d.cleanup();}
});

// GUARD: when the next day's backup then stops for its own reason (here the
// recovery key is gone), its own note replaces the missed day's, so the Inbox
// and a new notification say that reason, not the missed one.
test("H10-3 after a replaced day, the next day's own stop is told by its own reason",async(t)=>{
  const d=desktop();try{
    await d.enable();
    renameSync(d.destination,d.destination+"-away");
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();await d.settle();
    d.setNow(Date.parse("2026-09-14T09:01:00Z"));await d.host().tick();await d.settle();
    const shownBefore=d.shown.length;
    await t.test("the replaced backup shows one notification",()=>assert.equal(shownBefore,1));
    assert.equal(d.host().internalStatus().waiting?.code,"BACKUP_FOLDER_MISSING");
    const from=d.inbox.posts.length;
    renameSync(d.destination+"-away",d.destination);rmSync(d.keyFile);
    d.setNow(Date.parse("2026-09-14T09:05:00Z"));await d.host().tick();await d.settle();
    assert.deepEqual(backupOutcome(d.coordinator().committedState()),{result:"failed",code:"destination-unavailable"});
    const told=d.inbox.posts.slice(from).find(body=>body.action==="report");
    await t.test("the later backup announces its own reason",()=>{
      assert.deepEqual({stage:told?.stage,code:told?.code,notify:told?.notify},{stage:"references",code:"BACKUP_RECOVERY_KEY_MISSING",notify:true},"the 14th's stop was told with the wrong reason");
      assert.deepEqual(d.shown.slice(shownBefore),[d.inbox.row?.sentence]);
    });
  }finally{d.cleanup();}
});

// The next day's interrupted capture has no note of its own (main.mjs:5891).
test("H10-3 after a replaced day, the next day's interrupted backup is told as interrupted",async()=>{
  const d=desktop();try{
    await d.enable();
    renameSync(d.destination,d.destination+"-away");
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();await d.settle();
    renameSync(d.destination+"-away",d.destination);
    d.setNow(Date.parse("2026-09-14T09:01:00Z"));await d.host().tick();await d.settle();
    // Setup: the 14th's backup is handed to Backup mode (the 13th's is on record as missed).
    assert.equal(d.host().internalStatus().phase,"handoff-armed");
    d.recovery(true);
    const backupMode=d.start({capture:()=>new Promise(()=>{})});
    void backupMode.resumeOffline().catch(()=>{});
    for(let i=0;i<200&&d.coordinator().status().phase!=="capturing";i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(d.coordinator().status().phase,"capturing");
    const from=d.inbox.posts.length;
    const host=d.boot();host.interruptIncomplete();await d.settle();
    assert.deepEqual(backupOutcome(d.coordinator().committedState()),{result:"failed",code:"capture-failed"});
    const told=d.inbox.posts.slice(from).find(body=>body.action==="report");
    assert.deepEqual({stage:told?.stage,code:told?.code},reviewCaptureFailure("interrupted"),"the 14th's interrupted backup was told as the missed day");
  }finally{d.cleanup();}
});

// ASTRA precheck: the missed day's note never blocks a backup. When it cannot
// be written (here something else holds its path), the next day's backup is
// still created and runs once the folder is back.
test("H10-3 a missed day's note that cannot be written never stops the next day's backup",async()=>{
  const d=desktop();try{
    await d.enable();
    renameSync(d.destination,d.destination+"-away");
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();await d.settle();
    const missed=d.host().internalStatus().job?.id;
    // Setup: the 13th's backup waits for its drive, and its note cannot be written.
    assert.equal(d.host().internalStatus().waiting?.code,"BACKUP_FOLDER_MISSING");
    mkdirSync(path.join(d.root,"control","backup-capture-failure.json"));
    renameSync(d.destination+"-away",d.destination);
    d.setNow(Date.parse("2026-09-14T09:01:00Z"));await d.host().tick().catch(()=>{});await d.settle();
    assert.notEqual(d.host().internalStatus().job?.id,missed,"the 14th's backup was never created");
  }finally{d.cleanup();}
});

// ASTRA :20058: the capture-time wait (electron/backup-schedule-host.mjs:515,
// coordinator.waitHandoff). The backup folder goes away during the capture in
// Backup mode: a live wait, not told when it starts nor at the next start;
// told as a missed backup once the next day's replaces it.
test("H10-3 a wait that starts during the capture (waitHandoff) is not told, and is told once the next day's backup replaces it",async()=>{
  const d=desktop();try{
    await d.enable();
    d.setNow(Date.parse("2026-09-13T09:01:00Z"));await d.host().tick();await d.settle();
    d.recovery(true);
    const backupMode=d.start({capture:async()=>{renameSync(d.destination,d.destination+"-away");throw Object.assign(new Error("BACKUP_FOLDER_MISSING"),{code:"BACKUP_FOLDER_MISSING"});}});
    await assert.rejects(backupMode.resumeOffline(),/BACKUP_WAITING/);await d.settle();
    d.boot();await d.settle();
    // Setup: the capture's wait is committed and live.
    assert.equal(d.host().internalStatus().waiting?.code,"BACKUP_FOLDER_MISSING");
    assert.deepEqual(d.inbox.posts.filter(body=>body.action==="report"),[],"a capture-time wait was reported when it started");
    assert.deepEqual(d.shown,[],"a capture-time wait was notified when it started");
    d.setNow(Date.parse("2026-09-14T09:01:00Z"));await d.host().tick();await d.settle();
    assert.deepEqual(d.inbox.posts.find(body=>body.action==="report"),MISSED,"the replaced capture-time wait was not told");
    assert.equal(d.shown.length,1);
  }finally{d.cleanup();}
});
