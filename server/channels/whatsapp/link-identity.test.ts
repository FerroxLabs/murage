// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which phone a saved link and a stored message belong to, in every order a link can end and come back. The service,
// transport, host and bridge are the real ones; only the process boundary and the library are stand-ins.
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelRuns } from "../durable-delivery.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { runBridgeProcess, type ProcessLike } from "./bridge.ts";
import { useEncryptedAuthState } from "./core/auth-store.ts";
import { WhatsAppService, type WhatsAppSettings } from "./service.ts";
import { makeFakeLib, textMessage, voiceNote, type FakeLib, type FakeSocket } from "./testing/fake-baileys.ts";
import { BridgeTransport } from "./transport.ts";
import { wipeWhatsAppData } from "./wipe.ts";

const KEY = "ef".repeat(32);
const OWNER = "15550001111@s.whatsapp.net";
const RIGHT = { id: "15550001111:7@s.whatsapp.net", lid: "99887766:7@lid" };
const OTHER = { id: "15559998888:3@s.whatsapp.net", lid: "5551212:3@lid" };
const GROUP = "120363000000000001@g.us";
const METHODS = ["qr", "code"] as const;
type Method = (typeof METHODS)[number];
type Phone = { id: string; lid?: string };

const roots: string[] = [], services: WhatsAppService[] = [];
afterEach(async () => { for (const s of services.splice(0)) await s.stop().catch(() => undefined); for (const r of roots.splice(0)) removeTempDirSync(r); });

interface Home { service: WhatsAppService; fake: FakeLib; ran: string[]; dir: string; settings: WhatsAppSettings; wipe: { run: typeof wipeWhatsAppData }; /** The bridge process ends; the host starts another. */ dropChild: () => void }
const tempDir = (): string => { const dir = mkdtempSync(join(tmpdir(), "murage-wa-identity-")); roots.push(dir); return dir; };

function home(dir = tempDir()): Home {
  const fake = makeFakeLib(), ran: string[] = [], wipe = { run: wipeWhatsAppData };
  const settings: WhatsAppSettings = { mode: "self-chat", allowFrom: [], groups: { policy: "disabled", allow: [], senders: "members" }, readReceipts: false, quoteReplies: "off" };
  let dropChild = (): void => undefined;
  const fork = (): ChildProcess => {
    const child = Object.assign(new EventEmitter(), { connected: true, pid: 7, exitCode: null as number | null, signalCode: null, kill: () => true });
    const proc = Object.assign(new EventEmitter(), {
      send: (message: unknown) => child.emit("message", structuredClone(message)),
      exit: (code = 0) => { child.exitCode = code; child.connected = false; child.emit("exit", code, null); },
    });
    dropChild = () => { proc.emit("disconnect"); setTimeout(() => { if (child.connected) proc.exit(1); }, 50); };
    void Promise.resolve().then(() => runBridgeProcess(proc as unknown as ProcessLike, fake.lib));
    return Object.assign(child, { send: (message: unknown) => proc.emit("message", structuredClone(message)) }) as unknown as ChildProcess;
  };
  const service = new WhatsAppService({
    dataDir: dir, chosen: { chiefBotId: "chief" }, settings: () => settings, authKey: { get: async () => KEY }, isCurrentChief: () => true,
    transport: c => new BridgeTransport({ connectionId: c.connectionId, dataDir: join(dir, "whatsapp"), mode: c.mode, appVersion: "0.0.0", getAuthKey: c.getAuthKey,
      initExtras: c.initExtras, options: c.bridgeOptions, script: "bridge.js", fork }),
    people: { linkContact: async i => ({ personId: "person-" + i.userId }) }, wipeData: (id, scope) => wipe.run(dir, id, scope), revokeRuns: async () => {}, addAllowFrom: () => {},
    runs: (): ChannelRuns => ({ enqueue: ({ deliveryId }) => { ran.push(deliveryId.split(":").at(-1)!); return { id: "run:" + deliveryId }; }, result: () => ({ status: "completed", output: "answer" }) }),
  });
  services.push(service);
  return { service, fake, ran, dir, settings, wipe, dropChild: () => dropChild() };
}

