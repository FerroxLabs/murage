// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 WP2. The Cloud-home client against the REAL in-process CloudSessions and createCloudRequestAuth
// (server/), with a fake control plane that mints through the home's real HMAC bootstrap route.
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CloudSessions } from "../server/cloud-sessions.ts";
import { cloudBodies, createCloudRequestAuth } from "../server/cloud-request-auth.ts";
import { verifiedDoorTicket } from "../server/cloud-home/b1b-identity.ts";
import { COPY, CloudHomeError, createCloudHomeClient, createNativeStepUpConfirm, stepPurpose, verifyHomeKey } from "./cloud-home-client.mjs";
import { createCloudHomeStore, generateDeviceKeys } from "./cloud-home-store.mjs";
import { LINUX_KEYRING_REQUIRED } from "./secret-storage-policy.mjs";

const ORIGIN = "https://h-0123456789abcdef0123456789abcdef.murage.ai", CP = "https://cp.test", HOME = "home-1", ACCOUNT = "owner-1", BOOTSTRAP = "fixture-bootstrap-key-32-characters";
const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const otherKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const cpJwk = cpKey.publicKey.export({ format: "jwk" });
const SITE = "https://site.test";
const cpConfig = { staging: { baseUrl: CP, siteOrigin: SITE, jwk: cpJwk }, prod: { baseUrl: "https://prod.test", siteOrigin: SITE, jwk: null } };

const envelope = (claims, key = cpKey.privateKey) => {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { algorithm: "ES256", payload, signature: sign("sha256", Buffer.from(payload), { key, dsaEncoding: "ieee-p1363" }).toString("base64url") };
};
const claimsFor = (over = {}) => ({ type: "murage-home-key-v1", homeId: HOME, generation: 1, homeKey: "home-key-A", publicOrigin: ORIGIN, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 600_000, ...over });
const safeStorage = (backend = "gnome_libsecret", available = true) => ({
  isAsyncEncryptionAvailable: async () => available,
  getSelectedStorageBackend: () => backend,
  encryptString: (s) => Buffer.from("ENC1:" + Buffer.from(s).toString("base64")),
  decryptString: (b) => Buffer.from(b.toString().slice(5), "base64").toString(),
});

let root, sessions, server, identityClaims, identitySigner, healthVersion, reached, down, httpStatusOverride, loseAnswerOf, answerOverride, opened;
const appPaths = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wp2-")); vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  identityClaims = claimsFor(); identitySigner = cpKey.privateKey; healthVersion = "1.4.2"; reached = []; down = false; httpStatusOverride = null; loseAnswerOf = null; answerOverride = null; opened = []; appPaths.length = 0;
});
afterEach(async () => {
  if (server?.listening) { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
  if (sessions?.db.isOpen) sessions.db.close(); rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs();
});

async function startHome() {
  sessions = new CloudSessions(new DatabaseSync(join(root, "s.db")));
  const auth = createCloudRequestAuth({ sessions, publicOrigin: ORIGIN, bootstrapSecret: () => BOOTSTRAP, homeIdentity: () => ({ homeKey: envelope(identityClaims, identitySigner) }),
    doorTicket: (signed) => verifiedDoorTicket(signed, cpJwk, HOME, identityClaims.generation, ORIGIN) });
  server = createServer(async (req, res) => {
    const handled = await auth(req, res, new URL(req.url, ORIGIN));
    if (handled) return;
    if (req.url === "/api/health") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ app: "murage", serverVersion: healthVersion, protocol: 1 })); return; }
    reached.push({ method: req.method, url: req.url, body: cloudBodies.get(req)?.body });
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ reachedHandler: true }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return server.address().port;
}

/** Routes the home origin and https://cp.test onto the in-process servers. Counts every call. */
function makeFetch(port) {
  const calls = [];
  const raw = (method, path, headers, body) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, agent: false, headers: { host: new URL(ORIGIN).host, ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) } }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(new Response([204, 304].includes(res.statusCode) ? null : Buffer.concat(chunks), { status: httpStatusOverride ?? res.statusCode, headers: { "content-type": "application/json" } })));
    }); req.on("error", reject); req.end(body);
  });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), headers = Object.fromEntries(new Headers(init.headers).entries());
    calls.push({ origin: u.origin, method: init.method ?? "GET", path: u.pathname + u.search });
    if (down) throw new TypeError("fetch failed");
    if (u.origin === ORIGIN && answerOverride?.path === u.pathname) { const { status, body, headers: extra = {} } = answerOverride; return Response.json(body, { status, headers: extra }); }
    if (u.origin === ORIGIN && loseAnswerOf === u.pathname) {
      // The request reaches the home and the home acts on it; the answer never comes back.
      loseAnswerOf = null;
      await raw(init.method ?? "GET", u.pathname + u.search, headers, init.body === undefined ? undefined : Buffer.from(init.body));
      throw new TypeError("fetch failed");
    }
    if (u.origin === ORIGIN) return raw(init.method ?? "GET", u.pathname + u.search, headers, init.body === undefined ? undefined : Buffer.from(init.body));
    if (u.origin !== CP) throw new TypeError("unexpected origin " + u.origin);
    if (headers.authorization !== "Bearer cp-session") return Response.json({ error: "unauthorized" }, { status: 401 });
    const json = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === "/v1/me") return Response.json({ user: { id: ACCOUNT, email: "o@example.test" } });
    if (u.pathname === "/v1/homes") return Response.json({ homes: [{ id: HOME, name: "Cloud home", status: "ready", publicOrigin: ORIGIN }] });
    return new Response("{}", { status: 404 });
  };
  return { fetchImpl, calls, homeCalls: () => calls.filter((c) => c.origin === ORIGIN) };
}

async function setup({ backend, platform = "darwin", confirm = async () => true, appVersion = "1.9.0", refreshAfterMs, now } = {}) {
  const port = await startHome(), net = makeFetch(port);
  const store = createCloudHomeStore({ safeStorage: safeStorage(backend), directory: join(root, "store"), platform });
  const confirmSpy = vi.fn(confirm);
  const client = createCloudHomeClient({ store, fetch: net.fetchImpl, appVersion, confirmStepUp: confirmSpy, cp: cpConfig, cpEnvironment: "staging",
    openExternal: async (url) => { opened.push(url); }, ...(now ? { now } : {}), ...(refreshAfterMs === undefined ? {} : { refreshAfterMs }) });
  return { client, store, net, confirmSpy };
}
/** A door v2 ticket signed by the CP key, exactly as the site's mint makes one. */
const doorTicket = (bind, over = {}) => {
  const t = Date.now();
  const signed = envelope({ type: "murage-door-v2", homeId: HOME, generation: 1, publicOrigin: ORIGIN, account: ACCOUNT, nonce: randomBytes(18).toString("base64url"),
    stepUpAt: t - 1000, issuedAt: t - 1000, expiresAt: t + 59_000, bind, kind: "desktop", ...over });
  return `${signed.payload}.${signed.signature}`;
};
const doorLink = (ticket) => `murage://door?h=${HOME}&o=${encodeURIComponent(ORIGIN)}#t=${ticket}`;
/** The k the browser was sent to: sha256 of the pending session key's SPKI DER. */
const openedBind = () => new URL(opened.at(-1)).searchParams.get("k");
const bindOfKey = (pem) => createHash("sha256").update(createPublicKey(pem).export({ type: "spki", format: "der" })).digest("hex");
const desktops = () => sessions.db.prepare("SELECT id FROM cloud_devices WHERE scope='owner-desktop' AND revoked=0 ORDER BY addedAt").all().map((row) => row.id);
/** Pairs with a code the home's own session store mints for this app's public keys (the one CP-free pairing route left). */
const pairHome = async (ctx, keys = generateDeviceKeys()) => {
  const code = sessions.mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey });
  return ctx.client.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code, account: ACCOUNT, cpEnvironment: "staging", keys });
};
const rejects = async (promise, code) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error, "expected a CloudHomeError").toBeInstanceOf(CloudHomeError);
  expect(error.code).toBe(code);
  return error;
};

