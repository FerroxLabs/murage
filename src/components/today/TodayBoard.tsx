// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's board: the kit's columns, filled from one list in reading order (board.ts). It measures its cards and evens
// the columns out, and it keeps still under a hand: while the pointer is over it (or a finger is down) no card comes,
// goes or changes column, and the cards above the pointer's own card keep the content they had. Everything held back
// is drawn when the hold ends (board-hold.ts).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Columns } from "@/components/ui/PageArea";
import type { BoardHold } from "./board-hold";
import { columnCount, evenest, firstGuess, planKey, unevenness, WORTH_A_MOVE, type Plan } from "./board";

export interface BoardCard { id: string; node: ReactNode }

/** Moving a card to another column takes it out of the DOM for a moment, which drops the focus inside it. */
const FOCUSABLE = "button, summary, textarea, a[href]";

export function TodayBoard({ cards, hold, live = true, view }: { cards: readonly BoardCard[]; hold: BoardHold; live?: boolean; view: "calm" | "detailed" }) {
  const board = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [placed, setPlaced] = useState<{ key: string; plan: Plan } | null>(null);
  // How uneven an arrangement was when it was last left, so two of them never take turns.
  const left = useRef(new Map<string, number>());

  const seen = useRef<{ moved: string; heights: readonly number[] } | null>(null);

  const last = useRef<readonly BoardCard[]>(cards);
  const { over } = hold;
  const was = useRef<Plan>([[]]);
  let shown = cards;
  if (over !== null) {
    const at = last.current.findIndex((card) => card.id === over);
    const column = was.current.find((cardsOf) => cardsOf.includes(at)) ?? [];
    const above = new Set(column.slice(0, Math.max(0, column.indexOf(at))));
    shown = last.current.map((card, i) => {
      // A focus refresh can reconnect under the pointer. Keep the space, never a stale Stop.
      if (!live && card.id === "working") return { ...card, node: null };
      return above.has(i) && card.node ? card : cards.find(entry => entry.id === card.id) ?? card;
    });
  }

  const ids = shown.map((card) => card.id);
  const lead = ids[0] === "needs" || ids[0] === "working";
  const columns = columnCount(width, ids.length, lead);
  const key = `${view}:${columns}:${ids.join()}`;
  const plan = placed?.key === key ? placed.plan : firstGuess(ids, columns);
  const arranged = planKey(plan);
  const moved = `${key}/${arranged}`;

  const settle = useCallback(() => {
    const el = board.current;
    if (!el) return;
    setWidth((el.closest(".lk-page") ?? el).clientWidth);
    if (over !== null || columns < 2) return;
    const heights = ids.map((id) => el.querySelector<HTMLElement>(`[data-today-block="${id}"]`)?.offsetHeight ?? 0);
    // Other content in the same places (a block has loaded, a line came) is a new question.
    if (seen.current?.moved === moved && seen.current.heights.join() !== heights.join()) left.current.clear();
    seen.current = { moved, heights };
    const stack = el.querySelector(".lk-stack");
    const gap = stack ? Number.parseFloat(getComputedStyle(stack).rowGap) || 0 : 0;
    const now = unevenness(heights, plan, gap);
    const best = evenest(ids, heights, columns, gap);
    if (planKey(best) === arranged || now - unevenness(heights, best, gap) <= WORTH_A_MOVE) return;
    if (now - (left.current.get(`${key}/${planKey(best)}`) ?? -Infinity) <= WORTH_A_MOVE) return;
    left.current.set(moved, now);
    setPlaced({ key, plan: best });
  }, [over, columns, key, arranged]);

  useLayoutEffect(() => {
    last.current = shown;
    was.current = plan;
  });
  useEffect(() => { left.current.clear(); }, [key]);
  useLayoutEffect(() => {
    settle();
    const el = board.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(settle);
    watch.observe(el);
    for (const block of el.querySelectorAll("[data-today-block]")) watch.observe(block);
    return () => watch.disconnect();
  }, [settle]);

  const focused = useRef<{ id: string; at: number } | null>(null);
  useLayoutEffect(() => {
    const had = focused.current;
    if (!had || (document.activeElement && document.activeElement !== document.body)) return;
    board.current?.querySelector(`[data-today-block="${had.id}"]`)?.querySelectorAll<HTMLElement>(FOCUSABLE)[had.at]?.focus({ preventScroll: true });
  }, [moved]);

  const column = (i: number): ReactNode => plan[i]?.map(at => {
    const { id, node } = shown[at]!;
    return <div key={id} data-today-block={id} style={node === null ? { height: seen.current?.heights[at] } : undefined}>{node}</div>;
  });
  return (
    <div ref={board} data-today-view={view} {...hold.bind}
      onFocus={(event) => {
        const block = (event.target as HTMLElement).closest<HTMLElement>("[data-today-block]");
        const nth = block ? [...block.querySelectorAll(FOCUSABLE)].indexOf(event.target as HTMLElement) : -1;
        focused.current = block && nth >= 0 ? { id: block.dataset.todayBlock!, at: nth } : null;
      }}
      // Focus that went somewhere else on purpose is not brought back; a card that left the page has no relatedTarget.
      onBlur={(event) => { if (event.relatedTarget) focused.current = null; }}>
      {lead ? <Columns first={column(0)} second={column(1)} third={column(2)} /> : <Columns second={column(0)} third={column(1)} />}
    </div>
  );
}
