// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One Needs you row (UX L2B). Collapsed it is a line to read: avatar, the
// question it asks, "<bot> · waiting since 07:12", and Open. Open expands the
// same card the chat shows, in place, with every verb. On a phone (UX L7) the
// open card rises as a sheet over the list instead, so its verbs sit under the
// thumb, with Next to the following request; a swipe left on a closed row is
// "Not now", with the same Undo as the card's own Not now.
//
// NEEDSYOU-INLINE-APPROVE (1.0.18, Sean): a plain approval or a two-option
// question also answers from the collapsed row (`actions`: Approve and Don't
// allow, or the two options), through the open card's own route. R1-04 still
// holds where it matters: the line says WHAT is being answered (the action and
// its target), and anything that is not one plain press (an email, a scope to
// pick, typed input, several options) gets no actions, only Open.
//
// ONE LOOK (1.0.27, N1): the row is the shared list row (ui/look.css), with a small arrow button at its right end that
// carries the name Show details, and the whole row takes a mouse press or a tap. Kit exceptions, both on purpose: the
// line never gets the kit's cut (R1-04: nobody answers words they could not see), and the <li> is this file's own,
// because the door's key model, hold and swipe live on it.
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode, type Ref, type TouchEvent } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { t } from "@/lib/i18n";
import { useNarrowViewport } from "@/lib/media-query";
import { PhoneSheet } from "@/components/phone/PhoneSheet";
import { Badge } from "@/components/ui/Badge";
import { Button, IconButton } from "@/components/ui/Button";

export interface NeedsRowProps {
  id: string;
  /** the question, never an option */
  line: string;
  /** "Max · waiting since 07:12" */
  meta: string;
  avatar?: ReactNode;
  open: boolean;
  preview?: boolean;
  current?: boolean;
  /** "came back" after a snooze ran out */
  cameBack?: boolean;
  onToggle: () => void;
  /** the expanded card: shown only while open */
  children?: ReactNode;
  headRef?: Ref<HTMLButtonElement>;
  /** the one-click answer, shown only while collapsed (the open card has its own verbs); its group is named by the
   *  line, `needs-row-line-<id>` */
  actions?: ReactNode;
  /** APPROVALS-SIMPLE-1018: a waiting request's expand is "Show details" / "Hide details" (the command is inside) */
  details?: boolean;
  /** phone: a swipe left on the closed row snoozes it (absent: the row does not swipe) */
  onNotNow?: () => void;
  /** phone: Next in the open sheet's footer, to the following request (absent: no Next, it is the last one) */
  onNext?: () => void;
}

/** A swipe left is a mostly sideways drag of at least 72 px; anything shorter or steeper is a scroll or a tap. */
export const SWIPE_MIN = 72;
export function isSwipeLeft(dx: number, dy: number): boolean {
  return dx <= -SWIPE_MIN && Math.abs(dy) * 2 < Math.abs(dx);
}

