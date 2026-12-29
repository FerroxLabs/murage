// SPDX-License-Identifier: AGPL-3.0-or-later
import { leaves } from "./busyloop-rows.ts";
import { FLUX_KEY_ANSWERS } from "./flux-key-refusals.ts";

const saved = (id: string) => (leaves.get(id)!.body as { error: { message: string } }).error.message;
const expiry = "The key Garden expired on 2026-01-01. Create a new key at https://fluxrouter.ai/home/keys.";
const dispute = "This account is on hold pending dispute or payment review. Contact support@fluxrouter.ai to resolve.";
const free = "garden is not on the Flux free plan. Upgrade at https://fluxrouter.ai/home/billing to unlock it. Your key can use: flux-auto, flux-fast.";
const paid = "This key is not permitted to use garden. The key itself is valid — regenerating it will not change this. Contact support@fluxrouter.ai if it should have access.";
const freeCredit = "Your $1 free credit is used up. Add a card at https://fluxrouter.ai/home/billing to keep going.";
const holds = [
  ["revoked", "key_revoked", saved("04.msg"), "keyRevoked"],
  ["record", "key_not_found", saved("D04c.msg"), "keyNotFound"],
  ["balance", "credit_exhausted", saved("16.chat"), "credit"],
  ["prepaid", "credit_exhausted", saved("16.chat").replace("credit", "prepaid credit"), "credit"],
  ["allowance", "credit_exhausted", "You've used your $20 plan allowance for this month, so requests are paused until 1 January (UTC). To keep going now, add credit at https://fluxrouter.ai/home/billing", "planAllowance"],
  ["home", "credit_exhausted", "Your Murage Cloud credit is exhausted. Top up to keep going.", "credit"],
  ["free", "free_tier_exhausted", freeCredit, "freeCredit"],
  ["budget", "key_budget_reached", "This key has reached its spending budget. Raise the budget on this key or use a different key.", "keyBudget"],
  ["verify", "credit_unresolved", saved("D16d.chat"), "unresolved"],
  ["check prepaid", "credit_unresolved", "Your prepaid credit balance could not be verified. Top up at the billing page.", "unresolved"],
  ["check", "credit_unresolved", "Your credit balance could not be verified. Top up at the billing page.", "unresolved"],
  ["pending", "credit_unresolved", "A prior charge is still being reconciled. Please retry shortly.", "unresolved"],
  ["review", "credit_unresolved", "A prior charge on this account could not be reconciled automatically and requires support intervention. Please contact support to restore access.", "creditReview"],
  ["held", "credit_hold", "Your credit is on hold. Please contact support.", "creditHold"],
] as const;
const holdStatus = (code: string) => code === "key_revoked" || code === "key_not_found" ? 401 : 402;
const header = (code: string): Record<string, string> => ({ "X-Flux-Hold-Reason": code });
const chat = (name: string, reason: string, status: number, message: string, type = "auth_error", fields?: object, hold?: string) => ({
  name, reason, status, headers: hold ? header(hold) : {},
  body: { error: { message, type, param: status === 403 ? "model" : null, code: String(status), ...(fields && { provider_specific_fields: fields }) } },
});
export const chatAnswers = [
  { name: "blocked", reason: "keyBlocked", ...FLUX_KEY_ANSWERS.blocked },
  { name: "expired", reason: "keyExpired", ...FLUX_KEY_ANSWERS.expired },
  chat("dated", "keyExpired", 401, "key_expired", "None", { message: expiry }),
  chat("missing", "keyNotAccepted", 401, "Flux Router error: No api key passed in."),
  chat("prefix", "keyNotAccepted", 401, "Flux Router error: Malformed API Key passed in. Ensure Key has `Bearer ` prefix."),
  chat("format", "keyNotAccepted", 401, "Flux Router error: 401: LiteLLM Virtual Key expected. Received=demo****demo, expected to start with 'sk-'."),
  chat("unknown", "keyNotAccepted", 401, "Flux Router error: Authentication Error, Invalid proxy server token passed. key=[REDACTED], not found in db. Create key via `/key/generate` call."),
  chat("model", "modelUnknown", 400, "/chat/completions: Invalid model name passed in model=garden. Call `/v1/models` to view available models for your key.", "None"),
  chat("free model", "planLocked", 403, free),
  chat("paid model", "modelAccess", 403, paid),
  chat("dispute", "accountDisputed", 402, "account_disputed", "None", { message: dispute }),
  ...holds.map(([name, code, message, reason]) => name === "budget"
    ? chat(name, reason, 402, message, "auth_error", undefined, code)
    : chat(name, reason, holdStatus(code), message, "insufficient_quota", { code }, code)),
  chat("free at sign-in", "freeCredit", 402, freeCredit, "auth_error", undefined, "free_tier_exhausted"),
];
export const otherAnswers = (route: "resp" | "msg") => {
  const msg = route === "msg";
  const answer = (name: string, reason: string, status: number, message: string, extra = {}) => ({
    name, reason, status, body: msg ? { type: "error", error: { type: status === 401 ? "authentication_error" : status === 403 ? "permission_error" : "invalid_request_error", message, ...extra } } : { error: { message, ...extra } },
  });
  return [
    { name: "general", reason: "keyRefused", status: 401, body: leaves.get("14." + route)!.body },
    answer("dated", "keyExpired", 401, expiry, msg ? {} : { error: "key_expired" }),
    answer("dispute", "accountDisputed", 402, dispute, msg ? {} : { error: "account_disputed" }),
    ...holds.map(([name, code, message, reason]) => ({ ...answer(name, reason, holdStatus(code), message, { code }), headers: header(code) })),
    ...(msg ? [
      answer("model", "modelUnknown", 400, "model: 'garden' is not a recognized model. Use a literal Anthropic model id (e.g. claude-sonnet-4-6) or a Flux alias (flux-auto, flux-fast, flux-standard, flux-reasoning)."),
      answer("free model", "planLocked", 403, free),
      answer("paid model", "modelAccess", 403, paid),
    ] : []),
  ];
};
