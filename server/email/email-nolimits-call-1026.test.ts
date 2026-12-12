// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
// H86 (MAIN-RULING on :21039) on a booted server: at No limits the email call check equals the mount. A turn the mount refuses
// (admission.ts:95-98: automation ancestry that is not the routine's own run) holds no email record, so its own token's email_send is 403
// with 0 Flux calls (a routine's hand-off turn; the asker wake of the routine's own run). Controls: the owner's direct No limits turn
// and the routine's own manual and scheduled runs still send. Base 8daa67f76f sent from the refused turns.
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
  // the wake row: the asker wake's prompt is written by the server, so this marker holds that turn open (fake-claude-cli.ts:1112)
  process.env.FAKE_CLAUDE_HOLD_MARKER='while you were away, the teammate you asked';process.env.FAKE_CLAUDE_HOLD_GATE=path.join(dir,'hold-gate-never');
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
const rows = () => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT send_id AS id, state, summary, due_at AS dueAt, thread_id AS threadId FROM email_sends ORDER BY created_at").all() as { id: string; state: string; summary: string; dueAt: number | null; threadId: string }[]; }
  finally { db.close(); }
};


beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';(await import(${JSON.stringify(new URL('../testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();${FAKE_FLUX}` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
  const instances = await api("GET", "/api/instances");
  model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { await f?.close(); });

let bot: { id: string; threadId: string };
const noLimits = async (id: string) => {
  const preview = await api("POST", `/api/bots/${id}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" });
  const patched = await api("PATCH", `/api/bots/${id}`, { settingsScope: "defaults", previewId: preview.previewId, ifRev: preview.botRev, autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  await api("POST", `/api/bots/${id}/permissions/refresh`, { scope: "open", rosterId: preview.rosterId, targetLevel: "no-limits", afterRev: patched.bot.permissionRev });
};
/** Waits for a condition without asserting it: the row's final assertion below is the one that decides (base RED lands there). */
const until = async (ready: () => boolean | Promise<boolean>, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 250))) if (await ready()) return; };


