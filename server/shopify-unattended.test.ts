// H23 (LEDGER-1026, Sean 11-12 shopify-parked: "we're not building anything special or custom for it"): Shopify goes
// through Composio exactly like every other app. SITES.md (q1026-smallfixes) lists the three Shopify-only rules this
// table drives, one row each, through the real relay (relayConnectedAppCall); S1 on the booted connectors route is shopify-unattended-booted-1026.test.ts:
//   S1 server/composio.ts: unattended turns were refused Shopify's REST actions (GraphQL only).
//   S2 server/composio.ts: Shopify's reconnect line was shown once per outage; every other app announces each blocked call.
//   S3 server/connected-app-health.ts: only Shopify read token wording in a failed answer as a sign-in failure.
// Each row runs Gmail beside Shopify and asserts the same outcome.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as composio from "./composio.ts";
import { connectorHealthStore } from "./connected-app-health.ts";
import type { AppConfig } from "./config.ts";

const cfg = {} as AppConfig;
let calls: any[], reply: any, isError: boolean;
let mcpStatus: number;
let clock = 20_000_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
beforeEach(async () => {
  composio.resetManagedBrokerState(); connectorHealthStore().clearAll();
  clock += 4_000_000; vi.spyOn(Date, "now").mockImplementation(() => clock);
  calls = []; reply = { successful: true }; isError = false;
  mcpStatus = 200;
  const services = { shopify: [{ id: "S1", alias: "shop", status: "ACTIVE" }], gmail: [{ id: "G1", alias: "mail", status: "ACTIVE" }] };
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/health")) return json({ ready: true });
    if (url.endsWith("/connected")) return json({ services: Object.fromEntries(Object.entries(services).map(([slug, accounts]) => [slug, { connected: true, status: "ACTIVE", accounts }])) });
    const body = JSON.parse(String(init?.body)); calls.push(body);
    if (mcpStatus !== 200) return new Response("{}", { status: mcpStatus, headers: { "retry-after": "600" } });
    return json({ jsonrpc: "2.0", id: body.id, result: { isError, content: [{ type: "text", text: typeof reply === "string" ? reply : JSON.stringify(reply) }] } });
  }));
  composio.applyManagedBrokerMessage({ type: "murage:managed-composio", access: null, fluxBrokerUrl: "http://127.0.0.1:49321/composio", fluxAccess: { url: "http://127.0.0.1:49321/composio", token: "c".repeat(64) }, legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null });
  await composio.primeBrokerReadiness(); await composio.connectedInventory(cfg, { force: true, fresh: true });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); composio.resetManagedBrokerState(); });
let id = 0;
const payload = (name: string, args: any) => ({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } });
// each call is distinct, so the one-send guard on repeated identical writes never joins two of them
const dispatch = (name: string, args: any = {}, options: any = {}) => composio.relayConnectedAppCall(cfg, payload(name, { ...args, nonce: `n${id + 1}` }), undefined, undefined, { botId: "shopify-fixture", ...options });
const textOf = (answer: { bytes: Uint8Array }) => {
  const body = JSON.parse(new TextDecoder().decode(answer.bytes));
  return (body.result?.content ?? []).map((part: any) => part.text ?? "").join("\n") + (body.error?.message ?? "");
};
const multi = (...slugs: string[]) => ["COMPOSIO_MULTI_EXECUTE_TOOL", { tools: slugs.map(tool_slug => ({ tool_slug, arguments: {} })) }] as const;


it("an unattended turn may use the Shopify GraphQL actions", async () => {
  await dispatch("SHOPIFY_GRAPH_QL_QUERY", { account: "S1", query: "{ shop { name } }" }, { unattended: true });
  await dispatch("SHOPIFY_GRAPH_QL_MUTATION", { account: "S1" }, { unattended: true });
  expect(calls).toHaveLength(2);
});


it("an attended turn still uses Shopify REST actions", async () => {
  await dispatch("SHOPIFY_GET_ORDERS", { account: "S1" });
  await dispatch("SHOPIFY_GET_ORDERS", { account: "S1", n: 2 }, { unattended: false });
  expect(calls).toHaveLength(2);
});


