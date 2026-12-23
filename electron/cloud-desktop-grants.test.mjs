// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createCipheriv, createDecipheriv, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createCloudHomeClient } from "./cloud-home-client.mjs";
import { registerCloudHomeIpc } from "./cloud-home-ipc.mjs";
import { createCloudHomeHandler } from "./cloud-home-protocol.mjs";
import { createCloudHomeStore, generateDeviceKeys } from "./cloud-home-store.mjs";
import { buildDiagnosticsReport, formatDesktopCrashRecord, redactSecretsInLine } from "./diagnostics.mjs";

const HOME = "home-1", DEVICE = "device-1", ACCOUNT = "owner-1";
const HOME_ORIGIN = `https://h-${"1".repeat(32)}.murage.ai`;
const CP = "https://cp.example", SITE = "https://site.example";
const GRANT = "/v1/desktop/grant", HOMES = "/v1/desktop/homes";
const GRANT_ID = "fixture-grant-id";
const CHALLENGE = "fixture-challenge", CONFIRM = "fixture-confirmation";
const NONCE = "fixture-door-nonce";
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture({ enabled = true } = {}) {
  let keys = generateDeviceKeys();
  const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const dir = mkdtempSync(join(tmpdir(), "desktop-grants-"));
  roots.push(dir);
  const boxKey = randomBytes(32);
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => !state.keyringLocked,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: vi.fn((value) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", boxKey, iv);
      const sealed = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), sealed]);
    }),
    decryptString: vi.fn((box) => {
      const cipher = createDecipheriv("aes-256-gcm", boxKey, box.subarray(0, 12));
      cipher.setAuthTag(box.subarray(12, 28));
      return Buffer.concat([cipher.update(box.subarray(28)), cipher.final()]).toString("utf8");
    }),
  };
  const makeStore = () => createCloudHomeStore({ directory: join(dir, "keys"), safeStorage, environment: "staging" });
  const state = {
    at: Date.now(), confirm: true, revoked: false, homeRevoked: false, expireIn: 20, lostMint: false,
    failedCPRevoke: false, failedHomeRevoke: false, sendError: false, tryRead: null, tryConfirm: null, verificationPending: null,
  };
  const bearer = () => "mdt_" + randomBytes(32).toString("hex");
  const mintBearer = bearer(), refreshedBearer = bearer();
  const calls = [], signed = [], timers = [];
  const envelope = (claim) => {
    const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
    return { payload, algorithm: "ES256",
      signature: sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
  };
  let ticket, deviceId = DEVICE;
  const grants = new Map();
  const fetch = async (url, init) => {
    const { origin, pathname } = new URL(url);
    const input = init.body && JSON.parse(init.body);
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ origin, pathname, method: init.method, op: input?.op, grantId: input?.grantId, auth: auth === `Bearer ${mintBearer}` ? "mint"
      : auth === `Bearer ${refreshedBearer}` ? "refreshed" : auth === null ? null : "other" });
    if (origin === HOME_ORIGIN) {
      if (pathname === "/.well-known/murage/environment") return Response.json({
        environmentId: "home-environment", homeKey: envelope({ type: "murage-home-key-v1", homeId: HOME, publicOrigin: HOME_ORIGIN,
          generation: 1, homeKey: "fixture-home-key", issuedAt: state.at - 1_000, expiresAt: state.at + 600_000 }),
      });
      if (pathname === "/api/health") return Response.json({ serverVersion: "1.0.26" });
      if (pathname === "/api/cloud/enter") return Response.json({ deviceId, accessToken: "fixture-home-session" });
      if (pathname === "/api/cloud/challenge") {
        await state.tryHomeChallenge?.();
        return state.homeRevoked
          ? Response.json({ reason: "revoked" }, { status: 403 }) : Response.json({ environmentId: "home-environment", challenge: CHALLENGE });
      }
      if (pathname === "/api/cloud/refresh") return Response.json({ accessToken: "fixture-home-session" });
      if (pathname === `/api/cloud/devices/${DEVICE}` && init.method === "DELETE") {
        if (!new Headers(init.headers).has("x-murage-step-up")) return Response.json({ error: "step-up required" }, { status: 403 });
        state.homeRevoked = true;
        return new Response(null, { status: 204 });
      }
      if (pathname === "/api/cloud/devices/forget") {
        if (state.failedHomeRevoke) return new Response(null, { status: 503 });
        state.homeRevoked = true;
        return Response.json({ forgotten: true });
      }
    }
    if (origin !== CP) throw new Error("Unpinned origin");
    const denied = () => Response.json({ error: "unauthorized" }, { status: 401 });
    const revoked = () => Response.json({ reason: "revoked" }, { status: 403 });
    const check = (op, subject) => {
      const message = `murage-desktop-v1:staging:${op}:${subject}:${input.challenge}:${input.at}`;
      const ok = !auth && input.challenge === (op === "confirm" ? CONFIRM : CHALLENGE) && input.at === state.at
        && verify(null, Buffer.from(message), grants.get(input.grantId) ?? keys.sessionPublicKey, Buffer.from(input.signature, "base64url"));
      if (ok) signed.push(op);
      return ok;
    };
    if (pathname === GRANT + "/challenge") {
      if (input.op === "refresh" && state.verificationPending === "challenge") return denied();
      if (input.op === "revoke" && state.alreadyFencedGrant === input.grantId) return denied();
      return auth ? denied() : Response.json({ challenge: CHALLENGE });
    }
    if (pathname === GRANT && init.method === "POST") {
      const bind = JSON.parse(Buffer.from(ticket.split(".")[0], "base64url")).bind;
      if (input.ticket !== ticket || input.deviceId !== deviceId || input.publicKey !== keys.sessionPublicKey
        || !check("grant", `${HOME}:${bind}:${NONCE}`)) return denied();
      if (state.lostMint) throw new Error(mintBearer);
      const grantId = deviceId === DEVICE ? GRANT_ID : `${GRANT_ID}-replacement`;
      grants.set(grantId, keys.sessionPublicKey);
      return Response.json({ grantId, accessToken: mintBearer, expiresIn: state.expireIn, confirmChallenge: CONFIRM });
    }
    if (pathname === GRANT + "/confirm") {
      if (!grants.has(input.grantId) || !check("confirm", input.grantId)) return denied();
      if (state.revoked) return Response.json({ error: "confirm_refused" }, { status: 409 });
      if (state.tryConfirm) await state.tryConfirm();
      return Response.json({ confirmed: true });
    }
    if (pathname === GRANT + "/refresh") {
      if (!check("refresh", input.grantId) || state.verificationPending === "refresh") return denied();
      if (state.revoked) return revoked();
      return Response.json({ accessToken: refreshedBearer, expiresIn: state.expireIn });
    }
    if (pathname === GRANT && init.method === "DELETE") {
      if (state.failedCPRevoke) return new Response(null, { status: 503 });
      const bind = JSON.parse(Buffer.from(ticket.split(".")[0], "base64url")).bind;
      const verified = input.grantId ? check("revoke", input.grantId)
        : input.ticket === ticket && input.ticketNonce === NONCE && check("revoke-mint", `${bind}:${NONCE}`);
      if (!verified) return denied();
      state.revoked = true;
      return Response.json({ revoked: true });
    }
    if (pathname.startsWith(HOMES)) {
      if (state.sendError) throw new Error(mintBearer);
      if (state.tryRead) await state.tryRead();
      if (state.revoked) return revoked();
      if (typeof state.verificationPending === "function") return state.verificationPending();
      if (![mintBearer, refreshedBearer].some((value) => auth === `Bearer ${value}`)) return denied();
      return Response.json(pathname === HOMES
        ? { homes: [{ id: HOME, status: "ready", reachable: true, name: mintBearer }, { id: mintBearer }] }
        : { plan: "standard", periodStart: 10, fluxSpentUsd: 0, privateField: mintBearer });
    }
    if (pathname === "/v1/homes") return Response.json({ homes: [{ id: HOME, name: "Cloud home", status: "ready", publicOrigin: HOME_ORIGIN }] });
    return new Response(null, { status: 404 });
  };
  const openApp = (grantsEnabled = enabled) => {
    const store = makeStore();
    const confirmStepUp = vi.fn(async () => state.confirm);
    const client = createCloudHomeClient({
      store, desktopGrantsEnabled: grantsEnabled, fetch, now: () => state.at, schedule: (fn, delay) => {
        const id = timers.length + 1;
        timers.push({ fn, delay, id });
        return id;
      },
      cp: { staging: { baseUrl: CP, siteOrigin: SITE, jwk: cpKey.publicKey.export({ format: "jwk" }) } }, cpEnvironment: "staging",
      openExternal: (url) => new URL(url).searchParams.get("k"), generateKeys: () => keys, confirmStepUp, appVersion: "1.0.26",
    });
    const handlers = new Map();
    registerCloudHomeIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
      cloudHome: { client, senderHomeId: () => HOME }, getCpToken: () => grantsEnabled ? undefined : "fixture-account", cpEnvironment: "staging",
    });
    return {
      store, client, confirmStepUp, list: () => handlers.get("cloud-home:list-homes")({}), spend: handlers.get("cloud-home:owned-spend"),
      disconnect: () => handlers.get("cloud-home:disconnect")({}, HOME, DEVICE),
      disconnectThis: () => handlers.get("cloud-home:disconnect-this")({}),
    };
  };
  const app = openApp();
  const pair = async (replacement) => {
    if (replacement) { deviceId = replacement; keys = generateDeviceKeys(); }
    await app.client.startConnect();
    const { op: bind } = await app.client.connectStatus();
    const { payload, signature } = envelope({ type: "murage-door-v2", homeId: HOME, publicOrigin: HOME_ORIGIN, generation: 1,
      account: ACCOUNT, bind, nonce: NONCE, kind: "desktop", issuedAt: state.at, stepUpAt: state.at, expiresAt: state.at + 60_000 });
    ticket = `${payload}.${signature}`;
    await app.client.acceptDoorLink(`murage://door?h=${HOME}&o=${encodeURIComponent(HOME_ORIGIN)}#t=${ticket}`);
  };
  const cpCalls = () => calls.filter(({ origin }) => origin === CP);
  const files = () => readdirSync(join(dir, "keys")).map((name) => readFileSync(join(dir, "keys", name)));
  return { app, openApp, pair, state, cpCalls, calls, signed, safeStorage, files, mintBearer, timers };
}

