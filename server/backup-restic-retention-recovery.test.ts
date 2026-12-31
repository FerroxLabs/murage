import { lstatSync,statfsSync,openSync,mkdirSync,copyFileSync,cpSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash,randomUUID } from "node:crypto";
import { afterEach,expect,it,vi } from "vitest";
import { createBackupRemoteHost } from "./backup-remote-host.ts";
import { BackupRestic,type BackupResticOptions,type ResticRun,type ResticRunner,type ResticS3Credentials,type ResticS3Target } from "./backup-restic.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import vm from "node:vm";
vi.mock("node:fs",async original=>{
 const fs=await original<typeof import("node:fs")>();
 return {...fs,openSync:vi.fn(fs.openSync),lstatSync:vi.fn(fs.lstatSync),statfsSync:vi.fn(fs.statfsSync)};
});
const roots:string[]=[];afterEach(()=>{for(const root of roots.splice(0))removeTempDirSync(root);});
const target:ResticS3Target={kind:"s3",remoteRef:"remote-one",revision:1,credentialRef:"credential-one",endpoint:"https://s3.example.invalid",bucket:"fixture-bucket",prefix:"murage/installation-one",region:"us-east-1",bucketLookup:"path"};
const credentials:ResticS3Credentials={accessKeyId:"FAKE-ACCESS-CANARY",secretAccessKey:"FAKE-SECRET-CANARY",sessionToken:"FAKE-SESSION-CANARY"};
const repositoryId="a".repeat(64),id="d".repeat(64);
const operation=(args:string[])=>args.includes("cat")?"cat":args.includes("init")?"init":args.includes("backup")?"backup":args.includes("snapshots")?"snapshots":args.includes("restore")?"restore":"unknown";
function fixture(extra:Partial<BackupResticOptions>={}){
 const root=realpathSync.native(mkdtempSync(join(tmpdir(),"murage-restic-s3-fake-")));roots.push(root);const input=join(root,"input.age"),bytes=Buffer.from("synthetic opaque ciphertext");writeFileSync(input,bytes);
 const receipt={jobId:"b".repeat(64),installationRef:"installation",destinationRef:"local-destination",selectionHash:"c".repeat(64),snapshotId:randomUUID(),artifactRef:"artifact",sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length,verifiedAt:1};
 const config={exists:true,id:repositoryId,uploadCode:0 as number|null,uncertain:false,tamper:false};const calls:ResticRun[]=[];
 const run=vi.fn<ResticRunner>(async request=>{calls.push(request);switch(operation(request.args)){
  case "cat":return{code:config.exists?0:10,stdout:config.exists?JSON.stringify({version:2,id:config.id,chunker_polynomial:"private-config-not-exported"}):"private-missing-detail"};
  case "init":config.exists=true;return{code:0,stdout:"private-init-detail"};
  case "backup":return{code:config.uploadCode,uncertain:config.uncertain,stdout:JSON.stringify({message_type:"summary",snapshot_id:id,private:"private-provider-detail"})};
  case "snapshots":return{code:0,stdout:JSON.stringify([{id,tags:[`murage-job:${receipt.jobId}`],paths:[join(request.cwd,"backup.age"),join(request.cwd,"receipt.json")]}])};
  case "restore":{const destination=request.args[request.args.indexOf("--target")+1];copyFileSync(join(request.cwd,"backup.age"),join(destination,"backup.age"));copyFileSync(join(request.cwd,"receipt.json"),join(destination,"receipt.json"));if(config.tamper)writeFileSync(join(destination,"backup.age"),Buffer.alloc(bytes.length,1));return{code:0,stdout:""};}
  default:throw Error("Unexpected fake operation");
 }});
 const options:BackupResticOptions={executable:"/private/tmp/murage-restic-tool-evidence-4zOHAV/restic",repository:target,workDirectory:join(root,"work"),password:async()=>Buffer.from("FAKE-REPOSITORY-PASSWORD"),credentials:async()=>credentials,runner:run,...extra};return{root,input,bytes,receipt,config,calls,run,options,adapter:new BackupRestic(options)};
}

