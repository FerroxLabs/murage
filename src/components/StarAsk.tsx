// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The star ask as a modal: A on the desktop, D on a Cloud home (lib/star-prompt.ts decides when, from one shared state). It
// replaces the old bottom-left "Like Murage so far?" toast. It goes up only when the app is idle, counts toward the weekly and
// the total cap the moment it shows, and lands focus on its heading so a stray keypress cannot star or dismiss it. Escape is
// "Maybe later". The Today card (C) is today/StarHeroCard.tsx.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Star } from "lucide-react";
import { t, localeVersion, subscribeLocale } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { isCloudHome } from "@/lib/cloud-workspace";
import { useFocusTrap } from "@/lib/focus-trap";
import { openLayers } from "@/lib/layers";
import { starCountOnce } from "@/lib/star-count";
import {
  getStarState,
  heroOnScreen,
  isStoreBuild,
  markAskShown,
  openStarPage,
  pressDontAsk,
  pressStar,
  starAllowedInStores,
  starAskShows,
  subscribeStarState,
  type StarAskKind,
  type StarContext,
} from "@/lib/star-prompt";
import { pendingApprovals, openQuestions } from "@/lib/pending-approval";
import { useOwnersComputer } from "@/lib/use-surface";
import { useSetupView } from "@/components/FirstRunChrome";
import { LayerSurface } from "@/components/LayerSurface";
import { BOX_FRAME, BoxBody } from "@/components/ui/BoxShell";
import { olderOpenCards, useStore, visibleMessages, type AppState } from "@/state/store";

/** A turn is running in any chat or room, or an approval or question is open in the one on screen. */
export function stateBusyFor(state: Pick<AppState, "bots" | "groups" | "selectedId">): { turnRunning: boolean; approvalOpen: boolean } {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const group = state.groups.find((candidate) => candidate.id === state.selectedId);
  const open = bot ? olderOpenCards(bot, visibleMessages(bot)) : group ? olderOpenCards(group, group.messages) : [];
  return {
    turnRunning: state.bots.some((candidate) => candidate.busy) || state.groups.some((candidate) => Boolean(candidate.busyBotId)),
    approvalOpen: pendingApprovals(open).length > 0 || openQuestions(open).length > 0,
  };
}

/** Everything the show rules read from the app, in one place for the modal and the Today card. */
export function useStarContext(now: number): StarContext {
  const { state } = useStore();
  const desktop = useOwnersComputer();
  const { view: setup } = useSetupView();
  const { turnRunning, approvalOpen } = stateBusyFor(state);
  const hero = useSyncExternalStore(subscribeStarState, heroOnScreen, heroOnScreen);
  return {
    now,
    cloud: isCloudHome(),
    desktop,
    storeBuild: isStoreBuild(),
    allowInStores: starAllowedInStores(),
    turnRunning,
    approvalOpen,
    // Not known yet counts as setup: nothing asks before the app knows first run is over.
    setupOpen: setup === null || setup.firstRun === true,
    panelOpen: Boolean(state.settingsOpen || state.appSettingsOpen || state.computerOpen || state.pluginsOpen),
    heroOnScreen: hero,
  };
}

/** The live count, or null while it loads or when it could not be read (then the line is hidden, never guessed). */
export function useStarCount(active: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void starCountOnce().then((value) => { if (live) setCount(value); });
    return () => { live = false; };
  }, [active]);
  return count;
}

const COPY: Record<StarAskKind, { eyebrow: LocaleKey; title: LocaleKey; body: LocaleKey; proof: LocaleKey; thanks: LocaleKey; backer?: LocaleKey }> = {
  desktop: { eyebrow: "starAsk.a.eyebrow", title: "starAsk.a.title", body: "starAsk.a.body", proof: "starAsk.a.proof", thanks: "starAsk.a.thanks" },
  cloud: { eyebrow: "starAsk.d.eyebrow", title: "starAsk.d.title", body: "starAsk.d.body", proof: "starAsk.d.proof", thanks: "starAsk.d.thanks", backer: "starAsk.d.backer" },
};

