// control migration: real bound proxy ingress; existing assertions retained.
// The browser proxy is the only thing between Murage's browser refusal and the
// engine. It must hand Murage's own reason on (a protected page, the owner
// holding control) and still never forward an arbitrary server error, which
// could carry text from a page.
import { LEDGER_REFUSAL_LINE } from "../ledger-refusal.ts";
import { spawnBoundProxy, boundProxyState, boundTerminalReason } from "../testing/bound-proxy-fixture.ts";
import { execFileSync } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { SPAWNED_PROXY_FILES } from "../../shared/spawned-proxies.mjs";

const PROXY = fileURLToPath(new URL("./unified-browser-proxy.ts", import.meta.url));
const PANEL_PROXY = new URL("./browser-proxy.ts", import.meta.url);
const PANEL = "browser" in SPAWNED_PROXY_FILES;
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve)); });

/** A stand-in for the server route: answers every RPC with one fixed reply. The built-in proxy's one sticky read per turn token (Q3 design
 *  section 5) is answered as the server answers a request that does not carry on, and is not counted: these rows are about the command. */
async function route(status: number, body: unknown, hits?: { n: number }, later?: { status: number; body: unknown }, stickyToo = false): Promise<string> {
  let served = 0;
  const server = createServer((req, res) => {
    let input = "";
    req.setEncoding("utf8").on("data", chunk => { input += chunk; });
    req.on("end", () => {
      if (!stickyToo && /"method":"murage\/floor-read","params":\{"trigger":"sticky"\}/.test(input)) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ climb: false })); return; }
      if (hits) hits.n++;
      const reply = served++ > 0 && later ? later : { status, body };
      res.writeHead(reply.status, { "content-type": "application/json" }); res.end(JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Run the proxy over stdio exactly as an engine does and collect replies. */
async function exchange(base: string, requests: unknown[], terminal = false, reasons: unknown[] = [], entry?: {
  role: "browser" | "headlessBrowser" | "unifiedBrowser";
  path: string;
  env?: NodeJS.ProcessEnv;
  sequential?: boolean;
  /** Sequential only: runs before request i (i >= 1) is offered, e.g. to start the next turn. */
  beforeSend?: (index: number) => void;
  /** A request the proxy swallows (no reply, no seal) fails on the caller's reply assertion after this many ms, not on the test timeout. */
  replyWaitMs?: number;
}): Promise<any[]> {
  const child = await spawnBoundProxy(entry?.role ?? "unifiedBrowser", process.execPath, [entry?.path ?? PROXY], {
    env: { PATH: process.env.PATH, MURAGE_CONTROL_URL: base, MURAGE_CONTROL_TOKEN: "fixture-token", MURAGE_BOT_ID: "bot", MURAGE_THREAD_ID: "thread", ...entry?.env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const output: string[] = [];
  const send = (request: unknown) => child.stdin.write(`${JSON.stringify(request)}\n`);
  const closed = new Promise(resolve => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  const delivered = new Promise<void>(resolve => {
    lines.on("line", line => {
      output.push(line);
      if (output.length === requests.length) resolve();
      // Accept the response before offering the next request to ingress.
      else if (entry?.sequential && output.length < requests.length) queueMicrotask(() => { entry.beforeSend?.(output.length); send(requests[output.length]); });
    });
  });
  for (const request of entry?.sequential ? requests.slice(0, 1) : requests) send(request);
  // Keep the engine request alive until the proxy seals it. Closing stdin
  // here would test EOF instead of the route failure under examination.
  if (terminal) {
    await closed;
    // MAIN RULING INT-CONFLICT-DEFAULT 6a9dfe7db8: require the authenticated terminal refusal as well as zero ordinary output.
    expect(boundProxyState(child)).toEqual({ sealed: true, refusals: 1, terminal: { jsonrpc: "2.0", id: null, error: { code: -32099, message: LEDGER_REFUSAL_LINE, data: { code: "MEMORY_CONTEXT_REVOKED", terminal: true } } } });
    reasons.push(boundTerminalReason(child));
  } else {
    // A sealed mount closes the child before every reply arrives: fail on the state assertion below, not on a 45 s timeout.
    let wait: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([delivered, closed, ...entry?.replyWaitMs ? [new Promise(resolve => { wait = setTimeout(resolve, entry.replyWaitMs); })] : []]);
      clearTimeout(wait);
      expect(boundProxyState(child)).toEqual({ sealed: false, refusals: 0 });
    } finally {
      child.kill();
      await closed;
    }
  }
  return output.map(line => JSON.parse(line));
}

const PROTECTED = "Murage's browser is protecting this page because the owner typed or clicked in it.";

it("keeps the panel entry registered until its proxy is retired", () => {
  expect(PANEL).toBe(existsSync(PANEL_PROXY));
});

it("answers the same discovery probe locally at each MCP entry and keeps each mount alive", async () => {
  const hits = { n: 0 };
  const base = await route(500, {}, hits);
  const longMethod = `server/${"a".repeat(80)}`;
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "server/discover" },
    { jsonrpc: "2.0", id: 2, method: longMethod },
    { jsonrpc: "2.0", id: 3, method: "ping" },
  ];
  const expected = [
    { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found: server/discover" } },
    { jsonrpc: "2.0", id: 2, error: { code: -32601, message: `Method not found: ${longMethod.slice(0, 64)}` } },
    { jsonrpc: "2.0", id: 3, result: {} },
  ];
  for (const [role, file] of [["browser", "browser-proxy.ts"], ["headlessBrowser", "headless-browser-proxy.ts"], ["unifiedBrowser", "unified-browser-proxy.ts"]] as const) {
    if (role === "browser" && !PANEL) continue;
    const replies = await exchange(base, requests, false, [], { role, path: fileURLToPath(new URL(file, import.meta.url)) });
    expect(replies, role).toEqual(expected);
  }
  expect(hits.n).toBe(0);
});

it.each([
  { noLimits: false, lift: false },
  { noLimits: true, lift: true },
  { noLimits: true, lift: false },
])("checks checkout at each MCP entry (No limits $noLimits, live lift $lift)", async ({ noLimits, lift }) => {
  const yaml = '- button "Pay $19.00" [ref=e6]';
  const page = { title: "Checkout", url: "https://fixture.invalid/", yaml };
  const snapshot = { content: [{ type: "text", text: yaml }] };
  const clicked = { content: [{ type: "text", text: `Browser: ${page.title}: ${page.url}\n${yaml}` }] };
  const forwarded = { panel: 0, headless: 0, unified: 0 };
  let liftQueries = 0;
  const engine = `
    const { createInterface } = require("node:readline");
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, params } = JSON.parse(line);
      let result = {};
      if (params?.name === "agent_browser_snapshot") result = ${JSON.stringify(snapshot)};
      if (params?.name === "agent_browser_click") {
        const response = await fetch(process.env.FIXTURE_CLICK_URL, { method: "POST", body: params.arguments.selector });
        result = await response.json();
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    }`;
  const host = createServer(async (req, res) => {
    const json = (value: unknown) => res.end(JSON.stringify(value));
    const path = new URL(req.url!, "http://127.0.0.1").pathname;
    if (path === "/") return json({ held: false, helpOpen: false });
    if (path === "/api/internal/headless-browser") {
      if (req.method === "DELETE") return json({ closed: true });
      return json({ held: false, spec: {
        command: process.execPath, args: ["--input-type=commonjs", "-e", `(async () => {${engine}})()`],
        env: { FIXTURE_CLICK_URL: `http://127.0.0.1:${(host.address() as AddressInfo).port}/headless-click` },
      } });
    }
    const body = await new Promise<string>(resolve => {
      let input = "";
      req.setEncoding("utf8").on("data", chunk => { input += chunk; }).on("end", () => resolve(input));
    });
    if (path === "/headless-click") {
      if (body !== "@e6") return res.writeHead(400).end("{}");
      forwarded.headless++;
      return json(clicked);
    }
    const request = JSON.parse(body);
    if (path === "/v1/bots/bot/snapshot") return json(page);
    if (path === "/v1/bots/bot/click" && request.ref === "e6") {
      forwarded.panel++;
      return json(page);
    }
    if (path === "/api/internal/unified-browser") {
      // Q3 design section 5: the proxy's one sticky read per turn token; this request does not carry on.
      if (request.method === "murage/floor-read" && request.params?.trigger === "sticky") return json({ climb: false });
      if (request.method === "murage/floor-lift") {
        liftQueries++;
        return json({ lift });
      }
      if (request.params?.name === "agent_browser_snapshot") return json(snapshot);
      if (request.params?.name === "agent_browser_click" && request.params.arguments?.selector === "@e6") {
        forwarded.unified++;
        return json(clicked);
      }
    }
    res.writeHead(404).end();
  });
  servers.push(host);
  await new Promise<void>(resolve => host.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;
  const rpc = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const requests = [rpc(1, "agent_browser_snapshot", {}), rpc(2, "agent_browser_click", { selector: "@e6" })];
  const env = { MURAGE_BROWSER_NO_LIMITS: noLimits ? "1" : "0" };
  const [, headlessReply] = await exchange(base, requests, false, [], {
    role: "headlessBrowser", path: fileURLToPath(new URL("./headless-browser-proxy.ts", import.meta.url)), env,
  });
  const [, unifiedReply] = await exchange(base, requests, false, [], { role: "unifiedBrowser", path: PROXY, env });
  if (PANEL) {
    const [, panelReply] = await exchange(base, [rpc(1, "browser_snapshot", {}), rpc(2, "browser_click", { ref: "e6" })], false, [], {
      role: "browser", path: fileURLToPath(PANEL_PROXY),
      env: { ...env, MURAGE_BROWSER_URL: base, MURAGE_BROWSER_TOKEN: "fixture-token" }, sequential: true,
    });
    expect(panelReply.result).toEqual(headlessReply.result);
  }
  if (noLimits) expect(headlessReply.result).toEqual(clicked);
  if (lift === noLimits) expect(unifiedReply.result).toEqual(headlessReply.result);
  if (lift) {
    expect(unifiedReply.result).toEqual(clicked);
  } else {
    expect(unifiedReply.result.content[0].text).toMatch(/^YOUR TURN:/);
  }
  expect(forwarded).toEqual({ panel: Number(PANEL && noLimits), headless: Number(noLimits), unified: Number(lift) });
  expect(liftQueries).toBe(Number(noLimits));
});

// control: a recognized policy refusal is gated application output, not a
// transport-loss fallback (§12.1 H1a-EXEMPT, design line 401).
it("passes Murage's own refusal to the bot word for word", async () => {
  const base = await route(409, { error: PROTECTED, code: "browser_protected_owner_input" });
  const [call] = await exchange(base, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_browser_snapshot" } }]);
  expect(call.result).toEqual({ isError: true, code: "browser_protected_owner_input", content: [{ type: "text", text: PROTECTED }] });
});

// Fable 3bdfa15a1b Medium (a): the turn's sticky read (Q3 design section 5) answered with Murage's own refusal is the server's answer, not a lost
// one: the bot reads that refusal word for word, as it would for the command, the read is not asked again and no command is sent.
it("a sticky read answered with Murage's own refusal: the bot reads it word for word; nothing is asked again or sent", async () => {
  const hits = { n: 0 };
  const base = await route(409, { error: PROTECTED, code: "browser_protected_owner_input" }, hits, undefined, true);
  const [call] = await exchange(base, [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agent_browser_snapshot" } }]);
  expect([call.result, hits.n]).toEqual([{ isError: true, code: "browser_protected_owner_input", content: [{ type: "text", text: PROTECTED }] }, 1]);
});

it("answers a failed tool listing with an error that says why, not a result with no tools in it", async () => {
  const base = await route(409, { error: "This turn can no longer use the browser.", code: "browser_not_authorized" });
  const [listing] = await exchange(base, [{ jsonrpc: "2.0", id: 2, method: "tools/list" }]);
  expect(listing.result).toBeUndefined();
  expect(listing.error).toMatchObject({ message: "This turn can no longer use the browser." });
});

it("never forwards a server error Murage did not write for the bot, and keeps the mount for the next request (sweep-1021 B6)", async () => {
  const hits = { n: 0 };
  const base = await route(500, { error: "strict mode violation: <input value=\"page secret\">" }, hits);
  const replies = await exchange(base, [
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "agent_browser_snapshot" } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "agent_browser_snapshot" } },
  ]);
  expect(JSON.stringify(replies)).not.toContain("page secret");
  // both requests were answered as tool errors the model reads: the first 500 did not seal the second away. A call is never replayed.
  expect(replies.map(reply => reply.id)).toEqual([3, 4]);
  expect(replies.every(reply => reply.result?.isError === true && reply.result.code === "browser_route_error")).toBe(true);
  expect(hits.n).toBe(2);
});

it("sweep-1021 B6: a tool listing whose first answer is an uncoded 500 is retried and the second answer reaches the bot", async () => {
  const hits = { n: 0 };
  const tools = { jsonrpc: "2.0", result: { tools: [{ name: "agent_browser_snapshot" }] } };
  const base = await route(500, { error: "engine said <secret page text>" }, hits, { status: 200, body: tools.result });
  const replies = await exchange(base, [{ jsonrpc: "2.0", id: 6, method: "tools/list" }]);
  expect(hits.n).toBe(2);
  expect(replies).toHaveLength(1);
  expect(replies[0].error).toBeUndefined();
  expect(replies[0].result).toEqual(tools.result);
});

// q1025-browsermount (05bm M1, packaged Mac: one get_text {} answered an uncoded 400, the relay logged reason=tools-call:http-400 and
// retired the whole browser mount; the bot fell back to the computer and asked the owner for setup mid-job). An uncoded 400 is the
// route's own answer to this request: that call fails, the mount stays for the next one, and the body never reaches the bot.
it("q1025-browsermount W1: a tool call answered with an uncoded 400 fails that call only; the next call on the same mount is answered", async () => {
  const hits = { n: 0 };
  const base = await route(400, { error: "Required browser argument is missing: `selector`. <input value=\"page secret\">" }, hits,
    { status: 200, body: { content: [{ type: "text", text: "second call ran" }] } });
  const replies = await exchange(base, [
    { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "agent_browser_get_text", arguments: {} } },
    { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "agent_browser_get_title", arguments: {} } },
  ], false, [], { role: "unifiedBrowser", path: PROXY, sequential: true, replyWaitMs: 10_000 });
  expect(replies.map(reply => [reply.id, reply.result?.isError === true, reply.result?.code ?? null])).toEqual([[21, true, "browser_route_error"], [22, false, null]]);
  expect(replies[1].result.content).toEqual([{ type: "text", text: "second call ran" }]);
  expect(JSON.stringify(replies)).not.toContain("page secret");
  expect(hits.n).toBe(2);
});

it("q1025-browsermount W1b: a tool listing answered with an uncoded 400 is retried once, then fails as an error that keeps the mount", async () => {
  const hits = { n: 0 };
  const base = await route(400, { error: "engine said <secret page text>" }, hits);
  const replies = await exchange(base, [{ jsonrpc: "2.0", id: 23, method: "tools/list" }, { jsonrpc: "2.0", id: 24, method: "ping" }],
    false, [], { role: "unifiedBrowser", path: PROXY, sequential: true, replyWaitMs: 10_000 });
  expect(replies.map(reply => [reply.id, reply.error?.data?.code ?? null])).toEqual([[23, "browser_route_error"], [24, null]]);
  expect(replies[1].result).toEqual({});
  expect(JSON.stringify(replies)).not.toContain("secret page text");
  expect(hits.n).toBe(2);
});

// MACMOUNTS-1020 (Mac 12:33Z: "type=turn-release-terminal keys=type,instanceId,frame", no cause): the terminal names its first refusing check.
it("MACMOUNTS-REASON: a tool listing the server answered with an uncoded 502 seals with reason tools-list:http-502", async () => {
  const base = await route(502, { error: "engine said <secret page text>" });
  const reasons: unknown[] = [];
  const replies = await exchange(base, [{ jsonrpc: "2.0", id: 4, method: "tools/list" }], true, reasons);
  expect(replies).toEqual([]);
  expect(reasons).toEqual(["tools-list:http-502"]);
});

it("sweep-1021 B6: a tool listing answered with an uncoded 500 is retried once, then fails as an error that keeps the mount", async () => {
  const hits = { n: 0 };
  const base = await route(500, { error: "engine said <secret page text>" }, hits);
  const replies = await exchange(base, [{ jsonrpc: "2.0", id: 4, method: "tools/list" }, { jsonrpc: "2.0", id: 5, method: "ping" }]);
  expect(JSON.stringify(replies)).not.toContain("secret page text");
  expect(replies[0].error).toMatchObject({ data: { code: "browser_route_error" } });
  expect(replies[1].result).toEqual({});
  expect(hits.n).toBe(2);
});

it("MACMOUNTS-REASON: a server that is not listening seals with the connection code, before any server log could exist", async () => {
  const base = await route(200, {});
  await new Promise((resolve) => servers.pop()!.close(resolve));
  const reasons: unknown[] = [];
  await exchange(base, [{ jsonrpc: "2.0", id: 5, method: "tools/list" }], true, reasons);
  expect(reasons).toEqual(["fetch:econnrefused"]);
});

// F32 climb, the proxy half (MAIN-RULING 2026-12-01T12:29:44Z Q1; owner q1025-browserladder). The real spawned proxy over stdio, a stand-in for
// the server route that records what reached it. A rung-1 result whose committed URL or title hits the floor's challenge or login signatures
// sends ONE murage/floor-read with the host only; any other result sends none.
// Q3 design section 5 (DESIGN-BROWSER-OFFER-1026-OFFUNDO-Q3): before the first command of each turn token the built-in proxy also sends ONE
// murage/floor-read { trigger: "sticky" } (does this request carry on in the owner's browser?). This stand-in answers it no (`sticky` false), as
// the server does for a request that does not carry on; the rows below assert that read first, then the rung-1 reads as before.
const STICKY = { method: "murage/floor-read", params: { trigger: "sticky" } };
async function ladderRoute(page: { url: string; title: string; status?: number }, climb: boolean, floorReadMs = 0, toolMs = 0) {
  const seen: any[] = []; const bearers: string[] = [];
  const server = createServer((req, res) => {
    let input = "";
    req.setEncoding("utf8").on("data", chunk => { input += chunk; }).on("end", () => {
      const request = JSON.parse(input); seen.push(request); bearers.push(`${request.params?.name ?? request.method} ${req.headers.authorization}`);
      const reply = request.method === "murage/floor-read" ? { climb: request.params?.trigger === "sticky" ? false : climb }
        : request.params?.name === "agent_browser_open" ? { content: [{ type: "text", text: `Opened ${page.title}` }], structuredContent: { response: { success: true, data: page } } }
        // The element a step targets, when the built-in floor reads it: a pay button, which that floor holds for the owner.
        : request.params?.name === "agent_browser_get_html" ? { content: [{ type: "text", text: '<button type="submit">Pay $20.00 now</button>' }] }
        : { content: [{ type: "text", text: `ran ${request.params?.name}` }] };
      // floorReadMs: the server's climb waits that long on the bind in the owner's browser before it answers; toolMs: any other call.
      setTimeout(() => { if (!res.destroyed) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(reply)); } }, request.method === "murage/floor-read" ? (request.params?.trigger === "sticky" ? 0 : floorReadMs) : toolMs);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, bearers };
}
const ladderCall = (id: number, name: string, args: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

it("P1 F32 climb: a bot check on a rung-1 open sends one floor-read with the host only; on a climb the bot reads the fixed line and the next step skips the built-in floor", async () => {
  const { base, seen } = await ladderRoute({ url: "https://ladder-check.test/cdn-cgi/challenge-platform/h/b/orchestrate?ray=fixture-ray-secret", title: "Just a moment... fixture-title-secret" }, true);
  const [opened, clicked] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: "https://ladder-check.test/" }), ladderCall(2, "agent_browser_click", { selector: "@e9" })], false, [], { role: "unifiedBrowser", path: PROXY, sequential: true });
  const reads = seen.filter(request => request.method === "murage/floor-read");
  expect(reads, "the proxy did not report the bot check").toEqual([STICKY, { method: "murage/floor-read", params: { trigger: "challenge", host: "ladder-check.test" } }]);
  expect(JSON.stringify(reads)).not.toMatch(/fixture-(ray|title)-secret/);
  expect(opened.result.content).toEqual([{ type: "text", text: expect.stringMatching(/^MOVING TO THE OWNER'S BROWSER: ladder-check\.test /) }]);
  expect(JSON.stringify(opened.result)).not.toContain("fixture-title-secret");
  // After the climb the click goes to the route as sent (the owner's browser holds its own floor); the built-in gate would hold an unread target.
  expect(clicked.result).toEqual({ content: [{ type: "text", text: "ran agent_browser_click" }] });
  expect(seen.map(request => request.params?.name ?? request.method)).toEqual(["murage/floor-read", "agent_browser_open", "murage/floor-read", "agent_browser_click"]);
});

// MAIN-RULING n4:13599 (T1 403 half, REC c): a 403 is not read by its status. A 403 page climbs when its committed path OR its title carries
// the challenge signatures (each on its own below); a bare 403 page with neither sends no floor-read and stays on rung 1, even though the
// engine result here carries status 403 next to the URL and title, so a proxy that read that status would climb on the bare row.
it.each([
  ["path only", { url: "https://ladder-check.test/cdn-cgi/challenge-platform/h/g/orchestrate", title: "403 Forbidden", status: 403 }, true],
  ["title only", { url: "https://ladder-check.test/account", title: "Attention Required! | Cloudflare", status: 403 }, true],
  ["bare 403", { url: "https://ladder-check.test/account", title: "403 Forbidden", status: 403 }, false],
])("P1b F32 climb: a 403 page, %s", async (_row, page, climbs) => {
  const { base, seen } = await ladderRoute(page, true);
  const [opened] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: "https://ladder-check.test/" })], false, [], { role: "unifiedBrowser", path: PROXY, sequential: true });
  expect(seen.filter(request => request.method === "murage/floor-read"), "the floor-read the 403 page should send").toEqual(climbs ? [STICKY, { method: "murage/floor-read", params: { trigger: "challenge", host: "ladder-check.test" } }] : [STICKY]);
  expect(String(opened.result.content?.[0]?.text)).toMatch(climbs ? /^MOVING TO THE OWNER'S BROWSER: / : /^Opened 403 Forbidden$/);
});

// Fable/Astra/Opus 32e11cd144 H1: a warm proxy outlives the turn (turn-credential.ts), so a climb must not outlive the turn it was granted in.
it("P4 F32 climb: the next turn on the same proxy process gets the built-in floor back; a pay click is held, never sent to the route", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-cred-")); const cred = join(dir, "cred.json");
  const turn = (token: string) => writeFileSync(cred, JSON.stringify({ unifiedBrowser: { MURAGE_CONTROL_TOKEN: token } }));
  turn("fixture-turn-1");
  try {
    const { base, seen } = await ladderRoute({ url: "https://ladder-check.test/cdn-cgi/challenge-platform/h/b/orchestrate", title: "Just a moment..." }, true);
    const [opened, clicked] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: "https://ladder-check.test/" }), ladderCall(2, "agent_browser_click", { selector: "@e9" })], false, [],
      { role: "unifiedBrowser", path: PROXY, sequential: true, env: { MURAGE_CRED_FILE: cred, MURAGE_CRED_SERVER: "unifiedBrowser" }, beforeSend: () => turn("fixture-turn-2") });
    expect(opened.result.content[0].text, "turn 1 did not climb").toMatch(/^MOVING TO THE OWNER'S BROWSER: ladder-check\.test /);
    expect(seen.filter(request => request.params?.name === "agent_browser_click"), "turn 2 sent a pay click past the built-in floor").toEqual([]);
    // The built-in floor held the pay click for the owner (its own words), rather than the step failing some other way.
    expect(clicked.result.content?.[0]?.text, "turn 2's pay click was not held by the built-in floor").toMatch(/^YOUR TURN: This step needs you in person \(.*Nothing was done\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ASTRA 1b476cac7e High: the turn can rotate in the middle of a call. The credential file here is a FIFO, so the test answers each read the
// proxy makes: turn 1 throughout turn 1, then on the click call the first read sees turn 1 and every later read turn 2 (the driver rotating).
it("P5 F32 climb: a turn rotating mid-call never pairs the old turn's climb with the new turn's authority", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ladder-fifo-")); const cred = join(dir, "cred.fifo"); execFileSync("mkfifo", [cred]);
  let rotating = false; let clickReads = 0; let stop = false;
  const writer = (async () => {
    while (!stop) {
      let fd: number;
      try { fd = openSync(cred, constants.O_WRONLY | constants.O_NONBLOCK); } catch { await new Promise(resolve => setTimeout(resolve, 1)); continue; }
      const token = rotating && clickReads++ > 0 ? "fixture-turn-2" : "fixture-turn-1";
      try { writeSync(fd, JSON.stringify({ unifiedBrowser: { MURAGE_CONTROL_TOKEN: token } })); } finally { closeSync(fd); }
      // Let that read reach EOF and close before the next open is answered.
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  })();
  try {
    const { base, bearers } = await ladderRoute({ url: "https://ladder-check.test/cdn-cgi/challenge-platform/h/b/orchestrate", title: "Just a moment..." }, true);
    const [opened] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: "https://ladder-check.test/" }), ladderCall(2, "agent_browser_click", { selector: "@e9" })], false, [],
      { role: "unifiedBrowser", path: PROXY, sequential: true, env: { MURAGE_CRED_FILE: cred, MURAGE_CRED_SERVER: "unifiedBrowser" }, beforeSend: () => { rotating = true; } });
    expect(opened.result.content[0].text, "turn 1 did not climb").toMatch(/^MOVING TO THE OWNER'S BROWSER: ladder-check\.test /);
    expect(bearers.filter(line => line.startsWith("agent_browser_click ")), "a click skipped the built-in floor under the next turn's authority").not.toContain("agent_browser_click Bearer fixture-turn-2");
  } finally { stop = true; await writer; rmSync(dir, { recursive: true, force: true }); }
});