describe("pairing", () => {
  it("pairs: verifies the CP-signed identity first, pins it, and stores two distinct keys encrypted", async () => {
    const ctx = await setup();
    const result = await pairHome(ctx);
    expect(result).toMatchObject({ homeId: HOME, publicOrigin: ORIGIN, generation: 1 });
    const record = await ctx.store.load(HOME);
    expect(record).toMatchObject({ homeId: HOME, publicOrigin: ORIGIN, environmentId: sessions.environmentId, homeKey: "home-key-A", generation: 1, account: ACCOUNT, cpEnvironment: "staging" });
    expect(record.sessionPrivateKey).not.toBe(record.assertionPrivateKey);
    const files = readdirSync(join(root, "store")); expect(files).toEqual([`cloud-home-${HOME}.bin`]);
    const onDisk = readFileSync(join(root, "store", files[0])).toString();
    expect(onDisk).not.toContain("PRIVATE KEY"); expect(onDisk).not.toContain(sessions.environmentId);
    expect(sessions.db.prepare("SELECT scope FROM cloud_devices").all()).toEqual([{ scope: "owner-desktop" }]);
    const token = await ctx.client.getAccessToken(HOME);
    expect(JSON.stringify(record)).not.toContain(token); // the token is never persisted
    expect(ctx.client.homeOrigin(HOME)).toBe(ORIGIN);
    expect(ctx.client.queuesWrites).toBe(false);
  });

  it("refuses a code the home does not know and writes nothing locally", async () => {
    const ctx = await setup();
    await rejects(ctx.client.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code: "not-a-real-code", account: ACCOUNT, cpEnvironment: "staging", keys: generateDeviceKeys() }), "pairing-refused");
    expect(await ctx.store.list()).toEqual([]);
  });

  it("does not redeem the code when the home identity fails the CP signature check", async () => {
    identitySigner = otherKey.privateKey;
    const ctx = await setup();
    await rejects(pairHome(ctx), "pin-mismatch");
    expect(ctx.net.calls.some((c) => c.path === "/api/cloud/pair")).toBe(false);
  });

  it("refuses a production home while no production CP key is built in: Cloud is not open yet, nothing is sent", async () => {
    const ctx = await setup();
    const error = await rejects(ctx.client.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code: "x", account: ACCOUNT, cpEnvironment: "prod", keys: generateDeviceKeys() }), "not-open");
    expect(error.message).toBe(COPY.notOpen);
    expect(ctx.net.calls).toHaveLength(0);
  });

  it("pairs with a code minted for this app's own public keys (the existing-device route)", async () => {
    const ctx = await setup(), keys = generateDeviceKeys();
    const code = sessions.mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey });
    await ctx.client.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code, account: ACCOUNT, keys });
    expect((await ctx.client.fetch(HOME, "/api/bots")).status).toBe(200);
  });
});

describe("session", () => {
  it("refreshes through challenge/refresh when the token is due", async () => {
    const ctx = await setup({ refreshAfterMs: 0 }); await pairHome(ctx);
    const first = await ctx.client.getAccessToken(HOME), second = await ctx.client.getAccessToken(HOME);
    expect(second).not.toBe(first);
    expect(sessions.resolve(second)?.scope).toBe("owner-desktop");
  });

  it("a revoked access token gets exactly one refresh-retry (the home answers it 403 'paired device required')", async () => {
    const ctx = await setup(); await pairHome(ctx);
    await ctx.client.getAccessToken(HOME);
    sessions.db.exec("DELETE FROM cloud_access");
    const refreshes = () => ctx.net.homeCalls().filter((c) => c.path === "/api/cloud/refresh").length, before = refreshes();
    expect((await ctx.client.fetch(HOME, "/api/bots")).status).toBe(200);
    expect(refreshes() - before).toBe(1);
  });

  it("a revoked device cannot refresh and is told to pair again", async () => {
    const ctx = await setup(); await pairHome(ctx);
    sessions.db.exec("UPDATE cloud_devices SET revoked=1; DELETE FROM cloud_access");
    await rejects(ctx.client.fetch(HOME, "/api/bots"), "needs-repair");
  });
});

describe("WP1 provider", () => {
  it("is null until activated, then hands the proxy a sync in-memory token that a scheduled refresh replaces", async () => {
    const timers = [], ctx = await setup();
    await pairHome(ctx);
    const client = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: ctx.confirmSpy, cp: cpConfig, schedule: (fn) => { timers.push(fn); return 0; } });
    expect(client.provider(HOME)).toBeNull();
    await client.activate(HOME);
    const home = client.provider(HOME);
    expect(home).toMatchObject({ homeId: HOME, origin: ORIGIN }); expect(typeof home.getAccessToken()).toBe("string");
    expect(client.provider("Bad_Id")).toBeNull();
    const before = home.getAccessToken(); await timers.at(-1)();
    // The scheduled callback starts an asynchronous refresh; wait for its
    // observable result rather than assuming the real HTTP exchange takes 100ms.
    await expect.poll(() => home.getAccessToken(), { timeout: 5000 }).not.toBe(before);
    client.deactivate(HOME); expect(client.provider(HOME)).toBeNull();
  });
  it("onAuthFailure refreshes once and reports whether to retry", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const old = ctx.client.provider(HOME).getAccessToken();
    expect(await ctx.client.onAuthFailure(HOME)).toBe(true);
    expect(ctx.client.provider(HOME).getAccessToken()).not.toBe(old);
    sessions.db.exec("UPDATE cloud_devices SET revoked=1");
    expect(await ctx.client.onAuthFailure(HOME)).toBe(false);
    expect(await ctx.client.onAuthFailure("nope")).toBe(false);
  });

  it.each([false, true])("a delayed revoked refresh preserves the replacement pairing (desktop grants %s)", async (desktopGrantsEnabled) => {
    const ctx = await setup();
    let original, received, reply;
    const arrived = new Promise((resolve) => { received = resolve; });
    const held = new Promise((resolve) => { reply = resolve; });
    const client = createCloudHomeClient({
      store: ctx.store, cp: cpConfig, cpEnvironment: "staging", appVersion: "1.9.0", confirmStepUp: ctx.confirmSpy, desktopGrantsEnabled,
      async fetch(url, init) {
        if (new URL(url).pathname === "/api/cloud/refresh" && JSON.parse(init.body).deviceId === original?.deviceId) {
          received();
          return held;
        }
        return ctx.net.fetchImpl(url, init);
      },
    });
    original = await pairHome({ client });
    const pending = client.resume(HOME);
    await arrived;
    let replacement;
    try {
      replacement = await pairHome({ client });
      expect(replacement.deviceId).not.toBe(original.deviceId);
      await client.activate(HOME);
    } finally { reply(Response.json({ reason: "revoked" }, { status: 403 })); }
    const refusal = await pending;
    expect(await ctx.store.load(HOME)).toMatchObject({ deviceId: replacement.deviceId });
    expect(refusal.disconnected).toBeUndefined();
    expect(client.provider(HOME)?.getAccessToken()).toEqual(expect.any(String));
    expect(await client.resume(HOME)).toEqual({ ok: true });
  });
});

