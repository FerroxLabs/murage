// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The monthly meter's only source (UX-L2C, 1.0.18): what Flux itself reports
// from GET /v1/key/limits (FLUX-LIMITS-CONTRACT-1104.md). Murage keeps
// no money of its own: no spend file, no ledger, no month math. A figure we
// cannot read from Flux is "pending", never a number we made up and never $0.
//
// Pull only (1.0.19, designs/UX-L2C-METER-PULL-1019.md): the desktop asks with
// GET /api/spend and gets the figure plus the fingerprint of the key it was read
// with. It shows the figure only when that fingerprint equals the one in its
// current config read, so an old key's figure can never match. No push frame and
// no client copy of a figure. The key never leaves this process.
import { createHash } from "node:crypto";
import type { FluxCreditAnswer } from "../shared/flux-credit.ts";
import { FLUX_WEB_ORIGIN } from "../shared/flux-links.ts";
import { fluxUsageHeaders } from "./flux-usage-tags.ts";

export const FLUX_KEY_LIMITS_URL = "https://api.fluxrouter.ai/v1/key/limits";
/** A reading is fresh this long; opening Today or Usage after it asks again. */
export const SPEND_CACHE_MS = 60_000;

/** One key's answer. `pending` covers 404 (route dark or fence off), 503, a network error and anything malformed. */
export type FluxLimitsReading =
  | { state: "ok"; spentUsd: number; asOf: string; resetsAt: string; keyBudgetUsd: number | null; bot?: { botId: string; spentUsd: number } }
  | { state: "pending" };

const PENDING: FluxLimitsReading = { state: "pending" };

/** The spend_basis values this meter accepts. Flux confirmed (2026-11-11) "customer_billed_sale" is the ONLY value it sends,
 *  a constant on every key kind. One named set, so a contract change is one line. Anything else is pending AND said out loud. */
export const ACCEPTED_SPEND_BASES: ReadonlySet<string> = new Set(["customer_billed_sale"]);

const seenBasisDrift = new Set<string>();
/** Tests only: forget which unknown values were already reported. */
export function resetSpendBasisDriftLog(): void { seenBasisDrift.clear(); }

/** The only spend_basis words the drift log may print raw: the accepted contract word and the retired bare "billed_sale"
 *  (Flux confirmed it is gone). Every other value, whatever its shape, prints as its length only. */
const LOGGABLE_BASES: ReadonlySet<string> = new Set(["customer_billed_sale", "billed_sale"]);

/** True when `value` is an accepted spend_basis. An unknown value is reported ONCE per distinct RAW value as a server-log line
 *  (the log tail is what the support bundle carries). The line names the field and, only for a known Flux contract word, the value:
 *  anything else (an id, a key, a long string) prints as its length. Never a key id, a key or an account. */
export function spendBasisAccepted(value: unknown): boolean {
  if (typeof value === "string" && ACCEPTED_SPEND_BASES.has(value)) return true;
  const shown = typeof value === "string" ? (LOGGABLE_BASES.has(value) ? value : `<unrecognised, ${value.length} chars>`) : value === undefined ? "<absent>" : `<${value === null ? "null" : typeof value}>`;
  const identity = createHash("sha256").update(`${typeof value}:${JSON.stringify(value) ?? "undefined"}`).digest("hex");
  if (!seenBasisDrift.has(identity) && seenBasisDrift.size < 50) {
    seenBasisDrift.add(identity);
    console.warn(`[flux-limits] contract drift: spend_basis="${shown}" is not the accepted value; the spend meter stays pending`);
  }
  return false;
}

const money = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const stamp = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" && Number.isFinite(Date.parse(value)) ? value : null);

/** Strict parse of the 200 body. A missing, negative or non-finite figure, or a missing as_of/resets_at, is pending. */
export function parseFluxLimits(body: unknown): FluxLimitsReading {
  if (!body || typeof body !== "object" || Array.isArray(body)) return PENDING;
  const raw = body as Record<string, unknown>;
  const spentUsd = money(raw.spent_usd_this_month);
  const asOf = stamp(raw.as_of);
  const resetsAt = stamp(raw.resets_at);
  if (spentUsd === null || asOf === null || resetsAt === null) return PENDING;
  // Only Flux's billed figure is money we show; any other basis is not this meter's.
  if (!spendBasisAccepted(raw.spend_basis)) return PENDING;
  const budget = raw.key_monthly_budget_usd;
  if (budget !== undefined && budget !== null && money(budget) === null) return PENDING;
  const reading: FluxLimitsReading = { state: "ok", spentUsd, asOf, resetsAt, keyBudgetUsd: money(budget) };
  // The bot counter carries over key rotation by bot_id (contract), so it is the per-bot figure as Flux reports it.
  if (raw.bot_id !== undefined || raw.bot_spent_usd_this_month !== undefined) {
    const botSpent = money(raw.bot_spent_usd_this_month);
    if (typeof raw.bot_id !== "string" || raw.bot_id.trim() === "" || botSpent === null) return PENDING;
    reading.bot = { botId: raw.bot_id, spentUsd: botSpent };
  }
  return reading;
}

