import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireDataDirLease } from "./data-dir-lease.mjs";
import { createServerChildLifecycle, GRACEFUL_CLOSE_MESSAGE } from "./server-child-lifecycle.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

test("synchronous exit is observed before kill returns; repeated stop is harmless",async()=>{
  const child=new EventEmitter();let kills=0;
  child.kill=()=>{kills++;child.emit("exit",0);};
  const lifecycle=createServerChildLifecycle(child,{timeoutMs:20});
  await lifecycle.stop();await lifecycle.stop();
  assert.equal(kills,1);assert.equal(lifecycle.exited,true);
});

test("error/kill failure without exit refuses cleanup and allows a later retry",async()=>{
  const child=new EventEmitter();child.kill=()=>{throw new Error("sensitive provider detail");};
  const lifecycle=createServerChildLifecycle(child,{timeoutMs:15});
  child.emit("error",new Error("private value"));
  assert.equal(lifecycle.failed,true);
  await assert.rejects(lifecycle.stop(),error=>/has not exited/.test(error.message)&&!error.message.includes("private"));
  assert.equal(lifecycle.exited,false);
  child.emit("exit",1);
  await lifecycle.stop();
});

// G12: on Windows kill() is TerminateProcess, so the harness only writes
// "Stopped: Murage closed while this was running" when it is asked first.
test("graceful stop asks the harness to close and never kills a child that exits in time",async()=>{
  const child=new EventEmitter();const events=[];
  child.postMessage=message=>{events.push(["message",message]);setTimeout(()=>child.emit("exit",0),5);};
  child.kill=()=>{events.push(["kill"]);};
  const lifecycle=createServerChildLifecycle(child,{timeoutMs:200,gracefulClose:true,graceMs:1000});
  await lifecycle.stop();
  assert.deepEqual(events,[["message",GRACEFUL_CLOSE_MESSAGE]]);
  assert.equal(GRACEFUL_CLOSE_MESSAGE.type,"murage:close");
  assert.equal(lifecycle.exited,true);
});

test("graceful stop kills a harness that does not close within the grace period",async()=>{
  const child=new EventEmitter();const events=[];
  child.postMessage=()=>{events.push("message");};
  child.kill=()=>{events.push("kill");child.emit("exit",null);};
  const lifecycle=createServerChildLifecycle(child,{timeoutMs:200,gracefulClose:true,graceMs:20});
  const started=Date.now();
  await lifecycle.stop();
  assert.deepEqual(events,["message","kill"]);
  assert.ok(Date.now()-started>=15);
});

