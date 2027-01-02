import test from "node:test";
import assert from "node:assert/strict";
import { backgroundPreferences,createBackgroundLifecycle,elapsedLabel,linuxTrayHostAvailable,trayMenu,trayPresentation,traySummaryValue } from "./background-lifecycle.mjs";

function fixture(platform="win32",stored={}){
  let visible=true,trayReady=true,destroyed=false,quitting=false,login=false,paused=false,menu=[];
  const events=[];
  const win={isDestroyed:()=>false,isVisible:()=>visible,hide:()=>{visible=false;events.push("hide");}};
  const tray={isDestroyed:()=>destroyed,destroy:()=>{destroyed=true;}};
  const options={platform,loadPreferences:()=>stored,savePreferences:value=>{stored=value;events.push("save");},window:()=>win,
    login:{read:()=>({supported:true,openAtLogin:login}),write:value=>{login=value;events.push("login");}},
    createTray:()=>tray,setTrayMenu:(_tray,items)=>{menu=items;},probeTray:()=>trayReady,dockAvailable:()=>false,
    openWindow:()=>{visible=true;events.push("open");},openInbox:()=>events.push("inbox"),quit:()=>{quitting=true;events.push("quit");},isQuitting:()=>quitting,
    explainClose:async()=>{events.push("explain");return "keep";},automationStatus:async()=>({paused}),setAutomationsPaused:async value=>{paused=value;return {paused};},
    setInterval:()=>({unref(){}}),clearInterval:()=>{},onError:error=>events.push(error.message)};
  const lifecycle=createBackgroundLifecycle(options);
  return {lifecycle,events,options,menu:()=>menu,stored:()=>stored,loseTray:()=>{trayReady=false;},visible:()=>visible};
}
test("keeps running by default on Mac, Windows and Linux; explicit off wins",()=>{
  assert.equal(backgroundPreferences({},"darwin").keepRunning,true);
  for(const platform of ["win32","linux"])assert.equal(backgroundPreferences({},platform).keepRunning,true);
  assert.equal(backgroundPreferences({keepRunning:false},"darwin").keepRunning,false);
});
test("close explanation happens once and retained window can reopen through Inbox",async()=>{
  const f=fixture();await f.lifecycle.start();await f.lifecycle.update({keepRunning:true});
  let prevented=0;const close={preventDefault(){prevented++;}};
  assert.equal(f.lifecycle.handleClose(close),true);await f.lifecycle.settledClose();assert.equal(f.visible(),false);
  f.menu().find(item=>item.label==="See all in Inbox").click();assert.equal(f.visible(),true);assert.ok(f.events.includes("inbox"));
  f.lifecycle.handleClose(close);await f.lifecycle.settledClose();assert.equal(f.events.filter(event=>event==="explain").length,1);assert.equal(prevented,2);
  assert.equal(f.stored().closeExplained,true);f.lifecycle.dispose();
});
test("explicit quit and OS/update shutdown never hide or explain",async()=>{
  const f=fixture("darwin");await f.lifecycle.start();f.lifecycle.beginQuit();
  assert.equal(f.lifecycle.handleClose({preventDefault(){throw Error("must not prevent quit");}}),false);
  assert.equal(f.lifecycle.keepAliveWithoutWindows(),false);assert.ok(!f.events.includes("hide"));
  f.lifecycle.dispose();
});
test("lost tray restores a hidden Linux window; quiet startup needs a live tray",async()=>{
  const f=fixture("linux",{keepRunning:true,closeExplained:true});await f.lifecycle.start();
  assert.equal(f.lifecycle.shouldStartQuietly(),true);f.lifecycle.handleClose({preventDefault(){}});await f.lifecycle.settledClose();
  f.loseTray();await f.lifecycle.refresh();assert.equal(f.visible(),true);assert.equal(f.lifecycle.shouldStartQuietly(),false);assert.equal(f.lifecycle.keepAliveWithoutWindows(),false);
  assert.equal(f.lifecycle.handleClose({preventDefault(){throw Error("no unreachable hidden window");}}),false);f.lifecycle.dispose();
});
test("off shows a hidden window and login changes only after an explicit request",async()=>{
  const f=fixture("darwin",{closeExplained:true});await f.lifecycle.start();assert.ok(!f.events.includes("login"));
  f.lifecycle.handleClose({preventDefault(){}});await f.lifecycle.settledClose();await f.lifecycle.update({keepRunning:false});assert.equal(f.visible(),true);
  assert.equal(f.lifecycle.keepAliveWithoutWindows(),false);await f.lifecycle.update({startAtLogin:true});assert.equal(f.lifecycle.status().login.openAtLogin,true);f.lifecycle.dispose();
});
test("pause menu changes admission only and suspend status never claims continued work",async()=>{
  const f=fixture();await f.lifecycle.start();f.menu().find(item=>item.label==="Pause automations").click();
  await new Promise(resolve=>setImmediate(resolve));assert.equal(f.lifecycle.status().automationsPaused,true);assert.ok(!f.events.includes("quit"));
  f.lifecycle.setSuspended(true);assert.equal(f.lifecycle.status().suspended,true);f.lifecycle.dispose();
});
test("probe exceptions degrade to visibility and invalid patches have no effects",async()=>{
  const f=fixture("linux");f.options.probeTray=()=>{throw Error("host missing");};await f.lifecycle.start();
  assert.equal(f.lifecycle.status().trayAvailable,false);await assert.rejects(f.lifecycle.update({keepRunning:true}),/No working tray/);
  await assert.rejects(f.lifecycle.update({startAtLogin:"yes"}),/one startup/);assert.ok(!f.events.includes("login"));f.lifecycle.dispose();
});
test("Linux host probe requires an actual successful D-Bus response",async()=>{
  assert.equal(await linuxTrayHostAvailable((_bin,_args,_opts,cb)=>cb(null,"(<true>,)")),true);
  assert.equal(await linuxTrayHostAvailable((_bin,_args,_opts,cb)=>cb(null,"(<false>,)")),false);
  assert.equal(await linuxTrayHostAvailable((_bin,_args,_opts,cb)=>cb(Error("missing executable"),"true")),false);
});
test("disposing while native tray discovery is pending cannot start a late monitor",async()=>{
  const f=fixture();let finish,started,monitors=0;
  const entered=new Promise(resolve=>{started=resolve;});
  f.options.probeTray=()=>new Promise(resolve=>{finish=resolve;started();});
  f.options.setInterval=()=>{monitors++;return {unref(){}};};
  const pending=f.lifecycle.start();await entered;f.lifecycle.dispose();finish(true);await pending;
  assert.equal(monitors,0);assert.equal(f.lifecycle.status().trayAvailable,false);
});

