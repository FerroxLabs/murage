// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
//
// H53d level changes (DESIGN-H53C-ATTACH-1026, DESIGN-AGREED :35464, rows W13, G8, G4): a non-owner email whose file cannot be read here is
// sent only by the owner's own press on its card, never by a level raise answering that card. On a BOOTED server, through the real tool route of
// live routine runs, the production level-change routes (PATCH /api/bots/:id to lower, the confirm-card raise of raise-level.ts), the 30 s email
// tick and the owner's card answered through /api/threads/:id/respond; Flux faked at the network edge (one line per send in flux.log with the
// SHA-256 of each file it carried):
//   G4 (guard) a routine run admitted at Automatic: report.pdf gets a card in the same call; the owner's Send sends it once, byte for byte.
//   W13 a routine run admitted AT No limits: report.pdf waits in the call; with the run still live the owner lowers the bot to Automatic and the
//       tick cards it under the run; the owner raises the bot to No limits again with the card open: the automatic answer never sends it, the
//       row ends withdrawn (code secret_shaped) and stays so after the next sweep, and the bot's next read of it gives the withdrawn line.
//   G8 (guard) the cold card of a held report.pdf (the run ended) stays open across a lower and a raise; the owner's Send then sends it.
// No file byte or value is printed: assertions read counts, states, hashes and the fixed lines only.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

const FAKE_FLUX = `
  const fs=await import('node:fs');const crypto=await import('node:crypto');const path=await import('node:path');const dir=process.env.MURAGE_DATA_DIR;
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
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'){
      const b=JSON.parse(String(init.body));
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:b.subject,files:(b.attachments||[]).map(a=>crypto.createHash('sha256').update(Buffer.from(String(a.content),'base64')).digest('hex'))})+'\\n');
      return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});
    }
    const inbound=p.split('/messages/')[1]?.split('/')[0]??'';
    if(method==='GET'&&inbound.startsWith('msg_in_x')&&!p.endsWith('/reply'))return json(200,{id:inbound,message_id:inbound,direction:'inbound',from:'known.person@example.test',to:['fixture@murage.email'],cc:[],subject:'Inbound '+inbound,text:'Please send the file.',sender_authenticated:true});
    if(method==='POST'&&inbound.startsWith('msg_in_x')&&p.endsWith('/reply')){
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:'Re: Inbound '+inbound,files:(JSON.parse(String(init.body)).attachments||[]).length})+'\\n');
      return json(200,{status:'sent',message_id:'msg_r_'+inbound});
    }
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages/msg_in_secret')return json(200,{id:'msg_in_secret',message_id:'msg_in_secret',direction:'inbound',from:'known.person@example.test',to:['fixture@murage.email'],cc:[],subject:'Your login '+['pass'+'word','fixture-pass-7'].join(': '),text:'Please confirm.',sender_authenticated:true});
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages/msg_in_secret/reply'){
      const b=JSON.parse(String(init.body));
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({reply:'msg_in_secret',text:b.text})+'\\n');
      return json(200,{status:'sent',message_id:'msg_r_'+String(b.client_reference).slice(-12)});
    }
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages')return json(200,{data:[]});
    if(method==='GET'&&p==='/v1/email/approvals')return json(200,{data:[]});
    if(method==='POST'&&p.endsWith('/recipients'))return json(200,{});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;
const WAITING = "This email is waiting for the owner. You will see the outcome later; carry on.";
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true };

let f: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
type Turn = { auth: Record<string, string>; cwd: string };
let run: Turn;
let runPid: number;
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
/** Starts a turn that stays live (the verification engine holds it): its tool route credential and its working folder. */
async function liveTurn(marker: string, start: () => Promise<unknown>): Promise<Turn> {
  await start();
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const seen = dump();
  return { auth: { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(seen.mcpConfig)!)}` }, cwd: String(seen.cwd) };
}
/** Writes the files into the turn's own workspace and mails them (paths inside the workspace). */
const mail = (turn: Turn, subject: string, files: Record<string, Uint8Array | string>) => {
  mkdirSync(turn.cwd, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(turn.cwd, name), bytes);
  return call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "The file is attached.", attachments: Object.keys(files) }, turn.auth);
};
type Row = { state: string; why: string | null; receipt: string | null; threadId: string; code: string | null };
/** Send rows whose subject holds `needle`. */
const rows = (needle: string): Row[] => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, why, receipt, thread_id AS threadId, code FROM email_sends").all() as Array<Row & { subject: string }>).filter(row => String(row.subject).includes(needle)).map(({ subject: _subject, ...row }) => row); }
  finally { db.close(); }
};
const PDF = Buffer.from("%PDF-1.4\n% fixture\n%%EOF\n");

beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const {pathToFileURL}=await import('node:url');
    (await import(pathToFileURL(process.cwd()+'/server/testing/email-store-preload.mjs').href)).installMemoryEmailStore();
    ${FAKE_FLUX}
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
}, 240000);
afterAll(async () => { await f?.close(); }, 30000);

const linux = it.skipIf(process.platform !== "linux");
/** Flux sends whose subject holds `needle`, each with the SHA-256 of every file it carried. */
const sends = (needle: string): string[][] => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => line && line.includes(needle)).map(line => JSON.parse(line).files) : []; };
const cardsOn = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[]).filter(message => message.card?.emailSend);
const cardFor = async (threadId: string, subject: string) => (await cardsOn(threadId)).find(message => JSON.stringify(message.card).includes(subject));
/** Ends a held fixture turn the way the engine does (the fake CLI finishes); its tool route credential stops working. */
async function finishTurn(turn: Turn, pid: number) {
  writeFileSync(join(f.fixtureFinishGateDir, String(pid)), "finish");
  await expect.poll(async () => (await call("POST", "/api/internal/email/email_list", {}, turn.auth)).status, { timeout: 15000 }).toBe(401);
}
/** A routine admitted at `mode` (its own prompt marker) and its run, live. */
const startRun = async (marker: string, mode: "auto" | "unlimited") => {
  const made = (await api("POST", "/api/routines", { botId: bot.id, name: `Attach level ${marker}`, prompt: `${marker}\n__fixture_hold_authority__`, permissionMode: mode, schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  run = await liveTurn(marker, () => api("POST", `/api/routines/${made.id}/run`, {}));
  runPid = dump().pid;
};
const PDF_SHA = createHash("sha256").update(PDF).digest("hex");
const AUTOMATIC = { autoApprove: true, fullAccess: false, noLimits: false };
/** The owner lowers the bot to Automatic (the bot's level PATCH). */
const lower = async () => { const answer = await call("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", ...AUTOMATIC }); expect(answer.status, `the lower to Automatic: ${JSON.stringify(answer.body)}`).toBe(200); };
/** The owner raises the bot to No limits through the confirm card (bot and its conversations). */
const raise = async () => { expect((await raiseLevel(call, bot.id, NO_LIMITS)).status, "the raise to No limits").toBe(200); };
const state = (subject: string) => rows(subject).map(({ state, why, code }) => ({ state, why, code }));
const pressCard = async (subject: string, action: "allow" | "deny") => {
  const card = await cardFor(rows(subject)[0]!.threadId, subject);
  expect(!!card, `setup: the card of ${subject}`).toBe(true);
  expect((await call("POST", `/api/threads/${rows(subject)[0]!.threadId}/respond`, { requestHandle: card.card.requestHandle, action })).status).toBeLessThan(300);
};

linux("LV0 setup: a bot at Automatic with an inbox (send policy auto) and one approved contact", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Attach level fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  await api("PATCH", `/api/bots/${bot.id}`, AUTOMATIC);
}, 240000);

linux("G4 guard: a routine run admitted at Automatic gets a card for report.pdf in the same call; the owner's own Send sends it once, byte for byte", async () => {
  await startRun("ATTACH_LEVEL_AUTO", "auto");
  const answer = await mail(run, "LV G4 pdf", { "report.pdf": PDF });
  expect(String(answer.body?.text ?? "").startsWith(WAITING), "the run was not told the email waits").toBe(true);
  expect(sends("LV G4 pdf").length, "the file left during the call").toBe(0);
  await expect.poll(() => rows("LV G4 pdf").map(row => row.state), { timeout: 10000 }).toEqual(["awaiting_owner"]);
  await pressCard("LV G4 pdf", "allow");
  await expect.poll(() => sends("LV G4 pdf"), { timeout: 15000 }).toEqual([[PDF_SHA]]);
  expect(state("LV G4 pdf").map(row => row.state), "the owner's own Send did not send it").toEqual(["sent"]);
  await finishTurn(run, runPid);
}, 120000);

linux("W13 a No limits run's held report.pdf, carded under the run after a lower to Automatic, is never sent by the raise back to No limits: withdrawn, secret_shaped", async () => {
  await raise();
  await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, NO_LIMITS);
  await startRun("ATTACH_LEVEL_W13", "unlimited");
  const first = await mail(run, "LV W13 pdf", { "report.pdf": PDF });
  expect(sends("LV W13 pdf").length, "a file nobody could check left during the call").toBe(0);
  expect(String(first.body?.text ?? "").startsWith(WAITING), "the run was not told the email waits").toBe(true);
  expect(state("LV W13 pdf")).toEqual([{ state: "prepared", why: "waiting_ask", code: null }]);
  // with the run still live, the owner lowers the bot to Automatic: the tick decides the row again under the live run and cards it
  await lower();
  await expect.poll(() => state("LV W13 pdf"), { timeout: 75000, interval: 500 }).toEqual([{ state: "awaiting_owner", why: "waiting_ask", code: null }]);
  expect(!!(await cardFor(rows("LV W13 pdf")[0]!.threadId, "LV W13 pdf")), "no open card under the live run").toBe(true);
  expect(sends("LV W13 pdf").length, "the held file left after the lower").toBe(0);
  // the run is still live and the card open: the owner raises the bot to No limits again; the core answers the open card allow by itself
  await raise();
  await expect.poll(() => state("LV W13 pdf").map(row => row.state), { timeout: 30000, interval: 250 }).not.toEqual(["awaiting_owner"]);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(sends("LV W13 pdf").length, "the raise sent a file nobody could check, with nobody pressing Send").toBe(0);
  expect(state("LV W13 pdf"), "the automatic answer did not withdraw the held email").toEqual([{ state: "withdrawn", why: "waiting_ask", code: "secret_shaped" }]);
  // the next sweep (the 30 s tick) leaves it withdrawn, never declined or sent
  await new Promise(resolve => setTimeout(resolve, 35000));
  expect({ rows: state("LV W13 pdf").map(row => row.state), sends: sends("LV W13 pdf").length }, "the sweep changed the withdrawn email").toEqual({ rows: ["withdrawn"], sends: 0 });
  // the bot's next read of the same email (same turn, same draft) answers its reference with the withdrawn line
  const again = await mail(run, "LV W13 pdf", { "report.pdf": PDF });
  expect(String(again.body?.text ?? ""), "the bot was not told the email was withdrawn").toMatch(/^This email was withdrawn and not sent \(/);
  expect(sends("LV W13 pdf").length).toBe(0);
  await finishTurn(run, runPid);
}, 240000);

linux("G8 guard: the cold card of a held report.pdf (the run ended) stays open across a lower to Automatic and a raise to No limits; the owner's Send then sends it", async () => {
  await startRun("ATTACH_LEVEL_G8", "unlimited");
  await mail(run, "LV G8 pdf", { "report.pdf": PDF });
  expect(sends("LV G8 pdf").length, "setup: the file left during the call").toBe(0);
  await finishTurn(run, runPid);
  await expect.poll(() => rows("LV G8 pdf").map(row => row.state), { timeout: 75000, interval: 500 }).toEqual(["awaiting_owner"]);
  await lower();
  await raise();
  await new Promise(resolve => setTimeout(resolve, 35000));
  expect({ rows: rows("LV G8 pdf").map(row => row.state), sends: sends("LV G8 pdf").length }, "the cold card was answered by the level change").toEqual({ rows: ["awaiting_owner"], sends: 0 });
  await pressCard("LV G8 pdf", "allow");
  await expect.poll(() => sends("LV G8 pdf"), { timeout: 15000 }).toEqual([[PDF_SHA]]);
}, 240000);
