// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. SR20 (SWEEP-1210) on a booted server, as server/email/email-api.test.ts runs bot email: a send whose request was cut
// off after it left is `unknown`; Flux then rejects the bot's key, and Reconnect (the owner's only fix for a rejected key) answered 409
// "An email is still on its way" for good, because the unknown send could only be read with the rejected key. Every step goes through
// the server's own HTTP routes: the bot's email_send, the owner's Send on its card and the owner's Reconnect. Flux is a loopback fake inside
// the server process (no request leaves the machine).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { KEY_BACKOFF_BASE_MS } from "./key-health.ts";

type Fixture = { fixture: VerificationServer; headers: Record<string, string>; model: string };

/** Key 1 works until the first send; that send's answer is lost after the request left (a 502 with no body: uncertain, flux-email-client.ts:15). From then on Flux rejects key 1
 *  (401 key_revoked) and answers key 2, which lists the cut-off send as delivered. With HIDE_FIRST_READ Flux has not indexed it yet at key 2's first read (an empty list). */
const fakeFlux = (hideFirstRead: boolean) => `
  const HIDE_FIRST_READ=${hideFirstRead};let hidden=false;
  const fs=await import('node:fs');const path=await import('node:path');
  const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};fs.writeFileSync(file,JSON.stringify(cfg));
  process.env.MURAGE_EMAIL_SECRETS=JSON.stringify({owner:{token:'owner-fixture-token',keyId:'key_owner_fixture'}});
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  const originalFetch=globalThis.fetch;
  let minted=0,cutRef=null;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));
    if(url.protocol!=='https:')return originalFetch(input,init);
    const method=String(init?.method??'GET').toUpperCase();const auth=new Headers(init?.headers).get('authorization')??'';
    fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'flux.log'),JSON.stringify({method,path:url.pathname,auth:auth.slice(7,21),ref:url.searchParams.get('client_reference')})+'\\n');
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const p=url.pathname;
    if(p==='/v1/email/capabilities')return json(200,{object:'email.capabilities',enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
    if(method==='POST'&&p==='/api/desktop/bot-keys'){minted++;return json(201,{key:'bot-email-key'+minted,key_id:'key_bot_'+minted});}
    if(method==='DELETE'&&p.startsWith('/api/desktop/bot-keys/'))return new Response(null,{status:204});
    if(method==='POST'&&p==='/v1/email/inboxes'){const b=JSON.parse(String(init.body));return json(201,{id:'ibx_fixture',bot_id:b.bot_id,address:'fixture@murage.email',state:'active',send_policy:'auto'});}
    if(auth==='Bearer bot-email-key1'&&cutRef)return json(401,{error:'key_revoked',message:'key_revoked happened.'});
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',sends_today:0,daily_send_cap:50});
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'){
      if(!cutRef){cutRef=JSON.parse(String(init.body)).client_reference;return new Response(null,{status:502});}
      return json(200,{status:'sent',message_id:'msg_second'});
    }
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages'){
      const hit=cutRef&&url.searchParams.get('client_reference')===cutRef;
      if(hit&&HIDE_FIRST_READ&&!hidden){hidden=true;return json(200,{object:'list',data:[]});}
      return json(200,{object:'list',data:hit?[{id:'msg_cut',direction:'outbound',client_reference:cutRef}]:[]});
    }
    if(method==='GET'&&p.startsWith('/v1/email/approvals'))return json(200,{object:'list',data:[]});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;

async function launch(hideFirstRead = false): Promise<Fixture> {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';(await import(${JSON.stringify(new URL('../testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();${fakeFlux(hideFirstRead)}` });
  const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
  const instances = await (await fetch(new URL("/api/instances", fixture.info.url), { headers })).json() as any;
  return { fixture, headers, model: instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id };
}
async function call(f: Fixture, method: string, path: string, body?: unknown, headers: Record<string, string> = f.headers) {
  const response = await fetch(new URL(path, f.fixture.info.url), { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function api(f: Fixture, method: string, path: string, body?: unknown) {
  const answer = await call(f, method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
}
const dump = (f: Fixture) => { try { return existsSync(f.fixture.fixtureDumpPath) ? withTurnSecrets(JSON.parse(readFileSync(f.fixture.fixtureDumpPath, "utf8"))) : null; } catch { return null; } };
function agentsEnv(value: any): Record<string, string> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (typeof value.env?.MURAGE_COMMS_TOKEN === "string" || typeof value.env?.MURAGE_CRED_FILE === "string") return value.env;
  for (const child of Object.values(value)) { const found = agentsEnv(child); if (found) return found; }
  return undefined;
}
const idle = async (f: Fixture) => !(await api(f, "GET", "/api/bots?messages=0")).bots.some((bot: any) => bot.busy);
async function holdTurn(f: Fixture, bot: { id: string; threadId: string }, marker: string, during: (env: Record<string, string>) => Promise<void>) {
  await api(f, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump(f)?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const held = dump(f);
  try { await during(agentsEnv(held.mcpConfig)!); }
  finally {
    writeFileSync(join(f.fixture.fixtureFinishGateDir, String(held.pid)), "");
    await expect.poll(() => idle(f), { timeout: 20000 }).toBe(true);
  }
}
const internal = async (f: Fixture, path: string, token: string, body: unknown) => {
  const response = await fetch(new URL(path, f.fixture.info.url), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};

const fluxLog = (f: Fixture) => { const file = join(f.fixture.info.dataDir, "flux.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };

/** Steps 1-3 through the server's own routes: the owner's Send is cut off (unknown), a second Send finds the key rejected, the owner presses Reconnect. */
async function cutOffThenReconnect(f: Fixture, checkReconnect = true) {
  await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  const bot = (await api(f, "POST", "/api/bots", { name: "Mail fixture", modelSelection: { instanceId: "verification", model: f.model } })).bot as { id: string; threadId: string };
  await api(f, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  expect(await api(f, "POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active", policy: "auto" });
  const view = async () => api(f, "GET", `/api/email/bots/${bot.id}`);
  const posts = () => fluxLog(f).filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages");
  // the bot's email_send waits for the owner on a card; the owner presses Send on it (POST /api/threads/<t>/respond)
  const rows = async () => (await api(f, "GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
  const answeredIds = new Set<string>();
  // H34 (Sean 12-09, send-policy.ts): the owner's own typed turn is the owner's express send and goes with no card at any level. A send to more
  // than 3 addresses waits on the owner's Send even then (MAX_ADDRESSES), so each send here goes to four people and keeps its card.
  const ownerSends = async (marker: string, to: string) => {
    await holdTurn(f, bot, marker, async env => {
      const held = await internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env), { to: [to, "copy.one@example.test", "copy.two@example.test", "copy.three@example.test"], subject: "Hello", text: "Hi there" });
      expect(held.status, JSON.stringify(held.body)).toBe(200);
    });
    // the card of THIS send (an earlier card keeps its awaiting_owner snapshot in the thread after it is answered)
    const fresh = async () => (await rows()).find(row => row.card?.emailSend?.state === "awaiting_owner" && !answeredIds.has(row.card.emailSend.sendId))?.card;
    await expect.poll(fresh, { timeout: 10000 }).toBeTruthy();
    const card = await fresh();
    answeredIds.add(card.emailSend.sendId);
    expect(card, JSON.stringify(await rows())).toBeTruthy();
    const answered = await call(f, "POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.requestId ?? `email-${card.emailSend.sendId}`, behavior: "allow", emailAction: "send", emailRevision: card.emailSend.revision });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    return answered.body.card.emailSend.state as string;
  };
  // the owner reads the cut-off send in the bot's email activity: an unknown send has no line, a sent one says Sent

  // 1. the first Send: Flux took the request, its answer was lost (502): unknown, it may have gone out (no longer waiting, no line)
  expect(await ownerSends("SR20_FIRST", "first.person@example.test")).toBe("unknown");
  expect(posts()).toHaveLength(1);
  expect(await view()).toMatchObject({ waiting: 0, activity: [] });
  // the cut-off answer started the key's outage backoff (key-health.ts:32): the next Send waits it out, so it reaches Flux
  await new Promise(resolve => setTimeout(resolve, KEY_BACKOFF_BASE_MS + 500));
  // 2. the second Send: Flux rejects key 1, so the bot's key is marked rejected; the cut-off send is still unknown
  expect(await ownerSends("SR20_SECOND", "second.person@example.test")).toBe("approved_unsent");
  await expect.poll(async () => (await view()).keyRejected, { timeout: 10000 }).toBe(true);
  expect((await view()).activity.filter((row: any) => /^Sent/.test(row.line))).toEqual([]);

  // 3. the owner presses Reconnect (base: 409 "An email is still on its way", for good)
  const reconnected = await call(f, "POST", `/api/email/bots/${bot.id}/reconnect`, {});
  const reconnectedWell = async () => {
    expect(reconnected.status, JSON.stringify(reconnected.body)).toBe(200);
    expect(fluxLog(f).filter(entry => entry.method === "POST" && entry.path === "/api/desktop/bot-keys")).toHaveLength(2);
    expect((await view()).keyRejected).toBe(false);
  };
  // the schedule scenario checks the send first, so a build whose Reconnect refuses still reaches its settle assertion
  if (checkReconnect) await reconnectedWell();
  return { view, posts, reconnectedWell };
}
const sentLines = async (view: () => Promise<any>) => (await view()).activity.filter((row: any) => /^Sent/.test(row.line)).length;
const cutReads = (f: Fixture, key: string) => fluxLog(f).filter(entry => entry.method === "GET" && entry.path === "/v1/email/inboxes/ibx_fixture/messages" && entry.ref && entry.auth.startsWith(key));

describe.skipIf(process.platform !== "linux")("SR20 on a booted server: an unknown send never blocks Reconnect for a rejected key", () => {
  let f: Fixture;
  beforeAll(async () => { f = await launch(); }, 60000);
  afterAll(async () => { await f?.fixture.close(); });

  it("the owner's Reconnect answers 200, the bot gets a new key, and the new key settles the cut-off send as sent", async () => {
    const { view, posts } = await cutOffThenReconnect(f);
    // the new key read the cut-off send at once: it went out (Sent), and it was never posted again
    await expect.poll(() => sentLines(view), { timeout: 10000 }).toBe(1);
    expect(posts().filter(entry => entry.auth.startsWith("bot-email-key2"))).toHaveLength(0);
  }, 120000);
});

// ASTRA :21820: the new key's first read finds nothing (Flux has not indexed the send yet). That extra read must not move the send along its
// timed ladder (send-service.ts:774): it keeps its first timed read, due 60 s after the cut (RECONCILE_GAPS_MS[0], ticks every 30 s), which
// settles it. Moved along, its next read would be 240 s after Reconnect (RECONCILE_GAPS_MS[1]), far past this test's wait.
describe.skipIf(process.platform !== "linux")("SR20 on a booted server: the new key's empty read keeps the send's timed schedule", () => {
  let f: Fixture;
  beforeAll(async () => { f = await launch(true); }, 60000);
  afterAll(async () => { await f?.fixture.close(); });

  it("Reconnect answers 200, the new key's first read finds nothing, and the send's own timed read still settles it on time", async () => {
    const { view, posts, reconnectedWell } = await cutOffThenReconnect(f, false);
    // the extra read with the new key ran at once and found nothing: still unknown, no Sent line
    expect(await sentLines(view)).toBe(0);
    // the timed read due 60 s after the cut runs with the new key and settles it (within 110 s of Reconnect; moved along it would be 240 s)
    await expect.poll(() => sentLines(view), { timeout: 110000, interval: 2000 }).toBe(1);
    // two reads with the new key: the extra one at Reconnect found nothing (the fixture answers empty once), the timed one settled it
    expect(cutReads(f, "bot-email-key2").length).toBe(2);
    expect(posts().filter(entry => entry.auth.startsWith("bot-email-key2"))).toHaveLength(0);
    await reconnectedWell();
  }, 240000);
});
