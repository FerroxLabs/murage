// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The model picker's dialog-side rules (1.0.19, SETTINGS-ENGINES-1019 slice P):
// the order and zone ladder, what a price says, an engine family's header, and what a local row says. Only the dialog draws them, so they load
// with ModelPickerDialog.tsx on the first open; the chip's own rules (rows,
// keys, its label and title) stay in provider-model-picker.ts with the first
// paint (first-paint.test.ts).
import type { ProviderModel } from "../../shared/provider-connections.ts";
import { PRICE_BANDS, modelPriceTier, orderModels } from "../../shared/model-order.ts";
import { fluxRoutePriceLabel, modelMetadataReady, modelMetadataUpdatedAt } from "./model-metadata.ts";
import { contextK, type PickerEngine, type PickerModel } from "./provider-model-picker.ts";
export { PRICE_BANDS };
/** The second line of a local row. The server's name stands before it
 *  (model-picker-view.ts rowNote); this says what the tool test found — the thing that decides whether
 *  the pick will work for an agent. A failed test is left to the warning. */
export function localRowNote(row: PickerModel): string {
  if (!row.localServer) return "";
  if (row.localTools === "pass") return "Tools work";
  if (row.localTools === "partial") return "Tools work, with gaps";
  if (row.localTools === "failed") return "";
  return "Not tested yet";
}
/** The picker's warning marker, in plain words. Empty when there is nothing to
 *  warn about — an untested model is not accused of anything. */
export function localToolsWarning(row: PickerModel): string {
  // openai-compat lists every local model and still sends it tools, so a
  // failed test there says what still works rather than warning the row off.
  if (row.localTools === "failed") return row.anyModel ? "Tools test failed: this model still chats here, and tools may not work" : "Tools test failed: chat only, not usable for bot work";
  if (row.localTools === "partial") return "Tools test passed with gaps. See Settings → Models";
  return "";
}
/** Is this row served by Flux Router — either one of Murage's own `flux-*`
 *  routes on an engine, or any model reached through a Flux connection? Both
 *  spellings matter: `claude-opus-5` bought through Flux is a Flux row even
 *  though its id names Anthropic. */
export function isFluxRouterRow(row: Pick<PickerModel, "selection"|"provider">): boolean {
  return row.provider === "flux" || /^(?:flux::)?flux-/.test(row.selection.model);
}
/** The four Flux Router tiers, cheapest first. Auto routes across the other
 *  three per turn, so it leads; the rest follow in price order so the list
 *  reads as a ladder rather than an alphabet. */
export const FLUX_TIER_ORDER = Object.freeze(["flux-auto", "flux-fast", "flux-standard", "flux-reasoning"] as const);
function fluxTierIndex(row: Pick<PickerModel, "selection">): number {
  return (FLUX_TIER_ORDER as readonly string[]).indexOf(row.selection.model.replace(/^flux::/, ""));
}
export function isFluxTierRow(row: Pick<PickerModel, "selection">): boolean { return fluxTierIndex(row) >= 0; }
/** A Flux row that is not one of the four tiers: the pinned routes, and any
 *  model bought through a Flux connection under its own name. */
export function isFluxPinnedRow(row: Pick<PickerModel, "selection"|"provider">): boolean { return isFluxRouterRow(row) && !isFluxTierRow(row); }
const ENGINE_MODELS_GROUP = "Engine models";
function isNativeEngineRow(row: PickerModel): boolean { return !row.selection.connectionId && row.group === ENGINE_MODELS_GROUP && !isFluxRouterRow(row); }
/** The picker's order. Flux Router leads every model list:
 *
 *   0  Flux Router tiers         Auto, Fast, Standard, Reasoning — in that
 *                                order, not alphabetically
 *   1  the user's favourites     a deliberate choice stays near the top; a
 *                                starred tier stays with the tiers
 *   2  the engine's own models   what this engine runs natively
 *   3  local and custom models   still the engine's own, grouped by kind
 *   4  Flux pinned models        specific models routed through Flux
 *   5  every other provider      grouped by connection
 *
 *  Within a rank: the shared current-family/price/version rule; unpriced live lists keep vendor order.
 *
 *  A tier the engine already offers natively is also listed by a Flux Router
 *  connection; that second copy is hidden, and its catalog metadata moves
 *  onto the row that stays. The copy the user actually has selected is
 *  never hidden, so their checkmark cannot vanish.
 *
 *  Only when there is a single Flux connection. The native row bills the one
 *  Flux key Murage hands the engine, so with one connection both rows are the
 *  same model on the same account. A second Flux connection may hold a
 *  different account, and its tiers are then a real choice, not a copy. */
