// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer and consumer owner: scperf-p2-rd2. Fixtures never use application data.
import {it,expect,beforeAll,afterAll} from "vitest";
import {execFileSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {stageNativeMeter} from "./memory/testing/native-meter-build.ts";
let nativeRoot:string;
beforeAll(()=>{nativeRoot=mkdtempSync(join(tmpdir(),"sentinel-regression-native-"));stageNativeMeter(nativeRoot);});
afterAll(()=>{if(nativeRoot)rmSync(nativeRoot,{recursive:true,force:true});});
function run(body:string){
 const root=mkdtempSync(join(tmpdir(),"sentinel-regression-"));
 try{
  return JSON.parse(execFileSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",`
   import {mkdirSync,writeFileSync,rmSync} from 'node:fs';
   import {join} from 'node:path';
   const root=${JSON.stringify(root)},data=join(root,'data');mkdirSync(data,{mode:0o700});
   process.env.MURAGE_DATA_DIR=data;process.env.MURAGE_SENTINEL_STATE_DIR=join(root,'state');
   const {sentinelInstallationId}=await import('./shared/sentinel-installation.mjs');
   const {defaultOutputRoot}=await import('./server/sentinel/paths.ts');
   const output=defaultOutputRoot(sentinelInstallationId(data)),descriptor=join(output,'descriptor.json');
   const {installCopyMeter,ioMeterCoverageKnown,ioMeterTotal}=await import('./server/io-meter.ts');
   const {installChildProcessMeter}=await import('./server/io-child-meter.ts');
   installCopyMeter();installChildProcessMeter();
   if(ioMeterTotal()===null)throw Error("fixture consumer requires its valid native-meter control");
   const {desktopIoReceiver,desktopIoCovered}=await import('./server/io-desktop-receipts.ts');
   const receiver=desktopIoReceiver(()=>{}),generation='fixture-generation';
   const attach=()=>{receiver.accept({type:'launch',generation});receiver.accept({type:'sample',generation,message:{type:'io',ioProtocol:1,generation,sequence:1,fsWriteBlocks:0,ioBytes:0,known:true,final:true}});};
   ${body}
  `],{encoding:"utf8",env:{...process.env,MURAGE_RESOURCES_PATH:nativeRoot}}).trim());
 }finally{rmSync(root,{recursive:true,force:true});}
}
it("H1 transient descriptor between consumer readings cannot prove quiescence",()=>{
 expect(run(`const first=ioMeterCoverageKnown();mkdirSync(output,{recursive:true});writeFileSync(descriptor,'{}');rmSync(descriptor);console.log(JSON.stringify([first,ioMeterCoverageKnown()]));`)).toEqual([false,false]);
});
it("H1 receiver restart during a scan cannot infer absence from a removed descriptor",()=>{
 expect(run(`mkdirSync(output,{recursive:true});writeFileSync(descriptor,'{}');rmSync(descriptor);console.log(JSON.stringify(ioMeterCoverageKnown()));`)).toBe(false);
});
it("H1 uncovered without descriptor remains UNKNOWN",()=>{
 expect(run(`receiver.accept({type:'uncovered'});console.log(JSON.stringify(ioMeterCoverageKnown()));`)).toBe(false);
});
it("H2 retained scheduler and attached fallback cannot qualify a partial writer set",()=>{
 expect(run(`mkdirSync(output,{recursive:true});writeFileSync(descriptor,'{}');receiver.accept({type:'uncovered'});attach();console.log(JSON.stringify(ioMeterCoverageKnown()));`)).toBe(false);
});
it("inventory independently enumerates nested scanner spawn and Linux autostart",async()=>{
 const {SENTINEL_LAUNCHERS}=await import("./io-sentinel-launchers.ts");
 const {sentinelLauncherAudit}=await import("./testing/sentinel-launcher-audit.ts");
 const routes=new Set<string | undefined>(["autostart","scan-child","probe"]);
 const omitted=SENTINEL_LAUNCHERS.filter(row=>routes.has(row.route));
 expect(new Set(omitted.map(row=>row.route))).toEqual(routes);
 const result=sentinelLauncherAudit(SENTINEL_LAUNCHERS.filter(row=>!routes.has(row.route)));
 expect(result.unmapped).toEqual(omitted.map(row=>row.site).sort());
});
it("H2 real scheduler readback restores the old task while attached fallback coverage remains UNKNOWN",()=>{
 expect(run(`
  const boundary=await import('./server/health/host-boundary.ts');
  const {reconcileSentinelRegistration,sentinelInvocation,writeRegistrationRecord}=await import('./electron/sentinel-schedule.mjs');
  const entry=(await import('node:path')).resolve('server/sentinel/cli.ts');
  const id=sentinelInstallationId(data);
  const current={version:1,installationId:id,installationRoot:data,inputRoot:join(data,'health'),outputRoot:output,sources:boundary.sourcePaths(join(data,'health')),executable:{path:process.execPath,entry,sha256:null},scheduleRevision:1};
  mkdirSync(join(root,'state'),{recursive:true,mode:0o700});
  if(!boundary.ensureOutputRoot(output).ok||!boundary.writeDescriptor(current).ok)throw Error('fixture descriptor');
  const mechanism=process.platform==='win32'?'task-scheduler':process.platform==='darwin'?'launchd':'systemd';
  const {executable,args}=sentinelInvocation({platform:process.platform,descriptor:current,descriptorPath:descriptor});
  writeRegistrationRecord(output,{installationId:id,state:'registered',mechanism,revision:1,registeredAt:1,provenAt:null,current:{...current.executable,revision:1},previous:null,reason:null});
  const installed=[];
  const provider={install:async d=>{installed.push(d.scheduleRevision);},read:async()=>({registered:true,mechanism,executable,args,owner:null,revision:1,lastResult:0})};
  const result=await reconcileSentinelRegistration({installationId:id,installationRoot:data,outputRoot:output,executable:process.execPath,entrySource:entry,provider,boundary,probe:async()=>0});
  receiver.accept({type:'uncovered'});attach();
  console.log(JSON.stringify({reason:result.reason,installed,covered:ioMeterCoverageKnown()}));
 `)).toEqual({reason:"readback",installed:[2,1],covered:false});
});

it("H2 legacy coverage export also refuses a partial attached writer set",()=>{
 expect(run(`mkdirSync(output,{recursive:true});writeFileSync(descriptor,'{}');receiver.accept({type:'uncovered'});attach();console.log(JSON.stringify([ioMeterCoverageKnown(),desktopIoCovered()]));`)).toEqual([false,false]);
});
