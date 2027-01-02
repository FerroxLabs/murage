// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Looking at an engine never changes the bot. Only a model press commits a route and its payer.
// The chip and saved announcement live in ModelPicker.tsx after this lazy dialog closes.
import { CatalogAge } from "./ModelCatalogCheck";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { Check, ChevronDown, Info, ChevronRight, ChevronUp, Hexagon, KeyRound, LogIn, Monitor, Plus, RefreshCw, Search, Settings2, Star } from "lucide-react";
import { computerEngineNote, engineSwitchLines } from "../../shared/engine-switch";
import { api, useStore, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import type { FluxCreditAnswer } from "../../shared/flux-credit";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { picturesElsewhereHint } from "@/lib/picture-hint";
import { usePopoverClamp } from "@/lib/popover-clamp";
import { useRoom } from "@/lib/box-room";
import { useMediaQuery } from "@/lib/media-query";
import { engineModels, pickerCatalog, modelAccounts, modelInUse, type AccountEngine, type ModelAccount } from "@/lib/model-accounts";
import { accountAbout, accountName, accountRows, accountStatus, accountUsage, checkingSignIn, costStep, fluxTier, foldRows, makerOf, modelLabel, rowNote, sameModelOnFlux, shortTime, usedUpText, type ModelRow } from "@/lib/model-picker-view";
import { modelMetadataReady, modelMetadataRevision, subscribeModelMetadata } from "@/lib/model-metadata";
import { planAgo, planClock, planNow, type PlanClock, type PlanUsageRow } from "@/lib/plan-usage-view";
import { FLUX_ACCOUNT, accountOf, pickerKey, type PickerModel } from "@/lib/provider-model-picker";
import { contextLabel, isPricePending, modelPriceLabel, dollarOfTokens, priceBandNote, PRICE_UNKNOWN } from "@/lib/provider-model-picker-dialog";
import { currentLocalEngineLogin, engineSignInSurface } from "@/lib/engine-signin-surface";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { signInFluxAgain } from "@/lib/bot-email";
import { effortChoices, withSaved } from "@/lib/effort-label";
import { formatDollars } from "@/lib/spend-meter";
import { localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { serviceIdentity } from "../../shared/provider-service";
import { ActionLine, Button, useButtonAction } from "./ui/Button";
import { Segmented } from "./ui/Segmented";
import { PhoneSheet } from "./phone/PhoneSheet";
import { EngineSetup } from "./EngineSetup";
import { planWithSignIn } from "./ModelPicker";
import { ModelRouteRow } from "./ModelRouteRow";
import { FluxMark, InstanceProviderMark, PresetProviderMark } from "./ProviderIcons";
import "@/lib/settings-copy";
import "./model-picker.css";

export type PickerShape = "columns" | "column" | "sheet";
type Prefs = { favorites: string[]; recent: string[] };
/** What the chip hands over. It owns what must outlive the menu: the search, the fetched catalog, the kept models. */
export interface ModelPickerDialogProps {
  bot: Bot; threadId?: string; shape: PickerShape; root: RefObject<HTMLDivElement | null>;
  instances: InstanceInfo[]; connections: PublicProviderConnection[]; loaded: boolean; error: string; fleetError: string; refreshing: boolean; refresh: (force?: boolean) => Promise<void>;
  query: string; setQuery: (query: string) => void; prefs: Prefs; save: (next: Prefs) => void; selectedLabel: string; locked: boolean; elsewhere: boolean;
  /** The one way a model is chosen. `line` is what a screen reader hears. */
  pick: (selection: ModelSelection, line: typeof savedLine, ifEngineRev?: number) => void;
  /** Settings, Models & engines: its top, the engines, a pasted key, the models on this computer. */
  settings: (place: "top" | "engines" | "key" | "local") => void;
  close: () => void;
}

/** What one model row's hover says: the exact rates behind the marks, the window and what the model can do. */
export function pickerRowTitle(row: Pick<PickerModel, "selection" | "pricing"> & Partial<PickerModel>, engineImages?: boolean): string {
  const facts = [contextLabel(row.contextWindow), row.capabilities?.vision && engineImages !== false ? sw("picker.sees") : "", row.capabilities?.tools ? sw("picker.tools") : "", row.recommended ? sw("modelPicker.recommended") : ""];
  if (row.localServer || isPricePending(row)) return facts.filter(Boolean).join(" · ");
  const label = modelPriceLabel(row);
  if (!row.pricing) return [label === PRICE_UNKNOWN ? label : `${label} · Flux Router picks a model for each turn, so this depends on which one runs.`, ...facts].filter(Boolean).join(" · ");
  return [
    `Input $${row.pricing.inputPerMillion ?? "unknown"}/M`, `Output $${row.pricing.outputPerMillion ?? "unknown"}/M`,
    ...(row.pricing.longPrompt ? [`Over ${row.pricing.longPrompt.overInputTokens.toLocaleString('en-US')} prompt tokens: input $${row.pricing.longPrompt.inputPerMillion}/M, output $${row.pricing.longPrompt.outputPerMillion}/M`] : []),
    dollarOfTokens(row.pricing), row.pricing.source,
    new Date(row.pricing.updatedAt).toLocaleDateString(), ...facts,
  ].filter(Boolean).join(" · ");
}

function MakerMark({ row }: { row: ModelRow }) {
  const maker = makerOf(row.route);
  return <span className="mp-ink" aria-hidden="true">{maker ? <PresetProviderMark preset={maker} size={15} /> : row.account.kind === "engine" ? <InstanceProviderMark instance={row.account.engine as unknown as InstanceInfo} size={15} /> : <Hexagon size={15} />}</span>;
}
/** What the marks are: a hover says they are approximate and from when the rates are, once that date is known. */
export const costTitle = () => modelMetadataReady() ? priceBandNote() : undefined;
/** Three marks, the lit ones first; said as "cost 2 of 3". No published rate: nothing. */
function Cost({ step }: { step: 1 | 2 | 3 | undefined }) {
  return step ? <span className="mp-cost" data-cost={step} title={costTitle()}><span aria-hidden="true">{"$".repeat(step)}</span><i aria-hidden="true">{"$".repeat(3 - step)}</i><span className="sr-only">{sw("picker.cost", { step })}</span></span> : null;
}

const word = (key: string, values?: Record<string, string | number>) => sw(`ux.face-picker.${key}`, values);
const isGrok = (engine: InstanceInfo) => engine.driverKind === "grok" || engine.driverKind === "grokAgent";
function engineName(engine: InstanceInfo) {
  if (isGrok(engine)) return "Grok";
  if (engine.driverKind === "claudeAgent" && engine.displayName === "Claude Code") return "Claude";
  return engine.driverKind === "codex" && engine.displayName === "Codex" ? "ChatGPT" : engine.displayName;
}
function routeName(engine: InstanceInfo, groks: InstanceInfo[]) {
  if (!isGrok(engine) || groks.length < 2) return engineName(engine);
  return /^Grok( agent| API)?$/i.test(engine.displayName) ? word(engine.driverKind === "grok" ? "grokApi" : "grokAgent") : engine.displayName;
}
function provider(account: ModelAccount) {
  if (account.connection) return serviceIdentity({ connection: { preset: account.connection.preset } })?.name ?? account.name;
  return account.engine ? engineName(account.engine as InstanceInfo) : account.name;
}
function keyText(account: ModelAccount, inline = false) {
  const name = provider(account);
  return account.connection && account.name.toLowerCase() !== name.toLowerCase()
    ? word(inline ? "viaLabel" : "label", { name: account.name })
    : word(inline ? "viaKey" : "key", { name });
}
function planText(account: ModelAccount, inline = false) {
  return planWithSignIn(word(inline ? "viaPlan" : "plan", { name: provider(account) }), account.connection, account.engine?.driverKind);
}
function payerText(account: ModelAccount, payer: ModelAccount["payer"]) {
  const name = provider(account);
  switch (payer) {
    case "flux": return [word("viaFlux"), account.connection?.label !== word("fluxName") && account.connection?.label].filter(Boolean).join(" · ");
    case "subscription": return planText(account, true);
    case "key": return keyText(account, true);
    case "provider": return word("viaProvider", { name });
    case "local": return word("viaLocal");
    case "cloud": return word("viaCloud");
    case "through": return word(account.id === "through:Fuigo" ? "viaInside" : "viaServer", { name });
    default: return "";
  }
}
function savedLine(selection: ModelSelection, instances: InstanceInfo[], connections: PublicProviderConnection[]) {
  const engines = instances as unknown as AccountEngine[];
  const models = pickerCatalog(engines, connections, signInSurface() === "cloud-home"), model = modelInUse(models, selection);
  const account = model && modelAccounts(engines, connections, models, selection).accounts.find(a => a.id === model.account);
  const route = model?.routes.find(row => row.key === pickerKey(selection));
  const engine = instances.find(instance => instance.instanceId === selection.instanceId);
  if (!model || !account || !route || !engine) return "";
  return word("next", { engine: routeName(engine, instances.filter(isGrok)), payer: payerText(account, model.payer), model: modelLabel(route, account).replace(/^Flux (?=Auto|Fast|Standard|Reasoning)/, "") }).trim();
}
const modelCount = (count: number) => word(count === 1 ? "model" : "models", { count });
const sameName = (row: ModelRow) => row.label.toLowerCase().replace(/^claude /, "").replace(/[^\p{L}\p{N}]/gu, "");
function resultLine(rows: ModelRow[]) {
  const count = rows.length;
  return word(!count ? "none" : count === 1 ? "onePlace" : "places", { models: modelCount(new Set(rows.map(sameName)).size), count });
}

// An empty installation still has the Connect door. It supplies no routes.
const emptyFuigo: InstanceInfo = { instanceId: "fuigo", driverKind: "fuigoAgent", displayName: "Fuigo", snapshot: { state: "unavailable" }, models: { default: "", options: [] } };

/** The credit left on the saved Flux key, read while the picker is open, no more often than the Usage page reads its figure. Only
 *  the owner's computer has the key's fingerprint, and an answer read with another key is never shown. */
function useFluxCreditLeft(fingerprint: string | null | undefined): FluxCreditAnswer["credit"] {
  const [answer, setAnswer] = useState<FluxCreditAnswer>();
  useEffect(() => {
    if (!fingerprint) return;
    let open = true;
    const ask = () => void api("/api/flux-credit").then((next: FluxCreditAnswer) => { if (open) setAnswer(next); }, () => { if (open) setAnswer(undefined); });
    ask();
    const timer = setInterval(ask, 60_000);
    return () => { open = false; clearInterval(timer); };
  }, [fingerprint]);
  return fingerprint && answer?.fingerprint === fingerprint ? answer.credit : null;
}

/** Everything the three shapes draw from. */
function usePicker(props: ModelPickerDialogProps) {
  const { bot, threadId, instances, connections, prefs, query, pick, refresh, locked } = props;
  const { state, dispatch } = useStore();
  const metadata = useSyncExternalStore(subscribeModelMetadata, modelMetadataRevision, modelMetadataRevision);
  const selection = bot.modelSelection, currentKey = pickerKey(selection);
  const active = instances.find((instance) => instance.instanceId === selection.instanceId);
  const engines = instances as unknown as AccountEngine[];
  const home = signInSurface() === "cloud-home";
  const models = useMemo(() => pickerCatalog(engines, connections, home), [engines, connections, home, metadata]);
  const byEngine = useMemo(() => engineModels(models), [models]);
  const { accounts } = useMemo(() => modelAccounts(engines, connections, models, selection), [engines, connections, models, selection]);
  const inUseId = accountOf(selection, active, connections);
  const current = useMemo(() => modelInUse(models, selection), [models, selection]);
  const fuigo = instances.find(engine => engine.driverKind === "fuigoAgent") ?? emptyFuigo;
  const fleet = [fuigo, ...instances.filter(engine => engine !== fuigo)];
  const groks = fleet.filter(isGrok);
  const [looked, setLooked] = useState<string | null>(null);
  const lookId = looked === "add" || looked === "" || fleet.some(i => i.instanceId === looked) ? looked! : active?.instanceId ?? fuigo.instanceId;
  const target = fleet.find(engine => engine.instanceId === lookId);
  const inUse = active ? lookId === selection.instanceId : lookId === fuigo.instanceId;
  const ready = byEngine.has(lookId);
  const look = target && accounts.find(account => account.engine === target);
  const setLook = (id: string) => { props.setQuery(""); setLooked(id); };
  const rowsFor = (id: string) => {
    const list = byEngine.get(id) ?? [];
    return accounts.flatMap(account => accountRows(account, list, { favorites: prefs.favorites, currentKey, runsOn: id }));
  };
  const rows = useMemo(() => rowsFor(lookId), [accounts, byEngine, prefs.favorites, currentKey, lookId]);
  const found = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/);
    if (!words[0]) return [];
    const groups = new Map<string, ModelRow[]>();
    for (const engine of fleet) for (const row of rowsFor(engine.instanceId)) {
      const { route, account } = row;
      const text = [row.label, route.label, route.selection.model, route.provider, route.group, accountName(account), routeName(engine, groks), engine.displayName, payerText(account, row.model.payer)].join(" ").toLowerCase();
      if (!words.every(word => text.includes(word))) continue;
      const key = sameName(row);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }
    return [...groups.values()].flat();
  }, [query, accounts, byEngine, prefs.favorites, currentKey]);
  // What is left of a plan is read once per open, from what the engines already said. Reading it asks no engine for anything.
  const [usage, setUsage] = useState<{ rows: PlanUsageRow[]; clock?: PlanClock }>({ rows: [] });
  useEffect(() => {
    let open = true;
    const start = performance.now();
    api("/api/plan-usage").then((report) => { if (open && Array.isArray(report?.accounts)) setUsage({ rows: report.accounts, clock: planClock({ serverNow: Number(report.serverNow) || Date.now() }, Date.now(), start) }); }, () => { /* no reading: no strip */ });
    return () => { open = false; };
  }, []);
  const now = usage.clock ? planNow(usage.clock, performance.now()) : Date.now();
  useEffect(() => {
    const dates = usage.rows.flatMap(row => [row.freshUntil, ...row.windows.map(w => w.resetsAt)]);
    for (const account of accounts) dates.push(account.connection?.signIn?.pausedUntil ?? account.connection?.signIn?.retryAt ?? null);
    const next = Math.min(...dates.filter((at): at is number => at !== null && at > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setUsage({ ...usage }), Math.min(next - now, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [usage, accounts, now]);
  const usageOf = (account: ModelAccount | undefined) => accountUsage(account, usage.rows, bot, now);
  // Said only where the chat uses that plan.
  const usedUntil = usageOf(accounts.find((account) => account.id === inUseId)).usedUntil;

  const creditLeft = useFluxCreditLeft(state.config?.spend?.keyFingerprint);

  const choose = (row: ModelRow) => { if (!locked) pick(row.route.selection, savedLine); };
  const flux = accounts[0]!;
  const match = flux.state === "ready" ? sameModelOnFlux(models, current) : undefined;
  const onFlux = match && accountRows(flux, [match], { favorites: [], currentKey })[0];
  const useFlux = () => {
    if (onFlux) choose(onFlux); else setLooked(models.find(model => model.account === FLUX_ACCOUNT)?.routes[0]?.selection.instanceId ?? fuigo.instanceId);
  };

  const switchNotes = target && active && target.instanceId !== active.instanceId ? [
    ...engineSwitchLines(active.capabilities, target.capabilities, target.displayName),
    picturesElsewhereHint(target, state.instances, connections, selection.model), computerEngineNote(bot.computer, target.capabilities, target.displayName, target.driverKind),
  ].filter((line): line is string => Boolean(line)) : [];
  // 1.0.4 SL-K K1: a chat with no model of its own uses its bot's
  const followsBot = Boolean(threadId) && state.bots.find((candidate) => candidate.id === bot.id)?.tasks?.find((task) => task.threadId === threadId)?.followsBotModel === true;
  const setThinking = (variant?: string) => { if (!locked) dispatch({ type: "setEffort", botId: bot.id, threadId, variant }); };
  const setEffort = (effort?: string) => { if (!locked) dispatch({ type: "setEffort", botId: bot.id, threadId, effort: effort as ModelSelection["effort"] }); };
  const keep = (row: ModelRow) => {
    const keys = row.model.routes.map((route) => route.key);
    props.save({ ...prefs, favorites: row.favorite ? prefs.favorites.filter((key) => !keys.includes(key)) : [...prefs.favorites, row.route.key].slice(-100) });
  };
  const title = threadId ? t("memoryPanel.fromChat") : word("title", { bot: bot.name });
  return { ...props, title, state, now, selection, active, accounts, inUseId, lookId, look, inUse, current, rows, found, usageOf, usedUntil, onFlux, flux, choose, useFlux, switchNotes, target, followsBot, setThinking, setEffort, keep, refresh, setLook, home, fleet, groks, byEngine, ready, fuigo, creditLeft };
}
type Picker = ReturnType<typeof usePicker> & { searching: RefObject<boolean> };
const signInSurface = () => engineSignInSurface(currentLocalEngineLogin(), typeof document === "undefined" ? undefined : document);

function Recommended() {
  return <span className="mp-soft">{sw("modelPicker.recommended")}</span>;
}
function Accounts({ p, children }: { p: Picker; children?: ReactNode }) {
  const columns = p.shape === "columns";
  const [expanded, expand] = useState<boolean>(), [all, showAll] = useState(false);
  const grok = [p.target, p.active, ...p.groks.filter(i => p.byEngine.has(i.instanceId)), ...p.groks].find(i => i && isGrok(i));
  const top: InstanceInfo[] = [], attention: InstanceInfo[] = [], more: InstanceInfo[] = [];
  for (const engine of p.fleet) {
    if (isGrok(engine) && grok !== engine) continue;
    const broken = p.accounts.some(a => a.engine === engine && a.state === "not-working");
    if (engine === p.fuigo || p.byEngine.has(engine.instanceId)) top.push(engine);
    else if (engine === p.active || engine === p.target || broken) attention.push(engine);
    else more.push(engine);
  }
  top.push(...attention);
  const openMore = expanded ?? top.length < 4;
  const draw = (engine: InstanceInfo, mini = false) => {
    const id = engine.instanceId, name = engineName(engine), open = !p.query && id === p.lookId;
    const active = engine === p.active || (isGrok(engine) && p.active && isGrok(p.active));
    const account = p.accounts.find(a => a.engine === engine);
    const status = account && accountStatus(account, { elsewhere: signInSurface() === "elsewhere" });
    const used = active && p.usedUntil !== undefined;
    const ready = p.byEngine.has(id) || (isGrok(engine) && p.groks.some(i => p.byEngine.has(i.instanceId)));
    const connect = engine === p.fuigo && !ready && engine.enabled !== false;
    const checking = account?.state === "ready" && checkingSignIn(account);
    const text = used ? sw("picker.status.used") : checking || (active ? sw("picker.inUse") : ready ? word("ready") : connect ? word("connect")
      : engine.enabled === false ? sw("picker.status.off") : account?.state === "ready" ? sw("picker.status.notWorking") : status?.text ?? word("missing"));
    const ask = !active && !ready && (connect || status?.ask || engine.enabled === false);
    const Chevron = open ? ChevronUp : ChevronDown;
    const button = <button key={id} type="button" data-account={`engine:${id}`} data-open={open || undefined} data-mini={mini || undefined}
      {...(columns ? { role: "tab", "aria-selected": open, "aria-controls": "mp-models", tabIndex: id === p.lookId || (p.lookId === "add" && engine === p.fuigo) ? 0 : -1 } : { "aria-expanded": open })}
      className="mp-acct" onClick={() => p.setLook(!columns && open ? "" : id)}>
      <span className="mp-glyph mp-ink" aria-hidden="true"><InstanceProviderMark instance={engine} size={mini ? 16 : 20} /></span>
      <span className="mp-words">
        <span className="mp-name"><span>{name}</span>{engine === p.fuigo && <Recommended />}</span>
        <span className="mp-status"><span data-in-use={active || undefined} className={used ? "mp-used" : ask ? "mp-ask" : undefined}>{text}</span></span>
        {engine.driverKind === "openclawAgent" && <span className="mp-status">{engine.snapshot.versionNote || t("openclaw.picker")}</span>}
      </span>
      {!columns && <Chevron size={16} aria-hidden="true" />}
    </button>;
    return columns ? button : <div key={id} className={open ? "mp-open" : undefined}>{button}{open && children}</div>;
  };
  return <>{top.map(engine => draw(engine))}
    {more.length > 0 && <button className="mp-fold mp-more" type="button" data-more-engines aria-expanded={openMore} onClick={() => expand(!openMore)}><span>{word("more")}</span>{!openMore && more.length}{openMore ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}</button>}
    {openMore && more.slice(0, all ? more.length : 6).map(engine => draw(engine, true))}
    {openMore && !all && more.length > 6 && <button type="button" className="mp-fold" onClick={() => showAll(true)}>{word("show", { count: more.length - 6 })}</button>}
  </>;
}
function AddAnother({ p }: { p: Picker }) {
  const open = !p.query && p.lookId === "add";
  return <button type="button" data-add-account data-open={open || undefined} {...(p.shape === "columns" ? {} : { "aria-expanded": open })} className="mp-acct" onClick={() => p.setLook(open && p.shape !== "columns" ? "" : "add")}>
    <span className="mp-glyph" aria-hidden="true"><Plus size={18} /></span>
    <span className="mp-words"><span className="mp-name"><span>{sw("picker.add")}</span></span><span className="mp-status">{word("add")}</span></span>
  </button>;
}
/** Every way to have one more account: the engines, a pasted key, a model that runs here. */
function AddPanel({ p }: { p: Picker }) {
  const door = (place: "top" | "engines" | "key" | "local", key: string, Icon: typeof LogIn) => <button type="button" data-add-door={place} className="mp-row" onClick={() => p.settings(place)}>
    <span className="mp-ink"><Icon size={16} aria-hidden="true" fill="none" /></span><span className="mp-words"><b>{sw(place === "top" ? "picker.manage" : `picker.add.${key}`)}</b>{place !== "top" && <small>{sw(`picker.add.${key}.text`)}</small>}</span><ChevronRight size={16} aria-hidden="true" className="text-ink-secondary" />
  </button>;
  return <div data-add-panel><p className="mp-about">{sw("picker.add.text")}</p><div className="mt-2">{door("engines", "engine", LogIn)}{door("key", "own", KeyRound)}{door("local", "local", Monitor)}{door("top", "manage", Settings2)}</div></div>;
}

const SectionPayer = createContext("");
function Row({ p, row, tabStop, onFocus, pays = false }: { p: Picker; row: ModelRow; tabStop: boolean; onFocus: () => void; pays?: boolean }) {
  const payer = useContext(SectionPayer);
  const note = rowNote(row.route), step = ["subscription", "local", "cloud", "through", "unknown"].includes(row.model.payer) ? undefined : costStep(row.route);
  const engine = p.instances.find(i => i.instanceId === row.route.selection.instanceId)!;
  const second = pays ? [routeName(engine, p.groks), payerText(row.account, row.model.payer), row.model.payer === "flux" && t("modelPicker.fluxCredit"), row.model.payer === "local" && row.route.localServer].filter(Boolean).join(" · ") : note.text;
  return <div className="mp-item">
    <button type="button" role="radio" aria-checked={row.chosen} data-model-choice data-model-key={row.route.key} disabled={p.locked} tabIndex={tabStop ? 0 : -1} onFocus={onFocus} onClick={() => p.choose(row)}
      title={pickerRowTitle(row.route, p.instances.find((instance) => instance.instanceId === row.route.selection.instanceId)?.capabilities?.images)} className="mp-row">
      {pays ? <span className="mp-ink"><InstanceProviderMark instance={engine} size={15} /></span> : <MakerMark row={row} />}
      <span className="mp-words"><b>{pays ? modelLabel(row.route, { kind: "connection" }) : row.label}</b>{second && <small data-row-pays={pays || undefined}>{pays && row.model.payer === "flux" && <FluxMark className="me-1 inline-block align-middle" />}{second}</small>}{pays && engine.driverKind === "openclawAgent" && <small data-warning>{engine.snapshot.versionNote || t("openclaw.picker")}</small>}{note.warning && <small data-warning>{note.warning}</small>}</span>
      {payer && <span className="sr-only">{payer}</span>}
      {row.chosen && <Check size={16} aria-hidden="true" className="shrink-0" />}
      <Cost step={step} />
    </button>
    <button type="button" tabIndex={tabStop ? 0 : -1} aria-pressed={row.favorite} aria-label={sw(row.favorite ? "picker.unfavorite" : "picker.favorite", { model: row.label })} title={sw(row.favorite ? "picker.unfavorite" : "picker.favorite", { model: row.label })} onClick={() => p.keep(row)} className="mp-star"><Star size={14} aria-hidden="true" /></button>
  </div>;
}
function FluxChoices({ p, rows }: { p: Picker; rows: ModelRow[] }) {
  const payer = useContext(SectionPayer);
  const cells = (["auto", "fast", "standard", "reasoning"] as const).map((tier, i) => {
    const row = rows.find(candidate => fluxTier(candidate) === tier);
    if (!row) return null;
    return <button key={tier} type="button" role="radio" aria-checked={row.chosen} data-model-choice data-model-key={row.route.key} disabled={p.locked}
      onClick={() => p.choose(row)} data-flux-lean={tier} title={pickerRowTitle(row.route)} className="mp-cell">
      <span><b>{tier === "auto" ? word("auto") : sw(`picker.tier.${tier}`)}</b>
        {tier === "auto" ? <span className="mp-cost" title={costTitle()}><span aria-hidden="true">{sw("picker.auto.range")}</span><span className="sr-only">{sw("picker.costRange")}</span></span> : <Cost step={i as 1 | 2 | 3} />}</span>
      <span>{tier === "auto" ? word("autoText") : sw(`picker.tier.${tier}.text`)}{row.chosen && <Check size={14} aria-hidden="true" />}<span className="sr-only">{payer}</span></span>
    </button>;
  });
  return cells.some(Boolean) ? <div className="mp-trough">{cells}</div> : null;
}

/** What is left of a plan, exactly as the engine reported it. Nothing reported: nothing drawn. */
function PlanStrip({ p, account }: { p: Picker; account: ModelAccount }) {
  const { left, usedUntil } = p.usageOf(account);
  if (!left || (p.inUse && usedUntil !== undefined)) return null;
  const seen = left.checkedAt ? sw("picker.usage.seen", { ago: planAgo(p.now - left.checkedAt) }) : undefined;
  return <div data-plan-left={left.left} className="mp-left-strip" title={seen}>
    <i aria-hidden="true"><i style={{ width: `${left.left}%` }} /></i><b>{left.label}</b>{left.resetsAt && <span>{sw("picker.usage.resets", { time: shortTime(left.resetsAt) })}</span>}{seen && <span className="sr-only">{seen}</span>}
  </div>;
}
function UsedUp({ p }: { p: Picker }) {
  if (!p.inUse || p.usedUntil === undefined) return null;
  const bot = p.bot.name, ready = p.flux.state === "ready";
  const destination = p.onFlux && p.instances.find(engine => engine.instanceId === p.onFlux?.route.selection.instanceId);
  return <div className="mp-card" data-used role="status">
    <b>{usedUpText(p.usedUntil)}</b>
    <span>{sw(!ready ? "picker.used.wait" : p.onFlux ? "picker.used.same" : "picker.used.other", { bot })}</span>
    {destination && <span>{word(p.threadId ? "paidChat" : "paidDefault", { bot, engine: routeName(destination, p.groks) })}</span>}
    {ready && <Button kind="primary" disabled={p.locked} onClick={p.useFlux}>{sw("picker.used.button")}</Button>}
  </div>;
}
/** What could not be read just now. Said while searching too: the list searched is the last one that was read. */
const failures = (p: Picker): ReactNode[] => [p.error && <p key="error" role="alert">{p.error}</p>, p.fleetError && <p key="fleet" role="status" data-model-picker-fleet-error data-warning>{p.fleetError}</p>].filter(Boolean);
/** Every note about the account looked at, in this one place, each only when it applies. */
function Notes({ p }: { p: Picker }) {
  const { target } = p;
  const lines: ReactNode[] = failures(p);
  if (p.inUse && p.followsBot) lines.push(<p key="follows" data-follows-bot-model>{sw("slik.followsBot", { bot: p.bot.name })}</p>);
  if (p.inUse && p.loaded && p.selection.model && !p.current) lines.push(<p key="gone" data-current-unavailable data-warning>{sw("picker.unavailable", { bot: p.bot.name, model: p.selectedLabel })}</p>);
  if (p.ready && target?.driverKind === "openclawAgent" && !target.snapshot.versionNote) lines.push(<p key="openclaw" role="note">{t("openclaw.guidance")}</p>);
  if (p.ready && target?.models.note) lines.push(<p key="catalog" role="note" data-model-catalog-note>{target.models.note}</p>);
  if (p.rows.some((row) => row.route.stale)) lines.push(<p key="stale" data-stale-catalog>{sw("picker.stale")}</p>);
  if (p.ready) for (const line of p.switchNotes) lines.push(<p key={line} data-engine-switch-notice>{line}</p>);
  return <>{lines.length > 0 && <div className="mp-notes" data-picker-notes>{lines}</div>}{p.ready && target && target.snapshot.authenticated !== false && <ModelRouteRow engine={target} manage={() => p.settings("engines")} className="mt-2 px-1" />}</>;
}

function ConnectFlux({ p }: { p: Picker }) {
  const { dispatch } = useStore();
  const desktop = typeof window !== "undefined" ? window.muragebox : undefined;
  const here = signInSurface() !== "elsewhere" || Boolean(desktop);
  const canOpen = fluxDesktopSigninEnabled(p.state.config) && Boolean(desktop?.fluxSignin);
  const connect = useButtonAction(async () => {
    const failed = await signInFluxAgain(undefined, undefined, () => { void api("/api/config").then((config) => dispatch({ type: "configStatus", config }), () => { /* the next config frame brings it */ }); });
    if (failed) throw new Error(failed);
    await p.refresh(true);
  }, { working: sw("picker.connect.working"), done: word("connect") });
  if (!here && p.shape === "sheet") return <div className="mp-card"><p>{word("elsewhere")}</p></div>;
  return <div className="mp-card" data-connect-flux><p>{word("connectText", {bot:p.bot.name})}</p>
    <div className="mp-card-row"><FluxMark />{canOpen ? <Button kind="primary" action={connect}>{word("connect")}</Button> : <Button kind="primary" onClick={() => p.settings("top")}>{word("connect")}</Button>}
      <span>{sw(canOpen ? "picker.connect.opens" : "picker.connect.settings")}</span></div>
    <ActionLine action={connect} />
  </div>;
}
/** An account with no models to show yet, and the one step that brings them. Nothing switches until a model is picked. */
function NotReady({ p, account }: { p: Picker; account: ModelAccount }) {
  const engine = account.engine as unknown as InstanceInfo | undefined, name = engine ? engineName(engine) : accountName(account);
  if (account.kind === "flux") return <ConnectFlux p={p} />;
  const choiceBot = p.locked ? undefined : p.threadId ? { ...p.bot, threadId: p.threadId } : p.bot;
  if (account.state === "sign-in" && engine) {
    if (signInSurface() === "elsewhere") return <div className="mp-card"><p>{sw("picker.signIn.elsewhere", { name })}</p></div>;
    return <div data-account-sign-in><EngineSetup instance={engine} authRequired choiceBot={choiceBot} onPickFlux={instanceId => p.pick({ instanceId, model: "flux-auto" }, savedLine, p.bot.engineRev ?? 0)} onReady={() => void p.refresh(true)} /></div>;
  }
  if (engine && account.state === "off") return <div className="mp-card"><p>{sw("picker.broken.off", { name })}</p><ModelRouteRow engine={engine} manage={() => p.settings("engines")} /></div>;
  return <><div className="mp-card" data-account-broken>
    {account.state === "not-working" && account.connection?.catalog.error?.message && <b>{account.payer === "key" ? keyText(account) : name}</b>}
    <p>{account.state === "sign-in" ? sw("picker.signIn.connection", { name }) : account.state === "off" ? sw("picker.broken.off", { name }) : engine?.snapshot.reason ?? account.connection?.catalog.error?.message ?? sw("picker.broken.text", { name })}</p>
    <div className="mp-card-row"><Button icon={RefreshCw} aria-busy={p.refreshing || undefined} onClick={() => void p.refresh(true)}>{sw("picker.broken.again")}</Button>{!engine && <Button kind="quiet" onClick={() => p.settings("top")}>{sw("picker.openSettings")}</Button>}</div>
  </div>{engine?.install && engine.snapshot.state !== "available" && <EngineSetup instance={engine} choiceBot={choiceBot} />}</>;
}

function Find({ p, input }: { p: Picker; input: RefObject<HTMLInputElement | null> }) {
  useEffect(() => { if (p.searching.current) input.current?.focus(); }, []);
  return <div className="mp-find"><Search size={16} aria-hidden="true" /><input ref={input} type="search" onFocus={() => { p.searching.current = true; }} onBlur={() => { p.searching.current = false; }} value={p.query} onChange={(event) => p.setQuery(event.target.value)} placeholder={word("find")} aria-label={word("find")} autoComplete="off" spellCheck={false} />
    <CatalogAge refreshing={p.refreshing} />
    <button type="button" className="grid size-8 shrink-0 place-items-center rounded-lg text-ink-secondary hover:bg-control" aria-label={t("workspacePane.refresh")} title={t("modelPicker.checkNew")} aria-disabled={p.refreshing || undefined} onClick={() => void p.refresh(true)}><RefreshCw size={15} aria-hidden="true" /></button>
  </div>;
}
function ModelList({ p, rows, flux = false }: { p: Picker; rows: ModelRow[]; flux?: boolean }) {
  const [limit, setLimit] = useState(0), [old, setOld] = useState(false), [at, setAt] = useState<string>();
  const { lead, more, older } = foldRows(rows, flux ? 4 : 30, flux);
  const tabKey = at && rows.some(row => row.route.key === at) ? at : (lead.find(row => row.chosen) ?? lead[0])?.route.key;
  const draw = (row: ModelRow) => <Row key={row.route.key} p={p} row={row} tabStop={row.route.key === tabKey} onFocus={() => setAt(row.route.key)} />;
  return <>
    {lead.map(draw)}{more.slice(0, limit).map(draw)}
    {more.length > limit && <button type="button" data-more-models className="mp-fold" aria-expanded={false} onClick={() => setLimit(limit + 50)}><ChevronRight size={16} aria-hidden="true" /><span>{sw("picker.more")}</span><span>{more.length - limit}</span></button>}
    {older.length > 0 && <button type="button" data-older-models className="mp-fold" aria-expanded={old} onClick={() => setOld(!old)}><ChevronRight size={16} aria-hidden="true" /><span>{sw("picker.older")}</span><span>{older.length}</span></button>}
    {old && older.map(draw)}
  </>;
}

function FluxBlock({ p, rows }: { p: Picker; rows: ModelRow[] }) {
  const pins = rows.filter(row => !fluxTier(row));
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? (pins.some(row => row.chosen) || pins.length === rows.length);
  return <>
    <FluxChoices p={p} rows={rows} />
    {pins.length > 0 && <button type="button" data-exact-model className="mp-fold" aria-expanded={open} onClick={() => setExpanded(!open)}>
      <ChevronRight size={16} aria-hidden="true"/><span>{word("pin")}</span><span>{pins.length}</span>
    </button>}
    {open && <ModelList p={p} rows={pins} flux />}
  </>;
}

function keyGroups(rows: ModelRow[], active: (row: ModelRow) => boolean) {
  // One engine account can contain both its native key and a separately billed provider.
  const groups = new Map<string, ModelRow[]>();
  for (const row of rows) {
    const id = `${row.model.payer}:${row.account.id}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  return [...groups].map(([id, rows]) => ({ id, rows, chosen: rows.some(active) }))
    .sort((a, b) => Number(b.chosen) - Number(a.chosen));
}
function fromHeading(event: ReactKeyboardEvent<HTMLButtonElement>) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
  const heading = event.currentTarget, choice = "[data-model-choice]:not(:disabled)";
  const group = heading.parentElement!;
  const next = event.key === "ArrowDown"
    ? group.querySelector<HTMLElement>(choice) ?? group.querySelector<HTMLElement>(".mp-key")
    : [...heading.closest('[role="radiogroup"]')!.querySelectorAll<HTMLElement>(choice)].reverse()
      .find(row => heading.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING);
  // At a folded group or the top of the sheet, keep its normal navigation between headings and engines.
  if (!next && heading.closest(".mp-stack")) return;
  event.preventDefault();
  next?.focus();
}

function KeyLine({ p, rows, chosen }: { p: Picker; rows: ModelRow[]; chosen: boolean }) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? chosen;
  const { account, model } = rows[0]!;
  const inside = model.payer === "provider", name = provider(account);
  const title = inside ? word("inside", { name }) : keyText(account);
  const detail = inside ? word("provider") : word("bills", { name });
  return <div data-account={account.connection ? account.id : undefined}>
    <button className="mp-key" type="button" aria-expanded={open} onKeyDown={fromHeading} onClick={() => setExpanded(!open)}>
      <KeyRound size={15} aria-hidden="true"/><span className="mp-words">{title}<small> · {detail}</small></span>
      <small>{rows.length}</small>{open ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
    </button>
    {open && <div className="mp-indent"><SectionPayer value={`${title} · ${detail}`}><ModelList p={p} rows={rows} /></SectionPayer></div>}
  </div>;
}

function Section({ id, title, detail, start, children }: { id: string; title: string; detail: string; start: boolean; children: ReactNode }) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? start;
  const head = <><b>{title}</b><span>{detail}</span></>;
  return <section data-section={id} data-account={id.startsWith("engine:") ? undefined : id} data-expanded={open}>
    <button type="button" className="mp-section" aria-expanded={open} onKeyDown={fromHeading} onClick={() => setExpanded(!open)}>{head}{!open && <ChevronRight size={16}/>}</button>
    {open && <SectionPayer value={title}>{children}</SectionPayer>}
  </section>;
}

function EngineBody({ p }: { p: Picker }) {
  const { target, rows, look, groks } = p;
  if (!target) return <AddPanel p={p} />;
  const name = engineName(target);
  const groups = new Map<string, ModelRow[]>();
  for (const row of rows) {
    if (row.model.payer === "flux") continue;
    const id = ["key", "provider"].includes(row.model.payer) ? "keys" : row.account.id;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(row);
  }
  const flux = rows.filter(row => row.model.payer === "flux");
  const signIn = target.enabled !== false && target.snapshot.state === "available" && target.snapshot.authenticated === false && target !== p.fuigo;
  const signId = `engine:${target.instanceId}`;
  if (signIn && !groups.has(signId)) groups.set(signId, []);
  const rank = (id: string, list: ModelRow[]) => id === "keys" ? 1 : id === "through:Fuigo" ? 4 : list[0]?.model.payer === "local" ? 2 : list[0]?.account.kind === "through" ? 3 : 0;
  const sections = [...groups].sort(([a,x],[b,y]) => rank(a,x) - rank(b,y));
  // A refresh can remove the model while its account still offers replacements.
  const active = (row: ModelRow) => row.chosen || (p.inUse && !p.current && row.account.id === p.inUseId);
  const chosen = sections.find(([id, list]) => list.some(active) || (!list.length && p.inUse && id === p.inUseId))?.[0];
  const home = p.home && ["claudeAgent", "codex"].includes(target.driverKind);
  const alternatives = p.fleet.filter(engine => (!home || engine === p.fuigo) && p.byEngine.get(engine.instanceId)?.some(model => model.account === FLUX_ACCOUNT)).map(engineName);
  const setup = target.driverKind === "opencodeGo";
  const quiet = home ? word("home", { name }) : setup ? word("setup") : word("noFlux", { name });
  return <>
    {isGrok(target) && groks.length > 1 && <div className="mp-drivers">{groks.map(engine => <button key={engine.instanceId} type="button" aria-pressed={target === engine} onClick={() => p.setLook(engine.instanceId)}>{routeName(engine, groks)}</button>)}</div>}
    <Notes p={p} />
    {p.accounts.filter(a => a.payer === "flux").map(account => {
      const list = flux.filter(row => row.account === account);
      if (!list.length) return null;
      const title = account.connection ? `${word("flux")} · ${account.name}` : word("flux");
      const credit = t("modelPicker.fluxCredit");
      return <section key={account.id} data-account={account.id} data-expanded="true">
        <div className="mp-section"><b><FluxMark />{title}</b><span>{credit}{account.id === FLUX_ACCOUNT && p.creditLeft && <span data-flux-credit-left>{` · ${formatDollars(p.creditLeft.usd)} · ${sw("picker.usage.seen", { ago: planAgo(Date.now() - p.creditLeft.checkedAt) })}`}</span>}</span></div>
        <SectionPayer value={`${title} · ${credit}`}><FluxBlock p={p} rows={list} /></SectionPayer>
      </section>;
    })}
    {target === p.fuigo && !flux.length && <ConnectFlux p={p}/>}
    {!p.ready && look && !signIn && (target !== p.fuigo || look.state === "off" || look.state === "not-working") && <NotReady p={p} account={look} />}
    {!p.ready && !look && target !== p.fuigo && <EngineSetup instance={target} />}
    {sections.map(([id, list], index) => {
      const account = list[0]?.account ?? look;
      if (!account) return null;
      const keys = id === "keys", inside = id === "through:Fuigo", plan = list[0]?.model.payer === "subscription";
      const title = keys ? word("keys") : plan ? planText(account) : inside ? word("inside", { name })
        : account.kind === "local" ? word("local") : account.payer === "cloud" ? word("cloud") : account.kind === "through" ? sw("picker.status.through", { name: account.name }) : name;
      const lines = keys ? keyGroups(list, active) : [];
      const detail = keys ? word(lines.length === 1 ? "oneKey" : "keyCount", { count: lines.length }) : list.length ? modelCount(list.length) : "";
      const start = chosen ? chosen === id : target !== p.fuigo && index === 0;
      return <Section key={id} id={id} title={title} detail={detail} start={start}>
        {signIn && id === signId && <NotReady p={p} account={{ ...account, state: "sign-in" }}/>}
        {plan && <PlanStrip p={p} account={account}/>}
        {p.inUseId === id && <UsedUp p={p}/>}
        {inside ? <p className="mp-about">{word("unknown")}</p> : (account.kind === "through" || checkingSignIn(account)) && <p className="mp-about" data-account-about>{accountAbout(account)}</p>}
        {keys ? lines.map(({ id, ...group }) => <KeyLine key={id} p={p} {...group}/>) : <ModelList p={p} rows={list}/>}
      </Section>;
    })}
    {p.accounts.filter(a => a.kind === "connection" && a.state !== "ready" && (p.inUse && a.id === p.inUseId || target === p.fuigo)).map(account => <NotReady key={account.id} p={p} account={account}/>)}
    {!flux.length && target !== p.fuigo && (home || setup || alternatives.length > 0) && <p className="mp-quiet"><Info size={15} aria-hidden="true"/>{quiet} {alternatives.length > 0 && !setup && word("instead", { engines: new Intl.ListFormat(localeCode(), { type: "disjunction" }).format(alternatives) })}</p>}
  </>;
}

/** The search's answer: the line that says who pays, and the same model once for each account it is in. */
function FoundList({ p }: { p: Picker }) {
  const [at, setAt] = useState<string>();
  const [room, setRoom] = useState(50);
  const shown = p.found.slice(0, room), tabKey = at && shown.some((row) => row.route.key === at) ? at : shown[0]?.route.key;
  return <>
    {shown.map((row) => <Row key={row.route.key} p={p} row={row} pays tabStop={row.route.key === tabKey} onFocus={() => setAt(row.route.key)} />)}
    {p.found.length > room && <button type="button" className="mp-fold" aria-expanded={false} onClick={() => setRoom(room + 50)}><ChevronRight size={16} aria-hidden="true" /><span>{sw("picker.more")}</span><span>{p.found.length - room}</span></button>}
    {!p.found.length && <AddPanel p={p} />}
  </>;
}
const FoundLine = ({ p }: { p: Picker }) => { const failed = failures(p); return <>{failed.length > 0 && <div className="mp-notes" data-picker-notes>{failed}</div>}<p className="mp-sub" role="status" data-search-line>{resultLine(p.found)}</p></>; };

/** Why nothing can be picked just now: a paired phone, or the bot at work. */
const lockedReason = (p: Picker) => p.elsewhere ? t("canTalk.desktopOnly") : sw("picker.busy", { bot: p.bot.name });
/** One foot: the effort of the model in use, or the one line that says nothing has changed yet. */
function Foot({ p }: { p: Picker }) {
  const { selection, active, bot } = p;
  // H51 / ACP-EFFORT r9 E15: a saved level the model no longer offers stays shown (never cleared by a refresh), and
  // the engine's own setting is one press away. Unknown effort with nothing saved shows no control.
  const variants = active?.models.options.find((option) => option.id === selection.model)?.variants ?? [];
  const thinking = withSaved(sw("acp.defaultThinking"), variants.map(({ id, label }) => ({ value: id, label })), selection.variant, (id) => id);
  const effort = p.threadId ? effortChoices(sw("picker.effort.default"), active?.capabilities?.effortLevels ?? [], selection.effort) : [];
  const looking = Boolean(p.target) && !p.inUse && !p.query;
  const using = p.accounts.find((account) => account.id === p.inUseId);
  const control = (label: string, options: { value: string; label: string }[], value: string, set: (value?: string) => void, strip: boolean) => options.length > 1 && <fieldset className="mp-effort" disabled={p.locked}><span aria-hidden="true">{label}</span>
    {strip ? <Segmented label={label} options={options} value={value} onPick={(next) => set(next || undefined)} />
      : <select aria-label={label} value={value} onChange={(event) => set(event.target.value || undefined)}>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>}
  </fieldset>;
  return <div className="mp-foot" data-locked={p.locked || undefined}>
    {p.locked ? <p role="status" data-thread-model-busy>{lockedReason(p)}</p>
      : looking && selection.model ? <p role="status" data-just-looking>{sw("picker.looking", { bot: bot.name, current: [active && routeName(active, p.groks), [p.selectedLabel, using && payerText(using, p.current?.payer ?? using.payer)].filter(Boolean).join(" ")].filter(Boolean).join(", ") })}</p> : null}
    {!looking && control(sw("acp.thinking"), thinking, selection.variant ?? "", p.setThinking, false)}
    {!looking && control(sw("picker.effort"), effort, selection.effort ?? "", p.setEffort, thinking.length < 2 && effort.length <= (p.shape === "columns" ? 6 : 4))}
  </div>;
}
/** On a Cloud home: which engines run there. Cline and Copilot are a line, never an account: they run only on the person's computer. */
export function EngineListNote({ note, localOnly = [] }: { note: string; localOnly?: readonly string[] }) {
  return note || localOnly.length ? <div className="mp-notes">{note && <p role="note" data-engine-cloud-note>{note}</p>}{localOnly.map((engine) => <p key={engine} role="note" data-engine-local-only={engine}>{t("engines.cloud.localOnly", { engine })}</p>)}</div> : null;
}

/** Two columns under the chip, or in the page of a bot's settings. One size in every state. */
function Columns({ p, inPage }: { p: Picker; inPage: boolean }) {
  const { ref, style } = usePopoverClamp(p.root, inPage);
  const hideThumb = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(hideThumb.current), []);
  // In a page it can open below the window's edge: it comes into view as a whole.
  useEffect(() => { if (inPage) ref.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  const input = useRef<HTMLInputElement>(null);
  const name = p.target ? engineName(p.target) : sw("picker.add");
  const choices = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>(".mp-right [data-model-choice]:not(:disabled)") ?? [])];
  const toModels = () => (choices().find(row => row.getAttribute("aria-checked") === "true") ?? choices().find(row => !row.hasAttribute("data-flux-lean")) ?? choices()[0] ?? ref.current?.querySelector<HTMLElement>(".mp-right button:not(:disabled)"))?.focus();
  const toAccount = () => ref.current?.querySelector<HTMLElement>(".mp-left [data-open]")?.focus();
  // Opens on the model in use; a search that was handed over opens on the search. The catalogs can come a moment later, and
  // then the focus follows once, unless the person has already moved.
  const placed = useRef<Element | null | undefined>(undefined);
  const chosen = p.rows.find((row) => row.chosen)?.route.key;
  useLayoutEffect(() => {
    if (placed.current !== undefined && document.activeElement !== placed.current) return;
    if (p.query || p.searching.current) input.current?.focus(); else if (chosen && !p.locked) toModels(); else toAccount();
    placed.current = document.activeElement;
  }, [chosen]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement, typing = target === input.current;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || target.closest(".mp-foot, [data-engine-setup], select, textarea") || (target instanceof HTMLInputElement && !typing)) return;
    const take = (move?: () => void) => { event.preventDefault(); move?.(); };
    const down = event.key === "ArrowDown", up = event.key === "ArrowUp", right = event.key === "ArrowRight", left = event.key === "ArrowLeft";
    if (typing) { if (down) take(() => choices()[0]?.focus()); return; }
    if (target.closest(".mp-left")) {
      if (right) return take(toModels);
      if (!down && !up) return type(event);
      const all = [...ref.current!.querySelectorAll<HTMLButtonElement>(".mp-left .mp-acct, .mp-left .mp-fold")], index = all.indexOf(target as HTMLButtonElement);
      const next = all[(index + (down ? 1 : -1) + all.length) % all.length];
      return take(() => { p.setQuery(""); if (next?.matches(".mp-acct")) next.click(); next?.focus(); });
    }
    const all = choices(), index = all.indexOf(target.closest<HTMLButtonElement>("[data-model-choice]")!);
    const lean = target.closest("[data-flux-lean]");
    const beside = lean && (left ? lean.previousElementSibling : right ? lean.nextElementSibling : null) as HTMLElement | null;
    if (beside) return take(() => beside.focus());
    if (left) return take(toAccount);
    if (down || up) return take(() => (index < 0 ? all[0] : all[(index + (down ? 1 : -1) + all.length) % all.length])?.focus());
    type(event);
  };
  // Typing anywhere goes to the search: the key lands in the field it has just focused.
  const type = (event: ReactKeyboardEvent) => { if (event.key.length === 1 && event.key !== " ") input.current?.focus(); };
  const { target } = p;
  const about = target === p.fuigo ? word("fuigo") : target ? [
    target.driverKind === "claudeAgent" ? word("claude") : target.driverKind === "codex" ? word("codex") : word("other", { name }),
    p.rows.some(row => row.model.payer === "flux") && word("also"),
  ].filter(Boolean).join(" ") : "";
  const { title } = p;
  const maxHeight = style?.maxHeight === 560 ? undefined : style?.maxHeight;
  return <div ref={ref} style={{ ...style, maxHeight }} role="dialog" aria-label={title} data-box-exempt="popover, its rows are the actions" data-model-picker-content className={`mp mp-pop${inPage ? " mp-page" : ""}`} onKeyDown={onKeyDown}>
    <div className="mp-left">
      <div className="mp-head"><span>{title}</span></div>
      <div className="mp-accts" role="tablist" aria-orientation="vertical" aria-label={title}
        onScroll={({ currentTarget }) => {
          currentTarget.toggleAttribute("data-scrolling", true);
          clearTimeout(hideThumb.current);
          hideThumb.current = setTimeout(() => currentTarget.removeAttribute("data-scrolling"), 600);
        }}>
        <Accounts p={p}/><EngineListNote note={p.state.engineNote} localOnly={p.state.localOnlyEngines}/></div>
      <div className="mp-pin"><AddAnother p={p}/></div>
    </div>
    <div className="mp-right relative" id="mp-models" role="tabpanel" aria-label={p.query ? word("find") : name}>
      {!p.query && <div className="mp-heading"><div className="mp-title">{target && <span className="mp-ink"><InstanceProviderMark instance={target} size={20}/></span>}<h3>{name}</h3>{target === p.fuigo && <Recommended/>}</div>
        {about && <p className="mp-about">{about}</p>}</div>}
      <Find p={p} input={input}/>
      <div key={p.query ? "found" : p.lookId} role="radiogroup" aria-label={p.query ? word("find") : sw("picker.models", { name })} className="mp-list" data-model-list>
        {p.query ? <><FoundLine p={p}/><FoundList p={p}/></> : <EngineBody p={p}/>}
      </div>
    </div>
    <Foot p={p} />
  </div>;
}

function Stack({ p }: { p: Picker }) {
  const input = useRef<HTMLInputElement>(null);
  const sheet = p.shape === "sheet";
  const box = useRef<HTMLDivElement>(null);
  // Up and down run through every account and model drawn; typing goes to the search, as in the two columns.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || target.closest(".mp-foot, select, textarea") || (target instanceof HTMLInputElement && target !== input.current)) return;
    const cell = target.closest("[data-flux-lean]");
    const beside = cell && (event.key === "ArrowLeft" ? cell.previousElementSibling : event.key === "ArrowRight" ? cell.nextElementSibling : null);
    if (beside instanceof HTMLElement) { event.preventDefault(); beside.focus(); return; }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) { if (target !== input.current && event.key.length === 1 && event.key !== " ") input.current?.focus(); return; }
    const all = [...box.current!.querySelectorAll<HTMLButtonElement>(".mp-acct, .mp-fold, button.mp-section, .mp-key, [data-model-choice]:not(:disabled)")], index = all.indexOf(target.closest<HTMLButtonElement>("button")!);
    if (!all.length) return;
    event.preventDefault();
    all[index < 0 ? 0 : (index + step + all.length) % all.length]!.focus();
  };
  const { title } = p;
  const body = <div ref={box} onKeyDown={onKeyDown} className={`mp mp-stack${sheet ? " mp-sheet" : " mp-in p-2"}`} data-model-picker-content {...(sheet ? {} : { role: "dialog", "aria-label": title, "data-box-exempt": "popover, its rows are the actions" })}>
    {!sheet && <h3 className="mp-head">{title}</h3>}
    <Find p={p} input={input} />
    {sheet && p.locked && <p className="mp-why">{lockedReason(p)}</p>}
    <div className="mp-scroll">{p.query ? <><FoundLine p={p} /><div role="radiogroup" aria-label={word("find")}><FoundList p={p} /></div></> : <>
      <Accounts p={p}><div className="mp-block" role="radiogroup" aria-label={p.target && engineName(p.target)} data-account-open={`engine:${p.lookId}`}><EngineBody p={p}/></div></Accounts>
      <div className={p.lookId === "add" ? "mp-open" : undefined}><AddAnother p={p} />{p.lookId === "add" && <div className="mp-block"><AddPanel p={p} /></div>}</div>
      <EngineListNote note={p.state.engineNote} localOnly={p.state.localOnlyEngines} />
    </>}</div>
    {!sheet && <Foot p={p} />}
  </div>;
  return sheet ? <PhoneSheet title={title} onClose={p.close} onEscape={p.query ? () => p.setQuery("") : p.close} footer={<div className="mp"><Foot p={p} /></div>}>{body}</PhoneSheet> : body;
}

export function ModelPickerDialog(props: ModelPickerDialogProps) {
  // A window that crosses the phone's width while the search is in use draws the other shape: the search keeps the focus.
  const narrow = useMediaQuery("(max-width: 555.98px)");
  const wide = useRoom(props.root, props.shape === "column", 540);
  const p = { ...usePicker(wide ? { ...props, shape: "columns" } : narrow && props.shape === "columns" ? { ...props, shape: "sheet" } : props), searching: useRef(false) };
  // A turn that starts with the menu open turns its rows off: the focus moves to the account, so Escape and the arrows still work.
  useEffect(() => {
    if (!p.locked) return;
    const timer = setTimeout(() => { const at = document.activeElement; if (!at || at === document.body || at.matches(":disabled")) (props.root.current?.querySelector<HTMLElement>(".mp-acct[aria-selected=true], .mp-acct[aria-expanded=true]") ?? props.root.current?.querySelector<HTMLElement>(".mp-acct"))?.focus(); });
    return () => clearTimeout(timer);
  }, [p.locked]);
  return p.shape === "columns" ? <Columns p={p} inPage={props.shape === "column"} /> : <Stack p={p} />;
}
