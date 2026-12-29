import { describe, expect, it } from "vitest";

import {
  BOT_CHATS_SECTION_ID,
  BOTS_SECTION_ID,
  CHANNELS_SECTION_ID,
  PINNED_SECTION_ID,
  mergeSectionOrder,
  moveSection,
  orderedSidebarSections,
  partitionSidebarBots,
  partitionSidebarGroups,
  placeSection,
  sidebarLayoutInteractive,
  sidebarGoalRunPreview,
  sidebarSectionCollapsed,
  sidebarSectionLabel,
  userSectionId,
  userSectionName,
  sidebarBotOrder,
  adjacentSidebarBot,
  busyFirst,
  sidebarCycleDirection,
} from "./sidebar-layout";

describe("sidebar keyboard order", () => {
  it("recognises shifted brackets on Windows/Linux and Mac", () => {
    for (const [key, code, direction] of [["}", "BracketRight", 1], ["{", "BracketLeft", -1], ["]", "", 1], ["[", "", -1]] as const) {
      expect(sidebarCycleDirection({ key, code, shiftKey: true, altKey: false })).toBe(direction);
      expect(sidebarCycleDirection({ key, code, shiftKey: false, altKey: false })).toBeNull();
      expect(sidebarCycleDirection({ key, code, shiftKey: true, altKey: true })).toBeNull();
    }
  });
  it("follows saved sections with chiefs first and busy bots first within their lists", () => {
    const bots = [
      { id: "idle" }, { id: "team-idle", section: "Team" },
      { id: "pin", pinned: true }, { id: "chief", chiefOfStaff: true, chiefScope: "workspace" as const },
      { id: "working", busy: true }, { id: "team-wait", section: "Team", activity: "waiting-on-you" },
      { id: "team-chief", chiefOfStaff: true, section: "Team" }, { id: "hidden", hidden: true, busy: true },
      { id: "sidebar-hidden", sidebarHidden: true },
    ];
    expect(sidebarBotOrder(bots, [], [BOTS_SECTION_ID, userSectionId("Team"), PINNED_SECTION_ID]).map((bot) => bot.id))
      .toEqual(["chief", "working", "idle", "team-chief", "team-wait", "team-idle", "pin"]);
    expect(bots[0].id).toBe("idle");
  });
  it("includes sidebar-hidden bots only while Show hidden is enabled, never archived bots", () => {
    const bots = [{ id: "a" }, { id: "h", sidebarHidden: true }, { id: "archived", hidden: true }];
    expect(sidebarBotOrder(bots, [], [], false).map((bot) => bot.id)).toEqual(["a"]);
    const shown = sidebarBotOrder(bots, [], [], true);
    expect(shown.map((bot) => bot.id)).toEqual(["a", "h"]);
    expect(adjacentSidebarBot(shown, "h", -1)?.id).toBe("a");
  });
  it("activity does not reorder teams and preserves ties", () => {
    const bots = [{ id: "a", section: "A" }, { id: "b", section: "B", busy: true }, { id: "c", activity: "working" }];
    expect(sidebarBotOrder(bots, [], []).map((bot) => bot.id)).toEqual(["a", "b", "c"]);
    expect(busyFirst(bots).map((bot) => bot.id)).toEqual(["b", "c", "a"]);
  });
  it("steps from either end when the selected bot is absent, wraps, and handles an empty roster", () => {
    const bots = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(adjacentSidebarBot(bots, "hidden", 1)?.id).toBe("a");
    expect(adjacentSidebarBot(bots, "hidden", -1)?.id).toBe("c");
    expect(adjacentSidebarBot(bots, "a", -1)?.id).toBe("c");
    expect(adjacentSidebarBot(bots, "c", 1)?.id).toBe("a");
    expect(adjacentSidebarBot([], "hidden", -1)).toBeUndefined();
  });
});