const homeRow = { id: HOME, name: "Cloud home", status: "ready", reachable: true, paired: true };
const journal = (app) => app.store.desktopGrants.load();

it("CSIM a temporary read 401 for A leaves B's confirmed grant active", async () => {
  const f = fixture();
  await f.pair();
  const readStarted = Promise.withResolvers(), answerRead = Promise.withResolvers();
  const confirmed = Promise.withResolvers(), answerConfirm = Promise.withResolvers();
  f.state.tryRead = () => { readStarted.resolve(); return answerRead.promise; };
  const aRead = expect(f.app.list()).rejects.toThrow("Could not list your Cloud homes");
  await readStarted.promise;
  // The replacement already fenced A at CP. Its confirmation response is still in flight.
  f.state.alreadyFencedGrant = GRANT_ID;
  f.state.tryConfirm = () => { confirmed.resolve(); return answerConfirm.promise; };
  const pairing = f.pair("device-2");
  try {
    await confirmed.promise;
    f.state.verificationPending = () => new Response(null, { status: 401 });
    answerRead.resolve();
    await aRead;
  } finally { answerRead.resolve(); answerConfirm.resolve(); }
  await pairing;
  f.state.tryRead = f.state.verificationPending = null;
  await vi.waitFor(() => {
    expect(f.cpCalls()).toContainEqual(expect.objectContaining({ op: "revoke", grantId: GRANT_ID }));
  });
  expect(f.cpCalls().filter(({ method }) => method === "DELETE")).toEqual([]);
  expect((await journal(f.app)).grants.filter(({ state }) => state === "active"))
    .toMatchObject([{ deviceId: "device-2", grantId: `${GRANT_ID}-replacement` }]);
  expect(await f.app.list()).toEqual([homeRow]);
});

