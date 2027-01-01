// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// While a bot waits for its owner (1.0.28, spec/STEPS.md): the row that stands for the box where there is none, and the way back to
// a question card that is scrolled out of view. Both load the first time they are needed.
import { useEffect, useRef, useState, type RefObject } from "react";
import { ArrowDown, ArrowUp, Pause } from "lucide-react";
import { useStepsCopy } from "@/lib/step-words";
import { t } from "@/lib/i18n";
import { useStoreActions } from "@/state/store";

/** A held approval in a chat without a message box (a contact's read-only room, a missing engine sign-in): there is no box here,
 * so this row stands for it and says where it can be answered. */
export function ApprovalWaitingRow({ requestId, who }: { requestId: string; who: string }) {
  const copy = useStepsCopy();
  const { dispatch } = useStoreActions();
  return (
    <div data-approval-waiting={requestId} className="flex w-full max-w-[840px] flex-wrap items-center gap-x-2.5 rounded-xl border border-accent/40 bg-card py-1.5 pl-3.5 pr-1.5 text-[14px]">
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-accent" />
      <span role="status" className="min-w-0 flex-1 text-ink">{t("ux.l1.card.waiting", { bot: who })}</span>
      <button type="button" onClick={() => dispatch({ type: "showNeedsYou" })}
        className="inline-flex min-h-11 shrink-0 items-center rounded-lg border border-accent/40 px-3 text-[14px] text-accent hover:bg-accent/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        {copy("steps.answerIn", { place: t("nav.needsYou") })}
      </button>
    </div>
  );
}

type Place = "in" | "above" | "below";
/** Where the row with this id is in the scrolled pane. A row that is not mounted is out of view: above when a message that came
 * after it is mounted, else below. */
export function placeOf(pane: HTMLElement, messageId: string, messages: readonly { id: string }[]): Place {
  const row = pane.querySelector<HTMLElement>(`[data-mid="${CSS.escape(messageId)}"]`);
  if (!row) {
    const mounted = new Set([...pane.querySelectorAll<HTMLElement>("[data-mid]")].map((one) => one.dataset.mid));
    for (let i = messages.length - 1; i >= 0 && messages[i]!.id !== messageId; i -= 1) if (mounted.has(messages[i]!.id)) return "above";
    return "below";
  }
  const box = row.getBoundingClientRect(), view = pane.getBoundingClientRect();
  return box.bottom <= view.top ? "above" : box.top >= view.bottom ? "below" : "in";
}
export function JumpToQuestion({ messageId, next = false, messages, scrollRef, bottom, onJump }: { messageId: string; /** it comes after the question that was landed on */ next?: boolean; /** the chat's messages, oldest first */ messages: readonly { id: string }[]; scrollRef: RefObject<HTMLElement | null>; bottom: number; onJump: () => void }) {
  const copy = useStepsCopy();
  const [place, setPlace] = useState<Place>("in");
  // It never lies on a question's choices or its answer field: while a card reaches that far down, it is away.
  const button = useRef<HTMLButtonElement>(null);
  const [covers, setCovers] = useState(true);
  useEffect(() => {
    const pane = scrollRef.current;
    if (!pane) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      setPlace(placeOf(pane, messageId, messages));
      const own = button.current?.getBoundingClientRect();
      setCovers(!own || [...pane.querySelectorAll("[data-question-state=open], [data-question-state=expired]")].some((card) => {
        const box = card.getBoundingClientRect();
        return box.top < own.bottom && box.bottom > own.top;
      }));
    };
    const ask = () => { frame ||= requestAnimationFrame(read); };
    ask();
    pane.addEventListener("scroll", ask, { passive: true });
    window.addEventListener("resize", ask);
    // a card that grows (a longer answer, an opened record) without a scroll
    const grown = globalThis.ResizeObserver && pane.firstElementChild ? new ResizeObserver(ask) : undefined;
    grown?.observe(pane.firstElementChild!);
    return () => { grown?.disconnect(); cancelAnimationFrame(frame); pane.removeEventListener("scroll", ask); window.removeEventListener("resize", ask); };
  }, [messageId, messages, scrollRef, bottom, place]);
  if (place === "in") return null;
  const Arrow = place === "above" ? ArrowUp : ArrowDown;
  return (
    <button ref={button} type="button" data-testid="jump-to-question" onClick={onJump} style={{ bottom, visibility: covers ? "hidden" : undefined }}
      className="absolute left-1/2 z-10 flex min-h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-warning/50 bg-raised px-3 text-[12.5px] font-medium text-ink shadow-lg hover:bg-raised-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus max-md:min-h-11">
      <Pause size={14} aria-hidden="true" className="text-warning" />{next ? t("answerCard.next") : copy("steps.jump")}<Arrow size={14} aria-hidden="true" className="text-warning" />
    </button>
  );
}
