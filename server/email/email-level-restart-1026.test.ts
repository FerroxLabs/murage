// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
// H34 MAIN-RULING :20172 (1) on a booted server that restarts on its own data folder (ASTRA :20317, FABLE :20320). The boot recovery and the
// due tick decide a prepared send only while a turn holds its thread; a turn-less prepared row keeps waiting and the rest of the pass runs.
//   1. The owner's turn sends two emails that Flux answers without a verdict: two rows owed a reconcile (unknown).
//   2. The owner's turn sends a third email (four new addresses, so it needs the owner's card); the app dies between the row's insert and its
//      decision (a fixture crash at decide()): a prepared row whose turn is gone.
//   3. While the app is closed the first reconcile falls due. After the boot the prepared row falls due (as a fence retry leaves it,
//      send-service.ts decide) and then the second reconcile; the 30 s tick reads them in that order.
//   4. The same data folder boots again. The boot recovery reconciles the first row; the next due tick reconciles the second; the prepared row
//      keeps waiting (no send, no card) and the server answers. Before the guard the prepared row threw out of the boot pass and every tick
//      (approvals.open needs a turn), so neither reconcile ever ran.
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
    fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({method,host:url.hostname,path:url.pathname,ref:url.searchParams.get('client_reference')})+'\\n');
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
const reconciled = (sendId: string) => flux().some(entry => entry.method === "GET" && entry.path === "/v1/email/inboxes/ibx_fixture/messages" && entry.ref === sendId);
const rows = () => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT send_id AS id, state, summary, due_at AS dueAt FROM email_sends ORDER BY created_at").all() as { id: string; state: string; summary: string; dueAt: number | null }[]; }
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

it.skipIf(process.platform !== "linux")("B2 restart on the same data folder: a turn-less prepared send that needs the owner shows its card (H82) while the boot recovery and the due tick still reconcile the rows owed one", async () => {
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  const bot = (await api("POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  // 1 + 2: one owner turn; two sends Flux answers without a verdict, then the app dies inside the third send's decision
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "EMAIL_RESTART\n__fixture_hold_authority__" });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("EMAIL_RESTART"), { timeout: 20000 }).toBe(true);
  const auth = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` };
  for (const subject of ["Owed at boot", "Owed at tick"]) {
    const sent = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, auth);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  }
  writeFileSync(join(f.info.dataDir, "crash-at-decide"), "");
  await call("POST", "/api/internal/email/email_send", { to: ["a.one@example.test", "a.two@example.test", "a.three@example.test", "a.four@example.test"], subject: "Prepared", text: "Hi all" }, auth).catch(() => null);
  await f.stop();
  // 3: what the app left: two rows owed a reconcile, one prepared row nothing decided (setup, not the behaviour under test)
  expect(rows().map(row => [JSON.parse(row.summary).subject, row.state])).toEqual([["Owed at boot", "unknown"], ["Owed at tick", "unknown"], ["Prepared", "prepared"]]);
  expect(sends()).toBe(2);
  // the app stayed closed: the first reconcile fell due; after the boot the prepared row falls due (a fence retry's state), then the second reconcile
  const now = Date.now();
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"));
  try {
    const age = db.prepare("UPDATE email_sends SET due_at=? WHERE send_id=?");
    age.run(now + 10_000, bySubject("Prepared").id);
    age.run(now - 30_000, bySubject("Owed at boot").id);
    age.run(now + 20_000, bySubject("Owed at tick").id);
  } finally { db.close(); }
  const [atBoot, atTick, prepared] = ["Owed at boot", "Owed at tick", "Prepared"].map(subject => bySubject(subject).id);
  // 4: the same data folder boots again, with no turn on the thread
  await f.restart();
  await expect.poll(() => reconciled(atBoot), { timeout: 10000, interval: 250 }).toBe(true);
  await expect.poll(() => reconciled(atTick), { timeout: 60000, interval: 1000 }).toBe(true);
  const cards = ((await api("GET", `/api/threads/${bot.threadId}/messages`)).messages as any[]).filter(row => row.card?.emailSend).length;
  // H82 (MAIN-RULING :20624): the turn-less prepared row is now decided cold; it needs the owner (four new addresses), so it shows its one card
  expect({ sends: sends(), cards, preparedRead: reconciled(prepared), alive: (await call("GET", "/api/health")).status }).toEqual({ sends: 2, cards: 1, preparedRead: false, alive: 200 });
  await f.stop();
  expect(Object.fromEntries(rows().map(row => [JSON.parse(row.summary).subject, row.state]))).toEqual({ "Owed at boot": "sent", "Owed at tick": "sent", Prepared: "awaiting_owner" });
}, 240000);
