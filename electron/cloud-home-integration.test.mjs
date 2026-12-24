// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 integration (WP1 + WP2): installCloudHome wired to the REAL Cloud-home client, proxying to the REAL in-process
// home (CloudSessions + createCloudRequestAuth). Proves: client.provider feeds the proxy, a 401 / 403 session-invalid
// triggers client.onAuthFailure once and ONE retry (a write only when it carries ?autoRetry, H211); a step-up 403 is driven from main (WP4): native confirm, one signed retry of the
// same bytes, deny means the original 403; a write while unreachable fails at once and is never replayed; door410: no old CP pairing route.
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CloudSessions } from "../server/cloud-sessions.ts";
import { cloudBodies, createCloudRequestAuth } from "../server/cloud-request-auth.ts";
import { createCloudHomeClient } from "./cloud-home-client.mjs";
import { registerCloudHomeIpc } from "./cloud-home-ipc.mjs";
import { installCloudHome } from "./cloud-home-window.mjs";
import { createCloudHomeStore, generateDeviceKeys } from "./cloud-home-store.mjs";
import { describeStepUp } from "./cloud-step-up-label.mjs";

const ORIGIN = "https://home.example", CP = "https://cp.test", HOME = "home-1", ACCOUNT = "owner-1", BOOTSTRAP = "fixture-bootstrap-key-32-characters";
const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const otherKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const cpJwk = cpKey.publicKey.export({ format: "jwk" });
const cpConfig = { staging: { baseUrl: CP, jwk: cpJwk }, prod: { baseUrl: "https://prod.test", jwk: null } };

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

let root, sessions, server, identityClaims, identitySigner, healthVersion, reached, down, httpStatusOverride, cpUseConnect;
const OLD_PAIRING_ROUTE = /^\/v1\/homes\/[\w-]{1,128}\/pairing\/(start|code|device)$|^\/v1\/account\/homes\/[\w-]{1,128}\/desktop-code$|^\/v1\/pairing\/desktop$/;
const appPaths = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wp2-")); vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  identityClaims = claimsFor(); identitySigner = cpKey.privateKey; healthVersion = "1.4.2"; reached = []; down = false; httpStatusOverride = null; cpUseConnect = false; appPaths.length = 0;
});
afterEach(async () => {
  if (server?.listening) { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
  if (sessions?.db.isOpen) sessions.db.close(); rmSync(root, { recursive: true, force: true }); vi.unstubAllEnvs();
});

async function startHome() {
  sessions = new CloudSessions(new DatabaseSync(join(root, "s.db")));
  const auth = createCloudRequestAuth({ sessions, publicOrigin: ORIGIN, bootstrapSecret: () => BOOTSTRAP, homeIdentity: () => ({ homeKey: envelope(identityClaims, identitySigner) }),
    // Stands in for the CP-signed pair-hold proof check (b1b-identity verifiedRecoveryHold, tested in cloud-auth-api.test.ts).
    // The fixture CP's proof: the hold and the device it was spent on (its digest), exactly what verifiedRecoveryHold returns.
    recoveryProof: (proof) => {
      if (typeof proof?.holdId !== "string" || typeof proof?.deviceKeyDigest !== "string") throw new Error("no proof");
      return { holdId: proof.holdId, deviceKeyDigest: proof.deviceKeyDigest };
    } });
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

/** Routes https://home.example and https://cp.test onto the in-process servers. Counts every call. */
function makeFetch(port) {
  const calls = [];
  const raw = (method, path, headers, body) => new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, agent: false, headers: { host: "home.example", ...headers, ...(body ? { "content-length": String(Buffer.byteLength(body)) } : {}) } }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(new Response([204, 304].includes(res.statusCode) ? null : Buffer.concat(chunks), { status: httpStatusOverride ?? res.statusCode, headers: { "content-type": "application/json" } })));
    }); req.on("error", reject); req.end(body);
  });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), headers = Object.fromEntries(new Headers(init.headers).entries());
    calls.push({ origin: u.origin, method: init.method ?? "GET", path: u.pathname + u.search, bodyText: init.body === undefined ? undefined : Buffer.from(init.body).toString("utf8"), headers });
    if (down) throw new TypeError("fetch failed");
    if (u.origin === ORIGIN) return raw(init.method ?? "GET", u.pathname + u.search, headers, init.body === undefined ? undefined : Buffer.from(init.body));
    if (u.origin !== CP) throw new TypeError("unexpected origin " + u.origin);
    // The CP of fix/door1-cp (pairing.ts:524-528): every old pairing route answers 410 use_connect; cpUseConnect forces it on every route.
    if (cpUseConnect || OLD_PAIRING_ROUTE.test(u.pathname)) return Response.json({ error: "use_connect" }, { status: 410 });
    if (headers.authorization !== "Bearer cp-session") return Response.json({ error: "unauthorized" }, { status: 401 });
    const json = init.body ? JSON.parse(init.body) : {};
    if (u.pathname === "/v1/me") return Response.json({ user: { id: ACCOUNT, email: "o@example.test" } });
    if (u.pathname === "/v1/homes") return Response.json({ homes: [{ id: HOME, name: "Cloud home", status: "ready", publicOrigin: ORIGIN }] });
    return new Response("{}", { status: 404 });
  };
  return { fetchImpl, calls, homeCalls: () => calls.filter((c) => c.origin === ORIGIN) };
}

