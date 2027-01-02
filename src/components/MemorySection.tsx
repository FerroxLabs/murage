// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { LEARNING_LIMIT_ANCHOR, learningStillPaused } from "@/lib/learning-limit";
import { useDesktopSurface } from "@/lib/use-surface";
import { useAction } from "@/lib/use-action";
import { openDeepLink } from "@/lib/deep-link";
import { useMemoryRows } from "@/lib/memory-rows";
import { useMemoryWaiting } from "@/lib/use-memory-waiting";
import { useUpgradeContext } from "@/lib/memory-integrity-feed";
import type { SettingsPage } from "@/lib/settings-pages";
import {
  ceilingState, learnAsWeTalk, learnAsWeTalkPatch, learningConnectionLabel, raisedCeiling, requestLearningAction, skippedSliceRetry,
  type LearningAction, type LearningEvent, type LearningPage, type LearningSource, type MemoryLearning,
} from "@/lib/memory-learning";
import { ceilingStatusLine, learningEventLabel, learningRequestError, learningStatusLine, semanticPhrase, skippedSliceMessage } from "@/lib/memory-learning-text";
import { countText } from "@/lib/memory-words";
import { ActionButton, ActionStatus } from "./ActionButton";
import { AdvancedHost, AdvancedSection, AdvancedSlotTarget, Card, Part, Switch } from "./SettingsPrimitives";
import { MemorySettings, memoryModeDescription, type MemoryStatus } from "./MemorySettings";
import { memoryButtonClass } from "./MemoryReview";
import { SetRow } from "./settings/SettingRows";
import { Notice } from "./ui/Notice";
import { Button } from "./ui/Button";
import { Select } from "./ui/Field";
const buttonClass = `${memoryButtonClass} min-h-11`;
interface SectionStatus {
  mode: MemoryStatus["mode"]; learning?: MemoryLearning; configuration: { extractorInstanceId: string | null }; extractors: MemoryStatus["extractors"];
  records?: MemoryStatus["records"]; recordsMore?: MemoryStatus["recordsMore"]; semantic?: MemoryStatus["semantic"];
}
type Work = () => unknown | Promise<unknown>;

/** A switch that reacts on the press, says when it is slow, and ends with a line saying what happened (or why it did not). */
function ActionSwitch({ id, label, hint, checked, disabled = false, run, success, failure, settingControl }: { settingControl?: string; id: string; label: string; hint?: string; checked: boolean; disabled?: boolean; run: Work; success: string; failure?: string }) {
  const action = useAction(async () => { await run(); }, { pending: t("memoryPage.saving"), success, failure: failure ?? t("memoryPage.saveFailed"), slowHint: t("memoryPage.stillSaving") });
  return <div>
    <SetRow title={label} text={hint} actions={<>
      <span id={id} className="sr-only">{label}</span>
      <Switch className="settings-switch" data-setting-control={settingControl} aria-labelledby={id} checked={checked} disabled={disabled || action.pending} aria-busy={action.pending} onClick={() => void action.run()} />
    </>} />
    <ActionStatus action={action} className="px-4 [&:not(:empty)]:pb-3" />
  </div>;
}
/** A button with the shared pending, slow, progress and result behaviour. */
function ActionBtn({ label, pending = t("memoryPage.working"), run, success, failure, pauseOnResult = false, blocked = false, className = buttonClass, ...rest }: { label: string; pending?: string; run: Work; success: string | null; failure?: string; pauseOnResult?: boolean; blocked?: boolean; className?: string; "aria-pressed"?: boolean; "aria-describedby"?: string; "aria-label"?: string }) {
  const [stillPaused, setStillPaused] = useState(false);
  const action = useAction(async () => { const result = await run(); if (pauseOnResult) setStillPaused(learningStillPaused(result)); return result; }, { idle: label, pending, success: pauseOnResult ? result => learningStillPaused(result) ? t("settings.l6.paused.title") : success ?? "" : success, failure: failure ?? t("memoryPage.didNotWork"), slowHint: t("memoryPage.stillWorking") });
  return renderActionBtnResult(stillPaused, <ActionButton action={action} blocked={blocked} className={className} {...rest}>{label}</ActionButton>);
}
export function renderActionBtnResult(stillPaused: boolean, button: ReactNode) {
  if (stillPaused) return <span role="status">{t("settings.l6.paused.title")}</span>;
  return button;
}
function ConnectionSelect({ value, options, run }: { value: string; options: ReactNode; run: (next: string) => Promise<unknown> | unknown }) {
  const action = useAction(async (next: string) => { await run(next); }, { pending: t("memoryPage.saving"), success: t("memoryPage.connection.saved"), failure: t("memoryPage.saveFailed"), slowHint: t("memoryPage.stillSaving") });
  return <div className="space-y-1">
    <div className="space-y-1">{t("memoryPage.connection.label")}<Select label={t("memoryPage.connection.label")} data-setting-control="memory-connection-heading" disabled={action.pending} aria-busy={action.pending} value={value} onChange={event => void action.run(event.target.value)}>{options}</Select></div>
    <ActionStatus action={action} />
  </div>;
}
/** A retry the server no longer knows (404, MEMORY_SKIPPED_SLICE_UNKNOWN) was retried already. */
const isAlreadyRetried = (cause: unknown) => (cause as { status?: number } | null)?.status === 404 || (cause instanceof Error && cause.message.includes("MEMORY_SKIPPED_SLICE_UNKNOWN"));
const modeSentence = (mode: MemoryStatus["mode"]): string => ({
  active: t("memoryPage.modeSentence.active"),
  capture: t("memoryPage.modeSentence.capture"),
  paused: t("memoryPage.modeSentence.paused"),
  off: t("memoryPage.modeSentence.off"),
})[mode];

