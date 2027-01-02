// Which broker holds this workspace's connected apps.
//
// There are now three possible answers and they are not interchangeable: a
// pasted Composio key reaches the user's own project, the FluxRouter broker
// reaches their FluxRouter account's identity, and the Murage Worker reaches
// the `murage_<install id>` identity this device registered years-of-usage
// ago. Picking the wrong one does not fail loudly — it returns an empty,
// perfectly healthy-looking list of connections. `activeBroker` is the single
// place that choice is made, so it is the single place worth testing hard.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCacheEntry } from "./connector-cache.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  applyManagedBrokerMessage,
  authorizeService,
  BROKER_UNAVAILABLE,
  connectedServices,
  connectedServicesSettled,
  connectionBroker,
  connectionMode,
  connectorMigration,
  connectorPanelFields,
  connectorSystemPrompt,
  dropFluxBrokerToken,
  invalidateBrokerReadiness,
  LEGACY_BROKER_RETIRED,
  LEGACY_BROKER_RETIRED_FLUX_READY,
  LEGACY_DAILY_LIMIT,
  mcpIntegration,
  primeBrokerReadiness,
  relayMcp,
  resetManagedBrokerState,
  setBrokerEventSink,
} from "./composio.ts";
import { brokerTokenFingerprint } from "../electron/flux-composio-token.mjs";
import { DATA_DIR, type AppConfig } from "./config.ts";
import { DEV_FLUX_TOKEN_FILE, DEV_FLUX_TOKEN_LABEL, resetDevFluxTokenState } from "./flux-composio-dev-token.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const LEGACY_TOKEN = "a".repeat(64);
const FLUX_TOKEN = "b".repeat(64);
const FLUX_KEY = "sk-flux-never-a-broker-credential";

let broker: Server;
let base = "";
const requests: Array<{ path: string; method: string; authorization: string | undefined; body?: unknown }> = [];
let mintAnswer: { status: number; body: unknown } = { status: 200, body: {} };
let mintDelayMs = 0;
let minted = 0;
const MINTED_TOKEN = () => "c".repeat(63) + String(minted % 10);
let health: { status: number; body: unknown } = { status: 200, body: { service: "flux-composio", ready: true, claims: true } };
let healthProbes = 0;
let healthDelayMs = 0;
let dataAnswer: { status: number; body: unknown; headers?: Record<string, string> } = { status: 200, body: { configured: true, services: {} } };
let dropFluxData = false;
/** One FluxRouter data call held open until `open` resolves, then answered with `answer` (a call already in flight). */
let slowFluxCall: { open: Promise<void>; answer: { status: number; body: unknown } } | null = null;

beforeAll(async () => {
  broker = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    requests.push({ path: url.pathname, method: req.method ?? "", authorization: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
    if (url.pathname.endsWith("/v1/tokens") && req.method === "POST") {
      if (mintDelayMs) await new Promise((resolve) => setTimeout(resolve, mintDelayMs));
      minted += 1;
      const body = mintAnswer.status === 200
        ? { token: MINTED_TOKEN(), expiresAt: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(), accountKind: "personal", ...(mintAnswer.body as object) }
        : mintAnswer.body;
      res.writeHead(mintAnswer.status, { "content-type": "application/json" });
      return res.end(JSON.stringify(body));
    }
    if (url.pathname.endsWith("/v1/tokens/current") && req.method === "DELETE") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ revoked: true }));
    }
    if (url.pathname.endsWith("/health")) {
      healthProbes += 1;
      if (healthDelayMs) await new Promise((resolve) => setTimeout(resolve, healthDelayMs));
      res.writeHead(health.status, { "content-type": "application/json" });
      return res.end(JSON.stringify(health.body));
    }
    if (dropFluxData && url.pathname.startsWith("/composio/")) return void req.socket.destroy();
    if (slowFluxCall && url.pathname.startsWith("/composio/")) {
      const slow = slowFluxCall;
      slowFluxCall = null;
      await slow.open;
      res.writeHead(slow.answer.status, { "content-type": "application/json" });
      return res.end(JSON.stringify(slow.answer.body));
    }
    res.writeHead(dataAnswer.status, { "content-type": "application/json", ...dataAnswer.headers });
    return res.end(JSON.stringify(dataAnswer.body));
  });
  await new Promise<void>((resolve) => broker.listen(0, "127.0.0.1", resolve));
  const address = broker.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => broker.close(() => resolve()));
});

beforeEach(() => {
  requests.length = 0;
  dropFluxData = false;
  slowFluxCall = null;
  mintAnswer = { status: 200, body: {} };
  mintDelayMs = 0;
  healthProbes = 0;
  healthDelayMs = 0;
  health = { status: 200, body: { service: "flux-composio", ready: true, claims: true } };
  dataAnswer = { status: 200, body: { configured: true, services: {} } };
  resetManagedBrokerState();
  setBrokerEventSink(null);
});

afterEach(() => {
  resetManagedBrokerState();
  setBrokerEventSink(null);
  vi.useRealTimers();
});

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({ ...over }) as AppConfig;

/** The desktop shell's message, as main.mjs sends it. */
function shell(options: {
  legacy?: boolean;
  flux?: boolean | "url-only";
  claim?: { state: string; code?: string; installationId?: string; at?: string };
  legacyUntil?: string;
  accountKind?: "personal" | "shared" | null;
  tokenError?: string | null;
} = {}, apply: typeof applyManagedBrokerMessage = applyManagedBrokerMessage) {
  const fluxUrl = `${base}/composio`;
  apply({
    type: "murage:managed-composio",
    access: options.legacy === false ? null : { url: `${base}/legacy`, token: LEGACY_TOKEN },
    fluxBrokerUrl: options.flux === undefined ? "" : fluxUrl,
    fluxAccess: options.flux === true ? { url: fluxUrl, token: FLUX_TOKEN } : null,
    legacyUntil: options.legacyUntil ?? "",
    legacyClaim: options.claim ?? { state: "none" },
    accountKind: options.accountKind ?? null,
    tokenError: options.tokenError ?? null,
  });
}

