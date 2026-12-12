// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys and fake addresses)
// H34 on a booted server (ASTRA :20205, MAIN-RULING :19967 / :20172 (1)). A send that waited on the spend limit is decided later by the real
// spend wake with the bot's level read through index.ts's own reader (botLevel, index.ts emailRuntime options), never the fixture default.
//   1. The owner's turn sends while the monthly limit is reached: Flux is never called, the send waits (spend_limit).
//   2. The limit lifts with no turn on the thread: H82 SPEND WAKE (DESIGN-EMAILCOLD-1026 r4 ruling (2)) decides it cold at the bot's level now.
//      The owner lowered the bot from Automatic to Ask while it waited, so it is one card and nothing is sent (nothing throws, the server answers).
//      With index.ts's reader gone, the fixture's Automatic default sends it.
//   3. A later owner turn holds the thread past a 30 s tick: still the one card, no second card, no send.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

const FAKE_FLUX = `
  const fs=await import('node:fs');const path=await import('node:path');
  const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};cfg.spend={monthlyLimitUsd:100};fs.writeFileSync(file,JSON.stringify(cfg));
  process.env.MURAGE_EMAIL_SECRETS=JSON.stringify({owner:{token:'owner-fixture-token',keyId:'key_owner_fixture'}});
  const state=path.join(process.env.MURAGE_DATA_DIR,'spend-fixture.json');if(!fs.existsSync(state))fs.writeFileSync(state,JSON.stringify({spent:0}));
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  let seq=0;const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));
    if(url.protocol!=='https:')return originalFetch(input,init);
    const method=String(init?.method??'GET').toUpperCase();
    fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'flux.log'),JSON.stringify({method,host:url.hostname,path:url.pathname})+'\\n');
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const p=url.pathname;
    if(p==='/v1/key/limits'){const row=JSON.parse(fs.readFileSync(state,'utf8'));const stamp=new Date(Date.UTC(2026,10,13,12,0,++seq)).toISOString();
      return json(200,{key_id:'fixture-key',key_monthly_budget_usd:null,key_monthly_token_limit:null,spent_usd_this_month:1,tokens_this_month:0,spend_basis:'customer_billed_sale',resets_at:'2026-12-01T00:00:00Z',as_of:stamp,account_id:'fixture-account',month:'2026-11',account_spent_usd_this_month:row.spent,account_as_of:stamp});}
    if(p==='/v1/email/capabilities')return json(200,{object:'email.capabilities',enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
    if(method==='POST'&&p==='/api/desktop/bot-keys')return json(201,{key:'bot-email-fixture',key_id:'key_bot_fixture'});
    if(method==='POST'&&p==='/v1/email/inboxes'){const b=JSON.parse(String(init.body));return json(201,{id:'ibx_fixture',bot_id:b.bot_id,address:'fixture@murage.email',state:'active',send_policy:'auto'});}
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',sends_today:0,daily_send_cap:50});
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages')return json(200,{status:'sent',message_id:'msg_fixture'});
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
const idle = async () => !(await api("GET", "/api/bots?messages=0")).bots.some((bot: any) => bot.busy);
async function holdTurn(bot: { id: string; threadId: string }, marker: string, during: (env: Record<string, string>) => Promise<void>) {
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const held = dump();
  try { await during(agentsEnv(held.mcpConfig)!); }
  finally {
    writeFileSync(join(f.fixtureFinishGateDir, String(held.pid)), "");
    await expect.poll(() => idle(), { timeout: 20000 }).toBe(true);
  }
}
const fluxSends = () => { const file = join(f.info.dataDir, "flux.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages").length : 0; };
const setSpent = (spent: number) => writeFileSync(join(f.info.dataDir, "spend-fixture.json"), JSON.stringify({ spent }));

beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { qualifySpendPause: true, instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';(await import(${JSON.stringify(new URL('../testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();${FAKE_FLUX}` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
  const instances = await api("GET", "/api/instances");
  model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { await f?.close(); });

it.skipIf(process.platform !== "linux")("B1 a send that waited on the spend limit: the wake with no turn decides it at the bot's level now through index.ts's reader (lowered to Ask: one card, nothing sent); a later turn adds nothing", async () => {
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  const bot = (await api("POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  // an approved contact, so the send goes at Automatic with or without H34's owner-send rule (the reader is what this row is about)
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  const cards = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages`)).messages as any[]).filter(row => row.card?.emailSend);
  // 1: the limit is reached; the owner's own send waits on it (Flux is never called)
  // (a turn cannot start once the limit is reached, so it is reached while the owner's turn runs)
  await holdTurn(bot, "EMAIL_SPEND_WAIT", async env => {
    setSpent(100);
    expect((await api("POST", "/api/spend/check", {})).pause.held).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
    const sent = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject: "Hello", text: "Hi there" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", env)}` });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  });
  expect({ sends: fluxSends(), cards: (await cards()).length }).toEqual({ sends: 0, cards: 0 });
  // the bot was at Automatic when it wrote the email; the owner lowers it to Ask while the send waits (the level NOW decides, :19967)
  await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
  // 2: the limit lifts with no turn on the thread: H82 SPEND WAKE (DESIGN-EMAILCOLD-1026 r4 ruling (2)) decides the row cold at the wake at the
  //    bot's level now (Ask): one card, nothing sent, nothing throws, the server still answers (the H34 interim "keeps waiting" is replaced by H82)
  // (the month's figure never goes down; the owner raises the limit, as the Usage page does)
  expect((await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 200 })).pause.held).toEqual([]);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect({ sends: fluxSends(), cards: (await cards()).length, alive: (await call("GET", "/api/email/status")).status }).toEqual({ sends: 0, cards: 1, alive: 200 });
  // 3: a later owner turn holds the thread: still the one card, no second card and no send
  await holdTurn(bot, "EMAIL_LATER_TURN", async () => {
    await new Promise(resolve => setTimeout(resolve, 35000)); // at least one 30 s tick runs while this turn holds the thread
  });
  expect({ sends: fluxSends(), cards: (await cards()).length }).toEqual({ sends: 0, cards: 1 });
}, 180000);
