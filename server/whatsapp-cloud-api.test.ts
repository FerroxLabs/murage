// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Revoke and Unlink of WhatsApp in a Cloud home, on a real server process. Its own file because a Cloud home cannot start
// on Windows at all: it serves its page through a Unix socket it owns and chmods (cloud-home/proxy-socket.ts). The desktop
// routes are checked on every system in whatsapp-api.test.ts. No real WhatsApp is contacted.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AUTH_KEY_REPLY, AUTH_KEY_REQUEST } from "./channels/whatsapp/auth-key.ts";
import { CREDS_RECORD, encodeRecord, RECORD_EXT } from "./channels/whatsapp/core/auth-store.ts";
import { cloudHomeCopy } from "./cloud-home/copy.ts";
import { stepPurpose } from "./cloud-request-auth.ts";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

it.each(["revoke", "unlink"] as const)("Cloud WhatsApp %s leaves no service available to later owner requests", async action => {
  const port = await freePortBlock([0, 1]);
  const home = mkdtempSync(join(tmpdir(), "murage-whatsapp-cloud-"));
  const data = join(home, "data"), staticDir = join(home, "static");
  const bindingDir = join(data, "channels", "whatsapp"), authDir = join(data, "whatsapp", "auth");
  const bindingFile = join(bindingDir, "connection.json");
  const sessionFile = join(authDir, CREDS_RECORD + RECORD_EXT);
  const chiefBotId = "fixture-chief", connectionId = "fixture-link";
  const binding = { version: 1, chiefBotId, connectionId, enabled: true, paused: false,
    binding: { chiefBotId, connectionId, linkedPn: "15551230000@s.whatsapp.net" }, pairing: [] };
  const access = randomBytes(24).toString("base64url");
  const desktopFactor = generateKeyPairSync("ed25519"), deviceId = "fixture-device";
  const browserAccess = randomBytes(24).toString("base64url");
  let child: ChildProcess | undefined;
  let keyRequests = 0;
  const request = async (method: string, path: string, body?: unknown, actor: "owner" | "browser" | "anonymous" = "owner"): Promise<{ status: number; body: any }> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (actor === "owner") headers.authorization = `Bearer ${access}`;
    if (actor === "browser") headers.cookie = `__Host-murage=${browserAccess}`;
    if (actor === "owner" && method === "POST" && path.startsWith("/api/whatsapp/")) {
      const purpose = stepPurpose(method, path, body);
      const proof = await request("POST", "/api/cloud/challenge", { deviceId, purpose });
      expect(proof.status).toBe(200);
      const { challenge, environmentId } = proof.body, at = Date.now();
      const signature = sign(null, Buffer.from(`murage:${environmentId}:${deviceId}:${purpose}:${challenge}:${at}`), desktopFactor.privateKey);
      headers["x-murage-step-up"] = Buffer.from(JSON.stringify({ challenge, at, signature: signature.toString("base64url") })).toString("base64url");
    }
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  try {
    mkdirSync(bindingDir, { recursive: true }); mkdirSync(authDir, { recursive: true });
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>WhatsApp fixture</title>");
    writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", whatsapp: { targetBotId: chiefBotId } }));
    writeFileSync(join(data, "bots.json"), JSON.stringify([{ id: chiefBotId, threadId: "fixture-chat", name: "Fixture Chief",
      chiefOfStaff: true, chiefScope: "workspace", modelSelection: { instanceId: "", model: "" } }]));
    writeFileSync(bindingFile, JSON.stringify(binding), { mode: 0o600 });
    writeFileSync(sessionFile, encodeRecord(CREDS_RECORD, { registered: true }, randomBytes(32)), { mode: 0o600 });
    child = spawn(process.execPath, [join(root, "server/index.ts")], {
      cwd: root, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
      env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        MURAGE_DATA_DIR: data, MURAGE_STATIC_DIR: staticDir, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_CLOUD_ROLE: "home", MURAGE_CLOUD_SECRETS_FD: "3", MURAGE_PUBLIC_ORIGIN: `https://127.0.0.1:${port}`,
        MURAGE_TRUSTED_PROXY: `unix:${join(home, "proxy.sock")}` },
    });
    (child.stdio[3] as Writable).on("error", () => {}).end(JSON.stringify({ version: 1, bootstrapSecret: access, credentials: {} }));
    child.on("message", (message: { type?: string }) => {
      if (message.type !== AUTH_KEY_REQUEST) return;
      keyRequests++;
      child?.send({ type: AUTH_KEY_REPLY, key: null });
    });
    await expect.poll(async () => {
      if (child!.exitCode !== null) throw new Error("WhatsApp fixture exited");
      try { return (await request("GET", "/api/health")).status; } catch { return 0; }
    }, { timeout: 20000 }).toBe(200);
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=10000");
      db.prepare("INSERT INTO cloud_meta VALUES ('account', ?)").run("fixture-owner");
      const key = desktopFactor.publicKey.export({ type: "spki", format: "pem" }).toString();
      for (const [id, scope, token] of [[deviceId, "owner-desktop", access], ["fixture-browser", "browser", browserAccess]] as const) {
        db.prepare("INSERT INTO cloud_devices (id, account, scope, publicKey, assertionKey) VALUES (?, 'fixture-owner', ?, ?, ?)").run(id, scope, key, key);
        db.prepare("INSERT INTO cloud_access VALUES (?, ?, ?)").run(createHash("sha256").update(token).digest("hex"), id, Date.now() + 60_000);
      }
    } finally { db.close(); }

    const path = `/api/whatsapp/${action}`;
    const before = readFileSync(bindingFile, "utf8");
    for (const actor of ["anonymous", "browser"] as const) {
      expect(await request("POST", path, {}, actor)).toEqual({ status: 403, body: { error: cloudHomeCopy.pairedDeviceRequired } });
    }
    expect(readFileSync(bindingFile, "utf8")).toBe(before);
    const result = await request("POST", path, {});
    expect(result.status).toBe(200);
    const unlinked = { state: "idle", linked: false, enabled: false, number: null, blockedReason: null, nextRetryAt: null };
    const current = await request("GET", "/api/whatsapp/status");
    const dismiss = await request("POST", "/api/whatsapp/dismiss", { code: "fixture-code" });
    expect({ result: result.body, current: current.body, dismiss }).toMatchObject({ result: unlinked, current: unlinked,
      dismiss: { status: 409, body: { error: "WhatsApp is not linked." } } });
    expect((await request("GET", "/api/whatsapp/groups")).body).toEqual({ groups: [] });
    const after = JSON.parse(readFileSync(bindingFile, "utf8"));
    expect(after).toMatchObject({ enabled: false, paused: true, binding: action === "unlink" ? null : binding.binding });
    expect(existsSync(sessionFile)).toBe(action === "revoke");
    if (action === "revoke") {
      // a later Unlink still wipes what the Revoke left: the binding and the encrypted session
      const unlink = await request("POST", "/api/whatsapp/unlink", {});
      expect(unlink).toMatchObject({ status: 200, body: unlinked });
      expect(JSON.parse(readFileSync(bindingFile, "utf8"))).toMatchObject({ enabled: false, paused: true, binding: null });
      expect(existsSync(sessionFile)).toBe(false);
      expect((await request("GET", "/api/whatsapp/status")).body).not.toHaveProperty("canUnlink");
    }
    expect(current.body.canUnlink).toBe(action === "revoke" ? true : undefined);
    expect(current.body).not.toHaveProperty("targetBotId");
    expect(await request("GET", "/api/whatsapp/status", undefined, "browser")).toEqual({ status: 403, body: { error: cloudHomeCopy.pairedDeviceRequired } });
    expect(keyRequests).toBe(0);
  } finally {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  }
}, 60000);