// H113b: a clean harness stop may take 8.5 s on paper (early file workers,
// the helper wait, the WAL checkpointer). Every main.mjs site that stops the
// owned harness (Quit, and desktop recovery before it runs) must let that
// stop finish instead of killing it, must still see a harness that never
// closes killed and gone, and must not wait longer for a harness that closes
// at once. Each row runs the site's own statement from main.mjs on real
// lifecycles around real child processes.
test("W-H113b every harness stop site waits out a slow clean close, ends a stuck one, and is not slower for a quick one",{timeout:60_000},async(t)=>{
  const { readFileSync } = await import("node:fs");
  const { awaitOwnedWork, SERVER_CHILD_STOP_TIMEOUT_MS } = await import("./server-child-lifecycle.mjs");
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const children=[];
  t.after(async()=>{
    for(const child of children) {
      if(child.exitCode===null&&child.signalCode===null) {
        const done=new Promise(resolve=>child.once("exit",resolve));
        child.kill("SIGKILL");await done;
      }
    }
  });
  // Each row runs the whole main.mjs function that stops the owned harness, lifted as the other main.mjs tests lift it
  // (cua-cleanup-race.node-test.mjs mainCleanup, installation-recovery-main.node-test.mjs fixture), with the real
  // awaitOwnedWork and deadline; Electron itself does not run in this container.
  const lift=(start,end,from=0)=>{const at=main.indexOf(start,from),to=main.indexOf(end,at);assert.ok(at>0&&to>at,start);return main.slice(at,to);};
  // Every harness is registered the way main.mjs registers the real one: startServerOn's own registration statement,
  // run through main.mjs's own trackOwnedServerChild, so its options (the grace) are main's and the stop sites see it.
  const startServer=lift("async function startServerOn(","\n}\n");
  const registrations=startServer.match(/const lifecycle = trackOwnedServerChild\(proc, [^;]*\);/g);
  assert.equal(registrations?.length,1,"startServerOn registers the harness once");
  const register=new Function("createServerChildLifecycle","ownedServerChildren","exitedServerChildren","proc",
    `${lift("function trackOwnedServerChild(","\n}\n")}\n}\n${registrations[0]} return lifecycle;`);
  // closeMs null = a harness that never closes by itself.
  const harness=async(closeMs,owned)=>{
    const child=spawn(process.execPath,["-e",`
      process.on('message',message=>{
        if(message&&message.type==='murage:close'&&${closeMs}!==null) setTimeout(()=>process.exit(0),${closeMs});
      });
      process.send('ready');
    `],{windowsHide:true,stdio:["ignore","ignore","ignore","ipc"]});
    children.push(child);
    // A Node child takes send() where Electron's utilityProcess takes postMessage().
    child.postMessage=message=>child.send(message);
    const kill=child.kill.bind(child);const kills=[];
    child.kill=signal=>{kills.push(signal??"default");return kill(signal);};
    await new Promise((resolve,reject)=>{child.once("message",resolve);child.once("error",reject);});
    return {child,kills,life:register(createServerChildLifecycle,owned,[],child)};
  };
  const done=()=>Promise.resolve();
  const SITES={
    quit:owned=>{
      const deps={process:{platform:"linux"},backupScheduleHost:null,serverStopReason:{logOnce(){}},stopDeskPresence(){},sentinelHost:null,
        stopAutomaticRemoteBackups(){},desktopShutdownStarted:false,localEngineLogin:{shutdown:done},modelSignIn:{dispose(){}},mcpServers:{dispose(){}},
        notificationAuthorization:{invalidate(){}},showApprovalNotification:{dispose(){}},bannerNative:null,attentionMain:null,attentionSurfaces:null,
        desktopBackupTool:{invalidate(){},settled:done},desktopResticTool:null,remoteBackupAttestation:{abort(){}},managedComposioShutdown:{abort(){}},
        cuaCleanedUp:false,desktopCleanup:null,syncCompanionKeepAwake(){},androidDevice:{stop:done},nativeActions:{appleSpeech:false},stopRecorder:done,
        browserSurface:null,desktopCleanupStage:"",ownedRelaunchHelpers:new Set(),awaitOwnedWork,ownedServerChildren:owned,SERVER_CHILD_STOP_TIMEOUT_MS,
        desktopStartup:Promise.resolve(),backupToolCheck:Promise.resolve(),backupRemoteOperations:new Set(),credentialWrites:new Set(),companionStarts:new Set(),
        stopDesktopCompanion:done,browserLifecycleCleanups:new Map(),browserHost:null,cuaReady:Promise.resolve(),CUA_STOP_TIMEOUT_MS:2500,
        beginCuaShutdown(){},stopCua:done,desktopDataOwner:{release(){}},exitedServerChildren:new Set(),slog(){}};
      const cleanup=new Function("deps",`with (deps) { ${lift("function cleanupDesktopForExit(","// Electron restarts a lost GPU")}; return cleanupDesktopForExit; }`)(deps);
      return cleanup("user-stop");
    },
    recovery:owned=>{
      const scope={desktopRecoveryMode:true,desktopShutdownStarted:false,desktopDataDir:"/owned/installation",
        desktopDataOwner:{release(){},utilityServerLeaseEnvironment:()=>({})},canRestoreSeparateInstallation:()=>false,
        desktopStartup:Promise.resolve(),ownedServerChildren:owned,credentialWrites:new Set(),companionStarts:new Set(),
        browserLifecycleCleanups:new Map(),browserSurface:null,browserHost:null,cuaReady:Promise.resolve(),
        awaitOwnedWork,SERVER_CHILD_STOP_TIMEOUT_MS,stopDesktopCompanion:done,stopCua:done,beginCuaShutdown(){},
        process:{resourcesPath:"/package",env:{PATH:"/runtime"}},path:{join:(...parts)=>parts.join("/")},utilityProcess:{fork(){}},trackOwnedServerChild(){},
        runInstallationRecoveryWorker:async()=>({ok:true})};
      const run=new Function(...Object.keys(scope),"let serverProc = {}; "+lift("async function runDesktopRecovery(","function initializeBackgroundLifecycle()")+"; return runDesktopRecovery;")(...Object.values(scope));
      return run("review",{});
    },
  };
  const rows=await Promise.all(Object.entries(SITES).map(async([name,run])=>{
    const owned=new Set();
    const slow=await harness(8_500,owned),stuck=await harness(null,owned);
    const outcome=await run(owned).then(()=>"stopped",error=>error.message);
    return {name,outcome,slow,stuck};
  }));
  for(const {name,outcome,slow,stuck} of rows) {
    // leg SLOW: the clean close takes 8.5 s and is not cut short.
    assert.deepEqual({name,kills:slow.kills,code:slow.child.exitCode,signal:slow.child.signalCode},{name,kills:[],code:0,signal:null});
    // leg STUCK: a harness that never closes is still killed, and the site sees it gone.
    assert.deepEqual({name,outcome,killed:stuck.kills.length,exited:stuck.life.exited},{name,outcome:"stopped",killed:1,exited:true});
  }
  // leg QUICK: a harness that closes in 50 ms ends the Quit wait at once.
  const quickOwned=new Set();
  const quick=await harness(50,quickOwned);
  const started=Date.now();
  assert.equal(await SITES.quit(quickOwned).then(()=>"stopped",error=>error.message),"stopped");
  const tookMs=Date.now()-started;
  assert.deepEqual({kills:quick.kills,code:quick.child.exitCode},{kills:[],code:0});
  assert.ok(tookMs<2_000,`a quick clean close took ${tookMs} ms`);
});