// Protocol: fake runner handles connect/store/restore and dry-run only. Persist valid
// interrupted journal as a crashed process would; reconstruct adapter over same disk.
it.each(["forgetting","pruning"] as const)("persisted %s requires exact idle acknowledgement and fresh removal preview",async state=>{
 const f=fixture({maintenanceCredentials:async()=>({accessKeyId:"FAKE-MAINTENANCE",secretAccessKey:"FAKE-SECRET"})});
 await f.adapter.connect();expect((await f.adapter.store(f.input,f.receipt)).state).toBe("verified");
 const originalRun=f.run.getMockImplementation()!;
 f.run.mockImplementation(async request=>request.args.includes("forget")?{code:0,stdout:JSON.stringify([{keep:[{id,tags:[request.args[request.args.indexOf("--tag")+1],`murage-job:${f.receipt.jobId}`]}],remove:[]}])}:originalRun(request));
 const policy={keepLast:1},input={installationRef:"installation",protectedJobId:f.receipt.jobId};
 const journal=join(f.options.workDirectory,"restic-retention.json"),previewId="f".repeat(64);
 const bytes=Buffer.from(JSON.stringify({version:1,previewId,repositoryId,installationRef:"installation",remove:["e".repeat(64)],state},null,2)+"\n");writeFileSync(journal,bytes);
 const resumed=new BackupRestic(f.options),calls=f.run.mock.calls.length;
 expect(resumed.retentionStatus()).toMatchObject({state,previewId,removed:1});
 await expect(resumed.previewRetention(policy,input)).rejects.toThrow("RETENTION_REVIEW_REQUIRED");
 expect(()=>resumed.clearRetentionReview("0".repeat(64))).toThrow("RETENTION_REVIEW_REQUIRED");
 expect(readFileSync(journal)).toEqual(bytes);expect(f.run.mock.calls).toHaveLength(calls);
 // Hold a real adapter operation lease while its fake runner awaits release.
 let release!:()=>void;let entered!:()=>void;const ready=new Promise<void>(resolve=>{entered=resolve;});
 f.run.mockImplementationOnce(async request=>{entered();await new Promise<void>(resolve=>{release=resolve;});return originalRun(request);});
 const live=new BackupRestic(f.options).connect();await ready;
 try{expect(()=>resumed.clearRetentionReview(previewId)).toThrow();expect(readFileSync(journal)).toEqual(bytes);}finally{release();await live;}
 expect(resumed.clearRetentionReview(previewId)).toEqual({state:"none"});
 const archives=readdirSync(f.options.workDirectory).filter(name=>name.startsWith("restic-retention-reviewed-"));expect(archives).toHaveLength(1);expect(readFileSync(join(f.options.workDirectory,archives[0]))).toEqual(bytes);
 expect(new BackupRestic(f.options).retentionStatus()).toEqual({state:"none"});
 await expect(resumed.applyRetention(policy,input,previewId)).rejects.toThrow("RETENTION_PREVIEW_CHANGED");
 const preview=await resumed.previewRetention(policy,input);expect(preview.remove).toEqual([]);expect(preview.previewId).not.toBe(previewId);
 expect(await resumed.applyRetention(policy,input,preview.previewId)).toMatchObject({state:"nothing-to-remove"});
 expect(f.run.mock.calls.filter(([request])=>request.args.includes("prune")||request.args.includes("forget")&&!request.args.includes("--dry-run"))).toHaveLength(0);
});

