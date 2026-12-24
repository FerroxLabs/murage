// Anthropic models that the Claude API no longer serves, and the current model
// that replaces each. Source: Anthropic's model deprecations list (Claude API
// docs, checked 2026-12-01). Claude Sonnet 4.5 retired 2026-11-30; Claude Opus
// 4.1 on 2026-08-05; the rest earlier. A request naming one of these fails, so
// no picker offers them and a bot saved on one moves to its replacement.
//
// Only Anthropic's own ids are matched: bare (`claude-sonnet-4-5-20250929`) and
// gateway ids under `anthropic/` (`anthropic/claude-sonnet-4.5`; a bare dotted id is another provider's). Amazon Bedrock
// (`anthropic.`, `us.anthropic.`) and Google Vertex (`@`) keep their own
// retirement schedules, and `custom:`/host-prefixed ids are the person's own
// providers, so those are never touched.
import { isRetiredFluxModel } from "./flux-models.ts";

const RETIRED_FAMILIES: Readonly<Record<string, string>> = {
  "claude-sonnet-4-5": "claude-sonnet-5-5",
  "claude-opus-4-1": "claude-opus-5-5",
  "claude-sonnet-4": "claude-sonnet-5-5",
  "claude-sonnet-4-0": "claude-sonnet-5-5",
  "claude-opus-4": "claude-opus-5-5",
  "claude-opus-4-0": "claude-opus-5-5",
  "claude-3-7-sonnet": "claude-sonnet-5-5",
  "claude-3-5-sonnet": "claude-sonnet-5-5",
  "claude-3-sonnet": "claude-sonnet-5-5",
  "claude-3-opus": "claude-opus-5-5",
  "claude-3-5-haiku": "claude-haiku-5-5",
  "claude-3-haiku": "claude-haiku-5-5",
  "claude-2": "claude-sonnet-5-5",
  "claude-2-0": "claude-sonnet-5-5",
  "claude-2-1": "claude-sonnet-5-5",
  "claude-instant-1": "claude-haiku-5-5",
  "claude-instant-1-2": "claude-haiku-5-5",
};

const GATEWAY_PREFIX = "anthropic/";

/** The current model for a retired Anthropic id, in the same form (gateway
 *  prefix, dotted version) as the saved id; null for anything still served or
 *  not Anthropic's own id. */
export function retiredAnthropicReplacement(id: string | undefined | null): string | null {
  if (typeof id !== "string") return null;
  const raw = id.trim();
  const lower = raw.toLowerCase();
  const prefixed = lower.startsWith(GATEWAY_PREFIX);
  const bare = prefixed ? lower.slice(GATEWAY_PREFIX.length) : lower;
  if (!bare.startsWith("claude-")) return null;
  const dotted = /\d\.\d/.test(bare);
  // Anthropic's own API ids are dashed since Claude 3; a bare dotted id (`claude-sonnet-4.5`) is another provider's name for the model
  // (Copilot, Kiro on Bedrock) on that provider's own schedule, so only the gateway form under `anthropic/` is matched dotted. The legacy
  // ids Anthropic itself served dotted (`claude-2.0`, `claude-2.1`, `claude-instant-1.2`) stay matched.
  if (dotted && !prefixed && !/^claude-(?:2|instant-1)\.\d/.test(bare)) return null;
  const family = bare
    .replace(/\./g, "-")
    .replace(/-(thinking|latest)$/, "")
    .replace(/-\d{8}$/, "");
  const next = RETIRED_FAMILIES[family];
  if (!next) return null;
  const shaped = prefixed && dotted ? next.replace(/-(\d+)-(\d+)$/, "-$1.$2") : next;
  return prefixed ? `${raw.slice(0, GATEWAY_PREFIX.length)}${shaped}` : shaped;
}

export function isRetiredAnthropicModel(id: string | undefined | null): boolean {
  return retiredAnthropicReplacement(id) !== null;
}

/** A catalog with every retired Anthropic id and retiring Flux pin left out; a retired
 *  default becomes its replacement when the list has it, else the first option. */
export function withoutRetiredModels<C extends { default: string; options: ReadonlyArray<{ id: string }> }>(catalog: C): C {
  const options = catalog.options.filter((option) => !isRetiredAnthropicModel(option.id) && !isRetiredFluxModel(option.id));
  const replacement = retiredAnthropicReplacement(catalog.default);
  const gone = replacement !== null || isRetiredFluxModel(catalog.default);
  if (options.length === catalog.options.length && !gone) return catalog;
  const fallback = replacement !== null && options.some((option) => option.id === replacement) ? replacement : options[0]?.id ?? "";
  return { ...catalog, options, default: gone ? fallback : catalog.default };
}
