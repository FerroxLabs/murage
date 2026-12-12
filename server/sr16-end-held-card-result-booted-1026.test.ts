// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. SR16 (2) (SWEEP-1210) on a booted server: a backup caught a finished card whose result had not yet reached its
// project room. The restore keeps that result on hold (restore-fence.ts card_delivery) and says Resume posts it, but an ended project
// can never be resumed, so before this fix the result stayed held for good. End (PATCH /api/groups/<id> {channelProject:null}) now
// lets it go and posts it at once. The card, its run, the desk reply and the owed delivery are written by the real project code and
// held by the real restore fence (fenceRestoredSql) before the server boots; every later step is the server's own HTTP route.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const mod = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
/** Before index.ts runs: project sr16-end with one finished card whose result is owed to the room, then the restore fence. */
const HELD = `
  const {Store}=await import(${mod("./store.ts")});
  const {database}=await import(${mod("./database.ts")});
  const {createProjectRows}=await import(${mod("./project-new.ts")});
  const {materializeProjectCreation}=await import(${mod("./project-migration.ts")});
  const {createProjectCard,enqueueCardRun,applyCardRunDispatched}=await import(${mod("./project-cards.ts")});
  const {initializeProjectCardDelivery}=await import(${mod("./project-card-delivery-schema.ts")});
  const {fenceRestoredSql}=await import(${mod("./restore-fence.ts")});
  const {readFileSync,writeFileSync}=await import('node:fs');const {join}=await import('node:path');const {randomUUID}=await import('node:crypto');
  const configPath=join(process.env.MURAGE_DATA_DIR,'config.json');const config=JSON.parse(readFileSync(configPath,'utf8'));
  config.features={...config.features,projectsLead:true,projectsGoals:true,projectsBoard:true,roomsQueue:true,projectsAutonomy:true};writeFileSync(configPath,JSON.stringify(config));
  const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
  const lead=store.createBot({name:'Lead fixture'},{seedMessages:false});store.patchBot(lead.id,{computer:'off',browser:false,composio:false});
  const desk=store.createBot({name:'Desk fixture'},{seedMessages:false});store.patchBot(desk.id,{computer:'off',browser:false,composio:false});
  const now=Date.now(),db=database();
  createProjectRows(db,{clientId:'sr16-end',name:'sr16-end',purpose:'Synthetic restore fixture',members:[lead.id,desk.id],leadBotId:lead.id,mode:'chat'},[{id:lead.id,name:lead.name},{id:desk.id,name:desk.name}],now);
  materializeProjectCreation(store,'sr16-end');const group=store.group('sr16-end');
  const made=createProjectCard(db,{groupId:group.id,title:'Reconcile payments',assigneeBotId:desk.id,actor:{kind:'owner'},memberIds:group.memberIds,now});
  if(!made.ok)throw new Error(made.reason);
  const queued=enqueueCardRun(db,{cardId:made.card.id,actor:{kind:'owner',lineage:{origin:'desktop',rootThreadId:group.threadId,audienceFingerprint:'owner'}},now});
  if(!queued.ok)throw new Error(queued.reason);
  // the run finished on the member's desk and its reply is there; the room delivery was owed when the backup was taken
  const deskThread=store.ensureProjectDesk(desk.id,group.id,group.name,randomUUID()).threadId;
  const reply=store.appendMessage(deskThread,{role:'bot',kind:'text',text:'SR16 fixture result: payments reconciled',turnId:'sr16-turn',from:{botId:desk.id,name:desk.name}});
  // the real dispatch (todo -> doing, the card's generation written onto the run), then the run ended done with that reply
  const started=applyCardRunDispatched(db,{cardId:made.card.id,requestId:queued.requestId,deskThreadId:deskThread,now,actor:{kind:'server'}});
  if(!started.ok)throw new Error(started.reason);
  db.prepare("UPDATE room_requests SET state='done',result_message_id=?,return_bot_id=? WHERE id=?").run(reply.id,lead.id,queued.requestId);
  initializeProjectCardDelivery(db);
  db.prepare("INSERT INTO project_card_delivery_owed(request_id,payload,created_at) VALUES(?,NULL,?)").run(queued.requestId,now);
  fenceRestoredSql(db,'sr16-end-restore');
  writeFileSync(join(process.env.MURAGE_DATA_DIR,'sr16-fixture.json'),JSON.stringify({groupId:group.id,threadId:group.threadId,requestId:queued.requestId}));
`;

describe.skipIf(process.platform !== "linux")("SR16 (2) on a booted server: End posts a finished card's result a restore held", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  let seeded: { groupId: string; threadId: string; requestId: string };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: HELD });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
    seeded = JSON.parse(await (await import("node:fs/promises")).readFile(join(fixture.info.dataDir, "sr16-fixture.json"), "utf8"));
  }, 60000);
  afterAll(async () => { await fixture?.close(); });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, fixture.info.url), { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  /** Whether the card run's delivery is still owed, and whether its result copy is in the project room (GET /api/threads/<room>/messages). */
  const read = async () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    let owed: number;
    try { owed = Number((db.prepare("SELECT count(*) AS n FROM project_card_delivery_owed WHERE request_id=?").get(seeded.requestId) as { n: number }).n); } finally { db.close(); }
    const got = await call("GET", `/api/threads/${seeded.threadId}/messages?limit=200`);
    const room = (got.body?.messages ?? []) as Array<{ text?: string; requestId?: string }>;
    return { owed, result: room.filter(message => message.text === "SR16 fixture result: payments reconciled").length };
  };

  it("the held result is not posted at boot; End answers 200 and posts it to the project room once", async () => {
    // the restore holds it: the boot sweep skipped it, nothing reached the room
    expect(await read()).toEqual({ owed: 1, result: 0 });
    const ended = await call("PATCH", `/api/groups/${seeded.groupId}`, { channelProject: null });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    // base: End leaves it held for good (owed 1, nothing posted); an ended project has no Resume that could post it
    await expect.poll(read, { timeout: 15000, interval: 200 }).toEqual({ owed: 0, result: 1 });
  }, 90000);
});
