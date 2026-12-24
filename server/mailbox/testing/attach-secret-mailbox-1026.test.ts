// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (a fake password-shaped value built at run time and example.test addresses)
//
// H53d own-mailbox reply legs (DESIGN-H53C-ATTACH-1026, DESIGN-AGREED :35464, rows W4 and W10; the Flux legs are in
// server/email/attach-secret-1026.boot.test.ts). Against the real Dovecot + Postfix daemons of tools/mailtest (tools/it-mailtest.sh,
// --network none), on a BOOTED server, through the real tool route of a live routine run (/api/internal/email/email_reply ->
// tools.ts replyMailbox -> submit), with Flux off:
//   W4 a routine run's own-mailbox reply (clean text) with notes.txt holding a secret-shaped value is refused with the body's line as an
//      error; no row, 0 letters reach Postfix and none carries notes.txt. W4c (control): the same run's reply with a clean readme.txt is
//      delivered, one letter carrying the file.
//   W10 a No limits routine run's own-mailbox reply with report.pdf (a file that cannot be read here): the answer is the waiting line,
//      0 letters; after the run ends and a tick the row is still prepared, not sent and holds no receipt; 73 h later (the server's clock
//      moved, no restart) the tick ends it expired and 0 letters left.
// No file byte or value is printed: assertions read counts, states and the fixed lines only.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createTransport } from "nodemailer";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../../scripts/control-murage.ts";
import { turnSecret } from "../../turn-credential.ts";
import { withTurnSecrets } from "../../testing/fixture-dump.ts";
import { raiseLevel } from "../../testing/raise-level.ts";
import { EMAIL_LINES } from "../../email/tools.ts";
import { EMAIL_SECRET_REFUSED } from "../../outbound-secret.ts";
import { shell } from "./account-fixture.ts";
import { startMailServer } from "./mail-server.ts";

type Mail = Awaited<ReturnType<typeof startMailServer>>;
type Turn = { auth: Record<string, string>; cwd: string; pid: number };
let app: VerificationServer;
let desktop: Record<string, string>;
let main: Mail;
let bot: { id: string; threadId: string; inboxId: string };
let routine: Turn, unlimited: Turn;
const vendor = "shop@vendor.example.test";
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential, built at run time
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
const PDF = Buffer.from("%PDF-1.4\n% fixture\n%%EOF\n");
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true };
const file = (name: string) => join(app.info.dataDir, name);

const call = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const res = await fetch(new URL(path, app.info.url), { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
async function auth() {
  const secret = await new Promise<string>(resolve => {
    const receive = (msg: any) => {
      if (msg.type !== "murage:desktop-secret") return;
      app.child.off("message", receive);
      resolve(msg.secret);
    };
    app.child.on("message", receive);
    app.child.send("fixture-desktop");
  });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(app.fixtureDumpPath, "utf8"))); } catch { return null; } };
