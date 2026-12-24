// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H211 (b2), _small/DESIGN-H211-AUTORETRY-1026.md rev 5, P4 control on a Cloud home (owners: this witness and the fix =
// q1026-forgetresend; OPEN NO-OWNER none). Astra r108 pass 1 High: the owner's browser (remembered-owner) must read the Forget stamp
// through the Cloud route policy (route-policy.ts, browser-owner-policy.ts), or every automatic retry of that browser ends with no Forget.
// CLOUD-BROWSER-READ (RED on the base 0d05dd7861, where no stamp route exists): the remembered-owner browser reads the stamp (200, a
// string, the same value the owner's desktop reads) through the Cloud route policy; without its entries in route-policy.ts or
// browser-owner-policy.ts the read is refused by policy and that browser's page could never send an automatic retry.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CloudSessions } from "./cloud-sessions.ts";

const origin = "https://home.example.test";
let fixture: VerificationServer, db: DatabaseSync;
const credentials: Record<string, Record<string, string>> = {};
function call(who: string, method: string, path: string, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture.info.url + path, { method, headers: {
      host: "home.example.test", origin, "content-type": "application/json", ...credentials[who],
      ...(encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {}),
    } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => { const text = Buffer.concat(chunks).toString(); let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode!, body: json }); });
    });
    req.on("error", reject); req.end(encoded);
  });
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {
    cloud: { publicOrigin: origin, bootstrapSecret: "fixture-forget-stamp-bootstrap-32-chars" },
    instrumentationSource: `
      process.env.NODE_ENV = "test";
      globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
      const control = await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});
      control.installVerificationControl(${JSON.stringify(origin)});
    `,
  });
  db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000");
  const sessions = new CloudSessions(db, undefined, origin);
  db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
  const pem = key.export({ type: "spki", format: "pem" }).toString();
  for (const [name, scope] of [["owner-desktop", "owner-desktop"], ["browser", "browser"], ["chat-only", "browser"]] as const) {
    const id = randomUUID(), now = Date.now();
    db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
      .run(id, "fixture-owner", scope, pem, pem, now, now);
    if (name === "browser") {
      const keyHash = createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
      db.prepare("INSERT INTO cloud_browser_factors (device,payload,kind,issuedAt,expiresAt,keyHash,stepUpAt,revokedAt) VALUES (?,?,?,?,?,?,?,NULL)")
        .run(id, JSON.stringify({ kind: "remembered-owner", keyHash, proof: "email", stepUpAt: now, ticketNonce: "fixture-nonce" }), "remembered-owner", now, now + 86400000, keyHash, now);
    }
    const { accessToken } = sessions.issue(id);
    credentials[name] = scope === "browser" ? { cookie: `__Host-murage=${accessToken}` } : { authorization: `Bearer ${accessToken}` };
    expect(sessions.device(id)?.factor, "fixture browser factor").toBe(name === "browser" ? "remembered-owner" : false);
  }
}, 120_000);
afterAll(async () => { db?.close(); await fixture?.close(); });

it("CLOUD-BROWSER-READ: the owner's browser reads the same wordless Forget stamp as the owner's desktop", async () => {
  const desktop = await call("owner-desktop", "GET", "/api/forget-stamp");
  const browser = await call("browser", "GET", "/api/forget-stamp");
  expect({ status: browser.status, stamp: typeof browser.body?.stamp, keys: Object.keys(browser.body ?? {}), same: browser.body?.stamp === desktop.body?.stamp },
    "CLOUD-BROWSER-READ").toEqual({ status: 200, stamp: "string", keys: ["stamp"], same: true });
  const chatOnly = await call("chat-only", "GET", "/api/forget-stamp");
  expect({ status: chatOnly.status, stamp: Object.hasOwn(chatOnly.body ?? {}, "stamp") }, "CLOUD-BROWSER-READ chat-only")
    .toEqual({ status: 403, stamp: false });
}, 120_000);
