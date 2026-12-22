// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys, a fake password-shaped value and fake addresses)
//
// H53c Q2 (MAIN-RULING :35078, DESIGN-ROUTINEAUD-1026 A4): a bot email or voice note whose subject or body holds a secret-shaped value is
// refused at the tool call, with a reason the bot can act on, for every origin but the owner's own direct turn; nothing is stored or sent.
// The owner's own order goes (Sean 12-09 "owner send must go") and the owner sees a flag in the chat.
// On a BOOTED server, through the real tool routes (/api/internal/email/email_send, /api/internal/voice-note) of live turns:
//   OS1 a routine run's mail with the value in its subject, then in its body: refused, no send row, nothing reaches Flux.
//   OS2 control: the routine run's clean mail is filed (its row exists), so the refusal is the value, not the routine.
//   OS3 the owner's own turn mails the value: it goes, once, and the owner's chat shows the flag.
//   OS4 a routine run's voice note holding the value: refused with the reason; a clean note is not (it reaches the voice step).
//   OS5 the owner's own turn voice-notes the value: not refused for the value.
//   OS6 a routine run's reply to a mail whose subject holds the value (the reply's subject is made from it): refused, nothing reaches Flux.
//   OS7 a routine run's voice note whose title alone holds the value: refused with the reason.
//   OS8 the owner's own turn voice-notes the value (the bot has a voice, set at OS0): the note is made and sent, and the owner's chat shows one more flag.
// The child's fetch stands in for Flux (no network, no real key); every Flux send is one line in flux.log. A loopback server stands in
// for Flux speech (OS8), as in server/voice/voice-notes-kept.e2e.test.ts.
import { createServer, type Server } from "node:http";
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
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:b.subject,text:b.text})+'\\n');
      return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});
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
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
const REFUSED_MAIL = "This email holds what looks like a password, key or token, so it was not sent. Take that out and send it again.";
const REFUSED_NOTE = "This voice note holds what looks like a password, key or token, so it was not sent. Take that out and try again.";
const FLAG_MAIL = "This email held what looks like a password, key or token. It went because you asked for it.";
const FLAG_NOTE = "This voice note held what looks like a password, key or token. It went because you asked for it.";

let f: VerificationServer;
let speech: Server;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
let owner: Record<string, string>, routine: Record<string, string>;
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
/** Flux sends whose subject or text holds `needle` (the fake Flux logs every POST .../messages). */
const sent = (needle: string) => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => line && line.includes(needle)).length : 0; };
/** Starts a turn that stays live (the verification engine holds it) and returns the tool route credential of that turn. */
async function liveTurn(marker: string, start: () => Promise<unknown>): Promise<Record<string, string>> {
  await start();
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  return { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` };
}
const mail = (auth: Record<string, string>, subject: string, text: string) => call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text }, auth);
const note = (auth: Record<string, string>, text: string) => call("POST", "/api/internal/voice-note", { text }, auth);
/** Send rows whose subject holds `needle`. */
const rows = (needle: string) => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject FROM email_sends").all() as { subject: string }[]).filter(row => String(row.subject).includes(needle)).length; }
  finally { db.close(); }
};

beforeAll(async () => {
  speech = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume the request */ }
    if (req.url?.endsWith("/audio/voices")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "marin", model: "flux-voice-speak", entitlement: "open" }] })); return; }
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.end(Buffer.from([0xff, 0xf3, 0x44, 0xc4]));
  });
  await new Promise<void>(resolve => speech.listen(0, "127.0.0.1", resolve));
  const port = (speech.address() as { port: number }).port;
  f = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    process.env.MURAGE_FLUX_AUDIO_API=${JSON.stringify(`http://127.0.0.1:${port}/v1`)};
    process.env.FLUX_API_KEY=["sk","flux","fixture","voice"].join("-");
    const {pathToFileURL}=await import('node:url');
    (await import(pathToFileURL(process.cwd()+'/server/testing/email-store-preload.mjs').href)).installMemoryEmailStore();
    ${FAKE_FLUX}
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
}, 240000);
afterAll(async () => {
  await f?.close();
  speech?.closeAllConnections();
  if (speech) await new Promise<void>(resolve => speech.close(() => resolve()));
}, 30000);

