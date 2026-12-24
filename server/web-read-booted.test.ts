import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { providerStub, SEARCH_PROVIDER } from "./testing/web-read-provider-stub.ts";

// Booted-server witnesses for card-free web reads (1.0.24 row 62, design r3.1 A1/A3). The page is served by a loopback site that the
// verification server reaches through the guard's test seam (server/web-read-test-seam.ts: a made-up host that resolves to a public
// stand-in and is dialled to this site); the search reply is the seam's fixed rows. Everything else is the production route.
// The search provider is stubbed at its one address too (testing/web-read-provider-stub.ts), so on a tree with no seam the search
// still answers with these rows, without ids, and each row then fails at the missing id (the feature), not at the search.
const HOST = "pages.example.test";
let fixture: VerificationServer, site: Server, owner: Record<string, string>, token: string, bot: { id: string; threadId: string };
let baseline: string[] = [];
let hits = 0, arrived: () => void = () => {}, gate: Promise<void> = Promise.resolve(), open: () => void = () => {};
const api = async (path: string, body: unknown, auth = owner, method = "POST") => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const internal = (path: string, extra: Record<string, unknown>) => api(path, { fromBotId: bot.id, fromThreadId: bot.threadId, ...extra }, { authorization: `Bearer ${token}` });
const configure = (patch: Record<string, unknown>) => api("/api/config", { webSearch: patch }, owner, "PATCH");
const rearm = () => { gate = new Promise<void>(done => { open = done; }); };
const search = async () => {
  const reply = await internal("/api/internal/web-search", { query: "sales page" });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return reply.body.results as { url: string; result_id?: string }[];
};

beforeAll(async () => {
  site = createServer((_req, res) => {
    hits++; res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.write("<html><body><p>first half of the page ");
    arrived();
    void gate.then(() => res.end("second half THE_END</p></body></html>"));
  });
  await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
  const port = (site.address() as { port: number }).port;
  const rows = [{ title: "Sales", url: `http://${HOST}/sales`, snippet: "A sales page" }, { title: "More", url: `http://${HOST}/more`, snippet: "Another page" }, { title: "Third", url: `http://${HOST}/third`, snippet: "A third page" }, { title: "Fourth", url: `http://${HOST}/fourth`, snippet: "A fourth page" }];
  try { fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test", MURAGE_TEST_WEB_READ: JSON.stringify({ host: HOST, port, rows }) }, instrumentationSource: providerStub(rows) }); }
  catch (error) {
    const log = /see (\S+\.log)/.exec(String(error))?.[1];
    throw new Error(`${error}\n${log ? readFileSync(log, "utf8").slice(-2500) : ""}`);
  }
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  // 1.0.25: an owner-created bot starts at Full access unless the owner chose a level; these rows mint ids, which Full access never does
  expect((await api("/api/config", { newBots: { permissionLevel: "ask" } }, owner, "PATCH")).status).toBe(200);
  // W22b baseline: the key set of config.json before any search, read, toggle or turn of this file's flows has run
  expect((await configure({ provider: SEARCH_PROVIDER })).status).toBe(200);
  baseline = keys(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8"))).sort();
  bot = (await api("/api/bots", { name: "Web read booted fixture" })).body.bot;
  expect((await api(`/api/bots/${bot.id}/messages`, { text: "__fixture_hold_authority__", threadId: bot.threadId })).status).toBe(202);
  await vi.waitFor(() => {
    try {
      token = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))).mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN;
      expect(token).toBeTruthy();
    } catch { throw new Error("Waiting for the isolated fixture turn."); }
  }, { timeout: 45_000 });
}, 150_000);
afterAll(async () => {
  open();
  if (fixture && bot) {
    await runControlMurage(["interrupt", "--bot", bot.id, "--url", fixture.info.url]);
    await runControlMurage(["wait", "--bot", bot.id, "--timeout", "30", "--url", fixture.info.url]);
  }
  await fixture?.close();
  await new Promise<void>(done => site?.close(() => done()));
}, 60_000);

it("W18 (clause 3): with page reading Off in Settings the search reply carries no result id, and On again mints them", async () => {
  expect((await configure({ provider: SEARCH_PROVIDER, readEnabled: false })).status).toBe(200);
  try {
    const rows = await search();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map(row => row.result_id), "page reading Off: no ids").toEqual(rows.map(() => undefined));
  } finally { expect((await configure({ provider: SEARCH_PROVIDER, readEnabled: true })).status).toBe(200); }
  const again = await search();
  expect(again.some(row => typeof row.result_id === "string"), "page reading On: ids are minted again").toBe(true);
}, 60_000);

it("W1b: a minted result id pages the saved page on the booted server, once, with the guarded transport", async () => {
  const id = (await search())[1]!.result_id;
  expect(id, "the booted server minted a result id for the second page").toBeTruthy();
  const before = hits;
  const answer = await internal("/api/internal/web-read", { input: { result: id } });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(answer.body.text).toContain("THE_END");
  expect(hits).toBe(before + 1);
  const again = await internal("/api/internal/web-read", { input: { result: id } });
  expect(again.body.text, "a spent id pages its saved copy").toContain("THE_END");
  expect(hits, "and never refetches").toBe(before + 1);
}, 60_000);