function sharedStorage(){
 const f=fixture({maintenanceCredentials:async()=>({...credentials,accessKeyId:"maintenance"})});
 const rows:{id:string;tags:string[];paths:string[]}[]=[];
 let writes=0,fail="",uncertainList=false;const operations:string[]=[];
 const runner:ResticRunner=async request=>{
  const {args,cwd}=request,tag=args[args.indexOf("--tag")+1];
  operations.push(operation(args));
  if(args.includes("backup")){
   writes++;
   const tags=args.flatMap((arg,i)=>arg==="--tag"?[args[i+1]]:[]);
   const row={id:createHash("sha256").update(String(writes)).digest("hex"),tags,paths:["backup.age","receipt.json"].map(name=>join(cwd,name))};
   if(fail!=="before")rows.push(row);
   return fail?{code:null,stdout:"",uncertain:true}:{code:0,stdout:JSON.stringify({message_type:"summary",snapshot_id:row.id})};
  }
  if(args.includes("snapshots")){
   const matches=rows.filter(row=>args.includes("--tag")?row.tags.includes(tag):args.includes("--host")||args.includes(row.id));
   return{code:0,uncertain:uncertainList,stdout:JSON.stringify(matches.map((row,i)=>({...row,hostname:"murage",time:new Date(i+1).toISOString()})))};
  }
  if(args.includes("forget")){
   if(args.includes("--dry-run")){
    const filters=args.flatMap((arg,i)=>arg==="--tag"?[args[i+1].split(",")]:[]);
    const matches=rows.filter(row=>filters.some(tags=>tags.every(value=>row.tags.includes(value))));
    if(!matches.length)return{code:0,stdout:""};
    const count=Number(args[args.indexOf("--keep-last")+1]),protectedTag=args[args.indexOf("--keep-tag")+1];
    const keep=matches.filter((row,i)=>i>=matches.length-count||row.tags.includes(protectedTag));
    return{code:0,stdout:JSON.stringify([{keep,remove:matches.filter(row=>!keep.includes(row))}])};
   }
   for(const row of [...rows])if(args.includes(row.id))rows.splice(rows.indexOf(row),1);
   return{code:0,stdout:""};
  }
  if(args.includes("prune"))return{code:0,stdout:""};
  return f.run(request);
 };
 const open=(directory:string)=>new BackupRestic({...f.options,runner,workDirectory:join(f.root,directory)});
 const receipt=(n:number)=>({...f.receipt,jobId:n.toString(16).repeat(64),verifiedAt:n});
 return{...f,rows,open,operations,job:receipt,writes:()=>writes,fault:(value:string,uncertain=false)=>{fail=value;uncertainList=uncertain;}};
}

it.each(["before","after","later"])("automatic recovery %s a lost upload result survives restart without blind replay",async mode=>{
 let clock=1;const f=sharedStorage();let document:Record<string,unknown>={},current=f.job(1);
 const rebuild=()=>createBackupRemoteHost({supported:()=>true,now:()=>clock,readProtected:async()=>document,updateProtected:async derive=>{document=derive(document);},
  selectPassword:async()=>({passwordRef:"selected"}),latestReceipt:()=>current,latestVerified:async()=>({receipt:current,archivePath:f.input}),createAdapter:()=>f.open("first")});
 const host=rebuild();
 const {kind,remoteRef,revision,credentialRef,...fields}=target;
 await host.save(0,{...fields,label:"Storage",credentials});const ref=(await host.status()).remoteRef;
 await host.selectRepositoryPassword(ref,1);
 await f.open("first").connect();
 await host.setAutomaticUpload(ref,2,true);
 current=f.job(2);f.fault(mode==="later"?"before":mode);
 expect((await host.runAutomaticUpload()).state).toBe("needs-review");
 clock+=86400000;f.fault("",true);expect((await rebuild().runAutomaticUpload()).state).toBe("needs-review");expect(f.writes()).toBe(1);
 clock+=86400000;if(mode==="later")current=f.job(3);
 f.fault("");
 expect(await rebuild().runAutomaticUpload()).toMatchObject({state:"verified",jobId:current.jobId});
 expect(f.writes()).toBe(mode==="after"?1:2);
 expect((await rebuild().runAutomaticUpload()).state).toBe("not-due");
 expect((await rebuild().status()).lastUpload?.state).toBe("verified");
 if(mode==="later")expect((await f.open("first").previewRetention({keepLast:1},{installationRef:current.installationRef,protectedJobId:current.jobId})).remove).toEqual([]);
});

