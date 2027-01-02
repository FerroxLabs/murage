// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 (q1026-composioretry): Flux turns a connected-app call away before it
// runs when too many run at once: HTTP 429, Retry-After 2, and a body saying
// nothing was dispatched. That call is sent once more after the wait (never
// inside the connected-app hold the 429 opens); a second refusal reaches the
// bot once. A 429 that does not say nothing was dispatched may have run and is
// never sent again, and neither is one whose wait is longer than 30 s.
// Entry point: relayConnectedAppCall (the connector proxy's action path).
// fetch is a stub for the broker; no network. The 429 bodies are Flux #853's,
// byte for byte (FluxMain CONTRACT-REPLY :14665 to QUESTION :14635, Flux head 3eedb5176).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pagePolicy from "./flux-page-policy.ts";

import { applyManagedBrokerMessage, primeBrokerReadiness, relayConnectedAppCall, resetConnectedAppOperations, resetManagedBrokerState } from "./composio.ts";
import { dispatch, extension } from "./testing/flux-turn.ts";
import { resetAppCatalogState } from "./app-catalog.ts";
import { setBackoffRandomForTests } from "./upstream-backoff.ts";
import type { RelayReply } from "./connected-app-operations.ts";

const URL_ = "http://127.0.0.1:9/composio";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
/** Flux #853's two pre-exec concurrency 429 bodies, exactly as Flux sends them.
 * The room hold's "error" is the gate's own copy, which Murage never reads. */
const FLUX_853 = {
  "peer-held room": '{"error":"<gate hold copy>","code":"concurrency","dispatched":false}',
  "armed pre-read lost": '{"error":"Your available credit changed while this request started. Please retry.","code":"concurrency","dispatched":false}',
} as const;
type Flux853 = keyof typeof FLUX_853;
/** Flux #853: refused before anything ran, because too many calls are running. */
const busyNotSent = (kind: Flux853 = "peer-held room", retryAfter = "2") => () =>
  new Response(FLUX_853[kind], { status: 429, headers: { "content-type": "application/json", "retry-after": retryAfter } });
/** A 429 that does not say whether anything ran. */
const busyUnknown = () => json({ error: "Too many requests." }, 429, { "retry-after": "2" });
const KINDS = Object.keys(FLUX_853) as Flux853[];

const sendEmail = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { to: "ana@example.com", subject: "Hi", body: "See you" } }] };
const action = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: sendEmail } };
const read = (reply: RelayReply) => JSON.parse(new TextDecoder().decode(reply.bytes));
const text = (reply: RelayReply) => JSON.stringify(read(reply));
/** The bot is told the call failed (a JSON-RPC error or an error result). */
const failed = (reply: RelayReply) => { const m = read(reply); return !!m.error || m.result?.isError === true; };

let fetchMock: ReturnType<typeof vi.fn>;
/** Answers for each tools/call that reaches the broker, in order. */
let answers: Array<() => Response>;
const sent = () => fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/v1/mcp") && String(init?.body ?? "").includes('"tools/call"')).length;

beforeEach(async () => {
  resetManagedBrokerState();
  resetAppCatalogState({ disk: true });
  resetConnectedAppOperations();
  setBackoffRandomForTests(() => 1);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  answers = [];
  let n = 0;
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/health")) return json({ ready: true });
    if (String(url).endsWith("/v1/mcp") && String(init?.body ?? "").includes('"tools/call"')) {
      n++;
      const next = answers.shift();
      return next ? next() : json({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: `sent #${n}` }] } });
    }
    return json({ jsonrpc: "2.0", id: null, result: {} });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.useFakeTimers();
  applyManagedBrokerMessage({
    type: "murage:managed-composio", access: null, fluxBrokerUrl: URL_, fluxAccess: { url: URL_, token: "b".repeat(64) },
    legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null,
  });
  await primeBrokerReadiness();
});
afterEach(() => {
  resetManagedBrokerState();
  resetConnectedAppOperations();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setBackoffRandomForTests();
});

/** Runs the action to its answer, letting fake time pass; `before` runs just before the hold ends. */
async function run(before?: () => void): Promise<RelayReply> {
  let done: RelayReply | undefined;
  const reply = relayConnectedAppCall({} as never, action as never, undefined, undefined, { botId: "bot-a" }).then((value) => { done = value; return value; });
  await vi.advanceTimersByTimeAsync(29_999);
  before?.();
  for (let i = 0; i < 200 && !done; i++) await vi.advanceTimersByTimeAsync(1_000);
  return reply;
}

it("request policy / connected app", async ({ onTestFinished }) => {
  const policy = vi.spyOn(pagePolicy, "fluxPageHeaderEnabled").mockReturnValue(true);
  onTestFinished(() => { policy.mockRestore(); });
  const threadId = "app-thread";
  dispatch(threadId, { integrations: extension });
  const url = "https://api.fluxrouter.ai/composio";
  applyManagedBrokerMessage({
    type: "murage:managed-composio", access: null, fluxBrokerUrl: url, fluxAccess: { url, token: "b".repeat(64) },
    legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null,
  });
  await primeBrokerReadiness();
  const origin = { threadId, botId: "bot-a", generation: "one" };
  const reply = relayConnectedAppCall({} as never, action as never, undefined, undefined, { botId: origin.botId, origin });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(failed(await reply)).toBe(false);
  const calls = fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/v1/mcp") && String(init?.body).includes('"tools/call"'));
  expect(calls.map(([, init]) => new Headers(init.headers).get("x-flux-no-retain"))).toEqual(["1"]);
});

describe("a connected-app action Flux turned away because too many were running (429, nothing dispatched)", () => {
  it.each(KINDS)("%s: is sent once more after the hold, and the bot gets the app's answer", async (kind) => {
    answers.push(busyNotSent(kind));
    const reply = await run(() => expect(sent()).toBe(1)); // never inside the hold the 429 opened
    expect(sent()).toBe(2);
    expect(text(reply)).toContain("sent #2");
    expect(read(reply).error).toBeUndefined();
  });

  it.each(KINDS)("%s: a second refusal is not sent a third time and reaches the bot once", async (kind) => {
    // Lowest jitter: the second refusal's hold is 30 s, inside the cap, so only "once" stops a third send.
    setBackoffRandomForTests(() => 0);
    answers.push(busyNotSent(kind), busyNotSent(kind));
    const reply = await run();
    expect(sent()).toBe(2);
    expect(text(reply)).not.toContain("sent #");
    expect(failed(reply)).toBe(true);
  });

  it("a 429 that does not say nothing ran is never sent again", async () => {
    answers.push(busyUnknown);
    const reply = await run();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent()).toBe(1);
    expect(text(reply)).not.toContain("sent #");
    expect(failed(reply)).toBe(true);
  });

  it("a wait longer than 30 s is not waited out: the refusal reaches the bot, sent once", async () => {
    answers.push(busyNotSent("peer-held room", "60"));
    const reply = await run();
    expect(sent()).toBe(1);
    expect(text(reply)).not.toContain("sent #");
    expect(failed(reply)).toBe(true);
  });
});