/** One read of one key. `retryAfterMs` is Flux's Retry-After on a 503, honoured by the reader. */
export async function fetchFluxLimits(key: string, fetchImpl: typeof fetch = fetch): Promise<{ reading: FluxLimitsReading; retryAfterMs?: number }> {
  try {
    const response = await fetchImpl(FLUX_KEY_LIMITS_URL, {
      headers: { authorization: `Bearer ${key.trim()}`, accept: "application/json", ...fluxUsageHeaders({ feature: "other" }) },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const seconds = Number(response.headers.get("retry-after"));
      return response.status === 503 && Number.isFinite(seconds) && seconds > 0
        ? { reading: PENDING, retryAfterMs: Math.min(seconds, 3600) * 1000 }
        : { reading: PENDING };
    }
    return { reading: parseFluxLimits(await response.json().catch(() => null)) };
  } catch {
    return { reading: PENDING };
  }
}

export const FLUX_CREDIT_URL = `${FLUX_WEB_ORIGIN}/api/v1/key`;

/** The credit left in whole cents, as dollars. Null for anything not read, and for nothing above a cent: never a made-up or a bare $0. */
export function parseFluxCredit(body: unknown): number | null {
  const balance = (body as { data?: { account?: { credit_balance?: { value?: unknown; unit?: unknown } | null } | null } | null } | null)?.data?.account?.credit_balance;
  const value = balance?.unit === "microcents" ? money(balance.value) : null;
  return value === null ? null : Math.floor(value / 10_000) / 100 || null;
}

/** One read of the credit left with one key. `retryAfterMs` is Flux's Retry-After, honoured by the reader. */
async function fetchFluxCredit(key: string, fetchImpl: typeof fetch = fetch): Promise<{ usd: number | null; retryAfterMs?: number }> {
  try {
    const response = await fetchImpl(FLUX_CREDIT_URL, {
      headers: { authorization: `Bearer ${key}`, accept: "application/json", ...fluxUsageHeaders({ feature: "other" }) },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return { usd: parseFluxCredit(await response.json().catch(() => null)) };
    void response.body?.cancel().catch(() => {});
    const seconds = Number(response.headers.get("retry-after"));
    return { usd: null, ...(seconds > 0 ? { retryAfterMs: Math.min(seconds, 3600) * 1000 } : {}) };
  } catch {
    return { usd: null };
  }
}

/** The Today total. `multiKey`: Flux answered, but the key's figure is not honestly the account's (a rotated key below
 *  its bot's carried-over figure). The desktop says "Account total arrives with the next Flux update". */
export type SpendTotal =
  | { state: "ok"; spentUsd: number; asOf: string; resetsAt: string }
  | { state: "pending" }
  | { state: "multiKey" };

/**
 * THE seam for the Today total. Today: the one saved key's own spent_usd_this_month. When Flux's account endpoint lands
 * (~11-16) this is the one function that switches to it. After a rotation the key counter restarts at $0 while the bot
 * counter carries over, so a bot above the key means the key is no longer the account's month: no total, no heads-up.
 */
export function accountTotal(reading: FluxLimitsReading): SpendTotal {
  if (reading.state !== "ok") return { state: "pending" };
  if (reading.bot && reading.bot.spentUsd > reading.spentUsd) return { state: "multiKey" };
  return { state: "ok", spentUsd: reading.spentUsd, asOf: reading.asOf, resetsAt: reading.resetsAt };
}

/** The key's fingerprint: a short hash of the save epoch and the key, never the key. No key, no fingerprint. Every Flux
 *  key save, rotate or remove bumps the epoch (config.ts fluxKeyEpoch), and the key itself is in the hash, so an
 *  answer read under an older key can never carry the current fingerprint. */
export function fluxKeyFingerprint(key: string | null | undefined, epoch: number): string | null {
  const trimmed = key?.trim();
  if (!trimmed) return null;
  return createHash("sha256").update(`murage-flux-meter\0${epoch}\0${trimmed}`).digest("hex").slice(0, 16);
}

/** What GET /api/spend answers: the total and the fingerprint it belongs to. Figures and dates only, never a key. */
export interface SpendAnswer { fingerprint: string | null; total: SpendTotal }

/**
 * The reader: one read in flight per fingerprint, a reading cached SPEND_CACHE_MS for that fingerprint only, a settled
 * turn marks it stale (a flag; nothing is pushed), a 503's Retry-After holds the next read off. The key and its
 * fingerprint are taken together when a read starts; if the fingerprint has moved by the time Flux answers, the answer
 * is pending under the current fingerprint. Per-turn work is one flag; nothing grows.
 */
export function createFluxSpendReader(options: {
  key: () => string | null;
  epoch: () => number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const current = () => { const key = options.key()?.trim() || null; return { key, fingerprint: fluxKeyFingerprint(key, options.epoch()) }; };
  let cache: { fingerprint: string; reading: FluxLimitsReading; readAt: number } | null = null;
  let stale = false;
  let hold: { fingerprint: string; until: number } | null = null;
  let inFlight: { fingerprint: string; promise: Promise<FluxLimitsReading> } | null = null;
  let credit: { fingerprint: string; nextAt: number; left: Promise<FluxCreditAnswer["credit"]> } | null = null;
  const start = (key: string, fingerprint: string): Promise<FluxLimitsReading> => {
    stale = false;
    const promise = (async () => {
      const { reading, retryAfterMs } = await fetchFluxLimits(key, options.fetchImpl);
      if (current().fingerprint === fingerprint) {
        cache = { fingerprint, reading, readAt: now() };
        if (retryAfterMs) hold = { fingerprint, until: now() + retryAfterMs };
      }
      return reading;
    })().finally(() => { if (inFlight?.promise === promise) inFlight = null; });
    inFlight = { fingerprint, promise };
    return promise;
  };
  const readCurrent = async <T>(answer: (reading: FluxLimitsReading, fingerprint: string | null) => T): Promise<T> => {
    const { key, fingerprint } = current();
    if (!key || !fingerprint) return answer(PENDING, null);
    const cached = cache?.fingerprint === fingerprint ? cache : null;
    let reading: FluxLimitsReading;
    if (cached && !stale && now() - cached.readAt < SPEND_CACHE_MS) reading = cached.reading;
    else if (hold?.fingerprint === fingerprint && now() < hold.until) reading = cached?.reading ?? PENDING;
    else reading = await (inFlight?.fingerprint === fingerprint ? inFlight.promise : start(key, fingerprint));
    // A key saved, rotated or removed while Flux was answering: never hand out the old key's figure.
    const after = current().fingerprint;
    return answer(after === fingerprint ? reading : PENDING, after);
  };
  return {
    /** The current key's fingerprint, for the desktop config. */
    fingerprint: (): string | null => current().fingerprint,
    /** Settings uses the monthly cap and spend of this key, even when the account total needs multiple keys. */
    readLimits: () => readCurrent(reading => reading),
    /** GET /api/spend: the total for the current key, tagged with the fingerprint it was read under. */
    read: (): Promise<SpendAnswer> => readCurrent((reading, fingerprint) => ({ fingerprint, total: accountTotal(reading) })),
    /** GET /api/flux-credit: the credit left, read when the model picker asks and kept SPEND_CACHE_MS, a failed read too. A
     *  settled turn never makes it stale. */
    readCredit: async (): Promise<FluxCreditAnswer> => {
      const { key, fingerprint } = current();
      if (!key || !fingerprint) return { fingerprint: null, credit: null };
      if (credit?.fingerprint !== fingerprint || now() >= credit.nextAt) {
        const entry: NonNullable<typeof credit> = { fingerprint, nextAt: Infinity, left: fetchFluxCredit(key, options.fetchImpl).then(({ usd, retryAfterMs = 0 }) => {
          const checkedAt = now();
          entry.nextAt = checkedAt + Math.max(SPEND_CACHE_MS, retryAfterMs);
          return usd === null ? null : { usd, checkedAt };
        }) };
        credit = entry;
      }
      const left = await credit.left;
      // A key saved, rotated or removed while Flux was answering: never the old key's figure.
      const after = current().fingerprint;
      return { fingerprint: after, credit: after === fingerprint ? left : null };
    },
    /** A turn settled: the next GET reads Flux again. */
    markStale: (): void => { stale = true; },
  };
}
