// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { Bridge, type BaileysLib } from "./bridge.ts";
import type { ChildMessage } from "./core/protocol.ts";
import { makeFakeLib } from "./testing/fake-baileys.ts";

// Proves the STAGED Baileys (dist-server/node_modules, exactly what the
// packaged app ships) loads, including its wasm dependency, and that its socket
// factory is callable, without ever opening a connection. Needs
// `pnpm build:server`; skipped otherwise. This is the one test allowed to
// import Baileys itself (WHATSAPP-DESIGN.md 10): the bridge core takes
// `makeSocket` by injection everywhere else.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const entry = join(root, "dist-server", "node_modules", "baileys", "lib", "index.js");

describe.skipIf(!existsSync(entry))("staged baileys runtime", () => {
  it("imports from dist-server/node_modules and exposes the factory API", async () => {
    const baileys = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
    expect(typeof baileys.default).toBe("function");
    expect(baileys.makeWASocket).toBe(baileys.default);
    for (const name of ["initAuthCreds", "makeCacheableSignalKeyStore", "DisconnectReason", "Browsers", "DEFAULT_CONNECTION_CONFIG"]) {
      expect(baileys[name], name).toBeDefined();
    }
    const creds = (baileys.initAuthCreds as () => { noiseKey: unknown; registered: boolean })();
    expect(creds.noiseKey).toBeDefined();
    expect(creds.registered).toBe(false);
  });

  it("runs the real socket factory up to its pre-connect checks without connecting", async () => {
    const baileys = (await import(pathToFileURL(entry).href)) as {
      default: (config: Record<string, unknown>) => unknown;
      DisconnectReason: { loggedOut: number };
    };
    // A tcp: URL is refused by makeSocket BEFORE the WebSocket client is
    // created, so the real factory code runs (config merge, validation) and no
    // network is touched.
    let thrown: { output?: { statusCode?: number } } | undefined;
    try {
      baileys.default({ waWebSocketUrl: "tcp://127.0.0.1:1" });
    } catch (error) {
      thrown = error as typeof thrown;
    }
    expect(thrown?.output?.statusCode).toBe(baileys.DisconnectReason.loggedOut);
  });

  // The real library, a linked owner and an endpoint that refuses the connection, as a proxy or an outage does. Baileys
  // hands the HTTP status over in the same field as WhatsApp's own verdicts, where 401 and 500 mean the link is gone.
  it.each([401, 403, 500, 503])("a refused connection (HTTP %s) keeps the owner's link", async (status) => {
    const baileys = (await import(pathToFileURL(entry).href)) as unknown as BaileysLib;
    const root = mkdtempSync(join(tmpdir(), "murage-wa-staged-"));
    let refused = 0;
    const server = createServer();
    server.on("upgrade", (_request, socket) => { refused += 1; socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`); });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    const waWebSocketUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/chat`;
    const init = { kind: "init", v: 1, connectionId: "c1", dataDir: root, authKeyHex: "ab".repeat(32), mode: "self-chat", appVersion: "0.0.0" } as const;
    const bridges: Bridge[] = [];
    const start = async (lib: BaileysLib): Promise<ChildMessage[]> => {
      const out: ChildMessage[] = [];
      const bridge = new Bridge({ lib, send: (message) => { out.push(message); } });
      bridges.push(bridge);
      await bridge.handle(init);
      return out;
    };
    const states = (out: ChildMessage[]) => out.flatMap((m) => (m.kind === "connection" ? [m.state] : []));
    try {
      const fake = makeFakeLib();
      fake.lib.initAuthCreds = () => baileys.initAuthCreds();
      const linked = await start(fake.lib);
      await bridges[0]!.handle({ kind: "link", method: "qr" });
      fake.last().open();
      await vi.waitFor(() => expect(states(linked)).toContain("connected"));
      await bridges[0]!.stop();
      const before = readdirSync(join(root, "auth"));
      expect(before.length).toBeGreaterThan(0);

      const out = await start({ ...fake.lib, makeWASocket: (config) => baileys.makeWASocket({ ...config, waWebSocketUrl }) });
      await vi.waitFor(() => expect(states(out).filter((state) => state !== "idle" && state !== "linking")).not.toEqual([]), { timeout: 4_000 });
      expect(refused).toBe(1);
      expect(states(out).at(-1)).toBe("retry");
      expect(readdirSync(join(root, "auth"))).toEqual(before);
    } finally {
      await Promise.all(bridges.map((bridge) => bridge.stop().catch(() => undefined)));
      await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
      removeTempDirSync(root);
    }
  });
});