export function orderedPickerModels(rows: readonly PickerModel[], query: string, favorites: readonly string[], _recent: readonly string[], selectedKey?: string): PickerModel[] {
  const words=query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const nativeTiers=new Map<number,PickerModel>();
  const fluxConnections=new Set(rows.filter(row=>row.provider==="flux"&&row.selection.connectionId).map(row=>row.selection.connectionId));
  if(fluxConnections.size<=1)for(const row of rows){const tier=fluxTierIndex(row);if(tier>=0&&!row.selection.connectionId&&!nativeTiers.has(tier))nativeTiers.set(tier,row);}
  const catalogFor=new Map<string,PickerModel>();
  const kept=rows.filter(row=>{
    // Only the Flux connection's copy is the tier the native row bills; another provider's same id is a different model.
    const tier=fluxTierIndex(row),native=tier>=0&&row.selection.connectionId&&row.provider==="flux"?nativeTiers.get(tier):undefined;
    if(!native||row.key===selectedKey)return true;
    if(!catalogFor.has(native.key))catalogFor.set(native.key,row);
    return false;
  }).map(row=>{
    const catalog=catalogFor.get(row.key);
    return catalog ? { ...row, contextWindow: row.contextWindow ?? catalog.contextWindow,
      capabilities: { ...row.capabilities, ...catalog.capabilities }, stale: catalog.stale ?? row.stale } : row;
  });
  const rank=(r:PickerModel)=>isFluxTierRow(r)?0:favorites.includes(r.key)?1:isNativeEngineRow(r)?2:!r.selection.connectionId&&!isFluxRouterRow(r)?3:isFluxPinnedRow(r)?4:5;
  const ordered = orderModels(kept.map(row => ({
    id: row.selection.model, label: row.label, pricing: row.pricing, row,
    group: isFluxTierRow(row) ? `Flux tier ${fluxTierIndex(row)} account ${row.selection.connectionId ?? "native"}` : `${rank(row)}:${pickerZone(row, favorites, [])}`,
    familyScope: pickerZone(row, [], []),
    groupRank: rank(row) === 0 ? fluxTierIndex(row) : rank(row) + 10,
    // Native pinned routes use the sole Flux account. With multiple accounts,
    // each route is a real billing choice, including inside Favorites.
    identity: JSON.stringify([row.selection.instanceId, row.selection.connectionId ?? (isFluxPinnedRow(row) && fluxConnections.size === 1 ? [...fluxConnections][0] : null), row.selection.model]),
    identityLabel: row.selection.connectionId ? row.group : row.provider,
    ...(isFluxTierRow(row) ? { preserveOrder: true, identity: row.key } : {}),
    selected: row.key === selectedKey,
  })));
  return ordered.map(({ row, label, older }) => ({ ...row, label, older })).filter(row =>
    words.every(word => `${row.label} ${row.selection.model} ${row.group} ${row.provider}`.toLowerCase().includes(word)));

}
export function engineFamilies<T extends PickerEngine>(instances: readonly T[]): Array<{ primary: T; members: T[] }> {
  const groups=new Map<string,T[]>(),seen=new Set<string>();
  for(const instance of instances){if(seen.has(instance.instanceId))continue;seen.add(instance.instanceId);const key=instance.driverKind;const group=groups.get(key)??[];group.push(instance);groups.set(key,group);}
  return [...groups.values()].map(members=>({primary:members.find(i=>i.instanceId===i.driverKind.replace(/Agent$/,""))??members.find(i=>i.enabled!==false&&i.snapshot.state==="available")??members[0]!,members}));
}
/** The heading one model row is drawn under, as an ordered ladder rather than
 *  a ternary chain — because it has to stay in step with the rank ladder in
 *  `orderedPickerModels`, and a chain buried in JSX is the shape that let them
 *  drift. A row matched by no zone falls back to its own group name.
 *
 *  The two ladders are a pair: `orderedPickerModels` decides the ORDER, this
 *  decides the HEADING over each run. If a rank exists with no zone of its
 *  own, its rows fall through to `row.group`, another rank's rows further down
 *  carry that same group, and the list prints one heading twice with a
 *  different heading between them — a name drawn twice, which is the whole
 *  reason this lane exists. the ladders' order is pinned in provider-model-picker.test.ts.
 *
 *  Lives here, at the end of the file rather than beside `orderedPickerModels`,
 *  so this lane's additions stay clear of the concurrent metadata lane's hunks. */