// ── menu bar / tray menu ─────────────────────────────────────────────
const approval=(n,extra={})=>({botId:"b1",botName:"Ember",summary:`Read the weekly report draft number ${n} for the team`,threadId:"t1",messageId:`m${n}`,requestId:`r${n}`,quick:true,...extra});
const summaryOf=(items,extra={})=>({needsYou:items.length,items:items.slice(0,5),working:[],bots:[],moreBots:false,...extra});
function menuOf(summary,extra={}){
  const calls=[];
  const items=trayMenu({summary,automationsPaused:false,now:10_000,open:()=>calls.push("open"),openInbox:()=>calls.push("inbox"),
    openTarget:target=>calls.push(target),decide:(item,behavior)=>()=>calls.push([behavior,item.messageId]),togglePause:()=>{},checkForUpdates:null,quit:()=>{},...extra});
  return {items,calls,labels:items.map(item=>item.type==="separator"?"---":item.label)};
}
test("menu with nothing waiting shows no Needs you section and ends with the app items",()=>{
  const {labels}=menuOf(summaryOf([]));
  assert.deepEqual(labels,["See all in Inbox","---","Open Murage","---","Pause automations","---","Quit Murage"]);
  assert.deepEqual(menuOf(null).labels,labels);
});
test("one approval: header with the count, a Bot · summary item with Open, Allow once, Deny",()=>{
  const {items,labels,calls}=menuOf(summaryOf([approval(1)]));
  assert.equal(labels[0],"Needs you  1");assert.equal(items[0].enabled,false);
  assert.ok(items[1].label.startsWith("Ember · Read the weekly"));assert.ok(items[1].label.length<=44);assert.ok(items[1].label.endsWith("…"));
  assert.doesNotMatch(labels.join("\n"),/\u2014/);
  const sub=items[1].submenu.filter(item=>item.type!=="separator");
  assert.deepEqual(sub.slice(1).map(item=>item.label),["Open","Allow once","Deny"]);
  assert.equal(sub[0].enabled,false);assert.match(sub[0].label,/number 1 for the team/);
  sub[1].click();sub[2].click();sub[3].click();
  assert.deepEqual(calls,[{kind:"approval",botId:"b1",threadId:"t1",messageId:"m1"},["allow","m1"],["deny","m1"]]);
  assert.equal(labels[2],"See all in Inbox");
});
test("seven waiting: count says 7, five items listed, then See all in Inbox",()=>{
  const all=[1,2,3,4,5,6,7].map(n=>approval(n));
  const {labels}=menuOf({...summaryOf(all),needsYou:7});
  assert.equal(labels[0],"Needs you  7");assert.equal(labels.slice(1,6).length,5);assert.equal(labels[6],"See all in Inbox");
});
test("stop-line, keys and secrets and other full-card items only open; never Allow from the menu",()=>{
  const {items,calls}=menuOf(summaryOf([approval(1,{quick:false})]));
  assert.equal(items[1].submenu,undefined);assert.ok(!JSON.stringify(items).includes("Allow"));
  items[1].click();assert.deepEqual(calls,[{kind:"approval",botId:"b1",threadId:"t1",messageId:"m1"}]);
  // quick without a request id is never answerable
  assert.equal(traySummaryValue({needsYou:1,items:[{...approval(1),requestId:undefined}]}).items[0].quick,false);
  assert.equal(traySummaryValue({needsYou:"3",items:[]}),null);
});
test("count, macOS title and tooltip; dotted icon elsewhere; zero is plain",()=>{
  assert.deepEqual(trayPresentation(3,"darwin"),{attention:true,title:" 3",tooltip:"Murage: 3 need you"});
  assert.deepEqual(trayPresentation(1,"win32"),{attention:true,title:"",tooltip:"Murage: 1 needs you"});
  assert.deepEqual(trayPresentation(0,"linux"),{attention:false,title:"",tooltip:"Murage"});
  assert.deepEqual(trayPresentation(undefined,"darwin"),{attention:false,title:"",tooltip:"Murage"});
  assert.equal(trayPresentation(250,"darwin").title," 99+");
});
test("working now is hidden when nothing runs and lists Bot · doing · elapsed otherwise",()=>{
  assert.ok(!menuOf(summaryOf([])).labels.includes("Working now"));
  const {items,labels,calls}=menuOf(summaryOf([],{working:[{botId:"b2",botName:"Zed",threadId:"t2",doing:"reading a file",startedAt:10_000-125_000}]}));
  const index=labels.indexOf("Working now");assert.ok(index>0);
  assert.equal(items[index+1].label,"Zed · reading a file · 2 min");items[index+1].click();
  assert.deepEqual(calls,[{kind:"conversation",botId:"b2",threadId:"t2"}]);
  assert.equal(elapsedLabel(0,3_900_000),"1 h 5 min");
});
test("New message to lists the Chief first and caps with More in Murage",()=>{
  const {items,calls}=menuOf(summaryOf([],{bots:[{id:"c",name:"Sable",chief:true},{id:"a",name:"Amy",chief:false}],moreBots:true}));
  const compose=items.find(item=>item.label==="New message to…");
  assert.deepEqual(compose.submenu.map(item=>item.type==="separator"?"---":item.label),["Sable","---","Amy","---","More in Murage"]);
  compose.submenu[0].click();assert.deepEqual(calls,[{kind:"compose",botId:"c"}]);
  assert.ok(menuOf(summaryOf([]),{checkForUpdates:()=>{}}).labels.includes("Check for updates"));
});
test("Allow re-reads the card, answers through the app's respond route, then refreshes the menu",async()=>{
  const f=fixture("darwin");const requests=[];let waiting=[approval(1)],presented=[];
  f.options.harness={get:async route=>{requests.push(["GET",route]);return summaryOf(waiting);},post:async(route,body)=>{requests.push(["POST",route,body]);waiting=[];return {ok:true,outcome:"allowed-once"};}};
  f.options.presentTray=(_tray,view)=>presented.push(view);
  await f.lifecycle.start();
  assert.equal(presented.at(-1).title," 1");
  const item=f.menu().find(entry=>entry.label?.startsWith("Ember"));
  item.submenu.find(entry=>entry.label==="Allow once").click();
  for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(requests.filter(([method])=>method==="POST"),[["POST","/api/threads/t1/respond",{requestId:"r1",behavior:"allow"}]]);
  assert.equal(presented.at(-1).title,"");assert.ok(!f.menu().some(entry=>entry.label?.startsWith("Needs you")));
  f.lifecycle.dispose();
});
test("Allow on a card that stopped being quick answers nothing and opens the card instead",async()=>{
  const f=fixture();const posts=[];let quick=true;const opened=[];
  f.options.harness={get:async()=>summaryOf([approval(1,{quick})]),post:async(...args)=>{posts.push(args);return {ok:true};}};
  f.options.openTarget=target=>opened.push(target);
  await f.lifecycle.start();quick=false;
  f.menu()[1].submenu.find(entry=>entry.label==="Allow once").click();
  for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(posts.length,0);assert.deepEqual(opened,[{kind:"approval",botId:"b1",threadId:"t1",messageId:"m1"}]);
  assert.ok(f.events.some(event=>/changed/.test(event)));f.lifecycle.dispose();
});
test("the tray reads the Inbox on a change notice, with a slow fallback, not every 5 s",async()=>{
  const f=fixture();let reads=0,notify=null,stopped=0,tick=null,clock=1_000_000;
  const options={...f.options,now:()=>clock,harness:{get:async()=>{reads++;return {needsYou:0,items:[]};},post:async()=>({})},
    watch:cb=>{notify=cb;return()=>{stopped++;};},setInterval:fn=>{tick=fn;return {unref(){}};}};
  const lifecycle=createBackgroundLifecycle(options);await lifecycle.start();
  assert.equal(reads,1,"one read at start");
  for(let i=0;i<10;i++){clock+=5000;tick();await new Promise(resolve=>setImmediate(resolve));}
  assert.equal(reads,1,"ten 5 s beats with no notice read nothing");
  notify({});await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,2,"a change notice reads once");
  clock+=61_000;tick();await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,3,"the 60 s fallback reads once");
  notify({scale:2});await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,4);
  clock+=61_000;tick();await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,4,"a backed-off server doubles the fallback");
  clock+=61_000;tick();await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,5);
  lifecycle.dispose();assert.equal(stopped,1);
});
test("a change notice that lands while a tray read is in flight is not lost",async()=>{
  const f=fixture();let reads=0,notify=null,tick=null,clock=1_000_000,hold=null;
  const options={...f.options,now:()=>clock,
    harness:{get:async()=>{reads++;if(reads===2)await new Promise(resolve=>{hold=resolve;});return {needsYou:0,items:[]};},post:async()=>({})},
    watch:cb=>{notify=cb;return()=>{};},setInterval:fn=>{tick=fn;return {unref(){}};}};
  const lifecycle=createBackgroundLifecycle(options);await lifecycle.start();
  notify({});await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,2,"the notice starts a read");
  // The server writes again and says so while that read is still out: the
  // read may have been answered before the write, so it cannot count as fresh.
  notify({});await new Promise(resolve=>setImmediate(resolve));
  hold();for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
  clock+=5000;tick();for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(reads,3,"the next beat reads again rather than waiting a minute");
  lifecycle.dispose();
});