const connection = (dir: string) => JSON.parse(readFileSync(join(dir, "channels", "whatsapp", "connection.json"), "utf8"));
const ingress = (dir: string) => join(dir, "whatsapp", "ingress");
const journal = (dir: string) => join(ingress(dir), `${connection(dir).connectionId}.ndjson`);
const lines = (file: string): Array<{ seq: number; id: string; done: boolean }> => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []);
/** What 1.0.26 would run from this folder: it reads `<connection>.ndjson` alone and takes every row that has no done line. */
const waitingFor1026 = (dir: string) => { const all = lines(journal(dir)), done = new Set(all.filter(r => r.done).map(r => r.seq)); return all.filter(r => !done.has(r.seq)).map(r => r.id); };
/** Messages kept aside: every ingress file except the journal itself. */
const keptAside = (dir: string) => readdirSync(ingress(dir)).filter(name => join(ingress(dir), name) !== journal(dir)).flatMap(name => lines(join(ingress(dir), name)).map(r => r.id));
const authFiles = (dir: string) => { try { return readdirSync(join(dir, "whatsapp", "auth")); } catch { return []; } };
/** Long enough for a restored socket to open or a waiting message to run; used where nothing may happen. */
const settled = () => new Promise(resolve => setTimeout(resolve, 150));

/** The owner's note to self, as the phone that holds the number receives it. */
const own = (id: string, text = id) => textMessage({ id, chat: OWNER, fromMe: true, text });
/** Rows as 1.0.26 wrote them. The same bytes arise when another phone writes to the owner's number, so nothing tells them apart. */
function writeOld(dir: string, ids: string[]): void {
  mkdirSync(ingress(dir), { recursive: true });
  const seq = Math.max(0, ...lines(journal(dir)).map(r => r.seq));
  writeFileSync(journal(dir), ids.map((id, i) => JSON.stringify({ seq: seq + i + 1, receivedAt: Date.now(), remoteJid: OWNER, id, done: false, payload: { type: "notify", msg: own(id) } }) + "\n").join(""), { flag: "a" });
}
/** Credentials as 1.0.26 left them for `phone`. */
async function writeCredentials(dir: string, method: Method, phone: Phone): Promise<void> {
  const auth = await useEncryptedAuthState(join(dir, "whatsapp", "auth"), Buffer.from(KEY, "hex"), { initCreds: () => ({ noiseKey: Buffer.from([1]) }) });
  Object.assign(auth.state.creds, { registered: method === "code", account: { details: "x" }, me: phone });
  await auth.saveCreds(); await auth.flush();
}

async function scan(h: Home, method: Method, typed = "15550001111"): Promise<FakeSocket> {
  const before = h.fake.sockets.length;
  await h.service.link(method === "qr" ? { method } : { method, phone: typed });
  await vi.waitFor(() => expect(h.fake.sockets.length).toBe(before + 1));
  const socket = h.fake.last();
  if (method === "code") { socket.qr(); await vi.waitFor(() => expect(socket.pairingRequests).toEqual([typed])); }
  socket.groups = { [GROUP]: { id: GROUP, subject: "Family" } };
  return socket;
}
const connected = (h: Home) => vi.waitFor(() => expect(h.service.status()).toMatchObject({ state: "connected", linked: true, error: null }));
async function linked(method: Method = "qr", phone: Phone = RIGHT): Promise<Home> {
  const h = home(), socket = await scan(h, method);
  socket.open(phone); await connected(h);
  return h;
}
async function restart(h: Home): Promise<Home> { await h.service.stop(); const next = home(h.dir); await next.service.resume(); return next; }
async function loggedOut(h: Home): Promise<Home> { h.fake.last().close(401); await vi.waitFor(() => expect(h.service.status().state).toBe("logged-out")); return h; }
/** A copy of the folder as a crash leaves it: `id` is stored, and nothing has been done with it. */
async function crashedWith(h: Home, id: string): Promise<string> {
  const phone = h.fake.last().user!;
  await h.service.stop();
  const dir = tempDir(); cpSync(h.dir, dir, { recursive: true });
  const again = home(h.dir); await again.service.resume();
  await vi.waitFor(() => expect(again.fake.sockets).toHaveLength(1));
  again.fake.last().open(phone); await connected(again);
  again.fake.last().upsert([own(id)]);
  const stored = readFileSync(journal(h.dir), "utf8"); // written before the message goes anywhere
  await again.service.stop();
  writeFileSync(journal(dir), stored);
  return dir;
}
const expectRelink = (h: Home, state: string) => { expect(h.service.status()).toMatchObject({ state, linked: true }); };

