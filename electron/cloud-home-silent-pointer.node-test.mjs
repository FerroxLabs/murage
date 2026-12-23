// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// clouddiskdesk design rev2 (_small/clouddiskdesk-DESIGN.md): a Cloud home that does not answer gets the one pointer sentence
// P1 on every main-side place that tells the owner so (T5, T6, T8 the IPC guard; T9-T13 engine sign-in; T14/T15 a Cloud link),
// and nothing new goes to the control plane or the home, and nothing new is stored (G1). A home that answered with a refusal
// keeps its own words (G2). Every witness drives the REAL client over a real sealed store; the home origin fails at transport.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { COPY, CloudHomeError, createCloudHomeClient } from "./cloud-home-client.mjs";
import { createCloudHomeStore, generateDeviceKeys } from "./cloud-home-store.mjs";
import { friendlyCloudHomeError, registerCloudHomeIpc } from "./cloud-home-ipc.mjs";
import { createEngineLoginRelay } from "./cloud-home-engine-login.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

// P1 placeholder: the design's REC text. RED-WAITING-SEAN: Sean's words replace it here and in the three string systems (G3).
const P1 = "If it stays this way, My Cloud on the Murage site shows what is going on.";
const SILENT = `Your Cloud home isn't reachable. ${P1}`;
const HOME = "home-0123456789abcdef01234567", ORIGIN = "https://h-0123456789abcdef0123456789abcdef.murage.ai", CP = "https://cp.test";
const CP_JWK = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "jwk" });
const FORBIDDEN = /\b(storage|disk|reset|full|space)\b/i;
const safeStorage = {
  isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => "keychain",
  encryptString: (s) => Buffer.from("ENC1:" + Buffer.from(s).toString("base64")),
  decryptString: (b) => Buffer.from(b.toString().slice(5), "base64").toString(),
};

/** A paired home in a real sealed store whose origin never answers (transport failure), behind the REAL client. */
async function silentHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-ptr-"));
  t.after(() => safeWipeSync(dir));
  const store = createCloudHomeStore({ safeStorage, directory: dir, platform: "darwin" });
  const keys = generateDeviceKeys();
  await store.save({ homeId: HOME, cpEnvironment: "staging", publicOrigin: ORIGIN, environmentId: "env-1", homeKey: "home-key-A", generation: 1,
    deviceId: "device-1", account: "owner-1", sessionPrivateKey: keys.sessionPrivateKey, assertionPrivateKey: keys.assertionPrivateKey, pinnedAt: 1 });
  const calls = [];
  const fetch = async (url) => { calls.push(new URL(url).origin); throw new TypeError("fetch failed"); };
  const client = createCloudHomeClient({ store, fetch, appVersion: "1.9.0", confirmStepUp: async () => true, cpEnvironment: "staging",
    cp: { staging: { baseUrl: CP, siteOrigin: "https://site.test", jwk: CP_JWK } }, healthRetryDelaysMs: [], sleep: async () => {} });
  const snapshot = () => fs.readdirSync(dir).sort().map((name) => `${name}:${fs.readFileSync(path.join(dir, name)).toString("base64")}`).join("|");
  const before = snapshot();
  /** G1: nothing to the CP, no home request beyond the base run's, the store byte-equal, no forbidden word in what is shown. */
  const guard = (shown, homeRequests) => {
    assert.equal(calls.filter((origin) => origin === CP).length, 0, "nothing to the control plane");
    assert.equal(calls.filter((origin) => origin === ORIGIN).length, homeRequests, "no new home request");
    assert.equal(snapshot(), before, "nothing new stored");
    assert.doesNotMatch(shown, FORBIDDEN);
  };
  return { client, calls, guard };
}

