// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys, a fake password-shaped value built at run time and fake addresses)
//
// H53d after the turn (DESIGN-H53C-ATTACH-1026, DESIGN-AGREED :35464, rows W7 second half, W11, G5, G7): a No limits routine run's mail with a
// file that cannot be read here is held in the call (attach-secret-1026.boot.test.ts) and reaches the owner only as a card once no turn holds it.
// On a BOOTED server, through the real tool route of a live routine run, the run ended through the fixture finish gate, the 30 s email tick, the
// owner's card answered through /api/threads/:id/respond, and a real server restart on the same data folder; Flux faked at the network edge
// (every Flux send is one line in flux.log with the SHA-256 of each file it carried):
//   W7 after the turn: 0 sends while the run is live; the run ends; the tick turns the row awaiting_owner with one open card naming report.pdf;
//      the owner's Send sends it once with the same bytes; the row's why is owner_send.
//   G5 the same with Don't send: the row ends declined; 0 sends.
//   W11 restart: a held row (persisted why waiting_ask, no receipt), the server restarted with the bot still at No limits: recover() and the tick
//      card it; 0 sends over the whole scenario.
//   G7 privacy: after a refused notes.txt holding the value and the held files above, no server log line, data-folder file outside the runs'
//      own working folders, tool answer or card holds the value or any 12-character slice of that file.
// No file byte or value is printed: assertions read counts, states, hashes and the fixed lines only.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
let unlimited: Turn;
let unlimitedPid: number;
/** Every run's own working folder (the bot wrote its files there). */
const runFolders: string[] = [];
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
/** Starts a turn that stays live (the verification engine holds it): its tool route credential and its working folder. */
async function liveTurn(marker: string, start: () => Promise<unknown>): Promise<Turn> {
  await start();
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const seen = dump();
  return { auth: { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agentsEnv(seen.mcpConfig)!)}` }, cwd: String(seen.cwd) };
}
/** Writes the files into the turn's own workspace and mails them (paths inside the workspace). */
const mail = (turn: Turn, subject: string, files: Record<string, Uint8Array | string>) => {
  mkdirSync(turn.cwd, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(turn.cwd, name), bytes);
  return call("POST", "/api/internal/email/email_send", { to: ["known.person@example.test"], subject, text: "The file is attached.", attachments: Object.keys(files) }, turn.auth);
};
type Row = { state: string; why: string | null; receipt: string | null; threadId: string; code: string | null };
/** Send rows whose subject holds `needle`. */
const rows = (needle: string): Row[] => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, why, receipt, thread_id AS threadId, code FROM email_sends").all() as Array<Row & { subject: string }>).filter(row => String(row.subject).includes(needle)).map(({ subject: _subject, ...row }) => row); }
  finally { db.close(); }
};
const PDF = Buffer.from("%PDF-1.4\n% fixture\n%%EOF\n");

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

const linux = it.skipIf(process.platform !== "linux");
/** Flux sends whose subject holds `needle`, each with the SHA-256 of every file it carried. */
const sends = (needle: string): string[][] => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => line && line.includes(needle)).map(line => JSON.parse(line).files) : []; };
const cardsOn = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[]).filter(message => message.card?.emailSend);
const cardFor = async (threadId: string, subject: string) => (await cardsOn(threadId)).find(message => JSON.stringify(message.card).includes(subject));
/** Ends a held fixture turn the way the engine does (the fake CLI finishes); its tool route credential stops working. */
async function finishTurn(turn: Turn, pid: number) {
  writeFileSync(join(f.fixtureFinishGateDir, String(pid)), "finish");
  await expect.poll(async () => (await call("POST", "/api/internal/email/email_list", {}, turn.auth)).status, { timeout: 15000 }).toBe(401);
}
/** A routine admitted at No limits (its own prompt marker) and its run, live. */
const startRun = async (marker: string) => {
  const made = (await api("POST", "/api/routines", { botId: bot.id, name: `Attach after ${marker}`, prompt: `${marker}\n__fixture_hold_authority__`, permissionMode: "unlimited", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  unlimited = await liveTurn(marker, () => api("POST", `/api/routines/${made.id}/run`, {}));
  unlimitedPid = dump().pid;
  runFolders.push(unlimited.cwd);
};
const PDF_SHA = createHash("sha256").update(PDF).digest("hex");
const NOTES = `door\nThe door code: ${SECRET}\nThe gate opens at nine.\n`;
const answers: string[] = [];

linux("AF0 setup: a bot with an inbox and one approved contact at No limits, a routine admitted at No limits and its run live", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Attach after fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  expect((await raiseLevel(call, bot.id, NO_LIMITS)).status, "setup: the bot raised to No limits").toBe(200);
  await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, NO_LIMITS);
  await startRun("ATTACH_AFTER_RUN");
}, 240000);

linux("W7 after the turn: a No limits routine run's report.pdf waits in the call, is carded once the run ends, and the owner's Send sends it once, byte for byte; G5 Don't send ends declined", async () => {
  for (const subject of ["AF W7 pdf", "AF G5 pdf"]) {
    const answer = await mail(unlimited, subject, { "report.pdf": PDF });
    answers.push(JSON.stringify(answer.body));
    expect(sends(subject).length, "a file nobody could check left unattended during the call").toBe(0);
    expect(String(answer.body?.text ?? "").startsWith(WAITING), "the run was not told the email waits").toBe(true);
  }
  expect([...rows("AF W7 pdf"), ...rows("AF G5 pdf")].map(({ state, why, receipt }) => ({ state, why, receipt }))).toEqual([{ state: "prepared", why: "waiting_ask", receipt: null }, { state: "prepared", why: "waiting_ask", receipt: null }]);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(sends("AF W7 pdf").length, "the held file left while the run was live").toBe(0);
  await finishTurn(unlimited, unlimitedPid);
  await expect.poll(() => [...rows("AF W7 pdf"), ...rows("AF G5 pdf")].map(row => row.state), { timeout: 75000, interval: 500 }).toEqual(["awaiting_owner", "awaiting_owner"]);
  const threadId = rows("AF W7 pdf")[0]!.threadId;
  const card = await cardFor(threadId, "AF W7 pdf");
  const w7Cards = (await cardsOn(threadId)).filter(message => JSON.stringify(message.card).includes("AF W7 pdf")).length;
  expect({ cards: w7Cards, names: JSON.stringify(card?.card ?? null).includes("report.pdf"), sends: sends("AF W7 pdf").length }, "the owner sees one card naming the file, nothing sent").toEqual({ cards: 1, names: true, sends: 0 });
  answers.push(JSON.stringify(card.card));
  expect((await call("POST", `/api/threads/${threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBeLessThan(300);
  await expect.poll(() => sends("AF W7 pdf"), { timeout: 15000 }).toEqual([[PDF_SHA]]);
  expect(rows("AF W7 pdf").map(({ state, why }) => ({ state, why })), "the owner's Send was not recorded as the owner's").toEqual([{ state: "sent", why: "owner_send" }]);
  const other = await cardFor(threadId, "AF G5 pdf");
  expect((await call("POST", `/api/threads/${threadId}/respond`, { requestHandle: other.card.requestHandle, action: "deny" })).status).toBeLessThan(300);
  await expect.poll(() => rows("AF G5 pdf").map(row => row.state), { timeout: 15000 }).toEqual(["declined"]);
  expect(sends("AF G5 pdf").length, "Don't send sent the file").toBe(0);
}, 180000);

