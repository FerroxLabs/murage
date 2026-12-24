// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
// SR09 witnesses through the booted server and the real Pi driver with its fake CLI, plus one Codex GUARD row on the real Codex driver
// (harness from nativecrash-lls-stopord-codex-1019.test.ts: lease capture and a refusal arm; the engine and every fence are production).
let fixture: VerificationServer, headers: Record<string, string>;
const dir = dirname(fileURLToPath(import.meta.url));
const DOOR_TOKEN = "d".repeat(64);
/** A forwarded request with no owner proof (memory-off-room-session-api.test.ts): its words are "unproven", a non-owner audience. */
const remote = { "x-murage-companion": "1", "x-murage-door-token": DOOR_TOKEN };
const api = async (method: string, path: string, body?: unknown, extra?: Record<string, string>) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(extra ?? headers) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text(); let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* raw */ }
  return { status: response.status, body: parsed };
};
const jsonl = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const sse: any[] = []; const sseAbort = new AbortController();

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: DOOR_TOKEN }, instrumentationSource: `
    process.env.NODE_ENV='test'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;
    await import(${JSON.stringify(pathToFileURL(join(dir, "testing/fake-engine-unwrapped-preload.mjs")).href)});
    const fs=await import('node:fs'), path=await import('node:path');
    const data=process.env.MURAGE_DATA_DIR, NL=String.fromCharCode(10);
    const leases=new Set(), mapSet=Map.prototype.set;
    Map.prototype.set=function(k,v){if(v&&typeof v==='object'&&typeof v.onLedgerRefused==='function'&&typeof v.attach==='function'&&typeof v.admissionNotLaunched==='function'&&!leases.has(v))leases.add(v);return mapSet.call(this,k,v);};
    const leaseArm=path.join(data,'lease-refuse-arm');
    setInterval(()=>{
      if(!fs.existsSync(leaseArm))return;const threadId=fs.readFileSync(leaseArm,'utf8');
      const lease=[...leases].find(l=>l.identity.threadId===threadId&&l.state==='open'&&!l.providerTurnId);
      if(!lease){fs.writeFileSync(path.join(data,'lease-seen.json'),JSON.stringify([...leases].map(l=>[l.identity.threadId===threadId,l.state,l.providerTurnId??null])));return;}fs.unlinkSync(leaseArm);
      fs.writeFileSync(path.join(data,'lease-refused.json'),JSON.stringify({generation:lease.identity.dispatchGeneration,providerTurnId:lease.providerTurnId}));
      lease.onLedgerRefused({state:'checking',reason:'not-built'});
    },20).unref();
    const { Store }=await import(${JSON.stringify(pathToFileURL(join(dir, "store.ts")).href)});
    const append=Store.prototype.appendMessage;
    const failArm=path.join(data,'append-fail-arm');
    Store.prototype.appendMessage=function(threadId,input,...rest){
      // SR09 (c): the next <count> bot rows written on the armed thread fail ({threadId,count,match}: match = a fragment of the row's
      // {text,tool} JSON, so a re-arm fails only that row), each failure logged to append-failed.jsonl, then writes go through
      const arm=input?.role==='bot'&&fs.existsSync(failArm)?JSON.parse(fs.readFileSync(failArm,'utf8')):null;
      const row=JSON.stringify({text:typeof input?.text==='string'?input.text:null,tool:input?.tool?.name??null});
      if(arm&&arm.threadId===threadId&&(!arm.match||row.includes(arm.match))){if(--arm.count>0)fs.writeFileSync(failArm,JSON.stringify(arm));else fs.unlinkSync(failArm);fs.appendFileSync(path.join(data,'append-failed.jsonl'),JSON.stringify({at:Date.now(),threadId,...JSON.parse(row)})+NL);throw new Error('SR09_WRITE_FAILED');}
      const out=append.call(this,threadId,input,...rest);
      fs.appendFileSync(path.join(data,'appends.jsonl'),JSON.stringify({at:Date.now(),threadId,role:input?.role,kind:input?.kind,text:typeof input?.text==='string'?input.text.slice(0,120):undefined,tool:input?.tool?.name?.slice(0,140),errorDetails:input?.tool?.errorDetails,memoryNote:input?.memoryNote})+NL);
      return out;
    };
    const { BUILT_IN_DRIVERS }=await import(${JSON.stringify(pathToFileURL(join(dir, "drivers/builtIn.ts")).href)});
    for(const kind of ['codex','piAgent','claudeAgent','museCode','antigravityAgent']){const codex=BUILT_IN_DRIVERS.find(d=>d.driverKind===kind), create=codex.create.bind(codex);
    const hold=(gate)=>new Promise(resolve=>{fs.writeFileSync(gate+'.waiting','');const poll=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(poll);resolve();}},5);});
    codex.create=async input=>{
      const instance=await create(input),LOG=input.environment.FAKE_STOPORD_LOG;let sessionAfterStop=false;
      if(!LOG)return instance;
      const ev=value=>fs.appendFileSync(LOG,JSON.stringify({at:Date.now(),...value})+NL);
      const send=instance.adapter.sendTurn.bind(instance.adapter);instance.adapter.sendTurn=async(t)=>{ev({ev:'send',prewarm:!!t.prewarm});
        // SR09 (c) no id: the first send is held at the adapter boundary, then fails before it writes anything to the engine (no id)
        const unlaunched=input.environment.FAKE_SR09_SEND_UNLAUNCHED;
        if(unlaunched&&!t.prewarm&&!fs.existsSync(unlaunched+'.used')){fs.writeFileSync(unlaunched+'.used','');await hold(unlaunched);ev({ev:'send-error',m:'unlaunched'});throw new Error('SR09_SEND_UNLAUNCHED');}
        // SR09c GUARD (other engines): the first send is held at the adapter boundary (the real driver has no turn, so its id-less stop
        // answers void), then hands back a late id without running the engine: the refused send has ended and its id is known
        const lateId=input.environment.FAKE_SR09_LATE_ID;
        if(lateId&&!t.prewarm&&!fs.existsSync(lateId+'.used')){fs.writeFileSync(lateId+'.used','');await hold(lateId);const turnId='sr09-late-'+Date.now();ev({ev:'sent',turnId});return {turnId};}
        try{const r=await send(t);ev({ev:'sent',turnId:r?.turnId});return r;}catch(e){ev({ev:'send-error',m:String(e?.message??e).slice(0,80)});throw e;}};
      instance.adapter.onEvent(event=>{if(event.type==='turn.completed'||event.type==='turn.started')ev({ev:event.type,stopReason:event.stopReason,ok:event.ok,turnId:event.turnId});});
      const interrupt=instance.adapter.interruptTurn.bind(instance.adapter);
      instance.adapter.interruptTurn=async(...args)=>{
        const withId=args[1]!==undefined, leaseHold=input.environment.FAKE_STOPORD_HOLD;
        ev({ev:'interrupt',withId});
        if(withId&&leaseHold&&!fs.existsSync(leaseHold)){await hold(leaseHold);ev({ev:'lease-release'});}
        // SR09 controls: the id-less stop answers that it could not confirm (never, or only the first time), at the adapter boundary
        const noIdStop=input.environment.FAKE_SR09_NOID_STOP;
        // sr09codexstuck (W3): while <path> exists the id-less stop throws Codex's own answer for a process of the thread that would not
        // stop (codex.ts interruptTurn: closeRetained / retryStuck false -> throw); the stuck process itself is not modelled
        const stuckF=input.environment.FAKE_SR09_STUCK;
        if(!withId&&stuckF&&fs.existsSync(stuckF)){ev({ev:'interrupt-result',withId,closeConfirmed:'throw'});throw new Error('codex shutdown is still pending; the process remains owned');}
        // sr09pinoreset/sr09pihassession: the id-less stop is observed closed (the parked send never reached the engine)
        if(!withId&&noIdStop==='confirm'){sessionAfterStop=!!input.environment.FAKE_SR09_HAS_SESSION;ev({ev:'interrupt-result',withId,closeConfirmed:true});return {closeConfirmed:true};}
        if(!withId&&(noIdStop==='never'||noIdStop==='once'&&!fs.existsSync(LOG+'.stopfailed'))){fs.writeFileSync(LOG+'.stopfailed','');ev({ev:'interrupt-result',withId,closeConfirmed:false});return {closeConfirmed:false,reason:'stop-failed'};}
        const result=await interrupt(...args);ev({ev:'interrupt-result',withId,closeConfirmed:result?.closeConfirmed});return result;
      };
      // sr09pihassession: right after the id-less stop the engine reports it still holds a session for the thread (the next read only)
      const hasSession=instance.adapter.hasSession.bind(instance.adapter);instance.adapter.hasSession=(t)=>{if(sessionAfterStop){sessionAfterStop=false;ev({ev:'has-session'});return true;}return hasSession(t);};
      return instance;
    };}
    const file=path.join(data,'config.json'), cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.computer={...cfg.computer,defaultForNewBots:'off'};
    const cli=${JSON.stringify(join(dir, "testing/fake-codex-app-server.ts"))};fs.chmodSync(cli,0o755);
    const pi=${JSON.stringify(join(dir, "testing/fake-pi-cli.ts"))};fs.chmodSync(pi,0o755);
    for(const [name,extra] of [['sr09pi',{}],['sr09pistuck',{FAKE_SR09_NOID_STOP:'never'}],['sr09piretry',{FAKE_SR09_NOID_STOP:'once'}],['sr09piwrite',{FAKE_PI_SESSION_GATE:path.join(data,'sr09piwrite-hold'),FAKE_PI_SESSION_REJECT_ONCE:path.join(data,'sr09piwrite-rejected')}],['sr09piwrite2',{FAKE_PI_SESSION_GATE:path.join(data,'sr09piwrite2-hold'),FAKE_PI_SESSION_REJECT_ONCE:path.join(data,'sr09piwrite2-rejected')}],['sr09piwrite3',{FAKE_SR09_SEND_UNLAUNCHED:path.join(data,'sr09piwrite3-hold')}],['sr09pinoreset',{FAKE_SR09_SEND_UNLAUNCHED:path.join(data,'sr09pinoreset-gate'),FAKE_SR09_NOID_STOP:'confirm'}],['sr09pihassession',{FAKE_SR09_SEND_UNLAUNCHED:path.join(data,'sr09pihassession-gate'),FAKE_SR09_NOID_STOP:'confirm',FAKE_SR09_HAS_SESSION:'1'}]])cfg.instances[name]={driver:'piAgent',displayName:'Pi fixture',config:{cli:pi,fullAuto:true},environment:{FAKE_PI_NO_SESSION:'1',...(name.startsWith('sr09piwrite')||extra.FAKE_SR09_SEND_UNLAUNCHED?{}:{FAKE_PI_SESSION_GATE_ONCE:path.join(data,name+'-gate')}),FAKE_STOPORD_LOG:path.join(data,name+'.ev'),...extra}};
    // SR09c (MAIN-RULING :22138): the real Codex driver; its pre-slot catalog read (model/list) is held on demand
    for(const name of ['sr09codexguard','sr09codexw1','sr09codexaud','sr09codexrestart','sr09codexstuck'])cfg.instances[name]={driver:'codex',displayName:'Codex fixture',config:{cli},environment:{FAKE_SR09_STUCK:path.join(data,name+'-stuck'),FAKE_CODEX_MODELLIST_HOLD:path.join(data,name+'-list'),FAKE_CODEX_SPAWN_LOG:path.join(data,name+'.spawns'),FAKE_CODEX_CALL_LOG:path.join(data,name+'.calls'),FAKE_STOPORD_LOG:path.join(data,name+'.ev')}};
    // H204/SR09c: Claude and Muse need the new thread proof. Antigravity still stays fenced on a void stop.
    const fake=n=>${JSON.stringify(join(dir, "testing"))}+'/'+n;for(const n of ['fake-claude-cli.ts','fake-muse-cli.ts','fake-agy-cli.ts'])fs.chmodSync(fake(n),0o755);
    for(const [name,driver,cliName,extra] of [['sr09guardclaude','claudeAgent','fake-claude-cli.ts',{}],['sr09guardmuse','museCode','fake-muse-cli.ts',{META_API_KEY:'meta-fixture-key',FAKE_MUSE_GRANT:'sessionMcp'}],['sr09guardagy','antigravityAgent','fake-agy-cli.ts',{}]])cfg.instances[name]={driver,displayName:name,config:{cli:fake(cliName),fullAuto:true},environment:{...extra,FAKE_SR09_LATE_ID:path.join(data,name+'-gate'),FAKE_STOPORD_LOG:path.join(data,name+'.ev')}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const res = await fetch(`${fixture.info.url}/api/events`, { headers, signal: sseAbort.signal });
  void (async () => {
    let buffer = ""; const decoder = new TextDecoder();
    for await (const chunk of res.body as any) {
      buffer += decoder.decode(chunk, { stream: true }); let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, i).trimEnd(); buffer = buffer.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        let frame: any; try { frame = JSON.parse(line.slice(5).trim()); } catch { continue; }
        const e = frame.event ?? frame;
        if (e?.type === "turn.completed") sse.push({ threadId: e.threadId ?? frame.threadId, stopReason: e.stopReason ?? null, ok: e.ok });
      }
    }
  })().catch(() => undefined);
}, 30000);
afterAll(async () => { sseAbort.abort(); await fixture?.close(); });


// SR09 (a) (MAIN-RULING :21822, ledger SR09): an owner turn on an engine with NO resetSession is refused BEFORE the engine handed its turn
// id back, so the refusal's close ends unconfirmed with no id (the 5 s close timer). Base returned at the c11 retire (index.ts
// `!instance.adapter.resetSession`), so the lease refused the owner's next send with MEMORY_CONTEXT_REVOKED for good. Now the same retire
// runs: the stop with no id is observed closed, then the thread holds no session and the engine does not queue, so it is retired and the
// owner is answered.
// Pi, in a room (as C11-ROOM, c11-refused-resend-api.test.ts): the owner's room message goes to the Pi member; the fake never answers that
// first launch's session handshake (FAKE_PI_SESSION_GATE_ONCE), which Pi's sendTurn awaits before its handback, so the turn never names
// itself. Refused there, the 5 s close timer ends the member unconfirmed with no id and the room is free. The owner's next room message is
// the owner's own turn (roomOwnerAudience).
// sr09pistuck (control, base and tip): the id-less stop never confirms, so the fence stays on every owner send, also after the owner's
// send started the retire again. sr09piretry, SR09 (b): the first retire fails (its stop is not confirmed), the owner's next send is
// refused and starts the same retire once more, which now confirms, so the send after it is answered (base: refused for good).
// sr09piwrite, SR09 (c): the member is refused while held, then its handshake is released, so the refusal's close CONFIRMS (with the id
// Pi hands back late, see below); the refusal's own row write fails once. Base: that lease refused every later turn (closeUnconfirmed
// false). Now the owner passes, the owed row is written on that send and the reply arrives; the non-owner stays refused until the write lands.
// sr09piwrite2 (FABLE :22077): after setup the arm is set again for the owed row only, so the owed write fails again ON the owner's send
// (asserted from append-failed.jsonl); the reply still arrives, a forwarded message after it is still refused while the row is owed, and the next owner send lands it once.
// On Pi the held send still hands its id back late (pi.ts returns its turn id also after a failed handshake), so sr09piwrite/2 close
// confirmed WITH that id. sr09piwrite3 is FABLE :22077's exact case: the send is held at the adapter boundary and then fails before
// it writes anything, so the room's setup failure proves it never launched (index.ts provenNotLaunched -> admissionNotLaunched) and the
// close confirms with NO id; base and the event filter without its confirmed-close exemption then drop the owner's whole reply.
// (so the confirmed-close exemption in index.ts isLedgerEventRefused is witnessed by sr09piwrite3 only, mutant C-EVENTS)
// sr09pinoreset (ASTRA :22072 High 1, index.ts retire on an engine with no resetSession): the send is parked at the adapter boundary and
// never reaches Pi (no id, ever); the 5 s timer ends it unconfirmed, the retire's id-less stop is observed closed and Pi holds no session
// for the thread, so it is retired and the owner is answered (base: refused for good). sr09pihassession (its guard): the engine reports
// a session for the thread, so it is not retired and every owner send stays refused.
// Non-owner control: where the fence stays (sr09pistuck, and sr09piwrite until the owed write lands) one forwarded (unproven) room
// message is sent first: refused on base and tip. On sr09pi/sr09piretry the stop ends the held send, which then hands its id back and the
// lease's own id-bearing stop confirms the close (the fence is gone for every audience, as on any confirmed close).
for (const [instance, outcomes] of [["sr09pi", ["answered"]], ["sr09pistuck", ["nonowner", "refused", "refused"]], ["sr09piretry", ["refused", "answered"]], ["sr09piwrite", ["nonowner", "answered"]], ["sr09piwrite2", ["answered", "nonowner", "answered"]], ["sr09piwrite3", ["answered", "nonowner", "answered"]], ["sr09pinoreset", ["answered"]], ["sr09pihassession", ["refused", "refused"]]] as const) it(`SR09 ${instance === "sr09piretry" ? "(b)" : instance.startsWith("sr09piwrite") ? "(c)" : "(a)"} ${instance}: the owner's room sends after a member's refusal with no id are ${outcomes.join(", then ")}`, async () => {
  const data = fixture.info.dataDir, t0 = Date.now();
  const evs = () => jsonl(join(data, instance + ".ev")).filter(e => e.at >= t0);
  const modelId = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === instance).models.options[0].id;
  const created = await api("POST", "/api/bots", { name: instance, modelSelection: { instanceId: instance, model: modelId } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: instance, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  const roomBusy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.threadId === room.threadId)?.busyBotId);
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused before the member names its turn" })).status).toBe(202);
  // the member's send is held before the engine hands its turn id back: the lease has no provider id
  await expect.poll(() => existsSync(join(data, instance + (instance.startsWith("sr09piwrite") ? "-hold.waiting" : "-gate.waiting"))), { timeout: 20000 }).toBe(true);
  if (instance.startsWith("sr09piwrite")) writeFileSync(join(data, "append-fail-arm"), JSON.stringify({ threadId: room.threadId, count: 1 }));
  writeFileSync(join(data, "lease-refuse-arm"), room.threadId);
  await expect.poll(() => existsSync(join(data, "lease-refused.json")), { timeout: 10000, message: `ev ${JSON.stringify(evs())} leases seen ${existsSync(join(data, "lease-seen.json")) ? readFileSync(join(data, "lease-seen.json"), "utf8") : "none"}` }).toBe(true);
  expect(JSON.parse(readFileSync(join(data, "lease-refused.json"), "utf8")).providerTurnId, "setup: refused with no id").toBeUndefined();
  unlinkSync(join(data, "lease-refused.json"));
  // (c) the held handshake now fails: the refused send ends before launch and the refusal's close confirms with no id
  if (instance.startsWith("sr09piwrite")) writeFileSync(join(data, instance + "-hold"), "release");
  // (a)(b) the 5 s close timer ends the refused member unconfirmed with no id: the room is free
  for (let i = 0; i < 120 && await roomBusy(); i++) await sleep(250);
  expect(await roomBusy(), "setup: the refused member ended").toBe(false);
  await sleep(3000);
  const failed = () => jsonl(join(data, "append-failed.jsonl")).filter(f => f.threadId === room.threadId);
  if (instance.startsWith("sr09piwrite")) expect(failed().length, "setup: the refusal's own row write failed").toBe(1);
  const owed = failed()[0];
  // sr09piwrite2/3: the owed row (and only it) fails once more, on the owner's send that retries it
  if (instance === "sr09piwrite2" || instance === "sr09piwrite3") writeFileSync(join(data, "append-fail-arm"), JSON.stringify({ threadId: room.threadId, count: 1, match: owed.tool ? `"tool":${JSON.stringify(owed.tool)}` : `"text":${JSON.stringify(owed.text)}` }));
  const owedRows = async () => (await messages()).filter(m => m.role === "bot" && (owed.text ? m.text === owed.text : m.tool?.name === owed.tool));
  const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[];
  // the room's own failure line ("[room] turn failed on thread=<thread> member=<bot>: <error>") naming the memory fence: the activity row
  // alone is generic ("could not get ready"), this pins the refusal to MEMORY_CONTEXT_REVOKED
  const revoked = () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => l.includes(`turn failed on thread=${room.threadId} `) && l.includes("MEMORY_CONTEXT_REVOKED")).length;
  for (const [n, outcome] of outcomes.entries()) {
    const text = `${outcome === "nonowner" ? "Forwarded" : "Owner"} room message ${n + 1} after a refusal with no id`;
    const sentAt = Date.now(), revokedBefore = revoked();
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text }, outcome === "nonowner" ? remote : undefined)).status).toBe(202);
    const after = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1); };
    if (outcome === "nonowner") {
      // a forwarded message is not listed in the desktop thread view: the Store's own writes (appends.jsonl) show what it got
      await sleep(10000);
      const own = jsonl(join(data, "appends.jsonl")).filter(a => a.threadId === room.threadId && a.at >= sentAt);
      expect(own.some(a => a.role === "user" && a.text === text), `setup: the forwarded message was taken; rows ${JSON.stringify(own)}`).toBe(true);
      expect(revoked(), `send ${n + 1}: the non-owner audience is refused MEMORY_CONTEXT_REVOKED; rows ${JSON.stringify(own)}`).toBeGreaterThan(revokedBefore);
      expect(own.some(a => a.role === "bot" && a.text === "Hello from pi"), `send ${n + 1}: no engine answer to the non-owner audience`).toBe(false);
      continue;
    }
    // waited for, not asserted here: a reply that never comes is judged by the assertions below
    for (let i = 0; i < 120 && !(await after()).some(m => m.role === "bot"); i++) await sleep(250);
    for (let i = 0; i < 80 && await roomBusy(); i++) await sleep(250);
    await sleep(1000);
    const rows = await after(), said = rows.map(m => `${m.role}:${m.kind}:${m.provenance ?? ""}:${String(m.text ?? m.tool?.name ?? "").slice(0, 80)}:${String(m.tool?.errorDetails ?? "").slice(0, 60)}`);
    console.log(`SR09 ${instance} send=${n + 1} ${JSON.stringify({ said, ev: evs().map(e => [e.ev, e.withId ?? e.turnId ?? null, e.closeConfirmed ?? null]) })}`);
    const refused = rows.filter(m => /MEMORY_CONTEXT_REVOKED|could not get ready/.test(JSON.stringify(m)));
    if (outcome === "refused") {
      expect(revoked(), `send ${n + 1}: the fence stays, the owner is refused MEMORY_CONTEXT_REVOKED; rows ${JSON.stringify(said)}`).toBeGreaterThan(revokedBefore);
      expect(rows.some(m => m.role === "bot" && m.provenance === "provider"), `send ${n + 1}: no engine output on the still-fenced thread`).toBe(false);
    } else {
      expect(revoked() - revokedBefore, `send ${n + 1}: the owner's own send is not refused MEMORY_CONTEXT_REVOKED by the earlier refused turn's lease; rows ${JSON.stringify(said)}`).toBe(0);
      expect(refused.map(m => m.tool?.name ?? m.text), `send ${n + 1}: the owner's own send is not refused by the earlier refused turn's lease; rows ${JSON.stringify(said)}`).toEqual([]);
      expect(rows.some(m => m.role === "bot" && m.provenance === "provider"), `send ${n + 1}: the engine's answer reaches the owner; rows ${JSON.stringify(said)}`).toBe(true);
      if ((instance === "sr09piwrite2" || instance === "sr09piwrite3") && n === 0) {
        expect(failed().filter(f => f.at >= sentAt).map(f => [f.text, f.tool]), `send 1: the owed row's write failed again during the owner's send`).toEqual([[owed.text, owed.tool]]);
        expect(await owedRows(), "send 1: the owed row is still owed").toEqual([]);
      }
    }
  }
  // (c) the owed refusal row was written on an owner's send, exactly once (sr09piwrite2: on the second, after it failed again on the first)
  if (instance.startsWith("sr09piwrite")) expect((await owedRows()).length, `the owed row ${JSON.stringify(owed)} landed once`).toBe(1);
}, 120000);

