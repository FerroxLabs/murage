// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What moving from Baileys 7.0.0-rc14 (Murage 1.0.26) to 7.3.0 must keep true. The installed library is imported here;
// nothing reaches WhatsApp. testing/pairing-1026 holds two pairing folders RECORDED with 1.0.26's auth store over rc14
// (phone code and QR), because the old library is not installed beside the new one. Every key in them was generated for
// the recording; no account or phone exists. expected.json holds what a peer on rc14 sent afterwards.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as baileys from "baileys";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { Bridge, type BaileysLib } from "./bridge.ts";
import { useEncryptedAuthState } from "./core/auth-store.ts";
import type { ChildMessage } from "./core/protocol.ts";
import { FAKE_LID, FAKE_PN, makeFakeLib, type FakeLib } from "./testing/fake-baileys.ts";

const KEY = "ab".repeat(32);
const SELF_CHAT = "15550001111@s.whatsapp.net";
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "testing", "pairing-1026");
const METHODS = ["code", "qr"] as const;
const silent = { level: "silent", child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
const library = baileys as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let roots: string[] = [];
let bridges: Bridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.map((bridge) => bridge.stop().catch(() => undefined)));
  bridges = [];
  for (const root of roots) removeTempDirSync(root);
  roots = [];
});

const tempRoot = (): string => { const root = mkdtempSync(join(tmpdir(), "murage-wa-upgrade-")); roots.push(root); return root; };

async function start(root: string, lib: BaileysLib, extra: Record<string, unknown> = {}): Promise<{ bridge: Bridge; out: ChildMessage[]; states: () => string[] }> {
  const out: ChildMessage[] = [];
  const bridge = new Bridge({ lib, send: (message) => { out.push(message); }, random: () => 0 });
  bridges.push(bridge);
  await bridge.handle({ kind: "init", v: 1, connectionId: "c1", dataDir: root, authKeyHex: KEY, mode: "self-chat", appVersion: "0.0.0", ...extra });
  return { bridge, out, states: () => out.flatMap((m) => (m.kind === "connection" ? [m.state] : [])) };
}

/** A data folder as 1.0.26 left it: the recorded credentials and an outbound journal with nothing in it. */
async function dataFolderFrom1026(method: (typeof METHODS)[number]): Promise<string> {
  const root = tempRoot();
  const first = await start(root, makeFakeLib().lib);
  await first.bridge.stop();
  cpSync(join(FIXTURES, method, "auth"), join(root, "auth"), { recursive: true });
  return root;
}

