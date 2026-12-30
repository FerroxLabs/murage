import { beforeEach, expect, it } from "vitest";
import { cliFluxBudget } from "./cli-flux-budget.ts";
import { BLOCKED_SAID, EXPIRED_SAID, FLUX_KEY_ANSWERS } from "../testing/flux-key-refusals.ts";
import { isBudgetReached, resetUnavailable } from "../voice/voice-routes.ts";
const route = { key: "fixture-key", baseUrl: "https://api.fluxrouter.ai/v1" };
const endpoint = { ...route, via: "flux" as const, label: "Flux", model: "speech" };
beforeEach(resetUnavailable);
it.each([
  { data: { http_status: 402, body: { error: "key_budget_reached" } } },
  { error: { message: 'API Error: 402 {"error":{"code":"budget_exceeded"}}' } },
  { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 402 } } },
  new Error('unexpected status 402: {"error":"key_budget_reached"}'),
])("preserves a CLI budget envelope and marks only its captured route", error => {
  expect(cliFluxBudget(error, route)).toMatchObject({ fluxBudget: true });
  expect(isBudgetReached(endpoint)).toBe(true);
  expect(isBudgetReached({ ...endpoint, key: "rotated" })).toBe(false);
});
it.each([null, route])("does not mark premium or owner refusals (%s)", selected => {
  const refusal = cliFluxBudget({ message: 'API Error: 402 {"error":"premium_locked"}' }, selected);
  // H145 (MAIN-RULING :28535, planpickfix a3bd0614304): a Flux 402 premium_locked is the one "not on your plan" line on every path, a STOP
  // that never marks the budget
  if (selected) expect(refusal).toMatchObject({ fluxDecision: { reason: "planLocked", action: "STOP", wait: "-" } });
  else expect(refusal).toBeUndefined();
  expect(cliFluxBudget({ message: 'API Error: 402 {"error":"key_budget_reached"}' }, null)).toBeUndefined();
  expect(isBudgetReached(endpoint)).toBe(false);
});
it.each([
  { data:{http_status:429,body:{error:{state:'key_revoked',message:'Rate limit'}}} },
  { message:'Rate limit',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:429,body:{error:{state:'key_revoked'}}}} },
])('carries structural terminal evidence out of nested CLI envelopes', error => {
  expect(cliFluxBudget(error,route)).toMatchObject({fluxDecision:{reason:'keyRevoked',action:'STOP',wait:'-'}});
});
it('keeps a nested CLI hold wait',()=>{
 expect(cliFluxBudget({data:{http_status:429,body:{error:{state:'concurrency',retry_after:2}}}},route)).toMatchObject({fluxDecision:{reason:'hold',action:'RETRY_ONCE',wait:2}});
});

it('typed CLI status takes precedence over a stale status in display text',()=>{
 const error=Object.assign(new Error('unexpected status 401'),{data:{http_status:429,body:{error:{state:'concurrency',retry_after:2}}}});
 expect(cliFluxBudget(error,route)).toMatchObject({httpStatus:429,fluxDecision:{reason:'hold',action:'RETRY_ONCE',wait:2}});
});
// MAIN-RULING r245: the 410 of an ended model, in the envelopes a Codex-style CLI relays. The sentence alone is never the evidence.
it.each([
  [{ message: 'unexpected status 410 Gone: {"error":{"code":"model_retired","message":"Use flux-pinned-kimi-k3-1."}}' }, "modelRetired"],
  [{ http_status: 410, headers: { "X-Flux-Error": "model_retired" }, message: "Use flux-pinned-kimi-k3-1." }, "modelRetired"],
  [{ message: "unexpected status 410 Gone: model_retired, use flux-pinned-kimi-k3-1" }, undefined],
])("an ended model stops the turn on its code or header only (%#)", (error, reason) => {
  expect(cliFluxBudget(error, route)?.fluxDecision).toEqual(reason && { reason, action: "STOP", wait: "-" });
  expect(isBudgetReached(endpoint)).toBe(false);
});

