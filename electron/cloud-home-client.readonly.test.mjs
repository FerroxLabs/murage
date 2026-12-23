// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A full-disk (read-only) Murage Cloud home refuses every sign-in write with 503 and the owner's disk words (server/cloud-request-auth.ts);
// desktop Connect, pairing and a paired computer's sign-in show those words as they are (MAIN-RULING 2026-12-06T21:44:54Z), never
// "busy", "pairing refused" or "pair again". The client runs against the REAL in-process CloudSessions + createCloudRequestAuth on a
// session store opened read-only, as a read-only start leaves it. Own file: the read-only mark is process-wide and set once.
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// A Cloud home process: the owner words are fixed when db-busy loads, and the test setup may have loaded it already.
const priorRole = process.env.MURAGE_CLOUD_ROLE; process.env.MURAGE_CLOUD_ROLE = "home";
vi.resetModules();
const { CloudSessions } = await import("../server/cloud-sessions.ts");
const { createCloudRequestAuth } = await import("../server/cloud-request-auth.ts");
const { verifiedDoorTicket } = await import("../server/cloud-home/b1b-identity.ts");
const { READ_ONLY_OWNER_COPY } = await import("../server/db-busy.ts");
const { setReadOnly } = await import("../server/read-only-state.ts");
const { CloudHomeError, createCloudHomeClient } = await import("./cloud-home-client.mjs");
const { createCloudHomeStore, generateDeviceKeys } = await import("./cloud-home-store.mjs");

const HOME = "home-ro1", ORIGIN = "https://h-0123456789abcdef0123456789abcd01.murage.ai", ACCOUNT = "owner-ro1", BOOTSTRAP = "fixture-bootstrap-key-32-characters";
const cpKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const cpJwk = cpKey.publicKey.export({ format: "jwk" });
const cpConfig = { staging: { baseUrl: "https://cp.test", siteOrigin: "https://site.test", jwk: cpJwk }, prod: { baseUrl: "https://prod.test", siteOrigin: "https://site.test", jwk: null } };
const envelope = (claims) => {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { algorithm: "ES256", payload, signature: sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
};
const claims = { type: "murage-home-key-v1", homeId: HOME, generation: 1, homeKey: "home-key-A", publicOrigin: ORIGIN, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 600_000 };
const safeStorage = { isAsyncEncryptionAvailable: async () => true, getSelectedStorageBackend: () => "gnome_libsecret",
  encryptString: (s) => Buffer.from("ENC1:" + Buffer.from(s).toString("base64")), decryptString: (b) => Buffer.from(b.toString().slice(5), "base64").toString() };

let root, db, auth, server, port, opened;
/** The home's request auth on a session store at `path`; `readOnly` opens it the way a full-disk start leaves it. */
const homeOn = (path, readOnly) => {
  if (db?.isOpen) db.close();
  db = new DatabaseSync(path, readOnly ? { readOnly: true } : {});
  const sessions = new CloudSessions(db);
  auth = createCloudRequestAuth({ sessions, publicOrigin: ORIGIN, bootstrapSecret: () => BOOTSTRAP, homeIdentity: () => ({ homeKey: envelope(claims) }),
    doorTicket: (signed) => verifiedDoorTicket(signed, cpJwk, HOME, 1, ORIGIN) });
  return sessions;
};
const fetchImpl = async (url, init = {}) => {
  const u = new URL(url);
  if (u.origin !== ORIGIN) throw new TypeError("unexpected origin " + u.origin);
  const body = init.body === undefined ? undefined : Buffer.from(init.body);
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: init.method ?? "GET", path: u.pathname + u.search, agent: false,
      headers: { host: u.host, ...Object.fromEntries(new Headers(init.headers).entries()), ...(body ? { "content-length": String(body.length) } : {}) } }, (res) => {
      const chunks = []; res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: { "content-type": "application/json" } })));
    });
    req.on("error", reject); req.end(body);
  });
};
const client = () => createCloudHomeClient({ store: createCloudHomeStore({ safeStorage, directory: join(root, "store"), platform: "darwin" }), fetch: fetchImpl,
  appVersion: "1.9.0", confirmStepUp: async () => true, cp: cpConfig, cpEnvironment: "staging", openExternal: async (url) => { opened.push(url); } });
