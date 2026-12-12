// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
// H82 (DESIGN-EMAILCOLD-1026 r4, MAIN-RULING :20624) on a booted server that restarts on its own data folder. Every row is MADE through the
// email_send tool route of a real owner turn; the app dies inside the send's decision (KILL at decide(), the B2 fixture), so the row is
// `prepared` and its turn is gone; the same data folder boots again with no turn started, and the boot recovery (E-BOOT) decides it cold.
//   W1  Automatic bot, approved contact: the row is sent once with no card and no turn.
//   W2  Ask bot: the row shows its Send / Don't send card with no Flux call; W6 the owner's Send on that card works with no turn.
// Before H82 the boot pass threw at approvals.open (86ed1c00b7) or the row waited for ever (97d6ebc559): no send, no card.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

const FAKE_FLUX = `
  const fs=await import('node:fs');const path=await import('node:path');const dir=process.env.MURAGE_DATA_DIR;
  const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};fs.writeFileSync(file,JSON.stringify(cfg));
  // the shell hands the saved email keys back at every boot (the owner's, and the bot's once it has one)
  const botFile=path.join(dir,'fixture-bot.txt');const bots={};if(fs.existsSync(botFile))bots[fs.readFileSync(botFile,'utf8')]={token:'bot-email-fixture',keyId:'key_bot_fixture'};
  process.env.MURAGE_EMAIL_SECRETS=JSON.stringify({owner:{token:'owner-fixture-token',keyId:'key_owner_fixture'},bots});
  // the app dies between a send's insert and its decision (a crash at decide()), once
  const crash=path.join(dir,'crash-at-decide');
  globalThis.__fixtureCrashAtDecide=()=>{if(fs.existsSync(crash)){fs.rmSync(crash);process.kill(process.pid,'SIGKILL');}};/* W22b: the app dies once right after an own-turn No limits receipt is written, before the move to dispatching */globalThis.__fixtureSkipTick=()=>fs.existsSync(path.join(dir,'skip-tick'));/* W22ot: the gate's wake (runtime.ts:451, its only caller index.ts:10117) does nothing */globalThis.__fixtureSkipWake=()=>fs.existsSync(path.join(dir,'skip-wake'));/* W28b: the owner's #32 retry waits before its request while retry-pause exists */globalThis.__fixtureRetryPause=async(name='retry-pause')=>{const pause=path.join(dir,name);if(!fs.existsSync(pause))return;fs.writeFileSync(pause+'.taken','');while(fs.existsSync(pause))await new Promise(resolve=>setTimeout(resolve,100));};/* W27b boundary: the #21 approve waits before its request while approve-pause exists */globalThis.__fixtureSkipSweep=()=>fs.existsSync(path.join(dir,'skip-sweep'));/* W27b sweep off: the tick's card sweep (runtime.ts:466 -> cards.ts:335) does nothing while skip-sweep exists *//* W12b: the app dies once right after the owner's approve leaves a hold approved_unsent, before its new card; W12c: when the owner's answer reaches the email acceptance, before the row moves (crash-at-accept) */globalThis.__fixtureCrashAt=(name)=>{const c=path.join(dir,name);if(fs.existsSync(c)){fs.rmSync(c);process.kill(process.pid,'SIGKILL');}};globalThis.__fixtureCrashAfterReceipt=()=>{const c=path.join(dir,'crash-after-receipt');if(fs.existsSync(c)){fs.rmSync(c);process.kill(process.pid,'SIGKILL');}};/* W21: the first cold email-send continuation write waits while hold-continuation exists */globalThis.__fixtureHoldContinuation=async(key)=>{const hold=path.join(dir,'hold-continuation');if(!String(key?.id??'').startsWith('email-send:')||!fs.existsSync(hold)||fs.existsSync(hold+'.taken'))return;/* W21w: a hold file naming a send holds only that send */const only=fs.readFileSync(hold,'utf8').trim();if(only&&key.id!=='email-send:'+only)return;fs.writeFileSync(hold+'.taken','');while(fs.existsSync(hold))await new Promise(resolve=>setTimeout(resolve,200));globalThis.__fixtureReleased=key;};/* W21: the released pass is finished when ITS cold authority deletes the continuation (emailColdAuthority finally passes the same frozen proof object it saved; another pass with the same send id has its own) */globalThis.__fixtureContinuationDeleted=(key)=>{if(globalThis.__fixtureReleased===undefined||key!==globalThis.__fixtureReleased)return;globalThis.__fixtureReleased=undefined;fs.writeFileSync(path.join(dir,'hold-continuation.done'),'');};/* W21w: who enters the spend replay (the gate's wake, a tick, a start or a join) while spend-fixture exists */globalThis.__fixtureReplayNote=(what)=>{if(fs.existsSync(path.join(dir,'spend-fixture')))fs.appendFileSync(path.join(dir,'replay.log'),what+'\\n');};
  /* W12d: the send service's clock runs clock-skew ms ahead while that file exists (the reconcile's 1 m .. 2 h reads with no wait) */globalThis.__fixtureSkew=()=>{const s=path.join(dir,'clock-skew');return fs.existsSync(s)?Number(fs.readFileSync(s,'utf8'))||0:0;};
  const {registerHooks}=await import('node:module');
  registerHooks({load(url,context,next){const loaded=next(url,context);if(url.endsWith('/server/decision/implementation.ts')){const head='export async function saveContinuation(key:T.ContinuationKey,parent:T.TurnIdentity):Promise<void>{';const text=String(loaded.source);const tail='export async function deleteContinuation(key:T.ContinuationKey):Promise<void>{';return text.includes(head)?{...loaded,source:text.replace(head,head+'await (globalThis as any).__fixtureHoldContinuation?.(key);').replace(tail,tail+'(globalThis as any).__fixtureContinuationDeleted?.(key);')}:loaded;}if(url.endsWith('/server/email/runtime.ts')){const wake='async replaySpendWaits(): Promise<void> {';return {...loaded,source:String(loaded.source).replace(wake,wake+"(globalThis as any).__fixtureReplayNote?.('wake');if((globalThis as any).__fixtureSkipWake?.())return;")};}if(url.endsWith('/server/email/cards.ts')){const sweep='  async sweep(): Promise<void> {';const text=String(loaded.source);if(!text.includes(sweep))throw new Error('Fixture sweep anchor moved');return {...loaded,source:text.replace(sweep,sweep+'if((globalThis as any).__fixtureSkipSweep?.())return;')};}if(!url.endsWith('/server/email/send-service.ts'))return loaded;
    // the first live decision entry this build has: decideWith (H82 tip, where submit() enters) or decide (before H82)
    const source=String(loaded.source);const anchor=['private async decideWith(row: SendRow, holdForOwner: boolean, authority: ProducerAuthority | undefined, cold: boolean): Promise<SendRow> {','private async decide(row: SendRow, holdForOwner = false): Promise<SendRow> {'].find(text=>source.includes(text));
    if(!anchor)throw new Error('Fixture decide anchor moved');
    const clock='this.now = options.now ?? Date.now;';if(!source.includes(clock))throw new Error('Fixture clock anchor moved');
    return {...loaded,source:source.replace(clock,'this.now = options.now ?? (() => Date.now() + ((globalThis as any).__fixtureSkew?.() ?? 0));').replace(anchor,anchor+'(globalThis as any).__fixtureCrashAtDecide?.();').replace('else this.move(fresh, { state: "approved_unsent", code: entry.check ?? entry.status });','else { this.move(fresh, { state: "approved_unsent", code: entry.check ?? entry.status }); (globalThis as any).__fixtureCrashAt?.("crash-after-unsent"); }').replace('private async acceptApproval(item:PendingQueueApproval,answer:ApprovalAnswer):Promise<void> {',"private async acceptApproval(item:PendingQueueApproval,answer:ApprovalAnswer):Promise<void> {(globalThis as any).__fixtureCrashAt?.('crash-at-accept');").replace('current=this.move(current,{receipt})??this.fresh(row.sendId);','current=this.move(current,{receipt})??this.fresh(row.sendId);(globalThis as any).__fixtureCrashAfterReceipt?.();').replace('const answer = await withEmailSpendBot(row.botId, () => this.client.approve(',"await (globalThis as any).__fixtureRetryPause?.('approve-pause');const answer = await withEmailSpendBot(row.botId, () => this.client.approve(").replace('const answer = await withEmailSpendBot(row.botId, () => this.client.retryHeld(','await (globalThis as any).__fixtureRetryPause?.();const answer = await withEmailSpendBot(row.botId, () => this.client.retryHeld(').replace('  async tick(): Promise<void> {',"  async tick(): Promise<void> {(globalThis as any).__fixtureReplayNote?.('tick');if((globalThis as any).__fixtureSkipTick?.())return;").replace('  replaySpendWaits(): Promise<void> {',"  replaySpendWaits(): Promise<void> {(globalThis as any).__fixtureReplayNote?.(this.spendReplay?'join':'start');")};}});
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));
    if(url.protocol!=='https:')return originalFetch(input,init);
    const method=String(init?.method??'GET').toUpperCase();
    let sent=null;try{sent=method==='POST'&&init?.body?JSON.parse(String(init.body)).client_reference??null:null;}catch{}
    fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({method,host:url.hostname,path:url.pathname,ref:url.searchParams.get('client_reference')??sent})+'\\n');
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const p=url.pathname;
    if(p==='/v1/email/capabilities')return json(200,{object:'email.capabilities',enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
    if(method==='POST'&&p==='/api/desktop/bot-keys')return json(201,{key:'bot-email-fixture',key_id:'key_bot_fixture'});
    if(method==='POST'&&p==='/v1/email/inboxes'){const b=JSON.parse(String(init.body));return json(201,{id:'ibx_fixture',bot_id:b.bot_id,address:'fixture@murage.email',state:'active',send_policy:'auto'});}
    // the owner's inbox switch (send_policy) is taken as asked
    if(method==='PATCH'&&p==='/v1/email/inboxes/ibx_fixture'){const b=JSON.parse(String(init.body));return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',send_policy:b.send_policy});}
    /* W21w: while spend-fixture exists Flux serves the key limits read (the gate's clear, spend-gate.ts:517), at the budget while spend-402 exists, and the first send while spend-402 exists answers Flux's 402 key_budget_reached for the bot key */const spendOn=fs.existsSync(path.join(dir,'spend-fixture'))&&fs.existsSync(path.join(dir,'spend-402'));if(method==='GET'&&p==='/v1/key/limits'&&fs.existsSync(path.join(dir,'spend-fixture'))){const bot=String(init?.headers?.authorization??'').includes('bot-email-fixture');return json(200,{key_id:bot?'key_bot_fixture':'key_account_fixture',key_name:null,key_monthly_budget_usd:50,key_monthly_token_limit:null,spent_usd_this_month:spendOn?50:1,tokens_this_month:0,spend_basis:'customer_billed_sale',resets_at:'2027-01-01T00:00:00Z',as_of:new Date().toISOString()});}if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'&&spendOn&&!fs.existsSync(path.join(dir,'spend-402.sent'))){fs.writeFileSync(path.join(dir,'spend-402.sent'),'');const flat={error:'key_budget_reached',limit:'monthly_spend',key_id:'key_bot_fixture',key_name:null,key_monthly_budget_usd:50,spent_usd_this_month:50,spend_basis:'customer_billed_sale',resets_at:'2027-01-01T00:00:00Z',key_monthly_token_limit:null,tokens_this_month:0,manage_url:'https://fluxrouter.ai/keys'};/* W21n: Flux's real 402 nests the same fields under error.provider_specific_fields (spend-gate.ts:141) */return json(402,fs.existsSync(path.join(dir,'spend-402-nested'))?{error:{message:'key_budget_reached',type:'None',param:'None',code:'402',provider_specific_fields:flat}}:flat);}/* W3: the owner's inbox read is refused while owner-unproven exists (the fence stays up) */if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture'&&fs.existsSync(path.join(dir,'owner-unproven')))return json(503,{error:'unavailable',message:'Try later.'});const paused=path.join(dir,'inbox-paused');if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/resume'){fs.rmSync(paused,{force:true});return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active'});}/* W16: paused at Flux while inbox-paused exists; the owner's resume clears it */if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:fs.existsSync(paused)?'paused':'active',...(fs.existsSync(paused)?{pause:{reason:'owner_paused',resumable_by:'owner'}}:{}),sends_today:0,daily_send_cap:50});
    /* W12d: while lost-send exists a send reaches Flux but its answer is lost (a network failure), and the reconcile read finds no message for it */if(fs.existsSync(path.join(dir,'lost-send'))){if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages')throw new TypeError('fetch failed');if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages')return json(200,{data:[]});}
    /* W27: while hold-202 exists Flux holds a send (202, one approval); the approval read answers 503 while approval-503 exists; approve sends the hold, DELETE withdraws it */const holdFile=path.join(dir,'hold.json');const hold=()=>JSON.parse(fs.readFileSync(holdFile,'utf8'));if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'&&fs.existsSync(path.join(dir,'hold-202'))){const b=JSON.parse(String(init.body));const id='held_'+String(b.client_reference).slice(-12);fs.writeFileSync(holdFile,JSON.stringify({id,state:'held',client_reference:b.client_reference,to:b.to,cc:b.cc??[],subject:b.subject,text:b.text,attachments:[]}));return json(202,{status:'pending_approval',held_id:id,client_reference:b.client_reference,approval:{id:'appr_fixture',held_ids:[id],state:'pending'}});}if(fs.existsSync(holdFile)){if(method==='GET'&&p==='/v1/email/approvals')return json(200,{data:hold().state==='held'?[{id:'appr_fixture',state:'pending',held_ids:[hold().id]}]:[]});if(method==='GET'&&p==='/v1/email/approvals/appr_fixture'){if(fs.existsSync(path.join(dir,'approval-503')))return json(503,{error:'unavailable',message:'Try later.'});const h=hold();return json(200,{id:'appr_fixture',state:h.state==='held'?'pending':h.state,held_ids:[h.id],held:[h]});}if(method==='POST'&&p==='/v1/email/approvals/appr_fixture/approve'){/* W28b: while approve-fails exists Flux approves but the hold fails a check (send_failed) */if(fs.existsSync(path.join(dir,'approve-fails'))){const h={...hold(),state:'send_failed'};fs.writeFileSync(holdFile,JSON.stringify(h));return json(200,{id:'appr_fixture',state:'approved',sends:[{held_id:h.id,status:'send_failed',check:'recipient_check'}]});}const h={...hold(),state:'sent'};fs.writeFileSync(holdFile,JSON.stringify(h));return json(200,{id:'appr_fixture',state:'approved',sends:[{held_id:h.id,status:'sent',message_id:'msg_'+h.id}]});}if(method==='POST'&&p==='/v1/email/held/'+hold().id+'/send'){const h={...hold(),state:'sent'};fs.writeFileSync(holdFile,JSON.stringify(h));return json(200,{status:'sent',message_id:'msg_'+h.id});}if(method==='DELETE'&&p==='/v1/email/held/'+hold().id){fs.writeFileSync(holdFile,JSON.stringify({...hold(),state:'withdrawn'}));return json(200,{id:hold().id,state:'withdrawn'});}}
    // a send Flux takes without a verdict: the row is owed a reconcile
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'){const b=JSON.parse(String(init.body));return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});}
    // the reconcile read finds the message that went out
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages'){const ref=url.searchParams.get('client_reference');return json(200,{data:ref?[{id:'msg_'+ref.slice(-12),client_reference:ref,direction:'outbound'}]:[]});}
    if(method==='GET'&&p==='/v1/email/approvals')return json(200,{data:[]});
    if(method==='POST'&&p.endsWith('/recipients'))return json(200,{});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;

let f: VerificationServer;
let headers: Record<string, string>;
let model = "";
const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = headers) => {
  const response = await fetch(new URL(path, f.info.url), { method, headers: { "content-type": "application/json", ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const dump = () => { try { return existsSync(f.fixtureDumpPath) ? withTurnSecrets(JSON.parse(readFileSync(f.fixtureDumpPath, "utf8"))) : null; } catch { return null; } };
function agentsEnv(value: any): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.env?.MURAGE_COMMS_TOKEN === "string" || typeof value.env?.MURAGE_CRED_FILE === "string") return value.env;
  for (const child of Object.values(value)) { const found = agentsEnv(child); if (found) return found; }
  return undefined;
}
const flux = () => { const file = join(f.info.dataDir, "flux.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };
const sendsOf = (sendId: string) => flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages" && entry.ref === sendId).length;
const rows = () => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT send_id AS id, state, summary, due_at AS dueAt, thread_id AS threadId FROM email_sends ORDER BY created_at").all() as { id: string; state: string; summary: string; dueAt: number | null; threadId: string }[]; }
  finally { db.close(); }
};
const bySubject = (subject: string) => rows().find(row => JSON.parse(row.summary).subject === subject)!;


beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';(await import(${JSON.stringify(new URL('../testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();${FAKE_FLUX}` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
  const instances = await api("GET", "/api/instances");
  model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { await f?.close(); });