async function readyFlux(options: Parameters<typeof shell>[0] = {}) {
  shell({ flux: true, ...options });
  await primeBrokerReadiness();
}

describe("which broker a data call uses", () => {
  it("ignores an old saved own key: the managed broker still serves", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    const own = cfg({ composio: { apiKey: "ak_live" } });
    expect(connectionBroker(own)).toBe("flux");
    expect(connectionMode(own)).toBe("managed");
  });

  it("prefers FluxRouter once this install has no live Worker identity", async () => {
    for (const state of ["claimed", "conflict", "abandoned"]) {
      await readyFlux({ claim: { state } });
      expect(connectionBroker(cfg())).toBe("flux");
    }
    // An install that never registered with the Worker at all.
    await readyFlux({ legacy: false });
    expect(connectionBroker(cfg())).toBe("flux");
  });

  it("first calendar authorization cannot switch to the legacy broker", async () => {
    await readyFlux({ claim: { state: "pending" } });
    await authorizeService(cfg(), "googlecalendar", "personal", { fluxOnly: () => true }).catch(() => undefined);
    expect(requests.filter(row => row.path.endsWith("/authorize")).map(row => row.path)).toEqual([]);
  });

  it("a calendar is never authorized under another Flux account than the one asked for", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    const asked = () => requests.filter(row => row.path.endsWith("/authorize")).length;
    await expect(authorizeService(cfg(), "googlecalendar", "personal", { fluxOnly: () => false })).rejects.toThrow(BROKER_UNAVAILABLE);
    expect(asked()).toBe(0);
    await authorizeService(cfg(), "googlecalendar", "personal", { fluxOnly: () => true }).catch(() => undefined);
    expect(asked()).toBe(1);
  });

  it("keeps the Worker while it is still the identity holding the connections", async () => {
    // Until the claim has actually happened, `murage_<install id>` is where
    // the user's Gmail grant lives. Switching to FluxRouter early would show
    // them an empty list and invite them to reconnect everything.
    for (const state of ["none", "offered", "pending"]) {
      await readyFlux({ claim: { state } });
      expect(connectionBroker(cfg())).toBe("legacy");
    }
  });

  it.each(["404", "503", "dropped"])("sends the next real calls to the Worker after a FluxRouter call fails (%s), and tries FluxRouter again after 20 s", async (failure) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await readyFlux({ claim: { state: "claimed" } });
    if (failure === "dropped") dropFluxData = true;
    else dataAnswer = { status: Number(failure), body: { error: "unavailable" } };
    await connectedServices(cfg()).catch(() => undefined); // a real call finds FluxRouter failing
    dropFluxData = false;
    dataAnswer = { status: 200, body: { configured: true, services: {} } };
    const toolCall = (id: number) => relayMcp(cfg(), { jsonrpc: "2.0", id, method: "tools/call", params: { name: "X", arguments: {} } }).catch(() => undefined);
    requests.length = 0;
    await toolCall(1); // the next real call, through the MCP dispatch (it primes first)
    // Both brokers point at the same Composio user after a claim, so the fallback orphans nothing.
    expect(requests.map((request) => request.path)).toEqual(["/legacy/v1/mcp"]);
    vi.setSystemTime(Date.now() + 20_001);
    requests.length = 0;
    await toolCall(2);
    expect(requests.map((request) => request.path)).toEqual(["/composio/v1/mcp"]);
  });

  // q1025-cut9 r3 (MAIN-RULING :17733 item 4): FluxRouter's own 503 on a tool call is no hold on the Worker the next owner call goes to.
  it("sends the owner's next tool call to the Worker after a FluxRouter tool call answers 503", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    dataAnswer = { status: 503, body: { error: "unavailable" } };
    const dataCalls = () => requests.map((request) => request.path).filter((path) => !path.endsWith("/health"));
    const toolCall = (id: number) => relayMcp(cfg(), { jsonrpc: "2.0", id, method: "tools/call", params: { name: "X", arguments: {} } });
    await toolCall(1);
    expect(dataCalls()).toEqual(["/composio/v1/mcp"]);
    dataAnswer = { status: 200, body: { jsonrpc: "2.0", id: 2, result: { content: [] } } };
    requests.length = 0;
    await toolCall(2);
    expect(dataCalls()).toEqual(["/legacy/v1/mcp"]);
  });

  it("has no broker left once the Worker cut-off has passed", async () => {
    await readyFlux({ claim: { state: "claimed" }, legacyUntil: "2020-01-01T00:00:00Z" });
    // A real call finds FluxRouter dark (q1025-cut9: no /health probe decides it).
    dataAnswer = { status: 404, body: { error: "not found" } };
    await connectedServices(cfg()).catch(() => undefined);
    expect(connectionBroker(cfg())).toBeNull();
    expect(connectionMode(cfg())).toBe("unavailable");
  });

  it("ignores a FluxRouter token that is not the same 64-hex shape as the Worker's", () => {
    const fluxUrl = `${base}/composio`;
    expect(() => applyManagedBrokerMessage({
      type: "murage:managed-composio",
      access: null,
      fluxBrokerUrl: fluxUrl,
      fluxAccess: { url: fluxUrl, token: "sk-flux-live-key" },
    })).toThrow();
    expect(connectionBroker(cfg())).toBeNull();
  });
});