// OPUS :12428 M1: the floor-read waits on the climb's bind in the owner's browser, which may wait on the owner. On the rung-1 deadline (60 s,
// the floor of MURAGE_BROWSER_CALL_TIMEOUT_MS) the proxy aborted it, and an aborted fetch seals the mount: the bot lost its browser for the
// rest of the turn while the server climbed. Here the climb answers after 61 s.
it("P6 F32 climb: a floor-read whose climb takes longer than the rung-1 deadline still reaches the bot as the climb", async () => {
  const { base, seen } = await ladderRoute({ url: "https://ladder-check.test/cdn-cgi/challenge-platform/h/b/orchestrate", title: "Just a moment..." }, true, 61_000);
  const [opened] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: "https://ladder-check.test/" })], false, [], { role: "unifiedBrowser", path: PROXY });
  expect(seen.filter(request => request.method === "murage/floor-read")).toEqual([STICKY, { method: "murage/floor-read", params: { trigger: "challenge", host: "ladder-check.test" } }]);
  expect(opened.result.content?.[0]?.text, "the proxy gave up on the climb at the rung-1 deadline").toMatch(/^MOVING TO THE OWNER'S BROWSER: ladder-check\.test /);
}, 120_000);

// r83 self-review Medium: P6 widened the deadline for the floor-read only. An ordinary rung-1 call (the bot's own browser, never the owner's
// Allow) keeps the rung-1 deadline (60 s): a hung own browser must not hold the bot for the owner's-browser deadline (31 min). Here the route
// answers a plain open after 61 s; the proxy has given up at 60 s (its mount seals, as for any lost transport) before that answer exists.
it("P7 F32 climb: an ordinary rung-1 call that never climbed keeps the rung-1 deadline", async () => {
  const { base, seen } = await ladderRoute({ url: "https://ladder-plain.test/reviews", title: "Reviews" }, true, 0, 61_000);
  const child = await spawnBoundProxy("unifiedBrowser", process.execPath, [PROXY], {
    env: { PATH: process.env.PATH, MURAGE_CONTROL_URL: base, MURAGE_CONTROL_TOKEN: "fixture-token", MURAGE_BOT_ID: "bot", MURAGE_THREAD_ID: "thread" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = new Promise<"gave up">(resolve => child.once("close", () => resolve("gave up")));
  const answered = new Promise<"waited">(resolve => createInterface({ input: child.stdout }).once("line", () => resolve("waited")));
  const started = Date.now();
  child.stdin.write(`${JSON.stringify(ladderCall(1, "agent_browser_open", { url: "https://ladder-plain.test/reviews" }))}\n`);
  try {
    const outcome = await Promise.race([closed, answered, new Promise<"neither">(resolve => setTimeout(() => resolve("neither"), 90_000))]);
    const waited = Date.now() - started;
    expect(seen.map(request => request.params?.name ?? request.method)).toEqual(["murage/floor-read", "agent_browser_open"]);
    expect(outcome, "an ordinary rung-1 call waited past the rung-1 deadline").toBe("gave up");
    // r84 self-review Low: "gave up" alone would also pass for a proxy that dropped the call early or for another reason.
    expect(waited, "the proxy gave up before the rung-1 deadline").toBeGreaterThanOrEqual(59_000);
    expect(boundTerminalReason(child), "the mount sealed for another reason than the rung-1 deadline").toBe("fetch:timeouterror");
  } finally { child.kill(); }
}, 120_000);

it("P2 F32 climb: a login path is reported as a login wall; a refused climb hands the bot the page result unchanged", async () => {
  const page = { url: "https://ladder-login.test/oauth/authorize?client=fixture", title: "Sign in" };
  const { base, seen } = await ladderRoute(page, false);
  const [opened] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: page.url })], false, [], { role: "unifiedBrowser", path: PROXY });
  expect(seen.filter(request => request.method === "murage/floor-read")).toEqual([STICKY, { method: "murage/floor-read", params: { trigger: "login", host: "ladder-login.test" } }]);
  expect(opened.result).toEqual({ content: [{ type: "text", text: "Opened Sign in" }], structuredContent: { response: { success: true, data: page } } });
});

// Q3 design section 5: the turn token's one sticky read replaces "0 extra calls"; a plain page adds no read of its own, on any later step either.
it("P3 F32 climb: a plain page sends no floor-read of its own (only the turn's one sticky read, before its first command)", async () => {
  const { base, seen } = await ladderRoute({ url: "https://ladder-plain.test/reviews", title: "Reviews" }, true);
  const [opened] = await exchange(base, [ladderCall(1, "agent_browser_open", { url: "https://ladder-plain.test/reviews" }), ladderCall(2, "agent_browser_snapshot", {})], false, [], { role: "unifiedBrowser", path: PROXY, sequential: true });
  expect(seen.map(request => request.params?.trigger ?? request.params?.name ?? request.method)).toEqual(["sticky", "agent_browser_open", "agent_browser_snapshot"]);
  expect(opened.result.content).toEqual([{ type: "text", text: "Opened Reviews" }]);
});