it("CSIM refuses and drops an owner-revoked grant on its first answer", async () => {
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  expect(f.signed).toEqual(["grant", "confirm"]);
  f.state.revoked = true;
  await expect(f.app.list()).rejects.toThrow();
  expect((await journal(f.app)).grants.some((g) => g.state === "active")).toBe(false);
  const n = f.cpCalls().length;
  await expect(f.app.list()).rejects.toThrow();
  expect(f.cpCalls()).toHaveLength(n);
  expect(f.signed).not.toContain("refresh");
});

it.each(["read", "challenge", "refresh"])("CSIM retries a fenced %s without signing a revoke", async (phase) => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  const cancel = vi.fn();
  f.state.verificationPending = phase === "read"
    ? () => new Response(new ReadableStream({ pull: () => new Promise(() => {}), cancel }), { status: 401 })
    : phase;
  if (phase !== "read") f.state.at += 20_000;
  await expect(f.app.list()).rejects.toThrow();
  if (phase === "read") expect(cancel).toHaveBeenCalledOnce();
  await f.app.client.settleUnfinished();
  expect((await journal(f.app)).grants[0].state).toBe("active");
  expect(f.cpCalls().some((call) => call.method === "DELETE" || call.op === "revoke")).toBe(false);
  f.state.verificationPending = null;
  const before = f.cpCalls().length;
  vi.advanceTimersByTime(59_999);
  await expect(f.app.list()).rejects.toThrow();
  expect(f.cpCalls()).toHaveLength(before);
  vi.advanceTimersByTime(1);
  expect(await f.app.list()).toEqual([homeRow]);
  expect(f.cpCalls().slice(before).map(({ pathname, op, auth }) => [pathname, op, auth])).toEqual([
    [GRANT + "/challenge", "refresh", null], [GRANT + "/refresh", undefined, null], [HOMES, undefined, "refreshed"],
  ]);
  expect(f.signed).not.toContain("revoke");
});

