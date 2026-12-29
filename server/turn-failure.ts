// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Why a running turn failed, as one of the codes a bot is told (failure-code.ts). The turn's last event names only how it stopped, often one
// word for many failures ("error", "stop_sequence", "mcp_unavailable"); what went wrong is on the error the engine reported before it. That
// error is sorted into a code as it passes and only the code is kept: the service's own text stays in the bot's own chat.
import type { RuntimeEvent } from "./contracts.ts";
import { failureCodeFrom, type FailureCode } from "./failure-code.ts";

const KEPT_TURNS = 500;

/** Endings that name their own cause, whatever was said before them. */
const NAMED_STOPS: ReadonlyMap<string, FailureCode> = new Map([
  ["mcp_unavailable", "tools"], ["managed_mcp_conflict", "tools"], ["hook_not_loaded", "tools"],
  ["update_required", "engine_update"], ["unsupported_cli", "engine_update"], ["auth_required", "auth"],
]);
/** Endings where the engine itself gave up; an error it reported first says more. */
const ENGINE_STOPS: ReadonlySet<string> = new Set(["exit_before_result", "spawn_error", "rpc_error"]);

const REFUSED_ACCESS = /\b402\b|credit balance|insufficient (?:credit|fund|balance)|billing|payment required|spend(?:ing)?[ -]?(?:limit|cap)/i;
/** Claude Code says a refusal of its service as a reply of its own, with no error event. */
const SERVICE_REFUSAL = /^\s*(?:API Error\b|Credit balance is too low|Claude AI usage limit reached)/i;
const wordsCode = (text: string): FailureCode => /usage limit reached/i.test(text) ? "rate_limit" : REFUSED_ACCESS.test(text) ? "access" : failureCodeFrom(text);

const KIND_CODES = {
  credits: "access", "spend-cap": "access", payment: "access", permission: "access",
  authentication: "auth", "rate-limit": "rate_limit", unavailable: "provider_error",
} as const satisfies Record<string, FailureCode>;

function errorCode(event: Extract<RuntimeEvent, { type: "runtime.error" }>): FailureCode {
  if (event.claudeUpdate) return "engine_update";
  if (event.authRequired) return "auth";
  if (event.providerError) return KIND_CODES[event.providerError.kind] ?? "other";
  const status = event.httpStatus;
  if (status === 401) return "auth";
  if (status === 402 || status === 403) return "access";
  if (status === 429) return "rate_limit";
  if (status !== undefined && status >= 500) return "provider_error";
  // A step on this computer that failed (a folder, a missing program) can hold "login" or "provider" in a path or a name (SE09).
  return event.setup || event.localFailure ? "other" : wordsCode(event.message);
}

export class TurnFailures {
  readonly #codes = new Map<string, FailureCode>();
  readonly #key = (event: { threadId: string; turnId?: string }) => `${event.threadId}\n${event.turnId ?? ""}`;
  /** Every runtime event passes here; the turn's latest error decides. */
  note(event: RuntimeEvent): void {
    const code = event.type === "runtime.error" ? errorCode(event)
      : event.type === "item.completed" && event.itemType === "assistant_text" && typeof event.text === "string" && SERVICE_REFUSAL.test(event.text) ? wordsCode(event.text)
        : undefined;
    if (code === undefined) return;
    const key = this.#key(event);
    this.#codes.delete(key);
    this.#codes.set(key, code);
    if (this.#codes.size > KEPT_TURNS) this.#codes.delete(this.#codes.keys().next().value!);
  }
  /** Why this failed turn ended. */
  codeOf(event: { threadId: string; turnId?: string; stopReason?: string | null }): FailureCode {
    const stop = event.stopReason ?? "";
    const named = NAMED_STOPS.get(stop);
    if (named) return named;
    const said = this.#codes.get(this.#key(event));
    if (said && said !== "other") return said;
    return ENGINE_STOPS.has(stop) ? "engine" : failureCodeFrom(stop);
  }
}