it.each(["fresh","restored"])("%s installation with the same home keeps its own latest and never removes the other computer's copy",async mode=>{
 const f=sharedStorage(),first=f.open("first");await first.connect();
 const only=await first.store(f.input,f.job(1));expect(only.state).toBe("verified");
 if(mode==="restored")cpSync(join(f.root,"first"),join(f.root,"second"),{recursive:true});
 const second=f.open("second");await second.connect();
 const legacy={id:"e".repeat(64),tags:["murage-installation:"+f.receipt.installationRef,"murage-job:"+f.job(4).jobId],paths:[]};
 f.rows.push(legacy);
 const old=await second.store(f.input,f.job(2)),latest=await f.open("second").store(f.input,f.job(3));
 const policy={keepLast:1},input={installationRef:f.receipt.installationRef,protectedJobId:f.job(3).jobId};
 const preview=await second.previewRetention(policy,input);
 const result=await f.open("second").applyRetention(policy,input,preview.previewId);
 expect({remove:preview.remove,removed:result.removed,left:f.rows.map(row=>row.id)}).toEqual({remove:[old.snapshotId],removed:1,left:[only.snapshotId,legacy.id,latest.snapshotId]});
 expect(f.rows[0].tags[1]).not.toBe(f.rows[2].tags[1]);
});
it("a second installation tag invalidates an approved removal",async()=>{
 const f=sharedStorage(),storage=f.open("first");await storage.connect();
 await storage.store(f.input,f.job(1));await storage.store(f.input,f.job(2));
 const policy={keepLast:1},input={installationRef:f.receipt.installationRef,protectedJobId:f.job(2).jobId};
 const preview=await storage.previewRetention(policy,input);expect(preview.remove).toEqual([f.rows[0].id]);
 f.rows[0].tags.push("murage-installation:other");
 await storage.applyRetention(policy,input,preview.previewId).catch(()=>{});
 expect(f.rows).toHaveLength(2);
});
it("a failed readback retries verification and never resends a known snapshot",async()=>{
 const f=sharedStorage(),storage=f.open("first"),receipt=f.job(1);
 await storage.connect();f.config.tamper=true;
 expect(await storage.store(f.input,receipt)).toMatchObject({state:"needs-review",error:"restore-mismatch"});
 const saved=f.rows.pop()!;
 expect((await storage.reconcile(receipt,true)).state).toBe("needs-review");
 f.rows.push(saved);f.config.tamper=false;
 expect((await f.open("first").reconcile(receipt,true)).state).toBe("verified");
 expect(f.writes()).toBe(1);
});
it("automatic retry will not upload changed staging bytes",async()=>{
 const f=sharedStorage(),storage=f.open("first"),receipt=f.job(1);
 await storage.connect();f.fault("before");
 expect((await storage.store(f.input,receipt)).state).toBe("needs-review");
 const stage=readdirSync(join(f.root,"first")).find(name=>name.startsWith("capture-"))!;
 writeFileSync(join(f.root,"first",stage,"backup.age"),Buffer.alloc(f.bytes.length));
 f.fault("");
 expect((await storage.reconcile(receipt,true)).state).toBe("needs-review");
 expect(f.writes()).toBe(1);
});

it.each(["unread","unrecorded"])("A good B %s C good cannot displace A from the newest two",async mode=>{
 const f=sharedStorage(),storage=f.open("first");await storage.connect();
 await storage.store(f.input,f.job(1));
 if(mode==="unread"){
  f.config.tamper=true;await storage.store(f.input,f.job(2));f.config.tamper=false;
 }else f.rows.push({...f.rows[0],id:"f".repeat(64),tags:["murage-job:"+f.job(2).jobId,f.rows[0].tags[1]]});
 await storage.store(f.input,f.job(3));
 const policy={keepLast:2},input={installationRef:f.receipt.installationRef,protectedJobId:f.job(3).jobId};
 const preview=await storage.previewRetention(policy,input).catch(error=>error.message);
 expect(preview).toBe("RESTIC_RETENTION_REVIEW_REQUIRED");
 expect(f.rows).toHaveLength(3);
});

