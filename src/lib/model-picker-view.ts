// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the model picker says (1.0.28, version 4): the name, the status and the payer of each account, the order of its models,
// the search, and what is left of a plan. Pure and lazy with the dialog. Which model an account has, who pays and what runs it
// come from model-accounts.ts; a value nobody reported is left out, never guessed.
import { fluxModelId, FLUX_TIER_IDS } from "../../shared/flux-models";
import { classifyLocalHostname } from "../../shared/local-models";
import { modelPriceTier } from "../../shared/model-order";
import { serviceIdentity } from "../../shared/provider-service";
import type { ProviderIconPreset } from "../../shared/provider-icon";
import { localeCode } from "./i18n";
import { unverifiedSignInLine } from "./route-state";
import { routeFor, type AccountModel, type ModelAccount, type Payer } from "./model-accounts";
import { planRowFor, type PlanUsageRow, type PlanUsageWindowView } from "./plan-usage-view";
import { FLUX_ACCOUNT, isPlainChatGpt, type PickerModel } from "./provider-model-picker";
import { contextLabel, localRowNote, localToolsWarning, orderedPickerModels } from "./provider-model-picker-dialog";
import { sw } from "./settings-words";

/** A server that only has an address, and that address is this computer's. */
const isAddressHere = (name: string): boolean => /^[^\s/]+:\d+$/.test(name) && classifyLocalHostname(name.replace(/:\d+$/, "").replace(/^\[|\]$/g, "")) === "loopback";
/** The account as people call it: the name its engine or connection has, and ChatGPT for the one ChatGPT plan nobody named. A server
 *  nobody named or recognised is called what it is; its address stands in its status. */
export function accountName(account: ModelAccount): string {
  if (account.kind === "flux") return sw("picker.flux");
  if (account.kind === "local") return sw("picker.computer");
  if (account.kind === "through" && isAddressHere(account.name)) return sw("picker.server");
  if (isPlainChatGpt(account.engine, account.payer)) return sw("picker.chatgpt");
  return account.name || sw("picker.missing");
}
/** The name where a sentence says what the models are reached through. */
const ownName = (account: ModelAccount): string => account.kind === "through" && account.name || accountName(account);
const providerName = (account: ModelAccount): string =>
  serviceIdentity(account.connection ? { connection: { preset: account.connection.preset } } as never : undefined)?.name ?? ownName(account);

export const checkingSignIn = (account: ModelAccount) => account.payer === "unknown" && account.engine?.snapshot.authUnverified
  ? unverifiedSignInLine(account.engine.driverKind, account.name, account.engine.snapshot.signInAnswerIsLocalHint) : null;

