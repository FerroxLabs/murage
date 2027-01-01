import { fluxRouteFor, registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
// Boundary adapters for refusal-contract-A2.1. Read before display sanitization.
import { classify, decide, dict, extract, fluxErrorCode, fluxKeyCode, fluxKeyLine, hasPlanLockedField, planLockedRelayText, signalsFromUpstream, type Decision, type Endpoint } from '../../shared/flux-busyloop.ts';
import { fluxBusyBody, fluxRefusalCode, refusalHttpStatus } from '../flux-refusal.ts';
import { readFluxJson } from './flux-json-reader.ts';
import { FLUX_RETRY_AFTER_MAX_MS } from '../flux-memory-capture.ts';

type FluxResponse = { endpoint?: Endpoint; status: number; headers?: Headers; body?: unknown } | { upstream: unknown; message: string; body?: unknown };
/** The single decision entry for HTTP envelopes, parsed stream frames and ACP
 * projections. Call before display truncation, recovery, retry or dispatch. */
export function fluxResponseDecision(response: FluxResponse, now = Date.now()): Decision {
  return 'upstream' in response
    ? decide(signalsFromUpstream(response.upstream, response.message, now, response.body))
    : classify(response.endpoint ?? 'chat', response.status, response.headers ? Object.fromEntries(response.headers) : {}, response.body, now);
}
export async function inspectFluxResponse(response: Response, routed: boolean, signal?: AbortSignal, jsonBody = false): Promise<{ decision?: Decision; rawBody?: string; bytes?: number }> {
  if (!routed) return {};
  let rawBody: string | undefined, bytes: number | undefined, body: unknown, unreadable = false;
  if (!response.ok || jsonBody) {
    try { ({rawBody, bytes} = await readFluxJson(response, signal, !response.ok)); } catch { unreadable = true; }
    if (rawBody) { try { body = registerBusyloopPayloadSite("read", JSON.parse(rawBody)); } catch { /* status/header evidence still applies */ } }
  }
  const decision = fluxResponseDecision(registerBusyloopPayloadSite("classify", { status: response.status, headers: response.headers, body }));
  // Resource/read limits must never turn unobserved terminal fields into retry.
  if (unreadable && decision.action !== 'STOP') return { rawBody, decision: {reason:'unknownLimit', action:'PAUSE', wait:'-'} };
  return { decision, rawBody, bytes };
}
/** Key checks share Chat's blocked answer. Only a 500 needs its body read. */
export async function blockedFluxKey(response: Response, url: string | URL): Promise<boolean> {
  if (response.status === 500) return (await inspectFluxResponse(response, fluxRouteFor(url).routed)).decision?.reason === 'keyBlocked';
  return fluxErrorCode(response.status, undefined, response.headers.get('x-flux-error')) === 'key_blocked';
}
export function chatRefusal(status: number, headers: Headers, rawBody: string, now = Date.now()): Decision {
  let body: unknown;
  try { body = registerBusyloopPayloadSite("read", JSON.parse(rawBody)); } catch { /* lost body: status alone */ }
  return fluxResponseDecision(registerBusyloopPayloadSite("classify", { status, headers, body }), now);
}
export function claudeRefusal(text: string, now = Date.now()): Decision | undefined {
  const match = /API Error:\s*(\d{3})\b/.exec(text);
  if (!match) return;
  let body: unknown;
  const start = text.indexOf('{');
  if (start >= 0) { try { body = registerBusyloopPayloadSite("read", JSON.parse(text.slice(start))); } catch { /* status-only fallback */ } }
  const status = Number(match[1]), said = body === undefined ? fluxKeyLine(status, text) : undefined;
  if (start < 0 && !said && status >= 400 && status <= 403 && /^(?:Failed to authenticate\. )?API Error: /.test(text)) body = {error:{message:text}};
  return fluxResponseDecision(registerBusyloopPayloadSite("classify", {endpoint:'msg', status, body: said ? {error:{code:said}} : body}), now);
}
export function acpRefusal(data: unknown, rpcCode?: unknown, message = '', now = Date.now()): Decision | undefined {
  const d = dict(data), u = dict(d.upstream);
  const typed = typeof u.http_status === 'number' && Number.isInteger(u.http_status) && u.http_status >= 100 && u.http_status < 600;
  const status = typed ? u.http_status as number : refusalHttpStatus(d, message) ?? (rpcCode === -32003 || d.error_kind === 'rate_limited' ? 429 : /auth_required|authentication required/i.test(message) ? 401 : undefined);
  const text = typeof d.message === 'string' ? d.message : typeof d.reason === 'string' ? d.reason : message;
  // Fuigo 1.0.41 can retain only a slug fragment or defensive legacy data.
  // Only legacy envelopes need the compatibility scan for codes in prose.
  const legacy = typed ? undefined : fluxRefusalCode(data, message);
  const named = typed || status === undefined ? undefined : fluxErrorCode(status, data) ?? fluxErrorCode(status, jsonIn(text)) ?? fluxKeyCode(status, jsonIn(text));
  const code = !typed && (hasPlanLockedField(data) || (status === 402 && legacyPlanRefusal(text)))
    ? 'premium_locked' : named ? named : legacy === 'hold' ? 'concurrency' : legacy;
  // MAIN-RULING r183: an untyped 402 keeps Flux's own code in its body (key_budget_reached, with its limit). A 402 always stops, so the
  // body's codes only choose the reason: the key's own limit, never "Flux stopped this request and didn't say why".
  const fromBody = !typed && status === 402 && d.body !== undefined ? extract('chat', status, undefined, d.body, now) : undefined;
  const bodyFields = { ...(fromBody?.codes.length ? { codes: fromBody.codes } : {}), ...(fromBody?.limit ? { limit: fromBody.limit } : {}) };
  const decision = fluxResponseDecision(registerBusyloopPayloadSite("classify", { upstream: { ...(code ? { code } : {}), ...bodyFields, ...u, http_status: status ?? 0 }, message: text, body: d.body }), now);
  return status === undefined && decision.action === 'PASS' ? undefined : decision;
}
/** Flux's own wait in whole seconds, only as its wire states it (upstream.retry_after_s, retry_after): never read from words and
 *  never the classifier's synthetic default (decide's `s.wait ?? 2`). The one automatic busy resend waits exactly this. */
export function explicitFluxWait(source: unknown): number | undefined {
  const d = dict(source), u = dict(d.upstream), e = dict(d.error);
  for (const value of [u.retry_after_s, u.retry_after, d.retry_after_s, d.retry_after, e.retry_after]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 7200) return value;
  }
  return undefined;
}