it.each(["legacy only","mixed"])("owner preview and approval leave 1.0.27 copies alone (%s)",async mode=>{
 const f=sharedStorage(),storage=f.open("first");await storage.connect();
 const old=await storage.store(f.input,f.job(1)),latest=await storage.store(f.input,f.job(2));
 const legacy="murage-installation:"+f.receipt.installationRef;
 f.rows[0].tags[1]=legacy;if(mode==="legacy only")f.rows[1].tags[1]=legacy;
 f.rows.unshift({...f.rows[0],id:"e".repeat(64),tags:["murage-job:"+f.job(7).jobId,legacy]});
 const policy={keepLast:1},input={installationRef:f.receipt.installationRef,protectedJobId:f.job(2).jobId};
 const preview=await storage.previewRetention(policy,input).catch(()=>null);
 expect(preview).toMatchObject({remove:[],keep:3});
 await expect(storage.applyRetention(policy,input,"a".repeat(64))).rejects.toThrow("PREVIEW_CHANGED");
 expect(f.rows).toHaveLength(3);
 expect(await storage.applyRetention(policy,input,preview!.previewId)).toMatchObject({state:"nothing-to-remove",removed:0});
 expect(f.rows.map(row=>row.id)).toEqual(["e".repeat(64),old.snapshotId,latest.snapshotId]);
});

it.each(["1.0.27","current"])("same paths on a replacement disk preserve the first computer's %s copy",async version=>{
 const f=await scheduled();f.fault("");
 const first=f.rebuild();
 await first.saveMaintenanceCredentials(f.ref,2,{...credentials,accessKeyId:"maintenance"});
 const original=await first.uploadLatest(f.ref,2,f.job(2).jobId);
 if(version==="1.0.27")f.rows[0].tags[1]="murage-installation:"+f.receipt.installationRef;
 const path=join(f.root,"first"),previous=join(f.root,"previous");
 renameSync(path,previous);cpSync(previous,path,{recursive:true});
 f.advance(3);
 const replacement=f.rebuild(),policy={keepLast:1};
 const latest=await replacement.uploadLatest(f.ref,2,f.job(3).jobId);
 const preview=await replacement.previewRetention(f.ref,2,policy);
 const result=await f.rebuild().applyRetention(f.ref,2,policy,preview.previewId);
 expect({remove:preview.remove,keep:preview.keep,removed:result.removed,left:f.rows.map(row=>row.id)}).toEqual({remove:[],keep:version==="1.0.27"?2:1,removed:0,left:[original.snapshotId,latest.snapshotId]});
});

it("ten 1.0.27 copies stay listed and appear in the kept total without taking a slot",async()=>{
 const f=sharedStorage(),storage=f.open("first");await storage.connect();
 for(let n=1;n<=10;n++){
  await storage.store(f.input,f.job(n));
  f.rows[n-1].tags[1]="murage-installation:"+f.receipt.installationRef;
 }
 const legacy=f.rows.map(row=>row.id);
 const old=await storage.store(f.input,f.job(11)),latest=await storage.store(f.input,f.job(12));
 // A copy from the old computer can have a later provider timestamp.
 f.rows.push(f.rows.shift()!);
 const policy={keepLast:1},input={installationRef:f.receipt.installationRef,protectedJobId:f.job(12).jobId};
 const preview=await storage.previewRetention(policy,input).catch(()=>null);
 expect(preview).toMatchObject({remove:[old.snapshotId],keep:11});
 expect(await storage.applyRetention(policy,input,preview!.previewId)).toMatchObject({state:"complete",removed:1});
 expect((await storage.listBackups()).backups.map(row=>row.snapshotId).sort()).toEqual([...legacy,latest.snapshotId].sort());
});

