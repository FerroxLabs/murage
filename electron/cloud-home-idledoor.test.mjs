// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-idledoor (MAIN-RULING 2026-12-05T13:51:57Z), reconciled by cl-idlecanon1 to MC63's canonical idle shape (flag-gated, every
// device kind, reason device_idle, D1: a page opens only from the Open button). The desktop half of the home's idle code
// (MURAGE_DOOR_IDLE_CODE). Owners:
// the home side (refresh refuses reason "idle", only an emailed door entry wakes the computer) is MurageCloud's fix/idlehome1;
// the CP side (an idle known desktop needs one emailed code, ticket bound to its key) is MurageCloud's fix/dooridle1; this desktop
// side is q1026-idledoor. The REAL client talks to a REAL in-process home (CloudSessions with idleCode on + createCloudRequestAuth,
// real door-ticket verification against a fixture CP key). Only the CP (identity, ticket minting) and the browser are fixtures.
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CloudSessions } from "../server/cloud-sessions.ts";
import { cloudBodies, createCloudRequestAuth } from "../server/cloud-request-auth.ts";
import { verifiedDoorTicket } from "../server/cloud-home/b1b-identity.ts";
import { COPY, createCloudHomeClient } from "./cloud-home-client.mjs";
import { registerCloudHomeIpc } from "./cloud-home-ipc.mjs";
import { createCloudHomeStore, generateDeviceKeys } from "./cloud-home-store.mjs";

const HEX32 = "0123456789abcdef0123456789abcdef", ORIGIN = `https://h-${HEX32}.murage.ai`, CP = "https://cp.test", SITE = "https://murage.example";
const HOME = "home-1", ACCOUNT = "owner-1", BOOTSTRAP = "fixture-bootstrap-key-32-characters", DAY = 24 * 60 * 60 * 1000;
const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const cpJwk = cpKey.publicKey.export({ format: "jwk" });
const cpConfig = { staging: { baseUrl: CP, siteOrigin: SITE, jwk: cpJwk }, prod: { baseUrl: "https://prod.test", siteOrigin: SITE, jwk: null } };
const signed = (claims) => {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { payload, signature: sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
};
const safeStorage = () => ({
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => "gnome_libsecret",
  encryptString: (s) => Buffer.from("ENC1:" + Buffer.from(s).toString("base64")),
  decryptString: (b) => Buffer.from(b.toString().slice(5), "base64").toString(),
});
const bindOf = (pem) => createHash("sha256").update(createPublicKey(pem).export({ type: "spki", format: "der" })).digest("hex");

let root, sessions, server, clock, liveHomeKey;
const now = () => clock;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "idledoor-")); clock = Date.UTC(2026, 11, 1); liveHomeKey = "home-key-A"; vi.stubEnv("MURAGE_CLOUD_ROLE", "home"); });
afterEach(async () => {
  if (server?.listening) { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
  if (sessions?.db.isOpen) sessions.db.close(); rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs();
});

async function startHome({ idleCode = true } = {}) {
  sessions = new CloudSessions(new DatabaseSync(join(root, "s.db")), now, ORIGIN, { idleCode });
  const identity = () => ({ homeKey: { algorithm: "ES256", ...signed({ type: "murage-home-key-v1", homeId: HOME, generation: 1, homeKey: liveHomeKey, publicOrigin: ORIGIN, issuedAt: clock - 1000, expiresAt: clock + 600_000 }) } });
  const auth = createCloudRequestAuth({ sessions, publicOrigin: ORIGIN, bootstrapSecret: () => BOOTSTRAP, homeIdentity: identity,
    doorTicket: (envelope) => verifiedDoorTicket(envelope, cpJwk, HOME, 1, ORIGIN, clock) });
  server = createServer(async (req, res) => {
    if (await auth(req, res, new URL(req.url, ORIGIN))) return;
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/health") { res.end(JSON.stringify({ app: "murage", serverVersion: "1.4.2", protocol: 1 })); return; }
    res.end(JSON.stringify({ reachedHandler: true, body: cloudBodies.get(req)?.body ?? null }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return server.address().port;
}

/** https://h-<hex>.murage.ai goes to the in-process home; the CP and the site are never fetched by these paths. Counts every call. */
function makeFetch(port) {
  const calls = [], hooks = { before: async () => {} };
  const fetchImpl = async (url, init = {}) => {
    await hooks.before();
    const u = new URL(url), headers = Object.fromEntries(new Headers(init.headers).entries());
    const bodyText = init.body === undefined ? undefined : Buffer.from(init.body).toString("utf8");
    const call = { origin: u.origin, method: init.method ?? "GET", path: u.pathname + u.search, body: bodyText ? JSON.parse(bodyText) : undefined, status: 0, answer: undefined };
    calls.push(call);
    if (u.origin !== ORIGIN) throw new TypeError("unexpected origin " + u.origin);
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: call.method, path: call.path, agent: false, headers: { ...headers, host: new URL(ORIGIN).host, ...(bodyText ? { "content-length": String(Buffer.byteLength(bodyText)) } : {}) } }, (res) => {
        const chunks = []; res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8"); call.status = res.statusCode;
          try { call.answer = JSON.parse(text); } catch { call.answer = text; }
          resolve(new Response([204, 304].includes(res.statusCode) ? null : text, { status: res.statusCode, headers: { "content-type": "application/json", ...(res.headers["retry-after"] ? { "retry-after": String(res.headers["retry-after"]) } : {}) } }));
        });
      }); req.on("error", reject); req.end(bodyText);
    });
  };
  return { fetchImpl, calls, hooks, at: (path) => calls.filter((c) => c.path === path) };
}

