// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The "?" help panel's always-loaded part (UX overhaul slice 4, lane L4A):
// the "?" tab, the one key listener (installed when this module loads, ahead
// of every overlay), the modal-window watch and the host App.tsx mounts. The
// panel itself (HelpPanel.tsx: tips, search, links and the feedback form,
// with the screens index and the envelope) loads on first use, so the first
// paint does not carry it (src/first-paint.test.ts, the bundle budget).
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CircleHelp, X } from "lucide-react";
import { LazyBoundary, retryableLazy } from "@/components/LazyBoundary";
import { focusableWithin, type TrapContainer, type TrapElement } from "@/lib/focus-trap";
import { wrapTabTarget } from "@/lib/focus-wrap";
import { useRegisterHelpDock } from "@/lib/help-dock";
import { orderedLayers, subscribeLayers } from "@/lib/layers";
import { helpTabSlot } from "@/lib/slot";
import { openModalWindow, watchModalWindow } from "@/lib/modal-window";
import type { FeedbackSurface } from "@/lib/feedback-surface";
import type { HelpScreenInput } from "@/lib/screen-envelope";
// Main-pack words only: this part is in the first paint, so it never imports
// the help copy store or hx (src/first-paint.test.ts).
import { t } from "@/lib/i18n";

// ── keys ─────────────────────────────────────────────────────────────────

export type HelpKeyAction = "toggle" | "open" | null;
interface KeyLike { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing?: boolean; defaultPrevented?: boolean }
interface TargetLike { tagName?: string; isContentEditable?: boolean; type?: string; dataset?: { typing?: string } }

const NOT_TYPING_INPUTS = new Set(["button", "checkbox", "radio", "submit", "reset", "range", "color", "file", "image"]);
/** A box the owner types into: "?" there is a character, never a shortcut. */
export function isTypingTarget(target: TargetLike | null | undefined): boolean {
  if (!target) return false;
  // The page of a browser the owner took (BrowserLiveView): a picture, but typing goes into it.
  if (target.isContentEditable || target.dataset?.typing) return true;
  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  return tag === "INPUT" && !NOT_TYPING_INPUTS.has((target.type ?? "text").toLowerCase());
}

/** Cmd/Ctrl+/ toggles help from anywhere, a box included. "?" opens it only
 *  when no box has focus, so typing a question mark always types one. */
export function helpKeyAction(event: KeyLike, target: TargetLike | null | undefined): HelpKeyAction {
  if (event.isComposing || event.defaultPrevented) return null;
  const mod = event.metaKey || event.ctrlKey;
  if (mod && !event.altKey && (event.key === "/" || event.code === "Slash")) return "toggle";
  if (event.key === "?" && !mod && !event.altKey && !isTypingTarget(target)) return "open";
  return null;
}

// ── one listener for help's keys, ahead of every overlay ─────────────────
// Overlays (the team library and others) listen on window in the capture
// phase and stop Esc and Tab there. Listeners on one target run in the order
// they were added, so help adds its listener when this module loads, before
// any screen mounts. It answers Cmd/Ctrl+/ and "?" as above. While focus is
// inside the help panel, Esc and Tab are help's alone: Esc closes it, Tab and
// Shift+Tab go round its controls (the wrap from L8's focus trap, without the
// trap's pull-back, so the panel stays non-modal and a click on the page
// behind still works), and no overlay listener sees them. Outside the panel
// those keys are left to the page.