describe("step-up, entirely in main", () => {
  it("confirms natively, signs the exact method/path/body with the assertion key, and retries with the held body", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const body = { link: "https://github.com/example/skill" };
    const response = await ctx.client.fetch(HOME, "/api/skills/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(response.status).toBe(200);
    expect(ctx.confirmSpy).toHaveBeenCalledTimes(1);
    expect(ctx.confirmSpy.mock.calls[0][0]).toEqual({ homeId: HOME, method: "POST", path: "/api/skills/import", body });
    const posts = reached.filter((r) => r.url === "/api/skills/import");
    expect(posts).toHaveLength(1); expect(posts[0].body).toEqual(body);
  });

  it("includes the query string in the signed purpose (DELETE with no body)", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const path = "/api/folder-trust?folder=%2Ftmp%2Ffixture";
    expect((await ctx.client.fetch(HOME, path, { method: "DELETE" })).status).toBe(200);
    expect(ctx.confirmSpy.mock.calls[0][0].path).toBe(path);
    expect(stepPurpose("DELETE", path, undefined)).toMatch(/^step:DELETE:\/api\/folder-trust\?folder=%2Ftmp%2Ffixture:[a-f0-9]{64}$/);
  });

  it("a cancelled confirmation changes nothing", async () => {
    const ctx = await setup({ confirm: async () => false }); await pairHome(ctx);
    const error = await rejects(ctx.client.fetch(HOME, "/api/skills/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link: "https://github.com/example/skill" }) }), "step-up-cancelled");
    expect(error.message).toBe(COPY.stepUpCancelled);
    expect(reached.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("the engine check sends and signs the very value the dialog showed", async () => {
    const cli = "/opt/tools/My Engine/run $$ {path}";
    const shown = [];
    const dialogBox = { showMessageBox: vi.fn(async (options) => { shown.push(options); return { response: 0 }; }) };
    const ctx = await setup({ confirm: createNativeStepUpConfirm({ systemPreferences: {}, dialog: dialogBox, platform: "linux" }) }); await pairHome(ctx);
    const response = await ctx.client.fetch(HOME, "/api/cli-test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cli, driver: "claude" }) });
    expect(response.status).toBe(200);
    expect(shown[0].detail.split("\n")).toContain(`Program: ${cli}`);
    const posts = reached.filter((r) => r.url === "/api/cli-test");
    expect(posts).toHaveLength(1); expect(posts[0].body.cli).toBe(cli);
  });

  it.each([
    ["a duplicate key, last one shown", '{"cli":"/opt/first","cli":"/opt/last"}', "/opt/last"],
  ])("the engine check reads the body as the home does: %s", async (_name, raw, expected) => {
    const shown = [];
    const dialogBox = { showMessageBox: vi.fn(async (options) => { shown.push(options); return { response: 0 }; }) };
    const ctx = await setup({ confirm: createNativeStepUpConfirm({ systemPreferences: {}, dialog: dialogBox, platform: "linux" }) }); await pairHome(ctx);
    expect((await ctx.client.fetch(HOME, "/api/cli-test", { method: "POST", headers: { "content-type": "application/json" }, body: raw })).status).toBe(200);
    expect(shown[0].detail.split("\n")).toContain(`Program: ${expected}`);
    expect(reached.filter((r) => r.url === "/api/cli-test")[0].body.cli).toBe(expected);
  });

  it.each([
    ["a right-to-left override", { "content-type": "application/json" }, JSON.stringify({ cli: "/opt/‮run" })],
    ["no cli", { "content-type": "application/json" }, JSON.stringify({ driver: "claude" })],
    ["a body not marked as JSON", { "content-type": "text/plain" }, JSON.stringify({ cli: "/opt/run" })],
  ])("the engine check is refused for %s: nothing signed, nothing runs", async (_name, headers, body) => {
    const dialogBox = { showMessageBox: vi.fn(async () => ({ response: 0 })) };
    const ctx = await setup({ confirm: createNativeStepUpConfirm({ systemPreferences: {}, dialog: dialogBox, platform: "linux" }) }); await pairHome(ctx);
    const error = await rejects(ctx.client.fetch(HOME, "/api/cli-test", { method: "POST", headers, body }), "step-up-refused");
    expect(error.message).toBe(COPY.stepUpRefused);
    expect(dialogBox.showMessageBox.mock.calls[0][0].buttons).toEqual(["Close"]);
    expect(reached.filter((r) => r.url === "/api/cli-test")).toHaveLength(0);
  });

  it("the engine check with a body that is not JSON: the proxy's step-up refuses it, and the home never asks to approve it", async () => {
    const dialogBox = { showMessageBox: vi.fn(async () => ({ response: 0 })) };
    const ctx = await setup({ confirm: createNativeStepUpConfirm({ systemPreferences: {}, dialog: dialogBox, platform: "linux" }) }); await pairHome(ctx);
    const headers = { "content-type": "application/json" };
    await rejects(ctx.client.stepUpRetry(HOME, "/api/cli-test", { method: "POST", headers, body: "/opt/run" }), "step-up-refused");
    expect(dialogBox.showMessageBox.mock.calls[0][0].buttons).toEqual(["Close"]);
    dialogBox.showMessageBox.mockClear();
    expect((await ctx.client.fetch(HOME, "/api/cli-test", { method: "POST", headers, body: "/opt/run" })).status).not.toBe(200);
    expect(dialogBox.showMessageBox).not.toHaveBeenCalled();
    expect(reached.filter((r) => r.url === "/api/cli-test")).toHaveLength(0);
  });

  it.each(["darwin", "win32", "linux"])("the engine check with an ampersand is refused on %s, and nothing runs", async (platform) => {
    const dialogBox = { showMessageBox: vi.fn(async () => ({ response: 0 })) };
    const promptTouchID = vi.fn(async () => {});
    const ctx = await setup({ confirm: createNativeStepUpConfirm({ systemPreferences: { canPromptTouchID: () => true, promptTouchID }, dialog: dialogBox, platform }) }); await pairHome(ctx);
    const body = JSON.stringify({ cli: "C:\\Tools\\My & Engine\\run.exe" });
    const error = await rejects(ctx.client.fetch(HOME, "/api/cli-test", { method: "POST", headers: { "content-type": "application/json" }, body }), "step-up-refused");
    expect(error.message).toBe(COPY.stepUpRefused);
    expect(promptTouchID).not.toHaveBeenCalled();
    expect(dialogBox.showMessageBox.mock.calls[0][0].buttons).toEqual(["Close"]);
    expect(dialogBox.showMessageBox.mock.calls[0][0].message).toContain("Hebrew or Arabic");
    expect(reached.filter((r) => r.url === "/api/cli-test")).toHaveLength(0);
  });

  it("a plain write needs no confirmation", async () => {
    const ctx = await setup(); await pairHome(ctx);
    expect((await ctx.client.fetch(HOME, "/api/bots")).status).toBe(200);
    expect(ctx.confirmSpy).not.toHaveBeenCalled();
  });
});

describe("STEPUP-LOCALES: the confirm's bot-name lookup (fetchHomeInfo) never steps up", () => {
  const IMPORT = ["/api/skills/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link: "https://github.com/example/skill" }) }];
  it("a home answering the lookup with 403 \"step-up required\" never opens a second confirm or asks for a step-up challenge", async () => {
    let client, looked;
    const ctx = await setup({ confirm: async ({ homeId }) => { looked = await client.fetchHomeInfo(homeId, "/api/bots?messages=0"); return true; } });
    client = ctx.client; await pairHome(ctx);
    await ctx.client.getAccessToken(HOME); // the session is open and fresh before counting
    answerOverride = { path: "/api/bots", status: 403, body: { error: "step-up required" } };
    const before = ctx.net.homeCalls().length;
    expect((await ctx.client.fetch(HOME, ...IMPORT)).status).toBe(200);
    expect(ctx.confirmSpy).toHaveBeenCalledTimes(1);
    expect(looked).toBeUndefined();
    const during = ctx.net.homeCalls().slice(before).map((call) => call.path);
    expect(during.filter((path) => path === "/api/bots?messages=0")).toHaveLength(1);
    expect(during.filter((path) => path === "/api/cloud/challenge")).toHaveLength(1); // the import's own step-up
    expect(during.filter((path) => path === "/api/cloud/refresh")).toHaveLength(0);
  });

  it("answers the bot list with the token in memory, in one GET, and nothing for anything else", async () => {
    const ctx = await setup(); await pairHome(ctx);
    await ctx.client.getAccessToken(HOME);
    answerOverride = { path: "/api/bots", status: 200, body: { bots: [{ id: "b1", name: "Ember" }] } };
    const before = ctx.net.homeCalls().length;
    expect(await ctx.client.fetchHomeInfo(HOME, "/api/bots?messages=0")).toEqual({ bots: [{ id: "b1", name: "Ember" }] });
    expect(ctx.net.homeCalls().slice(before)).toEqual([{ origin: ORIGIN, method: "GET", path: "/api/bots?messages=0" }]);
    for (const status of [302, 401, 403, 500]) {
      answerOverride = { path: "/api/bots", status, body: { error: "Sign in required" } };
      const start = ctx.net.homeCalls().length;
      expect(await ctx.client.fetchHomeInfo(HOME, "/api/bots?messages=0"), String(status)).toBeUndefined();
      expect(ctx.net.homeCalls().length - start, `${status}: no refresh, no retry`).toBe(1);
    }
    answerOverride = { path: "/api/bots", status: 200, body: { pad: "x".repeat(300 * 1024) } };
    const bigStart = ctx.net.homeCalls().length;
    expect(await ctx.client.fetchHomeInfo(HOME, "/api/bots?messages=0")).toBeUndefined();
    expect(ctx.net.homeCalls().length - bigStart, "300 KB: one request, no retry").toBe(1);
    for (const path of ["/api/config", "/api/bots", "/api/bots?messages=1"]) await expect(ctx.client.fetchHomeInfo(HOME, path)).rejects.toThrow(TypeError);
  });

  it("sends the session's current token, never follows a redirect, and passes the confirm's abort on", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const seen = [];
    const spyClient = createCloudHomeClient({ store: ctx.store, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging",
      fetch: async (url, init = {}) => { if (String(url).endsWith("/api/bots?messages=0")) { seen.push(init); return Response.json({ bots: [] }); } return ctx.net.fetchImpl(url, init); } });
    const token = await spyClient.getAccessToken(HOME);
    const controller = new AbortController();
    expect(await spyClient.fetchHomeInfo(HOME, "/api/bots?messages=0", { signal: controller.signal })).toEqual({ bots: [] });
    expect(seen).toHaveLength(1);
    expect(new Headers(seen[0].headers).get("authorization")).toBe(`Bearer ${token}`);
    expect([seen[0].method, seen[0].redirect]).toEqual(["GET", "manual"]);
    expect(seen[0].signal.aborted).toBe(false);
    controller.abort();
    expect(seen[0].signal.aborted).toBe(true);
  });

  it("makes no request without an open session or with an aborted signal, and drops an answer after the session changed", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const before = ctx.net.homeCalls().length;
    expect(await ctx.client.fetchHomeInfo("home-unknown", "/api/bots?messages=0")).toBeUndefined();
    expect(ctx.net.homeCalls().length).toBe(before);
    await ctx.client.getAccessToken(HOME);
    const aborted = new AbortController(); aborted.abort();
    const start = ctx.net.homeCalls().length;
    expect(await ctx.client.fetchHomeInfo(HOME, "/api/bots?messages=0", { signal: aborted.signal })).toBeUndefined();
    expect(ctx.net.homeCalls().length).toBe(start);
    answerOverride = { path: "/api/bots", status: 200, body: { bots: [] } };
    const pending = ctx.client.fetchHomeInfo(HOME, "/api/bots?messages=0");
    await ctx.client.unpair(HOME);
    expect(await pending).toBeUndefined();
  });

  it("makes no request for a session that is open but holds no token", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const before = ctx.net.homeCalls().length;
    // A new app run: a fresh client opens the session from the store, with no token yet.
    const fresh = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging" });
    await fresh.pinnedOrigin(HOME);
    expect(await fresh.fetchHomeInfo(HOME, "/api/bots?messages=0")).toBeUndefined();
    expect(ctx.net.homeCalls().length).toBe(before);
    await ctx.client.getAccessToken(HOME);
    ctx.client.deactivate(HOME); // the token is dropped, the session stays
    const start = ctx.net.homeCalls().length;
    expect(await ctx.client.fetchHomeInfo(HOME, "/api/bots?messages=0")).toBeUndefined();
    expect(ctx.net.homeCalls().length).toBe(start);
    expect(ctx.net.homeCalls().slice(before).filter((call) => call.path === "/api/bots?messages=0")).toHaveLength(0);
  });

  it("drops an answer when the home is re-pinned (a higher signed generation) while the lookup runs", async () => {
    const ctx = await setup(); await pairHome(ctx);
    let release, reachedLookup, lookupSignal;
    const arrived = new Promise((resolve) => { reachedLookup = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const realFetch = ctx.net.fetchImpl;
    // A 1 ms refresh window on the real clock (the fixture home uses real time too): every connect checks the pin again.
    const pinClient = createCloudHomeClient({ store: ctx.store, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging", refreshAfterMs: 1, schedule: () => undefined,
      fetch: async (url, init) => { if (String(url).endsWith("/api/bots?messages=0")) { lookupSignal = init.signal; reachedLookup(); await held; return Response.json({ bots: [{ id: "b1", name: "Ember" }] }); } return realFetch(url, init); } });
    await pinClient.getAccessToken(HOME);
    const pending = pinClient.fetchHomeInfo(HOME, "/api/bots?messages=0");
    await arrived;
    try {
      identityClaims = claimsFor({ generation: 2, homeKey: "home-key-B" });
      await new Promise((resolve) => setTimeout(resolve, 5)); // past the refresh window
      await pinClient.getAccessToken(HOME);
      expect(await ctx.store.load(HOME)).toMatchObject({ generation: 2, homeKey: "home-key-B" }); // the re-pin happened
    } finally { release(); }
    expect(await pending).toBeUndefined();
    expect(lookupSignal.aborted, "dropped for the re-pin, not for the 2 s timeout").toBe(false);
  });

  it("a body that stalls mid-read is abandoned at once when the confirm's signal aborts", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const realFetch = ctx.net.fetchImpl;
    let cancelled = false, readPending;
    const waiting = new Promise((resolve) => { readPending = resolve; });
    // One chunk, then a read that never completes: the abort must cancel that pending read. The cancel itself never
    // settles either, so the lookup only returns if it never waits for the cancel.
    const stalled = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{\"bots\":")); }, pull() { readPending(); return new Promise(() => {}); }, cancel() { cancelled = true; return new Promise(() => {}); } }, { highWaterMark: 0 });
    const stallClient = createCloudHomeClient({ store: ctx.store, fetch: async (url, init) => (String(url).includes("/api/bots?messages=0") ? new Response(stalled, { status: 200 }) : realFetch(url, init)),
      appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging" });
    await stallClient.getAccessToken(HOME);
    const controller = new AbortController();
    const pending = stallClient.fetchHomeInfo(HOME, "/api/bots?messages=0", { signal: controller.signal });
    await waiting; // fetchHomeInfo is now inside reader.read()
    controller.abort();
    const settled = await Promise.race([pending.then((value) => ({ value })), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500))]);
    expect(settled).toEqual({ value: undefined });
    expect(cancelled).toBe(true);
  });
});