async function setup({ idleCode = true } = {}) {
  const port = await startHome({ idleCode }), net = makeFetch(port), opened = [], timers = [];
  const store = createCloudHomeStore({ safeStorage: safeStorage(), directory: join(root, "store"), platform: "linux" });
  const client = createCloudHomeClient({ store, fetch: net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging", now,
    openExternal: async (url) => { opened.push(url); }, schedule: (fn) => { timers.push(fn); return timers.length; }, sleep: async () => {} });
  const keys = generateDeviceKeys();
  const code = sessions.mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey });
  const paired = await client.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code, account: ACCOUNT, cpEnvironment: "staging", keys });
  return { client, store, net, opened, timers, keys, deviceId: paired.deviceId ?? (await store.load(HOME)).deviceId };
}
/** What the CP mints after the emailed code (fix/dooridle1): a desktop ticket with proof "email", bound to `bind`. */
const ticketFor = (bind, over = {}) => {
  const { payload, signature } = signed({ type: "murage-door-v2", homeId: HOME, generation: 1, publicOrigin: ORIGIN, account: ACCOUNT, nonce: randomBytes(16).toString("base64url"),
    stepUpAt: clock - 1000, issuedAt: clock - 500, expiresAt: clock + 59_000, bind, kind: "desktop", proof: "email", ...over });
  return `${payload}.${signature}`;
};
const doorUrl = (ticket, { h = HOME, o = ORIGIN } = {}) => `murage://door?h=${encodeURIComponent(h)}&o=${encodeURIComponent(o)}#t=${ticket}`;
const lastSeen = (id) => sessions.db.prepare("SELECT lastSeenAt FROM cloud_devices WHERE id=?").get(id).lastSeenAt;

/** The real home's sign-in calls (challenge, then refresh): an idle device is refused at the first of them. */
const signIns = (ctx) => ctx.net.calls.filter((c) => c.path === "/api/cloud/challenge" || c.path === "/api/cloud/refresh");
const idleSaid = (ctx) => signIns(ctx).filter((c) => c.status === 403).at(-1)?.answer?.reason;
const ipcFor = (ctx) => {
  const handlers = new Map(), toConnect = [], shown = [];
  registerCloudHomeIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, {
    cloudHome: { client: ctx.client, senderHomeId: () => HOME, open: (homeId) => shown.push(homeId), close: () => {} }, getCpToken: () => "fixture", cpEnvironment: "staging", active: () => true, showConnect: (homeId) => toConnect.push(homeId),
  });
  return { handlers, toConnect, shown };
};

describe("canonical idle (a): with the home switch off a computer idle 400 days is never refused", () => {
  it("W-OFF: resume, the keep-fresh timer and the window's reachability read all stay signed in; no page opens", async () => {
    const ctx = await setup({ idleCode: false });
    await ctx.client.activate(HOME);
    clock += 400 * DAY;
    expect(await ctx.client.resume(HOME)).toEqual({ ok: true });
    expect(signIns(ctx).every((c) => c.status === 200)).toBe(true);
    expect(await ipcFor(ctx).handlers.get("cloud-home:reachable")({})).toEqual({ ok: true });
    expect(ctx.opened).toEqual([]);
  });
});

