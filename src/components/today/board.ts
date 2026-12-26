// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where Today's cards go. Pure. What needs the owner, what works now, what comes today and what is done are read in that
// order at every width: down the first column, then down the next. The rest (the cost, the team) belongs to no moment of
// the day, so it closes whichever column has the room for it. The arrangement is the one whose columns end most evenly.

/** Less than this does not move a card: the unevenness must be worth it. */
export const WORTH_A_MOVE = 64;

/** Each column's cards, as indexes into the list in reading order. */
export type Plan = readonly (readonly number[])[];
export const planKey = (plan: Plan): string => plan.map((column) => column.join()).join("|");

const REST = new Set(["cost", "team"]);

/** How far apart the columns end, in px. A card with no height (it drew nothing) takes no gap either. */
export function unevenness(heights: readonly number[], plan: Plan, gap: number): number {
  const ends = plan.map((column) => {
    const drawn = column.map((i) => heights[i] ?? 0).filter((height) => height > 0);
    return drawn.reduce((sum, height) => sum + height + gap, drawn.length ? -gap : 0);
  });
  return Math.max(...ends) - Math.min(...ends);
}

/** Every way to lay the cards in `columns` columns with a card in each. */
export function plans(ids: readonly string[], columns: number): Plan[] {
  const order = ids.map((_, i) => i);
  if (columns <= 1 || ids.length <= 1) return [[order]];
  const day = order.filter((i) => !REST.has(ids[i]!)), rest = order.filter((i) => REST.has(ids[i]!));
  let found: number[][][] = [[]];
  // runs of the day's order, some of them empty at the end
  for (let column = 0; column < columns; column++) found = found.flatMap((plan) => {
    const from = plan.flat().length;
    // a column without a part of the day comes after the day's own columns, never before them
    const first = Math.min(from + 1, day.length);
    const until = column === columns - 1 ? [day.length] : Array.from({ length: day.length - first + 1 }, (_, i) => first + i);
    return until.map((to) => [...plan, day.slice(from, to)]);
  });
  for (const card of rest) found = found.flatMap((plan) => plan.map((_, to) => plan.map((column, i) => (i === to ? [...column, card] : column))));
  return found.filter((plan) => plan.every((column) => column.length > 0));
}

export function evenest(ids: readonly string[], heights: readonly number[], columns: number, gap: number): Plan {
  return plans(ids, columns).reduce((best, plan) => (unevenness(heights, plan, gap) < unevenness(heights, best, gap) ? plan : best));
}

/** The room (page-area.css steps) and the cards decide how many columns there can be; three only when one of them holds
 *  what needs the owner or is running now. */
export function columnCount(width: number, cards: number, lead: boolean): number {
  return Math.min(width >= 1320 && lead ? 3 : width >= 720 ? 2 : 1, Math.max(1, cards));
}

const PART: Readonly<Record<string, number>> = { needs: 0, working: 0, day: 1, done: 1 };

/** Before anything is measured: what needs the owner, the day, the rest. */
export function firstGuess(ids: readonly string[], columns: number): Plan {
  const plan: number[][] = [[]];
  ids.forEach((id, i) => {
    if (i > 0 && plan.length < columns && (PART[id] ?? 2) !== (PART[ids[i - 1]!] ?? 2)) plan.push([]);
    plan.at(-1)!.push(i);
  });
  return plan.length === columns ? plan : plans(ids, columns)[0]!;
}
