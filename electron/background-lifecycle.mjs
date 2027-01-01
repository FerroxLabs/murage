/** Main-process background policy. Native effects are injected so tests never
 * modify the owner's OS login settings or borrow an existing app window. */
export function backgroundPreferences(value, platform) {
  return {
    keepRunning: typeof value?.keepRunning === "boolean" ? value.keepRunning : ["darwin","win32","linux"].includes(platform),
    explicit: typeof value?.keepRunning === "boolean",
    closeExplained: value?.closeExplained === true,
    awakeForWork: value?.awakeForWork !== false,
    loginChoice: value?.loginChoice ?? (typeof value?.startAtLogin==="boolean"?"system":undefined),
  };
}

/** Optional panel seam: trayPanel is createTrayPanel(...), trayPanelOn reads
 * the device's tray preference. createTray still attaches its passed click
 * callback. With a panel, setTrayMenu(tray, items, {manual:true}) must build
 * and RETURN a native Menu without attaching it; without manual it attaches
 * the menu as before. This keeps Electron's Menu dependency in the caller. */
export function createBackgroundLifecycle(options) {
  let preferences=backgroundPreferences(options.loadPreferences(),options.platform);
  const save=patch=>{
    const next={...preferences,...patch};
    options.savePreferences({...(next.explicit?{keepRunning:next.keepRunning}:{}),closeExplained:next.closeExplained,...(next.awakeForWork?{}:{awakeForWork:false}),loginChoice:next.loginChoice});
    preferences=next;
  };
  let loginNotice,automation,phone=options.expectPhones?"pending":undefined;
  let tray=null,trayAvailable=false,quitting=false,suspended=false,automationsPaused=null,closePending=null,monitor=null;
  let probing=false,disposed=false;
  // The tray's Inbox summary is re-read when the server says the Inbox changed (options.watch), with a slow
  // fallback in case a notice was missed; the probe and automation status keep their own 5 s beat.
  let summaryDirty=true,summaryAt=0,pollScale=1,stopWatch=null,changes=0;
  const FALLBACK_MS=60000;
  const alive=()=>{const win=options.window();return win&&!win.isDestroyed()?win:null;};
  const canReopen=()=>trayAvailable||options.dockAvailable?.()===true;
  const shuttingDown=()=>quitting||options.isQuitting?.()===true;
  const loginState=()=>{
    try{return options.login.read();}catch{return {supported:false,entryExists:true,openAtLogin:false,reason:"Sign-in settings could not be read."};}
  };
  const status=()=>{
    const login=loginState();
    const loginUnused=automation?.hasRoutines===false&&(!phone||phone==="empty")&&!(preferences.loginChoice==="on"&&login.requiresApproval);
    if(loginUnused&&loginNotice!=="failed")loginNotice=undefined;
    if((loginNotice==="enabled"&&!login.openAtLogin)||(loginNotice==="approval"&&!login.requiresApproval))loginNotice=undefined;
    return {platform:options.platform,keepRunning:preferences.keepRunning,defaultInherited:!preferences.explicit,awakeForWork:preferences.awakeForWork,configurable:options.preferencesWritable?.()!==false,trayAvailable,canKeepRunning:canReopen(),
    effectiveKeepRunning:preferences.keepRunning&&canReopen()&&!shuttingDown(),windowVisible:alive()?.isVisible()===true,
    suspended,quitting:shuttingDown(),automationsPaused,login,loginNotice,loginUnused,loginUndecided:preferences.loginChoice==="fresh"};
  };
  const notify=()=>options.onChange?.(status());
  const notifyClosing=win=>options.onChange?.({...status(),windowClosing:true},win);
  const report=error=>options.onError?.(error instanceof Error?error:new Error(String(error)));
  const writeLogin=async(value,automatic=false)=>{
    if(await options.login.write(value,automatic)===false)return;
    const actual=loginState();
    if(!actual.supported||actual.openAtLogin!==value&&!(value&&actual.requiresApproval))throw new Error("The operating system did not confirm the sign-in setting.");
    if(automatic)loginNotice=actual.requiresApproval?"approval":"enabled";
  };
  const considerLogin=async()=>{
    const choice=preferences.loginChoice;
    if(disposed||shuttingDown()||(choice&&choice!=="fresh")||options.preferencesWritable?.()===false)return;
    const routine=automation?.startupRoutine,login=loginState();
    if(login.entryExists||login.openAtLogin||login.requiresApproval){save({loginChoice:"system"});return;}
    if(!login.supported)return;
    // Older versions left no preference when the owner switched login off.
    const fresh=choice==="fresh"||automation?.freshInstall===true;
    const firstEnable=routine==="enabled"||routine==="none"&&phone==="paired";
    if(routine==="existing"||phone==="existing"||firstEnable&&!fresh){
      save({loginChoice:"offered"});loginNotice="offer";return;
    }
    if(phone==="pending"||!firstEnable){
      if(!choice&&fresh)save({loginChoice:"fresh"});
      return;
    }
    // Record the attempt before touching the OS. A crash or an external disable must never re-register it.
    save({loginChoice:"auto"});
    try{await writeLogin(true,true);}catch(error){loginNotice="failed";report(error);}
  };
  const open=()=>{options.openWindow();notify();};
  const panelOn=()=>Boolean(options.trayPanel)&&options.trayPanelOn?.()===true;
  const trayClick=(_event,bounds)=>{if(panelOn())void Promise.resolve(options.trayPanel.toggle(bounds)).catch(report);else open();};
  let panelMenu=null;
  const trayRightClick=()=>{if(panelOn())tray?.popUpContextMenu(panelMenu??undefined);};
  let summary=null;
  const openTarget=target=>{open();options.openTarget?.(target);};
  const openNeedsYou=()=>{open();options.openInbox();};
  const setPaused=async paused=>{
    const result=await options.setAutomationsPaused(paused);
    automationsPaused=result.paused;refreshMenu();notify();
    return result;
  };
  const newChiefTask=async()=>{
    open();
    // Read on demand too: a cold launch can precede the tray's first summary.
    const current=traySummaryValue(await options.harness.get("/api/desktop/tray"));
    const chief=current?.bots.find(bot=>bot.chief);
    if(chief)options.openTarget?.({kind:"compose",botId:chief.id});
  };
  const answer=async(item,behavior)=>{
    // Re-read first: the card must still be waiting, still the same request
    // and still one the menu may answer. The answer then goes through the
    // same route and checks as the app's own Allow and Deny buttons.
    const current=await options.harness.get("/api/desktop/tray");
    const live=current?.items?.find(entry=>entry.messageId===item.messageId&&entry.threadId===item.threadId);
    if(!live||!live.quick||live.requestId!==item.requestId)throw new Error("That approval changed. Open it in Murage to answer.");
    await options.harness.post(`/api/threads/${encodeURIComponent(item.threadId)}/respond`,{requestId:item.requestId,behavior});
  };
  const decide=(item,behavior)=>()=>void answer(item,behavior).catch(error=>{report(error);openTarget({kind:"approval",botId:item.botId,threadId:item.threadId,messageId:item.messageId});}).finally(()=>void refresh().catch(report));
  const menu=()=>trayMenu({summary,automationsPaused,now:(options.now??Date.now)(),
    openQuickPanel:options.platform==="linux"&&panelOn()?()=>void Promise.resolve(options.trayPanel.show()).catch(report):null,
    open,openInbox:openNeedsYou,openTarget,decide,
    togglePause:()=>{
      const paused=!automationsPaused;
      void setPaused(paused).catch(report);
    },
    checkForUpdates:options.checkForUpdates?()=>{open();options.checkForUpdates();}:null,
    quit:()=>{quitting=true;options.quit();}});
  const refreshMenu=()=>{if(!tray||tray.isDestroyed())return;
    // The opt-in adapter builds and returns a native Menu without attaching it
    // when manual is true. Mac left click must not trigger its context menu.
    if(panelOn()&&options.platform!=="linux"){
      panelMenu=options.setTrayMenu(tray,menu(),{manual:true});tray.setContextMenu?.(null);
    }else{panelMenu=null;options.setTrayMenu(tray,menu());}
    if(!panelOn())options.trayPanel?.hide();
    try{options.presentTray?.(tray,trayPresentation(summary?.needsYou,options.platform));}catch(error){report(error);}};
  const refresh=async(readSummary=true)=>{
    if(probing)return;probing=true;
    try{
      const candidate=tray;
      const available=Boolean(candidate&&!candidate.isDestroyed()&&await Promise.resolve().then(()=>options.probeTray(candidate)).catch(()=>false));
      if(disposed)return;
      trayAvailable=available&&tray===candidate&&!candidate.isDestroyed();
      if(!canReopen()&&alive()&&!alive().isVisible()&&!shuttingDown())open();
      try{automation=await options.automationStatus();automationsPaused=automation.paused;}catch{automation=undefined;automationsPaused=null;}
      if(disposed||shuttingDown())return;
      try{await considerLogin();}catch(error){report(error);}
      // A failed read shows nothing rather than a stale count.
      // A notice that lands while this read is out may describe a write the read
      // missed, so the summary stays dirty for the next beat.
      if(options.harness&&readSummary){const seen=changes;try{summary=traySummaryValue(await options.harness.get("/api/desktop/tray"));}catch{summary=null;}summaryAt=(options.now??Date.now)();summaryDirty=changes!==seen;}
      refreshMenu();notify();
    }finally{probing=false;}
  };
  return {
    status,open,openNeedsYou,newChiefTask,pauseAutomations:()=>setPaused(true),resumeAutomations:()=>setPaused(false),
    observePhones(state){
      if(disposed||shuttingDown())return;
      const previous=phone;
      if(!state?.enabled||state.error||!Array.isArray(state.devices)){
        // A failed launch releases a waiting routine but cannot prove an unpair.
        if(phone!=="pending")return;
        phone="unknown";
      }else if(!state.devices.some(device=>device?.id&&!device.removalPending))phone="empty";
      else if(phone!=="paired")phone=phone==="empty"?"paired":"existing";
      if(phone!==previous)void considerLogin().then(notify,report);
    },
    async start(){
      disposed=false;
      try{tray=options.createTray(options.trayPanel?trayClick:open);if(options.trayPanel)tray.on?.("right-click",trayRightClick);refreshMenu();}catch(error){tray=null;report(error);}
      await refresh();
      if(disposed)return status();
      try{stopWatch=options.watch?.(change=>{summaryDirty=true;changes++;if(Number.isFinite(change?.scale)&&change.scale>=1)pollScale=change.scale;void refresh().catch(report);})??null;}catch(error){stopWatch=null;report(error);}
      monitor=(options.setInterval??setInterval)(()=>{
        options.refreshPhones?.();
        void refresh(!stopWatch||summaryDirty||(options.now??Date.now)()-summaryAt>=FALLBACK_MS*pollScale).catch(report);
      },5000);monitor?.unref?.();
      return status();
    },
    refresh,
    summary:()=>summary,
    async update(patch){
      if(shuttingDown())throw new Error("Murage is closing. Startup settings were not changed.");
      const entries=patch&&typeof patch==="object"&&!Array.isArray(patch)?Object.entries(patch):[];
      if(entries.length!==1||!["keepRunning","startAtLogin","dismissLoginNotice","awakeForWork"].includes(entries[0][0])||typeof entries[0][1]!=="boolean")throw new Error("Change one startup setting at a time.");
      const [key,value]=entries[0];
      if(key==="dismissLoginNotice"){
        if(value)loginNotice=undefined;
      }else if(key==="awakeForWork"){
        if(options.preferencesWritable?.()===false)throw new Error("Open the installed Murage app to change startup preferences.");
        save({awakeForWork:value});
      }else if(key==="keepRunning"){
        if(options.preferencesWritable?.()===false)throw new Error("Open the installed Murage app to change startup preferences.");
        if(value&&!canReopen())throw new Error("No working tray or Dock entry is available. Keep the window open to use Murage.");
        save({keepRunning:value,explicit:true});
        if(!value&&alive()&&!alive().isVisible())open();
      }else{
        if(!loginState().supported)throw new Error(loginState().reason??"Sign-in startup is unavailable for this installation.");
        if(options.savePreferences)save({loginChoice:value?"on":"off"});
        try{await writeLogin(value);loginNotice=undefined;}
        catch(error){loginNotice="failed";notify();throw error;}
      }
      notify();return status();
    },
    shouldStartQuietly(){return preferences.keepRunning&&trayAvailable&&!shuttingDown()&&options.serviceReady?.()!==false;},
    notifyClosing,
    handleClose(event){
      if(shuttingDown()||!preferences.keepRunning||!canReopen())return false;
      event.preventDefault();
      notifyClosing(alive());
      if(closePending)return true;
      closePending=(async()=>{
        if(!preferences.closeExplained){
          await options.explainClose(alive());
          if(shuttingDown())return;
          save({closeExplained:true});
        }
        if(shuttingDown())return;
        if(preferences.keepRunning&&canReopen())alive()?.hide();else open();
        notify();
      })().catch(error=>{open();report(error);}).finally(()=>{closePending=null;});
      return true;
    },
    settledClose(){return closePending??Promise.resolve();},
    keepAliveWithoutWindows(){return preferences.keepRunning&&canReopen()&&!shuttingDown();},
    beginQuit(){quitting=true;notify();},
    setSuspended(value){suspended=value;notify();if(!value)void refresh().catch(report);},
    dispose(){disposed=true;try{stopWatch?.();}catch{}stopWatch=null;if(monitor)(options.clearInterval??clearInterval)(monitor);monitor=null;options.trayPanel?.destroy();if(tray&&!tray.isDestroyed()){tray.removeListener?.("right-click",trayRightClick);tray.destroy();}tray=null;trayAvailable=false;panelMenu=null;},
  };
}

