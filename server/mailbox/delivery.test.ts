// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { simpleParser } from "mailparser";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { turnSecret } from "../turn-credential.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { endpoint, identity, shell } from "./testing/account-fixture.ts";

let app: VerificationServer;
let desktop: Record<string, string>;
let model: string;
type Endpoint = Awaited<ReturnType<typeof endpoint>>;
let incoming: Endpoint, outgoing: Endpoint;
// Production delivery: no synthetic-send switch, ordinary addresses, a real TLS SMTP/IMAP exchange on loopback.
const address = "delivery@example.com";
const password = randomUUID();
const file = (name: string) => join(app.info.dataDir, name);
async function request(path: string, body?: unknown, headers = desktop, method = body === undefined ? "GET" : "POST") {
  const res = await fetch(new URL(path, app.info.url), { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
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
beforeAll(async () => {
  const pair = identity();
  incoming = await endpoint("imap", pair);
  outgoing = await endpoint("smtp", pair, "starttls");
  outgoing.record.accept = async raw => {
    const letter = await simpleParser(raw);
    if (letter.to && !Array.isArray(letter.to) && letter.to.value[0]?.address === address) incoming.record.received = letter.text ?? "";
  };
  app = await launchVerificationServer(process.env, undefined, { instrumentationSource:
    "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';delete process.env.MURAGE_MAILTEST_FIXTURE;" + shell([pair.cert]) +
    `process.on("message", message => {
      if (message === "mail-sleep") {
        const now = Date.now;
        Date.now = () => now() + 600_000;
      }
    });` });
  await auth();
  model = (await request("/api/instances")).instances.find((x: any) => x.instanceId === "verification").models.options[0].id;
}, 120000);
afterAll(async () => { await app?.close(); incoming?.close(); outgoing?.close(); });

async function heldTurn(id: string, threadId: string) {
  const marker = randomUUID();
  await request(`/api/bots/${id}/messages`, { threadId, text: marker + "\n__fixture_hold_authority__" });
  const dump = () => {
    try { return withTurnSecrets(JSON.parse(readFileSync(app.fixtureDumpPath, "utf8"))); } catch { return null; }
  };
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: 20000 }).toBe(true);
  const held = dump();
  const env = Object.values<any>(held.mcpConfig.mcpServers).find(s => s.env?.MURAGE_COMMS_TOKEN)?.env;
  const authorization = "Bearer " + turnSecret("MURAGE_COMMS_TOKEN", env);
  return {
    call: (tool: string, args: unknown) => request("/api/internal/email/email_" + tool, args, { authorization }),
    release: () => writeFileSync(join(app.fixtureFinishGateDir, String(held.pid)), ""),
    clean: !JSON.stringify(held).includes(password),
  };
}
async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end && !await check();) await new Promise(resolve => setTimeout(resolve, 50));
}

