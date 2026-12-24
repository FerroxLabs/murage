// q1025 S6 (SIMPLIFY row 23, #29): the owner's Refresh on a booted server. Entry point: the real GET /api/connectors/connected?force=1.
// After one 502 the owner's Refresh asks again at once; after a 429 (or any Retry-After) it still waits out the backoff.
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const PROOF = "ab".repeat(32);
const OWNER = "a".repeat(16);
const gmail = { gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-a1", alias: "alpha", status: "ACTIVE" }] } };
const notion = { notion: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-b1", alias: "beta", status: "ACTIVE" }] } };

let body: Record<string, unknown> = gmail;
let refuse: { status: number; retryAfter?: string } | null = null;
let asked = 0;
let broker: ReturnType<typeof createServer>;
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF };

beforeAll(async () => {
  broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.endsWith("/v1/connectors/connected")) {
      asked++;
      if (refuse) { res.statusCode = refuse.status; if (refuse.retryAfter) res.setHeader("retry-after", refuse.retryAfter); return void res.end("{}"); }
      return void res.end(JSON.stringify({ services: body }));
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
  const port = (broker.address() as { port: number }).port;
  const ctl = mkdtempSync(join(tmpdir(), "s6-owner-refresh-"));
  writeFileSync(join(ctl, "owner.json"), JSON.stringify({ owner: OWNER }));
  const moduleUrl = new URL("./composio.ts", import.meta.url).href;
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, instrumentationSource: `
    process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};
    process.env.MURAGE_MCP_COMMIT_TOKEN = ${JSON.stringify(PROOF)};
    const { primeBrokerReadiness, noteConnectorUse } = await import(${JSON.stringify(moduleUrl)});
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/composio";
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("c".repeat(64))};
    process.env.MURAGE_FLUX_COMPOSIO_OWNER = ${JSON.stringify(OWNER)};
    await primeBrokerReadiness();
    noteConnectorUse();
  ` });
}, 180_000);

afterAll(async () => {
  await fixture?.close();
  await new Promise<void>(resolve => broker?.close(() => resolve()));
});

const route = async (query = "") => {
  const response = await fetch(`${fixture.info.url}/api/connectors/connected${query}`, { headers });
  return { status: response.status, json: await response.json().catch(() => ({})) as any };
};
const settled = async (query: string) => {
  const deadline = Date.now() + 8_000;
  let last = await route(query);
  while (last.json.revalidating === true && Date.now() < deadline) { await new Promise(r => setTimeout(r, 200)); last = await route(query); }
  return last;
};
const names = (answer: { json: any }) => Object.keys(answer.json.services ?? {});

/** GUARD: a 429 is the service's own limit: even the owner's Refresh waits it out. */
async function limitHolds(limit: { status: number; retryAfter?: string }, remembered: string[], fresh: Record<string, unknown>) {
  refuse = limit;
  await route("?force=1&click=1");
  refuse = null; body = fresh;
  const held = asked;
  const waiting = await settled("?force=1&click=1");
  expect(names(waiting)).toEqual(remembered); // the remembered list stays
  expect(asked).toBe(held); // no new ask went out
}

it("S6-W1: the owner's Refresh after one 502 returns the fresh apps; after a 429 it still waits (GUARD)", async () => {
  refuse = null; body = gmail;
  expect(names(await settled(""))).toEqual(["gmail"]);

  // one 502 opens the upstream backoff
  refuse = { status: 502 };
  await route("?force=1&click=1");
  expect(asked).toBeGreaterThan(0);

  // the service is back with a new app. An automatic reload (?force=1 without a click) still waits out the backoff
  refuse = null; body = notion;
  const automatic = asked;
  expect(names(await settled("?force=1"))).toEqual(["gmail"]);
  expect(asked).toBe(automatic);

  // the owner clicks Refresh
  const before = asked;
  const refreshed = await settled("?force=1&click=1");
  expect(asked).toBeGreaterThan(before);
  expect(names(refreshed)).toEqual(["notion"]); // base: the remembered gmail list, held for the backoff

  await limitHolds({ status: 429 }, ["notion"], gmail);
});