describe("a pairing made with 1.0.26", () => {
  // 7.3.0 asks WhatsApp for its media host before it reports the connection open, so opening can take up to a query
  // timeout (60 s). "idle" reads as "Not linked" with a Link button; the service says "Checking WhatsApp" until told.
  it("is not reported as unlinked while the connection is still opening", async () => {
    const root = await dataFolderFrom1026("code");
    const fake = makeFakeLib();
    const { states } = await start(root, fake.lib, { bound: { pn: SELF_CHAT } });
    expect(fake.sockets).toHaveLength(1);
    expect(states()).toEqual([]);
    fake.last().open();
    await vi.waitFor(() => expect(states()).toEqual(["connected"]));
  });

  it.each(METHODS)("paired by %s: 7.3.0 reads its sessions and sender keys and adds no new kind of record", async (method) => {
    const root = tempRoot();
    const dir = join(root, "auth");
    cpSync(join(FIXTURES, method, "auth"), dir, { recursive: true });
    const expected = JSON.parse(readFileSync(join(FIXTURES, method, "expected.json"), "utf8"));
    const kinds = (): string[] => [...new Set(readdirSync(dir).map((name) => name.replace(/-(?:\d|AAAA).*\.bin$/, "")))].sort();
    const before = kinds();

    const auth = await useEncryptedAuthState(dir, Buffer.from(KEY, "hex"), { initCreds: () => library.initAuthCreds() });
    const creds = auth.state.creds as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(auth.hadCreds).toBe(true);
    expect(Buffer.from(library.encodeSignedDeviceIdentity(creds.account, true)).toString("base64")).toBe(expected.deviceIdentity);
    const keys = library.addTransactionCapability(auth.state.keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 });
    const signal = library.DEFAULT_CONNECTION_CONFIG.makeSignalRepository({ creds, keys }, silent);
    const bytes = (text: string) => Buffer.from(text, "base64");
    expect(Buffer.from(await signal.decryptMessage({ jid: expected.peer, type: expected.second.type, ciphertext: bytes(expected.second.ciphertext) })).toString()).toBe("second");
    expect((await signal.encryptMessage({ jid: expected.peer, data: Buffer.from("reply") })).ciphertext.length).toBeGreaterThan(0);
    expect(Buffer.from(await signal.decryptGroupMessage({ group: expected.group, authorJid: expected.peer, msg: bytes(expected.groupSecond) })).toString()).toBe("group second");
    await auth.saveCreds();
    await auth.flush();
    expect(kinds()).toEqual(before);
  });

  // 7.3.0 reports a refused connection and WhatsApp's own verdict in the same field; only the first carries an Error.
  it.each([
    ["the connection is refused at login", "CB:failure", { tag: "failure", attrs: { reason: "401" } }],
    ["the phone removes this device", "CB:stream:error", { tag: "stream:error", attrs: {}, content: [{ tag: "conflict", attrs: { type: "device_removed" } }] }],
    ["the stream says logged out", "CB:stream:error", { tag: "stream:error", attrs: { code: "401" } }],
  ])("a real logout still clears the pairing: %s", async (_name, event, node) => {
    const root = await dataFolderFrom1026("code");
    const http = createServer();
    const server = new WebSocketServer({ server: http });
    await new Promise<void>((done) => { http.listen(0, "127.0.0.1", done); });
    const waWebSocketUrl = `ws://127.0.0.1:${(http.address() as AddressInfo).port}/ws/chat`;
    let socket: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    let failure: { data?: unknown } | undefined;
    const lib = {
      ...library,
      fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
      makeWASocket: (config: Record<string, unknown>) => {
        socket = library.makeWASocket({ ...config, waWebSocketUrl });
        socket.ev.on("connection.update", (update: { lastDisconnect?: { error?: { data?: unknown } } }) => { failure = update.lastDisconnect?.error ?? failure; });
        return socket;
      },
    } as unknown as BaileysLib;
    try {
      const { states } = await start(root, lib, { bound: { pn: SELF_CHAT } });
      socket.ws.emit(event, node);
      await vi.waitFor(() => expect(states()).toContain("logged-out"), { timeout: 4_000 });
      expect(failure).toBeDefined();
      expect(failure!.data).not.toBeInstanceOf(Error);
      expect(existsSync(join(root, "auth")) ? readdirSync(join(root, "auth")) : []).toEqual([]);
    } finally {
      await Promise.all(bridges.map((bridge) => bridge.stop().catch(() => undefined)));
      for (const client of server.clients) client.terminate();
      await new Promise<void>((done) => { server.close(() => done()); });
      await new Promise<void>((done) => { http.close(() => done()); http.closeAllConnections(); });
    }
  });
});

// ---------------------------------------------------------------------------------------------

const secret = (n: number): Buffer => Buffer.alloc(32, n);
/** A message as the library hands it over: a protobuf object, serialised by its own toJSON. */
const received = (id: string, message: Record<string, unknown>): Record<string, unknown> => ({
  key: { remoteJid: SELF_CHAT, id, fromMe: true },
  message: library.proto.Message.fromObject(message),
  messageTimestamp: Math.floor(Date.now() / 1000),
});
const withSecret = (n: number, body: Record<string, unknown>): Record<string, unknown> => ({ ...body, messageContextInfo: { messageSecret: secret(n), botMessageSecret: secret(n + 100) } });

function messages(): { list: unknown[]; texts: string[] } {
  // The path that is new in 7.3.0: a scheduled message, sealed and revealed by the library's own two functions.
  const sealed = library.encryptScheduledMessage({ conversation: "scheduled" });
  const revealed = library.decryptConditionalRevealMessage(sealed.wrapped.conditionalRevealMessage, sealed.revealKey, secret(9));
  return {
    texts: ["scheduled", "vanishing", "once", "captioned", "answer"],
    list: [
      received("m-scheduled", revealed),
      received("m-ephemeral", { ephemeralMessage: { message: withSecret(1, { conversation: "vanishing" }) } }),
      received("m-viewonce", { viewOnceMessageV2: { message: withSecret(2, { imageMessage: { caption: "once", mimetype: "image/jpeg", mediaKey: Buffer.from("k") } }) } }),
      received("m-document", { documentWithCaptionMessage: { message: withSecret(3, { documentMessage: { caption: "captioned", mimetype: "text/plain", mediaKey: Buffer.from("k") } }) } }),
      received("m-quoted", withSecret(4, { extendedTextMessage: { text: "answer", contextInfo: { stanzaId: "q1", quotedMessage: withSecret(5, { editedMessage: { message: withSecret(6, { conversation: "edited" }) } }) } } })),
    ],
  };
}

