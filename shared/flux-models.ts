// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H145: every Flux model Murage offers, shipped with the app. The picker shows all of these on every plan, and a pick of one is
// never refused here: Flux's own answer is the only judge of what a key may call (a 402 premium_locked becomes one plain line,
// shared/flux-refusal-copy.ts planLocked). A fetched catalog (`fuigo models`, a connection's GET /v1/models) can add rows to the
// picker but never take one of these away, so a failed, partial (206, has_more) or stale answer can never hide a tier or a pin.
//
// FLUX_PINNED_MODELS mirrors every `flux-pinned-*` id in the router's FULL_FLUX_MODELS (customer_pricing.py, 2026-12-12), in its order.

/** The four Flux tiers, in picker order. Mirrors FLUX_TIERS in server/flux-surface.ts (flux-models.test.ts pins them together). */
export const FLUX_TIER_IDS: readonly string[] = Object.freeze(["flux-auto", "flux-reasoning", "flux-standard", "flux-fast"]);

/** Every pinned model the router serves. */
export const FLUX_PINNED_MODELS: readonly string[] = Object.freeze([
  "flux-pinned-claude-opus-5-5", "flux-pinned-claude-sonnet-5-5", "flux-pinned-claude-sonnet-5", "flux-pinned-gpt-6-2-sol",
  "flux-pinned-gpt-6-1-sol", "flux-pinned-gpt-6-1-terra", "flux-pinned-gpt-6-sol", "flux-pinned-gpt-6-luna", "flux-pinned-grok-4-7",
  "flux-pinned-claude-opus", "flux-pinned-claude-opus-4-6", "flux-pinned-claude-sonnet", "flux-pinned-claude-haiku",
  "flux-pinned-claude-haiku-5-5", "flux-pinned-gpt-5", "flux-pinned-gpt-5-5", "flux-pinned-gpt-5-mini", "flux-pinned-gpt-5-nano",
  "flux-pinned-gpt-oss-120b", "flux-pinned-deepseek-flash", "flux-pinned-deepseek-v4", "flux-pinned-deepseek-v4-pro",
  "flux-pinned-deepseek-v4-flash", "flux-pinned-deepseek-v4-flash-vision-exp", "flux-pinned-deepseek-flash-turbo",
  "flux-pinned-deepseek-flash-max", "flux-pinned-gemini-3-1-pro", "flux-pinned-gemini-3-1-flash-lite", "flux-pinned-gemini-3-flash",
  "flux-pinned-grok-4", "flux-pinned-grok-4-3", "flux-pinned-grok-4-fast-reasoning", "flux-pinned-grok-4-fast-non-reasoning",
  "flux-pinned-kimi-k2-6", "flux-pinned-kimi-k2-5", "flux-pinned-qwen-plus", "flux-pinned-mistral-large", "flux-pinned-mistral-medium",
  "flux-pinned-mistral-small", "flux-pinned-codestral", "flux-pinned-nova-pro", "flux-pinned-nova-lite", "flux-pinned-sonar-pro",
  "flux-pinned-sonar-reasoning-pro", "flux-pinned-sonar", "flux-pinned-claude-opus-4-8", "flux-pinned-claude-opus-5",
  "flux-pinned-claude-fable-5", "flux-pinned-claude-fable-5-1", "flux-pinned-claude-fable-5-2", "flux-pinned-gemini-3-5-flash",
  "flux-pinned-gemini-3-6-flash", "flux-pinned-gemini-3-7-flash", "flux-pinned-gemini-3-8-flash", "flux-pinned-gemini-4-argon",
  "flux-pinned-gemini-4-carbon", "flux-pinned-gemini-4-hydrogen", "flux-pinned-gemini-4-neon", "flux-pinned-glm-5-2",
  "flux-pinned-glm-5-3", "flux-pinned-glm-5-3-flash", "flux-pinned-glm-5-3-flashx", "flux-pinned-qwen3-7-plus", "flux-pinned-glm-4-5-air",
  "flux-pinned-kimi-k2-7-code", "flux-pinned-kimi-k3-1", "flux-pinned-kimi-k3-1-highspeed", "flux-pinned-kimi-k3",
  "flux-pinned-gpt-5-6-sol", "flux-pinned-gpt-6-astra", "flux-pinned-gpt-6-2-astra", "flux-pinned-gpt-6-3-astra",
  "flux-pinned-gpt-5-6-terra", "flux-pinned-gpt-5-6-luna", "flux-pinned-grok-4-5", "flux-pinned-grok-4-6", "flux-pinned-qwen3-8-max",
  "flux-pinned-minimax-m4", "flux-pinned-glm-5-4", "flux-pinned-qwen4-max", "flux-pinned-deepseek-v4-1-flash", "flux-pinned-ergo-1-0",
  "flux-pinned-minimax-m3", "flux-pinned-minimax-m3-1-flash", "flux-pinned-qwen3-8-flash", "flux-pinned-gemini-3-5-flash-lite",
  "flux-pinned-minimax-m2-7", "flux-pinned-grok-4-20-reasoning", "flux-pinned-grok-4-20-non-reasoning", "flux-pinned-qwen3-max",
  "flux-pinned-qwen3-coder-plus", "flux-pinned-glm-5-1", "flux-pinned-kimi-k2-7-code-highspeed", "flux-pinned-devstral-medium",
]);

/** Tiers first, then the pins. */
export const FLUX_SHIPPED_MODELS: readonly string[] = Object.freeze([...FLUX_TIER_IDS, ...FLUX_PINNED_MODELS]);

const SHIPPED = new Set(FLUX_SHIPPED_MODELS);
/** One of the Flux models Murage ships (a tier or a pin), by its bare id. */
export function isShippedFluxModel(id: string | null | undefined): boolean {
  return typeof id === "string" && SHIPPED.has(id);
}