describe("the right phone goes on", () => {
  it.each(METHODS)("linked by %s: connects after a restart without a new link, and is never called unlinked meanwhile", async method => {
    const next = await restart(await linked(method));
    await vi.waitFor(() => expect(next.fake.sockets).toHaveLength(1));
    expect(next.service.status().state).toBe("verifying");
    next.fake.last().open(RIGHT); await connected(next);
    next.fake.last().upsert([own("AFTER")]);
    await vi.waitFor(() => expect(next.ran).toEqual(["AFTER"]));
    expect(next.service.status().setAside).toBe(false);
  });

  it.each([
    ["another device number", { id: "15550001111:12@s.whatsapp.net", lid: "99887766:12@lid" }],
    ["the hosted form of the number", { id: "15550001111:7@hosted" }],
    ["its linked identity instead of the number", { id: "99887766:7@lid" }],
  ])("saved with %s: connects after a restart, and its messages run", async (_name, phone) => {
    const h = await linked(); await h.service.stop();
    await writeCredentials(h.dir, "qr", phone);
    const next = home(h.dir); await next.service.resume();
    await vi.waitFor(() => expect(next.fake.sockets).toHaveLength(1));
    next.fake.last().open(phone); await connected(next);
    next.fake.last().upsert([own("SAME")]);
    await vi.waitFor(() => expect(next.ran).toEqual(["SAME"]));
  });

  it.each(METHODS)("linked again by %s after a logout: is answered without a restart", async method => {
    const h = await linked(method);
    h.fake.last().upsert([own("BEFORE")]); await vi.waitFor(() => expect(h.ran).toEqual(["BEFORE"]));
    await loggedOut(h);
    const socket = await scan(h, method); socket.open(RIGHT); await connected(h);
    socket.upsert([own("AGAIN")]);
    await vi.waitFor(() => expect(h.ran).toEqual(["BEFORE", "AGAIN"]));
  });

  // The library first stores the number as the owner typed it and sets `registered`; the phone's own number follows with `account`.
  it("a phone code typed with another spelling of the number still links", async () => {
    const h = await loggedOut(await linked("code")), socket = await scan(h, "code", "155500011110");
    Object.assign(socket.config.auth.creds, { me: { id: "155500011110@s.whatsapp.net", name: "~" }, registered: true });
    socket.ev.emit("creds.update", {}); await settled();
    expect(socket.ended).toBe(0);
    socket.open(RIGHT); await connected(h);
  });

  it("a message stored before a crash runs once after it, and again on no later start", async () => {
    const dir = await crashedWith(await linked(), "STORED");
    const next = home(dir); await next.service.resume();
    await vi.waitFor(() => expect(next.ran).toEqual(["STORED"]));
    expect(next.service.status().setAside).toBe(false);
    const later = await restart(next); await settled();
    expect(later.ran).toEqual([]);
  });

  it("a message stored before a remote logout runs after a restart; the owner is asked to link again", async () => {
    const dir = await crashedWith(await linked(), "STORED");
    rmSync(join(dir, "whatsapp", "auth"), { recursive: true });
    const next = home(dir); await next.service.resume();
    await vi.waitFor(() => expect(next.ran).toEqual(["STORED"]));
    expectRelink(next, "logged-out");
  });
});