const restartHeaders = async () => { headers = { ...headers, "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret }; };
let bot: { id: string; threadId: string };
/** One owner turn makes the send through the email_send tool route; the app dies inside its decision; returns the prepared row's id. */
async function preparedByKilledTurn(marker: string, to: string[], subject: string, start?: () => Promise<unknown>): Promise<string> {
  if (start) await start(); else await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` };
  writeFileSync(join(f.info.dataDir, "crash-at-decide"), "");
  await call("POST", "/api/internal/email/email_send", { to, subject, text: "Hi there" }, auth).catch(() => null);
  await f.stop();
  const row = bySubject(subject);
  // setup, not the behaviour under test: the row is prepared and no turn holds it
  expect(row.state).toBe("prepared");
  return row.id;
}
/** Waits for a condition without asserting it: the row's final assertion below is the one that decides (base RED lands there). */
const until = async (ready: () => boolean | Promise<boolean>, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 250))) if (await ready()) return; };
const cardsOn = async (threadId = bot.threadId) => ((await api("GET", `/api/threads/${threadId}/messages`)).messages as any[]).filter(message => message.card?.emailSend);
const stateOf = (sendId: string) => rows().find(row => row.id === sendId)?.state;

it.skipIf(process.platform !== "linux")("W1 E-SEND / E-BOOT: an Automatic bot's prepared send to an approved contact is sent once after a restart, with no card and no turn", async () => {
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: true });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W1", ["known.person@example.test"], "W1 automatic");
  await f.restart(); await restartHeaders();
  await until(() => !["prepared", "dispatching"].includes(stateOf(sendId) ?? "prepared"));
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: (await cardsOn()).length }).toEqual({ state: "sent", calls: 1, cards: 0 });
}, 240000);

it.skipIf(process.platform !== "linux")("W2 + W6 E-SEND / E-BOOT, E-CARD: an Ask bot's prepared send shows its card after a restart with no Flux call; the owner's Send works with no turn", async () => {
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W2", ["known.person@example.test"], "W2 ask");
  await f.restart(); await restartHeaders();
  const own = async () => (await cardsOn()).filter(message => JSON.stringify(message.card).includes("W2 ask"));
  await until(async () => (await own()).length > 0);
  const cards = await own();
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: cards.length }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
  const card = cards[0].card;
  const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "allow" });
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  await expect.poll(() => stateOf(sendId), { timeout: 20000, interval: 250 }).toBe("sent");
  expect(sendsOf(sendId)).toBe(1);
}, 240000);

// H82 W12a (DESIGN-EMAILCOLD-1026 r4 W12, Astra r33 pass-3 gap: the booted FAKE_FLUX 202 hold): W1, but Flux answers the cold send 202 held
// (one approval, hold-202 fixture). With no turn the hold shows its Send / Don't send card; the owner's Send approves that hold, once.
// Base 86ed1c00b7: the boot pass threw at approvals.open, so the row is never sent to Flux: no hold, no card (RED at the card).
it.skipIf(process.platform !== "linux")("W12a E-SEND / E-BOOT, E-CARD: Automatic bot, Flux holds the cold send (202): its card shows with no turn; the owner's Send approves that hold once", async () => {
  const dir = f.info.dataDir; const approves = () => flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/approvals/appr_fixture/approve").length;
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W12A", ["known.person@example.test"], "W12a held");
  writeFileSync(join(dir, "hold-202"), "");
  let held: unknown = null; let after: unknown = null;
  try {
    await f.restart(); await restartHeaders();
    const own = async () => (await cardsOn()).filter(message => JSON.stringify(message.card).includes("W12a held"));
    await until(async () => (await own()).length > 0, 120000);
    const cards = await own();
    held = { state: stateOf(sendId), calls: sendsOf(sendId), approves: approves(), cards: cards.length };
    if (cards.length) {
      const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: cards[0].card.requestHandle, action: "allow" });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      await until(() => stateOf(sendId) === "sent", 60000);
    }
    after = { state: stateOf(sendId), calls: sendsOf(sendId), approves: approves() };
  } finally { for (const name of ["hold-202", "hold.json"]) rmSync(join(dir, name), { force: true }); }
  expect({ held, after }).toEqual({ held: { state: "held", calls: 1, approves: 0, cards: 1 }, after: { state: "sent", calls: 1, approves: 1 } });
}, 360000);

// H82 THE LEVEL, W4 (DESIGN-EMAILCOLD-1026 r4): a cold decision reads the bot's level NOW, not the level the row was prepared at. The level is
// changed while the app is down (bots.json, the record the store loads at boot), so the boot recovery is the first reader of the new level.
// Base 86ed1c00b7: the boot pass threw at approvals.open, so neither the card nor the send happened.
const setAutoApproveOffline = (value: boolean) => {
  const file = join(f.info.dataDir, "bots.json");
  const records = JSON.parse(readFileSync(file, "utf8")) as unknown[];
  // the bot's default and its per-thread copies (projectBotForTask reads the thread's)
  const level = (settings: any) => settings && typeof settings === "object" && "autoApprove" in settings ? { ...settings, autoApprove: value } : settings;
  writeFileSync(file, JSON.stringify(records.map((record: any) => record.id === bot.id ? { ...record, autoApprove: value, ...(Array.isArray(record.tasks) ? { tasks: record.tasks.map(level) } : {}) } : record)));
};
const ownCards = async (subject: string) => (await cardsOn()).filter(message => JSON.stringify(message.card).includes(subject)).length;

it.skipIf(process.platform !== "linux")("W4a E-SEND / E-BOOT: prepared at Automatic, lowered to Ask before the restart: card, 0 sends", async () => {
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W4A", ["known.person@example.test"], "W4a lowered");
  setAutoApproveOffline(false);
  await f.restart(); await restartHeaders();
  await until(async () => stateOf(sendId) !== "prepared" && await ownCards("W4a lowered") > 0);
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W4a lowered") }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
}, 240000);

it.skipIf(process.platform !== "linux")("W4b E-SEND / E-BOOT: prepared at Ask, raised to Automatic before the restart: sent once, no card", async () => {
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W4B", ["known.person@example.test"], "W4b raised");
  setAutoApproveOffline(true);
  await f.restart(); await restartHeaders();
  await until(() => !["prepared", "dispatching"].includes(stateOf(sendId) ?? "prepared"));
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W4b raised") }).toEqual({ state: "sent", calls: 1, cards: 0 });
}, 240000);

// H82 W15 (DESIGN-EMAILCOLD-1026 r4, FABLE M3 a/b): on an Automatic bot the cold decision still reads the trusted list and the inbox switch.
it.skipIf(process.platform !== "linux")("W15a E-SEND / E-BOOT: Automatic bot, a contact not on the trusted list: card after the restart, 0 sends", async () => {
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W15A", ["first.time@example.test"], "W15a new contact");
  await f.restart(); await restartHeaders();
  await until(async () => stateOf(sendId) !== "prepared" && await ownCards("W15a new contact") > 0);
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W15a new contact") }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
}, 240000);

it.skipIf(process.platform !== "linux")("W15b E-SEND / E-BOOT: Automatic bot, approved contact, inbox switch set to Ask: card after the restart, 0 sends", async () => {
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  await api("POST", `/api/email/bots/${bot.id}/policy`, { policy: "ask" });
  try {
    const sendId = await preparedByKilledTurn("EMAIL_COLD_W15B", ["known.person@example.test"], "W15b inbox ask");
    await f.restart(); await restartHeaders();
    await until(async () => stateOf(sendId) !== "prepared" && await ownCards("W15b inbox ask") > 0);
    expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W15b inbox ask") }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
  } finally {
    // setup for the rows below, not the behaviour under test: the inbox switch is back at Automatic (Flux confirms the raise)
    expect(JSON.stringify(await api("POST", `/api/email/bots/${bot.id}/policy`, { policy: "auto" }))).toContain('"policy":"auto","policyPending":false');
  }
}, 240000);

// H82 E6 (MAIN-RULING :20709): a row made by a turn that is not the owner's direct turn records a not-direct mark at creation; cold, it is
// decided at ask even on an Automatic bot. A 1.0.25-shaped row (no origin) is decided at ask too. Base 468e24a13c read the bot's level (sent).
it.skipIf(process.platform !== "linux")("W14c E-SEND / E-BOOT: a row a routine run made at an Automatic bot shows its card after a restart (map empty after boot), 0 sends", async () => {
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  const routine = (await api("POST", "/api/routines", { botId: bot.id, name: "Mail routine", prompt: "EMAIL_COLD_W14C\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W14C", ["known.person@example.test"], "W14c routine", () => api("POST", `/api/routines/${routine.id}/run`, {}));
  const threadId = rows().find(row => row.id === sendId)!.threadId;
  await f.restart(); await restartHeaders();
  await until(() => stateOf(sendId) !== "prepared");
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: (await cardsOn(threadId)).filter(message => JSON.stringify(message.card).includes("W14c routine")).length }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
}, 240000);

// H82 E6 notDirect leg (FABLE :20840 H-A, ASTRA :20849): the OWNER writes in a routine's own conversation (index.ts:18440 sets conversationCeilings,
// the turn is kind owner-direct, so only notDirect (index.ts:13668) marks it). Cold after a restart it asks at an Automatic bot. Base 468e24a13c sent it.
it.skipIf(process.platform !== "linux")("W14d E-SEND / E-BOOT: the owner's own turn in a routine's conversation at an Automatic bot shows its card after a restart, 0 sends", async () => {
  const threadId = bySubject("W14c routine").threadId;
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W14D", ["known.person@example.test"], "W14d conversation", () => api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "EMAIL_COLD_W14D\n__fixture_hold_authority__" }));
  // setup, not the behaviour under test: the row was made on the routine's conversation, not the bot's main thread
  expect({ thread: rows().find(row => row.id === sendId)!.threadId === threadId, main: threadId === bot.threadId }).toEqual({ thread: true, main: false });
  await f.restart(); await restartHeaders();
  await until(() => stateOf(sendId) !== "prepared");
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: (await cardsOn(threadId)).filter(message => JSON.stringify(message.card).includes("W14d conversation")).length }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
}, 240000);

it.skipIf(process.platform !== "linux")("W25 E-SEND / E-BOOT: a 1.0.25-shaped row (no origin in why) at an Automatic bot is decided at ask after a restart: card, 0 sends", async () => {
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W25", ["known.person@example.test"], "W25 legacy");
  // the row as 1.0.25 wrote it: prepared, why NULL (this build writes the origin there)
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"));
  try { db.prepare("UPDATE email_sends SET why = NULL WHERE send_id = ?").run(sendId); } finally { db.close(); }
  await f.restart(); await restartHeaders();
  await until(async () => stateOf(sendId) !== "prepared");
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: (await cardsOn()).filter(message => JSON.stringify(message.card).includes("W25 legacy")).length }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
}, 240000);

// H82 rule L (DESIGN-EMAILCOLD-1026 r4 L, W17b): the thread of an open send is deleted; the row ends withdrawn(source_changed) and its owner line
// goes to the bot's main thread, once, committed with the row's end. Base 523dd2f092: the row ends with no line anywhere (the thread is gone).
it.skipIf(process.platform !== "linux")("W17b E-CARD thread delete / E-TICK: an open card's routine thread is deleted: withdrawn(source_changed), one 'Not sent: withdrawn' line on the bot's main thread, 0 sends", async () => {
  // its own row: a routine run's send to an address not on the trusted list, carded after the restart whatever the level reader says
  const routine = (await api("POST", "/api/routines", { botId: bot.id, name: "Mail routine L", prompt: "EMAIL_COLD_W17B\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W17B", ["new.person@example.test"], "W17b routine", () => api("POST", `/api/routines/${routine.id}/run`, {}));
  const threadId = rows().find(row => row.id === sendId)!.threadId;
  await f.restart(); await restartHeaders();
  await until(() => stateOf(sendId) === "awaiting_owner"); const carded = stateOf(sendId);
  // setup, not the behaviour under test: the row is on a thread that is not the bot's main thread (its card, an H82 outcome, is asserted below)
  expect({ main: threadId === bot.threadId }).toEqual({ main: false });
  await api("DELETE", `/api/bots/${bot.id}/tasks/${threadId}`);
  await until(() => stateOf(sendId) === "withdrawn", 60000);
  const lines = ((await api("GET", `/api/threads/${bot.threadId}/messages`)).messages as any[]).filter(message => JSON.stringify(message).includes("Not sent: withdrawn")).length;
  expect({ carded, state: stateOf(sendId), calls: sendsOf(sendId), lines }).toEqual({ carded: "awaiting_owner", state: "withdrawn", calls: 0, lines: 1 });
}, 240000);

// H82 E6 peer handoff (MAIN-RULING :20709, FABLE :20840 H-A / :20923, ASTRA :20849): the peer-made row on the email bot's MAIN thread.
// Through the real route (POST /api/internal/delegate-bot, handoff-boundary.ts delegateBotRoute) another bot hands work to the Automatic
// email bot, once from a routine run (the hand-off carries routineAuthority, so the target turn sets routinePeerSources, index.ts:18421-18430)
// and once from the owner's own turn (owner-rooted, depth one). Both land on the email bot's MAIN thread, and below No limits neither turn
// gets the email tools (automation-ancestry.ts:57, admission.ts:82, :85; the "delegated" kind needs EmailMountInput.handoff, which
// index.ts:19753 never passes), so no peer-made row is made there. A pin (green on base too) on that admission gate: it fails the day a
// hand-off turn below No limits can make a row. NOT covered here: No limits turns, whose email calls skip the mount (runtime.ts:520,
// admission.ts:132), and the owner card continuation that inherits a peer source (index.ts:18424), the open E6 peer-leg row.
it.skipIf(process.platform !== "linux")("W14e E-SEND peer handoff: a hand-off onto the Automatic email bot's MAIN thread (from a routine run and from an owner turn) makes no row and calls Flux 0 times", async () => {
  const asker = (await api("POST", "/api/bots", { name: "Asker fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  const routine = (await api("POST", "/api/routines", { botId: asker.id, name: "Hand-off routine", prompt: "W14E_HANDOFF_RUN\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  const tokenOf = (turn: any) => ({ authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` });
  const threadOf = (turn: any) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map((server: any) => server.env?.MURAGE_THREAD_ID).find(Boolean) as string;
  const turnWith = async (tag: string) => { await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(tag), { timeout: 20000 }).toBe(true); return dump(); };
  const results: Record<string, unknown> = {};
  const postsBefore = flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages").length;
  for (const [label, start, tag] of [
    ["routine", () => api("POST", `/api/routines/${routine.id}/run`, {}), "W14E_HANDOFF_RUN"],
    ["owner", () => api("POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, text: "W14E_HANDOFF_ASK\n__fixture_hold_authority__" }), "W14E_HANDOFF_ASK"],
  ] as const) {
    await start();
    const from = await turnWith(tag);
    const marker = `EMAIL_COLD_W14E_${label.toUpperCase()}`;
    const queued = await call("POST", "/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: threadOf(from), toBotId: bot.id, message: `Email the known person. ${marker}\n__fixture_hold_authority__` }, tokenOf(from));
    // setup, not the behaviour under test: the hand-off is taken, then the asking turn ends so the email bot's turn runs
    expect(queued.status, JSON.stringify(queued.body)).toBe(200);
    writeFileSync(join(f.fixtureFinishGateDir, String(from.pid)), "finish");
    const peer = await turnWith(marker);
    // setup, not the behaviour under test: the hand-off turn runs on the email bot's MAIN thread
    expect(threadOf(peer)).toBe(bot.threadId);
    const subject = `W14e ${label}`;
    const sent = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, tokenOf(peer));
    writeFileSync(join(f.fixtureFinishGateDir, String(peer.pid)), "finish");
    results[label] = { status: sent.status, error: sent.body?.error, rows: rows().filter(row => JSON.parse(row.summary).subject === subject).length };
  }
  const posts = flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages").length;
  const refused = { status: 403, error: "Email is not available in this conversation.", rows: 0 };
  expect({ ...results, posts: posts - postsBefore }).toEqual({ routine: refused, owner: refused, posts: 0 });
}, 240000);

