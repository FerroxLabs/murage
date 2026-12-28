import type { GroupGoalRunCardData } from "../../shared/group-goal-run";

export const PINNED_SECTION_ID = "builtin:pinned";
export const CHANNELS_SECTION_ID = "builtin:channels";
export const BOT_CHATS_SECTION_ID = "builtin:bot-chats";
export const BOTS_SECTION_ID = "builtin:bots";

const USER_SECTION_PREFIX = "section:";

export type SidebarSectionId = string;
export type SectionDropPlace = "before" | "after";
export type SidebarDensityMode = "comfortable" | "compact" | "names" | "icons";

const GOAL_RUN_PREVIEW_LABEL = {
  working: "Working",
  completed: "Completed",
  "needs-input": "Needs your input",
  blocked: "Blocked",
  "limit-reached": "Turn limit reached",
  paused: "Paused",
  stopped: "Stopped",
  failed: "Failed",
} satisfies Record<GroupGoalRunCardData["status"], string>;

export type SidebarBot = {
  id: string;
  chiefOfStaff?: boolean;
  /** Present only on the workspace Chief. `chiefOfStaff` alone means "leads
   * something", which a team leader does too — this is what separates them,
   * and the sidebar needs it to decide who gets the single top slot. */
  chiefScope?: "workspace";
  section?: string;
  pinned?: boolean;
  hidden?: boolean;
  sidebarHidden?: boolean;
  busy?: boolean;
  activity?: string;
};

export type SidebarGroup = {
  id: string;
  section?: string;
  dm?: boolean;
  channelProject?: unknown;
};

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function userSectionId(name: string): SidebarSectionId {
  return `${USER_SECTION_PREFIX}${name}`;
}

export function userSectionName(id: SidebarSectionId): string | null {
  if (!id.startsWith(USER_SECTION_PREFIX)) return null;
  return id.slice(USER_SECTION_PREFIX.length);
}

export function sidebarSectionLabel(id: SidebarSectionId): string {
  if (id === PINNED_SECTION_ID) return "Pinned";
  if (id === CHANNELS_SECTION_ID) return "Channels";
  if (id === BOT_CHATS_SECTION_ID) return "Bot Chats";
  if (id === BOTS_SECTION_ID) return "Bots";
  return userSectionName(id) ?? id;
}

export function sidebarGoalRunPreview(run: Pick<GroupGoalRunCardData, "status" | "goal" | "detail"> & Partial<GroupGoalRunCardData>): string {
  const detail = run.detail?.replace(/\s+/g, " ").trim();
  const goal = run.goal.replace(/\s+/g, " ").trim();
  const summary = detail || goal;
  const label = GOAL_RUN_PREVIEW_LABEL[run.status];
  return summary ? `${label}: ${summary}` : label;
}

export function sidebarLayoutInteractive(density: SidebarDensityMode, query: string): boolean {
  return density !== "icons" && query.trim().length === 0;
}

export function sidebarSectionCollapsed(
  id: SidebarSectionId,
  collapsedIds: SidebarSectionId[],
  density: SidebarDensityMode,
  query: string,
): boolean {
  return sidebarLayoutInteractive(density, query) && collapsedIds.includes(id);
}

/** Pinned bots are a virtual view. Their saved section is left untouched so
 * unpinning returns them to the context they came from. */