it("a Shopify error that is not about the token stays a plain failure", async () => {
  reply = { successful: false, error: "Throttled: try again later" }; isError = true;
  const answer = await dispatch("SHOPIFY_GRAPH_QL_QUERY", { account: "S1" });
  expect(textOf(answer)).not.toMatch(/Reconnect Shopify/i);
  expect(composio.appsNeedingReconnect(cfg)).toEqual([]);
});


it.each([
  ["a nested message that only mentions the token", { error: "Validation failed", data: { message: "Access token expired" } }],
  ["a parsed body whose text mentions the token", { successful: false, data: { note: "Invalid API key or access token" } }],
])("a Shopify failure with %s is not read as a sign-in failure", async (_name, answer) => {
  reply = answer; isError = true;
  const result = await dispatch("SHOPIFY_GRAPH_QL_QUERY", { account: "S1" });
  expect(textOf(result)).not.toMatch(/Reconnect Shopify/i);
  expect(composio.appsNeedingReconnect(cfg)).toEqual([]);
});


// One fixture per app: the same action shape, the same account, the same failure. Only the toolkit differs.
const APPS = { shopify: { rest: "SHOPIFY_GET_ORDERS", account: "S1" }, gmail: { rest: "GMAIL_FETCH_EMAILS", account: "G1" } } as const;
type Slug = keyof typeof APPS;

/** S2: a sign-in failure, then the same app again while it is marked. Returns how often the owner was told. */
async function reconnectAnnouncements(slug: Slug): Promise<number> {
  reply = { successful: false, status_code: 401, error: "denied" }; isError = true;
  const onReconnect = vi.fn();
  await dispatch(APPS[slug].rest, { account: APPS[slug].account }, { onReconnect });
  expect(composio.appsNeedingReconnect(cfg).map(app => app.slug), `${slug}: marked after the 401`).toContain(slug);
  const sent = calls.length;
  const repeats = [await dispatch(APPS[slug].rest, { account: APPS[slug].account, n: 2 }, { onReconnect }),
    await dispatch(APPS[slug].rest, { account: APPS[slug].account, n: 3 }, { onReconnect })];
  // a marked app's repeats are answered here, never sent and never retried (every app alike)
  expect(calls.length, `${slug}: a blocked repeat was sent`).toBe(sent);
  expect(repeats.map(answer => answer.delivery), slug).toEqual(["not-sent", "not-sent"]);
  return onReconnect.mock.calls.length;
}

/** S3: a failed answer whose only signal is token wording. Returns the apps marked for reconnect. */
async function markedByTokenWording(slug: Slug, text: unknown): Promise<string[]> {
  reply = text; isError = true;
  await dispatch(APPS[slug].rest, { account: APPS[slug].account });
  return composio.appsNeedingReconnect(cfg).map(app => app.slug);
}

