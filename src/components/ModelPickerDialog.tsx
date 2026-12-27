// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The model picker, version 4 (1.0.28): the accounts on the left, the models of the account looked at beside them. An account
// decides the engine and who pays together (src/lib/model-accounts.ts), so nothing here names an engine except "Runs on".
// Looking, searching and moving with the keys switch nothing: only pressing a model, an engine under "Runs on", an effort or
// "Use Flux credit" does. ModelPicker.tsx draws the chip with the first paint and owns what must outlive the menu; this module
// and its words (settings-copy.ts) are fetched on the first open (first-paint.test.ts).
// Three shapes, one content: two columns under the chip, one column in a bot's settings, and the phone's sheet.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Hexagon, KeyRound, LogIn, Monitor, Plus, RefreshCw, Search, Settings2, Split, Star } from "lucide-react";
import { computerEngineNote, engineSwitchLines } from "../../shared/engine-switch";
import { api, useStore, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { picturesElsewhereHint } from "@/lib/picture-hint";
import { usePopoverClamp } from "@/lib/popover-clamp";
import { useRoom } from "@/lib/box-room";
import { useMediaQuery } from "@/lib/media-query";
import { accountModels, modelAccounts, modelInUse, type AccountEngine, type ModelAccount } from "@/lib/model-accounts";
import { accountAbout, accountName, accountRows, accountStatus, accountUsage, costStep, fluxTier, foldRows, makerOf, modelLabel, nextLine, paysLine, rowNote, sameModelOnFlux, searchLine, searchRows, shortTime, usedUpText, type ModelRow } from "@/lib/model-picker-view";
import { modelMetadataReady, modelMetadataRevision, subscribeModelMetadata } from "@/lib/model-metadata";
import { planAgo, planClock, planNow, type PlanClock, type PlanUsageRow } from "@/lib/plan-usage-view";
import { FLUX_ACCOUNT, accountOf, pickerKey, type PickerModel } from "@/lib/provider-model-picker";
import { contextLabel, isPricePending, modelPriceLabel, dollarOfTokens, priceBandNote, PRICE_UNKNOWN } from "@/lib/provider-model-picker-dialog";
import { currentLocalEngineLogin, engineSignInSurface } from "@/lib/engine-signin-surface";
import { fluxDesktopSigninEnabled } from "@/lib/feature-flags";
import { signInFluxAgain } from "@/lib/bot-email";
import { effortChoices, withSaved } from "@/lib/effort-label";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { signInPickerNote } from "@/lib/model-signin-picker";
import { ActionLine, Button, useButtonAction } from "./ui/Button";
import { Segmented } from "./ui/Segmented";
import { PhoneSheet } from "./phone/PhoneSheet";
import { EngineSetup } from "./EngineSetup";
import { EngineSignInButton } from "./EngineSignInButton";
import { ModelRouteRow } from "./ModelRouteRow";
import { connectionMark, InstanceProviderMark, PresetProviderMark, ProviderMark } from "./ProviderIcons";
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
  pick: (selection: ModelSelection, line: typeof savedLine) => void;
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

function AccountMark({ account, size = 20 }: { account: ModelAccount; size?: number }) {
  if (account.kind === "flux") return <ProviderMark driverKind="fuigoAgent" size={size} />;
  if (account.kind === "through") return <span className="mp-ink"><Hexagon size={size} /></span>;
  return <span className="mp-ink">{account.kind === "local" ? <Monitor size={size} />
    : account.engine ? <InstanceProviderMark instance={account.engine as unknown as InstanceInfo} size={size} />
      : <ConnectionMark preset={account.connection?.preset} size={size} />}</span>;
}
function ConnectionMark({ preset, size }: { preset?: string; size: number }) {
  const mark = connectionMark(preset);
  return mark ? <PresetProviderMark preset={mark} size={size} /> : <Hexagon size={size} />;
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

function savedLine(selection: ModelSelection, instances: InstanceInfo[], connections: PublicProviderConnection[]) {
  const engines = instances as unknown as AccountEngine[];
  const models = accountModels(engines, connections), model = modelInUse(models, selection);
  const account = model && modelAccounts(engines, connections, models, selection).accounts.find(a => a.id === model.account);
  const route = model?.routes.find(row => row.key === pickerKey(selection));
  return model && account && route ? nextLine(account, model.payer, modelLabel(route, account)) : "";
}

/** Everything the three shapes draw from. */
function usePicker(props: ModelPickerDialogProps) {
  const { bot, threadId, instances, connections, prefs, query, pick, refresh, locked } = props;
  const { state, dispatch } = useStore();
  const metadata = useSyncExternalStore(subscribeModelMetadata, modelMetadataRevision, modelMetadataRevision);
  const selection = bot.modelSelection, currentKey = pickerKey(selection);
  const active = instances.find((instance) => instance.instanceId === selection.instanceId);
  const engines = instances as unknown as AccountEngine[];
  const models = useMemo(() => accountModels(engines, connections), [engines, connections, metadata]);
  const { accounts, more } = useMemo(() => modelAccounts(engines, connections, models, selection), [engines, connections, models, selection]);
  const inUseId = accountOf(selection, active, connections);
  // Null follows the account in use while the catalogs are still arriving; "" is none open (one column), "add" the last row.
  const [looked, setLooked] = useState<string | null>(null);
  const [chosenEngine, setChosenEngine] = useState<{ account: string; engine: string }>();
  const lookId = looked ?? (selection.instanceId || selection.model ? inUseId : FLUX_ACCOUNT);
  const look = accounts.find((account) => account.id === lookId);
  const inUse = lookId === inUseId;
  const current = useMemo(() => modelInUse(models, selection), [models, selection]);
  const runnable = useMemo(() => {
    const ids = new Set(models.filter((model) => model.account === lookId).flatMap((model) => model.routes.map((route) => route.selection.instanceId)));
    return instances.filter((instance) => ids.has(instance.instanceId)).sort((a, b) => Number(b.driverKind === "fuigoAgent") - Number(a.driverKind === "fuigoAgent"));
  }, [models, lookId, instances]);
  const wanted = chosenEngine?.account === lookId ? chosenEngine.engine : inUse ? selection.instanceId : undefined;
  const runsOn = runnable.find((instance) => instance.instanceId === wanted) ?? runnable[0];
  const rowSettings = { favorites: prefs.favorites, currentKey, runsOn: runsOn?.instanceId };
  const rows = useMemo(() => look ? accountRows(look, models, rowSettings) : [], [look, models, prefs.favorites, currentKey, runsOn]);
  const chosenFor = (id: string) => chosenEngine?.account === id ? chosenEngine.engine : id === inUseId ? selection.instanceId : undefined;
  const found = useMemo(() => searchRows(query, accounts, models, { ...rowSettings, runsOn: chosenFor }), [query, accounts, models, prefs.favorites, currentKey, connections, chosenEngine, inUseId]);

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
    for (const account of accounts) dates.push(account.connection?.signIn?.pausedUntil ?? null);
    const next = Math.min(...dates.filter((at): at is number => at !== null && at > now));
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setUsage({ ...usage }), Math.min(next - now, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [usage, accounts, now]);
  const usageOf = (account: ModelAccount | undefined) => accountUsage(account, usage.rows, bot.name, now);
  // Said only where the chat uses that plan.
  const usedUntil = usageOf(accounts.find((account) => account.id === inUseId)).usedUntil;

  const choose = (row: ModelRow) => { if (!locked) pick(row.route.selection, savedLine); };
  const runOn = (engine: string) => {
    if (locked) return;
    const route = inUse ? current?.routes.find((candidate) => candidate.selection.instanceId === engine) : undefined;
    if (route && look && current) pick(route.selection, savedLine);
    else setChosenEngine({ account: lookId, engine });
  };
  const flux = accounts[0]!;
  const onFlux = flux.state === "ready" ? sameModelOnFlux(models, current) : undefined;
  const useFlux = () => {
    const row = onFlux && accountRows(flux, [onFlux], { favorites: [], currentKey })[0];
    if (row) choose(row); else setLooked(FLUX_ACCOUNT);
  };

  const status = (account: ModelAccount) => accountStatus(account, { elsewhere: signInSurface() === "elsewhere", ...(account.id === inUseId && usedUntil !== undefined ? { usedUntil } : {}) });
  // Everything that would change with the engine that would run it (the old Engine menu's lines), said once, before a pick.
  const target = inUse && !chosenEngine ? active : runsOn;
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
  return { ...props, state, now, selection, active, accounts, more, inUseId, lookId, look, inUse, current, runnable, runsOn, chosenFor, rows, found, usageOf, usedUntil, onFlux, flux, choose, runOn, useFlux, status, switchNotes, target, followsBot, setThinking, setEffort, keep, refresh, setLook: setLooked };
}
type Picker = ReturnType<typeof usePicker> & { searching: RefObject<boolean> };
const signInSurface = () => engineSignInSurface(currentLocalEngineLogin(), typeof document === "undefined" ? undefined : document);

function Accounts({ p, dense, children }: { p: Picker; dense: boolean; children?: (id: string) => ReactNode }) {
  const columns = p.shape === "columns";
  return <>{p.accounts.map((account) => {
    const open = account.id === p.lookId, status = p.status(account), name = accountName(account);
    const Chevron = open ? ChevronUp : ChevronDown;
    const button = <button key={account.id} type="button" data-account={account.id} data-account-state={account.state} data-open={open || undefined}
      {...(columns ? { role: "tab", "aria-selected": open, "aria-controls": "mp-models", tabIndex: open ? 0 : -1 } : { "aria-expanded": open })}
      className="mp-acct" onClick={() => p.setLook(!columns && open ? "" : account.id)}>
      <span className="mp-glyph" aria-hidden="true"><AccountMark account={account} size={dense ? 17 : 20} /></span>
      <span className="mp-words">
        <span className="mp-name"><span title={name}>{name}</span>{account.id === p.inUseId && <span className="mp-tag" data-in-use>{sw("picker.inUse")}</span>}</span>
        <span className="mp-status" title={status.text}><span className={status.used ? "mp-used" : status.ask ? "mp-ask" : undefined}>{dense ? status.short : status.text}</span></span>
      </span>
      {!columns && <Chevron size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
    </button>;
    return columns ? button : <div key={account.id} className={open ? "mp-open" : undefined}>{button}{open && children?.(account.id)}</div>;
  })}</>;
}
function AddAnother({ p }: { p: Picker }) {
  const open = p.lookId === "add";
  return <button type="button" data-add-account data-open={open || undefined} {...(p.shape === "columns" ? {} : { "aria-expanded": open })} className="mp-acct" onClick={() => p.setLook(open && p.shape !== "columns" ? "" : "add")}>
    <span className="mp-glyph" aria-hidden="true"><Plus size={18} /></span>
    <span className="mp-words"><span className="mp-name"><span>{sw("picker.add")}</span></span><span className="mp-status">{p.more ? sw("picker.add.count", { count: p.more }) : sw("picker.add.key")}</span></span>
  </button>;
}
/** Every way to have one more account: the engines, a pasted key, a model that runs here. */
function AddPanel({ p }: { p: Picker }) {
  const door = (place: "top" | "engines" | "key" | "local", key: string, Icon: typeof LogIn) => <button type="button" data-add-door={place} className="mp-row" onClick={() => p.settings(place)}>
    <span className="mp-ink"><Icon size={16} aria-hidden="true" fill="none" /></span><span className="mp-words"><b>{sw(place === "top" ? "picker.manage" : `picker.add.${key}`)}</b>{place !== "top" && <small>{sw(`picker.add.${key}.text`)}</small>}</span><ChevronRight size={16} aria-hidden="true" className="text-ink-secondary" />
  </button>;
  return <div data-add-panel><p className="mp-about">{sw("picker.add.text")}</p><div className="mt-2">{door("engines", "engine", LogIn)}{door("key", "own", KeyRound)}{door("local", "local", Monitor)}{door("top", "manage", Settings2)}</div></div>;
}

function Row({ p, row, tabStop, onFocus, pays = false }: { p: Picker; row: ModelRow; tabStop: boolean; onFocus: () => void; pays?: boolean }) {
  const note = rowNote(row.route), step = ["subscription", "local", "cloud", "through", "unknown"].includes(row.model.payer) ? undefined : costStep(row.route);
  // The engine that would answer, whenever it is not the one the person sees or uses now.
  const shown = pays ? p.chosenFor(row.account.id) ?? row.account.engine?.instanceId ?? p.selection.instanceId : p.runsOn?.instanceId;
  const other = shown && row.route.selection.instanceId !== shown ? p.instances.find((instance) => instance.instanceId === row.route.selection.instanceId)?.displayName : undefined;
  const second = pays ? [row.account.kind === "local" && row.route.localServer, paysLine(row.account, row.model.payer)].filter(Boolean).join(" · ") : note.text;
  return <div className="mp-item">
    <button type="button" role="radio" aria-checked={row.chosen} data-model-choice data-model-key={row.route.key} disabled={p.locked} tabIndex={tabStop ? 0 : -1} onFocus={onFocus} onClick={() => p.choose(row)}
      title={pickerRowTitle(row.route, p.instances.find((instance) => instance.instanceId === row.route.selection.instanceId)?.capabilities?.images)} className="mp-row">
      <MakerMark row={row} />
      <span className="mp-words"><b>{row.label}</b>{second && <small data-row-pays={pays || undefined}>{second}</small>}{other && <small data-row-engine>{sw("picker.via", { engine: other })}</small>}{note.warning && <small data-warning>{note.warning}</small>}</span>
      {row.chosen && <Check size={16} aria-hidden="true" className="shrink-0" />}
      <Cost step={step} />
    </button>
    <button type="button" tabIndex={tabStop ? 0 : -1} aria-pressed={row.favorite} aria-label={sw(row.favorite ? "picker.unfavorite" : "picker.favorite", { model: row.label })} title={sw(row.favorite ? "picker.unfavorite" : "picker.favorite", { model: row.label })} onClick={() => p.keep(row)} className="mp-star"><Star size={14} aria-hidden="true" /></button>
  </div>;
}
const Bars = ({ lit }: { lit: number }) => <span className="mp-bars" aria-hidden="true">{[1, 2, 3].map((bar) => <i key={bar} data-lit={bar <= lit || undefined} />)}</span>;

/** "Let Murage choose" and the three ways to lean it. */
function FluxChoices({ p, rows, tabKey, onFocus }: { p: Picker; rows: ModelRow[]; tabKey?: string; onFocus: (key: string) => void }) {
  const auto = rows.find((row) => fluxTier(row) === "auto");
  const cells = (["fast", "standard", "reasoning"] as const).flatMap((tier, index) => { const row = rows.find((candidate) => fluxTier(candidate) === tier); return row ? [{ tier, row, step: index + 1 as 1 | 2 | 3 }] : []; });
  const common = (row: ModelRow) => ({ type: "button" as const, role: "radio", "aria-checked": row.chosen, "data-model-choice": true, "data-model-key": row.route.key, disabled: p.locked, tabIndex: row.route.key === tabKey ? 0 : -1, onFocus: () => onFocus(row.route.key), onClick: () => p.choose(row) });
  return <>
    {auto && <button {...common(auto)} title={pickerRowTitle(auto.route)} className={`mp-hero${auto.chosen ? " mp-on" : ""}`}>
      <span className="mp-spark" aria-hidden="true"><Split size={20} className="rotate-90" /></span>
      <span className="mp-words"><span className="mp-name" style={{ fontSize: 14.5 }}><span>{sw("picker.auto")}</span>{p.shape === "columns" && <span className="mp-soft">{sw("modelPicker.recommended")}</span>}</span><span className="mp-status">{sw("picker.auto.text")}</span></span>
      <span className="mp-side">{auto.chosen ? <Check size={16} aria-hidden="true" /> : <span aria-hidden="true" className="mp-nocheck" />}<span className="mp-cost" title={costTitle()}><span aria-hidden="true">{sw("picker.auto.range")}</span><span className="sr-only">{sw("picker.costRange")}</span></span></span>
    </button>}
    {cells.length > 0 && <div className="mp-trough">{cells.map(({ tier, row, step }) => <button key={tier} {...common(row)} data-flux-lean={tier} title={pickerRowTitle(row.route)} className="mp-cell">
      <b><Bars lit={step} />{sw(`picker.tier.${tier}`)}</b><span><span className="truncate">{sw(`picker.tier.${tier}.text`)}</span><Cost step={step} /></span>
    </button>)}</div>}
  </>;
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
  return <div className="mp-card" data-used role="status">
    <b>{usedUpText(p.usedUntil)}</b>
    <span>{sw(!ready ? "picker.used.wait" : p.onFlux ? "picker.used.same" : "picker.used.other", { bot })}</span>
    {ready && <Button kind="primary" disabled={p.locked} onClick={p.useFlux}>{sw("picker.used.button")}</Button>}
  </div>;
}
/** What could not be read just now. Said while searching too: the list searched is the last one that was read. */
const failures = (p: Picker): ReactNode[] => [p.error && <p key="error" role="alert">{p.error}</p>, p.fleetError && <p key="fleet" role="status" data-model-picker-fleet-error data-warning>{p.fleetError}</p>].filter(Boolean);
/** Every note about the account looked at, in this one place, each only when it applies. */
function Notes({ p }: { p: Picker }) {
  const { look, target } = p;
  const lines: ReactNode[] = failures(p);
  if (p.inUse && p.followsBot) lines.push(<p key="follows" data-follows-bot-model>{sw("slik.followsBot", { bot: p.bot.name })}</p>);
  if (p.inUse && p.loaded && p.selection.model && !p.current) lines.push(<p key="gone" data-current-unavailable data-warning>{sw("picker.unavailable", { bot: p.bot.name, model: p.selectedLabel })}</p>);
  if (look?.state === "ready" && target?.models.note) lines.push(<p key="catalog" role="note" data-model-catalog-note>{target.models.note}</p>);
  const gap = look?.kind === "engine" ? signInPickerNote(look.engine?.driverKind, p.connections) : "";
  if (gap) lines.push(<p key="gap" data-signin-engine-note>{gap}</p>);
  if (p.rows.some((row) => row.route.stale)) lines.push(<p key="stale" data-stale-catalog>{sw("picker.stale")}</p>);
  if (look?.state === "ready") for (const line of p.switchNotes) lines.push(<p key={line} data-engine-switch-notice>{line}</p>);
  const route = look?.state === "ready" && (look.kind === "engine" || (look.kind === "flux" && target?.driverKind === "fuigoAgent")) ? target : undefined;
  // Signed out, but providers set up inside the engine still work: its own models come back with the sign-in.
  const signIn = look?.state === "ready" && look.kind === "engine" && look.engine?.snapshot.authenticated === false;
  return <>{signIn && <NotReady p={p} account={{ ...look, state: "sign-in" }} />}{lines.length > 0 && <div className="mp-notes" data-picker-notes>{lines}</div>}{route && <ModelRouteRow engine={route} manage={() => p.settings("engines")} className="mt-2 px-1" />}</>;
}

function ConnectFlux({ p }: { p: Picker }) {
  const { dispatch } = useStore();
  const here = signInSurface() !== "elsewhere" || Boolean(window.muragebox);
  const canOpen = fluxDesktopSigninEnabled(p.state.config) && Boolean(window.muragebox?.fluxSignin);
  const connect = useButtonAction(async () => {
    const failed = await signInFluxAgain(undefined, undefined, () => { void api("/api/config").then((config) => dispatch({ type: "configStatus", config }), () => { /* the next config frame brings it */ }); });
    if (failed) throw new Error(failed);
    await p.refresh(true);
  }, { working: sw("picker.connect.working"), done: sw("picker.connect.button") });
  if (!here && p.shape === "sheet") return <div className="mp-card"><p>{sw("picker.connect.elsewhere")}</p></div>;
  return <div className="mp-card" data-connect-flux><p>{sw("picker.connect.text")}</p>
    <div className="mp-card-row">{canOpen ? <Button kind="primary" action={connect}>{sw("picker.connect.button")}</Button> : <Button kind="primary" onClick={() => p.settings("top")}>{sw("picker.connect.button")}</Button>}
      <span>{sw(canOpen ? "picker.connect.opens" : "picker.connect.settings")}</span></div>
    <ActionLine action={connect} />
  </div>;
}
/** An account with no models to show yet, and the one step that brings them. Nothing switches until a model is picked. */
function NotReady({ p, account }: { p: Picker; account: ModelAccount }) {
  const name = accountName(account), engine = account.engine as unknown as InstanceInfo | undefined;
  if (account.kind === "flux") return <ConnectFlux p={p} />;
  if (account.state === "sign-in" && engine) {
    const surface = signInSurface();
    if (surface === "elsewhere") return <div className="mp-card"><p>{sw("picker.signIn.elsewhere", { name })}</p></div>;
    if (surface === "cloud-home") return <EngineSetup instance={engine} />;
    return <div className="mp-card" data-account-sign-in><p>{sw("picker.signIn.text", { bot: p.bot.name })}</p><div className="mp-card-row"><EngineSignInButton instanceId={engine.instanceId} name={name} command={engine.install?.signInCommand} onDone={() => void p.refresh(true)} /><span>{sw("picker.connect.opens")}</span></div></div>;
  }
  if (engine && account.state === "off") return <div className="mp-card"><p>{sw("picker.broken.off", { name })}</p><ModelRouteRow engine={engine} manage={() => p.settings("engines")} /></div>;
  return <><div className="mp-card" data-account-broken>
    <p>{account.state === "sign-in" ? sw("picker.signIn.connection", { name }) : account.state === "off" ? sw("picker.broken.off", { name }) : engine?.snapshot.reason ?? account.connection?.catalog.error?.message ?? sw("picker.broken.text", { name })}</p>
    <div className="mp-card-row"><Button icon={RefreshCw} aria-busy={p.refreshing || undefined} onClick={() => void p.refresh(true)}>{sw("picker.broken.again")}</Button>{!engine && <Button kind="quiet" onClick={() => p.settings("top")}>{sw("picker.openSettings")}</Button>}</div>
  </div>{engine?.install && engine.snapshot.state !== "available" && <EngineSetup instance={engine} />}</>;
}

function RunsCard({ p, onDone }: { p: Picker; onDone: () => void }) {
  const flux = p.look?.kind === "flux";
  return <div className="mp-runs" data-runs-card role="radiogroup" aria-label={sw("picker.runs.title")} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onDone(); } }}>
    <b>{sw("picker.runs.title")}</b><p>{sw(flux ? "picker.runs.text" : "picker.runs.textOther")}</p>
    {p.runnable.map((engine) => { const on = engine.instanceId === p.runsOn?.instanceId; return <button key={engine.instanceId} type="button" role="radio" aria-checked={on} data-runs-engine={engine.instanceId} disabled={p.locked} autoFocus={on} className="mp-row" onClick={() => { p.runOn(engine.instanceId); onDone(); }}>
      <span className={engine.driverKind === "fuigoAgent" ? undefined : "mp-ink"}><InstanceProviderMark instance={engine} size={15} /></span><span className="mp-words"><b>{engine.displayName}</b></span>{engine.driverKind === "fuigoAgent" && <span className="mp-soft">{sw("picker.runs.ours")}</span>}{on && <Check size={16} aria-hidden="true" />}
    </button>; })}
  </div>;
}

