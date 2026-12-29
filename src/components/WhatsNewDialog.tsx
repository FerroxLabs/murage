// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Release copy and picture names live in whats-new-pages.ts. The 0.1.61 edition retains its approved English copy.
// A page is a hero, then a tiles card and a list card when the page has tiles
// or lines, so a release with one or two pictures still gets its own page. A
// list card with a few short lines folds the page's full list under them.
// The hero names the version. A version with no page here shows nothing: no
// other version's words stand in for it.
//
// The dialog only presents, and loads on first open (WhatsNewHost.tsx), so
// none of it, pictures included, rides the first paint. Whoever mounts it
// decides what each shortcut does and records the page as seen when it
// closes, however it closes: X, Escape, Got it, Let's go, or any shortcut.
import "@/lib/face-g5-words";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import type { LoadedLayerProps } from "@/components/LazyOverlay";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import "./ui/look.css";
import "./ui/look-more.css";
import { cn } from "@/lib/cn";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";
import teamHero from "@/assets/whats-new/team-hero.webp";
import tileRooms from "@/assets/whats-new/tile-rooms.webp";
import tileBlocks from "@/assets/whats-new/tile-blocks.webp";
import tilePacks from "@/assets/whats-new/tile-packs.webp";
import tileShapes from "@/assets/whats-new/tile-shapes.webp";
import tileGemini from "@/assets/whats-new/tile-gemini.webp";
import tileLongwork from "@/assets/whats-new/tile-longwork.webp";
import memoryHero from "@/assets/whats-new/memory-hero.webp";
import tileRouting from "@/assets/whats-new/tile-routing.webp";
import tileEngines from "@/assets/whats-new/tile-engines.webp";
import tileChrome from "@/assets/whats-new/tile-chrome.webp";
import tileSpeed from "@/assets/whats-new/tile-speed.webp";
import tileDesktops from "@/assets/whats-new/tile-desktops.webp";
import tileLabs from "@/assets/whats-new/tile-labs.webp";
import tileFuigoStart from "@/assets/whats-new/tile-fuigo-start.webp";
import tileOnePlace from "@/assets/whats-new/tile-one-place.webp";
import { APP_VERSION } from "@/lib/whats-new";
import { ClaudeCodeOffer } from "./ClaudeCodeOffer";
import { whatsNewCards, whatsNewContent, type WhatsNewAction, type WhatsNewArt, type WhatsNewCardKind } from "./whats-new-pages";

export type { WhatsNewAction } from "./whats-new-pages";
export {
  WHATS_NEW_PAGES, WHATS_NEW_TILES, WHATS_NEW_MORE, WHATS_NEW_TILES_102, WHATS_NEW_MORE_102, WHATS_NEW_TILES_106, WHATS_NEW_MORE_106,
  WHATS_NEW_MORE_1014, WHATS_NEW_TILES_1015, WHATS_NEW_MORE_1015, WHATS_NEW_MORE_1016, WHATS_NEW_MORE_1017, WHATS_NEW_MORE_1018, whatsNewCards, whatsNewContent,
} from "./whats-new-pages";

/** Each picture name to its file. */
export const WHATS_NEW_ART: Readonly<Record<WhatsNewArt, string>> = {
  "team-hero": teamHero, "memory-hero": memoryHero,
  "tile-blocks": tileBlocks, "tile-chrome": tileChrome, "tile-desktops": tileDesktops, "tile-engines": tileEngines, "tile-gemini": tileGemini,
  "tile-labs": tileLabs, "tile-longwork": tileLongwork, "tile-packs": tilePacks, "tile-rooms": tileRooms, "tile-routing": tileRouting,
  "tile-shapes": tileShapes, "tile-speed": tileSpeed, "tile-fuigo-start": tileFuigoStart, "tile-one-place": tileOnePlace,
};

/** How many cards `version`'s page has: 0 when it has no page. */
export function whatsNewCardCount(version: string | undefined): number {
  const page = whatsNewContent(version);
  return page ? whatsNewCards(page).length : 0;
}

/** The list card shows at most this many lines of a page that names no short ones; the rest is under Every change. */
const MORE_SHOWN = 6;

/** The tiles card's grid: as many columns as tiles, up to three. */
const TILE_GRID: Record<number, string> = {
  1: "grid-cols-1",
  2: "grid-cols-2 max-sm:grid-cols-1",
  3: "grid-cols-3 max-[820px]:grid-cols-2 max-sm:grid-cols-1",
};

