// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createSecureContext, TLSSocket } from "node:tls";
import { safeWipeSync } from "../../testing/safe-wipe.mjs";

export function identity(ip = "127.0.0.1") {
  const dir = mkdtempSync(join(tmpdir(), "mail-account-"));
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=mail.example.test", "-addext", "subjectAltName=IP:" + ip, "-out", cert, "-keyout", key], { stdio: "pipe" });
    return { cert: readFileSync(cert, "utf8"), key: readFileSync(key) };
  } finally { safeWipeSync(dir); }
}

export async function endpoint(protocol: "imap" | "smtp", pair: ReturnType<typeof identity>, security: "tls" | "starttls" = "tls") {
  const imap = protocol === "imap";
  const secureContext = createSecureContext(pair);
  const sockets = new Set<Socket>();
  const waiting = new Map<Socket, () => void>();
  const record = { letters: [] as string[], copies: [] as string[], accept: undefined as ((raw: string) => Promise<void>) | undefined, received: "", release: undefined as (() => void) | undefined, idle: false, renewals: 0, mode: "ok", messages: 2, validity: 1, bytes: 0, envelopes: 0, connections: 0, page: "<b>Copy body</b>", plain: [] as string[], secured: [] as string[], echoes: 0 };
  const server = createServer(socket => {
    record.connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let sent = false;
    function serve(stream: Socket, encrypted: boolean, greet: boolean) {
      stream.on("close", () => waiting.delete(stream));
      stream.on("error", () => stream.destroy());
      if (greet) stream.write(imap ? "* OK IMAP\r\n" : "220 ESMTP\r\n");
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET") throw error;
        lines.close();
      });
      let data: string[] | undefined;
      let append: { tag: string; size: number; body: string } | undefined;
      lines.on("line", line => {
        (encrypted ? record.secured : record.plain).push(line);
        const [tag, cmd] = line.split(" ");
        const verb = imap ? cmd : tag;
        const reply = (value: string) => stream.write(value + "\r\n");
        const done = (what: string) => reply(tag + " OK " + what);
        const auth = record.mode === "cram" ? "CRAM-MD5" : "PLAIN";
        const upgrade = !encrypted && record.mode !== "no_tls";
        if (data) {
          if (line !== ".") { data.push(line.replace(/^\.\./, ".")); return; }
          record.letters.push(data.join("\r\n"));
          data = undefined;
          if (record.mode === "denied") { record.release = () => reply("554 refused"); return; }
          if (record.mode === "lost") return stream.destroy();
          if (record.mode === "hold") { record.release = () => reply("250 accepted"); return; }
          if (record.accept) return void record.accept(record.letters.at(-1)!).then(() => reply("250 accepted"), () => reply("554 failed"));
          return reply("250 accepted");
        }
        if (append) {
          if (Buffer.byteLength(append.body) < append.size) { append.body += line + "\r\n"; return; }
          record.copies.push(append.body);
          reply(append.tag + " OK appended");
          append = undefined;
          return;
        }
        if (verb === "APPEND") {
          if (record.mode === "full") return reply(tag + " NO full");
          append = { tag, size: Number(/\{(\d+)\}/.exec(line)?.[1]), body: "" };
          return reply("+ ready");
        }
        if (verb === "MAIL") return reply(record.mode === "busy" ? "451 busy" : "250 sender");
        if (verb === "RCPT") {
          if (record.mode === "before") { record.release = () => reply("250 accepted"); return; }
          return reply(line.includes("refused@") ? "550 refused" : "250 recipient");
        }
        if (verb === "DATA") {
          if (record.mode === "blocked") { record.release = () => reply("554 refused"); return; }
          data = [];
          if (record.mode === "commit") { record.release = () => reply("354 continue"); return; }
          return reply("354 continue");
        }
        if (verb === "IDLE" && record.idle) {
          waiting.set(stream, () => { waiting.delete(stream); done("idle"); });
          record.renewals++;
          return reply("+ idling");
        }
        if (line === "DONE") return waiting.get(stream)?.();
        if (verb === "STARTTLS") {
          if (!upgrade) return reply(imap ? tag + " NO disabled" : "454 unavailable");
          reply(imap ? tag + " OK upgrade" : "220 upgrade");
          lines.close();
          serve(new TLSSocket(socket, { isServer: true, secureContext }), true, false);
        } else if (verb === "EHLO") {
          reply("250-server\r\n" + (upgrade ? "250-STARTTLS\r\n" : "") + "250 AUTH " + auth);
        } else if (verb === "CAPABILITY") {
          reply("* CAPABILITY IMAP4rev1 NAMESPACE SPECIAL-USE " + (record.idle ? "IDLE " : "") + (upgrade ? "STARTTLS " : "") + (record.mode === "cram" ? "AUTH=CRAM-MD5" : record.mode === "oauth" ? "AUTH=XOAUTH2 LOGINDISABLED" : ""));
          done("capability");
        } else if (verb === "LOGIN" || verb === "AUTH") {
          if (record.mode === "reject") {
            record.echoes++;
            return reply((imap ? tag + " NO [AUTHENTICATIONFAILED] " : "535 ") + line);
          }
          reply(imap ? tag + " OK login" : "235 authenticated");
        } else if (verb === "NAMESPACE") {
          reply('* NAMESPACE (("" "/")) NIL NIL'); done("namespace");
        } else if (verb === "LIST") {
          reply('* LIST (\\HasNoChildren) "/" "INBOX"');
          if (record.mode !== "no_sent") reply('* LIST (\\Sent) "/" "OutboxCopy"');
          done("list");
        } else if (verb === "EXAMINE") {
          if (record.mode === "closed") return reply(tag + " NO mailbox unavailable");
          sent = line.includes("OutboxCopy");
          reply(`* FLAGS (\\Seen)\r\n* ${record.messages} EXISTS\r\n* OK [UIDVALIDITY ${record.validity}] valid\r\n* OK [UIDNEXT ${record.messages + 1}] next`);
          done("[READ-ONLY] open");
        } else if (verb === "UID" && line.includes(" SEARCH ")) {
          const from = /UID (\d+):\*/.exec(line);
          const root = line.includes("<note1@example.test>");
          const parent = line.includes("<note2@example.test>");
          const since = line.includes(" SINCE ");
          const matches = since ? Array.from({ length: record.messages }, (_, i) => i + 1).join(" ") : from ? Array.from({ length: Math.max(0, record.messages - Number(from[1]) + 1) }, (_, i) => Number(from[1]) + i).join(" ") :
            root && record.mode === "imported" ? Array.from({ length: 25 }, (_, i) => i + (sent ? 2 : 1)).join(" ") :
            sent ? (root || parent ? "2" : "") : root ? (record.mode === "wide" ? "1 2 3 4 5 6 7 8 9 10" : "1 1000") : parent ? "1000" : "";
          reply("* SEARCH " + matches); done("search");
        } else if (imap && line.includes(" FETCH ")) {
          const range = line.split(" FETCH ")[1]!.split(" ")[0]!;
          const [first, last] = range.split(":").map(Number);
          const ids = last ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : range.split(",").map(Number);
          if (record.mode === "stall") return;
          if (record.mode === "gone") return done("empty");
          for (const id of ids) {
            const fields = ["UID " + id];
            if (line.includes("ENVELOPE")) {
              record.envelopes++;
              const parent = sent ? 1 : id === 1000 ? 2 : 0;
              const replyTo = parent ? `"<note${parent}@example.test>"` : "NIL";
              fields.push(`ENVELOPE (NIL "${sent ? "Copy" : "Letter"} ${id}" ((NIL NIL "writer" "example.test")) NIL NIL NIL NIL NIL ${replyTo} "<note${id}@example.test>")`);
            }
            if (line.includes("INTERNALDATE")) {
              const seconds = record.mode === "imported" ? (sent ? (id === 3 ? 58 : 2 * id + 1) : (id === 2 ? 59 : 2 * id)) :
                record.mode === "wide" ? (sent ? 11 : id % 60) : 0;
              fields.push(`INTERNALDATE "10-Dec-2026 10:00:${String(seconds).padStart(2, "0")} +0000"`);
            }
            if (line.includes("BODYSTRUCTURE")) {
              fields.push(sent ? 'BODYSTRUCTURE ("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "BASE64" 20 1)' :
                'BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 41943040 1)("TEXT" "PLAIN" NIL NIL NIL "7BIT" 81 1 NIL ("ATTACHMENT" ("FILENAME" "notes.txt"))) "MIXED")');
            }
            const part = /BODY(?:\.PEEK)?\[([^\]]*)\](?:<0\.(\d+)>)?/.exec(line);
            if (part?.[1].startsWith("HEADER.FIELDS")) {
              const header = [
                /References/i.test(part[1]) && id === 1000 && "References: <note1@example.test>\r\n <note2@example.test>\r\n",
                /In-Reply-To/i.test(part[1]) && (sent || id === 1000) && `In-Reply-To: <note${sent ? 1 : 2}@example.test>\r\n`,
                /Message-ID/i.test(part[1]) && `Message-ID: <note${id}@example.test>\r\n`,
                "\r\n",
              ].filter(Boolean).join("");
              record.bytes += Buffer.byteLength(header);
              fields.push(`BODY[${part[1].toUpperCase()}] {${Buffer.byteLength(header)}}\r\n${header}`);
            } else if (part) {
              const amount = Math.min(Number(part[2] ?? 41943040), 41943040);
              const text = part[1] !== "1" ? "private attachment" : sent ? Buffer.from(record.page).toString("base64").slice(0, amount)
                : record.received || "Outside request".padEnd(amount, "x");
              record.bytes += Buffer.byteLength(text);
              fields.push(`BODY[${part[1]}]<0> {${Buffer.byteLength(text)}}\r\n${text}`);
            }
            reply(`* ${id} FETCH (${fields.join(" ")})`);
          }
          done("fetch");
        } else if (verb === "LSUB") done("lsub");
        else if (verb === "LOGOUT" || verb === "QUIT") stream.end(imap ? "* BYE done\r\n" + tag + " OK logout\r\n" : "221 goodbye\r\n");
        else reply(imap ? tag + " BAD unknown" : "500 unknown");
      });
    }
    serve(security === "tls" ? new TLSSocket(socket, { isServer: true, secureContext }) : socket, security === "tls", true);
  });
  const host = "127.0.0.1";
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing port");
  return { record,
    idleCount: () => waiting.size,
    renew() { for (const finish of [...waiting.values()]) finish(); },
    deliver(n: number) {
      record.messages += n;
      for (const stream of waiting.keys()) stream.write("* " + record.messages + " EXISTS\r\n");
    },
    drop() { waiting.clear(); for (const socket of sockets) socket.destroy(); }, settings: { host, port: address.port, security }, close() {
    for (const socket of sockets) socket.destroy();
    server.close();
  } };
}

