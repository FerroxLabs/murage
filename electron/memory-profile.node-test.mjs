// Execute the actual small startup block with injected Electron methods; no app launch.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { applyLoginProfileArguments, createBackgroundLogin, settleLoginProfile } from "./background-login.mjs";
import { prepareUpdaterRestart } from "./updater-restart.mjs";
import { CLOSED_DUE_FLAG, CLOSED_DESCRIPTOR_FLAG, parseClosedBackupArguments, readClosedBackupDescriptor, closedProfileEnvironment, assertClosedProfileBinding } from "./backup-closed-profile.mjs";
import { enforceProxyLaunchGuard } from "./proxy-launch-guard.mjs";
import { createOsShell } from "./os-shell.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const source=fs.readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
const start=source.indexOf("// Explicit fixture/profile isolation");
const end=source.indexOf("const { desktopCapabilities, nativeDesktopActions }",start);
assert(start>=0&&end>start,"Actual isolated startup block must exist");
// The block first runs the real proxy-launch guard (a no-op here: this test process's script is not one of
// the spawned proxies), then checks the closed-backup launch flags, then calls the real
// sign-in profile argument parser, so inject the actual module exports.
// The block opens with the G5 proxy-launch guard (main.mjs imports it): the real export, which leaves this test process alone.
// MAIN RULING c27f55e312: startup also builds the OS shell boundary; inject its
// real factory so the full profile-isolation block still runs unchanged.
const closedProfile={enforceProxyLaunchGuard,createOsShell,electronShell:{},CLOSED_DUE_FLAG,CLOSED_DESCRIPTOR_FLAG,parseClosedBackupArguments,readClosedBackupDescriptor,closedProfileEnvironment,assertClosedProfileBinding};
const run=new Function("app","process","fs","path","applyLoginProfileArguments","settleLoginProfile",...Object.keys(closedProfile),source.slice(start,end));
function context(env,argv=[],paths={home:"/fixture/home",userData:"/fixture/home/user-data"}){const calls=[];return {calls,env,run:()=>run({getPath:name=>paths[name],setPath:(key,value)=>calls.push([key,value]),setAppLogsPath:value=>calls.push(["logs",value])},{env,argv,exit:code=>{throw new Error(`unexpected exit ${code}`);}},fs,path,applyLoginProfileArguments,settleLoginProfile,...Object.values(closedProfile))};}

test("ordinary installed launches keep default user data, session and log paths",()=>{
  const fixture=context({});fixture.run();assert.deepEqual(fixture.calls,[]);
});

test("explicit paired roots configure Electron before instance lock and credential path resolution",()=>{
  const root=fs.mkdtempSync(path.join(tmpdir(),"murage-memory-profile-"));
  try{
    const user=path.join(root,"user"),data=path.join(root,"data");fs.mkdirSync(user);fs.mkdirSync(data);
    const fixture=context({MURAGE_USER_DATA:user,MURAGE_DATA_DIR:data});fixture.run();
    const canonical=fs.realpathSync(user);
    assert.deepEqual(fixture.calls,[["userData",canonical],["sessionData",canonical],["logs",path.join(canonical,"logs")]]);
    assert(source.indexOf('app.setPath("userData"')<source.indexOf("app.requestSingleInstanceLock()"));
    assert(source.indexOf('app.setPath("userData"')<source.indexOf("let CREDENTIALS_FILE"));
    assert(source.indexOf("applyLoginProfileArguments(process.argv,process.env)")<source.indexOf('app.setPath("userData"'));
  }finally{safeWipeSync(root);}
});

test("sign-in launch arguments select the paired roots before the isolation block runs",()=>{
  const root=fs.mkdtempSync(path.join(tmpdir(),"murage-memory-profile-"));
  try{
    const user=path.join(root,"user"),data=path.join(root,"data");fs.mkdirSync(user);fs.mkdirSync(data);
    const fixture=context({},["electron","--murage-login","--murage-data-dir",data,"--murage-user-data",user]);fixture.run();
    const canonical=fs.realpathSync(user);
    assert.equal(fixture.env.MURAGE_USER_DATA,user);assert.equal(fixture.env.MURAGE_DATA_DIR,data);
    assert.deepEqual(fixture.calls,[["userData",canonical],["sessionData",canonical],["logs",path.join(canonical,"logs")]]);
    // Without the sign-in flag the same arguments are inert and ordinary launches stay on default paths.
    const plain=context({},["electron","--murage-data-dir",data,"--murage-user-data",user]);plain.run();
    assert.deepEqual(plain.env,{});assert.deepEqual(plain.calls,[]);
  }finally{safeWipeSync(root);}
});