describe("another phone never speaks as the owner", () => {
  it.each(METHODS)("scanning by %s during Relink: closed before it can log in, nothing of it kept or shown, also after a restart", async method => {
    const h = await loggedOut(await linked(method)), before = connection(h.dir).binding;
    const socket = await scan(h, method); socket.open(OTHER);
    socket.upsert([own("NOT-MINE")]);
    await vi.waitFor(() => expect(h.service.status()).toMatchObject({ state: "blocked", blockedReason: "identity-mismatch", error: "identity-mismatch" }));
    await settled();
    expect(socket.ended).toBe(1);
    expect(h.fake.last()).toBe(socket);
    expect(await h.service.groups()).toEqual([]);
    expect(h.service.isCurrent(before)).toBe(false);
    expect(authFiles(h.dir)).toEqual([]);

    const next = await restart(h); await settled();
    expect(next.fake.sockets).toHaveLength(0);
    expect(next.ran).toEqual([]);
    expect(readFileSync(journal(h.dir), "utf8")).not.toContain("NOT-MINE");
    expect(connection(h.dir).binding).toEqual(before);
    const right = await scan(next, method); right.open(RIGHT); await connected(next);
    right.upsert([own("MINE")]); await vi.waitFor(() => expect(next.ran).toEqual(["MINE"]));
  });

  it("is refused as soon as it signs, before its credentials are saved or the connection opens", async () => {
    const h = await loggedOut(await linked()), socket = await scan(h, "qr");
    Object.assign(socket.config.auth.creds, { account: { details: "x" }, me: OTHER });
    socket.ev.emit("creds.update", {});
    expect(socket.ended).toBe(1);
    await vi.waitFor(() => expect(h.service.status().error).toBe("identity-mismatch"));
    expect(authFiles(h.dir)).toEqual([]);
  });

  it("whose credentials cannot be deleted: said as that, not as a refusal, while no message of it runs", async () => {
    const h = await loggedOut(await linked()), socket = await scan(h, "qr"), auth = join(h.dir, "whatsapp", "auth");
    renameSync(auth, `${auth}-moved`); symlinkSync(`${auth}-moved`, auth, "junction"); // the real delete refuses a folder that leads elsewhere
    socket.open(OTHER); socket.upsert([own("NOT-MINE")]);
    await vi.waitFor(() => expect(h.service.status()).toMatchObject({ state: "blocked", blockedReason: "wipe-failed", error: "wipe-failed" }));
    await settled();
    expect(h.service.status().blockedReason).toBe("wipe-failed");
    expect(socket.ended).toBe(1); expect(h.ran).toEqual([]);
    await expect(h.service.groups()).rejects.toThrow("offline"); // nothing of the other phone to show
    expect(readFileSync(journal(h.dir), "utf8")).not.toContain("NOT-MINE");
  });

  it("a message that arrives while the credentials name another account gets no proof", async () => {
    const h = await linked(), socket = h.fake.last();
    socket.config.auth.creds.me = OTHER;
    socket.upsert([own("UNSURE")]);
    await vi.waitFor(() => expect(keptAside(h.dir)).toEqual(["UNSURE"])); await settled();
    expect(h.ran).toEqual([]);
  });

  it("a bridge that starts again after a first link knows the number the link was given", async () => {
    const h = await linked(); h.dropChild();
    await vi.waitFor(() => expect(h.fake.sockets).toHaveLength(2), { timeout: 10_000 }); // the host waits 5 s
    h.fake.last().open(OTHER);
    await vi.waitFor(() => expect(h.service.status()).toMatchObject({ state: "blocked", error: "identity-mismatch" }));
    expect(authFiles(h.dir)).toEqual([]);
  }, 20_000);

  it("a second account on the owner's own phone is another number, whatever it shares", async () => {
    const h = await loggedOut(await linked()), socket = await scan(h, "qr");
    socket.open({ id: "15550001112:7@s.whatsapp.net", lid: RIGHT.lid });
    socket.upsert([own("SECOND-ACCOUNT")]);
    await vi.waitFor(() => expect(h.service.status().error).toBe("identity-mismatch"));
    await settled();
    expect(h.ran).toEqual([]);
    expect(journal(h.dir) && lines(journal(h.dir))).toEqual([]);
  });

  it.each(METHODS)("credentials an earlier version kept (%s): no connection, and gone from the disk so that version cannot use them either", async method => {
    const h = await linked(method); await h.service.stop();
    await writeCredentials(h.dir, method, OTHER); writeOld(h.dir, ["OLD-1", "OLD-2"]);
    const next = home(h.dir); await next.service.resume(); await settled();
    expect(next.fake.sockets).toHaveLength(0);
    expect(next.ran).toEqual([]);
    expect(next.service.status()).toMatchObject({ state: "blocked", error: "identity-mismatch", linked: true, setAside: true });
    expect(authFiles(h.dir)).toEqual([]);
    expect(waitingFor1026(h.dir)).toEqual([]);
    expect(keptAside(h.dir)).toEqual(["OLD-1", "OLD-2"]);
  });
});