const secretsOnDisk = (file: string): string[] => {
  const text = readFileSync(file, "utf8");
  return [
    ...["messageSecret", "botMessageSecret"].filter((name) => text.includes(name)),
    ...[1, 2, 3, 4, 5, 6, 9, 101, 102, 103, 104, 105, 106].map(secret).filter((value) => text.includes(value.toString("base64"))).map((value) => `bytes ${value[0]}`),
  ];
};

async function connect(root: string, fake: FakeLib): Promise<{ bridge: Bridge; out: ChildMessage[] }> {
  const running = await start(root, fake.lib);
  await running.bridge.handle({ kind: "link", method: "qr" });
  fake.last().open({ id: FAKE_PN, lid: FAKE_LID });
  await vi.waitFor(() => expect(running.states()).toContain("connected"));
  return running;
}
const inbound = (out: ChildMessage[]) => out.flatMap((m) => (m.kind === "inbound" ? [m] : []));

describe("per-message secrets and the ingress journal", () => {
  it("are never written, and text and media still replay after a restart", async () => {
    const root = tempRoot();
    const file = join(root, "ingress", "c1.ndjson");
    const { list, texts } = messages();
    expect(JSON.stringify(list[0])).toContain("messageSecret");

    const before = makeFakeLib();
    before.media.failure = new Error("offline");
    const first = await connect(root, before);
    before.last().upsert(list);
    // Written and synced, nothing acknowledged yet.
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(list.length);
    expect(secretsOnDisk(file)).toEqual([]);
    await first.bridge.stop();

    const after = makeFakeLib();
    const second = await connect(root, after);
    await vi.waitFor(() => expect(inbound(second.out)).toHaveLength(list.length));
    // Media rows wait for the connection, so their place in the order is not asserted.
    expect(inbound(second.out).map((m) => m.envelope.text).sort()).toEqual([...texts].sort());
    expect(inbound(second.out).filter((m) => m.envelope.media?.path).map((m) => m.envelope.messageId).sort()).toEqual(["m-document", "m-viewonce"]);
    expect(after.downloads).toHaveLength(2);
    expect(secretsOnDisk(file)).toEqual([]);
    for (const message of inbound(second.out)) await second.bridge.handle({ kind: "ack", seq: message.seq });
    expect(secretsOnDisk(file)).toEqual([]);
    await second.bridge.stop();

    await connect(root, makeFakeLib());
    expect(secretsOnDisk(file)).toEqual([]);
  });

  it("are removed from a journal an earlier version wrote, pending and finished rows alike", async () => {
    const root = tempRoot();
    const file = join(root, "ingress", "c1.ndjson");
    mkdirSync(dirname(file), { recursive: true });
    const now = Date.now();
    const row = (seq: number, id: string, n: number) => ({ seq, receivedAt: now, remoteJid: SELF_CHAT, id, done: false, ...(id === "waiting" ? { provenFor: SELF_CHAT } : {}), payload: { type: "notify", msg: received(id, withSecret(n, { conversation: id })) } });
    writeFileSync(file, `${[row(1, "finished", 1), row(2, "waiting", 2), row(3, "unproven", 3), { seq: 1, receivedAt: now, remoteJid: SELF_CHAT, id: "finished", done: true, doneAt: now }].map((line) => JSON.stringify(line)).join("\n")}\n`);
    expect(secretsOnDisk(file)).not.toEqual([]);

    const running = await connect(root, makeFakeLib());
    expect(secretsOnDisk(file)).toEqual([]);
    await vi.waitFor(() => expect(inbound(running.out).map((m) => m.envelope.text)).toEqual(["waiting"]));
    // The row nothing proves is kept aside, without its secrets too.
    const aside = join(root, "ingress", "c1.aside.ndjson");
    expect(readFileSync(aside, "utf8")).toContain("unproven");
    expect(secretsOnDisk(aside)).toEqual([]);
  });
});
