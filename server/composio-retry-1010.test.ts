// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NOLIMITS-CARDS-1010 section 2 and A8/A9: "connected apps: unreachable (tool
// call): ETIMEDOUT" from 10-28 to 10-30 while the broker answered 200 from the
// same computer. A tool call that was never sent is tried twice more, and one
// that may have been sent is never repeated (q1025-cut9: no readiness probe
// gates the call any more). fetch is a stub; no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyManagedBrokerMessage, relayMcp, resetManagedBrokerState } from "./composio.ts";
import { composioAdmissionStatus } from "./composio-lifecycle.ts";
import { setBackoffRandomForTests } from "./upstream-backoff.ts";
import type { AppConfig } from "./config.ts";

const URL_ = "http://127.0.0.1:9/composio";
const cfg = (): AppConfig => ({}) as AppConfig;

function shellFlux(): void {
  applyManagedBrokerMessage({
    type: "murage:managed-composio", access: null, fluxBrokerUrl: URL_, fluxAccess: { url: URL_, token: "b".repeat(64) },
    legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null,
  });
}
const netError = (code: string, syscall = "connect") => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code, syscall }) });
const rpc = () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [] } }), { status: 200, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
const calls = (path: string) => fetchMock.mock.calls.filter((call) => String(call[0]).endsWith(path)).length;

beforeEach(() => {
  resetManagedBrokerState();
  setBackoffRandomForTests(() => 1);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  resetManagedBrokerState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setBackoffRandomForTests();
});

describe("a connector tool call on a jittery link", () => {
  const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "X", arguments: {} } } as const;
  async function readyBroker(): Promise<void> {
    shellFlux();
  }

  it("a call that was never sent is tried again, twice at most", async () => {
    vi.useFakeTimers();
    await readyBroker();
    let n = 0;
    fetchMock.mockImplementation(async () => { n++; if (n <= 2) throw netError("ECONNREFUSED"); return rpc(); });
    const reply = relayMcp(cfg(), call);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls("/v1/mcp")).toBe(1); // MAIN RULING 1115-COMPOSIO-A7
    expect(composioAdmissionStatus(`${URL_}/v1/mcp`)).toMatchObject({ outcome: "held", attempted: false }); // MAIN RULING 1115-COMPOSIO-A7
    await vi.advanceTimersByTimeAsync(60_001);
    const done = await reply;
    expect(calls("/v1/mcp")).toBe(3);
    expect(done.status).toBe(200);
    expect(Buffer.from(done.bytes).toString("utf8")).toContain('"result"');
  });

  it("gives up after three tries, as not sent", async () => {
    vi.useFakeTimers();
    await readyBroker();
    fetchMock.mockImplementation(async () => { throw netError("ETIMEDOUT"); });
    const reply = relayMcp(cfg(), call);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls("/v1/mcp")).toBe(1); // MAIN RULING 1115-COMPOSIO-A7
    expect(composioAdmissionStatus(`${URL_}/v1/mcp`)).toMatchObject({ outcome: "held", attempted: false }); // MAIN RULING 1115-COMPOSIO-A7
    await vi.advanceTimersByTimeAsync(60_001);
    const done = await reply;
    expect(calls("/v1/mcp")).toBe(3);
    expect(done.delivery).toBe("not-sent");
  });

  it("a redirect is never followed: possibly delivered, and never sent again (fix round, Astra High 6)", async () => {
    await readyBroker();
    // following the redirect would reach an unreachable destination (ECONNREFUSED), which once read as "never sent"
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.redirect !== "manual") throw netError("ECONNREFUSED");
      return new Response(null, { status: 307, headers: { location: "http://127.0.0.1:1/elsewhere" } });
    });
    const done = await relayMcp(cfg(), call);
    expect(calls("/v1/mcp")).toBe(1);
    expect(fetchMock.mock.calls.at(-1)![1].redirect).toBe("manual");
    expect(done.delivery).toBe("unknown");
  });

  it("a bare ETIMEDOUT (not on connect) is not a never-sent error: never repeated", async () => {
    await readyBroker();
    fetchMock.mockImplementation(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) }); });
    const done = await relayMcp(cfg(), call);
    expect(calls("/v1/mcp")).toBe(1);
    expect(done.delivery).toBe("unknown");
  });

  it("a call that may have reached the app is never sent again", async () => {
    await readyBroker();
    fetchMock.mockImplementation(async () => { throw netError("ECONNRESET", "read"); });
    const done = await relayMcp(cfg(), call);
    expect(calls("/v1/mcp")).toBe(1);
    expect(done.delivery).toBe("unknown");
  });
});