const doorTicket = (bind) => {
  const t = Date.now();
  const signed = envelope({ type: "murage-door-v2", homeId: HOME, generation: 1, publicOrigin: ORIGIN, account: ACCOUNT, nonce: randomBytes(18).toString("base64url"),
    stepUpAt: t - 1000, issuedAt: t - 1000, expiresAt: t + 59_000, bind, kind: "desktop" });
  return `murage://door?h=${HOME}&o=${encodeURIComponent(ORIGIN)}#t=${signed.payload}.${signed.signature}`;
};
const refusal = (promise) => promise.then(() => null, (error) => error);
const readOnlyStore = () => join(root, "ro.db");

beforeAll(async () => {
  setReadOnly({ since: Date.now(), reason: "test: full disk", freeBytes: 0, needBytes: 1 });
  root = mkdtempSync(join(tmpdir(), "ro-home-"));
  homeOn(readOnlyStore(), false); db.close(); // the store a writable start made; every row below opens it read-only
  server = createServer(async (req, res) => {
    if (await auth(req, res, new URL(req.url, ORIGIN))) return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/api/health" ? { app: "murage", serverVersion: "1.4.2", protocol: 1 } : { reachedHandler: true }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); port = server.address().port;
});
afterEach(() => { if (db?.isOpen) db.close(); opened = []; rmSync(join(root, "store"), { recursive: true, force: true }); });
afterAll(async () => { if (priorRole === undefined) delete process.env.MURAGE_CLOUD_ROLE; else process.env.MURAGE_CLOUD_ROLE = priorRole; const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; rmSync(root, { recursive: true, force: true }); });

describe("a read-only Cloud home's sign-in refusal reaches the owner in its own words", () => {
  it("is the Cloud words", () => { expect(READ_ONLY_OWNER_COPY).toContain("press Fix it on your Murage Cloud page"); });

  it("Connect (door link): the home's words, not the busy text", async () => {
    homeOn(readOnlyStore(), true); opened = [];
    const desktop = client();
    await desktop.startConnect();
    const bind = new URL(opened.at(-1)).searchParams.get("k");
    const error = await refusal(desktop.acceptDoorLink(doorTicket(bind)));
    expect(error).toBeInstanceOf(CloudHomeError);
    expect({ code: error.code, message: error.message }).toEqual({ code: "home-read-only", message: READ_ONLY_OWNER_COPY });
    expect((await desktop.connectStatus()).lastResult).toMatchObject({ code: "home-read-only", message: READ_ONLY_OWNER_COPY });
  });

  it("pairing with a code: the home's words, not 'pairing refused'", async () => {
    const keys = generateDeviceKeys();
    const code = homeOn(readOnlyStore(), false).mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey });
    homeOn(readOnlyStore(), true);
    const error = await refusal(client().pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code, account: ACCOUNT, cpEnvironment: "staging", keys }));
    expect(error).toBeInstanceOf(CloudHomeError);
    expect({ code: error.code, message: error.message }).toEqual({ code: "home-read-only", message: READ_ONLY_OWNER_COPY });
  });

  it("a paired computer signing in again: the home's words, not 'pair again', and it stays paired", async () => {
    const keys = generateDeviceKeys();
    const code = homeOn(readOnlyStore(), false).mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: keys.sessionPublicKey, assertionKey: keys.assertionPublicKey });
    const desktop = client();
    await desktop.pairWithDeviceCode({ homeId: HOME, homeOrigin: ORIGIN, code, account: ACCOUNT, cpEnvironment: "staging", keys });
    homeOn(readOnlyStore(), true);
    // Murage opens again on this computer (same sealed record, no token yet), so it has to sign in to the read-only home.
    const reopened = client();
    // The Cloud window asks main whether the home answers (cloud-home-ipc.mjs "cloud-home:reachable" -> status): the home's words, which the banner shows alone.
    expect(await reopened.status(HOME)).toEqual({ ok: false, code: "home-read-only", message: READ_ONLY_OWNER_COPY });
    expect(await reopened.resume(HOME)).toEqual({ ok: false, code: "home-read-only", message: READ_ONLY_OWNER_COPY });
    // dev/1026 pairedHomes also names the paired device (deviceId); still no key material.
    expect(await reopened.pairedHomes()).toEqual([{ homeId: HOME, origin: ORIGIN, deviceId: expect.any(String) }]);
  });
});
