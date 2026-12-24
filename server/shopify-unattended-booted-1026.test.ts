// Owners: this file owns the booted H23 S1 witness (q1026-smallfixes); server/index.ts owns the connectors route, server/composio.ts the relay.
// H23 (LEDGER-1026, Sean 11-12 shopify-parked): an unattended turn sends a Shopify REST action like any other app's action. Before H23 the
// connectors route (POST /api/internal/connectors/mcp) told the relay the turn was unattended and the relay refused Shopify's REST
// actions (GraphQL only). Here a booted server/index.ts, which believes it runs under the desktop (a private-port shim; this test plays
// the desktop and the broker), runs a held turn started by a routine run (an unattended start the route used to read) and an attended
// control; the engine's own connector token then calls the route, and the broker must receive the REST action. A webhook turn is not a
// row: the route refuses its token before any app rule (401 "internal turn owner is unavailable"), with or without H23.
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const shim = `let held; process.parentPort = { on(name, fn) { if (name === "message") process.on("message", data => fn({ data })); },
  postMessage(message) { if (message?.type === "murage:desktop-secret") held = message.secret; process.send(message); } };
process.on("message", message => { if (message?.type === "test:secret") process.send({ type: "test:secret-reply", secret: held }); });\n`;
let fixture: VerificationServer, broker: Server, brokerUrl = "", owner: Record<string, string>, model = "";
let toolCalls: string[] = [];
const tell = (message: Record<string, unknown>) => { fixture.child.send(message); };
const askSecret = () => new Promise<string>(done => { const once = (message: Record<string, unknown>) => { if (message.type === "test:secret-reply") { fixture.child.off("message", once); done(String(message.secret)); } }; fixture.child.on("message", once); tell({ type: "test:secret" }); });
const watch = () => { fixture.child.on("message", (message: Record<string, unknown>) => {
  if (message.type === "murage:connected-apps-admission-hello") tell({ type: "murage:connected-apps-admission-generation", generation: "g1" });
  if (message.type === "murage:connected-apps-admission-request" && typeof message.url === "string") tell({ type: "murage:connected-apps-admission-permit", generation: "g1", requestId: message.requestId });
  if (message.type === "murage:connected-apps-admission-receipt") tell({ type: "murage:connected-apps-admission-result", generation: "g1", requestId: message.requestId, outcome: "completed", reason: "ok", attempted: true });
}); };
const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = owner) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await response.text();
  let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, body: parsed };
};
// The broker: ready, Shopify and Gmail connected (one active account each); every tool call is answered as done and recorded by name.
beforeAll(async () => {
  broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.includes("/v1/connectors/connected")) return void res.end(JSON.stringify({ services: {
      shopify: { connected: true, status: "ACTIVE", accounts: [{ id: "S1", alias: "shop", status: "ACTIVE" }] },
      gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "G1", alias: "mail", status: "ACTIVE" }] } } }));
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      let body: any = null; try { body = JSON.parse(raw); } catch { /* not a tool call */ }
      if (body?.method === "tools/call") {
        toolCalls.push(String(body.params?.name));
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError: false, content: [{ type: "text", text: JSON.stringify({ successful: true, data: { orders: [] } }) }] } }));
      }
      res.statusCode = 404; res.end("{}");
    });
  });
  await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
  brokerUrl = `http://127.0.0.1:${(broker.address() as { port: number }).port}/composio`;
  fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test" }, instrumentationSource: shim });
  await fixture.restart();
  watch();
  const secret = await askSecret();
  owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  tell({ type: "murage:managed-composio", access: null, fluxBrokerUrl: brokerUrl, fluxAccess: { url: brokerUrl, token: "c".repeat(64) }, fluxOwner: null,
    legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null });
  // IPC messages are handled in order and the managed-broker handler is synchronous, so this reply means the broker is set.
  await askSecret();
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 150_000);
afterAll(async () => { await fixture?.close(); await new Promise<void>(resolve => broker?.close(() => resolve())); }, 60_000);

const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
let n = 0;
/** A bot with connected apps on; `start` begins a held turn whose prompt carries the tag. Returns the connector token that turn was given. */
async function heldTurn(start: (bot: any, prompt: string) => Promise<void>) {
  const created = await api("POST", "/api/bots", { name: `Shop fixture ${++n}`, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "off", composio: true })).status).toBe(200);
  rmSync(fixture.fixtureDumpPath, { force: true });
  const tag = `h23-booted-${n}`;
  await start(bot, `__fixture_hold_authority__ ${tag}`);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 60_000 }).toContain(tag);
  const token = dump()?.mcpConfig?.mcpServers?.murage_connectors?.env?.MURAGE_CONNECTORS_TOKEN as string | undefined;
  expect(token, "the held turn mounts the connectors proxy with its token").toBeTruthy();
  return { bot, headers: { authorization: `Bearer ${token}` } };
}
const STARTS: Record<string, (bot: any, prompt: string) => Promise<void>> = {
  "a routine run": async (bot, prompt) => {
    const routine = await api("POST", "/api/routines", { botId: bot.id, name: "Orders check", prompt, schedule: { type: "once", at: Date.now() + 3_600_000 } });
    expect(routine.status, JSON.stringify(routine.body)).toBeLessThan(300);
    expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).status).toBeLessThan(300);
  },
  "the owner (attended control)": async (bot, prompt) => {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: prompt })).status).toBe(202);
  },
};

it.each(Object.keys(STARTS))("H23-S1 booted: a turn started by %s sends a Shopify REST action through POST /api/internal/connectors/mcp", async (label) => {
  const { bot, headers } = await heldTurn(STARTS[label]!);
  toolCalls = [];
  const answer = await api("POST", "/api/internal/connectors/mcp",
    { jsonrpc: "2.0", id: `h23-${n}`, method: "tools/call", params: { name: "SHOPIFY_GET_ORDERS", arguments: { account: "S1" } } }, headers);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(toolCalls, `${label}: the REST action reached the app (${JSON.stringify(answer.body).slice(0, 300)})`).toContain("SHOPIFY_GET_ORDERS");
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
}, 240_000);
