// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The way out of Health (Sean 11-02, 1.0.14): Back on the left, a close button on the right, and Esc, all three
// going to the view the person came from (App.tsx picks it, shell-nav.ts healthReturn). The rail's doors leave
// Health too. Phones get the same two buttons beside the bot-list button.
//
// The header is one piece, HealthHeadTop, drawn the same while the page loads, after it failed to load, and once it
// is up. Loading and failure sit in the body under it (HealthFrame), never over it, so a phone always has a way out.
import { useEffect, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { ArrowLeft, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { BOX_FRAME, BoxBody, BoxHead } from "@/components/ui/BoxShell";
import { OpenBotListButton } from "@/components/OpenBotListButton";
import { escapeIsFree, type EscapeKeyEvent } from "@/lib/escape-layer";

export const HEALTH_FRAME = `${BOX_FRAME} h-full min-w-0 flex-1 bg-app text-ink`;
/** This header is in the first paint, so it does not load the shared parts (ui/PageArea.tsx): it repeats the page area's own
 * edges and steps, measured on the room the page has, so header and page always line up. */
const WRAP = "mx-auto w-full max-w-[760px] px-4 @min-[720px]:max-w-[1240px] @min-[720px]:px-6 @min-[1320px]:px-12";
export const HEALTH_HEAD = "@container";
export const HEALTH_BODY = "@container flex flex-col";

const BUTTON = "inline-flex min-h-11 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** Back, then `children` (the title), then close. */
export function HealthExitButtons({ onLeave, children }: { onLeave: () => void; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2" data-testid="health-exit">
      <button type="button" onClick={onLeave} data-testid="health-back" className={`${BUTTON} gap-1.5 px-2 text-[13px] font-medium`}>
        <ArrowLeft size={16} aria-hidden="true" />{t("ux.l2a.health.back")}
      </button>
      {children}
      <button type="button" onClick={onLeave} data-testid="health-close" aria-label={t("ux.l2a.health.close")} title={t("ux.l2a.health.close")} className={`${BUTTON} ml-auto min-w-11`}>
        <X size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

/** The bot-list button at a finger's size, its icon in line with the page's text. */
export const HEALTH_MENU = "-ms-3 flex size-11 items-center justify-center p-0";

/** The top of Health, one row: the phone's bot-list button (`menu`, each caller draws its own <OpenBotListButton />, as
 * every main view does), Back, the title, close. How Murage is doing is said by the answer under it, not by a dot here. */
export function HealthHeadTop({ onLeave, menu }: { onLeave: () => void; menu: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  useCarriedHeadFocus(row);
  return (
    <div ref={row} className={`${WRAP} flex items-center gap-1 pb-3 pt-4 @min-[720px]:pt-6`}>
      <div className="md:hidden">{menu}</div>
      <HealthExitButtons onLeave={onLeave}>
        <h1 id="health-page-title" className="min-w-0 truncate [font:var(--lk-t-page)]">{t("ux.l2a.health.title")}</h1>
      </HealthExitButtons>
    </div>
  );
}

/** HEALTH-EXIT-FOLLOWUPS: the header is drawn twice, once by the loading frame and once by the loaded page, so the
 * button a person had focused (Back, close, the bot list) would drop to <body> when the body arrives. The header row
 * that goes away notes which of its buttons held focus; the row that replaces it in the same commit focuses the
 * same one. The note lasts only to the end of that commit (a microtask), so leaving Health carries nothing. */
let carriedHeadButton: number | null = null;

type HeadRow = { querySelectorAll: (selector: string) => ArrayLike<unknown> } | null;

/** The index of the header button that holds focus, or null when focus is elsewhere. */
export function focusedHeadButton(row: HeadRow, active: unknown): number | null {
  if (!row || !active) return null;
  const at = Array.prototype.indexOf.call(row.querySelectorAll("button"), active);
  return at >= 0 ? at : null;
}

/** Focuses the carried header button in a newly drawn row; returns whether it did. */
export function focusCarriedHeadButton(row: HeadRow, carried: number | null): boolean {
  if (!row || carried === null) return false;
  const button = row.querySelectorAll("button")[carried] as { focus?: (options?: FocusOptions) => void } | undefined;
  if (!button?.focus) return false;
  button.focus({ preventScroll: true });
  return true;
}

function useCarriedHeadFocus(row: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const box = row.current;
    focusCarriedHeadButton(box, carriedHeadButton);
    carriedHeadButton = null;
    return () => {
      const at = focusedHeadButton(box, globalThis.document?.activeElement);
      if (at === null) return;
      carriedHeadButton = at;
      queueMicrotask(() => { carriedHeadButton = null; });
    };
  }, [row]);
}

/** Health before its body is up, loading or failed to load: the same header, and what is happening in the body. */
export function HealthFrame({ onLeave, children }: { onLeave: () => void; children: ReactNode }) {
  return (
    <main aria-labelledby="health-page-title" className={HEALTH_FRAME}>
      <BoxHead className={HEALTH_HEAD}><HealthHeadTop onLeave={onLeave} menu={<OpenBotListButton className={HEALTH_MENU} />} /></BoxHead>
      <BoxBody className={HEALTH_BODY}><div className={`${WRAP} flex flex-1 flex-col pt-1`}>{children}</div></BoxBody>
    </main>
  );
}

/** Grey blocks in the shape of the page while its body arrives, inside the page and under its header. */
export function HealthLoading() {
  return (
    <div role="status" aria-label={t("ux.l2a.health.loading")} data-health-loading className="flex flex-col gap-4">
      <div aria-hidden="true" className="h-[98px] rounded-2xl bg-raised motion-safe:animate-pulse" />
      <div aria-hidden="true" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,280px),1fr))] gap-3">
        {[0, 1, 2].map((n) => <div key={n} className="h-[62px] rounded-2xl bg-raised motion-safe:animate-pulse" />)}
      </div>
    </div>
  );
}

type KeyTarget = { closest?: (selector: string) => unknown; isContentEditable?: boolean } | null;
type HealthKey = EscapeKeyEvent & { target?: unknown };

/** Esc leaves Health when it is free (src/lib/escape-layer.ts: nothing on top, nobody used it) and is not a field's own. */
export function escapeLeavesHealth(event: HealthKey, doc: Pick<Document, "querySelector"> | undefined): boolean {
  const target = (event.target ?? null) as KeyTarget;
  if (target?.isContentEditable || target?.closest?.("input, textarea, select")) return false;
  return escapeIsFree(event, doc);
}

/** The keydown listener Health binds while it is on screen. */
export function healthEscapeListener(onLeave: () => void, doc: () => Pick<Document, "querySelector"> | undefined) {
  return (event: HealthKey & { preventDefault: () => void }) => {
    if (!escapeLeavesHealth(event, doc())) return;
    event.preventDefault();
    onLeave();
  };
}

export function useHealthEscape(onLeave: () => void) {
  useEffect(() => {
    const onKey = healthEscapeListener(onLeave, () => globalThis.document);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onLeave]);
}
