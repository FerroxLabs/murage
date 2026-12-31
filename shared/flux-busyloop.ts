// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Faithful port of busyloop_spec.py (d38a0661…), refusal-contract-A2.2.
// Table order is contractual. The tests read the pinned TSV directly.
export type Endpoint = "chat" | "resp" | "msg";
export type Action = "STOP" | "PAUSE" | "BACKOFF" | "RETRY_ONCE" | "PASS";
export type Wait = number | "-" | "ladder" | `reset+${number}`;
export type Reason = "modelUnknown" | "modelAccess" | "accountDisputed" | "creditReview" | "planLocked" | "modelRetired" | "keyRevoked" | "keyExpired" | "keyBlocked" | "keyNotAccepted" | "keyNotFound" | "keyAccess" | "accessUnknown" | "accountCeiling" | "keyBudget" | "keyTokens" | "botBudget" | "keyLifetime" | "freeCap" | "freeCredit" | "requestCap" | "planCap" | "planAllowance" | "credit" | "creditHold" | "unresolved" | "spendCap" | "hourly" | "fluxStop" | "keyRefused" | "unknownLimit" | "hold" | "busy" | "other";
export interface Decision { reason: Reason; action: Action; wait: Wait }
export interface Signals { endpoint: Endpoint; status: number; codes: string[]; limit?: string; text: string; wait?: number; holdHeader: boolean }
type TextRule = readonly [readonly string[], Reason];
// 410 model_retired is Flux saying a model has ended: read only from its header or its code, never from its sentence.
// H145: 402 premium_locked is Flux refusing a model the key's plan does not include. It is checked first: it is the most specific answer.
const FINAL_ORDER: ReadonlyArray<readonly [string, Reason]> = [["premium_locked", "planLocked"], ["model_retired", "modelRetired"], ["account_disputed", "accountDisputed"], ["key_revoked", "keyRevoked"], ["key_expired", "keyExpired"], ["key_blocked", "keyBlocked"], ["key_not_found", "keyNotFound"], ["entitlement_missing", "keyAccess"], ["subscription_account_mismatch", "keyAccess"], ["authorization_state_unknown", "accessUnknown"], ["account_monthly_budget_exhausted", "accountCeiling"], ["key_budget_reached", "keyBudget"], ["key_lifetime_cap_exhausted", "keyLifetime"], ["free_cap_reached", "freeCap"], ["free_tier_exhausted", "freeCredit"], ["builder_auto_bump_eligible", "requestCap"], ["cap_reached", "planCap"], ["credit_exhausted", "credit"], ["credit_hold", "creditHold"], ["credit_unresolved", "unresolved"], ["monthly_cap", "spendCap"], ["daily_cap", "spendCap"], ["hourly_burn_limit", "hourly"]];
const OVERRIDE_TEXT: readonly TextRule[] = [[["Free tier monthly allowance exhausted. Upgrade to Builder"], "fluxStop"], [["plan allowance", "paused until"], "planAllowance"], [["overage cap"], "spendCap"], [["$1 free credit is used up"], "freeCredit"]];
const TEXT_RULES: readonly TextRule[] = [[["monthly free-tier token allowance"], "freeCap"], [["10M request cap reached"], "requestCap"], [["Monthly cap reached"], "planCap"], [["API key has been revoked"], "keyRevoked"], [["no active Flux entitlement"], "keyAccess"], [["does not resolve to this account"], "keyAccess"], [["No Flux key record"], "keyNotFound"], [["entitlement state could not be interpreted"], "accessUnknown"], [["bot has reached its"], "botBudget"], [["token monthly limit"], "keyTokens"], [["monthly budget"], "keyBudget"], [["lifetime spend cap"], "keyLifetime"], [["monthly spend ceiling"], "accountCeiling"], [["credit balance is exhausted"], "credit"], [["Cloud credit is exhausted"], "credit"], [["credit is on hold"], "creditHold"], [["could not be verified"], "unresolved"], [["spend cap is reached"], "spendCap"]];
const LIMIT_SUBTYPE: Readonly<Record<string, Reason>> = {"monthly_spend": "keyBudget", "monthly_tokens": "keyTokens", "bot_monthly_spend": "botBudget"};
const SUBTYPE_TEXT: readonly string[] = ["botBudget", "keyTokens", "keyBudget"];
const HOLD_TEXT: readonly string[] = ["temporarily reserved"];
const RATE_TEXT: readonly string[] = ["RateLimitError", "Rate limit", "No deployments available", "Limit resets at", "retry shortly"];
const HOLD_CODES = new Set(["concurrency"]);
const TRANSIENT_CODES = new Set(["batch_concurrency", "batch_rate", "billing_system_degraded", "key_rate_limit", "model_cooling_down", "provider_rate_limited", "tier_rpm_limit"]);
const TERMINAL_STATUS = new Set([401, 402, 403]);
const FLUX_FINAL = new Set(FINAL_ORDER.map(([code]) => code));
const VOCAB = new Set([...FLUX_FINAL, ...HOLD_CODES, ...TRANSIENT_CODES]);
export const REFUSAL_REASONS: ReadonlySet<string> = new Set([...FINAL_ORDER.map(([, r]) => r), ...TEXT_RULES.map(([, r]) => r), ...OVERRIDE_TEXT.map(([, r]) => r), 'modelUnknown', 'modelAccess', 'creditReview', 'keyTokens', 'botBudget', 'keyRefused', 'keyNotAccepted', 'unknownLimit', 'hold', 'busy']);
const WAIT_PATTERNS = [/Retry in (\d+)s/, /Retry after (\d+) seconds?/, /[Tt]ry again in (\d+) ?s(?:econds)?/];
export const dict = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
/** ACP and HTTP relays can wrap the router's typed refusal. Inspect only protocol fields. */
export function hasPlanLockedField(value: unknown, depth = 0): boolean {
  const body = dict(value);
  return body.premium_locked === true || [body.code, body.state, body.error].includes('premium_locked')
    || (depth < 4 && [body._meta, body.body, body.data, body.detail, body.error, body.provider_specific_fields, body.upstream]
      .some(nested => nested !== undefined && hasPlanLockedField(nested, depth + 1)));
}
/** The same walk for a code Flux also names in its X-Flux-Error header, which a body can carry as its `type` too. */
function hasCodeField(value: unknown, code: string, depth = 0): boolean {
  const body = dict(value);
  return [body.code, body.state, body.type, body.error].includes(code)
    || (depth < 4 && [body._meta, body.body, body.data, body.detail, body.error, body.provider_specific_fields, body.upstream]
      .some(nested => nested !== undefined && hasCodeField(nested, code, depth + 1)));
}
/** The codes of X-Flux-Error, each read only at the status Flux sends it with. */
const HEADER_CODES: Readonly<Record<number, readonly string[]>> = { 401: ['key_expired', 'key_blocked'], 410: ['model_retired'] };
export function fluxErrorCode(status: number, body: unknown, header?: unknown): string | undefined {
  return HEADER_CODES[status]?.find(code => header === code || hasCodeField(body, code));
}
/** The key refusals that carry no code: status, error type and the start of Flux's own sentence must all agree. Until January 2027 an expired
 *  key is a 401 and a blocked one a 500. January's sentences are the short ones: Fuigo and Codex drop the code, so the sentence is all that
 *  arrives, whole, with only their own facts after it. The messages route's one sentence for every refused key names no reason (contract row 14.msg). */