describe("H23: Shopify has no rule of its own (SITES.md S1-S3)", () => {
  it("S1 an unattended turn sends a Shopify REST action, as it sends Gmail's", async () => {
    const shop = await dispatch(APPS.shopify.rest, { account: "S1" }, { unattended: true });
    const mail = await dispatch(APPS.gmail.rest, { account: "G1" }, { unattended: true });
    expect(calls).toHaveLength(2);
    expect(shop.delivery).toBe(mail.delivery);
  });

  it("S1 an unattended batch with a Shopify REST row is sent whole", async () => {
    await dispatch(...multi("SHOPIFY_GRAPH_QL_QUERY", "SHOPIFY_GET_ORDERS"), { unattended: true });
    expect(calls).toHaveLength(1);
  });

  it("S2 a marked Shopify is announced on every blocked call, the same count as Gmail", async () => {
    const gmail = await reconnectAnnouncements("gmail");
    const shopify = await reconnectAnnouncements("shopify");
    expect(gmail).toBeGreaterThan(1);
    expect(shopify).toBe(gmail);
  });

  it.each([
    ["invalid token text", { successful: false, error: "[API] Invalid API key or access token (unrecognized login or wrong password)" }],
    ["expired token text", { successful: false, error: "Access token has expired" }],
    ["plain text that is not JSON", "Access token has expired"],
  ])("S3 %s marks no app for reconnect, Shopify as Gmail", async (_name, text) => {
    const gmail = await markedByTokenWording("gmail", text);
    const shopify = await markedByTokenWording("shopify", text);
    expect(gmail).toEqual([]);
    expect(shopify).toEqual(gmail);
  });

  // S3 batch row (connected-app-health.ts readAppAnswer, per-row read): a multi-execute row that failed with only token wording.
  it.each([
    ["invalid token text", "[API] Invalid API key or access token (unrecognized login or wrong password)"],
    ["expired token text", "Access token has expired"],
  ])("S3 a batch row with %s marks no app for reconnect, Shopify as Gmail", async (_name, error) => {
    const marked = async (slug: Slug) => {
      reply = { successful: true, data: { results: [{ index: 0, tool_slug: APPS[slug].rest, successful: false, error }] } }; isError = false;
      // a well-formed batch (dispatch() adds a top-level nonce, which makes the call shape unrecognised and skips the per-row read)
      await composio.relayConnectedAppCall(cfg, payload("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: APPS[slug].rest, account: APPS[slug].account, arguments: { nonce: `b${id + 1}` } }] }),
        undefined, undefined, { botId: "shopify-fixture" });
      return composio.appsNeedingReconnect(cfg).map(app => app.slug);
    };
    const gmail = await marked("gmail");
    const shopify = await marked("shopify");
    expect(gmail).toEqual([]);
    expect(shopify, "a Shopify batch row read as a sign-in failure").toEqual(gmail);
  });
});

const shapes = {
  direct: (tool: string) => payload(tool, { account: "S1", nonce: `d${++id}` }),
  useTool: (tool: string) => payload("USE_TOOL", { tool_name: "COMPOSIO_MULTI_EXECUTE_TOOL", tool_input: { tools: [{ tool_slug: tool, account: "S1", arguments: { nonce: `u${++id}` } }] } }),
  batchRow: (tool: string) => payload("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "SHOPIFY_GRAPH_QL_QUERY", arguments: { nonce: `b${++id}` } }, { tool_slug: tool, arguments: { nonce: `c${id}` } }] }),
};

// Producer: composio-429-j; consumer: shopify-graphql-d. Run with the pinned Composio co-landing dependency.
describe.each([429, 503])("Shopify GraphQL under a broker HTTP %s hold", status => {
  it.each(Object.entries(shapes))("honors Retry-After for %s without reconnecting Shopify or replaying the action", async (_shape, make) => {
    const onReconnect = vi.fn();
    const send = () => composio.relayConnectedAppCall(cfg, make("SHOPIFY_GRAPH_QL_QUERY"), undefined, undefined,
      { botId: "shopify-fixture", onReconnect });
    mcpStatus = status;
    await send();
    expect(calls).toHaveLength(1);
    expect(composio.appsNeedingReconnect(cfg)).toEqual([]);
    expect(onReconnect).not.toHaveBeenCalled();

    mcpStatus = 200;
    const held = await send();
    expect(held.delivery).toBe("not-sent");
    expect(calls).toHaveLength(1);
    clock += 599_999;
    expect((await send()).delivery).toBe("not-sent");
    expect(calls).toHaveLength(1);
    expect(composio.appsNeedingReconnect(cfg)).toEqual([]);
    expect(onReconnect).not.toHaveBeenCalled();

    clock += 2;
    const recovered = await send();
    expect(JSON.parse(new TextDecoder().decode(recovered.bytes)).result.isError).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[1].id).not.toBe(calls[0].id);
    expect(composio.appsNeedingReconnect(cfg)).toEqual([]);
    expect(onReconnect).not.toHaveBeenCalled();
  });
});
// S1 on the real connectors route (a booted server, a routine-run turn): server/shopify-unattended-booted-1026.test.ts.
