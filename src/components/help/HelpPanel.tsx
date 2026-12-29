// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The "?" help panel (UX overhaul slice 4, lane L4A; Phase 2 spec 2.11 and 3).
// Loaded on first use by HelpHost.tsx, which holds the tab, the keys and the
// modal-window watch.
//
// A side panel on the right, 360 px by default (drag or arrow keys to resize,
// remembered on this device), full width under 520 px. Never a
// modal: no backdrop, the screen underneath keeps working. Opens with the "?"
// tab, the "?" key when no box has focus, and Cmd/Ctrl+/ always (even in the
// composer). Esc inside it closes it; focus goes in on open and back to where
// it was on close.
//
// Sections, top to bottom: On this screen (screens index tips); Ask about
// this screen, which opens the Chief of Staff's chat with the screen named
// (L4B's fallback, src/lib/help-ask-chief.ts), or, with no engine, the line
// that says how to get one; Search
// help (GET /api/help/search over the shipped docs in English; in any other
// language, that language's Help pack on this device,
// src/lib/help-pack-search.ts); links; and the feedback
// form, last, so asking for help always comes first.
import "@/lib/face-g5-words";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useRegisterHelpDock } from "@/lib/help-dock";
import { Keyboard, Loader2, Megaphone, MessageCircle, Plug, Search, Sparkles, X } from "lucide-react";
import { api, useStore } from "@/state/store";
import { openKeyboardShortcuts, openWhatsNew } from "@/lib/app-events";
import type { HelpResult } from "../../../shared/help-search";
import { feedbackEnvelopeForPicked, feedbackEnvelopeForScreen, resolveHelpScreen, type FeedbackSurface, type HelpScreenInput, type ScreenEnvelope } from "@/lib/screen-envelope";
import { resolveSettingsSection } from "@/lib/settings-pages";
import { shortcutPlatformIsMac } from "@/lib/mod-shortcut";
import { botRole } from "@/lib/bot-role";
import { askChiefAboutScreen, chiefFor } from "@/lib/help-ask-chief";
import type { HelpAskProps } from "./HelpAsk";
import { AskAboutScreen } from "./HelpAskChief";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Notice } from "../ui/Notice";
import { Lead, Row, Rows } from "../ui/Row";
import { Tip } from "@/components/ui/Tip";
import { screenEntry, type ScreenIndexEntry } from "@/lib/screens-index";
import { canonicalCode, ensureHelp, useHelpCopy } from "@/lib/help-copy-store";
import { searchHelpPack } from "@/lib/help-pack-search";
import { languageCode, t } from "@/lib/i18n";
import { FeedbackForm, type SendFeedback } from "./FeedbackForm";
import { HelpTips } from "./HelpTips";
import { hx, modWord } from "./help-copy";
import { HelpFrame, useHintsReset } from "./HelpHost";

// Ask is loaded when Help opens; fixture controls remain build-mode only.
const HelpAsk = lazy(() => import.meta.env.MODE === "help-fixture"
  ? import("./HelpAskL13Fixture")
  : import("./HelpAsk"));

// The always-loaded part, named here too so callers and tests have one place.
export {
  dispatchHelpKey, HELP_LAYER, HelpHost, helpKeyAction, HelpLauncher, installHelpKeys, isTypingTarget, openModalWindow,
  registerHintsReset, setHelpKeyHandler, watchModalWindow,
  type HelpHostProps, type HelpKeyAction, type HelpKeyEvent, type HelpKeyHandler,
} from "./HelpHost";

// ── width, remembered on this device ─────────────────────────────────────

export const HELP_WIDTH = { initial: 360, min: 320, max: 560, step: 24 } as const;
export const HELP_WIDTH_KEY = "murage.help.width";
export const clampHelpWidth = (width: number): number =>
  Number.isFinite(width) ? Math.round(Math.min(HELP_WIDTH.max, Math.max(HELP_WIDTH.min, width))) : HELP_WIDTH.initial;
function readWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(HELP_WIDTH_KEY);
    return raw ? clampHelpWidth(Number(raw)) : HELP_WIDTH.initial;
  } catch { return HELP_WIDTH.initial; }
}
function rememberWidth(width: number): void {
  try { globalThis.localStorage?.setItem(HELP_WIDTH_KEY, String(width)); } catch { /* blocked storage: the width lasts this session */ }
}

// ── search ───────────────────────────────────────────────────────────────

export type SearchHelp = (query: string, signal: AbortSignal) => Promise<HelpResult[]>;
export const searchHelpRoute: SearchHelp = async (query, signal) => {
  const body = await api(`/api/help/search?q=${encodeURIComponent(query)}&limit=5`, { signal });
  return Array.isArray(body?.results) ? body.results : [];
};

type SearchState = { phase: "idle" } | { phase: "loading" } | { phase: "done"; results: HelpResult[] } | { phase: "failed" };

/** Where search looks: the docs route in English, the language's own Help pack
 *  on this device in any other language (the route answers from English docs). */
export function helpSearchMode(code: string): "route" | "pack" {
  return canonicalCode(code) === "en" ? "route" : "pack";
}

/** Search in a language other than English: the ready Help pack only, never the route. */
function PackResults({ query, params, onOpenScreen, empty }: { query: string; params: Record<string, string>; onOpenScreen: (key: string) => void; empty: ReactNode }) {
  const words = query.trim();
  const { code } = useHelpCopy();
  // The results are the active pack's words, so a language change searches again.
  const results = useMemo(() => (words ? searchHelpPack(words, hx, params) : []), [words, params, code]);
  if (!words) return null;
  if (!results.length) return empty;
  return (
    <ul className="divide-y divide-[var(--lk-line-soft)]" data-help-pack-results>
      {results.map((result) => (
        <li key={result.key} className="py-2.5">
          <div className="text-[14px] font-medium text-ink">{result.title}</div>
          <p className="mt-1 line-clamp-2 text-[12.5px] leading-[18px] text-ink-secondary">{result.line}</p>
          <Button kind="quiet" onClick={() => onOpenScreen(result.key)}>{hx("ux.l4a.panel.openScreenHelp")}</Button>
        </li>
      ))}
    </ul>
  );
}

/** What the route search shows: nothing at all unless this language searches the route, so English results never sit beside a pack's. */
export function visibleSearchState(mode: ReturnType<typeof helpSearchMode>, state: SearchState): SearchState {
  return mode === "route" ? state : { phase: "idle" };
}

