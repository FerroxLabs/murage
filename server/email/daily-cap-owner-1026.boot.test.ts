// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
//
// LEDGER-1026 H69 x Sean's owner-send rule of 2026-12-09 (q1026-mailsmall, MAIN-RULING :32583): the owner's own send orders are never refused.
// On a BOOTED server with the 25-a-day rule on and the bot's day full:
//   DC1 the owner's own turn orders a mail through the email_send tool route: it goes, once (base c8855ab5d2 refused it: tools.ts:357).
//   DC2 a routine run's mail on the same day is still refused, nothing reaches Flux (bots, routines and others stay limited).
//   DC3 the owner presses Send on the routine's held card: it goes, once (base held it: send-service.ts:693 retry_later).
//   DC4 (ASTRA on b8a475cb00 High) the owner's own turn mails a new contact; Flux holds it (202) and the express order's release reaches Flux once.
//   DC5 the owner orders at No limits and the turn ends before Flux returns the hold.
//   DC6 a spend wait with its stored origin is a positive control.
//   DC7 the owner's Send waits when Flux would also release a routine's No limits hold.
// The child's fetch stands in for Flux (no network, no real key); every Flux send is one line in flux.log.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

const FAKE_FLUX = `
  const fs=await import('node:fs');const path=await import('node:path');const dir=process.env.MURAGE_DATA_DIR;
  const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};fs.writeFileSync(file,JSON.stringify(cfg));
  const botFile=path.join(dir,'fixture-bot.txt');const bots={};if(fs.existsSync(botFile))bots[fs.readFileSync(botFile,'utf8')]={token:'bot-email-fixture',keyId:'key_bot_fixture'};
  process.env.MURAGE_EMAIL_SECRETS=JSON.stringify({owner:{token:'owner-fixture-token',keyId:'key_owner_fixture'},bots});
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));
    if(url.protocol!=='https:')return originalFetch(input,init);
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const method=String(init?.method??'GET').toUpperCase(),p=url.pathname;
    if(p==='/v1/email/capabilities')return json(200,{object:'email.capabilities',enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
    if(method==='POST'&&p==='/api/desktop/bot-keys')return json(201,{key:'bot-email-fixture',key_id:'key_bot_fixture'});
    if(method==='POST'&&p==='/v1/email/inboxes'){const b=JSON.parse(String(init.body));return json(201,{id:'ibx_fixture',bot_id:b.bot_id,address:'fixture@murage.email',state:'active',send_policy:'auto'});}
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',send_policy:'auto',pause:null});
    const fixtures = new Map([
      ['Owner new contact', ['held_new','appr_new']],
      ['Owner delayed hold', ['held_delayed','appr_delayed']],
      ['Owner spend wake', ['held_spend','appr_spend']],
      ['Routine group sibling', ['held_routine','appr_group']],
      ['Owner group order', ['held_owner','appr_group']],
    ]);
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'){
      const b=JSON.parse(String(init.body)), scenario=fixtures.get(b.subject);
      if(scenario){
        const [id,approval]=scenario, gate=path.join(dir,approval+'.open');
        if(approval==='appr_spend'&&!fs.existsSync(gate))return json(409,{error:'spend_limit'});
        if(approval==='appr_delayed'){
          fs.writeFileSync(path.join(dir,'delayed-entered'),'');
          while(!fs.existsSync(gate)){
            init.signal?.throwIfAborted();
            await new Promise(resolve=>setTimeout(resolve,10));
          }
        }
        const file=path.join(dir,approval+'.json');
        const held=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):[];
        held.push({id,state:'held',client_reference:b.client_reference,to:b.to,cc:b.cc??[],subject:b.subject,text:b.text,attachments:[]});
        fs.writeFileSync(file,JSON.stringify(held));
        return json(202,{status:'pending_approval',held_id:id,approval:{id:approval,held_ids:held.map(h=>h.id),state:'pending'}});
      }
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:b.subject,ref:b.client_reference})+'\\n');
      return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});
    }
    const approval=/^\\/v1\\/email\\/approvals\\/(appr_new|appr_delayed|appr_spend|appr_group)(\\/approve)?$/.exec(p);
    if(approval){
      const id=approval[1], held=JSON.parse(fs.readFileSync(path.join(dir,id+'.json'),'utf8'));
      if(method==='GET'&&!approval[2]){
        if(id==='appr_group'&&held.length===1)return json(429,{error:'rate_limited'});
        fs.writeFileSync(path.join(dir,id+'.read'),'');
        return json(200,{id,state:'pending',held_ids:held.map(h=>h.id),held});
      }
      if(method==='POST'&&approval[2]){
        const ids=JSON.parse(String(init.body)).held_ids;
        const sends=held.filter(h=>ids.includes(h.id)).map(h=>{
          fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:h.subject,ref:h.client_reference,approve:true})+'\\n');
          return {held_id:h.id,status:'sent',message_id:'msg_'+h.id};
        });
        return json(200,{state:'approved_once',sends});
      }
    }
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages')return json(200,{data:[]});
    if(method==='GET'&&p==='/v1/email/approvals')return json(200,{data:[]});
    if(method==='POST'&&p.endsWith('/recipients'))return json(200,{});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;

let f: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
let owner: Record<string, string>, routine: Record<string, string>, routinePid: number;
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
/** Flux sends of one subject (the fake Flux logs every POST .../messages). */
const sent = (subject: string) => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => line && JSON.parse(line).subject === subject).length : 0; };
/** Starts a turn that stays live (the verification engine holds it) and returns the email tool route credential of that turn. */
async function liveTurn(marker: string, start: () => Promise<unknown>): Promise<Record<string, string>> {
  await start();
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  return { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` };
}
const send = (auth: Record<string, string>, subject: string) => call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: `About ${subject}` }, auth);
/** The thread a send row was made on (the routine's run has its own conversation). */
const mailRow = (subject: string) => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT thread_id AS threadId, state, code, receipt, owner_sent AS ownerSent FROM email_sends WHERE json_extract(summary, '$.subject') = ?").get(subject) as { threadId: string; state: string; code: string | null; receipt: string | null; ownerSent: number } | undefined;
    return row && { ...row, receipt: JSON.parse(row.receipt ?? "null") as { device: string; used: boolean } | null };
  }
  finally { db.close(); }
};
const cardsOn = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages`)).messages as any[]).filter(message => message.card?.emailSend);

beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const {pathToFileURL}=await import('node:url');
    (await import(pathToFileURL(process.cwd()+'/server/testing/email-store-preload.mjs').href)).installMemoryEmailStore();
    ${FAKE_FLUX}
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
}, 240000);
afterAll(async () => { await f?.close(); });

it.skipIf(process.platform !== "linux")("DC0 setup: an Ask bot's day fills (a routine's card and 25 of the owner's mails), then the owner turns the rule on", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  // setup: an Ask bot with an inbox and one approved contact; the rule is still off while the day fills
  bot = (await api("POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  // a routine run's mail at Ask waits on the owner's card (it counts in the day)
  const run = (await api("POST", "/api/routines", { botId: bot.id, name: "Mail routine", prompt: "DAILY_CAP_ROUTINE\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  routine = await liveTurn("DAILY_CAP_ROUTINE", () => api("POST", `/api/routines/${run.id}/run`, {}));
  routinePid = dump().pid;
  await send(routine, "Routine card");
  // the owner's own turn sends 25 more: the day is full (26 counted, the card included)
  owner = await liveTurn("DAILY_CAP_OWNER", () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "DAILY_CAP_OWNER\n__fixture_hold_authority__" }));
  for (let i = 1; i <= 25; i++) await send(owner, `Fill ${i}`);
  expect(Array.from({ length: 25 }, (_, i) => sent(`Fill ${i + 1}`)).reduce((a, b) => a + b, 0)).toBe(25);
  expect((await api("POST", `/api/email/bots/${bot.id}/daily-cap`, { cap: "on" }))).toMatchObject({ dailyCap: true });
}, 240000);

it.skipIf(process.platform !== "linux")("DC1 the day is full: the owner's own turn orders a mail and it goes, once", async () => {
  const answer = await send(owner, "Owner order");
  expect({ sent: sent("Owner order"), text: String(answer.body?.text ?? JSON.stringify(answer.body)).startsWith("Sent") }).toEqual({ sent: 1, text: true });
}, 120000);

it.skipIf(process.platform !== "linux")("DC2 the same full day: a routine run's mail is still refused, nothing reaches Flux", async () => {
  const answer = await send(routine, "Routine over");
  expect({ sent: sent("Routine over"), text: answer.body?.text ?? answer.body?.error }).toEqual({ sent: 0, text: "You have sent today's emails. You can send more after midnight UTC." });
}, 120000);

it.skipIf(process.platform !== "linux")("DC3 the same full day: the owner presses Send on the routine's held card and it goes, once", async () => {
  expect(sent("Routine card")).toBe(0);
  const threadId = mailRow("Routine card")!.threadId;
  const card = (await cardsOn(threadId)).find(message => JSON.stringify(message.card).includes("Routine card"));
  expect(card, "setup: the routine's card is shown").toBeTruthy();
  const answered = await call("POST", `/api/threads/${threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" });
  expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  for (const end = Date.now() + 15000; Date.now() < end && sent("Routine card") === 0; await new Promise(resolve => setTimeout(resolve, 250)));
  expect(sent("Routine card")).toBe(1);
}, 120000);