it.each(["readback","lost reply"])("a superseded upload (%s) stops blocking cleanup once two newer copies are verified",async mode=>{
 const f=sharedStorage(),storage=f.open("first");await storage.connect();
 const old=await storage.store(f.input,f.job(1));
 if(mode==="readback")f.config.tamper=true;else f.fault("after");
 expect((await storage.store(f.input,f.job(2))).state).toBe("needs-review");
 const unread=f.rows[1].id;f.config.tamper=false;f.fault("");
 const third=await storage.store(f.input,f.job(3)),latest=await storage.store(f.input,f.job(4));
 const policy={keepLast:2},input={installationRef:f.receipt.installationRef,protectedJobId:f.job(4).jobId};
 const preview=await f.open("first").previewRetention(policy,input).catch(()=>null);
 expect(preview).toMatchObject({remove:[old.snapshotId],keep:3});
 expect(await storage.applyRetention(policy,input,preview!.previewId)).toMatchObject({state:"complete",removed:1});
 expect(f.rows.map(row=>row.id)).toEqual([unread,third.snapshotId,latest.snapshotId]);
 expect(storage.storedBackupStatus(f.job(2)).state).toBe("needs-review");
});
it("installation mark survives a device number change",async()=>{
 const f=sharedStorage(),storage=f.open("first");await storage.connect();
 await storage.store(f.input,f.job(1));
 const fs=await vi.importActual<typeof import("node:fs")>("node:fs");
 const stat=vi.mocked(lstatSync);
 stat.mockImplementation(((file,options)=>{
  const value=fs.lstatSync(file,options);
  if(file===join(f.root,"first")&&typeof value?.dev==="bigint")value.dev+=1n;
  return value;
 }) as typeof lstatSync);
 try{await f.open("first").store(f.input,f.job(2));}finally{stat.mockImplementation(fs.lstatSync);}
 expect(f.rows[1].tags[1]).toBe(f.rows[0].tags[1]);
});
it("a discovered ID survives failed readback and a later empty listing",async()=>{
 const f=sharedStorage(),storage=f.open("first"),receipt=f.job(1);await storage.connect();
 f.fault("after");await storage.store(f.input,receipt);f.fault("");f.config.tamper=true;
 await storage.reconcile(receipt,true);f.rows.pop();f.config.tamper=false;
 await f.open("first").reconcile(receipt,true);
 expect(f.writes()).toBe(1);
});

