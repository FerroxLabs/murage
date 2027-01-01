// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The AI accounts as the redrawn Settings pages show them (settings-page-2 DESIGN.md sections 2, 6 and 8): one row for each
// account the owner pays with, how it stands, who pays, and which bots have it as their usual model. Built only from what
// the app already knows: the engine list and routeState, the saved connections, the Flux connection and the local servers.
// A fact nobody reported is left out. Pure, so the whole table is a test.
import type { FluxConnectionStatus } from "../../shared/flux-connection.ts";
import { usableChatModel, accountOf } from "./provider-model-picker";
import { isFluxRouterRow } from "./provider-model-picker-dialog";
import { localPickerModel, normalizeLocalServerAddress, type LocalServerView } from "../../shared/local-models.ts";
import type { PublicProviderConnection, SignInPreset } from "../../shared/provider-connections.ts";
import { localeCode, t } from "./i18n";
import { isNetworkOnly, routeState, type RouteConnection, type RouteCredit, type RouteFixAction, type RouteState } from "./route-state";
import { sw } from "./settings-words";
import type { InstanceInfo, ModelSelection } from "@/state/store";

export interface AccountBot { name: string; modelSelection: ModelSelection }
export interface AccountFacts {
  instances: readonly InstanceInfo[];
  /** undefined: not read yet. null: could not be read. */
  connections: readonly PublicProviderConnection[] | null | undefined;
  flux: FluxConnectionStatus | null | undefined;
  servers: readonly LocalServerView[] | null | undefined;
  credit: RouteCredit | null;
  /** What an engine without a key of its own runs on (settings/use-models-key.ts). */
  routeConnection?: (instance: InstanceInfo) => RouteConnection | null;
  /** Only bots Settings may show (settings-shell-bots.ts browsableBots). */
  bots: readonly AccountBot[];
  now?: number;
}
export type AccountPayer = "flux" | "subscription" | "key";
export type AccountFix = RouteFixAction | "connect" | "open";
export interface SettingsAccount {
  id: string;
  name: string;
  mark: { kind: "flux" } | { kind: "computer" } | { kind: "engine"; instance: InstanceInfo } | { kind: "preset"; preset: PublicProviderConnection["preset"] };
  ready: boolean;
  line: string;
  payer: AccountPayer | null;
  /** The bots whose usual model is on this account. A chat may use another one, so nothing here says a bot cannot answer. */
  bots: string[];
  fix: { action: AccountFix; label: string; name: string } | null;
  /** It is not working and a bot has it as its usual model. */
  needsYou: boolean;
  engines: InstanceInfo[];
  connections: PublicProviderConnection[];
  /** Signing in is the browser flow Murage starts itself (ChatGPT, Grok). */
  signIn: SignInPreset | null;
  /** A server can forward a request, so its origin says nothing about where the model runs. */
  serverOrigins?: ReadonlyMap<string, string>;
}

/** An engine that is somewhere on this computer: EnginesSettings lists the others under "More engines". */
const isHere = (instance: InstanceInfo): boolean =>
  instance.snapshot.state === "available" || instance.snapshot.authUnverified === true || instance.snapshot.setupAction === "repair" || Boolean(instance.cli) || Boolean(instance.snapshot.version);
const PLAN_NAME: Record<SignInPreset, string> = { chatgpt: "ChatGPT", supergrok: "Grok" };
const isPlan = (preset: string): preset is SignInPreset => preset === "chatgpt" || preset === "supergrok";
const connectionRow = ({ preset, id }: PublicProviderConnection) =>
  preset === "flux" ? "flux" : `${isPlan(preset) ? "plan" : "key"}:${id}`;

/** The row a bot's usual model is on, or null when what is saved does not say who pays. */
export function accountOfBot(saved: ModelSelection, instances: readonly InstanceInfo[], connections: readonly PublicProviderConnection[]): string | null {
  // A bot can have an engine and no model saved yet.
  const selection = { ...saved, model: saved.model ?? "" };
  if (selection.connectionId) {
    if (accountOf(selection, undefined, connections) === "flux") return "flux";
    const connection = connections.find((each) => each.id === selection.connectionId);
    return connection ? connectionRow(connection) : null;
  }
  if (localPickerModel(selection.model)) return "computer";
  const engine = instances.find((each) => each.instanceId === selection.instanceId);
  if (!engine) return null;
  const option = engine.models.options.find((each) => each.id === selection.model);
  if (isFluxRouterRow({ selection, provider: option?.provider ?? "" }) || /^flux(::|\/)/.test(selection.model)) return "flux";
  if (option?.custom) return null;
  // Fuigo's own list is Flux; a name with a provider in front runs on another sign-in, and nothing says whose.
  if (engine.driverKind === "fuigoAgent") return selection.model.includes("/") ? null : "flux";
  return `engine:${engine.instanceId}`;
}

