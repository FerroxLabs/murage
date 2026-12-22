// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys, a fake password-shaped value and fake addresses)
//
// H53c HELDFLAG (MAIN-RULING :35374 on :35352, words of :35078): the owner's own email order that holds a secret-shaped value goes, and the
// owner's flag "... It went because you asked for it." shows ONCE, when the send is confirmed sent: never while it is held or queued, never
// for a send that does not go, never twice for a replayed call. b9af70b873 flagged at the tool call for any state but refused (tools.ts:377).
// On a BOOTED server, through the real tool route (/api/internal/email/email_send) of the owner's live turn and the card's /respond route:
//   OF1 sent: Flux sends at once: one flag. Control: the owner's clean mail goes with no flag.
//   OF2 replay: the same call again in the same turn (the row it already made): still one flag.
//   OF5 queued: Flux answers spend_limit (the row waits): no flag; the spend clears and it goes: one flag.
//   OF3a/OF4a held: Flux holds two of the owner's mails (202): no flag for either while they wait.
// The held card's Send and Don't send legs (one flag once it goes; none when it does not) are ST8/ST9 in outbound-secret-stored-1026.test.ts,
// through EmailSendService.ownerSend/dontSend: this fixture's live verification turn cannot show an email card.
// The child's fetch stands in for Flux (no network, no real key); every Flux send or approve is one line in flux.log.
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
  const log=line=>fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify(line)+'\\n');
  const holds=new Map([['Flag held',['held_h','appr_h']],['Flag declined',['held_d','appr_d']]]);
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
      const b=JSON.parse(String(init.body)), hold=holds.get(b.subject);
      if(hold){
        const [id,approval]=hold;
        const item={id,state:'held',client_reference:b.client_reference,to:b.to,cc:b.cc??[],subject:b.subject,text:b.text,attachments:[]};
        fs.writeFileSync(path.join(dir,approval+'.json'),JSON.stringify([item]));
        return json(202,{status:'pending_approval',held_id:id,approval:{id:approval,held_ids:[id],state:'pending'}});
      }
      if(b.subject==='Flag queued'&&!fs.existsSync(path.join(dir,'spend.open')))return json(409,{error:'spend_limit'});
      log({subject:b.subject});
      return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});
    }
    const approval=/^\\/v1\\/email\\/approvals\\/(appr_h|appr_d)(\\/approve)?$/.exec(p);
    if(approval){
      const held=JSON.parse(fs.readFileSync(path.join(dir,approval[1]+'.json'),'utf8'));
      if(method==='GET'&&!approval[2])return json(200,{id:approval[1],state:'pending',held_ids:held.map(h=>h.id),held});
      if(method==='POST'&&approval[2]){
        const sends=held.map(h=>{log({subject:h.subject,approve:true});return {held_id:h.id,status:'sent',message_id:'msg_'+h.id};});
        return json(200,{state:'approved_once',sends});
      }
    }
    if(method==='DELETE'&&/^\\/v1\\/email\\/held\\/held_[hd]$/.test(p)){log({withdraw:p});return json(200,{id:p.split('/').pop(),state:'withdrawn'});}
    if(method==='GET'&&p==='/v1/email/inboxes/ibx_fixture/messages')return json(200,{data:[]});
    if(method==='GET'&&p==='/v1/email/approvals')return json(200,{data:[]});
    if(method==='POST'&&p.endsWith('/recipients'))return json(200,{});
    return json(404,{error:'not_found',message:'Not in this fixture.'});
  };
