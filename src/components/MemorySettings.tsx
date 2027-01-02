import { landing, SetRow } from "./settings/SettingRows";
import { Button } from "./ui/Button";
import { owedSettingsLines } from "@/lib/deletion-notes";
import { t as translate } from "@/lib/i18n";
import { DeletionRetry } from "./health/HealthIssues";
import { useSimilarForget } from "./ForgetSimilar";
import { editConflict, memoryRevision, forgotten, memoryChanged, shownDraft, startDraft, useMemoryDrafts, useMemoryRows } from "@/lib/memory-rows";
import { inspectMemory, isForgotten, newestMemory } from "./memory-panel/ask-memory";
import { t } from "@/lib/memory-words-pack";
import { forgetHeldHere, forgetLeft, rescueText, type RescueCopy } from "@/lib/memory-notes";
import type { MemoryLearning, SemanticIndexStatus } from "@/lib/memory-learning";
import { semanticPhrase } from "@/lib/memory-learning-text";
import { ProcedureEvaluationAdmissions } from "./ProcedureEvaluationAdmissions";
import type { ProcedureEvolutionStatus } from "@/lib/procedure-evaluation-admissions";
import { MemoryEvolutionControls } from "./MemoryEvolutionControls";
import type { MemoryEvolutionStatus } from "@/lib/memory-evolution-controls";
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { InAdvanced, Part, Switch } from "./SettingsPrimitives";
import { FLUX_WEB_ORIGIN } from "../../shared/flux-links";
import { useAction } from "@/lib/use-action";
import { ActionButton, ActionStatus } from "./ActionButton";
import { api, useStore } from "@/state/store";
import { useDesktopSurface } from "@/lib/use-surface";
import { useUpgradeContext } from "@/lib/memory-integrity-feed";
import { settingsDescription } from "@/lib/memory-integrity-view";
import type { MachineContext } from "../../shared/upgrade-machine.mjs";
import type { MemoryListRow, MemoryRecord } from "../../shared/memory";
import { Disclosure, MemoryHealth, type MemoryHealthStatus } from "./MemoryLearningControls";
import { MemoryStorageReclaim, MemoryUpgradeDetail } from "./MemoryUpgradeDetail";
import { MemoryNotebookPicker } from "./MemoryNotebookPicker";
import { LearnAboutMe } from "./LearnAboutMe";
import { MemoryPeople, type HumanBindingsStatus, type HumanLinkIntent, type HumanShareIntent } from "./MemoryPeople";
import { MemoryReview, memoryButtonClass, memoryInputClass, memoryStateLabel, memoryRecordStateLabel, memoryRecordOriginLabel, memoryRecordText, type MemoryAction, type MemoryAudience, type MemoryInspection } from "./MemoryReview";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
// The review block loads the first time something waits; the first paint carries the screen, not the review.
const MemoryNeedsYouLazy = retryableLazy(() => import("./MemoryNeedsYou").then((module) => ({ default: module.MemoryNeedsYou })));
const NeedsYou = (props: { subject: ReviewSubject }) => <LazyBoundary inline onRetry={MemoryNeedsYouLazy.retry}><Suspense fallback={null}><MemoryNeedsYouLazy.Component {...props} /></Suspense></LazyBoundary>;
import { inspectDraft, useMemoryRefresh, useMemoryWaiting } from "@/lib/use-memory-waiting";
import { errorSentence, type ReviewSubject } from "@/lib/memory-review";
import { countText, importSentence, modelSentence, workerSentence, indexNoteSentence } from "@/lib/memory-words";
import { allHeldTasks } from "@/lib/task-window";

export interface MemoryStatus {
  /** From the same predicates as the capture path: a hold switches both off. Absent on an older server (no claim is then made). */
  held?: boolean; capture?: "on" | "off"; recall?: "on" | "off"; storedMode?: "off" | "capture" | "active" | "paused";
  /** DESIGN-FORGETSTART-1026 rev 1 (e): the bots an unfinished forget holds and the part that failed (server/memory/forget-one.ts forgetHeldState). */
  forget?: { finished?: boolean; restartRequired?: boolean; pending?: string[]; rescueCopies?: RescueCopy[]; all: boolean; running?: boolean; bots: Array<{ id: string; name: string; part: string }> };
  classificationEvolution?:MemoryEvolutionStatus|null;
  procedureEvolution?:ProcedureEvolutionStatus|null;
  learning?: MemoryLearning;
  health?: MemoryHealthStatus;
  /** Smart search over memories: ready, indexing (done of total) or keyword-only. */
  semantic?: SemanticIndexStatus | null;
  mode: "off" | "capture" | "active" | "paused";
  policyRevision: number; deletionEpoch: number;
  configuration: { excludedThreadIds: string[]; extractorInstanceId: string | null };
  scopes: MemoryAudience[];
  /** How many per-conversation audiences the server left out of `scopes` (a long history); a record in one gets its name from a `scope-labels` call. */
  scopesOmitted?: number;
  backlog: { pending: number; leased: number; deferred: number; failed: number; oldestQueuedAt: number | null; more?: Record<string, boolean> };
  retention?: { sourceBytes: number; records: Array<{ state: string; count: number; bytes: number | null }> };
  records: Record<"candidate" | "active" | "archived" | "superseded" | "deleted", number>;
  recordsMore?: Record<string, boolean>;
  model: { state: "missing" | "unverified" | "downloading" | "ready" | "failed"; bytesDownloaded: number; totalBytes: number; revision: string; model: string; error?: string; bundled?: boolean };
  extractors: Array<{ instanceId: string; label: string; eligible: boolean; reason?: string }>;
  deletion: { pending: number; more?: boolean }; workerError: string | null;
  /** Flux has not confirmed every delete yet (server/memory/settings.ts withFluxOpen). */
  fluxOpen?: boolean;
  /** The past-conversations build of an install whose memory was switched on at upgrade (1.0.3): conversations read of listed, messages queued (each exact to 1,000). */
  pastChats?: { threads: number; threadsDone: number; messagesQueued: number; running: boolean } | null;
  runtime?: { running?: boolean; ready?: boolean; indexing?: boolean; error?: string | null; indexNote?: string } | null;
}
interface ImportPreview {
  previewId: string; expiresAt: number;
  items: Array<{ path: string; hash: string; bytes: number; text: string; scopeId: string; scopeLabel: string; alreadyImported: boolean }>;
}
export type MemoryView = "search" | "important" | "recent" | "review";

export function MemoryDeletionNotice({ onChanged }: { onChanged: () => void }) {
  const { state } = useStore();
  const owed = state.owedNote?.lines?.filter(line => line.tryAgain && line.label) ?? [];
  const reasons = owedSettingsLines({ owed: true, lines: owed }, translate);
  const title = reasons.length ? t("memorySettings.forgetHeld.title") : undefined;
  return <section role={title ? "alert" : undefined} aria-label={title} className={title ? "space-y-2 rounded-lg border border-hairline/40 p-3" : "empty:hidden"}>
    {title && <h3 className="text-[14px] font-medium">{title}</h3>}
    {reasons.map(line => <p key={line} className="text-[13px] text-ink-secondary">{line}</p>)}
    <DeletionRetry onChanged={onChanged} />
  </section>;
}
/** The status with the model block the server just returned, so a started download shows (and polls) at once. Null when there is no status yet to fold it into. */
export function withModelAnswer(status: MemoryStatus | null, model: unknown): MemoryStatus | null {
  if (!status || !model || typeof model !== "object") return null;
  return { ...status, model: model as MemoryStatus["model"] };
}

export function memoryListAction(query: string, scopeId: string, state: string, botId?: string, cursor?: string, view?: MemoryView): MemoryAction {
  return { action: "list", ...(query.trim() ? { query: query.trim() } : {}), ...(scopeId ? { scopeId } : {}), ...(state ? { state } : {}), ...(botId ? { botId } : {}), ...(cursor ? { cursor } : {}), ...(view ? { view } : {}) };
}
type ListFilters = { query: string; scopeId: string; recordState: string; view: MemoryView; everything: boolean };
/** The plain list, the default: no `view`, so the route answers current plain memories only. Working notes and chat excerpts are one press away. */
const plainList = (filters: ListFilters) => filters.view === "search" && !filters.everything;
const listView = (filters: ListFilters) => (plainList(filters) ? undefined : filters.view);
/** The kinds the plain list covers (server/memory/owner-list.ts OWNER_DEFAULT_KINDS); any other kind is a working note or a chat excerpt. */
const PLAIN_KINDS: ReadonlySet<string> = new Set(["fact", "self-trait", "relation", "commitment", "concern"]);
/** Why the plain list is empty: working notes are hidden, something else is hidden, everything is empty too, or the question failed. */
type EmptyPlain = "notes" | "other" | "nothing" | "unknown";
/** One answer of the list. `preparing`: the server has no list yet (owner-list.ts), so no rows says nothing about the filters. */
type ListAnswer = { records: MemoryListRow[]; nextCursor?: string; scopeIds?: string[] | null; searchNotice?: string; matchCountLabel?: string; preparing?: boolean };
const request = (action: MemoryAction) => api("/api/memory/action", { method: "POST", body: JSON.stringify(action) });
const message = (error: unknown) => errorSentence(error);

