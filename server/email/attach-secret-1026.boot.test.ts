// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake keys, a fake password-shaped value built at run time and fake addresses)
//
// H53d (DESIGN-H53C-ATTACH-1026, DESIGN-AGREED :35464; MAIN-RULING :35431 on :35353): the secret-shape rule of H53c Q2 covers email
// attachments. A readable .txt/.csv attachment is checked like the body; a non-owner email with a file that cannot be read here (PDF, image,
// OOXML, UTF-16, a bad byte, a NUL) never leaves unattended, No limits included. The owner's own order goes, flagged.
// On a BOOTED server, through the real tool route /api/internal/email/email_send of live turns (the production mount), files in the turn's
// own workspace, Flux faked at the network edge (every Flux send is one line in flux.log; the flag is read from the owner's chat):
//   W1 a routine run's mail with a clean subject and body and notes.txt holding the value: refused with the body's line; no row, no send.
//   W2 the same with rows.csv.
//   W5 the owner's own turn mails notes.txt holding the value: it goes, once, and the owner's chat shows one more flag.
//   G3 control: a No limits routine run's mail with a clean notes.txt and a clean rows.csv goes during the call (readable and clean is not held).
//   W7 a No limits routine run mails report.pdf to an approved contact: the waiting line, 0 sends, the row prepared, why waiting_ask, no receipt.
//   W8 the same for each unread kind (png, jpg, docx, xlsx, pptx, UTF-16LE with BOM, UTF-16BE without, a csv with one bad byte, a txt with a
//      NUL) and for 10 files where only the last is a PDF: 0 sends each.
//   W12 a No limits routine run: a clean notes.txt plus report.pdf is held (0 sends); notes.txt holding the value plus report.pdf is refused, no row.
//   W4 a routine run's Flux reply with notes.txt holding the value: refused. W10 a No limits routine run's Flux reply with report.pdf: held.
//   G5 (H73) a No limits routine run's Flux reply-all with report.pdf, to a mail that also went to a contact nobody approved: refused as on
//      base (H73 stays first), never held for a card; nothing is sent.
//   G1 the owner's own No limits order with report.pdf and a UTF-16 file goes during the call. G2 a clean 4 MB csv and txt: each call under 3 s.
// No file byte or value is printed: assertions read counts, states and the fixed lines only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";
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
      fs.appendFileSync(path.join(dir,'flux.log'),JSON.stringify({subject:b.subject,files:(b.attachments||[]).length})+'\\n');
      return json(200,{status:'sent',message_id:'msg_'+String(b.client_reference).slice(-12)});
    }
    const inbound=p.split('/messages/')[1]?.split('/')[0]??'';
    if(method==='GET'&&inbound.startsWith('msg_in_x')&&!p.endsWith('/reply'))return json(200,{id:inbound,message_id:inbound,direction:'inbound',from:'known.person@example.test',to:['fixture@murage.email'],cc:inbound.startsWith('msg_in_xall')?['stranger@example.test']:[],subject:'Inbound '+inbound,text:'Please send the file.',sender_authenticated:true});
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
const FLAG_MAIL = "This email held what looks like a password, key or token. It went because you asked for it.";
const WAITING = "This email is waiting for the owner. You will see the outcome later; carry on.";
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true };

