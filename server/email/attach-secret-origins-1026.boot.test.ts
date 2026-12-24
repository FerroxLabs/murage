// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys, a fake password-shaped value built at run time and fake addresses)
//
// H53d origins (DESIGN-H53C-ATTACH-1026, DESIGN-AGREED :35464, rows W3 and W9): the attachment rule holds for every non-owner turn that reaches
// email_send, not only the routine's run by hand (attach-secret-1026.boot.test.ts W1/W7 cover that one). On a BOOTED server, through the real
// tool route of each live turn, the production mount admitting it, Flux faked at the network edge (every Flux send is one line in flux.log):
//   W3 a notes.txt holding a secret-shaped value is refused; no row, 0 sends.
//   W9 a report.pdf (a file that cannot be read here) waits in the call: the waiting line, 0 sends, the row prepared waiting_ask, no receipt.
// for (a) the routine's own SCHEDULED run admitted at No limits and (b) a hand-off turn with no automation ancestry at No limits: the owner's own
// typed turn on another bot hands work to the email bot (admission.ts:98, :132-140; initiator delegation),
// and (c) the owner typing in the routine's own conversation after its run ended (DESIGN 2.5 "ceiling live" leg): the mount admits it, and
// the routine's level live as the conversation ceiling makes it not the owner's typed turn (send-service.ts:424 directOrigin, :434-439 typedOrigin; index.ts:14483),
// MOUNT RECORD rows (d) and (e), guards: the continuation the owner's answer on a card raised by that hand-off turn starts is not mounted,
// and neither is the turn a queued line with no owner proof starts when the line drains.
// No file byte or value is printed: assertions read counts, states and the fixed lines only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";

const FAKE_FLUX = `
  const fs=await import('node:fs');const crypto=await import('node:crypto');const path=await import('node:path');const dir=process.env.MURAGE_DATA_DIR;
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
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:b.subject,files:(b.attachments||[]).map(a=>crypto.createHash('sha256').update(Buffer.from(String(a.content),'base64')).digest('hex'))})+'\\n');
      return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});
    }
    const inbound=p.split('/messages/')[1]?.split('/')[0]??'';
    if(method==='GET'&&inbound.startsWith('msg_in_x')&&!p.endsWith('/reply'))return json(200,{id:inbound,message_id:inbound,direction:'inbound',from:'known.person@example.test',to:['fixture@murage.email'],cc:[],subject:'Inbound '+inbound,text:'Please send the file.',sender_authenticated:true});
    if(method==='POST'&&inbound.startsWith('msg_in_x')&&p.endsWith('/reply')){
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:'Re: Inbound '+inbound,files:(JSON.parse(String(init.body)).attachments||[]).length})+'\\n');
      return json(200,{status:'sent',message_id:'msg_r_'+inbound});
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
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential, built at run time
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
const REFUSED_MAIL = "This email holds what looks like a password, key or token, so it was not sent. Take that out and send it again.";
const WAITING = "This email is waiting for the owner. You will see the outcome later; carry on.";
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true };

let f: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
type Turn = { auth: Record<string, string>; cwd: string };
let asker: { id: string; threadId: string };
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
/** The turn whose prompt holds `marker` (the newest dump), live: its tool route credential, working folder and thread. */
async function turnWith(marker: string, timeout = 20000) {
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout }).toBe(true);
  const seen = dump();
  const threadId = Object.values(seen.mcpConfig?.mcpServers ?? {}).map((server: any) => server.env?.MURAGE_THREAD_ID).find(Boolean) as string;
  return { turn: { auth: { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(seen.mcpConfig)!)}` }, cwd: String(seen.cwd) } as Turn, pid: Number(seen.pid), threadId };
}
/** Writes the files into the turn's own workspace and mails them (paths inside the workspace). */
const mail = (turn: Turn, subject: string, files: Record<string, Uint8Array | string>) => {
  mkdirSync(turn.cwd, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(turn.cwd, name), bytes);
  return call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "The file is attached.", attachments: Object.keys(files) }, turn.auth);
};
/** Send rows whose subject holds `needle`. */
const rows = (needle: string) => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, why, receipt FROM email_sends").all() as Array<{ subject: string; state: string; why: string | null; receipt: string | null }>).filter(row => String(row.subject).includes(needle)).map(({ subject: _subject, ...row }) => row); }
  finally { db.close(); }
};
/** Flux sends whose subject holds `needle`. */
const sends = (needle: string): number => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line && line.includes(needle)).length : 0; };
const PDF = Buffer.from("%PDF-1.4\n% fixture\n%%EOF\n");
const NOTES = `door\nThe door code: ${SECRET}\nThe gate opens at nine.\n`;