describe("the library knows the phone up to a minute before it reports the connection open", () => {
  it.each(METHODS)("first link by %s: a message in that minute waits, and runs once the connection is open", async method => {
    const h = home(), socket = await scan(h, method);
    socket.sign(RIGHT); socket.upsert([own("EARLY")]); await settled();
    expect(h.ran).toEqual([]); expect(h.service.status().setAside).toBe(false);
    socket.open(RIGHT); await connected(h);
    await vi.waitFor(() => expect(h.ran).toEqual(["EARLY"]));
  });

  it.each(METHODS)("Relink by %s: another phone's messages in that minute neither run nor stay", async method => {
    const h = await loggedOut(await linked(method)), socket = await scan(h, method);
    socket.sign(OTHER); socket.upsert([own("NOT-MINE")]);
    await vi.waitFor(() => expect(h.service.status().error).toBe("identity-mismatch")); await settled();
    expect(socket.ended).toBe(1); expect(h.ran).toEqual([]); expect(authFiles(h.dir)).toEqual([]);
    expect(readFileSync(journal(h.dir), "utf8")).not.toContain("NOT-MINE");
  });

  it("a message before the phone has signed at all runs for nobody", async () => {
    const h = await loggedOut(await linked()), socket = await scan(h, "qr");
    socket.upsert([own("UNSIGNED")]); await settled();
    expect(h.ran).toEqual([]);
    socket.open(RIGHT); await connected(h); await settled();
    expect(h.ran).toEqual([]);
  });
});

describe("a message without proof is kept aside and never run", () => {
  it("the other phone logged out before the update", async () => {
    const h = await loggedOut(await linked()); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    const next = home(h.dir); await next.service.resume(); await settled();
    expect(next.ran).toEqual([]);
    expectRelink(next, "logged-out");
    expect(next.service.status().setAside).toBe(true);
    // Linking the right phone afterwards does not wake it, nor does another restart.
    const socket = await scan(next, "qr"); socket.open(RIGHT); await connected(next);
    socket.upsert([own("NEW")]); await vi.waitFor(() => expect(next.ran).toEqual(["NEW"]));
    const later = await restart(next); await settled();
    expect(later.ran).toEqual([]);
    expect(keptAside(h.dir)).toEqual(["OLD"]);
  });

  it("the right phone is still linked: it connects, the old rows stay aside, and the same message sent again runs", async () => {
    const h = await linked(); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    const next = home(h.dir); await next.service.resume();
    await vi.waitFor(() => expect(next.fake.sockets).toHaveLength(1));
    next.fake.last().open(RIGHT); await connected(next); await settled();
    expect(next.ran).toEqual([]);
    expect(next.service.status().setAside).toBe(true);
    next.fake.last().upsert([own("OLD")]);
    await vi.waitFor(() => expect(next.ran).toEqual(["OLD"]));
  });

  it("proof of another number, and a proven row beside an unproven one", async () => {
    const dir = await crashedWith(await linked(), "PROVEN");
    const row = lines(journal(dir)).find(r => r.id === "PROVEN" && !r.done)!;
    const foreign = JSON.stringify({ ...row, seq: 90, id: "FOREIGN" }).replaceAll('"provenFor":"15550001111@', '"provenFor":"15559998888@');
    writeFileSync(journal(dir), foreign + "\n", { flag: "a" }); writeOld(dir, ["OLD"]);
    const next = home(dir); await next.service.resume();
    await vi.waitFor(() => expect(next.ran).toEqual(["PROVEN"])); await settled();
    expect(next.ran).toEqual(["PROVEN"]);
    expect(keptAside(dir).sort()).toEqual(["FOREIGN", "OLD"]);
  });

  it("the line goes after seven days; the messages stay until Unlink", async () => {
    const h = await loggedOut(await linked()); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    const next = home(h.dir); await next.service.resume();
    await vi.waitFor(() => expect(next.service.status().setAside).toBe(true));
    const old = new Date(Date.now() - 8 * 86_400_000);
    for (const name of readdirSync(ingress(h.dir))) utimesSync(join(ingress(h.dir), name), old, old);
    expect(next.service.status().setAside).toBe(false);
    expect(keptAside(h.dir)).toEqual(["OLD"]);
    await next.service.unlink();
    expect(readdirSync(ingress(h.dir))).toEqual([]);
  });

  it("the aside file cannot be written: the messages stay where they are and still do not run", async () => {
    const h = await linked(); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    mkdirSync(journal(h.dir).replace(/\.ndjson$/, ".aside.ndjson"));
    const next = home(h.dir); await next.service.resume();
    await vi.waitFor(() => expect(next.fake.sockets).toHaveLength(1));
    next.fake.last().open(RIGHT); await vi.waitFor(() => expect(next.service.status().state).toBe("connected"));
    next.fake.last().upsert([own("NEW")]);
    await vi.waitFor(() => expect(next.ran).toEqual(["NEW"])); await settled();
    expect(next.ran).toEqual(["NEW"]);
    expect(waitingFor1026(h.dir)).toEqual(["OLD"]);
    expect(next.service.status()).toMatchObject({ setAside: false, ingressWriteFailed: true });
  });

  it("a damaged credentials folder: nothing runs and nothing is left for an earlier version", async () => {
    const h = await linked(); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    for (const name of authFiles(h.dir)) writeFileSync(join(h.dir, "whatsapp", "auth", name), "damaged");
    const next = home(h.dir); await next.service.resume();
    await vi.waitFor(() => expect(next.service.status().state).toBe("blocked"));
    expect(next.ran).toEqual([]);
    expect(waitingFor1026(h.dir)).toEqual([]);
    expect(next.service.status().setAside).toBe(true);
  });
});

