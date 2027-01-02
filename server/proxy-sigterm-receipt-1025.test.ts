// SPDX-License-Identifier: AGPL-3.0-or-later
// b34race Q-A (design _small/b34race-DESIGN.md rev1, rule A1): every MCP proxy the engine launches leaves on SIGTERM (the turn-end
// process-group stop) by the same path as on input close: final sealed write receipt, exit 0, so the owned-child write meter stays
// known. Each row spawns the REAL proxy file under the real child-process meter (the io-child-meter.test.ts Q6 pattern).
import {execFileSync} from "node:child_process";
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {afterAll,beforeAll,expect,it} from "vitest";
import {buildNativeMeter} from "./memory/testing/native-meter-build.ts";

let root:string,binary:string;
beforeAll(()=>{
 // The shared fixture build links -bundle -undefined dynamic_lookup on macOS (as scripts/build-engine-exclusion.mjs:89), -shared elsewhere.
 // The root is a real path (the meter loader refuses a symlinked addon path, engine-exclusion.ts:295; macOS temp sits behind /var) and on
 // macOS sits under /tmp, so the broker socket path stays inside the 104-byte sun_path limit.
 root=realpathSync(mkdtempSync(join(process.platform==="darwin"?"/tmp":tmpdir(),"proxy-sigterm-")));binary=buildNativeMeter(root);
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

type Mode="term"|"eof"|"twice"|"kill"|"seal"|"sealed"|"busy";
interface Outcome {status:{code:number|null;signal:string|null};error:string;final:boolean;known:boolean;events:string[];counted:number}
// WA-BUSY: K bytes written by the proxy process, half before the stop and half while its final acknowledgement is pending.
const K=4*1024*1024;
// The parent runs in its own node so the meter, the receipt ledger and the proxy's IPC are the production ones. The proxy is
// signalled only after its module has loaded and the meter has reported; a proxy still alive 3 s after the stop (the engine's
// CLI_TERM_GRACE_MS) is SIGKILLed as procs.ts does, so a missing handler fails at the exit assertion, never by timeout.
function stop(file:string,args:string[],mode:Mode):Outcome{
 const code=`import {spawn} from 'node:child_process';import {createServer} from 'node:net';
 const hooks=await import(${JSON.stringify(resolve("server/io-child-meter.ts"))});
 const receipts=await import(${JSON.stringify(resolve("server/sentinel/io-child-receipts.ts"))});
 // 'sealed' runs unmetered, as the connector-proxy gate fixture does (bound-proxy-fixture.ts): with no finisher the exit code
 // decides alone (a metered child whose seal disconnected IPC cannot send its final receipt and exits 1 either way).
 if(${JSON.stringify(mode!=="sealed")})hooks.installChildProcessMeter();
 const broker=${JSON.stringify(join(root,`broker-${mode}.sock`))};let server,socket;
 if(${JSON.stringify(args.includes("BROKER"))}){server=createServer(c=>{socket=c;});await new Promise(r=>server.listen(broker,r));}
 const env={...process.env,MURAGE_HARNESS_URL:'http://127.0.0.1:9',MURAGE_RELEASE_INSTANCE:'fixture-proxy-sigterm'};delete env.MURAGE_IO_CHILD;delete env.MURAGE_IO_GENERATION;
 const args=${JSON.stringify(args)}.map(a=>a==='BROKER'?broker:a);
 const mode=${JSON.stringify(mode)};
 // 'sealed': the child stays alive after its seal, as one with a pending upstream does (remote-mcp's server, connector's live
 // catalogue): a timer preloaded before the proxy file, nothing of the proxy changed. Without it memory, agents, permission, browser
 // and dweb exit 1 by themselves before the signal lands, so a site whose SIGTERM exit forgets the code passes (FABLE :16326 (4)).
 const hold=mode==='sealed'?['--import','data:text/javascript,setInterval(()=>{},1000)']:[];
 // 'busy' (design rev2 row WA-BUSY): a request is still writing when the stop lands. Preloaded after the meter's own bootstrap
 // (so through the counted fs), nothing of the proxy changed: it writes K/2 and reports it, and on SIGTERM writes the second K/2
 // one macrotask later, i.e. after the proxy's handler took its final sample (io-child-receipts.ts:101), and reports that too.
 const half=${K/2},out=${JSON.stringify(join(root,"busy-write"))};
 const busy=\`import fs from 'node:fs';fs.writeFileSync(\${JSON.stringify(out+'-1')},Buffer.alloc(\${half}));process.send({type:'fixture-busy',half:1});
  process.on('SIGTERM',()=>setImmediate(()=>{fs.writeFileSync(\${JSON.stringify(out+'-2')},Buffer.alloc(\${half}));process.send({type:'fixture-busy',half:2});}));\`;
 if(mode==='busy')hold.push('--import','data:text/javascript,'+encodeURIComponent(busy));
 const observeEntry=\`import {registerHooks} from 'node:module';import {pathToFileURL} from 'node:url';
  const entry=pathToFileURL(process.argv[1]).href;
  registerHooks({load(url,context,next){const loaded=next(url,context);if(url!==entry)return loaded;
   return {...loaded,source:String(loaded.source)+\${JSON.stringify("\\n;process.send?.({type:'fixture-entry-ready'});\\n")}};}});\`;
 hold.push('--import','data:text/javascript,'+encodeURIComponent(observeEntry));
 const child=spawn(process.execPath,[...hold,${JSON.stringify(resolve(file))},...args],{env,stdio:['pipe','pipe','pipe','ipc']});
 // 'twice': the launcher's forwarded SIGTERM arrives while the proxy waits for its final acknowledgement (io-child-receipts.ts:115).
 // The parent meter acknowledges inside its message listener; holding that send 300 ms opens the window deterministically.
 if(mode==='twice'){const send=child.send.bind(child);child.send=(m,...rest)=>m?.type==='io-final-ack'?(setTimeout(()=>send(m,...rest),300),true):send(m,...rest);}
 const events=[];let final=false,error='',loaded,metering;
 const entryReady=new Promise(r=>loaded=r),meterReady=new Promise(r=>metering=r);
 // 'busy': the final acknowledgement is held until the fixture reports the second half written (design row WA-BUSY).
 let second,firstHalf;const written=new Promise(r=>second=r),started=new Promise(r=>firstHalf=r);
 if(mode==='busy'){const send=child.send.bind(child);child.send=(m,...rest)=>m?.type==='io-final-ack'?(written.then(()=>send(m,...rest)),true):send(m,...rest);
  child.on('message',m=>{if(m?.type==='fixture-busy'){events.push('half-'+m.half);(m.half===1?firstHalf:second)();}});}
 child.stdout.resume();child.stderr.on('data',c=>error+=c);
 let terminal;const refused=new Promise(r=>terminal=r);
 child.on('message',m=>{if(m.type==='fixture-entry-ready')loaded();if(m.type==='io'&&!m.final)metering();if(m.type==='io'&&m.final){final=true;events.push('final');if(mode==='twice')child.kill('SIGTERM');}if(m.type==='turn-release-terminal'){events.push('sealed');terminal();if(mode==='sealed')child.kill('SIGTERM');}});
 const exited=new Promise(r=>child.once('exit',(code,signal)=>r({code,signal})));
 await Promise.race([exited,Promise.all([entryReady,mode==='sealed'?null:meterReady,mode==='busy'?started:null])]);
 // 'sealed': the proxy's first reply needs a release verdict; the harness is unreachable, so the release refuses and seals
 // (proxy-turn-release.ts close(): exitCode 1); the supervisor's SIGTERM is sent the moment the terminal notice arrives, as
 // the bound-proxy fixture's guard does, so it lands while the sealed child is still closing.
 if(mode==='sealed'){child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'fixture',version:'1'}}})+'\\n');
  await Promise.race([refused,new Promise(r=>setTimeout(r,15000))]);}
 if(mode==='eof')child.stdin.end();
 else if(mode==='kill')child.kill('SIGKILL');
 else child.kill('SIGTERM');
 const grace=setTimeout(()=>child.kill('SIGKILL'),3000);
 const status=await exited;clearTimeout(grace);socket?.destroy();server?.close();
 console.log(JSON.stringify({status,error:error.slice(-600),final,known:receipts.ownedChildIoKnown(),events,counted:receipts.ownedChildIoBytes()}));`;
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

// FABLE :16259 H1: a mount already sealed by a terminal refusal set exit code 1; the supervisor's SIGTERM (bound-proxy-fixture
// terminal guard, the engine's turn-end stop) must keep it, never turn the refused mount into an ordinary exit 0.
it.each(SITES.filter(([s])=>s!=="computer"))("WA-SEALED %s: SIGTERM after a terminal refusal keeps the refusal's exit code",(_site,file,args)=>{
 const r=stop(file,args,"sealed");
 expect(r.events[0],`the fixture must seal the release first; stderr: ${r.error}`).toBe("sealed");
 expect(r.status,`a sealed refusal must not exit 0 on SIGTERM; stderr: ${r.error}`).toEqual({code:1,signal:null});
},30_000);

// Design rev2 row WA-BUSY (guard, mutant M-BUSY): a SIGTERM that lands while the proxy is still writing. The final receipt is
// taken before the second half; a reading reported known must count every byte the process wrote (known false also passes:
// the not-sealed check at io-child-receipts.ts:124 turns a write after the final sample into exit 1, which the parent reads as unknown).
it.each(SITES)("WA-BUSY %s: SIGTERM during an active write never leaves a known reading that misses bytes",(_site,file,args)=>{
 const r=stop(file,args,"busy");
 // permission seals its turn release first (row WA-SEAL); only the order of the halves around the final sample matters here.
 expect(r.events.filter(e=>e!=="sealed"),`the second half must be written after the final sample; stderr: ${r.error}`).toEqual(["half-1","final","half-2"]);
 expect(r.known&&r.counted<K,`known=${r.known} counted=${r.counted} K=${K}: a known reading must count every byte written`).toBe(false);
},30_000);

it("WA-KILL memory: a SIGKILL still reads unknown (the parent rule is unchanged; guard)",()=>{
 const r=stop("server/drivers/memory-proxy.ts",[],"kill");
 expect(r.status.signal).toBe("SIGKILL");
 expect(r.final).toBe(false);
 expect(r.known,"a killed owned child must leave write measurement unknown").toBe(false);
},30_000);
