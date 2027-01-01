import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync,realpathSync,readFileSync,readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import vm from "node:vm";
import { updateRecoveryWords } from "./update-recovery-copy.mjs";
import ts from "typescript";
import {safeWipeSync} from "../server/testing/safe-wipe.mjs";
import {remoteWorkDirectory} from "./backup-remote-runtime.mjs";
import {trustedBackupResticExecutable} from "./backup-restic-attestation.mjs";
// Remote backup storage fails closed without a POSIX owner uid (process.getuid is
// unavailable on Windows), so its success paths are POSIX-only; they run on the
// macOS and Ubuntu CI legs, and the refusal cases still run on Windows.
const POSIX_ONLY=process.platform==="win32"&&"remote backup owner and mode checks are POSIX-only";
test("remote work is private, revision-specific and rejects foreign links",{skip:POSIX_ONLY},t=>{
 const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),"murage-remote-runtime-test-")));t.after(()=>safeWipeSync(root));const control=path.join(root,".murage-backup-control","installation");
 const one=remoteWorkDirectory(control,"remote-one",1),two=remoteWorkDirectory(control,"remote-one",2);assert.notEqual(one,two);assert.equal(remoteWorkDirectory(control,"remote-one",1),one);
 assert.throws(()=>remoteWorkDirectory(control,"../escape",1));const outside=path.join(root,"outside");mkdirSync(outside);symlinkSync(outside,path.join(control,"remote","foreign"));assert.throws(()=>remoteWorkDirectory(control,"foreign",1));
});
test("restic lookup requires exact pinned bytes and rejects links",t=>{
 const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),"murage-remote-tool-test-")));t.after(()=>safeWipeSync(root));const file=path.join(root,"restic"),link=path.join(root,"link");writeFileSync(file,"fake tool bytes",{mode:0o700});
 assert.equal(trustedBackupResticExecutable(file),false);symlinkSync(file,link);assert.equal(trustedBackupResticExecutable(link),false);
});
test("remote status reads checking while the host starts, unavailable once it settles without one",()=>{
 const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8"),tree=ts.createSourceFile("main.mjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 const loop=tree.statements.find(node=>ts.isForOfStatement(node)&&node.getText(tree).includes('`backup-remote:${action}`'));assert.ok(loop);
 const handlers=new Map();
 const context={ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},backupRemoteHost:null,backupRemoteInitializing:true,backupRemoteOperations:new Set(),desktopShutdownStarted:false,desktopRecoveryMode:false,backupMode:{isPreparing:()=>false},backupScheduleHost:{isPreparing:()=>false}};
 vm.runInNewContext(loop.getText(tree)+";globalThis.__set=v=>{backupRemoteInitializing=v;}",context);
 const status=()=>JSON.parse(JSON.stringify(handlers.get("backup-remote:status")({})));
 assert.deepEqual(status(),{supported:false,pending:false,configured:false,state:"unavailable",checking:true});
 context.__set(false);
 assert.deepEqual(status(),{supported:false,pending:false,configured:false,state:"unavailable"});
});
test("actual main remote handlers enforce arity and retain operations until settlement",async()=>{
 const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8"),tree=ts.createSourceFile("main.mjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 const loop=tree.statements.find(node=>ts.isForOfStatement(node)&&node.getText(tree).includes('`backup-remote:${action}`'));assert.ok(loop);
 const handlers=new Map(),operations=new Set();let finish;
 const context={ipcMain:{handle:(name,handler)=>handlers.set(name,handler)},backupRemoteHost:{connect:()=>new Promise(resolve=>{finish=resolve;})},backupRemoteInitializing:false,backupRemoteOperations:operations,desktopShutdownStarted:false,desktopRecoveryMode:false,backupMode:{isPreparing:()=>false},backupScheduleHost:{isPreparing:()=>false}};
 vm.runInNewContext(loop.getText(tree),context);assert.equal(handlers.size,18);assert.throws(()=>handlers.get("backup-remote:applyRetention")({},"ref",1,{keepLast:1}),/INPUT_INVALID/);assert.throws(()=>handlers.get("backup-remote:saveMaintenanceCredentials")({},"ref",1),/INPUT_INVALID/);assert.throws(()=>handlers.get("backup-remote:connect")({},"ref"),/INPUT_INVALID/);assert.throws(()=>handlers.get("backup-remote:reconcileLatest")({},"ref",1),/INPUT_INVALID/);assert.throws(()=>handlers.get("backup-remote:downloadBackup")({},"ref",1),/INPUT_INVALID/);assert.throws(()=>handlers.get("backup-remote:setAutomaticUpload")({},"ref",1),/INPUT_INVALID/);assert.equal(handlers.has("backup-remote:runAutomaticUpload"),false);
 const pending=handlers.get("backup-remote:connect")({},"ref",1);assert.equal(operations.size,1);await Promise.resolve();finish({connected:true});await pending;await Promise.resolve();assert.equal(operations.size,0);
 context.desktopShutdownStarted=true;assert.throws(()=>handlers.get("backup-remote:connect")({},"ref",1),/UNAVAILABLE/);
 assert.ok(source.indexOf('Promise.allSettled([...backupRemoteOperations])')<source.indexOf('desktopCleanupStage = "installation lease release"'));
 const preload=readFileSync(new URL("./preload.cjs",import.meta.url),"utf8");for(const action of ["status","save","testConnection","trustServer","remove","createRepositoryPassword","saveRepositoryPasswordCopy","selectRepositoryPassword","connect","uploadLatest","saveMaintenanceCredentials","previewRetention","applyRetention","clearRetentionReview"])assert.ok(preload.includes(`backup-remote:${action}`));
});
test("actual automatic polling owns work, skips busy/recovery/shutdown and stops its single timer",async()=>{
 const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8"),tree=ts.createSourceFile("main.mjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 const names=["pollAutomaticRemoteBackup","startAutomaticRemoteBackups","stopAutomaticRemoteBackups"];
 const functions=tree.statements.filter(node=>ts.isFunctionDeclaration(node)&&names.includes(node.name?.text));assert.equal(functions.length,3);
 let calls=0,finish,busy=false,created=0,cleared=0;
 const operations=new Set(),context={backupRemoteTimer:null,backupRemoteOperations:operations,backupRemoteHost:{isPending:()=>false,runAutomaticUpload:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}},desktopShutdownStarted:false,desktopRecoveryMode:false,backupMode:{isPreparing:()=>busy},backupScheduleHost:{isPreparing:()=>false},setInterval:(_callback,delay)=>{assert.equal(delay,60000);created++;return{unref(){}};},clearInterval:()=>{cleared++;}};
 vm.createContext(context);vm.runInContext(functions.map(node=>node.getText(tree)).join("\n"),context);
 vm.runInContext("startAutomaticRemoteBackups();pollAutomaticRemoteBackup()",context);assert.equal(operations.size,1);await Promise.resolve();assert.equal(calls,1);
 finish();await Promise.allSettled([...operations]);await Promise.resolve();assert.equal(operations.size,0);
 busy=true;vm.runInContext("pollAutomaticRemoteBackup()",context);assert.equal(operations.size,0);busy=false;
 vm.runInContext("pollAutomaticRemoteBackup()",context);context.desktopShutdownStarted=true;await Promise.allSettled([...operations]);await Promise.resolve();assert.equal(calls,1);
 vm.runInContext("stopAutomaticRemoteBackups();startAutomaticRemoteBackups()",context);assert.equal(created,1);assert.equal(cleared,1);
 context.desktopShutdownStarted=false;context.desktopRecoveryMode=true;vm.runInContext("startAutomaticRemoteBackups();pollAutomaticRemoteBackup()",context);assert.equal(created,1);assert.equal(operations.size,0);
 assert.ok(source.indexOf('stopAutomaticRemoteBackups();',source.indexOf('function cleanupDesktopForExit('))<source.indexOf('Promise.allSettled([...backupRemoteOperations])'));
});
test("automatic poll tells the owner once per failed off-site episode",async()=>{
 const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
 const notices=[];
 const context={updateRecoveryWords,app:{getLocale:()=>"en"},backupRemoteHost:{isPending:()=>false,status:async()=>({automaticUpload:{enabled:true}})},desktopShutdownStarted:false,desktopRecoveryMode:false,backupMode:{isPreparing:()=>false},backupScheduleHost:{isPreparing:()=>false},
  Notification:class{static isSupported(){return true;}constructor(value){this.value=value;}show(){notices.push(this.value);}}};
 vm.createContext(context);
 vm.runInContext(source.slice(source.indexOf("const backupRemoteOperations="),source.indexOf("function stopAutomaticRemoteBackups("))+";globalThis.operations=backupRemoteOperations;",context);
 for(const state of ["needs-review","needs-review","verified","error"]){
  context.backupRemoteHost.runAutomaticUpload=async()=>{if(state==="error")throw Error("private detail");return{state};};
  context.pollAutomaticRemoteBackup();await Promise.allSettled([...context.operations]);await new Promise(resolve=>setImmediate(resolve));
 }
 assert.equal(notices.length,2);
 for(const notice of notices){assert.match(notice.title,/off-site/i);assert.match(notice.body,/try again/i);assert.doesNotMatch(JSON.stringify(notice),/private detail/);}
});
test("restart for an update interrupts the off-site transfer before checking backup activity",async()=>{
 const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
 const controller=new AbortController(),operations=new Set();
 const done=new Promise(resolve=>controller.signal.addEventListener("abort",resolve));
 operations.add(done);done.then(()=>operations.delete(done));
 const context={process:{platform:"linux"},AbortController,AbortSignal,remoteBackupAttestation:controller,backupRemoteOperations:operations,awaitOwnedWork:async p=>p,
  backupMode:{isPreparing:()=>false},requireDesktopBackupTool:async()=>{},prepareDesktopBackup:async()=>"ready",
  desktopShutdownStarted:false,speechActive:()=>false,recorderActive:()=>false,serverReady:true,desktopSurfaceSecret:"fixture",credentialWrites:new Set(),companionStarts:new Set(),
  SERVER_PORT:1,fetch:async()=>({ok:true,json:()=>[]})};
 const start=source.indexOf("prepare:async",source.indexOf("coordinator,installation:()=>installation"));
 const prepare=vm.runInNewContext(source.slice(source.indexOf("function checkSkillRecording("),source.indexOf("async function prepareDesktopBackup("))+";({"+source.slice(start,source.indexOf("\n",start))+"}).prepare",context);
 const result=await prepare("manual",{upgrade:true}).catch(error=>error.message);
 assert.deepEqual([controller.signal.aborted,result],[true,"ready"]);
});
test("a new destination revision retires only its earlier transfer scratch",t=>{
 const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),"remote-work-")));t.after(()=>safeWipeSync(root));
 const control=path.join(root,"control","installation");
 const prior=remoteWorkDirectory(control,"storage",1),other=remoteWorkDirectory(control,"other",1);
 for(const dir of [prior,other]){
  mkdirSync(path.join(dir,"capture-Abc123"));mkdirSync(path.join(dir,"restore-Abc123"));
  writeFileSync(path.join(dir,"record.json"),"{}");
 }
 remoteWorkDirectory(control,"storage",2);
 assert.deepEqual(readdirSync(prior),["record.json"]);
 assert.deepEqual(readdirSync(other).sort(),["capture-Abc123","record.json","restore-Abc123"]);
});