function ipcWorld(client) {
  const handlers = new Map();
  const gate = { handle: (channel, fn) => handlers.set(channel, fn) };
  registerCloudHomeIpc(gate, { cloudHome: { client, open() {}, close() {}, senderHomeId: () => HOME }, getCpToken: () => "cp-token", cpEnvironment: "staging",
    clipboard: { readText: () => "" } });
  return (channel, ...args) => handlers.get(channel)({ sender: "e" }, ...args);
}
const rejection = async (promise) => { try { await promise; } catch (error) { return error.message; } return "resolved"; };

test("DW3 T5 Connect panel Open on a silent home: the owner reads the pointer", async (t) => {
  const home = await silentHome(t);
  const message = await rejection(ipcWorld(home.client)("cloud-home:open", HOME));
  assert.equal(message, SILENT);
  home.guard(message, 1);
});

test("DW4a T6 engine rows list-bots on a silent home: the pointer", async (t) => {
  const home = await silentHome(t);
  const message = await rejection(ipcWorld(home.client)("cloud-home:list-bots", HOME));
  assert.equal(message, SILENT);
  home.guard(message, 1);
});

test("DW4c T8 Disconnect a silent home: the pointer", async (t) => {
  const home = await silentHome(t);
  const message = await rejection(ipcWorld(home.client)("cloud-home:disconnect", HOME, "device-1"));
  assert.equal(message, SILENT);
  home.guard(message, 1);
});

test("G2 an answered refusal or another error keeps its own words through the guard", () => {
  for (const [code, words] of [["pin-mismatch", COPY.pinMismatch], ["sign-in-refused", "Your Cloud home refused this computer."], ["not-paired", COPY.notPaired], ["version-mismatch", COPY.versionMismatch]]) {
    assert.equal(friendlyCloudHomeError(new CloudHomeError(code, words)), words, code);
  }
});

const sender = () => ({ send() {}, isDestroyed: () => false, once() {} });
const stubClient = { authorizeUpgrade: async () => ({ url: `wss://h.example/api/engine-login/codex`, headers: {} }) };
const socket = (behave) => (_url, _options) => {
  const ws = new EventEmitter();
  ws.terminate = () => {}; ws.close = () => {}; ws.send = () => {};
  behave(ws);
  return ws;
};

test("DW5a T9 engine sign-in, authorizeUpgrade on a silent home (REAL client): the pointer", async (t) => {
  const home = await silentHome(t);
  const relay = createEngineLoginRelay({ client: home.client, createSocket: () => { throw new Error("never opened"); }, openExternal: () => {} });
  const result = await relay.start({ sender: sender(), homeId: HOME, engine: "codex", action: "login" });
  assert.equal(result.message, SILENT);
  assert.equal(result.code, "unreachable");
  home.guard(result.message, 1);
});

for (const [row, trigger, createSocket, extra] of [
  ["DW5b", "T10 socket error", socket((ws) => setImmediate(() => ws.emit("error", new Error("ECONNRESET")))), {}],
  ["DW5c", "T11 gateway 502", socket((ws) => setImmediate(() => { const response = new EventEmitter(); response.statusCode = 502; ws.emit("unexpected-response", {}, response); response.emit("end"); })), {}],
  ["DW5d", "T12 createSocket throws", () => { throw new Error("EHOSTUNREACH"); }, {}],
  ["DW5e", "T13 key enrol send fails", socket((ws) => { ws.send = () => { throw new Error("closed"); }; setImmediate(() => ws.emit("open")); }), { action: "enroll-key", secret: "x".repeat(26) }],
]) {
  test(`${row} ${trigger}: the pointer`, async () => {
    const relay = createEngineLoginRelay({ client: stubClient, createSocket, openExternal: () => {} });
    const result = await relay.start({ sender: sender(), homeId: HOME, engine: "codex", action: "login", ...extra });
    assert.equal(result.message, SILENT);
    assert.doesNotMatch(result.message, FORBIDDEN);
  });
}