export function partitionSidebarBots<T extends SidebarBot>(bots: T[], cardBotId?: string) {
  const visible = bots.filter((bot) => !bot.hidden);

  // There is ONE top slot, and more than one bot can qualify for it.
  //
  // `chiefOfStaff` means "leads something"; `chiefScope: "workspace"` is what
  // separates the Chief of Staff from a team leader. In a workspace where
  // nobody created a section — the default one — both of them are unsectioned
  // and both carry the flag. This used to `find()` the first and every bucket
  // below excluded the flag outright, so the second one landed in NO bucket
  // and was never rendered: making a bot a team leader made the Chief of Staff
  // disappear from the sidebar while sitting perfectly intact on disk.
  //
  // So the slot goes to the workspace tier by role rather than to whoever came
  // first in the array, and every other leader is an ordinary row.
  const unsectionedLeaders = visible.filter((bot) => bot.chiefOfStaff && !bot.section);
  // A filtered list (search) passes the id of whoever holds the card in the whole roster: the card does not move to a
  // search match, so a match that is not that bot is listed.
  const unsectionedChief =
    unsectionedLeaders.find((bot) => (cardBotId ? bot.id === cardBotId : bot.chiefScope === "workspace")) ?? (cardBotId ? null : unsectionedLeaders[0] ?? null);
  // A leader that did not get the slot is listed like anything else. Chiefs
  // WITH a section are unaffected: they head their own section below.
  const listed = (bot: T) => !bot.chiefOfStaff || (!bot.section && bot.id !== (cardBotId ?? unsectionedChief?.id));

  const pinnedBots = visible.filter((bot) => listed(bot) && Boolean(bot.pinned));
  const pinnedIds = new Set(pinnedBots.map((bot) => bot.id));
  const sectionChiefs = visible.filter((bot) => bot.chiefOfStaff && Boolean(bot.section));
  const sectionedBots = visible.filter(
    (bot) => !bot.chiefOfStaff && Boolean(bot.section) && !pinnedIds.has(bot.id),
  );
  const unsectionedBots = visible.filter(
    (bot) => listed(bot) && !bot.section && !pinnedIds.has(bot.id),
  );
  return { unsectionedChief, pinnedBots: busyFirst(pinnedBots), sectionChiefs, sectionedBots: busyFirst(sectionedBots), unsectionedBots: busyFirst(unsectionedBots) };
}

/** Stable within each list; never move a bot out of its pinned/team section. */
export function busyFirst<T extends SidebarBot>(bots: T[]): T[] {
  const busy = (bot: T) => Number(Boolean(bot.busy) || bot.activity === "working" || bot.activity === "waiting-on-you");
  return [...bots].sort((a, b) => busy(b) - busy(a));
}

/** Keyboard navigation follows the rail's sections, including bots behind a fold. */
export function sidebarBotOrder<T extends SidebarBot>(bots: T[], groups: SidebarGroup[], savedOrder: string[], showHidden = false): T[] {
  bots = bots.filter((bot) => showHidden || !bot.sidebarHidden);
  const parts = partitionSidebarBots(bots);
  // Use the original order for section discovery: activity must not move teams.
  const visible = bots.filter((bot) => !bot.hidden);
  const names = unique([
    ...visible.filter((bot) => !bot.chiefOfStaff && bot.section && !bot.pinned).map((bot) => bot.section!),
    ...parts.sectionChiefs.map((bot) => bot.section!),
    ...groups.filter((group) => !group.dm && group.section).map((group) => group.section!),
  ]);
  const sections = orderedSidebarSections([
    ...(parts.pinnedBots.length ? [PINNED_SECTION_ID] : []),
    ...(groups.some((group) => !group.dm && !group.section && group.channelProject) ? ["builtin:projects"] : []),
    ...(groups.some((group) => !group.dm && !group.section && !group.channelProject) ? [CHANNELS_SECTION_ID] : []),
    ...names.map(userSectionId),
    ...(parts.unsectionedBots.length ? [BOTS_SECTION_ID] : []),
    ...(groups.some((group) => group.dm) ? [BOT_CHATS_SECTION_ID] : []),
  ], savedOrder);
  return [
    ...(parts.unsectionedChief ? [parts.unsectionedChief] : []),
    ...sections.flatMap((id) => id === PINNED_SECTION_ID ? parts.pinnedBots : id === BOTS_SECTION_ID ? parts.unsectionedBots : [
      ...parts.sectionChiefs.filter((bot) => bot.section === userSectionName(id)),
      ...parts.sectionedBots.filter((bot) => bot.section === userSectionName(id)),
    ]),
  ];
}