// H82 rule C, W16 (DESIGN-EMAILCOLD-1026 r4): the inbox is paused after the row is prepared (while the app is down: Flux and the stored
// binding both say paused), later the owner resumes it through the real route. While paused the cold row is untouched (prepared, no card,
// no Flux call, across the boot pass and a tick); after the resume the next tick decides it. Base 86ed1c00b7: still prepared after the resume.
const pauseOffline = () => {
  writeFileSync(join(f.info.dataDir, "inbox-paused"), "");
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"));
  try { db.prepare("UPDATE email_bindings SET state = 'paused' WHERE bot_id = ?").run(bot.id); } finally { db.close(); }
};
const pausedThenResumed = async (sendId: string, subject: string) => {
  await f.restart(); await restartHeaders();
  // the boot pass and one full tick run while the inbox is paused
  await new Promise(resolve => setTimeout(resolve, 35000));
  const whilePaused = { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards(subject) };
  // setup, not the behaviour under test: the owner's Resume is taken and the inbox is active again
  expect((await call("POST", `/api/email/bots/${bot.id}/resume`, { note: "Back on" })).status).toBe(200);
  return whilePaused;
};
it.skipIf(process.platform !== "linux")("W16a E-SEND / E-BOOT then E-TICK: Automatic bot, inbox paused after prepare: untouched while paused, sent once after the owner resumes", async () => {
  // setup: the level, set while the app is down (W4's offline edit), so no turn left by the rows above holds the thread
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W16A", ["known.person@example.test"], "W16a paused auto");
  pauseOffline();
  const whilePaused = await pausedThenResumed(sendId, "W16a paused auto");
  await until(() => !["prepared", "dispatching"].includes(stateOf(sendId) ?? "prepared"), 70000);
  expect({ whilePaused, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W16a paused auto") } }).toEqual({ whilePaused: { state: "prepared", calls: 0, cards: 0 }, after: { state: "sent", calls: 1, cards: 0 } });
}, 300000);

it.skipIf(process.platform !== "linux")("W16b E-SEND / E-BOOT then E-TICK: Ask bot, inbox paused after prepare: no card while paused, carded after the owner resumes, 0 sends", async () => {
  // setup: the level, set while the app is down (W4's offline edit), so no turn left by the rows above holds the thread
  await f.stop(); setAutoApproveOffline(false); await f.restart(); await restartHeaders();
  const sendId = await preparedByKilledTurn("EMAIL_COLD_W16B", ["known.person@example.test"], "W16b paused ask");
  pauseOffline();
  const whilePaused = await pausedThenResumed(sendId, "W16b paused ask");
  await until(async () => stateOf(sendId) !== "prepared" && await ownCards("W16b paused ask") > 0, 70000);
  expect({ whilePaused, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W16b paused ask") } }).toEqual({ whilePaused: { state: "prepared", calls: 0, cards: 0 }, after: { state: "awaiting_owner", calls: 0, cards: 1 } });
}, 300000);

// H82 W3 (DESIGN-EMAILCOLD-1026 r4, FENCE + WARM, E-TICK): no restart. The owner fence is raised on the running server (the inbox's owner record
// is gone and Flux refuses the owner's re-read, so holdsSends is true, binding-service.ts:235), a real owner turn makes the row through the
// email_send tool route, so it stays `prepared`, and the turn ends. Then Flux answers again: the tick proves the owner (binding-service.ts:259)
// and the next 30 s tick decides the row with no turn. Base 86ed1c00b7: the tick's approvals.open has no turn and throws, the row stays prepared.
const fenceUp = () => {
  writeFileSync(join(f.info.dataDir, "owner-unproven"), "");
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout = 5000"); db.prepare("DELETE FROM email_event_cursor WHERE scope = ?").run(`inbox-owner:${bot.id}`); } finally { db.close(); }
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The row is made by a live owner turn while the fence is up; the turn ends; the fence is dropped; nothing restarts. */
async function preparedUnderFenceWarm(marker: string, subject: string, beforeDrop?: () => Promise<unknown>, to = ["known.person@example.test"]) {
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const turn = dump();
  fenceUp();
  const made = await call("POST", "/api/internal/email/email_send", { to, subject, text: "Hi there" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` });
  writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
  await until(() => !alive(turn.pid));
  await new Promise(resolve => setTimeout(resolve, 2000));
  const sendId = bySubject(subject).id;
  // setup, not the behaviour under test: the call was taken, the row waits `prepared` behind the fence, and its turn is gone
  expect({ status: made.status, state: stateOf(sendId), turnAlive: alive(turn.pid) }).toEqual({ status: 200, state: "prepared", turnAlive: false });
  const whileFenced = { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards(subject) };
  await beforeDrop?.(); rmSync(join(f.info.dataDir, "owner-unproven"), { force: true });
  return { sendId, whileFenced, pid: turn.pid as number };
}
it.skipIf(process.platform !== "linux")("W3a E-SEND / E-TICK (WARM, no restart): Automatic bot, the fence drops after its turn ended: the tick sends the row once, no card, no turn", async () => {
  // setup: the level, set while the app is down (W4's offline edit), so no turn left by the rows above holds the thread; nothing restarts after the row is made
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const { sendId, whileFenced, pid } = await preparedUnderFenceWarm("EMAIL_COLD_W3A", "W3a warm auto");
  await until(() => !["prepared", "dispatching"].includes(stateOf(sendId) ?? "prepared"), 180000);
  expect({ whileFenced, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W3a warm auto"), sameTurn: dump()?.pid === pid } }).toEqual({ whileFenced: { state: "prepared", calls: 0, cards: 0 }, after: { state: "sent", calls: 1, cards: 0, sameTurn: true } });
}, 300000);

it.skipIf(process.platform !== "linux")("W3b E-SEND / E-TICK (WARM, no restart): Ask bot, the fence drops after its turn ended: the tick shows the card, 0 sends, no turn", async () => {
  await f.stop(); setAutoApproveOffline(false); await f.restart(); await restartHeaders();
  const { sendId, whileFenced, pid } = await preparedUnderFenceWarm("EMAIL_COLD_W3B", "W3b warm ask");
  await until(async () => stateOf(sendId) !== "prepared" && await ownCards("W3b warm ask") > 0, 180000);
  expect({ whileFenced, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W3b warm ask"), sameTurn: dump()?.pid === pid } }).toEqual({ whileFenced: { state: "prepared", calls: 0, cards: 0 }, after: { state: "awaiting_owner", calls: 0, cards: 1, sameTurn: true } });
}, 300000);

// H82 W4 E-TICK half (DESIGN-EMAILCOLD-1026 r4 W4, r29 OPUS self-review Medium 1): the W3 WARM fixture, and while the row waits behind the fence
// with its turn gone, the owner changes the thread's level through the real route (PATCH /api/bots/:id/tasks/:threadId, the copy the cold read uses). The tick decides at the level NOW.
// Base 86ed1c00b7: the tick's approvals.open has no turn and throws, the row stays prepared.
it.skipIf(process.platform !== "linux")("W4c E-SEND / E-TICK (WARM): prepared at Automatic, lowered to Ask through the owner's route while fenced: card after the tick, 0 sends", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const { sendId, whileFenced } = await preparedUnderFenceWarm("EMAIL_COLD_W4C", "W4c tick lowered", () => api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: false }));
  await until(async () => stateOf(sendId) !== "prepared" && await ownCards("W4c tick lowered") > 0, 180000);
  expect({ whileFenced, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W4c tick lowered") } }).toEqual({ whileFenced: { state: "prepared", calls: 0, cards: 0 }, after: { state: "awaiting_owner", calls: 0, cards: 1 } });
}, 300000);

it.skipIf(process.platform !== "linux")("W4d E-SEND / E-TICK (WARM): prepared at Ask, raised to Automatic through the owner's route while fenced: sent once after the tick, no card", async () => {
  await f.stop(); setAutoApproveOffline(false); await f.restart(); await restartHeaders();
  const { sendId, whileFenced } = await preparedUnderFenceWarm("EMAIL_COLD_W4D", "W4d tick raised", () => api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true }));
  await until(() => !["prepared", "dispatching"].includes(stateOf(sendId) ?? "prepared"), 180000);
  expect({ whileFenced, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W4d tick raised") } }).toEqual({ whileFenced: { state: "prepared", calls: 0, cards: 0 }, after: { state: "sent", calls: 1, cards: 0 } });
}, 300000);

// H82 W8 (DESIGN-EMAILCOLD-1026 r4 W8, FENCE + WARM, E-TICK; squared with ASTRA :20032): a row made at Ask to a new contact waits behind the fence
// and its turn ends; the owner then raises the thread to No limits (PATCH /api/bots/:id/tasks/:threadId) and a NEW owner turn is live on the thread
// when the fence drops. The tick decides the row cold: the later turn's No limits never reaches it, so the card shows, 0 sends and no receipt.
// Base 86ed1c00b7: the tick opens the row under authorityFor(thread), the live No limits turn, which releases it (receipt, Flux call 1).
const receiptOf = (sendId: string) => { const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true }); try { return (db.prepare("SELECT receipt FROM email_sends WHERE send_id = ?").get(sendId) as { receipt: string | null }).receipt; } finally { db.close(); } };
it.skipIf(process.platform !== "linux")("W8 E-SEND / E-TICK (WARM): Ask row to a new contact, a later owner No limits turn is live on the thread at the tick: card, 0 sends, no receipt", async () => {
  await f.stop(); setAutoApproveOffline(false); await f.restart(); await restartHeaders();
  let live = 0;
  const { sendId, whileFenced, pid } = await preparedUnderFenceWarm("EMAIL_COLD_W8", "W8 later no limits", async () => {
    // setup: the thread goes to No limits through the owner's route, then the owner's next turn starts on it and stays live through the tick
    const raised = await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "EMAIL_COLD_W8_LATER\n__fixture_hold_authority__" });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("EMAIL_COLD_W8_LATER"), { timeout: 20000 }).toBe(true);
    live = dump().pid;
  }, ["new.person@example.test"]);
  try {
    await until(async () => stateOf(sendId) !== "prepared" || sendsOf(sendId) > 0, 180000);
    // setup, not the behaviour under test: the later owner turn is still live on the thread when the row is decided
    expect({ later: live !== pid, alive: alive(live) }).toEqual({ later: true, alive: true });
    await until(async () => await ownCards("W8 later no limits") > 0 || sendsOf(sendId) > 0, 20000);
    expect({ whileFenced, after: { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards("W8 later no limits"), receipt: receiptOf(sendId) } }).toEqual({ whileFenced: { state: "prepared", calls: 0, cards: 0 }, after: { state: "awaiting_owner", calls: 0, cards: 1, receipt: null } });
  } finally { writeFileSync(join(f.fixtureFinishGateDir, String(live)), "finish"); }
}, 300000);

// H82 W21 (DESIGN-EMAILCOLD-1026 r4 W21, rule R4): two background passes overlap on one Automatic row. The tick timer (runtime.ts:457) starts a
// pass every 30 s with no overlap guard. The first pass is held from outside inside its continuation write (emailColdAuthority, after it read the
// row `prepared` and before its move to dispatching) while the next tick sends the row; the held pass is then released and must call nothing.
// A hold inside fake Flux cannot reach R4: the row is already `dispatching` then and the next tick skips it.
// Base 86ed1c00b7: the tick never decides a cold row, so the row stays prepared (RED at `sent`).
it.skipIf(process.platform !== "linux")("W21 E-SEND / E-TICK overlapping E-TICK (WARM): the first pass is held before its move while the next tick sends the row: 1 Flux send, row sent", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const hold = join(f.info.dataDir, "hold-continuation");
  rmSync(`${hold}.taken`, { force: true }); rmSync(`${hold}.done`, { force: true }); writeFileSync(hold, "");
  let sendId = "";
  try {
    ({ sendId } = await preparedUnderFenceWarm("EMAIL_COLD_W21", "W21 overlap"));
    // the first pass takes the hold; the next tick (30 s later) runs while it waits
    await until(() => existsSync(`${hold}.taken`), 150000);
    await until(() => stateOf(sendId) === "sent", 150000);
  } finally { rmSync(hold, { force: true }); }
  // the released pass finishes: its cold authority deletes its continuation after its run returned (a second Flux send lands before that)
  await until(() => existsSync(`${hold}.done`), 30000);
  expect({ held: existsSync(`${hold}.taken`), finished: existsSync(`${hold}.done`), state: stateOf(sendId), calls: sendsOf(sendId) }).toEqual({ held: true, finished: true, state: "sent", calls: 1 });
}, 420000);

// H82 W21 second trigger (DESIGN-EMAILCOLD-1026 r4 W21, E-WAKE racing E-TICK): a cold spend wait is decided only inside the one spend replay
// (send-service.ts:1049; the tick skips spend waits at :1075 and :1078, and the gate's wake calls the same replay, index.ts:10117). Row A's send
// meets Flux's 402 key_budget_reached for the bot key, which arms the gate (spend-gate.ts:733); row B is then decided cold, the gate refuses it
// and it parks `prepared` spend_limit (send-service.ts:516). The next replay of B is held from outside in its continuation write; then the gate's
// key read finds headroom, the refusal clears and the wake fires (spend-gate.ts:594), and a tick runs, both while the replay is held. Nothing may
// be sent while it is held, and once released the row is sent once.
// Base 86ed1c00b7: the tick never decides a cold row (A is never sent, B never parks), so B stays prepared (RED at `sent`).
const codeOf = (sendId: string) => { const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true }); try { return (db.prepare("SELECT code FROM email_sends WHERE send_id = ?").get(sendId) as { code: string | null } | undefined)?.code ?? null; } finally { db.close(); } };
const limitReads = () => flux().filter(entry => entry.method === "GET" && entry.path === "/v1/key/limits").length;
it.skipIf(process.platform !== "linux")("W21w E-SEND / E-WAKE racing E-TICK (WARM): a cold spend wait is held in its replay while the gate clears and a tick runs: nothing sent while held, then 1 Flux send", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const dir = f.info.dataDir; const hold = join(dir, "hold-continuation");
  for (const name of ["hold-continuation.taken", "hold-continuation.done", "spend-402.sent", "replay.log"]) rmSync(join(dir, name), { force: true });
  writeFileSync(join(dir, "spend-fixture"), ""); writeFileSync(join(dir, "spend-402"), "");
  let whileHeld: unknown = null; let sendId = ""; let armed = false; let parked = false; let cleared = false; let joined: string[] = []; let reached = false;
  const notes = () => { const file = join(dir, "replay.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : []; };
  try {
    // setup: row A's send gets the 402 and arms the gate for the bot key
    const { sendId: first } = await preparedUnderFenceWarm("EMAIL_COLD_W21W_A", "W21w arm");
    await until(() => existsSync(join(dir, "spend-402.sent")) && !["prepared", "dispatching"].includes(stateOf(first) ?? "prepared"), 150000); armed = existsSync(join(dir, "spend-402.sent"));
    // setup: row B is decided cold under the armed gate and parks as a spend wait
    ({ sendId } = await preparedUnderFenceWarm("EMAIL_COLD_W21W_B", "W21w wake"));
    await until(() => stateOf(sendId) === "prepared" && codeOf(sendId) === "spend_limit", 150000); parked = codeOf(sendId) === "spend_limit";
    // the next replay of B takes the hold; then the gate's read finds headroom (the refusal clears, the wake fires) and a tick runs
    writeFileSync(hold, sendId);
    await until(() => existsSync(`${hold}.taken`), 150000); const from = notes().length;
    const reads = limitReads(); rmSync(join(dir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await new Promise(resolve => setTimeout(resolve, 35000));
    whileHeld = { state: stateOf(sendId), calls: sendsOf(sendId) };
    // while held: the gate's wake entered the replay (runtime.ts:451) and a tick entered it (send-service.ts:1067), and each found the held replay running (a join)
    const seen = notes().slice(from); joined = ["wake", "tick"].filter(who => seen.some((note, i) => note === who && seen[i + 1] === "join")); reached = true;
  } finally { rmSync(hold, { force: true }); rmSync(join(dir, "spend-402"), { force: true }); if (!reached) rmSync(join(dir, "spend-fixture"), { force: true }); }
  try { await until(() => existsSync(`${hold}.done`), 60000); }
  finally { rmSync(join(dir, "spend-fixture"), { force: true }); } // r35 Medium: spend-fixture goes on every exit (above if the setup threw, here after the released pass), so no later test boots with Flux in the 402 fixture
  expect({ armed, parked, held: existsSync(`${hold}.taken`), cleared, joined, whileHeld, finished: existsSync(`${hold}.done`), state: stateOf(sendId), calls: sendsOf(sendId) }).toEqual({ armed: true, parked: true, held: true, cleared: true, joined: ["wake", "tick"], whileHeld: { state: "prepared", calls: 0 }, finished: true, state: "sent", calls: 1 });
}, 1000000);

// H82 W21n (r35 Medium (iii), the 402 body shape): the W21w spend fixture with Flux's real 402 shape, the budget fields nested under
// error.provider_specific_fields (spend-gate.ts:141-151) instead of the flat body. Row A's send meets that 402 and arms the gate for the bot key
// (flux-email-client.ts -> reportFlux402 -> onBudgetReached spend-gate.ts:733); row B, decided cold, is refused by the gate and parks `prepared`
// spend_limit with 0 sends; once the 402 is gone the gate's key read finds headroom and B is sent once.
// Base 86ed1c00b7: the tick never decides a cold row (B stays prepared, never parked). A decoder that misses the nested shape leaves the gate
// unarmed, so B goes out at once (RED at `parked`).
it.skipIf(process.platform !== "linux")("W21n E-SEND / E-WAKE (WARM): Flux's nested 402 shape arms the gate: a cold row parks as a spend wait with 0 sends, then is sent once", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const dir = f.info.dataDir; rmSync(join(dir, "spend-402.sent"), { force: true });
  for (const name of ["spend-fixture", "spend-402", "spend-402-nested"]) writeFileSync(join(dir, name), "");
  let armed = false; let parked: unknown = null; let sendId = "";
  try {
    // setup: row A's send gets the nested 402
    const { sendId: first } = await preparedUnderFenceWarm("EMAIL_COLD_W21N_A", "W21n arm");
    await until(() => existsSync(join(dir, "spend-402.sent")) && !["prepared", "dispatching"].includes(stateOf(first) ?? "prepared"), 150000); armed = existsSync(join(dir, "spend-402.sent"));
    ({ sendId } = await preparedUnderFenceWarm("EMAIL_COLD_W21N_B", "W21n park"));
    await until(() => (stateOf(sendId) === "prepared" && codeOf(sendId) === "spend_limit") || sendsOf(sendId) > 0, 150000);
    parked = { state: stateOf(sendId), code: codeOf(sendId), calls: sendsOf(sendId) };
    rmSync(join(dir, "spend-402"), { force: true });
    await until(() => stateOf(sendId) === "sent", 150000);
  } finally { for (const name of ["spend-402", "spend-402-nested", "spend-fixture"]) rmSync(join(dir, name), { force: true }); }
  expect({ armed, parked, state: stateOf(sendId), calls: sendsOf(sendId) }).toEqual({ armed: true, parked: { state: "prepared", code: "spend_limit", calls: 0 }, state: "sent", calls: 1 });
}, 600000);

// H82 W22 E-WAKE leg (DESIGN-EMAILCOLD-1026 r4 W22, rule A send-service.ts:411) on the booted server and the W21w spend fixture: the owner's own
// No limits turn's first send meets Flux's 402 and arms the gate; its send to a new contact is released (its receipt, send-service.ts:467), the
// gate refuses the call and the row parks `prepared` spend_limit with the receipt kept (send-service.ts:515); the turn ends and the owner lowers
// the thread to Ask through the owner's route. When the gate's key read finds headroom, the wake's replay decides the row cold: the owner already
// released this exact payload, so it is sent once with no card. (The E-TICK leg is W22 in no-limits-1019.test.ts, the E-BOOT leg is W22b below.)
// The No limits turn's engine starts once more under a new generation after its first launch, so its token and finish gate are the live process's.
// Base 97d6ebc559 (the design's wake base): the replay has no turn for the No limits receipt, so the row stays prepared (RED at `sent`).
// 86ed1c00b7 is GREEN here (its spend replay dispatched a receipt row directly, before 97d6 routed it through the decision).
async function releasedThenParked(marker: string, subject: string) {
  const dir = f.info.dataDir;
  const out = { armed: false, parked: false, released: false, sendId: "" };
  // setup: the thread goes to No limits through the owner's route and the owner's turn starts on it (before the gate arms: an armed gate refuses a new turn)
  const raised = await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  expect(raised.status, JSON.stringify(raised.body)).toBe(200);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const early = dump().pid as number;
  await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 20000);
  const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
  // setup: the turn's first send meets Flux's 402 for the bot key and arms the gate; its send to a new contact is then refused by the gate and parks
  const first = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject: `${subject} arm`, text: "Hi there" }, auth);
  await until(() => existsSync(join(dir, "spend-402.sent")), 30000); out.armed = existsSync(join(dir, "spend-402.sent"));
  const made = await call("POST", "/api/internal/email/email_send", { to: ["new.person@example.test"], subject, text: "Hi there" }, auth);
  out.sendId = bySubject(subject)?.id ?? "";
  await until(() => stateOf(out.sendId) === "prepared" && codeOf(out.sendId) === "spend_limit", 30000);
  out.parked = codeOf(out.sendId) === "spend_limit"; out.released = Boolean(out.sendId) && receiptOf(out.sendId) !== null;
  writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
  await until(() => !alive(turn.pid), 60000);
  // setup, not the behaviour under test: both calls were taken in the live No limits turn, the turn is gone, and the owner lowers the thread to Ask
  expect({ first: first.status, made: made.status, turnAlive: alive(turn.pid) }).toEqual({ first: 200, made: 200, turnAlive: false });
  const lowered = await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: false, fullAccess: false, noLimits: false });
  expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
  return out;
}
const spendFixtureOn = () => { const dir = f.info.dataDir; rmSync(join(dir, "spend-402.sent"), { force: true }); writeFileSync(join(dir, "spend-fixture"), ""); writeFileSync(join(dir, "spend-402"), ""); };
const spendFixtureOff = () => { for (const name of ["spend-402", "spend-fixture"]) rmSync(join(f.info.dataDir, name), { force: true }); };
it.skipIf(process.platform !== "linux")("W22w E-SEND / E-WAKE (WARM): released in the owner's No limits turn, parked by the spend gate, thread lowered to Ask: sent once after the wake, no card", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W22w released"; let row = { armed: false, parked: false, released: false, sendId: "" }; let cleared = false; let seen = {};
  spendFixtureOn();
  try {
    row = await releasedThenParked("EMAIL_COLD_W22W", subject);
    // every tick does nothing from here (the tick also replays spend waits, send-service.ts:1068): only the gate's wake (index.ts:10117) can send the row
    writeFileSync(join(f.info.dataDir, "skip-tick"), "");
    const reads = limitReads(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await until(async () => stateOf(row.sendId) === "sent" && await ownCards(subject) === 0, 120000); seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) }; // read while ticks are still off
  } finally { spendFixtureOff(); rmSync(join(f.info.dataDir, "skip-tick"), { force: true }); }
  expect({ armed: row.armed, parked: row.parked, released: row.released, cleared, ...seen }).toEqual({ armed: true, parked: true, released: true, cleared: true, state: "sent", calls: 1, cards: 0 });
}, 1000000);

// W22 E-BOOT leg: the own-turn release is cut by the app dying right after its receipt (send-service.ts:468), before the move to dispatching, so
// the row is `prepared` with the No limits receipt and its turn is gone; the thread is lowered to Ask while the app is down; the boot recovery
// decides it cold. Base 86ed1c00b7: the boot pass has no turn for the row (approvals.open throws), so it stays prepared (RED at `sent`).
const lowerOffline = () => {
  const file = join(f.info.dataDir, "bots.json");
  const level = (settings: any) => settings && typeof settings === "object" && "autoApprove" in settings ? { ...settings, autoApprove: false, fullAccess: false, noLimits: false } : settings;
  writeFileSync(file, JSON.stringify((JSON.parse(readFileSync(file, "utf8")) as any[]).map(record => record.id === bot.id ? { ...level(record), ...(Array.isArray(record.tasks) ? { tasks: record.tasks.map(level) } : {}) } : record)));
};
it.skipIf(process.platform !== "linux")("W22b E-SEND / E-BOOT: released in the owner's No limits turn, the app died before the call, thread lowered to Ask: sent once after the restart, no card", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W22b released"; let seen = {};
  // setup: the thread goes to No limits through the owner's route and the owner's turn starts on it
  const raised = await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  expect(raised.status, JSON.stringify(raised.body)).toBe(200);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "EMAIL_COLD_W22B\n__fixture_hold_authority__" });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("EMAIL_COLD_W22B"), { timeout: 20000 }).toBe(true);
  const early = dump().pid as number;
  await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes("EMAIL_COLD_W22B"); }, 20000);
  writeFileSync(join(f.info.dataDir, "crash-after-receipt"), "");
  await call("POST", "/api/internal/email/email_send", { to: ["new.person@example.test"], subject, text: "Hi there" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` }).catch(() => null);
  await f.stop();
  const sendId = bySubject(subject).id;
  // setup, not the behaviour under test: the app died after the release, so the row is prepared with its No limits receipt, and no turn holds it
  expect({ state: stateOf(sendId), released: receiptOf(sendId) !== null, crashed: !existsSync(join(f.info.dataDir, "crash-after-receipt")) }).toEqual({ state: "prepared", released: true, crashed: true });
  lowerOffline();
  // every tick does nothing across this boot (recover() ends with one, send-service.ts:1116): only the recovery decision itself (:1104) can send the row
  writeFileSync(join(f.info.dataDir, "skip-tick"), "");
  try {
    await f.restart(); await restartHeaders();
    await until(async () => stateOf(sendId) === "sent" && await ownCards(subject) === 0, 120000); seen = { state: stateOf(sendId), calls: sendsOf(sendId), cards: await ownCards(subject) }; // read while ticks are still off
  } finally { rmSync(join(f.info.dataDir, "skip-tick"), { force: true }); }
  expect(seen).toEqual({ state: "sent", calls: 1, cards: 0 });
}, 1000000);

// W22 owner-Send-receipt variant (DESIGN-EMAILCOLD-1026 r4 W22 "same for a row with the owner's Send receipt", rule A's owner half,
// releasedFor send-service.ts:51). The only writes of an owner receipt are the owner's Send (send-service.ts:592, :599) and resend (:771); a
// local refusal moves an owner-sent row to awaiting_owner with the receipt cleared (:568), so the receipt row comes back to `prepared` only as
// a spend wait (:515, receipt kept). Setup: in the owner's Automatic turn the first send meets Flux's 402 and arms the gate; the send to a new
// contact shows its card, the owner presses Send (POST /api/threads/:id/respond -> acceptApproval -> ownerSend :169), the gate refuses the call
// and the row parks. The turn ends and the owner lowers the thread to Ask. Then the owner's answer is the release: sent once, no second card.
// PRESERVATION on both bases (86ed1c00b7 send-service.ts:866-869 and 97d6ebc559 :893 dispatch an owner-receipt spend wait directly from the
// replay), so these legs are proven by the targeted mutant (the owner half of releasedFor removed: a second card, 0 sends).
async function ownerSentThenParked(marker: string, subject: string, to: string) {
  const dir = f.info.dataDir;
  const out = { armed: false, carded: false, answered: 0, parked: false, ownerReceipt: false, sendId: "" };
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  // the engine may start once more under a new generation: the token and finish gate are the live process's
  const early = dump().pid as number;
  await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 8000);
  const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
  const first = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject: `${subject} arm`, text: "Hi there" }, auth);
  await until(() => existsSync(join(dir, "spend-402.sent")), 30000); out.armed = existsSync(join(dir, "spend-402.sent"));
  const made = call("POST", "/api/internal/email/email_send", { to: [to], subject, text: "Hi there" }, auth);
  await until(async () => (await ownCards(subject)) > 0, 30000);
  const card = (await cardsOn()).find(message => JSON.stringify(message.card).includes(subject))?.card;
  out.carded = Boolean(card); out.sendId = bySubject(subject)?.id ?? "";
  const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card?.requestHandle, action: "allow" });
  out.answered = answered.status;
  await until(() => stateOf(out.sendId) === "prepared" && codeOf(out.sendId) === "spend_limit", 30000);
  out.parked = codeOf(out.sendId) === "spend_limit";
  const receipt = receiptOf(out.sendId); out.ownerReceipt = receipt !== null && JSON.parse(receipt).device === "decision:owner"; // acceptApproval's ownerSend (send-service.ts:169)
  await made.catch(() => null);
  writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
  await until(() => !alive(turn.pid), 60000);
  // setup, not the behaviour under test: the owner's Send was taken in the live turn, the turn is gone, and the owner lowers the thread to Ask
  expect({ first: first.status, turnAlive: alive(turn.pid) }).toEqual({ first: 200, turnAlive: false });
  const lowered = await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: false, fullAccess: false, noLimits: false });
  expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
  return out;
}
const ownerSetup = { armed: true, carded: true, answered: 200, parked: true, ownerReceipt: true };
it.skipIf(process.platform !== "linux")("W22ow E-SEND / E-WAKE (WARM): the owner pressed Send, the spend gate parked it, thread lowered to Ask: sent once after the wake, no second card", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W22ow owner sent"; let row = { ...ownerSetup, sendId: "" } as Awaited<ReturnType<typeof ownerSentThenParked>>; let cleared = false; let seen = {};
  spendFixtureOn();
  try {
    row = await ownerSentThenParked("EMAIL_COLD_W22OW", subject, "owner.wake@example.test");
    // every tick does nothing from here: only the gate's wake (index.ts:10117) can send the row
    writeFileSync(join(f.info.dataDir, "skip-tick"), "");
    const reads = limitReads(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await until(async () => stateOf(row.sendId) === "sent" || await ownCards(subject) > 1, 120000); seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) }; // read while ticks are still off
  } finally { spendFixtureOff(); rmSync(join(f.info.dataDir, "skip-tick"), { force: true }); }
  const { sendId: _id, ...setup } = row;
  expect({ setup, cleared, ...seen }).toEqual({ setup: ownerSetup, cleared: true, state: "sent", calls: 1, cards: 1 });
}, 1000000);

