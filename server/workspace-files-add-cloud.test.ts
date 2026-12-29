// SPDX-License-Identifier: AGPL-3.0-or-later
// F9 on a Cloud home: who may add a file, through the real sign-in layer, and that a file that is not JSON arrives whole.
import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createCloudRequestAuth } from "./cloud-request-auth.ts";
import { CloudSessions } from "./cloud-sessions.ts";
import { sendDelegated } from "./route-delegation.ts";
import { requestSurface } from "./sse-visibility.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { workspaceFilesRoute, type WorkspaceFilesDeps } from "./workspace-files.ts";

const origin = "https://home.example";
let sessions: CloudSessions, server: Server, port: number, base: string, folder: string;
beforeEach(() => { vi.stubEnv("MURAGE_CLOUD_ROLE", "home"); });
afterEach(() => { vi.unstubAllEnvs(); });
beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-add-cloud-"))); folder = join(base, "folder"); mkdirSync(folder);
  sessions = new CloudSessions(new DatabaseSync(":memory:"), undefined, origin);
  const auth = createCloudRequestAuth({ sessions, publicOrigin: origin, bootstrapSecret: () => "fixture-bootstrap-key-32-characters" });
  const bot = { id: "bot", name: "Sable", threadId: "thread", resumeCursors: {}, tasks: [{ threadId: "thread", cwd: folder, resumeCursors: {} }] };
  const deps = { dataDir: join(base, "data"), database: () => { throw new Error("not used"); }, store: { bots: [bot], groups: [] }, artifactScopes: () => [{ botId: "bot", botName: "Sable", threadId: "thread", workspaceRoot: folder }] } as unknown as WorkspaceFilesDeps;
  server = createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    if (await auth(req, res, url)) return;
    sendDelegated(res, req.method!, await workspaceFilesRoute({ method: req.method!, path: url.pathname, url, headers: req.headers, desktop: requestSurface(req.headers, url.searchParams) === "desktop", readBody: async () => ({}), body: req }, deps));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; sessions.db.close(); removeTempDirSync(base); });

const pem = (key: { publicKey: import("node:crypto").KeyObject }) => key.publicKey.export({ format: "pem", type: "spki" }).toString();
function device(scope: "owner-phone" | "browser", remembered = false) {
  const id = randomUUID(), key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), confirm = generateKeyPairSync("ec", { namedCurve: "prime256v1" }), now = Date.now();
  sessions.db.prepare("INSERT OR IGNORE INTO cloud_meta VALUES ('account','owner')").run();
  sessions.db.prepare("INSERT INTO cloud_devices (id,account,scope,publicKey,assertionKey,revoked,addedAt,lastSeenAt) VALUES (?,?,?,?,?,0,?,?)").run(id, "owner", scope, pem(key), pem(confirm), 0, 0);
  if (remembered) {
    const keyHash = createHash("sha256").update(createPublicKey(pem(confirm)).export({ type: "spki", format: "der" })).digest("hex");
    sessions.db.prepare("INSERT INTO cloud_browser_factors (device,payload,kind,issuedAt,expiresAt,keyHash,stepUpAt,revokedAt) VALUES (?,?,?,?,?,?,?,NULL)")
      .run(id, JSON.stringify({ kind: "remembered-owner", keyHash, proof: "email", stepUpAt: now, ticketNonce: "fixture-nonce" }), "remembered-owner", now, now + 86_400_000, keyHash, now);
  }
  const issued = sessions.issue(id);
  return (scope === "browser" ? { cookie: `__Host-murage=${issued.accessToken}` } : { authorization: `Bearer ${issued.accessToken}` }) as Record<string, string>;
}
const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 255, 10]);
const add = (name: string, headers: Record<string, string>) => new Promise<{ status: number; body: any }>((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, method: "PUT", agent: false, path: `/api/workspace-files/add?botId=bot&threadId=thread&path=${name}`, headers: { host: "home.example", origin, "content-type": "application/octet-stream", "content-length": String(bytes.length), ...headers } }, res => {
    const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk)); res.on("end", () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : null }); });
  });
  req.on("error", reject); req.end(bytes);
});

it("takes a file from the owner's paired phone", async () => {
  expect(await add("phone.pdf", device("owner-phone"))).toEqual({ status: 201, body: { relativePath: "phone.pdf", bytes: bytes.length } });
  expect(readFileSync(join(folder, "phone.pdf"))).toEqual(bytes);
});
it("takes a file from the owner's remembered browser", async () => {
  expect((await add("browser.pdf", device("browser", true))).status).toBe(201);
  expect(readFileSync(join(folder, "browser.pdf"))).toEqual(bytes);
});
it("refuses a chat-only browser", async () => {
  expect((await add("chat.pdf", device("browser"))).status).toBe(403);
  expect(readdirSync(folder)).not.toContain("chat.pdf");
});
it("refuses a caller who is not signed in", async () => {
  expect((await add("guest.pdf", {})).status).toBe(403);
  expect(readdirSync(folder)).not.toContain("guest.pdf");
});

it.each(["owner-phone", "remembered", "chat-only", "guest"] as const)("download and PDF bytes on a Cloud home for %s", async caller => {
  const name = "document-" + caller + ".pdf";
  expect((await add(name, device("owner-phone"))).status).toBe(201);
  const headers = caller === "guest" ? {} : device(caller === "owner-phone" ? caller : "browser", caller === "remembered");
  const response = await fetch(`http://127.0.0.1:${port}/api/workspace-files/download?botId=bot&threadId=thread&path=${name}`, { headers: { origin, ...headers } });
  const allowed = caller === "owner-phone" || caller === "remembered";
  expect(response.status).toBe(allowed ? 200 : 403);
  expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(allowed);
});