export interface AccountStatus { text: string; short: string; /** Something the person can do about it: underlined. */ ask?: boolean; used?: boolean }
export function accountStatus(account: ModelAccount, options: { elsewhere: boolean; usedUntil?: number | null }): AccountStatus {
  const say = (key: string, short = key, extra: Partial<AccountStatus> = {}): AccountStatus => ({ text: sw(`picker.status.${key}`, { name: providerName(account) }), short: sw(`picker.status.${short}`, { name: providerName(account) }), ...extra });
  if (options.usedUntil !== undefined) {
    // Until when is said once, over that account's models.
    return { text: sw("picker.status.used"), short: sw("picker.status.used"), used: true };
  }
  switch (account.state) {
    case "not-connected": return say("notConnected");
    case "sign-in": return options.elsewhere ? say("signInElsewhere", "signInElsewhereShort") : say("signIn", "signIn", { ask: true });
    case "off": return say("off", "off", { ask: true });
  }
  const checking = checkingSignIn(account);
  if (checking) return { text: checking, short: checking };
  if (account.state === "not-working") return say("notWorking", "notWorking", { ask: true });
  switch (account.payer) {
    case "flux": return say("flux");
    case "subscription": return say("subscription", "subscriptionShort");
    case "key": return account.kind === "connection" ? say("key", "payShort") : say("perUse", "payShort");
    case "provider": return say("provider", "payShort");
    case "local": return say("local", "localShort");
    case "cloud": return say("cloud");
    // Where there is one line, the port tells two of them apart and leaves the name its room.
    case "through": return isAddressHere(account.name) ? { ...say("through"), short: account.name.slice(account.name.lastIndexOf(":")) } : account.name ? say("through") : say("unknown");
    default: return say("unknown");
  }
}
export const usedUpText = (until: number | null): string => until === null ? sw("picker.status.used") : sw("picker.status.usedUntil", { time: shortTime(until) });
/** Where the models of an account run and who pays, in one sentence under its name. */
export function accountAbout(account: ModelAccount): string {
  const name = account.payer === "key" ? providerName(account) : ownName(account);
  const key = account.payer === "key" && account.kind !== "connection" ? "perUse" : account.payer;
  return checkingSignIn(account) ?? (key === "flux" ? sw("picker.about.fluxPays") : sw(`picker.about.${key}`, { name }));
}
/** "Claude · your subscription": one search row's account and payer. */
export function paysLine(account: ModelAccount, payer: Payer): string {
  const name = ownName(account);
  if (payer === "through") return account.name ? sw("picker.status.through", { name }) : name;
  return payer === "unknown" ? name : `${name} · ${sw(`picker.pays.${payer}`)}`;
}
export function nextLine(account: ModelAccount, payer: Payer, model: string): string {
  const key = payer === "key" && account.kind !== "connection" ? "perUse" : payer;
  return sw("picker.next", { model, payer: sw(`picker.next.${key}`, { name: ownName(account) }) });
}

/** One model as a row draws it. */
export interface ModelRow { model: AccountModel; account: ModelAccount; route: PickerModel; label: string; older: boolean; favorite: boolean; chosen: boolean }
export interface RowSettings { favorites: readonly string[]; currentKey: string; runsOn?: string }
/** A search covers every account, and each keeps the engine the person chose for it. */
export interface SearchSettings extends Omit<RowSettings, "runsOn"> { runsOn?: (account: string) => string | undefined }

/** Every model of one account in the picker's order (provider-model-picker-dialog.ts orderedPickerModels), each on the way it would run. */
export function accountRows(account: ModelAccount, models: readonly AccountModel[], settings: RowSettings): ModelRow[] {
  const byKey = new Map<string, AccountModel>();
  const favorites: string[] = [];
  const rows = models.filter((model) => model.account === account.id).map((model) => {
    const way = routeFor(model, settings.runsOn, settings.currentKey);
    // The connection's own list knows more about a Flux model than an engine's catalog does (H145 A7).
    const listed = account.id === FLUX_ACCOUNT ? model.routes.find(({ selection }) => selection.connectionId) : undefined;
    const route = listed ? { ...way, contextWindow: way.contextWindow ?? listed.contextWindow, capabilities: { ...way.capabilities, ...listed.capabilities }, stale: listed.stale ?? way.stale } : way;
    byKey.set(route.key, model);
    if (model.routes.some(({ key }) => settings.favorites.includes(key))) favorites.push(route.key);
    return route;
  });
  return orderedPickerModels(rows, "", favorites, [], settings.currentKey).map((row) => ({
    model: byKey.get(row.key)!, account, route: row, label: modelLabel(row, account), older: row.older === true, favorite: favorites.includes(row.key), chosen: row.key === settings.currentKey,
  }));
}
/** Inside the Claude account every model is a Claude model, so the name says only what differs. A model on this computer has its
 *  server on the row's second line, so not in its name too. */