// The verification process uses the real private-port protocol and shell document functions.
// A throwaway cipher stands in for OS safeStorage in the offline Linux runner.
export function shell(certs: string[], writable = true) {
  return `
    const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { EventEmitter } = await import("node:events");
    const { createCipheriv, createDecipheriv, randomBytes } = await import("node:crypto");
    const tls = await import("node:tls");
    tls.setDefaultCACertificates(${JSON.stringify(certs)});
    const file = name => join(process.env.MURAGE_DATA_DIR, name);
    const path = file("credentials.bin");
    const { DatabaseSync } = await import("node:sqlite");
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql, ...args) {
      if (sql.includes("name='email_event_cursor'")) setImmediate(() => writeFileSync(file("email-boot"), String(process.pid)));
      return prepare.call(this, sql, ...args);
    };
    const shell = await import(${JSON.stringify(new URL("../../../electron/email-secrets.mjs", import.meta.url).href)});
    const key = Buffer.from("${randomBytes(32).toString("hex")}", "hex");
    function decrypt(buf) {
      const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0,12));
      decipher.setAuthTag(buf.subarray(12,28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString();
    }
    const current = () => existsSync(path) ? JSON.parse(decrypt(readFileSync(path))) : {};
    const initial = !existsSync(file("locked")) && shell.emailSecretsEnv(current());
    if (initial) process.env.MURAGE_EMAIL_SECRETS = initial;
    process.env.MURAGE_MAILBOX_STORAGE = "${writable ? "ok" : "unavailable"}";
    process.env.MURAGE_CREDENTIAL_STORE = "${writable ? "ok" : "unavailable"}";
    if (existsSync(file("locked"))) {
      process.env.MURAGE_MAILBOX_STORAGE = "unavailable";
      process.env.MURAGE_CREDENTIAL_STORE = "unavailable";
    }
    const port = process.parentPort = new EventEmitter();
    port.postMessage = async message => {
      if (message.type === "murage:desktop-secret") {
        process.on("message", data => { if (data === "fixture-desktop") process.send(message); });
      }
      if (!shell.isEmailSecretsSave(message)) return;
      if (!existsSync(file("drop"))) {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const doc = shell.withEmailSecrets(current(), message.doc);
        const body = Buffer.concat([cipher.update(JSON.stringify(doc)), cipher.final()]);
        writeFileSync(path, Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600 });
      }
      const ack = await shell.ackFromDisk({ readFile: () => readFileSync(path), decrypt }, message);
      writeFileSync(file("ack"), JSON.stringify(ack.mailboxes ?? {}));
      port.emit("message", { data: ack });
    };
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.protocol !== "https:") return original(input, init);
      if (url.pathname.includes("email") || url.pathname.includes("bot-keys")) writeFileSync(file("flux"), "request");
      return new Response("{}", {status:404});
    };
  `;
}