describe("WP5 authorizeUpgrade (the engine sign-in WebSocket)", () => {
  const PATH = "/api/engine-login/codex?action=login";
  it("confirms natively once and returns Bearer + a step-up the home's own auth accepts for that exact GET", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const bare = await ctx.net.fetchImpl(ORIGIN + PATH, { headers: { authorization: `Bearer ${await ctx.client.getAccessToken(HOME)}` } });
    expect([bare.status, (await bare.json()).error]).toEqual([403, "step-up required"]);
    expect(ctx.confirmSpy).not.toHaveBeenCalled();
    const auth = await ctx.client.authorizeUpgrade(HOME, PATH);
    expect(ctx.confirmSpy).toHaveBeenCalledTimes(1);
    expect(ctx.confirmSpy.mock.calls[0][0]).toEqual({ homeId: HOME, method: "GET", path: PATH, body: {} });
    expect(auth.url).toBe(ORIGIN.replace("https:", "wss:") + PATH);
    expect(Object.keys(auth.headers).sort()).toEqual(["authorization", "x-murage-step-up"]);
    const ok = await ctx.net.fetchImpl(ORIGIN + PATH, { headers: auth.headers });
    expect([ok.status, (await ok.json()).reachedHandler]).toEqual([200, true]);
    // a different engine/action needs its own assertion: the purpose binds the path
    const replay = await ctx.net.fetchImpl(ORIGIN + "/api/engine-login/claudeAgent?action=login", { headers: auth.headers });
    expect(replay.status).toBe(403);
  });
  it("a cancelled confirmation yields no headers, and a non-/api path is refused before anything is sent", async () => {
    const ctx = await setup({ confirm: async () => false }); await pairHome(ctx);
    await rejects(ctx.client.authorizeUpgrade(HOME, PATH), "step-up-cancelled");
    await expect(ctx.client.authorizeUpgrade(HOME, "/x")).rejects.toThrow(TypeError);
    await expect(ctx.client.authorizeUpgrade(HOME, "//evil/api/x")).rejects.toThrow(TypeError);
  });
});