it("CSIM requests a proof-based renewal when the bearer lease expires", async () => {
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  f.state.at += 20_000;
  const before = f.cpCalls().length;
  expect(await f.app.list()).toEqual([homeRow]);
  expect(f.cpCalls().slice(before).map(({ pathname, op, auth }) => [pathname, op, auth])).toEqual([
    [GRANT + "/challenge", "refresh", null], [GRANT + "/refresh", undefined, null], [HOMES, undefined, "refreshed"],
  ]);
  expect(f.signed).toEqual(["grant", "confirm", "refresh"]);
});

it("CSIM after restart proves the grant before any read and cannot resurrect a revoked grant", async () => {
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  f.state.revoked = true;
  const second = f.openApp(), before = f.cpCalls().length;
  await expect(second.list()).rejects.toThrow();
  expect(f.cpCalls().slice(before).map(({ pathname, op, auth }) => [pathname, op, auth])).toEqual([
    [GRANT + "/challenge", "refresh", null], [GRANT + "/refresh", undefined, null],
  ]);
  expect((await journal(second)).grants.every((g) => g.state !== "active")).toBe(true);
  f.state.revoked = false;
  const after = f.cpCalls().length;
  await expect(f.openApp().list()).rejects.toThrow();
  expect(f.cpCalls()).toHaveLength(after);
});

it("CSIM bearer stays in safeStorage custody and out of logs and crash reports", async () => {
  const f = fixture();
  const clean = redactSecretsInLine(`connection detail ${f.mintBearer}`);
  expect(clean.includes(f.mintBearer)).toBe(false);
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  expect(f.safeStorage.encryptString.mock.calls.some(([value]) => value === f.mintBearer)).toBe(true);
  expect((await journal(f.app)).grants[0]).not.toHaveProperty("accessToken");
  expect(f.files().some((bytes) => bytes.includes(f.mintBearer))).toBe(false);
  const logs = ["log", "error", "warn", "info"].map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
  f.state.sendError = true;
  const error = await f.app.list().catch((cause) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error.stack.includes(f.mintBearer)).toBe(false);
  expect(logs.flatMap((log) => log.mock.calls)).toEqual([]);
  const crash = formatDesktopCrashRecord({ kind: "main", error: { name: f.mintBearer, message: f.mintBearer } });
  expect(buildDiagnosticsReport({ logTail: clean, desktopLogTail: crash }).includes(f.mintBearer)).toBe(false);
});