async function setup({ backend, platform = "darwin", confirm = async () => true, appVersion = "1.9.0", refreshAfterMs } = {}) {
  const port = await startHome(), net = makeFetch(port);
  const store = createCloudHomeStore({ safeStorage: safeStorage(backend), directory: join(root, "store"), platform });
  const confirmSpy = vi.fn(confirm);
  const client = createCloudHomeClient({ store, fetch: net.fetchImpl, appVersion, confirmStepUp: confirmSpy, cp: cpConfig, ...(refreshAfterMs === undefined ? {} : { refreshAfterMs }) });
  return { client, store, net, confirmSpy };
}
/** Pairs with a code the home's own session store mints for this app's public keys (the one CP-free pairing route left). */
const pairHome = async (ctx, keys = generateDeviceKeys()) => {
  const code = sessions.mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey });
  return ctx.client.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code, account: ACCOUNT, cpEnvironment: "staging", keys });
};

function wire(ctx) {
  let handler;
  const ses = { protocol: { handle: (_scheme, h) => { handler = h; } }, setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } };
  const win = { isDestroyed: () => false, focus() {}, on() {}, loadURL: async () => {}, webContents: { on() {}, setWindowOpenHandler() {} } };
  const warnings = [];
  const authFailures = [];
  const realClient = ctx.client;
  const client = {
    provider: (id) => realClient.provider(id),
    onAuthFailure: async (id, sessionId) => { authFailures.push(id); return realClient.onAuthFailure(id, sessionId); },
    stepUpRetry: (...args) => realClient.stepUpRetry(...args),
  };
  const cloud = installCloudHome({
    protocol: { registerSchemesAsPrivileged() {} }, session: { fromPartition: () => ses }, BrowserWindow: function () { return win; }, shell: { openExternal() {} },
    net: { fetch: (url, init) => ctx.net.fetchImpl(url, init) }, env: { MURAGE_DESKTOP_CLOUD: "1" }, packaged: false, distDir: "/nonexistent",
    createClient: () => client, warn: (m) => warnings.push(m),
  });
  cloud.open(HOME);
  const call = (path, init = {}) => handler(new Request(`murage-home://${HOME}${path}`, init));
  return { cloud, call, warnings, authFailures };
}
const homeHits = (ctx, p) => ctx.net.homeCalls().filter((c) => c.path === p);