describe("pinning", () => {
  const protectedCalls = (ctx) => ctx.net.homeCalls().filter((c) => c.path.startsWith("/api/bots"));
  /** Pair, then start a "new app run": a fresh client whose pin comes only from the store. */
  async function pairedThen(mutate = () => {}) {
    const ctx = await setup(); await pairHome(ctx);
    const fresh = () => createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: ctx.confirmSpy, cp: cpConfig });
    mutate(); return { ...ctx, fresh };
  }
  it.each([
    ["a different homeId in the signed identity", () => { identityClaims = claimsFor({ homeId: "other-home" }); }],
    ["a different publicOrigin", () => { identityClaims = claimsFor({ publicOrigin: "https://evil.example" }); }],
    ["a changed homeKey at the same generation", () => { identityClaims = claimsFor({ homeKey: "home-key-B" }); }],
    ["an identity signed by another key", () => { identitySigner = otherKey.privateKey; }],
    ["a different environmentId, even with a higher generation", () => { identityClaims = claimsFor({ generation: 2 }); sessions.environmentId = "another-environment"; }],
  ])("refuses %s and sends no protected request", async (_name, mutate) => {
    const ctx = await pairedThen(mutate), before = protectedCalls(ctx).length;
    const error = await rejects(ctx.fresh().fetch(HOME, "/api/bots"), "pin-mismatch");
    expect(error.message).toBe(COPY.pinMismatch);
    expect(protectedCalls(ctx).length).toBe(before);
  });

  // SWEEP-1210 SP05 (ledger SP05, SEAN-RULED FIX-ALL-99): a genuine CP-signed key an hour out of date on this clock is still
  // refused with no protected request, but it is told as the clock (the usual cause), not as a different home.
  it("refuses an expired identity, names the clock, and sends no protected request", async () => {
    const ctx = await pairedThen(() => { identityClaims = claimsFor({ issuedAt: Date.now() - 7_200_000, expiresAt: Date.now() - 3_600_000 }); }), before = protectedCalls(ctx).length;
    const error = await rejects(ctx.fresh().fetch(HOME, "/api/bots"), "clock-off");
    expect(error.message).toBe(COPY.clockOff);
    expect(protectedCalls(ctx).length).toBe(before);
  });

  it("refuses a rolled-back generation after a valid upgrade", async () => {
    const ctx = await pairedThen(() => { identityClaims = claimsFor({ generation: 3 }); });
    expect((await ctx.fresh().fetch(HOME, "/api/bots")).status).toBe(200);
    identityClaims = claimsFor({ generation: 2 }); const before = protectedCalls(ctx).length;
    await rejects(ctx.fresh().fetch(HOME, "/api/bots"), "pin-mismatch");
    expect(protectedCalls(ctx).length).toBe(before);
  });

  it("accepts a higher generation only with a valid CP signature, and re-pins it", async () => {
    const ctx = await pairedThen(() => { identityClaims = claimsFor({ generation: 2, homeKey: "home-key-B" }); });
    expect((await ctx.fresh().fetch(HOME, "/api/bots")).status).toBe(200);
    expect(await ctx.store.load(HOME)).toMatchObject({ generation: 2, homeKey: "home-key-B" });
    identityClaims = claimsFor({ generation: 2, homeKey: "home-key-A" }); // the old key at the new generation
    await rejects(ctx.fresh().fetch(HOME, "/api/bots"), "pin-mismatch");
  });

  it("refuses a higher generation whose signature is not the CP's, and keeps the old pin", async () => {
    const ctx = await pairedThen(() => { identityClaims = claimsFor({ generation: 2, homeKey: "home-key-B" }); identitySigner = otherKey.privateKey; });
    await rejects(ctx.fresh().fetch(HOME, "/api/bots"), "pin-mismatch");
    expect(await ctx.store.load(HOME)).toMatchObject({ generation: 1, homeKey: "home-key-A" });
  });

  it("verifyHomeKey rejects a tampered payload, a private JWK and unknown fields, and accepts a good one", () => {
    const good = envelope(claimsFor({ generation: 2 }));
    const forged = { ...good, payload: Buffer.from(JSON.stringify(claimsFor({ generation: 9 }))).toString("base64url") };
    expect(() => verifyHomeKey(forged, cpJwk)).toThrow(CloudHomeError);
    expect(() => verifyHomeKey(good, { ...cpJwk, d: "x" })).toThrow(CloudHomeError);
    expect(() => verifyHomeKey(envelope({ ...claimsFor(), extra: 1 }), cpJwk)).toThrow(CloudHomeError);
    expect(verifyHomeKey(good, cpJwk).generation).toBe(2);
  });
});

describe("storage policy", () => {
  it("refuses Linux basic_text even with the plaintext opt-in set, pairs nothing and stores nothing", async () => {
    vi.stubEnv("MURAGE_ALLOW_PLAINTEXT_SECRETS", "1");
    const ctx = await setup({ backend: "basic_text", platform: "linux" });
    await expect(pairHome(ctx)).rejects.toMatchObject({ code: "store-refused", message: LINUX_KEYRING_REQUIRED });
    expect(ctx.net.calls.some((c) => c.path === "/api/cloud/pair")).toBe(false); // refused before the home was touched
    expect(await ctx.store.list()).toEqual([]);
    await expect(ctx.store.save({ homeId: HOME, cpEnvironment: "staging", publicOrigin: ORIGIN, environmentId: "e", homeKey: "k", generation: 1, deviceId: "d", account: "a", sessionPrivateKey: "s", assertionPrivateKey: "t", pinnedAt: 1 }))
      .rejects.toMatchObject({ code: "store-refused" });
  });
  it("a Linux keyring (gnome_libsecret) is accepted, and the store refuses identical session and assertion keys", async () => {
    const ctx = await setup({ backend: "gnome_libsecret", platform: "linux" });
    await pairHome(ctx);
    const record = await ctx.store.load(HOME);
    await expect(ctx.store.save({ ...record, assertionPrivateKey: record.sessionPrivateKey })).rejects.toMatchObject({ code: "invalid-record" });
  });
  it("an unavailable store on any platform refuses", async () => {
    const store = createCloudHomeStore({ safeStorage: safeStorage("x", false), directory: join(root, "s2"), platform: "darwin" });
    await expect(store.assertWritable()).rejects.toMatchObject({ code: "store-refused" });
  });
  it("generated device keys are two different ed25519 pairs", () => {
    const keys = generateDeviceKeys();
    expect(keys.sessionPublicKey).not.toBe(keys.assertionPublicKey); expect(keys.sessionPrivateKey).not.toBe(keys.assertionPrivateKey);
  });
});

