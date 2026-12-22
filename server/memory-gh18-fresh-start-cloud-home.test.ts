// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GH18 on a booted Cloud home (MURAGE_CLOUD_ROLE=home): the owner-desktop session previews Fresh Start, memory is written
// in the background (a second connection, as catch-up does), and the stepped-up press must run the previewed plan, not
// answer stale-preview. The Cloud home shares the owner module with the desktop (server/index.ts createFreshStartOwner).
// Real here: the server, Cloud sessions, the route's Cloud step-up and owner check, the real planner. Fixture: the paired
// device row, written as library-proposals-cloud-api.test.ts does.
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CloudSessions } from "./cloud-sessions.ts";
import { stepPurpose } from "./cloud-request-auth.ts";

const origin = "https://home.example.test";
let fixture: VerificationServer, db: DatabaseSync, environmentId: string, deviceId: string, factor: KeyObject;
let owner: Record<string, string> = {};

function api(method: string, path: string, body?: unknown, headers: Record<string, string> = owner) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture.info.url + path, { method, headers: {
      host: "home.example.test", origin, "content-type": "application/json", ...headers,
      ...(encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {}),
    } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        try { resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); }
        catch { resolve({ status: res.statusCode!, body: null }); }
      });
    });
    req.on("error", reject);
    req.end(encoded);
  });
}
// A Cloud-home write carries a signed step-up for its own method, path and body (skills-taught.cloud-home.http.test.ts).
async function stepped(method: string, path: string, body: unknown) {
  const purpose = stepPurpose(method, path, body), challenge = await api("POST", "/api/cloud/challenge", { deviceId, purpose }), at = Date.now();
  expect(challenge.status).toBe(200);
  const signature = sign(null, Buffer.from(`murage:${environmentId}:${deviceId}:${purpose}:${challenge.body.challenge}:${at}`), factor).toString("base64url");
  return api(method, path, body, { ...owner, "x-murage-step-up": Buffer.from(JSON.stringify({ challenge: challenge.body.challenge, at, signature })).toString("base64url") });
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: "fixture-gh18-cloud-bootstrap-32-characters" },
    instrumentationSource: `const control=await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});control.installVerificationControl(${JSON.stringify(origin)});`,
    readyTimeoutMs: 60_000,
  });
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000");
  environmentId = (await api("GET", "/.well-known/murage/environment")).body.environmentId;
  const sessions = new CloudSessions(db, undefined, origin);
  db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "pem" }).toString();
  const assertion = generateKeyPairSync("ed25519");
  factor = assertion.privateKey; deviceId = randomUUID();
  const now = Date.now();
  db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
    .run(deviceId, "fixture-owner", "owner-desktop", key, assertion.publicKey.export({ type: "spki", format: "pem" }).toString(), now, now);
  owner = { authorization: `Bearer ${sessions.issue(deviceId).accessToken}` };
}, 120_000);
afterAll(async () => { db?.close(); await fixture?.close(); });

it("gh18_cloud_home_press_after_background_memory_write_runs_the_previewed_plan", async () => {
  const made = await stepped("POST", "/api/bots", { name: "GH18 Cloud fresh start" });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const endpoint = `/api/memory/bots/${made.body.bot.id}/fresh-start`;
  const shown = await stepped("POST", `${endpoint}/preview`, {});
  expect(shown, JSON.stringify(shown.body)).toMatchObject({ status: 200, body: { botId: made.body.bot.id } });
  expect(["ready", "nothing-to-do"]).toContain(shown.body.state);
  // While the owner reads the preview, memory is written by another connection (catch-up, another bot's capture).
  db.exec("UPDATE memory_meta SET schema_version=schema_version WHERE id=1");
  const body = { previewToken: shown.body.previewToken, confirm: true, idempotencyKey: `gh18-cloud-${randomUUID()}` };
  const pressed = await stepped("POST", `${endpoint}/confirm`, body);
  expect(pressed, JSON.stringify(pressed.body)).toMatchObject({ status: 200, body: { botId: made.body.bot.id, clearedBlocks: shown.body.staleBlocks, freshSessions: shown.body.freshSessions } });
  expect(Number(db.prepare("SELECT count(*) AS n FROM gh18_operations WHERE bot_id=?").get(made.body.bot.id)!.n)).toBe(1);
}, 120_000);
