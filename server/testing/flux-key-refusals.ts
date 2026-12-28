// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What Flux answers for an expired and a blocked key, word for word: today's forms, and January's 401 with a code. How each engine
// prints them was measured on Codex 0.167.0 and 0.177.3, Fuigo 1.0.53 and 1.0.54, and Claude Code 2.1.310 against a local server.
export const EXPIRED_SAID = "Flux Router error: Authentication Error - Expired Key. Key Expiry time 2020-01-01 00:00:00+00:00 and current time 2026-12-25 10:40:53+00:00";
export const BLOCKED_SAID = "Flux Router error: Key is blocked. Update via `/key/unblock` if you're an admin.";
const body = (message: string, code: string) => ({ error: { message, type: "auth_error", param: null, code } });
export const FLUX_KEY_ANSWERS = {
  expired: { status: 401, headers: {}, body: body(EXPIRED_SAID, "401") },
  blocked: { status: 500, headers: {}, body: body(BLOCKED_SAID, "500") },
  januaryExpired: { status: 401, headers: { "X-Flux-Error": "key_expired" }, body: body("This key has expired.", "key_expired") },
  januaryBlocked: { status: 401, headers: { "X-Flux-Error": "key_blocked" }, body: body("This key is blocked.", "key_blocked") },
} as const;
/** Fuigo adds its own facts under the sentence of a 401. */
export const FUIGO_401 = (said: string) => `Unauthorized (401) from https://api.fluxrouter.ai/v1/responses: auth_error: ${said}\n\n  Model:     flux-auto\n  Auth:      ApiKey\n  Version:   1.0.53`;
/** What reaches Murage when Flux answers in January's form, captured from the real engines. Fuigo turns the code into "other", Codex drops
 *  it with the header: only the status, the error type (Fuigo) and Flux's sentence are left. */
export const FUIGO_JANUARY = (said: string, version: string) => ({ code: -32000, message: "Internal error", data: {
  message: `Unauthorized (401) from https://api.fluxrouter.ai/v1/chat/completions: auth_error: ${said}\n\n  Model:     flux-auto\n  Auth:      ApiKey\n  Version:   ${version}\n  Available: flux-auto`,
  error_kind: "auth", upstream: { http_status: 401, type: "auth_error", code: "other", codes: ["other", "auth_error"] },
  verdicts: { creditLimit: false, freeUsage: false, reauth: true, httpStatus: 401, maxTokensTruncation: false, httpDump: false, diskFull: false, consumerUpsell: false } } });
export const CODEX_JANUARY = (said: string) => {
  const text = `unexpected status 401 Unauthorized: ${said}, url: https://api.fluxrouter.ai/v1/responses`;
  const retry = (n: number) => ({ error: { message: `Reconnecting... ${n}/2`, codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: text, misalignment: null }, willRetry: true });
  return [retry(1), retry(2), { error: { message: text, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } }, additionalDetails: null, misalignment: null }, willRetry: false }];
};
export const EXPIRED_LINE = "The provider did not accept this key. Change it in Settings or sign in again. Your message is kept.";
export const BLOCKED_LINE = "This Flux Router key is blocked. Contact support@fluxrouter.ai. Your message is kept.";