it.each(["ask", "auto", "full", "no-limits", "off", "reply", "gone", "partial", "autosave", "full-folder", "reject",
  "before", "commit", "hold", "resend", "pending", "withdraw", "restore", "stop-before", "stop-hold", "disconnect", "retry", "lost", "locked", "repaired", "outage", "outage-send", "outage-restart",
  "stop-blocked", "stop-denied", "archive-denied", "disconnect-denied", "recipient-archive", "recipient-disconnect", "password-mid", "reply-locked", "reply-down", "reply-stall"])("offline delivery %s", async leg => {
  const { id, threadId } = (await request("/api/bots", { name: "Delivery", modelSelection: { instanceId: "verification", model } })).bot;
  const bot = "/api/bots/" + id;
  const account = "/api/email/bots/" + id;
  const thread = "/api/threads/" + threadId;
  const unlimited = leg === "no-limits" || leg === "lost";
  const level = unlimited ? "no-limits" : ["auto", "full"].includes(leg) ? leg : "ask";
  const refresh = bot + "/permissions/refresh";
  const preview = await request(refresh, { scope: "open", targetLevel: level });
  const patched = await request(bot, { settingsScope: "defaults", previewId: preview.previewId, ifRev: preview.botRev, autoApprove: level !== "ask",
    fullAccess: level === "full" || unlimited, noLimits: unlimited, acknowledgeFullAccess: true, acknowledgeNoLimits: unlimited }, desktop, "PATCH");
  await request(refresh, { scope: "open", targetLevel: level, rosterId: preview.rosterId, afterRev: patched.permissionRev ?? patched.bot.permissionRev });
  expect([!!patched.bot.autoApprove, !!patched.bot.fullAccess, !!patched.bot.noLimits]).toEqual([level !== "ask", level === "full" || unlimited, unlimited]);
  incoming.record.idle = leg.startsWith("outage");
  const { inboxId } = (await request(account + "/mailbox/connect", { address, password, imap: incoming.settings, smtp: outgoing.settings,
    preset: leg === "autosave" ? "gmail" : "other", read: leg !== "off" })).mailbox;
  const disconnect = () => request(account + "/mailbox/disconnect", { inboxId });
  const rows = () => {
    using db = new DatabaseSync(file("messages.db"), { readOnly: true });
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='email_sends'").get()) return [];
    return db.prepare("SELECT send_id, state, code, message_id, receipt, dispatched_at, stop_requested FROM email_sends WHERE inbox_id=? ORDER BY rowid").all(inboxId);
  };
  const wire = outgoing.record;
  const imap = incoming.record;
  wire.letters.length = wire.secured.length = imap.copies.length = imap.secured.length = 0;
  Object.assign(wire, { release: undefined });
  wire.mode = leg === "disconnect" || leg === "restore" ? "hold" : leg === "password-mid" ? "before" : leg === "resend" ? "lost" : leg === "retry" || leg === "withdraw" || leg === "outage-restart" ? "busy" : leg.replace("stop-", "");
  if (leg.endsWith("-denied")) wire.mode = "denied";
  if (leg.startsWith("recipient-")) wire.mode = "ok";
  imap.mode = leg === "full-folder" ? "full" : leg === "gone" ? "gone" : leg === "reply-locked" ? "reject" : leg === "reply-down" ? "closed" : leg === "reply-stall" ? "stall" : "ok";
  const draft = { subject: "Delivery", to: leg === "partial" ? [address, "refused@example.org"] : leg.startsWith("recipient-") ? ["refused@example.org"] : [address], text: "Round trip\n.Line two" };
  const source = { message_id: inboxId + ".i.1.1", text: "Reply" };
  const cards = async () => (await request(thread + "/messages")).messages.filter((m: any) => m.card?.emailSend);
  const approve = (card: any) => request(thread + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  const clean = () => {
    const auth = wire.secured.find(line => line.startsWith("AUTH PLAIN "))?.slice(11);
    return !existsSync(file("flux")) && [app.info.logPath, file("messages.db"), file("messages.db-wal")].every(path => {
      if (!existsSync(path)) return true;
      const bytes = readFileSync(path);
      return !bytes.includes(password) && (!auth || !bytes.includes(auth));
    });
  };
  let turn = await heldTurn(id, threadId);
  try {
    const reply = leg === "reply" || leg === "gone" || leg.startsWith("reply-");
    const off = leg === "off" && await turn.call("reply", source);
    const answer = await (reply ? turn.call("reply", source) : turn.call("send", draft));
    const card = (await cards())[0]?.card;
    const prior = wire.letters.length;
    if (leg === "outage") {
      const status = async () => (await request(account)).mailbox.state;
      await until(() => incoming.idleCount() === 1);
      const connections = imap.connections;
      imap.mode = "closed";
      incoming.drop();
      await until(() => imap.connections > connections, 9000);
      const early = await status();
      app.child.send("mail-sleep");
      await until(async () => await status() === "unreachable", 18000);
      const offline = await status();
      imap.mode = "ok";
      incoming.deliver(500);
      await app.restart().then(auth);
      await until(() => incoming.idleCount() === 1);
      const waiting = (await cards()).filter((m: any) => !m.card.answered && m.card.emailSend.state === "awaiting_owner");
      const notices = (await request(thread + "/messages")).messages.filter((m: any) => m.murage?.status?.key === "email_arrived");
      const unsent = wire.letters.length;
      if (waiting.length === 1) await approve(waiting[0].card);
      expect([early, offline, await status(), notices.length, notices[0]?.text, waiting.length, unsent,
        rows()[0]?.state, wire.letters.length, clean()], leg)
        .toEqual(["active", "unreachable", "active", 1, "New email for Delivery from writer@example.test and 499 more", 1, 0, "sent", 1, true]);
      return;
    }
    if (leg === "outage-send") {
      // IMAP goes down while the card waits. The owner approves; SMTP still accepts, so the email is sent.
      const status = async () => (await request(account)).mailbox.state;
      await until(() => incoming.idleCount() === 1);
      const connections = imap.connections;
      imap.mode = "closed";
      incoming.drop();
      await until(() => imap.connections > connections, 9000);
      app.child.send("mail-sleep");
      await until(async () => await status() === "unreachable", 18000);
      const offline = await status();
      if (card) await approve(card);
      await until(() => rows()[0]?.state !== "awaiting_owner" && rows()[0]?.state !== "dispatching", 20000);
      const row = rows()[0];
      imap.mode = "ok";
      await app.restart().then(auth);
      expect([offline, prior, row?.state, wire.letters.length, wire.letters[0]?.includes("Round trip"), clean()], leg)
        .toEqual(["unreachable", 0, "sent", 1, true, true]);
      return;
    }
    if (leg === "outage-restart") {
      // IMAP is down and SMTP answers 451, so the approved email waits in dispatching. A restart during the outage keeps it and sends it.
      const status = async () => (await request(account)).mailbox.state;
      await until(() => incoming.idleCount() === 1);
      const connections = imap.connections;
      imap.mode = "closed";
      incoming.drop();
      await until(() => imap.connections > connections, 9000);
      app.child.send("mail-sleep");
      await until(async () => await status() === "unreachable", 18000);
      const offline = await status();
      if (card) await approve(card);
      await until(() => rows()[0]?.state === "dispatching" && !!rows()[0]?.dispatched_at, 20000);
      const before = rows()[0]?.state;
      await app.stop();
      wire.mode = "ok";
      await app.restart();
      await auth();
      await until(() => rows()[0]?.state !== "dispatching", 40000);
      imap.mode = "ok";
      expect([offline, before, prior, rows()[0]?.state, wire.letters.length, clean()], leg)
        .toEqual(["unreachable", "dispatching", 0, "sent", 1, true]);
      return;
    }
    if (leg === "password-mid") {
      // The owner's Send is on the wire (held at RCPT, before the commit) when the mail server refuses the password: nothing went out,
      // the email ends at once with the password line, and after the password is saved again a new email goes out exactly once.
      const sending = card ? approve(card) : undefined;
      await until(() => !!wire.release);
      const ready = !!wire.release;
      imap.mode = "reject";
      await turn.call("list", {});
      const state = (await request(account)).mailbox.state;
      wire.release?.();
      // The fixture's "before" mode holds every RCPT (testing/account-fixture.ts:79); only the first email is held, the resend after Save
      // password must reach a working wire to show it goes out exactly once.
      wire.mode = "ok";
      await sending;
      await until(() => rows()[0]?.state !== "dispatching");
      const ended = rows()[0];
      const lines = (await request(thread + "/messages")).messages.filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name);
      imap.mode = "ok";
      const saved = await request(account + "/mailbox/password", { inboxId, password });
      await turn.call("send", { ...draft, subject: "Again" });
      let fresh: any;
      await until(async () => !!(fresh = (await cards()).find((m: any) => !m.card.answered && m.card.emailSend.state === "awaiting_owner")?.card));
      if (fresh) await approve(fresh);
      await until(() => rows()[1]?.state === "sent");
      expect([ready, state, ended?.state, ended?.code, lines.includes("Not sent. Your mail server refused the password. Enter it again."), saved.status,
        rows().map(r => r.state), wire.secured.filter(line => line === "DATA").length, wire.letters.length, clean()], leg)
        .toEqual([true, "needs_password", "refused", "mailbox_password", true, 200, ["refused", "sent"], 1, 1, true]);
      return;
    }
    if (leg === "locked" || leg === "repaired") {
      const repair = leg === "repaired";
      if (repair) {
        await turn.call("send", { ...draft, subject: "Second" });
        wire.mode = "reject";
        const sibling = (await cards()).find((m: any) => m.card.emailSend.sendId !== card?.emailSend.sendId);
        if (sibling) await approve(sibling.card);
      } else {
        imap.mode = "reject";
        await turn.call("list", {});
      }
      const state = (await request(account)).mailbox.state;
      wire.mode = imap.mode = "ok";
      const before = wire.connections + imap.connections;
      await app.restart().then(auth);
      await until(() => Number(readFileSync(file("email-boot"), "utf8")) === app.info.pid);
      const waiting = (await cards()).filter((m: any) => !m.card.answered && m.card.emailSend.state === "awaiting_owner");
      const held = rows()[0]?.state;
      const noRetry = wire.connections + imap.connections === before;
      if (repair) await request(account + "/mailbox/password", { inboxId, password: randomUUID() });
      const unsent = wire.letters.length;
      if (waiting.length === 1) await approve(waiting[0].card);
      const row = rows()[0];
      expect([state, held, waiting.length, waiting[0]?.card.emailSend.sendId === card?.emailSend.sendId, noRetry, unsent,
        row?.state, row?.code, wire.letters.length, repair || wire.connections + imap.connections === before, clean()], leg)
        .toEqual(["needs_password", "awaiting_owner", 1, true, true, 0,
          repair ? "sent" : "refused", repair ? null : "mailbox_password", repair ? 1 : 0, true, true]);
      return;
    }
    if (leg === "pending") {
      await app.restart();
      await auth();
      await until(() => Number(readFileSync(file("email-boot"), "utf8")) === app.info.pid);
      const live = async () => (await cards()).filter((m: any) => !m.card.answered && m.card.emailSend.state === "awaiting_owner");
      if (card) await until(async () => !!(await live()).length);
      const waiting = await live();
      const obsolete = card && card.requestHandle !== waiting[0]?.card.requestHandle;
      const stale = obsolete && await approve(card);
      const refused = !obsolete || (stale.status === 409 && wire.letters.length === 0);
      if (waiting.length) await approve(waiting[0].card);
      expect([waiting.length, prior, rows()[0]?.state, wire.letters.length, clean(), refused], leg).toEqual([1, 0, "sent", 1, true, true]);
      return;
    }
    if (leg === "disconnect" || leg === "withdraw" || leg === "restore") {
      await turn.call("send", { ...draft, subject: "Second" });
    }
    const sibling = (await cards()).find((m: any) => m.card.emailSend.sendId !== card?.emailSend.sendId)?.card;
    const action = card && !unlimited ? approve(card).catch(() => undefined) : Promise.resolve(undefined);
    const data = () => wire.secured.filter(line => line === "DATA").length;
    if (leg.endsWith("-denied") || leg === "stop-blocked") {
      await until(() => !!wire.release);
      const ready = !!wire.release;
      const stop = leg.startsWith("stop-");
      if (stop) await request(bot + "/interrupt", { threadId });
      wire.release?.();
      await action;
      const initial = rows()[0];
      const connections = wire.connections;
      if (!stop) {
        if (leg === "archive-denied") {
          await app.stop();
          await restoreArchive(file("messages.db"), password);
        } else await disconnect();
        await app.restart().then(auth);
        await until(() => Number(readFileSync(file("email-boot"), "utf8")) === app.info.pid);
      }
      const result = rows()[0];
      const lines = (await request(thread + "/messages")).messages.filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name);
      expect([ready, data(), wire.letters.length, !!initial?.stop_requested, initial?.state, result?.state, result?.code,
        wire.connections - connections, imap.copies.length, lines.filter((line: string) => line === "Not sent. Your mail server refused this email.").length,
        lines.some((line: string) => /May have been sent|Flux did not accept|Not sent: stopped/.test(line)), clean()], leg)
        .toEqual([true, 1, leg === "stop-blocked" ? 0 : 1, stop, "refused", "refused", "mailbox_refused", 0, 0, 1, false, true]);
      return;
    }
    if (leg.startsWith("recipient-")) {
      // A recipient refusal never reaches DATA, so no commit mark exists. Restore and Disconnect still keep it refused.
      await action;
      await until(() => rows()[0]?.state === "refused");
      const initial = rows()[0];
      const connections = wire.connections;
      const archive = leg === "recipient-archive";
      let removal: any = null;
      if (archive) {
        await app.stop();
        await restoreArchive(file("messages.db"), password);
      } else removal = await disconnect();
      // Read before reboot: the boot reaper would finish a Disconnect that only marked the row.
      const left = archive ? "kept" : (() => {
        using db = new DatabaseSync(file("messages.db"), { readOnly: true });
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='mail_accounts'").get()) return "gone";
        return (db.prepare("SELECT state FROM mail_accounts WHERE inbox_id=?").get(inboxId) as any)?.state ?? "gone";
      })();
      await app.restart().then(auth);
      await until(() => Number(readFileSync(file("email-boot"), "utf8")) === app.info.pid);
      const result = rows()[0];
      const lines = (await request(thread + "/messages")).messages.filter((m: any) => m.kind === "activity").map((m: any) => m.tool?.name);
      // Disconnect must really finish: a no-op or early-return disconnect leaves the refused row untouched too.
      expect([data(), wire.letters.length, initial?.code, result?.state, result?.code, wire.connections - connections, imap.copies.length,
        lines.some((line: string) => /May have been sent|Not sent: withdrawn|Not sent\. Send it again/.test(line)), clean(), removal?.status ?? null, left], leg)
        .toEqual([0, 0, "mailbox_recipient", "refused", "mailbox_recipient", 0, 0, false, true, archive ? null : 200, archive ? "kept" : "gone"]);
      return;
    }
    const guarded = turn.clean && clean() && !JSON.stringify(answer).includes(password);
    if (["before", "commit", "hold", "stop-before", "stop-hold", "disconnect"].includes(leg)) {
      if (card) await until(() => !!wire.release);
      const ready = !!wire.release;
      if (leg.startsWith("stop")) {
        await request(bot + "/interrupt", { threadId });
        wire.release?.();
        await action;
        expect([ready, rows()[0]?.state, data(), wire.letters.length, clean()], leg).toEqual([true, leg === "stop-before" ? "withdrawn" : "sent", leg === "stop-before" ? 0 : 1, leg === "stop-before" ? 0 : 1, true]);
      } else if (leg === "disconnect") {
        const removal = disconnect();
        await until(async () => (await request(account)).mailbox?.state === "disconnecting");
        const other = sibling && approve(sibling);
        wire.release?.();
        await Promise.all([action, other]);
        expect([ready, (await removal).status, rows().map(r => r.state), wire.letters.length, clean()], leg).toEqual([true, 200, ["sent", "withdrawn"], 1, true]);
      } else {
        const dispatched = !!rows()[0]?.dispatched_at;
        if (ready) {
          const exit = once(app.child, "exit");
          app.child.kill("SIGKILL");
          await exit;
          wire.mode = "ok";
          await app.restart();
          await auth();
          await until(() => rows()[0]?.state !== "dispatching");
        }
        await action;
        expect([ready, dispatched, rows()[0]?.state, wire.letters.length, clean()], leg).toEqual([true, true, leg === "before" ? "sent" : "unknown_expired", leg === "commit" ? 0 : 1, true]);
      }
      return;
    }
    if (leg === "restore" && card) {
      await until(() => !!wire.release);
      const exit = once(app.child, "exit");
      app.child.kill("SIGKILL");
      await exit;
      wire.mode = "ok";
    }
    await action;
    const row = rows()[0];
    const raw = wire.letters[0] ?? "";
    const parsed = await simpleParser(raw);
    if (leg === "withdraw") {
      const queued = rows().map(r => r.state);
      const old = wire.connections;
      await disconnect();
      if (sibling) await approve(sibling);
      expect([queued, rows().map(r => r.state), data(), wire.connections - old, clean()])
        .toEqual([["dispatching", "awaiting_owner"], ["withdrawn", "withdrawn"], 0, 0, true]);
    } else if (leg === "resend") {
      wire.mode = "ok";
      turn.release();
      await until(async () => !(await request("/api/bots?messages=0")).bots.find((b: any) => b.id === id)?.busy);
      turn = await heldTurn(id, threadId);
      const second = await turn.call("send", draft);
      const before = wire.letters.length;
      const again = (await cards()).find((m: any) => m.card.emailSend.state === "unknown_expired" && m.card.requestHandle)?.card;
      if (again) await Promise.all([approve(again), approve(again)]);
      expect([row?.state, second.isError && second.text.includes("identical email"), before, wire.letters.length, rows().map(r => r.state), clean()])
        .toEqual(["unknown_expired", true, 1, 2, ["withdrawn", "sent"], true]);
    } else if (leg === "restore") {
      await app.stop();
      await restoreArchive(file("messages.db"), password);
      await app.restart();
      await auth();
      const restored = rows().map(r => r.state);
      const changed = await request(account + "/mailbox/password", { inboxId, password });
      const atChange = { connections: wire.connections, states: rows().map(r => r.state) };
      await app.restart().then(auth);
      if (card) await new Promise(resolve => setTimeout(resolve, 62000));
      const quiet = changed.status === 200 && wire.connections === atChange.connections && wire.letters.length === 1;
      turn = await heldTurn(id, threadId);
      await turn.call("send", { ...draft, subject: "New" });
      const fresh = (await cards()).find((m: any) => !m.card.answered && m.card.emailSend.state === "awaiting_owner")?.card;
      if (fresh) await approve(fresh);
      const outcomes = ["unknown_expired", "withdrawn"];
      expect([restored, quiet, atChange.states, rows().map(r => r.state), wire.letters.length, clean()], leg).toEqual([outcomes, true, outcomes, [...outcomes, "sent"], 2, true]);
    } else if (["ask", "auto", "full"].includes(leg)) {
      const received = await turn.call("read", { message_id: source.message_id });
      expect([card?.subtitle?.includes("From: " + address), prior, wire.letters.length, row?.state, !!row?.message_id && parsed.messageId === row.message_id,
        parsed.from?.value[0]?.address, received.text?.includes("Round trip\n.Line two"), imap.copies.length, guarded, clean()], leg)
        .toEqual([true, 0, 1, "sent", true, address, true, 1, true, true]);
    } else if (leg === "no-limits") {
      expect([!!card, prior, row?.state, String(row?.receipt).includes("decision:no-limits:own-turn"), guarded]).toEqual([false, 1, "sent", true, true]);
    } else if (leg === "partial") {
      const messages = await request(thread + "/messages");
      expect([row?.state, wire.secured.filter(l => l.startsWith("RCPT TO:")).length, data(), messages.messages.some((m: any) => m.kind === "activity" && m.tool?.name?.includes("refused@example.org")), guarded]).toEqual(["refused", 2, 0, true, true]);
    } else if (leg === "reply") {
      expect([parsed.inReplyTo, parsed.references, wire.secured.includes("RCPT TO:<writer@example.test>"), row?.state, guarded]).toEqual(["<note1@example.test>", "<note1@example.test>", true, "sent", true]);
    } else if (leg.startsWith("reply-")) {
      // only the server's own "no such email" says it is gone; a refused password, a server that answers NO, or no answer say what happened
      const said = { "reply-locked": "Your mail server refused the password. Enter it again.", "reply-down": "Email could not be read this time; try again shortly.",
        "reply-stall": "Your mail server didn't answer; try again shortly." }[leg];
      expect([answer.text, !!card, data(), guarded], leg).toEqual([said, false, 0, true]);
    } else if (leg === "gone") {
      expect([answer.text, !!card, data(), guarded]).toEqual(["That email is no longer in your mailbox.", false, 0, true]);
    } else if (leg === "off") {
      expect([off.text, imap.secured.some(line => line.includes("FETCH")), prior, row?.state, wire.letters.length, guarded]).toEqual(["Turn on reading to reply to mail.", false, 0, "sent", 1, true]);
    } else if (leg === "reject") {
      expect([row?.state, (await request(account)).mailbox.state, data(), clean()], leg).toEqual(["refused", "needs_password", 0, true]);
    } else if (leg === "retry") {
      wire.mode = "ok";
      if (row) await until(() => rows()[0].state !== "dispatching", 40000);
      expect([wire.secured.filter(l => l.startsWith("MAIL FROM:")).length, data(), rows()[0]?.state, clean()], leg).toEqual([2, 1, "sent", true]);
    } else if (leg === "lost") {
      wire.mode = "ok";
      turn.release();
      await until(async () => !(await request("/api/bots?messages=0")).bots.find((b: any) => b.id === id)?.busy);
      turn = await heldTurn(id, threadId);
      const second = await turn.call("send", draft);
      expect([row?.state, second.isError && second.text.includes("identical email"), wire.letters.length, rows().length, clean()], leg).toEqual(["unknown_expired", true, 1, 1, true]);
    } else {
      const attempts = imap.secured.filter(l => l.includes(" APPEND ")).length;
      expect([row?.state, attempts, imap.copies.length, row?.code, clean()], leg).toEqual(["sent", leg === "autosave" ? 0 : 1, 0, leg === "autosave" ? null : "mailbox_copy_failed", true]);
    }
  } finally {
    wire.release?.();
    wire.mode = imap.mode = "ok";
    imap.received = "";
    if (leg === "outage") { imap.idle = false; imap.messages = 2; }
    turn.release();
    if (app.child.exitCode == null && app.child.signalCode == null) await disconnect();
  }
}, 120000);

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
    await snapshotInstallationDatabase(app.info.dataDir, archive);
    if (omitted) expect(readFileSync(archive).includes(omitted)).toBe(false);
    const restore = sqliteRestoreEffects({ liveDb: dbPath, archivesDir: dir, now: Date.now });
    restore.stage(job);
    restore.install(job);
    restore.prepare(job);
  } finally { safeWipeSync(dir); }
}