/** The moved handleCloudLink, driven through the real queue, with main's deps as spies. */
async function drainLink(client, link) {
  // Loaded here, not at the top: on 527a76088f handleCloudLink is still inside main.mjs, so only the DW6 rows need the move (ba59c776f9).
  const { createCloudLinkQueue, handleCloudLink } = await import("./cloud-link-queue.mjs");
  const told = [], focused = [], raised = [], opened = [], logged = [];
  const deps = { getCloudHome: () => ({ client, open: (homeId) => opened.push(homeId) }), tellCloudLinkWindow: (event) => told.push(event),
    focusConnectCard: (kind) => focused.push(kind), raiseWindow: () => raised.push(true), cpEnvironment: "staging", log: (line) => logged.push(line) };
  const queue = createCloudLinkQueue({ ready: () => true, live: () => true, windowLoaded: () => true, handle: (next) => handleCloudLink(next, deps) });
  queue.enqueue(link);
  // The handler logs once, then tells the window or focuses the card: wait for both, bounded.
  for (const until = Date.now() + 5000; !(logged.length && (told.length || focused.length)) && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 5));
  return { told, focused, raised, opened, logged };
}
const TICKET = `${Buffer.from(JSON.stringify({ account: "owner-1" })).toString("base64url")}.c2ln`;

for (const [row, trigger, link] of [
  ["DW6a", "T14 murage://open-cloud on a paired silent home", { kind: "open-cloud", url: `murage://open-cloud?h=${HOME}` }],
  ["DW6b", "T15 a repeated door link on a paired silent home", { kind: "door", url: `murage://door?h=${HOME}&o=${encodeURIComponent(ORIGIN)}#t=${TICKET}` }],
]) {
  test(`${row} ${trigger}: the strip is told to open that home, the window is raised, no Connect card`, async (t) => {
    const home = await silentHome(t);
    const seen = await drainLink(home.client, link);
    assert.deepEqual(seen.told, [{ kind: "unreachable", homeId: HOME }]);
    assert.deepEqual(seen.focused, [], "not the Connect card");
    assert.equal(seen.raised.length, 1, "the main window is raised (FABLE :16200 M1)");
    assert.deepEqual(seen.opened, []);
    assert.deepEqual(seen.logged, ["[cloud] door: unreachable"]);
    home.guard(JSON.stringify(seen.told), 1);
  });
}

/** DW6c T16: a REAL pending Connect, a CP-signed home identity, /enter enrols this computer, then the signed-in health check
 *  never answers 200 (ASTRA :16234 H1). The home is paired now: the same silent-home outcome as DW6a/b, not the Connect card. */
test("DW6c T16 a door link enrols this computer, then the home does not answer: the strip is told, not the Connect card", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-ptr-door-"));
  t.after(() => safeWipeSync(dir));
  const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const payload = Buffer.from(JSON.stringify({ type: "murage-home-key-v1", homeId: HOME, generation: 1, homeKey: "home-key-A", publicOrigin: ORIGIN,
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 600_000 })).toString("base64url");
  const homeKey = { algorithm: "ES256", payload, signature: sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url), signedIn = Boolean(new Headers(init.headers).get("authorization"));
    calls.push(`${u.origin}${u.pathname}`);
    if (u.origin !== ORIGIN) return Response.json({}, { status: 404 });
    if (u.pathname === "/.well-known/murage/environment") return Response.json({ environmentId: "env-1", homeKey });
    if (u.pathname === "/api/health") return signedIn ? Response.json({}, { status: 503 }) : Response.json({ app: "murage", serverVersion: "1.4.2", protocol: 1 });
    if (u.pathname === "/api/cloud/enter") return Response.json({ state: "signed-in", deviceId: "device-1", scope: "owner-desktop", expiresIn: 900, accessToken: "tok-1" });
    return Response.json({}, { status: 404 });
  };
  const opened = [];
  const store = createCloudHomeStore({ safeStorage, directory: dir, platform: "darwin" });
  const client = createCloudHomeClient({ store, fetch, appVersion: "1.9.0", confirmStepUp: async () => true, cpEnvironment: "staging",
    cp: { staging: { baseUrl: CP, siteOrigin: "https://site.test", jwk: cpKey.publicKey.export({ format: "jwk" }) } },
    healthRetryDelaysMs: [], sleep: async () => {}, schedule: () => 0, openExternal: async (url) => { opened.push(url); } });
  await client.startConnect({ cpEnvironment: "staging" });
  const bind = new URL(opened.at(-1)).searchParams.get("k");
  const ticket = `${Buffer.from(JSON.stringify({ account: "owner-1", homeId: HOME, publicOrigin: ORIGIN, bind })).toString("base64url")}.c2ln`;
  const seen = await drainLink(client, { kind: "door", url: `murage://door?h=${HOME}&o=${encodeURIComponent(ORIGIN)}#t=${ticket}` });
  assert.equal(calls.filter((call) => call.endsWith("/api/cloud/enter")).length, 1, "the home enrolled this computer");
  assert.deepEqual((await client.pairedHomes()).map((home) => home.homeId), [HOME], "paired now");
  assert.deepEqual(seen.told, [{ kind: "unreachable", homeId: HOME }]);
  assert.deepEqual(seen.focused, [], "not the Connect card (it hides the result once paired)");
  assert.equal(seen.raised.length, 1);
  assert.deepEqual(seen.logged, ["[cloud] door: unreachable"]);
  assert.equal(calls.filter((call) => call.startsWith(CP)).length, 0, "nothing to the control plane");
});