describe("what a broker request carries", () => {
  it("sends the broker token to the FluxRouter path, and never the Flux API key", async () => {
    const previousKey = process.env.FLUX_API_KEY;
    process.env.FLUX_API_KEY = FLUX_KEY;
    try {
      await readyFlux({ claim: { state: "claimed" } });
      await connectedServices(cfg());
      const call = requests.find((request) => request.path.endsWith("/v1/connectors/connected"));
      expect(call?.path).toBe("/composio/v1/connectors/connected");
      expect(call?.authorization).toBe(`Bearer ${FLUX_TOKEN}`);
      expect(JSON.stringify(requests)).not.toContain(FLUX_KEY);
    } finally {
      if (previousKey === undefined) delete process.env.FLUX_API_KEY;
      else process.env.FLUX_API_KEY = previousKey;
    }
  });

  it("reads a levels save's inventory as complete only when the broker says its account sweep finished", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    const services = { gmail: { connected: true, accounts: [{ id: "ca_mail_a", status: "ACTIVE" }] } };
    dataAnswer = { status: 200, body: { configured: true, complete: true, services } };
    expect(await connectedServicesSettled(cfg())).toMatchObject({ settled: true, complete: true });
    // A failed sweep: the broker answers 200 but omits accounts. It must never read as the whole list.
    dataAnswer = { status: 200, body: { configured: true, complete: false, services: { gmail: { connected: true, accounts: [] } } } };
    expect(await connectedServicesSettled(cfg())).toMatchObject({ settled: true, complete: false });
    // An older broker sends no flag at all: fail closed.
    dataAnswer = { status: 200, body: { configured: true, services } };
    expect(await connectedServicesSettled(cfg())).toMatchObject({ settled: true, complete: false });
  });

  it("names the way in that exists when nothing can serve connected apps", async () => {
    shell({ legacy: false });
    await expect(connectedServices(cfg())).rejects.toThrow(BROKER_UNAVAILABLE);
    expect(BROKER_UNAVAILABLE).toContain("Flux Router");
    // CONNAPPSWORDS-1028: entering a connected-apps key of one's own is retired (no field for it anywhere).
    expect(BROKER_UNAVAILABLE).not.toMatch(/connected-apps key/i);
  });

  // THESE STRINGS REACH A PERSON, so they obey the rules the first run obeys.
  //
  // This one used to assert the opposite. It pinned `toContain("Composio key")`,
  // which made a banned word a requirement, and the sentence it protected also
  // sent somebody to Settings mid-flow and wrote the product's name a way
  // nothing else on screen writes it. Reported live, pressing an app row during
  // the first run.
  it("obeys the house copy rules, like every other sentence a person reads", () => {
    const readable = {
      BROKER_UNAVAILABLE,
      LEGACY_BROKER_RETIRED,
      LEGACY_BROKER_RETIRED_FLUX_READY,
      LEGACY_DAILY_LIMIT,
    };
    for (const [name, text] of Object.entries(readable)) {
      // The catalog is named by example. Never the vendor.
      expect.soft(text, `${name} names the broker`).not.toMatch(/composio/i);
      // The flow never hands somebody a settings pane on the way through.
      expect.soft(text, `${name} sends them to Settings`).not.toMatch(/settings/i);
      // One spelling of the product, the one on every other surface.
      expect.soft(text, `${name} writes the product name its own way`).not.toMatch(/FluxRouter/);
      expect.soft(text, `${name} uses an em dash`).not.toContain("\u2014");
      expect.soft(text, `${name} uses an arrow`).not.toContain("\u2192");
    }
  });

  it("tells the model the same thing it tells the user", () => {
    const prompt = connectorSystemPrompt("unconfigured");
    expect(prompt).toContain("connected apps run through FluxRouter");
    expect(prompt).not.toContain("no managed connection service");
  });

  it("keeps a FluxRouter 402 or 429 as itself, so the model and the panel see the real reason", async () => {
    // These are the two answers that carry a decision for the user: the free
    // allowance is spent, or the account is over a limit. Flattening them to
    // 502 would turn "add credit" into "something went wrong".
    await readyFlux({ claim: { state: "claimed" } });
    for (const [status, code] of [[402, "composio_upgrade_required"], [429, "daily_call_ceiling"]] as const) {
      dataAnswer = { status, body: { error: "no", code } };
      await expect(connectedServices(cfg())).rejects.toMatchObject({ status });
    }
    // A server fault is the one that becomes 502.
    resetManagedBrokerState(); // MAIN RULING 1115-COMPOSIO-429-REVIEW: the 500 case is a new fixture, including its broker admission gate.
    await readyFlux({ claim: { state: "claimed" } });
    dataAnswer = { status: 500, body: { error: "boom" } };
    await expect(connectedServices(cfg())).rejects.toMatchObject({ status: 502 });
  });

  it("stops trusting FluxRouter's readiness when it answers 404 or 503", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    expect(connectionBroker(cfg())).toBe("flux");
    // 404 is how the broker answers while its dark flag is off.
    dataAnswer = { status: 404, body: { error: "not found" } };
    await connectedServices(cfg()).catch(() => undefined);
    expect(connectionBroker(cfg())).toBe("legacy");
  });

  it("asks the desktop for a new token when FluxRouter revokes the one it has", async () => {
    const events: Array<{ type: string }> = [];
    setBrokerEventSink((event) => events.push(event));
    await readyFlux({ claim: { state: "claimed" } });
    dataAnswer = { status: 401, body: { error: "gone", code: "broker_token_revoked" } };
    await connectedServices(cfg()).catch(() => undefined);
    // The event names WHICH token was rejected (a fingerprint, never the
    // token), so the desktop ignores a straggler for one already replaced.
    expect(events).toEqual([{ type: "murage:flux-composio-token-rejected", tokenFingerprint: brokerTokenFingerprint(FLUX_TOKEN), code: "broker_token_revoked" }]);
    // And it stops using a broker it cannot authenticate against.
    expect(connectionBroker(cfg())).toBe("legacy");
  });

  it("tells the desktop when another device's mint pushed this token out", async () => {
    const events: Array<{ type: string; code?: string }> = [];
    setBrokerEventSink((event) => events.push(event));
    await readyFlux({ claim: { state: "claimed" } });
    dataAnswer = { status: 401, body: { error: "gone", code: "broker_token_evicted" } };
    await connectedServices(cfg()).catch(() => undefined);
    expect(events).toMatchObject([{ type: "murage:flux-composio-token-rejected", code: "broker_token_evicted" }]);
  });

  it.each([
    ["a code nobody has seen", { error: "gone", code: "something_new" }, "something_new"],
    ["no code at all", { error: "unauthorized" }, "unknown"],
    ["a plain expiry", { error: "expired", code: "broker_token_expired" }, "broker_token_expired"],
  ])("sends any other 401 (%s) to the desktop too, so apps never stay dead until expiry", async (_name, body, code) => {
    const events: Array<{ type: string; code?: string; tokenFingerprint?: string }> = [];
    setBrokerEventSink((event) => events.push(event));
    await readyFlux({ claim: { state: "claimed" } });
    dataAnswer = { status: 401, body };
    await connectedServices(cfg()).catch(() => undefined);
    expect(events).toEqual([{ type: "murage:flux-composio-token-rejected", tokenFingerprint: brokerTokenFingerprint(FLUX_TOKEN), code }]);
  });

  it("recognises an install whose apps somebody else moved", async () => {
    // The Worker 410s an install it believes has migrated, and this device
    // has no record of claiming it. That is the stolen-install-token case, and
    // the panel needs to be able to say so with a support reference.
    shell({ flux: "url-only", claim: { state: "none", installationId: "install-1" } });
    dataAnswer = { status: 410, body: { error: "moved", code: "migrated_to_flux" } };
    await connectedServices(cfg()).catch(() => undefined);
    expect(connectorMigration(cfg())).toMatchObject({ state: "moved-elsewhere", installationId: "install-1" });
  });
});