/** Starts a turn that stays live (the verification engine holds it): its tool route credential, its working folder and its pid. */
async function liveTurn(marker: string, start: () => Promise<unknown>): Promise<Turn> {
  await start();
  for (const end = Date.now() + 20000; Date.now() < end && !JSON.stringify(dump()?.prompt ?? "").includes(marker);) await new Promise(resolve => setTimeout(resolve, 100));
  const seen = dump();
  if (!JSON.stringify(seen?.prompt ?? "").includes(marker)) throw new Error("setup: the live turn did not start: " + marker);
  const env = Object.values<any>(seen.mcpConfig.mcpServers).find(s => s.env?.MURAGE_COMMS_TOKEN)?.env;
  return { auth: { authorization: "Bearer " + turnSecret("MURAGE_COMMS_TOKEN", env) }, cwd: String(seen.cwd), pid: Number(seen.pid) };
}
const release = (turn: Turn) => writeFileSync(join(app.fixtureFinishGateDir, String(turn.pid)), "");
const sink = () => readdirSync(join(main.directory, "mail", "sink", "new")).map(name => readFileSync(join(main.directory, "mail", "sink", "new", name), "utf8"));
/** letters Postfix delivered whose text holds `needle` */
const letters = (needle: string) => sink().filter(raw => raw.includes(needle)).length;
type Row = { state: string; why: string | null; receipt: string | null };
/** send rows of this mailbox whose subject holds `needle` */
const rows = (needle: string): Row[] => {
  using db = new DatabaseSync(file("messages.db"), { readOnly: true });
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='email_sends'").get()) return [];
  return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, why, receipt FROM email_sends WHERE inbox_id=?").all(bot.inboxId) as Array<Row & { subject: string }>)
    .filter(row => String(row.subject).includes(needle)).map(({ state, why, receipt }) => ({ state, why, receipt }));
};
/** state and code of each send row of this mailbox whose subject holds `needle` */
const codes = (needle: string): Array<[string, string | null]> => {
  using db = new DatabaseSync(file("messages.db"), { readOnly: true });
  return (db.prepare("SELECT json_extract(summary, '$.subject') AS subject, state, code FROM email_sends WHERE inbox_id=?").all(bot.inboxId) as Array<{ subject: string; state: string; code: string | null }>)
    .filter(row => String(row.subject).includes(needle)).map(row => [row.state, row.code]);
};
async function deliver(subject: string) {
  const transport = createTransport({ host: main.name, port: main.smtp, secure: false, requireTLS: true, auth: { user: main.account, pass: main.password }, tls: { ca: [main.ca] } });
  try { await transport.sendMail({ envelope: { from: main.account, to: main.account }, from: vendor, to: main.account, subject, text: "Please send the file." }); }
  finally { transport.close(); }
}
/** an inbound mail delivered to the real mailbox, listed by the turn's own email_list, and the turn's own-mailbox reply with `files` */
async function reply(turn: Turn, subject: string, files: Record<string, Uint8Array | string>) {
  await deliver(subject);
  let messageId: string | undefined;
  let seen: unknown;
  for (const end = Date.now() + 30000; Date.now() < end && !messageId; await new Promise(resolve => setTimeout(resolve, 500))) {
    // newest first, as daemon-product.test.ts R4: the one just delivered is the first listed
    const answer = await call("POST", "/api/internal/email/email_list", { direction: "inbound", limit: 1 }, turn.auth);
    seen = [answer.status, answer.body?.isError ?? null, String(answer.body?.text ?? answer.body?.error ?? "").includes(subject)];
    const listed = String(answer.body?.text ?? "");
    messageId = listed.includes(subject) ? listed.match(new RegExp(bot.inboxId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.i\\.\\d+\\.\\d+"))?.[0] : undefined;
  }
  expect(!!messageId, "setup: the inbound mail was not listed to the turn " + JSON.stringify(seen)).toBe(true);
  mkdirSync(turn.cwd, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(turn.cwd, name), bytes);
  return call("POST", "/api/internal/email/email_reply", { message_id: messageId, text: "Here it is.", attachments: Object.keys(files) }, turn.auth);
}

beforeAll(async () => {
  main = await startMailServer();
  app = await launchVerificationServer(process.env, undefined, { instrumentationSource:
    "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';delete process.env.MURAGE_MAILTEST_FIXTURE;" + shell([main.ca.toString()]) + `
    // the clock is wrapped at boot (the send service keeps the Date.now it was built with, send-service.ts this.now); a message moves it
    const now = Date.now;
    let shift = 0;
    Date.now = () => now() + shift;
    process.on("message", message => { if (message === "clock-73-hours") shift = 73 * 3_600_000; });
` });
  await auth();
  const model = (await api("GET", "/api/instances")).instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  const made = (await api("POST", "/api/bots", { name: "Mailbox attach", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, autoApprove: false });
  const connected = await call("POST", `/api/email/bots/${made.id}/mailbox/connect`, { address: main.account, password: main.password, read: true, preset: "other",
    imap: { host: main.name, port: main.imaps, security: "tls" }, smtp: { host: main.name, port: main.smtp, security: "starttls" } });
  expect(connected.status, JSON.stringify(connected.body)).toBe(200);
  bot = { id: made.id, threadId: made.threadId, inboxId: connected.body.mailbox.inboxId };
  // the thread at No limits before any turn starts (a live turn's settings cannot change); the Automatic routine keeps its own ceiling
  expect((await raiseLevel(call, bot.id, NO_LIMITS)).status, "setup: the bot raised to No limits").toBe(200);
  await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, NO_LIMITS);
  const auto = (await api("POST", "/api/routines", { botId: bot.id, name: "Mailbox routine", prompt: "MAILBOX_ATTACH_ROUTINE\n__fixture_hold_authority__", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  routine = await liveTurn("MAILBOX_ATTACH_ROUTINE", () => api("POST", `/api/routines/${auto.id}/run`, {}));
  const free = (await api("POST", "/api/routines", { botId: bot.id, name: "Mailbox routine unlimited", prompt: "MAILBOX_ATTACH_UNLIMITED\n__fixture_hold_authority__", permissionMode: "unlimited", schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
  unlimited = await liveTurn("MAILBOX_ATTACH_UNLIMITED", () => api("POST", `/api/routines/${free.id}/run`, {}));
}, 240000);
afterAll(async () => {
  await app?.close();
  await main?.close();
});

it("W4 a routine run's own-mailbox reply (clean text) with notes.txt holding the value is refused; nothing is stored, no letter", async () => {
  const subject = "MB W4 " + randomUUID();
  const answer = await reply(routine, subject, { "notes.txt": `The door code: ${SECRET}\n` });
  await new Promise(resolve => setTimeout(resolve, 3000));
  // refused as W1 (design 3 :127): the refusal line as an error, 0 send rows, 0 letters and 0 payload parts (no delivered letter carries notes.txt)
  expect({ text: answer.body?.text ?? answer.body?.error, error: answer.body?.isError === true, rows: rows(subject).length, letters: letters("Re: " + subject), parts: letters("notes.txt") })
    .toEqual({ text: EMAIL_SECRET_REFUSED, error: true, rows: 0, letters: 0, parts: 0 });
}, 120000);

it("W4c control: the same routine run's own-mailbox reply with a clean readme.txt is sent, one letter carrying the file", async () => {
  // shows the sink and the reply leg deliver a routine's reply with its file here, so the 0 letters and 0 parts of W4 are not an empty sink
  const subject = "MB W4c " + randomUUID();
  const answer = await reply(routine, subject, { "readme.txt": "Opening hours: nine to five.\n" });
  expect({ error: answer.body?.isError === true, held: rows(subject).map(row => row.state === "prepared") }, JSON.stringify(answer.body?.text ?? answer.body?.error ?? "")).toEqual({ error: false, held: [false] });
  await expect.poll(() => letters("Re: " + subject), { timeout: 30000, interval: 500 }).toBe(1);
  expect(sink().filter(raw => raw.includes("Re: " + subject) && raw.includes("readme.txt")).length, "the delivered letter carries readme.txt").toBe(1);
}, 120000);

it("W10 a No limits routine run's own-mailbox reply with report.pdf: the waiting line, no letter, still not sent after the run and a tick, expired at 72 h", async () => {
  const subject = "MB W10 " + randomUUID();
  const answer = await reply(unlimited, subject, { "report.pdf": PDF });
  await new Promise(resolve => setTimeout(resolve, 3000));
  expect(letters("Re: " + subject), "a reply's file nobody could check left unattended").toBe(0);
  expect({ text: String(answer.body?.text ?? "").startsWith(EMAIL_LINES.waiting), error: answer.body?.isError === true, rows: rows(subject) })
    .toEqual({ text: true, error: false, rows: [{ state: "prepared", why: "waiting_ask", receipt: null }] });
  // the run ends; a tick (30 s) passes: the row is never sent and gets no receipt
  release(unlimited);
  release(routine);
  await new Promise(resolve => setTimeout(resolve, 40000));
  const afterTick = rows(subject);
  expect({ letters: letters("Re: " + subject), sent: afterTick.some(row => row.state === "sent"), receipt: afterTick.map(row => row.receipt) }, "the held file left after the run ended")
    .toEqual({ letters: 0, sent: false, receipt: [null] });
  expect(afterTick.map(row => row.state), "still waiting for the owner after the run and a tick").toEqual(["prepared"]);
  // 73 h later on the same running server (no restart: a restart settles an uncarded mailbox row withdrawn mailbox_not_sent,
  // mailbox/accounts.ts settleMailboxRows), the tick's 72 h expiry ends it expired, never sent
  app.child.send("clock-73-hours");
  await expect.poll(() => codes(subject), { timeout: 75000, interval: 500 }).toEqual([["expired", "owner_unproven"]]);
  expect(letters("Re: " + subject), "the held file left at expiry").toBe(0);
}, 240000);