/** The modal's own content, without the show rules: used by StarAsk and by the screenshot fixture. */
export function StarAskDialog({ kind, count, onClose }: { kind: StarAskKind; count: number | null; onClose: () => void }) {
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const dialog = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  const bodyId = useId();
  const [thanked, setThanked] = useState(false);
  const [failed, setFailed] = useState(false);
  const layer = useFocusTrap(dialog, true, { name: "star-ask", kind: "dialog", initialFocus: "[data-star-heading]", onEscape: () => onClose() });
  const copy = COPY[kind];
  const starIt = async () => {
    const opened = await openStarPage();
    if (!opened) { setFailed(true); return; }
    setFailed(false);
    setThanked(true);
    pressStar();
  };
  const secondary = "rounded-lg px-3 py-2 text-[13px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
  return (
    <LayerSurface handle={layer}>
      <div className="overlay-inset fixed inset-x-0 top-0 flex h-[var(--vvh,100dvh)] items-center justify-center bg-black/60 p-3" role="presentation">
        <div
          ref={dialog}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={bodyId}
          tabIndex={-1}
          data-testid={`star-ask-${kind}`}
          className={`${BOX_FRAME} max-h-[calc(var(--vvh,100dvh)-1.5rem)] w-full min-w-0 max-w-[440px] rounded-2xl border border-hairline bg-panel text-ink shadow-2xl shadow-black/40`}
        >
          <BoxBody className="px-6 pb-5 pt-6">
            <span className="flex size-10 items-center justify-center rounded-full bg-accent/15 text-accent"><Star className="size-5" aria-hidden="true" /></span>
            <p className="mt-4 text-[12px] font-medium uppercase tracking-wide text-accent">{t(copy.eyebrow)}</p>
            <h2 id={titleId} data-star-heading="" tabIndex={-1} className="mt-1 break-words text-[19px] font-semibold leading-snug outline-none focus:outline-none focus-visible:outline-none">{t(copy.title)}</h2>
            {copy.backer && <p className="mt-3 text-[13.5px] text-ink">{t(copy.backer)}</p>}
            <p id={bodyId} className="mt-3 text-[13.5px] leading-relaxed text-ink-secondary">{t(copy.body)}</p>
            {count !== null && <p data-star-proof="" className="mt-3 text-[13px] font-medium text-ink">{t(copy.proof, { count: count.toLocaleString() })}</p>}
            {failed && <p role="alert" className="mt-3 text-[13px] text-ink-secondary">{t("starAsk.failed")}</p>}
            {thanked ? (
              <div className="mt-5 space-y-4">
                <p role="status" className="text-[14px] font-medium text-ink">{t(copy.thanks)}</p>
                <div className="flex justify-end">
                  <button type="button" autoFocus onClick={onClose} className="rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-accent-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">{t("starAsk.close")}</button>
                </div>
              </div>
            ) : (
              <div className="mt-5 flex flex-col gap-2">
                <button type="button" onClick={() => void starIt()} className="flex items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-[14px] font-medium text-accent-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                  <Star className="size-4" aria-hidden="true" />{t("starAsk.star")}
                </button>
                <div className="flex flex-wrap justify-center gap-2">
                  <button type="button" onClick={onClose} className={secondary}>{t("starAsk.later")}</button>
                  <button type="button" onClick={() => { pressDontAsk(); onClose(); }} className={secondary}>{t("starAsk.never")}</button>
                </div>
              </div>
            )}
          </BoxBody>
        </div>
      </div>
    </LayerSurface>
  );
}

export function StarAsk() {
  const star = useSyncExternalStore(subscribeStarState, getStarState, getStarState);
  // The weekly gap ends while the app is open: look again once a minute rather than waiting for the next frame.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const context = useStarContext(Math.max(now, Date.now()));
  const wants = starAskShows(star, context);
  const [open, setOpen] = useState<StarAskKind | null>(null);
  useEffect(() => {
    if (open || !wants) return;
    // A short wait first, so the Today card (which mounts elsewhere in the tree) has said whether it is on screen.
    const timer = setTimeout(() => {
      // Never over another dialog or the Today card: it waits until they close.
      if (openLayers().length > 0 || heroOnScreen()) return;
      setOpen(wants);
      markAskShown();
    }, 300);
    return () => clearTimeout(timer);
  }, [open, wants, now]);
  // Only when idle: a turn, setup or an approval card that starts while the modal is up takes it down (it already counted).
  const busy = context.turnRunning || context.approvalOpen || context.setupOpen;
  useEffect(() => { if (open && busy) setOpen(null); }, [open, busy]);
  const count = useStarCount(open !== null);
  if (!open || busy) return null;
  return <StarAskDialog kind={open} count={count} onClose={() => setOpen(null)} />;
}