test("a harness that cannot be asked is killed at once; an explicit hard stop skips the ask",async()=>{
  const closed=new EventEmitter();const events=[];
  closed.postMessage=()=>{throw new Error("port closed");};
  closed.kill=()=>{events.push("kill");closed.emit("exit",1);};
  await createServerChildLifecycle(closed,{timeoutMs:200,gracefulClose:true,graceMs:60_000}).stop();
  assert.deepEqual(events,["kill"]);
  const booting=new EventEmitter();const booted=[];
  booting.postMessage=()=>{booted.push("message");};
  booting.kill=()=>{booted.push("kill");booting.emit("exit",1);};
  await createServerChildLifecycle(booting,{timeoutMs:200,gracefulClose:true,graceMs:60_000}).stop({graceful:false});
  assert.deepEqual(booted,["kill"]);
});

test("without gracefulClose nothing is posted: recovery workers are stopped as before",async()=>{
  const child=new EventEmitter();const events=[];
  child.postMessage=()=>{events.push("message");};
  child.kill=()=>{events.push("kill");child.emit("exit",0);};
  await createServerChildLifecycle(child,{timeoutMs:200}).stop();
  assert.deepEqual(events,["kill"]);
});

test("real delegated writer holds primary lease until exact child exits",{timeout:10000},async(t)=>{
  const root=mkdtempSync(join(tmpdir(),"murage-owned-child-"));
  const data=join(root,"installation");
  const lease=acquireDataDirLease(data);
  const children=[];
  t.after(async()=>{
    for(const child of children) {
      if(child.exitCode===null&&child.signalCode===null) {
        const done=new Promise(resolve=>child.once("exit",resolve));
        child.kill("SIGKILL");await done;
      }
    }
    try{lease.release();}catch{}
    safeWipeSync(root);
  });
  const module=new URL("./data-dir-lease.mjs",import.meta.url).href;
  const child=spawn(process.execPath,["--input-type=module","-e",`
    import {acquireDataDirLeaseForProcess} from ${JSON.stringify(module)};
    const lease=acquireDataDirLeaseForProcess(process.env.OWNED_TEST_ROOT);
    process.on('message',message=>{
      if(message==='stop') {process.send({event:'stopping'});return;}
      if(message==='finish') {lease.release();process.exit(0);}
    });
    process.send({event:'ready',consumed:process.env.MURAGE_INTERNAL_DATA_DIR_LEASE===undefined});
  `],{ windowsHide: true,env:{...process.env,OWNED_TEST_ROOT:data,...lease.utilityServerLeaseEnvironment()},stdio:["ignore","ignore","ignore","ipc"]});
  children.push(child);
  // Windows terminates on SIGTERM without running a JS signal handler.
  // Use a cooperative fixture stop to exercise the interval before actual
  // exit on every platform; explicit cleanup signals still kill the process.
  const kill=child.kill.bind(child);
  child.kill=signal=>signal?kill(signal):child.send("stop");
  const lifecycle=createServerChildLifecycle(child,{timeoutMs:1500});
  const ready=await new Promise((resolve,reject)=>{child.once("message",resolve);child.once("error",reject);});
  assert.equal(ready.consumed,true);
  const stopping=new Promise(resolve=>child.once("message",resolve));
  let returned=false;
  const stopped=lifecycle.stop().then(()=>{returned=true;});
  await stopping;
  assert.equal(returned,false);
  assert.throws(()=>lease.release(),error=>error.code==="LEASE_CHILD_BUSY");
  child.send("finish");
  await stopped;
  assert.equal(lifecycle.exited,true);
  assert.equal(lease.release(),true);
  const successor=acquireDataDirLease(data);
  assert.equal(successor.release(),true);
});

