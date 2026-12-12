// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
// H83 on a booted server that restarts on its own data folder (fixture copied from email-level-restart-1026.test.ts, alone: the fake Flux
// answers one inbox id for every bot, so the B2 bot would share it). See the B3 row below.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
  globalThis.__fixtureCrashAtDecide=()=>{if(fs.existsSync(crash)){fs.rmSync(crash);process.kill(process.pid,'SIGKILL');}};
  const {registerHooks}=await import('node:module');
  registerHooks({load(url,context,next){const loaded=next(url,context);if(!url.endsWith('/server/email/send-service.ts'))return loaded;
    // the first live decision entry this build has: decideWith (H82 tip, where submit() enters) or decide (before H82)
    const source=String(loaded.source);const anchor=['private async decideWith(row: SendRow, holdForOwner: boolean, authority: ProducerAuthority | undefined, cold: boolean): Promise<SendRow> {','private async decide(row: SendRow, holdForOwner = false): Promise<SendRow> {'].find(text=>source.includes(text));
    if(!anchor)throw new Error('Fixture decide anchor moved');
    return {...loaded,source:source.replace(anchor,anchor+'(globalThis as any).__fixtureCrashAtDecide?.();')};}});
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
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',sends_today:0,daily_send_cap:50});
    // a send Flux takes without a verdict: the row is owed a reconcile
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages')return json(200,{status:'queued'});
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
const sends = () => flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages").length;
const rows = () => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT send_id AS id, state, summary, due_at AS dueAt FROM email_sends ORDER BY created_at").all() as { id: string; state: string; summary: string; dueAt: number | null }[]; }
  finally { db.close(); }
};
const bySubject = (subject: string) => rows().find(row => JSON.parse(row.summary).subject === subject)!;
const noLimits = async (id: string) => {
  const preview = await api("POST", `/api/bots/${id}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" });
  const patched = await api("PATCH", `/api/bots/${id}`, { settingsScope: "defaults", previewId: preview.previewId, ifRev: preview.botRev, autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  await api("POST", `/api/bots/${id}/permissions/refresh`, { scope: "open", rosterId: preview.rosterId, targetLevel: "no-limits", afterRev: patched.bot.permissionRev });
};

beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';(await import(${JSON.stringify(new URL('../testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();${FAKE_FLUX}` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
  const instances = await api("GET", "/api/instances");
  model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { await f?.close(); });

// H83 (SEAN-RULED :20686 (B), MAIN-RULING :21375): a send prepared in the owner's own turn and still undecided when that turn ended (the app
// died inside its decision) shows the one-tap Send card after a restart, and nothing is sent for it. Alone on its own bot, so no reconcile row
// stands between the boot and the card. One new contact (within the 3-address limit, send-policy.ts:24/:60), so only the owner-send exemption
// (send-policy.ts:70) could let it go: at Automatic (the owner's typed email) and at No limits (the owner's No limits turn) it would be sent
// if H83 had been answered NO. Both legs: 1 card each, 0 sends.
it.skipIf(process.platform !== "linux")("B3 H83 an owner-turn send undecided when the turn ended shows its Send card after a restart, 0 sends", async () => {
  // a fresh process on the same data folder (B2 left it stopped); the desktop secret is issued again at each boot
  const boot = async () => {
    await f.restart();
    await expect.poll(async () => (await call("GET", "/api/health")).status, { timeout: 20000 }).toBe(200);
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
    await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  };
  await f.stop().catch(() => undefined);
  await boot();
  const before = sends();
  const bot = (await api("POST", "/api/bots", { name: "Mail fixture three", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture3", displayName: "Fixture three" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  // the owner's own turn writes to one new contact, the app dies inside the decision, and the next boot decides it with no turn
  const ownerTurnCrash = async (marker: string, subject: string) => {
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` };
    writeFileSync(join(f.info.dataDir, "crash-at-decide"), "");
    await call("POST", "/api/internal/email/email_send", { to: ["new.contact@example.test"], subject, text: "Hello" }, auth).catch(() => null);
    await f.stop();
    // setup, not the behaviour under test: the owner turn's row exists and nothing decided it
    expect(bySubject(subject).state).toBe("prepared");
    await boot();
  };
  const cardsNow = async () => ((await call("GET", `/api/threads/${bot.threadId}/messages`)).body?.messages as any[] ?? []).filter(row => row.card?.emailSend).length;
  // leg 1: Automatic, the owner's typed email
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  await ownerTurnCrash("EMAIL_H83", "Undecided");
  await expect.poll(cardsNow, { timeout: 45000, interval: 1000 }).toBeGreaterThan(0).catch(() => undefined);
  const automatic = { cards: await cardsNow(), sends: sends() - before, state: bySubject("Undecided").state };
  // leg 2: No limits, the owner's own No limits turn
  await noLimits(bot.id);
  await ownerTurnCrash("EMAIL_H83_NL", "Undecided at No limits");
  await expect.poll(cardsNow, { timeout: 45000, interval: 1000 }).toBeGreaterThan(1).catch(() => undefined);
  const noLimitsLeg = { cards: await cardsNow(), sends: sends() - before, state: bySubject("Undecided at No limits").state };
  expect({ automatic, noLimits: noLimitsLeg }).toEqual({ automatic: { cards: 1, sends: 0, state: "awaiting_owner" }, noLimits: { cards: 2, sends: 0, state: "awaiting_owner" } });
  // W23 one tap (DESIGN-EMAILCOLD-1026 r4 :134, ASTRA :21581): the owner's Send on each card sends that row, exactly once, with no new turn
  const cards = ((await call("GET", `/api/threads/${bot.threadId}/messages`)).body?.messages as any[] ?? []).filter(row => row.card?.emailSend).map(row => row.card);
  for (const card of cards) {
    const answered = await call("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.requestHandle, action: "allow" });
    // setup, not the behaviour under test: the owner's answer is taken
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
  }
  const settled = () => ["Undecided", "Undecided at No limits"].every(subject => !["awaiting_owner", "prepared", "dispatching"].includes(bySubject(subject).state));
  await expect.poll(settled, { timeout: 45000, interval: 500 }).toBe(true).catch(() => undefined);
  // this fixture's Flux takes a send with no verdict (queued, above), so a send that went out reads `unknown` (owed its reconcile, B2);
  // exactly once = one Flux send naming that row
  const tapped = (subject: string) => { const row = bySubject(subject); return { state: row.state, calls: flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages" && entry.ref === row.id).length }; };
  expect({ automatic: tapped("Undecided"), noLimits: tapped("Undecided at No limits"), sends: sends() - before }).toEqual({ automatic: { state: "unknown", calls: 1 }, noLimits: { state: "unknown", calls: 1 }, sends: 2 });
}, 360000);
