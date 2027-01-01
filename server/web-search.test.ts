import { beforeEach, describe, expect, it, vi } from "vitest";
import { searchFlux, searchWeb } from "./web-search.ts";
import { resetFluxKeyHealthForTests } from "./flux-key-health.ts";

beforeEach(() => resetFluxKeyHealthForTests());

const input = { provider: "tavily" as const, apiKey: "fake-secret-canary", query: "fixture query" };
const response = (results: unknown) => Response.json({ results });
describe("bounded provider-neutral web search", () => {
  it("sends the exact Tavily basic request and normalizes bounded untrusted results", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response(Array.from({ length: 12 }, () => ({ title: "T".repeat(400), url: "https://example.com/source", content: "S".repeat(3000) }))));
    const result = await searchWeb({ ...input, maxResults: 10 }, { fetch: fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe("https://api.tavily.com/search");
    const init = fetcher.mock.calls[0][1]!;
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fake-secret-canary" } });
    expect(JSON.parse(init.body as string)).toEqual({ query: input.query, max_results: 10, search_depth: "basic", auto_parameters: false, include_answer: false, include_raw_content: false });
    expect(result.results).toHaveLength(10); expect(result.results[0].title).toHaveLength(300); expect(result.results[0].snippet).toHaveLength(2000);
    expect(result.untrusted).toBe(true); expect(result.privacyNotice).toContain("Tavily"); expect(result.costNotice).toContain("separate charges");
  });
  it("uses Exa Bearer search with bounded highlights, not full source retrieval", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response([{ title: "Source", url: "https://example.com/", highlights: ["First excerpt", "Second excerpt"] }]));
    const result = await searchWeb({ ...input, provider: "exa", maxResults: 2 }, { fetch: fetcher });
    expect(fetcher.mock.calls[0][0]).toBe("https://api.exa.ai/search");
    expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ query: input.query, numResults: 2, type: "auto", contents: { highlights: { maxCharacters: 2000 } } });
    expect(result.results[0].snippet).toBe("First excerpt\nSecond excerpt");
  });
  it("uses explicit paid Firecrawl v2 web search and normalizes bounded descriptions", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true, data: { web: Array.from({ length: 3 }, () => ({ title: "T".repeat(400), url: "https://example.com/", description: "D".repeat(3000) })) } }));
    const result = await searchWeb({ ...input, provider: "firecrawl", maxResults: 2 }, { fetch: fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe("https://api.firecrawl.dev/v2/search");
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fake-secret-canary" } });
    expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ query: input.query, limit: 2, sources: ["web"] });
    expect(result.provider).toBe("firecrawl"); expect(result.results).toHaveLength(2);
    expect(result.results[0].title).toHaveLength(300); expect(result.results[0].snippet).toHaveLength(2000);
    expect(result.untrusted).toBe(true); expect(result.privacyNotice).toContain("Firecrawl"); expect(result.costNotice).toContain("separate charges");
    await expect(searchWeb({ ...input, provider: "firecrawl" }, { fetch: vi.fn<typeof fetch>().mockResolvedValue(Response.json({ success: true, data: { web: [] } })) })).resolves.toMatchObject({ results: [] });
  });
  it.each([[401, "auth"], [403, "auth"], [402, "quota"], [429, "rate-limit"], [408, "timeout"], [500, "unavailable"]])("classifies Firecrawl HTTP %s without leaking errors or falling back", async (status, code) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("fake-secret-canary fixture query", { status: status as number }));
    const error = await searchWeb({ ...input, provider: "firecrawl" }, { fetch: fetcher }).catch(error => error);
    expect(error).toMatchObject({ code, status });
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/fake-secret-canary|fixture query/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("rejects Firecrawl failures, old or malformed envelopes, and unsafe result URLs", async () => {
    for (const payload of [null, { success: false, error: "fake-secret-canary fixture query" }, { success: true, data: [] }, { success: true, data: {} }, { data: { web: [] } },
      ...[{ title: "x", url: "https://example.com/", description: 42 }, { title: "x", url: "file:///private/data", description: "x" }, { title: "x", url: "https://user:secret@example.com/", description: "x" }].map(row => ({ success: true, data: { web: [row] } }))]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
      const error = await searchWeb({ ...input, provider: "firecrawl" }, { fetch: fetcher }).catch(error => error);
      expect(error).toMatchObject({ code: "invalid-response" });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/fake-secret-canary|fixture query/);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it("does not fetch without explicit provider/key or valid inputs", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(searchWeb({ ...input, provider: undefined }, { fetch: fetcher })).rejects.toMatchObject({ code: "missing-config" });
    await expect(searchWeb({ ...input, apiKey: "" }, { fetch: fetcher })).rejects.toMatchObject({ code: "missing-config" });
    await expect(searchWeb({ ...input, maxResults: 11 }, { fetch: fetcher })).rejects.toMatchObject({ code: "invalid-request" });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([[401, "auth"], [403, "auth"], [402, "quota"], [429, "rate-limit"], [432, "quota"], [433, "quota"], [503, "unavailable"]])("classifies HTTP %s without exposing provider response", async (status, code) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("fake-secret-canary fixture query", { status: status as number }));
    const error = await searchWeb(input, { fetch: fetcher }).catch(error => error);
    expect(error).toMatchObject({ code, status });
    expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/fake-secret-canary|fixture query/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed schemas and unsafe or credential-bearing result URLs", async () => {
    for (const value of [null, {}, [{ title: "x", url: "file:///private/data", content: "x" }], [{ title: "x", url: "https://user:secret@example.com/", content: "x" }], [{ title: "x", url: "https://example.com/", content: 42 }]]) {
      await expect(searchWeb(input, { fetch: vi.fn<typeof fetch>().mockResolvedValue(response(value)) })).rejects.toMatchObject({ code: "invalid-response" });
    }
    await expect(searchWeb(input, { fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("not JSON fake-secret-canary")) })).rejects.toMatchObject({ code: "invalid-response" });
  });
  it("cancels oversized bodies including undeclared streamed bytes", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); }, cancel });
    await expect(searchWeb(input, { fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(body)) })).rejects.toMatchObject({ code: "invalid-response" });
    expect(cancel).toHaveBeenCalled();
    await expect(searchWeb(input, { fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response("{}", { headers: { "content-length": String(1024 * 1024 + 1) } })) })).rejects.toMatchObject({ code: "invalid-response" });
  });
  it("applies the deadline to a stalled response body and cancels the stream", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    await expect(searchWeb(input, { timeoutMs: 20, fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response(body)) })).rejects.toMatchObject({ code: "timeout" });
    expect(cancel).toHaveBeenCalled();
  });
  it("handles external abort and offline errors without leaking their reason", async () => {
    const controller = new AbortController(); const fetcher = vi.fn<typeof fetch>().mockImplementation(() => new Promise(() => {}));
    const pending = searchWeb({ ...input, signal: controller.signal }, { fetch: fetcher });
    controller.abort("fake-secret-canary");
    await expect(pending).rejects.toMatchObject({ code: "cancel" });
    await expect(searchWeb(input, { fetch: vi.fn<typeof fetch>().mockRejectedValue(new Error("fake-secret-canary")) })).rejects.toMatchObject({ code: "offline", message: "Could not connect to the search provider." });
  });
  it("never follows a redirect or retries with the credential", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://other.invalid" } }));
    await expect(searchWeb(input, { fetch: fetcher })).rejects.toMatchObject({ code: "unavailable" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1]?.redirect).toBe("error");
  });
});

