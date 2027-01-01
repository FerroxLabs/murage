import { useLegacyConnectorProbes } from "./testing/connector-probes.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoutineManager } from "./routines.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { applyManagedBrokerMessage, appsNeedingReconnect, connectedInventory, connectedServices, primeBrokerReadiness, relayConnectedAppCall, resetManagedBrokerState, runConnectorHealthPass, scheduledConnectorToolkits } from "./composio.ts";
import { readAppAnswer } from "./connected-app-health.ts";
import type { AppConfig } from "./config.ts";

let server: Server, base: string;
let accounts: Record<string, Array<{ id: string; alias?: string; status: string }>>;
let calls: any[], failure: unknown;
let mcpStatus = 200, inventoryReads = 0;
const cfg = {} as AppConfig;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
beforeAll(async () => {
  server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.endsWith("/connected")) { inventoryReads++; return void res.end(JSON.stringify({ services: Object.fromEntries(Object.entries(accounts).map(([slug, list]) => [slug, { connected: true, status: "ACTIVE", accounts: list }])) })); }
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); calls.push({ ...body, at: Date.now() });
    res.statusCode = mcpStatus;
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...(failure ?? { result: { content: [{ type: "text", text: "ok" }] } }) as object }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/composio`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(async () => {
  resetManagedBrokerState(); calls = []; failure = undefined; mcpStatus = 200; inventoryReads = 0;
  accounts = { gmail: [{ id: "a", alias: "work", status: "ACTIVE" }, { id: "b", alias: "home", status: "ACTIVE" }] };
  applyManagedBrokerMessage({ type: "murage:managed-composio", access: null, fluxBrokerUrl: base, fluxAccess: { url: base, token: "c".repeat(64) }, legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null });
  await primeBrokerReadiness(); await connectedInventory(cfg, { force: true, fresh: true });
});
afterEach(() => { vi.restoreAllMocks(); resetManagedBrokerState(); });
let id = 0;
function call(tool = "GMAIL_FETCH_EMAILS", account = "work", options = {}) {
  return relayConnectedAppCall(cfg, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: tool, account, arguments: {} }] } } }, undefined, undefined, { botId: "fixture", ...options });
}
it.each(["dispatch", "background"])("hourly routine uses only requested tools at the due minute (%s)", async path => {
  const hour = 3_600_000;
  let now = Date.UTC(2027, 0, 1, 0, 17);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  accounts.gmail!.push({ id: "c", status: "ACTIVE" });
  await connectedInventory(cfg, { force: true, fresh: true });
  const dir = mkdtempSync(join(tmpdir(), "hourly-"));
  const manager = new RoutineManager({
    file: join(dir, "routines.json"), now: () => now, botState: () => "ready",
    createTask: () => ({ threadId: "queue" }),
    startTurn: async (_bot, threadId) => {
      const run = manager.routineRunForThread(threadId, true)!;
      await call(undefined, "work", { scheduled: run.triggerSource === "schedule", routineId: run.routineId, routineRevision: run.updatedAt });
      manager.handleRuntimeEvent({ eventId: run.runId, threadId, provider: "fake", createdAt: new Date(now).toISOString(), type: "turn.completed", ok: true });
    },
  });
  try {
    const first = now + hour;
    const routine = manager.create({ botId: "fixture", name: "Queue", prompt: "Read queue", schedule: { type: "interval", everyMinutes: 60, anchorAt: first } });
    // The previous day's last call teaches the monitor which app this routine uses.
    await call(undefined, "work", { scheduled: true, routineId: routine.id, routineRevision: routine.updatedAt });
    calls = [];
    const due = Array.from({ length: 24 }, (_, i) => first + i * hour);
    const background: number[] = [];
    for (const at of due) {
      now = at - 60_000;
      await manager.tick();
      now = at;
      if (path === "background") {
        const before = inventoryReads;
        await runConnectorHealthPass(cfg, time => scheduledConnectorToolkits(cfg, manager.listRoutines(), time));
        background.push(inventoryReads - before);
      }
      await manager.tick();
    }
    const sent = calls.filter(c => c.method === "tools/call");
    const work = sent.filter(c => c.params.arguments.tools[0].tool_slug === "GMAIL_FETCH_EMAILS");
    expect(work.map(c => c.at)).toEqual(due);
    const extra = sent.flatMap(c => c.params.arguments.tools).filter(t => t.tool_slug !== "GMAIL_FETCH_EMAILS");
    expect(accounts.gmail!.map(a => extra.filter(t => t.account === a.id).length)).toEqual([0, 0, 0]);
    expect(sent).toHaveLength(24);
    expect(extra).toEqual([]);
    if (path === "background") expect(background).toEqual(Array(24).fill(1));
  } finally { manager.stop(); removeTempDirSync(dir); }
});

it("first refused ordinary call shows Reconnect for the affected account", async () => {
  failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ status: 401 }) }] } };
  const reply = await call();
  expect(calls).toHaveLength(1);
  expect(new TextDecoder().decode(reply.bytes)).toMatch(/Gmail.*Reconnect/s);
  expect(appsNeedingReconnect(cfg).map(app => app.accounts)).toEqual([[{ id: "a", alias: "work" }]]);
});

it("free inventory shows Reconnect for an expired account without a tool call", async () => {
  accounts.gmail![0]!.status = "EXPIRED";
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_000);
  const before = inventoryReads;
  await runConnectorHealthPass(cfg, () => ["gmail"]);
  expect(inventoryReads).toBeGreaterThan(before);
  expect(appsNeedingReconnect(cfg).map(app => app.accounts)).toEqual([[{ id: "a", alias: "work" }]]);
  expect(calls).toEqual([]);
});

// CHANGED (hl-optional, 1.0.19 owner report): INITIATED, INITIALIZING, FAILED and INACTIVE left this list. A sign-in in
// progress, one that never finished and an account the owner switched off were never a working sign-in, and marking
// them asked owners to "sign in again" to apps they never connected (and twice during a Reconnect). They are asserted
// below to open NO incident. A lapsed (EXPIRED) or unrecognised status still marks only its own account.
it.each(["INITIATED", "INITIALIZING", "FAILED", "INACTIVE"])("R2 status %s is not a lapsed sign-in: no incident, and the other account is untouched", async status => {
  accounts.gmail![0]!.status = status;
  await connectedInventory(cfg, { force: true, fresh: true });
  expect(appsNeedingReconnect(cfg)).toEqual([]);
  expect((await connectedServices(cfg)).gmail?.accounts).toEqual(expect.arrayContaining([expect.objectContaining({ id: "a", status }), expect.objectContaining({ id: "b", status: "ACTIVE" })]));
  expect((await connectedServices(cfg)).gmail?.needsReconnect).toBeUndefined();
});
it.each(["EXPIRED", "UNKNOWN"])("R2 status %s marks only the non-ACTIVE account", async status => {
  accounts.gmail![0]!.status = status;
  await connectedInventory(cfg, { force: true, fresh: true });
  expect(appsNeedingReconnect(cfg).map(app => app.accounts)).toEqual([[{ id: "a", alias: "work" }]]);
  expect((await connectedServices(cfg)).gmail?.accounts).toEqual(expect.arrayContaining([expect.objectContaining({ id: "a", needsReconnect: true }), expect.objectContaining({ id: "b", needsReconnect: false })]));
});
it.each(["invalid_credentials", "Token has expired", "authentication failed", "invalid_auth", "token_revoked", "account is not active"])("R2 broker JSON-RPC error message %s becomes an attributed visible failure with no retry", async message => {
  accounts.gmail![0]!.status = "EXPIRED";
  failure = { error: { code: -32000, message } };
  const onReconnect = vi.fn();
  const reply = await call(undefined, undefined, { onReconnect });
  expect(appsNeedingReconnect(cfg)[0]?.accounts).toEqual([{ id: "a", alias: "work" }]);
  expect(new TextDecoder().decode(reply.bytes)).toMatch(/Gmail.*Reconnect/s);
  expect(onReconnect).toHaveBeenCalledOnce();
  await call();
  expect(calls).toHaveLength(1);
});
it("R2 successful content and permission refusals never impersonate an auth failure", () => {
  for (const frame of [{ result: { content: [{ type: "text", text: 'invalid_auth token expired' }] } }, { error: { code: -32000, message: "403 insufficient_scope" } }]) {
    expect(readAppAnswer(["GMAIL_FETCH_EMAILS"], 1, bytes({ id: 1, ...frame })).failed.size).toBe(0);
  }
});
it("R2 scheduled preflight uses one safe read per account, hourly, before work; never probes unknown toolkits", async () => {
  useLegacyConnectorProbes();
  accounts.slack = [{ id: "s", status: "ACTIVE" }];
  accounts.googlecalendar = [{ id: "c", status: "ACTIVE" }];
  accounts.buffer = [{ id: "q", status: "ACTIVE" }];
  accounts.github = [{ id: "g", status: "ACTIVE" }];
  await connectedInventory(cfg, { force: true, fresh: true });
  await Promise.all([call(undefined, undefined, { scheduled: true }), call(undefined, "home", { scheduled: true })]);
  const probes = () => calls.filter(c => String(c.id).startsWith("health-"));
  expect(probes().map(c => c.params.arguments.tools[0])).toEqual(expect.arrayContaining([
    { tool_slug: "GMAIL_GET_PROFILE", account: "a", arguments: { user_id: "me" } },
    { tool_slug: "GMAIL_GET_PROFILE", account: "b", arguments: { user_id: "me" } },
  ]));
  expect(probes()).toHaveLength(2);
  expect(calls.slice(0, 2).every(c => String(c.id).startsWith("health-"))).toBe(true);
  await call(undefined, undefined, { scheduled: true }); expect(probes()).toHaveLength(2);
  const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + 3_600_001);
  await call(undefined, undefined, { scheduled: true }); expect(probes()).toHaveLength(4);
  for (const [tool, account] of [["SLACK_FETCH_TEAM_INFO", "s"], ["GOOGLECALENDAR_LIST_EVENTS", "c"], ["BUFFER_LIST_POSTS", "q"], ["GITHUB_GET_AN_ISSUE", "g"]]) await call(tool, account, { scheduled: true });
  expect(probes().map(c => c.params.arguments.tools[0].tool_slug)).toEqual(["GMAIL_GET_PROFILE", "GMAIL_GET_PROFILE", "GMAIL_GET_PROFILE", "GMAIL_GET_PROFILE", "SLACK_TEST_AUTH", "GOOGLECALENDAR_LIST_CALENDARS", "BUFFER_GET_ACCOUNT_CONTEXT"]);
  expect(probes().every(c => c.params.arguments.sync_response_to_workbench === false)).toBe(true);
});
it("R2 preflight catches an ACTIVE idle lapse and stops scheduled work", async () => {
  useLegacyConnectorProbes();
  failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({status:401}) }] } };
  const reply = await call(undefined, undefined, { scheduled: true });
  expect(calls.every(c => String(c.id).startsWith("health-"))).toBe(true);
  expect(calls).toHaveLength(2);
  expect(new TextDecoder().decode(reply.bytes)).toMatch(/Gmail.*Reconnect/s);
  expect(appsNeedingReconnect(cfg)[0]?.accounts).toHaveLength(2);
});

it("R2 hourly probe budget survives reopening the ledger and renewal of the owner token", async () => {
  const { ConnectorHealthStore } = await import("./connector-health-store.ts");
  const file = join(mkdtempSync(join(tmpdir(), "probe-budget-")), "health.json");
  const first = new ConnectorHealthStore(file);
  expect(first.claimProbe("owner", "gmail", "a", 1000)).toBe(true);
  const reopened = new ConnectorHealthStore(file);
  expect(reopened.claimProbe("owner", "gmail", "a", 1001)).toBe(false);
  expect(reopened.claimProbe("owner", "gmail", "b", 1001)).toBe(true);
  reopened.rekey("owner", "renewed");
  expect(new ConnectorHealthStore(file).claimProbe("renewed", "gmail", "a", 1002)).toBe(false);
  expect(reopened.claimProbe("renewed", "gmail", "a", 3_601_000)).toBe(true);
});

it("Flux contract: tool error refreshes inventory and EXPIRED identifies only its account", async () => {
  accounts.gmail![0]!.status = "EXPIRED";
  failure = { result: { isError: true, content: [{ type: "text", text: "Composio tool failed" }] } };
  const before = inventoryReads;
  const reply = await call();
  expect(inventoryReads).toBeGreaterThan(before);
  expect(appsNeedingReconnect(cfg)[0]?.accounts).toEqual([{ id: "a", alias: "work" }]);
  expect(new TextDecoder().decode(reply.bytes)).toMatch(/Gmail.*Reconnect/s);
});
it("Flux contract: generic error with ACTIVE status is not a reconnect incident", async () => {
  failure = { result: { isError: true, content: [{ type: "text", text: "No matching item" }] } };
  const before = inventoryReads;
  await call();
  expect(inventoryReads).toBeGreaterThan(before);
  expect(appsNeedingReconnect(cfg)).toEqual([]);
});
it.each([401, 403])("Flux contract: project-key HTTP %s is an outage, never a user reconnect", async status => {
  mcpStatus = status;
  failure = { error: { kind: "auth", message: "Connected-apps provider rejected FluxRouter's credentials" } };
  await call();
  expect(appsNeedingReconnect(cfg)).toEqual([]);
});
it("Flux contract: an in-band project-key error is not mistaken for upstream account auth", async () => {
  failure = { result: { isError: true, content: [{ type: "text", text: "Connected-apps provider rejected FluxRouter's credentials (HTTP 401)" }] } };
  await call();
  expect(appsNeedingReconnect(cfg)).toEqual([]);
});
it.each([401, 403])("Flux contract: preflight upstream %s with ACTIVE status raises reconnect", async status => {
  useLegacyConnectorProbes();
  failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({status}) }] } };
  const before = inventoryReads;
  await call(undefined, undefined, { scheduled: true });
  expect(inventoryReads).toBeGreaterThan(before);
  expect(calls.every(c => String(c.id).startsWith("health-"))).toBe(true);
  expect(appsNeedingReconnect(cfg)[0]?.accounts).toHaveLength(2);
});
it("Flux contract: a JSON error inside MCP content is still an upstream preflight failure", async () => {
  useLegacyConnectorProbes();
  failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ status: 401, message: "Unauthorized" }) }] } };
  await call(undefined, undefined, { scheduled: true });
  expect(calls.every(c => String(c.id).startsWith("health-"))).toBe(true);
  expect(appsNeedingReconnect(cfg)[0]?.accounts).toHaveLength(2);
});
it("Flux contract: an unattributed multi-app tool error still refreshes account statuses", async () => {
  accounts.github = [{ id: "g", status: "ACTIVE" }];
  accounts.gmail![0]!.status = "EXPIRED";
  failure = { result: { isError: true, content: [{ type: "text", text: "One tool failed" }] } };
  const before = inventoryReads;
  await relayConnectedAppCall(cfg, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [
    { tool_slug: "GMAIL_FETCH_EMAILS", account: "work", arguments: {} }, { tool_slug: "GITHUB_GET_AN_ISSUE", account: "g", arguments: {} },
  ] } } }, undefined, undefined, { botId: "fixture" });
  expect(inventoryReads).toBeGreaterThan(before);
  expect(appsNeedingReconnect(cfg).map(a => a.accounts)).toEqual([[{ id: "a", alias: "work" }]]);
});
it("R2 reconnect guard blocks A but lets healthy B work without clearing A", async () => {
  failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({status:401}) }] } };
  await call();
  failure = undefined;
  await call();
  expect(calls).toHaveLength(1);
  const healthy = await call(undefined, "home");
  expect(calls).toHaveLength(2);
  expect(new TextDecoder().decode(healthy.bytes)).not.toContain('"isError":true');
  expect(appsNeedingReconnect(cfg)[0]?.accounts).toEqual([{ id: "a", alias: "work" }]);
});

it("Flux contract: prose-only upstream failure with ACTIVE never establishes authentication", async () => {
  failure = { result: { isError: true, content: [{ type: "text", text: "Upstream HTTP 401" }] } };
  await call(undefined, undefined, { scheduled: true });
  expect(appsNeedingReconnect(cfg)).toEqual([]);
  expect(calls.some(c => !String(c.id).startsWith("health-"))).toBe(true);
});
// Live UI report (1.0.20): the reconnect line named HighLevel by the catalog's spelling.
// CHANGED (MAIN 12:40Z, Sean 1.0.20, Murage's own HighLevel removed): HighLevel never asks to sign in again, not even
// after a real 401 on a HighLevel call (connector-reconnect-highlevel-1020.test.ts HL3 and HLN1 hold that rule), so
// there is no HighLevel line to name. The call itself still went out and failed.
it("R2 a refused HighLevel call puts no HighLevel line in the reconnect list", async () => {
  accounts = { highlevel: [{ id: "a", alias: "work", status: "ACTIVE" }] };
  await connectedInventory(cfg, { force: true, fresh: true });
  failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ status: 401 }) }] } };
  await call("HIGHLEVEL_SEARCH_CONTACTS", "work");
  expect(calls.some(c => !String(c.id).startsWith("health-"))).toBe(true);
  expect(appsNeedingReconnect(cfg)).toEqual([]);
});

it("a renewed Gmail call refused for scope leaves the next read available", async () => {
  const { setBrokerEventSink } = await import("./composio.ts");
  const send = (token: string) => applyManagedBrokerMessage({
    type: "murage:managed-composio", access: null, fluxBrokerUrl: base, fluxAccess: { url: base, token }, fluxOwner: "a".repeat(16),
  });
  send("c".repeat(64));
  await primeBrokerReadiness();
  await connectedInventory(cfg, { force: true, fresh: true });
  mcpStatus = 401;
  failure = { code: "token_revoked", dispatched: false };
  setBrokerEventSink(event => {
    if (event.type !== "murage:flux-composio-token-rejected") return;
    mcpStatus = 200;
    failure = { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ status: 403, error: "insufficient_scope" }) }] } };
    setImmediate(() => send("d".repeat(64)));
  });
  try {
    const refused = await call();
    const incidents = appsNeedingReconnect(cfg);
    failure = undefined;
    const next = await call();
    expect([calls.map(c => c.id), new TextDecoder().decode(refused.bytes), incidents, new TextDecoder().decode(next.bytes)]).toEqual([
      [id - 1, id - 1, id], expect.stringContaining("insufficient_scope"), [], expect.stringContaining('"ok"'),
    ]);
  } finally { setBrokerEventSink(null); }
});