export function adjacentSidebarBot<T extends { id: string }>(bots: T[], selectedId: string, direction: -1 | 1): T | undefined {
  const index = bots.findIndex((bot) => bot.id === selectedId);
  if (index < 0) return direction === 1 ? bots[0] : bots.at(-1);
  return bots[(index + direction + bots.length) % bots.length];
}

export function sidebarCycleDirection(event: { shiftKey: boolean; altKey: boolean; key: string; code: string }): -1 | 1 | null {
  if (!event.shiftKey || event.altKey) return null;
  if (event.code === "BracketRight" || event.key === "]" || event.key === "}") return 1;
  if (event.code === "BracketLeft" || event.key === "[" || event.key === "{") return -1;
  return null;
}

/** Bot-to-bot DMs are also a virtual view. We do not rewrite their persisted
 * context, because that context still participates in comms visibility. */
export function partitionSidebarGroups<T extends SidebarGroup>(groups: T[]) {
  const botChats = groups.filter((group) => Boolean(group.dm));
  const rooms = groups.filter((group) => !group.dm);
  const sectionedRooms = rooms.filter((group) => Boolean(group.section));
  const unsectionedRooms = rooms.filter((group) => !group.section);
  return { botChats, sectionedRooms, unsectionedRooms };
}

/** Restore saved positions while inserting newly visible buckets at their
 * natural position instead of always appending them. */
export function orderedSidebarSections(
  present: SidebarSectionId[],
  savedOrder: SidebarSectionId[],
): SidebarSectionId[] {
  const visible = unique(present);
  const visibleSet = new Set(visible);
  const result = unique(savedOrder).filter((id) => visibleSet.has(id));
  if (result.length === 0) return visible;

  for (const id of visible) {
    if (result.includes(id)) continue;
    const naturalIndex = visible.indexOf(id);
    const naturalPredecessors = visible.slice(0, naturalIndex).reverse();
    const naturalSuccessors = visible.slice(naturalIndex + 1);
    const predecessor = naturalPredecessors.find((candidate) => result.includes(candidate));
    const successor = naturalSuccessors.find((candidate) => result.includes(candidate));
    const predecessorIndex = predecessor ? result.indexOf(predecessor) : -1;
    const successorIndex = successor ? result.indexOf(successor) : -1;

    if (predecessorIndex >= 0 && (successorIndex < 0 || predecessorIndex < successorIndex)) {
      result.splice(predecessorIndex + 1, 0, id);
    } else if (successorIndex >= 0) {
      result.splice(successorIndex, 0, id);
    } else {
      result.push(id);
    }
  }
  return result;
}

export function moveSection(
  ids: SidebarSectionId[],
  id: SidebarSectionId,
  direction: -1 | 1,
): SidebarSectionId[] {
  const index = ids.indexOf(id);
  const destination = index + direction;
  if (index < 0 || destination < 0 || destination >= ids.length) return ids;
  const result = [...ids];
  const [moved] = result.splice(index, 1);
  result.splice(destination, 0, moved!);
  return result;
}

export function placeSection(
  ids: SidebarSectionId[],
  fromId: SidebarSectionId,
  targetId: SidebarSectionId,
  place: SectionDropPlace,
): SidebarSectionId[] {
  if (fromId === targetId || !ids.includes(fromId) || !ids.includes(targetId)) return ids;
  const result = ids.filter((id) => id !== fromId);
  let destination = result.indexOf(targetId);
  if (place === "after") destination += 1;
  result.splice(destination, 0, fromId);
  return result;
}

/** Shared with the harness, which keeps the order every device reads. */
export { mergeSectionOrder } from "../../shared/sidebar-order";

export function sameSectionOrder(a: SidebarSectionId[], b: SidebarSectionId[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}