`;
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
const FLAG_MAIL = "This email held what looks like a password, key or token. It went because you asked for it.";

let f: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
let owner: Record<string, string>;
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
/** Flux sends (or approves) of one subject. */
const sent = (subject: string) => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => line && JSON.parse(line).subject === subject).length : 0; };
const mailRow = (subject: string) => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare("SELECT thread_id AS threadId, state, code FROM email_sends WHERE json_extract(summary, '$.subject') = ?").get(subject) as { threadId: string; state: string; code: string | null } | undefined; }
  finally { db.close(); }
};
/** The owner's flags in the owner's chat. */
const flags = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).filter(message => message.tool?.name === FLAG_MAIL).length;
const mail = (subject: string) => call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: `The door code: ${SECRET}` }, owner);
/** A later flag would come from a tick: give the service a few ticks before saying "still none" or "still one". */
const settle = () => new Promise(resolve => setTimeout(resolve, 3000));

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

it.skipIf(process.platform !== "linux")("OF0 setup: a bot with an inbox and one known contact; the owner's own turn, live", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Flag fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "OWNER_SECRET_FLAG\n__fixture_hold_authority__" });
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("OWNER_SECRET_FLAG"), { timeout: 20000 }).toBe(true);
  owner = { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(dump().mcpConfig)!)}` };
}, 240000);

it.skipIf(process.platform !== "linux")("OF1 sent: the owner's mail goes at once and the owner sees one flag", async () => {
  const before = await flags();
  const answer = await mail("Flag sent");
  expect({ sent: sent("Flag sent"), text: String(answer.body?.text ?? JSON.stringify(answer.body)).startsWith("Sent") }).toEqual({ sent: 1, text: true });
  expect(await flags() - before, "the owner sees no flag for their sent mail").toBe(1);
  // control: the owner's clean mail goes with no flag (the flag is the value, not every send)
  const clean = await call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject: "Flag clean", text: "A plain body" }, owner);
  expect({ sent: sent("Flag clean"), text: String(clean.body?.text ?? JSON.stringify(clean.body)).startsWith("Sent"), flags: await flags() - before }, "a clean mail flagged").toEqual({ sent: 1, text: true, flags: 1 });
}, 120000);

it.skipIf(process.platform !== "linux")("OF2 replay: the same call again in the same turn gets the row it made; the owner still sees one flag", async () => {
  const before = await flags();
  await mail("Flag sent");
  await settle();
  expect({ sent: sent("Flag sent"), flags: await flags() - before }, "a replayed call flags the same send again").toEqual({ sent: 1, flags: 0 });
}, 120000);

it.skipIf(process.platform !== "linux")("OF5 queued: Flux answers spend_limit, the mail waits, no flag; the spend clears, it goes, one flag", async () => {
  const before = await flags();
  await mail("Flag queued");
  expect(mailRow("Flag queued"), "setup: the mail waits on spend").toMatchObject({ code: "spend_limit" });
  await settle();
  expect({ sent: sent("Flag queued"), flags: await flags() - before }, "a queued mail flagged as gone").toEqual({ sent: 0, flags: 0 });
  writeFileSync(join(f.info.dataDir, "spend.open"), "");
  // the spend wake re-sends it on a tick
  await expect.poll(() => mailRow("Flag queued")?.state, { timeout: 60000, interval: 500 }).toBe("sent");
  expect(mailRow("Flag queued")?.state, "setup: the queued mail went once the spend cleared").toBe("sent");
  await settle();
  expect({ sent: sent("Flag queued"), flags: await flags() - before }, "the owner sees no flag (or two) once the queued mail went").toEqual({ sent: 1, flags: 1 });
}, 120000);

it.skipIf(process.platform !== "linux")("OF3a held: Flux holds the owner's mail; no flag while it waits", async () => {
  const before = await flags();
  await mail("Flag held");
  expect(mailRow("Flag held")?.state, "setup: Flux holds the mail").toBe("held");
  await settle();
  expect({ sent: sent("Flag held"), flags: await flags() - before }, "a held mail flagged as gone").toEqual({ sent: 0, flags: 0 });
}, 120000);

it.skipIf(process.platform !== "linux")("OF4a failed: Flux holds another of the owner's mails; no flag while it waits", async () => {
  const before = await flags();
  await mail("Flag declined");
  expect(mailRow("Flag declined")?.state, "setup: Flux holds the mail").toBe("held");
  await settle();
  expect({ sent: sent("Flag declined"), flags: await flags() - before }, "a held mail flagged as gone").toEqual({ sent: 0, flags: 0 });
}, 120000);