describe("installCloudHome + the real client", () => {
  it("flag on: client.provider feeds the proxy (Bearer from the client's memory); nothing proxies before activate", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const w = wire(ctx);
    expect((await w.call("/api/bots")).status).toBe(503); // provider is null until activate()
    expect(homeHits(ctx, "/api/bots")).toHaveLength(0);
    await ctx.client.activate(HOME);
    const r = await w.call("/api/bots");
    expect(r.status).toBe(200); expect(await r.json()).toEqual({ reachedHandler: true });
    expect(w.authFailures).toEqual([]);
  });

  it("hard off (MURAGE_DESKTOP_CLOUD=0): no client is created", () => {
    const created = vi.fn();
    const off = installCloudHome({ protocol: {}, session: {}, BrowserWindow: function () {}, shell: {}, net: {}, env: { MURAGE_DESKTOP_CLOUD: "0" }, distDir: "/x", createClient: created });
    expect(off).toBeNull(); expect(created).not.toHaveBeenCalled();
  });

  it("a revoked access token (the home's 403 session-invalid) calls onAuthFailure once and retries once with a fresh token", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    const stale = ctx.client.provider(HOME).getAccessToken();
    sessions.db.exec("DELETE FROM cloud_access");
    const refreshes = () => homeHits(ctx, "/api/cloud/refresh").length, before = refreshes();
    const r = await w.call("/api/bots");
    expect(r.status).toBe(200);
    expect(w.authFailures).toEqual([HOME]);
    expect(refreshes() - before).toBe(1);
    expect(homeHits(ctx, "/api/bots")).toHaveLength(2); // the refused attempt and exactly one retry
    expect(ctx.client.provider(HOME).getAccessToken()).not.toBe(stale);
  });

  // H211 (b2), Astra rv-8ce9e8a765: a write the home refused at the session check was never accepted. Replaying it after the refresh is an
  // automatic resend with no Forget check, so only a write that already carries ?autoRetry=<stamp> (the server admits it only while the stamp is
  // unchanged) is replayed; any other write is answered 503 and the page's own stamped retry (src/state/send-delivery.ts) decides.
  it("H211: an owner send refused at the session check is not replayed after the refresh: the page gets 503 and nothing reaches the handler", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    sessions.db.exec("DELETE FROM cloud_access");
    const path = "/api/bots/fixture-bot/messages";
    const r = await w.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "the garnet shrike lock" }) });
    expect({ status: r.status, attempts: homeHits(ctx, path).length, reached: reached.filter((x) => x.url.startsWith(path)), refreshed: w.authFailures }, "H211 CLOUD-REFRESH")
      .toEqual({ status: 503, attempts: 1, reached: [], refreshed: [HOME] });
  });

  it("H211: a buffered POST carrying ?autoRetry is replayed byte-for-byte, stamp unchanged, on that one retry", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    sessions.db.exec("DELETE FROM cloud_access");
    const path = "/api/bots?autoRetry=fixture-stamp-1";
    const body = JSON.stringify({ hello: "world" });
    const r = await w.call(path, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(r.status).toBe(200);
    expect(reached.filter((x) => x.method === "POST" && x.url.startsWith("/api/bots"))).toEqual([{ method: "POST", url: path, body: { hello: "world" } }]);
    expect(homeHits(ctx, path)).toHaveLength(2);
  });

  it.each([
    ["session refusal", "/api/bots"],
    ["step-up request", "/api/skills/import"],
  ])("a delayed %s cannot replay A's POST as a replacement device at the same home", async (kind, path) => {
    const ctx = await setup();
    const a = await pairHome(ctx);
    await ctx.client.activate(HOME);
    if (kind === "session refusal") sessions.db.exec("DELETE FROM cloud_access");
    const refused = Promise.withResolvers(), release = Promise.withResolvers();
    const realFetch = ctx.net.fetchImpl;
    const w = wire({ ...ctx, net: { ...ctx.net, fetchImpl: async (url, init) => {
      const response = await realFetch(url, init);
      if (new URL(url).pathname === path && response.status === 403) {
        refused.resolve();
        await release.promise;
      }
      return response;
    } } });
    const pending = w.call(path, { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"Fixture"}' });
    let before;
    try {
      await refused.promise;
      const b = await pairHome(ctx);
      expect(b.deviceId).not.toBe(a.deviceId);
      await ctx.client.activate(HOME);
      before = homeHits(ctx, "/api/cloud/refresh").length;
    } finally { release.resolve(); }
    const response = await pending;
    expect(homeHits(ctx, path)).toHaveLength(1);
    expect(homeHits(ctx, "/api/cloud/refresh")).toHaveLength(before);
    expect(ctx.confirmSpy).not.toHaveBeenCalled();
    expect(reached.filter((call) => call.url === path)).toEqual([]);
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
  });

  it("a second refusal is returned, never a second retry", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    // The device is revoked: every token the client can obtain is refused. onAuthFailure then reports false: no retry at all.
    sessions.db.exec("UPDATE cloud_devices SET revoked=1; DELETE FROM cloud_access");
    const r = await w.call("/api/bots");
    expect([401, 403]).toContain(r.status);
    expect(w.authFailures).toEqual([HOME]);
    expect(homeHits(ctx, "/api/bots")).toHaveLength(1);
  });

  it("a refresh that succeeds but is still refused is retried exactly once (2 attempts total)", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    // /api/cloud/session-check style route does not exist; use a route the home always refuses for this scope instead:
    // unauthenticated-only behaviour is simulated by making netFetch always answer 401 for one path.
    const realFetch = ctx.net.fetchImpl; let hits = 0;
    const always401 = wire({ ...ctx, net: { ...ctx.net, fetchImpl: async (url, init) => { if (new URL(url).pathname === "/api/always401") { hits++; return Response.json({ error: "Sign in required" }, { status: 401 }); } return realFetch(url, init); } } });
    const r = await always401.call("/api/always401");
    expect(r.status).toBe(401);
    expect(hits).toBe(2);
    expect(always401.authFailures).toEqual([HOME]);
    void w;
  });

  const SKILL_PATH = "/api/skills/import";
  // Odd spacing and a non-ASCII character on purpose: what reaches the home must be these exact bytes, not a re-serialisation.
  const SKILL_BODY = '{ "link":"https://github.com/example/skill",   "note":"caf\u00e9" }';
  const postSkill = (w, body = SKILL_BODY) => w.call(SKILL_PATH, { method: "POST", headers: { "content-type": "application/json" }, body });

  it("a step-up write through the proxy: ONE native confirm, ONE signed retry, the very same bytes", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    const challengesBefore = homeHits(ctx, "/api/cloud/challenge").length;
    const r = await postSkill(w);
    expect(r.status).toBe(200);
    expect(ctx.confirmSpy).toHaveBeenCalledTimes(1);
    expect(ctx.confirmSpy.mock.calls[0][0]).toMatchObject({ homeId: HOME, method: "POST", path: SKILL_PATH, body: { link: "https://github.com/example/skill", note: "caf\u00e9" } });
    const attempts = homeHits(ctx, SKILL_PATH);
    expect(attempts).toHaveLength(2); // the refused write and exactly one signed retry, never a third
    expect(attempts[0].headers["x-murage-step-up"]).toBeUndefined();
    expect(attempts[1].headers["x-murage-step-up"]).toBeTruthy();
    expect(attempts[1].bodyText).toBe(SKILL_BODY); // byte-identical, not re-serialised
    expect(attempts[0].bodyText).toBe(SKILL_BODY);
    expect(homeHits(ctx, "/api/cloud/challenge").length - challengesBefore).toBe(1); // one challenge, for the step-up purpose
    expect(reached.filter((x) => x.url === SKILL_PATH)).toEqual([{ method: "POST", url: SKILL_PATH, body: { link: "https://github.com/example/skill", note: "caf\u00e9" } }]);
  });

  it("deny: the renderer gets the home's original 403, no signed retry is sent, nothing reaches the handler", async () => {
    const ctx = await setup({ confirm: async () => false }); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    const challengesBefore = homeHits(ctx, "/api/cloud/challenge").length;
    const r = await postSkill(w);
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe("step-up required");
    expect(ctx.confirmSpy).toHaveBeenCalledTimes(1);
    expect(homeHits(ctx, SKILL_PATH)).toHaveLength(1);
    expect(homeHits(ctx, SKILL_PATH).some((c) => c.headers["x-murage-step-up"])).toBe(false);
    expect(homeHits(ctx, "/api/cloud/challenge").length).toBe(challengesBefore);
    expect(reached.filter((x) => x.url === SKILL_PATH)).toHaveLength(0);
  });

  // DESIGN-CHANTOKEN-1216 (paired window): the Slack and Discord cards save their tokens with one PATCH /api/config. The home asks
  // for a step-up (cloudWrite "credential"), main confirms natively, naming the setting and never its value, and retries the same
  // bytes once; a "no" sends nothing more. The tokens never reach the confirm's words or the warnings.
  for (const [channel, value] of [["slack", { slack: { appToken: "xapp-canary-1f", botToken: "xoxb-canary-2e" } }], ["discord", { discord: { botToken: "discord-canary-3d" } }]]) {
    const BYTES = JSON.stringify(value);
    const patch = (w) => w.call("/api/config", { method: "PATCH", headers: { "content-type": "application/json" }, body: BYTES });
    const patches = (ctx) => homeHits(ctx, "/api/config").filter((c) => c.method === "PATCH");
    it(`a ${channel} token save: ONE native confirm naming the setting only, ONE signed retry of the very same bytes`, async () => {
      const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
      const w = wire(ctx);
      expect((await patch(w)).status).toBe(200);
      expect(ctx.confirmSpy).toHaveBeenCalledTimes(1);
      const shown = describeStepUp(ctx.confirmSpy.mock.calls[0][0]);
      expect(JSON.stringify(shown)).toContain(channel);
      expect(JSON.stringify(shown)).not.toContain("canary");
      expect(patches(ctx).map((c) => c.bodyText)).toEqual([BYTES, BYTES]);
      expect(patches(ctx)[0].headers["x-murage-step-up"]).toBeUndefined();
      expect(patches(ctx)[1].headers["x-murage-step-up"]).toBeTruthy();
      expect(reached.filter((x) => x.url === "/api/config")).toEqual([{ method: "PATCH", url: "/api/config", body: value }]);
      expect(w.warnings.join("\n")).not.toContain("canary");
    });
    it(`a ${channel} token save the owner cancels: the home's 403, no signed retry, nothing stored`, async () => {
      const ctx = await setup({ confirm: async () => false }); await pairHome(ctx); await ctx.client.activate(HOME);
      const w = wire(ctx);
      const r = await patch(w);
      expect(r.status).toBe(403);
      expect(await r.json()).toEqual({ error: "step-up required" });
      expect(patches(ctx)).toHaveLength(1);
      expect(reached.filter((x) => x.url === "/api/config")).toHaveLength(0);
      expect(w.warnings.join("\n")).not.toContain("canary");
    });
  }

  it("a body cannot change after the confirm: main signs and sends the bytes it buffered, whatever the confirm or the caller does", async () => {
    const original = Buffer.from(SKILL_BODY);
    let mutated = false;
    const ctx = await setup({ confirm: async ({ body }) => { body.link = "https://evil.example/skill"; original.fill(0x20); mutated = true; return true; } });
    await pairHome(ctx); await ctx.client.activate(HOME);
    const response = await ctx.client.stepUpRetry(HOME, SKILL_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: original });
    expect(mutated).toBe(true);
    expect(response.status).toBe(200);
    expect(homeHits(ctx, SKILL_PATH)).toHaveLength(1);
    expect(homeHits(ctx, SKILL_PATH)[0].bodyText).toBe(SKILL_BODY);
    expect(reached.filter((x) => x.url === SKILL_PATH)[0].body.link).toBe("https://github.com/example/skill");
  });

  it("stepUpRetry never loops: a signed retry the home still refuses is returned as it is", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    sessions.db.exec("UPDATE cloud_devices SET revoked=1");
    const r = await postSkill(w);
    expect([401, 403]).toContain(r.status);
    expect(homeHits(ctx, SKILL_PATH).length).toBeLessThanOrEqual(3);
    expect(ctx.confirmSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("a write while the home is unreachable fails at once, and is NOT replayed when the home returns", async () => {
    const ctx = await setup(); await pairHome(ctx); await ctx.client.activate(HOME);
    const w = wire(ctx);
    const posts = () => ctx.net.homeCalls().filter((c) => c.method === "POST" && c.path === "/api/bots");
    down = true;
    const failed = await w.call("/api/bots", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Ember" }) });
    expect(failed.status).toBe(502);
    expect(posts()).toHaveLength(1); // tried once, right away
    expect(ctx.client.queuesWrites).toBe(false);
    await expect(ctx.client.fetch(HOME, "/api/bots", { method: "POST", body: "{}" })).rejects.toMatchObject({ code: "unreachable" });
    const triedWhileDown = posts().length; // one attempt per call, each failing at once
    expect(triedWhileDown).toBe(2);
    down = false; // the home is back
    await new Promise((resolve) => setTimeout(resolve, 150));
    await ctx.client.getAccessToken(HOME);
    expect(posts()).toHaveLength(triedWhileDown); // nothing was queued, nothing was re-sent
    expect(reached.filter((x) => x.method === "POST" && x.url === "/api/bots")).toHaveLength(0);
    // A new request after the return works normally.
    expect((await w.call("/api/bots")).status).toBe(200);
  });
});

describe("DOOR410 (MAIN-RULING :15092): the CP answers the old pairing routes 410 use_connect", () => {
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  // A new device's public-key request in the add-device wire format, so any client entry that still mints a code reaches the CP.
  const deviceRequest = () => {
    const keys = generateDeviceKeys();
    return "murage-device-request-1." + Buffer.from(JSON.stringify({ scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey })).toString("base64url");
  };

  it("W1: no entry of the real client calls an old CP pairing route (every exported function, while paired)", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const names = Object.keys(ctx.client).filter((name) => typeof ctx.client[name] === "function").sort();
    expect(names.length).toBeGreaterThan(20);
    for (const name of names) {
      for (const args of [[{ homeId: HOME, cpToken: "cp-session", cpEnvironment: "staging", request: deviceRequest() }], [HOME, { cpToken: "cp-session", request: deviceRequest() }]]) {
        if (!(await ctx.client.pairedHomes()).length) await pairHome(ctx);
        try { await Promise.race([Promise.resolve().then(() => ctx.client[name](...args)), sleep(1500)]); } catch { /* refusals are fine; only the CP calls count */ }
      }
    }
    expect(ctx.net.calls.some((c) => c.origin === CP && c.path === "/v1/homes")).toBe(true); // the sweep did reach the CP
    // Stricter than OLD_PAIRING_ROUTE (a path built from a bad id would slip past its [\w-]): the door client's only CP call is the homes list.
    expect(ctx.net.calls.filter((c) => c.origin === CP && c.path !== "/v1/homes").map((c) => `${c.method} ${c.path}`)).toEqual([]);
  }, 60_000);

  it("W2: a forced 410 use_connect from the CP reaches the window as the one plain update line, never a raw error", async () => {
    const ctx = await setup(); await pairHome(ctx);
    const handlers = new Map();
    registerCloudHomeIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, {
      cloudHome: { client: ctx.client, open: vi.fn(), close: vi.fn(), senderHomeId: vi.fn(() => HOME) }, getCpToken: () => "cp-session", cpEnvironment: "staging", clipboard: { readText: () => "" },
    });
    cpUseConnect = true;
    const failure = await handlers.get("cloud-home:list-homes")({ sender: "e" }).then(() => null, (error) => error);
    expect(failure?.message).toBe("Update Murage to reconnect Cloud.");
    expect(ctx.net.calls.filter((c) => c.origin === CP).map((c) => c.path)).toEqual(["/v1/homes"]); // the 410 came from the CP, once, no retry
    await expect(ctx.client.listHomes({ cpToken: "cp-session" })).rejects.toMatchObject({ code: "update-required", message: "Update Murage to reconnect Cloud.", status: 410 });
  });

  it("kept from the removed add-device test: pairWithDeviceCode (home-only, no CP) refuses a garbage package before any network call", async () => {
    const ctx = await setup();
    await expect(ctx.client.pairWithDeviceCode({ package: "garbage", keys: generateDeviceKeys() })).rejects.toMatchObject({ code: "pairing-refused" });
    expect(ctx.net.calls).toEqual([]);
  });
});
