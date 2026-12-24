// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// N1 (1.0.21, designs/WEBREAD-CARDFREE-1021-r3.md): web_search hands each result a short id; `web_read {result: id}` is the
// only card-free read. The verdict is a pure shape rule (shared/own-servers.ts); every condition lives here, at the route,
// which runs once per call. Server memory only, keyed by generation; a restart or a released turn leaves nothing.
//
//   search reply accepted ──► live ──spend──► reading ──ok──► read (pages from the saved copy)
//        (reply not released: dropped)  │                └─any failure / Stop / Off──► refused
//                                      └─cap, settings, transport, guard──► refused
//   generation released or not active ──► entry gone (every id answers R1)
import { randomBytes } from "node:crypto";
import { autoVerdictOf, type AutoApprover, type AutoContext } from "./auto-approve.ts";
import type { GrantCall } from "../shared/app-action-grant.ts";
import { WEB_RESULT_ID } from "../shared/own-servers.ts";
import { redactUrlForOutput } from "./browser-output-redaction.ts";
import { fencePageText } from "./browser-untrusted.ts";
import { readWebPage } from "./web-read.ts";
import type { WebDocuments, WebPage } from "./web-documents.ts";
import { GuardRefused, type WebReadGuard } from "./web-read-guard.ts";

export const WEB_RESULT_FETCHES_MAX = 20, WEB_RESULT_IDS_MAX = 200, WEB_RESULT_ENTRIES_MAX = 512;
const URL_MAX = 2048;
export type WebResultClaim = { botId: string; threadId: string; generation: string };
type State = "staged" | "live" | "reading" | "read" | "refused";
type Result = { url: string; state: State; handle?: string };
type Entry = { botId: string; threadId: string; nonce: string; searches: number; fetches: number; minted: number; staged: number;
  results: Map<string, Result>; urls: Map<string, string>; closed: Set<string> };

export const R1 = "That result id is not open on this turn. To read a page, call web_read with its url; the owner will be asked first.";
export const R2 = (url: string) => `Murage did not open this search result without asking. Call web_read with url ${redactUrlForOutput(url)}; the owner will be asked first.`;
export const R3 = (target: string) => `This search result redirects to ${redactUrlForOutput(target)}. Murage did not follow it. Call web_read with that url; the owner will be asked first.`;
export const R4 = (url: string) => `Murage did not open this search result because it may point into a private network. Call web_read with url ${redactUrlForOutput(url)}; the owner will be asked first.`;

const normalized = (url: URL) => { const copy = new URL(url.href); copy.hash = ""; return copy.href; };
const bareHost = (host: string) => host.replace(/\.+$/, "").toLowerCase();
const ipLiteral = (host: string) => host.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/** Mint clause 5: the canonical hosts a query names, or null when the query carries an address (the search mints nothing).
 *  One %XX decode, NFKC, ideographic dots; each dotted run goes through the WHATWG host parser that produced the result's host. */
export function queryHosts(query: unknown): string[] | null {
  if (typeof query !== "string") return null;
  const q = query.replace(/(?:%[0-9a-fA-F]{2})+/g, run => { try { return decodeURIComponent(run); } catch { return run; } })
    .normalize("NFKC").replace(/[。．｡]/g, ".");
  if (q.includes("://") || /\[[^\]]*:[^\]]*\]/.test(q)) return null;
  const hosts: string[] = [];
  for (const run of q.match(/(?:[\p{L}\p{N}_-]+\.)+[\p{L}\p{N}_-]+/gu) ?? []) {
    try { hosts.push(bareHost(new URL(`http://${run}/`).hostname)); } catch { return null; }
  }
  return hosts;
}
const echoes = (host: string, named: readonly string[]) => named.some(other => host === other || host.endsWith("." + other) || other.endsWith("." + host));