for(const platform of ["win32","linux"])test(`A1 ${platform} inherits close to tray, explains once, opens and quits`,async()=>{
  for(const stored of [{},{closeExplained:true}]){
    const f=fixture(platform,stored);
    await f.lifecycle.start();
    for(let i=0;i<2;i++){
      let prevented=false;
      f.lifecycle.handleClose({preventDefault(){prevented=true;}});
      await f.lifecycle.settledClose();
      assert.deepEqual([prevented,f.visible(),f.lifecycle.keepAliveWithoutWindows()],[true,false,true]);
      f.menu().find(item=>item.label==="Open Murage").click();
      assert.equal(f.visible(),true);
    }
    assert.equal(f.events.filter(event=>event==="explain").length,stored.closeExplained?0:1);
    assert.equal(f.stored().keepRunning,undefined);
    f.menu().find(item=>item.label==="Quit Murage").click();
    assert.equal(f.events.at(-1),"quit");
    assert.equal(f.lifecycle.keepAliveWithoutWindows(),false);
    f.lifecycle.dispose();
  }
  const off=fixture(platform,{keepRunning:false});await off.lifecycle.start();
  assert.equal(off.lifecycle.handleClose({preventDefault(){assert.fail();}}),false);
  assert.equal(off.lifecycle.status().defaultInherited,false);off.lifecycle.dispose();
});