it.skipIf(process.platform !== "linux")("DC4 the same full day: the owner's own turn mails a new contact, Flux holds it, and the release reaches Flux once", async () => {
  await call("POST", "/api/internal/email/email_send", { to: ["new.person@example.test"], subject: "Owner new contact", text: "Hello from the owner" }, owner);
  for (const end = Date.now() + 15000; Date.now() < end && sent("Owner new contact") === 0; await new Promise(resolve => setTimeout(resolve, 250)));
  // the fake Flux logs the approve that released the hold (the held send itself answers 202 and is not a send)
  expect(sent("Owner new contact")).toBe(1);
}, 120000);

const fixtureFile = (name: string) => join(f.info.dataDir, name);
const ownerTask = () => `/api/bots/${bot.id}/tasks/${bot.threadId}`;
const ownerTurn = (marker: string) => liveTurn(marker, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` }));
async function finishTurn(auth: Record<string, string>, pid: number) {
  writeFileSync(join(f.fixtureFinishGateDir, String(pid)), "finish");
  await expect.poll(async () => (await call("POST", "/api/internal/email/email_list", {}, auth)).status, { timeout: 15000 }).toBe(401);
}

it.skipIf(process.platform !== "linux")("DC5 a No limits owner's order passes the daily rule when Flux holds it after the turn ends", async () => {
  await finishTurn(owner, dump().pid);
  await finishTurn(routine, routinePid);
  const noLimits = { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true };
  const raised = await raiseLevel(call, bot.id, noLimits);
  expect(raised.status).toBe(200);
  await api("PATCH", ownerTask(), noLimits);
  const auth = await ownerTurn("DAILY_CAP_DELAYED");
  const pid = dump().pid;
  const pending = send(auth, "Owner delayed hold");
  try {
    const entered = expect.poll(() => existsSync(fixtureFile("delayed-entered")), { timeout: 15000 }).toBe(true);
    await Promise.race([entered, pending.then(({ status }) => { throw new Error(`Fixture send settled before provider hold (HTTP ${status})`); })]);
    expect(mailRow("Owner delayed hold")).toMatchObject({ state: "dispatching", receipt: { device: "decision:no-limits:own-turn", used: false } });
  } finally {
    try { await finishTurn(auth, pid); }
    finally {
      writeFileSync(fixtureFile("appr_delayed.open"), "");
      await pending;
    }
  }
  expect(existsSync(fixtureFile("appr_delayed.read"))).toBe(true);
  expect({ sent: sent("Owner delayed hold"), state: mailRow("Owner delayed hold")?.state }).toEqual({ sent: 1, state: "sent" });
}, 120000);

it.skipIf(process.platform !== "linux")("DC6 a No limits owner's order waits on spend, then Flux holds and releases it after the turn ends", async () => {
  const auth = await ownerTurn("DAILY_CAP_SPEND");
  try {
    await send(auth, "Owner spend wake");
    expect(mailRow("Owner spend wake")).toMatchObject({ state: "prepared", code: "spend_limit", receipt: { device: "decision:no-limits:own-turn", used: false } });
  } finally {
    await finishTurn(auth, dump().pid);
  }
  writeFileSync(fixtureFile("appr_spend.open"), "");
  await expect.poll(() => existsSync(fixtureFile("appr_spend.read")), { timeout: 45000 }).toBe(true);
  await expect.poll(() => ({ sent: sent("Owner spend wake"), state: mailRow("Owner spend wake")?.state }), { timeout: 15000 }).toEqual({ sent: 1, state: "sent" });
}, 120000);

it.skipIf(process.platform !== "linux")("DC7 an owner's Flux group still waits on the daily rule when a sibling was released only by the bot's No limits", async () => {
  await api("POST", `/api/email/bots/${bot.id}/daily-cap`, { cap: "off" });
  const run = (await api("POST", "/api/routines", { botId: bot.id, name: "Group routine", prompt: "DAILY_CAP_GROUP_ROUTINE\n__fixture_hold_authority__", permissionMode: "unlimited", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  const other = await liveTurn("DAILY_CAP_GROUP_ROUTINE", () => api("POST", `/api/routines/${run.id}/run`, {}));
  await send(other, "Routine group sibling");
  expect(mailRow("Routine group sibling")).toMatchObject({ state: "held", ownerSent: 0, receipt: { device: "decision:no-limits:own-turn", used: false } });
  await api("POST", `/api/email/bots/${bot.id}/daily-cap`, { cap: "on" });
  await api("PATCH", ownerTask(), { autoApprove: false, fullAccess: false, noLimits: false });
  const auth = await ownerTurn("DAILY_CAP_GROUP_OWNER");
  await send(auth, "Owner group order");
  const card = (await cardsOn(bot.threadId)).find(message => JSON.stringify(message.card).includes("Owner group order"));
  expect(card, "the owner has a Send button for the second hold").toBeTruthy();
  await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" });
  expect(existsSync(fixtureFile("appr_group.read"))).toBe(true);
  expect(mailRow("Owner group order")?.ownerSent).toBe(1);
  expect([sent("Routine group sibling"), sent("Owner group order"), mailRow("Routine group sibling")?.state, mailRow("Owner group order")?.state]).toEqual([0, 0, "held", "held"]);
}, 120000);