async function scheduled(){
 const f=sharedStorage();let document:Record<string,unknown>={},current=f.job(1),clock=1;
 const rebuild=(offline=false)=>createBackupRemoteHost({supported:()=>true,now:()=>clock,readProtected:async()=>document,updateProtected:async derive=>{document=derive(document);},
  selectPassword:async()=>({passwordRef:"selected"}),latestReceipt:()=>current,latestVerified:async()=>({receipt:current,archivePath:f.input}),createAdapter:()=>f.open(offline?"offline":"first")});
 const host=rebuild(),{kind,remoteRef,revision,credentialRef,...fields}=target;
 await host.save(0,{...fields,label:"Storage",credentials});const ref=(await host.status()).remoteRef;
 await host.selectRepositoryPassword(ref,1);await f.open("first").connect();await host.setAutomaticUpload(ref,2,true);
 current=f.job(2);f.fault("before");f.operations.length=0;
 return {...f,rebuild,ref,document:()=>document,minute:(n:number)=>{clock=1+n*60000;},advance:(n:number)=>{current=f.job(n);},
  pause:()=>{const binding=JSON.parse(String(document.backupRemoteBinding));binding.automatic.paused=true;document.backupRemoteBinding=JSON.stringify(binding);}};
}
it("a day of refused writes backs off across restarts and newer backups",async()=>{
 const f=await scheduled(),attempts:number[]=[];
 for(let minute=0;minute<1440;minute++){
  f.minute(minute);if(minute===10)f.advance(3);
  const before=f.operations.length;await f.rebuild().runAutomaticUpload();
  if(f.operations.length!==before)attempts.push(minute);
  if(attempts.length>6)break;
 }
 expect(attempts).toEqual([0,5,35,215,935]);
 expect(f.writes()).toBe(5);expect(f.operations[0]).toBe("cat");
});
it("Try now bypasses waiting and checks for a lost result before sending",async()=>{
 const f=await scheduled();await f.rebuild().runAutomaticUpload();f.fault("");
 const before=f.operations.length;
 const result=await f.rebuild().uploadLatest(f.ref,2,f.job(2).jobId);
 expect(result.state).toBe("verified");
 expect(f.operations.slice(before, before+2)).toEqual(["cat","snapshots"]);
 expect((await f.rebuild().status()).automaticUpload?.state).toBe("enabled");
 expect((await f.rebuild().runAutomaticUpload()).state).toBe("not-due");
 expect(f.writes()).toBe(2);
});
it("a 1.0.27 pause with a connected adapter survives startup",async()=>{
 const f=await scheduled();f.pause();f.fault("");
 await f.rebuild().runAutomaticUpload();
 expect({operations:f.operations,policy:(await f.rebuild().status()).automaticUpload?.state}).toEqual({operations:[],policy:"needs-review"});
 await f.rebuild().setAutomaticUpload(f.ref,2,false);await f.rebuild().setAutomaticUpload(f.ref,2,true);
 f.advance(3);expect((await f.rebuild().runAutomaticUpload()).state).toBe("verified");
});
it("a failed transfer keeps the previous automatic binding readable and paused",async()=>{
 const f=await scheduled();
 expect((await f.rebuild().runAutomaticUpload()).state).toBe("needs-review");
 const policy=JSON.parse(String(f.document().backupRemoteBinding)).automatic;
 expect(policy).toEqual({revision:2,after:1,jobId:f.job(1).jobId,paused:true});
 expect((await f.rebuild().status()).automaticUpload?.state).toBe("waiting");
});
it.each([false,true])("one owner notice across restarts during the same failure (missing connection %s)",async offline=>{
 const f=await scheduled(),notices:unknown[]=[];
 const source=readFileSync("electron/main.mjs","utf8");
 const {updateRecoveryWords}=await import(new URL("../electron/update-recovery-copy.mjs",import.meta.url).href);
 for(const minute of [0,1,6,40]){
  f.minute(minute);
  const context={updateRecoveryWords,app:{getLocale:()=>"de"},backupRemoteHost:f.rebuild(offline),desktopShutdownStarted:false,desktopRecoveryMode:false,backupMode:{isPreparing:()=>false},
   backupScheduleHost:{isPreparing:()=>false},Notification:class{static isSupported(){return true;} constructor(options:unknown){expect(options).toEqual({title:"Externe Kopie nicht bestätigt",body:updateRecoveryWords("de").remoteWaiting});}show(){notices.push(minute);}}};
  await vm.runInNewContext(source.slice(source.indexOf("const backupRemoteOperations="),source.indexOf("function stopAutomaticRemoteBackups("))+";pollAutomaticRemoteBackup();Promise.all([...backupRemoteOperations])",context);
 }
 expect(notices).toEqual([0]);
 if(offline){
  expect(f.writes()).toBe(0);
  f.advance(1);
  expect((await f.rebuild().runAutomaticUpload()).state).toBe("not-due");
  expect((await f.rebuild(true).runAutomaticUpload()).state).toBe("needs-review");
  expect(await f.rebuild(true).claimAutomaticNotice()).toBe(true);
 }
});
it("losing retry state keeps the copy paused and the old backups accessible",async()=>{
 const f=await scheduled();
 await f.rebuild().runAutomaticUpload();
 f.document().backupRemoteRecovery="{";
 f.minute(1440);
 f.fault("");
 expect((await f.rebuild().runAutomaticUpload()).state).toBe("needs-review");
 expect(f.writes()).toBe(1);
 expect((await f.rebuild().listBackups(f.ref,2)).backups).toEqual([]);
 await f.rebuild().setAutomaticUpload(f.ref,2,false);
 expect(f.document().backupRemoteRecovery).toBeUndefined();
 expect((await f.rebuild().runAutomaticUpload()).state).toBe("disabled");
});
const scratch=(folder:string)=>readdirSync(folder).filter(name=>/^(capture|restore)-/.test(name));
it("a newer refused backup replaces the one waiting stage",async()=>{
 const f=await scheduled();await f.rebuild().runAutomaticUpload();
 f.advance(3);f.minute(1440);await f.rebuild().runAutomaticUpload();
 const dir=join(f.root,"first");
 expect(scratch(dir).map(name=>JSON.parse(readFileSync(join(dir,name,"receipt.json"),"utf8")).jobId)).toEqual([f.job(3).jobId]);
 expect(readFileSync(f.input)).toEqual(f.bytes);
});
it("startup removes interrupted scratch even when automatic uploads are paused",async()=>{
 const f=await scheduled();f.pause();const dir=join(f.root,"first");
 for(const name of ["capture-ABC123","restore-ABC123"]){mkdirSync(join(dir,name));writeFileSync(join(dir,name,"backup.age"),"partial");}
 await f.rebuild().runAutomaticUpload();
 expect(scratch(dir)).toEqual([]);
 expect(f.operations).toEqual([]);
});
it("a nearly full drive refuses staging before any write",async()=>{
 const f=await scheduled(),fs=await vi.importActual<typeof import("node:fs")>("node:fs");
 vi.mocked(statfsSync).mockReturnValue({...fs.statfsSync(f.root),bavail:1});
 try{await f.rebuild().runAutomaticUpload().catch(()=>{});}finally{vi.mocked(statfsSync).mockImplementation(fs.statfsSync);}
 expect({writes:f.writes(),stages:scratch(join(f.root,"first"))}).toEqual({writes:0,stages:[]});
});
it("off-site store retry and readback never open an archive on main",async()=>{
 const f=await scheduled();vi.mocked(openSync).mockClear();
 await f.rebuild().runAutomaticUpload();f.fault("");f.minute(1440);
 const result=await f.rebuild().runAutomaticUpload();
 expect({state:result.state,opens:vi.mocked(openSync).mock.calls.filter(([file])=>String(file).endsWith(".age")).length}).toEqual({state:"verified",opens:0});
});