it("CSIM never reads before confirmation and sends only projected spend fields", async () => {
  const f = fixture();
  f.state.tryConfirm = async () => {
    await expect(f.app.list()).rejects.toThrow();
    expect((await journal(f.app)).grants[0].state).toBe("held");
  };
  await f.pair();
  expect(f.cpCalls().some((call) => call.pathname === HOMES)).toBe(false);
  expect(await f.app.spend({}, HOME)).toEqual({
    plan: "standard", periodStart: 10, periodEnd: null, fluxSpentUsd: 0, fluxCapUsd: null,
    spendingEnabled: null, resetsAt: null, asOf: null,
  });
  const n = f.cpCalls().length;
  await expect(f.app.spend({}, "../unknown")).rejects.toThrow();
  expect(f.cpCalls()).toHaveLength(n);
});

it("CSIM a lost mint response leaves a nonce revocation after restart and no bearer leaves", async () => {
  const f = fixture();
  f.state.lostMint = true;
  f.state.failedCPRevoke = true;
  await f.pair();
  expect((await journal(f.app)).grants[0].state).toBe("revoke-owed");
  f.state.failedCPRevoke = false;
  const second = f.openApp();
  await second.client.settleUnfinished();
  await vi.waitFor(async () => expect((await journal(second)).grants).toEqual([]));
  expect(f.signed).toContain("revoke-mint");
  expect(f.cpCalls().every((call) => call.auth === null)).toBe(true);
});

it("CSIM a changed pairing generation invalidates a cached grant before any request", async () => {
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  const old = await f.app.store.load(HOME);
  await f.app.store.save({ ...old, generation: old.generation + 1 });
  const n = f.cpCalls().length;
  await expect(f.app.list()).rejects.toThrow();
  expect(f.cpCalls()).toHaveLength(n);
  expect((await journal(f.app)).grants.every((g) => g.state !== "active")).toBe(true);
});

it("CSIM a lost local write cannot make a revoked bearer replay on restart", async () => {
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  vi.spyOn(f.app.store.desktopGrants, "save").mockRejectedValue(new Error("Fixture write failure"));
  f.state.revoked = true;
  await expect(f.app.list()).rejects.toThrow();
  expect((await journal(f.app)).grants[0].state).toBe("active");
  const n = f.cpCalls().length;
  await expect(f.openApp().list()).rejects.toThrow();
  expect(f.cpCalls().slice(n).map(({ pathname, auth }) => [pathname, auth])).toEqual([
    [GRANT + "/challenge", null], [GRANT + "/refresh", null],
  ]);
});

it("CSIM committed Disconnect fences an in-flight read and retries both duties after restart", async () => {
  const f = fixture();
  await f.pair();
  f.state.confirm = false;
  await expect(f.app.client.disconnect(HOME, DEVICE)).rejects.toThrow();
  expect(await f.app.list()).toEqual([homeRow]);
  f.state.confirm = true;
  f.state.failedCPRevoke = true;
  f.state.failedHomeRevoke = true;
  let received, reply;
  const inFlight = new Promise((resolve) => { received = resolve; });
  f.state.tryRead = () => new Promise((resolve) => { reply = resolve; received(); });
  const read = f.app.list();
  await inFlight;
  await expect(f.app.client.disconnect(HOME, DEVICE)).rejects.toThrow();
  expect((await journal(f.app)).disconnects).toHaveLength(1);
  reply();
  await expect(read).rejects.toThrow();
  f.state.failedCPRevoke = false;
  f.state.failedHomeRevoke = false;
  const second = f.openApp();
  await second.client.settleUnfinished();
  await vi.waitFor(async () => expect(await journal(second)).toMatchObject({ grants: [], disconnects: [] }));
  expect(f.signed).toContain("revoke");
  expect(f.state.homeRevoked).toBe(true);
  expect(await second.store.load(HOME)).toBeNull();
});