linux("W11 restart: a held report.pdf (persisted waiting_ask, no receipt) is carded after a restart with the bot still at No limits; nothing is sent", async () => {
  await startRun("ATTACH_AFTER_RESTART");
  answers.push(JSON.stringify((await mail(unlimited, "AF W11 pdf", { "report.pdf": PDF })).body));
  const persisted = rows("AF W11 pdf").map(({ state, why, receipt }) => ({ state, why, receipt }));
  expect(sends("AF W11 pdf").length, "the file left during the tool call").toBe(0);
  // r19 (Medium, W11 isolation): the boot recover() cards it, not the first 30 s interval tick (runtime.ts:35 TICK_MS, started at boot after
  // this instant), so the row must leave prepared within 30 s of the restart's start; a recover() that does nothing leaves it to that tick
  const restartAt = Date.now();
  await f.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", f.info.url))).json() as { secret: string }).secret };
  await expect.poll(() => rows("AF W11 pdf").map(row => row.state), { timeout: 75000, interval: 500 }).not.toEqual(["prepared"]);
  const cardedAfterMs = Date.now() - restartAt;
  expect(cardedAfterMs < 30_000, `the held row was decided ${cardedAfterMs} ms after the restart began, not by boot recovery`).toBe(true);
  expect(sends("AF W11 pdf").length, "the held file left at boot").toBe(0);
  expect(rows("AF W11 pdf").map(row => row.state)).toEqual(["awaiting_owner"]);
  const card = await cardFor(rows("AF W11 pdf")[0]!.threadId, "AF W11 pdf");
  expect(!!card, "no card after the restart").toBe(true);
  answers.push(JSON.stringify(card.card));
  expect(persisted, "the held row's persisted state before the restart").toEqual([{ state: "prepared", why: "waiting_ask", receipt: null }]);
}, 240000);

