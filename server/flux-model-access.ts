// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 REDESIGN 4 I1. Owner: the desktop plan-pick lane (cl-planpick4); the 402 premium_locked answer: the Flux router.
// A plan-lock hold names the refused route: the Flux connection, its key revision and the model. Only a success on that same route
// that started after the refusal releases it. This is the durable record of those successes: one row per route, the newest start
// time of a turn on it that answered, kept across restarts (loaded at boot) and bounded so it never grows with use.
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "./atomic.ts";

/** The route a plan refusal holds: the same triple a successful turn records. */
export const fluxAccessScope = (connectionId: string, revision: string, model: string): string => JSON.stringify([connectionId, revision, model]);
export const FLUX_MODEL_ACCESS_LIMIT = 256;

export interface FluxModelAccess {
  /** The newest start time of a successful turn on `scope`, 0 when none is known. */
  since(scope: string): number;
  /** A turn on `scope` that started at `startedAt` answered: kept only when newer than the one on record. */
  record(scope: string, startedAt: number): void;
}

export function fluxModelAccessStore(file: string, limit = FLUX_MODEL_ACCESS_LIMIT): FluxModelAccess {
  const rows = new Map<string, number>();
  try {
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(saved)) for (const row of saved.slice(-limit)) {
        if (Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "number" && Number.isFinite(row[1])) rows.set(row[0], row[1]);
      }
    }
  } catch { /* An unreadable record only means no success is known: the hold waits for the next one. */ }
  return {
    since: scope => rows.get(scope) ?? 0,
    record(scope, startedAt) {
      if (startedAt <= (rows.get(scope) ?? 0)) return;
      rows.delete(scope);
      while (rows.size >= limit) rows.delete(rows.keys().next().value!);
      rows.set(scope, startedAt);
      try { writeFileAtomic(file, JSON.stringify([...rows]), { mode: 0o600 }); }
      catch (error) { console.warn("flux model access: record not saved", error instanceof Error ? error.message : String(error)); }
    },
  };
}