test("G2 a door link that fails unreachable BEFORE its home is paired (identity check) still shows the Connect card, another paired home or not", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-ptr-door-"));
  t.after(() => safeWipeSync(dir));
  const store = createCloudHomeStore({ safeStorage, directory: dir, platform: "darwin" });
  const other = generateDeviceKeys();
  await store.save({ homeId: "home-ffffffffffffffffffffffff", cpEnvironment: "staging", publicOrigin: "https://h-ffffffffffffffffffffffffffffffff.murage.ai", environmentId: "env-2",
    homeKey: "home-key-B", generation: 1, deviceId: "device-2", account: "owner-1", sessionPrivateKey: other.sessionPrivateKey, assertionPrivateKey: other.assertionPrivateKey, pinnedAt: 1 });
  const opened = [];
  const client = createCloudHomeClient({ store, fetch: async () => { throw new TypeError("fetch failed"); }, appVersion: "1.9.0", confirmStepUp: async () => true,
    cpEnvironment: "staging", cp: { staging: { baseUrl: CP, siteOrigin: "https://site.test", jwk: CP_JWK } }, healthRetryDelaysMs: [], sleep: async () => {},
    schedule: () => 0, openExternal: async (url) => { opened.push(url); } });
  await client.startConnect({ cpEnvironment: "staging" });
  const bind = new URL(opened.at(-1)).searchParams.get("k");
  const ticket = `${Buffer.from(JSON.stringify({ account: "owner-1", homeId: HOME, publicOrigin: ORIGIN, bind })).toString("base64url")}.c2ln`;
  const seen = await drainLink(client, { kind: "door", url: `murage://door?h=${HOME}&o=${encodeURIComponent(ORIGIN)}#t=${ticket}` });
  assert.deepEqual((await client.pairedHomes()).map((home) => home.homeId), ["home-ffffffffffffffffffffffff"], "only the other home");
  assert.deepEqual(seen.focused, ["door"]);
  assert.deepEqual(seen.told, []);
  assert.deepEqual(seen.raised, []);
});

test("G2 a Cloud link that fails for another reason still shows the Connect card, no unreachable event", async (t) => {
  const home = await silentHome(t);
  const refusing = { ...home.client, activate: async () => { throw new CloudHomeError("pin-mismatch", COPY.pinMismatch); } };
  const seen = await drainLink(refusing, { kind: "open-cloud", url: `murage://open-cloud?h=${HOME}` });
  assert.deepEqual(seen.focused, ["open-cloud"]);
  assert.deepEqual(seen.told, []);
  assert.deepEqual(seen.raised, []);
});