export interface PickerZone { name: string; match: (row: PickerModel, favorites: readonly string[], recent: readonly string[]) => boolean }
export const PICKER_ZONES: readonly PickerZone[] = Object.freeze([
  // Mirrors the rank ladder in orderedPickerModels, rank for rank. Ranks 2, 3
  // and 5 are headed by their own group name (the engine's models, local or
  // custom models, each connection), so they need no zone here.
  { name: "Flux Router", match: row => isFluxTierRow(row) },
  { name: "Favorites", match: (row, favorites) => favorites.includes(row.key) },
  { name: "Flux pinned models", match: row => isFluxPinnedRow(row) },
]);
export function pickerZone(row: PickerModel, favorites: readonly string[], recent: readonly string[]): string {
  return PICKER_ZONES.find(zone => zone.match(row, favorites, recent))?.name ?? row.group;
}
/** The one rule, for every surface that draws engine families: a family header
 *  is the family's name only when it groups more than one connection, and the
 *  empty string otherwise. `engineFamilies` picks `primary` out of `members`,
 *  so for a family of one the header and its only row are the same string and
 *  drawing both just prints the engine's name twice. */
export function engineFamilyHeader<T extends PickerEngine>(primary: T, members: readonly T[]): string {
  return members.length>1?primary.displayName:"";
}

/** Dollars per million OUTPUT tokens, and the band each range earns.
 *
 *  Five tiers, not the three this shipped with (Sean, 2026-09-18). The old
 *  `<5 / <25 / else` collapsed Claude Sonnet, Opus and Fable into one "$$$",
 *  which is the distinction the band exists to draw: the scale has to run from
 *  "cheap" to "frontier-ridiculous", and the frontier has moved.
 *
 *  Output price is the metric because it is the one that tracks the frontier —
 *  input prices sit within a factor of a few of each other across the whole
 *  market, output prices span three orders of magnitude.
 *
 *  Verified against the bundled snapshot (src/lib/price-band.test.ts walks
 *  every priced model): DeepSeek V4 Flash 0.60 → $ · Claude Haiku 4.5 5 → $$ ·
 *  Grok 4.6 6 → $$ · Claude Sonnet 5 10 → $$$ · Claude Sonnet 4.6 15 → $$$ ·
 *  Claude Opus 5 25 → $$$$ · Claude Fable 5.1 50 → $$$$$ · o1-pro 600 → $$$$$. */
/** What a row says when no published rate could be resolved for it. An honest
 *  and expected answer (Sean, 2026-09-18: "if we don't know a price, it's
 *  unknown") — but it must not be mistaken for the cheap end of the scale, so
 *  it is a word rather than a symbol, and `isPriceUnknown` lets the row style
 *  it as the absence it is instead of as a band. */
