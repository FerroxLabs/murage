// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// What a drag in the sidebar looks like (1.0.29), the same for a project, a bot, a team and files from the computer: a chip
// beside the pointer with the name of what is carried, and under it one line that says what a drop here would do, or why it
// can't. The browser's own drag picture cannot change while it is carried, so it is blank and this one follows the pointer.
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowRight, CircleX, FileText, GripVertical } from "lucide-react";
import { cn } from "@/lib/cn";

export interface Lift { name: string; detail?: string; face?: ReactNode; files?: boolean }
export interface LiftLabel { text: string; ok: boolean }

const blank = typeof Image === "undefined" ? null : Object.assign(new Image(), { src: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" });
const AWAY = 16;
const BACK_MS = 140;

export function useSidebarLift() {
  const [lift, setLift] = useState<Lift | null>(null);
  const [label, setLabel] = useState<LiftLabel | null>(null);
  const chip = useRef<HTMLDivElement>(null);
  const from = useRef({ x: 0, y: 0 });
  const point = useRef({ x: 0, y: 0 });
  const back = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(back.current), []);

  const place = useCallback((x: number, y: number) => {
    point.current = { x, y };
    const box = chip.current;
    if (!box) return;
    box.style.left = `${Math.max(8, Math.min(x + AWAY, window.innerWidth - box.offsetWidth - 8))}px`;
    box.style.top = `${Math.max(8, Math.min(y + AWAY, window.innerHeight - box.offsetHeight - 8))}px`;
  }, []);
  const say = useCallback((text: string | null, ok = true) => setLabel((held) => text === null ? null : held?.text === text && held.ok === ok ? held : { text, ok }), []);
  const begin = useCallback((event: DragEvent, next: Lift) => {
    clearTimeout(back.current);
    if (!next.files && blank) event.dataTransfer.setDragImage?.(blank, 0, 0);
    from.current = { x: event.clientX, y: event.clientY };
    point.current = from.current;
    setLabel(null);
    setLift(next);
  }, []);
  /** A drop that did something, or a drag that ended without one: then the chip goes back to where it was picked up. */
  const end = useCallback((dropped: boolean) => {
    clearTimeout(back.current);
    setLabel(null);
    const box = chip.current;
    if (dropped || !box || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) { setLift(null); return; }
    box.style.transition = `left ${BACK_MS}ms, top ${BACK_MS}ms, opacity ${BACK_MS}ms`;
    box.style.opacity = "0";
    place(from.current.x, from.current.y);
    back.current = setTimeout(() => setLift(null), BACK_MS);
  }, [place]);

  const layer = lift && createPortal(
    <div ref={(node) => { chip.current = node; if (node && !node.style.left) place(point.current.x, point.current.y); }} aria-hidden="true" data-sidebar-lift="" className="sb-lift">
      <div className="sb-drag-chip">
        {lift.face ? <span className="sb-drag-chip__face">{lift.face}</span> : lift.files ? <FileText size={15} /> : <GripVertical size={15} />}
        <span className="min-w-0 flex-1 truncate">{lift.name}</span>
        {lift.detail && <small>{lift.detail}</small>}
      </div>
      {label && <div className={cn("sb-say", !label.ok && "sb-say--no")}>{label.ok ? <ArrowRight size={14} /> : <CircleX size={14} />}<span className="truncate">{label.text}</span></div>}
    </div>, document.body);
  return { lifted: lift !== null, begin, say, place, end, layer };
}