describe("Relink and Unlink, finished and interrupted", () => {
  it("a waiting message outlives a remote logout and a restart; Relink keeps it aside and says so", async () => {
    // A voice note waits for a connection; the logout comes first.
    let h = await linked(); const socket = h.fake.last();
    h.fake.lib.downloadMediaMessage = async () => { throw new Error("MEDIA_WAIT_CONNECTION"); };
    socket.upsert([voiceNote({ id: "VOICE", chat: OWNER, fromMe: true })]);
    await loggedOut(h);
    expect(waitingFor1026(h.dir)).toEqual(["VOICE"]);
    h = await restart(h); await settled();
    expectRelink(h, "logged-out");
    expect(waitingFor1026(h.dir)).toEqual(["VOICE"]);
    expect(h.service.status().setAside).toBe(false);
    const again = await scan(h, "qr");
    expect(waitingFor1026(h.dir)).toEqual([]);
    expect(keptAside(h.dir)).toEqual(["VOICE"]);
    again.open(RIGHT); await connected(h);
    expect(h.service.status().setAside).toBe(true);
    expect(h.ran).toEqual([]);
  });

  it.each([
    ["the credentials", ["auth"]],
    ["the credentials and media", ["auth", "media"]],
  ])("stopped after removing %s: a proven message runs, an unproven one does not, Relink is offered", async (_name, gone) => {
    const dir = await crashedWith(await linked(), "PROVEN"); writeOld(dir, ["OLD"]);
    for (const name of gone) rmSync(join(dir, "whatsapp", name), { recursive: true, force: true });
    const next = home(dir); await next.service.resume();
    await vi.waitFor(() => expect(next.ran).toEqual(["PROVEN"])); await settled();
    expect(next.ran).toEqual(["PROVEN"]);
    expectRelink(next, "logged-out");
    expect(next.service.status().setAside).toBe(true);
    const socket = await scan(next, "qr"); socket.open(RIGHT); await connected(next);
  });

  it("Relink stopped while the other phone is scanning: a restart asks to link again", async () => {
    const h = await loggedOut(await linked()), socket = await scan(h, "code");
    Object.assign(socket.config.auth.creds, { me: { id: "15559998888@s.whatsapp.net", name: "~" }, registered: true });
    socket.ev.emit("creds.update", {}); await settled();
    const next = await restart(h); await settled();
    expect(next.fake.sockets).toHaveLength(0);
    expectRelink(next, "logged-out");
  });

  /** The real wipe removes the credentials and then stops: the media folder leads outside the data folder. */
  async function unlinkStopsHalfway(): Promise<{ cut: Home; saved: { connectionId: string }; repair: () => void }> {
    const h = await linked(); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    const cut = home(h.dir); await cut.service.resume(); await vi.waitFor(() => expect(cut.fake.sockets).toHaveLength(1));
    const saved = connection(h.dir), media = join(h.dir, "whatsapp", "media");
    rmSync(media, { recursive: true, force: true }); symlinkSync(tempDir(), media, "junction");
    await expect(cut.service.unlink()).rejects.toThrow("needs recovery");
    expect(readFileSync(join(ingress(h.dir), `${saved.connectionId}.aside.ndjson`), "utf8")).toContain('"OLD"');
    return { cut, saved, repair: () => rmSync(media) };
  }

  it("Unlink that could not remove its files still knows them: pressed again it removes them, and only then is the link forgotten", async () => {
    const { cut, saved, repair } = await unlinkStopsHalfway();
    expect(connection(cut.dir)).toMatchObject({ ...saved, enabled: false, paused: true });
    expect(cut.service.status()).toMatchObject({ state: "blocked", linked: true, error: "revoke-recovery-required" });
    await expect(cut.service.unlink()).rejects.toThrow("needs recovery");
    expect(connection(cut.dir).connectionId).toBe(saved.connectionId);
    repair(); await cut.service.unlink();
    expect(readdirSync(ingress(cut.dir))).toEqual([]);
    expect(connection(cut.dir)).toMatchObject({ binding: null, enabled: false });
    expect(connection(cut.dir).connectionId).not.toBe(saved.connectionId);
  });

  it("Unlink that could not remove its files, then a restart: nothing runs, Unlink is offered again and finishes", async () => {
    const { cut, repair } = await unlinkStopsHalfway(), next = await restart(cut); await settled();
    expect(next.ran).toEqual([]); expect(next.fake.sockets).toHaveLength(0);
    expect(next.service.status()).toMatchObject({ state: "blocked", linked: true, error: "revoke-recovery-required" });
    repair(); await next.service.unlink();
    expect(readdirSync(ingress(cut.dir))).toEqual([]);
    expect(next.service.status()).toMatchObject({ state: "idle", linked: false, error: null });
  });

  it("Unlink that could not remove its files, then a restart: the owner can also link the same number again", async () => {
    const { cut, repair } = await unlinkStopsHalfway(), next = await restart(cut); repair();
    const socket = await scan(next, "qr"); socket.open(RIGHT); await connected(next);
    socket.upsert([own("NEW")]); await vi.waitFor(() => expect(next.ran).toEqual(["NEW"]));
  });

  it("Unlink and then a new link, both unable to remove the files: a restart still runs and connects nothing", async () => {
    const dir = await crashedWith(await linked(), "PROVEN"), cut = home(dir), media = join(dir, "whatsapp", "media");
    rmSync(media, { recursive: true, force: true }); symlinkSync(tempDir(), media, "junction");
    await expect(cut.service.unlink()).rejects.toThrow("needs recovery");
    await expect(cut.service.link({ method: "qr" })).rejects.toThrow("could not start");
    const next = await restart(cut); await settled();
    expect(next.ran).toEqual([]); expect(next.fake.sockets).toHaveLength(0);
    expect(next.service.status()).toMatchObject({ state: "blocked", linked: true, error: "revoke-recovery-required" });
  });

  it("a new link that cannot be saved removes nothing", async () => {
    const h = await linked(); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    const file = join(h.dir, "channels", "whatsapp", "connection.json"), saved = connection(h.dir), kept = authFiles(h.dir);
    // The Chief changed since: the number stays with the earlier one until Unlink.
    writeFileSync(file, JSON.stringify({ ...saved, chiefBotId: "earlier", enabled: false, paused: true, binding: { ...saved.binding, chiefBotId: "earlier" } }));
    const before = readFileSync(file, "utf8"), next = home(h.dir);
    await expect(next.service.link({ method: "qr" })).rejects.toThrow("could not start");
    expect(authFiles(h.dir)).toEqual(kept); expect(kept).toContain("creds.bin");
    expect(waitingFor1026(h.dir)).toEqual(["OLD"]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("after Unlink the other phone may become the owner, with nothing of the first one", async () => {
    const h = await linked(); await h.service.stop(); writeOld(h.dir, ["OLD"]);
    const next = home(h.dir); await next.service.resume(); await vi.waitFor(() => expect(next.fake.sockets).toHaveLength(1));
    await next.service.unlink();
    expect(readdirSync(ingress(h.dir))).toEqual([]);
    const socket = await scan(next, "qr"); socket.open(OTHER); await connected(next);
    expect(connection(h.dir).binding.linkedPn).toBe("15559998888@s.whatsapp.net");
    expect(next.service.status().setAside).toBe(false);
    expect(next.ran).toEqual([]);
  });
});