it("W3b: with web_read switched off for this bot, a minted result id is refused on the route, and the page is not fetched", async () => {
  const id = (await search())[3]!.result_id; // its own page, so a read on base cannot spend one the toggle rows need
  expect(id, "the booted server minted a result id").toBeTruthy();
  const before = hits;
  const toggle = (off: boolean) => api(`/api/bots/${bot.id}`, { toolOff: { tool: "web_read", off } }, owner, "PATCH");
  expect((await toggle(true)).status).toBe(200);
  try {
    const refused = await internal("/api/internal/web-read", { input: { result: id } });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe("tool-off-for-bot");
    expect(hits, "a refused read never dials the page").toBe(before);
  } finally { expect((await toggle(false)).status).toBe(200); }
}, 60_000);

// each row reads its own page: a read URL is closed in the ledger, so a second flow cannot reuse it
const toggles: [string, number, () => Promise<unknown>, () => Promise<unknown>][] = [
  ["Web search Off then On", 0, () => configure({ provider: "off" }).then(r => expect(r.status).toBe(200)), () => configure({ provider: SEARCH_PROVIDER }).then(r => expect(r.body.webSearch.readEnabled).toBe(true))],
  ["the stored Read web pages switch (webRead.enabled) Off then On", 2, () => api("/api/config", { webRead: { enabled: false } }, owner, "PATCH").then(r => expect(r.status).toBe(200)), () => api("/api/config", { webRead: { enabled: true } }, owner, "PATCH").then(r => expect(r.status).toBe(200))],
];
for (const [name, page, turnOff, turnOn] of toggles) it(`W14b: ${name} through PATCH /api/config cancels a card-free read stalled mid-body, and the id saves no document`, async () => {
  const ids = await search();
  const id = ids[page]!.result_id;
  expect(id, "the booted server minted a result id for the page").toBeTruthy();
  const stall = new Promise<void>(done => { arrived = done; });
  rearm();
  const before = hits;
  const read = internal("/api/internal/web-read", { input: { result: id } });
  const early = await Promise.race([stall.then(() => null), read.then(r => r)]);
  expect(early, "the guarded read reached the stalled page instead of being refused").toBeNull();
  expect(hits).toBe(before + 1);
  await turnOff();
  await turnOn();
  open();
  const answer = await read;
  expect(answer.status, "a read that began before Off is refused though reading is On again").not.toBe(200);
  expect(answer.body.text).toBeUndefined();
  const again = await internal("/api/internal/web-read", { input: { result: id } });
  expect(again.status).not.toBe(200);
  expect(hits).toBe(before + 1);
}, 60_000);

const keys = (value: unknown): string[] => value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v).map(x => `${k}.${x}`)]) : [];
// The strict webSearch section of the v1.0.20 release (183ec9be4b server/config.ts:375): a key it does not know fails the whole config load,
// so a rollback to 1.0.20 after a flow that persisted one would lose the owner's settings.
const optionalText = z.string().optional();
const WEB_SEARCH_V1020 = z.object({ provider: z.enum(["engine", "auto", "flux", "tavily", "exa", "firecrawl", "off"]).optional(), tavilyApiKey: optionalText, exaApiKey: optionalText, firecrawlApiKey: optionalText }).strict().optional();
it("W22b: the booted flow and the Off/On toggles write no new key into config.json, and the file still parses under the v1.0.20 webSearch schema", async () => {
  const file = join(fixture.info.dataDir, "config.json");
  expect((await configure({ provider: SEARCH_PROVIDER })).status).toBe(200);
  await search();
  expect((await configure({ provider: "off" })).status).toBe(200);
  expect((await configure({ provider: SEARCH_PROVIDER })).status).toBe(200);
  await new Promise(done => setTimeout(done, 400));  // a late write of the epoch into the file would land here
  const written = JSON.parse(readFileSync(file, "utf8"));
  const settingsBit = (all: string[]) => all.filter(key => key !== "webSearch.readEnabled" && key !== "webRead" && key !== "webRead.enabled");  // the Settings lane's stored bit (webRead.enabled, which v1.0.20 strips), judged below
  expect(settingsBit(keys(written).sort()), "every flow of this file (W18, W1b, W14b and this one) left the pre-flow key set").toEqual(settingsBit(baseline));
  // `readEnabled` is the stored page-reading bit of the Settings lane (settings-truth, sv10-tools-rb1124), not a key this row adds; its own
  // rollback is that lane's. Every OTHER key N1 could add (an epoch, a ledger hint) must be one 1.0.20 knows.
  const { readEnabled: _settingsBit, ...rest } = written.webSearch ?? {};
  const parsed = WEB_SEARCH_V1020.safeParse(rest);
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
}, 60_000);