const MENU_LABEL_MAX=44;
const clip=(text,max=MENU_LABEL_MAX)=>{const value=String(text??"").replace(/\s+/g," ").trim();return value.length>max?`${value.slice(0,max-1).trimEnd()}…`:value;};
/** Only the shape the menu reads; anything else is treated as no data. */
export function traySummaryValue(value){
  if(!value||typeof value!=="object"||!Number.isSafeInteger(value.needsYou)||value.needsYou<0||!Array.isArray(value.items))return null;
  const text=entry=>typeof entry==="string"?entry:"";
  return {needsYou:value.needsYou,
    items:value.items.filter(item=>item&&typeof item.threadId==="string"&&typeof item.messageId==="string").map(item=>({botId:typeof item.botId==="string"?item.botId:undefined,botName:text(item.botName)||"Murage",summary:text(item.summary),threadId:item.threadId,messageId:item.messageId,requestId:typeof item.requestId==="string"?item.requestId:undefined,reconnectIncidentId:typeof item.reconnectIncidentId==="string"?item.reconnectIncidentId:undefined,quick:!item.reconnectIncidentId&&item.quick===true&&typeof item.requestId==="string"})),
    working:(Array.isArray(value.working)?value.working:[]).filter(item=>item&&typeof item.botId==="string"&&typeof item.threadId==="string").map(item=>({botId:item.botId,botName:text(item.botName),threadId:item.threadId,doing:text(item.doing)||"Working",startedAt:Number.isFinite(item.startedAt)?item.startedAt:undefined})),
    bots:(Array.isArray(value.bots)?value.bots:[]).filter(bot=>bot&&typeof bot.id==="string").map(bot=>({id:bot.id,name:text(bot.name),chief:bot.chief===true})),
    moreBots:value.moreBots===true};
}
/** Count on the tray itself: a title beside the macOS template glyph (which
 * cannot be coloured), the dotted icon on Windows and Linux. */
