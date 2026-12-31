import { classify, dict } from "./flux-busyloop.ts";

export type FluxCheckReason = "unresolved" | "creditReview";
export const isFluxCheckReason = (reason: unknown): reason is FluxCheckReason => reason === "unresolved" || reason === "creditReview";

function parsed(body: unknown): unknown {
  if (typeof body !== "string") return body;
  try { return JSON.parse(body); } catch { return body; }
}

/** Call only at a known Flux boundary. Owner providers keep their own errors. */
export function fluxRefusalCode(body: unknown): string {
  return codeOf(parsed(body));
}

function codeOf(body: unknown): string {
  const value = dict(body);
  const error = dict(value.error);
  return typeof error.code === "string" ? error.code : typeof value.code === "string" ? value.code : typeof value.error === "string" ? value.error : typeof body === "string" ? body : "";
}

export function classifyFluxRefusal(status: number, body: unknown, hold?: string | null): "budget" | "premium" | "other" | FluxCheckReason {
  const value = parsed(body);
  const code = codeOf(value);
  if (code === "premium_locked") return "premium";
  const payment = status === 402 || status === 4402;
  const fields = dict(value);
  if (payment || (status === 0 && (code === "credit_unresolved" || fields.code || fields.error || fields.state || fields.provider_specific_fields))) {
    const error = typeof value === "string" ? { code, message: value } : fields;
    const nested = fields.error || (typeof fields.detail === "object" && !fields.code);
    const envelope = nested ? fields : { error };
    const { reason } = classify("chat", 402, hold ? { "x-flux-hold-reason": hold } : undefined, envelope);
    if (isFluxCheckReason(reason)) return reason;
  }
  if (payment) return "budget";
  return /^(key_budget_reached|budget_exceeded|account_monthly_budget_exhausted|insufficient_(quota|balance|credits?|funds)|balance_exhausted|out_of_credits|payment_required|credit_exhausted|daily_cap|monthly_cap)$/.test(code) ? "budget" : "other";
}