it.each(["previous","changed","unreadable"])("desktop notice after restart (%s)",async mode=>{
 const f=await scheduled(),notices:unknown[]=[];
 if(mode==="previous")f.pause();
 else{
  await f.rebuild().runAutomaticUpload();
  if(mode==="unreadable")f.document().backupRemoteRecovery="{";
  else{
   const binding=JSON.parse(String(f.document().backupRemoteBinding));
   binding.target.revision++;
   f.document().backupRemoteBinding=JSON.stringify(binding);
  }
 }
 const locale=mode==="changed"?"de":"en";
 const source=readFileSync("electron/main.mjs","utf8");
 const {updateRecoveryWords}=await import(new URL("../electron/update-recovery-copy.mjs",import.meta.url).href);
 for(const minute of [0,6]){
  f.minute(minute);
  const context={updateRecoveryWords,app:{getLocale:()=>locale},backupRemoteHost:f.rebuild(),desktopShutdownStarted:false,desktopRecoveryMode:false,backupMode:{isPreparing:()=>false},
   backupScheduleHost:{isPreparing:()=>false},Notification:class{static isSupported(){return true;}constructor(private options:unknown){}show(){notices.push(this.options);}}};
  await vm.runInNewContext(source.slice(source.indexOf("const backupRemoteOperations="),source.indexOf("function stopAutomaticRemoteBackups("))+";pollAutomaticRemoteBackup();Promise.all([...backupRemoteOperations])",context);
 }
 expect(notices).toEqual([{title:updateRecoveryWords(locale).remoteUnconfirmed,body:locale==="de"?"Automatische Uploads pausieren bis zur Prüfung.":"Automatic uploads paused for review."}]);
 expect(f.writes()).toBe(mode==="previous"?0:1);
});