describe("version and reachability", () => {
  it("refuses a major-version mismatch with 'the versions need to match' and writes nothing", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const fresh = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "2.0.0", confirmStepUp: ctx.confirmSpy, cp: cpConfig });
    const error = await rejects(fresh.fetch(HOME, "/api/skills/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ link: "https://x.example/a" }) }), "version-mismatch");
    expect(error.message).toBe("the versions need to match");
    expect(reached.filter((r) => r.method === "POST")).toHaveLength(0);
    expect(ctx.confirmSpy).not.toHaveBeenCalled();
  });
  it("a major mismatch right after pairing forgets the new pairing locally", async () => {
    healthVersion = "3.0.0";
    const ctx = await setup(); await rejects(pairHome(ctx), "version-mismatch");
    expect(await ctx.store.list()).toEqual([]);
  });
  it("a minor/patch difference is fine", async () => {
    healthVersion = "1.0.0"; const ctx = await setup({ appVersion: "1.9.9" }); await pairHome(ctx);
    expect((await ctx.client.fetch(HOME, "/api/bots")).status).toBe(200);
  });
  it.each([401, 403, 404, 409, 429])("a health %s refusal is a hard failure, not a startup outage", async status => {
    const ctx = await setup(); await pairHome(ctx);
    const fresh = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig });
    answerOverride = { path: "/api/health", status, body: { error: "Fixture refusal" } };
    await expect(fresh.status(HOME)).resolves.toMatchObject({ ok: false, code: "sign-in-refused", message: COPY.signInRefused });
  });

  it.each([502, 504, 521, 522, 523, 524, 530])("a startup/proxy %s remains eligible for reconnect grace", async status => {
    const ctx = await setup(); await pairHome(ctx);
    const fresh = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig });
    answerOverride = { path: "/api/health", status, body: {} };
    await expect(fresh.status(HOME)).resolves.toMatchObject({ ok: false, code: "unreachable" });
  });

  it("an unreachable home fails the write at once: one attempt, no queue, no retry", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const fresh = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: ctx.confirmSpy, cp: cpConfig });
    down = true; const before = ctx.net.calls.length, started = Date.now();
    const error = await rejects(fresh.fetch(HOME, "/api/bots/b1/respond", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) }), "unreachable");
    expect(error.message).toBe("Your Cloud home isn't reachable");
    expect(ctx.net.calls.length - before).toBe(1); expect(Date.now() - started).toBeLessThan(1000);
    await new Promise((r) => setTimeout(r, 150)); down = false;
    expect(ctx.net.calls.length - before).toBe(1); // nothing was queued and replayed
    expect(reached.filter((r) => r.url.endsWith("/respond"))).toHaveLength(0);
  });
  it.each([502, 504, 522, 530])("a gateway status %i from the edge is also 'not reachable'", async (status) => {
    const ctx = await setup(); await pairHome(ctx);
    await ctx.client.getAccessToken(HOME); httpStatusOverride = status;
    await rejects(ctx.client.fetch(HOME, "/api/bots"), "unreachable");
  });
});

describe("native step-up confirmation", () => {
  const dialog = (response) => ({ showMessageBox: vi.fn(async () => ({ response })) });
  it("uses Touch ID on a Mac that can prompt; the reason names the action in words, never the query or the body", async () => {
    const systemPreferences = { canPromptTouchID: () => true, promptTouchID: vi.fn(async () => undefined) };
    const d = dialog(1);
    const confirm = createNativeStepUpConfirm({ systemPreferences, dialog: d, platform: "darwin" });
    // An unknown action always uses the dialog (Touch ID cannot show its request line); Cancel is the default.
    expect(await confirm({ method: "POST", path: "/api/x?secret=1", body: { token: "s3cret" } })).toBe(false);
    expect(systemPreferences.promptTouchID).not.toHaveBeenCalled();
    const options = d.showMessageBox.mock.calls[0][0];
    expect(options.message).toBe("Make a change on your Cloud home");
    expect(options.detail.endsWith("POST /api/x?...")).toBe(true);
    expect(JSON.stringify(options)).not.toMatch(/secret|s3cret/);
    expect(await confirm({ method: "POST", path: "/api/routines/r-1/run" })).toBe(true);
    expect(systemPreferences.promptTouchID.mock.calls[0][0]).toBe("Run a routine now");
    expect(JSON.stringify(systemPreferences.promptTouchID.mock.calls)).not.toMatch(/secret|s3cret/);
  });
  it("a cancelled Touch ID is a no", async () => {
    const systemPreferences = { canPromptTouchID: () => true, promptTouchID: async () => { throw new Error("cancelled"); } };
    expect(await createNativeStepUpConfirm({ systemPreferences, dialog: dialog(0), platform: "darwin" })({ method: "POST", path: "/api/routines/r-1/run" })).toBe(false);
  });
  it("falls back to a confirm dialog without Touch ID and elsewhere; Cancel is a no", async () => {
    const yes = dialog(0), no = dialog(1);
    expect(await createNativeStepUpConfirm({ systemPreferences: { canPromptTouchID: () => false }, dialog: yes, platform: "darwin" })({ method: "PUT", path: "/a" })).toBe(true);
    expect(await createNativeStepUpConfirm({ systemPreferences: {}, dialog: no, platform: "linux", getWindow: () => ({ id: 1 }) })({ method: "PUT", path: "/a" })).toBe(false);
    expect(no.showMessageBox.mock.calls[0]).toHaveLength(2);
  });
});

