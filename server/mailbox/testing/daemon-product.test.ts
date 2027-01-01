// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The product against the real Dovecot + Postfix daemons of tools/mailtest (tools/it-mailtest.sh, --network none).
// Every leg enters through the owner routes or a held turn's email tools; only example.test addresses; no live mail.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, connect, type Socket } from "node:net";
import { chownSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { simpleParser } from "mailparser";
import { createTransport } from "nodemailer";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../../scripts/control-murage.ts";
import { turnSecret } from "../../turn-credential.ts";
import { withTurnSecrets } from "../../testing/fixture-dump.ts";
import { EMAIL_OFF, EMAIL_UNAVAILABLE } from "../../email/admission.ts";
import { EMAIL_LINES } from "../../email/tools.ts";
import { safeWipeSync } from "../../testing/safe-wipe.mjs";
import { shell } from "./account-fixture.ts";
import { startMailServer } from "./mail-server.ts";

type Mail = Awaited<ReturnType<typeof startMailServer>>;
let app: VerificationServer;
let desktop: Record<string, string>;
let model: string;
let main: Mail, backlog: Mail, expired: Mail;
const vendor = "shop@vendor.example.test";
const file = (name: string) => join(app.info.dataDir, name);

async function request(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", headers = desktop) {
  const res = await fetch(new URL(path, app.info.url), { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, ...await res.json() as any };
}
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
async function until(check: () => boolean | Promise<boolean>, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await check()) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !!await check();
}
const form = (mail: Mail, password = mail.password) => ({ address: mail.account, password, read: true, preset: "other",
  imap: { host: mail.name, port: mail.imaps, security: "tls" }, smtp: { host: mail.name, port: mail.smtp, security: "starttls" } });
const sink = (mail: Mail) => readdirSync(join(mail.directory, "mail", "sink", "new")).map(name => readFileSync(join(mail.directory, "mail", "sink", "new", name), "utf8"));
const postfix = (mail: Mail, verb: "stop" | "start") => execFileSync("postfix", ["-c", join(mail.directory, "postfix"), verb], { stdio: "pipe" });
async function deliver(mail: Mail, options: { subject: string; text: string; from?: string; attachments?: { filename: string; content: Buffer }[] }) {
  const transport = createTransport({ host: mail.name, port: mail.smtp, secure: false, requireTLS: true,
    auth: { user: mail.account, pass: mail.password }, tls: { ca: [mail.ca] } });
  try {
    const info = await transport.sendMail({ envelope: { from: mail.account, to: mail.account }, from: options.from ?? vendor, to: mail.account, ...options });
    return info.messageId as string;
  } finally { transport.close(); }
}

async function bot() {
  const { id, threadId } = (await request("/api/bots", { name: "Daemon", modelSelection: { instanceId: "verification", model } })).bot;
  return { id, threadId, account: "/api/email/bots/" + id, thread: "/api/threads/" + threadId };
}
async function heldTurn(id: string, threadId: string, behind?: { release(): void }) {
  const marker = randomUUID();
  // behind a running turn: the owner's line is sent as the next message (noSteer), so it waits in the queue and starts as its own turn
  // once that turn ends
  await request(`/api/bots/${id}/messages`, { threadId, text: marker + "\n__fixture_hold_authority__", ...(behind ? { noSteer: true } : {}) });
  behind?.release();
  const dump = () => {
    try { return withTurnSecrets(JSON.parse(readFileSync(app.fixtureDumpPath, "utf8"))); } catch { return null; }
  };
  if (!await until(() => JSON.stringify(dump()?.prompt ?? "").includes(marker))) {
    // say which turn holds the thread instead (its first prompt line) and whether the bot is busy
    const last = dump();
    const busy = (await request("/api/bots?messages=0")).bots.find((b: any) => b.id === id)?.busy ?? null;
    const log = readFileSync(app.info.logPath, "utf8").split("\n").filter(line => /turn|queue|resume|recover|interrupt/i.test(line)).slice(-10);
    throw new Error("held turn did not start " + JSON.stringify({ busy, pid: last?.pid ?? null, prompt: JSON.stringify(last?.prompt ?? "").slice(0, 160), log }));
  }
  const held = dump();
  const env = Object.values<any>(held.mcpConfig.mcpServers).find(s => s.env?.MURAGE_COMMS_TOKEN)?.env;
  const authorization = "Bearer " + turnSecret("MURAGE_COMMS_TOKEN", env);
  return {
    call: (tool: string, args: unknown) => request("/api/internal/email/email_" + tool, args, "POST", { authorization }),
    release: () => writeFileSync(join(app.fixtureFinishGateDir, String(held.pid)), ""),
    email: env?.MURAGE_EMAIL,
    // the turn's system prompt as the engine read it: the email primer line is there
    primer: String(held.systemPrompt ?? ""),
  };
}
// a mailbox email the bot just wrote: answered as waiting for the owner, never "Email is off" while email is on
const waiting = (answer: any) => [answer.status, answer.isError ?? false, String(answer.text ?? "").startsWith(EMAIL_LINES.waiting)];
const rows = (inboxId: string) => {
  using db = new DatabaseSync(file("messages.db"), { readOnly: true });
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='email_sends'").get()) return [] as any[];
  return db.prepare("SELECT send_id, state, code FROM email_sends WHERE inbox_id=? ORDER BY rowid").all(inboxId) as any[];
};
async function approveLast(thread: string) {
  let card: any;
  // the card of the email just written: the card appears just after the tool's answer (cards.ts sync -> syncApproval), so the newest card at
  // that moment can still be the previous test's, already answered, and answering that one is a 409
  await until(async () => !!(card = (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend && !m.card.answered && m.card.emailSend.state === "awaiting_owner").at(-1)?.card));
  if (!card) {
    // no open card: say what the rows and the thread's cards are, and what the server logged about email and approvals
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    const sends = db.prepare("SELECT state, code, why, generation FROM email_sends ORDER BY rowid DESC LIMIT 3").all();
    const cards = (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend).slice(-3).map((m: any) => [m.card.emailSend.state, m.card.answered ?? null]);
    const log = readFileSync(app.info.logPath, "utf8").split("\n").filter(line => /email|approval|decision|authority/i.test(line)).slice(-12);
    throw new Error("no open email card " + JSON.stringify({ sends, cards, log }));
  }
  return request(thread + "/respond", { requestHandle: card.requestHandle, action: "allow" });
}
const notices = async (thread: string) => (await request(thread + "/messages")).messages.filter((m: any) => m.murage?.status?.key === "email_arrived").length;
const idOf = (inboxId: string) => new RegExp(inboxId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.i\\.\\d+\\.\\d+", "g");


// What reached the mail servers: connection events in the daemons' own logs (Dovecot imap-login, Postfix smtpd "connect from") plus
// every established client socket to a fixture mail port in this offline container. The server process is not dumpable, so its fds are not read.
function mailContact(mails: Mail[]) {
  const ports = new Set(mails.flatMap(mail => [mail.imap, mail.imaps, mail.smtp, mail.smtps]));
  const lines = (path: string, pattern: RegExp) => { try { return readFileSync(path, "utf8").split("\n").filter(line => pattern.test(line)).length; } catch { return 0; } };
  const events = mails.reduce((n, mail) => n + lines(join(mail.directory, "dovecot.log"), /imap-login:/) + lines(join(mail.directory, "postfix.log"), /smtpd.* connect from /), 0);
  const established = ["tcp", "tcp6"].flatMap(table => readFileSync(`/proc/net/${table}`, "utf8").trim().split("\n").slice(1))
    .map(line => line.trim().split(/\s+/)).filter(cols => cols[3] === "01" && ports.has(parseInt(cols[2].split(":")[1], 16))).length;
  return { events, established };
}
let never: { events: number; established: number; tools: (number | string)[]; email: unknown };
let connectedContact = { events: 0, established: 0 };
let primary: Awaited<ReturnType<typeof bot>> & { inboxId: string };
beforeAll(async () => {
  [main, backlog, expired] = await Promise.all([startMailServer(), startMailServer(), startMailServer()]);
  app = await launchVerificationServer(process.env, undefined, { instrumentationSource:
    "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';delete process.env.MURAGE_MAILTEST_FIXTURE;" +
    shell([main.ca.toString(), backlog.ca.toString(), expired.ca.toString()]) +
    `process.on("message", message => {
      if (message === "mail-sleep") {
        const now = Date.now;
        Date.now = () => now() + 600_000;
      }
      if (message === "clock-31-days") {
        const now = Date.now;
        Date.now = () => now() + 31 * 86_400_000;
      }
    });
    if (existsSync(file("clock-shift"))) {
      const shift = Number(readFileSync(file("clock-shift"), "utf8"));
      const now = Date.now;
      Date.now = () => now() + shift;
    }
` });
  await auth();
  model = (await request("/api/instances")).instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
  // Never connected: a bot with no mailbox, a whole held turn and 5 s of idle, before any mailbox exists on this server.
  await new Promise(resolve => setTimeout(resolve, 1000));
  const baseline = mailContact([main, backlog, expired]);
  const quiet = await bot();
  const turn = await heldTurn(quiet.id, quiet.threadId);
  try {
    const answers = await Promise.all(["list", "send"].map(tool => turn.call(tool, tool === "list" ? { direction: "inbound", limit: 3 } : { subject: "x", to: [vendor], text: "x" })));
    await new Promise(resolve => setTimeout(resolve, 5000));
    const after = mailContact([main, backlog, expired]);
    never = { events: after.events - baseline.events, established: after.established, tools: answers.flatMap(answer => [answer.status, answer.error ?? answer.text ?? ""]), email: turn.email };
  } finally { turn.release(); }
  const made = await bot();
  const beforeConnect = mailContact([main]).events;
  const connected = await request(made.account + "/mailbox/connect", form(main));
  expect(connected.status).toBe(200);
  primary = { ...made, inboxId: connected.mailbox.inboxId };
  await until(() => mailContact([main]).established > 0);
  connectedContact = { events: mailContact([main]).events - beforeConnect, established: mailContact([main]).established };
}, 180000);
afterAll(async () => {
  await app?.close();
  for (const mail of [main, backlog, expired]) await mail?.close();
});

it("R1 wrong password: the real Dovecot refuses, nothing is stored", async () => {
  const other = await bot();
  const answer = await request(other.account + "/mailbox/connect", form(main, main.password + "x"));
  expect([answer.status, answer.code, (await request(other.account)).mailbox ?? null]).toEqual([422, "password_refused", null]);
}, 60000);

it("R2 expired certificate: refused as certificate, nothing is stored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "expired-ca-"));
  try {
    writeFileSync(join(dir, "index.txt"), "");
    writeFileSync(join(dir, "serial"), "1000\n");
    writeFileSync(join(dir, "ca.cnf"), `[ca]\ndefault_ca=d\n[d]\ndatabase=${dir}/index.txt\nnew_certs_dir=${dir}\nserial=${dir}/serial\n` +
      `certificate=${expired.directory}/ca.pem\nprivate_key=${expired.directory}/ca.key\ndefault_md=sha256\npolicy=p\nunique_subject=no\n[p]\ncommonName=supplied\n`);
    execFileSync("openssl", ["ca", "-batch", "-notext", "-config", join(dir, "ca.cnf"), "-in", join(expired.directory, "leaf.csr"),
      "-extfile", join(expired.directory, "extensions"), "-startdate", "20240101000000Z", "-enddate", "20240102000000Z",
      "-out", join(expired.directory, "leaf.pem")], { stdio: "pipe" });
  } finally { safeWipeSync(dir); }
  expired.doveadm("reload");
  execFileSync("postfix", ["-c", join(expired.directory, "postfix"), "reload"], { stdio: "pipe" });
  await new Promise(resolve => setTimeout(resolve, 1000));
  const other = await bot();
  const answer = await request(other.account + "/mailbox/connect", form(expired));
  expect([answer.status, answer.code, (await request(other.account)).mailbox ?? null]).toEqual([422, "certificate", null]);
}, 60000);

it("R3 send: one letter through Postfix after the owner's Send", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const before = sink(main).length;
  const turn = await heldTurn(id, threadId);
  try {
    const subject = "Daemon send " + randomUUID();
    const answer = await turn.call("send", { subject, to: [vendor], text: "Round trip\n.Line two" });
    expect(waiting(answer), JSON.stringify(answer)).toEqual([200, false, true]);
    expect(sink(main).length).toBe(before);
    expect((await approveLast(thread)).status).toBe(200);
    await until(() => rows(inboxId).at(-1)?.state === "sent");
    const letters = sink(main).slice(before);
    const parsed = letters.length === 1 ? await simpleParser(letters[0]) : undefined;
    expect([rows(inboxId).at(-1)?.state, letters.length, parsed?.subject, parsed?.text?.trim()]).toEqual(["sent", 1, subject, "Round trip\n.Line two"]);
  } finally { turn.release(); }
}, 90000);

