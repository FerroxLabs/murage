// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// N1 (1.0.21) mint and spend sides: the real WebResults ledger, the real `result` read (readResult, the code the
// /api/internal/web-read route runs), the real guard with its undici Agent and connector, real WebDocuments, and real
// loopback listeners that count connections. The guard's three constructor seams are the only fakes: `resolver` names the
// addresses, `dial` logs every connection attempt (the dial log) and maps the one public test address to a listener.
import { createServer, type Server, type ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { WebDocuments } from "./web-documents.ts";
import { createGuard, type GuardSeams } from "./web-read-guard.ts";
import { R1, R2, R3, R4, WEB_RESULT_FETCHES_MAX, WebResults, bodyReleased, readAuthority, queryHosts, readResult, replyWithIds, webResultSummary, type MintFacts } from "./web-results.ts";

const PUB = "8.8.8.8";
const INTERFACES = () => ({ eth0: [{ address: "192.0.2.10", netmask: "255.255.255.0", family: "IPv4" as const, cidr: "192.0.2.10/24", internal: false, mac: "00:00:00:00:00:00" }] });
type Site = { server: Server; port: number; conns: number; hits: string[]; handler: (path: string, res: ServerResponse) => void };
async function site(handler: Site["handler"] = (_p, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><body><p>Release notes body</p></body></html>"); }): Promise<Site> {
  const s: Site = { server: createServer((req, res) => { s.hits.push(req.url ?? ""); s.handler(req.url ?? "", res); }), port: 0, conns: 0, hits: [], handler };
  s.server.on("connection", () => s.conns++);
  await new Promise<void>(done => s.server.listen(0, "127.0.0.1", done));
  s.port = (s.server.address() as { port: number }).port;
  return s;
}
let A: Site, B: Site;
const sites: Site[] = [];
beforeAll(async () => { A = await site(); B = await site(); sites.push(A, B); });
afterAll(async () => { for (const s of sites) await new Promise<void>(done => { s.server.closeAllConnections(); s.server.close(() => done()); }); });

function rig(over: { resolver?: GuardSeams["resolver"]; target?: () => Site } = {}) {
  const dials: string[] = [], lookups: string[] = [];
  const guard = createGuard({
    resolver: over.resolver ?? (async host => { lookups.push(host); return [{ address: PUB, family: 4 }]; }),
    dial: (address, port) => { dials.push(address); return address === PUB ? { host: "127.0.0.1", port: (over.target?.() ?? A).port } : { host: address, port }; },
    interfaces: INTERFACES,
  });
  return { guard, dials, lookups };
}
let active = "g1";
afterEach(() => { active = "g1"; });
const claim = { botId: "b1", threadId: "t1", generation: "g1" };
const facts = (over: Partial<MintFacts> = {}): MintFacts => ({ ownerDirect: true, levelUncovered: true, readingOn: true, transportReady: true, judge: () => true, ...over });
function minted(ledger: WebResults, urls: string[], query = "release notes", c = claim, f = facts()) {
  const batch = ledger.stage(c, query, urls.map(url => ({ url, title: "t", snippet: "s" })), f);
  batch.commit();
  return urls.map((_u, i) => batch.ids.get(i));
}
function read(ledger: WebResults, id: string, extra: { offset?: number; length?: number } = {}, deps: Partial<Parameters<typeof readResult>[3]> & { guard: Parameters<typeof readResult>[3]["guard"] }) {
  return readResult(ledger, claim, { result: id, ...extra }, {
    allowed: () => true, judge: () => true, documents: docs, scope: "scope-1", authorize: () => true, signal: new AbortController().signal, ...deps,
  });
}
const docs = new WebDocuments();
const newLedger = () => new WebResults(threadId => threadId === "t1" ? active : undefined, () => "7f3a");

describe("N1 ledger identity and lifetime", () => {
  it("W4 (M4a, M4b): a superseded generation, another bot and a finished turn all answer R1 with 0 dials", async () => {
    const { guard, dials } = rig();
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-a.example.test/p"]);
    expect(id).toMatch(/^7f3a-1-0$/);
    active = "g2";
    expect(await read(ledger, id!, {}, { guard })).toEqual({ ok: false, error: R1 });
    active = "g1";
    expect(await readResult(ledger, { ...claim, botId: "b2" }, { result: id! }, { allowed: () => true, judge: () => true, guard, documents: docs, scope: "s", authorize: () => true, signal: new AbortController().signal })).toEqual({ ok: false, error: R1 });
    ledger.release("g1"); active = "g2";
    expect(await readResult(ledger, { ...claim, generation: "g2" }, { result: id! }, { allowed: () => true, judge: () => true, guard, documents: docs, scope: "s", authorize: () => true, signal: new AbortController().signal })).toEqual({ ok: false, error: R1 });
    expect(dials).toEqual([]);
  });
  it("W21 (M21): 600 finished turns leave 0 entries", () => {
    const shared = new WebResults(threadId => threadId);
    for (let i = 0; i < 600; i++) {
      const gen = `g${i}`;
      expect(shared.stage({ botId: "b", threadId: gen, generation: gen }, "q", [{ url: "https://docs.example.test/a" }], facts()).ids.size).toBe(1);
      shared.release(gen);
    }
    expect(shared.size).toBe(0);
  });
});

describe("N1 spend", () => {
  it("W5 (M5): one id called twice in parallel is fetched once; a later offset is served from the saved copy with no connection", async () => {
    const long = "word ".repeat(9000);
    const C = await site((_p, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.end(long); }); sites.push(C);
    const { guard } = rig({ target: () => C });
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-c.example.test/long"]);
    const [x, y] = await Promise.all([read(ledger, id!, {}, { guard }), read(ledger, id!, {}, { guard })]);
    expect([x.ok, y.ok].sort()).toEqual([false, true]);
    expect([x, y].find(a => !a.ok)).toEqual({ ok: false, error: R1 });
    expect(C.hits.length).toBe(1);
    const first = [x, y].find(a => a.ok) as Extract<typeof x, { ok: true }>;
    expect(first.page.eof).toBe(false);
    const conns = C.conns;
    const next = await read(ledger, id!, { offset: first.page.next_offset! }, { guard });
    expect(next.ok).toBe(true);
    expect(C.hits.length).toBe(1); expect(C.conns).toBe(conns);
  });
  it("W6 (M6): 21 results read gives 20 fetches and R2; 30 more searches never refill or re-enrol", async () => {
    const { guard } = rig();
    const ledger = newLedger();
    const urls = Array.from({ length: 21 }, (_v, i) => `http://site-a.example.test/r${i}`);
    const ids = [...minted(ledger, urls.slice(0, 10)), ...minted(ledger, urls.slice(10, 20)), ...minted(ledger, urls.slice(20))];
    const hits = A.hits.length;
    const answers = [];
    for (const id of ids) answers.push(await read(ledger, id!, {}, { guard }));
    expect(answers.filter(a => a.ok).length).toBe(WEB_RESULT_FETCHES_MAX);
    expect(answers[20]).toEqual({ ok: false, error: R2(urls[20]!) });
    expect(A.hits.length - hits).toBe(20);
    for (let i = 0; i < 30; i++) {
      const again = ledger.stage(claim, "release notes", [...urls, ...Array.from({ length: 10 }, (_v, k) => ({ url: `http://site-a.example.test/n${i}-${k}` })).map(r => r.url)].map(url => ({ url })), facts());
      again.commit();
      for (let k = 0; k < urls.length; k++) expect(again.ids.get(k), urls[k]).toBeUndefined();
    }
    expect(ledger.snapshot("g1")!.fetches).toBe(20);
    expect(ledger.snapshot("g1")!.minted).toBeLessThanOrEqual(200);
  });
  it("W3/W7 (M7) at the route: an id whose name resolves to loopback answers R4 with 0 dials", async () => {
    for (const address of ["127.0.0.1", "10.0.0.5", "192.168.1.9", "169.254.169.254", "fd00::1", "::1"]) {
      const { guard, dials } = rig({ resolver: async () => [{ address, family: address.includes(":") ? 6 : 4 }] });
      const ledger = newLedger();
      const [id] = minted(ledger, [`http://localhost-${address.replace(/[.:]/g, "-")}.example.test/p`]);
      expect(await read(ledger, id!, {}, { guard })).toEqual({ ok: false, error: R4(`http://localhost-${address.replace(/[.:]/g, "-")}.example.test/p`) });
      expect(dials).toEqual([]);
      expect(ledger.snapshot("g1")!.results[id!]!.state).toBe("refused");
    }
  });
  it("W11 (M11): an off-site redirect answers R3 and is not followed; a www hop on the same host is followed", async () => {
    const R = await site((path, res) => {
      if (path === "/off") { res.writeHead(302, { location: "http://other.example.test/x" }); res.end(); return; }
      if (path === "/www") { res.writeHead(301, { location: "http://www.site-r.example.test/landed" }); res.end(); return; }
      if (path === "/port") { res.writeHead(302, { location: "http://site-r.example.test:8443/x" }); res.end(); return; }
      res.writeHead(200, { "content-type": "text/plain" }); res.end("landed page");
    }); sites.push(R);
    const { guard, lookups } = rig({ target: () => R });
    const ledger = newLedger();
    const [off, www, port] = minted(ledger, ["http://site-r.example.test/off", "http://site-r.example.test/www", "http://site-r.example.test/port"]);
    expect(await read(ledger, off!, {}, { guard })).toEqual({ ok: false, error: R3("http://other.example.test/x") });
    expect(lookups).not.toContain("other.example.test");
    const followed = await read(ledger, www!, {}, { guard });
    expect(followed.ok && followed.page.text).toContain("landed page");
    expect((await read(ledger, port!, {}, { guard })).ok).toBe(false);
  });
  it("W11/W19b (M19b): a same-host hop to an address the guards would hold answers R3", async () => {
    const R = await site((_path, res) => { res.writeHead(302, { location: "http://site-k.example.test/.env.example" }); res.end(); }); sites.push(R);
    const { guard } = rig({ target: () => R });
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-k.example.test/start"]);
    const hits = R.hits.length;
    expect(await read(ledger, id!, {}, { guard, judge: url => !url.includes(".env") })).toEqual({ ok: false, error: R3("http://site-k.example.test/.env.example") });
    expect(R.hits.length - hits).toBe(1);
  });
  it("W12 (M12): after an R4 or an R2 refusal a new search gives that URL no id", async () => {
    const { guard } = rig({ resolver: async () => [{ address: "127.0.0.1", family: 4 }] });
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-p.example.test/x"]);
    expect((await read(ledger, id!, {}, { guard })).ok).toBe(false);
    expect(minted(ledger, ["http://site-p.example.test/x"])[0]).toBeUndefined();
    const [capped] = minted(ledger, ["http://site-q.example.test/y"]);
    expect(await read(ledger, capped!, {}, { guard, allowed: () => false })).toEqual({ ok: false, error: R2("http://site-q.example.test/y") });
    expect(minted(ledger, ["http://site-q.example.test/y"])[0]).toBeUndefined();
  });
  it("W13a (M13): the claim revoked while the lookup stalls, the lookup then answers: 0 dials, refused", async () => {
    let answer!: () => void, live = true;
    const { guard, dials } = rig({ resolver: () => new Promise(done => { answer = () => done([{ address: PUB, family: 4 }]); }) });
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-a.example.test/stall"]);
    const pending = read(ledger, id!, {}, { guard, authorize: () => live });
    await new Promise(r => setTimeout(r, 20));
    live = false; answer();
    expect((await pending).ok).toBe(false);
    expect(dials).toEqual([]);
    expect(ledger.snapshot("g1")!.results[id!]!.state).toBe("refused");
  });
  it("W14 (M14): page reading Off then On while the body stalls; the rest of the body arrives; still refused, no document", async () => {
    let finish!: () => void;
    const S = await site((_p, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.write("first part "); finish = () => res.end("second part"); }); sites.push(S);
    const { guard } = rig({ target: () => S });
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-s.example.test/slow"]);
    let epoch = 0, on = true;
    const started = Date.now();
    const pending = read(ledger, id!, {}, { guard, authorize: readAuthority(() => true, () => epoch, () => on) });
    await new Promise(r => setTimeout(r, 100));
    on = false; epoch++; await new Promise(r => setTimeout(r, 20)); on = true; epoch++;
    finish();
    const answer = await pending;
    expect(on).toBe(true);
    expect(answer.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(ledger.snapshot("g1")!.results[id!]!.state).toBe("refused");
    expect(minted(ledger, ["http://site-s.example.test/fresh"], "q", claim, facts({ readingOn: false }))[0]).toBeUndefined();
  });
  it("W20 (M20): a card-free read carries fenceOrigin and untrusted, and its text is fenced", async () => {
    const { guard } = rig();
    const ledger = newLedger();
    const [id] = minted(ledger, ["http://site-a.example.test/fenced"]);
    const answer = await read(ledger, id!, {}, { guard });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(answer.page).toMatchObject({ untrusted: true, fenceOrigin: "http://site-a.example.test" });
    expect(answer.page.text).toMatch(/^<<page-content id=[0-9a-f]{16} origin=http:\/\/site-a\.example\.test kind=read>>\n[^]*Release notes body[^]*\n<<end page-content id=[0-9a-f]{16}>>$/);
  });
});

describe("N1 mint", () => {
  it("W15 (M15, M15b): ids stay staged inside the write, a refused or unreleased reply drops them, and dropped batches don't use the 200", () => {
    const ledger = newLedger();
    let probe: string | undefined;
    const batch = ledger.stage(claim, "q", [{ url: "https://docs.example.test/a" }], facts());
    replyWithIds(batch, () => { probe = ledger.spend(claim, batch.ids.get(0)!, { allowed: true, judge: () => true }).kind; return true; }, () => true);
    expect(probe).toBe("none");
    for (let i = 0; i < 30; i++) {
      const refused = ledger.stage(claim, "q", Array.from({ length: 10 }, (_v, k) => ({ url: `https://docs.example.test/busy-${i}-${k}` })), facts());
      expect(() => replyWithIds(refused, () => { throw new Error("busy"); }, () => true)).toThrow("busy");
      expect(ledger.spend(claim, refused.ids.get(0)!, { allowed: true, judge: () => true }).kind).toBe("none");
    }
    // Fable Medium 2: a sealed writer returns without throwing, a captured body is deferred: neither released, so neither commits
    for (const released of [{ bodyReleased: false }, { writableEnded: false }]) {
      const quiet = ledger.stage(claim, "q", [{ url: `https://docs.example.test/quiet-${Object.keys(released)[0]}` }], facts());
      replyWithIds(quiet, () => false, () => bodyReleased(released));
      expect(ledger.spend(claim, quiet.ids.get(0)!, { allowed: true, judge: () => true }).kind).toBe("none");
    }
    const accepted = ledger.stage(claim, "q", Array.from({ length: 10 }, (_v, k) => ({ url: `https://docs.example.test/ok-${k}` })), facts());
    expect(accepted.ids.size).toBe(10);
  });
  it("W16 (M16): straight after the write and commit, in the same tick, spend succeeds", () => {
    const ledger = newLedger();
    const batch = ledger.stage(claim, "q", [{ url: "https://docs.example.test/a" }], facts());
    replyWithIds(batch, () => true, () => bodyReleased({ bodyReleased: true }));
    expect(ledger.spend(claim, batch.ids.get(0)!, { allowed: true, judge: () => true }).kind).toBe("go");
  });
  it("W17 (M17): a host the query names, in any spelling, gives its results no id; an ordinary query mints", () => {
    const echo = (query: string, url: string) => { const ledger = newLedger(); return ledger.stage(claim, query, [{ url }], facts()).ids.get(0); };
    expect(echo("http://evil.example/c?d=x", "https://evil.example/c")).toBeUndefined();
    expect(echo("x1.evil.example", "https://evil.example/")).toBeUndefined();
    expect(echo("evil.example", "https://a.evil.example/")).toBeUndefined();
    expect(echo("évil.example", `https://${new URL("http://évil.example/").hostname}/`)).toBeUndefined();
    expect(echo("%65vil.example", "https://evil.example/")).toBeUndefined();
    expect(echo("ｅvil．example", "https://evil.example/")).toBeUndefined();
    expect(echo("evil。example", "https://evil.example/")).toBeUndefined();
    expect(echo("[::1]:80", "https://docs.example.test/")).toBeUndefined();
    expect(queryHosts("0x7f.1")).toEqual(["127.0.0.1"]);
    expect(echo("node.js release notes", "https://nodejs.example.test/en/blog")).toMatch(/^7f3a-1-0$/);
  });
  it("W18 (M18a-d): each mint clause alone stops the mint, and a result call there answers R1", async () => {
    const { guard, dials } = rig();
    for (const over of [{ ownerDirect: false }, { levelUncovered: false }, { readingOn: false }, { transportReady: false }, { judge: () => false }]) {
      const ledger = newLedger();
      const batch = ledger.stage(claim, "release notes", [{ url: "https://docs.example.test/a" }], facts(over));
      expect(batch.ids.size, JSON.stringify(Object.keys(over))).toBe(0);
      expect(await read(ledger, "7f3a-1-0", {}, { guard })).toEqual({ ok: false, error: R1 });
    }
    expect(dials).toEqual([]);
  });
  it("W1 (M1c): the chip of a result read names the ledger URL; other tools and unknown ids keep their summary", () => {
    const ledger = newLedger();
    const [id] = minted(ledger, ["https://docs.example.test/guide"]);
    expect(webResultSummary(ledger, "g1", "web_read", { result: id }, undefined)).toBe("https://docs.example.test/guide");
    expect(webResultSummary(ledger, "g1", "mcp__agents__web_read", { result: id }, "result: x")).toBe("https://docs.example.test/guide");
    expect(webResultSummary(ledger, "g2", "web_read", { result: id }, "s")).toBe("s");
    expect(webResultSummary(ledger, "g1", "web_search", { result: id }, "s")).toBe("s");
  });
});
