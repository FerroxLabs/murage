// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The star ask on the Today page (C): a note from the founder, desktop only (a Cloud home gets the D modal instead). The same
// show rules as the modal decide when it first appears (lib/star-prompt.ts starHeroShows); once up it stays on Today until the
// owner stars or closes it. A turn starting while it is on screen does not pull it away mid-read. The close x is "Don't ask
// again", which ends every ask for good, as does a star click.
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { Star, X } from "lucide-react";
import { t, localeVersion, subscribeLocale } from "@/lib/i18n";
import { getStarState, openStarPage, pressDontAsk, pressStar, setHeroOnScreen, starHeroShows, subscribeStarState } from "@/lib/star-prompt";
import { useStarContext, useStarCount } from "@/components/StarAsk";

/** The card's own content, without the show rules: used by StarHeroCard and by the screenshot fixture. */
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
    <section aria-labelledby={titleId} data-testid="star-hero" className="relative overflow-hidden rounded-xl border border-accent/30 bg-panel p-5 md:p-6">
      <button
        type="button"
        onClick={() => { pressDontAsk(); onDone?.(); }}
        className="absolute right-2 top-2 flex min-h-11 items-center gap-1.5 rounded-lg px-2.5 text-[12.5px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
      >
        <X className="size-4" aria-hidden="true" />{t("starAsk.never")}
      </button>
      <p className="pr-36 text-[12px] font-medium uppercase tracking-wide text-accent">{t("starAsk.c.eyebrow")}</p>
      <h2 id={titleId} className="mt-1 text-[20px] font-semibold leading-snug text-ink">{t("starAsk.c.title")}</h2>
      <p className="mt-3 max-w-2xl text-[14px] leading-relaxed text-ink-secondary">{t("starAsk.c.body")}</p>
      <p className="mt-3 text-[13.5px] italic text-ink">{t("starAsk.c.signature")}</p>
      {failed && <p role="alert" className="mt-3 text-[13px] text-ink-secondary">{t("starAsk.failed")}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        {thanked ? (
          <p role="status" className="text-[14px] font-medium text-ink">{t("starAsk.a.thanks")}</p>
        ) : (
          <button type="button" onClick={() => void starIt()} className="flex items-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-[14px] font-medium text-accent-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
            <Star className="size-4" aria-hidden="true" />{t("starAsk.star")}
          </button>
        )}
        {count !== null && <p data-star-proof="" className="text-[13px] text-ink-secondary">{t("starAsk.c.proof", { count: count.toLocaleString() })}</p>}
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
  // Starred stays up for the thank-you; "Don't ask again" (here, in the modal or in Settings) takes it down.
  // Only when idle: a turn, setup or approval card takes it off screen until it ends (the latch keeps it for afterwards).
  const busy = context.turnRunning || context.approvalOpen || context.setupOpen;
  const visible = (up || wants) && !star.off && !busy;
  // While the card is on screen the modal waits (one ask at a time).
  useEffect(() => {
    setHeroOnScreen(visible);
    return () => setHeroOnScreen(false);
  }, [visible]);
  const count = useStarCount(visible);
  if (!visible) return null;
  return <StarHeroCardView count={count} onDone={() => setUp(false)} thanked={thanked} onThanked={() => setThanked(true)} />;
}