// the owner's Don't provide on a credential card starts a continuation whose prompt is fixed; the fake engine keeps it live until this file exists
const CONTINUATION_GATE = join(tmpdir(), `attach-origins-cont-${process.pid}-${Date.now()}`);
beforeAll(async () => {
  f = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_HOLD_MARKER: "Murage credential update:", FAKE_CLAUDE_HOLD_GATE: CONTINUATION_GATE, FAKE_CLAUDE_PERM_INPUT: JSON.stringify({ command: "ls" }) }, instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const {pathToFileURL}=await import('node:url');
    (await import(pathToFileURL(process.cwd()+'/server/testing/email-store-preload.mjs').href)).installMemoryEmailStore();
    ${FAKE_FLUX}
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
}, 240000);
afterAll(async () => { await f?.close(); }, 30000);

const linux = it.skipIf(process.platform !== "linux");

linux("OR0 setup: a bot with an inbox and one approved contact at No limits, and a second bot at No limits for the owner's hand-off", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Attach origins fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  expect((await raiseLevel(call, bot.id, NO_LIMITS)).status, "setup: the bot raised to No limits").toBe(200);
  await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, NO_LIMITS);
  asker = (await api("POST", "/api/bots", { name: "Hand-off fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${asker.id}`, { computer: "off", browser: false });
  expect((await raiseLevel(call, asker.id, NO_LIMITS)).status, "setup: the second bot raised to No limits").toBe(200);
}, 240000);

let scheduled: Turn;
let handoff: Turn;
let routineId: string;
let scheduledRun: { pid: number; threadId: string };
let convo: Turn;
let handoffPid: number;
let convoPid: number;

linux("W3 (a) the routine's own SCHEDULED run at No limits: notes.txt holding the value is refused; no row, 0 sends", async () => {
  routineId = (await api("POST", "/api/routines", { botId: bot.id, name: "Attach origins scheduled", prompt: "ATTACH_ORIGIN_SCHEDULED\n__fixture_hold_authority__", permissionMode: "unlimited", enabled: true, schedule: { type: "once", at: Date.now() + 1500 } })).routine.id;
  // the routine tick runs every 10 s under a maintenance budget; the first scheduled turn was seen after 12 s to 72 s on the pool
  const seen = await turnWith("ATTACH_ORIGIN_SCHEDULED", 150000);
  scheduled = seen.turn;
  scheduledRun = { pid: seen.pid, threadId: seen.threadId };
  const refused = await mail(scheduled, "OR sched notes", { "notes.txt": NOTES });
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect({ sends: sends("OR sched notes"), rows: rows("OR sched notes").length }, "a scheduled run's file holding the value was stored or sent").toEqual({ sends: 0, rows: 0 });
  expect(refused.body?.text ?? refused.body?.error, "the scheduled run was not told the email was refused").toBe(REFUSED_MAIL);
}, 240000);

linux("W9 (a) the same scheduled run mails report.pdf: it waits in the call (0 sends, the waiting line, prepared waiting_ask, no receipt)", async () => {
  const held = await mail(scheduled, "OR sched pdf", { "report.pdf": PDF });
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(sends("OR sched pdf"), "a scheduled run's file nobody could check left during the call").toBe(0);
  expect({ waiting: String(held.body?.text ?? "").startsWith(WAITING), rows: rows("OR sched pdf") }).toEqual({ waiting: true, rows: [{ state: "prepared", why: "waiting_ask", receipt: null }] });
}, 60000);

linux("W3 (b) a hand-off turn with no automation ancestry at No limits (the owner's typed turn on another bot hands work over): notes.txt holding the value is refused; no row, 0 sends", async () => {
  await api("POST", `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, text: "ATTACH_ORIGIN_ASKER\n__fixture_hold_authority__" });
  const from = await turnWith("ATTACH_ORIGIN_ASKER");
  const queued = await call("POST", "/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: from.threadId, toBotId: bot.id, message: "Email the known person the files. ATTACH_ORIGIN_HANDOFF\n__fixture_hold_authority__" }, from.turn.auth);
  // setup, not the behaviour under test: the hand-off is taken, and its turn runs on the email bot's MAIN thread
  expect(queued.status, JSON.stringify(queued.body)).toBe(200);
  writeFileSync(join(f.fixtureFinishGateDir, String(from.pid)), "finish");
  const taken = await turnWith("ATTACH_ORIGIN_HANDOFF", 40000);
  expect(taken.threadId, "setup: the hand-off turn runs on the email bot's thread").toBe(bot.threadId);
  handoff = taken.turn;
  handoffPid = taken.pid;
  const refused = await mail(handoff, "OR handoff notes", { "notes.txt": NOTES });
  expect(refused.status, `setup: the production mount admits the hand-off turn at No limits: ${JSON.stringify(refused.body)}`).not.toBe(403);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect({ sends: sends("OR handoff notes"), rows: rows("OR handoff notes").length }, "a hand-off turn's file holding the value was stored or sent").toEqual({ sends: 0, rows: 0 });
  expect(refused.body?.text ?? refused.body?.error, "the hand-off turn was not told the email was refused").toBe(REFUSED_MAIL);
}, 180000);

linux("W9 (b) the same hand-off turn mails report.pdf: it waits in the call (0 sends, the waiting line, prepared waiting_ask, no receipt)", async () => {
  const held = await mail(handoff, "OR handoff pdf", { "report.pdf": PDF });
  expect(held.status, `setup: the production mount admits the hand-off turn at No limits: ${JSON.stringify(held.body)}`).not.toBe(403);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(sends("OR handoff pdf"), "a hand-off turn's file nobody could check left during the call").toBe(0);
  expect({ waiting: String(held.body?.text ?? "").startsWith(WAITING), rows: rows("OR handoff pdf") }).toEqual({ waiting: true, rows: [{ state: "prepared", why: "waiting_ask", receipt: null }] });
}, 60000);

// DESIGN 2.5 row "owner typed while a routine wake, peer source or ceiling is live on the thread", the CEILING leg (builder records the mount
// answer): the owner types in the routine's own conversation after its run ended. That turn runs at the routine's level
// (index.ts routineConversationMode -> conversationCeilings.set), so send-service notDirect (index.ts:14483) is true and the turn is not the
// owner's typed turn (typedOrigin, send-service.ts:424, :434-439). The production mount ADMITS it (no automation source, no active run, the
// routine's conversation is a task of the bot): recorded by the not-403 setup line, so it is a W3/W9 row.
linux("W3 (c) the owner types in the routine's own conversation (the routine's level live as its ceiling): the mount admits the turn; notes.txt holding the value is refused; no row, 0 sends", async () => {
  writeFileSync(join(f.fixtureFinishGateDir, String(scheduledRun.pid)), "finish");
  // setup: the scheduled run ended, so no routine run is active on the conversation (an active run would make it an automation thread)
  await expect.poll(async () => ((await api("GET", "/api/routines")).runs as any[]).some(run => run.routineId === routineId && run.status !== "running" && run.status !== "queued" && run.threadId === scheduledRun.threadId), { timeout: 60000 }).toBe(true);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: scheduledRun.threadId, text: "ATTACH_ORIGIN_CONVO\n__fixture_hold_authority__" });
  const typed = await turnWith("ATTACH_ORIGIN_CONVO", 40000);
  expect(typed.threadId, "setup: the owner's turn runs in the routine's own conversation").toBe(scheduledRun.threadId);
  convo = typed.turn;
  convoPid = typed.pid;
  const refused = await mail(convo, "OR convo notes", { "notes.txt": NOTES });
  expect(refused.status, `mount answer: the production mount admits the owner's turn in the routine's conversation: ${JSON.stringify(refused.body)}`).not.toBe(403);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect({ sends: sends("OR convo notes"), rows: rows("OR convo notes").length }, "the owner's turn under the routine's ceiling stored or sent a file holding the value").toEqual({ sends: 0, rows: 0 });
  expect(refused.body?.text ?? refused.body?.error, "the turn under the routine's ceiling was not told the email was refused").toBe(REFUSED_MAIL);
}, 180000);

linux("W9 (c) the same owner turn in the routine's conversation mails report.pdf: it waits in the call (0 sends, the waiting line, prepared waiting_ask, no receipt)", async () => {
  const held = await mail(convo, "OR convo pdf", { "report.pdf": PDF });
  expect(held.status, `mount answer: the production mount admits the owner's turn in the routine's conversation: ${JSON.stringify(held.body)}`).not.toBe(403);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(sends("OR convo pdf"), "a file nobody could check left during the call of a turn under the routine's ceiling").toBe(0);
  expect({ waiting: String(held.body?.text ?? "").startsWith(WAITING), rows: rows("OR convo pdf") }).toEqual({ waiting: true, rows: [{ state: "prepared", why: "waiting_ask", receipt: null }] });
}, 60000);

// DESIGN 2.5 row "unattended (any other card continuation)" (builder records the mount answer). MOUNT RECORD, a guard and not a witness: the
// hand-off turn of (b), which has no automation ancestry, raises a credential card; the owner answers it with Don't provide, which starts the
// card's continuation on the email bot's thread (index.ts:33994-33997: cardContinuation with the card's id, no origin). Recorded answer, at
// No limits: the production mount does NOT admit it; the tool route answers 403 EMAIL_UNAVAILABLE for both files, nothing is stored or
// sent, so this row has no W3/W9 leg (its classification is K1 "another person" / unproven in attach-secret-classify-1026.test.ts).
const UNAVAILABLE = "Email is not available in this conversation.";
linux("2.5 MOUNT RECORD (d) the continuation of a card the hand-off turn raised, after the owner answers it, at No limits: not mounted; notes.txt and report.pdf answer unavailable; no row, 0 sends", async () => {
  const card = await call("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, handoff.auth);
  expect(card.status, `setup: the hand-off turn raises a credential card: ${JSON.stringify(card.body)}`).toBe(201);
  // setup: the bot's live turns end (the hand-off turn and the owner's turn of (c)), so the answer's continuation is not parked behind them
  writeFileSync(join(f.fixtureFinishGateDir, String(handoffPid)), "finish");
  writeFileSync(join(f.fixtureFinishGateDir, String(convoPid)), "finish");
  await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
  await api("POST", `/api/bots/${bot.id}/secret-cards/${card.body.messageId}/dismiss`, { threadId: bot.threadId });
  const next = await turnWith("Murage credential update:", 40000);
  expect(next.threadId, "setup: the continuation runs on the email bot's thread").toBe(bot.threadId);
  const secret = await mail(next.turn, "OR cont notes", { "notes.txt": NOTES });
  const pdf = await mail(next.turn, "OR cont pdf", { "report.pdf": PDF });
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect({ notes: [secret.status, secret.body?.error], pdf: [pdf.status, pdf.body?.error], sends: sends("OR cont"), rows: rows("OR cont").length }, "mount answer for the card continuation changed: if it is now admitted it needs W3/W9 rows")
    .toEqual({ notes: [403, UNAVAILABLE], pdf: [403, UNAVAILABLE], sends: 0, rows: 0 });
}, 180000);

// DESIGN 2.5 row "unattended (... queued drain without owner proof)" (builder records the mount answer). MOUNT RECORD, a guard and not a witness:
// a line posted to the bot's thread with no desktop or phone proof (POST /api/bots/:id/messages, requestOrigin -> unproven) while the owner's
// turn is live waits in the queue; when that turn ends the drain starts the line's own turn unattended (index.ts:18076-18088: unproven ->
// { unattended: true, origin: "unproven" }). Recorded answer, at No limits: the turn is not the owner's audience, so it gets no agents tool
// server at all (index.ts:21470 directOwnerAudience): no tool route credential, so email_send / email_reply cannot be reached, nothing is
// stored or sent, and this row has no W3/W9 leg (its classification is K1 "unproven" in attach-secret-classify-1026.test.ts).
linux("2.5 MOUNT RECORD (e) a queued line with no owner proof, drained after the owner's turn ends, at No limits: runs unattended; no agents tool server (no tool route credential); no row, 0 sends", async () => {
  // setup: the (d) continuation ends, so the bot's thread is free for the owner's turn the line waits behind
  writeFileSync(CONTINUATION_GATE, "go");
  await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "ATTACH_ORIGIN_BUSY\n__fixture_hold_authority__" });
  const busy = await turnWith("ATTACH_ORIGIN_BUSY", 40000);
  // control: the owner's own typed turn on the same thread has the agents tool server (so the absence below is the drained turn's answer)
  expect({ thread: busy.threadId, credential: Boolean(agentsEnv(dump()?.mcpConfig)?.MURAGE_COMMS_TOKEN) }, "setup: the owner's turn runs on the email bot's thread with the agents tool server").toEqual({ thread: bot.threadId, credential: true });
  // setup: no desktop or phone proof on the request (no surface headers), and the line waits in the queue behind the owner's live turn
  const queued = await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Email the known person the files. ATTACH_ORIGIN_QUEUED\n__fixture_permission_tool__", noSteer: true }, {});
  expect(queued.status, `setup: the line with no owner proof is taken: ${JSON.stringify(queued.body)}`).toBeLessThan(300);
  writeFileSync(join(f.fixtureFinishGateDir, String(busy.pid)), "finish");
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes("ATTACH_ORIGIN_QUEUED"), { timeout: 40000 }).toBe(true);
  const drained = dump();
  // setup: the line waited in the queue and drained as its own turn (its own engine process), it did not join the owner's live turn
  expect(Number(drained?.pid), "setup: the queued line ran inside the owner's live turn instead of draining as its own").not.toBe(busy.pid);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect({ credential: Boolean(agentsEnv(drained?.mcpConfig)?.MURAGE_COMMS_TOKEN), sends: sends("OR queued"), rows: rows("OR queued").length }, "mount answer for the queued line with no owner proof changed: if the drained turn now has the agents tool server it needs W3/W9 rows")
    .toEqual({ credential: false, sends: 0, rows: 0 });
  // r21 (Opus r18 NOTE): the drained turn itself runs unattended. Its one tool call (fixture: Bash ls through the permission prompt tool)
  // is carded, and the card the server writes into the chat carries the turn's unattended mark: cardClass.unattended and the unattended
  // why-line (index.ts:3410 isUnattended -> approval-card-grants.ts:80, approval-card-why.ts:84-87). The mark is set at the turn's start by
  // index.ts:19983 from the drain's unattended: true (:18088). The card half is the mark signal; the decision log row's unattended is the
  // request's unproven origin (decision/implementation.ts:548), not the mark, and only says the call was carded for an unattended asker
  const decided = () => { const log = join(f.info.dataDir, "decisions.ndjson"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === bot.threadId && row.tool === "Bash") : []; };
  // wait (not an assertion) up to 20 s for the drained turn's tool call to be decided; the outcome is asserted below
  for (const end = Date.now() + 20000; Date.now() < end && decided().length === 0;) await new Promise(resolve => setTimeout(resolve, 250));
  const cards = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).map(message => message.card).filter(card => card?.cardClass && card.tool === "Bash");
  expect({ decisions: decided().map(row => ({ decision: row.decision, unattended: row.unattended })), cards: cards.map(card => ({ unattended: card.cardClass.unattended, why: card.why?.key })) },
    "the queued line with no owner proof did not run as an unattended turn")
    .toEqual({ decisions: [{ decision: "card-shown", unattended: true }], cards: [{ unattended: true, why: "ux.l1.why.unattended" }] });
}, 180000);

// r19 (Opus r12 NOTE, Medium): W9 (a) and (b) to the card after the turn. The scheduled run ended in W3 (c) and the hand-off turn in (d); the
// cold tick (send-service.ts tick, H82 rule W) cards each held report.pdf for the owner (awaiting_owner, one card naming it), still 0 sends.
linux("W9 (a)(b) after their turns end: the scheduled run's and the hand-off turn's held report.pdf are each carded for the owner; 0 sends", async () => {
  const threadOf = (needle: string) => {
    const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
    try { return (db.prepare("SELECT thread_id AS threadId, json_extract(summary, '$.subject') AS subject FROM email_sends").all() as Array<{ threadId: string; subject: string }>).find(row => String(row.subject).includes(needle))!.threadId; }
    finally { db.close(); }
  };
  // both rows are waited for first and asserted together, so a RED run shows the outcome of each (the hand-off row is not hidden behind the scheduled one)
  const subjects = ["OR sched pdf", "OR handoff pdf"];
  // wait (not an assertion) up to 75 s, two 30 s ticks, for the rows to leave prepared; the outcome is asserted below
  for (const end = Date.now() + 75000; Date.now() < end && subjects.some(subject => rows(subject).every(row => row.state === "prepared"));) await new Promise(resolve => setTimeout(resolve, 500));
  const seen: Array<{ subject: string; states: string[]; cards: number; sends: number }> = [];
  for (const subject of subjects) {
    const cards = ((await api("GET", `/api/threads/${threadOf(subject)}/messages?limit=200`)).messages as any[]).filter(message => message.card?.emailSend && JSON.stringify(message.card).includes(subject));
    seen.push({ subject, states: rows(subject).map(row => row.state), cards: cards.length, sends: sends(subject) });
  }
  expect(seen, "a held file was not carded for the owner after its turn ended, or it left")
    .toEqual(subjects.map(subject => ({ subject, states: ["awaiting_owner"], cards: 1, sends: 0 })));
}, 180000);