const phones=count=>({enabled:true,devices:Array.from({length:count},()=>({id:"phone"}))});
for(const event of ["routine","phone"])for(const idle of [false,true])test(`A2 first ${event} registers once and Undo survives close and restart${idle?" after last deletion":""}`,async()=>{
  const f=fixture("win32",idle?{}:{loginChoice:"fresh"});let routine="none";
  f.options.automationStatus=async()=>({paused:false,startupRoutine:routine,freshInstall:idle,hasRoutines:routine!=="none"});
  await f.lifecycle.start();
  f.lifecycle.observePhones?.(phones(0));
  assert.deepEqual(f.events,idle?["save"]:[]);
  if(event==="routine")routine="enabled";else f.lifecycle.observePhones?.(phones(1));
  await f.lifecycle.refresh();
  assert.equal(f.lifecycle.status().login.openAtLogin,true);
  assert.equal(f.lifecycle.status().loginNotice,"enabled");
  if(idle){routine="none";f.lifecycle.observePhones(phones(0));}
  await f.lifecycle.refresh();assert.equal(f.lifecycle.status().login.openAtLogin,true);
  assert.equal(f.lifecycle.status().loginUnused,idle);assert.equal(f.lifecycle.status().loginNotice,idle?undefined:"enabled");
  assert.deepEqual(f.events.filter(x=>x==="login"),["login"]);
  await f.lifecycle.update({startAtLogin:false});
  assert.equal(f.lifecycle.status().login.openAtLogin,false);
  await f.lifecycle.update({keepRunning:true});
  f.lifecycle.handleClose({preventDefault(){}});await f.lifecycle.settledClose();
  f.lifecycle.dispose();
  const next=fixture("win32",f.stored());
  if(idle)routine="enabled";next.options.automationStatus=f.options.automationStatus;
  await next.lifecycle.start();next.lifecycle.observePhones?.(phones(0));next.lifecycle.observePhones?.(phones(1));await next.lifecycle.refresh();
  assert.equal(next.lifecycle.status().loginNotice,undefined);
  assert.ok(!next.events.includes("login"));next.lifecycle.dispose();
});