function HelpSearch({ search, code, params, onOpenScreen, query, setQuery, reset }: { search: SearchHelp; code: string; params: Record<string, string>; onOpenScreen: (key: string) => void; query: string; setQuery: (value: string) => void; reset: () => void }) {
  const ids = useId();

  const [state, setState] = useState<SearchState>({ phase: "idle" });
  const [attempt, setAttempt] = useState(0);
  const mode = helpSearchMode(code);
  useEffect(() => {
    const words = query.trim();
    // Only English asks the docs route; other languages search their Help pack below.
    if (mode !== "route" || !words) { if (state.phase !== "idle") setState({ phase: "idle" }); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setState({ phase: "loading" });
      search(words, controller.signal)
        .then((results) => { if (!controller.signal.aborted) setState({ phase: "done", results }); })
        .catch(() => { if (!controller.signal.aborted) setState({ phase: "failed" }); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
    // state.phase is read only to skip a no-op reset; as a dependency it would abort the search it just started.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, search, attempt, mode]);
  const shown = visibleSearchState(mode, query.trim() ? state : { phase: "idle" });
  const empty = (
    <div className="space-y-2">
      <p className="text-[13.5px] leading-5 text-ink-secondary">{hx("ux.l4a.panel.noResults")}</p>
      <Button onClick={reset}>{hx("ux.l4a.panel.openScreenHelp")}</Button>
    </div>
  );
  return (
    <section aria-labelledby={`${ids}-h`} className="border-b border-[var(--lk-line-soft)] px-5 py-4">
      <h3 id={`${ids}-h`} className={heading}>{hx("ux.l4a.panel.searchHeading")}</h3>
      <Field type="search" icon={Search} label={hx("ux.l4a.panel.searchLabel")} placeholder={hx("ux.l4a.panel.searchPlaceholder")}
        value={query} onChange={(event) => {
          const value = event.target.value;
          setQuery(value);
          setState(value.trim() && mode === "route" ? { phase: "loading" } : { phase: "idle" });
        }} />
      <div aria-live="polite" className={query.trim() ? "mt-3" : undefined}>
        {mode === "pack" && <PackResults query={query} params={params} onOpenScreen={onOpenScreen} empty={empty} />}
        {shown.phase === "loading" && <p className="lk-meta flex items-center gap-2"><Loader2 size={16} aria-hidden className="animate-spin" />{hx("ux.l4a.panel.searching")}</p>}
        {shown.phase === "failed" && <Notice tone="bad" title={hx("ux.l4a.panel.searchFailed")}
          action={<Button onClick={() => setAttempt((n) => n + 1)}>{hx("ux.l4a.panel.searchRetry")}</Button>} />}
        {shown.phase === "done" && shown.results.length === 0 && empty}
        {shown.phase === "done" && shown.results.length > 0 && (
          <ul className="divide-y divide-[var(--lk-line-soft)]">
            {shown.results.map((result) => (
              <li key={result.id} className="py-2.5">
                <div className="text-[14px] font-medium text-ink">{result.heading ? `${result.title} · ${result.heading}` : result.title}</div>
                <p className="mt-1 line-clamp-2 text-[12.5px] leading-[18px] text-ink-secondary">{result.text}</p>
                {result.where && <p className="lk-meta inline">{hx("ux.l4a.panel.where", { where: result.where })}</p>}
                {result.where && result.url.startsWith("https://") && " · "}
                {result.url.startsWith("https://") && (
                  <a href={result.url} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-9 items-center text-[12.5px] font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-focus">
                    {hx("ux.l4a.panel.readMore")}
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}


// ── the panel ────────────────────────────────────────────────────────────

const heading = "mb-2 text-[12px] leading-4 font-semibold text-ink-secondary";

export interface HelpPanelProps {
  entry: ScreenIndexEntry | undefined;
  params: Record<string, string>;
  title: string;
  /** What the feedback form sends about this screen: feedbackEnvelopeForScreen(), fixed tables only. */
  envelope: ScreenEnvelope;
  surface: FeedbackSurface;
  /** No engine can answer: tips and search still work, plus how to get one. */
  noEngine: boolean;
  onClose: () => void;
  onOpenEngines: () => void;
  onAskBot: () => void;
  /** Ask about this screen: the Chief of Staff's name, and the ask that opens its chat. Drawn only when an engine can answer. */
  chiefName?: string;
  onAskChief?: (question: string, screenTitle: string) => void;
  /** Replaces Ask about this screen (the full in-panel answer, a later version). Above the feedback form. */
  askSlot?: ReactNode;
  onOpenChat?: HelpAskProps["onOpenChat"];
  search?: SearchHelp;
  sendFeedback?: SendFeedback;
  /** Tests open the form straight away; the app never passes this. */
  initialFeedbackOpen?: boolean;
  /** Tests start search with words typed; the app never passes this. */
  initialSearch?: string;
}

export function HelpPanel(props: HelpPanelProps) {
  const { params, envelope, surface, noEngine, onClose, onOpenEngines, onAskBot, chiefName, onAskChief, askSlot, search = searchHelpRoute, sendFeedback, initialFeedbackOpen = false, initialSearch } = props;
  // A search result in another language opens that screen's help here, in place of this screen's.
  const [picked, setPicked] = useState<ScreenIndexEntry | null>(null);
  const entry = picked ?? props.entry;
  const title = picked ? hx(picked.title, params) : props.title;
  const { code } = useHelpCopy();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [query, setQuery] = useState(initialSearch ?? "");
  const openScreen = useCallback((key?: string) => {
    setPicked(key ? screenEntry(key) ?? null : null);
    setQuery("");
    headingRef.current?.focus();
    headingRef.current?.closest("aside")?.querySelector<HTMLElement>(".overflow-y-auto")?.scrollTo?.({ top: 0 });
  }, []);
  const asideRef = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(readWidth);
  const [feedbackOpen, setFeedbackOpen] = useState(initialFeedbackOpen);
  const feedbackRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (feedbackOpen) feedbackRef.current?.focus();
  }, [feedbackOpen]);
  const showHints = useHintsReset();
  useEffect(() => {
    // The opt-in Ask fixture opens at its question box. On a warm reopen its
    // textarea mounts before this parent's effect, so focusing the heading
    // here would undo React's autofocus. Ordinary Help keeps its heading target.
    const question = import.meta.env.MODE === "help-fixture"
      ? asideRef.current?.querySelector<HTMLTextAreaElement>("[data-help-ask] textarea") : null;
    (question ?? headingRef.current)?.focus();
  }, []);
  // The desktop width rides a property the stylesheet reads at 520 px and up; the phone sheet ignores it.
  useLayoutEffect(() => { asideRef.current?.style.setProperty("--help-w", `${width}px`); }, [width]);
  useRegisterHelpDock(asideRef);
  const resizeTo = useCallback((next: number) => { const clamped = clampHelpWidth(next); setWidth(clamped); rememberWidth(clamped); }, []);

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const move = (e: PointerEvent) => setWidth(clampHelpWidth(startWidth + (startX - e.clientX)));
    const up = (e: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      resizeTo(startWidth + (startX - e.clientX));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <aside
      aria-label={hx("ux.l4a.panel.label")}
      data-help-panel
      tabIndex={-1}
      ref={asideRef}
      className="help-panel-in fixed right-0 top-[var(--vvt,0px)] z-[80] flex h-[var(--vvh,100dvh)] w-full max-w-full flex-col border-l border-[var(--lk-line)] bg-panel text-ink shadow-2xl min-[520px]:w-[var(--help-w)]"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={hx("ux.l4a.panel.resize")}
        aria-valuemin={HELP_WIDTH.min}
        aria-valuemax={HELP_WIDTH.max}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={startDrag}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") { event.preventDefault(); resizeTo(width + HELP_WIDTH.step); }
          else if (event.key === "ArrowRight") { event.preventDefault(); resizeTo(width - HELP_WIDTH.step); }
        }}
        className="absolute inset-y-0 left-0 hidden w-2 -translate-x-1 cursor-col-resize focus-visible:bg-accent/40 focus-visible:outline-none min-[520px]:block"
      />
      <div className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--lk-line-soft)] px-5">
        <h2 ref={headingRef} tabIndex={-1} className="min-w-0 flex-1 truncate text-[14.5px] leading-5 font-semibold outline-none">
          {hx("ux.l4a.panel.heading", { title })}
        </h2>
        <Tip text={hx("ux.l4a.panel.close")} keys="Esc">
          <button type="button" onClick={onClose}
            aria-label={hx("ux.l4a.panel.close")} className="lk-btn" data-icon-only="" data-kind="quiet">
            <X size={16} aria-hidden />
          </button>
        </Tip>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {/* Keep the draft and the delivery listener mounted while searching. */}
        <div hidden={!!query.trim()}>
          <HelpTips entry={entry} params={params} />
          {noEngine && (
            <section className="border-b border-[var(--lk-line-soft)] px-5 py-4">
              <Notice icon={Plug} title={t("ux.face-g5.help.connect")} text={t("ux.face-g5.help.then")}
                action={<Button onClick={onOpenEngines}>{hx("ux.l4a.panel.openEngines")}</Button>} />
            </section>
          )}
          {props.onOpenChat && !askSlot ? (
            <Suspense fallback={null}><HelpAsk noEngine={noEngine} screenTitle={envelope.title} onOpenChat={props.onOpenChat} /></Suspense>
          ) : !noEngine && (askSlot ?? (chiefName && onAskChief && <AskAboutScreen chiefName={chiefName} onAsk={(question) => onAskChief(question, title)} />))}
        </div>
        <HelpSearch search={search} code={code} params={params} onOpenScreen={openScreen} query={query} setQuery={setQuery} reset={() => openScreen()} />
        <nav aria-label={hx("ux.l4a.panel.linksHeading")} className="px-5 py-4">
          <h3 className={heading}>{hx("ux.l4a.panel.linksHeading")}</h3>
          <div className="-mx-2 [&_.lk-row-lead]:w-9 [&_.lk-lead]:size-9 [&_.lk-lead]:rounded-[10px] [&_.lk-lead]:bg-[var(--tile-h)] [&_.lk-row]:py-1 [&_.lk-row-hit]:text-[14px]">
            <Rows>
              <Row title={hx("ux.l4a.panel.shortcuts")} lead={<Lead icon={Keyboard} />} onOpen={openKeyboardShortcuts} />
              <Row title={hx("ux.l4a.panel.whatsNew")} lead={<Lead icon={Megaphone} />} onOpen={openWhatsNew} />
              {showHints && <Row title={hx("ux.l4a.panel.showHints")} lead={<Lead icon={Sparkles} />} onOpen={showHints} />}
              {!feedbackOpen && <Row title={hx("ux.l4a.feedback.open")} lead={<Lead icon={MessageCircle} />} onOpen={() => setFeedbackOpen(true)} wrap />}
            </Rows>
          </div>
        </nav>
        {feedbackOpen && <section ref={feedbackRef} tabIndex={-1} aria-label={hx("ux.l4a.feedback.open")} className="border-t border-[var(--lk-line-soft)] px-5 py-4" data-help-feedback>
          <FeedbackForm envelope={picked ? feedbackEnvelopeForPicked(picked) : envelope} surface={surface} onCancel={() => setFeedbackOpen(false)} onAskBot={onAskBot} send={sendFeedback} name={params.name} />
        </section>}
      </div>
    </aside>
  );
}

// ── the open panel, for HelpHost ─────────────────────────────────────────

export interface HelpOpenProps {
  surface: FeedbackSurface;
  noEngines: boolean;
  enginesOff: boolean;
  firstRun: HelpScreenInput["firstRun"];
  askSlot?: ReactNode;
  onClose: () => void;
  /** Closes without taking focus back (Ask your bot focuses the composer). */
  onDismiss: () => void;
}

/** The gate over the whole open panel (L-COPY r3): heading, tips, search, Ask,
 *  feedback, titles and labels draw only once the active language's Help copy
 *  is ready. It asks for that copy while rendering, and again in the first
 *  render after every language change, so the first frame after a switch is
 *  already this gate, never English. Loading shows the main pack's "Opening
 *  help." line; a failed load says so with Try again. A closed panel is not
 *  mounted, so a language change with help closed fetches nothing. */
export function HelpReady({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const asked = useRef<string | null>(null);
  const active = canonicalCode(languageCode());
  if (asked.current !== active) {
    asked.current = active;
    ensureHelp(active, { retryFailed: false });
  }
  const { code, status } = useHelpCopy();
  if (status === "ready") return <>{children}</>;
  if (status === "failed") {
    return (
      <HelpFrame onClose={onClose}>
        <div role="alert" data-help-failed>
          <Notice tone="bad" title={t("ux.l4a.panel.loadFailed")}
            action={<Button onClick={() => ensureHelp(code)}>{t("ux.l4a.panel.retry")}</Button>} />
        </div>
      </HelpFrame>
    );
  }
  return <HelpFrame onClose={onClose}><p role="status" data-help-loading className="text-ink-secondary">{t("ux.l4a.panel.loading")}</p></HelpFrame>;
}

export function HelpOpen(props: HelpOpenProps) {
  return <HelpReady onClose={props.onClose}><HelpOpenBody {...props} /></HelpReady>;
}

function HelpOpenBody({ surface, noEngines, enginesOff, firstRun, askSlot, onClose, onDismiss }: HelpOpenProps) {
  const { state, dispatch } = useStore();
  // The params below hold the modifier word in the app's language, so a language change renders this body again.
  useHelpCopy();
  const group = state.groups.find((g) => g.id === state.selectedId);
  const bot = group ? undefined : (state.bots.find((b) => b.id === state.selectedId) ?? state.bots[0]);
  const screen = resolveHelpScreen({
    activeView: state.activeView,
    bot: bot ? { id: bot.id, name: bot.name } : null,
    group: group ? { id: group.id, name: group.name } : null,
    settingsPage: state.appSettingsOpen ? resolveSettingsSection(state.appSettingsSection).section : null,
    botSettingsOpen: state.settingsOpen,
    pluginsOpen: state.pluginsOpen,
    computerOpen: state.computerOpen,
    inspectorOpen: state.inspectorOpen,
    noEngines,
    enginesOff,
    connected: state.connected,
    firstRun,
  });
  const params = { ...screen.params, mod: modWord(shortcutPlatformIsMac()) };
  const title = screen.entry ? hx(screen.entry.title, params) : hx("ux.l4a.panel.label");

  // "Ask your bot": the bot on screen, else the Chief of Staff, else the first
  // bot; its chat, with the composer focused. The panel closes so the chat is
  // what the owner sees, on a phone above all.
  const askBot = useCallback(() => {
    const visible = state.bots.filter((b) => !b.hidden);
    const target = (state.activeView === "chat" && !group ? bot : undefined) ?? visible.find((b) => botRole(b) === "chief") ?? visible[0];
    leaveSettingsPage(() => {
      if (state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false });
      if (state.settingsOpen) dispatch({ type: "toggleSettings", open: false });
      if (state.pluginsOpen) dispatch({ type: "togglePlugins", open: false });
      if (target) dispatch({ type: "select", id: target.id });
      onDismiss();
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("[data-composer] textarea")?.focus());
    });
  }, [bot, dispatch, group, state.activeView, state.appSettingsOpen, state.bots, state.pluginsOpen, state.settingsOpen, onDismiss]);

  // Ask about this screen: always the Chief of Staff's chat (else the first bot), with the screen named and the
  // question in its composer, not sent. The panel and any window over the chat close so the chat is what shows.
  const chief = chiefFor(state.bots);
  const askChief = useCallback((question: string, screenTitle?: string) => leaveSettingsPage(() => {
    if (state.appSettingsOpen) dispatch({ type: "toggleAppSettings", open: false });
    if (state.settingsOpen) dispatch({ type: "toggleSettings", open: false });
    if (state.pluginsOpen) dispatch({ type: "togglePlugins", open: false });
    if (state.computerOpen) dispatch({ type: "toggleComputer", open: false });
    if (state.inspectorOpen) dispatch({ type: "toggleInspector", open: false });
    if (askChiefAboutScreen(state.bots, screenTitle ?? title, question, { select: (id) => dispatch({ type: "select", id }) })) onDismiss();
  }), [dispatch, onDismiss, state.appSettingsOpen, state.bots, state.computerOpen, state.inspectorOpen, state.pluginsOpen, state.settingsOpen, title]);

  return (
    <HelpPanel
      entry={screen.entry}
      params={params}
      title={title}
      envelope={feedbackEnvelopeForScreen(screen)}
      surface={surface}
      noEngine={noEngines}
      onClose={onClose}
      onOpenEngines={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })}
      onAskBot={askBot}
      // Engines switched off: no ask, since nothing could answer it (the gate line says why).
      chiefName={enginesOff ? undefined : chief?.name}
      onAskChief={askChief}
      askSlot={askSlot}
      onOpenChat={(botId: string, threadId?: string, messageId?: string) => leaveSettingsPage(() => {
        dispatch({ type: "toggleAppSettings", open: false });
        dispatch({ type: "toggleSettings", open: false });
        dispatch({ type: "togglePlugins", open: false });
        dispatch({ type: "toggleComputer", open: false });
        dispatch({ type: "toggleInspector", open: false });
        dispatch({ type: "select", id: botId, threadId });
        const held = state.bots.find(b => b.id === botId);
        if (threadId && held?.threadId !== threadId) dispatch({ type: "switchTask", botId, threadId });
        if (threadId && messageId) dispatch({ type: "focusMessage", threadId, messageId });
        onDismiss();
      })}
    />
  );
}
