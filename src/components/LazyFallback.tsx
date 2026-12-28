// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// What a surface loaded on first use shows while its chunk arrives (spec §6).
// On a desktop that is a frame or two. On a phone over cellular it can be a
// second, and a tap that shows nothing for a second reads as a tap that did
// not land.
import { useEffect, useRef, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { PhoneBotListBar } from "@/components/OpenBotListButton";
import { OVERLAY_CLOSE, OverlayShell } from "@/components/LazyBoundary";

/** A page that loads takes the keyboard on its Close. Its own bar draws the phone's bot-list button first, which would
 * otherwise keep the focus a closing drawer hands it; a passive effect runs after that hand-back. */
function PageClose({ onClick }: { onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return (
    <button ref={ref} type="button" onClick={onClick} className="ml-auto min-h-11 rounded-xl px-4 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink">
      Close
    </button>
  );
}

export function LazyFallback({ inline = false, pane = false, page = false, onDismiss, children }: {
  inline?: boolean; pane?: boolean; page?: boolean; onDismiss?: () => void;
  /** A caller's own loading content (LazyOverlay fallback). It shows inside the same attached, dismissible shell
   * in place of the spinner, so it can never skip the registered owner or the Close action (Astra r3 Medium 8). */
  children?: ReactNode;
}) {
  // Pane: a part of a page (a project tab, its details, a dialog's body) spins where it will appear. It covers
  // nothing, so it needs no Close and takes no Esc.
  if (pane) {
    return (
      <div role="status" aria-label="Loading" className="flex min-h-12 items-center justify-center p-4">
        <Loader2 size={20} className="animate-spin text-ink-secondary" aria-hidden="true" />
      </div>
    );
  }
  // Inline: a view in the main pane (a group room) spins in its own place, so
  // the rail and banners stay usable while it arrives. On a phone the rail is
  // a drawer opened from the view's own header, which is not here yet, so the
  // pane draws that one button above the spinner.
  if (inline) {
    return (
      <div className="flex h-full min-w-0 flex-1 flex-col bg-app">
        <PhoneBotListBar />
        <div role="status" aria-label="Loading" className="flex min-h-0 flex-1 items-center justify-center">
          <Loader2 size={20} className="animate-spin text-ink-secondary" aria-hidden="true" />
        </div>
      </div>
    );
  }
  // Page: a whole view on its way shows its shape (title, then cards) where it will stand. The rail beside it stays as it
  // is; Esc and Close work as over the app.
  if (page && onDismiss) {
    return (
      <OverlayShell inPlace label="Loading" onDismiss={onDismiss} className="flex h-full min-w-0 flex-1 flex-col bg-app">
        <PhoneBotListBar />
        <div className="flex items-center gap-3 px-5 pb-3 pt-4">
          <span aria-hidden="true" className="h-6 w-40 rounded-md bg-control motion-safe:animate-pulse" />
          <PageClose onClick={onDismiss} />
        </div>
        {children ?? (
          <div aria-hidden="true" className="flex flex-col gap-3 px-5">
            {[0, 1, 2].map((card) => <span key={card} className="h-24 rounded-xl bg-card motion-safe:animate-pulse" />)}
          </div>
        )}
      </OverlayShell>
    );
  }
  if (onDismiss) {
    // data-lazy-overlay: a layer over the whole app (escape-layer.ts MODAL_ON_TOP), so a page under it (Health)
    // keeps its Esc while a panel opened over it (Settings) is still on its way. Only a panel that can be closed
    // (onDismiss) marks itself, and it takes that Esc itself and offers Close, so a stalled chunk never leaves Esc dead.
    return (
      <OverlayShell label="Loading" onDismiss={onDismiss} className="overlay-inset fixed inset-0 flex flex-col items-center justify-center gap-2 bg-black/20">
        {children ?? <Loader2 size={20} className="animate-spin text-ink-secondary" aria-hidden="true" />}
        <button type="button" onClick={onDismiss} className={OVERLAY_CLOSE}>
          Close
        </button>
      </OverlayShell>
    );
  }
  return (
    <OverlayShell label="Loading" className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/20">
      <Loader2 size={20} className="animate-spin text-ink-secondary" aria-hidden="true" />
    </OverlayShell>
  );
}