for(const event of ["routine","phone"])test(`A2 existing ${event} offers once without changing sign-in`,async()=>{
  const f=fixture("linux");
  f.options.automationStatus=async()=>({paused:false,startupRoutine:event==="routine"?"existing":"none"});
  await f.lifecycle.start();if(event==="phone")f.lifecycle.observePhones?.(phones(1));
  await f.lifecycle.refresh();
  assert.equal(f.lifecycle.status().loginNotice,"offer");
  assert.ok(!f.events.includes("login"));f.lifecycle.dispose();
  const next=fixture("linux",f.stored());next.options.automationStatus=f.options.automationStatus;
  await next.lifecycle.start();next.lifecycle.observePhones?.(phones(1));await next.lifecycle.refresh();
  assert.equal(next.lifecycle.status().loginNotice,undefined);
  assert.ok(!next.events.includes("login"));next.lifecycle.dispose();
});

test("A2 explicit off before any routine survives another preference write",async()=>{
  const f=fixture();await f.lifecycle.start();
  await f.lifecycle.update({startAtLogin:false});await f.lifecycle.update({keepRunning:false});
  assert.equal(f.stored().loginChoice,"off");
  const next=fixture("linux",f.stored());
  next.options.automationStatus=async()=>({paused:false,startupRoutine:"enabled"});
  await next.lifecycle.start();assert.equal(next.lifecycle.status().login.openAtLogin,false);
  assert.equal(next.lifecycle.status().loginNotice,undefined);next.lifecycle.dispose();f.lifecycle.dispose();
});