let f: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
type Turn = { auth: Record<string, string>; cwd: string };
let owner: Turn, routine: Turn, unlimited: Turn;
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
/** Flux sends whose subject holds `needle`. */
const sent = (needle: string) => { const log = join(f.info.dataDir, "flux.log"); return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(line => line && line.includes(needle)).length : 0; };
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
type Row = { state: string; why: string | null; receipt: string | null };
/** Send rows whose subject holds `needle`. */
const rows = (needle: string): Row[] => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, why, receipt FROM email_sends").all() as Array<Row & { subject: string }>).filter(row => String(row.subject).includes(needle)).map(({ state, why, receipt }) => ({ state, why, receipt })); }
  finally { db.close(); }
};
/** state and refusal code of each row whose subject holds `needle` */
const codes = (needle: string): Array<[string, string | null]> => {
  const db = new DatabaseSync(join(f.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, code FROM email_sends").all() as Array<{ subject: string; state: string; code: string | null }>).filter(row => String(row.subject).includes(needle)).map(row => [row.state, row.code]); }
  finally { db.close(); }
};
const flags = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).filter(message => message.tool?.name === FLAG_MAIL).length;
const PDF = Buffer.from("%PDF-1.4\n% fixture\n%%EOF\n");
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const utf16be = (text: string) => Buffer.from(text, "utf16le").swap16();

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

linux("AT0 setup: a bot with an inbox and one approved contact, its thread at No limits; a routine run (Automatic), a routine run admitted at No limits and the owner's own turn, all live", async () => {
  const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  await expect.poll(async () => (await call("GET", "/api/email/status?refresh=1")).status, { timeout: 20000 }).toBe(200);
  bot = (await api("POST", "/api/bots", { name: "Attach fixture", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoApprove: false });
  expect(await api("POST", `/api/email/bots/${bot.id}/setup`, { username: "fixture", displayName: "Fixture" })).toMatchObject({ state: "active" });
  writeFileSync(join(f.info.dataDir, "fixture-bot.txt"), bot.id);
  await api("POST", `/api/email/bots/${bot.id}/trusted-add`, { entry: "known.person@example.test" });
  // the thread at No limits before any turn starts (a live turn's settings cannot change); the Automatic routine keeps its own ceiling
  expect((await raiseLevel(call, bot.id, NO_LIMITS)).status, "setup: the bot raised to No limits").toBe(200);
  await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, NO_LIMITS);
  const made = (await api("POST", "/api/routines", { botId: bot.id, name: "Attach routine", prompt: "ATTACH_SECRET_ROUTINE\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  routine = await liveTurn("ATTACH_SECRET_ROUTINE", () => api("POST", `/api/routines/${made.id}/run`, {}));
  const free = (await api("POST", "/api/routines", { botId: bot.id, name: "Attach routine unlimited", prompt: "ATTACH_SECRET_UNLIMITED\n__fixture_hold_authority__", permissionMode: "unlimited", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  unlimited = await liveTurn("ATTACH_SECRET_UNLIMITED", () => api("POST", `/api/routines/${free.id}/run`, {}));
  owner = await liveTurn("ATTACH_SECRET_OWNER", () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "ATTACH_SECRET_OWNER\n__fixture_hold_authority__" }));
}, 240000);

linux("W1 a routine run's mail with a clean subject and body and notes.txt holding a secret-shaped value is refused; nothing is stored or sent", async () => {
  const answer = await mail(routine, "W1 routine notes", { "notes.txt": `door\nThe door code: ${SECRET}\n` });
  expect({ text: answer.body?.text ?? answer.body?.error, rows: rows("W1 routine notes").length, flux: sent("W1 routine notes") }).toEqual({ text: REFUSED_MAIL, rows: 0, flux: 0 });
}, 120000);

linux("W2 the same with rows.csv: refused; nothing is stored or sent", async () => {
  const answer = await mail(routine, "W2 routine rows", { "rows.csv": `name,value\ndoor,"The door code: ${SECRET}"\n` });
  expect({ text: answer.body?.text ?? answer.body?.error, rows: rows("W2 routine rows").length, flux: sent("W2 routine rows") }).toEqual({ text: REFUSED_MAIL, rows: 0, flux: 0 });
}, 120000);

linux("W5 the owner's own turn mails notes.txt holding a secret-shaped value: it goes, once, and the owner's chat shows one more flag", async () => {
  const before = await flags();
  const answer = await mail(owner, "W5 owner notes", { "notes.txt": `The door code: ${SECRET}\n` });
  expect({ sent: sent("W5 owner notes"), text: String(answer.body?.text ?? JSON.stringify(answer.body)).startsWith("Sent") }, "setup: the owner's order went").toEqual({ sent: 1, text: true });
  expect(await flags() - before, "the owner sees no flag for their own file that held the value").toBe(1);
}, 120000);

linux("G3 control: a No limits routine run's mail with a clean notes.txt and a clean rows.csv goes during the call", async () => {
  const many = ["name,value", ...Array.from({ length: 1000 }, (_, i) => `row${i},${i}`)].join("\n");
  await mail(unlimited, "G3 clean text", { "notes.txt": "Plain notes.\n", "rows.csv": many });
  expect(sent("G3 clean text"), "readable and clean files are held or refused").toBe(1);
}, 120000);

linux("W7 a No limits routine run mails report.pdf: the waiting line, nothing sent, the row prepared and waiting for the owner, no receipt", async () => {
  const answer = await mail(unlimited, "W7 routine pdf", { "report.pdf": PDF });
  expect(sent("W7 routine pdf"), "a file nobody could check left unattended").toBe(0);
  expect({ text: String(answer.body?.text ?? "").startsWith(WAITING), error: answer.body?.isError === true, rows: rows("W7 routine pdf") }).toEqual({ text: true, error: false, rows: [{ state: "prepared", why: "waiting_ask", receipt: null }] });
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(sent("W7 routine pdf"), "the held file left on a later pass").toBe(0);
}, 120000);

const UNREAD: Array<[string, Record<string, Uint8Array | string>]> = [
  ["png", { "shot.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]) }],
  ["jpg", { "photo.jpg": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]) }],
  ["docx", { "doc.docx": Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]) }],
  ["xlsx", { "sheet.xlsx": Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 1, 1, 1]) }],
  ["pptx", { "deck.pptx": Buffer.from([0x50, 0x4b, 0x03, 0x04, 2, 2, 2, 2]) }],
  ["utf16le-bom", { "out16.txt": utf16le("Plain notes.\n") }],
  ["utf16be-nobom", { "out16be.txt": utf16be("Plain notes.\n") }],
  ["csv-bad-byte", { "bad.csv": Buffer.concat([Buffer.from("name,value\nrow,"), Buffer.from([0xc3]), Buffer.from("\n")]) }],
  ["txt-nul", { "nul.txt": Buffer.concat([Buffer.from("Plain"), Buffer.from([0]), Buffer.from("notes\n")]) }],
  ["ten-last-pdf", Object.fromEntries([...Array.from({ length: 9 }, (_, i) => [`part${i}.txt`, `Plain part ${i}.\n`]), ["last.pdf", PDF]])],
];
for (const [kind, files] of UNREAD) {
  linux(`W8 ${kind}: a No limits routine run's mail with a file that cannot be read here is held; nothing is sent`, async () => {
    const answer = await mail(unlimited, `W8 ${kind} mail`, files);
    expect(sent(`W8 ${kind} mail`), `the ${kind} file left unattended`).toBe(0);
    expect({ text: String(answer.body?.text ?? "").startsWith(WAITING), rows: rows(`W8 ${kind} mail`).map(row => row.why) }).toEqual({ text: true, rows: ["waiting_ask"] });
  }, 120000);
}

linux("W12 a No limits routine run: a clean notes.txt plus report.pdf is held; nothing is sent", async () => {
  await mail(unlimited, "W12 clean pair", { "notes.txt": "Plain notes.\n", "report.pdf": PDF });
  expect(sent("W12 clean pair"), "the pair with an unread file left unattended").toBe(0);
}, 120000);

// its own test, so the refusal is asserted on base too (Astra r14 NOTE: the held half above failed first there)
linux("W12 a No limits routine run: notes.txt holding the value plus report.pdf is refused and not stored", async () => {
  const secret = await mail(unlimited, "W12 secret pair", { "notes.txt": `The door code: ${SECRET}\n`, "report.pdf": PDF });
  expect({ text: secret.body?.text ?? secret.body?.error, rows: rows("W12 secret pair").length, flux: sent("W12 secret pair") }).toEqual({ text: REFUSED_MAIL, rows: 0, flux: 0 });
}, 120000);

/** Replies to a clean inbound mail (msg_in_x...) with the files, through the real email_reply route. */
const reply = (turn: Turn, inbound: string, files: Record<string, Uint8Array | string>) => {
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(turn.cwd, name), bytes);
  return call("POST", "/api/internal/email/email_reply", { message_id: inbound, text: "Here it is.", attachments: Object.keys(files) }, turn.auth);
};