// E-BOOT leg of the same row: the app stops while the row waits and boots with the 402 gone. recover() leaves a spend wait to the replay
// (send-service.ts:1103, :1116, :1049); the gate's refusal is persisted (spend-gate.ts:334), so the row is released after the boot's own key
// read finds headroom (the limits read stays served: spend-fixture is kept, only spend-402 is dropped).
it.skipIf(process.platform !== "linux")("W22ob E-SEND / E-BOOT: the owner pressed Send, the spend gate parked it, thread lowered to Ask, app restarted: sent once, no second card", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W22ob owner sent"; let row = { ...ownerSetup, sendId: "" } as Awaited<ReturnType<typeof ownerSentThenParked>>; let seen = {};
  spendFixtureOn();
  try {
    row = await ownerSentThenParked("EMAIL_COLD_W22OB", subject, "owner.boot@example.test");
    await f.stop(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await f.restart(); await restartHeaders();
    await until(async () => stateOf(row.sendId) === "sent" || await ownCards(subject) > 1, 120000); seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) };
  } finally { spendFixtureOff(); }
  const { sendId: _id, ...setup } = row;
  expect({ setup, ...seen }).toEqual({ setup: ownerSetup, state: "sent", calls: 1, cards: 1 });
}, 1000000);

// E-TICK leg of the same row: the gate's wake does nothing (skip-wake, test loader on runtime.ts:451), ticks stay on, so the 30 s tick's spend
// replay (send-service.ts:1068 -> :1049) is the only pass that can send the row once the gate's key read clears.
it.skipIf(process.platform !== "linux")("W22ot E-SEND / E-TICK (WARM): the owner pressed Send, the spend gate parked it, thread lowered to Ask, the wake does nothing: sent once by the tick, no second card", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W22ot owner sent"; let row = { ...ownerSetup, sendId: "" } as Awaited<ReturnType<typeof ownerSentThenParked>>; let cleared = false; let seen = {};
  spendFixtureOn();
  try {
    row = await ownerSentThenParked("EMAIL_COLD_W22OT", subject, "owner.tick@example.test");
    writeFileSync(join(f.info.dataDir, "skip-wake"), "");
    const reads = limitReads(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await until(async () => stateOf(row.sendId) === "sent" || await ownCards(subject) > 1, 120000); seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) }; // read while the wake is still off
  } finally { spendFixtureOff(); rmSync(join(f.info.dataDir, "skip-wake"), { force: true }); }
  const { sendId: _id, ...setup } = row;
  expect({ setup, cleared, ...seen }).toEqual({ setup: ownerSetup, cleared: true, state: "sent", calls: 1, cards: 1 });
}, 1000000);

