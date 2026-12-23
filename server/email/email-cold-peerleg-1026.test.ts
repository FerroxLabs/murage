// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
// H82 E6 peer leg (MAIN-RULING :20709; FABLE :21047 H-A, ASTRA :21049) on a booted server that restarts on its own data folder, in its own
// file: the email bot's MAIN thread must have had no earlier turn (a turn there marks the chat as having read outside content, and the
// owner-raised credential card that starts this path is then refused). The row is MADE through the email_send tool route of a real card
// continuation; the app dies inside the send's decision (KILL at decide()); the same data folder boots again and recovery decides it cold.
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
  // W14f: the card continuation's server-written prompt cannot carry __fixture_hold_authority__; this marker holds that turn open instead
  process.env.FAKE_CLAUDE_HOLD_MARKER='the user declined to provide';process.env.FAKE_CLAUDE_HOLD_GATE=path.join(dir,'hold-gate-never');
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


beforeAll(async () => {
  await until(async () => (await call("GET", "/api/email/status?refresh=1")).status === 200);
  bot = (await api("POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: true });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
}, 60000);

// H82 E6 (MAIN-RULING :20709; FABLE :21047 H-A, ASTRA :21049): a peer-sourced row on the email bot's MAIN thread, made by a card continuation.
// T0 the owner's own turn on the MAIN thread raises a credential card (POST /api/internal/request-credential, owner-raised).
// T1 a No limits routine on another bot hands work to the email bot (POST /api/internal/delegate-bot): T1 runs on the same MAIN thread and
// sets routinePeerSources for it (index.ts:18430). T2 the owner dismisses T0's card (POST /api/bots/:id/secret-cards/:msg/dismiss): the card
// continuation (index.ts:31190) inherits the peer source (index.ts:18424). Both bots are at No limits, so T2's email call is admitted
// (admission.ts:132). Cold after a restart the row asks. Base 468e24a13c read the bot's level (No limits) and sent it.
// Not the peer leg alone: a card with no decision record continues as `delegation` (decision/initiator.ts), so the kind test marks it too.
it.skipIf(process.platform !== "linux")("W14f E-SEND / E-BOOT: a No limits owner card continuation that inherits a routine hand-off's peer source on the email bot's MAIN thread shows its card after a restart, 0 sends", async () => {
  const noLimits = async (id: string) => {
    const preview = await api("POST", `/api/bots/${id}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" });
    const patched = await api("PATCH", `/api/bots/${id}`, { settingsScope: "defaults", previewId: preview.previewId, ifRev: preview.botRev, autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true });
    await api("POST", `/api/bots/${id}/permissions/refresh`, { scope: "open", rosterId: preview.rosterId, targetLevel: "no-limits", afterRev: patched.bot.permissionRev });
  };
  const asker = (await api("POST", "/api/bots", { name: "Peer fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${asker.id}`, { computer: "off", browser: false });
  await noLimits(asker.id); await noLimits(bot.id);
  const tokenOf = (turn: any) => ({ authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(turn.mcpConfig)!)}` });
  const threadOf = (turn: any) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map((server: any) => server.env?.MURAGE_THREAD_ID).find(Boolean) as string;
  const turnWith = async (tag: string) => { await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(tag), { timeout: 20000 }).toBe(true); return dump(); };
  // T0: the owner's turn on the MAIN thread raises the card, then ends
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "EMAIL_COLD_W14F_T0\n__fixture_hold_authority__" });
  const t0 = await turnWith("EMAIL_COLD_W14F_T0");
  const card = await call("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, tokenOf(t0));
  // setup, not the behaviour under test: the card is on the MAIN thread
  expect(card.status, JSON.stringify(card.body)).toBe(201);
  writeFileSync(join(f.fixtureFinishGateDir, String(t0.pid)), "finish");
  // T1: the routine hand-off onto the same MAIN thread, then it ends without sending
  const routine = (await api("POST", "/api/routines", { botId: asker.id, name: "Peer routine", prompt: "W14F_HANDOFF_RUN\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  await api("POST", `/api/routines/${routine.id}/run`, {});
  const from = await turnWith("W14F_HANDOFF_RUN");
  const queued = await call("POST", "/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: threadOf(from), toBotId: bot.id, message: "Look at the inbox. EMAIL_COLD_W14F_T1\n__fixture_hold_authority__" }, tokenOf(from));
  expect(queued.status, JSON.stringify(queued.body)).toBe(200);
  writeFileSync(join(f.fixtureFinishGateDir, String(from.pid)), "finish");
  const t1 = await turnWith("EMAIL_COLD_W14F_T1");
  // setup, not the behaviour under test: the hand-off turn runs on the email bot's MAIN thread
  expect(threadOf(t1)).toBe(bot.threadId);
  writeFileSync(join(f.fixtureFinishGateDir, String(t1.pid)), "finish");
  // T2: the owner dismisses the card; its continuation makes the send and the app dies inside the decision
  const sendId = await preparedByKilledTurn("the user declined to provide", ["known.person@example.test"], "W14f continuation",
    () => api("POST", `/api/bots/${bot.id}/secret-cards/${card.body.messageId}/dismiss`, { threadId: bot.threadId }));
  // setup, not the behaviour under test: the row sits on the MAIN thread
  expect(rows().find(row => row.id === sendId)!.threadId).toBe(bot.threadId);
  await f.restart(); await restartHeaders();
  await until(() => stateOf(sendId) !== "prepared");
  expect({ state: stateOf(sendId), calls: sendsOf(sendId), cards: (await cardsOn()).filter(message => JSON.stringify(message.card).includes("W14f continuation")).length }).toEqual({ state: "awaiting_owner", calls: 0, cards: 1 });
}, 300000);