describe("door v2: the pending key's states", () => {
  it("door: refuses a ticket bound to another key before any request", async () => {
    const ctx = await setup();
    await ctx.client.startConnect();
    const other = generateDeviceKeys();
    const error = await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bindOfKey(other.sessionPublicKey)))), "other-connect");
    expect(error.message).toBe(COPY.otherConnect);
    await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(undefined))), "other-connect"); // a ticket with no bind at all
    expect(ctx.net.homeCalls()).toEqual([]);
    expect((await ctx.client.connectStatus()).lastResult).toMatchObject({ code: "other-connect", message: COPY.otherConnect });
    expect((await ctx.store.loadPending()).attempted).toBeUndefined();
  });

  it("door: lost answer keeps the key and retries as known device", async () => {
    const ctx = await setup();
    const firstDesktop = (await pairHome(ctx)).deviceId; // this home already has a desktop: a second one needs a completed pair hold
    await ctx.client.startConnect();
    const bind = openedBind();
    const key = (await ctx.store.loadPending()).sessionPublicKey;
    loseAnswerOf = "/api/cloud/enter";
    const lost = await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bind, { pairHold: "hold-0123456789abcdef" }))), "lost");
    expect(lost.message).toBe(COPY.lostAnswer);
    expect(desktops()).toHaveLength(2); // the home did enroll it, and spent the hold
    const enrolledAtHome = desktops().find((id) => id !== firstDesktop);
    const kept = await ctx.store.loadPending();
    expect(kept.sessionPublicKey).toBe(key);
    expect(kept.attempted).toMatchObject({ homeId: HOME, origin: ORIGIN });
    expect(kept.enrolled).toBeUndefined();
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: true, attempted: true, lastResult: { code: "lost", message: COPY.lostAnswer } });
    // Connect again reuses the same key and reopens the same page; the site mints a new ticket for the same k, with no hold.
    await ctx.client.startConnect();
    expect(openedBind()).toBe(bind);
    expect((await ctx.store.loadPending()).attempted).toMatchObject({ homeId: HOME });
    const done = await ctx.client.acceptDoorLink(doorLink(doorTicket(bind)));
    expect(desktops()).toHaveLength(2);
    expect(done.deviceId).toBe(enrolledAtHome); // the same device id: the home found the key as known
    expect(await ctx.store.loadPending()).toBeNull();
    expect((await ctx.client.connectStatus()).lastResult).toBeNull();
    expect((await ctx.client.fetch(HOME, "/api/bots")).status).toBe(200);
  });

  it("door: 403 reasons map to copy", async () => {
    const ctx = await setup();
    await ctx.client.startConnect();
    const bind = openedBind();
    const cases = [
      ["expired", "expired", COPY.linkExpired],
      ["hold_required", "hold-required", COPY.holdRequired],
      ["too_many_devices", "too-many-devices", COPY.tooManyDevices],
      ["refused", "refused", COPY.connectRefused],
    ];
    for (const [reason, code, message] of cases) {
      answerOverride = { path: "/api/cloud/enter", status: 403, body: { error: "Door refused", reason } };
      const error = await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bind))), code);
      expect(error.message).toBe(message);
      expect((await ctx.client.connectStatus()).lastResult).toMatchObject({ code, message });
      const pending = await ctx.store.loadPending();
      expect(pending.attempted).toBeUndefined(); // the home answered and enrolled nothing: back to made
      expect(pending.lastResult).toMatchObject({ code, message });
    }
    // door2s (DESIGN3 4.3, changed by intent): a reason this app does not know is not a recognised refusal, so the key stays bound.
    answerOverride = { path: "/api/cloud/enter", status: 403, body: { error: "Door refused", reason: "something_new" } };
    expect((await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bind))), "lost")).message).toBe(COPY.lostAnswer);
    expect((await ctx.store.loadPending()).attempted).toBeDefined();
    // The real home's refusal for an expired ticket comes back the same way.
    answerOverride = null;
    await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bind, { issuedAt: Date.now() - 120_000, stepUpAt: Date.now() - 120_000, expiresAt: Date.now() - 61_000 }))), "expired");
    answerOverride = { path: "/api/cloud/enter", status: 503, body: { error: "busy" } };
    await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bind))), "home-busy");
    answerOverride = { path: "/api/cloud/enter", status: 500, body: {} };
    await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(bind))), "lost"); // a 5xx says nothing about what the home did
    for (const message of Object.values(COPY)) expect(message).not.toMatch(/\u2014|\b(?:safe|safely|safety|unsafe)\b/i);
  });

  it("door: 429 keeps the key with retry-after", async () => {
    const ctx = await setup();
    await ctx.client.startConnect();
    const key = (await ctx.store.loadPending()).sessionPublicKey;
    answerOverride = { path: "/api/cloud/enter", status: 429, body: { error: "Too many attempts" }, headers: { "retry-after": "600" } };
    const error = await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(openedBind()))), "too-many-tries");
    expect(error.message).toBe(COPY.tooManyTries);
    expect(COPY.tooManyTries).toBe("Too many tries. Wait ten minutes, then press Connect again.");
    const status = await ctx.client.connectStatus();
    expect(status).toMatchObject({ pending: true, attempted: false, lastResult: { code: "too-many-tries", retryAfterMs: 600_000 } });
    expect((await ctx.store.loadPending()).sessionPublicKey).toBe(key);
    await ctx.client.startConnect();
    expect((await ctx.store.loadPending()).sessionPublicKey).toBe(key); // the next Connect reuses it
  });

  it("connect: made pending expires at 10 min, attempted never", async () => {
    let clock = Date.now();
    // The home's signed identity is checked against the client's clock: keep it current as the clock moves.
    const signedAt = (time) => { identityClaims = claimsFor({ issuedAt: time - 1000, expiresAt: time + 600_000 }); };
    const ctx = await setup({ now: () => clock });
    await ctx.client.startConnect();
    const firstBind = openedBind();
    clock += 9 * 60_000;
    expect((await ctx.client.connectStatus()).pending).toBe(true);
    clock += 61_000;
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: false, lastResult: { code: "took-too-long", message: COPY.tookTooLong } });
    expect(await ctx.store.loadPending()).toBeNull();
    expect(await ctx.client.acceptDoorLink(doorLink(doorTicket(firstBind)))).toEqual({ ignored: true }); // no matching pending key
    expect(ctx.net.homeCalls()).toEqual([]);
    // A new Connect makes a new key; its redeem is attempted and the answer is lost.
    await ctx.client.startConnect();
    expect(openedBind()).not.toBe(firstBind);
    signedAt(clock);
    loseAnswerOf = "/api/cloud/enter";
    await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(openedBind()))), "lost");
    clock += 24 * 60 * 60_000;
    signedAt(clock);
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: true, attempted: true });
    expect((await ctx.store.loadPending()).attempted).toBeTruthy();
    // A fresh process over the same storage still holds it, and still finishes with it.
    const again = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging", now: () => clock, openExternal: async (url) => { opened.push(url); } });
    expect(await again.connectStatus()).toMatchObject({ pending: true, attempted: true, lastResult: null }); // the words fade after ten minutes; the key does not
    const done = await again.acceptDoorLink(doorLink(doorTicket(openedBind())));
    expect(done.deviceId).toBe(desktops()[0]);
    expect(desktops()).toHaveLength(1);
  });

  it("connect: cancel after lost answer", async () => {
    const ctx = await setup();
    await ctx.client.startConnect();
    loseAnswerOf = "/api/cloud/enter";
    await rejects(ctx.client.acceptDoorLink(doorLink(doorTicket(openedBind()))), "lost");
    expect(await ctx.client.cancelConnect()).toEqual({ pending: false });
    expect(await ctx.store.loadPending()).toBeNull();
    const status = await ctx.client.connectStatus();
    expect(status).toMatchObject({ pending: false, attempted: false, lastResult: { code: "remove-on-my-cloud", message: COPY.removeOnMyCloud } });
    expect(COPY.removeOnMyCloud).toBe("If this computer appears on My Cloud, remove it there.");
    // A Cancel with nothing attempted says nothing.
    await ctx.client.startConnect();
    await ctx.client.cancelConnect();
    expect((await ctx.client.connectStatus()).lastResult).toBeNull();
  });
});

describe("NOTIFY-EVERYWHERE-1019 S4a: beforeSend and the session generation", () => {
  it("runs before the first send, the 401 refresh retry and the step-up retry, and a throw stops each send", async () => {
    const ctx = await setup(); await pairHome(ctx);
    await ctx.client.getAccessToken(HOME);
    // first send
    const calls = [];
    await ctx.client.fetch(HOME, "/api/bots", { beforeSend: () => { calls.push(ctx.net.homeCalls().length); } });
    expect(calls).toHaveLength(1);
    // 401 refresh retry: two sends, two hook calls, each before its own send
    sessions.db.exec("DELETE FROM cloud_access");
    const sendsBefore = ctx.net.homeCalls().filter((c) => c.path === "/api/bots").length; let seen = 0;
    await ctx.client.fetch(HOME, "/api/bots", { beforeSend: () => { seen += 1; } });
    expect(seen).toBe(2);
    expect(ctx.net.homeCalls().filter((c) => c.path === "/api/bots").length - sendsBefore).toBe(2);
    // step-up retry: first send answered 403 step-up required, the retry carries the assertion
    answerOverride = { path: "/api/bots", status: 403, body: { error: "step-up required" } };
    let hooks = 0;
    await ctx.client.fetch(HOME, "/api/bots", { beforeSend: () => { hooks += 1; } }).catch(() => {});
    expect(hooks).toBe(2);
    // a throw before the retry stops the retry
    let n = 0;
    const stop = new Error("stopped");
    await expect(ctx.client.fetch(HOME, "/api/bots", { beforeSend: () => { n += 1; if (n === 2) throw stop; } })).rejects.toBe(stop);
  });

  it("nothing yields between the guard passing and the request leaving (no await after beforeSend)", async () => {
    const ctx = await setup(); await pairHome(ctx);
    await ctx.client.getAccessToken(HOME);
    let leftInSameTick = null;
    await ctx.client.fetch(HOME, "/api/bots", { beforeSend: () => {
      const before = ctx.net.calls.length;
      queueMicrotask(() => { leftInSameTick = ctx.net.calls.length > before; });
    } });
    expect(leftInSameTick).toBe(true);
  });

  it("the session generation changes on refresh and disconnect but not on a per-request connect that reuses the session", async () => {
    const ctx = await setup(); await pairHome(ctx);
    await ctx.client.getAccessToken(HOME);
    const g0 = ctx.client.sessionGeneration(HOME);
    await ctx.client.fetch(HOME, "/api/bots");
    await ctx.client.getAccessToken(HOME);
    expect(ctx.client.sessionGeneration(HOME)).toBe(g0);
    sessions.db.exec("DELETE FROM cloud_access");
    await ctx.client.fetch(HOME, "/api/bots");
    expect(ctx.client.sessionGeneration(HOME)).toBeGreaterThan(g0);
    const g1 = ctx.client.sessionGeneration(HOME);
    ctx.client.forgetTokens();
    expect(ctx.client.sessionGeneration(HOME)).toBeGreaterThan(g1);
  });
});