test("A1 first close gives one line without a choice",async()=>{
  const {readFileSync}=await import("node:fs");
  const source=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const explain=source.slice(source.indexOf("explainClose:"),source.indexOf("automationStatus:",source.indexOf("explainClose:")));
  const calls=[];
  const dialog={showMessageBox:async(_win,options)=>{calls.push(options);return {response:0};}};
  const f=fixture("linux",{keepRunning:true});
  f.options.explainClose=new Function("dialog","closeMessage",`return ({${explain}}).explainClose;`)(dialog,()=>"Murage keeps running.");
  await f.lifecycle.start();f.lifecycle.handleClose({preventDefault(){}});await f.lifecycle.settledClose();
  assert.equal(calls.length,1);
  assert.match(calls[0].message,/keeps .*running/i);
  assert.deepEqual([calls[0].detail,calls[0].buttons?.length??1],[undefined,1]);f.lifecycle.dispose();
});

test("A2 a late phone baseline, quit and failed persistence cannot race an automatic write",async()=>{
  for(const stop of ["existing","quit","disk"]){
    const f=fixture();
    const lifecycle=createBackgroundLifecycle({...f.options,expectPhones:true,
      automationStatus:async()=>({paused:false,startupRoutine:"enabled",freshInstall:true}),
      savePreferences:value=>{if(stop==="disk")throw Error("disk");f.options.savePreferences(value);}});
    await lifecycle.start();
    assert.ok(!f.events.includes("login"));
    if(stop==="quit")lifecycle.beginQuit();
    lifecycle.observePhones(phones(stop==="existing"?1:0));await lifecycle.refresh();
    assert.ok(!f.events.includes("login"));
    if(stop==="existing")assert.equal(lifecycle.status().loginNotice,"offer");
    if(stop==="disk")assert.ok(f.events.includes("disk"));
    lifecycle.dispose();
  }
});

test("A2 approval, declined writes and dismissal never loop or claim a confirmed login",async()=>{
  for(const approval of [true,false]){
    const f=fixture("darwin");let writes=0;
    f.options.automationStatus=async()=>({paused:false,startupRoutine:"enabled",freshInstall:true});
    f.options.login={read:()=>({supported:true,openAtLogin:false,requiresApproval:approval&&writes>0}),write:()=>{writes++;}};
    await f.lifecycle.start();await f.lifecycle.refresh();
    assert.equal(f.lifecycle.status().loginNotice,approval?"approval":"failed");
    await f.lifecycle.update({dismissLoginNotice:true});await f.lifecycle.refresh();
    assert.equal(f.lifecycle.status().loginNotice,undefined);assert.equal(writes,1);
    f.lifecycle.dispose();
  }
});

for(const failure of [null,{enabled:true,error:"unavailable",devices:[]}])test(`A2 remembered phone ${failure?"error":"failed start"} lets the first routine register`,async()=>{
  const f=fixture();let startupRoutine="none";
  const lifecycle=createBackgroundLifecycle({...f.options,expectPhones:true,automationStatus:async()=>({paused:false,startupRoutine,freshInstall:true,hasRoutines:startupRoutine!=="none"})});
  await lifecycle.start();
  lifecycle.observePhones(failure);
  startupRoutine="enabled";await lifecycle.refresh();
  assert.equal(lifecycle.status().login.openAtLogin,true);
  startupRoutine="none";await lifecycle.refresh();
  assert.equal(lifecycle.status().login.openAtLogin,true);
  assert.equal(lifecycle.status().loginUnused,false);
  lifecycle.observePhones(phones(0));await lifecycle.refresh();
  assert.equal(lifecycle.status().login.openAtLogin,true);assert.equal(lifecycle.status().loginUnused,true);
  lifecycle.dispose();
});

