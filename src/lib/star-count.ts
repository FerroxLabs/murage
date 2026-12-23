// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The live star count on the star ask ("{live count} people have starred Murage. Join them."). It comes from the public GitHub
// API with no token and is cached in this window's storage for one day. When the count cannot be read (offline, rate limited,
// blocked, a damaged answer) the answer is null and the line is hidden: the number is never guessed or kept past a day.
export const STAR_COUNT_URL = "https://api.github.com/repos/FerroxLabs/murage";
export const STAR_COUNT_STORE_NAME = "murage.starCount.v1";
export const STAR_COUNT_TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 8_000;

type Store = Pick<Storage, "getItem" | "setItem">;
type Fetch = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "json">>;

interface Cached { count: number; at: number }

function ownStorage(): Store | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

const validCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A cached count younger than a day, or null. A cache stamped in the future is damaged and reads as missing. */
export function readCachedStarCount(now: number, storage: Store | undefined = ownStorage()): number | null {
  try {
    const raw = storage?.getItem(STAR_COUNT_STORE_NAME);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Cached> | null;
    if (!value || !validCount(value.count) || typeof value.at !== "number" || !Number.isFinite(value.at)) return null;
    if (value.at > now || now - value.at >= STAR_COUNT_TTL_MS) return null;
    return value.count;
  } catch { return null; }
}

/** Reads the count: the day-old cache first, else one unauthenticated request. Null on any failure. */
export async function fetchStarCount(
  now: number = Date.now(),
  fetchImpl: Fetch | undefined = globalThis.fetch?.bind(globalThis),
  storage: Store | undefined = ownStorage(),
): Promise<number | null> {
  const cached = readCachedStarCount(now, storage);
  if (cached !== null) return cached;
  if (!fetchImpl) return null;
  try {
    const response = await fetchImpl(STAR_COUNT_URL, {
      headers: { Accept: "application/vnd.github+json" },
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { stargazers_count?: unknown } | null;
    const count = body?.stargazers_count;
    if (!validCount(count)) return null;
    try { storage?.setItem(STAR_COUNT_STORE_NAME, JSON.stringify({ count, at: now } satisfies Cached)); } catch { /* no storage: ask again next time */ }
    return count;
  } catch { return null; }
}

// One read per window at a time: the modal and the Today card share it. A count is kept no longer than the day the cache allows;
// a failure is tried again after an hour, never sooner.
const RETRY_FAILED_MS = 60 * 60 * 1000;
let pending: { read: Promise<number | null>; at: number; value?: number | null } | undefined;
export function starCountOnce(now: number = Date.now()): Promise<number | null> {
  if (pending) {
    const age = now - pending.at;
    const expired = age < 0 || (pending.value === null ? age >= RETRY_FAILED_MS : pending.value !== undefined && age >= STAR_COUNT_TTL_MS);
    if (!expired) return pending.read;
  }
  const entry: NonNullable<typeof pending> = { read: fetchStarCount(now), at: now };
  entry.read.then((value) => { entry.value = value; }, () => { entry.value = null; });
  pending = entry;
  return entry.read;
}
/** Tests only. */
export function resetStarCountForTests(): void { pending = undefined; }