// H82 W11 (a) (DESIGN-EMAILCOLD-1026 r4 W11, SPEND, "bot lowered to Ask while waiting"): in the owner's Automatic turn the first send meets
// Flux's 402 and arms the gate; the second send, to a known contact, is approved by the live turn's Automatic level (no card, no owner
// receipt), the gate refuses the call and the row parks `prepared` spend_limit with its origin kept (send-service.ts:515). The turn ends and
// the owner lowers the thread to Ask. The replay decides the row at the level NOW (:1058 -> decide :404): the card, 0 sends.
// Base 86ed1c00b7: the replay dispatches the parked row directly, so it is sent after the owner lowered the thread (RED: sent, calls 1, no card).
// Base 97d6ebc559 (:893): the replay sends an Ask row to decideUnderTurn, which with no turn keeps it waiting for ever (RED: prepared, no card).
async function autoApprovedThenParked(marker: string, subject: string, change?: () => Promise<{ status: number; body: any }>) {
  const dir = f.info.dataDir;
  const out = { armed: false, parked: false, cardsWhileParked: -1, ownerReceipt: false, sendId: "" };
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  // the engine may start once more under a new generation: the token and finish gate are the live process's
  const early = dump().pid as number;
  await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 8000);
  const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
  const first = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject: `${subject} arm`, text: "Hi there" }, auth);
  await until(() => existsSync(join(dir, "spend-402.sent")), 30000); out.armed = existsSync(join(dir, "spend-402.sent"));
  const made = call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, auth);
  await until(() => { out.sendId = bySubject(subject)?.id ?? ""; return Boolean(out.sendId) && stateOf(out.sendId) === "prepared" && codeOf(out.sendId) === "spend_limit"; }, 30000);
  out.parked = codeOf(out.sendId) === "spend_limit"; out.cardsWhileParked = await ownCards(subject);
  const receipt = receiptOf(out.sendId); out.ownerReceipt = receipt !== null && JSON.parse(receipt).device === "decision:owner";
  await made.catch(() => null);
  writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
  await until(() => !alive(turn.pid), 60000);
  // setup, not the behaviour under test: the turn approved and parked the row itself, the turn is gone, and the owner lowers the thread to Ask
  expect({ first: first.status, turnAlive: alive(turn.pid) }).toEqual({ first: 200, turnAlive: false });
  const lowered = change ? await change() : await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: false, fullAccess: false, noLimits: false });
  expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
  return out;
}
const autoSetup = { armed: true, parked: true, cardsWhileParked: 0, ownerReceipt: false };
it.skipIf(process.platform !== "linux")("W11aw E-SEND / E-WAKE (WARM): approved by the Automatic turn, parked by the spend gate, thread lowered to Ask while waiting: card after the wake, 0 sends", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W11aw lowered"; let row = { ...autoSetup, sendId: "" } as Awaited<ReturnType<typeof autoApprovedThenParked>>; let cleared = false; let seen = {};
  spendFixtureOn();
  try {
    row = await autoApprovedThenParked("EMAIL_COLD_W11AW", subject);
    // every tick does nothing from here: only the gate's wake (index.ts:10117) can decide the row
    writeFileSync(join(f.info.dataDir, "skip-tick"), "");
    const reads = limitReads(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await until(async () => stateOf(row.sendId) !== "prepared" || sendsOf(row.sendId) > 0 || await ownCards(subject) > 0, 120000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) }; // read while ticks are still off
  } finally { spendFixtureOff(); rmSync(join(f.info.dataDir, "skip-tick"), { force: true }); }
  const { sendId: _id, ...setup } = row;
  expect({ setup, cleared, ...seen }).toEqual({ setup: autoSetup, cleared: true, state: "awaiting_owner", calls: 0, cards: 1 });
}, 1000000);