describe("sidebar virtual sections", () => {
  it("keeps reserved labels separate from identically named user sections", () => {
    for (const name of ["Pinned", "pinned", "channels", "bots", "bot-chats", "Bot Chats"]) {
      const id = userSectionId(name);
      expect([PINNED_SECTION_ID, CHANNELS_SECTION_ID, BOT_CHATS_SECTION_ID, BOTS_SECTION_ID]).not.toContain(id);
      expect(userSectionName(id)).toBe(name);
      expect(sidebarSectionLabel(id)).toBe(name);
    }
    expect(sidebarSectionLabel(CHANNELS_SECTION_ID)).toBe("Channels");
  });

  it("round-trips every valid section name without URI encoding", () => {
    const maxLengthEmojiName = "🧠".repeat(30);
    expect(maxLengthEmojiName).toHaveLength(60);

    for (const name of ["Design / Research", "100%", "\ud800", maxLengthEmojiName]) {
      const id = userSectionId(name);
      expect(id).toBe(`section:${name}`);
      expect(userSectionName(id)).toBe(name);
      expect(sidebarSectionLabel(id)).toBe(name);
    }
  });

  it("shows pinned bots once without erasing their saved context", () => {
    const bot = { id: "writer", section: "Work", pinned: true };
    const parts = partitionSidebarBots([
      { id: "chief", chiefOfStaff: true },
      bot,
      { id: "plain" },
      { id: "hidden", hidden: true, pinned: true },
    ]);
    expect(parts.unsectionedChief?.id).toBe("chief");
    expect(parts.pinnedBots).toEqual([bot]);
    expect(parts.sectionedBots).toEqual([]);
    expect(parts.unsectionedBots.map((candidate) => candidate.id)).toEqual(["plain"]);
    expect(bot.section).toBe("Work");
  });

  const teamChief = { id: "chief", chiefOfStaff: true, chiefScope: "workspace" as const, section: "Work" };
  const lead = { id: "lead", chiefOfStaff: true };

  it("gives a workspace Chief in a team only the card", () => {
    expect(partitionSidebarBots([teamChief])).toEqual({
      unsectionedChief: teamChief, sectionChiefs: [], sectionedBots: [], unsectionedBots: [], pinnedBots: [],
    });
    expect(teamChief.section).toBe("Work");
  });

  it("keeps a pinned workspace Chief first and the other leader in the same team", () => {
    const chief = { ...teamChief, pinned: true };
    const teamLead = { ...lead, section: "Work" };
    const pin = { id: "pin", pinned: true };
    const bots = [teamLead, pin, chief];
    const parts = partitionSidebarBots(bots);
    expect(parts.unsectionedChief).toBe(chief);
    expect(parts.sectionChiefs).toEqual([teamLead]);
    expect(parts.pinnedBots).toEqual([pin]);
    expect(sidebarBotOrder(bots, [], [PINNED_SECTION_ID, userSectionId("Work")])).toEqual([chief, pin, teamLead]);
    expect(chief).toMatchObject({ section: "Work", pinned: true });
  });

  it("falls back to the first unsectioned leader while the workspace Chief is hidden", () => {
    const hidden = { ...teamChief, sidebarHidden: true };
    expect(partitionSidebarBots([{ ...teamChief, hidden: true }, lead]).unsectionedChief).toBe(lead);
    expect(sidebarBotOrder([lead, hidden], [], [])).toEqual([lead]);
    expect(sidebarBotOrder([lead, hidden], [], [], true)).toEqual([hidden, lead]);
  });

  it("keeps the team Chief's card during search and lists a matching unsectioned leader", () => {
    const card = partitionSidebarBots([lead, teamChief]).unsectionedChief;
    expect(card).toBe(teamChief);
    const match = partitionSidebarBots([lead], card?.id);
    expect(match.unsectionedChief).toBeNull();
    expect(match.unsectionedBots).toEqual([lead]);
    expect(partitionSidebarBots([teamChief], card?.id).sectionChiefs).toEqual([]);
  });

  // A workspace with no sections is the default one, and in it the Chief of
  // Staff and a team leader BOTH have `chiefOfStaff: true` and no section.
  // Every bucket below the top slot excluded the flag outright, so the second
  // such bot fell into no bucket at all and simply never rendered: Sean made
  // one bot a team leader and his Chief of Staff vanished from the sidebar
  // while sitting perfectly intact on disk.
  it("keeps every unsectioned leader visible, not just the first one found", () => {
    const chief = { id: "sable", chiefOfStaff: true, chiefScope: "workspace" as const };
    const lead = { id: "bruce", chiefOfStaff: true };
    const parts = partitionSidebarBots([lead, chief, { id: "plain" }]);

    // The workspace tier takes the top slot even though the team lead came
    // first in the list — the slot is a role, not a race.
    expect(parts.unsectionedChief?.id).toBe("sable");
    // ...and the team lead is an ordinary row rather than nothing at all.
    expect(parts.unsectionedBots.map((bot) => bot.id)).toEqual(["bruce", "plain"]);
  });

  it("pins an unsectioned team lead like any other bot", () => {
    const lead = { id: "bruce", chiefOfStaff: true, pinned: true };
    const parts = partitionSidebarBots([
      { id: "sable", chiefOfStaff: true, chiefScope: "workspace" as const },
      lead,
    ]);
    expect(parts.pinnedBots.map((bot) => bot.id)).toEqual(["bruce"]);
    expect(parts.unsectionedBots).toEqual([]);
  });

  // The bot in the top slot must never also appear in the list below it.
  it("never shows the workspace Chief twice", () => {
    const parts = partitionSidebarBots([
      { id: "sable", chiefOfStaff: true, chiefScope: "workspace" as const, pinned: true },
      { id: "plain" },
    ]);
    expect(parts.unsectionedChief?.id).toBe("sable");
    expect(parts.pinnedBots).toEqual([]);
    expect(parts.unsectionedBots.map((bot) => bot.id)).toEqual(["plain"]);
  });

  it("shows DMs in Bot Chats without rewriting their comms context", () => {
    const dm = { id: "dm", dm: true, section: "Work" };
    const namedBotChats = { id: "named", section: "Bot Chats" };
    const parts = partitionSidebarGroups([
      dm,
      { id: "project", section: "Work" },
      namedBotChats,
      { id: "general" },
    ]);
    expect(parts.botChats).toEqual([dm]);
    expect(parts.sectionedRooms.map((room) => room.id)).toEqual(["project", "named"]);
    expect(parts.unsectionedRooms.map((room) => room.id)).toEqual(["general"]);
    expect(dm.section).toBe("Work");
    expect(namedBotChats.section).toBe("Bot Chats");
  });

  it("keeps section Chiefs in their actual section", () => {
    const chief = { id: "chief", chiefOfStaff: true, section: "Work", pinned: true };
    const parts = partitionSidebarBots([chief]);
    expect(parts.sectionChiefs).toEqual([chief]);
    expect(parts.pinnedBots).toEqual([]);
  });

  it("forces filtered and icon-only views open and non-reorderable", () => {
    expect(sidebarLayoutInteractive("comfortable", "")).toBe(true);
    expect(sidebarLayoutInteractive("comfortable", "writer")).toBe(false);
    expect(sidebarLayoutInteractive("icons", "")).toBe(false);
    expect(sidebarSectionCollapsed(PINNED_SECTION_ID, [PINNED_SECTION_ID], "compact", "")).toBe(true);
    expect(sidebarSectionCollapsed(PINNED_SECTION_ID, [PINNED_SECTION_ID], "compact", "writer")).toBe(false);
    expect(sidebarSectionCollapsed(PINNED_SECTION_ID, [PINNED_SECTION_ID], "icons", "")).toBe(false);
  });

  it("keeps a terminal channel goal meaningful in the sidebar", () => {
    expect(sidebarGoalRunPreview({
      runId: "run-1",
      goal: "Ship the launch post",
      status: "completed",
      coordinatorBotId: "lead",
      coordinatorName: "Lead",
      turnCount: 3,
      maxTurns: 13,
      detail: "Drafted and verified.",
      startedAt: 1,
      finishedAt: 2,
    })).toBe("Completed: Drafted and verified.");
  });
});