const KEY_SAID: ReadonlyArray<readonly [code: string, statuses: readonly number[], type: string, said: RegExp]> = [
  ['key_expired', [401], 'auth_error', /^(?:Flux Router error: Authentication Error - Expired Key\. Key Expiry time |This key has expired\.(?=$|\n|, url: ))/],
  ['key_blocked', [500, 401], 'auth_error', /^(?:Flux Router error: Key is blocked\. Update via `\/key\/unblock`|This key is blocked\.(?=$|\n|, url: ))/],
];
const keySaid = (status: number, type: unknown, text: unknown): string | undefined => typeof text !== 'string' ? undefined
  : KEY_SAID.find(([, statuses, wanted, said]) => statuses.includes(status) && type === wanted && said.test(text))?.[0];
/** What a whole Flux body says about the key itself, by its code or by its sentence. */
export function fluxKeyCode(status: number, body: unknown): string | undefined {
  const error = dict(dict(body).error);
  return (status === 401 ? fluxErrorCode(status, body) : undefined) ?? keySaid(status, error.type, error.message);
}
const ENGINE_LEAD = /^(?:Unauthorized \((401)\) from \S+: |API error \(status (\d{3})[^)]*\): |unexpected status (\d{3})[^:]*: |(?:Failed to authenticate\. )?API Error: (\d{3}) )/;
/** The same sentences inside an engine's own error line: "Unauthorized (401) from <url>: ", "API error (status 500 …): ", "unexpected status 500 …: "
 *  or "API Error: 401 " in front. The error type may be missing only behind such a lead, which drops it; one that is there must agree. */
