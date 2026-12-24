// Owners: this file owns the booted card and incident witnesses; server/index.ts owns the route flags, server/composio.ts the ask.
// GitHub #29, the two sides the first booted file could not reach, on the real entry points of a booted server/index.ts that
// believes it runs under the desktop (a private-port shim; this test plays the desktop):
//  - a bot's connect-app card (/api/internal/connectors/request) and access card (/api/internal/access-request), called with a
//    connector token a held turn was really given, while the desktop holds no token: neither may ask the desktop to mint;
//  - the owner's incident Reconnect click (POST /api/connector-incidents/<id>) on a seeded incident: it asks once.
import { UNCONNECTED_REQUEST_REFUSAL } from "./connected-highlevel.ts";
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const shim = `let held; process.parentPort = { on(name, fn) { if (name === "message") process.on("message", data => fn({ data })); },
  postMessage(message) { if (message?.type === "murage:desktop-secret") held = message.secret; process.send(message); } };
process.on("message", message => { if (message?.type === "test:secret") process.send({ type: "test:secret-reply", secret: held }); });\n`;
let fixture: VerificationServer, broker: Server, brokerUrl = "", owner: Record<string, string>, model = "";
let sent: Array<Record<string, unknown>> = [];
const asks = () => sent.filter(message => message.type === "murage:connected-apps-admission-request" && message.operation === "mint-missing");
const tell = (message: Record<string, unknown>) => { fixture.child.send(message); };
const watch = () => { fixture.child.on("message", (message: Record<string, unknown>) => {
  sent.push(message);
  if (message.type === "murage:connected-apps-admission-hello") tell({ type: "murage:connected-apps-admission-generation", generation: "g1" });
  if (message.type === "murage:connected-apps-admission-request" && message.operation === "mint-missing") {
    tell({ type: "murage:connected-apps-admission-result", generation: "g1", requestId: message.requestId, outcome: "failed", reason: "credential_recovery_failed", attempted: true, reconnected: false });
  }
  // Every broker call asks the desktop for a permit and reports a receipt: this desktop permits and completes them all.
  if (message.type === "murage:connected-apps-admission-request" && typeof message.url === "string") tell({ type: "murage:connected-apps-admission-permit", generation: "g1", requestId: message.requestId });
  if (message.type === "murage:connected-apps-admission-receipt") tell({ type: "murage:connected-apps-admission-result", generation: "g1", requestId: message.requestId, outcome: "completed", reason: "ok", attempted: true });
}); };
const managed = (held: boolean) => tell({ type: "murage:managed-composio", access: null, fluxBrokerUrl: brokerUrl,
  fluxAccess: held ? { url: brokerUrl, token: "c".repeat(64) } : null, fluxOwner: null, legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null });
// The install an incident outlives a missing Flux token on: the older Worker identity is still live (it names the owner), Flux is on, and no Flux token is held.
const legacyIdentity = (fluxOn: boolean) => tell({ type: "murage:managed-composio", access: { url: brokerUrl, token: "d".repeat(64) }, fluxBrokerUrl: fluxOn ? brokerUrl : "",
  fluxAccess: null, fluxOwner: null, legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null });
const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = owner) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, body: parsed };
};
// The broker: ready, and one expired Gmail account (the incident the owner then reconnects).
beforeAll(async () => {
  broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.includes("/v1/connectors/connected")) return void res.end(JSON.stringify({ services: { gmail: { connected: false, status: "EXPIRED", accounts: [{ id: "acct1", alias: "work", status: "EXPIRED" }] } } }));
    if (req.url?.endsWith("/authorize")) return void res.end(JSON.stringify({ url: "https://backend.composio.dev/auth/fixture" }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
  brokerUrl = `http://127.0.0.1:${(broker.address() as { port: number }).port}/composio`;
  fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test" }, instrumentationSource: shim });
}, 150_000);
afterAll(async () => { await fixture?.close(); await new Promise<void>(resolve => broker?.close(() => resolve())); }, 60_000);

/** A fresh server, a desktop that holds a token, and the owner's headers. */
const boot = async () => {
  await fixture.restart();
  sent = [];
  watch();
  const secret = await new Promise<string>(done => { const once = (message: Record<string, unknown>) => { if (message.type === "test:secret-reply") { fixture.child.off("message", once); done(String(message.secret)); } }; fixture.child.on("message", once); tell({ type: "test:secret" }); });
  owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  managed(true);
  await new Promise(done => setTimeout(done, 500));
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
/** A held turn on a bot with connected apps on; returns the connector token the engine was handed. */
const heldTurn = async () => {
  const created = await api("POST", "/api/bots", { name: "Cards fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "off", composio: true })).status).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ cards-gh29b" })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 30_000 }).toContain("cards-gh29b");
  const token = dump()?.mcpConfig?.mcpServers?.murage_connectors?.env?.MURAGE_CONNECTORS_TOKEN as string | undefined;
  expect(token, "the held turn mounts the connectors proxy with its token").toBeTruthy();
  const comms = dump()?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string | undefined;
  return { bot, headers: { authorization: `Bearer ${token}` }, agents: { authorization: `Bearer ${comms}` }, hasAgents: Boolean(comms) };
};