describe("BUYCONNECT: Get Murage Cloud and Connect my Cloud start a Connect that waits for the purchase", () => {
  it("step 1: the same sealed key opens plans (buy) or My Cloud (cloud) with from=app; a plain Connect is unchanged", async () => {
    const ctx = await setup();
    await ctx.client.startConnect({ via: "buy" });
    const bind = bindOfKey((await ctx.store.loadPending()).sessionPublicKey);
    expect(opened.at(-1)).toBe(`${SITE}/home/cloud/plans?k=${bind}&from=app`);
    await ctx.client.startConnect({ via: "cloud" });
    expect(opened.at(-1)).toBe(`${SITE}/home/cloud?k=${bind}&from=app`); // the unenrolled key is reused: the bind the checkout holds stays valid
    await ctx.client.startConnect();
    // BCAPP2 item 3: My Cloud's Connect the Murage app (a plain start) carries from=app too, so the site continues on its own.
    expect(opened.at(-1)).toBe(`${SITE}/home/cloud/connect-app?k=${bind}&from=app`);
    await rejects(ctx.client.startConnect({ via: "elsewhere" }), "pairing-refused");
  });

  it("BCAPP2 item 4: a Buy and a murage://connect-cloud started together seal ONE key, and both browsers carry its k", async () => {
    const ctx = await setup();
    await Promise.all([ctx.client.startConnect({ via: "buy" }), ctx.client.startConnect()]);
    const bind = bindOfKey((await ctx.store.loadPending()).sessionPublicKey);
    expect(opened.slice(-2).map((url) => new URL(url).searchParams.get("k"))).toEqual([bind, bind]);
  });

  it("cold-start Buy and Connect my Cloud share one pending key when the first read is slow", async () => {
    const ctx = await setup();
    const reads = [];
    let released = false;
    const saved = [];
    const store = {
      ...ctx.store,
      loadPending: () => released ? Promise.resolve(null) : new Promise((resolve) => reads.push(resolve)),
      savePending: async (next) => { saved.push(next); return ctx.store.savePending(next); },
    };
    let made = 0;
    const generateKeys = () => { made += 1; return generateDeviceKeys(); };
    const client = createCloudHomeClient({ store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging",
      generateKeys, openExternal: async (url) => { opened.push(url); } });
    const before = opened.length;
    const both = Promise.all([client.startConnect({ via: "buy" }), client.startConnect({ via: "cloud" })]);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(2));
    reads[0](null); // Buy's read lands first, and Buy saves its key
    await vi.waitFor(() => expect(saved.length).toBe(1));
    released = true;
    for (const resolve of reads.slice(1)) resolve(null); // Connect's slower read lands after the save
    await both;
    expect(saved.length).toBeGreaterThanOrEqual(1);
    expect(new Set(saved.map((entry) => entry.sessionPublicKey)).size).toBe(1);
    expect(made).toBe(1);
    const ks = opened.slice(before).map((url) => new URL(url).searchParams.get("k"));
    expect(ks.length).toBe(2);
    expect(new Set(ks).size).toBe(1);
  });

  it("BCAPP2 item 5: a second purchase start reuses the key and keeps the FIRST purchase start, so the cap stays two hours from it", async () => {
    let clock = Date.now();
    const ctx = await setup({ now: () => clock });
    await ctx.client.startConnect({ via: "buy" });
    const started = clock, key = (await ctx.store.loadPending()).sessionPublicKey;
    clock += 119 * 60_000;
    await ctx.client.startConnect({ via: "cloud" });
    expect((await ctx.store.loadPending()).sessionPublicKey).toBe(key);
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: true, startedAt: started, windowMs: 2 * 60 * 60_000 });
    clock = started + 2 * 60 * 60_000 + 1000;
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: false, lastResult: { code: "setup-took-too-long" } });
  });

  it("G4: a Connect started from a purchase waits up to two hours, survives a restart, and connects on the door link", async () => {
    const start = Date.now() - 100 * 60_000; // started 100 minutes ago (setup can take 45)
    let clock = start;
    const ctx = await setup({ now: () => clock });
    await ctx.client.startConnect({ via: "buy" });
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: true, via: "buy", windowMs: 2 * 60 * 60_000 });
    clock = start + 45 * 60_000;
    expect((await ctx.client.connectStatus()).pending).toBe(true);
    clock = Date.now();
    // The app restarted: a fresh client over the same sealed store still holds the purchase Connect.
    const again = createCloudHomeClient({ store: ctx.store, fetch: ctx.net.fetchImpl, appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging", now: () => clock, openExternal: async (url) => { opened.push(url); } });
    expect(await again.connectStatus()).toMatchObject({ pending: true, via: "buy", windowMs: 2 * 60 * 60_000 });
    const done = await again.acceptDoorLink(doorLink(doorTicket(openedBind())));
    expect(done.deviceId).toBe(desktops()[0]);
  });

  it("G4: the purchase Connect ends after two hours with its own words; a plain Connect still ends after ten minutes", async () => {
    let clock = Date.now();
    const ctx = await setup({ now: () => clock });
    await ctx.client.startConnect({ via: "cloud" });
    clock += 2 * 60 * 60_000 - 1000;
    expect((await ctx.client.connectStatus()).pending).toBe(true);
    clock += 2000;
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: false, lastResult: { code: "setup-took-too-long", message: COPY.setupTookTooLong } });
    expect(await ctx.store.loadPending()).toBeNull();
    await ctx.client.startConnect();
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: true, windowMs: 10 * 60_000 });
    expect((await ctx.client.connectStatus()).via).toBeUndefined();
    clock += 10 * 60_000 + 1000;
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: false, lastResult: { code: "took-too-long" } });
    for (const message of [COPY.setupTookTooLong]) expect(message).not.toMatch(/[\u2013\u2014]|\b(?:safe|unsafe|safety|free|forge)\b|will fail/i);
  });

  it("G4: My Cloud's Connect the Murage app (murage://connect-cloud, a plain start) during a purchase keeps its two hours and its key", async () => {
    let clock = Date.now();
    const ctx = await setup({ now: () => clock });
    await ctx.client.startConnect({ via: "buy" });
    const started = clock, key = (await ctx.store.loadPending()).sessionPublicKey;
    clock += 30 * 60_000;
    await ctx.client.startConnect(); // what main runs for murage://connect-cloud
    expect(await ctx.client.connectStatus()).toMatchObject({ pending: true, via: "buy", startedAt: started, windowMs: 2 * 60 * 60_000 });
    expect((await ctx.store.loadPending()).sessionPublicKey).toBe(key);
    clock = started + 2 * 60 * 60_000 + 1000; // the cap counts from the purchase start, not from the later press
    expect((await ctx.client.connectStatus()).pending).toBe(false);
  });

  it("G12: connect status names the site, so Manage plan opens its billing page", async () => {
    const ctx = await setup();
    expect((await ctx.client.connectStatus()).site).toBe(SITE);
  });
});

describe("SWEEP-1210 SP05: a PC clock that is off", () => {
  // Pairing reads and verifies the home's signed identity on this computer's clock (readIdentity -> verifyHomeKey).
  const pairAt = async (skewMs, claims = claimsFor()) => {
    identityClaims = claims;
    const ctx = await setup({ now: () => Date.now() + skewMs });
    return pairHome(ctx);
  };
  it("a clock 3 minutes behind still pairs", async () => {
    await expect(pairAt(-3 * 60_000)).resolves.toMatchObject({ homeId: HOME, generation: 1 });
  });
  it("a clock 3 minutes ahead accepts a key that expires within those minutes", async () => {
    const t = Date.now();
    await expect(pairAt(3 * 60_000, claimsFor({ issuedAt: t - 1000, expiresAt: t + 60_000 }))).resolves.toMatchObject({ homeId: HOME, generation: 1 });
  });
  it("a clock hours off names the clock, not pairing", async () => {
    for (const skew of [-2 * 60 * 60_000, 2 * 60 * 60_000]) {
      const error = await rejects(pairAt(skew), "clock-off");
      expect(error.message).toBe(COPY.clockOff);
      expect(error.message).not.toMatch(/pair/i);
      expect(error.message).toMatch(/clock/i);
      if (server?.listening) { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
      if (sessions?.db.isOpen) sessions.db.close();
    }
  });
  it("a forged identity is still refused as a pin mismatch, whatever the clock", async () => {
    identitySigner = otherKey.privateKey;
    await rejects(pairAt(-3 * 60_000), "pin-mismatch");
  });
});