test("G1 T1 status() on a silent home (the banner's source): unreachable, nothing to the control plane, nothing stored", async (t) => {
  const home = await silentHome(t);
  const answer = await home.client.status(HOME);
  assert.equal(answer.code, "unreachable");
  await new Promise((resolve) => setImmediate(resolve));
  home.guard(answer.message, 1);
});

/** DW6d T16 (ASTRA :16301 H2): the home answers the enrolment's health check, then stops answering before the link opens it.
 *  acceptDoorLink succeeds, so the failure is client.activate at cloud-link-queue.mjs:107: the same silent-home outcome. */
test("DW6d T16 a door link enrols this computer and passes health, then activation finds the home silent: the strip is told, not the Connect card", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "silent-ptr-door-"));
  t.after(() => safeWipeSync(dir));
  const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const payload = Buffer.from(JSON.stringify({ type: "murage-home-key-v1", homeId: HOME, generation: 1, homeKey: "home-key-A", publicOrigin: ORIGIN,
    issuedAt: Date.now() - 1000, expiresAt: Date.now() + 600_000 })).toString("base64url");
  const homeKey = { algorithm: "ES256", payload, signature: sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
  const calls = [], health = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url), signedIn = Boolean(new Headers(init.headers).get("authorization"));
    calls.push(`${u.origin}${u.pathname}`);
    if (u.origin !== ORIGIN) return Response.json({}, { status: 404 });
    if (u.pathname === "/.well-known/murage/environment") return Response.json({ environmentId: "env-1", homeKey });
    if (u.pathname === "/api/health" && signedIn) {
      // The first signed-in check (the enrolment's) answers; every later one does not.
      health.push(health.length === 0 ? 200 : 503);
      return health.at(-1) === 200 ? Response.json({ app: "murage", serverVersion: "1.4.2", protocol: 1 }) : Response.json({}, { status: 503 });
    }
    if (u.pathname === "/api/health") return Response.json({ app: "murage", serverVersion: "1.4.2", protocol: 1 });
    if (u.pathname === "/api/cloud/enter") return Response.json({ state: "signed-in", deviceId: "device-1", scope: "owner-desktop", expiresIn: 900, accessToken: "tok-1" });
    return Response.json({}, { status: 404 });
  };
  const opened = [];
  const store = createCloudHomeStore({ safeStorage, directory: dir, platform: "darwin" });
  // healthTtlMs -1: activate checks health again at once (as it does once the enrolment's check is a minute old).
  const client = createCloudHomeClient({ store, fetch, appVersion: "1.9.0", confirmStepUp: async () => true, cpEnvironment: "staging",
    cp: { staging: { baseUrl: CP, siteOrigin: "https://site.test", jwk: cpKey.publicKey.export({ format: "jwk" }) } },
    healthRetryDelaysMs: [], healthTtlMs: -1, sleep: async () => {}, schedule: () => 0, openExternal: async (url) => { opened.push(url); } });
  await client.startConnect({ cpEnvironment: "staging" });
  const bind = new URL(opened.at(-1)).searchParams.get("k");
  const ticket = `${Buffer.from(JSON.stringify({ account: "owner-1", homeId: HOME, publicOrigin: ORIGIN, bind })).toString("base64url")}.c2ln`;
  const seen = await drainLink(client, { kind: "door", url: `murage://door?h=${HOME}&o=${encodeURIComponent(ORIGIN)}#t=${ticket}` });
  assert.deepEqual(health, [200, 503], "the enrolment passed health; activation then found the home silent");
  assert.deepEqual(seen.logged, ["[cloud] door: connected", "[cloud] door: unreachable"], "acceptDoorLink succeeded, activate (:107) failed");
  assert.deepEqual(seen.told, [{ kind: "unreachable", homeId: HOME }]);
  assert.deepEqual(seen.focused, [], "not the Connect card");
  assert.equal(seen.raised.length, 1);
  assert.deepEqual(seen.opened, []);
  assert.equal(calls.filter((call) => call.startsWith(CP)).length, 0, "nothing to the control plane");
});
