// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where the memory panel stands (design memory-files-2, 3.7 and section 10; pictures m-panel, m-page, m-720): beside the chat while the chat
// keeps 720, over it under the top bar where there is less room, the whole screen on a phone, and as a full page when asked for.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useSidePanelRoom } from "@/lib/side-panel-room";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { WorkspacePaneAction, WorkspacePaneState } from "@/lib/workspace-pane";
import type { Bot } from "@/state/store";
import { MemoryPanel } from "../MemoryPanelLazy";

export const MEMORY_WIDTH = 400, MEMORY_MIN_WIDTH = 360, CHAT_MIN_WIDTH = 720, PHONE_WIDTH = 560;
const WIDTH_KEY = "murage-memory-panel-width";
export type MemoryPlace = "beside" | "over" | "phone" | "page";
/** Where the panel stands in a main area this wide. No measurement yet reads as room enough. */
export function memoryPlace(area: number, expanded: boolean): MemoryPlace {
  if (area > 0 && area < PHONE_WIDTH) return "phone";
  if (expanded) return "page";
  return area > 0 && area < MEMORY_MIN_WIDTH + CHAT_MIN_WIDTH ? "over" : "beside";
}
export const memoryWidth = (asked: number, area: number, place: MemoryPlace): number => {
  const most = area <= 0 ? Infinity : place === "over" ? area : area - CHAT_MIN_WIDTH;
  return Math.max(Math.min(MEMORY_MIN_WIDTH, most), Math.min(most, Number.isFinite(asked) ? Math.round(asked) : MEMORY_WIDTH));
};
const stored = () => { try { return Number(window.localStorage.getItem(WIDTH_KEY)) || MEMORY_WIDTH; } catch { return MEMORY_WIDTH; } };

export function MemoryPane({ bot, pane, dispatch }: { bot: Bot; pane: WorkspacePaneState; dispatch: (action: WorkspacePaneAction) => void }) {
  const heading = useId();
  const box = useRef<HTMLElement>(null), opener = useRef<Element | null>(null);
  const [area, setArea] = useState({ width: 0, top: 0 }), [asked, setAsked] = useState(stored);
  const layout = memoryPlace(area.width, pane.expanded);
  const width = memoryWidth(asked, area.width, layout);
  const room = useSidePanelRoom(pane.expanded ? Infinity : width, pane.section === "memory" && pane.open, "workspace");
  const place = room.over && layout === "beside" ? "over" : layout;
  useEffect(() => {
    const main = box.current?.parentElement;
    if (!main) return;
    // the top bar of the chat stays in reach while the panel lies over the chat
    const measure = () => { const bar = main.querySelector("[data-chat-header]"); setArea({ width: main.clientWidth, top: bar ? bar.getBoundingClientRect().bottom - main.getBoundingClientRect().top : 0 }); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(main);
    // the bar itself changes height too: it takes one row or two after the first measurement
    const bar = main.querySelector("[data-chat-header]");
    if (bar) watch.observe(bar);
    return () => watch.disconnect();
  }, []);
  const visible = pane.section === "memory" && !room.covered;
  useEffect(() => {
    if (visible) dispatch({ type: "setCompact", compact: place === "phone", covers: place === "phone" });
  }, [dispatch, place, visible]);
  useEffect(() => {
    if (!visible) return;
    opener.current = document.activeElement;
    box.current?.focus({ preventScroll: true });
  }, [visible]);
  const close = useCallback(() => {
    const from = opener.current;
    dispatch({ type: "setOpen", open: false });
    requestAnimationFrame(() => {
      const back = from instanceof HTMLElement && from !== document.body && from.isConnected ? from : [...document.querySelectorAll<HTMLElement>("[data-chat-header] button")].find(item => item.getAttribute("aria-label") === t("chatHeader.more"));
      back?.focus();
    });
  }, [dispatch]);

  const resize = (next: number) => { const value = memoryWidth(next, area.width, place); setAsked(value); try { window.localStorage.setItem(WIDTH_KEY, String(value)); } catch { /* storage blocked: the width still applies */ } };
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const down = (event: PointerEvent<HTMLDivElement>) => { if (event.button) return; drag.current = { id: event.pointerId, x: event.clientX, width }; event.currentTarget.setPointerCapture(event.pointerId); event.preventDefault(); };
  const move = (event: PointerEvent<HTMLDivElement>) => { if (drag.current?.id === event.pointerId) resize(drag.current.width + drag.current.x - event.clientX); };
  const up = (event: PointerEvent<HTMLDivElement>) => { if (drag.current?.id === event.pointerId) { drag.current = null; event.currentTarget.releasePointerCapture(event.pointerId); } };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 64 : 16;
    if (event.key === "ArrowLeft") resize(width + step); else if (event.key === "ArrowRight") resize(width - step); else return;
    event.preventDefault(); event.stopPropagation();
  };
  return <aside ref={box} {...room.props} hidden={!visible} tabIndex={-1} data-testid="memory-pane" data-place={place} aria-labelledby={heading}
    className={cn("relative flex min-w-0 flex-col text-ink", place === "page" ? "h-full flex-1 bg-app" : "bg-panel",
      place === "beside" && "h-full shrink-0 border-l border-hairline/40",
      place === "over" && "absolute right-0 bottom-0 z-30 border-t border-l border-hairline/60 shadow-[var(--ui-lift-shadow)]",
      place === "phone" && "absolute inset-0 z-40 pt-[var(--inset-top)] pb-[var(--inset-bottom)]")}
    style={place === "beside" ? { width } : place === "over" ? { width, top: area.top } : undefined}>
    {(place === "beside" || place === "over") && <div role="separator" aria-orientation="vertical" aria-label={t("memoryPanel.width")} aria-valuemin={MEMORY_MIN_WIDTH} aria-valuemax={area.width ? memoryWidth(Number.MAX_SAFE_INTEGER, area.width, place) : undefined} aria-valuenow={width} tabIndex={0}
      className="absolute inset-y-0 -left-1 z-[1] w-2 cursor-col-resize touch-none hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key} />}
    <MemoryPanel key={bot.id} hidden={!visible} botId={bot.id} threadId={bot.threadId} frame={{ heading, page: place === "page", phone: place === "phone", wide: place === "page" && (area.width === 0 || area.width >= 840), onPage: page => dispatch({ type: "setExpanded", expanded: page }), onClose: close }}
      onNavigate={() => dispatch({ type: "setOpen", open: false })} />
  </aside>;
}
