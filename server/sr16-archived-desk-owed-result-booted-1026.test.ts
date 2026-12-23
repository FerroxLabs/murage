// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. SR16 (2) (MAIN-RULING :22492) on a booted server: a finished card's result that is owed to its project room is posted
// even when the desk was archived before the delivery ran. The fixture is a crash between End (or Close) writing its rows and its sweep:
// project sr16-ended is ended and sr16-closed is closed, each with one finished card run whose delivery is owed, their desks not archived
// yet. At boot the reconcile (project-migration.ts) archives both desks and then the executor's boot sweep delivers; before this fix
// the result gate refused the archived desk (code=archived), the refusal counted as delivered and the owed row was deleted unposted.
// Negative rows, same boot: on the archived desk a card dispatch and a resume are still refused 'archived' (with an owed row present),
// a delivery with no owed row is still refused, and an owed delivery aimed at any thread but the project's main room is refused.
// Those rows call the gate (authorizeWork) inside the booted server process against its live store, from a probe the fixture installs.
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const mod = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
const SEED = `
  const {Store}=await import(${mod("./store.ts")});
  const {database}=await import(${mod("./database.ts")});
  const {createProjectRows}=await import(${mod("./project-new.ts")});
  const {materializeProjectCreation}=await import(${mod("./project-migration.ts")});
  const {createProjectCard,enqueueCardRun,applyCardRunDispatched}=await import(${mod("./project-cards.ts")});
  const {endProjectRows,setProjectClosed}=await import(${mod("./project-settings.ts")});
  const {initializeProjectCardDelivery}=await import(${mod("./project-card-delivery-schema.ts")});
  const {readFileSync,writeFileSync,existsSync}=await import('node:fs');const {join}=await import('node:path');const {randomUUID}=await import('node:crypto');
  const dir=process.env.MURAGE_DATA_DIR,configPath=join(dir,'config.json');const config=JSON.parse(readFileSync(configPath,'utf8'));
  config.features={...config.features,projectsLead:true,projectsGoals:true,projectsBoard:true,roomsQueue:true,projectsAutonomy:true};writeFileSync(configPath,JSON.stringify(config));
  const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
  const db=database();initializeProjectCardDelivery(db);
  const seeded={};
  for(const name of ['sr16-ended','sr16-closed']){
    const lead=store.createBot({name:'Lead '+name},{seedMessages:false});store.patchBot(lead.id,{computer:'off',browser:false,composio:false});
    const desk=store.createBot({name:'Desk '+name},{seedMessages:false});store.patchBot(desk.id,{computer:'off',browser:false,composio:false});
    const now=Date.now();
    createProjectRows(db,{clientId:name,name,purpose:'Synthetic fixture',members:[lead.id,desk.id],leadBotId:lead.id,mode:'chat'},[{id:lead.id,name:lead.name},{id:desk.id,name:desk.name}],now);
    materializeProjectCreation(store,name);const group=store.group(name);
    const run=()=>{
      const made=createProjectCard(db,{groupId:group.id,title:'Reconcile payments',assigneeBotId:desk.id,actor:{kind:'owner'},memberIds:group.memberIds,now});
      if(!made.ok)throw new Error(made.reason);
      const queued=enqueueCardRun(db,{cardId:made.card.id,actor:{kind:'owner',lineage:{origin:'desktop',rootThreadId:group.threadId,audienceFingerprint:'owner'}},now});
      if(!queued.ok)throw new Error(queued.reason);
      return {cardId:made.card.id,requestId:queued.requestId};
    };
    const deskThread=store.ensureProjectDesk(desk.id,group.id,group.name,randomUUID()).threadId;
    // the card run finished on the member's desk with its reply; its room delivery is owed (the executor's terminal write)
    const done=run();
    const reply=store.appendMessage(deskThread,{role:'bot',kind:'text',text:'SR16 archived-desk result '+name,turnId:'sr16-turn-'+name,from:{botId:desk.id,name:desk.name}});
    const started=applyCardRunDispatched(db,{cardId:done.cardId,requestId:done.requestId,deskThreadId:deskThread,now,actor:{kind:'server'}});
    if(!started.ok)throw new Error(started.reason);
    db.prepare("UPDATE room_requests SET state='done',result_message_id=?,return_bot_id=? WHERE id=?").run(reply.id,lead.id,done.requestId);
    db.prepare("INSERT INTO project_card_delivery_owed(request_id,payload,created_at) VALUES(?,NULL,?)").run(done.requestId,now);
    // a second card of the same project, queued for the same desk (the negative dispatch/resume rows)
    const other=run();
    // End's (or Close's) rows were written; the crash came before its sweep and its desk archive
    if(name==='sr16-ended'){const ended=endProjectRows(db,{groupId:group.id,now});if(!ended.ok)throw new Error(ended.reason);}
    else setProjectClosed(db,{groupId:group.id,at:now});
    db.prepare("UPDATE room_requests SET state='queued',target_thread_id=?,to_bot_id=? WHERE id=?").run(deskThread,desk.id,other.requestId);
    seeded[name]={groupId:group.id,threadId:group.threadId,deskThread,deskBot:desk.id,requestId:done.requestId,otherId:other.requestId};
  }
  // project sr16-endcheck stays live: its card result reads "checking" (its copy chain is deeper than the walk's limit,
  // result-egress.ts COPY_WALK_MAX_DEPTH), so the boot sweep and End's own sweep both keep it owed; End then archives the desk
  const checking=(()=>{
    const name='sr16-endcheck';
    const lead=store.createBot({name:'Lead '+name},{seedMessages:false});store.patchBot(lead.id,{computer:'off',browser:false,composio:false});
    const desk=store.createBot({name:'Desk '+name},{seedMessages:false});store.patchBot(desk.id,{computer:'off',browser:false,composio:false});
    const now=Date.now();
    createProjectRows(db,{clientId:name,name,purpose:'Synthetic fixture',members:[lead.id,desk.id],leadBotId:lead.id,mode:'chat'},[{id:lead.id,name:lead.name},{id:desk.id,name:desk.name}],now);
    materializeProjectCreation(store,name);const group=store.group(name);
    const made=createProjectCard(db,{groupId:group.id,title:'Reconcile payments',assigneeBotId:desk.id,actor:{kind:'owner'},memberIds:group.memberIds,now});
    if(!made.ok)throw new Error(made.reason);
    const queued=enqueueCardRun(db,{cardId:made.card.id,actor:{kind:'owner',lineage:{origin:'desktop',rootThreadId:group.threadId,audienceFingerprint:'owner'}},now});
    if(!queued.ok)throw new Error(queued.reason);
    const deskThread=store.ensureProjectDesk(desk.id,group.id,group.name,randomUUID()).threadId;
    let prev;
    for(let i=0;i<12;i++){const m=store.appendMessage(deskThread,{role:'bot',kind:'text',text:'SR16 chain '+i,turnId:'sr16-chain-'+i,from:{botId:desk.id,name:desk.name},...(prev?{copyOf:{threadId:deskThread,messageIds:[prev.id]}}:{})});prev=m;}
    const reply=store.appendMessage(deskThread,{role:'bot',kind:'text',text:'SR16 archived-desk result '+name,turnId:'sr16-turn-'+name,from:{botId:desk.id,name:desk.name},copyOf:{threadId:deskThread,messageIds:[prev.id]}});
    const started=applyCardRunDispatched(db,{cardId:made.card.id,requestId:queued.requestId,deskThreadId:deskThread,now,actor:{kind:'server'}});
    if(!started.ok)throw new Error(started.reason);
    db.prepare("UPDATE room_requests SET state='done',result_message_id=?,return_bot_id=? WHERE id=?").run(reply.id,lead.id,queued.requestId);
    db.prepare("INSERT INTO project_card_delivery_owed(request_id,payload,created_at) VALUES(?,NULL,?)").run(queued.requestId,now);
    return {groupId:group.id,threadId:group.threadId,deskThread,replyId:reply.id,requestId:queued.requestId};
  })();
  // the check settles when the test asks: the server's own store (executionStore) drops the reply's copy link; the server's
  // periodic retry (retryParkedDelegations -> retryCheckingCards) then attempts the owed delivery again
  const settle=setInterval(async()=>{
    if(!existsSync(join(dir,'sr16-settle')))return;clearInterval(settle);
    const {executionStore}=await import(${mod("./execution-audience.ts")});
    const live=executionStore();live.patchMessage(checking.deskThread,checking.replyId,{copyOf:undefined});
    writeFileSync(join(dir,'sr16-settled.json'),JSON.stringify({found:!!live.messageById(checking.deskThread,checking.replyId),copyOf:live.messageById(checking.deskThread,checking.replyId)?.copyOf??null}));
  },100);settle.unref();
  writeFileSync(join(dir,'sr16-checking.json'),JSON.stringify(checking));
  writeFileSync(join(dir,'sr16-fixture.json'),JSON.stringify(seeded));
  // the probe for the negative rows: once the test asks, the live gate of this server process is called and its answers are written
  const probe=setInterval(async()=>{
    if(!existsSync(join(dir,'sr16-probe-go')))return;clearInterval(probe);
    const {authorizeWork}=await import(${mod("./execution-audience.ts")});
    const out={};
    for(const [name,s] of Object.entries(seeded)){
      const owe=id=>db.prepare("INSERT OR IGNORE INTO project_card_delivery_owed(request_id,payload,created_at) VALUES(?,NULL,?)").run(id,Date.now());
      const unowe=id=>db.prepare("DELETE FROM project_card_delivery_owed WHERE request_id=?").run(id);
      const row=db.prepare("SELECT execution_audience FROM room_requests WHERE id=?").get(s.otherId);
      const tag=row.execution_audience?JSON.parse(String(row.execution_audience)):null;
      const code=r=>r.ok?'ok':r.code;
      const r={};
      // the delivered result again, its owed row gone
      r.deliverNoOwed=code(authorizeWork({edge:'deliver',requestId:s.requestId,fromBotId:s.deskBot,destinationThreadId:s.threadId}));
      // boot settles the ended/closed project's queued run; queued again here so dispatch and resume reach the archived-desk check
      const before=db.prepare("SELECT state FROM room_requests WHERE id=?").get(s.otherId).state;
      db.prepare("UPDATE room_requests SET state='queued' WHERE id=?").run(s.otherId);
      owe(s.otherId);
      r.dispatch=code(authorizeWork({edge:'dispatch',requestId:s.otherId,targetBotId:s.deskBot,targetThreadId:s.deskThread,tag,kind:'card'}));
      r.resume=code(authorizeWork({edge:'resume',requestId:s.otherId,generation:'sr16-probe',botId:s.deskBot,threadId:s.deskThread}));
      unowe(s.otherId);
      db.prepare("UPDATE room_requests SET state=? WHERE id=?").run(before,s.otherId);
      owe(s.requestId);
      r.deliverOwedToDesk=code(authorizeWork({edge:'deliver',requestId:s.requestId,fromBotId:s.deskBot,destinationThreadId:s.deskThread}));
      unowe(s.requestId);
      out[name]=r;
    }
    writeFileSync(join(dir,'sr16-probe.json'),JSON.stringify(out));
  },100);probe.unref();
`;