it("R4 receive, then reply in the thread", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const prior = await notices(thread);
  const subject = "Daemon inbound " + randomUUID();
  const original = await deliver(main, { subject, text: "Please confirm the order." });
  expect(await until(async () => await notices(thread) > prior, 30000)).toBe(true);
  const turn = await heldTurn(id, threadId);
  try {
    const listed = (await turn.call("list", { direction: "inbound", limit: 3 })).text ?? "";
    const messageId = listed.match(idOf(inboxId))?.[0];
    expect([listed.includes(subject), !!messageId]).toEqual([true, true]);
    const read = (await turn.call("read", { message_id: messageId })).text ?? "";
    expect(read.includes("Please confirm the order.")).toBe(true);
    const before = sink(main).length;
    const cardCount = async () => (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend).length;
    const cardsBefore = await cardCount();
    const replied = await turn.call("reply", { message_id: messageId, text: "Confirmed." });
    expect([...waiting(replied), await until(async () => await cardCount() > cardsBefore)], JSON.stringify(replied)).toEqual([200, false, true, true]);
    expect((await approveLast(thread)).status).toBe(200);
    await until(() => sink(main).length > before);
    const letters = sink(main).slice(before);
    const reply = letters.length === 1 ? await simpleParser(letters[0]) : undefined;
    expect([letters.length, reply?.inReplyTo, String(reply?.references ?? "").includes(original), reply?.to && !Array.isArray(reply.to) ? reply.to.value[0]?.address : null])
      .toEqual([1, original, true, vendor]);
  } finally { turn.release(); }
}, 120000);