beforeAll(async () => {
  await until(async () => (await call("GET", "/api/email/status?refresh=1")).status === 200);
  bot = (await api("POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: true });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  await noLimits(bot.id);
}, 60000);


it.skipIf(process.platform !== "linux")("H86 E-CALL: at No limits a routine hand-off turn on the email bot's MAIN thread gets 403 from email_send and calls Flux 0 times; the owner's direct turn and the routine's own run still send", async () => {
  const asker = (await api("POST", "/api/bots", { name: "Peer fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${asker.id}`, { computer: "off", browser: false });
  await noLimits(asker.id);
  const tokenOf = (turn: any) => ({ authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` });
  const threadOf = (turn: any) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map((server: any) => server.env?.MURAGE_THREAD_ID).find(Boolean) as string;
  const turnWith = async (tag: string) => { await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(tag), { timeout: 20000 }).toBe(true); return dump(); };
  const posts = () => flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages").length;
  const sendFrom = async (turn: any, subject: string) => {
    const before = posts();
    const sent = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, tokenOf(turn));
    await until(() => posts() > before, 5000);
    writeFileSync(join(f.fixtureFinishGateDir, String(turn.pid)), "finish");
    return { status: sent.status, rows: rows().filter(row => JSON.parse(row.summary).subject === subject).length, posts: posts() - before };
  };
  // control 1: the owner's own typed turn on the MAIN thread (mounted as no-limits)
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "H86_OWNER\n__fixture_hold_authority__" });
  const owner = await sendFrom(await turnWith("H86_OWNER"), "H86 owner");
  // control 2: the email bot's own routine, run by hand (the routine's own run keeps No limits, admission.ts:96)
  const own = (await api("POST", "/api/routines", { botId: bot.id, name: "Own routine", prompt: "H86_OWN_RUN\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  await api("POST", `/api/routines/${own.id}/run`, {});
  const routine = await sendFrom(await turnWith("H86_OWN_RUN"), "H86 routine");
  // refused: another bot's No limits routine hands work to the email bot; the hand-off turn runs on its MAIN thread
  const peerRoutine = (await api("POST", "/api/routines", { botId: asker.id, name: "Peer routine", prompt: "H86_HANDOFF_RUN\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  await api("POST", `/api/routines/${peerRoutine.id}/run`, {});
  const from = await turnWith("H86_HANDOFF_RUN");
  const queued = await call("POST", "/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: threadOf(from), toBotId: bot.id, message: "Email the known person. H86_HANDOFF_TURN\n__fixture_hold_authority__" }, tokenOf(from));
  // setup, not the behaviour under test: the hand-off is taken, and its turn runs on the email bot's MAIN thread
  expect(queued.status, JSON.stringify(queued.body)).toBe(200);
  writeFileSync(join(f.fixtureFinishGateDir, String(from.pid)), "finish");
  const peer = await turnWith("H86_HANDOFF_TURN");
  expect(threadOf(peer)).toBe(bot.threadId);
  const handoff = await sendFrom(peer, "H86 hand-off");
  expect({ owner, routine, handoff }).toEqual({ owner: { status: 200, rows: 1, posts: 1 }, routine: { status: 200, rows: 1, posts: 1 }, handoff: { status: 403, rows: 0, posts: 0 } });
}, 300000);

it.skipIf(process.platform !== "linux")("H86 E-CALL wake: at No limits the asker wake of the email bot's own scheduled routine run gets 403 from email_send and calls Flux 0 times; the scheduled run itself still sends", async () => {
  // a fresh teammate: the first row's asker is held in its own wake (this file's hold marker)
  // setup, not the behaviour under test: the email bot is at No limits (raised in beforeAll), so the row runs on its own
  expect((await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id)?.noLimits).toBe(true);
  const peer = (await api("POST", "/api/bots", { name: "Answer fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${peer.id}`, { computer: "off", browser: false });
  const tokenOf = (turn: any) => ({ authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` });
  const threadOf = (turn: any) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map((server: any) => server.env?.MURAGE_THREAD_ID).find(Boolean) as string;
  const turnWith = async (tag: string, timeout = 40000) => { await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(tag), { timeout }).toBe(true); return dump(); };
  const posts = () => flux().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages").length;
  const sendFrom = async (turn: any, subject: string) => {
    const before = posts();
    const sent = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "Hi there" }, tokenOf(turn));
    await until(() => posts() > before, 5000);
    return { status: sent.status, rows: rows().filter(row => JSON.parse(row.summary).subject === subject).length, posts: posts() - before };
  };
  // control: the email bot's own routine fires on its schedule (the routine's own scheduled run keeps No limits, admission.ts:96)
  await api("POST", "/api/routines", { botId: bot.id, name: "Asking routine", prompt: "H86_SCHEDULED_RUN\n__fixture_hold_authority__", enabled: true, schedule: { type: "once", at: Date.now() + 1500 } });
  const run = await turnWith("H86_SCHEDULED_RUN", 70000);
  const scheduled = await sendFrom(run, "H86 scheduled");
  // the scheduled run hands work to the teammate (delegate-bot registers the asker's wake, handoff-boundary.ts:1177), then ends
  const queued = await call("POST", "/api/internal/delegate-bot", { fromBotId: bot.id, fromThreadId: threadOf(run), toBotId: peer.id, message: "Look this up. H86_WAKE_HANDOFF\n__fixture_hold_authority__" }, tokenOf(run));
  // setup, not the behaviour under test: the hand-off is taken
  expect(queued.status, JSON.stringify(queued.body)).toBe(200);
  writeFileSync(join(f.fixtureFinishGateDir, String(run.pid)), "finish");
  const handoff = await turnWith("H86_WAKE_HANDOFF");
  await until(async () => (await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id)?.busy === false);
  writeFileSync(join(f.fixtureFinishGateDir, String(handoff.pid)), "finish");
  // refused: the wake, the email bot's turn on the routine run's thread after the teammate finished (askerWake, cardContinuation)
  const wake = await turnWith("while you were away, the teammate you asked");
  // setup, not the behaviour under test: the wake runs on the scheduled run's thread
  expect(threadOf(wake)).toBe(threadOf(run));
  const woken = await sendFrom(wake, "H86 wake");
  expect({ scheduled, wake: woken }).toEqual({ scheduled: { status: 200, rows: 1, posts: 1 }, wake: { status: 403, rows: 0, posts: 0 } });
}, 300000);