describe("web search through Flux Router (/v1/search, 2026-09-23 contract)", () => {
  const flux = { baseUrl: "https://api.fluxrouter.ai/v1/", apiKey: "fake-flux-canary", query: "What changed in the latest release?" };
  it("sends Flux's own request, with no model or tools, and keeps the answer, sources and actual charge", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      answer: "Here is the latest update.", citations: ["https://example.com/source", "javascript:alert(1)", "https://www.news.test/a"],
      provider: "xai", searches: 3, cost_microcents: 36240, cost_usd: "0.036240",
    }));
    const result = await searchFlux(flux, { fetch: fetcher });
    expect(fetcher.mock.calls[0][0]).toBe("https://api.fluxrouter.ai/v1/search");
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer fake-flux-canary" } });
    expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toEqual({ query: flux.query, provider: "xai" });
    expect(result).toMatchObject({ provider: "flux", answer: "Here is the latest update.", costUsd: "0.036240", searches: 3, untrusted: true });
    expect(result.results).toEqual([
      { title: "example.com", url: "https://example.com/source", snippet: "" },
      { title: "news.test", url: "https://www.news.test/a", snippet: "" },
    ]);
    expect(result.costNotice).toContain("several searches");
  });
  it("never turns an empty or incomplete answer into an empty success", async () => {
    for (const body of [{ answer: "", citations: [] }, { answer: "Something." }, { citations: ["https://example.com/"] }]) {
      await expect(searchFlux(flux, { fetch: vi.fn<typeof fetch>().mockResolvedValue(Response.json(body)) })).rejects.toMatchObject({ code: "invalid-response" });
    }
  });
  it("keeps Flux's error codes: a plan without search is not an empty balance", async () => {
    const refuse = (status: number, code = "") => vi.fn<typeof fetch>().mockResolvedValue(Response.json({ error: { code, message: "no" } }, { status }));
    await expect(searchFlux(flux, { fetch: refuse(402, "premium_locked") })).rejects.toMatchObject({ code: "plan", providerCode: "premium_locked" });
    await expect(searchFlux(flux, { fetch: refuse(402, "insufficient_balance") })).rejects.toMatchObject({ providerError: { fluxBudget: true, provider: "flux-router" } });
    await expect(searchFlux(flux, { fetch: refuse(401) })).rejects.toMatchObject({ code: "auth" });
    resetFluxKeyHealthForTests(); // the 401 above latched this key; the cases below are about other statuses
    await expect(searchFlux(flux, { fetch: refuse(429) })).rejects.toMatchObject({ code: "rate-limit" });
    await expect(searchFlux(flux, { fetch: refuse(503) })).rejects.toMatchObject({ code: "unavailable" });
  });
  it("refuses without a Flux key, and a query over Flux's 2,000 characters, before sending anything", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(searchFlux({ ...flux, apiKey: "" }, { fetch: fetcher })).rejects.toMatchObject({ code: "missing-config" });
    await expect(searchFlux({ ...flux, query: "q".repeat(2001) }, { fetch: fetcher })).rejects.toMatchObject({ code: "invalid-request" });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it.each([{ error: { code: "key_budget_reached" } }, { error: "key_budget_reached" }])("Flux search marks the memo and preserves a typed budget: %j", async body => {
  const { isBudgetReached, resetUnavailable } = await import("./voice/voice-routes.ts");
  resetUnavailable();
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(body, { status: 402 }));
  await expect(searchFlux({ baseUrl: "http://fixture.invalid/v1", apiKey: "fixture", query: "weather" }, { fetch: fetcher })).rejects.toMatchObject({ providerError: { fluxBudget: true } });
  expect(isBudgetReached({ via: "flux", label: "Flux", baseUrl: "http://fixture.invalid/v1", key: "fixture", model: "host" })).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("Flux credit header on a tool ends on a check", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 402, headers: { "X-Flux-Hold-Reason": "credit_unresolved" } }));
  await expect(searchFlux({ baseUrl: "http://fixture.invalid/v1", apiKey: "fixture", query: "weather" }, { fetch: fetcher })).rejects.toThrow("Flux couldn't check your credit just now.");
  expect(fetcher).toHaveBeenCalledOnce();
});
