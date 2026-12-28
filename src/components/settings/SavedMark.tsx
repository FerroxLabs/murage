// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Saved" beside a control (settings-page-2 DESIGN.md section 5, picture 17). It is said only after the save itself came
// back; a save that failed says so and offers the same save again. There is no way to set "Saved" from outside: the
// caller hands `save` the real request, and only an answer of `true` counts as written. A call that merely sends and
// returns nothing (the store's updateBot today) is not a save result. Putting the control back to what is true stays
// with the control's owner.
import { useEffect, useRef, useState } from "react";
import { Check, RefreshCw, TriangleAlert } from "lucide-react";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { Button } from "../ui/Button";

export type SavePhase = "idle" | "saving" | "saved" | "failed";

export interface Saved {
  phase: SavePhase;
  /** Counts finished saves, so the same word is read again after the next one. */
  turn: number;
  /** The save running now is Try again: its button stays, so the keyboard keeps its place. */
  again: boolean;
  /** `request` answers true once it is written; false or a rejection is a failure. A later request decides what the mark says. */
  save: (request: () => Promise<boolean>) => Promise<boolean>;
  retry: () => void;
  /** The value changed without a save (a draft editor): nothing is said about it. */
  reset: () => void;
}

export function useSaved(): Saved {
  const [state, setState] = useState<{ phase: SavePhase; turn: number; again: boolean }>({ phase: "idle", turn: 0, again: false });
  const latest = useRef(0);
  const request = useRef<(() => Promise<boolean>) | null>(null);
  const run = async (work: () => Promise<boolean>, again: boolean) => {
    const mine = ++latest.current;
    request.current = work;
    setState((now) => ({ ...now, phase: "saving", again }));
    let written: boolean;
    try { written = (await work()) === true; } catch { written = false; }
    if (mine === latest.current) setState((now) => ({ phase: written ? "saved" : "failed", turn: now.turn + 1, again: false }));
    return written;
  };
  return {
    ...state,
    save: (work) => run(work, false),
    retry: () => { if (request.current) void run(request.current, true); },
    reset: () => { latest.current++; request.current = null; setState((now) => ({ ...now, phase: "idle", again: false })); },
  };
}

/** `linger`: how long the word stays (a switch or a choice: 2000). Left out, it stays (a field that saves as you type).
 *  `announceAfter`: the pause in typing before it is read aloud. `failedText` says what is still true. */
export function SavedMark({ saved, linger, announceAfter = 0, failedText }: { saved: Saved; linger?: number; announceAfter?: number; failedText?: string }) {
  const { phase, turn } = saved;
  const root = useRef<HTMLSpanElement>(null);
  const pressed = useRef(false);
  const retrying = phase === "saving" && saved.again;
  // Try again goes once it worked: the keyboard stays here instead of falling to the top of the window.
  useEffect(() => {
    if (phase !== "saved" || !pressed.current) return;
    pressed.current = false;
    if (document.activeElement === document.body) root.current?.focus();
  }, [phase]);
  const [gone, setGone] = useState(0);
  const [said, setSaid] = useState(0);
  useEffect(() => {
    if (phase !== "saved") return;
    const timers = [window.setTimeout(() => setSaid(turn), announceAfter)];
    if (linger !== undefined) timers.push(window.setTimeout(() => setGone(turn), Math.max(linger, announceAfter)));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [phase, turn, linger, announceAfter]);
  const shown = phase === "saved" && gone !== turn;
  const word = t("memoryReview.saved");
  return (
    <span ref={root} tabIndex={-1} data-saved-mark={phase} className="inline-flex min-w-0 flex-wrap items-center justify-end gap-2 [font:var(--lk-t-meta)]">
      {shown && (
        <span aria-hidden="true" className="inline-flex items-center gap-1 text-ink-secondary">
          <Check className="size-4 text-success" />{word}
        </span>
      )}
      <span role="status" className="sr-only">{shown && said === turn ? word : ""}</span>
      {(phase === "failed" || retrying) && (
        <>
          <span role="alert" className="inline-flex min-w-0 items-start gap-1.5 text-ink">
            <TriangleAlert aria-hidden="true" className="mt-px size-4 shrink-0 text-warning" />
            <span dir="auto">{failedText ?? sw("settings.saved.failed")}</span>
          </span>
          <Button icon={RefreshCw} aria-busy={retrying || undefined} aria-disabled={retrying || undefined} onClick={() => { if (retrying) return; pressed.current = true; saved.retry(); }}>{t("gatewayBusy.tryAgain")}</Button>
        </>
      )}
    </span>
  );
}
