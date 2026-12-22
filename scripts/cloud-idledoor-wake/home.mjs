// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-idledoor wake witness, the home half: the REAL home (CloudSessions with the idle code on + createCloudRequestAuth +
// verifiedDoorTicket) served over TLS on https://h-<hex>.murage.ai:443 inside the witness container (the name maps to loopback,
// --network none). Only the CP signing key is a fixture. Plain node (type stripping loads the server .ts sources).
// Control on http://127.0.0.1:7070 for the driver: /mint (a device code for given keys), /idle (this computer last seen 31 days ago),
// /calls (what the home answered).
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { DatabaseSync } from "node:sqlite";

import { CloudSessions } from "../../server/cloud-sessions.ts";
import { cloudBodies, createCloudRequestAuth } from "../../server/cloud-request-auth.ts";
import { verifiedDoorTicket } from "../../server/cloud-home/b1b-identity.ts";

const [origin, certFile, keyFile, dbFile] = process.argv.slice(2);
const HOME = "home-1", ACCOUNT = "owner-1", DAY = 24 * 60 * 60 * 1000;
const cpKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const cpJwk = cpKey.publicKey.export({ format: "jwk" });
const signed = (claims) => {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { payload, signature: sign("sha256", Buffer.from(payload), { key: cpKey.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") };
};
const sessions = new CloudSessions(new DatabaseSync(dbFile), Date.now, origin, { idleCode: true });
const identity = () => ({ homeKey: { algorithm: "ES256", ...signed({ type: "murage-home-key-v1", homeId: HOME, generation: 1, homeKey: "home-key-A", publicOrigin: origin, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 600_000 }) } });
const auth = createCloudRequestAuth({ sessions, publicOrigin: origin, bootstrapSecret: () => "fixture-bootstrap-key-32-characters", homeIdentity: identity,
  doorTicket: (envelope) => verifiedDoorTicket(envelope, cpJwk, HOME, 1, origin, Date.now()) });
const calls = [];
const home = createTlsServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, async (req, res) => {
  const call = { method: req.method, path: req.url, status: 0, reason: null }; calls.push(call);
  const end = res.end.bind(res);
  res.end = (chunk, ...rest) => { call.status = res.statusCode; try { call.reason = JSON.parse(String(chunk ?? "")).reason ?? null; } catch { /* not JSON */ } return end(chunk, ...rest); };
  if (await auth(req, res, new URL(req.url, origin))) return;
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/health") { res.end(JSON.stringify({ app: "murage", serverVersion: "1.4.2", protocol: 1 })); return; }
  res.end(JSON.stringify({ reachedHandler: true, body: cloudBodies.get(req)?.body ?? null }));
});
const control = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1"), q = Object.fromEntries(url.searchParams);
  res.setHeader("content-type", "application/json");
  if (url.pathname === "/mint") { res.end(JSON.stringify({ code: sessions.mint({ account: ACCOUNT, scope: "owner-desktop", publicKey: q.publicKey, assertionKey: q.assertionKey }) })); return; }
  // 31 days with no use, as the home counts it. The desktop's clock cannot jump inside a real Electron process and the home refuses
  // a signed refresh more than 300 s from its own clock, so the home's lastSeenAt for this computer moves back instead.
  if (url.pathname === "/idle") { res.end(JSON.stringify(sessions.db.prepare("UPDATE cloud_devices SET lastSeenAt=? WHERE scope='owner-desktop'").run(Date.now() - 31 * DAY))); return; }
  if (url.pathname === "/calls") { res.end(JSON.stringify(calls)); return; }
  res.statusCode = 404; res.end("{}");
});
home.listen(443, "127.0.0.1", () => control.listen(7070, "127.0.0.1", () => console.log("HOME READY " + JSON.stringify({ homeId: HOME, account: ACCOUNT, jwk: cpJwk }))));