// SR09c (MAIN-RULING :22138, _small/DESIGN-SR09CODEX-1026.md) on the real Codex driver. Codex hands its turn id back ~10 ms after the
// call (r6, q1026-fix-unstick2-r6/logs/dbg2.log), so a lease has no id only while sendTurn is in its pre-slot gate steps (codex.ts
// refreshModels / prewarm claim / retryStuck, before active.set). Here that window is held open: the CLI's signature changes, so the send
// re-reads the catalog and the fake holds model/list. Refused there, the lease's id-less stop answers void (no slot: not observed
// closed), the 5 s close timer ends it unconfirmed with no id, and the first retire keeps the fence. That stop also marked the held send
// (codex.ts interruptTurn gate.ask), so on release its catalog step throws GateStopped (stop-gate.ts step) and gate.run settles it as the
// cancelled pair without launching: it hands its id back late, and the fake app-server's own record holds only initialize, initialized
// and model/list, no thread/start or turn/start (MAIN-RULING :22288, r8).
// sr09codexguard (W2): the send ended; the owner's send N is refused and starts the retire again with the id known, the stop answers
// void, so it is retired and N+1 is answered (base c08943c7a9 and 75980b559f: N+1 and every later send refused for good).
// sr09codexw1 (W1, GUARD): the send is still held before its slot; both owner sends are refused (each starts the retire with no id,
// void keeps the fence) and no app-server starts. Pin (:22129 MEDIUM-3): the id-less stop was sent and answered void before them.
// sr09codexaud (W5, :22129 HIGH-2): a forwarded (non-owner) send before the owner's sends is refused and does not start the retire, so the
// owner's next send is STILL refused (it starts the retire) and the one after is answered; a forwarded send after that is still refused
// (refusedLeases keeps every other audience out after a no-id retire).
// sr09codexrestart (W4, GUARD, green on base too): Murage restarts with the fence up (no owner send yet); the owner's first send after the
// restart is answered: the fence lives in memory only, nothing of it is stored.
// sr09codexstuck (W3): after the send ended, the stop throws as for a process of the thread that will not stop: the owner is refused on
// every send while it throws (each starts the retire again); once it stops throwing (the process died), send N is refused (its retire
// now answers void) and N+1 is answered. Mutant MTHROW (a throw from the stop treated as void) opens on the first stuck send.
// LIMIT (MAIN-RULING :22618 (b), accepted): W3 is modelled at the adapter boundary only: the fake app-server's id-less stop throws the
// driver's own answer (codex.ts:3502); no live stuck process is run (no fake Codex process outlives the kill escalation). It proves the
// server's fence (index.ts SR09c), not the driver's stuck-process path, which this lane does not change.
for (const [instance, outcomes, released] of [["sr09codexguard", ["refused", "answered"], true], ["sr09codexw1", ["refused", "refused"], false], ["sr09codexaud", ["nonowner", "refused", "answered", "nonowner"], true], ["sr09codexrestart", ["restart", "answered"], true], ["sr09codexstuck", ["stuck", "refused", "refused", "unstuck", "refused", "answered"], true]] as const) it(`SR09c ${instance}: after a Codex refusal in the pre-slot window ${released ? "whose send then ended" : "while the send is still held"}, the room sends are ${outcomes.join(", then ")}`, async () => {
  const data = fixture.info.dataDir, t0 = Date.now(), hold = join(data, instance + "-list");
  const evs = () => jsonl(join(data, instance + ".ev")).filter(e => e.at >= t0);
  // the fake app-server's own record: one "<pid> <method>" line per request it received (fake-codex-app-server.ts FAKE_CODEX_CALL_LOG)
  const callLog = () => existsSync(join(data, instance + ".calls")) ? readFileSync(join(data, instance + ".calls"), "utf8").split("\n").map(l => l.split(" ")[1]).filter(Boolean) : [];
  const calls = (method: string) => callLog().filter(m => m === method).length;
  const spawns = () => existsSync(join(data, instance + ".spawns")) ? readFileSync(join(data, instance + ".spawns"), "utf8").trim().split("\n").filter(Boolean).length : 0;
  const modelId = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === instance).models.options[0].id;
  const created = await api("POST", "/api/bots", { name: instance, modelSelection: { instanceId: instance, model: modelId } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: instance, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  const roomBusy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.threadId === room.threadId)?.busyBotId);
  const revoked = () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => l.includes(`turn failed on thread=${room.threadId} `) && l.includes("MEMORY_CONTEXT_REVOKED")).length;
  const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[];
  // the next send re-reads the catalog (the CLI's signature changed) and the fake holds that read: the send stays before its slot
  writeFileSync(`${hold}.arm`, "");
  const cli = join(dir, "testing/fake-codex-app-server.ts"); utimesSync(cli, new Date(), new Date(Date.now() + 60_000));
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused before the member's send takes its slot" })).status).toBe(202);
  await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 20000, message: `ev ${JSON.stringify(evs())}` }).toBe(true);
  writeFileSync(join(data, "lease-refuse-arm"), room.threadId);
  await expect.poll(() => existsSync(join(data, "lease-refused.json")), { timeout: 10000, message: `ev ${JSON.stringify(evs())} leases seen ${existsSync(join(data, "lease-seen.json")) ? readFileSync(join(data, "lease-seen.json"), "utf8") : "none"}` }).toBe(true);
  expect(JSON.parse(readFileSync(join(data, "lease-refused.json"), "utf8")).providerTurnId, "setup: refused with no id").toBeUndefined();
  unlinkSync(join(data, "lease-refused.json"));
  for (let i = 0; i < 120 && await roomBusy(); i++) await sleep(250);
  expect(await roomBusy(), "setup: the refused member ended").toBe(false);
  // the first retire's id-less stop was sent and answered void (no slot) before any owner send (W1 pin, :22129 MEDIUM-3)
  await expect.poll(() => evs().some(e => e.ev === "interrupt-result" && e.withId === false), { timeout: 10000, message: `ev ${JSON.stringify(evs())}` }).toBe(true);
  expect(evs().filter(e => e.ev === "interrupt-result" && e.withId === false).map(e => e.closeConfirmed ?? "void"), "setup: every id-less stop so far answered void").toSatisfy((r: string[]) => r.length > 0 && r.every(x => x === "void"));
  const spawnsBefore = spawns();
  if (released) {
    // the held send resumes (stopped before its slot): it hands its id back late, after the failed retire
    const releasedAt = Date.now(); unlinkSync(`${hold}.arm`); writeFileSync(hold, "release");
    await expect.poll(() => evs().some(e => e.ev === "sent" || e.ev === "send-error"), { timeout: 15000, message: `ev ${JSON.stringify(evs())}` }).toBe(true);
    const sendAt = evs().find(e => e.ev === "send")?.at, endAt = evs().find(e => e.ev === "sent" || e.ev === "send-error")?.at;
    console.log(`SR09c ${instance} timing ${JSON.stringify({ heldMs: releasedAt - (sendAt ?? releasedAt), afterReleaseMs: (endAt ?? 0) - releasedAt, ev: evs().map(e => [e.ev, e.withId ?? e.turnId ?? null, e.closeConfirmed ?? e.stopReason ?? null]), engineCalls: callLog() })}`);
    await sleep(1000);
    // MAIN-RULING :22288 (1): the refused send never ran at the engine, counted in the fake app-server's own record (live: the held
    // catalog read is in it); the driver's pair for the refused send ended cancelled
    const refusedId = evs().find(e => e.ev === "sent")?.turnId;
    expect(refusedId, "setup: the refused send handed its id back late").toBeTruthy();
    expect(calls("model/list"), "setup: the fake app-server records the requests it receives").toBeGreaterThan(0);
    expect(calls("thread/start"), "the refused send started no engine thread").toBe(0);
    expect(calls("turn/start"), `the engine received no turn/start for the refused send (engine calls ${callLog().join(",")})`).toBe(0);
    expect(evs().filter(e => e.ev === "turn.completed" && e.turnId === refusedId).map(e => e.stopReason), "the refused send's pair ended cancelled").toEqual(["cancelled"]);
  }
  for (const [n, outcome] of outcomes.entries()) {
    if (outcome === "stuck" || outcome === "unstuck") { if (outcome === "stuck") writeFileSync(join(data, instance + "-stuck"), ""); else unlinkSync(join(data, instance + "-stuck")); continue; }
    if (outcome === "restart") {
      await fixture.restart();
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret };
      continue;
    }
    const text = `${outcome === "nonowner" ? "Forwarded" : "Owner"} room message ${n + 1} after a Codex refusal in the pre-slot window`, sentAt = Date.now(), revokedBefore = revoked();
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text }, outcome === "nonowner" ? remote : undefined)).status).toBe(202);
    if (outcome === "nonowner") {
      // a forwarded message is not listed in the desktop thread view: the Store's own writes (appends.jsonl) show what it got
      await sleep(8000);
      const own = jsonl(join(data, "appends.jsonl")).filter(a => a.threadId === room.threadId && a.at >= sentAt);
      expect(own.some(a => a.role === "user" && a.text === text), `setup: the forwarded message was taken; rows ${JSON.stringify(own)}`).toBe(true);
      expect(revoked(), `send ${n + 1}: the non-owner audience is refused MEMORY_CONTEXT_REVOKED; rows ${JSON.stringify(own)}`).toBeGreaterThan(revokedBefore);
      expect(own.some(a => a.role === "bot" && a.kind !== "activity" && !a.tool), `send ${n + 1}: no engine answer to the non-owner audience; rows ${JSON.stringify(own)}`).toBe(false);
      continue;
    }
    const after = async () => { const all = await messages(), at = all.findIndex(m => m.role === "user" && m.text === text); return at < 0 ? [] : all.slice(at + 1); };
    for (let i = 0; i < 60 && revoked() === revokedBefore && !(await after()).some(m => m.role === "bot" && m.provenance === "provider"); i++) await sleep(250);
    for (let i = 0; i < 80 && await roomBusy(); i++) await sleep(250);
    await sleep(1000);
    const rows = await after(), said = rows.map(m => `${m.role}:${m.kind}:${m.provenance ?? ""}:${String(m.text ?? m.tool?.name ?? "").slice(0, 80)}`);
    console.log(`SR09c ${instance} send=${n + 1} ${JSON.stringify({ said, ev: evs().map(e => [e.ev, e.withId ?? e.turnId ?? null, e.closeConfirmed ?? e.stopReason ?? null]), engineCalls: callLog() })}`);
    if (outcome === "refused") {
      expect(revoked(), `send ${n + 1}: the fence stays, the owner is refused MEMORY_CONTEXT_REVOKED; rows ${JSON.stringify(said)}`).toBeGreaterThan(revokedBefore);
      expect(rows.some(m => m.role === "bot" && m.provenance === "provider"), `send ${n + 1}: nothing of the engine reaches the fenced thread`).toBe(false);
    } else {
      expect(revoked() - revokedBefore, `send ${n + 1}: the owner's own send is not refused MEMORY_CONTEXT_REVOKED; rows ${JSON.stringify(said)}`).toBe(0);
      expect(rows.some(m => m.role === "bot" && m.provenance === "provider"), `send ${n + 1}: the engine's answer reaches the owner; rows ${JSON.stringify(said)}`).toBe(true);
    }
  }
  // P2: nothing started beside the refused send while it was held (W1); an answered owner send starts its own app-server only after
  // the retire (W2/W5)
  if (!released) {
    expect(spawns() - spawnsBefore, "W1: no app-server was started beside the held refused send").toBe(0);
    expect(calls("turn/start"), "W1: no turn/start reached the engine while the refused send was held").toBe(0);
    unlinkSync(`${hold}.arm`); writeFileSync(hold, "release");
    for (let i = 0; i < 60 && await roomBusy(); i++) await sleep(250);
  }
}, 150000);