it("R5 large attachment: a 6 MB inbound file (under the fixture Postfix 10 MB limit once encoded) is listed with its size and the text still reads", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const prior = await notices(thread);
  const subject = "Daemon large " + randomUUID();
  await deliver(main, { subject, text: "The scan is attached.", attachments: [{ filename: "scan.pdf", content: Buffer.alloc(6 * 1024 * 1024, 7) }] });
  expect(await until(async () => await notices(thread) > prior, 30000)).toBe(true);
  const turn = await heldTurn(id, threadId);
  try {
    const listed = (await turn.call("list", { direction: "inbound", limit: 1 })).text ?? "";
    const messageId = listed.match(idOf(inboxId))?.[0];
    const started = Date.now();
    const read = await turn.call("read", { message_id: messageId });
    const text = read.text ?? "";
    expect([listed.includes(subject), read.status, text.includes("The scan is attached."), text.includes("scan.pdf"), /Attachment, \d{7,} bytes/.test(text), Date.now() - started < 20000])
      .toEqual([true, 200, true, true, true, true]);
  } finally { turn.release(); }
}, 120000);

it("R6 server gone halfway: the send waits, then goes exactly once when Postfix is back", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const before = sink(main).length;
  const turn = await heldTurn(id, threadId);
  let stopped = false;
  try {
    const subject = "Daemon outage " + randomUUID();
    const queued = await turn.call("send", { subject, to: [vendor], text: "While the server was away" });
    expect(waiting(queued), JSON.stringify(queued)).toEqual([200, false, true]);
    postfix(main, "stop");
    stopped = true;
    expect((await approveLast(thread)).status).toBe(200);
    await until(() => !["approved", "dispatching"].includes(rows(inboxId).at(-1)?.state), 15000);
    const away = rows(inboxId).at(-1)?.state;
    expect([away === "sent", ["withdrawn", "refused"].includes(away), sink(main).length - before]).toEqual([false, false, 0]);
    postfix(main, "start");
    stopped = false;
    app.child.send("mail-sleep");
    await until(() => rows(inboxId).at(-1)?.state === "sent", 60000);
    await new Promise(resolve => setTimeout(resolve, 3000));
    const letters = sink(main).slice(before);
    expect([rows(inboxId).at(-1)?.state, letters.length, letters.every(raw => raw.includes(subject))]).toEqual(["sent", 1, true]);
  } finally {
    if (stopped) postfix(main, "start");
    turn.release();
  }
}, 120000);

