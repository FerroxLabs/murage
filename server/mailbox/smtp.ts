// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { EmailDraft } from "../email/canonical.ts";
import type { SendRow } from "../email/email-store.ts";
import { outgoing } from "./verify.ts";

export async function deliver(config: Parameters<typeof outgoing>[0], password: string, row: SendRow, draft: EmailDraft, commit: () => boolean): Promise<{ code: string; address?: string; raw?: Buffer }> {
  const { default: MailComposer } = await import("nodemailer/lib/mail-composer");
  const from = config.address;
  const recipients = [...new Set([...draft.to, ...draft.cc])];
  // One plain address per SMTP command: no spaces, brackets or line breaks can reach the wire.
  if (!recipients.length || recipients.some(address => !/^[^\s<>()[\],;:"\\@]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(address))) return { code: "mailbox_address" };
  const raw = await new MailComposer({
    from, to: draft.to, cc: draft.cc, subject: draft.subject, text: draft.text,
    messageId: row.messageId!, date: new Date(row.createdAt),
    ...(draft.replyTo ? { inReplyTo: draft.replyTo, references: draft.replyTo } : {}),
    attachments: draft.attachments.map(file => ({ filename: file.name, contentType: file.contentType, content: Buffer.from(file.bytes) })),
    disableFileAccess: true, disableUrlAccess: true,
  }).compile().build();
  let marked = false;
  const result = await outgoing(config, password, async smtp => {
    // The high-level send issues DATA even after a partial refusal. Use the pinned reply queue.
    const wire = smtp as unknown as { _responseActions: ((reply: string) => void)[]; _sendCommand(line: string): void };
    const command = (line: string) => new Promise<number>(resolve => {
      wire._responseActions.push(reply => resolve(Number(reply.slice(0, 3))));
      wire._sendCommand(line);
    });
    const sender = await command("MAIL FROM:<" + from + ">");
    if (sender !== 250) return { code: sender >= 400 && sender < 500 ? "retry" : "mailbox_refused" };
    for (const address of recipients) {
      const status = await command("RCPT TO:<" + address + ">");
      if (![250, 251, 252].includes(status)) {
        return { code: status >= 400 && status < 500 ? "retry" : "mailbox_recipient", address };
      }
    }
    if (!commit()) return { code: "cancelled" };
    marked = true;
    const ready = await command("DATA");
    if (ready !== 354) return { code: ready >= 400 ? "mailbox_refused" : "mailbox_maybe_sent" };
    const body = raw.toString("utf8").replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    const final = await command(body + (body.endsWith("\r\n") ? "." : "\r\n."));
    return final === 250 ? { code: "sent", raw } : { code: final >= 400 ? "mailbox_refused" : "mailbox_maybe_sent" };
  });
  if (result && typeof result !== "string") return result;
  return { code: marked ? "mailbox_maybe_sent" : result === "unreachable" ? "retry" : result ?? "mailbox_refused" };
}