export interface HelpKeyHandler { isOpen(): boolean; open(): void; close(): void }
interface HelpKeyTarget extends TargetLike { closest?(selector: string): unknown }
export interface HelpKeyEvent extends KeyLike {
  shiftKey?: boolean;
  target: unknown;
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

let keyHandler: HelpKeyHandler | null = null;
/** HelpHost registers itself here; returns the unregister. */
export function setHelpKeyHandler(handler: HelpKeyHandler): () => void {
  keyHandler = handler;
  return () => { if (keyHandler === handler) keyHandler = null; };
}

/** Opens help from a control of its own (the Workspace pane's "?"). */
export function openHelp(handler: HelpKeyHandler | null = keyHandler): void {
  if (handler && !handler.isOpen()) handler.open();
}

/** True when help took the key. */
export function dispatchHelpKey(event: HelpKeyEvent, handler: HelpKeyHandler | null = keyHandler, activeElement: unknown = globalThis.document?.activeElement): boolean {
  if (!handler) return false;
  const target = (event.target ?? null) as HelpKeyTarget | null;
  const panel = handler.isOpen() ? (target?.closest?.("[data-help-panel]") as (TrapContainer & TrapElement) | null | undefined) : null;
  if (panel && !event.isComposing && !event.defaultPrevented) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      handler.close();
      return true;
    }
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.stopImmediatePropagation();
      const controls = focusableWithin(panel);
      if (controls.length === 0) { event.preventDefault(); panel.focus(); return true; }
      const next = wrapTabTarget(controls.length, controls.indexOf(activeElement as TrapElement), Boolean(event.shiftKey));
      if (next !== null) { event.preventDefault(); controls[next]!.focus(); }
      return true;
    }
  }
  const action = helpKeyAction(event, event.target as TargetLike | null);
  if (!action) return false;
  event.preventDefault();
  if (action === "toggle" && handler.isOpen()) handler.close();
  else if (!handler.isOpen()) handler.open();
  return true;
}

const INSTALLED = "__murageHelpKeys";
/** Adds the one capture listener to `target` (the window). A second call (a
 *  hot reload) swaps the listener rather than adding another. */
export function installHelpKeys(target: EventTarget): void {
  const marked = target as EventTarget & { [INSTALLED]?: EventListener };
  const listener: EventListener = (event) => { dispatchHelpKey(event as unknown as HelpKeyEvent); };
  if (marked[INSTALLED]) target.removeEventListener("keydown", marked[INSTALLED], true);
  marked[INSTALLED] = listener;
  target.addEventListener("keydown", listener, true);
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") installHelpKeys(window);

// ── Show hints again (L4C's CoachMarks registers it) ─────────────────────

let hintsReset: (() => void) | null = null;
const hintsListeners = new Set<() => void>();
/** L4C's coach marks call this once; until then the link is not drawn, so no
 *  button on the panel does nothing. Returns the unregister. */
export function registerHintsReset(reset: () => void): () => void {
  hintsReset = reset;
  for (const listener of hintsListeners) listener();
  return () => {
    if (hintsReset === reset) hintsReset = null;
    for (const listener of hintsListeners) listener();
  };
}
export function useHintsReset(): (() => void) | null {
  const [reset, setReset] = useState(() => hintsReset);
  useEffect(() => {
    const listener = () => setReset(() => hintsReset);
    hintsListeners.add(listener);
    return () => { hintsListeners.delete(listener); };
  }, []);
  return reset;
}


/** Help's layer: above every fixed full-screen window in the app (the highest
 *  is z-[71]; HelpPanel.test.ts fails if one reaches this). Native modal
 *  windows sit in the top layer above any z-index, so help is drawn inside
 *  them instead (below). */
export const HELP_LAYER = 80;

/** The "?" tab, drawn while the panel is closed. It has its own place in the
 *  sidebar's footer (docked), so it lies over nothing. Only while a window
 *  covers the sidebar is it on the right edge, above that window. Not drawn
 *  below md: on a phone it sat over the transcript text; Help is a row in the
 *  You menu there (Sidebar.tsx). Inside a modal window (What's new, bot
 *  settings, ...) a phone gets a labelled button in the window's own flow
 *  instead, so the window keeps its contextual Help. */
export function HelpLauncher({ onOpen, inModal = false, docked = false }: { onOpen: () => void; inModal?: boolean; docked?: boolean }) {
  return (
    <>
      <button
        type="button"
        data-help-launcher
        aria-label={t("ux.l4a.panel.open")}
        onClick={onOpen}
        className={docked
          ? "sb-ib max-md:hidden!"
          : "fixed right-0 top-1/2 z-[80] flex size-11 max-md:hidden -translate-y-1/2 items-center justify-center rounded-l-lg border border-r-0 border-hairline/50 bg-panel text-[16px] font-semibold text-ink-secondary shadow-xl hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border"}
      >
        {docked ? <CircleHelp size={16} aria-hidden /> : "?"}
      </button>
      {inModal && (
        <button
          type="button"
          data-help-modal-button
          onClick={onOpen}
          className="mx-auto my-2 flex min-h-11 items-center justify-center rounded-lg border border-hairline/50 bg-panel px-4 text-[14px] font-medium text-ink-secondary hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border md:hidden"
        >
          {t("ux.l4a.panel.label")}
        </button>
      )}
    </>
  );
}

/** The element to remember as help's opener: the focused control, never <body> (a pointer tap leaves focus there, and body would shadow the fallbacks). */
export function openerToRecord(active: Element | null, body: Element | null): HTMLElement | null {
  return active instanceof HTMLElement && active !== body ? active : null;
}

/** True when `el` can take focus now: drawn, and not inside an inert subtree. */
export function canTakeFocus(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el?.isConnected || el.closest("[inert]")) return false;
  return typeof el.checkVisibility === "function" ? el.checkVisibility() : el.getClientRects().length > 0;
}

