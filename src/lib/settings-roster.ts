// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one list of bots the full Settings page shows (settings-page-2 DESIGN.md section 7): the chooser, its count, the
// Overview tiles, "needs you" lines and bot results in search. It is browsableBots, so never more than today: not
// archived plus the open one, and bots hidden from the sidebar stay findable. Order: bots outside groups first, then
// each group in the sidebar's order. No "Recent": the app keeps no such list.
// The desktop-only gate is the frame's: phones and browser sessions keep today's window and never draw from this.
import { botRole, type RoleBot } from "./bot-role";
import { browsableBots } from "./settings-shell-bots";
import { orderedSidebarSections, userSectionId, userSectionName } from "./sidebar-layout";

interface RosterBot extends RoleBot { id: string; name: string; hidden?: boolean; sidebarHidden?: boolean; pinned?: boolean }

function leads(bot: RoleBot) {
  const role = botRole(bot);
  return role === "leader" || role === "chief";
}

export interface RosterGroups<T> { outside: T[]; groups: Array<{ section: string; bots: T[] }> }

/** Splits a roster into the bots outside groups and each group, keeping the order it has. A group's lead comes first. */
export function rosterGroups<T extends RosterBot>(roster: readonly T[]): RosterGroups<T> {
  const outside: T[] = [];
  const groups = new Map<string, T[]>();
  for (const bot of roster) {
    if (!bot.section) outside.push(bot);
    else groups.set(bot.section, [...(groups.get(bot.section) ?? []), bot]);
  }
  return {
    outside,
    groups: [...groups].map(([section, bots]) => ({ section, bots: [...bots].sort((a, b) => Number(leads(b)) - Number(leads(a))) })),
  };
}

export function settingsRoster<T extends RosterBot>(state: { bots: readonly T[]; sidebarSectionOrder?: readonly string[] | null }, openId?: string | null): T[] {
  const all = browsableBots(state.bots, openId);
  // Groups stand as in the sidebar (Sidebar.tsx sectionNames): by the first member on show, then the groups known only by
  // their lead, then what the sidebar shows elsewhere or not at all; and then the owner's saved order.
  const listed = new Set(all.map((bot) => bot.id));
  const grouped = state.bots.filter((bot) => bot.section && listed.has(bot.id));
  const onShow = grouped.filter((bot) => !bot.sidebarHidden);
  const natural = [...onShow.filter((bot) => !leads(bot) && !bot.pinned), ...onShow.filter(leads), ...grouped]
    .map((bot) => userSectionId(bot.section!));
  const order = orderedSidebarSections(natural, [...(state.sidebarSectionOrder ?? [])]).map(userSectionName);
  const { outside, groups } = rosterGroups(all);
  const bySection = new Map(groups.map((group) => [group.section, group.bots]));
  return [...outside, ...order.flatMap((section) => bySection.get(section ?? "") ?? [])];
}