export const PRICE_UNKNOWN = "Price unavailable";
export function priceBand(price: ProviderModel["pricing"]): string { const tier=modelPriceTier(price); return tier===undefined?PRICE_UNKNOWN:PRICE_BANDS[tier-1]!.band; }
/** Is this row's price cell the unknown state rather than a band or a range?
 *  For the picker to draw it differently — muted, not $-coloured. */
export function isPriceUnknown(row: Pick<PickerModel, "selection"|"pricing">): boolean { return modelPriceLabel(row)===PRICE_UNKNOWN; }
/** Is this row's band still on its way? The bundled snapshot arrives after the
 *  first paint (1.0.18), and until then a row with no live price and no Flux
 *  band is not known to be unknown: the picker draws a placeholder, never
 *  "Price unavailable", and fills the band when the snapshot lands. */
export function isPricePending(row: Pick<PickerModel, "selection"|"pricing">): boolean { return !row.pricing&&!fluxRoutePriceLabel(row.selection.model)&&!modelMetadataReady(); }
/** Published rates move constantly and a band is a snapshot of one day's
 *  prices, so the picker says so ONCE, under the list — not as a disclaimer
 *  on every row. Dated from the snapshot itself so it cannot quietly go
 *  stale. */
export function priceBandNote(updatedAt: number = modelMetadataUpdatedAt()): string {
  if(!Number.isFinite(updatedAt))return "Bands are approximate, from published rates";
  const when=new Date(updatedAt).toLocaleString(undefined,{month:"long",year:"numeric",timeZone:"UTC"});
  return `Bands are approximate, from published rates, ${when}`;
}
/** "$1 ≈ 20K output tokens" — the band in a unit anybody already owns an
 *  intuition for. Tooltip only: it is an arithmetic restatement of the exact
 *  rate that is already there, not a new claim, and it is rounded hard
 *  (two significant figures) so it never implies precision the published rate
 *  does not have. */
export function dollarOfTokens(price: ProviderModel["pricing"]): string {
  const n=price?.outputPerMillion;
  if(typeof n!=="number"||!Number.isFinite(n)||n<=0)return "";
  // Two significant figures, then the unit. "$1 ≈ 1.7K" and "$1 ≈ 20K" both
  // say as much as a published rate can support; "$1 ≈ 1,666.67" would be
  // arithmetic theatre on a number that changes without notice.
  const tokens=1_000_000/n;
  const magnitude=10**(Math.floor(Math.log10(tokens))-1);
  const rounded=Math.round(tokens/magnitude)*magnitude;
  const scale=rounded>=1_000_000?[1_000_000,"M"] as const:rounded>=1000?[1000,"K"] as const:[1,""] as const;
  const value=rounded/scale[0];
  return `$1 ≈ ${value<10&&!Number.isInteger(value)?value.toFixed(1):String(Math.round(value))}${scale[1]} output tokens`;
}
/** What one row's price cell says — the coarse band and nothing more (Sean,
 *  2026-09-18: no per-million figures and no per-task estimate in the row).
 *  The exact input/output numbers stay in the row's tooltip, which is what
 *  keeps the band honest: anyone can see the real figure behind it.
 *
 *  A Flux route is the one row a single band cannot describe: `flux-auto`
 *  dispatches across tiers, so it reads as their span ("$–$$$"). See
 *  FLUX_TIER_BANDS in ./model-metadata.ts for where those four bands come
 *  from and why they are labelled differently from every other number here.
 *  `flux-pinned-*` is NOT a route: it names one model, resolves through the
 *  snapshot, and gets a real band. */
export function modelPriceLabel(row: Pick<PickerModel, "selection"|"pricing">): string {
  return fluxRoutePriceLabel(row.selection.model) || priceBand(row.pricing);
}
export function contextLabel(value: unknown): string { if(typeof value!=="number"||!Number.isFinite(value)||value<=0)return "";return `${contextK(value)} context`; }
