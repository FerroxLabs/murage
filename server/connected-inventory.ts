// The connected-accounts inventory cache: single-flight, stale-while-revalidate,
// persisted, one owner at a time.
//
// Why it exists: opening Connected apps took 20-40 s because the panel, the
// tray, the setup card, the What's New check and the bot-access review each
// made their own full round trip to the broker. Here they share one.
//
// Correctness rules, in order of importance:
//  1. An owner is a credential identity (a hash that already includes the
//     broker token or the project key). A list is only ever served to the
//     owner that fetched it, and only one owner is held at a time: asking as a
//     different owner drops every other owner's list, in memory and on disk.
//  2. Anything that could make a remembered "connected" untrue calls
//     `invalidate`. `drop` removes the list (a disconnect: never show it
//     again); without `drop` the list stays for display but is marked dirty
//     (a connect starting) and is refetched on the next read.
//  3. A refresh that began before an invalidation is never stored: each owner
//     carries a version, and a fetch only writes if the version it started
//     under is still current.
//  4. The file holds slugs, account ids, aliases and statuses. Never a token,
//     key, label or URL.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { backoffDelayMs, isBackoffStatus, parseRetryAfterMs } from "./upstream-backoff.ts";

export interface InventoryService {
  connected: boolean;
  pending: boolean;
  status: string;
  /** Set on the way out, never stored: a call to this app was refused. */
  needsReconnect?: boolean;
  accounts: Array<{ id: string; alias?: string; status: string; expiresAt?: number }>;
}
export type InventoryServices = Record<string, InventoryService>;

export const INVENTORY_FRESH_MS = 60_000;
export const INVENTORY_FILE = "connected-apps-inventory.json";

const fileSchema = z.object({
  // v1 (1.0.22) carries no scope; a v2 file carries the owner incarnation's scope.
  v: z.union([z.literal(1), z.literal(2)]),
  scope: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  owner: z.string().min(8).max(128),
  at: z.number(),
  services: z.record(z.string(), z.object({
    connected: z.boolean(),
    pending: z.boolean(),
    status: z.string(),
    accounts: z.array(z.object({ id: z.string(), alias: z.string().optional(), status: z.string(), expiresAt: z.number().optional() })),
  })),
});

interface Entry {
  owner: string;
  /** Names this owner's incarnation (16 hex, random): minted for a new owner and after a clear, kept by a rekey and an invalidation. */
  scope: string;
  snapshot?: { services: InventoryServices; at: number };
  dirty: boolean;
  version: number;
  inflight?: Promise<InventoryServices>;
  scheduled: boolean;
  /** After a 429, a 5xx or a dropped connection: no new fetch before `retryAt` (exponential, jittered, Retry-After honoured). */
  failures?: number;
  retryAt?: number;
  lastError?: unknown;
}

/** Whether a failed fetch should slow the next one: the service's request limit or fault, or no answer at all. */
function backsOff(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return isBackoffStatus(status) || status === 502;
  return error instanceof TypeError;
}
const waiting = (e: Entry, now: number): boolean => e.retryAt !== undefined && now < e.retryAt;
/** The last refusal was the service's own request limit (a 429, or any answer with Retry-After): even the owner's Refresh waits it out. */
function limited(e: Entry): boolean {
  const last = e.lastError as { status?: unknown; retryAfter?: unknown } | undefined;
  return last?.status === 429 || Boolean(last?.retryAfter);
}
/** Whether a read has to hold off: inside a backoff, unless the owner clicked Refresh and the last answer was not a request limit. */
const held = (e: Entry, now: number, ownerClicked?: boolean): boolean => waiting(e, now) && !(ownerClicked && !limited(e));

const newScope = (): string => randomBytes(8).toString("hex");

let entry: Entry | null = null;
let diskChecked = false;

function path(): string {
  return join(DATA_DIR, INVENTORY_FILE);
}

function persist(): void {
  try {
    if (!entry?.snapshot) {
      if (existsSync(path())) unlinkSync(path());
      return;
    }
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    writeFileAtomic(path(), JSON.stringify({ v: 2, scope: entry.scope, owner: entry.owner, at: entry.snapshot.at, services: entry.snapshot.services }), { mode: 0o600 });
  } catch {
    // The file is only a head start for the next launch.
  }
}

