// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { activityLine } from "../../shared/email-copy.ts";
import { mailboxPassword, type EmailSecretStore } from "../email/email-secrets.ts";
import type { EmailRuntimeOptions } from "../email/runtime.ts";
import type { SendRow } from "../email/email-store.ts";
import { emailRef, type EmailDraft } from "../email/canonical.ts";
import { deliver } from "./smtp.ts";
import { ImapReadPort } from "./reader.ts";
import { imapClient, savedSettings, settings, verifyMailbox } from "./verify.ts";

export function initializeMailAccounts(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_accounts (
    bot_id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL UNIQUE, settings TEXT NOT NULL, read_enabled INTEGER NOT NULL,
    state TEXT NOT NULL, sent_path TEXT, saves_sent INTEGER NOT NULL, uid_validity TEXT, uid_next INTEGER, failure TEXT
  );
  CREATE TABLE IF NOT EXISTS mail_send_commits (send_id TEXT PRIMARY KEY, inbox_id TEXT NOT NULL, committed_at INTEGER NOT NULL)`);
}

function has(db: DatabaseSync, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

// A local approval queue may outlive the snapshot that stripped its draft, even after Disconnect.
export function missingMailboxDraft(db: DatabaseSync, sendId: string): boolean {
  return has(db, "email_sends") && !!db.prepare(`SELECT 1 FROM email_sends WHERE send_id=? AND inbox_id GLOB 'mbx_*'
    AND NOT EXISTS (SELECT 1 FROM email_payloads WHERE send_id=email_sends.send_id AND part=0)`).get(sendId);
}

type Account = { saves_sent: number; bot_id: string; inbox_id: string; settings: string; state: string; read_enabled: number; uid_validity: string; uid_next: number; sent_path: string | null };

export function mailAccount(db: DatabaseSync, botId: string): Account | undefined {
  if (!has(db, "mail_accounts")) return;
  return db.prepare("SELECT * FROM mail_accounts WHERE bot_id=?").get(botId) as Account | undefined;
}

const refused = (status: number, code: string) => ({ status, body: { code } });
const conflict = () => refused(409, "transport_conflict");
const unavailable = () => refused(503, "store_unavailable");
const invalid = () => refused(400, "invalid_mailbox");
const moved = () => refused(409, "mailbox_changed");
const notSaved = () => refused(503, "not_saved");

const sendable = (state: string | undefined) => state === "active" || state === "unreachable";

function accountSettings(row: Account) {
  const parsed = savedSettings.safeParse(JSON.parse(row.settings));
  return parsed.success ? parsed.data : undefined;
}

export class MailAccounts {
  private readonly deliveries = new Map<string, { inbox: string; done: Promise<void> }>();
  private readonly options: EmailRuntimeOptions;
  private readonly secrets: EmailSecretStore;
  private readonly readers = new Map<string, ImapReadPort>();
  private readonly busy = new Set<string>();

  constructor(options: EmailRuntimeOptions, secrets: EmailSecretStore) {
    this.options = options;
    this.secrets = secrets;
  }

  private writable() {
    return this.secrets.available && !this.secrets.isFenced() && process.env.MURAGE_CLOUD_ROLE !== "home" &&
      process.env.MURAGE_MAILBOX_STORAGE === "ok";
  }

  exists() { return has(this.options.database(), "mail_accounts"); }

  private rows() {
    return this.exists() ? this.options.database().prepare("SELECT * FROM mail_accounts").all() as Account[] : [];
  }

  private view(row: Account) {
    const { address, idle } = savedSettings.parse(JSON.parse(row.settings));
    const hasPassword = this.writable() && row.state !== "needs_password" && this.secrets.hasMailbox(row.inbox_id);
    return { botId: row.bot_id, inboxId: row.inbox_id, address, hasPassword, idle: !!idle, read: !!row.read_enabled, sentPath: row.sent_path,
      state: !hasPassword && row.state !== "disconnecting" ? "needs_password" : row.state };
  }

  get(botId: string) {
    const row = mailAccount(this.options.database(), botId);
    return row && this.view(row);
  }

  list() { return this.rows().filter(row => this.options.bot(row.bot_id)).map(row => this.view(row)); }

  // The bot's Email panel for a connected mailbox, from local rows only: never Flux, never a binding refresh.
  panel(botId: string, botName: string) {
    const mailbox = this.get(botId);
    if (!mailbox) return;
    const db = this.options.database();
    const sends = has(db, "email_sends") ? db.prepare(`SELECT send_id, kind, state, why, code, summary, created_at FROM email_sends
      WHERE bot_id=? AND inbox_id=? ORDER BY created_at DESC LIMIT 50`).all(botId, mailbox.inboxId) as
      { send_id: string; kind: string; state: string; why: string | null; code: string | null; summary: string; created_at: number }[] : [];
    const activity = sends.flatMap(send => {
      const summary = JSON.parse(send.summary) as { to?: string[]; replySource?: { from?: string } };
      const line = activityLine(send.state, send.why, send.code, send.kind === "reply" && summary.replySource?.from ? summary.replySource.from : summary.to?.[0]);
      return line ? [{ ref: emailRef(send.send_id), line, at: send.created_at }] : [];
    });
    const waiting = sends.filter(send => send.state === "awaiting_owner" || send.state === "held").length;
    return { botId, botName, state: null, address: mailbox.address, chip: null, panelLine: null, failure: null, policy: "ask" as const,
      policyPending: false, trusted: [], blocked: [], activity, waiting, pauseReason: null, filtered: [], mailbox };
  }

  // a password change in progress, a restore window, a fenced bot or unwritable secret storage: the mailbox is held for now
  held(botId: string) {
    return !this.writable() || this.busy.has(botId) || !!this.options.restoreWindow?.() || !!this.options.botFenced?.(botId);
  }

  sender(botId: string) {
    if (this.held(botId)) return;
    const row = mailAccount(this.options.database(), botId);
    if (!row || row.state === "disconnecting") return;
    const config = accountSettings(row);
    if (config) return { inboxId: row.inbox_id, config, row };
  }

  async send(row: SendRow, draft: EmailDraft, canDispatch: () => boolean) {
    const db = this.options.database();
    const id = row.inboxId;
    const current = () => {
      const sender = this.sender(row.botId);
      return this.options.database() === db && sender?.inboxId === id && sender.config.address === row.summary.from ? sender : undefined;
    };
    const sender = current();
    if (!sender || !canDispatch()) return { code: "cancelled" };
    const password = this.secrets.mailboxPassword(id);
    if (!password || sender.row.state === "needs_password") return { code: "password_refused" };
    let marked = false;
    try {
      const result = await deliver(sender.config, password, row, draft, () => {
        marked = this.options.transaction(() => {
          // IMAP reachability says nothing about SMTP: only a password refusal or Disconnect stops the commit.
          if (!sendable(current()?.row.state) || !canDispatch()) return false;
          return !!db.prepare("INSERT OR IGNORE INTO mail_send_commits VALUES (?,?,?)").run(row.sendId, id, Date.now()).changes;
        });
        return marked;
      });
      if (result.code === "password_refused" && current() && this.secrets.mailboxPassword(id) === password) {
        this.readers.get(id)?.close();
        this.readers.delete(id);
        db.prepare("UPDATE mail_accounts SET state='needs_password',failure='password_refused' WHERE inbox_id=?").run(id);
      }
      // The password was refused while this email was on the wire, before its commit: nothing went out. It ends now, so the owner hears
      // at once and sends it again after reconnecting; it never waits for the next day.
      if (result.code === "cancelled" && !marked && canDispatch() && current()?.row.state === "needs_password") return { code: "password_refused", committed: false };
      if (result.code !== "sent") return { code: result.code, address: result.address, committed: marked };
      const path = sender.row.sent_path;
      if (!path || sender.row.saves_sent || sender.config.preset === "outlook") return { code: "sent" };
      try {
        if (!current() || !result.raw) return { code: "mailbox_copy_failed" };
        const reader = this.reader(row.botId, id);
        if (reader) {
          if (await reader.client.append(result.raw)) return { code: "sent" };
        } else {
          const client = await imapClient(sender.config, password);
          const timeout = setTimeout(() => client.close(), 15000);
          try {
            await client.connect();
            if (current() && await client.append(path, result.raw, ["\\Seen"])) return { code: "sent" };
          } finally { clearTimeout(timeout); client.close(); }
        }
      } catch { /* SMTP already accepted the message. */ }
      return { code: "mailbox_copy_failed" };
    } catch { return { code: marked ? "mailbox_maybe_sent" : "mailbox_refused" }; }
  }

  track(row: SendRow, send: () => Promise<SendRow>) {
    const pending = this.deliveries.get(row.sendId);
    if (pending) return Promise.resolve(row);
    const task = send().finally(() => this.deliveries.delete(row.sendId));
    this.deliveries.set(row.sendId, { inbox: row.inboxId, done: task.then(() => {}, () => {}) });
    return task;
  }

  readable(botId: string) {
    if (this.held(botId)) return;
    const row = mailAccount(this.options.database(), botId);
    if ((row?.state === "active" || row?.state === "unreachable") && row.read_enabled && this.secrets.hasMailbox(row.inbox_id)) return row;
  }

  reader(botId: string, id: string) {
    const row = this.readable(botId);
    if (row?.inbox_id !== id) return;
    let client = this.readers.get(id);
    if (!client) {
      const current = () => this.readable(botId)?.inbox_id === id;
      const config = savedSettings.parse(JSON.parse(row.settings));
      client = new ImapReadPort(id, row.sent_path, () => {
        if (!current()) return;
        return { config, password: this.secrets.mailboxPassword(id)! };
      }, () => {
        if (!current()) return;
        this.options.transaction(() => {
          this.options.database().prepare("UPDATE mail_accounts SET state='needs_password', failure='password_refused' WHERE inbox_id=?").run(id);
          const thread = this.options.bot(botId)?.threadId;
          if (thread) this.options.cardHost?.activity(thread, "Your mail server refused the password.", false);
        });
      });
      this.readers.set(id, client);
      if (config.idle) {
        client.watch(row.uid_validity, row.uid_next, (validity, next, arrival, offline) => {
          if (!current()) return;
          const state = offline ? "unreachable" : "active";
          if (!arrival && row.uid_validity === validity && row.uid_next === next && row.state === state) return;
          this.options.transaction(() => {
            this.options.database().prepare("UPDATE mail_accounts SET uid_validity=?, uid_next=?, state=? WHERE inbox_id=?")
              .run(validity, next, state, id);
            const thread = this.options.bot(botId)?.threadId;
            if (thread && arrival) this.options.onArrival?.(botId, thread, arrival);
          });
          Object.assign(row, { uid_validity: validity, uid_next: next, state });
        });
      }
    }
    return { client, inboxId: id };
  }

  private watch(botId: string) {
    const row = this.readable(botId);
    if (row && savedSettings.parse(JSON.parse(row.settings)).idle) this.reader(botId, row.inbox_id);
  }

  closeReaders() {
    for (const reader of this.readers.values()) reader.close();
    this.readers.clear();
  }

  private bound(botId: string) {
    const db = this.options.database();
    return has(db, "email_bindings") && !!db.prepare("SELECT 1 FROM email_bindings WHERE bot_id=?").get(botId);
  }

  async change(botId: string, action: string, body: Record<string, unknown>) {
    if (this.busy.has(botId)) return moved();
    this.busy.add(botId);
    try {
      const db = this.options.database();
      const row = mailAccount(db, botId);
      const connect = action === "connect";
      if (connect && (row || this.bound(botId))) return conflict();
      if (!connect && (!row || row.inbox_id !== body.inboxId)) return moved();
      if (row && (action !== "read" || body.read === false)) {
        this.readers.get(row.inbox_id)?.close();
        this.readers.delete(row.inbox_id);
      }
      if (action === "disconnect" && row) return await this.disconnect(row);
      if (row?.state === "disconnecting") return moved();
      if (action === "read" && row) {
        if (typeof body.read !== "boolean") return invalid();
        db.prepare("UPDATE mail_accounts SET read_enabled=? WHERE inbox_id=?").run(Number(body.read), row.inbox_id);
        return { status: 200, body: { mailbox: this.get(botId) } };
      }
      if (!this.writable()) return unavailable();
      const { password, read = true, ...fields } = body;
      if (!mailboxPassword(password) || typeof read !== "boolean") return invalid();
      const parsed = row ? savedSettings.safeParse(JSON.parse(row.settings)) : settings.safeParse(fields);
      if (!parsed.success) return invalid();
      const config = parsed.data;
      if (config.preset === "outlook" && !/@(outlook|hotmail|live|msn)\.com$/i.test(config.address)) return refused(422, "work_account");
      const checked = await verifyMailbox(config, password);
      if ("code" in checked) return { status: 422, body: checked };
      const current = () => this.options.database() === db && this.options.bot(botId) && !this.options.restoreWindow?.() &&
        !this.options.botFenced?.(botId) && mailAccount(db, botId)?.inbox_id === row?.inbox_id;
      if (!current()) return moved();
      const stored = JSON.stringify({ ...config, idle: checked.idle });
      const id = row?.inbox_id ?? "mbx_" + randomUUID();
      if (!await this.secrets.saveMailbox(id, password)) return notSaved();
      let committed = false;
      try {
        committed = this.options.transaction(() => {
          if (!current() || this.bound(botId)) return false;
          if (row) {
            db.prepare("UPDATE mail_accounts SET state='active', failure=NULL, sent_path=?, settings=? WHERE inbox_id=?").run(checked.sentPath, stored, id);
          } else {
            initializeMailAccounts(db);
            db.prepare("INSERT INTO mail_accounts VALUES (?,?,?,?,'active',?,?,?,?,NULL)")
              .run(botId, id, stored, Number(read), checked.sentPath, Number(config.preset === "gmail" || config.preset === "outlook"), checked.validity, checked.next);
          }
          return true;
        });
      } finally {
        if (!committed && !row) await this.secrets.saveMailbox(id, null);
      }
      return committed ? { status: 200, body: { mailbox: this.get(botId) } } : conflict();
    } finally {
      this.busy.delete(botId);
      this.watch(botId);
    }
  }

  private async disconnect(row: Account) {
    const db = this.options.database();
    const id = row.inbox_id;
    this.options.transaction(() => {
      db.prepare("UPDATE mail_accounts SET state='disconnecting' WHERE inbox_id=?").run(id);
    });
    const waiting = [...this.deliveries.values()].filter(item => item.inbox === id);
    if (waiting.length) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([Promise.all(waiting.map(item => item.done)), new Promise(resolve => { timer = setTimeout(resolve, 30000); })]);
      } finally { clearTimeout(timer); }
    }
    if (this.options.database() !== db) return moved();
    this.options.transaction(() => settleMailboxRows(db, id, this.options));
    if (!this.writable() || !await this.secrets.saveMailbox(id, null)) return notSaved();
    if (this.options.database() !== db) return moved();
    this.options.transaction(() => {
      db.prepare("DELETE FROM mail_send_commits WHERE inbox_id=?").run(id);
      db.prepare("DELETE FROM mail_accounts WHERE inbox_id=? AND state='disconnecting'").run(id);
      if (!db.prepare("SELECT 1 FROM mail_accounts LIMIT 1").get()) db.exec("DROP TABLE mail_send_commits; DROP TABLE mail_accounts");
    });
    return { status: 200, body: {} };
  }

  async reap() {
    for (const row of this.rows()) {
      if (row.state === "disconnecting" || !this.options.bot(row.bot_id) && this.options.deletionProof?.(row.bot_id)) {
        await this.change(row.bot_id, "disconnect", { inboxId: row.inbox_id });
      }
    }
  }

  async boot() {
    const db = this.options.database();
    this.options.transaction(() => settleMailboxRows(db, undefined, this.options));
    // A locked keychain proves nothing about which passwords remain on disk.
    if (!this.writable()) return;
    const accounts = this.rows();
    for (const row of accounts) {
      if (row.state !== "disconnecting" && !this.secrets.hasMailbox(row.inbox_id) && row.state !== "needs_password") {
        db.prepare("UPDATE mail_accounts SET state='needs_password' WHERE inbox_id=?").run(row.inbox_id);
      }
    }
    for (const id of this.secrets.mailboxIds()) {
      const row = accounts.find(row => row.inbox_id === id);
      if (!row || row.state === "needs_password") await this.secrets.saveMailbox(id, null);
    }
    await this.reap();
    for (const row of this.rows()) this.watch(row.bot_id);
  }
}

// A dispatch timestamp predates the SMTP body. Only a commit can make delivery uncertain.
export function settleMailboxRows(db: DatabaseSync, disconnect?: string, live?: EmailRuntimeOptions) {
  if (!has(db, "email_sends")) return;
  const marked = has(db, "mail_send_commits") ? db.prepare("SELECT 1 FROM mail_send_commits WHERE send_id=? AND inbox_id=?") : null;
  const rows = db.prepare(`SELECT send_id, inbox_id, bot_id, thread_id, state, code, settled_at, summary, message_id FROM email_sends
    WHERE inbox_id GLOB 'mbx_*' AND (state NOT IN ('sent','withdrawn','declined','expired')
      OR (state='withdrawn' AND code='mailbox_not_sent' AND settled_at IS NULL))
    AND (? IS NULL OR inbox_id=?) ORDER BY rowid`).all(disconnect ?? null, disconnect ?? null);
  for (const row of rows) {
    if (row.state === "refused" && row.settled_at !== null && String(row.code).startsWith("mailbox_")) continue;
    const account = live && mailAccount(db, String(row.bot_id));
    const config = account && account.inbox_id === row.inbox_id && accountSettings(account);
    if (account && config && row.message_id && config.address === JSON.parse(String(row.summary)).from) {
      const waiting = row.state === "awaiting_owner" && ["active", "needs_password", "unreachable"].includes(account.state);
      // Like the live commit: an IMAP outage alone never withdraws an approved email at boot.
      const dispatching = row.state === "dispatching" && sendable(account.state);
      if (!disconnect && (waiting || dispatching) && !marked?.get(row.send_id, row.inbox_id) &&
          !missingMailboxDraft(db, String(row.send_id))) continue;
    }
    const committed = !!marked?.get(row.send_id, row.inbox_id) || row.code === "mailbox_maybe_sent";
    const state = committed ? "unknown_expired" : "withdrawn";
    const code = committed ? "mailbox_maybe_sent" : disconnect ? "mailbox_disconnected" : "mailbox_not_sent";
    // A snapshot has no live thread. Leave the outcome unstamped until its first real boot.
    if (row.state === state && row.code === code && (!live || row.settled_at !== null)) continue;
    db.prepare(`UPDATE email_sends SET state=?, code=?, due_at=NULL, settled_at=?, revision=revision+1 WHERE send_id=?`)
      .run(state, code, live ? Date.now() : null, row.send_id);
    const host = live?.cardHost;
    const thread = host?.threadExists(String(row.thread_id)) ? String(row.thread_id) : live?.bot(String(row.bot_id))?.threadId;
    const line = activityLine(state, null, code);
    if (host && thread && line) host.activity(thread, line, false);
  }
}