export function modelLabel(row: Pick<PickerModel, "label" | "localServer">, account: Pick<ModelAccount, "kind" | "engine">): string {
  if (row.localServer && row.label.endsWith(` · ${row.localServer}`)) return row.label.slice(0, -` · ${row.localServer}`.length);
  return account.kind === "engine" && account.engine?.driverKind === "claudeAgent" ? row.label.replace(/^Claude (?=\S)/, "") : row.label;
}
export const fluxTier = (row: ModelRow): "auto" | "fast" | "standard" | "reasoning" | undefined => {
  const id = fluxModelId(row.route.selection.model);
  return row.account.id === FLUX_ACCOUNT && id && FLUX_TIER_IDS.includes(id) ? id.slice("flux-".length) as "auto" : undefined;
};

/** The three marks of a price, from the five bands a published rate falls in. Nothing for a rate nobody published. */
export function costStep(row: PickerModel): 1 | 2 | 3 | undefined {
  const tier = modelPriceTier(row.pricing);
  return tier === undefined ? undefined : tier <= 2 ? 1 : tier === 3 ? 2 : 3;
}

/** The rows shown at once and the ones behind "More models" / "Older models". The chosen one and the kept ones are never folded. */
export function foldRows(rows: readonly ModelRow[], room: number, flux = false): { lead: ModelRow[]; more: ModelRow[]; older: ModelRow[] } {
  const lead: ModelRow[] = [], more: ModelRow[] = [], older: ModelRow[] = [];
  for (const row of rows) {
    if (row.chosen || row.favorite) lead.push(row);
    else if (row.older && !flux) older.push(row);
    else if (!row.older && lead.length < room) lead.push(row);
    else more.push(row);
  }
  return { lead, more, older };
}

/** What a local row says under its name: its server and what the tools test found. */
export function rowNote(row: PickerModel): { text: string; warning: string } {
  if (!row.localServer) return { text: "", warning: "" };
  return { text: [row.localServer, localRowNote(row), contextLabel(row.contextWindow)].filter(Boolean).join(" · "), warning: localToolsWarning(row) };
}

const sameModel = (label: string) => label.toLowerCase().replace(/^claude\s+/, "").replace(/[^a-z0-9]/g, "");
/** Every account at once. The same model in two accounts stays two rows. */
export function searchRows(query: string, accounts: readonly ModelAccount[], models: readonly AccountModel[], settings: SearchSettings): ModelRow[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const rows = accounts.flatMap((account) => accountRows(account, models, { ...settings, runsOn: settings.runsOn?.(account.id) }))
    .filter((row) => words.every((word) => `${row.label} ${row.route.label} ${row.route.selection.model} ${row.route.provider} ${row.route.group} ${accountName(row.account)}`.toLowerCase().includes(word)));
  // the same model's places stand together, newest first as its best place has it
  const first = new Map<string, number>();
  rows.forEach((row, index) => { const id = sameModel(row.label); if (!first.has(id)) first.set(id, index); });
  return rows.map((row, index) => ({ row, index })).sort((a, b) => Number(a.row.older) - Number(b.row.older) || first.get(sameModel(a.row.label))! - first.get(sameModel(b.row.label))! || a.index - b.index).map(({ row }) => row);
}
export function searchLine(rows: readonly ModelRow[]): string {
  if (!rows.length) return sw("picker.search.none");
  const places = new Map<string, number>();
  for (const row of rows) places.set(sameModel(row.label), (places.get(sameModel(row.label)) ?? 0) + 1);
  const count = places.size, one = count === 1;
  if (rows.length === count) return one ? sw("picker.search.one") : sw("picker.search.many", { count });
  if ([...places.values()].every((n) => n === 2)) return one ? sw("picker.search.oneTwice") : sw("picker.search.manyTwice", { count });
  return one ? sw("picker.search.onePlaces", { places: rows.length }) : sw("picker.search.places", { count, places: rows.length });
}
/** The Flux model with the same name, for "Use Flux credit" on a plan that is used up. */
export function sameModelOnFlux(models: readonly AccountModel[], current: AccountModel | undefined): AccountModel | undefined {
  if (!current) return undefined;
  const want = sameModel(current.routes[0]!.label);
  return models.find((model) => model.account === FLUX_ACCOUNT && sameModel(model.routes[0]!.label) === want);
}

