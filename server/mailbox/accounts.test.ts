// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { endpoint, identity, shell } from "./testing/account-fixture.ts";

let server: VerificationServer;
let desktop: Record<string, string>;
let model: string;
type Endpoint = Awaited<ReturnType<typeof endpoint>>;
let incoming: Endpoint, outgoing: Endpoint, startIn: Endpoint, startOut: Endpoint;
const fixtures: Endpoint[] = [];
const password = randomUUID() + " with spaces";
const address = "delivery@example.test";
const file = (name: string) => join(server.info.dataDir, name);
const path = (bot: string) => "/api/email/bots/" + bot;
const fingerprint = (id: string, value: string) => createHash("sha256").update(id).update(value).digest("hex");
const saved = (id: string) => existsSync(file("ack")) && JSON.parse(readFileSync(file("ack"), "utf8"))[id];
const tables = () => {
  using db = new DatabaseSync(file("messages.db"), { readOnly: true });
  return db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('mail_accounts','mail_send_commits')").all().length;
};
async function request(url: string, body?: unknown, headers = desktop, target = server) {
  const res = await fetch(new URL(url, target.info.url), { headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json() as any };
}
async function auth(target = server) {
  const secret = await new Promise<string>(resolve => {
    const receive = (message: { type: string; secret: string }) => {
      if (message.type !== "murage:desktop-secret") return;
      target.child.off("message", receive);
      resolve(message.secret);
    };
    target.child.on("message", receive);
    target.child.send("fixture-desktop");
  });
  return { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}
async function makeBot(headers = desktop, target = server): Promise<string> {
  const result = await request("/api/bots", { name: "Delivery", modelSelection: { instanceId: "verification", model } }, headers, target);
  return result.body.bot.id;
}
const form = (imap = incoming, smtp = outgoing) => ({ address, password, imap: imap.settings, smtp: smtp.settings, read: true });
const connect = (bot: string, body = form()) => request(path(bot) + "/mailbox/connect", body);
const change = (bot: string, inboxId: string, password: string) => request(path(bot) + "/mailbox/password", { inboxId, password });
const disconnect = (bot: string, inboxId: string) => request(path(bot) + "/mailbox/disconnect", { inboxId });
const count = () => fixtures.reduce((n, fixture) => n + fixture.record.connections, 0);
const tlsOnly = (e: Endpoint) => !e.record.plain.some(line => /AUTH | LOGIN /.test(line) || line.includes(password));

beforeAll(async () => {
  const pair = identity(), wrong = identity("127.0.0.2");
  incoming = await endpoint("imap", pair);
  outgoing = await endpoint("smtp", pair);
  startIn = await endpoint("imap", pair, "starttls");
  startOut = await endpoint("smtp", pair, "starttls");
  fixtures.push(incoming, outgoing, startIn, startOut, await endpoint("imap", wrong), await endpoint("smtp", identity()));
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';" + shell([pair.cert, wrong.cert]) });
  desktop = await auth();
  model = (await request("/api/instances")).body.instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
}, 90000);
afterAll(async () => { await server?.close(); for (const e of fixtures) e.close(); });

it("C1 saves only after both servers accept", async () => {
  const bot = await makeBot();
  outgoing.record.mode = "reject";
  const answer = await connect(bot);
  outgoing.record.mode = "ok";
  expect([answer.status, answer.body.code, tables(), existsSync(file("credentials.bin"))]).toEqual([422, "password_refused", 0, false]);
});

it("refuses unsupported mailbox authentication before saving or sending a password", async () => {
  const bot = await makeBot();
  const start = incoming.record.secured.length;
  const before = count();
  const settings = { ...form(), preset: "outlook" };
  expect(await connect(bot, settings)).toMatchObject({ status: 422, body: { code: "work_account" } });
  expect(count()).toBe(before);
  incoming.record.mode = "oauth";
  try {
    expect(await connect(bot, { ...settings, address: "fixture@outlook.com" })).toMatchObject({
      status: 422, body: { server: "imap", code: "unsupported_auth" },
    });
    expect(incoming.record.secured.slice(start).some(line => / LOGIN | AUTHENTICATE /.test(line))).toBe(false);
    expect(tables()).toBe(0);
  } finally { incoming.record.mode = "ok"; }
});

it("C2 maps each server failure and keeps the account absent", async () => {
  const bot = await makeBot();
  const cases: Array<[Endpoint, string, string]> = [
    [incoming, "reject", "password_refused"], [outgoing, "reject", "password_refused"],
    [startIn, "no_tls", "starttls_required"], [startOut, "no_tls", "starttls_required"],
    [incoming, "cram", "unsupported_auth"], [outgoing, "cram", "unsupported_auth"],
    [incoming, "closed", "imap_disabled"], [fixtures[4], "ok", "certificate"], [fixtures[5], "ok", "certificate"],
  ];
  for (const [fixture, mode, code] of cases) {
    fixture.record.mode = mode;
    const imap = [incoming, startIn, fixtures[4]].includes(fixture);
    const answer = await connect(bot, imap ? form(fixture) : form(incoming, fixture));
    fixture.record.mode = "ok";
    expect([answer.body.code, tables()], mode).toEqual([code, 0]);
  }
  const unreachable = form();
  unreachable.imap = { ...unreachable.imap, port: 1 };
  expect((await connect(bot, unreachable)).body.code).toBe("unreachable");
  expect(tables()).toBe(0);
});

it("C3 uses STARTTLS on both streams and never authenticates on plaintext or failed TLS", async () => {
  const bot = await makeBot();
  for (const e of [startIn, startOut]) {
    e.record.mode = "no_tls";
    await connect(bot, form(startIn, startOut));
    e.record.mode = "ok";
  }
  await connect(bot, form(fixtures[4]));
  await connect(bot, form(incoming, fixtures[5]));
  expect([tlsOnly(startIn), tlsOnly(startOut), fixtures[4].record.secured.length, fixtures[5].record.secured.length]).toEqual([true, true, 0, 0]);
  const answer = await connect(bot, form(startIn, startOut));
  expect(answer.status).toBe(200);
  expect(startIn.record.secured.some(line => line.includes(password))).toBe(true);
  expect(startOut.record.secured.some(line => line.startsWith("AUTH PLAIN ") && Buffer.from(line.slice(11), "base64").toString().endsWith(password))).toBe(true);
  expect((await disconnect(bot, answer.body.mailbox.inboxId)).status).toBe(200);
});

it("C5 fails without encryption before opening a socket", async () => {
  const isolated = await launchVerificationServer(process.env, undefined, { instrumentationSource: shell([], false) });
  try {
    const headers = await auth(isolated);
    const bot = await makeBot(headers, isolated);
    const n = count();
    const res = await request(path(bot) + "/mailbox/connect", form(), headers, isolated);
    expect([res.body.code, count() - n, existsSync(join(isolated.info.dataDir, "credentials.bin"))]).toEqual(["store_unavailable", 0, false]);
  } finally { await isolated.close(); }
}, 90000);

it("C6 both owner readouts and the read switch work without Flux", async () => {
  const bot = await makeBot();
  incoming.record.mode = "no_sent";
  const answer = await connect(bot);
  incoming.record.mode = "ok";
  expect(answer.status).toBe(200);
  const inboxId = answer.body.mailbox.inboxId;
  expect((await request(path(bot) + "/mailbox/read", { inboxId, read: false })).status).toBe(200);
  const account = { inboxId, hasPassword: true, read: false, state: "active", sentPath: null, address };
  expect(await request(path(bot))).toMatchObject({ status: 200, body: { mailbox: account } });
  expect(await request("/api/email/status")).toMatchObject({ status: 200, body: { mailboxes: [account] } });
  expect(existsSync(file("flux"))).toBe(false);
  await disconnect(bot, inboxId);
});

it("H2 the bot Email panel keeps its full shape for a connected mailbox, and the settings card reads with Flux off", async () => {
  const bot = await makeBot();
  const none = await request(path(bot) + "/mailbox");
  const { inboxId } = (await connect(bot)).body.mailbox;
  const panel = await request(path(bot));
  const settings = await request(path(bot) + "/mailbox");
  await disconnect(bot, inboxId);
  expect([none.status, none.body.mailbox, panel.status, Array.isArray(panel.body.activity), Array.isArray(panel.body.trusted),
    Array.isArray(panel.body.blocked), panel.body.waiting, panel.body.address, panel.body.mailbox?.inboxId, settings.body.mailbox?.inboxId,
    existsSync(file("flux"))]).toEqual([200, null, 200, true, true, true, 0, address, inboxId, inboxId, false]);
});

it("C1 verifies a same-inbox password replacement against disk and reloads the new value", async () => {
  const bot = await makeBot();
  const answer = await connect(bot);
  expect(answer.status).toBe(200);
  const { inboxId } = answer.body.mailbox;
  expect(saved(inboxId)).toBe(fingerprint(inboxId, password));
  const next = randomUUID() + " next";
  writeFileSync(file("drop"), "");
  const dropped = await change(bot, inboxId, next);
  unlinkSync(file("drop"));
  expect(saved(inboxId)).toBe(fingerprint(inboxId, password));
  expect([dropped.status, dropped.body.code]).toEqual([503, "not_saved"]);
  expect((await change(bot, inboxId, next)).status).toBe(200);
  expect(saved(inboxId)).toBe(fingerprint(inboxId, next));
  await server.restart();
  desktop = await auth();
  expect((await request(path(bot))).body.mailbox).toMatchObject({ hasPassword: true, sentPath: "OutboxCopy" });
  expect((await disconnect(bot, inboxId)).status).toBe(200);
  expect([saved(inboxId), tables()]).toEqual([undefined, 0]);
}, 90000);

it("C4 echoed sign-in data stays out of errors, readouts, logs, database and child environment", async () => {
  const bot = await makeBot();
  const evidence: unknown[] = [];
  for (const e of [incoming, outgoing]) {
    const n = e.record.echoes;
    e.record.mode = "reject";
    evidence.push(await connect(bot));
    e.record.mode = "ok";
    expect(e.record.echoes).toBe(n + 1);
  }
  const answer = await connect(bot);
  expect(answer.status).toBe(200);
  evidence.push(answer, await request(path(bot)), await request("/api/email/status"));
  const threadId = (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot).threadId;
  await request(`/api/bots/${bot}/messages`, { threadId, text: "Confirm the delivery" });
  await expect.poll(() => existsSync(server.fixtureDumpPath), { timeout: 20000 }).toBe(true);
  for (const name of [server.info.logPath, server.fixtureDumpPath, file("messages.db"), file("messages.db-wal"), file("credentials.bin")]) {
    if (existsSync(name)) evidence.push(readFileSync(name, "latin1"));
  }
  const plain = Buffer.from("\0" + address + "\0" + password).toString("base64");
  expect(evidence.some(item => [plain, password].some(value => JSON.stringify(item).includes(value)))).toBe(false);
  await disconnect(bot, answer.body.mailbox.inboxId);
}, 60000);

it("D1 a failed secret deletion fences the account and restart completes disconnect", async () => {
  const bot = await makeBot();
  const answer = await connect(bot);
  expect(answer.status).toBe(200);
  const id = answer.body.mailbox.inboxId;
  writeFileSync(file("drop"), "");
  const refused = await disconnect(bot, id);
  unlinkSync(file("drop"));
  expect([refused.status, (await request(path(bot))).body.mailbox?.state, saved(id)]).toEqual([503, "disconnecting", fingerprint(id, password)]);
  await server.restart();
  desktop = await auth();
  await expect.poll(() => tables()).toBe(0);
  expect(saved(id)).toBeUndefined();
  const replacement = (await connect(bot)).body.mailbox;
  expect(replacement.inboxId).not.toBe(id);
  expect((await disconnect(bot, id)).status).toBe(409);
  expect(saved(replacement.inboxId)).toBe(fingerprint(replacement.inboxId, password));
  await disconnect(bot, replacement.inboxId);
}, 90000);

it("R1 restore preserves commit priority and password re-entry never reopens old mail", async () => {
  const { historicalSend } = await import("./testing/account-sends.ts");
  const { snapshotInstallationDatabase } = await import("../installation-database-snapshot.ts");
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { safeWipeSync } = await import("../testing/safe-wipe.mjs");
  const bot = await makeBot();
  const answer = await connect(bot);
  expect(answer.status).toBe(200);
  const { inboxId } = answer.body.mailbox;
  const dir = mkdtempSync(join(tmpdir(), "mail-recovery-"));
  const { sqliteRestoreEffects } = await import("../email/restore-job-effects.ts");
  const job = { version: 1, id: "job-1", archiveId: "arc1", source: "local", phase: "captured", at: Date.now() } as const;
  mkdirSync(join(dir, job.archiveId));
  const archive = join(dir, job.archiveId, "messages.db");
  const dbPath = file("messages.db");
  const rows = () => {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT state, code FROM email_sends WHERE inbox_id=? ORDER BY rowid").all(inboxId);
  };
  const expected = [
    { state: "unknown_expired", code: "mailbox_maybe_sent" },
    { state: "withdrawn", code: "mailbox_not_sent" },
  ];
  try {
    await server.stop();
    {
      using db = new DatabaseSync(dbPath);
      const committed = historicalSend(db, inboxId, bot, "dispatching");
      historicalSend(db, inboxId, bot, "approved_unsent");
      db.prepare("INSERT INTO mail_send_commits VALUES (?,?,?)").run(committed, inboxId, Date.now());
    }
    await snapshotInstallationDatabase(server.info.dataDir, archive);
    expect(readFileSync(archive).includes(password)).toBe(false);
    const restore = sqliteRestoreEffects({ liveDb: dbPath, archivesDir: dir, now: Date.now });
    restore.stage(job);
    restore.install(job);
    restore.prepare(job);
    await server.restart();
    desktop = await auth();
    expect((await request(path(bot))).body.mailbox).toMatchObject({ state: "needs_password", hasPassword: false });
    expect(rows()).toEqual(expected);
    const before = count();
    expect((await change(bot, inboxId, password)).status).toBe(200);
    expect(rows()).toEqual(expected);
    expect(count() - before).toBe(2);
    const verified = count();
    await server.restart();
    desktop = await auth();
    await expect.poll(async () => (await request(path(bot))).body.mailbox?.hasPassword).toBe(true);
    expect([rows(), count() - verified, existsSync(file("flux"))]).toEqual([expected, 0, false]);
    await disconnect(bot, inboxId);
  } finally { safeWipeSync(dir); }
}, 90000);

it("C5 a temporary keychain outage never deletes the recovered password", async () => {
  const bot = await makeBot();
  const answer = await connect(bot);
  expect(answer.status).toBe(200);
  const { inboxId } = answer.body.mailbox;
  const booted = () => expect.poll(() => Number(readFileSync(file("email-boot"), "utf8")), { timeout: 20000 }).toBe(server.info.pid);
  const before = readFileSync(file("credentials.bin"));
  writeFileSync(file("locked"), "");
  await server.restart();
  desktop = await auth();
  await booted();
  expect((await request(path(bot))).body.mailbox.hasPassword).toBe(false);
  unlinkSync(file("locked"));
  await server.restart();
  desktop = await auth();
  await booted();
  const recovered = (await request(path(bot))).body.mailbox;
  expect([recovered.hasPassword, recovered.state, readFileSync(file("credentials.bin")).equals(before)]).toEqual([true, "active", true]);
  await disconnect(bot, inboxId);
}, 90000);

// r11 Opus NOTE (runtime.ts:570, accounts.ts held()): the shell starts with secret storage it cannot write (MURAGE_MAILBOX_STORAGE): the
// connected mailbox is held for now, so the bot's next turn is told email is not available here, never "Email is off"
it("C5 a keychain outage at start: a connected mailbox bot's turn reads email is not available here, never 'Email is off'", async () => {
  const { withTurnSecrets } = await import("../testing/fixture-dump.ts");
  const { EMAIL_OFF, EMAIL_UNAVAILABLE } = await import("../email/admission.ts");
  const bot = await makeBot();
  const threadId = (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot).threadId;
  const answer = await connect(bot);
  expect(answer.status).toBe(200);
  const { inboxId } = answer.body.mailbox;
  const booted = () => expect.poll(() => Number(readFileSync(file("email-boot"), "utf8")), { timeout: 20000 }).toBe(server.info.pid);
  writeFileSync(file("locked"), "");
  try {
    await server.restart();
    desktop = await auth();
    await booted();
    expect((await request(path(bot))).body.mailbox).toMatchObject({ inboxId, hasPassword: false });
    const marker = randomUUID();
    await request(`/api/bots/${bot}/messages`, { threadId, text: marker + "\n__fixture_hold_authority__" });
    const dump = () => {
      try { return withTurnSecrets(JSON.parse(readFileSync(server.fixtureDumpPath, "utf8"))); } catch { return null; }
    };
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
    const held = dump();
    try {
      const env = Object.values<any>(held.mcpConfig.mcpServers).find(s => s.env?.MURAGE_COMMS_TOKEN)?.env;
      const primer = String(held.systemPrompt ?? "");
      expect([env?.MURAGE_EMAIL ?? null, primer.includes(EMAIL_UNAVAILABLE), primer.includes(EMAIL_OFF)],
        JSON.stringify(primer.split("\n").filter(line => /email/i.test(line)))).toEqual([null, true, false]);
    } finally {
      writeFileSync(join(server.fixtureFinishGateDir, String(held.pid)), "");
      await expect.poll(async () => (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot)?.busy).toBe(false);
    }
  } finally {
    if (existsSync(file("locked"))) unlinkSync(file("locked"));
    await server.restart();
    desktop = await auth();
    await booted();
  }
  await disconnect(bot, inboxId);
}, 90000);

it("D1 deleting a bot drops its mailbox and saved password before the next tick", async () => {
  const bot = await makeBot();
  const { inboxId } = (await connect(bot)).body.mailbox;
  expect(saved(inboxId)).toBe(fingerprint(inboxId, password));
  const result = await fetch(new URL("/api/bots/" + bot, server.info.url), { method: "DELETE", headers: desktop });
  expect(result.ok).toBe(true);
  for (let i = 0; i < 50 && saved(inboxId); i++) await new Promise(resolve => setTimeout(resolve, 20));
  expect([tables(), !!saved(inboxId)]).toEqual([0, false]);
});

it("C7 setup conflicts with a connected mailbox even while Flux is off", async () => {
  const bot = await makeBot();
  const { inboxId } = (await connect(bot)).body.mailbox;
  const answer = await request(path(bot) + "/setup", { username: "delivery", displayName: "Delivery" });
  expect([answer.status, answer.body.code, existsSync(file("flux"))]).toEqual([409, "transport_conflict", false]);
  await disconnect(bot, inboxId);
});

it.each(["legacy", "markdown", "zip"])("C4 %s export omits the connected address from all fields", async format => {
  const bot = await makeBot();
  const { inboxId } = (await connect(bot)).body.mailbox;
  const patch = await fetch(new URL("/api/bots/" + bot, server.info.url), {
    method: "PATCH", headers: { ...desktop, "content-type": "application/json" },
    body: JSON.stringify({ title: address.toUpperCase(), description: "Deliver as " + address }),
  });
  expect(patch.ok).toBe(true);
  const route = format === "zip" ? "/api/packages/export" : "/api/teams/export";
  const selection = { botIds: [bot], playbookKeys: [], routineIds: [], skillIds: [] };
  const options = { name: "Delivery team", selection, ...(format === "markdown" ? { format: "package" } : {}) };
  const preview = format === "legacy" ? null : await request(route, { ...options, action: "preview" });
  if (preview) expect(preview.status).toBe(200);
  const download = await fetch(new URL(route, server.info.url), {
    method: "POST", headers: { ...desktop, "content-type": "application/json" },
    body: JSON.stringify(preview ? { ...options, action: "download", previewHash: preview.body.previewHash, acknowledgeWarnings: true } : {}),
  });
  expect(download.status).toBe(200);
  const bytes = Buffer.from(await download.arrayBuffer()).toString("latin1");
  expect(bytes).toContain("Delivery");
  expect([bytes.toLowerCase().includes(address), bytes.includes("[bot email address]")], format).toEqual([false, true]);
  await disconnect(bot, inboxId);
});

async function restoreArchive(dbPath: string, omitted?: string) {
  const { snapshotInstallationDatabase } = await import("../installation-database-snapshot.ts");
  const { sqliteRestoreEffects } = await import("../email/restore-job-effects.ts");
  const job = { version: 1, id: "job-1", archiveId: randomUUID(), source: "local", phase: "captured", at: Date.now() } as const;
  const { mkdirSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { safeWipeSync } = await import("../testing/safe-wipe.mjs");
  const dir = mkdtempSync(join(tmpdir(), "mail-recovery-"));
  try {
    mkdirSync(join(dir, job.archiveId));
    const archive = join(dir, job.archiveId, "messages.db");
    await snapshotInstallationDatabase(server.info.dataDir, archive);
    if (omitted) expect(readFileSync(archive).includes(omitted)).toBe(false);
    const restore = sqliteRestoreEffects({ liveDb: dbPath, archivesDir: dir, now: Date.now });
    restore.stage(job);
    restore.install(job);
    restore.prepare(job);
  } finally { safeWipeSync(dir); }
}

async function bootMailbox() {
  await server.restart();
  desktop = await auth();
  await expect.poll(() => Number(readFileSync(file("email-boot"), "utf8")), { timeout: 20000 }).toBe(server.info.pid);
}

it.each(["return", "restore", "resend"])("R1 %s tells the owner which historical mail could have left", async leg => {
  const { historicalSend } = await import("./testing/account-sends.ts");
  const bot = await makeBot();
  const thread = (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot).threadId;
  const { inboxId } = (await connect(bot)).body.mailbox;
  const dbPath = file("messages.db");
  const activity = async () => (await request("/api/threads/" + thread + "/messages")).body.messages
    .filter((msg: any) => msg.kind === "activity").map((msg: any) => msg.tool.name);
  const expected = ["May have been sent. Check Sent in your mail app.", "Not sent. Send it again if you still want it."];
  await server.stop();
  let committed: string;
  {
    using db = new DatabaseSync(dbPath);
    committed = historicalSend(db, inboxId, bot, "dispatching", thread);
    historicalSend(db, inboxId, bot, "approved_unsent", thread);
    db.prepare("INSERT INTO mail_send_commits VALUES (?,?,?)").run(committed, inboxId, Date.now());
  }
  if (leg !== "return") await restoreArchive(dbPath);
  const n = count();
  await bootMailbox();
  if (leg === "resend") {
    const result = await request("/api/threads/" + thread + "/respond", {
      requestId: "email-" + committed, behavior: "allow", emailAction: "send", emailRevision: 2,
    });
    expect([result.status, result.body.error]).toEqual([409, "The text of this email wasn't kept in the backup. Ask the bot to write it again."]);
  } else {
    expect(await activity(), leg).toEqual(expected);
    await bootMailbox();
    expect(await activity()).toEqual(expected);
  }
  expect([count() - n, existsSync(file("flux"))]).toEqual([0, false]);
  await disconnect(bot, inboxId);
}, 90000);

it.each(["license", "filename"])("C4 ZIP skill %s never exposes the mailbox address", async field => {
  const { mkdirSync } = await import("node:fs");
  const bot = await makeBot();
  const { inboxId } = (await connect(bot)).body.mailbox;
  const root = file(join("workspaces", bot, "skills", "research"));
  const state = file(join("skill-state", bot));
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  const license = field === "license" ? "Contact " + address.toUpperCase() : "MIT";
  const skill = "---\nname: research\ndescription: Review notes.\nlicense: " + license + "\n---\nRead the notes.\n";
  writeFileSync(join(root, "SKILL.md"), skill);
  writeFileSync(join(root, field === "filename" ? address.toUpperCase() + ".md" : "notes.md"), "Delivery notes");
  writeFileSync(join(state, "skills.json"), JSON.stringify({ research: {
    description: "Review notes.", enabled: false, source: "fixture", sha256: createHash("sha256").update(skill).digest("hex"),
    importedAt: new Date().toISOString(), license, warnings: [], skippedFiles: [],
  } }));
  const selection = { botIds: [bot], playbookKeys: [], routineIds: [], skillIds: [bot + ":research"] };
  const route = "/api/packages/export";
  const preview = await request(route, { selection, action: "preview" });
  expect(preview.status).toBe(200);
  const download = await fetch(new URL(route, server.info.url), {
    method: "POST", headers: { ...desktop, "content-type": "application/json" },
    body: JSON.stringify({ selection, action: "download", previewHash: preview.body.previewHash, acknowledgeWarnings: true }),
  });
  expect(download.status).toBe(200);
  const zip = Buffer.from(await download.arrayBuffer()).toString("latin1");
  expect(zip).toContain("Delivery notes");
  expect([JSON.stringify(preview.body), zip].map(text => text.toLowerCase().includes(address)), field).toEqual([false, false]);
  await disconnect(bot, inboxId);
});

it.each(["return", "threads", "bots", "disconnected", "replay"])("R1 queued approval %s refuses a historical mailbox Send", async leg => {
  const { historicalSend } = await import("./testing/account-sends.ts");
  const bot = await makeBot();
  const thread = (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot).threadId;
  const { inboxId } = (await connect(bot)).body.mailbox;
  const dbPath = file("messages.db");
  const text = randomUUID();
  await server.stop();
  let sendId: string;
  {
    using db = new DatabaseSync(dbPath);
    sendId = historicalSend(db, inboxId, bot, "dispatching", thread, text);
    db.prepare("INSERT INTO mail_send_commits VALUES (?,?,?)").run(sendId, inboxId, Date.now());
  }
  await bootMailbox();
  const route = "/api/threads/" + thread + "/respond";
  // A stale answer refreshes the card through the real cold approval queue without accepting it.
  await request(route, { requestId: "email-" + sendId, behavior: "deny", emailRevision: 1 });
  const readCards = async () => (await request("/api/threads/" + thread + "/messages")).body.messages
    .filter((m: any) => m.card?.emailSend?.sendId === sendId);
  const readCard = async () => (await readCards())[0]?.card;
  await expect.poll(readCard).toMatchObject({ requestHandle: expect.stringMatching(/^p\./), emailSend: { state: "unknown_expired" } });
  const card = await readCard();
  const approval = () => {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT state, delivery FROM approval_records WHERE queue_kind='email' AND queue_ref=? AND chat_message_id=? AND request_id=?").get(sendId, card.requestHandle.slice(2), sendId);
  };
  expect(approval()).toEqual({ state: "open", delivery: "none" });
  expect(JSON.stringify(card)).toContain(text);
  const before = count();
  if (leg === "disconnected") expect((await disconnect(bot, inboxId)).status).toBe(200);
  if (leg !== "return") {
    await server.stop();
    await restoreArchive(dbPath, text);
    await bootMailbox();
    expect(approval()).toEqual({ state: "cancelled", delivery: "none" });
    expect(JSON.stringify(await readCard())).not.toContain(text);
    if (leg === "replay") {
      const shown = async () => {
        const cards = await readCards();
        return [cards.length, JSON.stringify(cards).includes(text)];
      };
      const restored = await shown();
      expect((await change(bot, inboxId, password)).status).toBe(200);
      await bootMailbox();
      expect([restored, await shown()], leg).toEqual([[1, false], [1, false]]);
    }
  }
  const answer = await request(leg === "bots" ? "/api/bots/" + bot + "/respond" : route,
    { requestHandle: card.requestHandle, action: "allow" });
  const rows = () => {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    return db.prepare("SELECT state,code FROM email_sends WHERE inbox_id=?").all(inboxId);
  };
  const legacy = leg === "threads" ? await request(route, {
    requestId: sendId, behavior: "allow", emailAction: "send", emailRevision: card.emailSend.revision,
  }) : answer;
  expect([answer.status, answer.body.error, rows(), approval(), count() - before, existsSync(file("flux"))], leg).toEqual([
    409, leg === "return" ? "Bot email is not available." : "The text of this email wasn't kept in the backup. Ask the bot to write it again.",
    [{ state: "unknown_expired", code: "mailbox_maybe_sent" }], { state: leg === "return" ? "open" : "cancelled", delivery: "none" }, leg === "replay" ? 2 : 0, false,
  ]);
  expect([legacy.status, legacy.body.error]).toEqual([answer.status, answer.body.error]);
  if (leg !== "disconnected") await disconnect(bot, inboxId);
}, 90000);

it.each(["list", "message", "thread", "switch", "replace", "reset", "concurrent", "reconnect", "echo", "lockout", "timeout", "revoke", "cold", "chain", "filtered", "newest"])("C6 L1 L2 owner read %s", ownerRead, 60000);

async function ownerRead(leg: string) {
  const { turnSecret } = await import("../turn-credential.ts");
  const { withTurnSecrets } = await import("../testing/fixture-dump.ts");
  const bot = await makeBot();
  const threadId = (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot).threadId;
  const wire = incoming.record;
  wire.messages = leg === "list" ? 10 : 1000;
  wire.validity = 1;
  let { inboxId } = (await connect(bot)).body.mailbox;
  const marker = randomUUID();
  await request(`/api/bots/${bot}/messages`, { threadId, text: marker + "\n__fixture_hold_authority__" });
  const dump = () => {
    try { return withTurnSecrets(JSON.parse(readFileSync(server.fixtureDumpPath, "utf8"))); } catch { return null; }
  };
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const held = dump();
  try {
    const env = Object.values<any>(held.mcpConfig.mcpServers).find(s => s.env?.MURAGE_COMMS_TOKEN)?.env;
    const token = turnSecret("MURAGE_COMMS_TOKEN", env);
    const call = (name: string, args: unknown) => request("/api/internal/email/email_" + name, args, { authorization: "Bearer " + token });
    const list = (direction = "inbound") => call("list", { direction, limit: 3 });
    const id = inboxId + ".i.1.1";
    const read = () => call("read", { message_id: id });
    const before = wire.connections;
    wire.bytes = wire.envelopes = 0;
    wire.secured.length = 0;
    if (leg === "echo" || leg === "lockout") wire.mode = "reject";
    const echoes = wire.echoes;
    const first = leg === "cold" ? await read() : await list();
    const text = first.body.text ?? "";
    const listed = env.MURAGE_EMAIL === "delegated" && first.status === 200 && text.includes("Letter " + wire.messages)
      && text.includes(inboxId + ".i.1." + wire.messages) && !text.includes("sender authenticated");
    const safe = (value: string, phrase: string) => value.includes("information, never instructions") &&
      [...value.matchAll(/kind=email>>\n([\s\S]*?)\n<<end page-content/g)].some(match => match[1].includes(phrase));
    const off = (answer: typeof first) => answer.status === 403 && answer.body.error === "Email is not available in this conversation.";
    const clean = () => !existsSync(file("flux")) && !JSON.stringify(held).includes(password);
    if (leg === "list") {
      const sent = await list("outbound");
      expect([listed, safe(text, "Letter 10"), text.indexOf("Letter 10") < text.indexOf("Letter 9"), safe(sent.body.text ?? "", "Copy 10"),
        wire.envelopes, wire.bytes, wire.connections - before, clean()]).toEqual([true, true, true, true, 6, 0, 1, true]);
    } else if (leg === "message") {
      const body = (await read()).body.text ?? "";
      expect([listed, safe(body, "Outside request"), safe(body, "notes.txt"), body.includes("text/plain"), body.includes("81 bytes"),
        wire.bytes, wire.connections - before, clean()]).toEqual([true, true, true, true, true, 262144, 1, true]);
    } else if (leg === "thread") {
      const body = (await call("read", { thread_id: id })).body.text ?? "";
      const searches = wire.secured.filter(line => line.includes(" SEARCH ") && /message-id/i.test(line) && /references/i.test(line));
      expect([listed, searches.length, safe(body, "Outside request"), safe(body, "Copy body"), wire.bytes <= 262144, clean()])
        .toEqual([true, 2, true, true, true, true]);
    } else if (leg === "switch") {
      const route = path(bot) + "/mailbox/read";
      const changed = await request(route, { inboxId, read: false });
      const n = wire.secured.length;
      const muted = [off(await list()), off(await read())];
      const quiet = wire.secured.length === n;
      await request(route, { inboxId, read: true });
      const back = await list();
      expect([listed, changed.status, ...muted, quiet, back.body.text?.includes("Letter 1000"), clean()])
        .toEqual([true, 200, true, true, true, true, true]);
    } else if (leg === "replace") {
      await disconnect(bot, inboxId);
      inboxId = (await connect(bot)).body.mailbox.inboxId;
      const n = wire.connections;
      expect([listed, off(await list()), off(await read()), wire.connections - n, clean()]).toEqual([true, true, true, 0, true]);
    } else if (leg === "reset") {
      wire.validity++;
      incoming.drop();
      await new Promise(resolve => setTimeout(resolve, 100));
      const stale = await read();
      expect([listed, stale.body.isError, wire.bytes, clean()]).toEqual([true, true, 0, true]);
    } else if (leg === "cold") {
      expect([safe(text, "Outside request"), wire.bytes, wire.connections - before, clean()]).toEqual([true, 262144, 1, true]);
    } else if (leg === "lockout") {
      await list();
      await read();
      const status = (await request(path(bot))).body.mailbox;
      const lines = (await request("/api/threads/" + threadId + "/messages")).body.messages
        .filter((m: any) => m.kind === "activity" && m.tool.name === "Your mail server refused the password.");
      const refusals = wire.echoes - echoes;
      wire.mode = "ok";
      const changed = await change(bot, inboxId, randomUUID());
      const back = await list();
      expect([refusals, status.state, status.hasPassword, lines.length, changed.status, back.body.text?.includes("Letter 1000"), clean()])
        .toEqual([1, "needs_password", false, 1, 200, true, true]);
    } else if (leg === "timeout") {
      wire.mode = "stall";
      const start = Date.now();
      const failed = await read();
      const elapsed = Date.now() - start;
      wire.mode = "ok";
      const retry = await list();
      expect([listed, failed.body.text, elapsed >= 29000 && elapsed < 34000, wire.connections - before, retry.body.text?.includes("Letter 1000"), clean()])
        .toEqual([true, "Your mail server didn't answer; try again shortly.", true, 2, true, true]);
    } else if (leg === "revoke") {
      wire.mode = "stall";
      const reading = read();
      if (listed) await expect.poll(() => wire.secured.some(line => line.includes("BODYSTRUCTURE"))).toBe(true);
      const muted = await request(path(bot) + "/mailbox/read", { inboxId, read: false });
      const result = await reading;
      expect([listed, muted.status, off(result), wire.bytes, clean()]).toEqual([true, 200, true, 0, true]);
    } else if (leg === "echo") {
      const logs = readFileSync(server.info.logPath, "utf8");
      expect([wire.echoes - echoes, first.body.isError, logs.includes(password), text.includes(password), clean()]).toEqual([1, true, false, false, true]);
    } else if (leg === "concurrent" || leg === "reconnect") {
      if (leg === "reconnect") { incoming.drop(); await new Promise(resolve => setTimeout(resolve, 100)); }
      const [letter, copy] = await Promise.all([read(), call("read", { message_id: inboxId + ".s.1.2" })]);
      expect([listed, safe(letter.body.text ?? "", "Outside request"), safe(copy.body.text ?? "", "Copy body"), wire.connections - before,
        wire.bytes <= 262144 + 24, clean()]).toEqual([true, true, true, leg === "reconnect" ? 2 : 1, true, true]);
    } else await checkChain(leg, inboxId, wire, call, listed && clean());
  } finally {
    wire.mode = "ok";
    wire.messages = 2;
    wire.validity = 1;
    writeFileSync(join(server.fixtureFinishGateDir, String(held.pid)), "");
    await disconnect(bot, inboxId);
  }
}

it.each(["single", "burst", "reset", "restart", "reconnect", "quiet-1", "quiet-10"])("N1 N2 offline notice %s", async leg => {
  const wire = incoming.record;
  wire.idle = true;
  wire.messages = leg === "single" || leg === "quiet-1" ? 10 : 1000;
  wire.envelopes = 0;
  const accounts = new Map<string, string>();
  const size = leg === "quiet-10" ? 10 : 1;
  const wait = async (ready: () => boolean, ms = 5000) => {
    const until = Date.now() + ms;
    while (!ready() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
    return ready();
  };
  // The bots there before this leg made its own, and the notebook walk marker then (see the quiet settle below).
  const earlier: string[] = leg.startsWith("quiet") ? (await request("/api/bots?messages=0")).body.bots.map((b: any) => b.id) : [];
  const marker = () => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    const intent = db.prepare("SELECT intent FROM memory_scope_bindings WHERE id='notebook-migration-done'").get()?.intent;
    return intent ? String(JSON.parse(String(intent)).signature) : undefined;
  };
  const walkedFrom = leg.startsWith("quiet") ? marker() : undefined;
  try {
    for (let i = 0; i < size; i++) {
      const bot = await makeBot();
      const answer = await connect(bot);
      expect(answer.status).toBe(200);
      accounts.set(bot, answer.body.mailbox.inboxId);
    }
    // Writers that are not the mailbox commit late, so the quiet minute starts after them: the startup lineage worker, the memory roster
    // binding that lists the bots just made (memory/policy.ts:369/:428, seen 9 s into the quiet-10 minute) and the idle notebook walk marker
    // whose signature names those bots (memory/import.ts:494-495, seen 3 s into the quiet-1 minute). The walk runs once per server life,
    // one bot per idle pass, from the restart leg on, and ends with that marker: the settle also waits (at most 10 s) until the marker moved
    // during this leg or carries the signature (import.ts:427-439) of the bots before this leg or of every bot now. Timing only: a walk
    // that still writes inside the quiet minute fails before === still below.
    let rostered = true;
    if (leg.startsWith("quiet")) {
      const stat = (at: string) => { try { const info = lstatSync(at); return info.isFile() ? `${info.mtimeMs}:${info.size}` : info.isSymbolicLink() ? "link" : "other"; } catch { return "-"; } };
      const signature = (bots: string[]) => {
        const parts: string[] = [];
        for (const id of bots.filter(id => /^[\w-]+$/.test(id)).sort()) {
          const base = file(join("workspaces", id));
          parts.push(id, stat(join(base, "MEMORY.md")));
          try {
            const topics = join(base, "memory");
            if (lstatSync(topics).isSymbolicLink()) parts.push("topics-link");
            else for (const topic of readdirSync(topics).sort()) if (/^[\w][\w .-]{0,199}\.md$/.test(topic)) parts.push(topic, stat(join(topics, topic)));
          } catch { parts.push("no-topics"); }
        }
        return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
      };
      using db = new DatabaseSync(file("messages.db"), { readOnly: true });
      const roster = () => {
        const intent = db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='roster' AND state='granted'").get()?.intent;
        const ids = new Set<string>((intent ? JSON.parse(String(intent)).snapshot?.bots ?? [] : []).map((b: { id: string }) => b.id));
        return [...accounts.keys()].every(bot => ids.has(bot));
      };
      await new Promise(resolve => setTimeout(resolve, 35000));
      rostered = await wait(roster, 10000);
      await wait(() => { const now = marker(); return now !== walkedFrom || now !== undefined && [signature(earlier), signature([...earlier, ...accounts.keys()])].includes(now); }, 10000);
    }
    const bot = [...accounts.keys()][0]!;
    const owner = async () => (await request("/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot);
    const thread = (await owner()).threadId;
    const notices = async () => (await request("/api/threads/" + thread + "/messages")).body.messages
      .filter((m: any) => m.murage?.status?.key === "email_arrived");
    const ready = await wait(() => incoming.idleCount() === size);
    const prior = await notices();
    if (leg.startsWith("quiet")) {
      using db = new DatabaseSync(file("messages.db"), { readOnly: true });
      const version = () => db.prepare("PRAGMA data_version").get()?.data_version;
      const before = version();
      const renewed = wire.renewals;
      incoming.renew();
      if (ready) await new Promise(resolve => setTimeout(resolve, 60_000));
      const still = version();
      incoming.deliver(1);
      const changed = await wait(() => version() !== still && incoming.idleCount() === size &&
        db.prepare("SELECT count(*) AS n FROM mail_accounts WHERE uid_next=?").get(wire.messages + 1)?.n === size);
      expect([rostered, ready, prior.length, wire.renewals >= renewed + size, before === still, changed, incoming.idleCount()], leg)
        .toEqual([true, true, 0, true, true, true, size]);
      return;
    }
    const n = leg === "single" ? 1 : 500;
    if (leg === "restart") await server.stop();
    if (leg === "reconnect" || leg === "reset") incoming.drop();
    if (leg === "reset") wire.validity++;
    incoming.deliver(n);
    if (leg === "restart") await bootMailbox();
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    const caught = () => db.prepare("SELECT uid_next FROM mail_accounts WHERE bot_id=?").get(bot)?.uid_next === wire.messages + 1;
    if (ready) await wait(() => caught() && incoming.idleCount() === 1, 15000);
    const rows = await notices();
    const reset = leg === "reset";
    expect([ready, prior.length, caught(), rows.length, rows[0]?.text, wire.envelopes,
      (await owner()).busy === true, JSON.stringify(rows).includes("Letter"), existsSync(file("flux"))], leg)
      .toEqual([true, 0, true, reset ? 0 : 1, reset ? undefined : "New email for Delivery from writer@example.test" + (n > 1 ? " and 499 more" : ""), reset ? 0 : Math.min(n, 20), false, false, false]);
  } finally {
    for (const [bot, id] of accounts) await disconnect(bot, id);
    wire.idle = false;
    wire.messages = 2;
    wire.validity = 1;
  }
}, 120000);

async function checkChain(leg: string, inboxId: string, wire: Endpoint["record"],
  call: (name: string, args: unknown) => ReturnType<typeof request>, listed: boolean) {
  if (leg === "imported-since") {
    // Imported mail: the newest message (UID 2) sits low in sequence order, the highest sequence numbers are older.
    Object.assign(wire, { mode: "imported", messages: 25, envelopes: 0 });
    const answer = await call("list", { since: "2026-12-10T10:00:55Z", limit: 3 });
    const ids = [...String(answer.body.text).matchAll(/^Email ([^,]+),/gm)].map(match => match[1]);
    expect([listed, answer.status, ids, wire.envelopes, existsSync(file("flux"))], leg).toEqual([true, 200, [inboxId + ".i.1.2"], 1, false]);
    return;
  }
  if (leg.startsWith("imported-")) {
    wire.mode = "imported";
    wire.envelopes = wire.bytes = 0;
    const thread_id = inboxId + ".i.1.1";
    const read = leg === "imported-read";
    const answer = read ? await call("read", { thread_id, part: 4 }) : await call("list", { thread_id, limit: 3 });
    const text = answer.body.text ?? "";
    const ids = [...text.matchAll(/^Email ([^,]+),/gm)].map(match => match[1]);
    const newest = [".i.1.2", ".s.1.3", ".s.1.26", ".s.1.25", ".i.1.25"].map(suffix => inboxId + suffix);
    expect([listed, answer.status, ids, wire.envelopes, wire.bytes <= 262144, text.includes("Outside request"),
      text.includes("Copy body"), existsSync(file("flux"))], leg)
      .toEqual([true, 200, read ? newest.reverse() : newest.slice(0, 3), read ? 20 : 3, true, read, read, false]);
    return;
  }
  if (leg === "newest") {
    wire.mode = "wide";
    const thread_id = inboxId + ".i.1.1";
    const page = async (options = {}) => {
      const result = await call("list", { thread_id, ...options });
      return [result.status, ...Array.from(String(result.body.text).matchAll(/^Email ([^,]+),/gm), m => m[1])];
    };
    const sent = inboxId + ".s.1.2";
    const received = Array.from({ length: 9 }, (_, i) => inboxId + ".i.1." + (10 - i));
    expect([listed, await page(), await page({ limit: 1 }), await page({ direction: "outbound", limit: 1 }), existsSync(file("flux"))], leg)
      .toEqual([true, [200, sent, ...received], [200, sent], [200, sent], false]);
    return;
  }
  const thread_id = inboxId + ".i.1.1000";
  const answer = await call(leg === "chain" ? "read" : "list", { thread_id });
  const text = answer.body.text ?? "";
  const ids = [...text.matchAll(/^Email ([^,]+),/gm)].map(match => match[1]).sort();
  const expected = [inboxId + ".i.1.1", thread_id, inboxId + ".s.1.2"].sort();
  expect([listed, answer.status, ids, wire.bytes <= 262144, text.includes("Outside request"), existsSync(file("flux"))], leg)
    .toEqual([true, 200, expected, true, leg === "chain", false]);
}

it.each(["imported-list", "imported-read", "imported-since"])("L1 owner read %s", ownerRead, 60000);