describe("a connector mount", () => {
  const ctx = { harnessUrl: "http://127.0.0.1:1", commsToken: "t", botId: "b", threadId: "th" };
  it("hands the bridge a stable list identity (not the turn token), the access revision, and a private cache folder", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    const scope = { revision: "rev-1", generation: "initial", initialTools: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL" }] };
    const first = await mcpIntegration(cfg(), { ...ctx, commsToken: "turn-token-A", listScope: scope, toolsCacheDir: "/data/connector-tools-cache" });
    const second = await mcpIntegration(cfg(), { ...ctx, commsToken: "turn-token-B", threadId: "th2", listScope: scope, toolsCacheDir: "/data/connector-tools-cache" });
    expect(first?.env.MURAGE_CONNECTOR_IDENTITY).toMatch(/^[a-f0-9]{32}$/);
    expect(first?.env.MURAGE_CONNECTOR_IDENTITY).toBe(second?.env.MURAGE_CONNECTOR_IDENTITY);
    expect(JSON.stringify(first?.env.MURAGE_CONNECTOR_IDENTITY)).not.toContain("turn-token");
    expect(first?.env.MURAGE_CONNECTOR_REVISION).toBe("rev-1");
    expect(first?.env.MURAGE_CONNECTOR_TOOLS_CACHE_DIR).toBe("/data/connector-tools-cache");
    expect(JSON.parse(first?.env.MURAGE_CONNECTOR_INITIAL_TOOLS ?? "null")).toEqual(scope.initialTools);
    // The generation the list was built under rides with it, always explicit (never omitted, never empty).
    expect(first?.env.MURAGE_CONNECTOR_INITIAL_GENERATION).toBe("initial");
    const named = await mcpIntegration(cfg(), { ...ctx, listScope: { ...scope, generation: "gen-built-1" } });
    expect(named?.env.MURAGE_CONNECTOR_INITIAL_GENERATION).toBe("gen-built-1");
    const blank = await mcpIntegration(cfg(), { ...ctx, listScope: { ...scope, generation: "" } });
    expect(blank?.env.MURAGE_CONNECTOR_INITIAL_GENERATION).toBe("initial");
    const other = await mcpIntegration(cfg(), { ...ctx, botId: "other-bot", listScope: scope });
    expect(other?.env.MURAGE_CONNECTOR_IDENTITY).not.toBe(first?.env.MURAGE_CONNECTOR_IDENTITY);
    const unrestricted = await mcpIntegration(cfg(), { ...ctx, listScope: { revision: "rev-2", generation: "initial" } });
    expect(unrestricted?.env.MURAGE_CONNECTOR_INITIAL_TOOLS).toBeUndefined();
    // Longer than the environment should carry: handed over WHOLE through a private
    // file, never emptied (an empty mount cost a Pi session all its app tools).
    const folder = mkdtempSync(join(tmpdir(), "murage-initial-"));
    try {
      const bigTools = [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "x".repeat(40_000) }];
      // Windows uses a folder only when its ACL was verified (toolsCachePrivate); an unverified one is declined by design, and the
      // whole list goes in the environment instead. Elsewhere the flag is not needed.
      const windowsHost = process.platform === "win32";
      if (windowsHost) {
        const unverified = await mcpIntegration(cfg(), { ...ctx, listScope: { revision: "rev-3", generation: "initial", initialTools: bigTools }, toolsCacheDir: folder });
        expect(JSON.parse(unverified?.env.MURAGE_CONNECTOR_INITIAL_TOOLS ?? "null")).toEqual(bigTools);
      }
      const huge = await mcpIntegration(cfg(), { ...ctx, listScope: { revision: "rev-3", generation: "initial", initialTools: bigTools }, toolsCacheDir: folder, ...(windowsHost ? { toolsCachePrivate: true } : {}) });
      expect(huge?.env.MURAGE_CONNECTOR_INITIAL_TOOLS).toBe("@file");
      expect(readCacheEntry(folder, `initial-${huge!.env.MURAGE_CONNECTOR_IDENTITY}-rev-3.json`)).toEqual({ revision: "rev-3", tools: bigTools });
      // No private folder to use: the whole list still goes in the environment, not "[]".
      const noFolder = await mcpIntegration(cfg(), { ...ctx, listScope: { revision: "rev-3", generation: "initial", initialTools: bigTools } });
      expect(JSON.parse(noFolder?.env.MURAGE_CONNECTOR_INITIAL_TOOLS ?? "null")).toEqual(bigTools);
      // Beyond even that: the bridge is told to ask the harness for the authoritative list (never a file that is not there, never an empty list).
      const beyond = await mcpIntegration(cfg(), { ...ctx, listScope: { revision: "rev-4", generation: "initial", initialTools: [{ name: "x".repeat(150_000) }] } });
      expect(beyond?.env.MURAGE_CONNECTOR_INITIAL_TOOLS).toBe("@harness");
      const windows = await mcpIntegration(cfg(), { ...ctx, listScope: { revision: "rev-5", generation: "initial" }, toolsCacheDir: folder, toolsCachePrivate: true });
      expect(windows?.env.MURAGE_CONNECTOR_TOOLS_CACHE_PRIVATE).toBe("1");
    } finally { removeTempDirSync(folder); }
  });
});