test("A2 fresh eligibility lasts until the first routine on a later launch",async()=>{
  const f=fixture("linux");
  f.options.automationStatus=async()=>({paused:false,startupRoutine:"none",freshInstall:true});
  await f.lifecycle.start();await f.lifecycle.update({keepRunning:false});f.lifecycle.dispose();
  const next=fixture("linux",f.stored());
  next.options.automationStatus=async()=>({paused:false,startupRoutine:"enabled",freshInstall:false});
  await next.lifecycle.start();
  assert.equal(next.lifecycle.status().login.openAtLogin,true);
  assert.equal(next.lifecycle.status().keepRunning,false);
  next.lifecycle.dispose();
});

test("A2 a manual choice supersedes automatic login and a failed routine read proves nothing",async()=>{
  const f=fixture();let startupRoutine="enabled";
  f.options.automationStatus=async()=>{if(!startupRoutine)throw Error("offline");return {paused:false,startupRoutine,freshInstall:true};};
  await f.lifecycle.start();assert.equal(f.lifecycle.status().login.openAtLogin,true);
  startupRoutine=undefined;await f.lifecycle.refresh();
  assert.equal(f.lifecycle.status().login.openAtLogin,true);
  await f.lifecycle.update({startAtLogin:true});
  startupRoutine="none";await f.lifecycle.refresh();
  assert.equal(f.lifecycle.status().login.openAtLogin,true);
  f.lifecycle.dispose();
});

test("A2 a thrown remembered companion launch releases the routine baseline",async()=>{
  const {createCompanionRestarter}=await import("./companion-restart.mjs");
  const {readFileSync}=await import("node:fs");
  const main=readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const launch=main.slice(main.indexOf("if (serverReady && companionEnabledAtRest())"),main.indexOf("const background=initializeBackgroundLifecycle()"));
  const f=fixture(),lifecycle=createBackgroundLifecycle({...f.options,expectPhones:true,
    automationStatus:async()=>({paused:false,startupRoutine:"enabled",freshInstall:true})});
  await lifecycle.start();
  assert.equal(lifecycle.status().login.openAtLogin,false);
  const restarter=createCompanionRestarter({start:async()=>{throw Error("unavailable");},shuttingDown:()=>false});
  new Function("companionRestarter","backgroundLifecycle","serverReady","companionEnabledAtRest",launch)(restarter,lifecycle,true,()=>true);
  await new Promise(resolve=>setImmediate(resolve));await lifecycle.refresh();
  assert.equal(lifecycle.status().login.openAtLogin,true);
  lifecycle.dispose();
});

test("A2 a remaining disabled routine keeps login and a refused removal is reported",async()=>{
  const f=fixture();let hasRoutines=true;
  f.options.automationStatus=async()=>({paused:false,startupRoutine:"none",hasRoutines,freshInstall:true});
  await f.lifecycle.start();f.lifecycle.observePhones(phones(0));f.lifecycle.observePhones(phones(1));
  await f.lifecycle.refresh();f.lifecycle.observePhones(phones(0));await f.lifecycle.refresh();
  assert.equal(f.lifecycle.status().login.openAtLogin,true);
  assert.equal(f.lifecycle.status().loginUnused,false);
  let attempts=0;f.options.login.write=()=>{attempts++;};hasRoutines=false;
  await f.lifecycle.refresh();await f.lifecycle.refresh();
  assert.equal(attempts,0);assert.equal(f.lifecycle.status().loginUnused,true);
  await assert.rejects(f.lifecycle.update({startAtLogin:false}),/did not confirm/);
  assert.equal(f.lifecycle.status().loginNotice,"failed");
  assert.equal(attempts,1);
  f.lifecycle.dispose();
});

test("F29 staying awake for work is on by default, saved only when switched off, and kept by other changes",async()=>{
  const f=fixture();await f.lifecycle.start();
  assert.equal(f.lifecycle.status().awakeForWork,true);
  const saved=[];const on=createBackgroundLifecycle({...f.options,savePreferences:value=>saved.push(value)});
  await on.start();
  await on.update({awakeForWork:false});assert.equal(on.status().awakeForWork,false);
  await on.update({keepRunning:true});
  assert.equal(saved.at(-1).awakeForWork,false);
  const next=createBackgroundLifecycle({...f.options,loadPreferences:()=>saved.at(-1)});
  assert.equal(next.status().awakeForWork,false);
  await on.update({awakeForWork:true});assert.equal("awakeForWork" in saved.at(-1),false);
  f.lifecycle.dispose();on.dispose();
});