const focusRing = "focus-visible:outline-2 focus-visible:outline-focus";
const button = "lk-btn min-h-11";
const heading = "text-[22px] leading-7 font-semibold outline-none";
const bodyFocus = "outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus";

/** One dot per card, the current one a long pill. Each dot is a button that
 *  goes to its card, on every card. A one-card page has no pager. */
function Pager({ index, count, onGo }: { index: number; count: number; onGo?: (index: number) => void }) {
  if (count < 2) return null;
  return (
    <span role="group" aria-label={t("ux.face-g5.news.group", { n: index + 1, total: count })} className="mr-auto flex items-center">
      {Array.from({ length: count }, (_, dot) => (
        <button
          key={dot}
          type="button"
          data-whats-new-dot={dot}
          aria-label={t("ux.face-g5.news.card", { n: dot + 1 })}
          aria-current={dot === index ? "step" : undefined}
          onClick={() => onGo?.(dot)}
          className={cn("flex min-h-11 min-w-8 max-[520px]:min-w-11 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent p-0 px-[3px]", focusRing)}
        >
          <span aria-hidden="true" className={cn("block h-1.5 rounded-[3px]", dot === index ? "w-[18px] bg-ink" : "w-1.5 bg-[var(--tile-h)]")} />
        </button>
      ))}
      <span role="status" className="lk-meta ml-1">{t("ux.face-g5.news.progress", { n: index + 1, total: count })}</span>
    </span>
  );
}

function ReleaseNotesLink({ url, original }: { url: string; original: boolean }) {
  return <a href={url} target="_blank" rel="noopener noreferrer" className={cn("flex min-h-11 items-center rounded-xl px-3 text-[13.5px] font-medium text-ink hover:underline", focusRing)}>{original ? <>Read the full release notes</> : t("ux.face-g5.news.notes")}</a>;
}

/** The list card's lines: two columns of short lines, one column on a phone. */
function MoreList({ lines }: { lines: readonly string[] }) {
  return (
    <ul className="relative m-0 grid list-none grid-cols-2 gap-x-9 gap-y-3.5 p-0 max-sm:grid-cols-1">
      {lines.map((line) => (
        <li key={line} className="flex items-start gap-3">
          <span aria-hidden="true" className="mt-[7px] size-1 shrink-0 rounded-full bg-ink-secondary" />
          <span className="text-[13.5px] leading-5">{line}</span>
        </li>
      ))}
    </ul>
  );
}

export interface WhatsNewCardProps {
  index: number;
  /** Which version's page this is. A version with no page draws nothing. */
  version: string;
  releaseNotesUrl: string;
  onNext: () => void;
  /** The card before this one. Offered on every card after the first. */
  onBack?: () => void;
  /** A pager dot: straight to that card. */
  onGo?: (index: number) => void;
  onClose: () => void;
  onAction: (action: WhatsNewAction) => void;
  headingRef?: (node: HTMLHeadingElement | null) => void;
}