/** Where focus goes when help closes: the control it opened from if that is still usable; else the "?" tab; else, on a phone where the tab is not drawn, the bot-list toggle. */
export function helpReturnTarget(back: HTMLElement | null, root: ParentNode = document): HTMLElement | null {
  if (canTakeFocus(back)) return back;
  for (const selector of ["[data-help-launcher]", "[data-help-modal-button]", "[data-open-bot-list]"]) {
    const found = root.querySelector<HTMLElement>(selector);
    if (canTakeFocus(found)) return found;
  }
  return null;
}

// ── over a modal window ──────────────────────────────────────────────────
// A window opened with showModal() (bot settings, Files, What's new, ...)
// sits in the browser's top layer and makes the rest of the page inert, so a
// panel or "?" tab drawn beside it could be seen but never used. While one is
// open, the tab and the panel are drawn inside it instead (a portal), which
// keeps them usable and in that window's Tab order; help is still not a
// modal of its own.
// The watch itself is shared with the update pop-up (lib/modal-window.ts):
// the top window is the one opened last, not the last in the page.
export { openModalWindow, watchModalWindow };
function useModalWindow(): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null);
  // Always watched, open or closed: the "?" tab has to be inside the window too.
  useLayoutEffect(() => watchModalWindow(setHost), []);
  return host;
}

/** A window over the whole app (Settings, the library, a dialog): the sidebar is behind it. */
const windowCoversApp = () => orderedLayers().some((layer) => layer.modalRoot !== null);

// ── the host App.tsx mounts ──────────────────────────────────────────────

/** The open panel, loaded only when help opens. Like every other lazy panel it
 *  goes through retryableLazy and a LazyBoundary (LazyBoundary.tsx), and a
 *  stale chunk follows the app-wide one-reload rule (src/lib/chunk-reload.ts).
 *  A failure that reaches the boundary shows "Couldn't open this. Tap to
 *  retry." inside help's own frame, with help's Close. */
export const loadHelpPanel = () => import("./HelpPanel");
export const HelpOpenChunk = retryableLazy(() => loadHelpPanel().then((module) => ({ default: module.HelpOpen })));

/** Help's words for its LazyBoundary, in the app's language: a chunk that
 *  could not load and a panel that threw while drawing both say "Help could
 *  not load." with Try again and Close help, never the global English lines. */
export function helpBoundaryLabels(): { errorLabel: string; retryLabel: string; closeLabel: string } {
  return { errorLabel: t("ux.l4a.panel.loadFailed"), retryLabel: t("ux.l4a.panel.retry"), closeLabel: t("ux.l4a.panel.close") };
}

/** Help's frame while the panel is loading or could not load: where the panel
 *  goes, with its Close, holding one line. data-help-panel keeps Esc and Tab
 *  help's here too, so Esc closes it. */