it("CSIM preserves the home acknowledgement while the CP revoke is still owed", async () => {
  const f = fixture();
  await f.pair();
  f.state.failedCPRevoke = true;
  await expect(f.app.client.disconnect(HOME, DEVICE)).rejects.toThrow("Still disconnecting");
  expect((await journal(f.app)).disconnects[0].homeDone).toBe(true);
  expect((await journal(f.app)).grants[0].state).toBe("revoke-owed");
  const homeCalls = () => f.calls.filter((call) => call.origin === HOME_ORIGIN);
  const before = homeCalls().length;
  f.state.failedCPRevoke = false;
  const second = f.openApp();
  await second.client.settleUnfinished();
  await vi.waitFor(async () => expect(await journal(second)).toMatchObject({ grants: [], disconnects: [] }));
  expect(homeCalls()).toHaveLength(before);
  expect(await second.store.load(HOME)).toBeNull();
});

it("CSIM Disconnect leaves B untouched when B pairs during the displayed device read", async () => {
  const f = fixture();
  await f.pair();
  const { client, store, confirmStepUp } = f.app;
  const [shown] = await client.pairedHomes();
  expect(shown.deviceId).toBe(DEVICE);
  const load = store.load.bind(store);
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  vi.spyOn(store, "load").mockImplementationOnce(async (id) => {
    const record = await load(id);
    captured.resolve(record.deviceId);
    await release.promise;
    return record;
  });
  const disconnecting = f.app.disconnect().then((result) => ({ result }), (error) => ({ error }));
  let replacement;
  try {
    expect(await captured.promise).toBe(shown.deviceId);
    await f.pair("device-2");
    await client.activate(HOME);
    replacement = client.provider(HOME);
    expect((await load(HOME)).deviceId).toBe("device-2");
  } finally { release.resolve(); }
  const outcome = await disconnecting;
  expect(confirmStepUp).not.toHaveBeenCalled();
  expect(outcome).toMatchObject({ error: { message: expect.stringContaining("connection changed") } });
  expect((await load(HOME)).deviceId).toBe("device-2");
  expect(replacement.getAccessToken()).toEqual(expect.any(String));
  expect(f.calls.filter(({ pathname }) => pathname.startsWith("/api/cloud/devices/"))).toEqual([]);
  expect(f.cpCalls().filter(({ method, grantId }) => method === "DELETE" && grantId === `${GRANT_ID}-replacement`)).toEqual([]);
  expect((await journal(f.app)).disconnects).toEqual([]);
});

it("CSIM Disconnect reports pending while a locked keyring prevents reading the pairing", async () => {
  const f = fixture();
  await f.pair();
  f.state.failedCPRevoke = true;
  await expect(f.app.disconnect()).rejects.toThrow("Still disconnecting");
  expect((await journal(f.app)).disconnects[0].homeDone).toBe(true);
  expect((await journal(f.app)).grants[0].state).toBe("revoke-owed");
  f.state.keyringLocked = true;
  await expect(f.app.disconnect()).rejects.toThrow("Still disconnecting");
  await expect(f.openApp().disconnect()).rejects.toThrow("Still disconnecting");
  f.state.keyringLocked = false;
  f.state.failedCPRevoke = false;
  expect(await f.openApp().disconnect()).toEqual({ disconnected: true });
  expect(await journal(f.app)).toMatchObject({ grants: [], disconnects: [] });
  expect(await f.app.store.load(HOME)).toBeNull();
});