interface Standing { ready: boolean; line: string; fix: SettingsAccount["fix"]; used: boolean; }
const signInFix = (name: string): NonNullable<SettingsAccount["fix"]> => ({ action: "signIn", label: sw("settings.route.fix.signIn"), name: sw("settings.route.fixName.signIn", { engine: name }) });
const openFix = (name: string): NonNullable<SettingsAccount["fix"]> => ({ action: "open", label: sw("settings.models.open"), name: sw("settings.models.openName", { name }) });
export const accountCount = (key: "usedBy" | "accounts" | "ready" | "otherReady", n: number): string => sw(`settings.models.${key}${n === 1 ? "1" : ""}`, { n });

/** A pending check can leave a route selectable without proving the account ready. */
const fromRoute = (route: RouteState, used: boolean, ready: string): Standing =>
  ({ ready: route.selectable && route.state !== "checking" && route.state !== "renew" && route.state !== "noKey" && route.state !== "keyProblem", line: route.state === "ready" ? ready : route.line, fix: route.fix, used });

function fluxRow(facts: AccountFacts, bots: string[]): SettingsAccount {
  const { flux } = facts;
  const name = "Flux Router";
  const row = (part: Pick<SettingsAccount, "ready" | "line" | "fix">, payer: AccountPayer | null = null): SettingsAccount =>
    ({ id: "flux", name, mark: { kind: "flux" }, payer, bots, needsYou: !part.ready && Boolean(part.fix) && bots.length > 0, engines: [], connections: [], signIn: null, ...part });
  if (flux === undefined) return row({ ready: false, line: sw("settings.models.checking"), fix: null });
  if (flux === null) return row({ ready: false, line: sw("settings.models.unread"), fix: null });
  if (flux.conflict || (!flux.configured && flux.choices.length > 0)) return row({ ready: false, line: sw("settings.models.fluxChoose"), fix: openFix(name) });
  if (!flux.configured) return row({ ready: false, line: sw("settings.models.notConnected"), fix: { action: "connect", label: sw("settings.models.connect"), name: sw("settings.models.connectName", { name }) } });
  const route = routeState(null, { instanceId: "flux", displayName: name, driverKind: "fuigoAgent", snapshot: { state: "available", authenticated: true } }, { kind: "flux" }, facts.credit, facts.now);
  const part = fromRoute(route, bots.length > 0, "");
  const connected = route.state === "ready" || route.state === "creditUnknown";
  return row({ ready: part.ready, line: connected ? sw("settings.models.fluxReady") : part.line, fix: part.fix ?? (part.ready ? null : openFix(name)) }, "flux");
}

function connectionStanding(connection: PublicProviderConnection, name: string, used: boolean, now: number): Standing {
  const plan = connection.signIn;
  if (connection.keyRejected) return { ready: false, line: sw("settings.ai.refused"), fix: openFix(name), used };
  if (plan?.state === "needs-sign-in") return { ready: false, line: sw("settings.route.signIn", { engine: name }), fix: signInFix(name), used };
  if (!connection.enabled) return { ready: false, line: sw("settings.route.off", { engine: name }), fix: openFix(name), used };
  // A plan at its limit comes back by itself: said, and nothing asked of the owner.
  if (plan?.pausedUntil && plan.pausedUntil > now) return { ready: false, line: t("modelSignIn.paused", { time: new Date(plan.pausedUntil).toLocaleString(localeCode()) }), fix: null, used };
  if (connection.state === "needs-attention") return { ready: false, line: connection.catalog.error?.message || sw("settings.models.problem"), fix: openFix(name), used };
  if (isPlan(connection.preset) && !connection.catalog.models.some(usableChatModel))
    return { ready: false, line: t(connection.state === "saved" ? "modelSignIn.rowNotFetched" : "modelPicker.catalogUnavailable"), fix: openFix(name), used };
  return { ready: true, line: `${sw("settings.route.ready.plain")} · ${sw(`settings.models.pays.${plan ? "subscription" : "key"}`)}`, fix: null, used };
}