describe("canonical idle (d) D1: an idle computer keeps its record; a page opens only from the Open press", () => {
  it("W-AB: resume (sleep-resume) of a computer idle over 30 days answers code idle with Press Open, keeps the record, opens no page", async () => {
    const ctx = await setup();
    const before = await ctx.store.load(HOME);
    clock += 31 * DAY;
    const first = await ctx.client.resume(HOME), second = await ctx.client.resume(HOME);
    expect(ctx.opened).toEqual([]); // D1: sleep-resume opens no page
    expect(first).toEqual({ ok: false, code: "idle", message: COPY.idleNoPage });
    expect(second).toEqual({ ok: false, code: "idle", message: COPY.idleNoPage });
    expect(await ctx.store.load(HOME)).toEqual(before);
    expect(idleSaid(ctx)).toBe("idle"); // the scenario: the real home said idle
    expect(ctx.opened).toEqual([]);
  });

  it("W-ARM: the keep-fresh timer (the window's poll) meets idle: token dropped, record kept, no page opens", async () => {
    const ctx = await setup();
    const before = await ctx.store.load(HOME);
    await ctx.client.activate(HOME);
    expect(ctx.client.provider(HOME).getAccessToken()).toBeTypeOf("string");
    clock += 31 * DAY;
    const calls = signIns(ctx).length;
    await ctx.timers.at(-1)(); await vi.waitFor(() => expect(signIns(ctx).slice(calls).some((c) => c.status === 403)).toBe(true));
    await vi.waitFor(() => expect(ctx.client.provider(HOME).getAccessToken()).toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    expect(ctx.opened).toEqual([]);
    expect(await ctx.store.load(HOME)).toEqual(before);
    expect(idleSaid(ctx)).toBe("idle");
  });

  it("W-IPC: the window's reachability read answers code idle with Press Open, never back to Connect, opens no page", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx);
    clock += 31 * DAY;
    expect(await ipc.handlers.get("cloud-home:reachable")({})).toEqual({ ok: false, code: "idle", message: COPY.idleNoPage });
    expect(ipc.toConnect).toEqual([]);
    expect(ctx.opened).toEqual([]);
  });

  it("W-LINK: a door link bound to the stored key, with no Open press, is ignored: nothing posted, no page", async () => {
    const ctx = await setup();
    clock += 31 * DAY;
    expect(await ctx.client.acceptDoorLink(doorUrl(ticketFor(bindOf(ctx.keys.sessionPublicKey))))).toEqual({ ignored: true });
    expect(ctx.net.at("/api/cloud/enter").length).toBe(0);
    expect(ctx.opened).toEqual([]);
  });

  it("W-OPEN: the Open press (cloud-home:open) opens exactly one page for this computer's own key; its emailed ticket re-enters as the same device", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx);
    clock += 31 * DAY;
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    const bind = bindOf(ctx.keys.sessionPublicKey);
    expect(ctx.opened.length).toBe(1);
    expect(ctx.opened[0].startsWith(`${SITE}/home/cloud/connect-app?k=${bind}`)).toBe(true);
    expect(ipc.toConnect).toEqual([]);
    await ctx.client.acceptDoorLink(doorUrl(ticketFor(bind)));
    const enters = ctx.net.at("/api/cloud/enter");
    expect(enters.length).toBe(1); expect(enters[0].status).toBe(200);
    expect(enters[0].answer.deviceId).toBe(ctx.deviceId);
    expect(lastSeen(ctx.deviceId)).toBe(clock);
    expect(await ctx.client.resume(HOME)).toEqual({ ok: true });
    expect(ctx.opened.length).toBe(1);
  });

  it("G-D3 (guard): with no pending Connect, a ticket bound to any other key is still ignored and nothing is posted", async () => {
    const ctx = await setup();
    clock += 31 * DAY;
    const other = generateDeviceKeys();
    expect(await ctx.client.acceptDoorLink(doorUrl(ticketFor(bindOf(other.sessionPublicKey))))).toEqual({ ignored: true });
    expect(ctx.net.at("/api/cloud/enter").length).toBe(0);
  });

  it("G-H1 (guard): Cancel pressed while a pending Connect's own link is being handled still wins: nothing is posted", async () => {
    const ctx = await setup();
    await ctx.client.startConnect({ cpEnvironment: "staging" });
    const pendingBind = new URL(ctx.opened.at(-1)).searchParams.get("k");
    let fired = false;
    const cancelOnce = async () => { if (!fired) { fired = true; await ctx.client.cancelConnect(); } };
    const load = ctx.store.load.bind(ctx.store);
    ctx.store.load = async (homeId) => { await cancelOnce(); return load(homeId); };
    ctx.net.hooks.before = cancelOnce;
    await ctx.client.acceptDoorLink(doorUrl(ticketFor(pendingBind))).catch((error) => error);
    expect(fired).toBe(true);
    expect(ctx.net.at("/api/cloud/enter").length).toBe(0);
  });

  // q1026-idledoor witnesses changed by canonical item (d) D1 (a page opens only from the Open press; cl-idlecanon2):
  // W-C (resume opened the page once) is now W-AB/W-ARM/W-IPC (no page); W-D (a stored-key ticket re-entered with no press) is now
  // W-LINK (ignored) plus W-OPEN (re-enters after the press). W-D2, G-D4, G-H2 and G-M1 keep their intent on the Open-press path.
  it("W-D2 (d): idle again after a re-entry, resume opens no page; only a second Open press opens one more", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx), bind = bindOf(ctx.keys.sessionPublicKey);
    clock += 31 * DAY;
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    await ctx.client.acceptDoorLink(doorUrl(ticketFor(bind)));
    expect(ctx.net.at("/api/cloud/enter").map((c) => c.status)).toEqual([200]);
    clock += 31 * DAY;
    expect(await ctx.client.resume(HOME)).toEqual({ ok: false, code: "idle", message: COPY.idleNoPage });
    expect(ctx.opened.length).toBe(1);
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    expect(ctx.opened.length).toBe(2);
    expect(ctx.opened[1].startsWith(`${SITE}/home/cloud/connect-app?k=${bind}`)).toBe(true);
  });

  it("G-D4 (d, guard): after the Open-press re-entry, a replay of the same link is ignored and never posted", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx);
    clock += 31 * DAY;
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    const link = doorUrl(ticketFor(bindOf(ctx.keys.sessionPublicKey)));
    await ctx.client.acceptDoorLink(link);
    expect(await ctx.client.acceptDoorLink(link)).toEqual({ ignored: true });
    expect(ctx.net.at("/api/cloud/enter").length).toBe(1);
  });

  it("G-H2 (d, guard): two links for one Open press at once: one re-entry is posted, the other is ignored", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx), bind = bindOf(ctx.keys.sessionPublicKey);
    clock += 31 * DAY;
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    const answers = await Promise.all([ctx.client.acceptDoorLink(doorUrl(ticketFor(bind))), ctx.client.acceptDoorLink(doorUrl(ticketFor(bind)))]);
    expect(answers.filter((a) => a?.ignored === true).length).toBe(1);
    const enters = ctx.net.at("/api/cloud/enter");
    expect(enters.length).toBe(1); expect(enters[0].status).toBe(200); expect(enters[0].answer.deviceId).toBe(ctx.deviceId);
  });

  it("G-M1 (d, guard): after the Open press, re-entry runs the pin check first: a home whose signed identity changed gets no keys posted", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx);
    clock += 31 * DAY;
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    liveHomeKey = "home-key-B";
    const answer = await ctx.client.acceptDoorLink(doorUrl(ticketFor(bindOf(ctx.keys.sessionPublicKey)))).catch((error) => error);
    expect(answer.code).toBe("pin-mismatch");
    expect(ctx.net.at("/api/cloud/enter").length).toBe(0);
  });

  it("G-A7 (idlecanon2 item 7, guard): after the Open press, a link naming another account is refused before anything is signed or posted", async () => {
    const ctx = await setup(), ipc = ipcFor(ctx);
    clock += 31 * DAY;
    await ipc.handlers.get("cloud-home:open")({}, HOME).catch((error) => error);
    const answer = await ctx.client.acceptDoorLink(doorUrl(ticketFor(bindOf(ctx.keys.sessionPublicKey), { account: "owner-2" }))).catch((error) => error);
    expect(answer.code).toBe("other-connect");
    expect(ctx.net.at("/api/cloud/enter").length).toBe(0);
    expect((await ctx.store.load(HOME)).deviceId).toBe(ctx.deviceId);
  });
});