describe("a real call that fails", () => {
  it("holds FluxRouter back until the next call may try it again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await readyFlux({ claim: { state: "claimed" } });
    expect(connectionBroker(cfg())).toBe("flux");
    invalidateBrokerReadiness();
    expect(connectionBroker(cfg())).toBe("legacy");
    vi.setSystemTime(Date.now() + 20_001);
    expect(connectionBroker(cfg())).toBe("flux");
  });
});

describe("what the panel is told", () => {
  it("reports the legacy stage and its deadline while the Worker still holds the apps", () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // a day before the deadline: the stage must not depend on today's date
    vi.setSystemTime(new Date("2026-12-14T00:00:00Z"));
    shell({ flux: "url-only", legacyUntil: "2026-12-15T00:00:00Z" });
    expect(connectorPanelFields(cfg(), false)).toMatchObject({
      broker: "legacy",
      fluxConfigured: false,
      fluxBrokerEnabled: true,
      freeRunsRemainingToday: null,
      migration: { state: "legacy", legacyUntil: "2026-12-15T00:00:00Z" },
    });
  });

  it("carries the account kind and the conflict code the copy depends on", () => {
    shell({
      flux: "url-only",
      accountKind: "shared",
      claim: { state: "conflict", code: "account_has_connections", installationId: "install-1" },
    });
    expect(connectorMigration(cfg())).toMatchObject({
      state: "claim-conflict",
      code: "account_has_connections",
      accountKind: "shared",
      installationId: "install-1",
    });
  });

  it("surfaces a token error without the token or the key", () => {
    shell({ flux: "url-only", tokenError: "flux_key_budget_exhausted" });
    const fields = connectorPanelFields(cfg(), true);
    expect(fields.migration.tokenError).toBe("flux_key_budget_exhausted");
    expect(JSON.stringify(fields)).not.toContain(FLUX_TOKEN);
    expect(JSON.stringify(fields)).not.toContain(LEGACY_TOKEN);
  });

  it("reports the move the same way whether or not an old own key is saved", () => {
    shell({ flux: "url-only", claim: { state: "offered" } });
    expect(connectorMigration(cfg({ composio: { apiKey: "ak_live" } }))).toMatchObject({ state: "offered" });
  });
});