it("R7 restart during a send: never sent twice", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const before = sink(main).length;
  const turn = await heldTurn(id, threadId);
  const subject = "Daemon restart " + randomUUID();
  const sent = await turn.call("send", { subject, to: [vendor], text: "Crash in the middle" });
  expect(waiting(sent), JSON.stringify(sent)).toEqual([200, false, true]);
  const answered = approveLast(thread).catch(() => null);
  const seen = await until(() => ["dispatching", "sent"].includes(rows(inboxId).at(-1)?.state), 20000);
  const exit = once(app.child, "exit");
  app.child.kill("SIGKILL");
  await exit;
  await answered;
  await app.restart();
  await auth();
  await until(() => Number(readFileSync(file("email-boot"), "utf8")) === app.info.pid);
  await until(() => !["approved", "dispatching"].includes(rows(inboxId).at(-1)?.state), 30000);
  app.child.send("mail-sleep");
  await new Promise(resolve => setTimeout(resolve, 8000));
  // Postfix delivers asynchronously: a sent row's letter is waited for, then nothing more may arrive
  if (rows(inboxId).at(-1)?.state === "sent") await until(() => sink(main).slice(before).some(raw => raw.includes(subject)), 20000);
  await new Promise(resolve => setTimeout(resolve, 3000));
  const state = rows(inboxId).at(-1)?.state;
  const letters = sink(main).slice(before).filter(raw => raw.includes(subject)).length;
  expect([seen, letters <= 1, state === "sent" ? letters === 1 : ["unknown_expired", "unknown"].includes(state) || letters === 0], `${state} ${letters}`)
    .toEqual([true, true, true]);
}, 150000);

