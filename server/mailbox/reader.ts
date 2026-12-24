// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FetchMessageObject, ImapFlow, MessageStructureObject, SearchObject } from "imapflow";
import type { CredentialRef, FluxOutcome } from "../email/flux-email-client.ts";
import type { MailReadPort } from "./contract.ts";
import { imapClient } from "./verify.ts";

const byteLimit = 256 * 1024;
type Login = { config: Parameters<typeof imapClient>[0]; password: string };
type Query = NonNullable<Parameters<MailReadPort["listMessages"]>[2]>;

function summary(row: FetchMessageObject, prefix: string, sent: boolean) {
  const envelope = row.envelope;
  const id = prefix + row.uid;
  return { id, thread_id: id, direction: sent ? "outbound" : "inbound",
    received_at: row.internalDate && new Date(row.internalDate).toISOString(),
    subject: envelope?.subject, from: envelope?.from?.[0]?.address,
    to: envelope?.to?.map(item => item.address), cc: envelope?.cc?.map(item => item.address) };
}

async function content(client: ImapFlow, row: FetchMessageObject, limit: number) {
  const attachments: { filename: string; type: string; size?: number }[] = [];
  const parts: MessageStructureObject[] = [];
  function visit(node: MessageStructureObject) {
    const filename = node.dispositionParameters?.filename || node.parameters?.name;
    if (node.disposition === "attachment" || filename) {
      attachments.push({ filename: filename ?? "", type: node.type, size: node.size });
    } else if (node.type.startsWith("multipart/")) {
      node.childNodes?.forEach(visit);
    } else if (node.type === "text/plain" || node.type === "text/html") parts.push(node);
    else attachments.push({ filename: "", type: node.type, size: node.size });
  }
  if (row.bodyStructure) visit(row.bodyStructure);
  const part = parts.find(node => node.type === "text/plain") ?? parts[0];
  if (!part) return { attachments, text: "" };
  const key = part.part || "1";
  const fetched = await client.fetchOne(row.uid, { bodyParts: [{ key, start: 0, maxLength: limit }] }, { uid: true });
  const bytes = fetched && fetched.bodyParts?.get(key);
  if (!bytes || bytes.length > limit) throw new Error("mail_part_unavailable");
  const charset = part.parameters?.charset;
  const encoding = part.encoding;
  const headers = [
    "Content-Type: " + part.type + (charset && /^[\w.-]+$/.test(charset) ? "; charset=" + charset : ""),
    "Content-Transfer-Encoding: " + (encoding && /^[\w-]+$/.test(encoding) ? encoding : "8bit"),
  ];
  const { simpleParser } = await import("mailparser");
  const parsed = await simpleParser(Buffer.concat([Buffer.from(headers.join("\r\n") + "\r\n\r\n"), bytes]), { skipTextToHtml: true });
  return { attachments, text: parsed.text ?? "" };
}

export class ImapReadPort implements MailReadPort {
  private readonly id: string;
  private readonly sent: string | null;
  private readonly login: () => Login | undefined;
  private readonly refused: () => void;
  private client?: ImapFlow;
  private closed = false;
  private resume?: () => void;
  private waiting = false;
  private timer?: NodeJS.Timeout;
  private queue = Promise.resolve();

  constructor(id: string, sent: string | null, login: () => Login | undefined, refused: () => void) {
    this.id = id;
    this.sent = sent;
    this.login = login;
    this.refused = refused;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.client?.close();
  }

  // Reads temporarily leave IDLE. Catch up on INBOX before waiting again on that same socket.
  watch(validity: string, next: number, save: (validity: string, next: number, arrival?: { from: string; more: number }, offline?: boolean) => void) {
    let delay = 5000;
    let lost = 0;
    const schedule = (ms = 0) => {
      if (this.closed || !this.resume) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(refresh, ms);
      this.timer.unref();
    };
    const retry = () => {
      if (this.closed) return;
      lost ||= Date.now();
      if (Date.now() - lost >= 600_000) {
        try { save(validity, next, undefined, true); } catch { /* retry on the next connection */ }
      }
      schedule(delay);
      delay = Math.min(delay * 2, 300_000);
    };
    const refresh = () => {
      void this.run(this.id, async client => {
        if (!client.capabilities.has("IDLE")) {
          this.resume = undefined;
          return;
        }
        const box = await client.mailboxOpen("INBOX", { readOnly: true });
        const epoch = String(box.uidValidity);
        const ceiling = box.uidNext;
        let arrival;
        if (epoch === validity && ceiling > next) {
          const hits = await client.search({ uid: next + ":*" }, { uid: true });
          if (!hits) throw new Error("mail_search_failed");
          const ids = hits.filter(uid => uid >= next && uid < ceiling);
          if (ids.length) {
            const rows = await client.fetchAll(ids.slice(-20), { envelope: true }, { uid: true });
            const from = rows.at(-1)?.envelope?.from?.[0]?.address;
            if (from) arrival = { from, more: ids.length - 1 };
          }
        }
        if (this.closed) return;
        save(epoch, ceiling, arrival);
        validity = epoch;
        next = ceiling;
        lost = 0;
        delay = 5000;
        const wake = () => schedule();
        client.once("exists", wake);
        void client.idle().then(result => {
          if (result === false || !client.usable) retry();
          else if (this.waiting) schedule();
        }, retry).finally(() => client.off("exists", wake));
      }, true).then(result => { if (result.kind !== "ok") retry(); }, retry);
    };
    this.resume = schedule;
    schedule();
  }