/** The scope ids a page of records points at that the audiences held do not name (a per-conversation audience the status left out). */
export function unnamedScopeIds(scopeIds: readonly string[], audiences: ReadonlyArray<{ id: string }>, asked: ReadonlySet<string>): string[] {
  const known = new Set(audiences.map(audience => audience.id));
  return [...new Set(scopeIds)].filter(id => !known.has(id) && !asked.has(id));
}
/** A record's audience name. While its name is on the way it reads "Loading audience"; a conversation that exists never reads as a generic one. */
export function recordAudienceLabel(scopeId: string, audiences: ReadonlyArray<{ id: string; label: string }>, settled: boolean): string {
  return audiences.find(audience => audience.id === scopeId)?.label ?? (settled ? t("memorySettings.audience.unavailable") : t("memorySettings.audience.loading"));
}
/** "Folder memory" is the audience of a bound folder (scope kind "project"):
 * nothing to do with a channel project, so it is never called one (PM5). */
export function memoryAudienceLabel(scope: { kind: string; label: string }): string {
  return scope.kind === "project" ? t("memorySettings.audience.folder", { label: scope.label }) : scope.label;
}
/** Folder memory is offered only where it is already in use (PM5). */
export function folderMemoryInUse(scopes: ReadonlyArray<{ kind: string }>): boolean {
  return scopes.some(scope => scope.kind === "project");
}

/** The mode line in Settings, from the reducer's context and what /api/memory/status says now. A known hold (from either) overrides every cached mode, and
 * a claim that new things are noted is made only where a source that knows there is no hold says capture is on (src/lib/memory-integrity-view.ts). */
export function memoryModeDescription(ctx: MachineContext, status: Pick<MemoryStatus, "mode"> & Partial<Pick<MemoryStatus, "held" | "capture" | "recall" | "storedMode">>): string {
  return settingsDescription(ctx, { mode: status.storedMode ?? status.mode, held: status.held, capture: status.capture, recall: status.recall });
}

/** SR03/SR22 (DESIGN-FORGETSTART-1026 rev 1 section e, words as Sean approved them): an unfinished forget names the bots it holds, why, and
 *  offers Try again (the server's pass, no restart). Never shows the forgotten words (the server holds digests only). */
export function ForgetHeldCard({ held, busy, onRetry }: { held: NonNullable<MemoryStatus["forget"]>; busy: boolean; onRetry: (closeReview?: boolean) => void }) {
  const [review, setReview] = useState(false);
  const paused = held.bots.filter(bot => bot.part !== "editor");
  const names = paused.map(bot => bot.name).join(", ");
  const notebooks = paused.filter(bot => bot.part === "notebook");
  return <section role="alert" aria-label={t("memorySettings.forgetHeld.title")} className="space-y-2 rounded-lg border border-hairline/40 p-3">
    <h3 className="text-[14px] font-medium">{t("memorySettings.forgetHeld.title")}</h3>
    {held.rescueCopies && <p className="whitespace-pre-wrap break-words text-[13px]">{rescueText(held.rescueCopies)}</p>}
    {held.restartRequired && <p>{t("memorySettings.forgetHeld.restart")}</p>}
    {held.pending?.includes("notebook-review") && (review ? <div className="space-y-2">
      <p>{t("memorySettings.forgetHeld.warning")}</p>
      <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setReview(false)}>{t("memoryPage.cancel")}</button>
      <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => onRetry(true)}>{t("memorySettings.forgetHeld.close")}</button>
    </div> : <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setReview(true)}>{t("memorySettings.forgetHeld.review")}</button>)}
    {held.bots.filter(bot => bot.part === "editor").map(bot => <p key={bot.id}>{bot.name} · {t("memoryReview.error.notebookNotCleaned")}</p>)}
    {paused.length > 0 && <p className="text-[13px]">{t(paused.length === 1 ? "memorySettings.forgetHeld.bodyOne" : "memorySettings.forgetHeld.bodyMany", { names })}</p>}
    {held.pending?.includes("notebook") && <p className="text-[13px] text-ink-secondary">{t("memoryNotebook.requestFailed")}</p>}
    {notebooks.map(bot => <p key={bot.id} className="text-[13px] text-ink-secondary">{t("memorySettings.forgetHeld.reasonNotebook", { bot: bot.name })}</p>)}
    {(notebooks.length < paused.length || held.pending?.includes("disk-log")) && <p className="text-[13px] text-ink-secondary">{t("memorySettings.forgetHeld.reasonOther")}</p>}
    <button className={memoryButtonClass} disabled={busy} onClick={() => onRetry()}>{t("memorySettings.forgetHeld.retry")}</button>
  </section>;
}

/** The people card hosts the complete browser, after the learning cards.
 * Both browser searches and existing people links open it; keep it open after landing. */
export function MemoryBrowser({ anchor, children, collapsible = true, row = false }: { anchor?: string | null; children: ReactNode; collapsible?: boolean; row?: boolean }) {
  const targeted = ["memory-browser-heading", "memory.browser", "memory-people-heading", "memory.people"].includes(anchor ?? "");
  const [open, setOpen] = useState(targeted);
  useLayoutEffect(() => { if (targeted) setOpen(true); }, [targeted]);
  if (!collapsible) return <>{children}</>;
  if (row) return <section id="memory-browser-heading" {...landing("memory-browser-heading")} tabIndex={-1} aria-label={t("memorySettings.openMemory")}>
    <SetRow title={t("memorySettings.openMemory")} actions={<Button aria-expanded={open || targeted} aria-controls="memory-browser-content" onClick={() => setOpen(!open)}>{t("memorySettings.openMemory")}</Button>}>
      <div id="memory-browser-content" hidden={!open && !targeted}>{children}</div>
    </SetRow>
  </section>;
  return <section id="memory-browser-heading" data-setting-control="memory-browser-heading" tabIndex={-1} aria-label={t("memorySettings.openMemory")}>
    <Disclosure label={t("memorySettings.openMemory")} open={open || targeted} onOpenChange={setOpen}>
      <div className="space-y-4 pt-3">{children}</div>
    </Disclosure>
  </section>;
}