// E-TICK leg of W11 (a): the gate's wake does nothing (skip-wake), so the 30 s tick's spend replay (send-service.ts:1068 -> :1049) decides it.
it.skipIf(process.platform !== "linux")("W11at E-SEND / E-TICK (WARM): approved by the Automatic turn, parked by the spend gate, thread lowered to Ask while waiting, the wake does nothing: card after the tick, 0 sends", async () => {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  const subject = "W11at lowered"; let row = { ...autoSetup, sendId: "" } as Awaited<ReturnType<typeof autoApprovedThenParked>>; let cleared = false; let seen = {};
  spendFixtureOn();
  try {
    row = await autoApprovedThenParked("EMAIL_COLD_W11AT", subject);
    writeFileSync(join(f.info.dataDir, "skip-wake"), "");
    const reads = limitReads(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await until(async () => stateOf(row.sendId) !== "prepared" || sendsOf(row.sendId) > 0 || await ownCards(subject) > 0, 120000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) }; // read while the wake is still off
  } finally { spendFixtureOff(); rmSync(join(f.info.dataDir, "skip-wake"), { force: true }); }
  const { sendId: _id, ...setup } = row;
  expect({ setup, cleared, ...seen }).toEqual({ setup: autoSetup, cleared: true, state: "awaiting_owner", calls: 0, cards: 1 });
}, 1000000);

