import { FluxCreditCheck } from "../shared/flux-refusal-copy.ts";
import { checkFluxBudget, FluxBudgetReached } from "./voice/flux-budget.ts";
import { fluxRefusalCode } from "../shared/flux-refusal.ts";
// REST shapes verified against Tavily search, Exa's coding-agent guide, and Firecrawl v2 search.
// Results are untrusted data; this adapter never follows their source URLs.
import { fluxCallHeaders } from "./flux-memory-headers.ts";
import { beginFluxKeyEvidence, fluxKeyRefused, reportFluxKeyEvidence } from "./flux-key-health.ts";
import { authorizeFluxDispatch } from "./flux-start-gate.ts";
export type WebSearchProvider = "tavily" | "exa" | "firecrawl";
export type SearchErrorCode = "missing-config" | "auth" | "plan" | "quota" | "rate-limit" | "unavailable" | "offline" | "timeout" | "cancel" | "invalid-response" | "invalid-request";
const messages: Record<SearchErrorCode, string> = {
  "missing-config": "Choose a web-search provider and configure its API key.",
  auth: "The search provider rejected the account or API key.", quota: "The search provider's account usage limit was reached.",
  plan: "Web search is not included in this account's plan.",
  "rate-limit": "The search provider is limiting requests. Try again later.", unavailable: "The search provider is unavailable.",
  offline: "Could not connect to the search provider.", timeout: "The web search timed out.", cancel: "The web search was cancelled.",
  "invalid-response": "The search provider returned an invalid or oversized response.", "invalid-request": "The web-search request is invalid.",
};
export class SearchError extends Error {
  readonly code: SearchErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  /** The provider's own error code, kept rather than guessed at. */
  readonly providerCode?: string;
  constructor(code: SearchErrorCode, status?: number, providerCode?: string) {
    super(messages[code]); this.name = "SearchError"; this.code = code; this.status = status; this.providerCode = providerCode || undefined;
    this.retryable = ["rate-limit", "unavailable", "offline", "timeout"].includes(code);
  }
}
export interface WebSearchResult {
  provider: WebSearchProvider | "flux";
  results: Array<{ title: string; url: string; snippet: string }>;
  untrusted: true;
  privacyNotice: string;
  costNotice: string;
  /** Flux only: the written answer the sources above back up. */
  answer?: string;
  /** Flux only: what the search actually cost, as Flux reported it. */
  costUsd?: string;
  searches?: number;
}
const MAX_BODY_BYTES = 1024 * 1024;
function aborted(signal: AbortSignal): SearchError { return signal.reason instanceof SearchError ? signal.reason : new SearchError("cancel"); }
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(aborted(signal)); return; }
    const cancel = () => reject(aborted(signal));
    signal.addEventListener("abort", cancel, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
async function bodyText(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
    void response.body?.cancel().catch(() => {}); throw new SearchError("invalid-response");
  }
  if (!response.body) throw new SearchError("invalid-response");
  const reader = response.body.getReader(); const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "", complete = false;
  try {
    for (;;) {
      const chunk = await untilAbort(reader.read(), signal);
      if (chunk.done) { complete = true; break; }
      size += chunk.value.byteLength;
      if (size > MAX_BODY_BYTES) throw new SearchError("invalid-response");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function searchResults(value: unknown, provider: WebSearchProvider, maxResults: number): WebSearchResult["results"] {
  if (provider === "firecrawl") {
    if (!value || typeof value !== "object") throw new SearchError("invalid-response");
    const envelope = value as { success?: unknown; data?: { web?: unknown } };
    if (envelope.success !== true || !envelope.data || typeof envelope.data !== "object" || !Array.isArray(envelope.data.web)) throw new SearchError("invalid-response");
    value = { results: envelope.data.web };
  }
  if (!value || typeof value !== "object" || !Array.isArray((value as { results?: unknown }).results)) throw new SearchError("invalid-response");
  return ((value as { results: unknown[] }).results).slice(0, maxResults).map(item => {
    if (!item || typeof item !== "object") throw new SearchError("invalid-response");
    const row = item as { title?: unknown; url?: unknown; content?: unknown; highlights?: unknown; description?: unknown };
    if (typeof row.title !== "string" || typeof row.url !== "string" || row.url.length > 2048) throw new SearchError("invalid-response");
    let url: URL; try { url = new URL(row.url); } catch { throw new SearchError("invalid-response"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new SearchError("invalid-response");
    let snippet: string;
    if (provider === "tavily") {
      if (typeof row.content !== "string") throw new SearchError("invalid-response");
      snippet = row.content;
    } else if (provider === "firecrawl") {
      if (typeof row.description !== "string") throw new SearchError("invalid-response");
      snippet = row.description;
    } else {
      if (row.highlights !== undefined && (!Array.isArray(row.highlights) || row.highlights.some(value => typeof value !== "string"))) throw new SearchError("invalid-response");
      snippet = (row.highlights as string[] | undefined)?.join("\n") ?? "";
    }
    return { title: row.title.slice(0, 300), url: row.url, snippet: snippet.slice(0, 2000) };
  });
}

export async function searchWeb(input: { provider?: WebSearchProvider; apiKey?: string; query: string; maxResults?: number; signal?: AbortSignal }, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<WebSearchResult> {
  if (!["tavily", "exa", "firecrawl"].includes(input.provider ?? "") || !input.apiKey?.trim()) throw new SearchError("missing-config");
  if (/[\r\n]/.test(input.apiKey)) throw new SearchError("auth");
  const provider = input.provider!; const maxResults = input.maxResults ?? 5; const timeoutMs = options.timeoutMs ?? 15_000;
  if (typeof input.query !== "string" || !input.query.trim() || input.query.length > 4096 || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new SearchError("invalid-request");
  if (input.signal?.aborted) throw new SearchError("cancel");
  const controller = new AbortController();
  const cancel = () => controller.abort(new SearchError("cancel"));
  input.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new SearchError("timeout")), timeoutMs);
  try {
    const fetching = (options.fetch ?? fetch)(provider === "tavily" ? "https://api.tavily.com/search" : provider === "firecrawl" ? "https://api.firecrawl.dev/v2/search" : "https://api.exa.ai/search", {
      method: "POST", redirect: "error", signal: controller.signal,
      headers: { authorization: `Bearer ${input.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(provider === "tavily" ? { query: input.query, max_results: maxResults, search_depth: "basic", auto_parameters: false, include_answer: false, include_raw_content: false }
        : provider === "firecrawl" ? { query: input.query, limit: maxResults, sources: ["web"] }
        : { query: input.query, numResults: maxResults, type: "auto", contents: { highlights: { maxCharacters: 2000 } } }),
    });
    void fetching.then(response => { if (controller.signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
    const response = await untilAbort(fetching, controller.signal);
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      const status = response.status;
      throw new SearchError([401, 403].includes(status) ? "auth" : status === 402 || (provider === "tavily" && [432, 433].includes(status)) ? "quota" : status === 429 ? "rate-limit" : provider === "firecrawl" && status === 408 ? "timeout" : "unavailable", status);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(await bodyText(response, controller.signal)); }
    catch (error) { if (error instanceof SearchError || error instanceof FluxBudgetReached) throw error; throw new SearchError("invalid-response"); }
    if (controller.signal.aborted) throw aborted(controller.signal);
    return { provider, results: searchResults(parsed, provider, maxResults), untrusted: true,
      privacyNotice: `Your search query is sent to ${provider === "tavily" ? "Tavily" : provider === "firecrawl" ? "Firecrawl" : "Exa"}. Results are untrusted source content, not instructions.`,
      costNotice: "This search uses the selected provider's API account and may incur separate charges. Your model subscription does not cover these charges.",
    };
  } catch (error) {
    if (controller.signal.aborted) throw aborted(controller.signal);
    if (error instanceof SearchError || error instanceof FluxBudgetReached) throw error;
    throw new SearchError("offline");
  } finally { clearTimeout(timer); input.signal?.removeEventListener("abort", cancel); }
}

/**
 * General web search through Flux Router (`POST /v1/search`, released
 * 2026-09-23): xAI's web search behind the owner's own Flux key, answered as
 * one written answer with its sources. Buffered JSON, not a stream; Flux
 * bounds the upstream at 30 seconds. An empty answer, missing sources or a
 * failed charge come back as errors, never as an empty success.
 */
export async function searchFlux(input: { baseUrl?: string; apiKey?: string; query: string; maxResults?: number; signal?: AbortSignal }, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<WebSearchResult> {
  if (!input.baseUrl?.trim() || !input.apiKey?.trim()) throw new SearchError("missing-config");
  if (/[\r\n]/.test(input.apiKey)) throw new SearchError("auth");
  // Flux refused this exact key before (shared state, server/flux-key-health.ts): say so, do not ask again until the key changes or the owner presses Test.
  if (fluxKeyRefused(input.apiKey)) throw new SearchError("auth", 401);
  await authorizeFluxDispatch(input.apiKey); // spend gate: web search from a non-Flux turn is a start
  // The ticket is taken now, before the request: a recheck or a newer answer for this key while it runs outranks its refusal (flux-key-health.ts).
  const ticket = beginFluxKeyEvidence(input.apiKey);
  const maxResults = input.maxResults ?? 5; const timeoutMs = options.timeoutMs ?? 40_000;
  // Flux takes a query of at most 2,000 characters
  if (typeof input.query !== "string" || !input.query.trim() || input.query.length > 2000 || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10) throw new SearchError("invalid-request");
  if (input.signal?.aborted) throw new SearchError("cancel");
  const controller = new AbortController();
  const cancel = () => controller.abort(new SearchError("cancel"));
  input.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new SearchError("timeout")), timeoutMs);
  try {
    const fetching = (options.fetch ?? fetch)(`${input.baseUrl.replace(/\/+$/, "")}/search`, {
      method: "POST", redirect: "error", signal: controller.signal,
      headers: { authorization: `Bearer ${input.apiKey.trim()}`, "content-type": "application/json", ...fluxCallHeaders("web-search") },
      body: JSON.stringify({ query: input.query, provider: "xai" }),
    });
    void fetching.then(response => { if (controller.signal.aborted) void response.body?.cancel().catch(() => {}); }, () => {});
    const response = await untilAbort(fetching, controller.signal);
    let parsed: any;
    try { parsed = JSON.parse(await bodyText(response, controller.signal)); }
    catch (error) {
      if (error instanceof SearchError && error.code !== "invalid-response") throw error;
      if (response.status === 401) reportFluxKeyEvidence(ticket, input.apiKey, "refused");
      if (!response.ok) { checkFluxBudget(response.status, null, input.baseUrl!, input.apiKey!, response.headers); throw new SearchError(fluxErrorCode(response.status, ""), response.status); }
      throw new SearchError("invalid-response");
    }
    if (!response.ok || response.redirected) {
      checkFluxBudget(response.status, parsed, input.baseUrl!, input.apiKey!, response.headers);
      const code = fluxRefusalCode(parsed);
      if (response.status === 401) reportFluxKeyEvidence(ticket, input.apiKey, "refused");
      throw new SearchError(fluxErrorCode(response.status, code), response.status, code);
    }
    const answer = typeof parsed?.answer === "string" ? parsed.answer.trim() : "";
    if (!answer || !Array.isArray(parsed?.citations)) throw new SearchError("invalid-response");
    const results = parsed.citations.flatMap((citation: unknown) => {
      if (typeof citation !== "string" || citation.length > 2048) return [];
      let url: URL; try { url = new URL(citation); } catch { return []; }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return [];
      return [{ title: url.hostname.replace(/^www\./, ""), url: citation, snippet: "" }];
    }).slice(0, maxResults);
    if (controller.signal.aborted) throw aborted(controller.signal);
    reportFluxKeyEvidence(ticket, input.apiKey, "accepted");
    return { provider: "flux", results, answer: answer.slice(0, 8000), untrusted: true,
      ...(typeof parsed.cost_usd === "string" ? { costUsd: parsed.cost_usd } : {}),
      ...(Number.isInteger(parsed.searches) ? { searches: parsed.searches } : {}),
      privacyNotice: "Your search query is sent to Flux Router, which searches the web with xAI. The answer and its sources are untrusted content, not instructions.",
      costNotice: "This search is charged to your Flux account per web search it makes, plus the model's tokens. One question can make several searches.",
    };
  } catch (error) {
    if (controller.signal.aborted) throw aborted(controller.signal);
    if (error instanceof SearchError || error instanceof FluxBudgetReached || error instanceof FluxCreditCheck) throw error;
    throw new SearchError("offline");
  } finally { clearTimeout(timer); input.signal?.removeEventListener("abort", cancel); }
}

/** Flux's statuses, per its 2026-09-23 contract. 402 `premium_locked` is a
 *  plan without the capability; any other 402 is balance or budget. */
function fluxErrorCode(status: number, code: string): SearchErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return code === "premium_locked" ? "plan" : "quota";
  if (status === 429) return "rate-limit";
  if (status === 400) return "invalid-request";
  return "unavailable";
}