type BusyClock = { wall: number; monotonic: number };
type BusyDeadline = { dueAtMs: number; monotonicDueMs: number };
export const fuigoBusyClock = (): BusyClock => ({ wall: Date.now(), monotonic: performance.now() });

/** Unfiltered retry evidence, separate from the classifier's display wait. */
export function fuigoBusyDeadline(source: unknown, clock = fuigoBusyClock()): BusyDeadline | undefined | null {
  const root = dict(source);
  const records = new Set<Record<string, unknown>>();
  const bodies = new Map<string, Record<string, unknown> | undefined>();
  const folded = new Map<object, Set<string>>();
  const bodyKeys = ["error", "message"];
  const waitKey = /^(?:retry_after.*|resets_in.*|resets_at|retry-after)$/i;
  const track = (record: object, key: string) => {
    let keys = folded.get(record);
    if (!keys) folded.set(record, keys = new Set());
    keys.add(key);
  };
  const fold = (value: unknown, depth: number, inBody = false) => {
    if (depth > 6) return;
    const record = dict(value);
    if (record !== value || records.has(record)) return;
    records.add(record);
    const wrappers = ["upstream", "error", "provider_specific_fields"];
    if (depth === 0) wrappers.push("_meta");
    if (inBody) wrappers.push("detail", "data", "body");
    for (const key of wrappers) fold(record[key], depth + 1, inBody);
    for (const key of bodyKeys) {
      const raw = record[key];
      if (typeof raw !== "string") continue;
      if (!bodies.has(raw)) bodies.set(raw, fluxBusyBody(raw));
      fold(bodies.get(raw), depth + 2, true);
    }
  };
  fold(root, 0);
  let longest: number | undefined;
  const add = (ms: number) => {
    if (!Number.isFinite(ms) || ms < 0 || ms > FLUX_RETRY_AFTER_MAX_MS) return false;
    longest = Math.max(longest ?? 0, Math.ceil(ms));
    return true;
  };
  const dated = (value: unknown, header = false): number => {
    if (!header && typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value < 1e12 ? value * 1000 : value;
    if (typeof value !== "string") return NaN;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return NaN;
    const date = new Date(time);
    const iso = date.toISOString();
    return (header ? date.toUTCString() === value : iso === value || iso.replace(".000Z", "Z") === value) ? time : NaN;
  };
  for (const record of records) {
    for (const key of ["retry_after_s", "retry_after", "resets_in_seconds"]) {
      if (!(key in record)) continue;
      const count = record[key];
      if (typeof count !== "number" || !add(count * 1000)) return null;
      track(record, key);
    }
    if ("resets_at" in record) {
      if (!add(Math.max(0, dated(record.resets_at) - clock.wall))) return null;
      track(record, "resets_at");
    }
    for (const block of [record.headers, record.response_headers]) {
      if (block === undefined) continue;
      if (!block || typeof block !== "object" || Array.isArray(block)) return null;
      for (const [key, raw] of Object.entries(block)) {
        if (key.toLowerCase() !== "retry-after") continue;
        if (typeof raw !== "string") return null;
        const value = raw.trim();
        const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Math.max(0, dated(value, true) - clock.wall);
        if (!add(ms)) return null;
        track(block, key);
      }
    }
  }
  let budget = 4096;
  const scan = (value: unknown, depth: number): boolean => {
    if (value === null || typeof value !== "object") return true;
    if (depth > 6 || --budget < 0) return false;
    return Object.entries(value).every(([key, child]) => {
      if (waitKey.test(key) && !folded.get(value)?.has(key)) return false;
      if (bodyKeys.includes(key) && typeof child === "string") {
        const document = bodies.has(child) ? bodies.get(child) : fluxBusyBody(child);
        if (document) return scan(document, depth + 2);
        if (child.includes("{") && /["'](?:retry_after[^"']*|resets_in[^"']*|resets_at|retry-after)["']/i.test(child)) return false;
      }
      return scan(child, depth + 1);
    });
  };
  if (!scan(root, 0)) return null;
  return longest === undefined ? undefined : { dueAtMs: clock.wall + longest, monotonicDueMs: clock.monotonic + longest };
}

const zeroFuigoCounters = (record: Record<string, unknown>) => Object.entries(record).every(([key, value]) => {
  if (/^(?:usageIsIncomplete|costIsPartial|chargePartial)$/i.test(key)) return value === false;
  if (/^(?:lastCallUsage|billedUsage|usageAccounting)$/i.test(key)) {
    const report = dict(value);
    if (report !== value) return false;
    return key === "usageAccounting" ? report.inputComplete === true && report.cacheComplete === true : Object.entries(report)
      .every(([counter, count]) => /^(?:usageIsIncomplete|costIsPartial|chargePartial)$/i.test(counter) ? count === false : count === 0);
  }
  return !/(?:tokens|cost(?:Usd)?Ticks|^cost$|^charge$)$/i.test(key) || value === 0;
});

/** Astra 3: a retry notice may carry money (a charge, a cost, token counts) even when the final result reports none. Every money field
 *  anywhere in the notice must read exactly zero (flags: false); any other value, null or a string included, means it may have cost. */
const NOTICE_MONEY = /(?:tokens?|cost|charge|billed|spend|price|usd|ticks)/i;
const NOTICE_MONEY_FLAG = /(?:partial|incomplete)/i;
export function fuigoNoticeCostsNothing(source: unknown, depth = 0): boolean {
  if (source === null || typeof source !== "object") return true;
  if (depth > 6) return false;
  return Object.entries(source).every(([key, value]) => {
    if (NOTICE_MONEY_FLAG.test(key) && typeof value !== "object") return value === false;
    if (NOTICE_MONEY.test(key) && (value === null || typeof value !== "object")) return value === 0;
    if (typeof value === "string" && (key === "error" || key === "message")) {
      const body = fluxBusyBody(value);
      return body === undefined || fuigoNoticeCostsNothing(body, depth + 2);
    }
    return fuigoNoticeCostsNothing(value, depth + 1);
  });
}

export function fuigoBusyStatus(source: unknown): boolean | undefined {
  const root = dict(source), upstream = dict(root.upstream);
  if ("upstream" in root && upstream !== root.upstream) return false;
  const status = [root, upstream].filter(record => "http_status" in record);
  return status.length ? status.every(record => record.http_status === 503) : undefined;
}

export function fuigoBusyFailure(result: unknown, clock = fuigoBusyClock(), notice?: BusyDeadline | null, terminalNotice?: unknown): BusyDeadline | undefined {
  const root = dict(result), meta = dict(root._meta), upstream = dict(root.upstream);
  if (notice === null || root.stopReason !== "failed" || ("upstream" in root && upstream !== root.upstream) || ("_meta" in root && meta !== root._meta)) return;
  if (!fuigoNoticeCostsNothing(root) || terminalNotice !== undefined && !fuigoNoticeCostsNothing(terminalNotice)) return;
  const resultStatus = fuigoBusyStatus(root), noticeStatus = fuigoBusyStatus(terminalNotice);
  if (resultStatus === false || noticeStatus === false || (!resultStatus && !noticeStatus)) return;
  const usage = [root, meta].filter(record => "usage" in record).map(record => dict(record.usage));
  if (!usage.length || !usage.every(report => report.inputTokens === 0 && report.outputTokens === 0 && report.costUsdTicks === 0)
    || ![root, meta, ...usage].every(zeroFuigoCounters)) return;
  const decision = acpRefusal(registerBusyloopPayloadSite("classify", result), undefined, "", clock.wall);
  if ((decision ? decision.reason !== "busy" : !noticeStatus) || fluxRefusalCode(result)) return;
  const due = fuigoBusyDeadline(root, clock);
  if (due === null) return;
  if (due && notice) return { dueAtMs: Math.max(due.dueAtMs, notice.dueAtMs), monotonicDueMs: Math.max(due.monotonicDueMs, notice.monotonicDueMs) };
  return due ?? notice;
}

function legacyPlanRefusal(message: string): boolean {
  const text = message.slice(0, 65_536);
  return text.includes('{') ? hasPlanLockedField(jsonIn(text)) : planLockedRelayText(text);
}
/** The JSON body an error sentence ends with, or undefined. */
function jsonIn(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  try { return registerBusyloopPayloadSite("read", JSON.parse(text.slice(start, 65_536))); } catch { return undefined; }
}
/** Copy-only reset date. It never changes retry policy or the spec's wait. */
export function refusalResetAt(decision: Decision | undefined, source: unknown, now = Date.now()): number | undefined {
  if (decision?.reason === 'hourly' && typeof decision.wait === 'string' && decision.wait.startsWith('reset+')) return now + Number(decision.wait.slice(6)) * 1000;
  const d = dict(source), e = dict(d.error), p = dict(e.provider_specific_fields), u = dict(d.upstream);
  for (const value of [u.resets_at, e.resets_at, p.resets_at]) {
    if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) { const at = Date.parse(value); if (Number.isFinite(at)) return at; }
  }
  const text = [d.message, d.reason, e.message, p.message].filter(t => typeof t === 'string').join('\n');
  const explicit = /It resets on (\d{1,2} [A-Z][a-z]+ \d{4})/.exec(text);
  if (explicit) { const at = Date.parse(explicit[1] + ' 00:00:00 UTC'); if (Number.isFinite(at)) return at; }
  const paused = /paused until (\d{1,2} [A-Z][a-z]+)/.exec(text);
  if (paused) {
    const year = new Date(now).getUTCFullYear();
    const at = Date.parse(paused[1] + ' ' + year + ' 00:00:00 UTC');
    if (Number.isFinite(at)) return at >= now ? at : Date.parse(paused[1] + ' ' + (year + 1) + ' 00:00:00 UTC');
  }
  return undefined;
}

/** Codex and headless CLI error envelopes may wrap the HTTP body in data or
 * httpConnectionFailed. Inspect those structures before display text is cut. */
export function cliRefusal(source: unknown, now = Date.now()): { decision: Decision; status: number; body: unknown } {
  let status = 0, textStatus = 0;
  let headers: Headers | undefined;
  const bodies: unknown[] = [], texts: string[] = [];
  let upstream: Record<string, unknown> | undefined;
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || value == null) return;
    if (typeof value === 'string') {
      texts.push(value);
      const match = /(?:API Error:|HTTP(?: error:| status)?|unexpected status)\s*(\d{3})\b/i.exec(value);
      if (!textStatus && match) textStatus = Number(match[1]);
      const start = value.indexOf('{');
      if (start >= 0) { try { const body = registerBusyloopPayloadSite("read", JSON.parse(value.slice(start).replace(/}, url: https?:\/\/\S+$/, "}"))); bodies.push(body); visit(body, depth + 1); } catch { /* plain error text */ } }
      return;
    }
    const object = dict(value);
    if (!headers && Object.keys(dict(object.headers)).length) {
      try { headers = new Headers(Object.fromEntries(Object.entries(dict(object.headers)).filter((entry): entry is [string,string]=>typeof entry[1] === 'string'))); } catch { /* malformed metadata; status/body remain authoritative */ }
    }
    if (typeof dict(object.upstream).http_status === 'number') upstream ??= object;
    for (const key of ['http_status', 'status', 'statusCode', 'httpStatus', 'httpStatusCode']) {
      const v = object[key];
      if (!status && typeof v === 'number' && Number.isInteger(v) && v >= 100 && v < 600) status = v;
    }
    if (object.error && typeof object.error === 'object') bodies.push(object);
    if ('state' in object || 'code' in object || 'provider_specific_fields' in object) bodies.push({error:object});
    const disconnected = dict(dict(object.codexErrorInfo).responseStreamDisconnected);
    if (disconnected.httpStatusCode === 402 && typeof object.additionalDetails === 'string') {
      status ||= 402;
      visit(object.additionalDetails, depth + 1);
      bodies.unshift({ error: { message: object.additionalDetails } });
    }
    if (value instanceof Error) visit(value.message, depth + 1);
    for (const key of ['body', 'data', 'error', 'message', 'codexErrorInfo', 'httpConnectionFailed']) {
      if (key === 'body' && object[key] && typeof object[key] === 'object') bodies.push(object[key]);
      if (key in object) visit(object[key], depth + 1);
    }
  };
  visit(source, 0);
  status ||= textStatus;
  if (upstream) return {decision:fluxResponseDecision(registerBusyloopPayloadSite("classify", {upstream:upstream.upstream,message:typeof upstream.message === 'string' ? upstream.message : texts.join('\n'),body:upstream.body}), now),status:dict(upstream.upstream).http_status as number,body:upstream};
  bodies.push({error:{message:texts.join('\n')}});
  // Codex says the reason of a request it is repeating only beside its "Reconnecting…" (additionalDetails), under responseStreamDisconnected.
  const notice = dict(dict(source).error), repeated = typeof notice.additionalDetails === 'string' ? notice.additionalDetails : undefined;
  const key = bodies.map(body => fluxKeyCode(status, body)).find(Boolean) ?? [...texts, ...(repeated ? [repeated] : [])].map(text => fluxKeyLine(status, text)).find(Boolean);
  if (key) {
    const keyStatus = status || 401, body = {error:{code:key}};
    return {decision:fluxResponseDecision(registerBusyloopPayloadSite("classify", {endpoint:'resp',status:keyStatus,body}), now),status:keyStatus,body};
  }
  const observed = bodies.map(body=>({body, decision:fluxResponseDecision(registerBusyloopPayloadSite("classify", {endpoint:'resp',status:0,headers,body}), now)}));
  // Choose the complete body bearing the strongest evidence, then apply the
  // actual status (a 401/402/403 still wins over a transient body signal).
  const selected = observed.find(v=>v.decision.action==='STOP') ?? observed.find(v=>v.decision.action!=='PASS') ?? observed[0];
  return {decision:fluxResponseDecision(registerBusyloopPayloadSite("classify", {endpoint:'resp',status,headers,body:selected.body}), now),status,body:selected.body};
}