export function trayPresentation(count,platform){
  const n=Number.isSafeInteger(count)&&count>0?count:0;
  return {attention:n>0,title:platform==="darwin"&&n>0?` ${n>99?"99+":n}`:"",tooltip:n>0?`Murage: ${n} need${n===1?"s":""} you`:"Murage"};
}
export function elapsedLabel(startedAt,now){
  if(!Number.isFinite(startedAt))return "";
  const seconds=Math.max(0,Math.round((now-startedAt)/1000));
  if(seconds<60)return `${seconds} s`;
  const minutes=Math.floor(seconds/60);
  if(minutes<60)return `${minutes} min`;
  return `${Math.floor(minutes/60)} h ${minutes%60} min`;
}
/** The tray menu, top to bottom: what needs the owner, what is running,
 * who to write to, then the app itself. Plain words; no em dashes. */
export function trayMenu({summary,automationsPaused,now,open,openInbox,openTarget,decide,togglePause,checkForUpdates,quit,openQuickPanel}){
  const items=[];
  if(openQuickPanel)items.push({label:"Open quick panel",click:openQuickPanel});
  const count=summary?.needsYou??0;
  if(count>0){
    items.push({label:`Needs you  ${count}`,enabled:false});
    for(const item of summary.items){
      const label=clip(`${item.botName} · ${item.summary||"Waiting on you"}`);
      const target=item.reconnectIncidentId?{kind:"connector",botId:item.botId,threadId:item.threadId,reconnectIncidentId:item.reconnectIncidentId}:{kind:"approval",botId:item.botId,threadId:item.threadId,messageId:item.messageId};
      // Stop-line, keys and secrets, and anything else the server marks as
      // needing the full card are opened, never answered from here.
      if(item.quick)items.push({label,submenu:[
        {label:clip(item.summary,240),enabled:false},{type:"separator"},
        {label:"Open",click:()=>openTarget(target)},
        {label:"Allow once",click:decide(item,"allow")},
        {label:"Deny",click:decide(item,"deny")},
      ]});
      else items.push({label,click:()=>openTarget(target)});
    }
  }
  items.push({label:"See all in Inbox",click:openInbox},{type:"separator"});
  if(summary?.working?.length){
    items.push({label:"Working now",enabled:false});
    for(const run of summary.working)items.push({label:clip([run.botName,run.doing,elapsedLabel(run.startedAt,now)].filter(Boolean).join(" · "),60),click:()=>openTarget({kind:"conversation",botId:run.botId,threadId:run.threadId})});
    items.push({type:"separator"});
  }
  if(summary?.bots?.length){
    const bots=summary.bots.map(bot=>({label:clip(bot.name,40),click:()=>openTarget({kind:"compose",botId:bot.id})}));
    if(summary.bots[0].chief&&bots.length>1)bots.splice(1,0,{type:"separator"});
    if(summary.moreBots)bots.push({type:"separator"},{label:"More in Murage",click:open});
    items.push({label:"New message to…",submenu:bots});
  }
  items.push({label:"Open Murage",click:open},{type:"separator"},
    {label:automationsPaused===null?"Pause automations (unavailable)":automationsPaused?"Resume automations":"Pause automations",enabled:automationsPaused!==null,click:togglePause},
    ...(checkForUpdates?[{label:"Check for updates",click:checkForUpdates}]:[]),
    {type:"separator"},
    {label:"Quit Murage",click:quit});
  return items;
}

/** Electron exposes no Linux tray bounds. Require a live registered host;
 * missing gdbus/session support degrades to keeping the window visible. */
export function linuxTrayHostAvailable(execFile){
  return new Promise(resolve=>execFile("/usr/bin/gdbus",["call","--session","--dest","org.kde.StatusNotifierWatcher","--object-path","/StatusNotifierWatcher","--method","org.freedesktop.DBus.Properties.Get","org.kde.StatusNotifierWatcher","IsStatusNotifierHostRegistered"],{timeout:1500,windowsHide:true},(error,stdout)=>resolve(!error&&/\btrue\b/.test(String(stdout)))));
}
