// Why connected apps read as "unreachable". A person was told "Connected apps
// can't be reached right now" and the server log held no line saying whether
// the broker, the token or the network failed. Every unreachable path now logs
// one `connected apps:` line with the cause, throttled per cause.
import { createServer, type Server, type ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyManagedBrokerMessage,
  authorizeService,
  BROKER_UNREACHABLE,
  connectorAccess,
  connectorSystemPrompt,
  primeBrokerReadiness,
  relayMcp,
  removeAccount,
  removeService,
  resetManagedBrokerState,
} from "./composio.ts";
import type { AppConfig } from "./config.ts";
import { disconnectFailureSentence } from "../shared/connected-app-errors.ts";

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
    if (answer.status === 0) return sendFlood(res);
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

/** 60 MB with no announced size, in 1 MB pieces, only as fast as it is read; `sent` is how much left before the reader let go. */
const flood = { sent: 0, status: 200 };
function sendFlood(res: ServerResponse) {
  flood.sent = 0;
  const piece = Buffer.alloc(1024 * 1024, 32);
  res.writeHead(flood.status, { "content-type": "application/json" });
  const push = () => {
    while (!res.destroyed && flood.sent < 60) { flood.sent += 1; if (!res.write(piece)) { res.once("drain", push); return; } }
    if (!res.destroyed) res.end();
  };
  push();
}

describe("the size of a connected-app answer", () => {
  it("stops reading an answer past 20 MB instead of holding all of it", async () => {
    health = { status: 200, body: { ready: true, secret: "should-never-be-logged" } };
    dark = { status: 0, body: {} };
    shellFlux(`${base}/composio`);
    await primeBrokerReadiness();
    await expect(relayMcp(cfg(), { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "X", arguments: {} } })).rejects.toThrow("exceeded 20 MB");
    expect(flood.sent).toBeLessThan(40);
  });

  const call = () => relayMcp(cfg(), { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "X", arguments: {} } });
  it.each([
    { what: "a refused tool call", status: 500, ask: call },
    { what: "a tool call the service can't take", status: 503, ask: call },
    { what: "a disconnect", status: 200, ask: () => removeService(cfg(), "gmail") },
    { what: "the disconnect of one account", status: 200, ask: () => removeAccount(cfg(), "gmail", "ca_fixture1") },
    { what: "a sign-in link", status: 200, ask: () => authorizeService(cfg(), "gmail") },
    { what: "a refused sign-in link", status: 500, ask: () => authorizeService(cfg(), "gmail") },
  ])("stops reading the answer to $what past 20 MB", async ({ status, ask }) => {
    health = { status: 200, body: { ready: true, secret: "should-never-be-logged" } };
    dark = { status: 0, body: {} };
    flood.status = status;
    try {
      shellFlux(`${base}/composio`);
      await primeBrokerReadiness();
      await ask().then(() => undefined, () => undefined);
      expect(flood.sent).toBeGreaterThan(5);
      expect(flood.sent).toBeLessThan(40);
    } finally { flood.status = 200; }
  });

  it("lets go of the answer to a refused disconnect at once, and says what to do in Murage's own words", async () => {
    health = { status: 200, body: { ready: true, secret: "should-never-be-logged" } };
    dark = { status: 0, body: {} };
    flood.status = 500;
    try {
      shellFlux(`${base}/composio`);
      await primeBrokerReadiness();
      await expect(removeService(cfg(), "gmail")).rejects.toThrow(disconnectFailureSentence(500));
      expect(flood.sent).toBeLessThan(40);
    } finally { flood.status = 200; }
  });

  it("still passes on the words of an ordinary refusal", async () => {
    health = { status: 200, body: { ready: true, secret: "should-never-be-logged" } };
    dark = { status: 400, body: { message: "This account is already gone." } };
    shellFlux(`${base}/composio`);
    await primeBrokerReadiness();
    await expect(authorizeService(cfg(), "gmail")).rejects.toThrow("This account is already gone.");
  });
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

it("replays only confirmed unsent calls once on same-owner replacement", async () => {
  const { setBrokerEventSink } = await import("./composio.ts");
  const url = `${base}/composio`;
  const send = (token: string, owner: string) => applyManagedBrokerMessage({
    type: "murage:managed-composio", access: null, fluxBrokerUrl: url, fluxAccess: { url, token }, fluxOwner: owner,
  });
  const owner = "a".repeat(16);
  health = { status: 200, body: { ready: true, secret: "" } };
  for (const scenario of ["ambiguous", "changed", "success", "rejected", "startup", "reported", "unknown", "malformed", "expired"]) {
    resetManagedBrokerState();
    if (scenario === "startup") {
      vi.stubEnv("MURAGE_FLUX_COMPOSIO_BROKER_URL", url);
      vi.stubEnv("MURAGE_FLUX_COMPOSIO_BROKER_TOKEN", FLUX_TOKEN);
      vi.stubEnv("MURAGE_FLUX_COMPOSIO_OWNER", owner);
    } else send(FLUX_TOKEN, owner);
    await primeBrokerReadiness();
    // Flux rejects an expired token in its identity check, before adding a dispatch flag.
    const expiry = { error: "This connected-apps token is no longer valid", code: "broker_token_revoked" };
    dark = { status: 401, body: scenario === "expired" ? expiry
      : scenario === "reported" ? { ...expiry, dispatched: true }
      : scenario === "malformed" ? { ...expiry, dispatched: null }
      : scenario === "unknown" ? { error: "expired", code: "broker_token_expired" }
      : { code: "token_revoked", dispatched: scenario === "ambiguous" } };
    let replacements = 0, attempts = 0;
    setBrokerEventSink(event => {
      if (event.type !== "murage:flux-composio-token-rejected") return;
      replacements++;
      if (scenario !== "rejected") dark = { status: 200, body: { id: 4, result: "done" } };
      setImmediate(() => send(String(replacements).repeat(64), scenario === "changed" ? "f".repeat(16) : owner));
    });
    try {
      const reply = await relayMcp(cfg(), { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "X", arguments: {} } }, undefined, () => { attempts++; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect([scenario, attempts, JSON.parse(new TextDecoder().decode(reply.bytes)).result === "done"]).toEqual([
        scenario, ["success", "rejected", "startup", "expired"].includes(scenario) ? 2 : 1, ["success", "startup", "expired"].includes(scenario),
      ]);
    } finally { setBrokerEventSink(null); vi.unstubAllEnvs(); }
  }
});
