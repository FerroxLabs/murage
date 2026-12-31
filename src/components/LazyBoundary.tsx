import { ErrorCard } from "./ui/ErrorCard";
import { t } from "@/lib/i18n";
import { RotateCcw } from "lucide-react";
// A lazy panel whose chunk failed to load, caught where it happened.
//
// Settings, BotSettings, ComputerPanel, the call screens and the document
// editor load on first use (spec §6). The first failure is usually a new
// build on the computer, and chunk-reload.ts reloads the page once for it. A
// second one inside that minute is left to throw, and with no boundary nearer
// than RootErrorBoundary it took the whole app down (final review M7): on a
// phone, a flaky network while opening Settings twice. This keeps it to the
// panel: "Couldn't open this. Tap to retry.".
//
// Panels normally reload on "Tap to retry". A fresh React.lazy is not enough:
// Chromium caches a failed dynamic import() in the module map, so the same
// URL rejects again without touching the network (phone verification f5,
// Chromium 143). Only a new document gets a new module map. Retry checks
// the same connection but skips the automatic once-a-minute guard. Chat cards
// preload their bytes without caching a failed import and can retry in place.
//
// `retryableLazy` still swaps in a fresh lazy when a load fails, which lets a
// browser that does not cache the failure open the panel again after Close.
//
// Only a failed chunk load gets that treatment (0.1.60 audit L1). Any other
// render error used to show the same "Couldn't open this" and, on the tap,
// reload the whole window: that ended a live call, and a panel that always
// throws came straight back after the reload. Such an error now stays in the
// panel with its own words, "Try again" re-renders only the panel, and
// nothing reloads.
import { Component, Suspense, lazy, useEffect, useRef, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { reloadForChunk } from "@/lib/chunk-reload";
import { hasSettingsDrafts } from "@/lib/settings-drafts";
import { readOnline } from "@/lib/first-run";
import { useLayerContainer } from "./LayerSlot";
import { LayerSurface } from "./LayerSurface";

export interface RetryableLazy<P extends object> {
  Component: (props: P) => ReactNode;
  retry: () => void;
  /** Fetch it now, so that the first opening draws at once: a lazy that has to wait, even for a file already here, is held
   *  back by React for up to 300 ms. Settles either way: a failure shows on opening, not here. */
  preload: () => Promise<void>;
  /** Its file is here: it draws at once. */
  ready: () => boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the same bound React.lazy uses
export function retryableLazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): RetryableLazy<ComponentProps<T>> {
  let ready: { default: T } | undefined;
  // React reads a lazy at once when its answer is there at once.
  const get = () => (ready ? { then: (use: (module: { default: T }) => void) => use(ready!) } as unknown as Promise<{ default: T }> : load());
  let current = lazy(get);
  const Component = (props: ComponentProps<T>) => {
    const Current = current as ComponentType<ComponentProps<T>>;
    return <Current {...props} />;
  };
  return {
    Component,
    retry: () => {
      current = lazy(get);
    },
    preload: async () => { if (!ready) await load().then((module) => { ready = module; }, () => undefined); },
    ready: () => ready !== undefined,
  };
}

export const LAZY_RETRY_TEXT = "Couldn't open this. Tap to retry.";
export const LAZY_CLOSE_TEXT = "Close";
export const PANEL_ERROR_TEXT = "Something went wrong while showing this, so it couldn't be opened.";
export const PANEL_ERROR_RETRY = "Try again";
export const LOAD_FAILURE = { errorLabel: "Couldn't open this.", retryLabel: PANEL_ERROR_RETRY };

/** Whether an error is a lazy chunk that could not be fetched, as each engine
 * words it, or Vite's own preload failure. Nothing else is. */
export function isChunkLoadError(error: unknown): boolean {
  const e = error as { name?: unknown; message?: unknown } | null | undefined;
  if (e?.name === "ChunkLoadError") return true;
  const message = typeof e?.message === "string" ? e.message : "";
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for|Loading (?:CSS )?chunk \S+ failed/i.test(message);
}

/** The marker is the claim "this layer takes Esc", so it is set only when a dismiss path exists (the panel then also
 * joins the layer stack and offers Close). With no onDismiss there is no marker, and Esc falls through to the next layer. */
export function overlayMarker(onDismiss: (() => void) | undefined): { "data-lazy-overlay"?: "" } {
  return onDismiss ? { "data-lazy-overlay": "" } : {};
}

/** Close on a layer over the app: on its own ground, so it can be read on the dim in light and dark. */
export const OVERLAY_CLOSE = "min-h-11 rounded-xl border border-hairline/50 bg-panel px-4 text-[13px] text-ink hover:bg-raised";

/** A shell only attaches to its explicit owner; it never registers a layer. */
export function OverlayShell({ onDismiss, className, label, inPlace = false, children }: { onDismiss?: () => void; className: string; label?: "Loading"; /** Drawn where it stands, not over the app (a page that loads). The layer and its Esc are the same. */ inPlace?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayerContainer(ref, { onEscape: onDismiss }, label ? 'loading' : 'error');
  const role = label ? "status" : "alert";
  const shell = (
    <div ref={ref} role={role} aria-label={label} tabIndex={-1} {...overlayMarker(onDismiss)} className={className}>
      {children}
    </div>
  );
  return inPlace ? shell : <LayerSurface>{shell}</LayerSurface>;
}

export class LazyBoundary extends Component<
  {
    children: ReactNode;
    onRetry: () => void;
    /** Closes the panel instead, so a retry that keeps failing never
     * leaves the app behind a screen that cannot be dismissed. */
    onDismiss?: () => void;
    /** Inside a pane rather than over the whole app. */
    inline?: boolean;
    /** Inline only: draws the retry (or the error) inside the surface's own
     *  frame, so a panel that failed to load still looks like that panel and
     *  keeps its own Close (the help panel, L4A). */
    frame?: (alert: ReactNode) => ReactNode;
    /** A surface's own words in the app's language (the help panel, L-COPY r3).
     *  Each falls back to the global English line. They are used both when the
     *  chunk could not load and when the panel threw while drawing. */
    retryLabel?: string;
    errorLabel?: string;
    closeLabel?: string;
    /** Test seam; the page reload by default. */
    reload?: () => void;
    retryInPlace?: boolean;
  },
  { failed: boolean; broken: boolean }
> {
  state = { failed: false, broken: false };

  static getDerivedStateFromError(error: unknown) {
    return isChunkLoadError(error) ? { failed: true, broken: false } : { failed: false, broken: true };
  }

  componentDidCatch(error: unknown) {
    if (!isChunkLoadError(error)) {
      console.error("murage: a panel failed to render", error);
      return;
    }
    console.warn("murage: a panel could not be loaded", error);
    // Swap in a fresh import now, not on the tap: a panel closed and opened
    // again later starts clean too, instead of replaying the old rejection.
    this.props.onRetry();
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.refreshRetry);
      window.addEventListener("offline", this.refreshRetry);
    }
  }

  refreshRetry = () => this.forceUpdate();

  componentWillUnmount() {
    this.stopWatchingRetry();
  }

  stopWatchingRetry() {
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.refreshRetry);
      window.removeEventListener("offline", this.refreshRetry);
    }
  }

  retry = () => {
    if (!readOnline()) return;
    if (this.props.retryInPlace || hasSettingsDrafts()) {
      this.stopWatchingRetry();
      this.setState({ failed: false });
      return;
    }
    return reloadForChunk(this.props.reload);
  };

  /** A render error: draw the panel again, and only the panel. */
  renderAgain = () => {
    this.setState({ broken: false });
  };

  render() {
    const { broken, failed } = this.state;
    if (!broken && !failed) return this.props.children;
    const { onDismiss, retryLabel, errorLabel, closeLabel, inline, frame } = this.props;
    const body = <ErrorCard standalone icon={RotateCcw}
      title={errorLabel && errorLabel !== LOAD_FAILURE.errorLabel ? errorLabel : t(inline ? "ux.face-g6c.err.panel.title" : "ux.face-g6c.err.page.title")}
      text={t("ux.face-g6c.err.page.text")}
      action={<button type="button" className="lk-btn" disabled={!broken && !readOnline()} onClick={broken ? this.renderAgain : this.retry}>
        {retryLabel ?? t("gatewayBusy.tryAgain")}
      </button>}
      second={onDismiss && <button type="button" className="lk-btn" data-kind="quiet" onClick={onDismiss}>{closeLabel ?? LAZY_CLOSE_TEXT}</button>} />;
    if (inline) {
      const alert = <div role="alert">{body}</div>;
      return frame ? frame(alert) : alert;
    }
    return <OverlayShell onDismiss={onDismiss} className="overlay-inset fixed inset-0 flex items-center justify-center overflow-y-auto bg-black/20 p-4">
      {body}
    </OverlayShell>;
  }
}

/** A part that loads when it opens. When it cannot, a line in its place says so and offers another try. It is drawn once
 *  its file has come, not before: a lazy drawn too early is held back by React for 300 ms, whenever the file comes. */
export function Loaded({ part, close, children }: { part: Pick<RetryableLazy<never>, "retry" | "preload" | "ready">; close?: () => void; children: ReactNode }) {
  const [here, setHere] = useState(part.ready);
  useEffect(() => {
    if (here) return;
    let live = true;
    void part.preload().then(() => { if (live) setHere(true); });
    return () => { live = false; };
  }, [here, part]);
  if (!here) return null;
  return <LazyBoundary inline onRetry={part.retry} onDismiss={close}><Suspense fallback={null}>{children}</Suspense></LazyBoundary>;
}