/** Clauses 1-4 and 7, read by the route for this turn (index.ts builds them; each is fail-closed). */
export interface MintFacts {
  /** 1: the owner's own direct-chat turn (ownerDirectRuns), no No limits terms clause */
  ownerDirect: boolean;
  /** 2: the turn's own decision-layer level is Ask or Auto (Full access and No limits outputs stay exactly today's) */
  levelUncovered: boolean;
  /** 3: page reading is on in Settings */
  readingOn: boolean;
  /** 4: guarded transport ready and no environment proxy */
  transportReady: boolean;
  /** 7: the real judgment of `web_read {url}` for this address is an approval or the plain card, never a guard hold */
  judge: (url: string) => boolean;
}
/** Mint clause 7 (repeated at spend and per redirect hop): the real judgment of `web_read {url}` on this turn's own mount, at the
 *  turn's own level, no grants, with the stop line the ask site computes for that call. Only an approval or the plain always-ask card
 *  lets an id exist; any guard answer means the bot must use `url` and meet that hold as today. autoVerdictOf logs nothing. */
export const WEB_READ_PLAIN_CARD_RULE = "own-always-ask own:agents/web_read";
export function webReadUrlCall(url: string): { tool: string; summary: string; call: GrantCall } {
  const tool = "mcp__agents__web_read";
  return { tool, summary: `web_read ${url}`, call: { toolCall: { name: tool, input: { url } }, engine: "codex", mcpMounts: [{ engineName: "agents", mountId: "own:agents", provenance: "own" }] } };
}
export function webReadUrlUnheld(judged: AutoApprover, url: string, context: Omit<AutoContext, "call" | "stopLine"> & { stopLine: (call: ReturnType<typeof webReadUrlCall>) => AutoContext["stopLine"] | null }): boolean {
  try {
    const synthetic = webReadUrlCall(url), { stopLine, ...rest } = context, hit = stopLine(synthetic);
    if (hit !== null && hit !== undefined) return false;
    const verdict = autoVerdictOf(judged, synthetic.tool, synthetic.summary, { ...rest, call: synthetic.call, stopLine: null, unattended: false, automated: false });
    return verdict.approve !== null || (verdict.source === "always-ask" && verdict.rule === WEB_READ_PLAIN_CARD_RULE);
  } catch { return false; }
}
export interface MintBatch { ids: ReadonlyMap<number, string>; commit(): void; drop(): void }
const EMPTY: MintBatch = { ids: new Map(), commit() {}, drop() {} };

export class WebResults {
  private entries = new Map<string, Entry>();
  private readonly activeGeneration: (threadId: string) => string | undefined;
  private readonly nonce: () => string;
  constructor(activeGeneration: (threadId: string) => string | undefined, nonce: () => string = () => randomBytes(2).toString("hex")) { this.activeGeneration = activeGeneration; this.nonce = nonce; }

  /** The one identity check: the entry is this generation's, this bot's, and the generation is still the thread's live one. */
  private entry(claim: WebResultClaim): Entry | undefined {
    const entry = this.entries.get(claim.generation);
    return entry && entry.botId === claim.botId && entry.threadId === claim.threadId && this.activeGeneration(entry.threadId) === claim.generation ? entry : undefined;
  }

