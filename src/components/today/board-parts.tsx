// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's board and its cards, in one chunk of their own: the first paint carries the page's head and the Tell box, and
// the cards wait for the server's answers anyway. TodayView keeps the state and hands them their data.
import type { ReactNode } from "react";
import { DoneTodayCard, TeamChips, TodayCard } from "./TodayCards";
import { NeedsBlock } from "./NeedsBlock";
import { TodayBoard } from "./TodayBoard";
import { WorkingNowCard } from "./WorkingNowCard";
import { dayShows, YourDay } from "./YourDay";
import "./today-cards.css";

const PARTS = { DoneTodayCard, NeedsBlock, TeamChips, TodayBoard, TodayCard, WorkingNowCard, YourDay, dayShows };
export type TodayParts = typeof PARTS;

export function BoardParts({ children }: { children: (parts: TodayParts) => ReactNode }) {
  return children(PARTS);
}
