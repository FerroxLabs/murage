import "../../shared/win-hide-child-process.mjs";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { createMcpCatalogWriter } from "../mcp-listed.ts";
// No native ports, encryption keys, or engine paths cross the turn boundary.
import { pathToFileURL } from "node:url";
import { runWithdrawable, untilAnswered, withdrawCall } from "./mcp-withdrawal.ts";
import { createLineSplitter } from "../mcp-bridge.ts";
import { proxyTransportLost, proxyFetch } from "../proxy-turn-release.ts";
// No native ports, encryption keys, or engine paths cross the turn boundary.
import type { Readable } from "node:stream";
import { BuiltinFloorGate, builtinNoLimits, builtinOwnerTurn, readBrowserRefusal } from "../browser-floor-builtin.ts";
import { UPLOAD_TOOL } from "../browser-engine-policy.ts";
import { BROWSER_EXTENSION_CALL_TIMEOUT_MS } from "../../shared/browser-extension-protocol.ts";
import { turnSecret, turnSecretWired } from "../turn-credential.ts";
import { browserResult, dispatchBrowserTool, handleBrowserRpc, type BrowserRpc } from "./unified-browser-core.ts";
import { climbToolText, readTrigger } from "../browser-ladder.ts";
/** The route answered this request itself, authenticated, with an uncoded error status: the request failed, the mount did not. */
const ROUTE_ANSWERED: ReadonlySet<string> = new Set(["http-400", "http-500"]);
/** F32 ladder T1/T2: the rung-1 results that carry the page the bot's own browser committed (its URL and title). */
const LADDER_READS = new Set(["agent_browser_open", "agent_browser_snapshot", "agent_browser_get_url", "agent_browser_get_title", "agent_browser_back",
  "agent_browser_forward", "agent_browser_reload", "agent_browser_tab_new", "agent_browser_tab_switch", "agent_browser_wait_for_load"]);
