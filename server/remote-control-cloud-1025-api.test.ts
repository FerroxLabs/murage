// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 remotedm (A), MAIN-RULING 2026-12-01T12:46Z item 2 and Opus daad2911dd H2. Owners: lane q1025-remotedm owns these
// witnesses; the route classes are server/route-policy.ts (the two /api/remote-control entries), the pause file is
// server/remote-control.ts (RemoteControl), the Cloud gate is server/cloud-request-auth.ts.
// On a started server, through the real routes:
//   A-SAVED      a pause saved before the server started still holds;
//   A-RESTART    a pause the owner set through the route holds after the server restarts (a restart does not resume DM control);
//   A-CLOUD      on a Cloud home the owner's phone and desktop pause and resume with no step-up (POST entry, cloudWrite
//                ordinary) and the owner's browser reads the feed (GET entry) and pauses (browser-owner-policy rule; resuming
//                from it needs a fresh door proof); a chat-only browser is refused;
//   A-UNREADABLE a pause file that cannot be read pauses every app.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CloudSessions } from "./cloud-sessions.ts";

const origin = "https://home.example.test";
const seed = (content: string) => `
  const fs = await import("node:fs"); const path = await import("node:path");
  fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, "remote-control.json"), ${JSON.stringify(content)});`;

function call(fixture: VerificationServer, method: string, path: string, headers: Record<string, string>, body?: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    const req = request(fixture.info.url + path, { method, headers: { host: "home.example.test", origin, "content-type": "application/json", ...headers,
      ...(encoded ? { "content-length": String(Buffer.byteLength(encoded)) } : {}) } }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => { const text = Buffer.concat(chunks).toString(); try { resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); } catch { resolve({ status: res.statusCode!, body: text }); } });
    });
    req.on("error", reject); req.end(encoded);
  });
}

describe("on a Cloud home", () => {
  let fixture: VerificationServer, db: DatabaseSync;
  const who = new Map<string, Record<string, string>>();
  beforeAll(async () => {
    fixture = await launchVerificationServer({}, undefined, {
      cloud: { publicOrigin: origin, bootstrapSecret: "fixture-remote-control-bootstrap-32-chars" },
      instrumentationSource: `
        const control = await import(${JSON.stringify(new URL("./cloud-home/control-state-verification.fixture.mjs", import.meta.url).href)});
        control.installVerificationControl(${JSON.stringify(origin)});
        ${seed(JSON.stringify({ paused: { telegram: true, slack: false, discord: false } }))}
      `,
    });
    db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    db.exec("PRAGMA busy_timeout=5000");
    const sessions = new CloudSessions(db, undefined, origin);
    db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','fixture-owner')").run();
    const add = (name: string, scope: string, factor = false) => {
      const id = randomUUID(), key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey;
      const pem = key.export({ type: "spki", format: "pem" }).toString();
      db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)")
        .run(id, "fixture-owner", scope, pem, pem, Date.now(), Date.now());
      if (factor) db.prepare("INSERT INTO cloud_browser_factors (device,payload,kind,issuedAt,expiresAt,keyHash,stepUpAt) VALUES (?,?,'remembered-owner',?,?,?,?)")
        .run(id, "{}", Date.now(), Date.now() + 86_400_000, createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex"), Date.now());
      const token = sessions.issue(id).accessToken;
      who.set(name, scope === "browser" ? { cookie: `__Host-murage=${token}` } : { authorization: `Bearer ${token}` });
    };
    add("desktop", "owner-desktop"); add("phone", "owner-phone"); add("owner browser", "browser", true); add("chat browser", "browser");
  }, 120_000);
  afterAll(async () => { db?.close(); await fixture?.close(); });
  const as = (name: string, method: string, body?: unknown) => call(fixture, method, "/api/remote-control", who.get(name)!, body);

  it("A-SAVED: a pause saved before the server started still holds", async () => {
    const read = await as("desktop", "GET");
    expect.soft(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.paused).toEqual({ telegram: true, slack: false, discord: false });
  }, 60_000);

  it("A-CLOUD: the owner's phone and desktop pause and resume with no step-up; the owner's browser reads; a chat-only browser is refused", async () => {
    // Each class row is soft, so each entry is judged on its own: the owner's browser GET (GET entry), then the phone and desktop
    // POST with no step-up (POST entry, cloudWrite ordinary), then the owner's browser pause/resume rule, each failing at its own line.
    const browser = await as("owner browser", "GET");
    expect.soft(browser.status, JSON.stringify(browser.body)).toBe(200);
    const paused = await as("phone", "POST", { channel: "slack", paused: true });
    expect.soft(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect.soft(paused.body?.paused?.slack).toBe(true);
    const resumed = await as("desktop", "POST", { channel: "slack", paused: false });
    expect.soft(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect.soft((await as("owner browser", "GET")).body?.paused?.slack).toBe(false);
    // The owner's browser pauses with one tap; resuming from it needs a fresh door proof, as pairing does.
    const browserPause = await as("owner browser", "POST", { channel: "discord", paused: true });
    expect.soft(browserPause.status, JSON.stringify(browserPause.body)).toBe(200);
    expect.soft((await as("owner browser", "POST", { channel: "discord", paused: false })).body).toMatchObject({ code: "email_code", label: "fresh_door" });
    expect((await as("desktop", "POST", { channel: "discord", paused: false })).status).toBe(200);
    expect((await as("chat browser", "GET")).status).not.toBe(200);
    expect((await as("chat browser", "POST", { channel: "all", paused: false })).status).not.toBe(200);
    expect((await as("desktop", "GET")).body.paused).toEqual({ telegram: true, slack: false, discord: false });
  }, 60_000);
});

describe("across a restart", () => {
  let fixture: VerificationServer;
  const desktop = async () => {
    const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
    return { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  beforeAll(async () => { fixture = await launchVerificationServer(process.env); }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("A-RESTART: a pause the owner set holds after the server restarts", async () => {
    const set = await fetch(new URL("/api/remote-control", fixture.info.url), { method: "POST", headers: await desktop(), body: JSON.stringify({ channel: "discord", paused: true }) });
    expect.soft(set.status).toBe(200);
    await fixture.restart();
    const response = await fetch(new URL("/api/remote-control", fixture.info.url), { headers: await desktop() });
    const read = { status: response.status, body: await response.json() as any };
    expect.soft(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.paused).toEqual({ telegram: false, slack: false, discord: true });
  }, 120_000);
});

describe("on this computer", () => {
  let fixture: VerificationServer, headers: Record<string, string>;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: seed("{\"paused\":") });
    const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("A-UNREADABLE: a pause file that cannot be read pauses every app", async () => {
    const response = await fetch(new URL("/api/remote-control", fixture.info.url), { headers });
    const read = { status: response.status, body: await response.json() as any };
    expect.soft(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.paused).toEqual({ telegram: true, slack: true, discord: true });
  }, 60_000);
});