// MAIN-RULING :22138 and :25286: the legacy id-less stops still answer void. Claude and Muse can separately
// confirm that this thread never reached the driver, so their first owner send passes. Antigravity has no such proof.
for (const instance of ["sr09guardclaude", "sr09guardmuse", "sr09guardagy"] as const) it(`SR09c GUARD ${instance}: void alone never certifies the refused send closed`, async () => {
  const data = fixture.info.dataDir, t0 = Date.now(), gate = join(data, instance + "-gate");
  const evs = () => jsonl(join(data, instance + ".ev")).filter(e => e.at >= t0);
  const modelId = (await api("GET", "/api/instances")).body.instances.find((e: any) => e.instanceId === instance).models.options[0].id;
  const created = await api("POST", "/api/bots", { name: instance, modelSelection: { instanceId: instance, model: modelId } });
  expect(created.status).toBe(201); const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const createdRoom = await api("POST", "/api/groups", { name: instance, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(createdRoom.status).toBe(201); const room = createdRoom.body.group;
  const roomBusy = async () => Boolean((await api("GET", "/api/bots?messages=0")).body.groups.find((g: any) => g.threadId === room.threadId)?.busyBotId);
  const revoked = () => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(l => l.includes(`turn failed on thread=${room.threadId} `) && l.includes("MEMORY_CONTEXT_REVOKED")).length;
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Refused before the member names its turn" })).status).toBe(202);
  await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 20000, message: `ev ${JSON.stringify(evs())}` }).toBe(true);
  writeFileSync(join(data, "lease-refuse-arm"), room.threadId);
  await expect.poll(() => existsSync(join(data, "lease-refused.json")), { timeout: 10000 }).toBe(true);
  expect(JSON.parse(readFileSync(join(data, "lease-refused.json"), "utf8")).providerTurnId, "setup: refused with no id").toBeUndefined();
  unlinkSync(join(data, "lease-refused.json"));
  for (let i = 0; i < 120 && await roomBusy(); i++) await sleep(250);
  expect(await roomBusy(), "setup: the refused member ended").toBe(false);
  await expect.poll(() => evs().some(e => e.ev === "interrupt-result" && e.withId === false), { timeout: 10000, message: `ev ${JSON.stringify(evs())}` }).toBe(true);
  // the refused send hands its id back late; from here every id-less stop of the retire runs with the id known
  writeFileSync(gate, "release");
  await expect.poll(() => evs().some(e => e.ev === "sent"), { timeout: 10000, message: `ev ${JSON.stringify(evs())}` }).toBe(true);
  await sleep(1000);
  for (const n of [1, 2]) {
    const text = `Owner room message ${n} after a refusal on ${instance}`, revokedBefore = revoked();
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text })).status).toBe(202);
    const replied = async () => {
      const all = (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[];
      const at = all.findIndex(m => m.role === "user" && m.text === text);
      return at >= 0 && all.slice(at + 1).some(m => m.role === "bot" && m.provenance === "provider");
    };
    for (let i = 0; i < 40 && revoked() === revokedBefore && !(await replied()); i++) await sleep(250);
    for (let i = 0; i < 40 && await roomBusy(); i++) await sleep(250);
    await sleep(1000);
    console.log(`SR09c ${instance} send=${n} ${JSON.stringify({ ev: evs().map(e => [e.ev, e.withId ?? e.turnId ?? null, e.closeConfirmed ?? null]) })}`);
    if (instance === "sr09guardagy") {
      expect(revoked(), `GUARD send ${n}: the owner stays refused MEMORY_CONTEXT_REVOKED on ${instance}`).toBeGreaterThan(revokedBefore);
      const all = (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[];
      expect(all.some(m => m.role === "bot" && m.provenance === "provider"), `GUARD send ${n}: nothing of the engine reaches the fenced thread`).toBe(false);
    } else {
      expect(await replied(), `H204 send ${n}: the separate close proof lets the owner start a fresh turn`).toBe(true);
      expect(revoked()).toBe(revokedBefore);
    }
  }
  // the retire's stops on this engine answered void (the case the Codex disjunct would take), not a typed refusal
  expect([...new Set(evs().filter(e => e.ev === "interrupt-result" && e.withId === false).map(e => e.closeConfirmed ?? "void"))], "setup: the id-less stops answered void").toEqual(["void"]);
}, 120000);