/** One card, by index. Rendered alone by the tests; the dialog wraps it. */
export function WhatsNewCard({ index, version, releaseNotesUrl, onNext, onBack, onGo, onClose, onAction, headingRef }: WhatsNewCardProps): ReactNode {
  const page = whatsNewContent(version, t);
  if (!page) return null;
  const cards = whatsNewCards(page);
  const kind: WhatsNewCardKind | undefined = cards[index];
  if (!kind) return null;
  const count = cards.length, last = index === count - 1;
  const titleId = `whats-new-title-${index + 1}`;
  const { hero, tiles, more } = page;
  const short = page.moreShort ?? (more.length > MORE_SHOWN ? more.slice(0, MORE_SHOWN) : undefined);
  const original = version === "0.1.61";
  const pager = <Pager index={index} count={count} onGo={onGo} />;
  const notes = <ReleaseNotesLink url={releaseNotesUrl} original={original} />;
  const next = <button type="button" className={button} onClick={onNext}>{original ? <>Next</> : t("ux.face-g5.news.next")}</button>;
  const back = <button type="button" className={button} data-kind="quiet" onClick={onBack}>{t("ux.face-g5.news.back")}</button>;
  const done = <button type="button" className={button} onClick={onClose}>{original ? <>Let's go</> : t("ux.face-g5.news.start")}</button>;
  if (kind === "hero") {
    return (
      <section aria-labelledby={titleId} data-whats-new-card="hero" data-whats-new-version={version} className={cn(BOX_FRAME, "whats-new-card lk-dialog max-h-[calc(100dvh-32px-2*max(var(--inset-top),var(--inset-bottom)))] w-[min(560px,calc(100vw-24px))]")}>
        <BoxBody tabIndex={0} role="region" aria-labelledby={titleId} className={bodyFocus}>
          <div className="relative h-[190px] bg-[var(--wn-ground)]">
            <img src={WHATS_NEW_ART[hero.art]} alt={hero.alt} width={560} height={190} decoding="async" className={cn("block h-full w-full", hero.fit)} />
            <span className="absolute bottom-4 left-5 rounded-full bg-black/60 px-2 py-1 text-[12px] font-medium text-white">
              {original ? `NEW IN MURAGE ${version}` : t("ux.face-g5.news.version", { version })}
            </span>
          </div>
          <div className="p-5">
            <h2 id={titleId} ref={headingRef} tabIndex={-1} className={heading}>{hero.title}</h2>
            <p className="mt-2 text-[13.5px] leading-5 text-ink-secondary">{hero.body}</p>
          </div>
          {version === APP_VERSION && <div className="px-5 pb-5 text-[13.5px] leading-5 text-ink-secondary">
            {t("setup.newDefaults")}
            <div><ClaudeCodeOffer onOpen={() => onAction("claudeCode")} /></div>
          </div>}
        </BoxBody>
        <BoxFoot className="lk-dialog-foot border-t border-[var(--lk-line-soft)]">
          {pager}
          <button type="button" aria-label={t("projects.dialog.close")} data-kind="quiet" className={button} onClick={onClose}>{t("projects.dialog.close")}</button>
          {last ? <><button type="button" className={button} onClick={onClose}>{t("ux.face-g5.news.got")}</button>{notes}</> : next}
          <button type="button" className={button} data-kind="primary" onClick={() => onAction(hero.action)}>{hero.button}</button>
        </BoxFoot>
      </section>
    );
  }
  if (kind === "highlights") {
    return (
      <section aria-labelledby={titleId} data-whats-new-card="highlights" className={cn(BOX_FRAME, "whats-new-card lk-dialog max-h-[calc(100dvh-32px-2*max(var(--inset-top),var(--inset-bottom)))] w-[min(560px,calc(100vw-24px))]")}>
        <BoxHead className="lk-dialog-head flex-col items-stretch gap-1.5">
          <span className="lk-meta">{original ? "AND THERE'S MORE" : t("ux.face-g5.news.highlights")}</span>
          <h2 id={titleId} ref={headingRef} tabIndex={-1} className={heading}>{page.tilesTitle ?? "Made for bigger work"}</h2>
        </BoxHead>
        <BoxBody tabIndex={0} role="region" aria-labelledby={titleId} className={cn("lk-dialog-body", bodyFocus)}>
        <ul className={cn("m-0 grid list-none gap-3 p-0", TILE_GRID[Math.min(tiles.length, 3)])}>
          {tiles.map((tile) => (
            <li key={tile.action} className="flex">
              <button
                type="button"
                data-whats-new-tile={tile.action}
                onClick={() => onAction(tile.action)}
                className={cn("flex w-full cursor-pointer flex-col overflow-hidden rounded-[14px] border border-[var(--lk-line)] bg-panel p-0 text-left hover:bg-[var(--tile)]", focusRing)}
              >
                <img src={WHATS_NEW_ART[tile.art]} alt={tile.alt} width={316} height={150} decoding="async" className="block h-[100px] w-full object-cover" />
                <span className="flex flex-col gap-1 px-3.5 pb-3.5 pt-3">
                  <span className="flex items-center gap-2"><span aria-hidden="true" className={cn("size-2 rounded-full", tile.dot)} /><span className="text-[14.5px] font-semibold">{tile.title}</span></span>
                  <span className="lk-meta">{tile.body}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        </BoxBody>
        <BoxFoot className="lk-dialog-foot">
          {pager}
          {back}
          {last ? <>{done}{notes}</> : <>
            {next}
            <button type="button" data-kind="quiet" className={button} onClick={onClose}>{original ? <>Got it</> : t("ux.face-g5.news.got")}</button>
          </>}
          <span className="lk-meta w-full">{original ? <>Click any card to try it</> : t("ux.face-g5.news.try")}</span>
        </BoxFoot>
      </section>
    );
  }
  return (
    <section aria-labelledby={titleId} data-whats-new-card="more" className={cn(BOX_FRAME, "whats-new-card lk-dialog max-h-[calc(100dvh-32px-2*max(var(--inset-top),var(--inset-bottom)))] w-[min(560px,calc(100vw-24px))]")}>
      <BoxHead className="lk-dialog-head flex-col items-stretch gap-1.5">
        <span className="lk-meta">{original ? "AND A LOT MORE" : t("ux.face-g5.news.more")}</span>
        <h2 id={titleId} ref={headingRef} tabIndex={-1} className={heading}>{page.moreTitle ?? <>Plus a long list of small wins</>}</h2>
      </BoxHead>
      <BoxBody tabIndex={0} role="region" aria-labelledby={titleId} className={cn("lk-dialog-body", bodyFocus)}>
      {page.moreSummary && <p data-whats-new-summary className="mb-4 text-[13.5px] leading-5 text-ink-secondary">{page.moreSummary}</p>}
      <MoreList lines={short ?? more} />
      {/* With short lines on the card, the full list is still here, folded until asked for. */}
      {short && (
        <details data-whats-new-all className="relative mt-5">
          <summary className={cn("flex min-h-11 cursor-pointer items-center rounded-xl text-[13.5px] font-medium text-ink hover:underline", focusRing)}>{page.moreAllLabel ?? t("ux.face-g5.news.all")}</summary>
          <div className="pt-2"><MoreList lines={more} /></div>
        </details>
      )}
      </BoxBody>
      <BoxFoot className="lk-dialog-foot">
        {pager}
        {index > 0 && back}
        {done}
        {notes}
      </BoxFoot>
    </section>
  );
}

/** What an arrow key does on any card: -1 back, +1 forward, 0 nothing. The
 *  dialog clamps, so Right on the last card and Left on the first stay put. */
export function whatsNewArrowStep(key: string): -1 | 0 | 1 {
  if (key === "ArrowRight") return 1;
  if (key === "ArrowLeft") return -1;
  return 0;
}

const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export function WhatsNewDialog({ layerLifecycle,
  open,
  version,
  onClose: requestedClose,
  onAction,
  releaseNotesUrl,
}: {
  open: boolean;
  /** Every way out: X, Escape, Got it, Let's go. */
  onClose: () => void;
  /** A shortcut was chosen. The host closes the page and goes there. */
  onAction: (action: WhatsNewAction) => void;
  releaseNotesUrl: string;
  /** The version whose page this is. */
  version?: string;
} & { layerLifecycle?: LoadedLayerProps }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const native = useNativeDialogLayer(dialog, { name: "whats-new-native", returnFocusTo: layerLifecycle?.opener, lease: layerLifecycle?.lease });
  const onClose = () => native.dismiss(requestedClose);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const [index, setIndex] = useState(0);
  const moved = useRef(false);

  useLayoutEffect(() => {
    if (!open || !dialog.current) return;
    const element = dialog.current;
    setIndex(0);
    moved.current = false;
    if (!element.open) native.show();
    heading.current?.focus();
  }, [open]);
  // A new card: its title takes focus, so a screen reader reads where it is.
  useEffect(() => {
    if (!open || !moved.current) return;
    heading.current?.focus();
  }, [index, open]);

  const count = whatsNewCardCount(version);
  if (!open || !version || count === 0) return null;
  const go = (target: number) => { moved.current = true; setIndex(Math.max(0, Math.min(target, count - 1))); };
  const next = () => go(index + 1);
  const back = () => go(index - 1);
  const trap = (event: KeyboardEvent<HTMLDialogElement>) => {
    event.stopPropagation();
    // The arrow keys page through the cards the same way on every card.
    const step = whatsNewArrowStep(event.key);
    if (step !== 0) { event.preventDefault(); go(index + step); return; }
    if (event.key !== "Tab") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (!items.length) return;
    const first = items[0]!, last = items[items.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !event.currentTarget.contains(active) || active === heading.current)) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault(); first.focus();
    }
  };
  return (
    <dialog
      ref={dialog}
      aria-labelledby={`whats-new-title-${index + 1}`}
      data-box-exempt="a clear carrier, the card inside it is the box"
      data-whats-new
      className="whats-new m-auto max-h-none max-w-none overflow-visible border-0 bg-transparent p-0 font-sans backdrop:bg-black/[0.66]"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={trap}
    >
      <WhatsNewCard
        key={index}
        index={index}
        version={version}
        releaseNotesUrl={releaseNotesUrl}
        onNext={next}
        onBack={back}
        onGo={go}
        onClose={onClose}
        onAction={onAction}
        headingRef={(node) => { heading.current = node; }}
      />
    </dialog>
  );
}
