// q1025-cut9 (fd-deleteaudit-1025 row 9, MAIN-RULING SWARM 12-07): a real call is its own health check. A /health probe
// that fails on a flaky home link (here: every /health connection is reset) must not mark the owner's connected apps as
// unreachable or keep their apps from loading while the broker's real calls answer.
// Entry points: a booted server's real GET /api/connectors/catalog and GET /api/connectors/connected?force=1; the fake Flux
// broker is a local HTTP server.
import { createServer } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const PROOF = "ab".repeat(32);
const gmail = { gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-a1", alias: "alpha", status: "ACTIVE" }] } };
const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF };

let health = 0, inventoryAsked = 0;
let broker: ReturnType<typeof createServer>;
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

beforeAll(async () => {
  broker = createServer((req, res) => {
    if (req.url?.endsWith("/health")) { health++; return void req.socket.destroy(); }
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/v1/connectors/connected")) { inventoryAsked++; return void res.end(JSON.stringify({ services: gmail })); }
    res.end("{}");
  });
  await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
  const port = (broker.address() as { port: number }).port;
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, instrumentationSource: `
    process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};
    process.env.MURAGE_MCP_COMMIT_TOKEN = ${JSON.stringify(PROOF)};
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/composio";
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("c".repeat(64))};
    process.env.MURAGE_FLUX_COMPOSIO_OWNER = ${JSON.stringify("a".repeat(16))};
  ` });
}, 180_000);

afterAll(async () => {
  await fixture?.close();
  await new Promise<void>(resolve => broker?.close(() => resolve()));
});

const get = async (path: string) => {
  const response = await fetch(`${fixture.info.url}${path}`, { headers });
  return { status: response.status, json: await response.json().catch(() => ({})) as any };
};

it("CUT9-W1: a /health that fails on a flaky link leaves connected apps reachable and loading while real calls answer", async () => {
  const catalog = await get("/api/connectors/catalog");
  expect(catalog.status).toBe(200);
  expect(catalog.json.configured).toBe(true); // base: false, the panel's "Connected apps are unreachable"

  const before = inventoryAsked;
  const connected = await get("/api/connectors/connected?force=1");
  expect(connected.status).toBe(200);
  expect(Object.keys(connected.json.services ?? {})).toEqual(["gmail"]); // base: {}, the real call is never made
  expect(inventoryAsked).toBeGreaterThan(before);
}, 120_000);