// H82 W11 (b) and (c) (DESIGN-EMAILCOLD-1026 r4 W11): the same Automatic-approved spend wait, the thread stays Automatic, and while it waits
// (b) the owner removes the contact's trust (POST /api/email/bots/:id/trusted-remove) or (c) sets the inbox switch to Ask (POST .../policy).
// The replay decides the row at the trusted list and switch NOW (:1058 -> decide :404 -> decideWith): the card, 0 sends.
// Base 86ed1c00b7: the replay dispatches the parked row directly (:867-868): (b) and (c) sent. Base 97d6ebc559 (:893): (b) the replay reads
// the level and switch but not the trusted list and dispatches it (:896-898): sent; (c) decideUnderTurn with no turn keeps it waiting: no card.
const W11_CHANGES = {
  b: { set: () => call("POST", `/api/email/bots/${bot.id}/trusted-remove`, { entry: "known.person@example.test" }), undo: async () => { await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" }); } },
  c: { set: () => call("POST", `/api/email/bots/${bot.id}/policy`, { policy: "ask" }), undo: async () => { expect(JSON.stringify(await api("POST", `/api/email/bots/${bot.id}/policy`, { policy: "auto" }))).toContain('"policy":"auto","policyPending":false'); } },
} as const;
/** One W11 leg: `off` names the trigger switched off (skip-tick: only the gate's wake decides; skip-wake: only the 30 s tick does). */
async function w11Leg(change: keyof typeof W11_CHANGES, off: "skip-tick" | "skip-wake", marker: string, subject: string) {
  await f.stop(); setAutoApproveOffline(true); await f.restart(); await restartHeaders();
  let row = { ...autoSetup, sendId: "" } as Awaited<ReturnType<typeof autoApprovedThenParked>>; let cleared = false; let seen = {};
  spendFixtureOn();
  try {
    row = await autoApprovedThenParked(marker, subject, W11_CHANGES[change].set);
    writeFileSync(join(f.info.dataDir, off), "");
    const reads = limitReads(); rmSync(join(f.info.dataDir, "spend-402"), { force: true });
    await until(() => limitReads() > reads, 150000); cleared = limitReads() > reads;
    await until(async () => stateOf(row.sendId) !== "prepared" || sendsOf(row.sendId) > 0 || await ownCards(subject) > 0, 120000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    seen = { state: stateOf(row.sendId), calls: sendsOf(row.sendId), cards: await ownCards(subject) }; // read while the other trigger is still off
  } finally { spendFixtureOff(); rmSync(join(f.info.dataDir, off), { force: true }); await W11_CHANGES[change].undo(); }
  const { sendId: _id, ...setup } = row;
  return { setup, cleared, ...seen };
}
const W11_WANT = { setup: autoSetup, cleared: true, state: "awaiting_owner", calls: 0, cards: 1 };
it.skipIf(process.platform !== "linux")("W11bw E-SEND / E-WAKE (WARM): approved by the Automatic turn, parked by the spend gate, the contact's trust removed while waiting: card after the wake, 0 sends", async () => {
  const seen = await w11Leg("b", "skip-tick", "EMAIL_COLD_W11BW", "W11bw untrusted");
  expect(seen).toEqual(W11_WANT);
}, 1000000);
it.skipIf(process.platform !== "linux")("W11bt E-SEND / E-TICK (WARM): approved by the Automatic turn, parked by the spend gate, the contact's trust removed while waiting, the wake does nothing: card after the tick, 0 sends", async () => {
  const seen = await w11Leg("b", "skip-wake", "EMAIL_COLD_W11BT", "W11bt untrusted");
  expect(seen).toEqual(W11_WANT);
}, 1000000);
it.skipIf(process.platform !== "linux")("W11cw E-SEND / E-WAKE (WARM): approved by the Automatic turn, parked by the spend gate, inbox switch set to Ask while waiting: card after the wake, 0 sends", async () => {
  const seen = await w11Leg("c", "skip-tick", "EMAIL_COLD_W11CW", "W11cw inbox ask");
  expect(seen).toEqual(W11_WANT);
}, 1000000);
it.skipIf(process.platform !== "linux")("W11ct E-SEND / E-TICK (WARM): approved by the Automatic turn, parked by the spend gate, inbox switch set to Ask while waiting, the wake does nothing: card after the tick, 0 sends", async () => {
  const seen = await w11Leg("c", "skip-wake", "EMAIL_COLD_W11CT", "W11ct inbox ask");
  expect(seen).toEqual(W11_WANT);
}, 1000000);

// H82 E2 at approve() on the booted server (ASTRA :23236 / :23278: W27 in no-limits-1019.test.ts injects coldSourceOk). The owner's No limits
// turn in the bot's own TASK thread sends; Flux holds it (202) and the hold's approval read answers 503, so the row stays `held` with the turn's
// unused receipt (send-service.ts:547 -> approve() retry_later). The turn ends. The owner deletes the task (DELETE /api/bots/:id/tasks/:threadId,
// index.ts:41943; no email handler runs, so the row stays held) and Flux answers again. The next 30 s tick runs send.tick() BEFORE the card
// sweep (runtime.ts:462 then :466): its E9 re-approve (send-service.ts:1087) reaches approve(), whose source check (:645) reads the real
// emailColdSourceOk (index.ts:17876, connectorThread null for the deleted task): 0 approves. The withdraw itself is shared with the card sweep
// (cards.ts:339 -> threadGone, send-service.ts:387-391), and the entry check and the #21 boundary (:660) each stop the approve alone, so this
// case proves the two together (r41 REVERT2 RED, NOOP/REVERT/BOUNDARY alone GREEN). The boundary case proves :660 alone: approve() passes its
// entry check with the task still there, the fixture holds it just before its #21 request, the owner deletes the task, and the boundary makes
// no request. The sweep-off case proves the entry check (:646-649) alone: the fixture switches the card sweep off before the owner deletes the
// task, so only approve() can withdraw the row; with the entry check gone the boundary puts it back to held and it stays held. The control keeps the task.
// Base 4cd8da46a4 (before the r33 source check in approve()): the tick approves the hold of a deleted conversation (RED: sent, approves 1).
const approvesOf = () => flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/approvals/appr_fixture/approve").length;
const W27_WANT: Record<string, unknown> = {
  "source changes: the owner deletes the task": { state: "withdrawn", code: "source_changed", approves: 0, withdraws: 1 },
  "source changes at the #21 boundary: the owner deletes the task while approve() waits": { state: "withdrawn", code: "source_changed", approves: 0, withdraws: 1 },
  "source changes before approve(), card sweep off: the owner deletes the task": { state: "withdrawn", code: "source_changed", approves: 0, withdraws: 1 },
  "control, source unchanged": { state: "sent", code: null, approves: 1, withdraws: 0 },
};
(process.platform !== "linux" ? it.skip : it).each(Object.keys(W27_WANT))("W27b E2 / E-TICK (WARM): a Flux hold of the owner's No limits turn in a bot task, no turn holds it at the tick: %s", async name => {
  const dir = f.info.dataDir; const deleteTask = !name.startsWith("control"); const boundary = name.includes("#21 boundary"); const sweepOff = name.includes("card sweep off");
  const subject = boundary ? "W27b boundary" : sweepOff ? "W27b sweep off" : deleteTask ? "W27b deleted" : "W27b control"; const marker = boundary ? "EMAIL_COLD_W27D" : sweepOff ? "EMAIL_COLD_W27E" : deleteTask ? "EMAIL_COLD_W27B" : "EMAIL_COLD_W27C";
  let seen = {};
  writeFileSync(join(dir, "hold-202"), ""); writeFileSync(join(dir, "approval-503"), "");
  try {
    const task = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: subject })).task;
    const raised = await call("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: task.threadId, text: `${marker}\n__fixture_hold_authority__` });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const early = dump().pid as number;
    await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 20000);
    const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
    const made = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, auth);
    const sendId = bySubject(subject)?.id ?? "";
    await until(() => stateOf(sendId) === "held", 30000);
    writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
    await until(() => !alive(turn.pid), 60000);
    const receipt = receiptOf(sendId); const heldId = JSON.parse(readFileSync(join(dir, "hold.json"), "utf8")).id as string;
    // setup, not the behaviour under test: the turn's send is held at Flux in the task, its own receipt unused, and the turn is gone
    expect({ made: made.status, thread: rows().find(row => row.id === sendId)?.threadId === task.threadId, state: stateOf(sendId), receipt: receipt !== null && JSON.parse(receipt).used === false, turnAlive: alive(turn.pid) })
      .toEqual({ made: 200, thread: true, state: "held", receipt: true, turnAlive: false });
    const approvesBefore = approvesOf();
    if (boundary) {
      writeFileSync(join(dir, "approve-pause"), ""); rmSync(join(dir, "approval-503"), { force: true });
      await until(() => existsSync(join(dir, "approve-pause.taken")), 60000);
      expect({ paused: existsSync(join(dir, "approve-pause.taken")), state: stateOf(sendId), approves: approvesOf() - approvesBefore }).toEqual({ paused: true, state: "approving", approves: 0 });
      await api("DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}`); rmSync(join(dir, "approve-pause"), { force: true });
    } else {
      if (sweepOff) writeFileSync(join(dir, "skip-sweep"), "");
      if (deleteTask) await api("DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}`);
      rmSync(join(dir, "approval-503"), { force: true });
    }
    await until(() => !["held", "approving", "withdraw_pending"].includes(stateOf(sendId) ?? "held"), 90000);
    seen = { state: stateOf(sendId), code: codeOf(sendId), approves: approvesOf() - approvesBefore, withdraws: flux().filter(entry => entry.method === "DELETE" && entry.path === `/v1/email/held/${heldId}`).length };
  } finally { for (const name of ["hold-202", "approval-503", "approve-pause", "approve-pause.taken", "skip-sweep", "hold.json"]) rmSync(join(dir, name), { force: true }); }
  expect(seen).toEqual(W27_WANT[name]);
}, 300000);

// H82 E2 at the #32 boundary on the booted server (ASTRA :23236 / :23278: W28 in no-limits-1019.test.ts injects coldSourceOk). An Automatic turn in
// the bot's own task sends; Flux holds it (202) and the turn ends. The owner's Send on its card approves it, Flux answers send_failed, so the row is
// approved_unsent with a new card. The owner's Retry passes the entry check (send-service.ts:717) and moves to approving; the fixture holds it just
// before its #32 request while the owner deletes the task. The request boundary reads the real emailColdSourceOk (canDispatch, :722 -> index.ts:17876):
// no #32 is made, and the card sweep then withdraws the hold of the deleted task. The control keeps the task.
// Base 4cd8da46a4 (before the boundary check, ASTRA r33 pass 2): the retry is sent for the deleted conversation (RED: sent, retries 1).
const retriesOf = (heldId: string) => flux().filter(entry => entry.method === "POST" && entry.path === `/v1/email/held/${heldId}/send`).length;
const W28_WANT: Record<string, unknown> = {
  "source changes at the #32 boundary: the owner deletes the task": { state: "withdrawn", code: "source_changed", retries: 0 },
  "control, source unchanged": { state: "sent", code: null, retries: 1 },
};
(process.platform !== "linux" ? it.skip : it).each(Object.keys(W28_WANT))("W28b E2 / E-CARD (WARM): the owner's Retry of a Flux hold no turn holds re-reads the source at the #32 boundary: %s", async name => {
  const dir = f.info.dataDir; const deleteTask = !name.startsWith("control");
  const subject = deleteTask ? "W28b deleted" : "W28b control"; const marker = deleteTask ? "EMAIL_COLD_W28B" : "EMAIL_COLD_W28C";
  let seen = {};
  writeFileSync(join(dir, "hold-202"), ""); writeFileSync(join(dir, "approve-fails"), "");
  try {
    const task = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: subject })).task;
    const raised = await call("PATCH", `/api/bots/${bot.id}/tasks/${task.threadId}`, { autoApprove: true });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: task.threadId, text: `${marker}\n__fixture_hold_authority__` });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const early = dump().pid as number;
    await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 20000);
    const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
    const made = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, auth);
    const sendId = bySubject(subject)?.id ?? "";
    await until(() => stateOf(sendId) === "held", 30000);
    writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
    await until(() => !alive(turn.pid), 60000);
    const heldId = JSON.parse(readFileSync(join(dir, "hold.json"), "utf8")).id as string;
    const open = async () => (await cardsOn(task.threadId)).filter(message => JSON.stringify(message.card).includes(subject) && !message.card.answered);
    await until(async () => (await open()).length > 0, 60000);
    const sent = await call("POST", `/api/threads/${task.threadId}/respond`, { requestHandle: (await open()).at(-1)?.card.requestHandle, action: "allow" });
    await until(() => stateOf(sendId) === "approved_unsent", 30000); rmSync(join(dir, "approve-fails"), { force: true });
    await until(async () => (await open()).length > 0, 60000); const retryCard = (await open()).at(-1)?.card;
    // setup, not the behaviour under test: the turn's send was held at Flux in the task, the owner's Send left it approved_unsent with a card, the turn is gone
    expect({ made: made.status, sent: sent.status, state: stateOf(sendId), card: Boolean(retryCard?.requestHandle), retries: retriesOf(heldId), turnAlive: alive(turn.pid) })
      .toEqual({ made: 200, sent: 200, state: "approved_unsent", card: true, retries: 0, turnAlive: false });
    writeFileSync(join(dir, "retry-pause"), "");
    const retried = call("POST", `/api/threads/${task.threadId}/respond`, { requestHandle: retryCard.requestHandle, action: "allow" }).catch(() => null);
    await until(() => existsSync(join(dir, "retry-pause.taken")), 30000);
    if (deleteTask) await api("DELETE", `/api/bots/${bot.id}/tasks/${task.threadId}`);
    rmSync(join(dir, "retry-pause"), { force: true }); await retried;
    await until(() => ["sent", "withdrawn"].includes(stateOf(sendId) ?? ""), 90000);
    seen = { state: stateOf(sendId), code: codeOf(sendId), retries: retriesOf(heldId) };
  } finally { for (const name of ["hold-202", "approve-fails", "retry-pause", "retry-pause.taken", "hold.json"]) rmSync(join(dir, name), { force: true }); }
  expect(seen).toEqual(W28_WANT[name]);
}, 300000);

