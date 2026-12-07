// q1025-connlost H1 (MAIN-INPUT 12-03 :14200/:14217, GitHub #29): on a slow home link (2-5 s per request, with jitter) the
// readiness probe's /health times out while real broker calls still answer. Connected apps must not read as unreachable
// (the panel's catalog route `configured`), must not show a "retry at" hold, and the owner's apps must still load.
// Entry points: a booted server's real GET /api/connectors/catalog and GET /api/connectors/connected?force=1; the fake Flux
// broker is a local HTTP server that delays every answer. No timeout is changed: /health answers after 4.2-5.0 s, past
// the probe's own 4 s, and every data call answers after 2.0-3.5 s, inside its own deadline. Two links: one whose /health
// headers arrive late ("headers"), one whose 200 headers arrive at once and whose body then stalls past 4 s ("body",
// MAIN-RULING 12-03 :14299, composio.ts:684: readiness is 2xx headers received).
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const PROOF = "ab".repeat(32);
const OWNER = "a".repeat(16);
const gmail = { gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-a1", alias: "alpha", status: "ACTIVE" }] } };
const healthDelays = [4_300, 4_800, 4_200, 5_000, 4_500];
const dataDelays = [2_000, 3_500, 2_600, 3_100, 2_300];

const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF };

describe.each(["headers", "body"])("slow link, /health %s late", stall => {
  let health = 0, data = 0, inventoryAsked = 0;
  let broker: ReturnType<typeof createServer>;
  let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

  beforeAll(async () => {
    broker = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      const answer = (body: unknown) => { if (!res.destroyed) res.end(JSON.stringify(body)); };
      if (req.url?.endsWith("/health")) {
        // The body link starts warm: its first answer (the server's start) is whole and quick. The headers link is slow from the
        // start (cold), because on base a later attempt that meets our own hold keeps an older ready answer by timing luck.
        const n = health++;
        const delay = n === 0 && stall === "body" ? 0 : healthDelays[n % healthDelays.length];
        if (stall === "body") { res.writeHead(200); res.flushHeaders(); }
        return void setTimeout(() => answer({ ready: true }), delay);
      }
      const delay = dataDelays[data++ % dataDelays.length];
      if (req.url?.endsWith("/v1/connectors/connected")) { inventoryAsked++; return void setTimeout(() => answer({ services: gmail }), delay); }
      setTimeout(() => answer({}), delay);
    });
    await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
    const port = (broker.address() as { port: number }).port;
    const moduleUrl = (name: string) => JSON.stringify(new URL(name, import.meta.url).href);
    fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, instrumentationSource: `
      process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};
      process.env.MURAGE_MCP_COMMIT_TOKEN = ${JSON.stringify(PROOF)};
      const { primeBrokerReadiness, noteConnectorUse } = await import(${moduleUrl("./composio.ts")});
      const { composioAdmissionStatus } = await import(${moduleUrl("./composio-lifecycle.ts")});
      const { setBackoffRandomForTests } = await import(${moduleUrl("./upstream-backoff.ts")});
      process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/composio";
      process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("c".repeat(64))};
      process.env.MURAGE_FLUX_COMPOSIO_OWNER = ${JSON.stringify(OWNER)};
      // Shortest jitter (each hold is half its nominal length), so the three probe attempts end within a minute.
      setBackoffRandomForTests(() => 0);
      // The admission authority starts on the real clock. The start's answer below is then recorded as six minutes old,
      // past its five-minute life: the state of an app that has been open for a while. The next reader probes again.
      composioAdmissionStatus();
      const realNow = Date.now;
      Date.now = () => realNow() - 6 * 60_000;
      try { await primeBrokerReadiness(); } finally { Date.now = realNow; }
      noteConnectorUse();
    ` });
  }, 180_000);

  afterAll(async () => {
    if (process.env.W_SERVER_LOG && fixture) writeFileSync(process.env.W_SERVER_LOG, readFileSync(fixture.info.logPath));
    await fixture?.close();
    await new Promise<void>(resolve => broker?.close(() => resolve()));
  });

  const get = async (path: string) => {
    const response = await fetch(`${fixture.info.url}${path}`, { headers });
    return { status: response.status, json: await response.json().catch(() => ({})) as any };
  };

  it("H1-W1: a /health that times out on a slow link leaves connected apps reachable, unheld and loading while real calls answer", async () => {
    const atStart = health;
    expect(atStart).toBeGreaterThanOrEqual(1); // the start's own /health

    // The panel opens: its catalog route waits on the readiness probe, whose three /health attempts all time out.
    const catalog = await get("/api/connectors/catalog");
    expect(catalog.status).toBe(200);
    expect(health).toBeGreaterThan(atStart); // slow attempts after the start
    expect(catalog.json.configured).toBe(true); // base: false, the panel's "Connected apps are unreachable"
    expect(catalog.json.admission?.retryAt).toBeUndefined(); // base: the probe's hold shows as "retry at" on the panel
    // A late body after 200 headers is ready (MAIN-RULING 12-03 :14299); late headers are a timeout, logged.
    if (stall === "headers") expect(readFileSync(fixture.info.logPath, "utf8")).toContain("connected apps: unreachable (readiness probe): TimeoutError");

    // The owner's apps load from a real broker call (2-3.5 s), not held behind the probe.
    const before = inventoryAsked;
    const connected = await get("/api/connectors/connected?force=1");
    expect(connected.status).toBe(200);
    expect(Object.keys(connected.json.services ?? {})).toEqual(["gmail"]); // base: {} (unreachable, or held 503 "waiting to retry")
    expect(inventoryAsked).toBeGreaterThan(before);
  }, 240_000);
});