it("R8 500 old messages at the first connection: no notice, newest listed, a new letter still notifies", async () => {
  const inbox = join(backlog.directory, "mail", "inbox", "new");
  const uid = Number(execFileSync("id", ["-u", "mailfixture"], { encoding: "utf8" }));
  const gid = Number(execFileSync("id", ["-g", "mailfixture"], { encoding: "utf8" }));
  for (let i = 1; i <= 500; i++) {
    const path = join(inbox, `1700000000.M${i}P1.fixture`);
    writeFileSync(path, `From: ${vendor}\r\nTo: ${backlog.account}\r\nMessage-ID: <old-${i}@vendor.example.test>\r\nSubject: Old ${i}\r\nDate: Tue, 14 Nov 2023 22:13:20 +0000\r\n\r\nOld body ${i}\r\n`);
    chownSync(path, uid, gid);
  }
  const other = await bot();
  const started = Date.now();
  const connected = await request(other.account + "/mailbox/connect", form(backlog));
  expect([connected.status, Date.now() - started < 30000]).toEqual([200, true]);
  const inboxId = connected.mailbox.inboxId;
  await new Promise(resolve => setTimeout(resolve, 8000));
  const quiet = await notices(other.thread);
  const turn = await heldTurn(other.id, other.threadId);
  try {
    const listed = (await turn.call("list", { direction: "inbound", limit: 3 })).text ?? "";
    const ids = [...listed.matchAll(idOf(inboxId))].map(m => m[0]);
    expect([quiet, listed.includes("Old 500"), new Set(ids).size >= 1 && new Set(ids).size <= 3]).toEqual([0, true, true]);
  } finally { turn.release(); }
  await deliver(backlog, { subject: "Fresh one", text: "New after connect" });
  expect(await until(async () => await notices(other.thread) === 1, 30000)).toBe(true);
}, 150000);

it("R0 never connected: zero sockets to any mail server and no email tools; a connected mailbox does hold one", () => {
  const off = "Email is off. Turn it on in Settings > Connected apps > Bot email.";
  expect([never.events, never.established, never.email ?? null, never.tools, connectedContact.events > 0, connectedContact.established > 0])
    .toEqual([0, 0, null, [200, off, 200, off], true, true]);
});

it("R9 mailbox reply-all is refused before any Flux-only path: no card, no letter, no error page", async () => {
  const { id, threadId, thread, inboxId } = primary;
  await deliver(main, { subject: "Daemon reply-all " + randomUUID(), text: "To several people", from: vendor });
  const turn = await heldTurn(id, threadId);
  try {
    let messageId: string | undefined;
    await until(async () => !!(messageId = ((await turn.call("list", { direction: "inbound", limit: 1 })).text ?? "").match(idOf(inboxId))?.[0]));
    const cards = (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend).length;
    const before = sink(main).length;
    const answer = await turn.call("reply", { message_id: messageId, text: "To all", reply_all: true });
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect([answer.text, (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend).length - cards, sink(main).length - before])
      .toEqual(["Reply-all is not available yet; reply to the sender, and add others with cc so the owner can approve them.", 0, 0]);
  } finally { turn.release(); }
}, 90000);