function Find({ p, input }: { p: Picker; input: RefObject<HTMLInputElement | null> }) {
  useEffect(() => { if (p.searching.current) input.current?.focus(); }, []);
  return <div className="mp-find"><Search size={16} aria-hidden="true" /><input ref={input} type="search" onFocus={() => { p.searching.current = true; }} onBlur={() => { p.searching.current = false; }} value={p.query} onChange={(event) => p.setQuery(event.target.value)} placeholder={sw("picker.find")} aria-label={sw("picker.find")} autoComplete="off" spellCheck={false} />
    <button type="button" className="grid size-8 shrink-0 place-items-center rounded-lg text-ink-secondary hover:bg-control" aria-label={t("workspacePane.refresh")} title={t("workspacePane.refresh")} disabled={p.refreshing} onClick={() => void p.refresh(true)}><RefreshCw size={15} aria-hidden="true" /></button>
  </div>;
}
/** The models of the account looked at, as parts each shape puts in its own places: the Flux choices, the list and its dated note. */
function useModels(p: Picker, all = false) {
  const look = p.look, flux = look?.kind === "flux", columns = p.shape === "columns";
  const short = useMediaQuery("(max-height: 639.98px)") && !columns;
  const nothing = { of: p.lookId, more: 0, older: false, at: undefined as string | undefined };
  const [kept, setKept] = useState(nothing);
  // Another account starts folded again, on its own first row.
  const open = kept.of === p.lookId ? kept : nothing, set = (next: Partial<typeof nothing>) => setKept({ ...open, ...next });
  if (!look) return { choices: null, list: null, plain: 0 };
  const plain = p.rows.filter((row) => !fluxTier(row)), own = plain.filter((row) => row.model.payer === "provider" && look.payer !== "provider");
  const { lead, more, older } = foldRows(plain.filter((row) => !own.includes(row)), all ? 50 : short ? 2 : flux ? 4 : 30, flux);
  const first = p.rows.find((row) => row.chosen) ?? (all ? undefined : p.rows.find((row) => fluxTier(row) === "auto")) ?? lead[0] ?? own[0];
  const tabKey = open.at && p.rows.some((row) => row.route.key === open.at) ? open.at : first?.route.key;
  const draw = (row: ModelRow) => <Row key={row.route.key} p={p} row={row} tabStop={row.route.key === tabKey} onFocus={() => set({ at: row.route.key })} />;
  return {
    plain: plain.length,
    choices: flux ? <FluxChoices p={p} rows={p.rows} tabKey={tabKey} onFocus={(at) => set({ at })} /> : null,
    list: <>
      {lead.map(draw)}{more.slice(0, open.more).map(draw)}
      {more.length > open.more && <button type="button" data-more-models className="mp-fold" aria-expanded={false} onClick={() => set({ more: open.more + 50 })}><ChevronRight size={16} aria-hidden="true" /><span>{sw("picker.more")}</span><span>{more.length - open.more}</span></button>}
      {older.length > 0 && <button type="button" data-older-models className="mp-fold" aria-expanded={open.older} onClick={() => set({ older: !open.older })}><ChevronRight size={16} aria-hidden="true" /><span>{sw("picker.older")}</span><span>{older.length}</span></button>}
      {open.older && older.map(draw)}
      {own.length > 0 && <><p className="mp-sub" data-own-providers>{sw("picker.ownProviders")}</p>{own.map(draw)}</>}
    </>,
  };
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
const FoundLine = ({ p }: { p: Picker }) => { const failed = failures(p); return <>{failed.length > 0 && <div className="mp-notes" data-picker-notes>{failed}</div>}<p className="mp-sub" role="status" data-search-line>{searchLine(p.found)}</p></>; };

/** Whether Flux runs on Fuigo here, so the line that says so is only shown while it is true. */
const onFuigo = (p: Picker) => !p.runsOn || p.runsOn.driverKind === "fuigoAgent";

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
  const looking = Boolean(p.look) && !p.inUse;
  const using = p.accounts.find((account) => account.id === p.inUseId);
  const control = (label: string, options: { value: string; label: string }[], value: string, set: (value?: string) => void, strip: boolean) => options.length > 1 && <fieldset className="mp-effort" disabled={p.locked}><span aria-hidden="true">{label}</span>
    {strip ? <Segmented label={label} options={options} value={value} onPick={(next) => set(next || undefined)} />
      : <select aria-label={label} value={value} onChange={(event) => set(event.target.value || undefined)}>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select>}
  </fieldset>;
  return <div className="mp-foot" data-locked={p.locked || undefined}>
    {p.locked ? <p role="status" data-thread-model-busy>{lockedReason(p)}</p>
      : looking && selection.model ? <p role="status" data-just-looking>{sw("picker.looking", { bot: bot.name, current: [using && accountName(using), p.selectedLabel].filter(Boolean).join(", ") })}</p> : null}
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
  // In a page it can open below the window's edge: it comes into view as a whole.
  useEffect(() => { if (inPage) ref.current?.scrollIntoView?.({ block: "nearest" }); }, []);
  const input = useRef<HTMLInputElement>(null);
  const [runs, setRuns] = useState(false);
  const { look } = p, name = look ? accountName(look) : sw("picker.add");
  const choices = () => [...(ref.current?.querySelectorAll<HTMLButtonElement>(".mp-right [data-model-choice]:not(:disabled)") ?? [])];
  const toModels = () => (choices().find((row) => row.tabIndex === 0) ?? choices()[0] ?? ref.current?.querySelector<HTMLElement>(".mp-right button:not(:disabled)"))?.focus();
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
  useEffect(() => setRuns(false), [p.lookId, p.query]);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement, typing = target === input.current;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || target.closest(".mp-foot, .mp-runs, [data-engine-setup], select, textarea") || (target instanceof HTMLInputElement && !typing)) return;
    const take = (move?: () => void) => { event.preventDefault(); move?.(); };
    const down = event.key === "ArrowDown", up = event.key === "ArrowUp", right = event.key === "ArrowRight", left = event.key === "ArrowLeft";
    if (typing) { if (down) take(() => choices()[0]?.focus()); return; }
    if (target.closest(".mp-left")) {
      if (right) return take(toModels);
      if (!down && !up) return type(event);
      const all = [...ref.current!.querySelectorAll<HTMLButtonElement>(".mp-left .mp-acct")], index = all.indexOf(target as HTMLButtonElement);
      const next = all[(index + (down ? 1 : -1) + all.length) % all.length];
      return take(() => { p.setQuery(""); next?.click(); next?.focus(); });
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
  const ready = look?.state === "ready", models = useModels(p);
  return <div ref={ref} style={style} role="dialog" aria-label={sw("picker.uses", { bot: p.bot.name })} data-box-exempt="popover, its rows are the actions" data-model-picker-content className={`mp mp-pop${inPage ? " mp-page" : ""}`} onKeyDown={onKeyDown}>
    <div className="mp-left">
      <div className="mp-head"><span>{sw("picker.uses", { bot: p.bot.name })}</span></div>
      <div className="mp-accts" role="tablist" aria-orientation="vertical" aria-label={sw("picker.accounts")} data-dense={p.accounts.length > 7 || undefined}><Accounts p={p} dense={p.accounts.length > 7} /><EngineListNote note={p.state.engineNote} localOnly={p.state.localOnlyEngines} /></div>
      <div className="mp-pin"><AddAnother p={p} /></div>
    </div>
    <div className="mp-right relative" id="mp-models" role="tabpanel" aria-label={name}>
      {!p.query && <>
        <div className="mp-title"><h3>{name}</h3>{ready && p.runnable.length > 1 && p.runsOn && <button type="button" data-runs-on aria-expanded={runs} className="mp-link" onClick={() => setRuns(!runs)}>{sw("picker.runsOn", { engine: p.runsOn.displayName })}<ChevronDown size={14} aria-hidden="true" /></button>}</div>
        {look?.kind === "flux" && onFuigo(p) && <p className="mp-about" data-flux-ours>{sw("picker.about.flux")}</p>}
        {ready && <p className="mp-about" data-account-about>{accountAbout(look)}</p>}
        {ready && <PlanStrip p={p} account={look} />}{ready && <UsedUp p={p} />}
        <Notes p={p} />
        {runs && <RunsCard p={p} onDone={() => { setRuns(false); ref.current?.querySelector<HTMLElement>("[data-runs-on]")?.focus(); }} />}
      </>}
      {/* The search keeps its place in the page while the rest changes around it, so the first letter does not lose the focus. */}
      <div role="radiogroup" aria-label={p.query ? sw("picker.find") : look ? sw("picker.models", { name }) : name} className="flex min-h-0 flex-1 flex-col">
        <div>{!p.query && ready && models.choices}{!p.query && ready && !runs && models.choices && models.plain > 0 && <p className="mp-sub" style={{ paddingBottom: 0 }}>{sw("picker.exact")}</p>}</div>
        <div hidden={runs && !p.query}><Find p={p} input={input} /></div>
        {p.query && <FoundLine p={p} />}
        <div key={p.query ? "found" : p.lookId} className="mp-list" data-model-list>{p.query ? <FoundList p={p} /> : ready ? models.list : look ? <NotReady p={p} account={look} /> : <AddPanel p={p} />}</div>
      </div>
    </div>
    <Foot p={p} />
  </div>;
}