/** One row for each account: Flux, what works, model servers, then what does not. */
export function settingsAccounts(facts: AccountFacts): SettingsAccount[] {
  const now = facts.now ?? Date.now();
  const connections = facts.connections ?? [];
  const using = new Map<string, string[]>();
  for (const bot of facts.bots) {
    const id = accountOfBot(bot.modelSelection, facts.instances, connections);
    if (id) using.set(id, [...(using.get(id) ?? []), bot.name]);
  }
  const bots = (id: string) => using.get(id) ?? [];
  const rows: SettingsAccount[] = [];
  for (const engine of facts.instances) {
    const id = `engine:${engine.instanceId}`;
    const used = bots(id).length > 0;
    if (engine.driverKind === "fuigoAgent" || (!isHere(engine) && !used)) continue;
    const name = engine.displayName === "Codex" && engine.driverKind === "codex" && engine.snapshot.billing !== "metered"
      && !connections.some((each) => each.preset === "chatgpt" && each.configured) ? PLAN_NAME.chatgpt : engine.displayName;
    const connection = facts.routeConnection?.(engine);
    const billing = engine.snapshot.billing;
    // Compatible engines also report metered when only a keyless server is available.
    const payer = connection?.kind === "key" || (billing === "metered" && !isNetworkOnly(engine)) ? "key" : billing === "subscription" ? "subscription" : null;
    const route = routeState(null, { ...engine, displayName: name }, connection, facts.credit, now);
    const ready = [sw("settings.route.ready.plain"), payer && sw(`settings.models.pays.${payer}`)].filter(Boolean).join(" · ");
    const part = fromRoute(route, used, ready);
    rows.push({ id, name, mark: { kind: "engine", instance: engine }, payer, bots: bots(id), engines: [engine], connections: [], signIn: null,
      ready: part.ready, line: route.state === "signIn" ? sw("settings.route.signIn", { engine: name }) : part.line,
      fix: part.fix, needsYou: !part.ready && used && part.fix !== null });
  }
  for (const connection of connections) {
    const { preset } = connection;
    if (preset === "flux" || !connection.configured) continue;
    const id = connectionRow(connection);
    const name = isPlan(preset) ? PLAN_NAME[preset] : connection.label;
    const part = connectionStanding(connection, name, bots(id).length > 0, now);
    rows.push({ id, name, mark: { kind: "preset", preset }, payer: isPlan(preset) ? "subscription" : "key", bots: bots(id), engines: [], connections: [connection], signIn: isPlan(preset) && part.fix?.action === "signIn" ? preset : null,
      ready: part.ready, line: part.line, fix: part.fix, needsYou: !part.ready && part.used && part.fix !== null });
  }
  const { servers } = facts;
  const running = servers?.filter((server) => server.status === "running") ?? [];
  const selected = facts.bots.flatMap(({ modelSelection }) => {
    const local = !modelSelection.connectionId && localPickerModel(modelSelection.model ?? "");
    return local ? [{ host: local.host, id: modelSelection.model }] : [];
  });
  const serverOrigins = new Map<string, string>();
  for (const server of servers ?? []) {
    if (selected.length && !selected.some(({ host }) => host === server.id)) continue;
    const address = normalizeLocalServerAddress(server.address);
    if (address.ok) serverOrigins.set(server.id, address.origin);
  }
  const ready = running.length > 0 && selected.every(({ host, id }) =>
    running.some((server) => server.id === host && server.models.some((model) => model.id === id)));
  const computer: SettingsAccount = {
    id: "computer", name: [...new Set(serverOrigins.values())].join(" · ") || t("settings.l1.card.models.local-servers"),
    mark: { kind: "computer" }, payer: null, bots: bots("computer"), engines: [], connections: [], signIn: null, needsYou: false, fix: null,
    ready, serverOrigins,
    line: servers === undefined ? sw("settings.models.checking") : servers === null ? sw("settings.models.unread")
      : ready ? sw("settings.route.ready.plain")
        : sw(running.length ? "settings.models.unread" : servers.length ? "settings.models.serversSilent" : "settings.models.serversNone"),
  };
  return [fluxRow(facts, bots("flux")), ...rows.filter((row) => row.ready), ...(computer.ready ? [computer] : []), ...rows.filter((row) => !row.ready), ...(computer.ready ? [] : [computer])];
}

/** Nothing about the accounts the bots use is open: each is ready, and none runs on a connection that was removed. */
export const accountsSettled = (accounts: readonly SettingsAccount[], bots: AccountFacts["bots"], connections: readonly PublicProviderConnection[]): boolean =>
  accounts.every((each) => each.ready || each.bots.length === 0) && bots.every(({ modelSelection: { connectionId } }) => !connectionId || connections.some((each) => each.id === connectionId));

/** A saved key has the name its owner gave it, and this computer is a place: neither is called a model. */
export const accountIsModel = (account: Pick<SettingsAccount, "id">): boolean => account.id !== "computer" && !account.id.startsWith("key:");
/** "Bear's usual model is Grok." for the bots an account matters to. */
export function usualModelLine(account: Pick<SettingsAccount, "id" | "name" | "bots">): string | undefined {
  const [first, ...more] = account.bots;
  if (!first) return undefined;
  const key = accountIsModel(account) ? "settings.models.usual" : "settings.models.usualOn";
  return more.length === 0 ? sw(key, { bot: first, name: account.name })
    : sw(`${key}${more.length === 1 ? "2" : "More"}`, { bot: first, name: account.name, other: more[0]!, n: more.length });
}
/** A row's sentence as a title: the same words without the full stop. */
export const asTitle = (line: string): string => line.replace(/[.。।]\s*$/, "");