function loadFromDisk(owner: string): Entry | null {
  try {
    if (!existsSync(path())) return null;
    const parsed = fileSchema.safeParse(JSON.parse(readFileSync(path(), "utf8")));
    if (!parsed.success || parsed.data.owner !== owner) return null;
    return {
      owner,
      // A v1 file has no scope: this launch mints one, and the panel shows its remembered list stale until it is confirmed.
      scope: parsed.data.v === 2 && parsed.data.scope ? parsed.data.scope : newScope(),
      snapshot: { services: parsed.data.services, at: parsed.data.at },
      // Remembered across a launch: usable, but always revalidated.
      dirty: true,
      version: 0,
      scheduled: false,
    };
  } catch {
    return null;
  }
}

/** The entry for this owner. A different owner replaces whatever was held,
 * including the file, so one account's list can never reach another. */
function entryFor(owner: string): Entry {
  if (entry && entry.owner === owner) return entry;
  if (entry && entry.owner !== owner) {
    entry = null;
    persistGone();
  }
  if (!entry && !diskChecked) {
    diskChecked = true;
    entry = loadFromDisk(owner);
    if (!entry) persistGone();
  }
  if (!entry) entry = { owner, scope: newScope(), dirty: false, version: 0, scheduled: false };
  return entry;
}

function persistGone(): void {
  try {
    if (existsSync(path())) unlinkSync(path());
  } catch {
    // best effort
  }
}

export interface InventoryRead {
  /** null: nothing is remembered and nothing arrived inside the wait. */
  services: InventoryServices | null;
  at: number | null;
  /** A refresh is running or due; ask again shortly. */
  revalidating: boolean;
}

export interface InventoryReadOptions {
  force?: boolean;
  /** The owner clicked Refresh (not an internal `force`): it goes past a backoff, unless the last answer was a 429 or carried Retry-After. */
  ownerClicked?: boolean;
  /** Longest to wait when there is nothing remembered. */
  waitMs?: number;
  /** Await a fetch when the remembered list is stale or dirty. */
  fresh?: boolean;
  /** With `fresh` and `waitMs`: the one deadline also covers a remembered list (the fetch and its settle re-fetch); on timeout the remembered list answers with revalidating:true. Without it a fresh read over a remembered list waits for the whole fetch, as before. */
  boundFresh?: boolean;
}

function isFresh(e: Entry, now: number): boolean {
  return Boolean(e.snapshot) && !e.dirty && now - e.snapshot!.at < INVENTORY_FRESH_MS;
}

function startFetch(e: Entry, load: () => Promise<InventoryServices>, ownerClicked?: boolean): Promise<InventoryServices> {
  if (e.inflight) return e.inflight;
  // Admission also covers delayed refreshes and the settle-after-invalidation path.
  if (held(e, Date.now(), ownerClicked)) return Promise.reject(e.lastError);
  const startedAt = e.version;
  let promise!: Promise<InventoryServices>;
  promise = (async () => {
    try {
      const services = await load();
      if (entry === e && e.version === startedAt) {
        // Another generation can have been refused while this request was running.
        if (!waiting(e, Date.now())) { e.failures = 0; e.retryAt = undefined; e.lastError = undefined; }
        e.snapshot = { services, at: Date.now() };
        e.dirty = false;
        persist();
      }
      return services;
    } catch (error) {
      if (backsOff(error) && entry === e) {
        e.failures = (e.failures ?? 0) + 1;
        e.retryAt = Math.max(e.retryAt ?? 0, Date.now() + backoffDelayMs(e.failures, parseRetryAfterMs((error as { retryAfter?: string | null }).retryAfter)));
        e.lastError = error;
      }
      throw error;
    } finally {
      if (e.inflight === promise) e.inflight = undefined;
    }
  })();
  e.inflight = promise;
  return promise;
}

/** Start a refresh after the caller has been answered, so a cached open makes
 * no broker call before its first paint. */
function scheduleRefresh(e: Entry, load: () => Promise<InventoryServices>): void {
  if (e.inflight || e.scheduled) return;
  e.scheduled = true;
  const timer = setTimeout(() => {
    e.scheduled = false;
    if (entry !== e) return;
    startFetch(e, load).catch(() => {});
  }, 0);
  timer.unref?.();
}