/** The same accounts in one column, each opening in place: a bot's settings and the phone's sheet. */
function Stack({ p }: { p: Picker }) {
  const input = useRef<HTMLInputElement>(null);
  const [exact, setExact] = useState(false), [runs, setRuns] = useState(false);
  const { look } = p, dense = p.accounts.length > 7, sheet = p.shape === "sheet";
  const box = useRef<HTMLDivElement>(null);
  // A step that takes the pressed button away gives the focus to the one that leads on or back.
  const focusOn = (css: string) => setTimeout(() => box.current?.querySelector<HTMLElement>(css)?.focus());
  const runsRow = look && p.runnable.length > 1 && p.runsOn && <>
    <button type="button" data-runs-on aria-expanded={runs} className="mp-fold" onClick={() => setRuns(!runs)}><Split size={16} aria-hidden="true" /><span>{sw("picker.runsOn", { engine: p.runsOn.displayName })}</span><span>{sw("picker.runs.change")}</span></button>
    {runs && <RunsCard p={p} onDone={() => { setRuns(false); focusOn("[data-runs-on]"); }} />}</>;
  const models = useModels(p, exact && look?.kind === "flux"), pins = models.plain;
  const group = (body: ReactNode) => look && <div role="radiogroup" aria-label={sw("picker.models", { name: accountName(look) })}>{body}</div>;
  const block = (): ReactNode => !look ? null : <div className="mp-block" data-account-open={look.id}>
    {look.kind === "flux" && onFuigo(p) && <p className="mp-about" data-flux-ours>{sw("picker.about.flux")}</p>}
    {look.state === "ready" && <p className="mp-about" data-account-about>{accountAbout(look)}</p>}
    {look.state === "ready" && <PlanStrip p={p} account={look} />}{look.state === "ready" && <UsedUp p={p} />}
    <Notes p={p} />
    {look.state !== "ready" ? <NotReady p={p} account={look} /> : look.kind === "flux" ? <>{group(models.choices)}
      {pins > 0 && <button type="button" data-exact-model className="mp-fold mt-1" aria-expanded={false} onClick={() => { setExact(true); focusOn("[data-exact-back]"); }}><ChevronRight size={16} aria-hidden="true" /><span>{sw("picker.exactPhone")}</span><span>{pins}</span></button>}</>
      : <>{group(models.list)}{runsRow}</>}
  </div>;
  // Up and down run through every account and model drawn; typing goes to the search, as in the two columns.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || target.closest(".mp-foot, .mp-runs, select, textarea") || (target instanceof HTMLInputElement && target !== input.current)) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step) { if (target !== input.current && event.key.length === 1 && event.key !== " ") input.current?.focus(); return; }
    const all = [...box.current!.querySelectorAll<HTMLButtonElement>(".mp-acct, [data-model-choice]:not(:disabled)")], index = all.indexOf(target.closest<HTMLButtonElement>("button")!);
    if (!all.length) return;
    event.preventDefault();
    all[index < 0 ? 0 : (index + step + all.length) % all.length]!.focus();
  };
  const body = <div ref={box} onKeyDown={onKeyDown} className={`mp mp-stack${sheet ? " mp-sheet" : " mp-in p-2"}`} data-dense={dense || undefined} {...(sheet ? { "data-model-picker-content": "" } : { role: "dialog", "aria-label": sw("picker.uses", { bot: p.bot.name }), "data-box-exempt": "popover, its rows are the actions", "data-model-picker-content": "" })}>
    {exact && !p.query && look?.kind === "flux" && <button type="button" data-exact-back className="mp-fold" onClick={() => { setExact(false); focusOn("[data-exact-model]"); }}><ChevronLeft size={18} aria-hidden="true" /><span>{sw("picker.back")}</span></button>}
    <Find p={p} input={input} />
    {/* The keyboard takes the sheet's foot away; the reason that is said there stands under the search meanwhile. */}
    {sheet && p.locked && <p className="mp-why">{lockedReason(p)}</p>}
    <div className="mp-scroll">{p.query ? <><FoundLine p={p} /><div role="radiogroup" aria-label={sw("picker.find")}><FoundList p={p} /></div></> : exact && look?.kind === "flux" ? <><p className="mp-about" data-account-about>{accountAbout(look)}</p>{group(models.list)}{runsRow}</> : <>
      <Accounts p={p} dense={dense}>{block}</Accounts>
      <div className={p.lookId === "add" ? "mp-open" : undefined}><AddAnother p={p} />{p.lookId === "add" && <div className="mp-block"><AddPanel p={p} /></div>}</div>
      <EngineListNote note={p.state.engineNote} localOnly={p.state.localOnlyEngines} />
    </>}</div>
    {!sheet && <Foot p={p} />}
  </div>;
  return sheet ? <PhoneSheet title={exact && !p.query ? sw("picker.models", { name: sw("picker.flux") }) : sw("picker.uses", { bot: p.bot.name })} onClose={p.close} footer={<div className="mp"><Foot p={p} /></div>}>{body}</PhoneSheet> : body;
}

export function ModelPickerDialog(props: ModelPickerDialogProps) {
  // A window that crosses the phone's width while the search is in use draws the other shape: the search keeps the focus.
  // A bot's settings with room for both columns (200 for the accounts, the three Flux choices uncut beside them) shows the same two as the chat.
  const wide = useRoom(props.root, props.shape === "column", 540);
  const p = { ...usePicker(wide ? { ...props, shape: "columns" } : props), searching: useRef(false) };
  // A turn that starts with the menu open turns its rows off: the focus moves to the account, so Escape and the arrows still work.
  useEffect(() => {
    if (!p.locked) return;
    const timer = setTimeout(() => { const at = document.activeElement; if (!at || at === document.body || at.matches(":disabled")) (props.root.current?.querySelector<HTMLElement>(".mp-acct[aria-selected=true], .mp-acct[aria-expanded=true]") ?? props.root.current?.querySelector<HTMLElement>(".mp-acct"))?.focus(); });
    return () => clearTimeout(timer);
  }, [p.locked]);
  return p.shape === "columns" ? <Columns p={p} inPage={props.shape === "column"} /> : <Stack p={p} />;
}
