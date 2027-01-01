// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Native mount producer owner: tri3-g1. Email fixture consumer owner: new3-g2d.
// Linux CI only. Bot email (BOT-EMAIL-MURAGE-109) through isolated servers, each with its own temporary HOME/data and fake engine.
//   1. Dark launch: no Flux key, no email. Every /api/email route is the one not-available refusal, a bot's turn credential is refused
//      before any route, the turn lists no email tools, and nothing about email is written to the conversation.
//   2. Email on against a loopback fake of Flux (the server's fetch is replaced in the fixture; no request leaves the machine): the owner
//      gives the bot an address, the bot's email_send is held for a new contact as an email card, the card is answered through the thread's
//      HTTP respond route (refused to a caller that is not the owner), and the email_outcome row reaches the bot's next turn.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { turnSecret } from "../turn-credential.ts";
import { EMAIL_OWNER_COPY } from "../../shared/email-copy.ts";
import { raiseLevel } from "../testing/raise-level.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

type Fixture = { fixture: VerificationServer; headers: Record<string, string>; model: string };

async function launch(instrumentationSource?: string): Promise<Fixture> {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';(await import(${JSON.stringify(new URL('../testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();${instrumentationSource ?? ""}` });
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
const idle = async (f: Fixture) => {
  const state = await api(f, "GET", "/api/bots?messages=0");
  return !state.bots.some((bot: any) => bot.busy);
};
async function makeBot(f: Fixture, name: string) {
  const bot = (await api(f, "POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: f.model } })).bot;
  await api(f, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
  return bot as { id: string; threadId: string };
}
/** Holds one owner turn open, hands its credential and dump to `during`, then lets it finish. */
async function holdTurn(f: Fixture, bot: { id: string; threadId: string }, marker: string, during: (env: Record<string, string>, held: any) => Promise<void>) {
  await api(f, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
  await expect.poll(() => JSON.stringify(dump(f)?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const held = dump(f);
  expect(held.fixtureMounts).toBeDefined();
  for (const server of Object.values(held.wireMcpConfig.mcpServers) as Array<{ env?: Record<string, string> }>) {
    for (const key of ["MURAGE_COMMS_TOKEN", "MURAGE_BOT_ID", "MURAGE_THREAD_ID", "MURAGE_EMAIL"]) expect(server.env?.[key]).toBeUndefined();
  }
  try { await during(agentsEnv(held.mcpConfig)!, held); }
  finally {
    writeFileSync(join(f.fixture.fixtureFinishGateDir, String(held.pid)), "");
    await expect.poll(() => idle(f), { timeout: 20000 }).toBe(true);
  }
}
const internal = async (f: Fixture, path: string, token: string, body: unknown) => {
  const response = await fetch(new URL(path, f.fixture.info.url), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};

describe.skipIf(process.platform !== "linux")("bot email dark launch through an isolated server", () => {
  let f: Fixture;
  beforeAll(async () => { f = await launch(); }, 60000);
  afterAll(async () => { await f?.fixture.close(); });

  it("probe off: no route answers beyond a not-available refusal, a bot credential never reaches one, no tool, card or notice", async () => {
    const bot = await makeBot(f, "Dark mail");
    for (const [method, path, body] of [["GET", "/api/email/status"], ["GET", `/api/email/bots/${bot.id}`], ["POST", "/api/email/account", { on: true }], ["POST", `/api/email/bots/${bot.id}/setup`, { username: "dark", displayName: "Dark" }], ["POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "a@b.test" }]] as const) {
      expect(await call(f, method, path, body), path).toEqual({ status: 404, body: { error: EMAIL_OWNER_COPY.notAvailable } });
    }
    // a caller that is not the owner's surface is refused before the launch switch is even read
    // (the server's own door refuses it first: no route at all for a caller without the owner's proof)
    expect([403, 404]).toContain((await call(f, "GET", "/api/email/status", undefined, {})).status);
    await holdTurn(f, bot, "EMAIL_DARK_HOLD", async env => {
      expect(env.MURAGE_EMAIL).toBeUndefined();
      const token = turnSecret("MURAGE_COMMS_TOKEN", env);
      // F18: the bot's own turn credential never reaches an owner route, with or without the desktop marker
      expect([403, 404]).toContain((await call(f, "GET", "/api/email/status", undefined, { authorization: `Bearer ${token}` })).status);
      expect(await call(f, "GET", "/api/email/status", undefined, { ...f.headers, authorization: `Bearer ${token}` })).toEqual({ status: 403, body: { error: EMAIL_OWNER_COPY.ownerOnly } });
      // An entirely off feature answers one plain settings line without a card.
      expect(await internal(f, "/api/internal/email/email_send", token, { to: ["a@b.test"], subject: "x", text: "y" })).toEqual({ status: 200, body: { text: "Email is off. Turn it on in Settings > Connected apps > Bot email." } });
    });
    const rows = (await api(f, "GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
    expect(rows.some(row => row.card?.emailSend || row.card?.emailTrustOffer || row.murage?.status?.key === "email_outcome")).toBe(false);
    expect(JSON.stringify(dump(f)?.prompt ?? "")).not.toMatch(/email_send|email_list/);
  }, 90000);
});

/** A loopback fake of Flux inside the server process: capabilities on, key mint, inbox create and read, send. Every https request is
 * answered here or refused; each is logged (path and the credential's first characters only) for the assertions. */
const FAKE_FLUX = `
  const fs=await import('node:fs');const path=await import('node:path');
  const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};fs.writeFileSync(file,JSON.stringify(cfg));
  process.env.MURAGE_EMAIL_SECRETS=JSON.stringify({owner:{token:'owner-fixture-token',keyId:'key_owner_fixture'}});
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  let held;
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));
    if(url.protocol!=='https:')return originalFetch(input,init);
    const method=String(init?.method??'GET').toUpperCase();const auth=new Headers(init?.headers).get('authorization')??'';
    fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'flux.log'),JSON.stringify({method,host:url.hostname,path:url.pathname,auth:auth.slice(7,19)})+'\\n');
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const p=url.pathname;
    if(p==='/v1/email/capabilities')return json(200,{object:'email.capabilities',enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
    if(method==='POST'&&p==='/api/desktop/bot-keys')return json(201,{key:'bot-email-fixture',key_id:'key_bot_fixture'});
    if(method==='POST'&&p==='/v1/email/inboxes'){const b=JSON.parse(String(init.body));return json(201,{id:'ibx_fixture',bot_id:b.bot_id,address:'fixture@murage.email',state:'active',send_policy:'auto'});}
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',sends_today:0,daily_send_cap:50});
    if(method==='POST'&&p==='/v1/email/inboxes/ibx_fixture/messages'){
      const draft=JSON.parse(init.body);
      if(draft.to?.includes('anna@new.example')&&draft.on_new_recipient==='hold'){
        held={...draft,id:'held-first',state:'held'};
        return json(202,{status:'pending_approval',held_id:held.id,approval:{id:'first',state:'pending',held_ids:[held.id]}});
      }
      return json(200,{status:'sent',message_id:'msg_fixture'});
    }
    if(method==='GET'&&p==='/v1/email/approvals/first')return json(200,{id:'first',state:'pending',held_ids:[held.id],held:[held]});
    if(method==='POST'&&p==='/v1/email/approvals/first/approve'){
      const {scope,held_ids,acknowledge_future_sends}=JSON.parse(init.body);
      if(scope!=='once'||acknowledge_future_sends!==false||held_ids.length!==1||held_ids[0]!==held.id)return json(409,{error:'approval_scope_mismatch'});
      const {to,cc,subject,text}=held;
      fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'outbox.log'),JSON.stringify({to,cc,subject,text})+'\\n');
      return json(200,{state:'approved_once',sends:[{held_id:held.id,status:'sent',message_id:'first-sent'}]});
    }
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;