  /** Stage ids for one search reply. Nothing is readable until commit(), which the route calls only once the reply body was released. */
  stage(claim: WebResultClaim, query: unknown, results: readonly { url?: unknown }[], facts: MintFacts): MintBatch {
    if (!facts.ownerDirect || !facts.levelUncovered || !facts.readingOn || !facts.transportReady) return EMPTY;
    const named = queryHosts(query);
    if (!named) return EMPTY;
    let entry = this.entries.get(claim.generation);
    if (!entry) {
      if (this.entries.size >= WEB_RESULT_ENTRIES_MAX || this.activeGeneration(claim.threadId) !== claim.generation) return EMPTY;
      entry = { botId: claim.botId, threadId: claim.threadId, nonce: this.nonce(), searches: 0, fetches: 0, minted: 0, staged: 0, results: new Map(), urls: new Map(), closed: new Set() };
      this.entries.set(claim.generation, entry);
    }
    if (this.entry(claim) !== entry) return EMPTY;
    const search = ++entry.searches;
    if (search > 999) return EMPTY;
    const ids = new Map<number, string>(), fresh: string[] = [];
    results.forEach((row, index) => {
      if (typeof row?.url !== "string" || row.url.length > URL_MAX) return;
      let url: URL;
      try { url = new URL(row.url); } catch { return; }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || ipLiteral(url.hostname)) return;
      const key = normalized(url);
      // closed wins: a refused or read URL gets no new id; an id already handed out still pages its saved copy
      if (entry.closed.has(key) || echoes(bareHost(url.hostname), named) || !facts.judge(url.href)) return;
      const existing = entry.urls.get(key);
      if (existing) { ids.set(index, existing); return; }
      if (index > 99 || entry.minted + entry.staged >= WEB_RESULT_IDS_MAX) return;
      const id = `${entry.nonce}-${search}-${index}`;
      entry.results.set(id, { url: url.href, state: "staged" });
      entry.urls.set(key, id); entry.staged++; fresh.push(id); ids.set(index, id);
    });
    let settled = false;
    const settle = (keep: boolean) => {
      if (settled) return; settled = true;
      entry.staged -= fresh.length;
      for (const id of fresh) {
        const result = entry.results.get(id)!;
        if (keep) { result.state = "live"; entry.minted++; }
        else { entry.results.delete(id); entry.urls.delete(normalized(new URL(result.url))); }
      }
    };
    return { ids, commit: () => settle(true), drop: () => settle(false) };
  }

  /** One synchronous spend per `result` call. */
  spend(claim: WebResultClaim, id: string, still: { allowed: boolean; judge: (url: string) => boolean }):
    | { kind: "none" } | { kind: "saved"; handle: string } | { kind: "refused"; url: string }
    | { kind: "go"; url: string; finish: (handle?: string) => void } {
    const entry = this.entry(claim), result = entry?.results.get(id);
    if (!entry || !result) return { kind: "none" };
    if (result.state === "read") return result.handle ? { kind: "saved", handle: result.handle } : { kind: "none" };
    if (result.state !== "live") return { kind: "none" };
    entry.closed.add(normalized(new URL(result.url)));
    if (entry.fetches >= WEB_RESULT_FETCHES_MAX || !still.allowed || !still.judge(result.url)) { result.state = "refused"; return { kind: "refused", url: result.url }; }
    result.state = "reading"; entry.fetches++;
    return { kind: "go", url: result.url, finish: handle => { if (result.state !== "reading") return; result.state = handle ? "read" : "refused"; if (handle) result.handle = handle; } };
  }

  /** The ledger URL an id names on this thread's live generation, for the activity chip (never the engine's own text). */
  urlOf(generation: string | undefined, id: string): string | undefined {
    return generation === undefined ? undefined : this.entries.get(generation)?.results.get(id)?.url;
  }
  release(generation: string): void { this.entries.delete(generation); }
  get size(): number { return this.entries.size; }
  /** Witness view: deep-comparable, no live references. */
  snapshot(generation: string) {
    const entry = this.entries.get(generation);
    return entry && { fetches: entry.fetches, minted: entry.minted, searches: entry.searches, closed: [...entry.closed].sort(),
      results: Object.fromEntries([...entry.results].map(([id, r]) => [id, { url: r.url, state: r.state, ...(r.handle ? { handle: r.handle } : {}) }])) };
  }
}

/** Publish ids with the reply: staged before the write, live in the same tick only if the body really went out, dropped otherwise. */
export function replyWithIds<T>(batch: MintBatch, write: () => T, released: () => boolean): T {
  let value: T;
  try { value = write(); } catch (error) { batch.drop(); throw error; }
  if (released()) batch.commit(); else batch.drop();
  return value;
}
/** The consuming writer's read-only accessor; a plain response counts when its body ended. */
export function bodyReleased(res: object): boolean {
  return "bodyReleased" in res ? (res as { bodyReleased?: unknown }).bodyReleased === true : (res as { writableEnded?: unknown }).writableEnded === true;
}
export function withResultIds<R extends { url?: unknown }>(results: readonly R[], ids: ReadonlyMap<number, string>): (R & { result_id?: string })[] {
  return ids.size ? results.map((row, index) => ids.has(index) ? { ...row, result_id: ids.get(index)! } : row) : results as R[];
}

const sameSite = (from: URL, to: URL) => {
  const a = from.hostname.replace(/^www\./, ""), b = to.hostname.replace(/^www\./, "");
  return a === b && (to.protocol === from.protocol || (from.protocol === "http:" && to.protocol === "https:")) && to.port === "";
};