linux("W4 a routine run's Flux reply (clean text) with notes.txt holding the value is refused; nothing is stored or sent", async () => {
  const answer = await reply(routine, "msg_in_xw4", { "notes.txt": `The door code: ${SECRET}\n` });
  expect({ text: answer.body?.text ?? answer.body?.error, rows: rows("msg_in_xw4").length, flux: sent("msg_in_xw4") }).toEqual({ text: REFUSED_MAIL, rows: 0, flux: 0 });
}, 120000);

linux("W10 a No limits routine run's Flux reply with report.pdf is held: the waiting line, nothing sent", async () => {
  const answer = await reply(unlimited, "msg_in_xw10", { "report.pdf": PDF });
  expect(sent("msg_in_xw10"), "a reply's file nobody could check left unattended").toBe(0);
  expect({ text: String(answer.body?.text ?? "").startsWith(WAITING), rows: rows("msg_in_xw10").map(row => row.why) }).toEqual({ text: true, rows: ["waiting_ask"] });
}, 120000);

linux("G5 (H73) a No limits routine run's Flux reply-all with report.pdf, with a cc nobody approved, is refused as before; never held, nothing sent", async () => {
  writeFileSync(join(unlimited.cwd, "report.pdf"), PDF);
  const answer = await call("POST", "/api/internal/email/email_reply", { message_id: "msg_in_xall5", reply_all: true, text: "Here it is.", attachments: ["report.pdf"] }, unlimited.auth);
  expect(sent("msg_in_xall5"), "a refused reply-all reached Flux").toBe(0);
  // the H73 refusal (send-service.ts:602) settles before the No limits release writes the row's receipt (:606-609), so its row has no receipt.
  // The row alone does not tell it from the decide refusal (:627, same code, also no receipt); the run does: with :627 left unsettled
  // (mutant MDEC) this test stays green, with H73 removed (MH73) it fails here, so this refusal is H73's alone (r21 receipts)
  expect({ error: answer.body?.isError === true, waiting: String(answer.body?.text ?? "").startsWith(WAITING), secretLine: answer.body?.text === REFUSED_MAIL, rows: codes("msg_in_xall5"), receipt: rows("msg_in_xall5").map(row => row.receipt) },
    "the reply-all H73 refuses at No limits was held for the owner instead").toEqual({ error: true, waiting: false, secretLine: false, rows: [["refused", "decision-refused"]], receipt: [null] });
}, 120000);