describe("sidebar section ordering", () => {
  const natural = [
    PINNED_SECTION_ID,
    CHANNELS_SECTION_ID,
    BOT_CHATS_SECTION_ID,
    BOTS_SECTION_ID,
    userSectionId("Work"),
  ];

  it("uses natural order when no preference exists", () => {
    expect(orderedSidebarSections(natural, [])).toEqual(natural);
  });

  it("preserves a user move and inserts a newly visible bucket naturally", () => {
    const withoutBotChats = natural.filter((id) => id !== BOT_CHATS_SECTION_ID);
    const saved = [userSectionId("Work"), PINNED_SECTION_ID, CHANNELS_SECTION_ID, BOTS_SECTION_ID];
    expect(orderedSidebarSections(withoutBotChats, saved)).toEqual(saved);
    expect(orderedSidebarSections(natural, saved)).toEqual([
      userSectionId("Work"),
      PINNED_SECTION_ID,
      CHANNELS_SECTION_ID,
      BOT_CHATS_SECTION_ID,
      BOTS_SECTION_ID,
    ]);
  });

  it("moves and drops sections without wrapping", () => {
    expect(moveSection(natural, CHANNELS_SECTION_ID, -1)).toEqual([
      CHANNELS_SECTION_ID,
      PINNED_SECTION_ID,
      BOT_CHATS_SECTION_ID,
      BOTS_SECTION_ID,
      userSectionId("Work"),
    ]);
    expect(moveSection(natural, PINNED_SECTION_ID, -1)).toBe(natural);
    expect(placeSection(natural, BOTS_SECTION_ID, PINNED_SECTION_ID, "before")).toEqual([
      BOTS_SECTION_ID,
      PINNED_SECTION_ID,
      CHANNELS_SECTION_ID,
      BOT_CHATS_SECTION_ID,
      userSectionId("Work"),
    ]);
  });

  it("retains empty sections in their saved slot", () => {
    const visible = natural.filter((id) => id !== CHANNELS_SECTION_ID);
    expect(mergeSectionOrder(natural, visible)).toEqual(natural);
  });

  it("retains leading empty sections before their next visible successor", () => {
    const work = userSectionId("Work");
    const personal = userSectionId("Personal");
    const saved = [work, personal, PINNED_SECTION_ID, CHANNELS_SECTION_ID];

    expect(mergeSectionOrder(saved, [PINNED_SECTION_ID, CHANNELS_SECTION_ID])).toEqual(saved);
  });

  it("preserves a leading empty section when visible sections were reordered", () => {
    const work = userSectionId("Work");
    const saved = [work, PINNED_SECTION_ID, CHANNELS_SECTION_ID];

    expect(mergeSectionOrder(saved, [CHANNELS_SECTION_ID, PINNED_SECTION_ID])).toEqual([
      CHANNELS_SECTION_ID,
      work,
      PINNED_SECTION_ID,
    ]);
  });
});