test("invalid or unpaired roots fail before any Electron path changes",()=>{
  const root=fs.mkdtempSync(path.join(tmpdir(),"murage-memory-profile-"));
  try{
    const user=path.join(root,"user"),data=path.join(root,"data"),file=path.join(root,"file"),link=path.join(root,"link");
    fs.mkdirSync(user);fs.mkdirSync(data);fs.writeFileSync(file,"fixture");
    // Directory junctions avoid requiring Windows symlink elevation.
    fs.symlinkSync(user,link,process.platform==="win32"?"junction":"dir");
    for(const env of [
      {MURAGE_USER_DATA:user},
      {MURAGE_USER_DATA:"",MURAGE_DATA_DIR:data},
      {MURAGE_USER_DATA:"relative",MURAGE_DATA_DIR:data},
      {MURAGE_USER_DATA:user,MURAGE_DATA_DIR:"relative"},
      {MURAGE_USER_DATA:file,MURAGE_DATA_DIR:data},
      {MURAGE_USER_DATA:link,MURAGE_DATA_DIR:data},
      {MURAGE_USER_DATA:user,MURAGE_DATA_DIR:link},
      {MURAGE_USER_DATA:path.join(root,"missing"),MURAGE_DATA_DIR:data},
    ]){const fixture=context(env);assert.throws(fixture.run);assert.deepEqual(fixture.calls,[]);}
  }finally{safeWipeSync(root);}
});

// The arguments the Settings switch really registers, handed to the startup block as the sign-in launch would.
async function signInArguments(profileDir,userDataDir){
  let args;
  const app={getLoginItemSettings:()=>({launchItems:[]}),setLoginItemSettings:value=>{args=value.args;}};
  await createBackgroundLogin({platform:"win32",app,installed:true,profileDir,userDataDir,executable:"C:\\Murage\\Murage.exe"}).write(true);
  return ["Murage",...args];
}
const updateReady=async environment=>{let closed=0;await prepareUpdaterRestart({environment,isClosing:()=>false,isCleanedUp:()=>false,readActivity:async()=>({bots:[],groups:[]}),cleanup:async()=>{closed++;}});return closed;};

test("the ordinary installation started at sign-in can restart to update; another profile still says so",async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(),"murage-memory-profile-")));
  try{
    const home=path.join(root,"home"),data=path.join(home,".murage"),userData=path.join(home,"user-data"),other=path.join(root,"other");
    for(const directory of [data,userData,other])fs.mkdirSync(directory,{recursive:true});
    const link=path.join(root,"home-link");fs.symlinkSync(home,link,process.platform==="win32"?"junction":"dir");
    for(const at of [home,link]){
      const paths={home:at,userData:path.join(at,"user-data")};
      const ordinary=context({},await signInArguments(data,userData),paths);ordinary.run();
      assert.equal(await updateReady(ordinary.env),1);
      assert.deepEqual(ordinary.calls,[],"the default folders are used as in any launch");
    }
    const custom=context({},await signInArguments(other,userData),{home,userData});custom.run();
    assert.equal(custom.env.MURAGE_DATA_DIR,other);
    await assert.rejects(updateReady(custom.env),{code:"UPDATER_CUSTOM_PROFILE"});
    // A folder the person set themselves is a custom profile, also when it is spelled like the default one.
    const chosen=context({MURAGE_DATA_DIR:data,MURAGE_USER_DATA:userData},[],{home,userData});chosen.run();
    await assert.rejects(updateReady(chosen.env),{code:"UPDATER_CUSTOM_PROFILE"});
  }finally{safeWipeSync(root);}
});
