// Cause-specific Flux copy from refusal-contract-A2 §2.4.
import en from '../src/locales/en.json' with { type: 'json' };
import type { FluxCheckReason } from "./flux-refusal.ts";
import type { ProviderErrorInfo } from './provider-error.ts';
import type { Decision, Reason } from './flux-busyloop.ts';
/** H145 (MAIN ruling 2026-12-13): Flux refused a model the plan does not include (402 premium_locked, or Fuigo's set_model -32602).
 *  The same plain line on every path; it is never a bot's sidebar preview (shared/sidebar-line.ts). */
export const NOT_ON_PLAN_LINE = "That model isn't on your plan";
/** Said after an error once steps of the turn already ran: sending the whole request again would repeat them. */
export const STEPS_ALREADY_RAN = "The steps so far already ran, so ask only for what's left.";
export const PLAN_AFTER_STEPS = `${NOT_ON_PLAN_LINE}. ${STEPS_ALREADY_RAN}`;
export function isFluxPlanRefusal(tool?: { name?: string; busy?: { reason?: string } }): boolean {
  return tool?.busy?.reason === "planLocked" || tool?.name === `error: ${NOT_ON_PLAN_LINE}` || tool?.name === `error: ${NOT_ON_PLAN_LINE}.` || tool?.name === `error: ${PLAN_AFTER_STEPS}`;
}
export const FLUX_REFUSAL_LINES: Partial<Record<Reason, string>> = {
  "planLocked": NOT_ON_PLAN_LINE,
  // 410 model_retired: Flux has ended this model (shared/flux-models.ts FLUX_RETIRED_MODELS).
  "modelRetired": "Flux no longer offers this model. Pick a different model for this bot. Your message is kept.",
  "freeCap": "You've used this month's free Flux allowance. Upgrade your Flux plan to keep going. Your message is kept.",
  "freeCredit": "Your $1 of free Flux credit is used up. Add a card in Flux billing to keep going. Your message is kept.",
  "requestCap": "Your Flux plan reached its 10 million request cap. Turn on auto-upgrade in your Flux dashboard to continue. Your message is kept.",
  "planCap": "Your Flux plan's monthly cap is reached. Upgrade in Flux to continue. Your message is kept.",
  "planAllowance": en["gatewayBusy.planAllowance.title"],
  "modelUnknown": en["gatewayBusy.modelUnknown.title"],
  "modelAccess": en["gatewayBusy.modelAccess.title"],
  "accountDisputed": en["gatewayBusy.accountDisputed.title"],
  "creditReview": en["gatewayBusy.creditReview.title"],
  "unresolved": en["gatewayBusy.unresolved.title"],
  "spendCap": "The spend cap you set in Flux is reached. Raise it in Flux billing or wait for it to reset. Your message is kept.",
  // MAIN-RULING r183 words (MORNING-VETO-1223).
  "keyBudget": "This key has reached its spending limit. Raise it in your Flux dashboard, or switch keys in Settings.",
  "keyTokens": "This Flux key used its monthly token limit. Raise the key's limit in Flux or use another key. Your message is kept.",
  "botBudget": "This bot reached its monthly Flux budget. Raise the bot's budget in Flux. Your message is kept.",
  "keyLifetime": "This Flux key used its lifetime spend cap. Raise the cap in Flux or use another key. Your message is kept.",
  "accountCeiling": "Your Flux account reached its monthly spending ceiling. Adding credit won't lift it; contact support@fluxrouter.ai to raise it. Your message is kept.",
  "credit": "Your Flux credit has run out. Top up in Flux billing to keep going. Your message is kept.",
  "creditHold": "Flux has put this account's credit on hold. Contact support@fluxrouter.ai. Your message is kept.",
  "keyRevoked": "Flux says this key has been revoked. Make a new key in Flux and add it in Settings.",
  // FLUXKEYWORDS: words the app already shows for a refused key (key-rejections.ts KEY_REJECTED_REASON) and a blocked one (en.json tokenBlocked).
  "keyExpired": "The provider did not accept this key. Change it in Settings or sign in again. Your message is kept.",
  "keyNotAccepted": "The provider did not accept this key. Change it in Settings or sign in again. Your message is kept.",
  "keyBlocked": "This Flux Router key is blocked. Contact support@fluxrouter.ai. Your message is kept.",
  "keyNotFound": "Flux couldn't find a record for this key. Contact support@fluxrouter.ai. Your message is kept.",
  "keyAccess": "Flux couldn't link this key to an active plan. Contact support@fluxrouter.ai. Your message is kept.",
  "accessUnknown": "Flux couldn't confirm this key's access just now. Contact support@fluxrouter.ai if it keeps happening. Your message is kept.",
  "keyRefused": "Flux turned this request down and didn't say why. Your message is kept. Send it again in a minute, or check your Flux account if it keeps happening.",
  "fluxStop": "Flux stopped this request and didn't say why. Your message is kept. You can send it again, or check your Flux account.",
  "unknownLimit": "Flux is limiting requests on this key and didn't say for how long. Your message is kept. Send it again in a minute."
};
/** H95 (MAIN-RULING :22563): a Cloud home's customer never made a Flux key, so a refusal that gave no reason names no key
 *  and no Flux page there. The caller passes the home role it already knows, never a guess from the error text. */
export const CLOUD_REFUSED_LINE = "The AI service refused this request and didn't say why. Your message is kept. Try again.";
/** H116 (MAIN-RULING :24383): the store apps name no way to buy, upgrade or raise a limit and send no one to Flux.
 *  Each store line says what happened and what still works, built only from sentences the app already shows. */
