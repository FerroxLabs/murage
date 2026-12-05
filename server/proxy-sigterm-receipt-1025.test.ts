// SPDX-License-Identifier: AGPL-3.0-or-later
// b34race Q-A (design _small/b34race-DESIGN.md rev1, rule A1): every MCP proxy the engine launches leaves on SIGTERM (the turn-end
// process-group stop) by the same path as on input close: final sealed write receipt, exit 0, so the owned-child write meter stays
// known. Each row spawns the REAL proxy file under the real child-process meter (the io-child-meter.test.ts Q6 pattern).
import {execFileSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {afterAll,beforeAll,expect,it} from "vitest";

let root:string,binary:string;
beforeAll(()=>{
 root=mkdtempSync(join(tmpdir(),"proxy-sigterm-"));binary=join(root,"engine-exclusion.node");
 execFileSync("cc",["-std=c11","-D_GNU_SOURCE","-O2","-Wall","-Werror","-fPIC","-shared","-DNAPI_VERSION=9","-I",resolve(dirname(process.execPath),"../include/node"),"native/engine-exclusion/exclusion.c","native/engine-exclusion/meter.c","-o",binary],{stdio:"pipe"});
});
afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});

// The A1 site table (SITES.md): the proxy file and the arguments it needs to start idle.
const SITES:[string,string,string[]][]=[
 ["computer","server/computer-proxy.ts",[]],
 ["memory","server/drivers/memory-proxy.ts",[]],
 ["agents","server/drivers/agents-proxy.ts",[]],
 ["permission","server/permission-proxy.ts",["BROKER"]],
 ["connector","server/connector-proxy.ts",[]],
 ["browser","server/drivers/browser-proxy.ts",[]],
 ["dweb","server/drivers/dweb-proxy.ts",[]],
 ["remote-mcp","server/drivers/remote-mcp-proxy.ts",["--server","fixture-remote"]],
];

type Mode="term"|"eof"|"twice"|"kill"|"seal";
interface Outcome {status:{code:number|null;signal:string|null};error:string;final:boolean;known:boolean;events:string[]}
// The parent runs in its own node so the meter, the receipt ledger and the proxy's IPC are the production ones. The proxy is
// signalled only after its module has loaded (first receipt + settle); a proxy still alive 3 s after the stop (the engine's
// CLI_TERM_GRACE_MS) is SIGKILLed as procs.ts does, so a missing handler fails at the exit assertion, never by timeout.
function stop(file:string,args:string[],mode:Mode):Outcome{
 const code=`import {spawn} from 'node:child_process';import {createServer} from 'node:net';
 const hooks=await import(${JSON.stringify(resolve("server/io-child-meter.ts"))});
 const receipts=await import(${JSON.stringify(resolve("server/sentinel/io-child-receipts.ts"))});
 hooks.installChildProcessMeter();
 const broker=${JSON.stringify(join(root,`broker-${mode}.sock`))};let server,socket;
 if(${JSON.stringify(args.includes("BROKER"))}){server=createServer(c=>{socket=c;});await new Promise(r=>server.listen(broker,r));}
 const env={...process.env,MURAGE_HARNESS_URL:'http://127.0.0.1:9',MURAGE_RELEASE_INSTANCE:'fixture-proxy-sigterm'};delete env.MURAGE_IO_CHILD;delete env.MURAGE_IO_GENERATION;
 const args=${JSON.stringify(args)}.map(a=>a==='BROKER'?broker:a);
 const child=spawn(process.execPath,[${JSON.stringify(resolve(file))},...args],{env,stdio:['pipe','pipe','pipe','ipc']});
 const events=[];let final=false,error='',loaded;const ready=new Promise(r=>loaded=r);
 child.stdout.resume();child.stderr.on('data',c=>error+=c);
 child.on('message',m=>{if(m.type==='io'&&!m.final)loaded();if(m.type==='io'&&m.final){final=true;events.push('final');}if(m.type==='turn-release-terminal')events.push('sealed');});
 const exited=new Promise(r=>child.once('exit',(code,signal)=>r({code,signal})));
 await ready;await new Promise(r=>setTimeout(r,2500));
 const mode=${JSON.stringify(mode)};
 if(mode==='eof')child.stdin.end();
 else if(mode==='kill')child.kill('SIGKILL');
 else{child.kill('SIGTERM');if(mode==='twice')setTimeout(()=>child.kill('SIGTERM'),20);}
 const grace=setTimeout(()=>child.kill('SIGKILL'),3000);
 const status=await exited;clearTimeout(grace);socket?.destroy();server?.close();
 console.log(JSON.stringify({status,error:error.slice(-600),final,known:receipts.ownedChildIoKnown(),events}));`;
 const out=execFileSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",code],{encoding:"utf8",timeout:30_000,env:{...process.env,NODE_ENV:"test",MURAGE_ENGINE_EXCLUSION_PATH:binary}});
 return JSON.parse(out.trim().split("\n").at(-1)!);
}

it.each(SITES)("WA-TERM %s: SIGTERM leaves with a final sealed receipt, exit 0, the meter stays known",(_site,file,args)=>{
 const r=stop(file,args,"term");
 expect(r.status,`a SIGTERM stop must take the input-closed exit; stderr: ${r.error}`).toEqual({code:0,signal:null});
 expect(r.final,"the final write receipt must be sent before exit").toBe(true);
 expect(r.known,"an ordinary stop must never switch write measurement to unknown").toBe(true);
},30_000);

it.each(SITES)("WA-EOF %s: input close is unchanged (control)",(_site,file,args)=>{
 const r=stop(file,args,"eof");
 expect(r.status,r.error).toEqual({code:0,signal:null});
 expect(r.final).toBe(true);
 expect(r.known).toBe(true);
},30_000);

// The io-proxy launcher forwards the group stop it receives (io-proxy-launcher.ts:39), so a proxy gets two SIGTERMs.
it.each(SITES.filter(([s])=>s!=="computer"))("WA-TWICE %s: a second SIGTERM during the final acknowledgement does not kill it",(_site,file,args)=>{
 const r=stop(file,args,"twice");
 expect(r.status,`the forwarded second SIGTERM must not take the default action; stderr: ${r.error}`).toEqual({code:0,signal:null});
 expect(r.final).toBe(true);
 expect(r.known).toBe(true);
},30_000);

it("WA-SEAL permission: SIGTERM seals the turn release before the final receipt",()=>{
 const r=stop("server/permission-proxy.ts",["BROKER"],"seal");
 expect(r.status,r.error).toEqual({code:0,signal:null});
 expect(r.events,"a stop by signal must seal application authority before the acknowledged final receipt").toEqual(["sealed","final"]);
},30_000);

it("WA-KILL memory: a SIGKILL still reads unknown (the parent rule is unchanged; guard)",()=>{
 const r=stop("server/drivers/memory-proxy.ts",[],"kill");
 expect(r.status.signal).toBe("SIGKILL");
 expect(r.final).toBe(false);
 expect(r.known,"a killed owned child must leave write measurement unknown").toBe(false);
},30_000);