/** "Thu 19:00", or with the date when it is more than six days away. */
export function shortTime(at: number, now = Date.now(), timeZone?: string): string {
  const far = at - now > 6 * 86_400_000;
  const day = new Intl.DateTimeFormat(localeCode(), { timeZone, weekday: "short", ...(far ? { day: "numeric", month: "short" } : {}) }).format(at);
  return `${day} ${new Intl.DateTimeFormat(localeCode(), { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at)}`;
}
export interface PlanLeft { left: number; label: string; resetsAt: number | null; checkedAt: number | null }
export interface AccountUsage { left?: PlanLeft; /** Set when the engine said the plan is used up: its reset time, or null when it gave none. */ usedUntil?: number | null }
/** What the engine itself reported for this account and still holds. Nothing reported, or too old: nothing at all. */
export function accountUsage(account: ModelAccount | undefined, report: readonly PlanUsageRow[], bot: { id: string } | undefined, now: number): AccountUsage {
  const signIn = account?.connection?.signIn;
  const until = signIn?.pausedUntil ?? signIn?.retryAt;
  if (until !== undefined && until > now) return { usedUntil: signIn?.pausedUntil ?? null };
  if (!account?.engine || account.payer !== "subscription") return {};
  const row = report.filter((entry) => entry.instanceId === account.engine!.instanceId && entry.status === "current" && (entry.freshUntil === null || now < entry.freshUntil) && planRowFor(entry, bot))
    .sort((a, b) => Number(b.bot !== null) - Number(a.bot !== null) || (b.checkedAt ?? 0) - (a.checkedAt ?? 0))[0];
  const windows = (row?.windows ?? []).filter((window) => window.resetsAt === null || now < window.resetsAt);
  const used = windows.filter((window) => window.limitReached).sort((a, b) => (b.resetsAt ?? Infinity) - (a.resetsAt ?? Infinity))[0];
  const tight = windows.filter((window) => window.usedPercent !== null).sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
  return {
    ...(tight ? { left: { left: Math.max(0, 100 - tight.usedPercent!), label: leftLabel(tight), resetsAt: tight.resetsAt, checkedAt: row!.checkedAt } } : {}),
    ...(used ? { usedUntil: used.resetsAt } : {}),
  };
}
function leftLabel(window: PlanUsageWindowView): string {
  const percent = Math.max(0, 100 - window.usedPercent!), s = window.windowSeconds;
  if (s === 7 * 86_400) return sw("picker.usage.week", { percent });
  // One day or one hour reads wrong as "of 1 days": then only what is left is said.
  if (s === 86_400 || s === 3_600) return sw("picker.usage.plan", { percent });
  if (s && s % 86_400 === 0) return sw("picker.usage.days", { percent, count: s / 86_400 });
  if (s && s % 3_600 === 0) return sw("picker.usage.hours", { percent, count: s / 3_600 });
  return sw("picker.usage.plan", { percent });
}

/** The maker's mark for a model, from its name. No mark known: the neutral one. Ollama is the program that serves a model, never
 *  its maker, and its name holds Meta's. */
export function makerOf(row: Pick<PickerModel, "selection" | "label">): ProviderIconPreset | undefined {
  const name = `${row.selection.model} ${row.label}`.toLowerCase().replaceAll("ollama", " ");
  const makers: [RegExp, ProviderIconPreset][] = [[/claude/, "anthropic"], [/gemini|gemma/, "google"], [/grok/, "xai"], [/deepseek/, "deepseek"], [/qwen/, "qwen"], [/kimi/, "moonshot"],
    [/mistral|codestral|devstral|ministral|magistral/, "mistral"], [/llama(?!cpp)/, "meta"], [/\bnova-/, "aws"], [/gpt|\bo[134]\b|codex/, "openai"]];
  return makers.find(([pattern]) => pattern.test(name))?.[1];
}