export async function runUnifiedBrowserProxy(env: NodeJS.ProcessEnv = process.env, options: { transport?: "builtin" | "extension"; input?: Readable } = {}) {
  const catalog = NotModelRequest("MCP catalog observer emits local tool discovery metadata to child stdout.", createMcpCatalogWriter(env, process.stdout, "unifiedBrowser"));
  // Only the owner-controlled mount selects the extension executor as the floor authority.
  const transport = options.transport ?? env.MURAGE_BROWSER_TRANSPORT ?? "builtin";
  if (transport !== "builtin" && transport !== "extension") throw new Error("Unknown browser transport");
  const base = new URL(env.MURAGE_CONTROL_URL!);
  if (base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname) || !turnSecretWired("MURAGE_CONTROL_TOKEN", env)) throw new Error("Missing browser authority");
  const url = new URL("/api/internal/unified-browser", base);
  url.searchParams.set("botId", env.MURAGE_BOT_ID!); url.searchParams.set("threadId", env.MURAGE_THREAD_ID!);
  // Longer for "Use my Chrome", whose first call waits on the owner's Allow.
  const callTimeout = transport === "extension" ? BROWSER_EXTENSION_CALL_TIMEOUT_MS : Math.min(600_000, Math.max(60_000, Number(env.MURAGE_BROWSER_CALL_TIMEOUT_MS) || 60_000));
  // F32 ladder: a climb holds for the turn it was granted in, never the process. A warm proxy outlives the turn, and the turn's control
  // token is minted per turn (index.ts internalToken), so a climb records that token and a call under any other token is rung 1 again.
  // A call reads the token ONCE and uses that one value for the floor decision, the deadline and the bearer, so a turn rotating mid-call can
  // never pair the old turn's climb with the new turn's authority.
  // The turn boundary rests on token identity alone: a re-mount inside one turn generation keeps the token, so it keeps the climb.
  // A floor-read waits for the climb's bind in the owner's browser (the owner may have to Allow it), so it gets that route's deadline:
  // on the rung-1 deadline the proxy would give up while the server still climbs. An upload waits for the owner's answer to its card.
  let climbedFor: string | undefined;
  const climbedUnder = (token: string) => climbedFor !== undefined && climbedFor === token;
  // MCP notifications/cancelled (LEDGER-1026 H22b): stdin is read while a call runs, so a cancel withdraws the running call at once
  // (mcp-withdrawal.ts); every other line waits its turn in `lines`. A cancel naming a call still waiting there marks it, and that
  // call is answered as cancelled without running.
  const lines: string[] = [];
  const cancelledQueued = new Set<string>();
  const queuedCall = (line: string, key: string) => { try { const rpc = JSON.parse(line); return rpc?.method === "tools/call" && JSON.stringify(rpc.id) === key; } catch { return false; } };
  const splitter = createLineSplitter(line => {
    let note: { method?: unknown; id?: unknown; params?: { requestId?: unknown } } | undefined;
    try { note = JSON.parse(line); } catch { /* drain skips it */ }
    if (note?.method !== "notifications/cancelled" || note.id !== undefined) { lines.push(line); return; }
    const key = JSON.stringify(note.params?.requestId);
    if (key !== undefined && lines.some(queued => queuedCall(queued, key))) cancelledQueued.add(key);
    else withdrawCall(note.params?.requestId);
  });
  const forward = async (method: string | undefined, params: Record<string, unknown> | undefined, token = turnSecret("MURAGE_CONTROL_TOKEN", env), retryable = false): Promise<unknown> => {
    const call = untilAnswered(AbortSignal.timeout(climbedUnder(token) || method === "murage/floor-read" || params?.name === UPLOAD_TOOL ? BROWSER_EXTENSION_CALL_TIMEOUT_MS : callTimeout));
    const response = await proxyFetch("unifiedBrowser", url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ method, params }), redirect: "error", signal: call.signal }, { retryable })
      // A withdrawn request is no lost connection: the mount stays up.
      .catch((error: unknown) => { throw call.stopped ? Object.assign(new Error(), { withdrawn: true }) : error; });
    call.answered();
    if (!response.ok) { throw Object.assign(new Error(), { refusal: await readBrowserRefusal(response), lostReason: `http-${response.status}` }); }
    if (!response.body) throw Object.assign(new Error(), { lostReason: "no-body" });
    const reader = response.body.getReader(); const chunks: Uint8Array[] = [];
    try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; chunks.push(chunk.value); } }
    catch (error) { await reader.cancel(); throw error; }
    finally { reader.releaseLock(); }
    try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw Object.assign(new Error(), { lostReason: "decode" }); }
  };
  // The flag only says the mount was made for an owner at No limits; the host re-reads the live policy and marks on every held step.
  const gate = transport === "builtin" ? new BuiltinFloorGate(builtinNoLimits(env), async () => ((await forward("murage/floor-lift", {})) as { lift?: unknown })?.lift === true, builtinOwnerTurn(env)) : undefined;
  // F32 ladder (MAIN-RULING 2026-12-01T12:29:44Z Q1): after a rung-1 read, the facts this proxy already holds (the committed URL and title of
  // the result) are checked against the floor's challenge and login signatures; only a hit sends ONE murage/floor-read, with the host and
  // nothing of the page. When the server climbs, the bot reads a fixed line instead of the page and later calls go to the owner's browser,
  // whose executor holds its own floor (as on a mount made for it), with that route's deadline, for the rest of that turn only.
  const afterRead = async (name: string, result: unknown, token: string): Promise<unknown> => {
    if (transport !== "builtin" || climbedUnder(token) || !LADDER_READS.has(name)) return result;
    const data = (result as { isError?: unknown; structuredContent?: { response?: { data?: { url?: unknown; title?: unknown } } } } | null);
    if (!data || data.isError) return result;
    const hit = readTrigger(data.structuredContent?.response?.data?.url, data.structuredContent?.response?.data?.title);
    if (!hit) return result;
    const answer = await forward("murage/floor-read", { trigger: hit.trigger, host: hit.host }, token).catch(() => undefined) as { climb?: unknown } | undefined;
    if (answer?.climb !== true) return result;
    climbedFor = token || undefined;
    return { content: [{ type: "text", text: climbToolText(hit.host) }] };
  };
  // Q3 design section 5: before the first command under a turn token, ONE murage/floor-read { trigger: "sticky" } asks whether this request
  // carries on in the owner's browser. No answer is not an answer: the read is retryable (a lost connection does not seal the mount), is
  // asked once more, and when both fail this one call answers an error and nothing is sent to any browser; the token stays not asked.
  // A server answer is not a lost one: Murage's refusal or a 401/403 fails the call as its command would (the refusal word for word, or the
  // mount sealed with its cause); only a lost connection, a lost or undecodable body, an uncoded 500 or a reply with no climb is asked again.
  let askedFor: string | undefined;
  const carriesOn = async (token: string): Promise<boolean | undefined> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await forward("murage/floor-read", { trigger: "sticky" }, token, true).catch((error: { refusal?: unknown; lostReason?: unknown } | undefined) => {
        if (error?.refusal || (typeof error?.lostReason === "string" && error.lostReason.startsWith("http-") && error.lostReason !== "http-500")) throw error;
        return undefined;
      }) as { climb?: unknown } | undefined;
      if (typeof answer?.climb === "boolean") return answer.climb;
    }
    return undefined;
  };
  const tools = {
    list: (params: BrowserRpc["params"]) => forward("tools/list", params),
    // The extension executor gathers its own facts and never exposes get_html to the model.
    call: async (params: BrowserRpc["params"]) => {
      const name = String(params?.name ?? "");
      const token = turnSecret("MURAGE_CONTROL_TOKEN", env);
      if (transport === "builtin" && token && !climbedUnder(token) && askedFor !== token) {
        const climb = await carriesOn(token);
        if (climb === undefined) return { isError: true, content: [{ type: "text", text: "The browser did not answer. Try again." }] };
        askedFor = token;
        if (climb) climbedFor = token;
      }
      const result = await dispatchBrowserTool(climbedUnder(token) ? undefined : gate, name, (params?.arguments ?? {}) as Record<string, unknown>,
        selector => forward("tools/call", { name: "agent_browser_get_html", arguments: { selector } }, token),
        () => forward("tools/call", params, token));
      return afterRead(name, result, token);
    },
  };
  const drain = async () => {
    // One line at a time: a call waiting its turn stays in `lines`, where a cancel can find it.
    for (let line = lines.shift(); line !== undefined; line = lines.shift()) {
      let rpc: BrowserRpc;
      try { rpc = JSON.parse(line); } catch { continue; }
      if (rpc?.id === undefined) continue;
      const req = catalog.observeRequest(rpc);
      await req.published;
      let response: Awaited<ReturnType<typeof handleBrowserRpc>>;
      const cancelled = rpc.method === "tools/call" && cancelledQueued.delete(JSON.stringify(rpc.id));
      try {
        if (cancelled) throw Object.assign(new Error(), { withdrawn: true });
        const error = req.callError;
        if (error) { await req.respond(browserResult(rpc.id, error)); continue; }
        response = rpc.method === "tools/call" ? await runWithdrawable(rpc.id, () => handleBrowserRpc(rpc, "murage-browser", tools)) : await handleBrowserRpc(rpc, "murage-browser", tools);
      } catch (error) {
        // The engine withdrew this call: its late reply is consumed by the release door (consuming-turn-ingress.ts), as MCP asks.
        if ((error as { withdrawn?: unknown } | undefined)?.withdrawn) { await req.respond(browserResult(rpc.id, { isError: true, content: [{ type: "text", text: "The call was cancelled." }] })); continue; }
        let failure = (error as { refusal?: { code: string; text: string } } | undefined)?.refusal;
        // sweep-1021 B6: an uncoded HTTP 500 is the local route failing on THIS request: it answered, authenticated, and never executed a fallback.
        // It used to seal the mount, so one route error took every browser tool away for the rest of the turn. It now fails that request only (the
        // body is still never read or forwarded). A tool listing is retried once, being a read; a tool call is not replayed, since the step may have run.
        // Every other loss (no connection, decode, no body, 401/403, 502..504) still seals.
        // q1025-browsermount (05bm M1): an uncoded 400 is the same answer (the route's default status for an error it threw on this
        // request, e.g. a tool call missing a required argument); it sealed the whole browser for one bad call, and the bot fell back
        // to the computer and asked the owner for setup mid-job. It now fails that request only, like a 500.
        if (!failure && ROUTE_ANSWERED.has(String((error as { lostReason?: unknown } | undefined)?.lostReason))) {
          if (rpc.method === "tools/list") {
            const again = await forward(rpc.method, rpc.params).then(value => ({ value }), (retryError: unknown) => ({ retryError }));
            if ("value" in again) { await req.respond(browserResult(rpc.id, again.value)); continue; }
            const retried = again.retryError as { refusal?: { code: string; text: string }; lostReason?: unknown } | undefined;
            if (retried?.refusal) failure = retried.refusal;
            else if (!ROUTE_ANSWERED.has(String(retried?.lostReason))) { proxyTransportLost("unifiedBrowser", `tools-list:${String(retried?.lostReason ?? "fetch").slice(0, 40)}`); continue; }
            else failure = { code: "browser_route_error", text: "The browser is not available right now. Try again in a moment." };
          } else if (rpc.method === "tools/call") {
            failure = { code: "browser_route_error", text: "The browser step failed inside Murage and may have happened. Check the page before repeating it." };
          }
        }
        // A recognized policy answer is an application response. Transport,
        // decoding and unknown failures still seal before any local fallback.
        // The terminal message names this cause (a status or code word, never the body).
        if (!failure) { proxyTransportLost("unifiedBrowser", `${rpc.method === "tools/list" ? "tools-list" : rpc.method === "tools/call" ? "tools-call" : "rpc"}:${(error as { lostReason?: unknown } | undefined)?.lostReason ?? "error"}`); return; }
        const text = failure.text;
        // A tool call fails as a tool result the model reads. Anything else
        // (tools/list above all) fails as a JSON-RPC error: a "result" with
        // no tools in it connected the server with zero tools and no reason.
        if (rpc.method !== "tools/call") { await req.respond({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: text, ...(failure ? { data: { code: failure.code } } : {}) } }); continue; }
        response = browserResult(rpc.id, { isError: true, code: failure.code, content: [{ type: "text", text }] });
      }
      await req.respond(response);
    }
  };
  // One drain at a time keeps calls in order; the read loop never waits on it.
  // A drain that throws ends the read loop with its error, as the serial loop did (the caller's exit path), never a silent proxy.
  const input = options.input ?? process.stdin;
  let draining = Promise.resolve();
  const kick = () => { draining = draining.then(drain).catch((error: unknown) => { input.destroy(error instanceof Error ? error : new Error(String(error))); throw error; }); draining.catch(() => {}); };
  for await (const chunk of input) { splitter.push(chunk); kick(); }
  splitter.flush(); kick(); await draining;
}
// BROWSERROOT-1020: a failed start used to exit 1 with nothing written. Its class and code (never its message) reach stderr,
// which the relay names on its dropped-mount line.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void runUnifiedBrowserProxy().catch(error => {
  const shape = error as { name?: unknown; code?: unknown } | null;
  try {
    NotModelRequest("Local browser proxy startup records only the failure class and code on stderr.", process.stderr.write(
      `[browser-proxy] start failed class=${String(shape?.name ?? typeof error).slice(0, 40)} code=${String(shape?.code ?? "-").slice(0, 40)}\n`));
  } catch { /* exit code still says it */ }
  process.exitCode = 1;
});
