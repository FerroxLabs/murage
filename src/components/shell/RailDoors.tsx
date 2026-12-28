// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The four places at the bottom of the sidebar (1.0.28 design lock; the doors
// of UX 1.0.13): Today, Chats, Needs you with its count, Routines. Four equal
// cells side by side, one under the other on Pictures only, always with their
// words. They show on every view, so a place is always one click away.
//
// Each door is a real button. The lit one carries aria-current="page". The
// Needs you count is spoken in the button's name ("Needs you, 3 waiting");
// the badge itself is hidden from screen readers so it is not read twice.
import type { ReactNode } from "react";
import { CalendarDays, Inbox, MessageSquare, Sun } from "lucide-react";
import { arrowFocus } from "@/lib/arrow-focus";
import { t } from "@/lib/i18n";
import { SHELL_DOORS, type NeedsSummary, type ShellDoor } from "./shell-contract";

export interface RailDoorsProps {
  lit: ShellDoor | null;
  needs: Pick<NeedsSummary, "count" | "stale">;
  /** Pictures only: one under the other */
  iconsOnly?: boolean;
  /** a routine problem nobody has looked at yet: a dot on Routines */
  routinesAttention?: boolean;
  /** the reconnect line was put away while an app still needs signing in again: its sentence, and a dot on Needs you */
  reconnect?: string | null;
  onOpen: (door: ShellDoor) => void;
}

/** Shared with the phone tabs (src/components/phone/PhoneTabs.tsx), so both show the same four doors. */
export const DOOR_ICON: Record<ShellDoor, (size: number) => ReactNode> = {
  today: (size) => <Sun size={size} aria-hidden="true" />,
  chats: (size) => <MessageSquare size={size} aria-hidden="true" />,
  "needs-you": (size) => <Inbox size={size} aria-hidden="true" />,
  routines: (size) => <CalendarDays size={size} aria-hidden="true" />,
};

export const DOOR_LABEL = {
  today: "ux.l2a.door.today",
  chats: "ux.l2a.door.chats",
  "needs-you": "ux.l2a.door.needsYou",
  routines: "ux.l2a.door.routines",
} as const satisfies Record<ShellDoor, string>;

const TIP = {
  today: "ux.l2a.door.tip.today",
  chats: "ux.l2a.door.tip.chats",
  "needs-you": "ux.l2a.door.tip.needsYou",
  routines: "ux.l2a.door.tip.routines",
} as const satisfies Record<ShellDoor, string>;

/** "Needs you, 3 waiting" / "Needs you, nothing waiting" / "Needs you: details not yet available"; "may be out of date" when stale. */
export function needsDoorName(count: number | undefined, stale: boolean): string {
  const base = count === undefined
    ? t("ux.l2a.door.needsUnknown")
    : count === 0 ? t("ux.l2a.door.needsNone") : t("ux.l2a.door.needsWaiting", { n: count });
  return stale && count !== undefined ? t("ux.l2a.door.needsStale", { label: base }) : base;
}

export function RailDoors({ lit, needs, iconsOnly = false, routinesAttention = false, reconnect = null, onOpen }: RailDoorsProps) {
  const waiting = (needs.count ?? 0) > 0;
  return (
    <nav aria-label={t("ux.l2a.door.navLabel")} data-rail-doors data-rail={iconsOnly ? "" : undefined} className="sb-places"
      onKeyDown={(event) => arrowFocus(event, "[data-door]")}>
      {SHELL_DOORS.map((door) => {
        const on = lit === door;
        const label = t(DOOR_LABEL[door]);
        const name = door === "needs-you"
          ? reconnect ? `${needsDoorName(needs.count, needs.stale)}. ${reconnect}` : needsDoorName(needs.count, needs.stale)
          : door === "routines" && routinesAttention
            ? t("ux.l2a.door.routinesAttention", { label })
            : iconsOnly ? label : undefined;
        return (
          <button
            key={door}
            type="button"
            data-door={door}
            data-sidebar-needs-you={door === "needs-you" ? "" : undefined}
            aria-current={on ? "page" : undefined}
            aria-label={name}
            title={t(TIP[door])}
            onClick={() => onOpen(door)}
            className="sb-place"
          >
            <span className="relative">
              {DOOR_ICON[door](20)}
              {door === "needs-you" && reconnect && (
                <span aria-hidden="true" data-needs-you-reconnect className="absolute -left-1 -top-1 size-2 rounded-full bg-warning ring-2 ring-panel" />
              )}
              {door === "routines" && routinesAttention && (
                <span aria-hidden="true" data-routines-attention className="absolute -right-1 -top-1 size-2 rounded-full bg-danger ring-2 ring-panel" />
              )}
            </span>
            <span className="max-w-full truncate">{label}</span>
            {/* Zero is kept in the page for tests and tools that read the count, but shown to nobody. */}
            {door === "needs-you" && !waiting && needs.count !== undefined && <span aria-hidden="true" data-needs-you-count className="sr-only">{needs.stale ? "0 ?" : "0"}</span>}
            {door === "needs-you" && waiting && (
              <span aria-hidden="true" data-needs-you-count className="sb-num">
                {/* A stale count keeps its last number, marked unconfirmed (the old row's "3 ?"). */}
                {needs.stale ? `${needs.count} ?` : needs.count}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
