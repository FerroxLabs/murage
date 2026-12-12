// Why connected apps read as "unreachable". A person was told "Connected apps
// can't be reached right now" and the server log held no line saying whether
// the broker, the token or the network failed. Every unreachable path now logs
// one `connected apps:` line with the cause, throttled per cause.
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyManagedBrokerMessage,
  BROKER_UNREACHABLE,
  connectorAccess,
  connectorSystemPrompt,
  primeBrokerReadiness,
  relayMcp,
  resetManagedBrokerState,
} from "./composio.ts";
import type { AppConfig } from "./config.ts";

const FLUX_TOKEN = "b".repeat(64);
let broker: Server;
let base = "";
let health = { status: 503, body: { ready: false, secret: "should-never-be-logged" } };
let dark = { status: 503, body: { error: "dark" } as Record<string, unknown> };
const cfg = (): AppConfig => ({}) as AppConfig;

beforeAll(async () => {
  broker = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    const answer = url.pathname.endsWith("/health") ? health : dark;
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  const address = broker.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => broker.close(() => resolve()));
});

function shellFlux(url: string) {
  applyManagedBrokerMessage({
    type: "murage:managed-composio",
    access: null,
    fluxBrokerUrl: url,
    fluxAccess: { url, token: FLUX_TOKEN },
    legacyUntil: "",
    legacyClaim: { state: "none" },
    accountKind: null,
    tokenError: null,
  });
}

let warn: ReturnType<typeof vi.spyOn>;
const lines = () => warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith("connected apps:"));

beforeEach(() => {
  health = { status: 503, body: { ready: false, secret: "should-never-be-logged" } };
  dark = { status: 503, body: { error: "dark" } };
  resetManagedBrokerState();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  resetManagedBrokerState();
  warn.mockRestore();
  vi.useRealTimers();
});

describe("connected apps unreachable log", () => {
  it("logs a tool call the broker answers 503 even though its health probe said ready", async () => {
    health = { status: 200, body: { ready: true, secret: "should-never-be-logged" } };
    shellFlux(`${base}/composio`);
    await primeBrokerReadiness();
    expect(lines()).toEqual([]);
    const reply = await relayMcp(cfg(), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "X", arguments: {} } });
    const payload = Buffer.from(reply.bytes).toString("utf8");
    expect(payload).toContain(BROKER_UNREACHABLE);
    expect(payload).toMatch(/Connected apps will retry at \d{2}:\d{2}\./); // MAIN RULING 1115-COMPOSIO-A8
    expect(payload).not.toMatch(/should-never-be-logged|127\.0\.0\.1|bbbb|dark/); // MAIN RULING 1115-COMPOSIO-A8
    // The next session's prompt says the same, after the real call and not a probe (q1025-cut9).
    const access = connectorAccess({ cfg: cfg(), botComposio: undefined, installedFromPackage: false, engineMountsConnectors: true, mounted: false });
    expect(access).toBe("unreachable");
    const session = connectorSystemPrompt(access);
    expect(session).toContain(BROKER_UNREACHABLE); // MAIN RULING 1115-COMPOSIO-A8
    expect(session).toMatch(/Connected apps will retry at \d{2}:\d{2}\./); // MAIN RULING 1115-COMPOSIO-A8
    expect(session).not.toMatch(/should-never-be-logged|127\.0\.0\.1|bbbb|dark/); // MAIN RULING 1115-COMPOSIO-A8
    expect(lines()).toEqual(["connected apps: unreachable (tool call): HTTP 503", "connected apps: unreachable (session): last call failed"]);
    for (const line of lines()) {
      expect(line).not.toMatch(/Composio|should-never-be-logged|127\.0\.0\.1|bbbb|\?/);
      expect(line.length).toBeLessThan(120);
    }
  });

  it("names a rejected token in the log, without secrets", async () => {
    health = { status: 200, body: { ready: true, secret: "should-never-be-logged" } };
    dark = { status: 401, body: { error: "token_revoked", secret: "should-never-be-logged" } };
    shellFlux(`${base}/composio`);
    await primeBrokerReadiness();
    await relayMcp(cfg(), { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "X", arguments: {} } });
    expect(lines()).toEqual(["connected apps: unreachable (tool call): HTTP 401 token rejected"]);
    for (const line of lines()) expect(line).not.toMatch(/should-never-be-logged|bbbb|127\.0\.0\.1/);
  });
});