type Seeded = Record<"sr16-ended" | "sr16-closed", { groupId: string; threadId: string; requestId: string }>;
describe.skipIf(process.platform !== "linux")("SR16 (2) on a booted server: a result owed before the desk archive is posted; the archived desk refuses everything else", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  let seeded: Seeded;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: SEED });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
    seeded = JSON.parse(await readFile(join(fixture.info.dataDir, "sr16-fixture.json"), "utf8"));
  }, 60000);
  afterAll(async () => { await fixture?.close(); });
  /** The owed row, the desk's archive stamp, and how many copies of the result are in the project room (GET /api/threads/<room>/messages). */
  const read = async (name: keyof Seeded) => {
    const s = seeded[name];
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let owed: number;
    try { owed = Number((db.prepare("SELECT count(*) AS n FROM project_card_delivery_owed WHERE request_id=?").get(s.requestId) as { n: number }).n); } finally { db.close(); }
    const response = await fetch(new URL(`/api/threads/${s.threadId}/messages?limit=200`, fixture.info.url), { headers });
    const room = ((await response.json() as any)?.messages ?? []) as Array<{ text?: string }>;
    return { owed, result: room.filter(message => message.text === `SR16 archived-desk result ${name}`).length };
  };

  it.each(["sr16-ended", "sr16-closed"] as const)("boot archives the desk of %s, then the boot sweep posts the owed result once", async name => {
    // base: the gate refused the archived desk, the refusal counted as delivered: owed 0, result 0
    await expect.poll(() => read(name), { timeout: 20000, interval: 250 }).toEqual({ owed: 0, result: 1 });
  }, 60000);

  it("End while the result is still being checked: End archives the desk, the check settles, the late retry posts it once", async () => {
    const c = JSON.parse(await readFile(join(fixture.info.dataDir, "sr16-checking.json"), "utf8")) as { groupId: string; threadId: string; requestId: string };
    const readChecking = async () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      let owed: number;
      try { owed = Number((db.prepare("SELECT count(*) AS n FROM project_card_delivery_owed WHERE request_id=?").get(c.requestId) as { n: number }).n); } finally { db.close(); }
      const response = await fetch(new URL(`/api/threads/${c.threadId}/messages?limit=200`, fixture.info.url), { headers });
      const room = ((await response.json() as any)?.messages ?? []) as Array<{ text?: string }>;
      return { owed, result: room.filter(message => message.text === "SR16 archived-desk result sr16-endcheck").length };
    };
    // the boot sweep met it checking: still owed, nothing posted
    expect(await readChecking()).toEqual({ owed: 1, result: 0 });
    const response = await fetch(new URL(`/api/groups/${c.groupId}`, fixture.info.url), { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ channelProject: null }) });
    expect(response.status, await response.text()).toBe(200);
    // End's own sweep met it checking too; End archived the desk
    expect(await readChecking()).toEqual({ owed: 1, result: 0 });
    await writeFile(join(fixture.info.dataDir, "sr16-settle"), "");
    await expect.poll(() => readFile(join(fixture.info.dataDir, "sr16-settled.json"), "utf8").then(text => JSON.parse(text), () => "pending"), { timeout: 10000, interval: 100 }).toEqual({ found: true, copyOf: null });
    // base: the late retry met the archived desk, the gate refused it and the refusal counted as delivered: owed 0, result 0
    await expect.poll(readChecking, { timeout: 70000, interval: 500 }).toEqual({ owed: 0, result: 1 });
  }, 120000);

  it("negative rows: on the archived desks dispatch and resume stay refused, a delivery not owed or not to the main room is refused", async () => {
    // the boot sweep has run (the owed rows are gone, posted or not), so the probe sees the desks archived and the rows settled
    for (const name of ["sr16-ended", "sr16-closed"] as const) await expect.poll(async () => (await read(name)).owed, { timeout: 20000, interval: 250 }).toBe(0);
    await writeFile(join(fixture.info.dataDir, "sr16-probe-go"), "");
    const file = join(fixture.info.dataDir, "sr16-probe.json");
    await expect.poll(() => readFile(file, "utf8").then(() => true, () => false), { timeout: 10000, interval: 100 }).toBe(true);
    const got = JSON.parse(await readFile(file, "utf8"));
    const want = { deliverNoOwed: "archived", dispatch: "archived", resume: "archived", deliverOwedToDesk: "archived" };
    expect(got).toEqual({ "sr16-ended": want, "sr16-closed": want });
  }, 60000);
});
