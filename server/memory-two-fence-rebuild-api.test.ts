import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// 1.0.19 D3, through the real boundary and the real rebuild path (server/index.ts): an engine whose launch fence passed (the process started,
// no prompt bytes sent: proven unwritten by id) and whose prompt's own second fence is then refused by a revoke is proven unwritten as a whole.
// The turn rebuilds and the prompt reaches the engine exactly once; it is never left sitting, and never sent twice.
// MAIN-RULING :32681 (r4 item 2): the owner's own direct turn is never refused because a bot moved team. The direct rows follow that (one
// engine call, the prompt sent once, the reply delivered, no rebuild); the room rows stay strict (refused at the second fence, rebuilt once).
let fixture: VerificationServer, gate: string, dump: string, headers: Record<string,string>;
const api = async (method:string,path:string,body?:unknown) => {
  const response=await fetch(`${fixture.info.url}${path}`,{method,headers:{"content-type":"application/json",...headers},body:body===undefined?undefined:JSON.stringify(body)});
  expect(response.ok).toBe(true);
  return await response.json() as any;
};
const rows=()=>existsSync(dump)?readFileSync(dump,"utf8").trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)):[];
describe.skipIf(process.platform==="win32")("a refused second fence after an unwritten launch rebuilds the turn (D3)",()=>{
  beforeAll(async()=>{
    fixture=await launchVerificationServer(process.env,undefined,{instrumentationSource:`
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/drivers/builtIn.ts")).href)});
      const {makeLateTerminalDriver}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/testing/fake-late-terminal-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver({ fencedDefaults: true }));
      // Epoch witness: a rebuild's own view wait (RecallReadiness.rebuildAccess) is held at its start while 'rebuild-view-gate' is armed.
      const {RecallReadiness,RecallViewNotReady}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(),"server/memory/recall-readiness.ts")).href)});
      const rebuildAccess=RecallReadiness.prototype.rebuildAccess, viewGate=path.join(process.env.MURAGE_DATA_DIR,'rebuild-view-gate');
      RecallReadiness.prototype.rebuildAccess=async function(...args){
        // Terminal fallback witness: the rebuild's view wait ends as if REBUILD_VIEW_WAIT_MS passed with no view.
        if(fs.existsSync(viewGate+'.expire')){fs.rmSync(viewGate+'.expire');throw new RecallViewNotReady(2000);}
        if(fs.existsSync(viewGate+'.armed')){fs.rmSync(viewGate+'.armed');fs.writeFileSync(viewGate+'.waiting','');await new Promise(resolve=>{const poll=setInterval(()=>{if(fs.existsSync(viewGate)){clearInterval(poll);resolve();}},5);});}
        return rebuildAccess.apply(this,args);
      };
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.accepted={driver:'fakeLateTerminal',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_ACCEPTED_RELAUNCH:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'twofence-gate'),FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'twofence-dump')}};
      cfg.instances.twofence={driver:'fakeLateTerminal',environment:{FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'twofence-gate'),FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'twofence-dump')}};
      cfg.instances.twofenceframe={driver:'fakeLateTerminal',environment:{FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,'twofence-gate'),FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'twofence-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    `});
    gate=join(fixture.info.dataDir,"twofence-gate");dump=join(fixture.info.dataDir,"twofence-dump");
    const proof=await(await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as {secret:string};
    headers={"x-murage-surface":"desktop","x-murage-surface-secret":proof.secret};
  },30000);
  afterAll(async()=>{await fixture?.close();});
  for(const room of [false,true])it(room?"room: rebuilt once, the prompt is sent exactly once":"direct: the owner's turn is not refused by the team move, the prompt is sent exactly once",async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const bot=(await api("POST","/api/bots",{name:"Two fences",modelSelection:{instanceId:"twofence",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    const group=room?(await api("POST","/api/groups",{name:"Two fences room",memberIds:[bot.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:bot.id}}})).group:undefined;
    const threadId=group?.threadId??bot.threadId;
    await api("POST",room?`/api/groups/${group.id}/messages`:`/api/bots/${bot.id}/messages`,{threadId,text:"send this exactly once"});
    // the launch fence passed and the engine holds the turn before its prompt's own fence
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    // Revoke during setup: a team move changes authority (a single fresh owner task no longer does, memory/policy.ts).
    await api("PATCH",`/api/bots/${bot.id}`,{section:"Revoke between the fences"});
    writeFileSync(gate,"");
    await expect.poll(()=>rows().filter(row=>row.prompt).length,{timeout:20000}).toBe(1);
    await expect.poll(async()=>{
      const state=await api("GET","/api/bots?messages=0");
      return room?!state.groups.find((g:any)=>g.id===group.id)?.busyBotId:!state.bots.find((b:any)=>b.id===bot.id)?.busy;
    },{timeout:20000}).toBe(true);
    const receipts=rows().filter(row=>row.threadId===threadId);
    // room: two engine calls, the refused one (no prompt) and the rebuild; direct: the owner's turn is not refused, one engine call. One prompt only.
    expect(receipts.filter(row=>!row.prompt)).toHaveLength(room?2:1);
    expect(receipts.filter(row=>row.prompt)).toHaveLength(1);
    const messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.some((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toBe(true);
    expect(messages.some((message:any)=>message.tool?.name?.includes("The earlier submission may have started."))).toBe(false);
    if(!room)expect(readFileSync(fixture.info.logPath,"utf8")).not.toContain(`context revoked during dispatch on thread ${threadId}`);
  },60000);
  // R3 (Astra 2): an ACCEPTED turn that is entirely unwritten, relaunched, fails its second fence. The launch attempt must be settled before the
  // refusal is classified, or the late refusal reads "a prior submission was released" and the turn gets the no-rebuild ticket (a resend offer, no rebuild).
  for(const room of [false,true])it(room?"room: an accepted, entirely unwritten turn that fails its second fence on a relaunch is rebuilt (redispatch allowed)":"direct: an accepted owner turn on a relaunch is not refused by the team move, its prompt is sent once",async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const bot=(await api("POST","/api/bots",{name:"Accepted relaunch",modelSelection:{instanceId:"accepted",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    const group=room?(await api("POST","/api/groups",{name:"Accepted relaunch room",memberIds:[bot.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:bot.id}}})).group:undefined;
    const threadId=group?.threadId??bot.threadId;
    await api("POST",room?`/api/groups/${group.id}/messages`:`/api/bots/${bot.id}/messages`,{threadId,text:"rebuild me once"});
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    await api("PATCH",`/api/bots/${bot.id}`,{section:"Revoke between the fences"});
    writeFileSync(gate,"");
    await expect.poll(()=>rows().filter(row=>row.prompt).length,{timeout:20000}).toBe(1);
    const receipts=rows().filter(row=>row.threadId===threadId);
    expect(receipts.filter(row=>!row.prompt)).toHaveLength(room?2:1);
    expect(receipts.filter(row=>row.prompt)).toHaveLength(1);
    const messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.some((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toBe(true);
    expect(messages.filter((message:any)=>message.memoryNote==="resend")).toHaveLength(0);
    if(!room)expect(readFileSync(fixture.info.logPath,"utf8")).not.toContain(`context revoked during dispatch on thread ${threadId}`);
  },60000);
  // MA-REBUILD ruling (A), deterministic: the rebuild is held INSIDE its own view wait while the thread's replay epoch is bumped.
  // The rebuild captures its replay proof only after that wait, so the bump is already in the proof: it is rebuilt once, its prompt is
  // sent once, and no write is refused send-replay-changed. A proof captured before the wait is stale by then.
  it("room: the rebuild captures its replay proof after its view wait, so an epoch bump during the wait refuses nothing",async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const viewGate=join(fixture.info.dataDir,"rebuild-view-gate");
    const bot=(await api("POST","/api/bots",{name:"Epoch wait",modelSelection:{instanceId:"twofence",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    // r4 (MAIN-RULING :32681): a team move never refuses the owner's direct turn, so the rebuild this row holds runs on the room route
    const group=(await api("POST","/api/groups",{name:"Epoch wait room",memberIds:[bot.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:bot.id}}})).group;
    const threadId=group.threadId as string;
    const logFrom=readFileSync(fixture.info.logPath,"utf8").length;
    const epoch=()=>{ const db=new DatabaseSync(join(fixture.info.dataDir,"messages.db"),{readOnly:true}); try { return Number((db.prepare("SELECT revision FROM send_replay_epochs WHERE thread_id=?").get(threadId) as any)?.revision ?? 0); } finally { db.close(); } };
    await api("POST",`/api/groups/${group.id}/messages`,{threadId,text:"epoch moves while the rebuild waits"});
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    writeFileSync(`${viewGate}.armed`,"");
    await api("PATCH",`/api/bots/${bot.id}`,{section:"Revoke between the fences"});
    writeFileSync(gate,"");
    // the rebuild is in its view wait: nothing more has reached the engine
    await expect.poll(()=>existsSync(`${viewGate}.waiting`),{timeout:15000}).toBe(true);
    expect(rows().filter(row=>row.threadId===threadId&&row.prompt)).toHaveLength(0);
    // the thread's replay ancestry moves while the rebuild waits (the bump a revoke settle or a row write makes, branch-store.ts:36), forced here
    // with the same upsert (a room thread may have no row yet)
    const before=epoch();
    { const db=new DatabaseSync(join(fixture.info.dataDir,"messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.prepare("INSERT INTO send_replay_epochs(thread_id,revision) VALUES(?,1) ON CONFLICT(thread_id) DO UPDATE SET revision=revision+1").run(threadId); } finally { db.close(); } }
    expect(epoch()).toBe(before+1);
    writeFileSync(viewGate,"");
    await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(1);
    await expect.poll(async()=>!(await api("GET","/api/bots?messages=0")).groups.find((g:any)=>g.id===group.id)?.busyBotId,{timeout:20000}).toBe(true);
    const mine=rows().filter(row=>row.threadId===threadId);
    expect(mine.filter(row=>!row.prompt)).toHaveLength(2);
    expect(mine.filter(row=>row.prompt)).toHaveLength(1);
    const served=readFileSync(fixture.info.logPath,"utf8").slice(logFrom);
    expect(served).not.toContain("send-replay-changed");
    expect(served).not.toContain(`thread ${threadId}; re-preparing (2 of 2`);
    const messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.some((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toBe(true);
  },60000);
  // r6 (r4 Opus Medium #2): the direct epoch witness the team-move change took away. The owner's own direct turn is still refused when its
  // replay proof goes stale before its prompt's fence (index.ts refreshPreparedReplayProof, 1.0.25 heldrebuild) and is rebuilt; that rebuild
  // captures its own proof only after its view wait, so a second bump during the wait refuses nothing. No team move: the owner's turn is
  // refused by its own thread's replay ancestry moving, never by authority (MAIN-RULING :32681).
  it("direct: an owner turn whose replay proof goes stale before its prompt is rebuilt once; the rebuild's proof is taken after its view wait",async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const viewGate=join(fixture.info.dataDir,"rebuild-view-gate");
    for(const file of [viewGate,`${viewGate}.waiting`,`${viewGate}.armed`])rmSync(file,{force:true});
    const bot=(await api("POST","/api/bots",{name:"Direct epoch",modelSelection:{instanceId:"twofence",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    const threadId=bot.threadId as string;
    const logFrom=readFileSync(fixture.info.logPath,"utf8").length;
    const bump=()=>{ const db=new DatabaseSync(join(fixture.info.dataDir,"messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.prepare("INSERT INTO send_replay_epochs(thread_id,revision) VALUES(?,1) ON CONFLICT(thread_id) DO UPDATE SET revision=revision+1").run(threadId); } finally { db.close(); } };
    await api("POST",`/api/bots/${bot.id}/messages`,{threadId,text:"the owner's epoch moves twice"});
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    writeFileSync(`${viewGate}.armed`,"");
    // first bump: the proof this turn captured at setup is stale when its prompt's own fence asks
    bump();
    writeFileSync(gate,"");
    await expect.poll(()=>existsSync(`${viewGate}.waiting`),{timeout:15000}).toBe(true);
    expect(rows().filter(row=>row.threadId===threadId&&row.prompt)).toHaveLength(0);
    // second bump, while the rebuild waits for its view: a proof taken before the wait would be stale now
    bump();
    writeFileSync(viewGate,"");
    await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(1);
    await expect.poll(async()=>!(await api("GET","/api/bots?messages=0")).bots.find((b:any)=>b.id===bot.id)?.busy,{timeout:20000}).toBe(true);
    const mine=rows().filter(row=>row.threadId===threadId);
    expect(mine.filter(row=>!row.prompt)).toHaveLength(2);
    expect(mine.filter(row=>row.prompt)).toHaveLength(1);
    const served=readFileSync(fixture.info.logPath,"utf8").slice(logFrom);
    expect(served).not.toContain("send-replay-changed");
    expect(served).not.toContain(`thread ${threadId}; re-preparing (2 of 2`);
    // the owner's reply is built with what the bot remembers, not the no-memory last resort
    expect(served).not.toContain(`reply ran without remembered context thread=${threadId}`);
    const messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.filter((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toHaveLength(1);
    expect(messages.some((message:any)=>/SEND_REPLAY_CHANGED|send-replay-changed/i.test(JSON.stringify(message)))).toBe(false);
  },60000);
  // r7 (r4 Opus Medium #4): every memory scope gets one live pinned line and one the owner forgets through the real door
  // (POST /api/memory/action) while the turn is held between its two fences (its memory frame is already built). Room: refused at the
  // second fence and rebuilt without any forgotten line. Direct: the owner's turn is kept and sent as built (MAIN-RULING 2026-11-27T02:36:43Z);
  // the next owner turn holds no forgotten line of any scope. The live lines show pins do flow.
  for(const room of [false,true])it(room?"room: a pinned line the owner forgets while the turn waits between its fences never reaches the engine; the turn is rebuilt and answered once":"direct: a pinned line the owner forgets while the kept owner turn waits between its fences never reaches the next owner turn",async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const bot=(await api("POST","/api/bots",{name:"Kept forget",modelSelection:{instanceId:"twofenceframe",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    const group=room?(await api("POST","/api/groups",{name:"Kept forget room",memberIds:[bot.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:bot.id}}})).group:undefined;
    const threadId=(group?.threadId??bot.threadId) as string;
    const send=(text:string)=>api("POST",room?`/api/groups/${group.id}/messages`:`/api/bots/${bot.id}/messages`,{threadId,text});
    const idle=async()=>{ const state=await api("GET","/api/bots?messages=0"); return room?!state.groups.find((g:any)=>g.id===group.id)?.busyBotId:!state.bots.find((b:any)=>b.id===bot.id)?.busy; };
    const db=(fn:(db:DatabaseSync)=>any)=>{ const handle=new DatabaseSync(join(fixture.info.dataDir,"messages.db")); try { handle.exec("PRAGMA busy_timeout=5000"); return fn(handle); } finally { handle.close(); } };
    // a first turn, ungated, so the bot's memory scopes exist
    writeFileSync(gate,"");
    await send("first turn");
    await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(1);
    await expect.poll(idle,{timeout:20000}).toBe(true);
    rmSync(gate,{force:true});
    const scopes=db(handle=>handle.prepare("SELECT id, kind FROM memory_scopes").all()) as Array<{id:string;kind:string}>;
    expect(scopes.length,"setup: memory scopes exist").toBeGreaterThan(0);
    // r8 (Opus Medium, row order): the store holds no live or readable "cinnabar" line from an earlier row, so this row's outcome is its own
    expect(db(handle=>Number((handle.prepare("SELECT count(*) AS n FROM memory_records WHERE text LIKE '%cinnabar%' OR (id LIKE 'kept-%' AND (state!='deleted' OR owner_pinned!=0))").get() as any).n)),"setup: nothing left readable by an earlier row").toBe(0);
    db(handle=>{ const pin=handle.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at) VALUES(?,1,?,'constraint',?,'owner-statement','active',1,1,1)");
      for(const [n,scope] of scopes.entries()){ pin.run(`kept-live-${room}-${n}`,scope.id,`Kept turn pin live ${scope.kind} n${n}.`); pin.run(`kept-gone-${room}-${n}`,scope.id,`Kept turn pin cinnabar ${scope.kind} n${n}.`); } });
    // the shared scopes' live lines leave again however this row ends, so later rows see the store as before
    onTestFinished(async()=>{ for(const n of scopes.keys())await api("POST","/api/memory/action",{action:"forget",kind:"record",id:`kept-live-${room}-${n}`}); });
    await send("the owner forgets while this waits");
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    for(const n of scopes.keys())await api("POST","/api/memory/action",{action:"forget",kind:"record",id:`kept-gone-${room}-${n}`});
    writeFileSync(gate,"");
    await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(2);
    await expect.poll(idle,{timeout:20000}).toBe(true);
    const sent=rows().filter(row=>row.threadId===threadId&&row.prompt).at(-1)!;
    // engine calls with no prompt: one per turn, plus the room turn's refused one before its rebuild (the owner's turn is not refused)
    expect(rows().filter(row=>row.threadId===threadId&&!row.prompt),"refused at the second fence and rebuilt").toHaveLength(room?3:2);
    if(room)expect(sent.frame,"the rebuilt room turn's prompt").toContain("Kept turn pin live");
    if(room)expect(sent.frame,"a forgotten pinned line of any scope").not.toContain("cinnabar");
    else {
      // MAIN-RULING 2026-11-27T02:36:43Z (send-fence.ts assertSendFence, FORGETRACE-W2): the owner's own direct turn is sent as built; a
      // forget made while it waits applies from the next turn. The next owner turn holds the live pins and no forgotten line of any scope.
      expect(sent.frame,"ruled: the held owner turn is sent as it was built").toContain("cinnabar");
      await send("the next owner turn");
      await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(3);
      await expect.poll(idle,{timeout:20000}).toBe(true);
      const next=rows().filter(row=>row.threadId===threadId&&row.prompt).at(-1)!;
      expect(next.frame,"the next owner turn's prompt").toContain("Kept turn pin live");
      expect(next.frame,"the next owner turn carried a pinned line forgotten during the turn before").not.toContain("cinnabar");
    }
    const messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.filter((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toHaveLength(room?2:3);
    expect(JSON.stringify(messages),"nothing forgotten in what the owner sees").not.toContain("cinnabar");
    // r8 (Opus Medium: the line above holds with any fake engine): the Forget really happened in the store. Every forgotten pinned line is
    // deleted, unpinned and has no words left (forget.ts forgetInTransaction), so no later read or row can bring it back.
    const gone=db(handle=>handle.prepare("SELECT id, state, owner_pinned, text FROM memory_records WHERE id LIKE ?").all(`kept-gone-${room}-%`)) as Array<{id:string;state:string;owner_pinned:number;text:string}>;
    expect(new Set(gone.map(row=>row.id)).size,"every forgotten line's row").toBe(scopes.length);
    expect(gone.filter(row=>row.state!=="deleted"||row.owner_pinned!==0||row.text!==""),"a forgotten pinned line still readable in the store").toEqual([]);
  },60000);
  // Terminal fallback (Astra), both routes: a rebuild whose own view never comes in time takes the last resort (no memory) once, never a card
  // and never a second wait; every exit leaves the bot (room) free and nothing held, so the next message is answered normally.
  for(const room of [false,true])it(room?"room: a rebuild whose view wait expires takes the last resort once and leaves nothing held":"direct: the owner's turn is not refused by the team move, so no view wait or last resort, and nothing is held",async()=>{
    for(const file of [gate,`${gate}.waiting`,dump])rmSync(file,{force:true});
    const viewGate=join(fixture.info.dataDir,"rebuild-view-gate");
    const bot=(await api("POST","/api/bots",{name:"Wait expires",modelSelection:{instanceId:"twofence",model:"late-1"}})).bot;
    await api("PATCH",`/api/bots/${bot.id}`,{computer:"off",browser:false,composio:false});
    const group=room?(await api("POST","/api/groups",{name:"Wait expires room",memberIds:[bot.id],setup:{bulletin:"",defaultResponder:{kind:"member",botId:bot.id}}})).group:undefined;
    const threadId=group?.threadId??bot.threadId;
    const idle=async()=>{ const state=await api("GET","/api/bots?messages=0"); return room?!state.groups.find((g:any)=>g.id===group.id)?.busyBotId:!state.bots.find((b:any)=>b.id===bot.id)?.busy; };
    const logFrom=readFileSync(fixture.info.logPath,"utf8").length;
    await api("POST",room?`/api/groups/${group.id}/messages`:`/api/bots/${bot.id}/messages`,{threadId,text:"the view never comes"});
    await expect.poll(()=>existsSync(`${gate}.waiting`),{timeout:15000}).toBe(true);
    writeFileSync(`${viewGate}.expire`,"");
    await api("PATCH",`/api/bots/${bot.id}`,{section:"Revoke between the fences"});
    writeFileSync(gate,"");
    await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(1);
    await expect.poll(idle,{timeout:20000}).toBe(true);
    // direct (MAIN-RULING :32681): the owner's turn is not refused, so no rebuild waits for a view and the expiry is never taken
    expect(existsSync(`${viewGate}.expire`)).toBe(!room);
    rmSync(`${viewGate}.expire`,{force:true});
    const served=readFileSync(fixture.info.logPath,"utf8").slice(logFrom);
    expect(served.includes(`recall view not ready after 2000ms on thread ${threadId}; last resort`)).toBe(room);
    expect(served).not.toContain(`thread ${threadId}; re-preparing (2 of 2)`);
    let messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.filter((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toHaveLength(1);
    expect(messages.filter((message:any)=>String(message.tool?.name??"").startsWith("error:")||message.memoryNote==="resend")).toHaveLength(0);
    // nothing held after that exit: the next message is answered
    await api("POST",room?`/api/groups/${group.id}/messages`:`/api/bots/${bot.id}/messages`,{threadId,text:"and the next one"});
    await expect.poll(()=>rows().filter(row=>row.threadId===threadId&&row.prompt).length,{timeout:20000}).toBe(2);
    await expect.poll(idle,{timeout:20000}).toBe(true);
    messages=(await api("GET",`/api/threads/${threadId}/messages?limit=100`)).messages;
    expect(messages.filter((message:any)=>String(message.text??message.content??"").includes("Hello from late"))).toHaveLength(2);
  },60000);
});
