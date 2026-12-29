// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The phone app's door in front of a real test server: the real companion handler over the real device registry, on a host marked for the
// demo code. A phone pairs with a code, signs in for phone tools with its own key, and calls the server the way the app does.
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createBrowserHandler } from "../../companion/src/browser.ts";
import { DEMO_HOST_MARKER, DeviceRegistry } from "../../companion/src/devices.ts";
import { approvalKeyId, phoneJobsMessage } from "../../companion/src/phone-jobs-shape.ts";
import { DATA_DIR } from "../../companion/src/state.ts";
import { KEYS, NOW, statement } from "../../companion/test/support-statement.ts";

export const DEMO_CODE = "483920";
type Answer = { status: number; body: any };
export interface PairedPhone {
  deviceId: string;
  /** A call with the app's own sign-in. */
  api(method: string, path: string, body?: unknown): Promise<Answer>;
  /** A call with one of the app's tokens. */
  bearer(token: string, method: string, path: string, body?: unknown): Promise<Answer>;
  /** The app's phone-tools sign-in: a challenge, signed with the phone's own key. */
  toolsToken(): Promise<Answer>;
}

export async function openPhoneDoor(serverUrl: string, companionToken: string) {
  mkdirSync(DATA_DIR, { recursive: true });
  const marker = join(DATA_DIR, DEMO_HOST_MARKER), file = join(DATA_DIR, "devices.json");
  writeFileSync(marker, "demo\n", { mode: 0o600 });
  const before = { host: process.env.MURAGE_DEMO_HOST, code: process.env.MURAGE_DEMO_PAIRING_CODE };
  process.env.MURAGE_DEMO_HOST = "1"; process.env.MURAGE_DEMO_PAIRING_CODE = DEMO_CODE;
  const open = () => new DeviceRegistry({ statementKeys: KEYS, now: () => NOW });
  let registry = open(), server: Server, url = "";
  const listen = async () => {
    const handler = createBrowserHandler({ harnessPort: Number(new URL(serverUrl).port), companionToken, devices: registry, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) });
    server = createServer(handler);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const shut = async () => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); };
  const call = async (method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Answer & { cookie: string }> => {
    const response = await fetch(url + path, { method, headers: { origin: url, "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body: parsed, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0]! };
  };
  await listen();
  return {
    registry: () => registry,
    /** The computer's companion restarts with this device recorded as paired with the demo code (a device paired before this version). */
    async restartAsDemo(deviceId: string) {
      await shut();
      const saved = JSON.parse(readFileSync(file, "utf8"));
      for (const device of saved.devices) if (device.id === deviceId) device.demo = true;
      writeFileSync(file, JSON.stringify(saved));
      registry = open();
      await listen();
    },
    async pair(credential: "demo" | "own"): Promise<PairedPhone> {
      const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const jwk = publicKey.export({ format: "jwk" });
      const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url");
      const installId = `install-${randomUUID()}`, keyId = approvalKeyId(point)!;
      const paired = await call("POST", "/session", { credential: credential === "demo" ? DEMO_CODE : registry.openPairing().code, pairRequestId: randomUUID(), installId, approvalKey: point, approvalStatement: statement(installId, point) }, {});
      const deviceId = registry.resolveSession(paired.cookie.slice(paired.cookie.indexOf("=") + 1))?.device.id;
      if (!deviceId) throw new Error(`fixture: the phone did not pair: ${paired.status} ${JSON.stringify(paired.body)}`);
      return {
        deviceId,
        api: (method, path, body) => call(method, path, body, { cookie: paired.cookie }),
        bearer: (token, method, path, body) => call(method, path, body, { authorization: `Bearer ${token}` }),
        async toolsToken() {
          const asked = await call("GET", `/api/phones/self/challenge?key=${keyId}`, undefined, {});
          if (asked.status !== 200) return asked;
          const { nonce, expiresAt } = asked.body as { nonce: string; expiresAt: number };
          const signature = sign("sha256", Buffer.from(phoneJobsMessage({ origin: url, keyId, nonce, expiresAt })), { key: privateKey, dsaEncoding: "der" }).toString("base64url");
          return call("POST", "/api/phones/self/token", { keyId, nonce, expiresAt, signature }, {});
        },
      };
    },
    async close() {
      await shut();
      for (const [name, value] of [["MURAGE_DEMO_HOST", before.host], ["MURAGE_DEMO_PAIRING_CODE", before.code]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      rmSync(marker, { force: true });
    },
  };
}

export async function stopEverywhereFromPhone(serverUrl: string, botId: string) {
  const door = await openPhoneDoor(serverUrl, process.env.MURAGE_TEST_DOOR_TOKEN!);
  try {
    const phone = await door.pair("own");
    const { status, body } = await phone.api("POST", `/api/bots/${botId}/interrupt`, { all: true });
    return { status, body };
  } finally { await door.close(); }
}