interface ContentProps {
  status: SectionStatus; cards?: boolean; onReview?(): void; bots: Array<{ id: string; name: string }>;
  /** H105: the roster has answered once (state.hydrated); until then no "no bots" line. Absent = loaded. */
  rosterLoaded?: boolean;
  events: LearningEvent[]; cursor: string | null; filter: string; busy: boolean; historyBusy: boolean;
  refusals: Record<string, string>; workspace: ReactNode; waiting?: number; overviewMode?: string;
  /** Events whose skipped part has been retried: the row says so instead of offering Try again again. */
  retried?: ReadonlySet<string>; onRetried?(eventId: string): void;
  /** Runs one request. It resolves when the server has answered and throws a plain sentence when it refused. */
  onAction(action: LearningAction): Promise<unknown> | unknown;
  onFilter(botId: string): void; onMore(): Promise<unknown> | unknown; onOpen(source: LearningSource): void; onRefresh(): Promise<unknown> | unknown;
  /** Opens the monthly limit in Usage. */
  onOpenAdvanced?(): void;
}
export function EventRow({ event, busy, refusal, retried = false, onRetried, onAction, onOpen }: { event: LearningEvent; busy: boolean; refusal?: string; retried?: boolean; onRetried?: () => void; onAction: ContentProps["onAction"]; onOpen: ContentProps["onOpen"] }) {
  const lesson = event.lesson ?? null, retry = skippedSliceRetry(event);
  const changeable = (["activated", "superseded"].includes(event.kind) && event.undone_at === null) || (event.kind === "lesson-learned" && lesson?.state === "active");
  const changed = lesson ? false : !event.record || event.record.version !== event.record_version || event.record.state !== "active";
  const reason = refusal ?? (changed ? t("memoryPage.event.changed") : undefined);
  const from = event.source?.roomName ? t("memoryPage.event.fromRoom", { name: event.source.roomName }) : event.source?.botName ? t("memoryPage.event.fromBot", { name: event.source.botName }) : t("memoryPage.event.fromChat");
  return <li className="space-y-2 rounded-lg border border-hairline/40 p-3 text-[13px]">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-medium">{learningEventLabel(event.kind)}</h3><time className="text-[12px] text-ink-secondary" dateTime={new Date(event.created_at).toISOString()}>{new Date(event.created_at).toLocaleString()}</time></div>
    {retry
      ? <><p className="break-words">{skippedSliceMessage()}</p><p className="text-[12px] text-ink-secondary">{event.scopeLabel}</p></>
      : <><p className="whitespace-pre-wrap break-words">{lesson?.text ?? event.record?.text ?? t("memoryPage.event.removed")}</p><p className="text-[12px] text-ink-secondary">{event.scopeLabel}</p></>}
    {event.source && <a className="inline-flex min-h-11 items-center text-accent underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus" href={`#open=${encodeURIComponent(event.source.threadId)}${event.source.messageId ? `&msg=${encodeURIComponent(event.source.messageId)}` : ""}`} onClick={e => { e.preventDefault(); onOpen(event.source!); }}>{from}</a>}
    {retry && (retried ? <p role="status" className="text-[12px] text-ink-secondary">{t("memoryPage.event.retriedNote")}</p>
      : <ActionBtn label={t("memoryPage.event.retry")} pending={t("memoryPage.event.retrying")} blocked={busy} success={t("memoryPage.event.retryingDone")} failure={t("memoryPage.event.retryFailed")} run={async () => { await onAction(retry); onRetried?.(); }} />)}
    {changeable && <><div className="flex flex-wrap items-start gap-2">
      <ActionBtn label={event.kept_at !== null ? t("memoryPage.event.kept") : t("memoryPage.event.keep")} pending={t("memoryPage.event.keeping")} blocked={busy || changed || event.kept_at !== null} success={t("memoryPage.event.keptDone")} run={() => onAction({ action: "learning-keep", eventId: event.id })} />
      <ActionBtn label={t("memoryPage.event.undo")} pending={t("memoryPage.event.undoing")} blocked={busy || Boolean(reason)} aria-describedby={reason ? `learning-refusal-${event.id}` : undefined} success={t("memoryPage.event.undone")} run={() => onAction({ action: "learning-undo", eventId: event.id })} />
    </div>{reason && <p id={`learning-refusal-${event.id}`} className="text-[12px] text-ink-secondary">{reason}</p>}</>}
  </li>;
}

