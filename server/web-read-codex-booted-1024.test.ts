import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// Codex Ask and Auto witnesses of card-free web reads (1.0.24 row 62, design r3 W1/W2a/W3, r3.1 A3). A booted server, a real Codex
// driver over the fake app-server, the production decision path (handleDecisionRequest: decide, deliverRequest, refresh), the real agents
// MCP mount and the real /api/internal/web-search and /web-read routes. The fake searches through its mount first (as a model does),
// then asks about its pick, and an accepted ask RUNS the call through the mount (FAKE_CODEX_MCP_DISPATCH). The only seam is the guard's
// loopback dial for one made-up host (server/web-read-test-seam.ts). The owner never accepted the No limits terms on this fresh server.
const FAKE_CODEX = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-codex-app-server.ts");
const HOST = "pages.example.test";
const scratch = mkdtempSync(join(tmpdir(), "web-read-codex-"));
let fixture: VerificationServer, site: Server, other: Server, owner: Record<string, string>;
let hits = 0, otherHits = 0, port = 0, otherPort = 0;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...owner, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as any };
};
const DUMP = (name: string) => join(scratch, `${name}.json`);
const TRACE = join(scratch, "ledger-trace.ndjson"), LEDGER_MODULE = join(dirname(fileURLToPath(import.meta.url)), "web-results.ts");
type Traced = { event: "minted" | "spend" | "finished"; generation: string; ledger: { fetches: number; minted: number; searches: number; closed: string[]; results: Record<string, { url: string; state: string; handle?: string }> } | null };
const traced = (): Traced[] => existsSync(TRACE) ? readFileSync(TRACE, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const ENGINES: Record<string, { pick: "result" | "url"; index: number; follow?: boolean; reask?: number }> = {
  reaskResult: { pick: "result", index: 0, reask: 3 },
  searchResult: { pick: "result", index: 1 },
  autoResult: { pick: "result", index: 0 },
  searchUrl: { pick: "url", index: 1 },
  loopbackUrl: { pick: "url", index: 2, follow: true },
};

beforeAll(async () => {
  chmodSync(FAKE_CODEX, 0o755);
  site = createServer((_req, res) => { hits++; res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end("<html><body><p>the page PAGE_BODY_OK</p></body></html>"); });
  other = createServer((_req, res) => { otherHits++; res.writeHead(200, { "content-type": "text/html" }); res.end("<html><body>loopback LOOPBACK_BODY</body></html>"); });
  await new Promise<void>(done => site.listen(0, "127.0.0.1", done));
  await new Promise<void>(done => other.listen(0, "127.0.0.1", done));
  port = (site.address() as { port: number }).port;
  otherPort = (other.address() as { port: number }).port;
  const rows = [{ title: "Sales", url: `http://${HOST}/sales`, snippet: "A sales page" }, { title: "More", url: `http://${HOST}/more`, snippet: "Another page" },
    { title: "Local", url: `http://localhost:${otherPort}/p`, snippet: "A local page" }];
  const engines = Object.fromEntries(Object.entries(ENGINES).map(([name, pick]) => [name, {
    driver: "codex", displayName: `Codex ${name}`, config: { cli: FAKE_CODEX, fullAuto: true },
    environment: { FAKE_CODEX_VERSION: "codex-cli 0.163.0", FAKE_CODEX_MODE: "mcp-elicitation", FAKE_CODEX_MCP_DISPATCH: "1", FAKE_CODEX_MCP_SERVER: "agents", FAKE_CODEX_MCP_TOOL: "web_read", FAKE_CODEX_NO_WEB_SEARCH: "1",
      FAKE_CODEX_SEARCH_FIRST: JSON.stringify({ query: "sales page", pick: pick.pick, index: pick.index }), ...(pick.follow ? { FAKE_CODEX_FOLLOW_RESULT: "1" } : {}),
      ...(pick.reask ? { FAKE_CODEX_REASK: String(pick.reask), FAKE_CODEX_CALL_AGAIN: "1" } : {}), FAKE_CODEX_DUMP: DUMP(name) },
  }]));
  try {
    fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test", MURAGE_TEST_WEB_READ: JSON.stringify({ host: HOST, port, rows }) }, instrumentationSource: `
      process.env.FAKE_CODEX_VERSION = 'codex-cli 0.163.0';
      process.env.MURAGE_TAVILY_SEARCH_KEY = 'fixture-key';
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances=Object.assign(cfg.instances||{},${JSON.stringify(engines)});
      cfg.webSearch=Object.assign(cfg.webSearch||{},{provider:'tavily'});
      fs.writeFileSync(file,JSON.stringify(cfg));
      // The search provider's answer. A server without the web-read seam (the tree before card-free reads) asks its provider for rows;
      // this box has no egress, so the provider's one address answers with the same rows the seam serves. Nothing else is touched.
      const realFetch=globalThis.fetch;
      globalThis.fetch=(input,init)=>String(input?.url??input)==='https://api.tavily.com/search'
        ?Promise.resolve(new Response(JSON.stringify({results:${JSON.stringify(rows.map(row => ({ title: row.title, url: row.url, content: row.snippet })))}}),{status:200,headers:{'content-type':'application/json'}}))
        :realFetch(input,init);
      // The ledger recorder (W2a's deep-equal). It observes the server's own WebResults through pass-through wrappers and writes the
      // production snapshot() to a file: when a search reply's ids go live, when a spend begins, and when a spent read finishes.
      // It changes no argument and no return value; a tree with no ledger module records nothing.
      try {
        const { WebResults } = await import(${JSON.stringify(pathToFileURL(LEDGER_MODULE).href)});
        const note=(event,ledger,generation)=>fs.appendFileSync(${JSON.stringify(TRACE)},JSON.stringify({event,generation,ledger:ledger.snapshot(generation)??null})+'\\n');
        const { stage, spend } = WebResults.prototype;
        WebResults.prototype.stage=function(claim,...rest){const batch=stage.call(this,claim,...rest);return{ids:batch.ids,drop:()=>batch.drop(),commit:()=>{batch.commit();note('minted',this,claim.generation);}};};
        WebResults.prototype.spend=function(claim,...rest){note('spend',this,claim.generation);const spent=spend.call(this,claim,...rest);return spent.kind==='go'?{...spent,finish:handle=>{spent.finish(handle);note('finished',this,claim.generation);}}:spent;};
      } catch {}
    ` });
  } catch (error) {
    const log = /see (\S+\.log)/.exec(String(error))?.[1];
    throw new Error(`${error}\n${log ? readFileSync(log, "utf8").slice(-2500) : ""}`);
  }
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 150_000);
afterAll(async () => {
  await fixture?.close();
  await new Promise<void>(done => site?.close(() => done()));
  await new Promise<void>(done => other?.close(() => done()));
  rmSync(scratch, { recursive: true, force: true });
}, 60_000);

type Bot = { id: string; threadId: string };
async function turn(name: keyof typeof ENGINES, level: "ask" | "auto"): Promise<Bot> {
  const created = await api("POST", "/api/bots", { name: `Web read ${name} ${level}`, modelSelection: { instanceId: name, model: "gpt-fake-default" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as Bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: level === "auto", computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "look it up" })).status).toBe(202);
  return bot;
}
const messages = async (bot: Bot) => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
const cards = async (bot: Bot) => (await messages(bot)).filter(m => m.card?.requestHandle && !m.card.answered);
const dump = (name: string) => existsSync(DUMP(name)) ? JSON.parse(readFileSync(DUMP(name), "utf8")) : undefined;
const decisions = () => {
  const file = join(fixture.info.dataDir, "decisions.ndjson");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const textOf = (answer: any) => String(answer?.content?.[0]?.text ?? "");
const diag = async (name: string, bot: Bot) => `dump=${JSON.stringify({ decision: dump(name)?.decision, answers: dump(name)?.mountedAnswers, methods: dump(name)?.calls?.map((c: any) => c.method) })?.slice(0, 3500)}\nmessages=${JSON.stringify((await messages(bot)).map(m => ({ k: m.kind, r: m.role, t: String(m.text ?? "").slice(0, 120), card: m.card ? Object.keys(m.card) : undefined, tool: m.tool })))?.slice(0, 2500)}\nlog=${readFileSync(fixture.info.logPath, "utf8").slice(-2000)}`;
/** Allows every card the thread files until the fake engine has made `count` mounted calls; returns how many cards it allowed. */
async function allowUntil(bot: Bot, name: string, count: number): Promise<number> {
  let allowed = 0;
  await expect.poll(async () => {
    for (const card of await cards(bot)) { expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBe(200); allowed++; }
    return (dump(name)?.mountedAnswers?.length ?? 0) >= count;
  }, { timeout: 40_000, interval: 250 }).toBe(true).catch(async error => { throw new Error(`${error}\nallowed=${allowed}\n${await diag(name, bot)}`); });
  return allowed;
}
const finished = (name: string, count: number) => async () => (dump(name)?.mountedAnswers?.length ?? 0) >= count;

for (const level of ["ask", "auto"] as const) {
  // entry point: Codex mcp elicitation -> codex driver request.opened -> index.ts handleDecisionRequest (decide, deliverRequest) -> the route web-read result branch
  it(`W1/W2a ${level}: a Codex web_read {result} of this turn's own search runs with no card, once, and the page comes back`, async () => {
    const before = hits, decided = decisions().length;
    const name = level === "ask" ? "searchResult" : "autoResult", address = level === "ask" ? "more" : "sales";
    const bot = await turn(name, level);
    // settled = the fake got its answer and ran the call, or a card is waiting on the owner (then the no-card line below fails by itself)
    await expect.poll(async () => (await cards(bot)).length > 0 || await finished(name, 2)(), { timeout: 40_000 }).toBe(true).catch(async error => { throw new Error(`${error}\n${await diag(name, bot)}`); });
    expect(await cards(bot), "no card was ever filed").toEqual([]);
    const rows = decisions().slice(decided).filter(row => row.tool === "web_read" && row.botId === bot.id);
    expect(rows.length, `one decision row; the log holds ${JSON.stringify(decisions().slice(decided))}`).toBeGreaterThan(0);
    expect(rows.every(row => row.decision === "auto-approved" && row.source === "own-unasked"), `only own-unasked verdicts: ${JSON.stringify(rows)}`).toBe(true);
    const run = dump(name);
    expect(run.decision, "the engine was handed an accept").toMatchObject({ action: "accept" });
    expect(textOf(run.mountedAnswers[1]), "the dispatched result read returned the saved page").toContain("PAGE_BODY_OK");
    expect(hits, "judged once, spent once: one fetch").toBe(before + 1);
    expect((await messages(bot)).some(m => m.card?.requestHandle), "not even an answered one").toBe(false);
    // the chip: the opened row and the completed row both show the page address, never the id
    const chip = (await messages(bot)).filter(m => m.kind === "activity" && /web_read/i.test(JSON.stringify(m.tool ?? {})));
    expect(chip.length).toBeGreaterThan(0);
    expect(JSON.stringify(chip)).toContain(`http://${HOST}/${address}`);
  }, 90_000);
}

// W2a (design r3 W2a, r3.1 A3). `refresh` is private to server/decision/implementation.ts and production reaches it only through
// deliverRequest, so the three extra re-judgings are three more asks of the same call: each one runs handleDecisionRequest again (decide,
// then deliverRequest's refresh), eight judgings in all before the call runs (the fake runs the call only after its last accept).
// The ledger deep-equal: the booted server's own ledger snapshot when the search reply's ids went live equals its snapshot at the moment
// the route begins its one spend, so the eight judgings between the two changed nothing in it and called spend zero times.
// entry point: Codex mcp elicitation x4 -> codex driver request.opened -> index.ts handleDecisionRequest -> /api/internal/web-read result branch
it("W2a: the same result read judged again and again never shows a card and never uses the id up; the route spends it once", async () => {
  const before = hits, decided = decisions().length, recorded = traced().length;
  const bot = await turn("reaskResult", "ask");
  await expect.poll(async () => (await cards(bot)).length > 0 || await finished("reaskResult", 3)(), { timeout: 60_000 }).toBe(true).catch(async error => { throw new Error(`${error}\n${await diag("reaskResult", bot)}`); });
  expect((await messages(bot)).filter(m => m.card?.requestHandle), "no card on any of the four asks").toEqual([]);
  const run = dump("reaskResult");
  expect(run.asks.map((ask: any) => ask?.action), "four asks, four accepts").toEqual(["accept", "accept", "accept", "accept"]);
  const rows = decisions().slice(decided).filter(row => row.tool === "web_read" && row.botId === bot.id);
  expect(rows.length, `a decision row per ask: ${JSON.stringify(rows)}`).toBeGreaterThanOrEqual(4);
  expect(rows.every(row => row.decision === "auto-approved" && row.source === "own-unasked"), `only own-unasked verdicts: ${JSON.stringify(rows)}`).toBe(true);
  const id = String(JSON.parse(textOf(run.mountedAnswers[0])).results[0].result_id);
  const generation = traced().slice(recorded).find(row => row.event === "minted" && row.ledger?.results[id])?.generation;
  const ledger = traced().slice(recorded).filter(row => row.generation === generation);
  expect(ledger.map(row => row.event), "the judgings never called spend: one mint, the run's spend and finish, the repeat's spend").toEqual(["minted", "spend", "finished", "spend"]);
  expect(ledger[0].ledger, "before any judging: nothing fetched, the id live").toMatchObject({ fetches: 0, closed: [], results: { [id]: { state: "live" } } });
  expect(ledger[1].ledger, "ledger deep-equal: after eight judgings it is what it was when the ids went live").toEqual(ledger[0].ledger);
  expect(ledger[2].ledger, "the route's one spend: one fetch, the id read and its copy saved").toMatchObject({ fetches: 1, results: { [id]: { state: "read", handle: expect.any(String) } } });
  expect(ledger[3].ledger, "the repeat finds the ledger as the run left it").toEqual(ledger[2].ledger);
  expect(textOf(run.mountedAnswers[1]), "judging spent nothing: the one run still gets its page").toContain("PAGE_BODY_OK");
  expect(hits, "one fetch in all: none by the judgings, one by the run, none by the repeat").toBe(before + 1);
  expect(JSON.parse(textOf(run.mountedAnswers[2])).handle, "the same id again pages the copy that run saved").toBe(JSON.parse(textOf(run.mountedAnswers[1])).handle);
}, 120_000);

// W1 control and W3: a `url` read keeps today's card, today's unguarded transport, and does not spend the id
it("W3: a url read of an address that holds a live id keeps the card and the old transport, and the id is not spent by it", async () => {
  const bot = await turn("loopbackUrl", "ask");
  await expect.poll(async () => (await cards(bot)).length, { timeout: 40_000 }).toBeGreaterThan(0);
  expect(otherHits, "the card is shown before anything is fetched").toBe(0);
  await allowUntil(bot, "loopbackUrl", 3);
  expect(otherHits, "the approved url read used today's transport: one connection on the loopback listener").toBe(1);
  const refused = textOf(dump("loopbackUrl").mountedAnswers[2]);
  expect(refused, "the id of that loopback address is still live, so the guard refuses it (R4), not an id the url read spent (R1)").toMatch(/private network/i);
  expect(refused, "and no page came from it").not.toContain("LOOPBACK_BODY");
  expect(otherHits, "the refused result read opened no connection").toBe(1);
}, 90_000);

it("W1 control: at Ask a url read of a searched address still shows the card before anything is read", async () => {
  const before = hits;
  const bot = await turn("searchUrl", "ask");
  await expect.poll(async () => (await cards(bot)).length, { timeout: 40_000 }).toBeGreaterThan(0);
  expect(hits).toBe(before);
  await allowUntil(bot, "searchUrl", 2);
  expect(hits, "today's transport never dials the seam host, so the guarded counter stays put").toBe(before);
}, 90_000);