it("R12 an owner line queued behind a running turn: the mailbox bot's send waits for the owner's Send and goes once, never 'Email is off'", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const before = sink(main).length;
  const running = await heldTurn(id, threadId);
  let turn: Awaited<ReturnType<typeof heldTurn>> | undefined;
  try {
    turn = await heldTurn(id, threadId, running);
    const subject = "Daemon queued " + randomUUID();
    const answer = await turn.call("send", { subject, to: [vendor], text: "Written while the bot was busy" });
    expect(waiting(answer), JSON.stringify(answer)).toEqual([200, false, true]);
    expect((await approveLast(thread)).status).toBe(200);
    await until(() => rows(inboxId).at(-1)?.state === "sent");
    await until(() => sink(main).slice(before).some(raw => raw.includes(subject)), 20000);
    expect([rows(inboxId).at(-1)?.state, sink(main).slice(before).filter(raw => raw.includes(subject)).length]).toEqual(["sent", 1]);
  } finally { running.release(); turn?.release(); }
}, 120000);

it("R13 a turn that began before the mailbox was connected: its send is an honest error, never 'Email is off' while email is on", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const mailboxRows = () => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='mail_accounts'").get() ? Number((db.prepare("SELECT count(*) AS n FROM mail_accounts WHERE bot_id=?").get(id) as any).n) : 0;
  };
  expect((await request("/api/email/bots/" + id + "/mailbox/disconnect", { inboxId })).status).toBe(200);
  expect(await until(() => mailboxRows() === 0)).toBe(true);
  // the turn mounts with no mailbox and Flux off: it holds no email record
  const turn = await heldTurn(id, threadId);
  try {
    const connected = await request("/api/email/bots/" + id + "/mailbox/connect", form(main));
    expect(connected.status).toBe(200);
    primary.inboxId = connected.mailbox.inboxId;
    const before = sink(main).length;
    const sendsBefore = rows(primary.inboxId).length;
    const cardCount = async () => (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend).length;
    const cardsBefore = await cardCount();
    const answer = await turn.call("send", { subject: "Daemon early turn " + randomUUID(), to: [vendor], text: "Not from this turn" });
    expect([answer.status, answer.isError ?? false, answer.text], JSON.stringify(answer)).toEqual([200, true, EMAIL_UNAVAILABLE]);
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect([rows(primary.inboxId).length - sendsBefore, await cardCount() - cardsBefore, sink(main).length - before]).toEqual([0, 0, 0]);
  } finally {
    turn.release();
    // this turn has no email by design: the next test's line must start a turn of its own, not join this one
    await until(async () => (await request("/api/bots?messages=0")).bots.find((b: any) => b.id === id)?.busy === false);
  }
}, 120000);

