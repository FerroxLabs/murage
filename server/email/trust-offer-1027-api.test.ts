// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The offer to trust an email address, answered over HTTP on an isolated server: three real owner Sends to one address, the owner taking
// it off the trusted list, the bot's own offer, the card as GET /messages hands it out, and the body the card's buttons post. Flux is a loopback fake inside the server process.
import { approvalOutcome } from "../../shared/approval-outcome.ts";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { pairedProfileHeaders } from "../../companion/src/routes.ts";
import { approvalDigest } from "../../shared/approval-digest.ts";
import { EMAIL_TRUST_COPY } from "../../shared/email-copy.ts";
import { permissionAnswerBody } from "../../src/state/permission-answer.ts";
import { proofMessage } from "../approval-fresh-auth.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { turnSecret } from "../turn-credential.ts";

const COMPANION_TOKEN = "c".repeat(64);
const FLUX = `
  process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
  (await import(${JSON.stringify(new URL("../testing/email-store-preload.mjs", import.meta.url).href)})).installMemoryEmailStore();
  const fs=await import('node:fs'),path=await import('node:path');
  const dir=process.env.MURAGE_DATA_DIR,file=path.join(dir,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8'));
  cfg.flux={...(cfg.flux||{}),apiKey:'sk-flux-verificationfixture'};fs.writeFileSync(file,JSON.stringify(cfg));
  process.env.MURAGE_EMAIL_SECRETS=JSON.stringify({owner:{token:'owner-fixture-token',keyId:'key_owner_fixture'}});
  const json=(status,body)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}}),realFetch=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const url=new URL(String(input instanceof Request?input.url:input));if(url.protocol!=='https:')return realFetch(input,init);
    if(!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname))throw new Error('External network is refused in this fixture');
    const method=String(init?.method??'GET').toUpperCase(),p=url.pathname;
    if(p==='/v1/email/capabilities')return json(200,{object:'email.capabilities',enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
    if(method==='POST'&&p==='/api/desktop/bot-keys')return json(201,{key:'bot-email-fixture',key_id:'key_bot_fixture'});
    if(method==='POST'&&p==='/v1/email/inboxes'){const b=JSON.parse(String(init.body));return json(201,{id:'ibx_fixture',bot_id:b.bot_id,address:'fixture@murage.email',state:'active',send_policy:'auto'});}
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture')return json(200,{id:'ibx_fixture',address:'fixture@murage.email',state:'active',sends_today:0,daily_send_cap:50});
    if(method==='POST'&&p.endsWith('/messages'))return json(200,{status:'sent',message_id:'msg_fixture'});
    if(method==='POST'&&p.endsWith('/recipients')){
      if(fs.existsSync(path.join(dir,'recipients.down')))return json(503,{error:'unavailable'});
      if(fs.existsSync(path.join(dir,'recipients.silent')))await new Promise((_done,fail)=>init.signal.addEventListener('abort',()=>fail(init.signal.reason)));
      await new Promise(done=>setTimeout(done,300));
      fs.appendFileSync(path.join(dir,'recipients.log'),String(init.body)+'\\n');return json(200,{});
    }
    if(method==='DELETE'&&p.includes('/recipients/'))return json(200,{});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;

const ADD = "add.desktop@example.test", LATER = "not.now@example.test", PHONE = "add.phone@example.test", RETRY = "add.again@example.test", STOPPED = "stopped@example.test", SILENT = "no.answer@example.test";
const RACE = "both@example.test";
const ALL = [ADD, LATER, PHONE, RETRY, STOPPED, SILENT, RACE];
describe.skipIf(process.platform !== "linux")("the offer to trust an address, answered over HTTP", () => {
  let fixture: VerificationServer, desktop: Record<string, string>, bot: { id: string; threadId: string };
  const call = async (method: string, path: string, body?: unknown, headers = desktop) => {
    const response = await fetch(new URL(path, fixture.info.url), { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const ok = async (method: string, path: string, body?: unknown, headers?: Record<string, string>) => {
    const answer = await call(method, path, body, headers);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
    return answer.body;
  };
  const rows = async (headers?: Record<string, string>) => (await ok("GET", `/api/threads/${bot.threadId}/messages?limit=200`, undefined, headers)).messages as any[];
  const offer = async (address: string, headers?: Record<string, string>) => {
    const found = (await rows(headers)).filter(row => row.card?.emailTrustOffer?.address === address);
    expect(found).toHaveLength(1);
    return found[0];
  };
  const respond = (body: unknown, headers?: Record<string, string>) => call("POST", `/api/threads/${bot.threadId}/respond`, body, headers);
  const trusted = async () => ((await ok("GET", `/api/email/bots/${bot.id}`)).trusted as Array<{ entry: string }>).map(item => item.entry);
  /** What Flux was asked to trust, as the raw request bodies. */
  const added = (address: string) => { const log = join(fixture.info.dataDir, "recipients.log"); return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line.includes(address)).length : 0; };
  /** What the card's two buttons and Needs you post (EmailTrustOffer-1027.dom.test.ts holds the buttons to it). */
  const press = (row: any, add: boolean) => permissionAnswerBody(row.card, row.card.requestHandle, add ? "allow" : "deny");
  async function turn(marker: string, during: (tool: (name: string, body: unknown) => Promise<any>) => Promise<void>) {
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${marker}\n__fixture_hold_authority__` });
    let dump: any;
    await vi.waitFor(() => { dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); expect(JSON.stringify(dump.prompt ?? "")).toContain(marker); }, { timeout: 20000 });
    try {
      const authorization = `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", dump.mcpConfig.mcpServers.agents.env)}`;
      await during((name, body) => ok("POST", `/api/internal/email/${name}`, body, { authorization }));
    } finally {
      writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "");
      await vi.waitFor(async () => expect((await ok("GET", "/api/bots?messages=0")).bots.some((item: any) => item.busy)).toBe(false), { timeout: 20000 });
    }
  }

  // Profile visibility and authority to add an address are separate.
  const profileOnly = pairedProfileHeaders("POST", "", COMPANION_TOKEN);
  function pairedPhone() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const key = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
    const headers = { "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN, "x-murage-approval-device": randomUUID(), "x-murage-approval-class": "app", "x-murage-approval-key": key, ...pairedProfileHeaders("GET", "", COMPANION_TOKEN) };
    const proof = (requestId: string, challenge: any) => ({ nonce: challenge.nonce, signature: sign("sha256", Buffer.from(proofMessage({ threadId: bot.threadId, requestId, ...challenge }), "utf8"), { key: privateKey, dsaEncoding: "der" }).toString("base64url") });
    return { headers, proof };
  }

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: COMPANION_TOKEN }, instrumentationSource: FLUX });
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
    const model = (await ok("GET", "/api/instances")).instances.find((item: any) => item.instanceId === "verification").models.options[0].id;
    bot = (await ok("POST", "/api/bots", { name: "Trust fixture", modelSelection: { instanceId: "verification", model } })).bot;
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
    await vi.waitFor(async () => expect((await call("GET", "/api/email/status?refresh=1")).status).toBe(200), { timeout: 20000 });
    await ok("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" });
    // more than three recipients always wait for the owner's Send; each Send counts once for every address
    await turn("TRUST_SENDS", async tool => { for (const n of [1, 2, 3]) await tool("email_send", { to: ALL, subject: `Hello ${n}`, text: `Hi ${n}` }); });
    const sends = (await rows()).filter(row => row.card?.emailSend && !row.card.emailTrustOffer);
    expect(sends).toHaveLength(3);
    for (const row of sends) {
      const { emailSend } = { ...row.card, ...row.emailDisplay };
      const sent = await respond({ requestHandle: row.card.requestHandle, emailAction: "send", emailRevision: emailSend.revision });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      await vi.waitFor(async () => { const now = (await rows()).find(item => item.id === row.id); expect((now.emailDisplay ?? now.card).emailSend.state).toBe("sent"); }, { timeout: 10000 });
    }
    // a Send trusts its addresses at once, so only an address the owner took off the list again can be offered
    expect(await trusted()).toEqual(expect.arrayContaining(ALL));
    for (const entry of ALL) await ok("POST", `/api/email/bots/${bot.id}/trusted-remove`, { entry });
    expect(await trusted()).toEqual([]);
    await turn("TRUST_OFFERS", async tool => {
      for (const address of [ADD, LATER, PHONE, RETRY, SILENT, RACE]) { const told = await tool("email_trust_offer", { address, reason: "fixture" }); expect(told.isError, told.text).not.toBe(true); }
      await tool("email_send", { to: ["a@fresh.test", "b@fresh.test", "c@fresh.test", "d@fresh.test"], subject: "Waiting", text: "Waiting" });
    });
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  it("a phone denial during desktop Add shows the same approval on both screens", async () => {
    const phone = pairedPhone().headers;
    const desktopCard = await offer(RACE), phoneCard = await offer(RACE, phone);
    const adding = respond(press(desktopCard, true));
    await new Promise(done => setTimeout(done, 100));
    const answers = await Promise.all([adding, respond(press(phoneCard, false), phone)]);
    expect(answers).toMatchObject([{ status: 200, body: { outcome: "added" } }, { status: 200, body: { outcome: "added" } }]);
    expect(answers.map(answer => approvalOutcome(answer.body.outcome))).toEqual(["approved", "approved"]);
    expect(await trusted()).toContain(RACE);
    expect(added(RACE)).toBe(1);
  });

  it("Add on the desktop trusts the address once, pressed twice at the same moment and again later", async () => {
    const row = await offer(ADD);
    expect(row.card).toMatchObject({ emailTrustOffer: { address: ADD, phase: "open" }, requestHandle: `p.${row.id}` });
    // a caller that is not the owner can never add
    expect(await respond(press(row, true), {})).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
    expect((await respond(press(row, true), profileOnly)).status).toBe(403);
    expect(await trusted()).not.toContain(ADD);
    const answers = await Promise.all([respond(press(row, true)), respond(press(row, true))]);
    expect(answers.map(answer => answer.status), JSON.stringify(answers)).toEqual([200, 200]);
    expect(await trusted()).toContain(ADD);
    expect((await offer(ADD)).emailDisplay).toMatchObject({ subtitle: EMAIL_TRUST_COPY.added(ADD), emailTrustOffer: { phase: "added" } });
    // a stale screen's Not now after the Add changes nothing
    expect(await respond(press(row, false))).toMatchObject({ status: 200, body: { ok: true, outcome: "settled" } });
    expect(await trusted()).toContain(ADD);
    expect(added(ADD)).toBe(1);
  }, 60000);

  it("Not now settles the offer and trusts nobody", async () => {
    const row = await offer(LATER);
    const answer = await respond(press(row, false));
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200, body: { ok: true, outcome: "declined" } });
    expect((await offer(LATER)).emailDisplay).toMatchObject({ subtitle: EMAIL_TRUST_COPY.declined(LATER), emailTrustOffer: { phase: "declined" } });
    expect(await respond(press(row, true))).toMatchObject({ status: 200, body: { ok: true, outcome: "settled" } });
    expect(await trusted()).not.toContain(LATER);
    expect(added(LATER)).toBe(0);
  }, 60000);

  it("Add on a phone needs a fresh proof over the card as the phone shows it, then trusts the address", async () => {
    const { headers: phone, proof } = pairedPhone();
    const row = await offer(PHONE, phone);
    const handle = row.card.requestHandle as string;
    const asked = await respond(press(row, true), phone);
    expect(asked, JSON.stringify(asked.body)).toMatchObject({ status: 403, body: { code: "fresh_auth", challenge: { decision: "allow" } } });
    expect(await trusted()).not.toContain(PHONE);
    const { challenge } = asked.body;
    // the page signs only when its own digest of the shown card is the server's (src/lib/fresh-auth.ts)
    expect(challenge.digest).toBe(await approvalDigest(bot.threadId, handle, row.card));
    // another key's signature is no proof; the owner's own answers the challenge that is asked again
    expect((await respond({ ...press(row, true), freshAuth: pairedPhone().proof(handle, challenge) }, phone)).status).toBe(403);
    expect(await trusted()).not.toContain(PHONE);
    const again = (await respond(press(row, true), phone)).body.challenge;
    const answer = await respond({ ...press(row, true), freshAuth: proof(handle, again) }, phone);
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 200, body: { ok: true, outcome: "added" } });
    expect(await trusted()).toContain(PHONE);
    expect(added(PHONE)).toBe(1);
  }, 60000);

  it("Add while Flux is down keeps the offer, and pressing Add again works", async () => {
    const row = await offer(RETRY), down = join(fixture.info.dataDir, "recipients.down");
    writeFileSync(down, "");
    try { expect((await respond(press(row, true)))).toMatchObject({ status: 502, body: { error: EMAIL_TRUST_COPY.failed } }); }
    finally { rmSync(down, { force: true }); }
    expect(await trusted()).not.toContain(RETRY);
    const again = await offer(RETRY);
    expect({ ...again.card, ...again.emailDisplay }.emailTrustOffer.phase).toBe("open");
    // the offer kept open asks for the owner, and a phone for its proof, exactly as the first time
    expect(await respond(press(again, true), {})).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
    expect((await respond(press(again, true), profileOnly)).status).toBe(403);
    expect(await respond(press(again, true), pairedPhone().headers)).toMatchObject({ status: 403, body: { code: "fresh_auth" } });
    // calls on a credential wait two seconds after an outage (key-health.ts): an unrelated owner call shows when that is over
    await vi.waitFor(async () => expect((await call("POST", `/api/email/bots/${bot.id}/trusted-remove`, { entry: "nobody@example.test" })).status).toBe(200), { timeout: 15000, interval: 250 });
    // pressed on two screens at once: Not now joins the Add already on its way, one answer for both
    const adding = respond(press(again, true));
    await new Promise(done => setTimeout(done, 100));
    const answers = await Promise.all([adding, respond(press(again, false))]);
    expect(answers, JSON.stringify(answers)).toMatchObject([{ status: 200, body: { outcome: "added" } }, { status: 200, body: { outcome: "added" } }]);
    expect(answers.map(answer => approvalOutcome(answer.body.outcome))).toEqual(["approved", "approved"]);
    expect(await trusted()).toContain(RETRY);
    expect(added(RETRY)).toBe(1);
  }, 60000);

  it("Add while Flux takes the request and never answers: the offer stays, and pressing Add again works", async () => {
    const row = await offer(SILENT), silent = join(fixture.info.dataDir, "recipients.silent");
    writeFileSync(silent, "");
    try { expect((await respond(press(row, true)))).toMatchObject({ status: 502, body: { error: EMAIL_TRUST_COPY.failed } }); }
    finally { rmSync(silent, { force: true }); }
    expect(await trusted()).not.toContain(SILENT);
    const again = await offer(SILENT);
    expect({ ...again.card, ...again.emailDisplay }.emailTrustOffer.phase).toBe("open");
    await vi.waitFor(async () => expect((await call("POST", `/api/email/bots/${bot.id}/trusted-remove`, { entry: "nobody@example.test" })).status).toBe(200), { timeout: 15000, interval: 250 });
    expect(await respond(press(again, true))).toMatchObject({ status: 200, body: { outcome: "added" } });
    expect(await trusted()).toContain(SILENT);
    expect(added(SILENT)).toBe(1);
  }, 60000);

  it("Allow for an email from Needs you on a phone is proved over the card as the phone shows it", async () => {
    const { headers: phone, proof } = pairedPhone();
    const row = (await rows(phone)).find(item => item.card?.emailSend?.draft?.subject === "Waiting");
    const handle = row.card.requestHandle as string, body = permissionAnswerBody(row.card, handle, "allow");
    const { challenge } = (await respond(body, phone)).body;
    expect(challenge.digest).toBe(await approvalDigest(bot.threadId, handle, row.card));
    expect((await respond({ ...body, freshAuth: proof(handle, challenge) }, phone)).status).toBe(200);
  }, 60000);

  it("an offer a Stop closed is not answerable; the same offer shown again is", async () => {
    const propose = () => turn(`TRUST_STOPPED_${randomUUID()}`, async tool => {
      expect((await tool("email_trust_offer", { address: STOPPED, reason: "fixture" })).isError).not.toBe(true);
    });
    await propose();
    const old = await offer(STOPPED);
    await turn("TRUST_STOP", async () => { await ok("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); });
    expect((await offer(STOPPED)).card).toMatchObject({ orphaned: true, emailTrustOffer: { phase: "open" } });
    expect((await respond(press(old, true))).status).toBe(409);
    await propose();
    const shown = (await rows()).filter(row => row.card?.emailTrustOffer?.address === STOPPED);
    expect(shown.map(row => row.card.orphaned === true)).toEqual([true, false]);
    expect((await respond(press(old, true))).status).toBe(409);
    expect(await trusted()).not.toContain(STOPPED);
    expect(await respond(press(shown[1], true))).toMatchObject({ status: 200, body: { ok: true, outcome: "added" } });
    expect(await trusted()).toContain(STOPPED);
  }, 90000);
});