// A graceful stop may take the grace period and then the kill wait, so the
// quit path's own deadline for the owned harness must cover both; a shorter
// one always reported "has not exited" for a harness that was still closing.
test("the quit path waits for the owned harness as long as a graceful stop can take", async()=>{
  const { readFileSync } = await import("node:fs");
  const { SERVER_CHILD_STOP_TIMEOUT_MS, GRACEFUL_CLOSE_TIMEOUT_MS, OWNED_WORK_TIMEOUT_MS } = await import("./server-child-lifecycle.mjs");
  assert.ok(SERVER_CHILD_STOP_TIMEOUT_MS >= GRACEFUL_CLOSE_TIMEOUT_MS + OWNED_WORK_TIMEOUT_MS);
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /child\.stop\(\)\)\), "The owned harness has not exited", SERVER_CHILD_STOP_TIMEOUT_MS\)/);
});

test("stopRequested is false for an outside kill and true once the app asked to stop",async()=>{
  const outside=new EventEmitter();outside.kill=()=>{};
  const a=createServerChildLifecycle(outside,{timeoutMs:20});
  outside.emit("exit",0);
  assert.equal(a.exited,true);assert.equal(a.stopRequested,false);
  const asked=new EventEmitter();asked.kill=()=>{asked.emit("exit",0);};
  const b=createServerChildLifecycle(asked,{timeoutMs:20});
  assert.equal(b.stopRequested,false);
  await b.stop();
  assert.equal(b.stopRequested,true);
});

test("exitedRecord reports the pid and exit code once the child exited, so the lease release can clear it", async () => {
  const child = new EventEmitter();
  child.pid = 4242;
  child.kill = () => { child.emit("exit", 0); };
  const lifecycle = createServerChildLifecycle(child, { timeoutMs: 20 });
  assert.equal(lifecycle.exitedRecord, null);
  await lifecycle.stop();
  assert.deepEqual({ ...lifecycle.exitedRecord }, { pid: 4242, code: 0 });
});

test("a utility process whose pid exists only between spawn and exit still leaves an exit record", async () => {
  const child = new EventEmitter();
  let livePid;
  Object.defineProperty(child, "pid", { get: () => livePid });
  child.kill = () => { livePid = undefined; child.emit("exit", 0); };
  const lifecycle = createServerChildLifecycle(child, { timeoutMs: 20 });
  livePid = 5151; child.emit("spawn");
  await lifecycle.stop();
  assert.equal(child.pid, undefined);
  assert.deepEqual({ ...lifecycle.exitedRecord }, { pid: 5151, code: 0 });
});

test("a child process with a pid from fork keeps it when the pid is gone by exit", async () => {
  const child = new EventEmitter();
  let livePid = 6262;
  Object.defineProperty(child, "pid", { get: () => livePid });
  child.kill = () => { livePid = undefined; child.emit("exit", 1); };
  const lifecycle = createServerChildLifecycle(child, { timeoutMs: 20 });
  await lifecycle.stop();
  assert.deepEqual({ ...lifecycle.exitedRecord }, { pid: 6262, code: 1 });
});
