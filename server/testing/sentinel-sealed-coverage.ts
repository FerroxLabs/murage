// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixture and receipt boundary owner: scperf-p2. Isolated process use only.
import {createHash} from "node:crypto";
import {mkdtempSync,mkdirSync,readFileSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {sentinelInstallationIdOf} from "../../shared/sentinel-installation.mjs";
import {defaultOutputRoot,ensureOutputRoot,sourcePaths,writeDescriptor,type SentinelDescriptor} from "../sentinel/paths.ts";
import {provisionFileReceipts,SentinelFileWriter} from "../sentinel/file-receipts.ts";
import {scannerNative} from "../sentinel/io-meter.ts";
import {sampleSentinelFileIo} from "../sentinel-file-sampling.ts";
import {currentUserSid,defaultRunner,windowsAclRestrict} from "../sentinel/win-acl.ts";
import { safeWipeSync } from "./safe-wipe.mjs";

export function sealedCoverageFixture(){
 const root=realpathSync.native(mkdtempSync(join(tmpdir(),"sealed-coverage-"))),data=join(root,"data");
 mkdirSync(data,{mode:0o700});
 if(process.platform==="win32"){
  if(!windowsAclRestrict(root)||!windowsAclRestrict(data))throw Error("FIXTURE_ROOT_ACL");
  const sid=currentUserSid();
  if(!sid)throw Error("FIXTURE_DATA_OWNER");
  const icacls=join(process.env.SystemRoot??process.env.SYSTEMROOT??"C:\\Windows","System32","icacls.exe");
  try{defaultRunner(icacls,[data,"/setowner",`*${sid}`,"/q"]);}catch{throw Error("FIXTURE_DATA_OWNER");}
 }
 process.env.MURAGE_DATA_DIR=data;process.env.MURAGE_SENTINEL_STATE_DIR=join(root,"state");
 mkdirSync(process.env.MURAGE_SENTINEL_STATE_DIR,{mode:0o700});
 const installationId=sentinelInstallationIdOf(data),outputRoot=defaultOutputRoot(installationId)!;
 const entry=resolve("server/sentinel/cli.ts");
 const descriptor:SentinelDescriptor={version:1,installationId,installationRoot:data,inputRoot:join(data,"health"),outputRoot,
  sources:sourcePaths(join(data,"health")),executable:{path:process.execPath,entry,sha256:createHash("sha256").update(readFileSync(entry)).digest("hex")},scheduleRevision:1};
 const output=ensureOutputRoot(outputRoot);
 if(!output.ok)throw Error(`FIXTURE_OUTPUT_ROOT: ${output.reason}`);
 const written=writeDescriptor(descriptor);
 if(!written.ok)throw Error(`FIXTURE_DESCRIPTOR: ${written.reason}`);
 if(!provisionFileReceipts(data,{legacyExcluded:true}))throw Error("FIXTURE_ENROLLMENT");
 const read=()=>{
  // The consumer installs the application meter after the initial scanner cycle.
  const api=scannerNative() as ReturnType<typeof scannerNative>&{ioMeterSnapshot():{total:number;known:boolean}};
  const s=api.ioMeterSnapshot!();return {bytes:s.total,known:s.known};
 };
 const cycle=()=>{const writer=SentinelFileWriter.begin(descriptor,read);if(!writer?.finish(read,true))throw Error("FIXTURE_SEAL");};
 if(sampleSentinelFileIo(()=>null).snapshot.known)throw Error("FIXTURE_COLD");
 cycle();
 return {descriptor,cycle,close:()=>safeWipeSync(root)};
}