export function MemorySectionContent({ status, cards, onReview, bots, rosterLoaded = true, events, cursor, filter, busy, historyBusy, refusals, workspace, waiting = 0, overviewMode, retried, onRetried, onAction, onFilter, onMore, onOpen, onRefresh, onOpenAdvanced }: ContentProps) {
  const learning = status.learning, settings = learning?.settings;
  const configure = (value: Partial<Omit<NonNullable<typeof settings>, "version" | "ceiling">>): Work => () => onAction({ action: "configure", learning: value, learningRevision: learning!.revision });
  const setMode = (mode: MemoryStatus["mode"]): Work => () => onAction({ action: "configure", mode });
  const stored = status.configuration.extractorInstanceId;
  const fast = status.extractors.find(item => item.instanceId === "@murage/flux-fast");
  const selected = stored === "@murage/flux-fast" ? "" : stored ?? "";
  const ceiling = learning?.ceiling, ceilingLine = ceiling ? ceilingStatusLine(ceiling) : null;
  const composite = settings ? learnAsWeTalk(settings) : null;
  const memoryOn = status.mode === "active" || status.mode === "capture";
  const limited = ceiling && ceilingState(ceiling) !== "open";
  const canLearn = status.mode === "active" && composite?.on && learning?.connection.source !== "none" && !limited;
  const memories = status.records?.active ?? 0;
  const refresh = <ActionBtn label={t("memoryPage.refresh")} pending={t("memoryPage.refreshing")} blocked={busy || historyBusy}
    success={t("memoryPage.upToDate")} failure={t("memoryPage.refreshFailed")} run={onRefresh} />;
  const limitAction = ceiling && ceilingLine?.follow === "raise"
    ? <ActionBtn pauseOnResult label={t("memoryPage.ceiling.raise")} pending={t("memoryPage.ceiling.raising")} blocked={busy} success={t("memoryPage.ceiling.raised")} failure={t("memoryPage.ceiling.raiseFailed")} run={() => onAction({ action: "configure", ceiling: raisedCeiling(ceiling), learningRevision: learning!.revision })} />
    : onOpenAdvanced && (ceilingLine?.follow === "advanced" || cards && limited)
      ? <Button onClick={onOpenAdvanced}>{t(cards ? "memoryPage.limit.title" : "memoryPage.openAdvanced")}</Button>
      : null;
  const review = waiting && onReview ? <Button onClick={onReview}>{sw("settings.skills.review")}</Button> : null;
  const power = <>
      <ActionSwitch settingControl="memory-heading" id="memory-on-label" label={t("memoryPage.on.label")} hint={status.mode === "capture" ? modeSentence(status.mode) : undefined}
        checked={memoryOn} disabled={busy} run={setMode(memoryOn ? "paused" : "active")} success={memoryOn ? t("memoryPage.on.pausedDone") : t("memoryPage.on.onDone")} />
      {ceilingLine && (!cards || !limited) && <div className="space-y-2 px-4 pb-3 text-[13px] text-ink-secondary">{ceilingLine.text}{limitAction}</div>}
  </>;
  return <div className="min-w-0 space-y-4" data-testid="memory-section">
    <Part id="memory.overview">
    <section aria-label={t("memoryPage.title")}>
      <Notice tone={waiting || limited ? "warn" : memoryOn ? "ok" : undefined}
        title={<span id="memory-status-heading">{t(memories === 1 && !status.recordsMore?.active ? "memorySettings.savedOne" : "memorySettings.savedOther", { count: countText(memories, status.recordsMore?.active), waiting })}. {overviewMode ?? modeSentence(status.mode)} {status.semantic && semanticPhrase(status.semantic, !!canLearn)}{(!learning || !settings) && <> {t("memoryPage.learningUnavailable")}</>}</span>}
        text={cards && limited ? ceilingLine?.text : undefined}
        action={cards && limited && limitAction ? <div className="flex flex-wrap gap-2">{review}{limitAction}</div> : review ?? (cards ? undefined : refresh)} />
      {!cards && power}
    </section>
    </Part>
    {cards && <Part id="memory.power">{power}</Part>}
    {cards && <Part id="memory.refresh">{refresh}</Part>}
    <Part id="memory.how-it-learns">    {learning && settings && composite && <section aria-label={t("memoryPage.learn.title")} className="divide-y divide-hairline/40">
      {!limited && <p role="status" className="px-4 py-2 text-[12px] text-ink-secondary">{learningStatusLine(status.mode, learning)}</p>}
      <p className="px-4 py-2 text-[12px] text-ink-secondary">Memory learning uses Flux to pick out what to remember from your chats when you have a Flux key.</p>
      <ActionSwitch settingControl="memory-how-heading" id="memory-learn-label" label={t("memoryPage.learn.asWeTalk")} hint={composite.partial ? t("memoryPage.learn.partly", { what: composite.partial }) : t("memoryPage.learn.asWeTalkHint")} checked={composite.on} disabled={busy}
        run={configure(learnAsWeTalkPatch(settings))} success={composite.on ? t("memoryPage.learn.asWeTalkOff") : t("memoryPage.learn.asWeTalkOn")} />
      <ActionSwitch id="memory-review-label" label={t("memoryPage.learn.review")} hint={t("memoryPage.learn.reviewHint")} checked={settings.reviewMode} disabled={busy}
        run={configure({ reviewMode: !settings.reviewMode })} success={settings.reviewMode ? t("memoryPage.learn.reviewOff") : t("memoryPage.learn.reviewOn")} />
      <ActionSwitch id="memory-chats-label" label={t("memoryPage.learn.chats")} checked={settings.learnFrom.chats} disabled={busy}
        run={configure({ learnFrom: { ...settings.learnFrom, chats: !settings.learnFrom.chats } })} success={settings.learnFrom.chats ? t("memoryPage.learn.chatsOff") : t("memoryPage.learn.chatsOn")} />
      <ActionSwitch id="memory-channels-label" label={t("memoryPage.learn.channels")} checked={settings.learnFrom.channels} disabled={busy}
        run={configure({ learnFrom: { ...settings.learnFrom, channels: !settings.learnFrom.channels } })} success={settings.learnFrom.channels ? t("memoryPage.learn.channelsOff") : t("memoryPage.learn.channelsOn")} />
    </section>}
    </Part>
    <Part id="memory.bots">
    <section aria-label={t("memoryPage.bots.title")}><Card><h2 id="memory-bots-title" className="text-[15px] font-medium">{t("memoryPage.bots.title")}</h2><p className="mt-1 text-[13px] text-ink-secondary">{t("memoryPage.bots.subtitle")}</p><ul className="mt-3 divide-y divide-hairline/40">{bots.map((bot, index) => <li key={bot.id} className="min-h-16 py-2 text-[13px]">
      <ActionSwitch settingControl={index === 0 ? "memory-bots-heading" : undefined} id={`memory-bot-${bot.id}`} label={bot.name} hint={t("memoryPage.bots.hint")} checked={Boolean(settings && !settings.botsPaused.includes(bot.id))} disabled={busy || !learning}
        run={() => onAction({ action: "learning-bot", botId: bot.id, enabled: settings!.botsPaused.includes(bot.id), learningRevision: learning!.revision })} success={settings?.botsPaused.includes(bot.id) ? t("memoryPage.bots.learningAgain", { name: bot.name }) : t("memoryPage.bots.paused", { name: bot.name })} />
    </li>)}</ul>{!bots.length && rosterLoaded && <p className="mt-3 text-[13px] text-ink-secondary">{t("memoryPage.bots.empty")}</p>}</Card></section>
    </Part>
    <Part id="memory.learned">
    <section aria-label={t("memoryPage.history.title")}><Card><h2 id="memory-learned-title" className="text-[15px] font-medium">{t("memoryPage.history.title")}</h2><div className="mt-3 space-y-3">
      <div className="space-y-1 text-[13px]">{t("memoryPage.history.filter")}<Select label={t("memoryPage.history.filter")} data-setting-control="memory-learned-heading" value={filter} disabled={busy} onChange={event => onFilter(event.target.value)}><option value="">{t("memoryPage.history.allBots")}</option>{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}</Select></div>
      {historyBusy && <p role="status" className="text-[13px] text-ink-secondary">{t("memoryPage.history.loading")}</p>}
      <ul aria-label={t("memoryPage.history.listLabel")} className="space-y-3">{events.map(event => <EventRow key={event.id} event={event} busy={busy} refusal={refusals[event.id]} retried={retried?.has(event.id)} onRetried={() => onRetried?.(event.id)} onAction={onAction} onOpen={onOpen} />)}</ul>
      {!historyBusy && !events.length && <p className="text-[13px] text-ink-secondary">{t(!filter && status.records?.active === 0 ? "memoryPage.history.empty" : "memoryHealth.noActivity")}</p>}
      {cursor && <ActionBtn label={t("memoryPage.history.seeAll")} pending={t("memoryPage.loading")} blocked={busy || historyBusy} success={null} failure={t("memoryPage.history.moreFailed")} run={onMore} />}
    </div></Card></section>
    </Part>
    {learning && settings && ceiling && <>
      <Part id={cards ? "memory.facts" : "memory.mode"}>
      <div className="divide-y divide-hairline/40 border-t border-hairline/40">
        <ActionSwitch id="memory-facts-label" label={t("memoryPage.mode.facts")} checked={settings.automaticFacts} disabled={busy} run={configure({ automaticFacts: !settings.automaticFacts })} success={settings.automaticFacts ? t("memoryPage.mode.factsOff") : t("memoryPage.mode.factsOn")} />
        <ActionSwitch id="memory-procedures-label" label={t("memoryPage.mode.procedures")} checked={settings.automaticProcedures} disabled={busy} run={configure({ automaticProcedures: !settings.automaticProcedures })} success={settings.automaticProcedures ? t("memoryPage.mode.proceduresOff") : t("memoryPage.mode.proceduresOn")} />
      </div>
      </Part>
      <Part id="memory.mode">
      <section aria-label={t("memoryPage.mode.title")} className="rounded-lg border border-hairline/40 p-3 text-[13px]">
        <h3 id="memory-mode-title" className="text-[14px] font-medium">{t("memoryPage.mode.title")}</h3>
        <div role="group" aria-label={t("memoryPage.mode.title")} className="mt-2 flex flex-wrap items-start gap-2">
          {([["active", t("memoryPage.mode.on")], ["capture", t("memoryPage.mode.capture")], ["paused", t("memoryPage.mode.paused")], ["off", t("memorySettings.mode.off")]] as const).map(([mode, label], index) => <ActionBtn key={mode} data-setting-control={index === 0 ? "memory-mode-heading" : undefined} label={label} aria-pressed={status.mode === mode} blocked={busy || status.mode === mode} className={`${buttonClass} ${status.mode === mode ? "border-focus bg-inset" : ""}`} success={t("memoryPage.mode.set", { label })} run={setMode(mode)} />)}
        </div>
        <p className="mt-2 text-[12px] text-ink-secondary">{modeSentence(status.mode)}</p>
      </section>
      </Part>
      <Part id="memory.connection">
      <section aria-label={t("memoryPage.connection.title")} className="rounded-lg border border-hairline/40 p-3 text-[13px]">
        <h3 id="memory-connection-title" className="text-[14px] font-medium">{t("memoryPage.connection.title")}</h3>
        <div className="mt-2 space-y-2">
          <ConnectionSelect value={selected} run={next => onAction({ action: "configure", extractorInstanceId: next || null })} options={<>
            <option value="">{stored === "@murage/flux-fast" ? t("memoryPage.connection.fluxChosen") : fast?.eligible ? t("memoryPage.connection.fluxDefault") : t("memoryPage.connection.fluxAddKey")}</option>
            {selected && !status.extractors.some(item => item.instanceId === selected) && <option value={selected} disabled>{t("memoryPage.connection.unavailable", { name: learningConnectionLabel(learning.connection.label) })}</option>}
            {status.extractors.filter(item => item.instanceId !== "@murage/flux-fast").map(item => <option key={item.instanceId} value={item.instanceId} disabled={!item.eligible}>{learningConnectionLabel(item.label)}{!item.eligible ? `: ${item.reason ?? t("memoryPage.connection.reasonFallback")}` : ""}</option>)}
          </>} />
          <p className="text-[12px] text-ink-secondary">{t("memoryPage.connection.note")}</p>
          {learning.connection.suggestion && <p className="flex flex-wrap items-center gap-2 text-ink-secondary">{t("memoryPage.connection.canUse", { name: learning.connection.suggestion.label })}<ActionBtn label={t("memoryPage.connection.use", { name: learning.connection.suggestion.label })} blocked={busy} success={t("memoryPage.connection.saved")} run={() => onAction({ action: "configure", extractorInstanceId: learning.connection.suggestion!.instanceId })} /></p>}
        </div>
      </section>
      </Part>
    </>}
    {workspace}
  </div>;
}
export default function MemorySection({ advanced, cards = false }: { advanced?: { section: SettingsPage; open: boolean; onOpenChange: (open: boolean) => void }; cards?: boolean } = {}) {
  const desktop = useDesktopSurface(), { state, dispatch } = useStore();
  const upgradeContext = useUpgradeContext();
  const waiting = useMemoryWaiting();
  const [localOpen, setLocalOpen] = useState(false);
  const adv = advanced ?? { section: "memory" as SettingsPage, open: localOpen, onOpenChange: setLocalOpen };
  const [status, setStatus] = useState<MemoryStatus | null>(null), [events, setEvents] = useMemoryRows<LearningEvent[]>([]), [cursor, setCursor] = useState<string | null>(null), [filter, setFilter] = useState("");
  const [working, setWorking] = useState(false), [historyBusy, setHistoryBusy] = useState(false), [error, setError] = useState<string | null>(null), [conflict, setConflict] = useState(false), [refusals, setRefusals] = useState<Record<string, string>>({}), [memoryRevision, setMemoryRevision] = useState(0), [retried, setRetried] = useState<ReadonlySet<string>>(() => new Set());
  const mounted = useRef(false), historyGeneration = useRef(0), inFlight = useRef(false);
  // A save disables the controls, and the browser drops focus from a disabled
  // control. The control that was pressed gets focus back when the save ends,
  // so a keyboard user can press it again without finding their place.
  const pressed = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (working) return;
    const target = pressed.current; pressed.current = null;
    if (!target?.isConnected || target.matches(":disabled")) return;
    const active = document.activeElement;
    if (!active || active === document.body) target.focus();
  }, [working]);
  const refreshStatus = useCallback(async () => { const value = await api("/api/memory/status") as MemoryStatus; if (mounted.current) setStatus(value); }, []);
  // `quiet` re-reads in place: the rows already shown stay until the new ones arrive, and no loading line is inserted above them.
  const loadHistory = useCallback(async (botId: string, next?: string, quiet = false) => {
    const generation = ++historyGeneration.current; setHistoryBusy(!quiet);
    try {
      const page = await requestLearningAction(api, { action: "learning-history", ...(botId ? { botId } : {}), ...(next ? { cursor: next } : {}), limit: 20 }) as LearningPage;
      if (!mounted.current || generation !== historyGeneration.current) return;
      setEvents(previous => next ? [...previous, ...page.events.filter(row => !previous.some(item => item.id === row.id))] : page.events); setCursor(page.nextCursor);
    } finally { if (!quiet && mounted.current && generation === historyGeneration.current) setHistoryBusy(false); }
  }, [setEvents]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; historyGeneration.current++; }; }, []);
  useEffect(() => {
    if (desktop !== true) return;
    void refreshStatus().catch(() => { if (mounted.current) setError(t("memoryPage.loadFailed")); });
  }, [desktop, refreshStatus]);
  useEffect(() => {
    if (desktop !== true) return;
    setEvents([]); setCursor(null);
    void loadHistory(filter).catch(() => { if (mounted.current) setError(t("memoryPage.historyFailed")); });
  }, [desktop, filter, loadHistory]);
  const refresh = async () => {
    if (inFlight.current) return;
    inFlight.current = true; setWorking(true); setError(null);
    try { await Promise.all([refreshStatus(), loadHistory(filter)]); if (mounted.current) { setConflict(false); setRefusals({}); setMemoryRevision(n => n + 1); } }
    catch { throw new Error(t("memoryPage.refreshFailed")); }
    finally { inFlight.current = false; if (mounted.current) setWorking(false); }
  };
  const act = async (action: LearningAction) => {
    if (inFlight.current) throw new Error(t("memoryPage.busy"));
    if (conflict) throw new Error(t("memoryPage.conflict"));
    if (desktop !== true) return;
    inFlight.current = true; setWorking(true); setError(null);
    pressed.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    try {
      const answer = await requestLearningAction(api, action) as Partial<MemoryStatus> | null;
      // A settings change answers with the new status; nothing is read again.
      if (answer && typeof answer === "object" && "learning" in answer && "mode" in answer) { if (mounted.current) setStatus(answer as MemoryStatus); }
      if (action.action === "learning-keep" || action.action === "learning-undo") { await loadHistory(filter, undefined, true); if (mounted.current) setMemoryRevision(n => n + 1); }
      if (action.action === "retry-skipped") await loadHistory(filter, undefined, true);
      return answer;
    } catch (cause) {
      // The slice was already retried (the server no longer lists it as skipped): that is the answer the person wanted, not a failure.
      if (action.action === "retry-skipped" && isAlreadyRetried(cause)) { await loadHistory(filter, undefined, true).catch(() => { if (mounted.current) setError(t("memoryPage.historyFailed")); }); return; }
      const message = learningRequestError(cause);
      if (mounted.current) {
        if (cause instanceof Error && cause.message.includes("MEMORY_LEARNING_REVISION_CONFLICT")) setConflict(true);
        if (action.action === "learning-undo" && cause instanceof Error && (cause.message.startsWith("This memory") || cause.message === "This learning item cannot be changed.")) setRefusals(previous => ({ ...previous, [action.eventId]: message }));
      }
      throw new Error(message);
    } finally { inFlight.current = false; if (mounted.current) setWorking(false); }
  };
  const workspaceMutated = () => {
    if (!mounted.current) return;
    void loadHistory(filter, undefined, true).catch(() => { if (mounted.current) setError(t("memoryPage.historyFailed")); });
  };
  // The monthly learning limit lives on Usage now (it keeps its id, memory.limit): the way out of a paused or off month goes there.
  const openAdvanced = () => dispatch({ type: "toggleAppSettings", open: true, section: "usage", anchor: LEARNING_LIMIT_ANCHOR });
  if (desktop !== true) return <p role="status" className="text-[13px] text-ink-secondary">{t("memoryPage.desktopOnly")}</p>;
  const body = <div className="space-y-4">
    {error && <p role="alert" className="break-words text-[13px] text-danger">{error}</p>}
    {conflict && <ActionBtn label={t("memoryPage.refreshChanged")} pending={t("memoryPage.refreshing")} blocked={working} success={t("memoryPage.settingsUpToDate")} failure={t("memoryPage.refreshFailed")} run={refresh} />}
    {!status ? <><p role="status" className="text-[13px] text-ink-secondary">{t("memoryPage.settingsLoading")}</p>{error && <ActionBtn label={t("memoryPage.refreshSettings")} pending={t("memoryPage.refreshing")} blocked={working} success={t("memoryPage.settingsUpToDate")} failure={t("memoryPage.refreshFailed")} run={refresh} />}</> : <MemorySectionContent status={status} cards={cards} onReview={cards ? () => dispatch({ type: "toggleAppSettings", open: true, section: "memory", anchor: "memory-browser-heading" }) : undefined} bots={state.bots.filter(bot => !bot.hidden)} rosterLoaded={state.hydrated} events={events} cursor={cursor} filter={filter} busy={working || conflict} historyBusy={historyBusy} refusals={refusals} waiting={waiting.total}
      overviewMode={memoryModeDescription(upgradeContext, status)} retried={retried} onRetried={id => setRetried(previous => new Set(previous).add(id))} onAction={act} onFilter={setFilter} onRefresh={refresh} onOpenAdvanced={openAdvanced}
      onMore={async () => { if (!cursor) return; try { await loadHistory(filter, cursor); } catch { throw new Error(t("memoryPage.history.moreFailed")); } }}
      onOpen={source => {
        const placed = openDeepLink({ threadId: source.threadId, messageId: source.messageId ?? undefined }, state, dispatch);
        if (!placed) setError(t("memoryPage.conversationGone"));
        else if (!state.settingsFrame) dispatch({ type: "toggleAppSettings", open: false });
      }}
      workspace={<MemorySettings refreshToken={memoryRevision} sharedStatus={status} onStatusChange={setStatus} onMutation={workspaceMutated} onNavigate={() => dispatch({ type: "toggleAppSettings", open: false })} cards={cards} />} />}
    {!cards && <AdvancedSection {...adv} summary={t("settings.l2.advanced.memory")}><AdvancedSlotTarget /></AdvancedSection>}
  </div>;
  return cards ? body : <AdvancedHost>{body}</AdvancedHost>;
}