describe.skipIf(process.platform !== "linux")("bot email on, against a loopback fake of Flux", () => {
  let f: Fixture;
  beforeAll(async () => { f = await launch(FAKE_FLUX); }, 60000);
  afterAll(async () => { await f?.fixture.close(); });
  const fluxLog = () => { const file = join(f.fixture.info.dataDir, "flux.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };

  it("the owner gives an address; the held send is an email card answered over HTTP by the owner only; the outcome reaches the next turn", async () => {
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const bot = await makeBot(f, "Mail fixture");
    const view = await api(f, "POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" });
    expect(view).toMatchObject({ state: "active", address: "fixture@murage.email" });
    await holdTurn(f, bot, "EMAIL_ON_HOLD", async env => {
      expect(env.MURAGE_EMAIL).toBe("send");
      const token = turnSecret("MURAGE_COMMS_TOKEN", env);
      // F18 with email on: still refused, and the inbox was never created with a bot credential
      expect(await call(f, "GET", "/api/email/status", undefined, { ...f.headers, authorization: `Bearer ${token}` })).toEqual({ status: 403, body: { error: EMAIL_OWNER_COPY.ownerOnly } });
      // H34 (MAIN-RULING :19822 (7)): the owner's express send to one new contact now goes (flagged); more than 3 addresses still waits as a card
      const held = await internal(f, "/api/internal/email/email_send", token, { to: ["new.person@example.test", "second.person@example.test", "third.person@example.test", "fourth.person@example.test"], subject: "Hello", text: "Hi there" });
      expect(held.status, JSON.stringify(held.body)).toBe(200);
    });
    const rows = async () => (await api(f, "GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
    const message = (await rows()).find(row => row.card?.emailSend);
    expect(message?.card, JSON.stringify(await rows())).toBeTruthy();
    const card = { ...message.card, ...message.emailDisplay };
    expect(card).toMatchObject({ kind: "email-send", emailSend: { phase: "open", state: "awaiting_owner" } });
    expect(message.card.requestHandle).toBe(`p.${message.id}`);
    expect(message.card.requestId).toBeUndefined();
    expect(fluxLog().some(entry => entry.path.endsWith("/messages"))).toBe(false);
    // The displayed handle can only send from the owner's surface.
    const action = { requestHandle: message.card.requestHandle, emailAction: "send", emailRevision: card.emailSend.revision };
    // An unsigned caller is not shown the card, so its answer is the one a missing card gives, and nothing leaves.
    expect(await call(f, "POST", `/api/threads/${bot.threadId}/respond`, action, {})).toEqual({ status: 409, body: { error: "request_unavailable" } });
    const untouched = (await rows()).find(row => row.id === message.id);
    expect((untouched?.emailDisplay ?? untouched?.card)?.emailSend).toMatchObject({ phase: "open", state: "awaiting_owner" });
    expect(fluxLog().some(entry => entry.path.endsWith("/messages"))).toBe(false);
    const answered = await call(f, "POST", `/api/threads/${bot.threadId}/respond`, action);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await expect.poll(async () => {
      const row = (await rows()).find(row => row.id === message.id);
      return (row?.emailDisplay ?? row?.card)?.emailSend.state;
    }, { timeout: 10000 }).toBe("sent");
    const sends = fluxLog().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages");
    expect(sends).toHaveLength(1);
    expect(sends[0].auth).toBe("bot-email-fi");
    expect(fluxLog().find(entry => entry.path === "/v1/email/inboxes" && entry.method === "POST")?.auth).toBe("owner-fixtur");
    const outcome = (await rows()).find(row => row.murage?.status?.key === "email_outcome");
    expect(outcome?.text).toContain(card.emailSend.ref);
    // 4.6: the bot hears it on its next turn, as an external update of the conversation
    await api(f, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "EMAIL_NEXT_TURN" });
    await expect.poll(() => JSON.stringify(dump(f)?.prompt ?? "").includes("EMAIL_NEXT_TURN"), { timeout: 20000 }).toBe(true);
    expect(JSON.stringify(dump(f).prompt)).toContain(card.emailSend.ref);
    await expect.poll(() => idle(f), { timeout: 20000 }).toBe(true);
  }, 120000);
});

// H34 (MAIN-RULING :19822 (7), Sean 12-09 owner-send rule): the owner's express send to an address off the trusted list goes, and the owner
// sees the flag in Activity. Booted server: the thread's Activity row is index.ts's cardHost.activity writer, the list is GET /api/email/bots/:id.
describe.skipIf(process.platform !== "linux")("H34 owner express send off the trusted list is flagged in Activity (booted server)", () => {
  let f: Fixture;
  beforeAll(async () => { f = await launch(FAKE_FLUX); }, 60000);
  afterAll(async () => { await f?.fixture.close(); });
  const fluxLog = () => { const file = join(f.fixture.info.dataDir, "flux.log"); return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };
  const OWNER_FLAG = "Sent: you asked for it; it went to an address not on the trusted list";

  it("the owner's turn sends to a new contact; the thread Activity row and the owner Activity list carry the flag; no card, no trust", async () => {
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const bot = await makeBot(f, "Mail fixture");
    expect(await api(f, "POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
    let reply = "";
    await holdTurn(f, bot, "EMAIL_OWNER_EXPRESS", async env => {
      const sent = await internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env), { to: ["new.person@example.test"], subject: "Hello", text: "Hi there" });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      reply = String(sent.body?.text ?? JSON.stringify(sent.body));
    });
    const rows = async () => (await api(f, "GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
    // index.ts cardHost.activity -> store.appendMessage(kind "activity"), from the real send outcome
    await expect.poll(async () => (await rows()).filter(row => row.kind === "activity" && row.tool?.name === OWNER_FLAG).map(row => row.tool.ok), { timeout: 10000 }).toEqual([true]);
    // the owner's Activity list (owner-routes.ts) from the stored send
    expect(((await api(f, "GET", `/api/email/bots/${bot.id}`)).activity as Array<{ line: string }>).map(entry => entry.line)).toContain(OWNER_FLAG);
    expect(reply).toMatch(/^Sent \(E-[A-Z0-9]{6}\)\. It went to an address that is not on the trusted list\.$/);
    expect(fluxLog().filter(entry => entry.method === "POST" && entry.path === "/v1/email/inboxes/ibx_fixture/messages")).toHaveLength(1);
    expect((await rows()).some(row => row.card?.emailSend)).toBe(false);
    expect(((await api(f, "GET", `/api/email/bots/${bot.id}`)).trusted as Array<{ entry: string }>).map(item => item.entry)).not.toContain("new.person@example.test");
  }, 120000);
});

it.runIf(process.platform === "linux")("C1 refuses phone and turn credentials before reading any mailbox body", async () => {
  const proof = "c".repeat(64);
  const phone = { "x-murage-companion": "1", "x-murage-companion-token": proof, "x-murage-door-token": proof };
  const f = await launch(`process.env.MURAGE_COMPANION_TOKEN = "${proof}";`);
  try {
    const bot = await makeBot(f, "Local mail");
    await holdTurn(f, bot, "LOCAL_MAIL_HOLD", async env => {
      const token = turnSecret("MURAGE_COMMS_TOKEN", env);
      expect(token).toBeTruthy();
      for (const headers of [phone, { ...f.headers, authorization: `Bearer ${token}` }]) {
        for (const action of ["connect", "password", "read", "disconnect"]) {
          const path = `/api/email/bots/${bot.id}/mailbox/${action}`;
          const res = await fetch(new URL(path, f.fixture.info.url), { method: "POST", headers, body: "{" });
          expect([res.status, (await res.json() as { code?: string }).code], action).toEqual([403, "computer_only"]);
        }
      }
    });
  } finally { await f.fixture.close(); }
}, 90000);

it.runIf(process.platform === "linux").each([
  "C7 Flux setup and mailbox Connect exclude one another in both orders and concurrently",
  "S5 mailbox and Flux sends use independent routing",
])("%s", async name => {
  const { identity, endpoint, shell } = await import("../mailbox/testing/account-fixture.ts");
  const pair = identity();
  const imap = await endpoint("imap", pair), smtp = await endpoint("smtp", pair);
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    if (${name.startsWith("S5")}) process.env.MURAGE_MAILTEST_FIXTURE = process.env.MURAGE_DATA_DIR;
    ${shell([pair.cert])}\n{${FAKE_FLUX}}\n` });
  try {
    const headers = await new Promise<Record<string, string>>(resolve => {
      fixture.child.on("message", (m: any) => {
        if (m.type === "murage:desktop-secret") resolve({ "x-murage-surface": "desktop", "x-murage-surface-secret": m.secret });
      });
      fixture.child.send("fixture-desktop");
    });
    const instances = await (await fetch(new URL("/api/instances", fixture.info.url), { headers })).json() as any;
    const f = { fixture, headers, model: instances.instances.find((x: any) => x.instanceId === "verification").models.options[0].id };
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const setup = (id: string) => call(f, "POST", `/api/email/bots/${id}/setup`, { username: "delivery", displayName: "Delivery" });
    const connect = (id: string) => call(f, "POST", `/api/email/bots/${id}/mailbox/connect`, {
      address: "delivery@example.test", password: crypto.randomUUID(), imap: imap.settings, smtp: smtp.settings,
    });
    const a = await makeBot(f, "First");
    expect((await setup(a.id)).status).toBe(200);
    const denied = await connect(a.id);
    expect([denied.status, denied.body.code, imap.record.connections]).toEqual([409, "transport_conflict", 0]);
    const b = await makeBot(f, "Second");
    expect((await connect(b.id)).status).toBe(200);
    expect(await setup(b.id)).toMatchObject({ status: 409, body: { code: "transport_conflict" } });
    if (name.startsWith("S5")) {
      const sends = () => readFileSync(join(fixture.info.dataDir, "flux.log"), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(r => r.method === "POST" && r.path.endsWith("/messages"));
      const send = async (bot: typeof a) => holdTurn(f, bot, bot.id, async env => {
        await internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env),
          { to: ["delivery@example.test"], subject: "Delivery", text: "Hello" });
        const thread = `/api/threads/${bot.threadId}`;
        const card = (await api(f, "GET", thread + "/messages")).messages.find((m: any) => m.card?.emailSend)?.card;
        if (card) await call(f, "POST", thread + "/respond", { requestHandle: card.requestHandle, action: "allow" });
      });
      const before = smtp.record.connections;
      await send(a);
      const fluxOnly = [smtp.record.connections - before, sends().map(r => r.path)];
      await send(b);
      expect([fluxOnly, sends().length, smtp.record.letters.length]).toEqual([[0, ["/v1/email/inboxes/ibx_fixture/messages"]], 1, 1]);
      return;
    }
    const c = await makeBot(f, "Third");
    const result = await Promise.all([connect(c.id), setup(c.id)]);
    expect(result.map(r => r.status === 200 ? "ok" : r.body.code).sort()).toEqual(["ok", "transport_conflict"]);
  } finally { await fixture.close(); imap.close(); smtp.close(); }
}, 90000);

// A 202 is only a hold. The fake provider records delivery only at the one-time release of the frozen envelope.
it.each(["Ask", "Auto", "Full", "No limits"])("E01 %s delivers the owner's first email once through a provider hold, flagged without a card", async level => {
  const f = await launch(FAKE_FLUX);
  try {
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const bot = await makeBot(f, "First message");
    if (level === "Full" || level === "No limits") {
      const flags = level === "Full" ? { fullAccess: true, acknowledgeFullAccess: true } : { noLimits: true, acknowledgeNoLimits: true };
      expect((await raiseLevel((...args) => call(f, ...args), bot.id, flags)).status).toBe(200);
    } else await api(f, "PATCH", `/api/bots/${bot.id}`, { autoApprove: level === "Auto" });
    const { task } = await api(f, "GET", `/api/bots/${bot.id}/tasks/${bot.threadId}`);
    expect(task.autoApprove === true).toBe(level !== "Ask");
    expect(task.fullAccess === true).toBe(level === "Full" || level === "No limits");
    expect(task.noLimits === true).toBe(level === "No limits");
    const inbox = `/api/email/bots/${bot.id}`;
    expect(await api(f, "POST", inbox + "/setup", { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
    const messages = async () => (await api(f, "GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
    const before = new Set((await messages()).map(row => row.id));
    const draft = { to: ["anna@new.example"], cc: [], subject: "Hello", text: "See you on Friday." };
    let reply = "";
    await holdTurn(f, bot, "email anna@new.example: See you on Friday.", async env => {
      const sent = await internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env), draft);
      reply = sent.body?.text;
    });
    const outbox = join(f.fixture.info.dataDir, "outbox.log");
    const delivered = existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    expect(delivered, reply).toEqual([draft]);
    const rows = (await messages()).filter(row => !before.has(row.id));
    expect(rows.filter(row => row.card)).toEqual([]);
    const flag = "Sent: you asked for it; it went to an address not on the trusted list";
    expect(rows.filter(row => row.kind === "activity" && row.tool?.name === flag).map(row => row.tool.ok)).toEqual([true]);
    expect(reply).toMatch(/^Sent \(E-[A-Z0-9]{6}\)\. It went to an address that is not on the trusted list\.$/);
    expect((await api(f, "GET", inbox)).trusted).toEqual([]);
  } finally { await f.fixture.close(); }
}, 90000);

it.each(["approval_scope_mismatch", "rate_limited", "rate_limit_error", "capability_unavailable"])("E01 retries a definite %s after rechecking the first-contact hold", async code => {
  const f = await launch(FAKE_FLUX + `
    const interval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 30000 ? 1000 : ms, ...args);
    const provider = globalThis.fetch;
    let refused = false;
    globalThis.fetch = async (input, init) => {
      if (!refused && String(input).endsWith('/v1/email/approvals/first/approve')) {
        refused = true;
        return json(${code === "approval_scope_mismatch" ? 409 : code === "capability_unavailable" ? 503 : 429}, {error:${JSON.stringify(code)}});
      }
      return provider(input, init);
    };
  `);
  try {
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const bot = await makeBot(f, "Retry");
    await api(f, "POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" });
    const messages = async () => (await api(f, "GET", `/api/threads/${bot.threadId}/messages`)).messages as any[];
    const before = new Set((await messages()).map(row => row.id));
    const draft = { to: ["anna@new.example"], cc: [], subject: "Hello", text: "See you on Friday." };
    await holdTurn(f, bot, "email anna@new.example: See you on Friday.", async env => {
      await internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env), draft);
    });
    const outbox = join(f.fixture.info.dataDir, "outbox.log");
    for (let i = 0; i < 50 && !existsSync(outbox); i++) await new Promise(resolve => setTimeout(resolve, 100));
    const sent = existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    expect(sent, code).toEqual([draft]);
    const rows = (await messages()).filter(row => !before.has(row.id));
    expect(rows.filter(row => row.card)).toEqual([]);
    expect(rows.filter(row => row.kind === "activity" && row.tool?.name === "Sent: you asked for it; it went to an address not on the trusted list")).toHaveLength(1);
    const calls = readFileSync(join(f.fixture.info.dataDir, "flux.log"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(calls.filter(call => call.path === "/v1/email/approvals/first")).toHaveLength(2);
    expect(calls.filter(call => call.path.endsWith("/messages") && call.method === "POST")).toHaveLength(1);
  } finally { await f.fixture.close(); }
}, 90000);

// ASTRA 124d2548cc: a Stop that lands while the automatic approval is in flight holds even when that approval then comes back 429.
it("E01 Stop during the automatic approval of a first-contact hold sends nothing after a 429", async () => {
  const f = await launch(FAKE_FLUX + `
    const interval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 30000 ? 500 : ms, ...args);
    const provider = globalThis.fetch;
    const dir = process.env.MURAGE_DATA_DIR;
    let gated = false;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/v1/email/approvals/first/approve')) {
        fs.appendFileSync(path.join(dir, 'attempts.log'), 'x');
        if (!gated) {
          gated = true;
          fs.writeFileSync(path.join(dir, 'approve-pending'), '');
          while (!fs.existsSync(path.join(dir, 'approve-release'))) await new Promise(resolve => setTimeout(resolve, 50));
          return json(429, {error:'rate_limited'});
        }
      }
      return provider(input, init);
    };
  `);
  try {
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const bot = await makeBot(f, "Stopped");
    await api(f, "POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" });
    const dir = f.fixture.info.dataDir;
    await holdTurn(f, bot, "email anna@new.example: See you on Friday.", async env => {
      const sending = internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env), { to: ["anna@new.example"], cc: [], subject: "Hello", text: "See you on Friday." });
      await expect.poll(() => existsSync(join(dir, "approve-pending")), { timeout: 20000 }).toBe(true);
      await api(f, "POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      writeFileSync(join(dir, "approve-release"), "");
      await sending;
    });
    // several ticks (500 ms here) after the 429: the stopped email is never approved again
    await new Promise(resolve => setTimeout(resolve, 4000));
    const outbox = join(dir, "outbox.log");
    expect(existsSync(outbox) ? readFileSync(outbox, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []).toEqual([]);
    expect(readFileSync(join(dir, "attempts.log"), "utf8")).toBe("x");
  } finally { await f.fixture.close(); }
}, 90000);

it("E01 reports a permanent approval refusal once without retrying", async () => {
  const f = await launch(FAKE_FLUX + `
    const interval = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 30000 ? 500 : ms, ...args);
    const provider = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/v1/email/approvals/first/approve')) {
        fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'attempts.log'), 'x');
        return json(400, {error:'invalid_recipient'});
      }
      return provider(input, init);
    };
  `);
  try {
    await expect.poll(async () => (await call(f, "GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
    const bot = await makeBot(f, "Refusal");
    await api(f, "POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" });
    let reply = "";
    await holdTurn(f, bot, "email anna@new.example: Hello.", async env => {
      const sent = await internal(f, "/api/internal/email/email_send", turnSecret("MURAGE_COMMS_TOKEN", env), { to: ["anna@new.example"], cc: [], subject: "Hello", text: "Hello." });
      reply = sent.body?.text;
    });
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(reply).toContain("Not sent (E-");
    expect(readFileSync(join(f.fixture.info.dataDir, "attempts.log"), "utf8")).toBe("x");
    const { messages } = await api(f, "GET", `/api/threads/${bot.threadId}/messages`);
    expect(messages.filter((m: any) => m.kind === "activity" && m.tool?.name === "Not sent: Flux did not accept it")).toHaveLength(1);
    expect(existsSync(join(f.fixture.info.dataDir, "outbox.log"))).toBe(false);
  } finally { await f.fixture.close(); }
}, 90000);