/** Read the inventory for `owner`, loading through `load` when needed. */
export async function readInventory(
  owner: string,
  load: () => Promise<InventoryServices>,
  options: InventoryReadOptions = {},
): Promise<InventoryRead> {
  const e = entryFor(owner);
  const now = Date.now();
  const mustRefresh = options.force === true || !isFresh(e, now);
  if (e.snapshot && !mustRefresh) return { services: e.snapshot.services, at: e.snapshot.at, revalidating: false };
  // The service refused or failed the last ask: what is remembered answers, and nothing new is asked until the backoff ends.
  if (held(e, now, options.ownerClicked) && !e.inflight) {
    if (e.snapshot) return { services: e.snapshot.services, at: e.snapshot.at, revalidating: true };
    if (options.waitMs !== undefined) return { services: null, at: null, revalidating: true };
    throw e.lastError ?? new Error("connected apps are rate limited; try again shortly");
  }
  if (e.snapshot && !options.fresh && !options.force) {
    scheduleRefresh(e, load);
    return { services: e.snapshot.services, at: e.snapshot.at, revalidating: true };
  }
  if (e.snapshot && options.force) e.dirty = true;
  const startedUnder = e.version;
  const fetching = startFetch(e, load, options.ownerClicked);
  // A fetch that began before an invalidation (a disconnect, a connect) may
  // describe a state that no longer holds. Its caller is never handed it as
  // settled: a caller that needs certainty reads again, the rest are told the
  // list is still being refreshed.
  const settle = async (services: InventoryServices): Promise<InventoryRead> => {
    if (e.version === startedUnder) return { services, at: Date.now(), revalidating: false };
    if (options.fresh) return { services: await startFetch(e, load), at: Date.now(), revalidating: false };
    return { services, at: Date.now(), revalidating: true };
  };
  const bound = options.boundFresh === true && options.waitMs !== undefined;
  if (e.snapshot && options.fresh && !bound) return settle(await fetching);
  if (options.waitMs === undefined) return settle(await fetching);
  // One deadline per bounded read: it covers the fetch AND the settle re-fetch.
  const work: Promise<InventoryRead | { services: InventoryServices }> = bound ? fetching.then((services) => settle(services)) : fetching.then((services) => ({ services }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), options.waitMs); });
  try {
    const result = await Promise.race([work, timedOut]);
    if (result === "timeout") {
      work.catch(() => {});
      // A forced read over a remembered list still answers with it.
      return e.snapshot
        ? { services: e.snapshot.services, at: e.snapshot.at, revalidating: true }
        : { services: null, at: null, revalidating: true };
    }
    return bound ? result as InventoryRead : await settle((result as { services: InventoryServices }).services);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether anything is remembered for this owner (memory, else the file). */
export function hasInventory(owner: string): boolean {
  return entryFor(owner).snapshot !== undefined;
}

/** What is remembered for this owner right now, without fetching. */
export function peekInventory(owner: string): InventoryServices | null {
  return entry && entry.owner === owner && entry.snapshot ? entry.snapshot.services : null;
}

/** The scope of the list held for `owner`, or null when nothing is held for it. Never mints. */
export function inventoryScope(owner: string): string | null {
  return entry && entry.owner === owner && entry.snapshot ? entry.scope : null;
}

/** Whether the list held for `owner` is fresh (served without a fetch). */
export function inventoryIsFresh(owner: string): boolean {
  return entry !== null && entry.owner === owner && isFresh(entry, Date.now());
}

/** Something happened that may have changed the list. */
export function invalidateInventory(owner: string | null, options: { drop?: boolean } = {}): void {
  if (!entry || (owner !== null && entry.owner !== owner)) return;
  entry.version += 1;
  entry.inflight = undefined;
  entry.scheduled = false;
  entry.dirty = true;
  if (options.drop) {
    entry.snapshot = undefined;
    persist();
  }
}

/** The owner's credential was replaced by the same install (a rejected token
 * re-minted): keep the remembered list under the new owner, marked stale, so
 * the panel still opens at once and refreshes behind it. */
export function rekeyInventory(newOwner: string | null): void {
  if (!entry) return;
  if (newOwner === null) { clearInventory(); return; }
  entry.owner = newOwner;
  entry.version += 1;
  entry.inflight = undefined;
  entry.scheduled = false;
  entry.dirty = true;
  persist();
}

/** The inventory version for `owner`; changes whenever the list may have. */
export function inventoryVersion(owner: string | null): number {
  return owner !== null && entry?.owner === owner ? entry.version : 0;
}

/** Forget everything, memory and file (a credential change, a reset). */
export function clearInventory(): void {
  entry = null;
  diskChecked = true;
  persistGone();
}

/** A restart, for tests: memory goes, the file stays. */
export function forgetInventoryMemory(): void {
  entry = null;
  diskChecked = false;
}
