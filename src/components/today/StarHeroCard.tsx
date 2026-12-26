// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The star ask on the Today page (C): a note from the founder, desktop only. It is the only star ask: nothing opens as a modal
// over the app. The show rules decide when it first appears (lib/star-prompt.ts starHeroShows); once up it stays on Today until the
// owner stars or closes it. A turn starting while it is on screen does not pull it away mid-read. The close x is "Don't ask
// again", which ends every ask for good, as does a star click.
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Star, X } from "lucide-react";
import "@/components/ui/look.css";
import { t, localeVersion, subscribeLocale } from "@/lib/i18n";
import { isCloudHome } from "@/lib/cloud-workspace";
import { pendingApprovals, openQuestions } from "@/lib/pending-approval";
import { starCountOnce } from "@/lib/star-count";
import { getStarState, isStoreBuild, openStarPage, pressDontAsk, pressStar, starAllowedInStores, starHeroShows, subscribeStarState, type StarContext } from "@/lib/star-prompt";
import { useOwnersComputer } from "@/lib/use-surface";
import { useSetupView } from "@/components/FirstRunChrome";
import { olderOpenCards, useStore, visibleMessages, type AppState } from "@/state/store";
import "./today-cards.css";

/** A turn is running in any chat or room, or an approval or question is open in the one on screen. */
function stateBusyFor(state: Pick<AppState, "bots" | "groups" | "selectedId">): { turnRunning: boolean; approvalOpen: boolean } {
  const bot = state.bots.find((candidate) => candidate.id === state.selectedId);
  const group = state.groups.find((candidate) => candidate.id === state.selectedId);
  const open = bot ? olderOpenCards(bot, visibleMessages(bot)) : group ? olderOpenCards(group, group.messages) : [];
  return {
    turnRunning: state.bots.some((candidate) => candidate.busy) || state.groups.some((candidate) => Boolean(candidate.busyBotId)),
    approvalOpen: pendingApprovals(open).length > 0 || openQuestions(open).length > 0,
  };
}

/** Everything the show rules read from the app, in one place. */
function useStarContext(now: number): StarContext {
  const { state } = useStore();
  const desktop = useOwnersComputer();
  const { view: setup } = useSetupView();
  const { turnRunning, approvalOpen } = stateBusyFor(state);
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
  };
}

/** The live count, or null while it loads or when it could not be read (then the line is hidden, never guessed). */
function useStarCount(active: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void starCountOnce().then((value) => { if (live) setCount(value); });
    return () => { live = false; };
  }, [active]);
  return count;
}

/** The card's own content, without the show rules. */
export function StarHeroCardView({ count, onDone, thanked: kept, onThanked }: { count: number | null; onDone?: () => void; thanked?: boolean; onThanked?: () => void }) {
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const titleId = useId();
  const [own, setOwn] = useState(false);
  // The parent keeps the thank-you across a turn that takes the card off screen, so it never comes back asking again.
  const thanked = kept ?? own;
  const setThanked = onThanked ?? (() => setOwn(true));
  const [failed, setFailed] = useState(false);
  const starIt = async () => {
    const opened = await openStarPage();
    if (!opened) { setFailed(true); return; }
    setFailed(false);
    setThanked();
    pressStar();
  };
  return (
    <section aria-labelledby={titleId} data-testid="star-hero" className="lk-card t-star">
      <button
        type="button"
        onClick={() => { pressDontAsk(); onDone?.(); }}
        data-kind="quiet" className="lk-btn t-never"
      >
        <span className="lk-btn-face"><X className="lk-ico" aria-hidden="true" />{t("starAsk.never")}</span>
      </button>
      <p className="t-eyebrow">{t("starAsk.c.eyebrow")}</p>
      <h2 id={titleId} className="lk-answer-title">{t("starAsk.c.title")}</h2>
      <p className="max-w-2xl text-ink-secondary">{t("starAsk.c.body")}</p>
      <p className="italic">{t("starAsk.c.signature")}</p>
      {failed && <p role="alert" className="lk-meta">{t("starAsk.failed")}</p>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {thanked ? (
          <p role="status" className="font-medium">{t("starAsk.a.thanks")}</p>
        ) : (
          <button type="button" onClick={() => void starIt()} className="lk-btn">
            <span className="lk-btn-face"><Star className="lk-ico" aria-hidden="true" />{t("starAsk.star")}</span>
          </button>
        )}
        {count !== null && <p data-star-proof="" className="lk-meta">{t("starAsk.c.proof", { count: count.toLocaleString() })}</p>}
      </div>
    </section>
  );
}

export function StarHeroCard() {
  const star = useSyncExternalStore(subscribeStarState, getStarState, getStarState);
  const context = useStarContext(Date.now());
  const wants = starHeroShows(star, context);
  // Latched for this visit to Today: it appears only when idle, then stays while the owner reads it.
  const [up, setUp] = useState(false);
  useEffect(() => { if (wants) setUp(true); }, [wants]);
  // Starred here: the card shows only the thank-you from now on, also after a turn took it off screen and back.
  const [thanked, setThanked] = useState(false);
  // Starred stays up for the thank-you; "Don't ask again" (here or in Settings) takes it down.
  // Only when idle: a turn, setup or approval card takes it off screen until it ends (the latch keeps it for afterwards).
  const busy = context.turnRunning || context.approvalOpen || context.setupOpen;
  const visible = (up || wants) && !star.off && !busy;
  const count = useStarCount(visible);
  if (!visible) return null;
  return <StarHeroCardView count={count} onDone={() => setUp(false)} thanked={thanked} onThanked={() => setThanked(true)} />;
}