// The dev harness (`pnpm dev:server`) has no desktop parent to mint its
// FluxRouter token, so it mints for itself from the Flux key in config.json.
// Same helper, same rules, same account for the same key: this is the
// "two identities" hazard's dev half.
describe("the dev harness mints its own FluxRouter token", () => {
  const CONFIG_PATH = join(DATA_DIR, "config.json");
  const TOKEN_PATH = join(DATA_DIR, DEV_FLUX_TOKEN_FILE);
  const ENV = ["MURAGE_FLUX_COMPOSIO_BROKER_URL", "MURAGE_FLUX_COMPOSIO_BROKER_TOKEN", "MURAGE_DESKTOP_PARENT", "FLUX_API_KEY"] as const;
  const saved: Partial<Record<(typeof ENV)[number], string | undefined>> = {};

  function storeFluxKey(key: string | null) {
    if (key === null) rmSync(CONFIG_PATH, { force: true });
    else writeFileSync(CONFIG_PATH, JSON.stringify({ flux: { apiKey: key } }));
  }
  const mints = () => requests.filter((request) => request.path === "/composio/v1/tokens" && request.method === "POST");
  const revocations = () => requests.filter((request) => request.path === "/composio/v1/tokens/current" && request.method === "DELETE");

  beforeEach(() => {
    for (const name of ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = `${base}/composio`;
    mkdirSync(DATA_DIR, { recursive: true });
    rmSync(TOKEN_PATH, { force: true });
    storeFluxKey(FLUX_KEY);
    minted = 0;
    resetManagedBrokerState();
  });

  afterEach(() => {
    for (const name of ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(TOKEN_PATH, { force: true });
    rmSync(CONFIG_PATH, { force: true });
    resetManagedBrokerState();
  });

  it("mints from the stored Flux key, keeps the token owner-only on disk, and uses it for data calls", async () => {
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(1);
    expect(mints()[0].authorization).toBe(`Bearer ${FLUX_KEY}`);
    expect(mints()[0].body).toEqual({ label: DEV_FLUX_TOKEN_LABEL });
    expect(connectionBroker(cfg())).toBe("flux");
    expect(connectorPanelFields(cfg(), true)).toMatchObject({ broker: "flux", fluxBrokerEnabled: true, migration: { accountKind: "personal" } });

    await connectedServices(cfg());
    const call = requests.find((request) => request.path.endsWith("/v1/connectors/connected"));
    expect(call?.authorization).toBe(`Bearer ${MINTED_TOKEN()}`);
    expect(JSON.stringify(requests.filter((request) => !request.path.endsWith("/v1/tokens")))).not.toContain(FLUX_KEY);

    if (process.platform !== "win32") expect(statSync(TOKEN_PATH).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(TOKEN_PATH, "utf8"))).toMatchObject({ fluxComposioBrokerToken: MINTED_TOKEN(), fluxComposioAccountKind: "personal" });
    // The key is what the panel must never see; the token file does not carry it either.
    expect(readFileSync(TOKEN_PATH, "utf8")).not.toContain(FLUX_KEY);
  });

  it("re-uses the stored token after a restart instead of minting again", async () => {
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(1);
    // A restart forgets memory, not the file.
    resetDevFluxTokenState();
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(1);
    expect(connectionBroker(cfg())).toBe("flux");
  });

  it("lets an env-pinned token win, and never mints inside the packaged app", async () => {
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = FLUX_TOKEN;
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(0);
    expect(connectionBroker(cfg())).toBe("flux");
    await connectedServices(cfg());
    expect(requests.find((request) => request.path.endsWith("/v1/connectors/connected"))?.authorization).toBe(`Bearer ${FLUX_TOKEN}`);

    delete process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN;
    resetManagedBrokerState();
    process.env.MURAGE_DESKTOP_PARENT = "1";
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(0);
    expect(connectionBroker(cfg())).toBeNull();
    expect(existsSync(TOKEN_PATH)).toBe(false);

    // The same once the desktop shell has spoken, whatever the env says.
    delete process.env.MURAGE_DESKTOP_PARENT;
    resetManagedBrokerState();
    shell({ flux: "url-only", legacy: false });
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(0);
  });

  it("has nothing to mint from without a stored key, and drops the token when the key goes", async () => {
    storeFluxKey(null);
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(0);
    expect(connectionBroker(cfg())).toBeNull();
    expect(connectorPanelFields(cfg(), false)).toMatchObject({ broker: null, fluxBrokerEnabled: true, fluxConfigured: false });

    storeFluxKey(FLUX_KEY);
    await primeBrokerReadiness();
    expect(connectionBroker(cfg())).toBe("flux");
    const token = MINTED_TOKEN();

    storeFluxKey(null);
    await primeBrokerReadiness();
    expect(connectionBroker(cfg())).toBeNull();
    expect(revocations()).toHaveLength(1);
    expect(revocations()[0].authorization).toBe(`Bearer ${token}`);
    expect(existsSync(TOKEN_PATH)).toBe(false);
  });

  it("re-mints under a changed key and revokes the token the old key minted", async () => {
    await primeBrokerReadiness();
    const first = MINTED_TOKEN();
    storeFluxKey("sk-flux-another-account");
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(2);
    expect(mints()[1].authorization).toBe("Bearer sk-flux-another-account");
    expect(revocations().map((request) => request.authorization)).toEqual([`Bearer ${first}`]);
    await connectedServices(cfg());
    expect(requests.find((request) => request.path.endsWith("/v1/connectors/connected"))?.authorization).toBe(`Bearer ${MINTED_TOKEN()}`);
  });

  it("shows the panel why FluxRouter declined, and does not re-present a declined key on every route", async () => {
    mintAnswer = { status: 402, body: { error: "no credit", code: "flux_key_budget_exhausted" } };
    await primeBrokerReadiness();
    await primeBrokerReadiness();
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(1);
    expect(connectionBroker(cfg())).toBeNull();
    const fields = connectorPanelFields(cfg(), true);
    expect(fields.migration.tokenError).toBe("flux_key_budget_exhausted");
    expect(JSON.stringify(fields)).not.toContain(FLUX_KEY);
  });

  it("re-mints once FluxRouter says the token it holds was revoked", async () => {
    await primeBrokerReadiness();
    const first = MINTED_TOKEN();
    dataAnswer = { status: 401, body: { error: "gone", code: "broker_token_revoked" } };
    await connectedServices(cfg()).catch(() => undefined);
    expect(connectionBroker(cfg())).toBeNull();
    dataAnswer = { status: 200, body: { configured: true, services: {} } };
    await primeBrokerReadiness();
    expect(mints()).toHaveLength(2);
    expect(MINTED_TOKEN()).not.toBe(first);
    // Mint first, then end this harness's own previous token (and only it).
    expect(revocations().map((request) => request.authorization)).toEqual([`Bearer ${first}`]);
    expect(connectionBroker(cfg())).toBe("flux");
    await connectedServices(cfg());
    expect(requests.filter((request) => request.path.endsWith("/v1/connectors/connected")).at(-1)?.authorization).toBe(`Bearer ${MINTED_TOKEN()}`);
  });

  it("never makes a turn wait on a mint another request already started", async () => {
    mintDelayMs = 150;
    const started = Date.now();
    const priming = primeBrokerReadiness();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await primeBrokerReadiness({ turn: true });
    expect(Date.now() - started).toBeLessThan(100);
    await priming;
    expect(mints()).toHaveLength(1);
    expect(connectionBroker(cfg())).toBe("flux");
  });
});

// The Murage Worker is retiring. After its end date it answers every data call
// 410 `legacy_broker_retired`, and over its daily cap it answers 429
// `daily_call_ceiling`. Neither may reach the model as a raw broker error, and
// a retired Worker may never be chosen over a FluxRouter broker that works.
describe("when the Murage Worker retires or hits its daily cap", () => {
  const RETIRED = { status: 410, body: { error: "service ended", code: "legacy_broker_retired" } };
  const CAPPED = { status: 429, body: { error: "limit", code: "daily_call_ceiling", used: 2001 } };
  const toolCall = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "COMPOSIO_SEARCH_TOOLS", arguments: {} } };
  const decode = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, any>;

  it("answers a retired Worker with one plain, actionable sentence when FluxRouter is not set up", async () => {
    shell({ flux: "url-only" });
    expect(connectionBroker(cfg())).toBe("legacy");
    dataAnswer = RETIRED;
    const reply = await relayMcp(cfg(), toolCall);
    expect(requests.at(-1)?.path).toBe("/legacy/v1/mcp");
    const body = decode(reply.bytes);
    // A tool result the model reads, not an HTTP failure the bridge stacks up.
    expect(reply.status).toBe(200);
    expect(body).toMatchObject({ jsonrpc: "2.0", id: 7, result: { isError: true } });
    const text = body.result.content[0].text as string;
    expect(text).toBe(LEGACY_BROKER_RETIRED);
    expect(text).toContain("Flux Router");
    expect(text).not.toMatch(/410|legacy_broker_retired|service ended/);
    // And the harness learned it: no broker is left, and the panel says why.
    expect(connectionBroker(cfg())).toBeNull();
    expect(connectionMode(cfg())).toBe("unavailable");
    expect(connectorMigration(cfg()).state).toBe("legacy-retired");
  });

  it("moves to a healthy FluxRouter the moment the Worker says it has retired", async () => {
    await readyFlux({ claim: { state: "pending" } });
    // Before retirement a pending claim keeps the Worker: it still holds the apps.
    expect(connectionBroker(cfg())).toBe("legacy");
    dataAnswer = RETIRED;
    const reply = await relayMcp(cfg(), toolCall);
    expect(decode(reply.bytes).result.content[0].text).toBe(LEGACY_BROKER_RETIRED_FLUX_READY);
    expect(connectionBroker(cfg())).toBe("flux");
    expect(connectorMigration(cfg()).state).toBe("legacy-retired");
    // The next call goes to FluxRouter with the Flux broker token.
    dataAnswer = { status: 200, body: { jsonrpc: "2.0", id: 8, result: { tools: [] } } };
    const next = await relayMcp(cfg(), { jsonrpc: "2.0", id: 8, method: "tools/list" });
    expect(next.status).toBe(200);
    expect(requests.at(-1)).toMatchObject({ path: "/composio/v1/mcp", authorization: `Bearer ${FLUX_TOKEN}` });
  });

  it("learns the same retirement from a panel request", async () => {
    await readyFlux({ claim: { state: "none" } });
    dataAnswer = RETIRED;
    await connectedServices(cfg()).catch(() => undefined);
    expect(connectionBroker(cfg())).toBe("flux");
    expect(connectorMigration(cfg()).state).toBe("legacy-retired");
  });

  it("reports the retirement once the desktop cut-off has passed, with no FluxRouter", () => {
    shell({ flux: "url-only", legacyUntil: "2020-01-01T00:00:00Z" });
    expect(connectionBroker(cfg())).toBeNull();
    expect(connectorMigration(cfg()).state).toBe("legacy-retired");
  });

  it("says nothing about retirement for an install whose apps already moved", async () => {
    await readyFlux({ claim: { state: "claimed" }, legacyUntil: "2020-01-01T00:00:00Z" });
    expect(connectionBroker(cfg())).toBe("flux");
    expect(connectorMigration(cfg()).state).toBe("claimed");
  });

  it("answers the Worker's daily cap plainly and keeps the Worker for tomorrow", async () => {
    shell({ flux: "url-only" });
    dataAnswer = CAPPED;
    const reply = await relayMcp(cfg(), toolCall);
    expect(reply.status).toBe(200);
    const text = decode(reply.bytes).result.content[0].text as string;
    expect(text).toBe(LEGACY_DAILY_LIMIT);
    expect(text).toContain("00:00 UTC");
    expect(text).not.toMatch(/429|daily_call_ceiling/);
    expect(connectionBroker(cfg())).toBe("legacy");
    expect(connectorMigration(cfg()).state).toBe("legacy");
  });

  it("answers a non-tool request as a JSON-RPC error carrying the same sentence", async () => {
    shell({ flux: "url-only" });
    dataAnswer = RETIRED;
    const reply = await relayMcp(cfg(), { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(decode(reply.bytes)).toEqual({ jsonrpc: "2.0", id: 3, error: { code: -32000, message: LEGACY_BROKER_RETIRED } });
  });

  it("leaves every other broker answer untouched", async () => {
    shell({ flux: "url-only" });
    dataAnswer = { status: 500, body: { error: "boom" } };
    const reply = await relayMcp(cfg(), toolCall);
    expect(reply.status).toBe(500);
    expect(decode(reply.bytes)).toEqual({ error: "boom" });
    expect(connectionBroker(cfg())).toBe("legacy");
  });
});

describe("a Flux key change", () => {
  it("stops sending the previous account's token at once, before the next mint lands", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    expect(connectionBroker(cfg())).toBe("flux");
    dropFluxBrokerToken();
    expect(connectionBroker(cfg())).not.toBe("flux");
  });
});

