// A bot's saved model can name an id its engine's own CLI no longer offers.
// Antigravity's CLI rejects any id outside its list (agy 1.4.3 dropped
// gemini-3.1-pro-high, which every 1.0.2 Antigravity bot had saved), so the
// turn would fail every time. Only engines whose CLI is verified to reject
// unlisted ids belong here (opencodeGo: its models are live from `opencode
// models`; cursorAgent: guard, cursor-agent rejects unlisted ids); engines that accept custom ids are never touched.
import { fluxOwnerPick } from "../shared/flux-models.ts";
import { titleCaseModelId } from "../shared/model-label.ts";
import { retiredAnthropicReplacement } from "../shared/retired-anthropic-models.ts";

const STRICT_LIST_ENGINES = new Set(["antigravityAgent", "antigravity", "opencodeGo", "cursorAgent"]);

const ENGINE_NAME: Record<string, string> = { antigravityAgent: "Antigravity", antigravity: "Antigravity", opencodeGo: "OpenCode", cursorAgent: "Cursor" };

export function staleModelReplacement(
  driverKind: string,
  saved: string | undefined,
  catalog: { default: string; options: ReadonlyArray<{ id: string }>; source?: "live" | "static" },
): string | null {
  // q1024-retiredmodels: a model Anthropic retired fails on every engine, whatever its list says; move to the replacement.
  const retired = retiredAnthropicReplacement(saved);
  if (retired) return retired;
  if (!STRICT_LIST_ENGINES.has(driverKind) || !saved) return null;
  // Only a successful live list in this process may judge a saved id gone: a
  // timed-out or failed probe falls back to a built-in list that knows nothing
  // of the person's custom providers.
  if (catalog.source !== "live") return null;
  if (!catalog.options.length || catalog.options.some((option) => option.id === saved)) return null;
  // OpenCode takes ids from any provider the person configured. An id whose
  // provider the live list does not mention at all is theirs, not retired.
  if (driverKind === "opencodeGo") {
    const prefix = saved.split("/")[0];
    if (!catalog.options.some((option) => option.id.split("/")[0] === prefix)) return null;
  }
  return catalog.default && catalog.default !== saved ? catalog.default : null;
}

/** A Flux pin as a person reads it: "flux-pinned-kimi-k2-6" is "Kimi K2.6". */
const pinName = (id: string) => titleCaseModelId(id.replace(/^.*flux-pinned-/, "").replace(/(\d)-(?=\d)/g, "$1."));
/** Flux refused a model it has ended (410 model_retired): the successor by name, for the owner to pick. Nothing is switched for them. */
export function endedModelLine(id: string | undefined, who = "this bot"): string {
  const pick = fluxOwnerPick(id);
  return pick ? `Flux no longer offers ${pinName(id!)}. Pick ${pinName(pick)} or another model for ${who}; the price may differ.`
    : `Flux no longer offers this model. Pick a different model for ${who}.`;
}

export function staleModelNotice(driverKind: string, old: string, next: string): string {
  if (retiredAnthropicReplacement(old)) return `Anthropic retired ${old}; this bot now uses ${next}. Change it in Settings if you prefer another model.`;
  return `${ENGINE_NAME[driverKind] ?? "This engine"} no longer offers ${old}; this bot now uses ${next}. Change it in Settings if you prefer another model.`;
}


/** Models their makers end around the turn of 2026 (READ-r949): every Kimi K2, Codestral and Devstral Medium, behind any vendor path. */
const ENDING_AT_MAKER = /(?:^|\/)(?:kimi-k2(?![\w])|codestral(?!-(?:embed|mamba))|devstral-medium)/i;
/** The model Murage takes from an own-key list when it picks by itself: the first usable one that is not ending at its maker. */
export function firstOwnKeyModel(ids: readonly string[], usable: (id: string) => boolean): string | undefined {
  return ids.find((id) => !ENDING_AT_MAKER.test(id) && usable(id));
}