it("CSIM confirmed Disconnect fences open windows and refreshes while home removal is pending", async () => {
  const f = fixture();
  await f.pair();
  const { client } = f.app;
  await client.activate(HOME);
  const clear = vi.spyOn(globalThis, "clearTimeout");
  const timer = f.timers.find(({ delay }) => delay === 10 * 60_000);
  const provider = client.provider(HOME);
  expect(provider.getAccessToken()).toEqual(expect.any(String));
  const netFetch = vi.fn(async () => Response.json({ ok: true }));
  const windows = [0, 1].map(() => createCloudHomeHandler({
    homeId: HOME, home: () => client.provider(HOME), netFetch, readAsset: async () => null,
    onAuthFailure: (id, sessionId) => client.onAuthFailure(id, sessionId),
  }));
  const url = `murage-home://${HOME}/api/bots`;
  let releaseBody;
  const body = new ReadableStream({ start(controller) { releaseBody = () => controller.close(); } });
  const pendingRequest = windows[0](new Request(url, { method: "POST", body, duplex: "half" }));
  let reached, releaseRefresh;
  const arrived = new Promise((resolve) => { reached = resolve; });
  f.state.tryHomeChallenge = () => {
    f.state.tryHomeChallenge = null;
    return new Promise((resolve) => { releaseRefresh = resolve; reached(); });
  };
  const pendingRefresh = client.onAuthFailure(HOME);
  await arrived;
  f.state.failedHomeRevoke = true;
  try {
    await expect(f.app.disconnectThis()).rejects.toThrow("Still disconnecting");
  } finally { releaseBody(); releaseRefresh(); }
  const afterCleanupAttempt = f.calls.length;
  expect(await pendingRefresh).toBe(false);
  expect((await pendingRequest).status).toBe(503);
  expect(client.provider(HOME)).toBeNull();
  expect(provider.getAccessToken()).toBeNull();
  expect(clear).toHaveBeenCalledWith(timer.id);
  timer.fn();
  for (const window of windows) expect((await window(new Request(url))).status).toBe(503);
  expect(netFetch).not.toHaveBeenCalled();
  expect(await client.onAuthFailure(HOME)).toBe(false);
  expect(await client.status(HOME)).toMatchObject({ ok: false, code: "disconnect-pending" });
  expect(f.calls).toHaveLength(afterCleanupAttempt);
  const [cleanup] = (await journal(f.app)).disconnects;
  expect(cleanup.homeDone).toBe(false);
  expect(cleanup).not.toHaveProperty("assertionPrivateKey");
  expect(cleanup).not.toHaveProperty("token");
});

it("CSIM a failed Disconnect write keeps the memory fence and never sends an uncommitted revoke", async () => {
  const f = fixture();
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  const save = vi.spyOn(f.app.store.desktopGrants, "save").mockRejectedValue(new Error("Fixture write failure"));
  const n = f.calls.length;
  await expect(f.app.client.disconnect(HOME, DEVICE)).rejects.toThrow("Still disconnecting");
  await expect(f.app.list()).rejects.toThrow();
  expect(f.calls).toHaveLength(n);
  save.mockRestore();
  expect(await f.app.client.disconnect(HOME, DEVICE)).toEqual({ disconnected: true });
  expect((await journal(f.app)).disconnects).toEqual([]);
});

it("CSIM restart revokes the journaled grant after a legacy Disconnect removed the pairing", async () => {
  const f = fixture();
  await f.pair();
  const before = f.cpCalls().length;
  const legacy = f.openApp(false);
  expect(await legacy.disconnect()).toEqual({ disconnected: true });
  expect(f.state.homeRevoked).toBe(true);
  expect(await legacy.store.load(HOME)).toBeNull();
  expect(f.cpCalls()).toHaveLength(before);
  expect((await journal(legacy)).grants.map((entry) => entry.state)).toEqual(["active"]);
  const homeCalls = () => f.calls.filter(({ origin }) => origin === HOME_ORIGIN).length;
  const beforeRecovery = homeCalls();
  const restarted = f.openApp();
  await restarted.client.settleUnfinished();
  await vi.waitFor(async () => expect((await journal(restarted)).grants.length).toBe(0));
  expect((await journal(restarted)).disconnects.length).toBe(0);
  expect(f.signed).toContain("revoke");
  expect(homeCalls()).toBe(beforeRecovery);
});

it("CSIM flag off uses the existing list and never opens a desktop grant", async () => {
  const f = fixture({ enabled: false });
  await f.pair();
  expect(await f.app.list()).toEqual([homeRow]);
  expect(f.app.spend).toBeUndefined();
  expect(f.cpCalls().map(({ pathname }) => pathname)).toEqual(["/v1/homes"]);
});