const KEPT = "Your message is kept.";
const OTHER_AI = "You can also pick another AI in Models & engines.";
const SOON = "Send it again in a minute.";
const STORE_REFUSAL_LINES: Partial<Record<Reason, string>> = {
  "accountDisputed": en["gatewayBusy.accountDisputed.store"],
  "creditReview": en["gatewayBusy.creditReview.store"],
  "modelRetired": `Flux no longer offers this model. ${KEPT} ${OTHER_AI}`,
  "freeCap": `You've used this month's free Flux allowance. ${KEPT} ${OTHER_AI}`,
  "freeCredit": `Your Flux credit has run out. ${KEPT} ${OTHER_AI}`,
  "requestCap": `Your Flux plan reached its 10 million request cap. ${KEPT} ${OTHER_AI}`,
  "planCap": `Your Flux plan's monthly cap is reached. ${KEPT} ${OTHER_AI}`,
  "planAllowance": `You've used this month's Flux plan allowance. ${KEPT} ${OTHER_AI}`,
  "spendCap": `The spend cap you set in Flux is reached. ${KEPT} ${OTHER_AI}`,
  "keyBudget": `This key has reached its spending limit. ${KEPT} ${OTHER_AI}`,
  "keyTokens": `This Flux key used its monthly token limit. ${KEPT} ${OTHER_AI}`,
  "botBudget": `This bot reached its monthly Flux budget. ${KEPT} ${OTHER_AI}`,
  "keyLifetime": `This Flux key used its lifetime spend cap. ${KEPT} ${OTHER_AI}`,
  "accountCeiling": `Your Flux account reached its monthly spending ceiling. ${KEPT} ${OTHER_AI}`,
  "credit": `Your Flux credit has run out. ${KEPT} ${OTHER_AI}`,
  "creditHold": `Flux has put this account's credit on hold. ${KEPT} ${OTHER_AI}`,
  "keyRevoked": `Flux says this key has been revoked. ${KEPT} ${OTHER_AI}`,
  "keyExpired": `The provider did not accept this key. ${KEPT} ${OTHER_AI}`,
  "keyNotAccepted": `The provider did not accept this key. ${KEPT} ${OTHER_AI}`,
  "keyBlocked": `This Flux Router key is blocked. ${KEPT} ${OTHER_AI}`,
  "keyNotFound": `Flux couldn't find a record for this key. ${KEPT} ${OTHER_AI}`,
  "keyAccess": `Flux couldn't link this key to an active plan. ${KEPT} ${OTHER_AI}`,
  "accessUnknown": `Flux couldn't confirm this key's access just now. ${KEPT} ${SOON}`,
  "keyRefused": `Flux turned this request down and didn't say why. ${KEPT} ${SOON}`,
  "fluxStop": `Flux stopped this request and didn't say why. ${KEPT} ${SOON}`,
};
export const namesNoKey = (reason: string): boolean => ["modelAccess", "keyRefused", "keyExpired", "keyNotAccepted", "keyBlocked"].includes(reason);
/** The server's own refusal line when it names an ended model's successor and the price note (stale-engine-model.ts endedModelLine). */
export function namedSuccessorLine(reason: string, line: string | undefined): string | undefined {
  return reason === "modelRetired" && line && /^Flux no longer offers .+\. Pick .+; the price may differ\./.test(line) ? line : undefined;
}
export function fluxRefusalLine(reason: Reason, cloudHome: boolean, store = false, translate?: (key: keyof typeof en) => string): string | undefined {
  if (cloudHome && namesNoKey(reason)) return CLOUD_REFUSED_LINE;
  if (translate) {
    if (reason === "accountDisputed" || reason === "creditReview") return translate(`gatewayBusy.${reason}.${store ? "store" : "title"}`);
    if (reason === "modelUnknown" || reason === "modelAccess" || reason === "unresolved" || (reason === "planAllowance" && !store)) return translate(`gatewayBusy.${reason}.title`);
  }
  return (store ? STORE_REFUSAL_LINES[reason] : undefined) ?? FLUX_REFUSAL_LINES[reason];
}

/** The initial error row and a turn that already ran steps need the same words as the final card. */
export function fluxTurnLine(decision: Decision | undefined, cloudHome: boolean): string | undefined {
  return decision?.action === "STOP" && decision.reason !== "fluxStop" ? fluxRefusalLine(decision.reason, cloudHome) : undefined;
}

/** Setup and Inbox read the provider record. Only calls require a confirmed budget stop. */
export function fluxTurnRefusal(event: { message: string; gatewayCode?: string; fluxDecision?: Decision; providerError?: ProviderErrorInfo }, cloudHome: boolean, retiredLine?: string) {
  const planLocked = event.fluxDecision?.reason === "planLocked" || event.gatewayCode === "premium_locked" || event.message === NOT_ON_PLAN_LINE;
  const words = planLocked ? NOT_ON_PLAN_LINE : retiredLine ?? fluxTurnLine(event.fluxDecision, cloudHome);
  if (!words) return;
  const line = !event.message.endsWith(STEPS_ALREADY_RAN) ? words : planLocked ? PLAN_AFTER_STEPS : `${words} ${STEPS_ALREADY_RAN}`;
  const info = event.providerError;
  const providerError: ProviderErrorInfo | undefined = info && !retiredLine && (!planLocked || info.httpStatus === 403)
    ? { provider: info.provider, kind: info.kind, httpStatus: info.httpStatus, fluxBudget: info.fluxBudget, fluxDecision: event.fluxDecision }
    : undefined;
  return { line, planLocked, providerError };
}

export function fluxCheckLine(reason: FluxCheckReason): string {
  return fluxRefusalLine(reason, false)!.replace(` ${KEPT}`, "");
}

export class FluxCreditCheck extends Error {
  readonly reason: FluxCheckReason;
  constructor(reason: FluxCheckReason) {
    super(fluxCheckLine(reason));
    this.reason = reason;
  }
}