export function MemorySettings({ botId, onNavigate, compact = false, onStatusChange, sharedStatus, onMutation, refreshToken, cards = false }: { cards?: boolean; botId?: string; onNavigate?: () => void; compact?: boolean; onStatusChange?: (status: MemoryStatus) => void; sharedStatus?: MemoryStatus; onMutation?: () => void; refreshToken?: number }) {
  const desktop = useDesktopSurface();
  const upgradeContext = useUpgradeContext();
  const { state, dispatch } = useStore();
  const [localStatus, setStatus] = useState<MemoryStatus | null>(null);
  const status = sharedStatus ?? localStatus;
  const [people, setPeople] = useState<HumanBindingsStatus | null>(null);
  const [records, setRecords] = useMemoryRows<MemoryListRow[]>([]);
  // Audiences the status left out (per-conversation ones on a long history), named on demand by scope id.
  const [extraAudiences, setExtraAudiences] = useState<MemoryAudience[]>([]);
  const [askedScopes, setAskedScopes] = useState<ReadonlySet<string>>(new Set());
  const [answeredScopes, setAnsweredScopes] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [scopeId, setScopeId] = useState("");
  const [recordState, setRecordState] = useState("");
  const [view, setView] = useState<MemoryView>("search");
  const [everything, setEverything] = useState(false);
  // What the screen last listed, and what an empty plain list was found to be hiding.
  const [listed, setListed] = useState<{ plain: boolean; query: boolean; empty?: EmptyPlain; preparing?: boolean }>({ plain: true, query: false });
  const [pageIndex, setPageIndex] = useState(0);
  const [pageCursors, setPageCursors] = useState<Array<string | undefined>>([undefined]);
  const [scopeIds, setScopeIds] = useState<string[] | null>(null);
  const [searchNotice, setSearchNotice] = useState<string>();
  const [matchCountLabel, setMatchCountLabel] = useState<string>();
  const [conflicts, setConflicts] = useState<Array<{ id: string; selection: { kind: string; botId?: string; topic?: string; section?: string }; error?: string }>>([]);
  const [conflictCursor, setConflictCursor] = useState<string>();
  const applied = useRef<ListFilters>({ query: "", scopeId: "", recordState: "", view: "search", everything: false });
  const [cursor, setCursor] = useState<string>();
  // `applied` is what the rows show; `chosen` is what was last asked for. An answer to an earlier choice is dropped.
  const chosen = useRef(applied.current);
  const answers = useRef(0);
  const [drafts, write, copies] = useMemoryDrafts(botId ? `bot:${botId}` : "workspace");
  const [unavailable, setUnavailable] = useState<string>();
  const restoring = useRef<string | undefined>(undefined);
  const similar = useSimilarForget();
  const [inspection, setInspection] = useMemoryRows<MemoryInspection | null>(null);
  // Inspect opens the details at the memory it was pressed on, moves there once, and Close goes back to that memory's button.
  const detailsRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!inspection) return;
    detailsRef.current?.scrollIntoView?.({ block: "nearest" });
    detailsRef.current?.focus({ preventScroll: true });
  }, [inspection]);
  const closeDetails = () => {
    const opener = detailsRef.current?.closest("li")?.previousElementSibling?.querySelector<HTMLElement>("[data-memory-inspect]");
    setUnavailable(undefined); setInspection(null);
    opener?.focus();
  };
  const inspected = (record: MemoryRecord) => record.id === inspection?.record.id && record.version === inspection.record.version;
  const [error, setError] = useState<string | null>(null);
  const record = inspection?.record;
  const openDraft = record && drafts.get(record.id);
  const draft = record && openDraft && shownDraft(openDraft, record);
  // One action runs at a time. It is state, so every control disables on the press, says "Working…", and the line at the bottom
  // reports the slow case, the result, or the reason it failed with a Retry.
  type Task = MemoryAction | { everything: boolean } | { view: MemoryView } | "refresh" | "previous" | "next" | "search" | "conflicts" | "retry" | "closeReview";
  const doing = useAction(async (task: Task, success: string = ""): Promise<string> => (await execute(task, success)) ?? success, {
    idle: t("memorySettings.working"), pending: t("memorySettings.working"), success: (line: string) => line, failure: t("memorySettings.didNotWork"),
    slowHint: t("memorySettings.stillWorking"), describeError: cause => message(cause),
  });
  const acting = doing.pending;
  const [importOpen, setImportOpen] = useState(false);
  const [excluded, setExcluded] = useState<string[]>(sharedStatus?.configuration.excludedThreadIds ?? []);
  const [bindingScope, setBindingScope] = useState("");
  const [subject, setSubject] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [importChoice, setImportChoice] = useState(botId ? `bot:${botId}` : "");
  const [topic, setTopic] = useState("");
  const [preview, setPreview] = useMemoryRows<ImportPreview | null>(null);
  const [trackImports, setTrackImports] = useState(false);
  const [fluxMemory, setFluxMemory] = useState<{ external: boolean; keyPresent: boolean; account?: "on" | "off" | "unknown" | "bad_key" | "not_available"; accountRef?: string; existing?: boolean; ownerTurn?: { capture: string; inject: string }; keyOff?: { reason: "final" | "consent" | "not_enabled"; text: string } | null; limitedBots?: number; forgetsWaiting?: number; unconfirmed?: number; spaceGone?: number; spaceBoundText?: string; threadForgottenText?: string; last?: { text: string } } | null>(null);
  /** What Flux still has to confirm: said with a key and without one. */
  const openDeletes = fluxMemory && <>{(fluxMemory.forgetsWaiting ?? 0) > 0 && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-forgets-waiting">Flux has not confirmed {fluxMemory.forgetsWaiting === 1 ? "1 delete" : `${fluxMemory.forgetsWaiting} deletes`} made with a Flux key you used before, so it may still keep that content. Only that key can delete it: connect it again and Murage asks again.</p>}{(fluxMemory.unconfirmed ?? 0) > 0 && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-unconfirmed">Flux has not confirmed {fluxMemory.unconfirmed === 1 ? "1 delete" : `${fluxMemory.unconfirmed} deletes`} yet, so it may still keep that content. Murage keeps asking.</p>}</>;
  const recallContinues = fluxMemory?.account === "unknown" && fluxMemory.ownerTurn?.inject === "on";
  const mounted = useRef(true);
  const waiting = useMemoryWaiting();
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // "Use Flux memory": the one switch for external memory. It shows only with a Flux key, off until the owner turns it on. Its label matches
  // FLUX_MEMORY_DISCLOSURE and FLUX_MEMORY_PRIVACY_LINE (server/flux-memory-envelope.ts).
  const fluxRequest = useRef(0);
  const checkFluxMemory = useCallback(() => {
    const request = ++fluxRequest.current;
    void api("/api/memory/flux-memory?check=1").then(next => {
      if (mounted.current && request === fluxRequest.current) setFluxMemory(next as NonNullable<typeof fluxMemory>);
    }, () => {
      if (mounted.current && request === fluxRequest.current) setFluxMemory(last => last && { ...last, account: "unknown", accountRef: undefined });
    });
  }, []);
  useEffect(() => {
    checkFluxMemory();
    window.addEventListener("focus", checkFluxMemory);
    return () => window.removeEventListener("focus", checkFluxMemory);
  }, [checkFluxMemory]);
  const toggleFluxMemory = () => {
    if (!fluxMemory) return;
    const external = !fluxMemory.external;
    const request = ++fluxRequest.current;
    setFluxMemory({ ...fluxMemory, external, account: undefined, accountRef: undefined });
    void api("/api/memory/flux-memory", { method: "POST", body: JSON.stringify({ external }) }).then(next => {
      if (mounted.current && request === fluxRequest.current) setFluxMemory(next as NonNullable<typeof fluxMemory>);
    }, () => {
      if (mounted.current && request === fluxRequest.current) setFluxMemory(fluxMemory);
    });
  };
  const applyStatus = useCallback((next: MemoryStatus) => {
    if (!mounted.current) return;
    setStatus(next); onStatusChange?.(next);
  }, [onStatusChange]);
  const fillForm = useCallback((next: MemoryStatus) => {
    applyStatus(next);
    setExcluded(next.configuration.excludedThreadIds);
  }, [applyStatus]);
  const loadStatus = useCallback(async (apply = applyStatus) => { apply(await api("/api/memory/status") as MemoryStatus); }, [applyStatus]);
  useEffect(() => {
    if (desktop === true && status?.held && upgradeContext.held === false) void loadStatus().catch(() => { /* a background read after the upgrade: the page keeps the state it shows */ });
  }, [desktop, status?.held, upgradeContext.held, loadStatus]);
  const loadPeople = useCallback(async () => {
    const next = await request({ action: "humans" }) as HumanBindingsStatus;
    if (mounted.current) setPeople(next);
  }, []);
  // One page of today's request says whether an empty plain list hides working notes, or whether there is nothing at all.
  const emptyPlain = useCallback(async (filters: ListFilters, page: ListAnswer): Promise<EmptyPlain | undefined> => {
    if (!plainList(filters) || filters.query.trim() || page.records.length || page.nextCursor || page.preparing) return undefined;
    try {
      const all = await request(memoryListAction("", filters.scopeId, filters.recordState, botId, undefined, "search")) as ListAnswer;
      if (all.preparing) return "unknown";
      if (all.records.some(record => !PLAIN_KINDS.has(record.kind))) return "notes";
      // "Nothing" is claimed only for an unfiltered list the server read to its end.
      return all.records.length || all.nextCursor || filters.scopeId || filters.recordState ? "other" : "nothing";
    } catch { return "unknown"; }
  }, [botId]);
  const loadRecords = useCallback(async (nextCursor?: string, filters = applied.current) => {
    chosen.current = filters;
    const generation = ++answers.current;
    setRecords([]); setCursor(undefined); setSearchNotice(undefined);
    if (!nextCursor) setMatchCountLabel(undefined);
    setListed({ plain: true, query: false, preparing: true });
    let result: ListAnswer;
    try { result = await request(memoryListAction(filters.query, filters.scopeId, filters.recordState, botId, nextCursor, listView(filters))); }
    catch (error) {
      // The list's order changed under the page (the search index was reordered or reset): start again from the newest and say so.
      if (!nextCursor || !/INVALID_MEMORY_CURSOR/.test(error instanceof Error ? error.message : String(error))) throw error;
      result = await request(memoryListAction(filters.query, filters.scopeId, filters.recordState, botId, undefined, listView(filters)));
      nextCursor = undefined;
      result.searchNotice = `The list was refreshed; starting from the newest.${result.searchNotice ? ` ${result.searchNotice}` : ""}`;
    }
    const empty = nextCursor ? undefined : await emptyPlain(filters, result);
    if (!mounted.current || chosen.current !== filters || answers.current !== generation) return;
    applied.current = filters;
    setListed({ plain: plainList(filters), query: Boolean(filters.query.trim()), empty, preparing: result.preparing });
    setRecords(result.records); setCursor(result.nextCursor); if (!filters.scopeId) setScopeIds(result.scopeIds ?? null); setSearchNotice(result.searchNotice);
    // the count comes with the first page of a search ("1,000+" past its cap) and stays while the owner pages
    if (!nextCursor) { setPageIndex(0); setPageCursors([undefined]); setMatchCountLabel(filters.query.trim() ? result.matchCountLabel : undefined); }
  }, [botId, emptyPlain, setRecords]);
  const loadConflicts = async (nextCursor?: string) => {
    const result = await request({ action: "import-review-list", ...(botId ? { botId } : {}), ...(nextCursor ? { cursor: nextCursor } : {}) });
    if (mounted.current) { setConflicts(result.links); setConflictCursor(result.nextCursor); }
  };
  useEffect(() => {
    if (desktop !== true) return;
    let cancelled = false;
    setError(null);
    applied.current = { query: "", scopeId: "", recordState: "", view: "search", everything: false };
    setListed({ plain: true, query: false, preparing: true }); setEverything(false); setQuery(""); setScopeId(""); setRecordState(""); setView("search"); setPageIndex(0); setPageCursors([undefined]); setInspection(null); setRecords([]); setCursor(undefined); setConflicts([]); setConflictCursor(undefined); setSearchNotice(undefined); setPeople(null);
    const first = chosen.current = applied.current;
    const before = answers.current;
    void Promise.all([!sharedStatus && loadStatus(fillForm), request(memoryListAction("", "", "", botId)), botId ? Promise.resolve() : loadPeople()]).then(async ([, result]) => {
      // a later request has already listed something: this answer is older than the rows
      if (cancelled || answers.current !== before) return;
      setRecords(result.records); setCursor(result.nextCursor); setScopeIds(result.scopeIds ?? null); setSearchNotice(result.searchNotice);
      const empty = await emptyPlain(first, result);
      if (!cancelled && answers.current === before) setListed({ plain: true, query: false, empty, preparing: result.preparing });
    }).catch(error => { if (!cancelled) setError(message(error)); });
    return () => { cancelled = true; };
  }, [desktop, botId, loadPeople, loadStatus, emptyPlain]);
  const [revision] = useMemoryRefresh(true, view === "review");
  const restoreDraft = async () => {
    const id = record?.id ?? unavailable ?? restoring.current;
    const edit = id && drafts.get(id);
    setInspection(null);
    if (!id || !edit) return;
    restoring.current = id;
    const generation = answers.current;
    const current = () => mounted.current && answers.current === generation;
    try {
      const detail = await inspectDraft(id, edit.version, current);
      if (!current()) return;
      if (detail === "forgotten") write(id);
      else if (detail) setInspection(detail);
      else throw Error();
      setUnavailable(undefined);
    } catch {
      if (current()) { setUnavailable(id); setError(t("memoryReview.error.generic")); }
    } finally {
      if (current()) restoring.current = undefined;
    }
  };
  const lastLoad = useRef({ loadRecords, revision });
  useLayoutEffect(() => {
    const previous = lastLoad.current;
    lastLoad.current = { loadRecords, revision };
    if (desktop !== true || (previous.loadRecords === loadRecords && previous.revision === revision)) return;
    void Promise.all([loadRecords(undefined, chosen.current), restoreDraft(), previous.loadRecords !== loadRecords && loadStatus()])
      .catch(() => setError(t("memoryNeeds.lookupError")));
  }, [desktop, loadRecords, revision, loadStatus]);
  const firstToken = useRef(true);
  useEffect(() => {
    if (firstToken.current) { firstToken.current = false; return; }
    if (desktop === true) void Promise.all([loadRecords(undefined, chosen.current), ...(botId ? [] : [loadPeople()])]).catch(() => undefined);
  }, [refreshToken]);
  useEffect(() => {
    if (status?.model.state !== "downloading" && !(status?.model.bundled && status.model.state === "unverified") && status?.semantic?.state !== "indexing") return;
    const timer = window.setInterval(() => { void loadStatus().catch(error => { if (mounted.current) setError(message(error)); }); }, 1500);
    return () => window.clearInterval(timer);
  }, [status?.model.state, status?.semantic?.state, loadStatus]);

  const heldScopeIds = records.map(record => record.scopeId).concat(inspection ? [inspection.record.scopeId] : []);
  const wanted = status ? unnamedScopeIds(heldScopeIds, [...status.scopes, ...extraAudiences], askedScopes) : [];
  const wantedKey = wanted.join(",");
  useEffect(() => {
    if (!wantedKey) return;
    const ids = wantedKey.split(",");
    setAskedScopes(previous => new Set([...previous, ...ids]));
    void (async () => {
      for (let at = 0; at < ids.length; at += 50) {
        const chunk = ids.slice(at, at + 50);
        try {
          const answer = await request({ action: "scope-labels", scopeIds: chunk });
          if (mounted.current && Array.isArray(answer?.scopes)) setExtraAudiences(previous => [...previous, ...(answer.scopes as MemoryAudience[])]);
        } catch { /* the label stays unavailable; the record itself is untouched */ }
        if (mounted.current) setAnsweredScopes(previous => new Set([...previous, ...chunk]));
      }
    })();
  }, [wantedKey]);

  const run = doing.run;
  // Actions that change what the status itself lists (audiences, imports). Record actions never reload it.
  const changesStatus = new Set(["bind", "project", "import-commit", "enable-and-import", "import-stop-tracking", "model-download", "rebuild-index"]);
  async function execute(task: Task, success: string): Promise<string | void> {
    if (task === "refresh") { setError(null); await Promise.all([loadStatus(fillForm), loadRecords(), restoreDraft(), ...(botId ? [] : [loadPeople()])]); return t("memorySettings.upToDate"); }
    if (task === "retry" || task === "closeReview") {
      const closeNotebookReview = task === "closeReview";
      const next = await request({ action: "forget-retry", closeNotebookReview }) as Pick<MemoryStatus, "forget" | "fluxOpen">;
      const current = await api("/api/memory/status") as MemoryStatus;
      applyStatus(current);
      if (closeNotebookReview && current.forget && !current.forget.pending?.includes("notebook-review")) return t("memorySettings.forgetHeld.closed");
      if (next.forget?.finished !== true || current.forget?.finished !== true || forgetHeldHere(current)) return t("memorySettings.forgetHeld.title");
      return forgetLeft(next) ?? forgetLeft(current) ?? t("memoryReview.forgotten");
    }
    if (task === "previous" || task === "next") {
      const forward = task === "next", page = pageIndex + (forward ? 1 : -1);
      if (page < 0 || (forward && !cursor)) return;
      const history = forward ? [...pageCursors.slice(0, page), cursor] : pageCursors;
      const generation = answers.current + 1;
      await loadRecords(history[page]);
      if (answers.current === generation) { setPageCursors(history); setPageIndex(page); if (!draft) setInspection(null); }
      return;
    }
    if (task === "search") return loadRecords(undefined, { query, scopeId, recordState, view, everything });
    if (task === "conflicts") return loadConflicts(conflictCursor);
    if (!("action" in task)) {
      if ("everything" in task) return switchList(task.everything);
      setView(task.view); setRecordState(""); setInspection(null);
      await loadRecords(undefined, { query, scopeId, recordState: "", view: task.view, everything });
      if (task.view === "review") await loadConflicts();
      return;
    }
    if (task.action === "import-preview") {
      const result = await request(task);
      if (mounted.current) setPreview(result);
      return t("memorySettings.import.previewReady");
    }
    if (task.action === "import-commit") {
      const result = await request(task);
      if (!mounted.current) return;
      setPreview(now => now?.previewId === task.previewId ? null : now);
      await Promise.all([loadStatus(), loadRecords()]);
      return t("memorySettings.import.result", { imported: result.imported, skipped: result.skipped, originals: result.originals });
    }
    if (task.action === "inspect") {
      const generation = answers.current;
      const result = await request(task);
      if (!mounted.current || generation !== answers.current) return;
      restoring.current = undefined; setUnavailable(undefined); setInspection(result);
      return;
    }
    if (typeof task.id === "string" && (task.version || task.revision) &&
        (inspection?.record.id !== task.id || inspection.record.version !== (task.version ?? task.revision))) return t("memoryPanel.waiting.unsure");
    const action: MemoryAction = task.action === "correct" && draft ? { ...task, text: draft.text, version: draft.version } : task;
    if (action.action === "correct" && (!action.text || draft?.conflict)) return t("memoryPanel.waiting.unsure");
    const before = memoryRevision();
    let answer;
    try { answer = await request(action); }
    catch (cause) {
      if (!["forget", "approve", "correct"].includes(action.action) || !inspection) throw cause;
      const { id } = inspection.record, version = action.action === "correct" && draft ? draft.version : inspection.record.version;
      const notebook = cause instanceof Error && cause.message.includes("MEMORY_NOTEBOOK_NOT_CLEANED");
      if (notebook) { forgotten(id, true); return t("memorySettings.forgetHeld.title"); }
      const check = action.action === "forget" ? forgotten([]) : undefined;
      const now = await (action.action === "approve" ? inspectMemory(id, version) : newestMemory(id, inspection.record.version, action.action === "correct")).catch(() => null);
      if (!now) return t(action.action === "forget" ? "memoryPanel.forget.unsureText" : "memoryPanel.waiting.unsure");
      if (isForgotten(now)) {
        // A notebook may still have a clean successor. Only show the draft if that record is opened again.
        if (action.action === "correct" && draft) write(id, { ...draft, conflict: true });
        else write(id);
        forgotten(id);
        return t(action.action === "forget" ? "memoryPanel.forget.unsureText" : "memoryReview.error.conflict");
      }
      if (mounted.current) setInspection(now, check);
      if (action.action === "approve" && now.record.state === "active") return t("memoryReview.kept");
      if (now.record.version > version && action.action === "correct" && draft && editConflict(cause)) {
        write(id, { ...draft, conflict: true });
        return "";
      }
      if (now.record.version > version && memoryChanged(cause)) return t("memoryReview.error.conflict");
      if (action.action === "correct" && now.record.version > version && now.record.text === action.text) {
        write(id); onMutation?.(); await loadRecords();
        return success;
      }
      throw cause;
    }
    if (action.action === "forget" && typeof action.id === "string") {
      write(action.id);
      const fresh = before === memoryRevision();
      const change = forgotten(action.id);
      if (fresh && mounted.current && record) similar.present(answer, record.text, change);
      return forgetLeft(answer) ?? success;
    }
    if (action.action === "correct" && record) write(record.id);
    if (!mounted.current) return success;
    setInspection(null);
    // The answer carries what changed: a new status for a settings save, the changed record for a record action.
    if (action.action === "configure" && answer?.mode) fillForm(answer as MemoryStatus);
    else if (action.action === "enable-and-import" && answer?.status?.mode) applyStatus(answer.status as MemoryStatus);
    else if (action.action === "model-download" && answer?.model) {
      // The server starts the download and answers at once with "downloading". Apply it now so the 1.5 s poll starts and the progress line appears.
      const next = withModelAnswer(status, answer.model);
      if (next) applyStatus(next); else await loadStatus();
    }
    else if (changesStatus.has(action.action)) await loadStatus();
    await loadRecords(undefined, applied.current);
    onMutation?.();
    if (view === "review") await loadConflicts();
    return forgetLeft(answer) ?? success;
  }
  const perform = async (action: MemoryAction, success: string): Promise<void> => {
    await run(action.action === "correct" ? { action: "correct", id: action.id, version: action.version } : action, success);
  };
  // Download button (Macs without the bundled model): pending label at once, the answer applied, a visible failure with Retry.
  // Advanced "Rebuild search index": starts the same batched re-embedding in the background; progress is status.semantic.
  const rebuild = useAction(async () => { await perform({ action: "rebuild-index" }, t("settings.reindex.started")); }, {
    idle: t("settings.reindex.button"), pending: t("settings.reindex.pending"), success: null, failure: t("settings.reindex.failure"), slowHint: t("settings.reindex.slow"), describeError: cause => message(cause),
  });
  const download = useAction(async () => { await perform({ action: "model-download", confirm: true }, t("memorySettings.download.started")); }, {
    idle: t("memorySettings.download.button"), pending: t("memorySettings.download.starting"), success: null, failure: t("memorySettings.download.failed"), slowHint: t("memorySettings.download.slow"),
  });
  // The press goes through `perform`, which reports pending, the result or the reason through the line at the bottom of this section.
  const go = (action: MemoryAction, success: string) => { void perform(action, success); };
  const changePerson = async (intent: HumanLinkIntent) => {
    await request({ action: "human-link", ...intent });
    await loadPeople();
  };
  const sharePerson = async (intent: HumanShareIntent) => {
    await request({ action: "human-share", ...intent });
    await loadPeople();
  };
  const subjects = [...state.bots.map(bot => ({ value: `bot:${bot.id}`, label: bot.name })), ...state.groups.map(group => ({ value: `room:${group.id}`, label: t("memorySettings.channel", { name: group.name }) }))];
  const subjectFields = () => { const separator = subject.indexOf(":"); return { subjectType: subject.slice(0, separator), subjectId: subject.slice(separator + 1) }; };
  const threads = [...new Map([
    ...excluded.map(id => ({ id, label: t("memorySettings.threadGone") })),
    ...state.bots.flatMap(bot => [{ id: bot.threadId, label: bot.name }, ...allHeldTasks(bot).map(task => ({ id: task.threadId, label: t("memorySettings.threadTask", { bot: bot.name, task: task.title ?? t("memorySettings.taskFallback") }) }))]),
    ...state.groups.map(group => ({ id: group.threadId, label: t("memorySettings.channel", { name: group.name }) })),
  ].map(item => [item.id, item])).values()];
  const byThread = new Map(threads.map(thread => [thread.id, thread.label]));
  const nameAudience = (scope: MemoryAudience) => scope.kind === "conversation" && scope.label === scope.ownerKey
    ? { ...scope, label: byThread.get(scope.ownerKey) ?? t("memorySettings.audience.unavailable") } : scope;
  const listedScopes = status?.scopes.map(nameAudience) ?? [];
  const audiences = [...listedScopes, ...extraAudiences.map(nameAudience)];
  const sections = [...new Set(state.bots.map(bot => bot.section ?? ""))];
  const filters = <>
    <label className="block space-y-1 text-[13px]">{t("memorySettings.audience.label")}<select className={memoryInputClass} value={scopeId} onChange={event => setScopeId(event.target.value)}><option value="">{botId ? t("memorySettings.allAudiencesBot") : t("memorySettings.allAudiencesWorkspace")}</option>{listedScopes.filter(scope => !scopeIds || scopeIds.includes(scope.id) || scope.id === scopeId).map(scope => <option key={scope.id} value={scope.id}>{memoryAudienceLabel(scope)}</option>)}</select></label>
    {view === "search" && <label className="block space-y-1 text-[13px]">{t("memorySettings.show")}<select className={memoryInputClass} value={recordState} onChange={event => setRecordState(event.target.value)}><option value="">{t(everything ? "memorySettings.everything" : "memoryReview.stateCurrent")}</option>{["candidate", "active", "archived", "superseded", "deleted"].filter(value => everything || value !== "active").map(value => <option key={value} value={value}>{memoryStateLabel(value)}</option>)}</select></label>}
  </>;
  const retryDraft = unavailable && drafts.get(unavailable);
  const details = unavailable && retryDraft ? <label className="block space-y-1 text-[13px]">{t("memoryReview.correctionText")}
    <textarea className={memoryInputClass} rows={4} maxLength={4096} value={retryDraft.text} onChange={event => write(unavailable, { ...retryDraft, text: event.target.value })} />
  </label> : inspection && record && <MemoryReview listedBot={records.find(inspected)?.bot?.id}
        onSettings={id => dispatch({ type: "toggleSettings", open: true, botId: id, intent: { section: "memory" } })} sectionRef={detailsRef} key={`${record.id}:${record.version}`} inspection={inspection} busy={acting}
        copies={copies(record.id)} correction={draft?.text} onReload={draft?.conflict ? () => write(record.id) : undefined} setCorrection={text => write(record.id, text === record.text ? undefined : { ...(draft ?? startDraft(record)), text })} audiences={audiences} onAction={perform} onClose={closeDetails} />;
  // one keyed row: a list that reloads moves the open details and keeps what was typed in them
  const detailsRow = details ? <li key="memory-details">{details}</li> : null;
  const showEverything = (next: boolean) => { void run({ everything: next }); };
  async function switchList(next: boolean) {
    const state = !next && recordState === "active" ? "" : recordState;
    setInspection(null); setEverything(next); setRecordState(state);
    const previous = applied.current, generation = answers.current + 1;
    try { await loadRecords(undefined, { query, scopeId, recordState: state, view, everything: next }); }
    catch (error) {
      if (answers.current !== generation) return;
      setEverything(previous.everything); setRecordState(previous.recordState); setQuery(previous.query); setScopeId(previous.scopeId);
      await loadRecords(undefined, previous);
      throw error;
    }
  }
  const folderMemoryUsed = folderMemoryInUse(status?.scopes ?? []);
  if (desktop !== true) return <section className="rounded-xl bg-card p-4"><h2 className="text-[15px] font-medium">{t("memorySettings.managed")}</h2><p role="status" className="mt-2 text-[13px] text-ink-secondary">{desktop === undefined ? t("memorySettings.checkingAccess") : t("memorySettings.desktopOnly")}</p></section>;
  const workspacePage = !compact && !botId;
  const ownOverview = !workspacePage || !sharedStatus;
  const held = status?.forget;
  const modeDescription = status && !upgradeContext.setAside ? memoryModeDescription(upgradeContext, status) : null;
  return <section aria-label={botId ? t("memorySettings.botMemory") : t("memorySettings.workspaceMemory")} className={`min-w-0 space-y-4 text-ink ${compact ? "p-3" : cards ? "" : "rounded-xl bg-card p-4"}`} data-testid="memory-settings" data-compact={compact || undefined}>
    <Part id="memory.overview">
    {ownOverview && <>
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-[16px] font-medium">{botId ? t("memorySettings.botMemory") : t("memorySettings.workspaceMemory")}</h2><button className={memoryButtonClass} disabled={acting} onClick={() => void run("refresh")}>{acting ? t("memorySettings.working") : t("memorySettings.refresh")}</button></div>
    {!compact && <p className="text-[13px] text-ink-secondary">{t("memorySettings.subtitle")}</p>}
    </>}
    </Part>
    {error && <p role="alert" className="break-words text-[13px] text-danger">{error}</p>}
    <MemoryUpgradeDetail />
    {workspacePage && <MemoryDeletionNotice onChanged={() => { void loadStatus().catch(error => setError(message(error))); }} />}
    {status && <>
      {held && forgetHeldHere(status) && <ForgetHeldCard held={held} busy={acting} onRetry={close => void run(close ? "closeReview" : "retry")} />}
      {!workspacePage && <MemoryHealth status={status} />}
      {workspacePage && <InAdvanced part="memory.health"><div id="memory-storage-heading"><MemoryStorageReclaim /></div></InAdvanced>}
      <Part id="memory.overview">
      {ownOverview && <>
      {compact ? <p role="status" className="text-[13px] text-ink-secondary">{modeDescription}{status.mode !== "active" && <>{" "}{t("memorySettings.savedRecordsRemain")}</>}{status.workerError ? <>{" "}{t("memorySettings.processingAttention")}</> : status.runtime?.indexing ? <>{" "}{t("memorySettings.indexUpdating")}</> : ""}</p> : <>
      <p className="text-[12px] text-ink-secondary">{botId ? `${t(records.length === 1 ? "memorySettings.pageOne" : "memorySettings.pageOther", { n: records.length })}${cursor ? ` ${t("memorySettings.moreAvailable")}` : ""}` : t(status.records.active === 1 && !status.recordsMore?.active ? "memorySettings.savedOne" : "memorySettings.savedOther", { count: countText(status.records.active, status.recordsMore?.active), waiting: waiting.total })}{" "}{t("memorySettings.workspaceMode", { mode: status.mode === "active" ? t("memorySettings.mode.active") : status.mode === "capture" ? t("memorySettings.mode.capture") : status.mode === "paused" ? t("memorySettings.mode.paused") : t("memorySettings.mode.off") })}</p>
      <p className="text-[12px] text-ink-secondary">{modeDescription} {status.semantic ? semanticPhrase(status.semantic) : status.mode === "active" && status.model.state !== "ready" ? t("memorySettings.keywordOnly") : status.model.state === "ready" ? status.model.bundled ? t("memorySettings.smartReady") : t("memorySettings.semanticReady") : t("memorySettings.modelNotReady")} {status.workerError ? t("memorySettings.processingAttention") : status.runtime?.indexing ? t("memorySettings.indexUpdating") : ""}{status.backlog.pending > 0 ? <>{" "}{t(status.backlog.pending === 1 && !status.backlog.more?.pending ? "memorySettings.backlogWaitingOne" : "memorySettings.backlogWaiting", { count: countText(status.backlog.pending, status.backlog.more?.pending) })}</> : null}</p>
      </>}
      {status.workerError && <p role="status" className="text-[13px] text-ink-secondary">{workerSentence(status.workerError)}</p>}
      {(() => { const note = indexNoteSentence(status.runtime?.indexNote); return note && <p role="status" className="text-[13px] text-ink-secondary">{note.title && <strong className="font-medium text-ink">{note.title} </strong>}{note.body}</p>; })()}
      {!compact && botId && <div className="space-y-2 text-[13px]"><p className="text-ink-secondary">{t("memorySettings.botNote")}</p><button type="button" className={memoryButtonClass} onClick={() => { onNavigate?.(); dispatch({ type: "toggleAppSettings", open: true, section: "memory" }); }}>{t("memorySettings.openWorkspace")}</button></div>}
      </>}
      {!compact && status.mode === "off" && <div className="space-y-2 rounded-lg border border-hairline/50 p-3 text-[13px]"><p>{t("memorySettings.off.note")}</p><button type="button" className={memoryButtonClass} disabled={acting} onClick={() => go({ action: "enable-and-import" }, t("memorySettings.off.enabled"))}>{acting ? t("memorySettings.working") : t("memorySettings.off.button")}</button></div>}
      </Part>
      <Part id="memory.people">
      <MemoryBrowser anchor={state.appSettingsAnchor} collapsible={workspacePage && !cards}>
      {botId
        ? <NeedsYou subject={{ kind: "bot", id: botId, name: state.bots.find(bot => bot.id === botId)?.name ?? t("memorySettings.yourBot") }} />
        : waiting.subjects.filter(item => item.waiting > 0 || item.later > 0).map(item => <NeedsYou key={`${item.kind}:${item.id}`} subject={{ kind: item.kind, id: item.id, name: item.name || (item.kind === "bot" ? state.bots.find(bot => bot.id === item.id)?.name : state.groups.find(group => group.id === item.id)?.name) || t("memorySettings.sharedNotes") }} />)}
      {!botId && people && <div data-setting-control="memory-people-heading"><MemoryPeople people={people} audiences={audiences} disabled={false} onLink={changePerson} onShare={sharePerson} onRefresh={loadPeople} /></div>}
      <nav aria-label={t("memorySettings.viewsLabel")} className="flex flex-wrap gap-2">{([["search", t("memorySettings.search")], ["important", t("memorySettings.important")], ["recent", t("memorySettings.recent")], ["review", t("memorySettings.waitingView")]] as const).map(([value, label]) => <button key={value} type="button" disabled={acting} aria-label={value === "search" ? t("memorySettings.searchView") : label} aria-pressed={view === value} className={`${memoryButtonClass} ${view === value ? "border-focus bg-inset" : ""}`} onClick={() => void run({ view: value })}>{label}</button>)}</nav>
      <form className="grid min-w-0 gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 15rem), 1fr))" }} onSubmit={event => { event.preventDefault(); setInspection(null); void run("search"); }}>
        <label className="col-span-full block min-w-0 space-y-1 text-[13px]">{t("memorySettings.searchMemory")}<input className={memoryInputClass} value={query} maxLength={4096} onChange={event => setQuery(event.target.value)} /></label>
        {compact ? <Disclosure className="col-span-full border-0 p-0" label={<>{t("memorySettings.filters")}{scopeId || recordState ? <>{" "}{t("memorySettings.filtersSelected")}</> : ""}</>}><div className="space-y-3 pt-2">{filters}</div></Disclosure> : filters}
        {view === "search" && <label className="col-span-full flex min-h-11 items-center gap-2 text-[13px]"><input type="checkbox" checked={everything} disabled={acting} onChange={event => showEverything(event.target.checked)} />{t("memorySettings.includeNotes")}</label>}
        <button className={memoryButtonClass} disabled={acting}>{acting ? t("memorySettings.working") : t("memorySettings.search")}</button>
      </form>
      {matchCountLabel && <p className="text-[12px] text-ink-secondary">{matchCountLabel === "1" ? t("memorySettings.matchOne") : t("memorySettings.matchOther", { count: matchCountLabel })}</p>}
      {listed.preparing && !searchNotice && !error && <p role="status">{t("memoryPanel.loading")}</p>}
      {searchNotice && <p role="status" className="text-[12px] text-ink-secondary">{searchNotice}</p>}
      {compact && records.length > 0 && <p className="text-[12px] text-ink-secondary">{t(records.length === 1 ? "memorySettings.pageOne" : "memorySettings.pageOther", { n: records.length })}{cursor ? ` ${t("memorySettings.moreAvailable")}` : ""}</p>}
      <ul aria-label={t("memorySettings.recordsLabel")} className="space-y-2">
        {records.flatMap(record => [<li key={`${record.id}:${record.version}`} className="rounded-lg border border-hairline/40 p-3" data-memory-id={record.id}>
          <p className="whitespace-pre-wrap break-words text-[13px] line-clamp-3">{memoryRecordText(record)}</p>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2"><span className="text-[12px] text-ink-secondary">{!compact && <>{recordAudienceLabel(record.scopeId, audiences, answeredScopes.has(record.scopeId))} · </>}{memoryRecordStateLabel(record)}{record.ownerPinned ? ` ${t("memorySettings.pinned")}` : ""}{!compact && <> · {memoryRecordOriginLabel(record)}</>} · <time dateTime={new Date(record.validFrom).toISOString()}>{new Date(record.validFrom).toLocaleDateString()}</time></span><button data-memory-inspect className={memoryButtonClass} disabled={acting} onClick={() => void run({ action: "inspect", id: record.id, version: record.version })}>{t("memorySettings.inspect")}</button></div>
        </li>, ...(inspected(record) ? [detailsRow] : [])]).concat(records.some(inspected) ? [] : [detailsRow])}
      </ul>
      {!records.length && !cursor && !listed.preparing && (!listed.plain ? <p className="text-[13px] text-ink-secondary">{t("memorySettings.noMatches")}</p>
        // an empty plain list waits for the one-page answer before it claims anything
        : (listed.query || listed.empty) && <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-secondary">
          <p>{t(listed.empty === "notes" ? "memorySettings.notesHidden" : listed.empty === "nothing" ? "memorySettings.nothingHere" : listed.empty === "unknown" ? "memorySettings.notesUnchecked" : "memorySettings.noMatches")}</p>
          {listed.empty !== "nothing" && <button type="button" className={memoryButtonClass} disabled={acting} onClick={() => showEverything(true)}>{t(listed.query ? "memorySettings.searchEverything" : "memorySettings.show")}</button>}
        </div>)}
      {(cursor || pageIndex > 0) && <nav aria-label={t("memorySettings.pagesLabel")} className="flex items-center gap-3"><button className={memoryButtonClass} disabled={pageIndex === 0} onClick={() => void run("previous")}>{t("memorySettings.previousPage")}</button><span className="text-[12px] text-ink-secondary">{t("memorySettings.page", { n: pageIndex + 1 })}</span><button className={memoryButtonClass} disabled={!cursor} onClick={() => void run("next")}>{t("memorySettings.nextPage")}</button></nav>}
      {view === "review" && <section aria-label={t("memorySettings.changes.aria")} className="space-y-2"><h3 className="text-[14px] font-medium">{t("memorySettings.changes.title")}</h3><p className="text-[12px] text-ink-secondary">{t("memorySettings.changes.note")}</p>{conflicts.map(link => <div key={link.id} className="space-y-2 rounded-lg border border-hairline/40 p-3 text-[13px]"><p>{link.selection.kind === "bot" ? t("memorySettings.botTopic", { name: state.bots.find(bot => bot.id === link.selection.botId)?.name ?? t("memorySettings.botGone"), topic: link.selection.topic ?? "MEMORY.md" }) : t("memorySettings.teamBrief", { section: link.selection.section || t("memorySettings.general") })}</p><p className="text-ink-secondary">{link.error === "MEMORY_IMPORT_REVIEW_CONFLICT" ? t("memorySettings.changes.conflict") : importSentence(link.error, t("memorySettings.changes.attention"))}</p><button className={memoryButtonClass} onClick={() => go({ action: "import-stop-tracking", id: link.id }, t("memorySettings.changes.stopped"))}>{t("memorySettings.changes.stop")}</button></div>)}{!conflicts.length && <p className="text-[12px] text-ink-secondary">{t("memorySettings.changes.none")}</p>}{conflictCursor && <button className={memoryButtonClass} onClick={() => void run("conflicts")}>{t("memorySettings.changes.next")}</button>}</section>}
      {similar.dialog}
      {similar.result}

      {compact && <div className="space-y-2 border-t border-hairline/40 pt-3 text-[13px]"><p className="text-ink-secondary">{t("memorySettings.compactNote")}</p><button type="button" className={memoryButtonClass} onClick={() => { onNavigate?.(); dispatch({ type: "toggleAppSettings", open: true, section: "memory" }); }}>{t("memorySettings.openWorkspace")}</button></div>}
      {!compact && status.retention && <p className="text-[12px] text-ink-secondary">{t("memorySettings.retention")}</p>}
      </MemoryBrowser>
      </Part>
      {workspacePage && <>
        <InAdvanced part="memory.procedures">
        <MemoryEvolutionControls status={status.classificationEvolution??null} disabled={acting} onRefresh={loadStatus}/>
        <ProcedureEvaluationAdmissions status={status.procedureEvolution??null} disabled={acting} onRefresh={loadStatus}/>
        </InAdvanced>
        <InAdvanced part="memory.reindex">
        {!status.model.bundled && <section aria-label={t("memorySettings.model.title")} className="rounded-lg border border-hairline/40 p-3 text-[13px]"><h3 className="text-[14px] font-medium">{t("memorySettings.model.title")}</h3>
          <p className="mt-1" data-testid="memory-model-status">{({ missing: t("memorySettings.model.missing"), unverified: t("memorySettings.model.unverified"), downloading: t("memorySettings.model.downloading", { percent: status.model.totalBytes > 0 ? Math.round(100 * status.model.bytesDownloaded / status.model.totalBytes) : 0 }), ready: t("memorySettings.model.ready"), failed: t("memorySettings.model.failed") } as const)[status.model.state]}</p>
          {status.model.state === "downloading" && <progress data-testid="memory-model-progress" aria-label={t("memorySettings.model.progress")} className="h-2 w-full accent-accent" max={100} value={status.model.totalBytes > 0 ? Math.round(100 * status.model.bytesDownloaded / status.model.totalBytes) : 0} />}
          {status.model.state === "ready" && <p role="status" className="text-success">{t("memorySettings.model.finished")}</p>}
          {status.model.state !== "ready" && <p className="text-ink-secondary">{t("memorySettings.model.smartNote")}</p>}
          {status.model.error && <p role="alert" className="text-danger">{modelSentence(status.model.error)}</p>}
          <div className="mt-2"><ActionButton action={download} className={memoryButtonClass} blocked={status.model.state === "downloading" || status.model.state === "ready" || acting}>{t("memorySettings.download.button")}</ActionButton></div>
          <p className="mt-1 text-[12px] text-ink-secondary">{t("memorySettings.model.downloadNote")}</p></section>}
        </InAdvanced>
        <InAdvanced part="memory.health">
        <MemoryHealth status={status} open />
        </InAdvanced>
        <InAdvanced part="memory.reindex">
        <section aria-labelledby="memory-reindex-title" className="rounded-lg border border-hairline/40 p-3 text-[13px]"><h3 id="memory-reindex-title" className="text-[14px] font-medium">{t("settings.reindex.title")}</h3>
          <p className="mt-1 text-[12px] text-ink-secondary">{t("settings.reindex.note")}</p>
          {status.semantic && <p role="status" data-testid="memory-reindex-progress" className="mt-1">{semanticPhrase(status.semantic)}</p>}
          {status.mode === "off" && <p className="mt-1 text-ink-secondary">{t("settings.reindex.off")}</p>}
          {status.mode !== "off" && status.model.state !== "ready" && <p className="mt-1 text-ink-secondary">{t("settings.reindex.modelNotReady")}</p>}
          <div className="mt-2"><ActionButton data-setting-control="memory-reindex-heading" action={rebuild} className={memoryButtonClass} blocked={acting || status.mode === "off" || status.model.state !== "ready" || status.semantic?.state === "indexing"}>{t("settings.reindex.button")}</ActionButton></div></section>
        </InAdvanced>
        <InAdvanced part="memory.health">
        <section aria-label={t("memorySettings.excluded.title")} className="rounded-lg border border-hairline/40 p-3">
          <h3 className="text-[14px] font-medium">{t("memorySettings.excluded.title")}</h3>
          <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); go({ action: "configure", excludedThreadIds: excluded }, t("memorySettings.excluded.saved")); }}>
            <fieldset className="space-y-3" disabled={acting}><legend className="sr-only">{t("memorySettings.excluded.legend")}</legend>
              <fieldset className="space-y-1"><legend className="text-[13px] font-medium">{t("memorySettings.excluded.exclude")}</legend><p className="text-[12px] text-ink-secondary">{t("memorySettings.excluded.note")}</p>{threads.map(thread => <label key={thread.id} className="flex min-h-10 items-center gap-2 text-[13px]"><input type="checkbox" checked={excluded.includes(thread.id)} onChange={event => setExcluded(previous => event.target.checked ? [...previous, thread.id] : previous.filter(id => id !== thread.id))} />{thread.label}</label>)}</fieldset>
              <button className={memoryButtonClass}>{acting ? t("memorySettings.working") : t("memorySettings.excluded.save")}</button>
            </fieldset>
          </form>
          <div className="mt-4 space-y-2 text-[12px] text-ink-secondary"><h4 className="text-[13px] font-medium text-ink">{t("memorySettings.backlog.title")}</h4><p>{t("memorySettings.backlog", { pending: countText(status.backlog.pending, status.backlog.more?.pending), leased: countText(status.backlog.leased, status.backlog.more?.leased), deferred: countText(status.backlog.deferred, status.backlog.more?.deferred), failed: countText(status.backlog.failed, status.backlog.more?.failed) })}</p>{status.backlog.oldestQueuedAt !== null && <p>{t("memorySettings.oldestQueued", { date: new Date(status.backlog.oldestQueuedAt).toLocaleString() })}</p>}<p>{t("memorySettings.deletionPending", { count: countText(status.deletion.pending, status.deletion.more) })}</p>{status.workerError && <p role="status">{workerSentence(status.workerError)}</p>}
          </div>
        </section>
        </InAdvanced>
        <InAdvanced part="memory.audience">
        <section aria-label={t("memorySettings.audienceAccess")} className="rounded-lg border border-hairline/40 p-3"><h3 id="memory-audience-title" className="text-[14px] font-medium">{folderMemoryUsed ? t("memorySettings.audienceAccessFolder") : t("memorySettings.audienceAccess")}</h3><p className="mt-1 text-[12px] text-ink-secondary">{t("memorySettings.access.note")}</p><fieldset className="mt-3 space-y-3" disabled={acting}><legend className="sr-only">{t("memorySettings.access.legend")}</legend>
          <label className="block space-y-1 text-[13px]">{t("memorySettings.access.allowFor")}<select data-setting-control="memory-audience-heading" className={memoryInputClass} value={subject} onChange={event => setSubject(event.target.value)}><option value="">{t("memorySettings.access.chooseSubject")}</option>{subjects.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
          <form className="space-y-2" onSubmit={event => { event.preventDefault(); go({ action: "bind", scopeId: bindingScope, ...subjectFields() }, t("memorySettings.access.saved")); }}><label className="block space-y-1 text-[13px]">{t("memorySettings.access.shared")}<select className={memoryInputClass} value={bindingScope} onChange={event => setBindingScope(event.target.value)}><option value="">{t("memorySettings.access.chooseAudience")}</option>{status.scopes.filter(scope => ["project", "team", "workspace", "preferences", "room"].includes(scope.kind)).map(scope => <option key={scope.id} value={scope.id}>{memoryAudienceLabel(scope)}</option>)}</select></label><button className={memoryButtonClass} disabled={!subject || !bindingScope}>{acting ? t("memorySettings.working") : t("memorySettings.access.grant")}</button></form>
          {/* Folder memory (the "project" scope kind) is not a channel project; shown only where it is already used (plan 3.8, PM5). */}
          {folderMemoryUsed && <form className="space-y-2" onSubmit={event => { event.preventDefault(); go({ action: "project", path: projectPath, ...subjectFields() }, t("memorySettings.access.folderCreated")); }}><label className="block space-y-1 text-[13px]">{t("memorySettings.access.folder")}<input className={memoryInputClass} value={projectPath} onChange={event => setProjectPath(event.target.value)} placeholder={t("memorySettings.access.folderPlaceholder")} /></label><button className={memoryButtonClass} disabled={!subject || !projectPath.trim()}>{acting ? t("memorySettings.working") : t("memorySettings.access.addFolder")}</button></form>}
        </fieldset></section>
        </InAdvanced>
      </>}
      <Part id="memory.overview">
      {status?.pastChats?.running && <p role="status" className="flex items-center gap-2 text-[12px] text-ink-secondary" data-testid="memory-past-chats"><span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 rounded-full bg-accent motion-safe:animate-pulse" />Reading past conversations: {status.pastChats.threadsDone.toLocaleString()} of {status.pastChats.threads.toLocaleString()} read, {status.pastChats.messagesQueued >= 1000 ? "1,000+" : status.pastChats.messagesQueued.toLocaleString()} messages queued. Chat works meanwhile.</p>}
      </Part>
      <Part id="memory.connection">
      {fluxMemory && !fluxMemory.keyPresent && ((fluxMemory.forgetsWaiting ?? 0) > 0 || (fluxMemory.unconfirmed ?? 0) > 0) && <div className="rounded-lg border border-hairline/40 p-3 text-[13px]">{openDeletes}</div>}
      {fluxMemory?.keyPresent && <div className="rounded-lg border border-hairline/40 p-3 text-[13px]"><div className="flex items-start justify-between gap-3"><span id="memory-use-flux">Use Flux memory. With memory on here and in your Flux account, Murage can use Flux memory even on other engines. Before the bot answers, Murage may send Flux up to 1,024 bytes of your message to look up past chats, even if the turn fails. After each eligible turn, Murage sends your message to Flux, never the bot's reply. Each bot has its own space. Long messages are shortened. Rooms, guests and bots with memory off, learning paused or Ask first on are excluded. The bot can recall your saved messages from its private chats while the original message and receipt are on this device. If a save was never confirmed, Forget can erase the whole chat from Flux and stop future saves there. When you delete a chat or bot, Murage asks Flux to delete its copy. This can take time and needs the original key. Until Flux confirms, it is listed here as open. Switching this off stops new saves and reads here. Your Flux account and local memory settings stay the same.</span><Switch className={cards ? "settings-switch" : undefined} aria-labelledby="memory-use-flux" checked={fluxMemory.external} onClick={toggleFluxMemory} /></div>
        {fluxMemory.external && (fluxMemory.account === "off" || fluxMemory.account === "not_available" || (fluxMemory.existing && fluxMemory.account === "unknown" && !recallContinues)) && <p role="status" className="mt-2">
          One more step: turn on memory in your Flux account{" "}
          <a className="text-accent underline" target="_blank" rel="noopener noreferrer" href={`${FLUX_WEB_ORIGIN}/home/memory?from=murage${fluxMemory.accountRef ? "&ref=" + encodeURIComponent(fluxMemory.accountRef) : ""}`}>Open Flux Router</a>
        </p>}
        {fluxMemory.external && fluxMemory.account === "bad_key" && <p role="status" className="mt-2">{t("fluxKeyBanner.refused")}</p>}
        {fluxMemory.external && !recallContinues && fluxMemory.existing && fluxMemory.ownerTurn?.capture === "on" && fluxMemory.account !== "on" && fluxMemory.account !== "bad_key" && <p className="mt-2">Your earlier choice still allows saving. Recall waits for your Flux account.</p>}
        {fluxMemory.external && recallContinues && <p className="mt-2">Saving and recall stay on based on the last successful check.</p>}
        {fluxMemory.external && fluxMemory.account === "unknown" && <p role="status" className="mt-2">Couldn't check. <button className="text-accent underline" type="button" onClick={checkFluxMemory}>Try again.</button></p>}
        {fluxMemory.keyOff && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-key-off">{fluxMemory.keyOff.text}</p>}{(fluxMemory.limitedBots ?? 0) > 0 && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-limited-bots">Flux memory is full for this Flux account (1,000 bots), so {fluxMemory.limitedBots === 1 ? "1 bot is" : `${fluxMemory.limitedBots} bots are`} not saved there. Murage's own memory keeps working.</p>}{fluxMemory.spaceBoundText && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-space-bound">{fluxMemory.spaceBoundText}</p>}{fluxMemory.threadForgottenText && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-thread-forgotten">{fluxMemory.threadForgottenText}</p>}{(fluxMemory.spaceGone ?? 0) > 0 && <p role="status" className="mt-2 text-[12px] text-ink-secondary" data-testid="flux-memory-space-gone">Flux memory is off for {fluxMemory.spaceGone === 1 ? "1 bot" : `${fluxMemory.spaceGone} bots`} whose Flux space was deleted. Murage's own memory keeps working.</p>}{openDeletes}{fluxMemory.last && <p className="mt-2 text-[12px] text-ink-secondary">Last Flux turn: {fluxMemory.last.text}</p>}</div>}
      </Part>
      <Part id="memory.about-me">
      {workspacePage && <LearnAboutMe desktop={desktop} memoryActive={status.mode === "active"} request={request} />}
      </Part>
      <Part id="memory.import">
      {!compact && <section aria-label={t("memorySettings.import.title")} className="space-y-3"><div className="flex flex-wrap items-center justify-between gap-3"><div><h3 id="memory-import-title" className="text-[14px] font-medium">{t("memorySettings.import.title")}</h3><p className="text-[13px] text-ink-secondary">{t("memorySettings.import.subtitle")}</p></div><button type="button" data-setting-control="memory-import-heading" className={memoryButtonClass} aria-expanded={importOpen} aria-controls="memory-import-panel" onClick={() => setImportOpen(!importOpen)}>{importOpen ? t("memorySettings.import.hide") : t("memorySettings.import.title")}</button></div>
        <div id="memory-import-panel" hidden={!importOpen} className="space-y-3 rounded-lg border border-hairline/40 p-3"><p className="text-[12px] text-ink-secondary">{t("memorySettings.import.previewNote")}</p>
        <MemoryNotebookPicker botId={botId} onPreview={setPreview} />
        <div className="flex items-start justify-between gap-3 text-[13px]"><span id="memory-track-imports">{t("memorySettings.import.track")}</span><Switch className={cards ? "settings-switch" : undefined} aria-labelledby="memory-track-imports" checked={trackImports} onClick={() => setTrackImports(!trackImports)} /></div>
        <form className="space-y-2" onSubmit={event => { event.preventDefault();
          const separator = importChoice.indexOf(":"); const kind = importChoice.slice(0, separator), value = importChoice.slice(separator + 1);
          const selection = kind === "bot" ? { kind, botId: value, ...(topic.trim() ? { topic: topic.trim() } : {}) } : { kind: "section", section: value };
          void run({ action: "import-preview", selections: [selection] });
        }}>
          <label className="block space-y-1 text-[13px]">{t("memorySettings.import.notes")}<select className={memoryInputClass} value={importChoice} onChange={event => { setImportChoice(event.target.value); setPreview(null); }}><option value="">{t("memorySettings.import.choose")}</option>{state.bots.filter(bot => !botId || bot.id === botId).map(bot => <option key={bot.id} value={`bot:${bot.id}`}>{t("memorySettings.import.notebookOption", { name: bot.name })}</option>)}{!botId && sections.map(section => <option key={section} value={`section:${section}`}>{t("memorySettings.import.teamBriefOption", { section: section || t("memorySettings.general") })}</option>)}</select></label>
          {importChoice.startsWith("bot:") && <label className="block space-y-1 text-[13px]">{t("memorySettings.import.topic")}<input className={memoryInputClass} value={topic} onChange={event => { setTopic(event.target.value); setPreview(null); }} placeholder={t("memorySettings.import.topicPlaceholder")} /></label>}
          <button className={memoryButtonClass} disabled={!importChoice || acting}>{acting ? t("memorySettings.working") : t("memorySettings.import.preview")}</button>
        </form>
        {preview && <section aria-label={t("memorySettings.import.previewLabel")} className="space-y-2">{preview.items.map(item => <div key={item.path} className="rounded-lg border border-hairline/40 p-3"><p className="break-all text-[12px]">{item.path}</p><p className="text-[12px] text-ink-secondary">{item.scopeLabel} · {item.alreadyImported ? t("memorySettings.import.already") : t("memorySettings.import.new")}</p><p className="mt-2 whitespace-pre-wrap break-words text-[13px]">{item.text}</p></div>)}<p className="text-[12px] text-ink-secondary">{t("memorySettings.import.expires", { date: new Date(preview.expiresAt).toLocaleString() })}</p><button className={memoryButtonClass} disabled={preview.expiresAt <= Date.now() || acting} onClick={() => void run({ action: "import-commit", previewId: preview.previewId, track: trackImports })}>{acting ? t("memorySettings.working") : t("memorySettings.import.commit")}</button></section>}
      </div></section>}
      </Part>
    </>}
    <div className="sticky bottom-3 z-10 rounded-lg bg-card/95 px-1"><ActionStatus action={doing} /></div>
  </section>;
}
