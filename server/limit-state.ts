// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.4 SL-I I2: when each engine's limit resets, from the refusals it gave
// (I1) and from a plan sign-in's pause (model-gateway). <dataDir>/limit-state.json
// `{[engineKey]: {resetsAt | null, at, retryAt?}}`, epoch ms only (a clock change or DST
// moves nothing). Read by the turn resolver, routine limit waits and the card.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";

export const LIMIT_STATE_FILE = "limit-state.json";
/** Only when neither the provider nor a local pause supplies a deadline. */
export const LIMIT_NO_RESET_MS = 60 * 60_000;

export interface LimitStateEntry {
  resetsAt: number | null;
  at: number;
  retryAt?: number;
  /** #9310: each bot's own word on this engine, since two bots can be signed in to two accounts. */
  bots?: Record<string, LimitStateBot>;
}
export interface LimitStateBot {
  /** when this bot itself was last refused */
  at?: number;
  account?: string;
  /** by model, when the last turn began in which this bot's engine answered since. For that bot and model the limit is over. */
  answered?: Record<string, number>;
}
export interface LimitAsker { botId: string; model: string; account?: string }
/** Two sign-ins are the same only when both can be named. An unknown one equals nothing, not even another unknown one. */
export function sameLogin(a: string | undefined, b: string | undefined): boolean { return !!a && a === b; }
export type LimitState = Record<string, LimitStateEntry>;

export { engineKey } from "../shared/limit-engine-key.ts";

export function limitUntil(entry: LimitStateEntry): number {
  return entry.resetsAt ?? entry.retryAt ?? entry.at + LIMIT_NO_RESET_MS;
}

export class LimitStateStore {
  private readonly dataDir: () => string;
  constructor(dataDir: () => string) { this.dataDir = dataDir; }
  private get file(): string { return join(this.dataDir(), LIMIT_STATE_FILE); }

  read(): LimitState {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const out: LimitState = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const entry = value as Partial<LimitStateEntry> | null;
        if (!entry || typeof entry.at !== "number" || !Number.isFinite(entry.at)) continue;
        out[key] = { at: entry.at, resetsAt: typeof entry.resetsAt === "number" && Number.isFinite(entry.resetsAt) ? entry.resetsAt : null,
          ...(entry.bots && typeof entry.bots === "object" ? { bots: entry.bots } : {}),
          ...(typeof entry.retryAt === "number" && Number.isFinite(entry.retryAt) && { retryAt: entry.retryAt }) };
      }
      return out;
    } catch { return {}; }
  }

  get(key: string): LimitStateEntry | undefined { return this.read()[key]; }

  /** `botId`: the refused bot. Another bot's word stands: if it shares the account, its next turn is refused and says so. */
  record(key: string, resetsAt: number | null | undefined, now: number, botId?: string, retryAt?: number, account?: string): LimitStateEntry {
    const state = this.read(), before = state[key];
    const bots = { ...(before && limitUntil(before) > now ? before.bots : undefined), ...(botId ? { [botId]: { at: now, account } } : {}) };
    const entry: LimitStateEntry = { resetsAt: resetsAt ?? null, at: now, ...(resetsAt == null && retryAt !== undefined && { retryAt }), ...(Object.keys(bots).length ? { bots } : {}) };
    state[key] = entry;
    // entries well past their reset are dropped as the file is written
    for (const [other, value] of Object.entries(state)) if (limitUntil(value) < now - 24 * 60 * 60_000) delete state[other];
    writeFileAtomic(this.file, JSON.stringify(state), { mode: 0o600 });
    return entry;
  }

  /** #9310: this bot's own engine answered, in a turn that began at `startedAt`. True: that was after its limit, so the limit is over for it. */
  answered(key: string, by: LimitAsker, startedAt: number, now: number): boolean {
    const state = this.read(), entry = state[key], bot = entry?.bots?.[by.botId];
    if (!entry || !sameLogin(bot?.account, by.account) || limitUntil(entry) <= now || startedAt <= (bot?.at ?? entry.at)) return false;
    entry.bots = { ...entry.bots, [by.botId]: { ...bot, answered: { ...bot?.answered, [by.model]: startedAt } } };
    writeFileAtomic(this.file, JSON.stringify(state), { mode: 0o600 });
    return true;
  }

  /** When the turn began in which this bot's engine last answered since its limit; undefined: it did not. */
  answeredAt(key: string, by: LimitAsker): number | undefined {
    const bot = this.get(key)?.bots?.[by.botId];
    return sameLogin(bot?.account, by.account) ? bot?.answered?.[by.model] : undefined;
  }

  /** At its limit now: a known entry whose reset (or the local retry deadline) is still ahead, unless `by`'s own engine answered since. */
  atLimit(key: string, now: number, by?: LimitAsker): boolean {
    const entry = this.get(key);
    const bot = by && entry?.bots?.[by.botId];
    return Boolean(entry && limitUntil(entry) > now && !(by && sameLogin(bot?.account, by.account) && bot?.answered?.[by.model]));
  }
}