export function fluxKeyLine(status: number, line: string, type?: unknown): string | undefined {
  const lead = ENGINE_LEAD.exec(line);
  const stated = lead && Number(lead[1] ?? lead[2] ?? lead[3] ?? lead[4]);
  if (stated && status && stated !== status) return undefined;
  const typed = /^(auth_error): /.exec(line.slice(lead?.[0].length ?? 0));
  const text = line.slice((lead?.[0].length ?? 0) + (typed?.[0].length ?? 0)), named = type ?? typed?.[1];
  if (named === undefined && !lead) return undefined;
  return keySaid(stated || status, named ?? 'auth_error', text);
}
export function planLockedRelayText(text: string): boolean {
  return !text.includes('{') && (/(?:^|:\s*)premium_locked\s*$/.test(text.trim())
    || /^Premium models require an active paid plan\b/.test(text.trim()));
}
/** A code word of the refusal vocabulary. The two key codes count only at a status Flux refuses a key with (0: the engine gave none). */
const vocabulary = (value: unknown, status: number): string | undefined => {
  const s = slug(value), key = KEY_SAID.find(([code]) => code === s);
  if (s === 'account_disputed' && status !== 402) return undefined;
  return s && VOCAB.has(s) && (!key || status === 0 || key[1].includes(status)) ? s : undefined;
};
const slug = (v: unknown): string | undefined => typeof v === 'string' && /^[a-z0-9_:-]{1,64}$/.test(v) ? v : undefined;
const wireWait = (v: unknown): number | undefined => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 7200 ? v : undefined;
const headerWait = (v: unknown): number | undefined => typeof v === 'string' && /^[0-9]+$/.test(v) && Number(v) <= 7200 ? Number(v) : undefined;
const firstTextReason = (text: string, rules: readonly TextRule[]): Reason | undefined => rules.find(([needles]) => needles.every(n => text.includes(n)))?.[1];
function textWait(text: string, now: number): number | undefined {
  for (const p of WAIT_PATTERNS) { const m = p.exec(text); if (m) return Number(m[1]); }
  const m = /Limit resets at: (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC/.exec(text);
  if (m) { const d = Math.trunc((Date.parse(m[1].replace(' ', 'T') + 'Z') - now) / 1000); if (d > 0) return d; }
  return undefined;
}
const clampWait = (wait: number | undefined) => wait === undefined ? undefined : Math.max(1, Math.min(7200, wait));
export function extract(endpoint: Endpoint, status: number, headers: Record<string, unknown> | undefined, body: unknown, now = Date.now()): Signals {
  // Fetch combines duplicate fields with commas. Preserve every hold signal;
  // FINAL_ORDER, not wire order, chooses the most terminal reason.
  const h: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    const k = key.toLowerCase();
    h[k] = k in h ? `${h[k]}, ${value}` : value;
  }
  const holdParts = typeof h['x-flux-hold-reason'] === 'string' ? h['x-flux-hold-reason'].split(',').map(s => s.trim()) : [];
  const waits = typeof h['retry-after'] === 'string' ? h['retry-after'].split(',').map(s => headerWait(s.trim())) : [];
  // Equal duplicates collapse; conflicting valid waits use the longest delay.
  const retryAfter = waits.length && waits.every(v => v !== undefined) ? Math.max(...waits as number[]) : undefined;
  // A FastAPI refusal (the router's 402 premium_locked) puts its fields under `detail`, not `error`.
  const top = dict(body), e = Object.keys(dict(top.error)).length || typeof top.error === 'string' ? dict(top.error) : dict(top.detail), psf = dict(e.provider_specific_fields), pe = psf.error, ped = dict(pe);
  const codes: string[] = [];
  if (status === 402 && hasPlanLockedField(top)) codes.push('premium_locked');
  const named = fluxErrorCode(status, top, h['x-flux-error']) ?? fluxKeyCode(status, top);
  if (named) codes.push(named);
  for (const value of [...holdParts, typeof top.error === 'string' ? top.error : undefined, e.state, e.error, typeof e.code === 'string' && !/^\d+$/.test(e.code) ? e.code : undefined, e.type, typeof pe === 'string' ? pe : undefined, psf.state, psf.code, ped.state, ped.code, ped.type, ped.error]) {
    const s = vocabulary(value, status); if (s && !codes.includes(s)) codes.push(s);
  }
  const limit = slug(e.limit) ?? slug(psf.limit) ?? slug(ped.limit);
  const text = [e.message, psf.message, ped.message].filter(t => typeof t === 'string').join('\n');
  const wait = retryAfter ?? wireWait(e.retry_after) ?? wireWait(psf.retry_after) ?? wireWait(ped.retry_after) ?? textWait(text, now);
  return { endpoint, status, codes, limit, text, wait: clampWait(wait), holdHeader: 'x-flux-hold-reason' in h };
}
export function signalsFromUpstream(upstream: unknown, text: string, now = Date.now(), body?: unknown): Signals {
  const u = dict(upstream), codes: string[] = [], status = typeof u.http_status === 'number' ? u.http_status : 0;
  const listed = Array.isArray(u.codes) ? u.codes : [];
  for (const value of [u.hold_reason, ...listed, u.state, u.code, u.type, u.premium_locked === true ? 'premium_locked' : undefined]) { const s = vocabulary(value, status); if (s && !codes.includes(s)) codes.push(s); }
  if (u.http_status === 402 && hasPlanLockedField(body) && !codes.includes('premium_locked')) codes.push('premium_locked');
  const named = fluxErrorCode(status, body) ?? fluxKeyCode(status, body) ?? fluxKeyLine(status, text, u.type);
  if (named && !codes.includes(named)) codes.push(named);
  return { endpoint: 'resp', status, codes, limit: slug(u.limit), text, wait: clampWait(wireWait(u.retry_after_s) ?? textWait(text, now)), holdHeader: 'hold_reason' in u };
}
function keyBudgetSubtype(s: Signals): Reason {
  if (s.limit && Object.hasOwn(LIMIT_SUBTYPE, s.limit)) return LIMIT_SUBTYPE[s.limit];
  const t = firstTextReason(s.text, TEXT_RULES);
  return t && SUBTYPE_TEXT.includes(t) ? t : 'keyBudget';
}
// Fuigo can keep only the first line (including the type) and Codex can append a URL.
// Match the router's own answer at its status, never a phrase quoted in other prose.
function refusalText({ status, text }: Signals): Reason | undefined {
  const lead = ENGINE_LEAD.exec(text);
  if (lead && Number(lead[1] ?? lead[2] ?? lead[3] ?? lead[4]) !== status) return;
  const line = text.slice(lead?.[0].length ?? 0).split('\n', 1)[0]
    .replace(/^(?:None|auth_error|authentication_error|invalid_request_error|permission_error|insufficient_quota): /, '');
  if (status === 401) {
    if (/^key_expired(?:$|, url: )/.test(line) || (line.startsWith('The key ') && line.includes(' expired on ') && line.includes('. Create a new key at https://fluxrouter.ai/home/keys.'))) return 'keyExpired';
    if (/^Flux Router error: (?:No api key passed in\.|Malformed API Key passed in\.|401: LiteLLM Virtual Key expected\.|Authentication Error, Invalid proxy server token passed\.)/.test(line)) return 'keyNotAccepted';
  }
  if (status === 402) {
    if (/^account_disputed(?:$|, url: )|^This account is on hold pending dispute or payment review\./.test(line)) return 'accountDisputed';
    if (/^Something's wrong on our side\. Try again in a few minutes\.(?:$|, url: )/.test(line)) return 'unresolved';
    if (/^Your account is paused\. Write to support@fluxrouter\.ai and we'll look into it\.(?:$|, url: )/.test(line)) return 'creditReview';
    if (line.startsWith('A prior charge on this account could not be reconciled automatically')) return 'creditReview';
    if (line.startsWith('A prior charge is still being reconciled.')) return 'unresolved';
    if (line.startsWith('This key has reached its spending budget.')) return 'keyBudget';
  }
  if (status === 403) {
    if (/^\S+ is not on the Flux free plan\./.test(line)) return 'planLocked';
    if (line.startsWith('This key is not permitted to use ')) return 'modelAccess';
  }
  if (status === 400 && /^(?:\/chat\/completions: Invalid model name passed in model=|model: '.+' is not a recognized model\.)/.test(line)) return 'modelUnknown';
}
export const isCreditCheck = (reason: Reason): boolean => ['unresolved', 'creditReview', 'creditHold', 'accountDisputed'].includes(reason);
function stopReason(s: Signals): Reason {
  const said = s.status >= 400 && s.status <= 403 ? refusalText(s) : undefined;
  if (s.status === 402 && s.codes.includes('credit_unresolved')) return said === 'creditReview' ? said : 'unresolved';
  if (s.endpoint === 'chat' && s.codes.includes('free_tier_exhausted') && !s.holdHeader) return 'fluxStop';
  const override = firstTextReason(s.text, OVERRIDE_TEXT); if (override) return override;
  for (const [code, reason] of FINAL_ORDER) if (s.codes.includes(code)) return code === 'key_budget_reached' ? keyBudgetSubtype(s) : reason;
  if (said) return said;
  if (planLockedRelayText(s.text)) return 'planLocked';
  return firstTextReason(s.text, TEXT_RULES) ?? ([401, 403].includes(s.status) ? 'keyRefused' : 'fluxStop');
}
type Step = (s: Signals) => [Action, number | 'ladder' | undefined] | undefined;
const terminalStatus: Step = s => TERMINAL_STATUS.has(s.status) ? ['STOP', undefined] : undefined;
/** A 503 is Flux being away: no code or sentence in it is final, or says anything about the key. */
const away = (s: Signals) => s.status === 503;
const finalCode: Step = s => !away(s) && s.codes.some(c => FLUX_FINAL.has(c)) ? ['STOP', undefined] : undefined;
const terminalText: Step = s => !away(s) && ((s.status === 400 && refusalText(s)) || planLockedRelayText(s.text) || firstTextReason(s.text, OVERRIDE_TEXT) || firstTextReason(s.text, TEXT_RULES)) ? ['STOP', undefined] : undefined;
const held = (s: Signals) => s.codes.some(c => HOLD_CODES.has(c)) || HOLD_TEXT.some(t => s.text.includes(t));
const hold: Step = s => held(s) ? ['RETRY_ONCE', s.wait ?? 2] : undefined;
const transient: Step = s => s.codes.some(c => TRANSIENT_CODES.has(c)) || RATE_TEXT.some(t => s.text.includes(t)) ? ['BACKOFF', s.wait ?? 'ladder'] : undefined;
const knownWait: Step = s => s.status === 429 && s.wait !== undefined ? ['BACKOFF', s.wait] : undefined;
const unknown429: Step = s => s.status === 429 ? ['PAUSE', undefined] : undefined;
const serverError: Step = s => s.status >= 500 ? ['RETRY_ONCE', s.wait ?? 2] : undefined;
const ACTION_STEPS = [terminalStatus, finalCode, terminalText, hold, transient, knownWait, unknown429, serverError];
export function decide(s: Signals): Decision {
  let action: Action = 'PASS', wait: number | 'ladder' | undefined;
  for (const step of ACTION_STEPS) { const got = step(s); if (got) { [action, wait] = got; break; } }
  if (action === 'STOP') { const reason = stopReason(s); return { reason, action, wait: reason === 'hourly' && s.wait !== undefined ? `reset+${s.wait}` : '-' }; }
  if (action === 'PAUSE') return { reason: 'unknownLimit', action, wait: '-' };
  if (action === 'RETRY_ONCE') return { reason: held(s) ? 'hold' : 'busy', action, wait: wait! };
  if (action === 'BACKOFF') return { reason: 'busy', action, wait: wait! };
  return { reason: 'other', action: 'PASS', wait: '-' };
}
export function classify(endpoint: Endpoint, status: number, headers: Record<string, unknown> | undefined, body: unknown, now = Date.now()): Decision {
  return decide(extract(endpoint, status, headers, body, now));
}
export const isTerminal = (d: Decision | undefined): boolean => d?.action === 'STOP' || d?.action === 'PAUSE';
export const keyRejectedMark = (d: Decision): boolean => d.reason === 'keyRevoked';
export type PromptState = 'OPEN' | 'AUTH_REFRESH' | 'REFRESHED' | 'TERMINAL' | 'DONE';
export type DispatchKind = 'main' | 'side' | 'sampler_retry' | 'refresh_resubmit' | 'provider_4c' | 'transient_4d' | 'compact' | 'resume';
export function refreshEligible(status: number, result: Decision, refreshable: boolean): boolean {
  return refreshable && status === 401 && ['keyRefused', 'keyExpired', 'keyNotAccepted'].includes(result.reason) && result.action === 'STOP' && result.wait === '-';
}
/** A2.2 prompt state machine. Counts dispatches, including changed models/bodies.
 * Murage's submission guard uses static-key mode; the engine owns token refresh. */
export class PromptSM {
  state: PromptState = 'OPEN';
  dispatches = 0;
  afterTerminal = 0;
  main = 0;
  side = 0;
  refreshes = 0;
  resubmits = 0;
  violations: string[] = [];
  readonly refreshable: boolean;
  constructor(refreshable: boolean) { this.refreshable = refreshable; }
  dispatch(kind: DispatchKind, _key?: string): void {
    this.dispatches++;
    if (this.state === 'TERMINAL') { this.afterTerminal++; this.violations.push(`${kind} dispatched after terminal`); return; }
    if (kind === 'main') { if (++this.main > 1) this.violations.push('second main dispatch'); }
    else if (kind === 'side') { if (++this.side > 1) this.violations.push('second side dispatch'); }
    else if (kind === 'refresh_resubmit') {
      if (this.state !== 'REFRESHED') this.violations.push('resubmit without an eligible refresh');
      if (++this.resubmits > 1) this.violations.push('second resubmit');
    } else if (this.state === 'AUTH_REFRESH' || this.state === 'REFRESHED') this.violations.push(`${kind} during the auth refresh exception`);
  }
  refreshToken(): void {
    if (this.state !== 'AUTH_REFRESH') { this.violations.push(`token refresh in state ${this.state}`); return; }
    this.refreshes++;
    this.state = 'REFRESHED';
  }
  respond(kind: DispatchKind, status: number, result?: Decision | null): void {
    if (kind === 'side') return;
    if (result == null) { this.state = 'DONE'; return; }
    if (kind === 'refresh_resubmit') { this.state = 'TERMINAL'; return; }
    if (isTerminal(result)) {
      if (this.state === 'OPEN' && this.refreshes < 1 && refreshEligible(status, result, this.refreshable)) this.state = 'AUTH_REFRESH';
      else this.state = 'TERMINAL';
    }
  }
  verdict(): [string, number, PromptState] { return [this.violations.length ? 'violation' : 'ok', this.dispatches, this.state]; }
}
