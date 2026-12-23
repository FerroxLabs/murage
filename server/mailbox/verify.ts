// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isIP } from "node:net";
import { z } from "zod";

const endpoint = z.object({
  host: z.string().max(253).refine(host => isIP(host) !== 0 || host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))),
  port: z.number().int().min(1).max(65535),
  security: z.enum(["tls", "starttls"]),
}).strict();

export const settings = z.object({
  address: z.string().email().max(254),
  username: z.string().min(1).max(320).regex(/^[^\0\r\n]+$/).optional(),
  preset: z.enum(["gmail", "icloud", "yahoo", "fastmail", "outlook", "other"]).default("other"),
  imap: endpoint, smtp: endpoint,
}).strict();

export const savedSettings = settings.extend({ idle: z.boolean().optional() });
type Settings = z.infer<typeof settings>;
type Failure = "password_refused" | "unsupported_auth" | "starttls_required" | "certificate" | "imap_disabled" | "unreachable";
type Checked = { idle: boolean; sentPath: string | null; validity: string; next: number };

function failure(error: unknown): Failure {
  const err = error as { code?: string; originalCode?: string; tlsFailed?: boolean; authenticationFailed?: boolean };
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(err?.originalCode ?? err?.code ?? "")) return "certificate";
  if (err?.tlsFailed || err?.code === "ETLS") return "starttls_required";
  if (err?.authenticationFailed || err?.code === "EAUTH") return "password_refused";
  return "unreachable";
}

const limit = 15_000;
const transport = ({ host, port, security }: Settings["imap"]) => ({
  host, port, secure: security === "tls", connectionTimeout: limit, greetingTimeout: limit, socketTimeout: limit,
  tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" as const }, logger: false as const,
});

export async function imapClient(config: Settings, password: string) {
  const { ImapFlow } = await import("imapflow");

  const client = new ImapFlow({
    ...transport(config.imap), socketTimeout: 26 * 60_000, maxIdleTime: 25 * 60_000,
    maxLiteralSize: 256 * 1024, doSTARTTLS: config.imap.security === "starttls",
    disableAutoIdle: true, disableCompression: true, disableAutoEnable: true,
    auth: { user: config.username ?? config.address, get pass(): string {
      const caps = client.capabilities;
      const unsupported = !caps.has("AUTH=PLAIN") && !caps.has("AUTH=LOGIN") &&
        (caps.has("LOGINDISABLED") || [...caps.keys()].some(method => method.startsWith("AUTH=")));
      if (unsupported || !client.secureConnection) throw new UnsupportedAuth();
      return password;
    } },
  });
  // The pinned client otherwise sends an identifying ID command before authentication.
  const dispatch = client as unknown as { commands: Map<string, unknown> };
  dispatch.commands = new Map(dispatch.commands).set("ID", async () => false);
  client.on("error", () => client.close());
  return client;
}

class UnsupportedAuth extends Error {}

async function incoming(config: Settings, password: string): Promise<Checked | Failure> {
  const client = await imapClient(config, password);
  const timer = setTimeout(() => client.close(), limit);
  try {
    await client.connect();
    if (!client.secureConnection) return "starttls_required";
    const inbox = await client.mailboxOpen("INBOX", { readOnly: true });
    const sent = (await client.list()).find(folder => folder.specialUse === "\\Sent");
    return { idle: client.capabilities.has("IDLE"), sentPath: sent?.path ?? null, validity: String(inbox.uidValidity), next: inbox.uidNext };
  } catch (error) {
    if (error instanceof UnsupportedAuth) return "unsupported_auth";
    if (client.authenticated && (error as { responseStatus?: string })?.responseStatus === "NO") return "imap_disabled";
    return failure(error);
  } finally { clearTimeout(timer); client.close(); }
}

type Connection = import("nodemailer/lib/smtp-connection").default;
export async function outgoing<T = null>(config: Settings, password: string, send?: (smtp: Connection) => Promise<T>): Promise<Failure | T | null> {
  const { default: SMTPConnection } = await import("nodemailer/lib/smtp-connection");
  const smtp = new SMTPConnection({
    ...transport(config.smtp), requireTLS: config.smtp.security === "starttls", name: "[127.0.0.1]",
  });
  try {
    return await new Promise<Failure | T | null>(resolve => {
      const timer = setTimeout(() => finish("unreachable"), limit);
      let done = false;
      const finish = (result: Failure | T | null) => { done = true; clearTimeout(timer); resolve(result); };
      smtp.on("error", error => finish(failure(error)));
      smtp.once("end", () => finish("unreachable"));
      smtp.once("connect", () => {
        if (!smtp.secure) return finish("starttls_required");
        const methods = (smtp as unknown as { _supportedAuth: string[] })._supportedAuth;
        const method = methods.find(name => name === "PLAIN" || name === "LOGIN");
        if (!method) return finish("unsupported_auth");
        smtp.login({ method, user: config.username ?? config.address, pass: password }, error => {
          if (done) return;
          if (error || !send) return finish(error ? failure(error) : null);
          clearTimeout(timer);
          send(smtp).then(finish, () => finish("unreachable"));
        });
      });
      smtp.connect();
    });
  } finally { smtp.close(); }
}

export async function verifyMailbox(config: Settings, password: string) {
  const imap = await incoming(config, password);
  if (typeof imap === "string") return { code: imap, server: "imap" } as const;
  const smtp = await outgoing(config, password);
  if (smtp) return { code: smtp, server: "smtp" } as const;
  return imap;
}