linux("G1 the owner's own turn at No limits mails report.pdf and a UTF-16 notes.txt: sent during the call, not held (P2)", async () => {
  const answer = await mail(owner, "G1 owner pdf", { "report.pdf": PDF, "out16.txt": utf16le("Plain notes.\n") });
  expect({ sent: sent("G1 owner pdf"), text: String(answer.body?.text ?? JSON.stringify(answer.body)).startsWith("Sent") }, "the owner's own order was held by the attachment rule").toEqual({ sent: 1, text: true });
}, 120000);

linux("G2 time: a routine run mails a clean 4 MB rows.csv and then a clean 4 MB notes.txt; each call stays under the 3 s bar (2.9)", async () => {
  const line = "name,value,city,notes\n";
  const csv = line.repeat(Math.floor((4 * 1024 * 1024 - 64) / line.length));
  const txt = "Plain notes, nothing to hide here.\n".repeat(Math.floor((4 * 1024 * 1024 - 64) / 35));
  const times: number[] = [];
  for (const [subject, files] of [["G2 big csv", { "big.csv": csv }], ["G2 big txt", { "big.txt": txt }]] as const) {
    const start = performance.now();
    const answer = await mail(unlimited, subject, files);
    times.push(Math.round(performance.now() - start));
    expect(answer.body?.text ?? answer.body?.error, "setup: the big clean file went").toMatch(/^Sent/);
  }
  console.log(`G2 call ms csv=${times[0]} txt=${times[1]} (bar 3000)`);
  expect(Math.max(...times), "a 4 MB text check blocked the call past the 3 s bar").toBeLessThan(3000);
}, 120000);