// GUARD rows (10, 11, 13): "never asks" is a negative property the base never broke (it never minted from these callers), so the card
// assertion is green on the base by design and is proven by its mutant (add the flag: RED at that assertion). What is RED on the base
// is the control that follows each one: an owner route on the same server does ask the desktop to mint (the #29 fix itself).
it("GUARD-GH29B-10 booted: a bot's connect-app card never asks the desktop to mint (turn token, no desktop token), an owner route still does", async () => {
  await boot();
  const { bot, headers } = await heldTurn();
  managed(false);
  await new Promise(done => setTimeout(done, 500));
  sent = [];
  const card = await api("POST", "/api/internal/connectors/request", { resumeKey: "gh29b-card-1", items: [{ slug: "gmail" }] }, headers);
  // MAIN-RULING :13600 (q1026-connectors): with no broker token the inventory is unknown, so gmail counts as not connected and the
  // request is refused before any card; the inventory reads the refusal makes (one forced) must not ask the desktop to mint either.
  expect(card.status, JSON.stringify(card.body)).toBe(403);
  expect(card.body).toEqual({ error: UNCONNECTED_REQUEST_REFUSAL });
  expect(asks(), "bot connect-app card").toHaveLength(0);
  await api("GET", "/api/connectors/catalog");                      // control: the desktop is reachable and an owner route asks
  expect(asks(), "owner catalog after the card").toHaveLength(1);
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
}, 180_000);

it("GUARD-GH29B-11 booted: a bot's access request never asks the desktop to mint (turn token, no desktop token)", async () => {
  await boot();
  const { bot, agents, hasAgents } = await heldTurn();
  expect(hasAgents, "the held turn mounts the agents proxy with its token").toBe(true);
  const peer = (await api("POST", "/api/bots", { name: "Access peer", modelSelection: { instanceId: "verification", model } })).body.bot;
  managed(false);
  await new Promise(done => setTimeout(done, 500));
  sent = [];
  const access = await api("POST", "/api/internal/access-request", { targetBotId: peer.id }, agents);
  expect(JSON.stringify(access.body), `status ${access.status}: the route was reached`).not.toMatch(/capability cannot access|no such route|Bot not found/);
  expect(asks(), "bot access request").toHaveLength(0);
  await api("GET", "/api/connectors/catalog");
  expect(asks(), "owner catalog after the access request").toHaveLength(1);
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
}, 180_000);

it("GH29B-12 booted: the owner's incident Reconnect click asks the desktop to mint, once", async () => {
  await boot();
  await api("POST", "/api/bots", { name: "Incident fixture" });
  legacyIdentity(false);                                              // the Worker identity alone: no Flux, so no mint is asked while the incident is seeded
  await new Promise(done => setTimeout(done, 500));
  const seen = await api("GET", "/api/connectors/connected?force=1");   // the expired account opens the incident
  expect(seen.status, JSON.stringify(seen.body)).toBe(200);
  const incident = (await api("GET", "/api/connectors/needs-reconnect")).body.apps?.[0];
  expect(incident?.incidentId, "the incident was seeded").toBeTruthy();
  legacyIdentity(true);                                               // Flux is turned on and holds no token
  await new Promise(done => setTimeout(done, 500));
  sent = [];
  const click = await api("POST", `/api/connector-incidents/${incident.incidentId}`, { accountId: "acct1", alias: "work" });
  expect(JSON.stringify(click.body), "the incident route answered").not.toContain("no such route");
  expect(asks(), `incident Reconnect: status ${click.status}`).toHaveLength(1);
  await api("POST", `/api/connector-incidents/${incident.incidentId}`, { accountId: "acct1", alias: "work" });
  expect(asks()).toHaveLength(1);                                     // the one-a-minute gap holds on this route too
}, 180_000);

it("GUARD-GH29B-13 booted: the owner's access page, read from the remembered list, never asks the desktop to mint", async () => {
  await boot();
  const bot = (await api("POST", "/api/bots", { name: "Access page fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  legacyIdentity(false);                                              // the Worker identity names the owner, with no Flux: no mint is asked while the list is read
  await new Promise(done => setTimeout(done, 500));
  expect((await api("GET", "/api/connectors/connected?force=1")).status).toBe(200);   // the broker's list is now remembered for that owner
  legacyIdentity(true);                                               // Flux is turned on and holds no token; the same owner keeps its remembered list
  await new Promise(done => setTimeout(done, 500));
  sent = [];
  const page = await api("GET", `/api/bots/${bot.id}/access`);
  expect(page.status, JSON.stringify(page.body)).toBe(200);
  await new Promise(done => setTimeout(done, 1000));                  // the remembered read primes in the background
  expect(asks(), "owner access page (remembered list)").toHaveLength(0);
  await api("GET", "/api/connectors/catalog");
  expect(asks(), "owner catalog after the access page").toHaveLength(1);
}, 180_000);