/** Every regular file under `dir`, skipping the runs' own working folders (they hold the files the bot wrote). */
const filesUnder = (dir: string, skip: string[]): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  if (skip.some(prefix => path === prefix || path.startsWith(prefix + "/"))) return [];
  const stat = statSync(path, { throwIfNoEntry: false });
  return !stat ? [] : stat.isDirectory() ? filesUnder(path, skip) : stat.isFile() ? [path] : [];
});

linux("G7 privacy: after a refused notes.txt holding the value and the held files, no log, data file, tool answer or card holds the value or a 12-character slice of it", async () => {
  await startRun("ATTACH_AFTER_PRIVACY");
  const refused = await mail(unlimited, "AF G7 notes", { "notes.txt": NOTES });
  expect(refused.body?.text ?? refused.body?.error, "setup: the file holding the value was refused").toBe(REFUSED_MAIL);
  answers.push(JSON.stringify(refused.body));
  await finishTurn(unlimited, unlimitedPid);
  const slices = new Set<string>();
  const sensitive = NOTES.slice(NOTES.indexOf("The door"), NOTES.indexOf("\nThe gate"));
  for (let i = 0; i + 12 <= sensitive.length; i++) slices.add(sensitive.slice(i, i + 12));
  const holds = (text: string) => [...slices].some(slice => text.includes(slice));
  // skipped: each run's own working folder (the bot wrote the file there) and this fixture's own instrumentation source (it builds the fake value)
  const skipped = [...runFolders, join(f.info.dataDir, ".verification-instrumentation.body.mjs")];
  expect(runFolders.every(folder => folder.startsWith(f.info.dataDir + "/") && folder !== f.info.dataDir), "setup: the skipped folders are the runs' own, inside the data folder").toBe(true);
  const leaks = filesUnder(f.info.dataDir, skipped).filter(path => { try { return holds(readFileSync(path, "latin1")); } catch { return false; } }); // a temp file gone between the walk and the read holds nothing
  const log = existsSync(f.info.logPath) ? readFileSync(f.info.logPath, "utf8") : "";
  expect({ files: leaks.map(path => path.slice(f.info.dataDir.length)), log: holds(log), answers: answers.filter(holds).length }, "the value or a slice of the file reached a sink").toEqual({ files: [], log: false, answers: 0 });
}, 120000);