/** The live check of one card-free read: the claim is still active, page reading is on, and no settings write changed it since the
 *  read began (an epoch, not the boolean, so Off then On within a moment still cancels). */
export function readAuthority(isActive: () => boolean, epoch: () => number, readingOn: () => boolean): () => boolean {
  const start = epoch();
  return () => isActive() && epoch() === start && readingOn();
}
export type ResultReadInput = { result: string; offset?: number; length?: number };
export type ResultReadAnswer = { ok: true; page: WebPage & { untrusted: true; fenceOrigin: string } } | { ok: false; error: string };

/** The `result` branch of /api/internal/web-read. `authorize` is the route's live check (claim active and the page-reading
 *  epoch unchanged); `signal` is aborted by the route's stop watcher and by the response closing. */
export async function readResult(ledger: WebResults, claim: WebResultClaim, input: ResultReadInput, deps: {
  allowed: () => boolean; judge: (url: string) => boolean; guard: WebReadGuard; documents: WebDocuments; scope: string;
  authorize: () => boolean; signal: AbortSignal;
}): Promise<ResultReadAnswer> {
  if (typeof input.result !== "string" || !WEB_RESULT_ID.test(input.result)) return { ok: false, error: R1 };
  const range = { ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.length !== undefined ? { length: input.length } : {}) };
  const spent = ledger.spend(claim, input.result, { allowed: deps.allowed(), judge: deps.judge });
  if (spent.kind === "none") return { ok: false, error: R1 };
  if (spent.kind === "refused") return { ok: false, error: R2(spent.url) };
  if (spent.kind === "saved") {
    try {
      if (!deps.authorize()) return { ok: false, error: R1 };
      const page = deps.documents.read(deps.scope, { handle: spent.handle, ...range }), origin = deps.documents.origin(deps.scope, spent.handle);
      return { ok: true, page: { ...page, text: fencePageText(page.text, { origin, kind: "read" }), untrusted: true, fenceOrigin: origin } };
    } catch { return { ok: false, error: R1 }; }
  }
  const start = new URL(spent.url);
  let offsite: string | undefined;
  const session = deps.guard.session({ signal: deps.signal, authorize: deps.authorize });
  try {
    const first = await readWebPage({ url: spent.url, ...(input.length !== undefined ? { length: input.length } : {}) }, {
      documents: deps.documents, scope: deps.scope, fetch: session.fetch, authorize: deps.authorize, fenceOrigin: start.origin,
      admitUrl: async hop => {
        if (!deps.authorize()) throw new Error("cancelled");
        const next = new URL(hop);
        if (normalized(next) === normalized(start)) return;
        if (!sameSite(start, next) || !deps.judge(next.href)) { offsite = next.href; throw new Error("offsite"); }
      },
    });
    if (!deps.authorize()) { spent.finish(); return { ok: false, error: R4(spent.url) }; }
    spent.finish(first.handle);
    const page = input.offset ? (saved => ({ ...saved, text: fencePageText(saved.text, { origin: start.origin, kind: "read" }) }))(deps.documents.read(deps.scope, { handle: first.handle, ...range })) : first;
    return { ok: true, page: { ...page, untrusted: true, fenceOrigin: start.origin } };
  } catch {
    spent.finish();
    if (offsite) return { ok: false, error: R3(offsite) };
    return { ok: false, error: session.refusal() instanceof GuardRefused || !deps.authorize() ? R4(spent.url) : R2(spent.url) };
  } finally { await session.close(); }
}

/** The activity chip of a `result` read names the page: the ledger URL for an id this thread's live turn minted. */
export function webResultSummary(ledger: WebResults, generation: string | undefined, toolName: string, input: unknown, summary: string | undefined): string | undefined {
  if (toolName.split(/__|[./:\s]/).filter(Boolean).pop() !== "web_read" || !input || typeof input !== "object") return summary;
  const id = (input as { result?: unknown }).result;
  const url = typeof id === "string" && WEB_RESULT_ID.test(id) ? ledger.urlOf(generation, id) : undefined;
  return url ? redactUrlForOutput(url) : summary;
}