// Fable Medium (q1025-cut9 daafc1dcef): the owner's permission is checked as the call would leave, so a revoked
// access sends nothing. The probe wait it used to follow is gone; the check at dispatch stays.
describe("permission is checked before anything is sent", () => {
  it("sends no MCP request when access is revoked by the time the call would leave", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    const authorize = vi.fn(() => { throw new Error("owner revoked access"); });
    const outcome = await relayMcp(cfg(), { jsonrpc: "2.0", id: 1, method: "tools/list" }, undefined, authorize).then(() => "sent", (error: Error) => error.message);
    expect(outcome).toBe("owner revoked access");
    expect(authorize).toHaveBeenCalledOnce();
    expect(requests.some((request) => request.path.endsWith("/v1/mcp"))).toBe(false);
  });
});

// q1025-cut9 r3 (MAIN-RULING :17733 item 4): FluxRouter's own hold after its 503 can outlast the 20 s mark (it doubles on
// every repeat, up to 15 min). While it is open the owner's calls stay on the Worker instead of being answered "unreachable".
describe("FluxRouter's own hold outlasting the 20 s mark", () => {
  it("keeps the owner's tool calls on the Worker until FluxRouter's hold ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // FluxRouter asks for 10 minutes: its hold is still open after the 20 s jump
    await readyFlux({ claim: { state: "claimed" } });
    dataAnswer = { status: 503, body: { error: "unavailable" }, headers: { "retry-after": "600" } };
    const dataCalls = () => requests.map((request) => request.path).filter((path) => !path.endsWith("/health"));
    const toolCall = (id: number) => relayMcp(cfg(), { jsonrpc: "2.0", id, method: "tools/call", params: { name: "X", arguments: {} } });
    await toolCall(1);
    expect(dataCalls()).toEqual(["/composio/v1/mcp"]);
    dataAnswer = { status: 200, body: { jsonrpc: "2.0", id: 2, result: { content: [] } } };
    vi.setSystemTime(Date.now() + 20_001);
    requests.length = 0;
    await toolCall(2);
    expect(dataCalls()).toEqual(["/legacy/v1/mcp"]);
  });
});