export function NeedsRow({ id, line, meta, avatar, open, preview, current, cameBack, onToggle, children, headRef, actions, details = false, onNotNow, onNext }: NeedsRowProps) {
  const bodyId = `needs-row-body-${id}`;
  const phone = useNarrowViewport();
  const [previewClosed, setPreviewClosed] = useState(false);
  // A desktop preview starts expanded. Once opened explicitly, closing the card must also hide the preview.
  useEffect(() => { if (open && preview && !phone) setPreviewClosed(true); }, [open, preview, phone]);
  const expanded = open || Boolean(preview && !phone && !previewClosed);
  const inline = phone ? preview && !open : expanded;
  const toggle = () => {
    if (expanded && !open) setPreviewClosed(true);
    else onToggle();
  };
  const sheet = open && phone;
  const start = useRef<{ x: number; y: number } | null>(null);
  const swipes = phone && !open && onNotNow;
  const touch = swipes ? {
    onTouchStart: (event: TouchEvent) => { const p = event.touches[0]; start.current = p ? { x: p.clientX, y: p.clientY } : null; },
    onTouchEnd: (event: TouchEvent) => {
      const from = start.current; const p = event.changedTouches[0]; start.current = null;
      if (from && p && isSwipeLeft(p.clientX - from.x, p.clientY - from.y)) onNotNow();
    },
  } : {};
  const next = onNext && <Button data-needs-next={id} onClick={onNext} className="min-h-11 w-full">{t("ux.l7.needs.next")}</Button>;
  // IconButton's tooltip keeps the button's own ref, so the door finds the button through its slot.
  const headSlot = useCallback((slot: HTMLSpanElement | null) => {
    const button = slot?.querySelector("button") ?? null;
    if (typeof headRef === "function") headRef(button); else if (headRef) headRef.current = button;
  }, [headRef]);
  // The row takes the press too. Its buttons keep their own, and marking the words to copy them opens nothing.
  const pressRow = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button, a, input, [data-needs-actions]") || window.getSelection()?.toString()) return;
    toggle();
  };
  const toggleName = details ? (expanded ? t("ux.l2b.door.hideDetails") : t("ux.l2b.door.details")) : open ? t("ux.l2b.door.close") : t("ux.l2b.door.open");
  // One element names the entry at a time: the row, or on a phone the open sheet (portalled to the end of the body, it carries
  // data-needs-row so the door's key model finds its row). Two elements with the same marker made the entry ambiguous.
  return (
    <li data-needs-row={sheet ? undefined : id} data-open={open ? "true" : "false"} data-swipe={swipes ? "not-now" : undefined} data-lead={avatar ? "" : undefined} {...touch} className={current ? "lk-item rounded-xl bg-accent/5" : "lk-item"}>
      <div className="lk-row cursor-pointer" data-press="" data-acts="answer" onClick={pressRow}>
        {avatar && <span aria-hidden className="lk-row-lead">{avatar}</span>}
        <div className="lk-row-main">
          {/* APPROVALS-SIMPLE-1018 (needs-inline Astra r2 High): the line WRAPS. A CSS cut hid the end of a short line
              beside Approve, so nobody answers words they could not see. */}
          <p id={`needs-row-line-${id}`} dir="auto" className="break-words text-ink [font:var(--lk-t-strong)]">{line}</p>
          <p dir="auto" className="lk-meta break-words">
            {meta}
            {cameBack && <span className="ms-2 inline-flex align-middle"><Badge>{t("ux.l2b.door.cameBack")}</Badge></span>}
          </p>
        </div>
        <div className="lk-row-acts" data-needs-actions="">
          <div className="lk-answers">{!open && actions}</div>
          <span ref={headSlot} className="ms-auto flex">
            <IconButton icon={expanded ? ChevronUp : ChevronDown} name={toggleName} data-needs-open={id} aria-expanded={expanded} aria-controls={expanded ? bodyId : undefined} onClick={toggle} />
          </span>
        </div>
      </div>
      {inline && <div id={bodyId} className="lk-row-under pb-4">{children}</div>}
      {sheet && <PhoneSheet title={line} onClose={onToggle} bodyData={{ "data-needs-row": id }} bodyId={bodyId} namedByBodyHeading footer={next || undefined}>{children}</PhoneSheet>}
    </li>
  );
}

/** A row that was answered or left the list while the pointer was over it: grey words in the slot it had, no buttons.
 *  Today draws its own (ResolvedNeedsRow): it is on the first screen, and the shared look's stylesheet is not. */
export function GoneNeedsRow({ id, line, status, height }: { id: string; line: string; status: string; height?: number }) {
  return (
    <li data-needs-resolved={id} style={height === undefined ? undefined : { minHeight: height }} className="lk-item overflow-hidden">
      <div className="lk-row">
        <p dir="auto" className="lk-row-main break-words text-ink-secondary [font:var(--lk-t-body)]">{line}</p>
        <Badge>{status}</Badge>
      </div>
    </li>
  );
}