export function HelpFrame({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  // The "?" tab it replaced had focus: hold it here so keys still reach help.
  const frameRef = useRef<HTMLElement>(null);
  useEffect(() => { frameRef.current?.focus({ preventScroll: true }); }, []);
  useRegisterHelpDock(frameRef);
  return (
    <aside
      ref={frameRef}
      tabIndex={-1}
      aria-label={t("ux.l4a.panel.label")}
      data-help-panel
      data-help-frame
      className="fixed outline-none inset-x-0 bottom-0 z-[80] flex flex-col rounded-t-2xl border-t border-hairline/50 bg-panel text-ink shadow-2xl min-[600px]:inset-x-auto min-[600px]:right-0 min-[600px]:top-0 min-[600px]:h-[var(--vvh,100%)] min-[600px]:w-[360px] min-[600px]:rounded-none min-[600px]:border-l min-[600px]:border-t-0"
    >
      <div className="flex min-h-14 items-center gap-2 border-b border-hairline/40 px-5">
        <p className="min-w-0 flex-1 truncate text-[15px] font-semibold">{t("ux.l4a.panel.label")}</p>
        <button type="button" aria-label={t("ux.l4a.panel.close")} onClick={onClose}
          className="flex size-11 items-center justify-center rounded-lg text-ink-secondary hover:bg-app focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border">
          <X size={16} aria-hidden />
        </button>
      </div>
      <div className="px-5 py-4 text-[14px] leading-5">{children}</div>
    </aside>
  );
}

export interface HelpHostProps {
  surface: FeedbackSurface;
  noEngines: boolean;
  enginesOff: boolean;
  firstRun: HelpScreenInput["firstRun"];
  /** The Cloud home view lies over the sidebar, so the "?" tab cannot be in it. */
  railCovered?: boolean;
  /** Replaces the panel's Ask about this screen (the full in-panel answer, a later version). */
  askSlot?: ReactNode;
}

/** The panel, the "?" tab and the two keys, for every surface: desktop, the
 *  phone through the Door and the Cloud window. */
export function HelpHost({ surface, noEngines, enginesOff, firstRun, railCovered = false, askSlot }: HelpHostProps) {
  const [open, setOpen] = useState(false);
  const modalWindow = useModalWindow();
  const windowOnTop = useSyncExternalStore(subscribeLayers, windowCoversApp, () => false);
  const room = helpTabSlot.use();
  const dock = modalWindow || windowOnTop || railCovered ? null : room;
  const returnTo = useRef<HTMLElement | null>(null);
  const returnAfterClose = useRef<{ target: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    if (open || !returnAfterClose.current) return;
    const back = returnAfterClose.current.target;
    returnAfterClose.current = null;
    helpReturnTarget(back)?.focus();
  }, [open]);
  const openPanel = useCallback(() => {
    returnTo.current = openerToRecord(document.activeElement, document.body);
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    const back = returnTo.current;
    returnTo.current = null;
    // Opened from the "?" tab, which is not drawn while the panel is open: focus the tab again once it is back.
    returnAfterClose.current = { target: back };
  }, []);
  /** Closed for "Ask your bot": focus goes to the composer, not back. */
  const dismiss = useCallback(() => { setOpen(false); returnTo.current = null; returnAfterClose.current = null; }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      if (!(event.target instanceof Element && event.target.closest("[data-help-panel]"))) dismiss();
    };
    const yieldToApproval = () => {
      const cards = document.querySelectorAll("[data-approval-panel], [data-approval-layout], [data-browser-card] [data-choice]");
      if ([...cards].some(card => card.getClientRects().length)) dismiss();
    };
    yieldToApproval();
    const observer = new MutationObserver(yieldToApproval);
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["hidden"] });
    document.addEventListener("click", outside, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("click", outside, true);
    };
  }, [open, dismiss]);

  // The keys go through the one window listener above (dispatchHelpKey).
  const openNow = useRef(open);
  openNow.current = open;
  useEffect(() => setHelpKeyHandler({ isOpen: () => openNow.current, open: openPanel, close }), [openPanel, close]);
  // No prefetch: the panel's chunk is fetched only when help opens, so a
  // closed help never asks for it and never triggers chunk-reload.ts.

  if (!open && dock) return createPortal(<HelpLauncher onOpen={openPanel} docked />, dock);
  const entry = !open ? <HelpLauncher onOpen={openPanel} inModal={Boolean(modalWindow)} /> : (
    <LazyBoundary inline onRetry={HelpOpenChunk.retry} onDismiss={close} frame={(alert) => <HelpFrame onClose={close}>{alert}</HelpFrame>} {...helpBoundaryLabels()}>
      <Suspense fallback={<HelpFrame onClose={close}><p role="status" data-help-loading className="text-ink-secondary">{t("ux.l4a.panel.loading")}</p></HelpFrame>}>
        <HelpOpenChunk.Component surface={surface} noEngines={noEngines} enginesOff={enginesOff} firstRun={firstRun} askSlot={askSlot} onClose={close} onDismiss={dismiss} />
      </Suspense>
    </LazyBoundary>
  );
  // Inside an open modal window, the tab and the panel are drawn in it, so both can be clicked and tapped.
  return modalWindow ? createPortal(entry, modalWindow) : entry;
}