// q1025-cut9 r4 (ASTRA 53035bb3e0 :515): FluxRouter's own hold sends the owner's calls to the Worker whether or not this
// process still holds the in-memory failure mark: a restart loses the mark but not the persisted hold, and a FluxRouter
// call already in flight that succeeds late clears the mark but not the hold.
describe("FluxRouter's hold without this process's failure mark", () => {
  const dataCalls = () => requests.map((request) => request.path).filter((path) => !path.endsWith("/health"));
  const toolCall = (relay: typeof relayMcp, id: number) =>
    relay(cfg(), { jsonrpc: "2.0", id, method: "tools/call", params: { name: "X", arguments: {} } });
  const answer = (reply: { bytes: Uint8Array }) => JSON.parse(new TextDecoder().decode(reply.bytes));

  it("restart: the owner's first tool call after a restart goes to the Worker while FluxRouter's persisted hold is open", async () => {
    const holds = join(DATA_DIR, "composio-admission.json");
    rmSync(holds, { force: true });
    // A process start: fresh modules (no failure mark), the admission holds read back from the data dir.
    const boot = async () => {
      vi.resetModules();
      const server = await import("./composio.ts");
      shell({ flux: true, claim: { state: "claimed" } }, server.applyManagedBrokerMessage);
      await server.primeBrokerReadiness();
      return server;
    };
    try {
      const before = await boot();
      dataAnswer = { status: 503, body: { error: "unavailable" }, headers: { "retry-after": "600" } };
      await toolCall(before.relayMcp, 1);
      expect(dataCalls()).toEqual(["/composio/v1/mcp"]);
      expect(existsSync(holds)).toBe(true); // FluxRouter's hold is on disk
      before.resetManagedBrokerState(); // the process ends
      dataAnswer = { status: 200, body: { jsonrpc: "2.0", id: 2, result: { content: [] } } };
      requests.length = 0;
      const after = await boot();
      const reply = await toolCall(after.relayMcp, 2);
      expect(dataCalls()).toEqual(["/legacy/v1/mcp"]);
      expect(answer(reply)).toEqual({ jsonrpc: "2.0", id: 2, result: { content: [] } }); // the owner gets the Worker's answer
      after.resetManagedBrokerState();
    } finally {
      rmSync(holds, { force: true });
      vi.resetModules();
    }
  });

  it("late success: a FluxRouter call in flight that succeeds after the 503 does not send the next call back to the held FluxRouter", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    let open!: () => void;
    slowFluxCall = { open: new Promise<void>((resolve) => { open = resolve; }), answer: { status: 200, body: { jsonrpc: "2.0", id: 1, result: { content: [] } } } };
    const inFlight = toolCall(relayMcp, 1); // reaches FluxRouter and waits there
    await vi.waitFor(() => expect(dataCalls()).toEqual(["/composio/v1/mcp"]));
    dataAnswer = { status: 503, body: { error: "unavailable" }, headers: { "retry-after": "600" } };
    await toolCall(relayMcp, 2); // FluxRouter answers 503: its hold opens
    expect(dataCalls()).toEqual(["/composio/v1/mcp", "/composio/v1/mcp"]);
    open();
    await inFlight; // the earlier call's late success
    dataAnswer = { status: 200, body: { jsonrpc: "2.0", id: 3, result: { content: [] } } };
    requests.length = 0;
    const reply = await toolCall(relayMcp, 3);
    expect(dataCalls()).toEqual(["/legacy/v1/mcp"]);
    expect(answer(reply)).toEqual({ jsonrpc: "2.0", id: 3, result: { content: [] } }); // the owner gets the Worker's answer
  });

  it("never sends a call FluxRouter already received to the Worker again, even when FluxRouter's own answer says held", async () => {
    await readyFlux({ claim: { state: "claimed" } });
    // The header on FluxRouter's answer is FluxRouter's word, not our admission's: the call left, so it is never replayed.
    dataAnswer = { status: 503, body: { error: "unavailable" }, headers: { "retry-after": "600", "x-connected-apps-admission": "held" } };
    const reply = await toolCall(relayMcp, 1);
    expect(dataCalls()).toEqual(["/composio/v1/mcp"]);
    // It left, so its outcome is unknown: "not sent" would let the operation ledger drop the duplicate guard and a retry
    // of the same action reach the Worker.
    expect(reply.delivery).toBe("unknown");
  });
});
