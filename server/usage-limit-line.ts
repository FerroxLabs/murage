// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24: an engine's result that says its account hit a usage limit (Claude: api_error_status 429, or rate_limit_info.status
// "rejected" with resetsAt in epoch seconds) is shown to the owner as that reason and the reset time on their own clock,
// never as the generic "did not finish this reply".

/** The reset time as the owner reads it: weekday, clock time and zone on this machine's clock (or `timeZone`, for tests). */
export function localResetTime(resetsAtMs: number, timeZone?: string): string {
  return new Date(resetsAtMs).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", ...(timeZone ? { timeZone } : {}) });
}

/** The owner-facing line for an engine usage limit. `resetsAtMs` absent: the engine gave no reset time. */
export function usageLimitLine(engine: string, resetsAtMs?: number, timeZone?: string): string {
  const name = engine.trim() || "The engine";
  return resetsAtMs !== undefined && Number.isFinite(resetsAtMs)
    ? `${name} has hit its usage limit; it resets at ${localResetTime(resetsAtMs, timeZone)}.`
    : `${name} has hit its usage limit; it has not said when it resets.`;
}

/** What a Claude CLI `result` frame says about a usage limit: undefined when it is not one. `resetsAt` in ms. */
export function claudeResultLimit(frame: { is_error?: unknown; api_error_status?: unknown; rate_limit_info?: unknown }): { resetsAt?: number } | undefined {
  if (frame.is_error !== true) return undefined;
  const info = frame.rate_limit_info && typeof frame.rate_limit_info === "object" ? frame.rate_limit_info as { status?: unknown; resetsAt?: unknown } : undefined;
  if (frame.api_error_status !== 429 && info?.status !== "rejected") return undefined;
  const at = info?.resetsAt;
  // epoch seconds from the CLI; a value that already looks like milliseconds is kept as is
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? { resetsAt: at < 1e12 ? at * 1000 : at } : {};
}
