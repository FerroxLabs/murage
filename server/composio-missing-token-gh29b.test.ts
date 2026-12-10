// Owners: this file owns the witness; electron/composio-lifecycle.mjs owns the mint, server/composio.ts the engine side.
// GitHub #29: on 1.0.18-1.0.23 the launch-time exchange of the stored Flux key for a connected-apps broker
// token failed once (the broker answered 401), the install stayed tokenless, and neither Refresh, a restart
// nor re-saving the key ever minted again. A fake broker answers 401 once, then 200. The wiring below is the
// production one: the real lifecycle authority behind the real private-port host, and the real engine module.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as composio from "./composio.ts";
import { createComposioLifecycle, type ComposioLifecycle } from "../electron/composio-lifecycle.mjs";
import { createComposioAdmissionHost } from "../electron/composio-admission-port.mjs";
import { fluxComposioAccess } from "../electron/managed-composio.mjs";
import { fluxKeyFingerprint } from "../electron/flux-composio-token.mjs";
import { connectComposioAuthority, disconnectComposioAuthority, receiveComposioAdmission, resetComposioLifecycleForTests } from "./composio-lifecycle.ts";
import type { AppConfig } from "./config.ts";

const base = "https://broker.example.test";
const KEY = "sk-flux-fixture-owner-key";
const MINTED = "c".repeat(64);
const config = {} as AppConfig;
let tokenAnswers: number[], hits: Array<{ path: string; method: string; authorization: string | null }>;
const owned: Array<{ dispose(): void }> = [];

function desktop() {
  let credentials: Record<string, unknown> = { fluxApiKey: KEY };
  let authority!: ComposioLifecycle;
  let records: Parameters<NonNullable<Parameters<typeof createComposioLifecycle>[0]["store"]>["save"]>[0] = [];
  const host = createComposioAdmissionHost({ authority: () => authority, send: message => { receiveComposioAdmission(message); } });
  // What electron/main.mjs syncManagedComposioCredentials posts after every credential change.
  const sync = () => composio.applyManagedBrokerMessage({ type: "murage:managed-composio", access: null, fluxBrokerUrl: base,
    fluxAccess: fluxComposioAccess(base, credentials as Record<string, string | undefined>), fluxOwner: credentials.fluxComposioBrokerTokenKeyFingerprint ?? null,
    tokenError: credentials.fluxComposioTokenError ?? null, legacyUntil: "" });
  authority = createComposioLifecycle({
    getConfiguration: () => ({ fluxBrokerUrl: base, prepareLegacy: false }),
    getCredentials: () => credentials, saveCredentials: async next => { credentials = next; sync(); return true; },
    lifecycleTransport: (url, init) => globalThis.fetch(url, init), transport: host.transport,
    now: Date.now, monotonic: Date.now, random: () => 1, store: { load: () => structuredClone(records), save: rows => { records = structuredClone(rows); } },
  });
  owned.push(host, authority);
  connectComposioAuthority({ postMessage: message => { host.receive(message); } });
  sync();
  return { authority, credentials: () => credentials };
}

beforeEach(() => {
  tokenAnswers = []; hits = [];
  composio.resetManagedBrokerState();
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname, method = init?.method ?? "GET";
    hits.push({ path, method, authorization: new Headers(init?.headers).get("authorization") });
    if (path === "/health") return Response.json({ service: "flux-composio", ready: true, claims: true });
    if (path === "/v1/tokens" && method === "POST") {
      const status = tokenAnswers.shift() ?? 200;
      return status === 200 ? Response.json({ token: MINTED, expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(), accountKind: "personal" })
        : Response.json({}, { status });
    }
    return new Headers(init?.headers).get("authorization") === `Bearer ${MINTED}` ? Response.json({ items: [] }) : Response.json({ code: "broker_token_invalid" }, { status: 401 });
  }));
});
afterEach(() => {
  for (const item of owned.splice(0)) item.dispose();
  disconnectComposioAuthority(); resetComposioLifecycleForTests();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

const mints = () => hits.filter(hit => hit.path === "/v1/tokens" && hit.method === "POST");

it("GH29B-1 a failed launch mint is replaced when a connector route runs, and the running engine uses the new token", async () => {
  tokenAnswers = [401];
  const parent = desktop();
  await parent.authority.request({ operation: "refresh" });           // the launch-time exchange: the broker says 401
  expect(mints()).toHaveLength(1);
  expect(parent.credentials().fluxComposioBrokerToken).toBeUndefined();
  await composio.primeBrokerReadiness({ mint: true });                // the first thing every owner connector route (Refresh, catalog) does
  expect(mints()).toHaveLength(2);                                    // it asked again; the broker now says 200
  expect(parent.credentials().fluxComposioBrokerToken).toBe(MINTED);
  expect(parent.credentials().fluxComposioBrokerTokenKeyFingerprint).toBe(fluxKeyFingerprint(KEY));
  hits.length = 0;
  const reply = await composio.brokerRequest(config, "/v1/catalog").catch(() => null); // the engine, no restart
  expect(reply?.status).toBe(200);
  expect(hits.at(-1)).toMatchObject({ path: "/v1/catalog", authorization: `Bearer ${MINTED}` });
});

it("GH29B-2 a turn never mints, and repeated Refresh asks at most once a minute", async () => {
  tokenAnswers = [401, 401, 401];
  const parent = desktop();
  await parent.authority.request({ operation: "refresh" });
  await composio.primeBrokerReadiness({ turn: true, mint: true });
  await composio.primeBrokerReadiness(); // the background health pass and the bot-driven connect-app card (server/index.ts:35142) pass no mint flag
  expect(mints()).toHaveLength(1);
  await composio.primeBrokerReadiness({ mint: true });
  await composio.primeBrokerReadiness({ mint: true });
  await composio.primeBrokerReadiness({ mint: true });
  expect(mints()).toHaveLength(2);
});

it("GH29B-5 the connected-apps page Refresh (connectedPanelInventory force) asks the desktop to mint", async () => {
  tokenAnswers = [401];
  const parent = desktop();
  await parent.authority.request({ operation: "refresh" });           // the launch-time exchange: the broker says 401
  expect(mints()).toHaveLength(1);
  await composio.connectedPanelInventory(config, { force: true }).catch(() => null); // the production function behind GET /api/connectors/connected?force=1
  expect(mints()).toHaveLength(2);
  expect(parent.credentials().fluxComposioBrokerToken).toBe(MINTED);
});

it("GUARD-GH29B-6 the background health pass never asks the desktop to mint", async () => {
  tokenAnswers = [401, 401];
  const parent = desktop();
  await parent.authority.request({ operation: "refresh" });
  expect(mints()).toHaveLength(1);
  await composio.runConnectorHealthPass(config, () => ["gmail"]).catch(() => null); // a scheduled routine uses an app, so the pass really runs
  expect(mints()).toHaveLength(1);
  expect(parent.credentials().fluxComposioBrokerToken).toBeUndefined();
});