it("R14 a turn that starts while the owner's password change is still checking the mailbox: the primer says email is not available here, never 'Email is off'", async () => {
  // a relay in front of the real Dovecot: while it holds new connections, the password check waits on the mail server, so the change
  // (accounts.ts change, its busy guard) stays open while the next turn mounts
  let holding = false;
  const held: Socket[] = [];
  const relay = createServer(socket => {
    if (holding) { held.push(socket); return; }
    const upstream = connect(main.imaps, "127.0.0.1");
    socket.pipe(upstream).pipe(socket);
    for (const end of [socket, upstream]) end.on("error", () => { socket.destroy(); upstream.destroy(); });
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const port = (relay.address() as { port: number }).port;
  const other = await bot();
  let change: Promise<any> | undefined;
  let turn: Awaited<ReturnType<typeof heldTurn>> | undefined;
  try {
    const relayed = form(main);
    const connected = await request(other.account + "/mailbox/connect", { ...relayed, imap: { ...relayed.imap, port } });
    expect(connected.status).toBe(200);
    holding = true;
    const waits = held.length;
    change = request(other.account + "/mailbox/password", { inboxId: connected.mailbox.inboxId, password: main.password });
    expect(await until(() => held.length > waits, 10000)).toBe(true);
    turn = await heldTurn(other.id, other.threadId);
    const primer = turn.primer.split("\n").filter(line => line.includes("Email") || line.includes("email"));
    expect([turn.email ?? null, turn.primer.includes(EMAIL_UNAVAILABLE), turn.primer.includes(EMAIL_OFF)], JSON.stringify(primer)).toEqual([null, true, false]);
  } finally {
    holding = false;
    for (const socket of held) socket.destroy();
    await change?.catch(() => undefined);
    turn?.release();
    await until(async () => (await request("/api/bots?messages=0")).bots.find((b: any) => b.id === other.id)?.busy === false);
    relay.close();
  }
}, 120000);

it("R10 retention and expiry with Flux off: settled bytes go after 30 days, an unanswered email expires, at start", async () => {
  const { id, threadId, thread, inboxId } = primary;
  const payloads = (sendId: string) => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    return Number((db.prepare("SELECT count(*) AS n FROM email_payloads WHERE send_id=?").get(sendId) as any).n);
  };
  const sendOne = async () => {
    const turn = await heldTurn(id, threadId);
    try {
      const answer = await turn.call("send", { subject: "Daemon retention " + randomUUID(), to: [vendor], text: "Kept for 30 days" });
      expect(waiting(answer), JSON.stringify(answer)).toEqual([200, false, true]);
      expect((await approveLast(thread)).status).toBe(200);
      await until(() => rows(inboxId).at(-1)?.state === "sent");
      return rows(inboxId).at(-1)!.send_id as string;
    } finally { turn.release(); }
  };
  const restart = async () => {
    await app.restart();
    await auth();
    await until(() => Number(readFileSync(file("email-boot"), "utf8")) === app.info.pid);
  };
  const first = await sendOne();
  const kept = payloads(first);
  // an email the owner never answered: it ends expired after 72 h with Flux off, not waiting for ever
  const turn = await heldTurn(id, threadId);
  try { const sent = await turn.call("send", { subject: "Daemon unanswered " + randomUUID(), to: [vendor], text: "Never answered" }); expect(waiting(sent), JSON.stringify(sent)).toEqual([200, false, true]); }
  finally { turn.release(); }
  const unanswered = rows(inboxId).at(-1)!;
  // start: a restart 31 days later prunes it before any tick
  writeFileSync(file("clock-shift"), String(31 * 86_400_000));
  await restart();
  await until(() => payloads(first) === 0, 10000);
  const atStart = payloads(first);
  const ended = rows(inboxId).find(row => row.send_id === unanswered.send_id)?.state;
  expect([kept > 0, unanswered.state, atStart, ended]).toEqual([true, "awaiting_owner", 0, "expired"]);
}, 180000);

it("R11 retention with Flux off and no mailbox left: the server stays up, 31 days on, the settled bodies are gone", async () => {
  const { inboxId } = primary;
  const payloads = (sendId: string) => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    return Number((db.prepare("SELECT count(*) AS n FROM email_payloads WHERE send_id=?").get(sendId) as any).n);
  };
  // R10's unanswered email ended expired at its start 31 days on: its bytes are kept 30 days from then (a held turn does not start on this
  // shifted clock, so no new email is written here)
  const sent = rows(inboxId).filter(row => row.state === "expired").at(-1)!.send_id as string;
  // every mailbox on this server is disconnected: none is left, Flux is off, the server keeps running
  const boxes = (() => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    return db.prepare("SELECT bot_id, inbox_id FROM mail_accounts").all() as any[];
  })();
  const removed = await Promise.all(boxes.map(box => request("/api/email/bots/" + box.bot_id + "/mailbox/disconnect", { inboxId: box.inbox_id })));
  const left = () => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    // the last Disconnect drops the table with its last row
    return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='mail_accounts'").get() ? Number((db.prepare("SELECT count(*) AS n FROM mail_accounts").get() as any).n) : 0;
  };
  await until(() => left() === 0);
  // disconnecting deletes nothing by itself
  const kept = payloads(sent);
  const pid = app.info.pid;
  app.child.send("clock-31-days");
  // the next tick (30 s) prunes: the clock moved on by more than the prune interval
  await until(() => payloads(sent) === 0, 45000);
  expect([removed.every(answer => answer.status === 200), boxes.length > 0, left(), kept > 0, app.info.pid, payloads(sent)]).toEqual([true, true, 0, true, pid, 0]);
}, 120000);