  private run<T>(id: string, read: (client: ImapFlow) => Promise<T>, watching = false): Promise<FluxOutcome<T>> {
    const deadline = Date.now() + 30_000;
    const task = this.queue.then(async (): Promise<FluxOutcome<T>> => {
      this.waiting = false;
      const remaining = deadline - Date.now();
      const failed = { kind: "uncertain", reason: "network", keyId: "local-mailbox" } as const;
      const timeout = { ...failed, reason: "timeout" } as const;
      if (remaining <= 0) return timeout;
      let expired = false;
      const timer = setTimeout(() => { expired = true; this.client?.close(); }, remaining);
      try {
        const login = this.login();
        if (this.closed || id !== this.id || !login) return failed;
        if (!this.client?.usable) {
          const client = await imapClient(login.config, login.password);
          if (expired || this.closed) return expired ? timeout : failed;
          this.client = client;
          await client.connect();
        }
        if (!this.client.secureConnection || this.closed) return failed;
        const body = await read(this.client);
        if (expired) return timeout;
        if (this.closed) return failed;
        return { kind: "ok", status: 200, body, keyId: "local-mailbox" };
      } catch (error) {
        this.client?.close();
        if (!this.closed && (error as { authenticationFailed?: boolean })?.authenticationFailed) {
          this.close();
          this.refused();
          return { ...failed, reason: "no_credential" };
        }
        // only the server's own answer (no such message in the folder, or an id from another folder state) says the email is gone
        if (!expired && ["missing_mail", "stale_mail"].includes((error as Error)?.message)) return { kind: "refused", status: 404, code: "message_not_found", message: "", error: { error: "message_not_found", message: "", fields: {} }, keyId: "local-mailbox" };
        return expired ? timeout : failed;
      } finally {
        clearTimeout(timer);
        this.waiting = watching;
        if (!watching) this.resume?.();
      }
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  private async open(client: ImapFlow, sent: boolean) {
    const path = sent ? this.sent : "INBOX";
    if (!path) throw new Error("missing_folder");
    const box = await client.mailboxOpen(path, { readOnly: true });
    const prefix = this.id + (sent ? ".s." : ".i.") + box.uidValidity + ".";
    return { prefix, count: box.exists };
  }

  private async locate(client: ImapFlow, id: string, thread = false) {
    const sent = id.startsWith(this.id + ".s.");
    const { prefix } = await this.open(client, sent);
    const uid = id.slice(prefix.length);
    if (!id.startsWith(prefix) || !/^[1-9]\d{0,9}$/.test(uid) || Number(uid) > 4294967295) throw new Error("stale_mail");
    const row = await client.fetchOne(uid, {
      internalDate: true, envelope: !thread, bodyStructure: !thread,
      headers: thread ? ["References", "In-Reply-To", "Message-ID"] : false,
    }, { uid: true });
    if (!row || row.uid !== Number(uid)) throw new Error("missing_mail");
    return { row, prefix, sent };
  }

  listMessages(_ref: CredentialRef, id: string, query: Query = {}) {
    return this.run(id, async client => {
      const limit = Math.min(query.limit ?? 10, 25);
      const sent = query.direction === "outbound";
      if (sent && !this.sent) return { data: [] };
      if (query.thread_id) return { data: await this.thread(client, query.thread_id, query) };
      const { count, prefix } = await this.open(client, sent);
      if (!count) return { data: [] };
      const since = query.since ? Date.parse(query.since) : NaN;
      if (Number.isNaN(since)) {
        const rows = await client.fetchAll(Math.max(1, count - limit + 1) + ":" + count, { envelope: true, internalDate: true });
        return { data: rows.reverse().map(row => summary(row, prefix, sent)) };
      }
      // Imports can give older messages higher sequence numbers. Filter and rank by date before the limit.
      const hits = await client.search({ since: new Date(since - 86_400_000) }, { uid: true });
      if (!hits) throw new Error("mail_search_failed");
      const selected: { uid: number; time: number }[] = [];
      for (let i = 0; i < hits.length; i += 100) {
        for (const row of await client.fetchAll(hits.slice(i, i + 100), { internalDate: true }, { uid: true })) {
          const time = new Date(row.internalDate || 0).getTime();
          if (time < since) continue;
          selected.push({ uid: row.uid, time });
          selected.sort((a, b) => b.time - a.time || b.uid - a.uid);
          if (selected.length > limit) selected.pop();
        }
      }
      if (!selected.length) return { data: [] };
      const rows = await client.fetchAll(selected.map(item => item.uid), { envelope: true, internalDate: true }, { uid: true });
      const data = rows.map(row => summary(row, prefix, sent));
      return { data: data.sort((a, b) => Date.parse(b.received_at!) - Date.parse(a.received_at!)) };
    });
  }

  async append(raw: Buffer) {
    if (!this.sent) return false;
    const result = await this.run(this.id, client => client.append(this.sent!, raw, ["\\Seen"]));
    return result.kind === "ok" && !!result.body;
  }

  getMessage(_ref: CredentialRef, id: string, messageId: string) {
    return this.run(id, async client => {
      const { row, prefix, sent } = await this.locate(client, messageId);
      return { ...summary(row, prefix, sent), messageId: row.envelope?.messageId, ...await content(client, row, byteLimit) };
    });
  }

  getThread(_ref: CredentialRef, id: string, threadId: string) {
    return this.run(id, async client => ({ messages: await this.thread(client, threadId) }));
  }

  private async thread(client: ImapFlow, id: string, query?: Query) {
    const anchor = await this.locate(client, id, true);
    // In-Reply-To names the immediate parent. References starts with the conversation root.
    const refs = anchor.row.headers?.toString("ascii").replace(/\r?\n[ \t]+/g, " ");
    const root = refs?.match(/^References:[ \t]*(<[^<>\s]+>)/im)?.[1]
      ?? refs?.match(/^In-Reply-To:[ \t]*(<[^<>\s]+>)/im)?.[1]
      ?? refs?.match(/^Message-ID:[ \t]*(<[^<>\s]+>)/im)?.[1];
    const limit = Math.min(query?.limit ?? 20, 20);
    const perMessage = Math.floor((byteLimit - (anchor.row.headers?.length ?? 0)) / limit);
    if (!query && perMessage < 1) throw new Error("mail_header_too_large");
    // Compare dates across both folders before spending the thread's envelope and body budget.
    const selected: { sent: boolean; prefix: string; uid: number; time: number }[] = [];
    for (const sent of [anchor.sent, !anchor.sent]) {
      if (sent && !this.sent || query?.direction && (query.direction === "outbound") !== sent) continue;
      const { prefix } = await this.open(client, sent);
      if (sent === anchor.sent && prefix !== anchor.prefix) throw new Error("stale_mail");
      const consider = (row: FetchMessageObject) => {
        selected.push({ sent, prefix, uid: row.uid, time: new Date(row.internalDate || 0).getTime() });
        selected.sort((a, b) => b.time - a.time || b.uid - a.uid);
        if (selected.length > limit) selected.pop();
      };
      if (sent === anchor.sent) consider(anchor.row);
      if (root && /^[\x21-\x7e]{1,998}$/.test(root)) {
        const search: SearchObject = { or: [{ header: { "Message-ID": root } }, { header: { References: root } }] };
        const hits = await client.search(search, { uid: true });
        if (!hits) throw new Error("mail_search_failed");
        // Imports can give older messages higher UIDs. Rank dates in batches before fetching envelopes.
        for (let i = 0; i < hits.length; i += 100) {
          const ids = hits.slice(i, i + 100).filter(uid => prefix + uid !== id);
          if (!ids.length) continue;
          for (const row of await client.fetchAll(ids, { internalDate: true }, { uid: true })) consider(row);
        }
      }
    }
    const messages = [];
    for (const sent of [false, true]) {
      const group = selected.filter(item => item.sent === sent);
      if (!group.length) continue;
      const { prefix } = await this.open(client, sent);
      if (prefix !== group[0]!.prefix) throw new Error("stale_mail");
      const ids = group.map(item => item.uid);
      const rows = await client.fetchAll(ids, { envelope: true, internalDate: true, bodyStructure: !query }, { uid: true });
      for (const row of rows) {
        const item = summary(row, prefix, sent);
        if (query?.since && Date.parse(item.received_at!) < Date.parse(query.since)) continue;
        messages.push(query ? item : { ...item, ...await content(client, row, perMessage) });
      }
    }
    messages.sort((a, b) => Date.parse(a.received_at!) - Date.parse(b.received_at!));
    return query ? messages.reverse() : messages;
  }
}