// FLUXKEYWORDS: an expired or blocked Flux key, as Codex and Claude Code relay it. The status, the error type and the start of Flux's own
// sentence decide together; a code or the X-Flux-Error header decides on its 401 alone.
const codexSaid = (status: string, said: string) => `unexpected status ${status}: ${said}, url: https://api.fluxrouter.ai/v1/responses`;
const claudeFrame = (text: string, status = 401) => ({ message: text, error: "authentication_failed", is_api_error_message: true, api_error_status: status });
it.each([
  ["Codex, expired", { message: codexSaid("401 Unauthorized", EXPIRED_SAID), codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }, "keyExpired"],
  ["Codex, expired, first retry notice", { error: { message: "Reconnecting... 1/2", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: codexSaid("401 Unauthorized", EXPIRED_SAID) }, willRetry: true }, "keyExpired"],
  ["Codex, blocked at 401, first retry notice", { error: { message: "Reconnecting... 1/2", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 401 } }, additionalDetails: codexSaid("401 Unauthorized", BLOCKED_SAID) }, willRetry: true }, "keyBlocked"],
  ["Codex, blocked at 500", { message: codexSaid("500 Internal Server Error", BLOCKED_SAID) }, "keyBlocked"],
  ["body of an expired key", { http_status: 401, body: FLUX_KEY_ANSWERS.expired.body }, "keyExpired"],
  ["body of a blocked key", { http_status: 500, body: FLUX_KEY_ANSWERS.blocked.body }, "keyBlocked"],
  ["January code, expired", { http_status: 401, body: FLUX_KEY_ANSWERS.januaryExpired.body }, "keyExpired"],
  ["January header, blocked", { http_status: 401, headers: { "X-Flux-Error": "key_blocked" }, message: "Refused" }, "keyBlocked"],
  ["Claude's own words for it", claudeFrame("Not logged in · Please run /login"), "keyNotAccepted"],
  ["Claude, a sentence with its body dropped", claudeFrame(`Failed to authenticate. API Error: 401 ${BLOCKED_SAID}`), "keyBlocked"],
  ["Claude, January code", claudeFrame(`API Error: 401 ${JSON.stringify({ type: "error", error: { type: "auth_error", code: "key_expired", message: "Expired." } })}`), "keyExpired"],
])("a key Flux refuses is named: %s", (_name, error, reason) => {
  expect(cliFluxBudget(error, route)?.fluxDecision).toEqual({ reason, action: "STOP", wait: "-" });
  expect(isBudgetReached(endpoint)).toBe(false);
});
it.each([
  ["another type", { http_status: 500, body: { error: { ...FLUX_KEY_ANSWERS.blocked.body.error, type: "api_error" } } }, "busy"],
  ["no type", { http_status: 500, body: { error: { message: BLOCKED_SAID } } }, "busy"],
  ["another status", { http_status: 503, body: FLUX_KEY_ANSWERS.blocked.body }, "busy"],
  ["an expired sentence at 500", { http_status: 500, body: FLUX_KEY_ANSWERS.expired.body }, "busy"],
  ["the words later in a sentence", { message: codexSaid("500 Internal Server Error", `The upstream said: ${BLOCKED_SAID}`) }, "busy"],
  ["a January code at 500", { http_status: 503, headers: { "X-Flux-Error": "key_blocked" }, message: "Refused" }, "busy"],
  ["a 401 that says nothing", { message: "unexpected status 401 Unauthorized: None" }, "keyRefused"],
  ["Claude signed out at another status", claudeFrame("Not logged in · Please run /login", 403), undefined],
])("the words alone never name the key: %s", (_name, error, reason) => {
  expect(cliFluxBudget(error, route)?.fluxDecision?.reason).toBe(reason);
});
it.each([
  ["a body", { http_status: 503, body: { error: { message: "Flux is restarting.", type: "api_error", code: "credit_exhausted" } } }],
  ["a nested body", { message: `unexpected status 503 Service Unavailable: ${JSON.stringify({ error: { message: "Flux is restarting.", code: "credit_exhausted" } })}`, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } }],
])("a 503 that carries a spent credit in %s stops no other use of the key", (_name, error) => {
  expect(cliFluxBudget(error, route)?.fluxDecision).toMatchObject({ reason: "busy", action: "RETRY_ONCE" });
  expect(isBudgetReached(endpoint)).toBe(false);
});

import { otherAnswers } from "../testing/flux-turn-answers.ts";

for (const path of ["resp", "msg"] as const) {
  it.each(otherAnswers(path))(`Flux ${path} answer: $name`, ({ status, body, reason, ...answer }) => {
    const frame = path === "msg" ? { message: `API Error: ${status} ${JSON.stringify(body)}` }
      : { data: { http_status: status, body, headers: "headers" in answer ? answer.headers : {} } };
    expect(cliFluxBudget(frame, route)?.fluxDecision).toEqual({ reason, action: "STOP", wait: "-" });
    if (["creditReview", "unresolved", "accountDisputed", "creditHold"].includes(reason)) expect(isBudgetReached(endpoint)).toBe(false);
  });
}

it.each(otherAnswers("resp"))("Flux Responses sentence: $name", ({ status, body, reason }) => {
  const { message } = (body as { error: { message: string } }).error;
  const frame = { message: codexSaid(status === 401 ? "401 Unauthorized" : "402 Payment Required", message) };
  expect(cliFluxBudget(frame, route)?.fluxDecision).toEqual({ reason, action: "STOP", wait: "-" });
  if (["creditReview", "unresolved", "accountDisputed", "creditHold"].includes(reason)) expect(isBudgetReached(endpoint)).toBe(false);
});

it.each(otherAnswers("msg"))("Flux Messages sentence: $name", ({ status, body, reason }) => {
  const { message } = (body as { error: { message: string } }).error;
  expect(cliFluxBudget({ message: `API Error: ${status} ${message}` }, route)?.fluxDecision).toEqual({ reason, action: "STOP", wait: "-" });
});