it.skipIf(process.platform !== "linux")("OS0 setup: a bot with an inbox and one known contact; a routine run's turn and the owner's own turn, both live", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Outbound fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false, voiceProvider: "flux", voice: "marin" });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  const made = (await api("POST", "/api/routines", { botId: bot.id, name: "Mail routine", prompt: "OUTBOUND_SECRET_ROUTINE\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  routine = await liveTurn("OUTBOUND_SECRET_ROUTINE", () => api("POST", `/api/routines/${made.id}/run`, {}));
  owner = await liveTurn("OUTBOUND_SECRET_OWNER", () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "OUTBOUND_SECRET_OWNER\n__fixture_hold_authority__" }));
}, 240000);

it.skipIf(process.platform !== "linux")("OS1 a routine run's mail holding a secret-shaped value (subject, then body) is refused with a reason; nothing is stored or sent", async () => {
  const subject = await mail(routine, `Routine subject ${SECRET}`, "A plain body");
  const body = await mail(routine, "Routine body leg", `The door code: ${SECRET}`);
  expect({ subject: subject.body?.text ?? subject.body?.error, body: body.body?.text ?? body.body?.error }).toEqual({ subject: REFUSED_MAIL, body: REFUSED_MAIL });
  expect({ rows: rows("Routine subject") + rows("Routine body leg"), flux: sent("fixture-pass-7") }).toEqual({ rows: 0, flux: 0 });
}, 120000);

it.skipIf(process.platform !== "linux")("OS2 control: the routine run's clean mail is filed", async () => {
  const answer = await mail(routine, "Routine clean", "A plain body");
  expect(answer.body?.text ?? answer.body?.error).not.toBe(REFUSED_MAIL);
  expect(rows("Routine clean")).toBe(1);
}, 120000);

it.skipIf(process.platform !== "linux")("OS3 the owner's own turn mails a secret-shaped value: it goes, once, and the owner's chat shows the flag", async () => {
  const answer = await mail(owner, "Owner order", `The door code: ${SECRET}`);
  expect({ sent: sent("Owner order"), text: String(answer.body?.text ?? JSON.stringify(answer.body)).startsWith("Sent") }).toEqual({ sent: 1, text: true });
  const flags = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).filter(message => message.tool?.name === FLAG_MAIL);
  expect(flags.length, "the owner sees no flag for their own send").toBe(1);
}, 120000);

it.skipIf(process.platform !== "linux")("OS4 a routine run's voice note holding a secret-shaped value is refused with a reason; a clean note is not", async () => {
  const secret = await note(routine, `Read this out: ${SECRET}`);
  expect([secret.status, secret.body?.error]).toEqual([422, REFUSED_NOTE]);
  const clean = await note(routine, "A plain spoken line");
  expect(clean.body?.error ?? "").not.toBe(REFUSED_NOTE);
}, 120000);

it.skipIf(process.platform !== "linux")("OS5 the owner's own turn voice-notes a secret-shaped value: not refused for the value", async () => {
  const answer = await note(owner, `Read this out: ${SECRET}`);
  expect(answer.body?.error ?? "").not.toBe(REFUSED_NOTE);
}, 120000);

it.skipIf(process.platform !== "linux")("OS6 a routine run's reply to a mail whose subject holds a secret-shaped value is refused (the reply's subject is made from it); nothing is sent", async () => {
  const answer = await call("POST", "/api/internal/email/email_reply", { message_id: "msg_in_secret", text: "Thanks, noted." }, routine);
  expect({ text: answer.body?.text ?? answer.body?.error, flux: sent("msg_in_secret"), rows: rows("Your login") }).toEqual({ text: REFUSED_MAIL, flux: 0, rows: 0 });
}, 120000);

it.skipIf(process.platform !== "linux")("OS7 a routine run's voice note whose title alone holds a secret-shaped value is refused with a reason", async () => {
  const answer = await call("POST", "/api/internal/voice-note", { text: "A plain spoken line", title: `Note ${SECRET}` }, routine);
  expect([answer.status, answer.body?.error]).toEqual([422, REFUSED_NOTE]);
}, 120000);

it.skipIf(process.platform !== "linux")("OS8 the owner's own turn voice-notes a secret-shaped value with a voice set up: the note is made and sent, and the owner's chat shows one more flag", async () => {
  const flags = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).filter(message => message.tool?.name === FLAG_NOTE).length;
  const before = await flags();
  const answer = await note(owner, `Read this out: ${SECRET}`);
  expect([answer.status, answer.body?.sent], JSON.stringify(answer.body)).toEqual([201, true]);
  expect(await flags() - before, "the owner sees no flag for their own voice note").toBe(1);
}, 120000);
