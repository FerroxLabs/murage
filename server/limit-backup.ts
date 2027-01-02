// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.4 SL-I I4: which engines may take over when one hits its limit, and
// what each one bills. Never two sign-ins of one subscription (that only
// rotates the same plan); an own key on the same provider, or another
// provider, is fine. A routine continues on a backup only when the owner
// said so for routines and it runs on a plan or key the owner already pays
// for: never on Flux credit, never on a billing nobody can name.

import type { ModelCatalog, ModelSelection, ProviderSnapshot } from "./contracts.ts";
import { fluxIdIsRoutable } from "./flux-surface.ts";

export type EngineBilling = "own-subscription" | "own-key" | "flux" | "unknown";

export interface BillingFacts {
  /** the engine the selection runs on */
  driverKind?: string;
  /** the selection's account connection preset, when it names one that exists */
  preset?: string;
  /** what the engine's own sign-in is billed as, when the engine has said it */
  billing?: "metered" | "subscription";
}

const SIGN_IN_PRESETS = new Set(["chatgpt", "supergrok"]);
const SUBSCRIPTION_CLIS = new Set(["claudeAgent", "codex"]);

export function engineBilling(selection: ModelSelection, facts: BillingFacts): EngineBilling {
  if (selection.connectionId) {
    if (!facts.preset) return "unknown";
    if (facts.preset === "flux") return "flux";
    if (SIGN_IN_PRESETS.has(facts.preset)) return "own-subscription";
    return "own-key";
  }
  if (!facts.driverKind) return "unknown";
  if (fluxIdIsRoutable(selection.model, facts.driverKind)) return "flux";
  // Fuigo signed in is metered Murage/Flux use (default-engine.ts)
  if (facts.driverKind === "fuigoAgent") return "flux";
  if (SUBSCRIPTION_CLIS.has(facts.driverKind)) return facts.billing === "metered" ? "own-key" : "own-subscription";
  // Grok's own program never runs on the key, and its snapshot says so once its plan sign-in was read.
  if (facts.driverKind === "grokAgent" && facts.billing === "subscription") return "own-subscription";
  return "unknown";
}

/** What pays, once the engine's own sign-in was read (`billing`: engineBilling's answer for this engine's own `model`). The engine's name does
 * not prove a plan: Codex and Claude run on an API key too, and a model the owner added is paid where it runs. Anything unproven is unknown. */
export function signInBilling(billing: EngineBilling, engine: { snapshot: ProviderSnapshot; models: ModelCatalog }, model: string): EngineBilling {
  if (billing !== "own-subscription") return billing;
  const row = engine.models.options.find(option => (option.selectionId ?? option.id) === model);
  if (engine.snapshot.state !== "available" || engine.snapshot.authenticated !== true || !row || row.custom === true) return "unknown";
  return engine.snapshot.billing === "subscription" ? "own-subscription" : engine.snapshot.billing === "metered" ? "own-key" : "unknown";
}

/** The subscription a selection draws on, when it is a plan sign-in. */
function subscriptionOf(selection: ModelSelection, facts: BillingFacts): string | null {
  if (engineBilling(selection, facts) !== "own-subscription") return null;
  if (selection.connectionId) return facts.preset === "chatgpt" ? "openai" : facts.preset === "supergrok" ? "xai" : null;
  if (facts.driverKind === "claudeAgent") return "anthropic";
  if (facts.driverKind === "codex") return "openai";
  if (facts.driverKind === "grokAgent") return "xai";
  return null;
}

export function limitBackupAllowed(from: ModelSelection, fromFacts: BillingFacts, to: ModelSelection, toFacts: BillingFacts): boolean {
  if (from.instanceId === to.instanceId && from.model === to.model && (from.connectionId ?? "") === (to.connectionId ?? "")) return false;
  const a = subscriptionOf(from, fromFacts), b = subscriptionOf(to, toFacts);
  return !(a && b && a === b);
}

/** Does this model need the engine's own login? A custom row (a local or own model) does not. */
export function needsEngineLogin(models: ModelCatalog, model: string): boolean {
  return models.options.find(option => (option.selectionId ?? option.id) === model)?.custom !== true;
}

/** The picker's rule for an engine's own row (src/lib/provider-model-picker.ts pickerModels), asked of the list and sign-in state the picker
 * is given: the engine is there, the model is on its list, and the engine is not signed out. A custom row (a local model) needs no sign-in. */
export function engineRowUsable(engine: { snapshot: ProviderSnapshot; models: ModelCatalog }, model: string): boolean {
  return engine.snapshot.state === "available" && engine.models.options.some(option => (option.selectionId ?? option.id) === model)
    && (engine.snapshot.authenticated !== false || !needsEngineLogin(engine.models, model));
}

/** A routine may continue on this backup: "also for routines", and own plan or own key. */
export function routineBackupBilling(billing: EngineBilling): boolean {
  return billing === "own-subscription" || billing === "own-key";
}

/** At No limits a chat whose plan ran out goes on by itself only on another plan the owner already pays for. An own key, Flux credit or a billing
 * nobody can name costs or may cost money per answer, so the owner picks it on the limit card, or saves it as the backup. */
export function limitSwitchesByItself(billing: EngineBilling): boolean {
  return billing === "own-subscription";
}

/** An open limit card's billing as last read, by message id and choice. The stored card is signed and keeps what it was made with; the shown
 * copy says who pays now (account-history.ts). */
export const limitBillingRead = new Map<string, EngineBilling[]>();

export function billingLabel(billing: EngineBilling): string {
  return billing === "own-subscription" ? "your plan" : billing === "own-key" ? "your key" : billing === "flux" ? "Flux credit" : "billing unknown";
}