// H82 W12b (DESIGN-EMAILCOLD-1026 r4 W12, the `approved_unsent` leg): an Automatic turn on the bot's main thread sends; Flux holds it (202) and the
// turn ends. The owner's Send on the hold's card approves it, Flux answers send_failed (approve-fails), and the app dies right after the row moves to
// approved_unsent, before any new card (crash-after-unsent, the fixture's kill after send-service.ts:668). The same data folder boots with no turn:
// the card sweep's sync (send-service.ts:206-221) shows the row's Retry card under the cold authority; the owner's Retry sends that hold once (#32).
// Base 86ed1c00b7: the sync opens on authorityFor with no turn and approvals.open throws, so the row has no card after the restart (RED at the card).
it.skipIf(process.platform !== "linux")("W12b E-SEND / E-BOOT, E-CARD: a hold left approved_unsent by a kill after the owner's Send shows its Retry card with no turn after a restart; Retry sends it once", async () => {
  const dir = f.info.dataDir; const subject = "W12b unsent"; const marker = "EMAIL_COLD_W12B";
  let seen: unknown = null;
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  writeFileSync(join(dir, "hold-202"), ""); writeFileSync(join(dir, "approve-fails"), "");
  try {
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const early = dump().pid as number;
    await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 20000);
    const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
    const made = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, auth);
    const sendId = bySubject(subject)?.id ?? "";
    await until(() => stateOf(sendId) === "held", 30000);
    const open = async () => (await cardsOn()).filter(message => JSON.stringify(message.card).includes(subject) && !message.card.answered);
    await until(async () => (await open()).length > 0, 60000);
    writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
    await until(() => !alive(turn.pid), 60000);
    const heldId = JSON.parse(readFileSync(join(dir, "hold.json"), "utf8")).id as string;
    const heldHandle = (await open()).at(-1)?.card.requestHandle as string;
    writeFileSync(join(dir, "crash-after-unsent"), "");
    await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: heldHandle, action: "allow" }).catch(() => null);
    await until(() => stateOf(sendId) === "approved_unsent" && !existsSync(join(dir, "crash-after-unsent")), 30000);
    await f.stop();
    // setup, not the behaviour under test: the turn's hold was approved by the owner, Flux failed it, the app died before a new card, no turn is left
    expect({ made: made.status, state: stateOf(sendId), killed: !existsSync(join(dir, "crash-after-unsent")), retries: retriesOf(heldId), turnAlive: alive(turn.pid) })
      .toEqual({ made: 200, state: "approved_unsent", killed: true, retries: 0, turnAlive: false });
    rmSync(join(dir, "approve-fails"), { force: true });
    await f.restart(); await restartHeaders();
    const fresh = async () => (await open()).filter(message => message.card.requestHandle !== heldHandle);
    await until(async () => (await fresh()).length > 0, 120000);
    const cards = await fresh();
    const shown = { state: stateOf(sendId), cards: cards.length, retries: retriesOf(heldId) };
    let after: unknown = null;
    if (cards.length) {
      const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: cards[0].card.requestHandle, action: "allow" });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      await until(() => stateOf(sendId) === "sent", 60000);
      after = { state: stateOf(sendId), retries: retriesOf(heldId), approves: approvesOf() };
    }
    seen = { shown, after };
  } finally { for (const name of ["hold-202", "approve-fails", "crash-after-unsent", "hold.json"]) rmSync(join(dir, name), { force: true }); }
  expect(seen).toMatchObject({ shown: { state: "approved_unsent", cards: 1, retries: 0 }, after: { state: "sent", retries: 1 } });
}, 360000);

// H82 W12c (DESIGN-EMAILCOLD-1026 r4 W12, the `awaiting_owner` row with no item leg): an Ask turn on the bot's main thread sends to a new contact
// (a card at every level, on base too); the card shows and the turn ends. The owner's Send is answered on the record and the app dies when it
// reaches the email acceptance, before the row moves (crash-at-accept, the fixture's kill at the top of send-service.ts:155). After the restart
// the email queue holds no pending item for the row, so it is awaiting_owner with no item: the card sweep's sync (send-service.ts:194-221) skips
// the item branch and reaches the cold pick (:219-220), which shows a new Send card under the cold authority, with no Flux call and no turn;
// the owner's Send on that card sends once.
// Base 86ed1c00b7: the sync opens on authorityFor with no turn and no card is shown; the row ends declined with no owner click (RED at the card).
it.skipIf(process.platform !== "linux")("W12c E-SEND / E-BOOT, E-CARD: an Ask send whose owner Send died before the row moved is awaiting_owner with no item after a restart; it shows a new card with no turn and Send sends it once", async () => {
  const dir = f.info.dataDir; const subject = "W12c staged"; const marker = "EMAIL_COLD_W12C";
  let seen: unknown = null;
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
  try {
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const early = dump().pid as number;
    await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 20000);
    const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
    const made = await call("POST", "/api/internal/email/email_send", { to: ["new.person@example.test"], subject, text: "Hi there" }, auth);
    const sendId = bySubject(subject)?.id ?? "";
    const open = async () => (await cardsOn()).filter(message => JSON.stringify(message.card).includes(subject) && !message.card.answered);
    await until(async () => stateOf(sendId) === "awaiting_owner" && (await open()).length > 0, 60000);
    const first = (await open()).at(-1)?.card.requestHandle as string;
    writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
    await until(() => !alive(turn.pid), 60000);
    writeFileSync(join(dir, "crash-at-accept"), "");
    await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: first, action: "allow" }).catch(() => null);
    await until(() => !existsSync(join(dir, "crash-at-accept")), 30000);
    await f.stop();
    // setup, not the behaviour under test: the turn's send showed its card, the turn ended, the owner's Send reached the email acceptance and the
    // app died there, before the row moved: the row is awaiting_owner, no Flux call, no turn is left
    expect({ made: made.status, state: stateOf(sendId), killed: !existsSync(join(dir, "crash-at-accept")), calls: sendsOf(sendId), turnAlive: alive(turn.pid) })
      .toEqual({ made: 200, state: "awaiting_owner", killed: true, calls: 0, turnAlive: false });
    await f.restart(); await restartHeaders();
    const fresh = async () => (await open()).filter(message => message.card.requestHandle !== first);
    await until(async () => (await fresh()).length > 0 || stateOf(sendId) !== "awaiting_owner", 120000);
    const cards = await fresh();
    const shown = { state: stateOf(sendId), cards: cards.length, calls: sendsOf(sendId) };
    let after: unknown = null;
    if (cards.length) {
      const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: cards[0].card.requestHandle, action: "allow" });
      if (answered.status === 200) await until(() => stateOf(sendId) === "sent", 60000);
      after = { answered: answered.status, state: stateOf(sendId), calls: sendsOf(sendId) };
    }
    seen = { shown, after };
  } finally { rmSync(join(dir, "crash-at-accept"), { force: true }); }
  expect(seen).toEqual({ shown: { state: "awaiting_owner", cards: 1, calls: 0 }, after: { answered: 200, state: "sent", calls: 1 } });
}, 360000);

// H82 W12d (DESIGN-EMAILCOLD-1026 r4 W12, the `unknown_expired` leg): an Automatic turn sends to an approved contact; the send reaches Flux but
// its answer is lost (lost-send: a network failure), so the row is `unknown`; the turn ends. The tick's read-only reconcile (send-service.ts
// reconcile) reads at 1 m, 5 m, 30 m and 2 h; the fixture moves only the send service's clock to each read's dueAt (clock-skew) and Flux finds
// no message, so the 2 h read ends the row unknown_expired with no turn. The card sweep's sync reaches the cold pick (:219-220), which shows its
// Send / Don't send card under the cold authority, with no second Flux call for the row and no turn; the owner's Send makes the replacement
// send once (resend: the row ends withdrawn(owner_resent)).
// Base 86ed1c00b7: the sync opens on authorityFor with no turn, so no card is shown for the unknown_expired row (RED at the card).
it.skipIf(process.platform !== "linux")("W12d E-SEND / E-TICK, E-CARD: an Automatic send whose Flux answer was lost ends unknown_expired at the 2 h read after its turn ended; it shows its card with no turn and Send sends it once", async () => {
  const dir = f.info.dataDir; const subject = "W12d lost"; const marker = "EMAIL_COLD_W12D";
  const skewFile = join(dir, "clock-skew"); const dueOf = (sendId: string) => rows().find(row => row.id === sendId)?.dueAt ?? null;
  let seen: unknown = null;
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  writeFileSync(join(dir, "lost-send"), "");
  try {
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const early = dump().pid as number;
    await until(() => { const now = dump(); return now?.pid !== early && alive(now?.pid) && JSON.stringify(now?.prompt ?? "").includes(marker); }, 20000);
    const turn = dump(); const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` };
    const made = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, auth);
    const sendId = bySubject(subject)?.id ?? "";
    await until(() => stateOf(sendId) === "unknown", 30000);
    writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
    await until(() => !alive(turn.pid), 60000);
    // setup, not the behaviour under test: the turn's send reached Flux once, its answer was lost (unknown), and no turn is left
    expect({ made: made.status, state: stateOf(sendId), calls: sendsOf(sendId), turnAlive: alive(turn.pid) }).toEqual({ made: 200, state: "unknown", calls: 1, turnAlive: false });
    // each reconcile read: the service's clock moves to the row's dueAt (never back); the 30 s tick reads Flux and moves dueAt or ends the row
    for (let read = 0; read < 6 && stateOf(sendId) === "unknown"; read++) {
      const due = dueOf(sendId) ?? Date.now(); const skew = existsSync(skewFile) ? Number(readFileSync(skewFile, "utf8")) : 0;
      writeFileSync(skewFile, String(Math.max(skew, due - Date.now() + 1000)));
      await until(() => dueOf(sendId) !== due || stateOf(sendId) !== "unknown", 75000);
    }
    const open = async () => (await cardsOn()).filter(message => JSON.stringify(message.card).includes(subject) && !message.card.answered);
    await until(async () => (await open()).length > 0, 75000);
    const cards = await open();
    const shown = { state: stateOf(sendId), cards: cards.length, calls: sendsOf(sendId), newTurn: dump()?.pid !== turn.pid };
    let after: unknown = null;
    if (cards.length) {
      rmSync(join(dir, "lost-send"), { force: true });
      const next = () => rows().find(row => row.id !== sendId && JSON.parse(row.summary).subject === subject);
      const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: cards[0].card.requestHandle, action: "allow" });
      if (answered.status === 200) await until(() => next()?.state === "sent", 60000);
      after = { answered: answered.status, original: stateOf(sendId), next: next()?.state, nextCalls: sendsOf(next()?.id ?? ""), calls: sendsOf(sendId) };
    }
    seen = { shown, after };
  } finally { for (const name of ["lost-send", "clock-skew"]) rmSync(join(dir, name), { force: true }); }
  expect(seen).toEqual({ shown: { state: "unknown_expired", cards: 1, calls: 1, newTurn: false }, after: { answered: 200, original: "withdrawn", next: "sent", nextCalls: 1, calls: 1 } });
}, 600000);
